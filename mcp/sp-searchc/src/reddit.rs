use std::collections::{HashMap, HashSet};

use ego_tree::NodeId;
use htmd::HtmlToMarkdown;
use reqwest::{Client, Url, redirect::Policy};
use scraper::{ElementRef, Html, Selector};

use crate::{
    fetch,
    network::{self, Failure},
};

pub(crate) fn supports(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some("www.reddit.com" | "old.reddit.com" | "reddit.com")
        )
}

pub(crate) fn client(proxy: Option<&str>) -> Result<Client, Box<dyn std::error::Error>> {
    let Some(proxy) = proxy else {
        return Ok(network::public_client_for(supports)?);
    };
    let proxy = network::http_url(proxy)?;
    let redirects = Policy::limited(5);
    // The proxy resolves DNS, so restrict requests and redirects to Reddit's public HTTPS hosts.
    Ok(network::client_builder()
        .proxy(reqwest::Proxy::https(proxy)?)
        .redirect(Policy::custom(move |attempt| {
            if supports(attempt.url()) {
                redirects.redirect(attempt)
            } else {
                attempt.stop()
            }
        }))
        .build()?)
}

pub(crate) fn check_page(document: &Html) -> Result<(), Failure> {
    let content = "shreddit-post[permalink], shreddit-post[post-title], .thing.link, a.title[href]";
    if first(document, content).is_some() {
        return Ok(());
    }
    let title = first(document, "title").map(label).unwrap_or_default();
    let head = document.root_element().text().take(24).collect::<String>();
    let probe = format!("{title} {head}").to_ascii_lowercase();
    let blocked = [
        "blocked by network security",
        "identified as a social crawler",
        "log in or sign up to continue",
        "checking your browser",
        "captcha",
        "client challenge",
        "verifying browser",
        "just a moment",
    ];
    let verification_form = r#"form input[type="hidden"][name*="challenge" i]"#;
    if blocked.iter().any(|marker| probe.contains(marker))
        || first(document, verification_form).is_some()
    {
        return Err(Failure::new("REDDIT_POST_BLOCKED"));
    }
    Ok(())
}

pub(crate) fn is_login_page(url: &Url) -> bool {
    supports(url) && url.path().trim_end_matches('/') == "/login"
}

pub(crate) fn render(source: &str, url: &Url) -> Result<(Option<String>, String), Failure> {
    let document = parse(source);
    check_page(&document)?;
    let segments: Vec<_> = url.path_segments().into_iter().flatten().collect();
    if segments.get(2) == Some(&"comments") {
        render_post(&document, url)
    } else {
        render_listing(&document, url)
    }
}

pub(crate) fn parse(source: &str) -> Html {
    let mut document = Html::parse_document(source);
    let chunks: Vec<_> = document
        .select(&selector("script"))
        .flat_map(|script| {
            let value = script.text().collect::<String>();
            streamed_pairs(&value)
        })
        .take(1024)
        .collect();
    if chunks.is_empty() {
        return document;
    }
    let ids: HashMap<_, _> = document
        .select(&selector("[id]"))
        .filter_map(|node| Some((node.attr("id")?.to_owned(), node.id())))
        .collect();
    for (chunk, anchor) in chunks {
        if let (Some(source), Some(target)) = (ids.get(&chunk), ids.get(&anchor)) {
            move_streamed(&mut document, *source, *target);
        }
    }
    document
}

fn move_streamed(document: &mut Html, source_id: NodeId, target_id: NodeId) {
    let source = document.tree.get(source_id).expect("stream chunk");
    let target = document.tree.get(target_id).expect("stream anchor");
    if source.parent().is_none()
        || target.parent().is_none()
        || target.ancestors().any(|parent| parent.id() == source_id)
    {
        return;
    }
    let children: Vec<_> = source.children().map(|node| node.id()).collect();
    let mut anchor = document.tree.get_mut(target_id).expect("stream anchor");
    for child in children {
        anchor.insert_id_before(child);
    }
    anchor.detach();
    document
        .tree
        .get_mut(source_id)
        .expect("stream chunk")
        .detach();
}

