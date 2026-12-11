use std::{
    collections::HashSet,
    sync::LazyLock,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use chrono::DateTime;
use reqwest::{Client, Url};
use rmcp::schemars::{self, JsonSchema};
use scraper::{ElementRef, Html, Selector};
use serde::{Deserialize, Serialize};

use crate::{
    fetch::{self, LoadCodes},
    network::Failure,
    reddit,
};

const MAX_PAGES: usize = 8;
const MINUTE_MS: u64 = 60_000;
const SCAN_BUDGET: Duration = Duration::from_secs(27);

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Args {
    community: String,
    min_age_minutes: u64,
    max_age_minutes: u64,
    min_comments: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Post {
    id: String,
    url: Url,
    created_at: u64,
    comments: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Scan {
    posts: Vec<Post>,
    scanned: usize,
    pages: usize,
    covered_window: bool,
    incomplete_reason: Option<&'static str>,
}

struct Window {
    oldest: u64,
    newest: u64,
    min_comments: u64,
}

impl Args {
    fn window(&self, now: u64) -> Result<Window, Failure> {
        if !(2..=21).contains(&self.community.len())
            || !self
                .community
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            || self.min_age_minutes >= self.max_age_minutes
            || self.max_age_minutes > 10080
            || !(1..=1_000_000).contains(&self.min_comments)
        {
            return Err(Failure::new("REDDIT_FILTER_INVALID"));
        }
        Ok(Window {
            oldest: now.saturating_sub(self.max_age_minutes * MINUTE_MS),
            newest: now.saturating_sub(self.min_age_minutes * MINUTE_MS),
            min_comments: self.min_comments,
        })
    }
}

struct Listing {
    posts: Vec<Post>,
    missing_metadata: bool,
    next: Option<Url>,
}

fn cards(document: &Html) -> impl Iterator<Item = ElementRef<'_>> {
    static CARDS: LazyLock<Selector> = LazyLock::new(|| Selector::parse("shreddit-post").unwrap());
    document.select(&CARDS)
}

fn post_id<'a>(url: &'a Url, args: &Args) -> Option<&'a str> {
    let mut segments = url.path_segments()?;
    if url.host_str() != Some("www.reddit.com")
        || url.scheme() != "https"
        || segments.next()? != "r"
        || !segments.next()?.eq_ignore_ascii_case(&args.community)
        || segments.next()? != "comments"
    {
        return None;
    }
    let id = segments.next()?;
    (!id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric())).then_some(id)
}

