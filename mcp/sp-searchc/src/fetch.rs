use std::{
    collections::VecDeque,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

use encoding_rs::Encoding;
use htmd::{
    HtmlToMarkdown,
    element_handler::{Element, HandlerResult, Handlers},
    options::{BulletListMarker, Options},
};
use regex::Regex;
use reqwest::{
    Client, Method, StatusCode, Url,
    header::{CONTENT_TYPE, COOKIE, SET_COOKIE, USER_AGENT},
};
use rmcp::schemars::{self, JsonSchema};
use scraper::{Html, Selector};
use serde::Deserialize;

use crate::{
    challenge,
    network::{self, Failure},
    reddit,
};

const PAGE_CHARS: usize = 40_000;
pub(crate) const MAX_PAGE_CHARS: usize = 120_000;
const MAX_DOCUMENT_BYTES: usize = 2 * 1024 * 1024;
/// Pages kept for offset continuation, matching `KEPT_PAGES` in `server.py`.
const CACHE_PAGES: usize = 16;
const CACHE_TTL: Duration = Duration::from_secs(120);
/// Solver rounds after the first load, so a page is loaded at most three times.
const CHALLENGE_ROUNDS: usize = 2;

// Fallbacks for sites that block a fetch, mirroring `fetch.py`. Only the public fetch uses them.
/// Seconds for a whole fetch, including the fallback agents.
const FETCH_SECONDS: Duration = Duration::from_secs(30);
/// A page with scripts, less text and fewer links than this may be a bot check that answers like a page.
const SPARSE: usize = 1000;
const SPARSE_LINKS: usize = 10;
/// 202 and 405 are AWS WAF's challenge and CAPTCHA.
const REFUSALS: [u16; 5] = [202, 401, 403, 405, 429];
/// Anubis and Akamai, which answer 200.
const BOT_MARKS: [&str; 2] = ["id=\"anubis_version\"", "id=\"sec-if-cpt-container\""];
const PRIMARY_AGENT: &str = network::BROWSER_AGENT;
/// Headers a Safari navigation sends, applied alongside the browser user agent.
const BROWSER_HEADERS: [(&str, &str); 7] = [
    (
        "accept",
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    ),
    ("accept-language", "en-US,en;q=0.9"),
    ("accept-encoding", "gzip, deflate, br, zstd"),
    ("upgrade-insecure-requests", "1"),
    ("sec-fetch-dest", "document"),
    ("sec-fetch-mode", "navigate"),
    ("sec-fetch-site", "none"),
];
/// The link previews of Slack and iMessage.
const FALLBACK_AGENTS: [&str; 2] = [
    "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_11_1) AppleWebKit/601.2.4 (KHTML, like Gecko) Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0",
];

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Args {
    url: String,
    offset: Option<usize>,
    #[schemars(range(min = 1, max = 120_000))]
    max_characters: Option<usize>,
}

type CachedPage = (Url, Instant, Arc<Document>);

struct Document {
    header: String,
    body: String,
    characters: usize,
    page_starts: Vec<usize>,
}

impl Document {
    fn new(header: String, body: String) -> Self {
        let mut page_starts = Vec::new();
        let characters = if body.is_ascii() {
            body.len()
        } else {
            let mut characters = 0;
            for (index, _) in body.char_indices() {
                if characters % PAGE_CHARS == 0 {
                    page_starts.push(index);
                }
                characters += 1;
            }
            characters
        };
        Self {
            header,
            body,
            characters,
            page_starts,
        }
    }

    fn byte_index(&self, offset: usize) -> usize {
        if offset == self.characters {
            return self.body.len();
        }
        if self.page_starts.is_empty() {
            return offset;
        }
        let base = self.page_starts[offset / PAGE_CHARS];
        let within_page = self.body[base..]
            .char_indices()
            .nth(offset % PAGE_CHARS)
            .expect("character offset within indexed document")
            .0;
        base + within_page
    }

    fn page(&self, offset: usize, max_characters: usize) -> Result<String, Failure> {
        let total = self.characters;
        if offset >= total {
            return Err(Failure::new("FETCH_OFFSET_OUT_OF_RANGE"));
        }
        let end = total.min(offset + max_characters);
        let chunk = &self.body[self.byte_index(offset)..self.byte_index(end)];
        let header = if offset == 0 {
            self.header.as_str()
        } else {
            ""
        };
        let mut part = String::with_capacity(header.len() + chunk.len());
        part.push_str(header);
        part.push_str(chunk);
        if end < total {
            part.push_str(&format!(
                "\n[Characters {offset}-{end} of {total}. Use offset={end} to continue]"
            ));
        }
        Ok(part)
    }
}

#[derive(Clone, Default)]
pub(crate) struct PageCache(Arc<Mutex<VecDeque<CachedPage>>>);

impl PageCache {
    fn get(&self, url: &Url) -> Option<Arc<Document>> {
        self.0
            .lock()
            .expect("page cache lock")
            .iter()
            .find(|(key, since, _)| key == url && since.elapsed() < CACHE_TTL)
            .map(|(_, _, text)| text.clone())
    }

    fn insert(&self, url: Url, text: Arc<Document>) {
        let mut pages = self.0.lock().expect("page cache lock");
        pages.retain(|(key, since, _)| *key != url && since.elapsed() < CACHE_TTL);
        if pages.len() >= CACHE_PAGES {
            pages.pop_front();
        }
        pages.push_back((url, Instant::now(), text));
    }
}

pub(crate) async fn run(
    client: &Client,
    reddit_client: &Client,
    cache: &PageCache,
    args: Args,
) -> Result<String, Failure> {
    let max_characters = args.max_characters.unwrap_or(PAGE_CHARS);
    if !(1..=MAX_PAGE_CHARS).contains(&max_characters) {
        return Err(Failure::new("FETCH_PAGE_SIZE_INVALID"));
    }
    let mut url = network::public_url(&args.url)?;
    url.set_fragment(None);
    let is_reddit = reddit::supports(&url);
    if is_reddit {
        reddit::normalize_comment_url(&mut url);
    }
    let client = if is_reddit { reddit_client } else { client };
    let offset = args.offset.unwrap_or(0);
    let document = if offset > 0 {
        cache
            .get(&url)
            .ok_or_else(|| Failure::new("FETCH_CONTINUATION_EXPIRED"))?
    } else {
        let text = Arc::new(fetch(client, url.clone(), is_reddit).await?);
        if text.characters > max_characters {
            cache.insert(url, text.clone());
        }
        text
    };
    document.page(offset, max_characters)
}

/// The request a page is loaded with: the fetch itself, or the navigation a bot check triggers.
struct Attempt {
    method: Method,
    url: Url,
    body: Option<String>,
    content_type: Option<String>,
    cookies: Vec<(String, String)>,
}

impl Attempt {
    fn new(url: Url) -> Self {
        Self {
            method: Method::GET,
            url,
            body: None,
            content_type: None,
            cookies: Vec::new(),
        }
    }

    fn follow(mut self, navigation: challenge::Navigation) -> Self {
        self.method = navigation.method;
        self.url = navigation.url;
        self.body = navigation.body;
        self.content_type = navigation.content_type;
        for (name, value) in navigation.cookies {
            self.set_cookie(name, value);
        }
        self
    }

    fn set_cookie(&mut self, name: String, value: String) {
        if let Some(index) = self.cookies.iter().position(|(key, _)| key == &name) {
            self.cookies[index].1 = value;
        } else {
            self.cookies.push((name, value));
        }
    }
}

/// One loaded response: where it ended up, and the page it carries.
pub(crate) struct Loaded {
    url: Url,
    mime: String,
    status: u16,
    pub(crate) source: String,
    scripted: bool,
    /// `Set-Cookie` pairs from this response, replayed on the next request like a session would.
    cookies: Vec<(String, String)>,
}

impl Loaded {
    fn new(url: Url, content_type: &str, source: String) -> Self {
        let mime = content_type
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        Self {
            url,
            mime,
            status: 200,
            scripted: contains_ignore_ascii_case(&source, "<script"),
            source,
            cookies: Vec::new(),
        }
    }

    fn html(&self) -> bool {
        matches!(self.mime.as_str(), "text/html" | "application/xhtml+xml")
    }

    fn text(&self) -> Result<(Option<String>, String), Failure> {
        if self.html() {
            return html(&self.source);
        }
        // Any other textual body is returned as-is, like `fetch.py` does for non-HTML pages.
        let textual = self.mime.starts_with("text/")
            || ["json", "xml", "javascript"]
                .iter()
                .any(|kind| self.mime.ends_with(kind));
        if textual {
            Ok((None, self.source.clone()))
        } else {
            Err(Failure::new("FETCH_CONTENT_TYPE_UNSUPPORTED"))
        }
    }
}

/// Error codes a load reports, so the web fetch and the listing filter keep their own vocabulary.
pub(crate) struct LoadCodes {
    timeout: &'static str,
    unreachable: &'static str,
    http: &'static str,
    login: Option<&'static str>,
}

impl LoadCodes {
    fn fetch(is_reddit: bool) -> Self {
        Self {
            timeout: "FETCH_TIMEOUT",
            unreachable: "FETCH_UPSTREAM_UNREACHABLE",
            http: "FETCH_UPSTREAM_HTTP",
            login: is_reddit.then_some("REDDIT_POST_BLOCKED"),
        }
    }

    pub(crate) fn filter() -> Self {
        Self {
            timeout: "REDDIT_PAGE_UNREACHABLE",
            unreachable: "REDDIT_PAGE_UNREACHABLE",
            http: "REDDIT_PAGE_HTTP",
            login: Some("REDDIT_PAGE_BLOCKED"),
        }
    }
}

async fn fetch(client: &Client, url: Url, is_reddit: bool) -> Result<Document, Failure> {
    // Try the browser UA first, then link-preview agents on a refusal, like `fetch.py` does for
    // both public pages and Reddit: Reddit answers a refused `fetch` better to a crawler UA.
    let deadline = Instant::now() + FETCH_SECONDS;
    let mut best: Option<Document> = None;
    let mut refusal: Option<Failure> = None;
    match fetch_once(client, &url, PRIMARY_AGENT, deadline, is_reddit).await {
        AttemptOutcome::Page(document, sparse) => {
            // A sparse page is a plausible JavaScript app for the web; a Reddit post is complete.
            if !(sparse && !is_reddit) {
                return Ok(document);
            }
            best = Some(document);
        }
        AttemptOutcome::Blocked(failure) => refusal = Some(failure),
        AttemptOutcome::Failed(failure) => return Err(failure),
    }
    for agent in FALLBACK_AGENTS {
        if let AttemptOutcome::Page(document, _) =
            fetch_once(client, &url, agent, deadline, is_reddit).await
            && best
                .as_ref()
                .is_none_or(|current| document.characters > current.characters)
        {
            return Ok(document);
        }
    }
    best.map_or_else(
        || Err(refusal.unwrap_or_else(|| Failure::new("FETCH_UPSTREAM_UNREACHABLE"))),
        Ok,
    )
}

enum AttemptOutcome {
    Page(Document, bool),
    Blocked(Failure),
    Failed(Failure),
}

async fn fetch_once(
    client: &Client,
    url: &Url,
    agent: &str,
    deadline: Instant,
    is_reddit: bool,
) -> AttemptOutcome {
    let kind = if agent == PRIMARY_AGENT {
        "browser"
    } else {
        "crawler"
    };
    let (page, shown) = match load_page(
        client,
        url.clone(),
        LoadCodes::fetch(is_reddit),
        Some(deadline),
        Some(agent),
        &mut Vec::new(),
    )
    .await
    {
        Ok(pair) => pair,
        Err(error) => {
            tracing::info!(
                operation = "fetch",
                phase = "attempt",
                agent = kind,
                result = "error",
                code = error.code,
                status = ?error.status,
                reddit = is_reddit,
                target = %log_target(url)
            );
            return blocked(error);
        }
    };
    if REFUSALS.contains(&page.status) || BOT_MARKS.iter().any(|mark| page.source.contains(mark)) {
        let failure = StatusCode::from_u16(page.status).ok().map_or_else(
            || Failure::new("FETCH_UPSTREAM_HTTP"),
            |status| Failure {
                code: "FETCH_UPSTREAM_HTTP",
                status: Some(status),
            },
        );
        tracing::info!(
            operation = "fetch",
            phase = "attempt",
            agent = kind,
            result = "blocked",
            status = page.status,
            reddit = is_reddit,
            target = %log_target(url)
        );
        return AttemptOutcome::Blocked(failure);
    }
    let rendered = if is_reddit && page.html() {
        reddit::render(&page.source, &page.url)
    } else {
        page.text()
    };
    let (title, body) = match rendered {
        Ok(parts) => parts,
        Err(error) => return AttemptOutcome::Failed(error),
    };
    // Short scripted pages look the same as JavaScript apps; another user agent may do better.
    let sparse = page.html()
        && page.scripted
        && body.chars().count() < SPARSE
        && links(&page.source) < SPARSE_LINKS;
    match to_document(title, body, shown.as_ref().unwrap_or(&page.url)) {
        Ok(document) => AttemptOutcome::Page(document, sparse),
        Err(error) => AttemptOutcome::Failed(error),
    }
}

/// A refusal status means another agent may get through; anything else fails the fetch.
fn blocked(error: Failure) -> AttemptOutcome {
    if error.code == "FETCH_UPSTREAM_HTTP"
        && error
            .status
            .is_some_and(|status| REFUSALS.contains(&status.as_u16()))
    {
        AttemptOutcome::Blocked(error)
    } else {
        AttemptOutcome::Failed(error)
    }
}

/// A URL safe for logs: scheme, host and path only. Query strings, fragments and credentials are
/// dropped per the project log convention (doc/http-mode.md:83), so no search terms or tokens leak.
fn log_target(url: &Url) -> String {
    let mut clean = url.clone();
    clean.set_query(None);
    clean.set_fragment(None);
    if clean.password().is_some() {
        let _ = clean.set_password(None);
    }
    if !clean.username().is_empty() {
        let _ = clean.set_username("");
    }
    clean.to_string()
}

/// How many links lead to other pages, like `links` in `fetch.py`. A bot check has next to none.
fn links(source: &str) -> usize {
    static ANCHORS: std::sync::LazyLock<Selector> =
        std::sync::LazyLock::new(|| Selector::parse("a[href]").expect("anchor selector"));
    Html::parse_document(source)
        .select(&ANCHORS)
        .filter(|anchor| {
            let href = anchor
                .value()
                .attr("href")
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            !href.is_empty()
                && !href.starts_with('#')
                && !href.starts_with("javascript:")
                && !href.starts_with("mailto:")
                && !href.starts_with("tel:")
        })
        .count()
}

/// Load a page, following the navigation a bot check triggers, and remember the requested URL.
///
/// `jar` carries cookies between requests: it seeds the first request and receives the session
/// cookies afterwards, so a later request (for example a listing's next page) keeps the challenge
/// session. Callers that want a fresh session pass an empty vector.
pub(crate) async fn load_page(
    client: &Client,
    url: Url,
    codes: LoadCodes,
    deadline: Option<Instant>,
    agent: Option<&str>,
    jar: &mut Vec<(String, String)>,
) -> Result<(Loaded, Option<Url>), Failure> {
    let mut attempt = Attempt::new(url);
    attempt.cookies = jar.clone();
    let mut shown: Option<Url> = None;
    for round in 0..=CHALLENGE_ROUNDS {
        let page = load(client, &attempt, &codes, deadline, agent).await?;
        for (name, value) in &page.cookies {
            attempt.set_cookie(name.clone(), value.clone());
        }
        if page.html() && page.scripted && round < CHALLENGE_ROUNDS && is_empty(&page.text()) {
            match challenge::solve(&page.url, &page.source).await {
                Ok(Some(navigation)) => {
                    // Report the requested page, not the bot check's.
                    shown.get_or_insert_with(|| page.url.clone());
                    attempt = attempt.follow(navigation);
                    continue;
                }
                Ok(None) => {}
                Err(error) => tracing::warn!(
                    operation = "fetch",
                    phase = "challenge",
                    result = "error",
                    code = error.code
                ),
            }
        }
        *jar = attempt.cookies;
        return Ok((page, shown));
    }
    unreachable!("the final challenge round returns the page")
}

async fn load(
    client: &Client,
    attempt: &Attempt,
    codes: &LoadCodes,
    deadline: Option<Instant>,
    agent: Option<&str>,
) -> Result<Loaded, Failure> {
    let mut request = client.request(attempt.method.clone(), attempt.url.clone());
    if let Some(body) = &attempt.body {
        request = request.body(body.clone());
    }
    if let Some(content_type) = &attempt.content_type {
        request = request.header(CONTENT_TYPE, content_type);
    }
    if let Some(agent) = agent {
        request = request.header(USER_AGENT, agent);
        // The browser attempt also sends the headers a Safari navigation carries, matching
        // `fetch.py`'s impersonation; crawler fallbacks stay UA-only, as in `fetch.py`.
        if agent == PRIMARY_AGENT {
            for (name, value) in BROWSER_HEADERS {
                request = request.header(name, value);
            }
        }
    }
    if !attempt.cookies.is_empty() {
        request = request.header(COOKIE, cookie_line(&attempt.cookies));
    }
    if let Some(deadline) = deadline {
        // A zero timeout means no limit, so keep at least a millisecond.
        let remaining = deadline.saturating_duration_since(Instant::now());
        request = request.timeout(remaining.max(Duration::from_millis(1)));
    }
    let response = request.send().await.map_err(|error| {
        Failure::new(if error.is_timeout() {
            codes.timeout
        } else {
            codes.unreachable
        })
    })?;
    let status = response.status().as_u16();
    network::check_status(&response, codes.http)?;
    let url = response.url().clone();
    if let Some(code) = codes.login
        && reddit::is_login_page(&url)
    {
        return Err(Failure::new(code));
    }
    let cookies = response
        .headers()
        .get_all(SET_COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(cookie_pair)
        .collect();
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|header| header.to_str().ok())
        .unwrap_or("text/html")
        .to_owned();
    let bytes = network::bytes_truncated(response, network::MAX_BODY).await?;
    let mut page = Loaded::new(url, &content_type, decode(&content_type, &bytes));
    page.status = status;
    page.cookies = cookies;
    Ok(page)
}

/// The name and value of a `Set-Cookie` header, without its attributes.
fn cookie_pair(header: &str) -> Option<(String, String)> {
    let (name, value) = header.split(';').next()?.trim().split_once('=')?;
    (!name.is_empty()).then(|| (name.to_owned(), value.to_owned()))
}

fn cookie_line(cookies: &[(String, String)]) -> String {
    cookies
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn is_empty(text: &Result<(Option<String>, String), Failure>) -> bool {
    text.as_ref().is_ok_and(|(_, body)| body.trim().is_empty())
}

fn contains_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack
        .as_bytes()
        .windows(needle.len())
        .any(|window| window.eq_ignore_ascii_case(needle.as_bytes()))
}

fn to_document(title: Option<String>, body: String, url: &Url) -> Result<Document, Failure> {
    if body.trim().is_empty() {
        return Err(Failure::new("FETCH_EMPTY_PAGE"));
    }
    if body.len() > MAX_DOCUMENT_BYTES {
        return Err(Failure::new("FETCH_DOCUMENT_TOO_LARGE"));
    }
    let heading = title.map_or_else(String::new, |title| format!("# {title}\n"));
    Ok(Document::new(format!("{heading}{url}\n\n"), body))
}

fn decode(content_type: &str, bytes: &[u8]) -> String {
    let charset = content_type.split(';').skip(1).find_map(|param| {
        let (name, value) = param.trim().split_once('=')?;
        name.eq_ignore_ascii_case("charset")
            .then_some(value.trim().trim_matches('"'))
    });
    if let Some(encoding) = charset.and_then(|label| Encoding::for_label(label.as_bytes())) {
        return encoding.decode_without_bom_handling(bytes).0.into_owned();
    }
    // Like `fetch.py`: keep UTF-8 when the bytes are valid, or when only the tail is an incomplete
    // sequence (a truncation split a character). Otherwise fall back to Latin-1.
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(error) if error.error_len().is_none() => {
            // Incomplete final sequence: decode lossily so the readable prefix stays UTF-8.
            String::from_utf8_lossy(bytes).into_owned()
        }
        Err(_) => encoding_rs::WINDOWS_1252
            .decode_without_bom_handling(bytes)
            .0
            .into_owned(),
    }
}

