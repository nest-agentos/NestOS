use std::{
    ffi::OsString,
    path::Path,
    process::{Child, Command},
    time::{Duration, Instant},
};

use reqwest::{Client, Url, redirect::Policy};
use rmcp::schemars::{self, JsonSchema};
use serde::Deserialize;

use crate::network::{self, Failure};

#[derive(Deserialize, JsonSchema)]
pub(crate) struct Args {
    query: String,
    limit: Option<usize>,
}

#[derive(Clone)]
pub(crate) struct Search {
    client: Client,
    endpoint: Url,
}

#[derive(Deserialize)]
struct SearchResponse {
    #[serde(default)]
    results: Vec<serde_json::Value>,
    #[serde(default)]
    answers: Vec<serde_json::Value>,
    #[serde(default)]
    infoboxes: Vec<serde_json::Value>,
    #[serde(default)]
    unresponsive_engines: Vec<serde_json::Value>,
}

pub(crate) struct LocalSearxng(Child);

fn secret_key(configured: Option<OsString>) -> OsString {
    configured.filter(|key| !key.is_empty()).unwrap_or_else(|| {
        format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        )
        .into()
    })
}

fn searxng_command(directory: &Path, settings: &Path, port: u16) -> Command {
    let mut command = Command::new(directory.join(".venv/bin/granian"));
    command
        .arg("searx.webapp:app")
        .current_dir(directory)
        .env("GRANIAN_INTERFACE", "wsgi")
        .env("GRANIAN_HOST", "127.0.0.1")
        .env("GRANIAN_PORT", port.to_string())
        .env("SEARXNG_SETTINGS_PATH", settings)
        .env(
            "SEARXNG_SECRET",
            secret_key(std::env::var_os("SEARXNG_SECRET")),
        );
    command
}

impl LocalSearxng {
    pub(crate) async fn start(
        directory: &Path,
        upstream: &str,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let endpoint = network::http_url(upstream)?;
        if endpoint.scheme() != "http" || endpoint.host_str() != Some("127.0.0.1") {
            return Err("SEARCH_LOCAL_UPSTREAM_INVALID".into());
        }
        let port = endpoint.port().ok_or("SEARCH_LOCAL_PORT_REQUIRED")?;
        if Self::listening(port).await {
            return Err("SEARCH_LOCAL_PORT_IN_USE".into());
        }
        let directory = directory.canonicalize()?;
        let settings = directory
            .parent()
            .ok_or("SEARCH_LOCAL_SETTINGS_REQUIRED")?
            .join("settings.yml");
        let mut child = Self(
            searxng_command(&directory, &settings, port)
                .spawn()
                .map_err(|_| "SEARCH_LOCAL_START_FAILED")?,
        );
        child.wait_ready(port).await?;
        Ok(child)
    }