fn timestamp(value: &str) -> Option<u64> {
    DateTime::parse_from_rfc3339(value)
        .or_else(|_| DateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S%.f%z"))
        .ok()?
        .timestamp_millis()
        .try_into()
        .ok()
}

fn post(card: ElementRef<'_>, url: Url, id: String) -> Option<Post> {
    let attr = |name| card.attr(name);
    let card_id = attr("post-id").or_else(|| attr("id"))?;
    if !card_id.strip_prefix("t3_")?.eq_ignore_ascii_case(&id) {
        return None;
    }
    Some(Post {
        id,
        url,
        created_at: timestamp(attr("created-timestamp")?)?,
        comments: attr("comment-count")?.parse().ok()?,
    })
}

fn next_page(document: &Html, base: &Url, args: &Args) -> Option<Url> {
    static PARTIAL: LazyLock<Selector> =
        LazyLock::new(|| Selector::parse("faceplate-partial[src]").unwrap());
    document
        .select(&PARTIAL)
        .filter_map(|node| base.join(node.attr("src")?).ok())
        .find(|url| {
            url.origin() == base.origin()
                && url.path() == "/svc/shreddit/community-more-posts/new/"
                && url.query_pairs().any(|(key, value)| {
                    key == "name" && value.eq_ignore_ascii_case(&args.community)
                })
                && url
                    .query_pairs()
                    .any(|(key, value)| key == "after" && !value.is_empty())
        })
}

fn parse_listing(body: &[u8], url: &Url, args: &Args) -> Result<Listing, Failure> {
    let document = reddit::parse(&String::from_utf8_lossy(body));
    reddit::check_page(&document).map_err(|_| Failure::new("REDDIT_PAGE_BLOCKED"))?;
    let mut listing = Listing {
        posts: Vec::new(),
        missing_metadata: false,
        next: next_page(&document, url, args),
    };
    for card in cards(&document) {
        let Some(permalink) = card.attr("permalink").and_then(|path| url.join(path).ok()) else {
            continue;
        };
        let Some(id) = post_id(&permalink, args).map(str::to_ascii_lowercase) else {
            continue;
        };
        if card.attr("pinned").is_some_and(|value| value != "false")
            || card.attr("is-promoted").is_some()
        {
            continue;
        }
        if let Some(post) = post(card, permalink, id) {
            listing.posts.push(post);
        } else {
            listing.missing_metadata = true;
        }
    }
    // A listing head can be a scripted shell whose posts load from the next-page partial:
    // keep following the cursor instead of failing the scan on an empty first page.
    if listing.posts.is_empty() && listing.next.is_none() {
        return Err(Failure::new("REDDIT_PAGE_METADATA_UNAVAILABLE"));
    }
    Ok(listing)
}

async fn page(
    client: &Client,
    args: &Args,
    url: &Url,
    deadline: Instant,
    jar: &mut Vec<(String, String)>,
) -> Result<Listing, Failure> {
    let (page, _) = fetch::load_page(
        client,
        url.clone(),
        LoadCodes::filter(),
        Some(deadline),
        None,
        jar,
    )
    .await?;
    parse_listing(page.source.as_bytes(), url, args)
}

async fn scan(client: &Client, args: &Args, window: Window) -> Result<Scan, Failure> {
    let started = Instant::now();
    let mut cursor =
        Url::parse(&format!("https://www.reddit.com/r/{}/new/", args.community)).unwrap();
    let mut seen_cursors = HashSet::new();
    let mut seen_posts = HashSet::new();
    // Cookies persist across pages, so each listing page keeps the challenge session.
    let mut jar: Vec<(String, String)> = Vec::new();
    let mut result = Scan::default();
    let mut ordered = true;
    let mut previous = u64::MAX;
    for _ in 0..MAX_PAGES {
        if !seen_cursors.insert(cursor.clone()) {
            result.incomplete_reason = Some("REDDIT_PAGE_CURSOR_REPEATED");
            break;
        }
        let remaining = SCAN_BUDGET.saturating_sub(started.elapsed());
        let listing = match page(client, args, &cursor, Instant::now() + remaining, &mut jar).await
        {
            Ok(listing) => listing,
            Err(error) if result.pages > 0 => {
                result.incomplete_reason = Some(error.code);
                break;
            }
            Err(error) => return Err(error),
        };
        result.pages += 1;
        // A shell page that contributed no posts says nothing about ordering; its posts
        // come from the next partial, so only reason about ordering for pages with posts.
        if !listing.posts.is_empty() {
            ordered &= !listing.missing_metadata;
        }
        apply_posts(
            &mut result,
            listing.posts,
            &window,
            &mut seen_posts,
            &mut previous,
            &mut ordered,
        );
        if ordered && previous <= window.oldest {
            result.covered_window = true;
            break;
        }
        let Some(next) = listing.next else { break };
        cursor = next;
    }
    Ok(result)
}

fn apply_posts(
    result: &mut Scan,
    posts: Vec<Post>,
    window: &Window,
    seen: &mut HashSet<String>,
    previous: &mut u64,
    ordered: &mut bool,
) {
    for post in posts {
        if !seen.insert(post.id.clone()) {
            continue;
        }
        *ordered &= post.created_at <= *previous;
        *previous = post.created_at;
        result.scanned += 1;
        if post.created_at > window.oldest
            && post.created_at <= window.newest
            && post.comments >= window.min_comments
        {
            result.posts.push(post);
        }
    }
}

pub(crate) async fn run(client: &Client, args: Args) -> Result<String, Failure> {
    let now: u64 = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Failure::new("REDDIT_FILTER_CLOCK_INVALID"))?
        .as_millis()
        .try_into()
        .map_err(|_| Failure::new("REDDIT_FILTER_CLOCK_INVALID"))?;
    let window = args.window(now)?;
    let mut result = scan(client, &args, window).await?;
    if !result.covered_window {
        result
            .incomplete_reason
            .get_or_insert("REDDIT_PAGE_WINDOW_INCOMPLETE");
    }
    result.posts.sort_by_key(|post| post.created_at);
    serde_json::to_string(&result).map_err(|_| Failure::new("REDDIT_FILTER_RESULT_INVALID"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_page_cards_by_exact_boundaries_and_total_comments() {
        let base = Url::parse("https://www.reddit.com/r/LocalLLaMA/new/").unwrap();
        let args = Args {
            community: "LocalLLaMA".into(),
            min_age_minutes: 300,
            max_age_minutes: 420,
            min_comments: 8,
        };
        let card = |id, time, comments| {
            format!(
                "<shreddit-post id='t3_{id}' permalink='/r/LocalLLaMA/comments/{id}/' created-timestamp='{time}' comment-count='{comments}'></shreddit-post>"
            )
        };
        let document = [
            card("recent", "2026-12-10T04:00:01.000000+0000", 12),
            card("included", "2026-12-10T04:00:00.000000+0000", 8),
            card("few", "2026-12-10T03:00:00Z", 7),
            card("old", "2026-12-10T02:00:00Z", 10),
            "<faceplate-partial src='/svc/shreddit/community-more-posts/new/?after=abc&amp;name=LocalLLaMA'></faceplate-partial>".into(),
        ].join("");
        let listing = parse_listing(document.as_bytes(), &base, &args).unwrap();
        assert!(listing.next.is_some());
        let window = args
            .window(timestamp("2026-12-10T09:00:00Z").unwrap())
            .unwrap();
        let mut previous = u64::MAX;
        let mut ordered = true;
        let mut result = Scan::default();
        apply_posts(
            &mut result,
            listing.posts,
            &window,
            &mut HashSet::new(),
            &mut previous,
            &mut ordered,
        );
        assert_eq!(result.scanned, 4);
        assert_eq!(
            result
                .posts
                .iter()
                .map(|post| post.id.as_str())
                .collect::<Vec<_>>(),
            ["included"]
        );
        assert!(parse_listing(b"<p>Comments</p>", &base, &args).is_err());
    }

    #[test]
    fn follows_the_next_cursor_when_the_first_page_has_no_cards() {
        let base = Url::parse("https://www.reddit.com/r/LocalLLaMA/new/").unwrap();
        let args = Args {
            community: "LocalLLaMA".into(),
            min_age_minutes: 300,
            max_age_minutes: 420,
            min_comments: 8,
        };
        // A scripted shell: cards load from the community-more-posts partial.
        let shell = "<shreddit-post post-title='Loading'></shreddit-post>\
            <faceplate-partial slot='load-after' src='/svc/shreddit/community-more-posts/new/?after=abc&amp;name=LocalLLaMA'></faceplate-partial>";
        let listing = parse_listing(shell.as_bytes(), &base, &args).unwrap();
        assert!(listing.posts.is_empty());
        assert!(listing.next.is_some(), "cursor should keep the scan going");
    }
}
