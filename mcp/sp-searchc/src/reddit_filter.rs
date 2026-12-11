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

struct ScanProgress {
    result: Scan,
    seen_posts: HashSet<String>,
    previous_timestamp: u64,
    ordered: bool,
}

impl ScanProgress {
    fn new() -> Self {
        Self {
            result: Scan::default(),
            seen_posts: HashSet::new(),
            previous_timestamp: u64::MAX,
            ordered: true,
        }
    }

    fn append(&mut self, listing: Listing, window: &Window) -> Option<Url> {
        self.result.pages += 1;
        // A pure shell has no metadata gap. An unreadable post makes coverage uncertain.
        if listing.missing_metadata {
            self.ordered = false;
            self.result.incomplete_reason = Some("REDDIT_PAGE_METADATA_UNAVAILABLE");
        }
        for post in listing.posts {
            if !self.seen_posts.insert(post.id.clone()) {
                continue;
            }
            self.ordered &= post.created_at <= self.previous_timestamp;
            self.previous_timestamp = post.created_at;
            self.result.scanned += 1;
            if post.created_at > window.oldest
                && post.created_at <= window.newest
                && post.comments >= window.min_comments
            {
                self.result.posts.push(post);
            }
        }
        self.result.covered_window = self.ordered && self.previous_timestamp <= window.oldest;
        listing.next.filter(|_| !self.result.covered_window)
    }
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
    document
        .select(partial_selector())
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

fn partial_selector() -> &'static Selector {
    static PARTIAL: LazyLock<Selector> =
        LazyLock::new(|| Selector::parse("faceplate-partial[src]").unwrap());
    &PARTIAL
}

/// The community-more-posts path that serves a listing's posts as an HTML fragment.
const MORE_PATH: &str = "/svc/shreddit/community-more-posts/new/";

/// Whether `url` points at this community's more-posts partial, with or without a cursor.
fn is_more_posts(url: &Url, base: &Url, args: &Args) -> bool {
    url.origin() == base.origin()
        && url.path() == MORE_PATH
        && url
            .query_pairs()
            .any(|(key, value)| key == "name" && value.eq_ignore_ascii_case(&args.community))
}

fn is_listing_head(url: &Url, args: &Args) -> bool {
    url.path()
        .eq_ignore_ascii_case(&format!("/r/{}/new/", args.community))
}

/// A listing head that served no posts and no cursor still has its posts in the more-posts
/// partial. Prefer the feed's own `reload-url`; otherwise, on the listing head, build the partial
/// URL outright. This must not require any specific markup: some responses are reduced shells
/// with neither cards nor feed elements, yet the partial still returns the real posts.
fn fallback_partial(document: &Html, base: &Url, args: &Args) -> Option<Url> {
    static FEED: LazyLock<Selector> =
        LazyLock::new(|| Selector::parse("shreddit-feed[reload-url]").unwrap());
    if let Some(url) = document
        .select(&FEED)
        .filter_map(|node| base.join(node.attr("reload-url")?).ok())
        .find(|url| is_more_posts(url, base, args))
    {
        return Some(url);
    }
    // Only the head synthesizes the partial; once on the partial, an empty page ends the scan so
    // it cannot loop onto itself.
    if is_listing_head(base, args) {
        return base
            .join(&format!("{MORE_PATH}?name={}", args.community))
            .ok();
    }
    None
}

fn listing_permalink(card: ElementRef<'_>, base: &Url, args: &Args) -> Option<(Url, String)> {
    if card.attr("pinned").is_some_and(|value| value != "false")
        || card.attr("is-promoted").is_some()
    {
        return None;
    }
    let permalink = base.join(card.attr("permalink")?).ok()?;
    let id = post_id(&permalink, args)?.to_ascii_lowercase();
    Some((permalink, id))
}