fn streamed_pairs(script: &str) -> Vec<(String, String)> {
    script
        .match_indices("$R")
        .take(2048)
        .filter_map(|(start, _)| {
            let call = &script[start..];
            let (args, completion) = call
                .strip_prefix("$RC(\"")
                .map(|args| (args, true))
                .or_else(|| call.strip_prefix("$RS(\"").map(|args| (args, false)))?;
            let (first, rest) = args.split_once("\",\"")?;
            let (second, _) = rest.split_once('"')?;
            let (chunk, anchor) = if completion {
                (second, first)
            } else {
                (first, second)
            };
            (stream_id(chunk, "S:") && (stream_id(anchor, "B:") || stream_id(anchor, "P:")))
                .then(|| (chunk.to_owned(), anchor.to_owned()))
        })
        .take(1024)
        .collect()
}

fn stream_id(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix).is_some_and(|rest| {
        !rest.is_empty() && rest.len() <= 16 && rest.bytes().all(|ch| ch.is_ascii_hexdigit())
    })
}

fn selector(query: &str) -> Selector {
    Selector::parse(query).expect("valid Reddit selector")
}

fn first<'a>(document: &'a Html, query: &str) -> Option<ElementRef<'a>> {
    document.select(&selector(query)).next()
}

fn label(element: ElementRef<'_>) -> String {
    element
        .text()
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn render_listing(document: &Html, url: &Url) -> Result<(Option<String>, String), Failure> {
    let cards = selector(
        "shreddit-post[permalink]:not([is-promoted]), .thing.link[data-permalink]:not(.promoted), a.title[href]",
    );
    let links = document
        .select(&cards)
        .filter_map(|card| {
            let path = card
                .attr("permalink")
                .or_else(|| card.attr("data-permalink"))
                .or_else(|| card.attr("href"))?;
            let target = url.join(path).ok()?;
            if !supports(&target) || !target.path().contains("/comments/") {
                return None;
            }
            Some(format!("[Post]({target})"))
        })
        .collect::<Vec<_>>();
    if links.is_empty() {
        return Err(Failure::new("REDDIT_LISTING_EMPTY"));
    }
    Ok((first(document, "title").map(label), links.join("\n\n")))
}

fn render_post(document: &Html, url: &Url) -> Result<(Option<String>, String), Failure> {
    let converter = fetch::markdown_converter();
    let post = first(document, "shreddit-post, .thing.link")
        .ok_or_else(|| Failure::new("REDDIT_POST_BODY_UNAVAILABLE"))?;
    let title = post
        .attr("post-title")
        .map(|title| title.split_whitespace().collect::<Vec<_>>().join(" "))
        .or_else(|| first(document, "h1[slot=title], h1, a.title").map(label))
        .filter(|title| !title.trim().is_empty())
        .ok_or_else(|| Failure::new("REDDIT_POST_BODY_UNAVAILABLE"))?;
    let body = post
        .select(&selector("[slot=text-body], .usertext-body"))
        .next()
        .or_else(|| first(document, "shreddit-post-text-body"))
        .map(|body| render_content(&converter, body))
        .transpose()?
        .unwrap_or_default();
    let mut sections = vec![format!("# {title}")];
    if !body.is_empty() {
        sections.push(body);
    }
    let comments = render_comments(&converter, document, url)?;
    if !comments.is_empty() {
        sections.push("## Comments Section".into());
        sections.extend(comments);
    }
    Ok((Some(title), sections.join("\n\n")))
}

fn render_content(converter: &HtmlToMarkdown, node: ElementRef<'_>) -> Result<String, Failure> {
    converter
        .convert(node.inner_html())
        .map_err(|_| Failure::new("FETCH_MARKDOWN_FAILED"))
}

fn render_comments(
    converter: &HtmlToMarkdown,
    document: &Html,
    url: &Url,
) -> Result<Vec<String>, Failure> {
    let comments = selector("shreddit-comment:not([is-promoted]), .thing.comment");
    let body = selector("[slot=comment], .entry > .usertext > .usertext-body");
    let mut seen = HashSet::new();
    let mut output = Vec::new();
    for comment in document.select(&comments) {
        if let Some(text) = own_comment_body(comment, &comments, &body) {
            output.extend(render_comment(converter, comment, text, url, &mut seen)?);
        }
    }
    if linked_comment_id(url, url).is_some_and(|id| !seen.contains(&id.to_ascii_lowercase())) {
        return Err(Failure::new("REDDIT_REPLY_BRANCH_UNAVAILABLE"));
    }
    let replies = selector("a[href*='/comments/']");
    let mut reply_paths = HashSet::new();
    output.extend(
        document
            .select(&replies)
            .filter_map(|anchor| reply_link(anchor, url, &mut reply_paths)),
    );
    Ok(output)
}

fn own_comment_body<'a>(
    comment: ElementRef<'a>,
    comments: &Selector,
    body: &Selector,
) -> Option<ElementRef<'a>> {
    comment.select(body).find(|node| {
        node.ancestors()
            .filter_map(ElementRef::wrap)
            .find(|parent| comments.matches(parent))
            .is_some_and(|parent| parent == comment)
    })
}

