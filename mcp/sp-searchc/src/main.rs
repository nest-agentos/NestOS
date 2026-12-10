mod fetch;
mod network;
mod reddit;
mod reddit_filter;
mod search;

use std::{error::Error, future::Future, sync::Arc, time::Instant};

use rmcp::{
    ServerHandler,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{CallToolResult, ContentBlock, Implementation, ServerCapabilities, ServerConfig},
    tool, tool_handler, tool_router,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use tracing_subscriber::{Layer, filter::Targets, layer::SubscriberExt, util::SubscriberInitExt};

#[derive(Clone)]
struct SearchService {
    backend: search::Search,
    web: reqwest::Client,
    pages: fetch::PageCache,
    reddit: Option<reddit::RedditRelay>,
    work: Arc<tokio::sync::Semaphore>,
    tool_router: ToolRouter<Self>,
}

#[tool_router]
impl SearchService {
    fn new(
        backend: search::Search,
        web: reqwest::Client,
        reddit: Option<reddit::RedditRelay>,
    ) -> Self {
        Self {
            backend,
            web,
            pages: fetch::PageCache::default(),
            reddit,
            work: Arc::new(tokio::sync::Semaphore::new(4)),
            tool_router: Self::tool_router(),
        }
    }

    #[tool(
        description = "Search the web through SearXNG and return links and summaries.",
        annotations(read_only_hint = true, open_world_hint = true)
    )]
    async fn search(&self, Parameters(args): Parameters<search::Args>) -> CallToolResult {
        self.run("search", self.backend.run(args)).await
    }

    #[tool(
        description = "Fetch a public webpage as Markdown, using offset to continue a long page.",
        annotations(read_only_hint = true, open_world_hint = true)
    )]
    async fn fetch(&self, Parameters(args): Parameters<fetch::Args>) -> CallToolResult {
        if let Some(relay) = self.reddit.as_ref().filter(|_| args.is_reddit()) {
            return self.run("fetch.reddit_relay", relay.fetch(args)).await;
        }
        self.run("fetch", fetch::run(&self.web, &self.pages, args))
            .await
    }

    #[tool(
        description = "Filter the public Reddit new-post listing by exact age in minutes and minimum reply count.",
        annotations(read_only_hint = true, open_world_hint = true)
    )]
    async fn reddit_filter(
        &self,
        Parameters(args): Parameters<reddit_filter::Args>,
    ) -> CallToolResult {
        self.run(
            "reddit.filter",
            reddit_filter::run(&self.web, self.reddit.as_ref(), args),
        )
        .await
    }

    async fn run(
        &self,
        operation: &str,
        action: impl Future<Output = Result<String, network::Failure>>,
    ) -> CallToolResult {
        let start = Instant::now();
        let result = match self.work.try_acquire() {
            Ok(_slot) => action.await,
            Err(_) => Err(network::Failure::new("SERVICE_BUSY")),
        };
        report(operation, start, result)
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for SearchService {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_server_info(
            Implementation::new(env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION")),
        )
    }
}

fn report(
    operation: &str,
    start: Instant,
    result: Result<String, network::Failure>,
) -> CallToolResult {
    let operation_id = uuid::Uuid::new_v4();
    let elapsed_ms = start.elapsed().as_millis();
    match result {
        Ok(text) => {
            tracing::info!(%operation_id, operation, phase = "complete", result = "ok", elapsed_ms);
            CallToolResult::success(vec![ContentBlock::text(text)])
        }
        Err(error) => {
            tracing::warn!(%operation_id, operation, phase = "complete", result = "error", code = error.code, http_status = ?error.status, elapsed_ms);
            CallToolResult::error(vec![ContentBlock::text(error.to_string())])
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                .with_target(false)
                .with_filter(Targets::new().with_target("sp_searchc", tracing::Level::INFO)),
        )
        .init();
    let bind = std::env::var("SP_SEARCHC_BIND").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let upstream = std::env::var("SP_SEARCHC_SEARXNG_URL")?;
    let service = configured_service(&upstream)?;
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true);
    let mcp = StreamableHttpService::new(
        move || Ok(service.clone()),
        LocalSessionManager::default().into(),
        config,
    );
    let listener = tokio::net::TcpListener::bind(bind).await?;
    tracing::info!(operation = "serve", phase = "listen", version = env!("CARGO_PKG_VERSION"), address = %listener.local_addr()?);
    axum::serve(listener, axum::Router::new().nest_service("/mcp", mcp)).await?;
    Ok(())
}

fn configured_service(upstream: &str) -> Result<SearchService, Box<dyn Error>> {
    let reddit = std::env::var("SP_SEARCHC_REDDIT_MCP_URL")
        .ok()
        .map(|endpoint| reddit::RedditRelay::new(&endpoint))
        .transpose()?;
    Ok(SearchService::new(
        search::Search::new(upstream)?,
        network::public_client()?,
        reddit,
    ))
}