fn parse_listing(body: &[u8], url: &Url, args: &Args) -> Result<Listing, Failure> {
    let started = Instant::now();
    let document = reddit::parse(&String::from_utf8_lossy(body));
    reddit::check_page(&document).map_err(|_| Failure::new("REDDIT_PAGE_BLOCKED"))?;
    let mut listing = Listing {
        posts: Vec::new(),
        missing_metadata: false,
        next: next_page(&document, url, args),
    };
    for card in cards(&document) {
        let Some((permalink, id)) = listing_permalink(card, url, args) else {
            continue;
        };
        if let Some(post) = post(card, permalink, id) {
            listing.posts.push(post);
        } else {
            listing.missing_metadata = true;
        }
    }
    if listing.posts.is_empty() && listing.next.is_none() {
        listing.next = fallback_partial(&document, url, args);
    }
    if listing.posts.is_empty() && listing.next.is_none() {
        return Err(metadata_unavailable(
            &document,
            listing.missing_metadata,
            started,
        ));
    }
    Ok(listing)
}

fn metadata_unavailable(document: &Html, missing_metadata: bool, started: Instant) -> Failure {
    let code = "REDDIT_PAGE_METADATA_UNAVAILABLE";
    tracing::warn!(
        operation = "reddit.filter",
        phase = "parse",
        result = "error",
        code,
        elapsed_ms = started.elapsed().as_millis(),
        cards = cards(document).count(),
        partials = document.select(partial_selector()).count(),
        missing_metadata
    );
    Failure::new(code)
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

async fn scan(
    client: &Client,
    args: &Args,
    window: Window,
    mut cursor: Url,
) -> Result<Scan, Failure> {
    let deadline = Instant::now() + SCAN_BUDGET;
    let mut seen_cursors = HashSet::new();
    let mut jar = Vec::new();
    let mut progress = ScanProgress::new();
    for _ in 0..MAX_PAGES {
        if !seen_cursors.insert(cursor.clone()) {
            progress.result.incomplete_reason = Some("REDDIT_PAGE_CURSOR_REPEATED");
            break;
        }
        let listing = match page(client, args, &cursor, deadline, &mut jar).await {
            Ok(listing) => listing,
            Err(error) if progress.result.pages > 0 => {
                progress.result.incomplete_reason = Some(error.code);
                break;
            }
            Err(error) => return Err(error),
        };
        let Some(next) = progress.append(listing, &window) else {
            break;
        };
        cursor = next;
    }
    Ok(progress.result)
}

pub(crate) async fn run(client: &Client, args: Args) -> Result<String, Failure> {
    let started = Instant::now();
    let now: u64 = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Failure::new("REDDIT_FILTER_CLOCK_INVALID"))?
        .as_millis()
        .try_into()
        .map_err(|_| Failure::new("REDDIT_FILTER_CLOCK_INVALID"))?;
    let window = args.window(now)?;
    let cursor = Url::parse(&format!("https://www.reddit.com/r/{}/new/", args.community)).unwrap();
    let mut result = scan(client, &args, window, cursor).await?;
    if !result.covered_window {
        let code = *result
            .incomplete_reason
            .get_or_insert("REDDIT_PAGE_WINDOW_INCOMPLETE");
        tracing::warn!(
            operation = "reddit.filter",
            phase = "coverage",
            result = "partial",
            code,
            elapsed_ms = started.elapsed().as_millis(),
            pages = result.pages,
            scanned = result.scanned,
            matched = result.posts.len()
        );
    }
    result.posts.sort_by_key(|post| post.created_at);
    serde_json::to_string(&result).map_err(|_| Failure::new("REDDIT_FILTER_RESULT_INVALID"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, response::Html as HtmlResponse, routing::get};
    use tokio::net::TcpListener;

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
        let mut progress = ScanProgress::new();
        progress.append(listing, &window);
        let result = progress.result;
        assert_eq!(result.scanned, 4);
        assert!(result.covered_window);
        assert_eq!(
            result
                .posts
                .iter()
                .map(|post| post.id.as_str())
                .collect::<Vec<_>>(),
            ["included"]
        );
        // A non-listing head is treated as a reduced shell: its partial is tried before giving up.
        assert!(
            parse_listing(b"<p>Comments</p>", &base, &args)
                .unwrap()
                .next
                .is_some()
        );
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

    #[test]
    fn cursorless_shell_falls_back_to_the_feed_reload_url() {
        let base = Url::parse("https://www.reddit.com/r/LocalLLaMA/new/").unwrap();
        let args = Args {
            community: "LocalLLaMA".into(),
            min_age_minutes: 300,
            max_age_minutes: 420,
            min_comments: 8,
        };
        // No inline cards and no load-after cursor, only the feed's reload-url.
        let shell = "<shreddit-feed reload-url='/svc/shreddit/community-more-posts/new/?name=LocalLLaMA'></shreddit-feed>";
        let listing = parse_listing(shell.as_bytes(), &base, &args).unwrap();
        assert!(listing.posts.is_empty());
        assert_eq!(
            listing.next.as_ref().map(Url::as_str),
            Some("https://www.reddit.com/svc/shreddit/community-more-posts/new/?name=LocalLLaMA")
        );
    }

    #[test]
    fn cursorless_shell_without_reload_url_builds_the_partial() {
        let base = Url::parse("https://www.reddit.com/r/LocalLLaMA/new/").unwrap();
        let args = Args {
            community: "LocalLLaMA".into(),
            min_age_minutes: 300,
            max_age_minutes: 420,
            min_comments: 8,
        };
        // Feed markup but no reload-url and no cursor (e.g. attribute stripped).
        let shell = "<shreddit-post post-title='Loading'></shreddit-post>";
        let listing = parse_listing(shell.as_bytes(), &base, &args).unwrap();
        assert_eq!(
            listing.next.as_ref().map(Url::as_str),
            Some("https://www.reddit.com/svc/shreddit/community-more-posts/new/?name=LocalLLaMA")
        );
    }

    #[test]
    fn bare_head_without_any_markup_still_reaches_the_partial() {
        let base = Url::parse("https://www.reddit.com/r/LocalLLaMA/new/").unwrap();
        let args = Args {
            community: "LocalLLaMA".into(),
            min_age_minutes: 300,
            max_age_minutes: 420,
            min_comments: 8,
        };
        // A reduced shell: no cards, no feed, no cursor, no reliable markers at all.
        let bare = "<html><head><title>Reddit</title></head><body></body></html>";
        let listing = parse_listing(bare.as_bytes(), &base, &args).unwrap();
        assert!(listing.posts.is_empty());
        assert_eq!(
            listing.next.as_ref().map(Url::as_str),
            Some("https://www.reddit.com/svc/shreddit/community-more-posts/new/?name=LocalLLaMA")
        );
    }

    #[test]
    fn empty_partial_page_does_not_loop_onto_itself() {
        let base = Url::parse(
            "https://www.reddit.com/svc/shreddit/community-more-posts/new/?name=LocalLLaMA",
        )
        .unwrap();
        let args = Args {
            community: "LocalLLaMA".into(),
            min_age_minutes: 300,
            max_age_minutes: 420,
            min_comments: 8,
        };
        // Past the head, an empty page ends the scan instead of synthesizing the same URL again.
        let empty = "<html><body><shreddit-feed></shreddit-feed></body></html>";
        let error = parse_listing(empty.as_bytes(), &base, &args)
            .err()
            .expect("empty partial should fail");
        assert_eq!(error.code, "REDDIT_PAGE_METADATA_UNAVAILABLE");
    }

    async fn scan_two_pages(first_card: &str) -> Scan {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cursor = Url::parse(&format!(
            "http://{}/r/LocalLLaMA/new/",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let first = format!(
            "{first_card}<faceplate-partial src='/svc/shreddit/community-more-posts/new/?after=next&amp;name=LocalLLaMA'></faceplate-partial>"
        );
        let second = "<shreddit-post id='t3_older' permalink='https://www.reddit.com/r/LocalLLaMA/comments/older/' created-timestamp='2026-12-11T02:00:00Z' comment-count='10'></shreddit-post>";
        let router = Router::new()
            .route(
                "/r/LocalLLaMA/new/",
                get(move || async move { HtmlResponse(first) }),
            )
            .route(
                "/svc/shreddit/community-more-posts/new/",
                get(move || async move { HtmlResponse(second) }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let args = Args {
            community: "LocalLLaMA".into(),
            min_age_minutes: 300,
            max_age_minutes: 420,
            min_comments: 8,
        };
        let window = args
            .window(timestamp("2026-12-11T10:00:00Z").unwrap())
            .unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        let result = scan(&client, &args, window, cursor).await.unwrap();
        server.abort();
        let _ = server.await;
        assert_eq!(result.pages, 2);
        assert_eq!(result.scanned, 1);
        result
    }

    #[tokio::test]
    async fn shell_page_can_be_followed_without_a_coverage_gap() {
        let result = scan_two_pages("<shreddit-post post-title='Loading'></shreddit-post>").await;
        assert!(result.covered_window);
        assert_eq!(result.incomplete_reason, None);
    }

    #[tokio::test]
    async fn bare_head_recovers_through_the_synthesized_partial() {
        // The VM failure: a reduced head with no cards, no feed, and no cursor. The scan must
        // still reach the posts via the community-more-posts partial.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cursor = Url::parse(&format!(
            "http://{}/r/LocalLLaMA/new/",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let head = "<html><head><title>Reddit</title></head><body></body></html>";
        let partial = "<shreddit-post id='t3_older' permalink='https://www.reddit.com/r/LocalLLaMA/comments/older/' created-timestamp='2026-12-11T02:00:00Z' comment-count='10'></shreddit-post>";
        let router = Router::new()
            .route(
                "/r/LocalLLaMA/new/",
                get(move || async move { HtmlResponse(head) }),
            )
            .route(
                "/svc/shreddit/community-more-posts/new/",
                get(move || async move { HtmlResponse(partial) }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let args = Args {
            community: "LocalLLaMA".into(),
            min_age_minutes: 300,
            max_age_minutes: 420,
            min_comments: 8,
        };
        let window = args
            .window(timestamp("2026-12-11T10:00:00Z").unwrap())
            .unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        let result = scan(&client, &args, window, cursor).await.unwrap();
        server.abort();
        let _ = server.await;
        assert_eq!(result.pages, 2, "bare head then partial");
        assert_eq!(result.scanned, 1);
        assert!(result.covered_window);
    }

    #[tokio::test]
    async fn unreadable_post_leaves_coverage_incomplete_after_an_older_page() {
        let result = scan_two_pages("<shreddit-post id='t3_missing' permalink='https://www.reddit.com/r/LocalLLaMA/comments/missing/' comment-count='25'></shreddit-post>").await;
        assert!(!result.covered_window);
        assert_eq!(
            result.incomplete_reason,
            Some("REDDIT_PAGE_METADATA_UNAVAILABLE")
        );
    }

    #[tokio::test]
    async fn cursorless_shell_reaches_posts_through_the_partial() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cursor = Url::parse(&format!(
            "http://{}/r/LocalLLaMA/new/",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        // The head has no inline cards and no load-after cursor, only a reload-url.
        let first = "<shreddit-feed reload-url='/svc/shreddit/community-more-posts/new/?name=LocalLLaMA'></shreddit-feed>";
        let second = "<shreddit-post id='t3_older' permalink='https://www.reddit.com/r/LocalLLaMA/comments/older/' created-timestamp='2026-12-11T02:00:00Z' comment-count='10'></shreddit-post>";
        let router = Router::new()
            .route(
                "/r/LocalLLaMA/new/",
                get(move || async move { HtmlResponse(first) }),
            )
            .route(
                "/svc/shreddit/community-more-posts/new/",
                get(move || async move { HtmlResponse(second) }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let args = Args {
            community: "LocalLLaMA".into(),
            min_age_minutes: 300,
            max_age_minutes: 420,
            min_comments: 8,
        };
        let window = args
            .window(timestamp("2026-12-11T10:00:00Z").unwrap())
            .unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        let result = scan(&client, &args, window, cursor).await.unwrap();
        server.abort();
        let _ = server.await;
        assert_eq!(result.pages, 2, "shell then partial");
        assert_eq!(result.scanned, 1);
        assert!(result.covered_window);
    }
}