#[cfg(test)]
fn render(
    url: &Url,
    content_type: &str,
    bytes: &[u8],
    is_reddit: bool,
) -> Result<Document, Failure> {
    let page = Loaded::new(url.clone(), content_type, decode(content_type, bytes));
    let (title, body) = if is_reddit && page.html() {
        reddit::render(&page.source, url)?
    } else {
        page.text()?
    };
    to_document(title, body, url)
}

fn title(document: &Html) -> Option<String> {
    ["title", "h1"].iter().find_map(|tag| {
        let selector = Selector::parse(tag).expect("valid title selector");
        let text = document
            .select(&selector)
            .next()?
            .text()
            .collect::<String>();
        let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
        (!normalized.is_empty()).then(|| normalized.chars().take(300).collect())
    })
}

fn inline_code(handlers: &dyn Handlers, element: &Element) -> Option<HandlerResult> {
    if element
        .node
        .parent()
        .is_some_and(|parent| parent.tag_name() == Some("pre"))
    {
        return handlers.fallback(element);
    }
    Some(handlers.walk_children(element.node, element.context))
}

fn ordered_list(handlers: &dyn Handlers, element: &Element) -> Option<HandlerResult> {
    let result = handlers.walk_children_content(element.node, element.context);
    let result = result.trim();
    (!result.is_empty()).then(|| format!("\n\n{result}\n\n").into())
}

