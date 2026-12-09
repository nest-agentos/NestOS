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
