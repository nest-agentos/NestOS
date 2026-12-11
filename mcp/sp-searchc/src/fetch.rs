use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use encoding_rs::Encoding;
use htmd::{
    HtmlToMarkdown,
    element_handler::{Element, HandlerResult, Handlers},
    options::{BulletListMarker, Options},
};
use reqwest::{Client, Url, header::CONTENT_TYPE};
use rmcp::schemars::{self, JsonSchema};
use scraper::{Html, Selector};
use serde::Deserialize;

use crate::{
    network::{self, Failure},
    reddit,
};

const PAGE_CHARS: usize = 40_000;
pub(crate) const MAX_PAGE_CHARS: usize = 120_000;
const MAX_DOCUMENT_BYTES: usize = 2 * 1024 * 1024;
const CACHE_PAGES: usize = 8;
const CACHE_TTL: Duration = Duration::from_secs(120);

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

async fn fetch(client: &Client, url: Url, is_reddit: bool) -> Result<Document, Failure> {
    let response = client.get(url).send().await.map_err(|error| {
        Failure::new(if error.is_timeout() {
            "FETCH_TIMEOUT"
        } else {
            "FETCH_UPSTREAM_UNREACHABLE"
        })
    })?;
    network::check_status(&response, "FETCH_UPSTREAM_HTTP")?;
    let final_url = response.url().clone();
    if is_reddit && reddit::is_login_page(&final_url) {
        return Err(Failure::new("REDDIT_POST_BLOCKED"));
    }
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|header| header.to_str().ok())
        .unwrap_or("text/html")
        .to_owned();
    let bytes = network::bytes(response).await?;
    render(&final_url, &content_type, &bytes, is_reddit)
}

fn decode(content_type: &str, bytes: &[u8]) -> String {
    let charset = content_type.split(';').skip(1).find_map(|param| {
        let (name, value) = param.trim().split_once('=')?;
        name.eq_ignore_ascii_case("charset")
            .then_some(value.trim().trim_matches('"'))
    });
    let encoding = charset
        .and_then(|label| Encoding::for_label(label.as_bytes()))
        .unwrap_or(encoding_rs::UTF_8);
    encoding.decode_without_bom_handling(bytes).0.into_owned()
}

fn render(
    url: &Url,
    content_type: &str,
    bytes: &[u8],
    is_reddit: bool,
) -> Result<Document, Failure> {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let source = decode(content_type, bytes);
    let (title, body) = match mime.as_str() {
        "text/html" | "application/xhtml+xml" if is_reddit => reddit::render(&source, url)?,
        "text/html" | "application/xhtml+xml" => html(&source)?,
        "text/plain" | "text/markdown" => (None, source),
        _ => return Err(Failure::new("FETCH_CONTENT_TYPE_UNSUPPORTED")),
    };
    if body.trim().is_empty() {
        return Err(Failure::new("FETCH_EMPTY_PAGE"));
    }
    if body.len() > MAX_DOCUMENT_BYTES {
        return Err(Failure::new("FETCH_DOCUMENT_TOO_LARGE"));
    }
    let heading = title.map_or_else(String::new, |title| format!("# {title}\n"));
    Ok(Document::new(format!("{heading}{url}\n\n"), body))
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
        .build()
}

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
    let document = Html::parse_document(source);
    let selector = Selector::parse("body").expect("valid body selector");
    let body = document
        .select(&selector)
        .next()
        .ok_or_else(|| Failure::new("FETCH_EMPTY_PAGE"))?;
    let converter = markdown_converter();
    let render = |element: scraper::ElementRef<'_>| {
        converter
            .convert(element.inner_html().as_str())
            .map_err(|_| Failure::new("FETCH_MARKDOWN_FAILED"))
    };
    let whole = render(body)?;
    let readable = main_content(&document)
        .map(render)
        .transpose()?
        .filter(|main| main.chars().count() > whole.chars().count() / 2);
    Ok((title(&document), readable.unwrap_or(whole)))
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
}