fn list_item(handlers: &dyn Handlers, element: &Element) -> Option<HandlerResult> {
    if !element
        .node
        .parent()
        .is_some_and(|parent| parent.tag_name() == Some("ol"))
    {
        return handlers.fallback(element);
    }
    let content = handlers.walk_children_content(element.node, element.context);
    Some(format!("\n- {}", content.trim()).into())
}

fn compact_table(handlers: &dyn Handlers, element: &Element) -> Option<HandlerResult> {
    let mut table = handlers.fallback(element)?;
    if !table.markdown_translated {
        return Some(table);
    }
    let mut content = String::new();
    for line in table.content.split_inclusive('\n') {
        if line.starts_with('|') {
            compact_row(line, &mut content);
        } else {
            content.push_str(line);
        }
    }
    table.content = content;
    Some(table)
}

fn compact_row(line: &str, output: &mut String) {
    let mut start = 0;
    for (index, _) in line.match_indices('|') {
        if line[..index].ends_with('\\') {
            continue;
        }
        if start != 0 {
            output.push_str(line[start..index].trim_end_matches(' '));
            output.push(' ');
        }
        output.push('|');
        start = index + 1;
    }
    output.push_str(&line[start..]);
}

pub(crate) fn markdown_converter() -> HtmlToMarkdown {
    HtmlToMarkdown::builder()
        .options(Options {
            bullet_list_marker: BulletListMarker::Dash,
            ul_bullet_spacing: 1,
            ..Options::default()
        })
        .skip_tags(vec![
            "script", "style", "noscript", "template", "nav", "footer", "svg", "aside", "button",
            "select", "textarea", "object", "iframe", "canvas",
        ])
        .add_handler(vec!["code"], inline_code)
        .add_handler(vec!["ol"], ordered_list)
        .add_handler(vec!["li"], list_item)
        .add_handler(vec!["table"], compact_table)
        .add_handler(vec!["img"], decorative_image)
        .build()
}