fn render_comment(
    converter: &HtmlToMarkdown,
    comment: ElementRef<'_>,
    body: ElementRef<'_>,
    post: &Url,
    seen: &mut HashSet<String>,
) -> Result<Option<String>, Failure> {
    let target = comment
        .attr("permalink")
        .or_else(|| comment.attr("data-permalink"))
        .and_then(|href| post.join(href).ok());
    if target
        .as_ref()
        .is_some_and(|target| !same_thread(post, target))
    {
        return Ok(None);
    }
    let id = comment_id(comment, post, target.as_ref());
    let path = id.as_deref().and_then(|id| comment_path(post, id));
    if id.is_some_and(|id| !seen.insert(id)) {
        return Ok(None);
    }
    let author = comment_author(comment);
    let text = render_content(converter, body)?;
    Ok(Some(match path {
        Some(path) => format!("{author}\n\n[Comment]({path})\n\n{text}"),
        None => format!("{author}\n\n{text}"),
    }))
}

fn comment_author(comment: ElementRef<'_>) -> String {
    comment
        .attr("author")
        .or_else(|| comment.attr("data-author"))
        .filter(|value| {
            value
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        })
        .map_or_else(
            || "[deleted]".into(),
            |value| format!("[{value}](/user/{value}/)"),
        )
}

fn comment_id(comment: ElementRef<'_>, post: &Url, target: Option<&Url>) -> Option<String> {
    if let Some(id) = target.and_then(|url| linked_comment_id(post, url)) {
        return Some(id.to_ascii_lowercase());
    }
    let id = comment
        .attr("thingid")
        .or_else(|| comment.attr("data-fullname"))?
        .strip_prefix("t1_")?;
    valid_comment_id(id).then(|| id.to_ascii_lowercase())
}

fn valid_comment_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|c| c.is_ascii_alphanumeric())
}

fn thread(url: &Url) -> Option<(&str, &str)> {
    let mut path = url.path_segments()?;
    path.next()?.eq_ignore_ascii_case("r").then_some(())?;
    let community = path.next()?;
    path.next()?
        .eq_ignore_ascii_case("comments")
        .then_some(())?;
    Some((community, path.next()?))
}

fn same_thread(post: &Url, target: &Url) -> bool {
    supports(target)
        && thread(post)
            .zip(thread(target))
            .is_some_and(|((left, left_id), (right, right_id))| {
                left.eq_ignore_ascii_case(right) && left_id.eq_ignore_ascii_case(right_id)
            })
}

fn linked_comment_id<'a>(post: &Url, target: &'a Url) -> Option<&'a str> {
    if !same_thread(post, target) {
        return None;
    }
    let mut path = target.path_segments()?.skip(4);
    let section = path.next()?;
    let id = path.next()?;
    (!section.is_empty()
        && valid_comment_id(id)
        && matches!(path.next(), None | Some(""))
        && path.next().is_none())
    .then_some(id)
}