    async fn listening(port: u16) -> bool {
        tokio::time::timeout(
            Duration::from_millis(150),
            tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)),
        )
        .await
        .is_ok_and(|result| result.is_ok())
    }

    async fn wait_ready(&mut self, port: u16) -> Result<(), Box<dyn std::error::Error>> {
        let deadline = Instant::now() + Duration::from_secs(12);
        while Instant::now() < deadline {
            if self.0.try_wait()?.is_some() {
                return Err("SEARCH_LOCAL_EXITED".into());
            }
            if Self::listening(port).await {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        Err("SEARCH_LOCAL_NOT_READY".into())
    }

    pub(crate) async fn watch(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        loop {
            if self.0.try_wait()?.is_some() {
                return Err("SEARCH_LOCAL_EXITED".into());
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
}

impl Drop for LocalSearxng {
    fn drop(&mut self) {
        if self.0.kill().is_ok() {
            let _ = self.0.wait();
        }
    }
}

impl Search {
    pub(crate) fn new(base: &str) -> Result<Self, Box<dyn std::error::Error>> {
        let mut endpoint = network::http_url(base)?;
        endpoint.set_query(None);
        endpoint.set_fragment(None);
        endpoint
            .path_segments_mut()
            .expect("HTTP URL has a path")
            .pop_if_empty()
            .push("search");
        let client = network::client_builder().redirect(Policy::none()).build()?;
        Ok(Self { client, endpoint })
    }

    pub(crate) async fn run(&self, args: Args) -> Result<String, Failure> {
        let query = args.query.trim();
        if query.is_empty() || query.chars().count() > 4096 {
            return Err(Failure::new("INVALID_SEARCH_QUERY"));
        }
        let limit = args.limit.unwrap_or(8).clamp(1, 20);
        let response = self
            .client
            .get(self.endpoint.clone())
            .query(&[("q", query), ("format", "json")])
            .send()
            .await
            .map_err(|_| Failure::new("SEARCH_UPSTREAM_UNREACHABLE"))?;
        network::check_status(&response, "SEARCH_UPSTREAM_HTTP")?;
        let response: SearchResponse = serde_json::from_slice(&network::bytes(response).await?)
            .map_err(|_| Failure::new("SEARCH_UPSTREAM_INVALID"))?;
        Ok(format_hits(response, limit))
    }
}

/// One line, capped at `limit` characters, like `clean` in `server.py`.
fn one_line(value: &str, limit: usize) -> String {
    let line = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() > limit {
        format!("{}…", line.chars().take(limit).collect::<String>())
    } else {
        line
    }
}

fn answer_text(value: &serde_json::Value) -> Option<String> {
    let raw = value
        .as_str()
        .or_else(|| value.get("answer").and_then(serde_json::Value::as_str))?;
    let text = one_line(raw, 500);
    (!text.is_empty()).then_some(text)
}

fn format_hits(response: SearchResponse, limit: usize) -> String {
    let mut blocks = Vec::new();
    // SearXNG puts direct answers and knowledge boxes above the result list.
    for answer in &response.answers {
        if let Some(text) = answer_text(answer) {
            blocks.push(text);
        }
    }
    for info in &response.infoboxes {
        let title = info
            .get("infobox")
            .and_then(serde_json::Value::as_str)
            .map(|value| one_line(value, 500))
            .unwrap_or_default();
        let content = info
            .get("content")
            .and_then(serde_json::Value::as_str)
            .map(|value| one_line(value, 500))
            .unwrap_or_default();
        let joined = [title, content]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(": ");
        if !joined.is_empty() {
            blocks.push(joined);
        }
    }
    let results = response.results.iter().filter_map(|hit| {
        let url = hit.get("url").and_then(serde_json::Value::as_str)?.trim();
        (!url.is_empty()).then_some(hit)
    });
    for (rank, hit) in results.take(limit).enumerate() {
        let url = hit
            .get("url")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");
        let title = one_line(
            hit.get("title")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(""),
            500,
        );
        let snippet = one_line(
            hit.get("content")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(""),
            500,
        );
        let mut block = format!(
            "{}. {}\n   {url}",
            rank + 1,
            if title.is_empty() { url } else { &title }
        );
        if !snippet.is_empty() {
            block.push_str(&format!("\n   {snippet}"));
        }
        blocks.push(block);
    }
    if !blocks.is_empty() {
        return blocks.join("\n\n");
    }
    let failed = response
        .unresponsive_engines
        .iter()
        .filter_map(serde_json::Value::as_array)
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            pair.iter()
                .map(|value| match value {
                    serde_json::Value::String(text) => text.clone(),
                    other => other.to_string(),
                })
                .collect::<Vec<_>>()
                .join(": ")
        })
        .collect::<Vec<_>>();
    if failed.is_empty() {
        "No search results.".into()
    } else {
        format!(
            "No results found. Engines that failed: {}",
            failed.join("; ")
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_an_explicit_searxng_secret() {
        let configured = OsString::from("test-configured-secret");
        assert_eq!(secret_key(Some(configured.clone())), configured);
    }

    #[test]
    fn generates_a_searxng_secret_when_the_environment_is_unset_or_empty() {
        let unset = secret_key(None).into_string().unwrap();
        let empty = secret_key(Some(OsString::new())).into_string().unwrap();
        for key in [&unset, &empty] {
            assert_eq!(key.len(), 64);
            assert!(key.bytes().all(|byte| byte.is_ascii_hexdigit()));
        }
        assert_ne!(unset, empty);
    }

    #[test]
    fn formats_answers_infoboxes_and_numbered_results() {
        let response = SearchResponse {
            answers: vec![serde_json::json!("Direct answer")],
            infoboxes: vec![serde_json::json!({"infobox": "Rust", "content": "A language"})],
            results: vec![
                serde_json::json!({"url": "https://a.example/", "title": "A", "content": "first"}),
                serde_json::json!({"url": "https://b.example/"}),
            ],
            unresponsive_engines: vec![],
        };
        let output = format_hits(response, 5);
        assert!(output.starts_with("Direct answer"), "{output}");
        assert!(output.contains("Rust: A language"), "{output}");
        assert!(
            output.contains("1. A\n   https://a.example/\n   first"),
            "{output}"
        );
        assert!(output.contains("2. https://b.example/"), "{output}");
    }

    #[test]
    fn reports_failed_engines_when_nothing_matched() {
        let response = SearchResponse {
            answers: vec![],
            infoboxes: vec![],
            results: vec![serde_json::json!({"title": "no url"})],
            unresponsive_engines: vec![serde_json::json!(["google", "timeout"])],
        };
        assert_eq!(
            format_hits(response, 5),
            "No results found. Engines that failed: google: timeout"
        );
    }
}