/// Drop images that only decorate a page (empty alt, icon sprites); keep images with real alt text.
fn decorative_image(handlers: &dyn Handlers, element: &Element) -> Option<HandlerResult> {
    let alt = element
        .node
        .attr("alt")
        .map(|value| value.to_string())
        .unwrap_or_default();
    if alt.trim().is_empty() {
        return None;
    }
    handlers.fallback(element)
}

/// Remove heading/paragraph self-anchors (`[text](#x)`) and Word conversion markers (`¶`), like `fetch.py`.
fn strip_anchors(markdown: String) -> String {
    let mut output = String::with_capacity(markdown.len());
    for (index, line) in markdown.split('\n').enumerate() {
        if index > 0 {
            output.push('\n');
        }
        let line = if line
            .chars()
            .all(|character| character == '¶' || character.is_whitespace())
        {
            String::new()
        } else {
            let line = SELF_LINK.replace_all(line, "$1");
            ESCAPED_IMAGE.replace_all(&line, "").into_owned()
        };
        let line = line.replace('¶', "");
        output.push_str(line.trim_end());
    }
    output
}

static SELF_LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[([^\]]*)\]\(#[^)]*\)").unwrap());
static ESCAPED_IMAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"!\\\[[^\]]*\\\]\([^)]*\)\s*").unwrap());