fn comment_path(post: &Url, id: &str) -> Option<String> {
    let (community, post_id) = thread(post)?;
    Some(format!("/r/{community}/comments/{post_id}/comment/{id}/").to_ascii_lowercase())
}

pub(crate) fn normalize_comment_url(url: &mut Url) {
    if let Some(path) = linked_comment_id(url, url).and_then(|id| comment_path(url, id)) {
        url.set_host(Some("www.reddit.com"))
            .expect("canonical Reddit host");
        url.set_path(&path);
    }
}

fn reply_link(anchor: ElementRef<'_>, url: &Url, paths: &mut HashSet<String>) -> Option<String> {
    let title = label(anchor);
    let lower = title.to_ascii_lowercase();
    if !lower.contains("more replies") && !lower.contains("more comments") {
        return None;
    }
    let target = url.join(anchor.attr("href")?).ok()?;
    let id = linked_comment_id(url, &target)?;
    let path = comment_path(url, id)?;
    paths
        .insert(path.clone())
        .then(|| format!("[{title}](https://www.reddit.com{path})"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_streamed_post_and_reply_links_for_the_archive_client() {
        let url = Url::parse("https://www.reddit.com/r/example/comments/abc/title/").unwrap();
        let (title, markdown) = render(
            r#"
            <title>Example</title><shreddit-post post-title="Exact title">
            <div slot="text-body"><p>Real <strong>body</strong>.</p></div></shreddit-post>
            <template id="B:0"></template>
            <div hidden id="S:0"><shreddit-comment author="writer" thingid="t1_def">
            <div slot="comment">First reply</div>
            <shreddit-comment author="second" thingid="t1_ghi">
            <div slot="comment">Nested reply</div></shreddit-comment></shreddit-comment>
            <a href="/r/example/comments/abc/comment/ghi/">More replies</a></div>
            <script>$RC("B:0","S:0")</script>
        "#,
            &url,
        )
        .unwrap();
        assert_eq!(title.as_deref(), Some("Exact title"));
        assert!(markdown.contains("Real **body**."));
        assert!(markdown.contains("## Comments Section\n\n[writer](/user/writer/)"));
        assert!(markdown.contains("[Comment](/r/example/comments/abc/comment/def/)"));
        assert!(markdown.contains(
            "[More replies](https://www.reddit.com/r/example/comments/abc/comment/ghi/)"
        ));
        assert_eq!(markdown.matches("Nested reply").count(), 1);
    }

    #[test]
    fn classic_and_current_comment_links_render_equivalent_markdown() {
        let post = Url::parse("https://www.reddit.com/r/example/comments/abc/title/").unwrap();
        let modern = r#"<shreddit-post post-title="Example"><div slot="text-body">Article.</div></shreddit-post>
            <shreddit-comment author="writer" thingid="t1_def"><div slot="comment">First reply.</div></shreddit-comment>
            <a href="/r/example/comments/abc/comment/ghi/">More replies</a>"#;
        let classic = r#"<div class="thing link"><h1>Example</h1><div class="usertext-body">Article.</div></div>
            <div class="thing comment" data-author="writer" data-fullname="t1_def"
                data-permalink="https://old.reddit.com/r/Example/comments/abc/title/DEF/?context=3">
                <div class="entry"><div class="usertext"><div class="usertext-body">First reply.</div></div></div>
            </div>
            <shreddit-comment author="writer" thingid="t1_def"><div slot="comment">Repeated reply.</div></shreddit-comment>
            <a href="https://old.reddit.com/r/example/comments/abc/title/ghi/?context=3">More replies</a>
            <a href="/r/example/comments/abc/comment/ghi/">More replies</a>
            <a href="/r/example/comments/another/title/ghi/">More replies</a>"#;
        assert_eq!(
            render(modern, &post).unwrap(),
            render(classic, &post).unwrap()
        );
    }

    #[test]
    fn normalizes_comment_requests_without_changing_their_query_or_post_links() {
        for initial in [
            "https://old.reddit.com/r/Example/comments/abc/title/DEF/?context=3&sort=top",
            "https://www.reddit.com/r/example/comments/abc/comment/def/?context=3&sort=top",
        ] {
            let mut url = Url::parse(initial).unwrap();
            normalize_comment_url(&mut url);
            assert_eq!(
                url.as_str(),
                "https://www.reddit.com/r/example/comments/abc/comment/def/?context=3&sort=top"
            );
        }
        let post = "https://old.reddit.com/r/example/comments/abc/title/?sort=top";
        let mut url = Url::parse(post).unwrap();
        normalize_comment_url(&mut url);
        assert_eq!(url.as_str(), post);
    }

    #[test]
    fn a_comment_request_requires_the_target_in_the_discussion_body() {
        let url = Url::parse("https://www.reddit.com/r/example/comments/abc/comment/def/").unwrap();
        let source = r#"<shreddit-post post-title="Example"><div slot="text-body">Article.</div></shreddit-post>
            <shreddit-comment author="other" thingid="t1_ghi"><div slot="comment">Other reply.</div></shreddit-comment>
            <a href="/r/example/comments/abc/comment/def/">More replies</a>"#;
        assert_eq!(
            render(source, &url).unwrap_err().code,
            "REDDIT_REPLY_BRANCH_UNAVAILABLE"
        );
    }

    #[test]
    fn reads_listing_links_and_rejects_challenge_pages() {
        let url = Url::parse("https://www.reddit.com/r/example/new/").unwrap();
        let (_, markdown) = render(
            r#"
            <shreddit-post permalink="/r/example/comments/abc/title/"></shreddit-post>
            <shreddit-post is-promoted permalink="/r/example/comments/ad/title/"></shreddit-post>
        "#,
            &url,
        )
        .unwrap();
        assert_eq!(
            markdown,
            "[Post](https://www.reddit.com/r/example/comments/abc/title/)"
        );
        let error = render("<title>Client Challenge</title>", &url).unwrap_err();
        assert_eq!(error.code, "REDDIT_POST_BLOCKED");
    }

    #[test]
    fn reports_a_verification_form_with_a_generic_reddit_title() {
        let form = r#"<title>Reddit</title><main><form method="get">
            <input type="hidden" name="challenge-response"></form></main>"#;
        let url = Url::parse("https://www.reddit.com/r/example/new/").unwrap();
        assert_eq!(render(form, &url).unwrap_err().code, "REDDIT_POST_BLOCKED");

        let listing = format!(
            r#"{form}<shreddit-post permalink="/r/example/comments/abc/title/"></shreddit-post>"#
        );
        let (_, markdown) = render(&listing, &url).unwrap();
        assert!(markdown.contains("/r/example/comments/abc/title/"));
    }

    #[test]
    fn reads_posts_whose_titles_discuss_captchas() {
        let url = Url::parse("https://www.reddit.com/r/example/comments/abc/title/").unwrap();
        let article = r#"<title>How CAPTCHAs work</title><shreddit-post post-title="How CAPTCHAs work">
            <div slot="text-body"><p>Article content.</p></div></shreddit-post>"#;
        let (_, markdown) = render(article, &url).unwrap();
        assert!(markdown.contains("Article content."));
    }

    #[test]
    fn limits_the_reddit_proxy_to_fixed_https_hosts() {
        assert!(supports(
            &Url::parse("https://old.reddit.com/r/rust/").unwrap()
        ));
        for url in [
            "http://www.reddit.com/",
            "https://www.reddit.com:8443/",
            "https://www.reddit.com.invalid/",
            "https://name@www.reddit.com/",
        ] {
            assert!(!supports(&Url::parse(url).unwrap()));
        }
    }

    #[test]
    fn identifies_reddit_login_redirects_without_treating_posts_as_login_pages() {
        for url in [
            "https://old.reddit.com/login/?dest=%2Fr%2Frust%2Fnew%2F",
            "https://www.reddit.com/login",
        ] {
            assert!(is_login_page(&Url::parse(url).unwrap()));
        }
        for url in [
            "https://www.reddit.com/r/rust/comments/abc/login/",
            "https://example.org/login/",
        ] {
            assert!(!is_login_page(&Url::parse(url).unwrap()));
        }
    }
}
