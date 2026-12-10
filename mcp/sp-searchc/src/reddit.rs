use reqwest::{Client, Url, redirect::Policy};
use serde::Deserialize;
use serde_json::json;

use crate::{
    fetch::Args,
    network::{self, Failure},
};

#[derive(Clone)]
pub(crate) struct RedditRelay {
    endpoint: Url,
    client: Client,
}

#[derive(Deserialize)]
struct Reply {
    jsonrpc: String,
    id: String,
    result: ToolResult,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolResult {
    content: Vec<TextBlock>,
    #[serde(default)]
    is_error: bool,
}

#[derive(Deserialize)]
struct TextBlock {
    #[serde(rename = "type")]
    kind: String,
    text: String,
}

impl RedditRelay {
    pub(crate) fn new(endpoint: &str) -> Result<Self, Box<dyn std::error::Error>> {
        Ok(Self {
            endpoint: network::http_url(endpoint)?,
            client: network::client_builder().redirect(Policy::none()).build()?,
        })
    }

    pub(crate) async fn listing_html(
        &self,
        url: &Url,
        timeout: std::time::Duration,
    ) -> Result<Vec<u8>, Failure> {
        let endpoint = self
            .endpoint
            .join("reddit-html")
            .map_err(|_| Failure::new("REDDIT_PAGE_RELAY_INVALID"))?;
        let mut path = url.path().to_owned();
        if let Some(query) = url.query() {
            path.push('?');
            path.push_str(query);
        }
        let response = self
            .client
            .get(endpoint)
            .query(&[("path", path)])
            .timeout(timeout)
            .send()
            .await
            .map_err(|_| Failure::new("REDDIT_PAGE_RELAY_UNREACHABLE"))?;
        network::check_status(&response, "REDDIT_PAGE_RELAY_HTTP")?;
        network::bytes(response).await
    }

    pub(crate) async fn fetch(&self, args: Args) -> Result<String, Failure> {
        let id = uuid::Uuid::new_v4().to_string();
        let request = json!({"jsonrpc":"2.0","id":id,"method":"tools/call",
            "params":{"name":"fetch","arguments":args}});
        let response = self
            .client
            .post(self.endpoint.clone())
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", "2025-11-25")
            .body(request.to_string())
            .send()
            .await
            .map_err(|error| {
                Failure::new(if error.is_timeout() {
                    "REDDIT_RELAY_TIMEOUT"
                } else {
                    "REDDIT_RELAY_UNREACHABLE"
                })
            })?;
        network::check_status(&response, "REDDIT_RELAY_HTTP")?;
        let reply = serde_json::from_slice(&network::bytes(response).await?)
            .map_err(|_| Failure::new("REDDIT_RELAY_INVALID_REPLY"))?;
        read_reply(reply, &id)
    }
}

fn read_reply(reply: Reply, id: &str) -> Result<String, Failure> {
    if reply.id != id || reply.jsonrpc != "2.0" {
        return Err(Failure::new("REDDIT_RELAY_INVALID_REPLY"));
    }
    let [page]: [TextBlock; 1] = reply
        .result
        .content
        .try_into()
        .map_err(|_| Failure::new("REDDIT_RELAY_INVALID_REPLY"))?;
    if page.kind != "text" || page.text.is_empty() {
        return Err(Failure::new("REDDIT_RELAY_INVALID_REPLY"));
    }
    if reply.result.is_error {
        let status = [401, 403, 404, 429]
            .into_iter()
            .filter_map(|value| reqwest::StatusCode::from_u16(value).ok())
            .find(|status| page.text.contains(&format!("HTTP {}", status.as_u16())));
        return Err(Failure {
            code: "REDDIT_RELAY_FETCH_FAILED",
            status,
        });
    }
    Ok(page.text)
}