fn main_content(document: &Html) -> Option<scraper::ElementRef<'_>> {
    let select = |tag| Selector::parse(tag).expect("valid content selector");
    let main = select("main");
    let article = select("article");
    let mut elements = document.select(&main).peekable();
    if elements.peek().is_none() {
        elements = document.select(&article).peekable();
    }
    let first = elements.next()?;
    elements.next().is_none().then_some(first)
}

fn html(source: &str) -> Result<(Option<String>, String), Failure> {
    // Re-order React streamed chunks for every HTML page, like `place_streamed` in `fetch.py`.
    let document = reddit::parse(source);
    let selector = Selector::parse("body").expect("valid body selector");
    let converter = markdown_converter();
    let render = |element: scraper::ElementRef<'_>| {
        converter
            .convert(element.inner_html().as_str())
            .map_err(|_| Failure::new("FETCH_MARKDOWN_FAILED"))
    };
    // A bot check has no body yet: the solver turns it into a navigation first.
    let whole = document
        .select(&selector)
        .next()
        .map(render)
        .transpose()?
        .unwrap_or_default();
    let readable = main_content(&document)
        .map(render)
        .transpose()?
        .filter(|main| main.chars().count() > whole.chars().count() / 2);
    Ok((title(&document), strip_anchors(readable.unwrap_or(whole))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_headers_and_gfm_tables() {
        let url = Url::parse("https://example.org/page").unwrap();
        let source = "<h1>帖子标题</h1><nav>导航</nav><p>正文内容</p><table><tr><th>Model</th><th>RAM</th></tr><tr><td>A</td><td>8</td></tr></table><h2>Comments</h2><p>Reply</p>";
        let result = render(&url, "text/html; charset=utf-8", source.as_bytes(), false).unwrap();
        assert_eq!(result.header, "# 帖子标题\nhttps://example.org/page\n\n");
        let result = result.body;
        assert!(result.contains("正文内容") && result.contains("Reply"));
        assert!(
            result.contains("| Model | RAM |") && result.contains("| ----- | --- |"),
            "{result}"
        );
        assert!(!result.contains("导航"));
    }

    #[test]
    fn compacts_wide_tables_without_changing_cell_content() {
        let source = format!(
            "<table><tr><th>Domain</th><th>Registry</th></tr>{}<tr><td>wide</td><td>{}</td></tr></table>",
            "<tr><td><a href='/domain'>Example</a></td><td>A | B</td></tr>".repeat(100),
            "a".repeat(500)
        );
        let (_, text) = html(&source).unwrap();
        assert_eq!(
            text.matches("| [Example](/domain) | A \\| B |").count(),
            100
        );
        assert!(text.contains(&"a".repeat(500)));
        assert!(text.len() < 5_000, "Table has {} bytes", text.len());
    }

    #[test]
    fn pagination_uses_unicode_points_without_changing_text() {
        let text = format!("{}尾页", "🦀".repeat(PAGE_CHARS));
        let document = Document::new("header\n\n".into(), text.clone());
        let first = document.page(0, PAGE_CHARS).unwrap();
        let (first, marker) = first.rsplit_once('\n').unwrap();
        assert_eq!(
            marker,
            "[Characters 0-40000 of 40002. Use offset=40000 to continue]"
        );
        let first = first.strip_prefix("header\n\n").unwrap();
        assert_eq!(
            format!("{first}{}", document.page(PAGE_CHARS, PAGE_CHARS).unwrap()),
            text
        );
        assert_eq!(document.page(39_999, 3).unwrap(), "🦀尾页");
        assert!(document.page(PAGE_CHARS + 2, PAGE_CHARS).is_err());
    }

    #[test]
    fn larger_pages_keep_the_same_ascii_bytes() {
        let text = "x".repeat(120_001);
        let document = Document::new("header\n\n".into(), text.clone());
        let first = document.page(0, MAX_PAGE_CHARS).unwrap();
        let (first, marker) = first.rsplit_once('\n').unwrap();
        assert_eq!(
            marker,
            "[Characters 0-120000 of 120001. Use offset=120000 to continue]"
        );
        let first = first.strip_prefix("header\n\n").unwrap();
        assert_eq!(
            format!(
                "{first}{}",
                document.page(MAX_PAGE_CHARS, MAX_PAGE_CHARS).unwrap()
            ),
            text
        );
    }

    #[tokio::test]
    async fn a_legacy_comment_url_continues_the_same_cached_page() {
        let canonical =
            Url::parse("https://www.reddit.com/r/example/comments/abc/comment/def/?context=3")
                .unwrap();
        let legacy = "https://old.reddit.com/r/example/comments/abc/title/def/?context=3";
        let cache = PageCache::default();
        cache.insert(
            canonical,
            Arc::new(Document::new(String::new(), "A reply.".into())),
        );
        let client = network::public_client().unwrap();
        let args = Args {
            url: legacy.into(),
            offset: Some(2),
            max_characters: None,
        };
        assert_eq!(run(&client, &client, &cache, args).await.unwrap(), "reply.");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn solves_a_bot_check_and_keeps_the_requested_url() {
        use std::os::unix::fs::PermissionsExt;

        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let solver =
            std::env::temp_dir().join(format!("sp-searchc-solver-{}", uuid::Uuid::new_v4()));
        std::fs::write(
            &solver,
            format!(
                "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{{\"method\":\"GET\",\"url\":\"http://{address}/unlocked\",\"cookie\":\"session=abc\"}}'\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&solver, std::fs::Permissions::from_mode(0o755)).unwrap();
        challenge::override_solver(Some(solver));
        let server = tokio::spawn(answer(listener));
        let client = Client::builder().no_proxy().build().unwrap();
        let url = Url::parse(&format!("http://{address}/page")).unwrap();
        let document = fetch(&client, url, false).await.unwrap();
        challenge::override_solver(None);
        assert!(
            document.body.contains("Unlocked page."),
            "{}",
            document.body
        );
        assert!(document.header.contains("/page"), "{}", document.header);
        assert_eq!(server.await.unwrap(), ["", "gate=1; session=abc"]);
    }

    #[cfg(unix)]
    async fn answer(listener: tokio::net::TcpListener) -> Vec<String> {
        use tokio::io::AsyncWriteExt;

        const CHECK: &str = "<html><head><title>Client Challenge</title></head><body><script>go()</script></body></html>";
        const UNLOCKED: &str =
            "<html><head><title>Unlocked</title></head><body><p>Unlocked page.</p></body></html>";
        let mut cookies = Vec::new();
        for body in [CHECK, UNLOCKED] {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = request_line(&mut socket).await;
            let cookie = request
                .lines()
                .find(|line| line.to_ascii_lowercase().starts_with("cookie:"))
                .map(|line| line[7..].trim().to_owned())
                .unwrap_or_default();
            cookies.push(cookie);
            let set_cookie = if body == CHECK {
                "set-cookie: gate=1; Path=/; HttpOnly\r\n"
            } else {
                ""
            };
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\n{set_cookie}connection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        }
        cookies
    }

    #[cfg(unix)]
    async fn request_line(socket: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;

        let mut buffer = Vec::new();
        let mut chunk = [0u8; 2048];
        loop {
            let read = socket.read(&mut chunk).await.unwrap();
            buffer.extend_from_slice(&chunk[..read]);
            if read == 0 || buffer.windows(4).any(|window| window == b"\r\n\r\n") {
                return String::from_utf8_lossy(&buffer).into_owned();
            }
        }
    }

    #[test]
    fn non_html_textual_bodies_are_returned_verbatim() {
        let url = Url::parse("https://example.org/data").unwrap();
        for (kind, body) in [
            ("text/plain; charset=utf-8", "plain text"),
            ("application/json", "{\"a\":1}"),
            ("application/ld+json", "{}"),
            ("application/xml", "<x/>"),
            ("application/javascript", "go()"),
            ("text/csv", "a,b"),
        ] {
            let page = Loaded::new(url.clone(), kind, body.to_owned());
            assert_eq!(page.text().unwrap(), (None, body.to_owned()), "{kind}");
        }
        let binary = Loaded::new(url, "application/octet-stream", "x".into());
        assert_eq!(
            binary.text().unwrap_err().code,
            "FETCH_CONTENT_TYPE_UNSUPPORTED"
        );
    }

    #[test]
    fn decode_uses_declared_charset_then_utf8_then_latin1() {
        assert_eq!(decode("text/html; charset=iso-8859-1", &[0xE9]), "é");
        // No declaration: valid UTF-8 is kept, invalid bytes fall back to Latin-1.
        let utf8 = "héllo".as_bytes();
        assert_eq!(decode("text/html", utf8), "héllo");
        assert_eq!(decode("text/html", &[0xE9, 0xFF]), "éÿ");
        // A truncation split the last multibyte character: the readable prefix stays UTF-8 with a
        // replacement tail, rather than switching the whole document to Latin-1.
        let split = [b'h', 0xC3]; // "hé" minus the final byte of "é" (0xA9)
        assert_eq!(decode("text/html", &split), "h\u{fffd}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn oversized_body_is_truncated_not_rejected() {
        use tokio::net::TcpListener;

        // A page whose HTML exceeds MAX_BODY still renders from its prefix, like fetch.py.
        let padding = "x".repeat(network::MAX_BODY + 4096);
        let body = format!(
            "<html><body><main><p>Kept.</p><noscript>{padding}</noscript></main></body></html>"
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = request_line(&mut socket).await;
            use tokio::io::AsyncWriteExt;
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(body.as_bytes()).await.unwrap();
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let url = Url::parse(&format!("http://{address}/big")).unwrap();
        let document = fetch(&client, url, false).await.unwrap();
        assert!(
            document.body.contains("Kept."),
            "{}",
            &document.body[..64.min(document.body.len())]
        );
        server.abort();
        let _ = server.await;
    }

    #[test]
    fn generic_html_places_streamed_chunks() {
        let source = r#"<html><body><main>
            <template id="B:0"></template>
            <div hidden id="S:0"><p>Chunk body</p></div>
            <script>$RC("B:0","S:0")</script>
        </main></body></html>"#;
        let (_, text) = html(source).unwrap();
        assert!(text.contains("Chunk body"), "{text}");
    }

    #[test]
    fn drops_decorative_images_but_keeps_meaningful_ones() {
        let source = r#"<main>
            <p><img src="/static/icons/circle.svg" alt=""> Status:
            ![](/static/icons/domain-generic.svg) Active</p>
            <p><img src="/plots/throughput.png" alt="Throughput chart"></p>
        </main>"#;
        let (_, text) = html(source).unwrap();
        assert!(!text.contains("/static/icons/"), "{text}");
        assert!(text.contains("Active"), "{text}");
        assert!(
            text.contains("[Throughput chart](/plots/throughput.png)"),
            "{text}"
        );
    }

    #[test]
    fn strips_self_anchors_and_pilcrows() {
        let source = r##"<main>
            <h2><a href="#abstract">Abstract</a></h2>
            <p>Body text.<a href="#section-abstract-1">¶</a></p>
        </main>"##;
        let (_, text) = html(source).unwrap();
        assert!(text.contains("## Abstract"), "{text}");
        assert!(!text.contains("(#abstract)"), "{text}");
        assert!(!text.contains('¶'), "{text}");
        assert!(text.contains("Body text."), "{text}");
    }

    #[test]
    fn log_target_drops_query_fragment_and_credentials() {
        let url = Url::parse(
            "https://www.reddit.com/r/rust/comments/abc/title/?sort=top&context=3&utm_source=x#frag",
        )
        .unwrap();
        assert_eq!(
            log_target(&url),
            "https://www.reddit.com/r/rust/comments/abc/title/"
        );
        let creds = Url::parse("https://user:secret@example.org/p?q=1").unwrap();
        assert_eq!(log_target(&creds), "https://example.org/p");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn retries_with_another_agent_after_a_refusal() {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut agents = Vec::new();
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = request_line(&mut socket).await;
                let preview =
                    request.contains("Slackbot") || request.contains("facebookexternalhit");
                agents.push(preview);
                let (status, body) = if preview {
                    (
                        "200 OK",
                        "<html><body><main><p>Preview agent page.</p></main></body></html>",
                    )
                } else {
                    ("403 Forbidden", "")
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                use tokio::io::AsyncWriteExt;
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            agents
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let url = Url::parse(&format!("http://{address}/page")).unwrap();
        let document = fetch(&client, url, false).await.unwrap();
        assert!(
            document.body.contains("Preview agent page."),
            "{}",
            document.body
        );
        assert_eq!(server.await.unwrap(), [false, true]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reddit_fetch_retries_a_refusal_with_a_crawler_agent() {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut agents = Vec::new();
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = request_line(&mut socket).await;
                let preview =
                    request.contains("Slackbot") || request.contains("facebookexternalhit");
                agents.push(preview);
                // The browser UA is refused; the crawler UA gets the real post.
                let (status, body) = if preview {
                    (
                        "200 OK",
                        "<html><body><shreddit-post post-title='Post'><div slot='text-body'><p>Body.</p></div></shreddit-post></body></html>",
                    )
                } else {
                    ("403 Forbidden", "")
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                use tokio::io::AsyncWriteExt;
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            agents
        });
        let client = Client::builder().no_proxy().build().unwrap();
        // A Reddit-shaped URL; is_reddit forces the Reddit renderer and error codes.
        let url = Url::parse(&format!("http://{address}/r/x/comments/abc/")).unwrap();
        let document = fetch(&client, url, true).await.unwrap();
        assert!(document.body.contains("Body."), "{}", document.body);
        assert_eq!(server.await.unwrap(), [false, true]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn keeps_session_cookies_between_loads_sharing_a_jar() {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut cookies = Vec::new();
            for page in ["/first", "/second"] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = request_line(&mut socket).await;
                let cookie = request
                    .lines()
                    .find(|line| line.to_ascii_lowercase().starts_with("cookie:"))
                    .map(|line| line[7..].trim().to_owned())
                    .unwrap_or_default();
                cookies.push(cookie);
                let set_cookie = if page == "/first" {
                    "set-cookie: sid=abc; Path=/\r\n"
                } else {
                    ""
                };
                let body = "<html><body><main><p>Body.</p></main></body></html>";
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\n{set_cookie}connection: close\r\n\r\n{body}",
                    body.len()
                );
                use tokio::io::AsyncWriteExt;
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            cookies
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let mut jar = Vec::new();
        let first = Url::parse(&format!("http://{address}/first")).unwrap();
        load_page(&client, first, LoadCodes::filter(), None, None, &mut jar)
            .await
            .unwrap();
        let second = Url::parse(&format!("http://{address}/second")).unwrap();
        load_page(&client, second, LoadCodes::filter(), None, None, &mut jar)
            .await
            .unwrap();
        // The second request carries the first page's Set-Cookie.
        assert_eq!(server.await.unwrap(), ["", "sid=abc"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn browser_attempt_sends_navigation_headers() {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = request_line(&mut socket).await.to_ascii_lowercase();
            let body = "<html><body><main><p>Body.</p></main></body></html>";
            let response = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            use tokio::io::AsyncWriteExt;
            socket.write_all(response.as_bytes()).await.unwrap();
            request
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let url = Url::parse(&format!("http://{address}/page")).unwrap();
        fetch(&client, url, false).await.unwrap();
        let request = server.await.unwrap();
        assert!(request.contains("accept: text/html"), "{request}");
        assert!(
            request.contains("upgrade-insecure-requests: 1"),
            "{request}"
        );
        assert!(request.contains("sec-fetch-mode: navigate"), "{request}");
    }
}
