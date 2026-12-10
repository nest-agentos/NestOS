use std::{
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
    results: Vec<Hit>,
}

#[derive(Deserialize)]
struct Hit {
    url: String,
    title: Option<String>,
    content: Option<String>,
}

pub(crate) struct LocalSearxng(Child);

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
            Command::new(directory.join(".venv/bin/granian"))
                .arg("searx.webapp:app")
                .current_dir(&directory)
                .env("GRANIAN_INTERFACE", "wsgi")
                .env("GRANIAN_HOST", "127.0.0.1")
                .env("GRANIAN_PORT", port.to_string())
                .env("SEARXNG_SETTINGS_PATH", settings)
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

fn one_line(value: &str, limit: usize) -> String {
    value
        .lines()
        .map(str::trim)
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(limit)
        .collect()
}

fn format_hits(response: SearchResponse, limit: usize) -> String {
    let mut seen = std::collections::HashSet::new();
    let hits: Vec<_> = response
        .results
        .into_iter()
        .filter_map(|hit| {
            let url = network::http_url(&hit.url).ok()?;
            if !seen.insert(url.clone()) {
                return None;
            }
            let title = one_line(hit.title.as_deref().unwrap_or(""), 300);
            let content = one_line(hit.content.as_deref().unwrap_or(""), 500);
            Some(format!("{title}\n{url}\n{content}"))
        })
        .take(limit)
        .collect();
    if hits.is_empty() {
        "No search results.".into()
    } else {
        hits.join("\n\n")
    }
}
