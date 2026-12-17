mod challenge;
mod fetch;
mod network;
mod reddit;
mod reddit_filter;
mod search;

use std::{
    error::Error,
    future::Future,
    sync::Arc,
    time::{Duration, Instant},
};

use tokio::time::timeout;

use rmcp::{
    ServerHandler,
    handler::server::{router::tool::ToolRouter, wrapper::Parameters},
    model::{CallToolResult, ContentBlock, Implementation, ServerCapabilities, ServerConfig},
    tool, tool_handler, tool_router,
    transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    },
};
use tracing::Instrument;
use tracing_subscriber::{Layer, filter::Targets, layer::SubscriberExt, util::SubscriberInitExt};

/// How long a tool call waits for one of the four work slots. Python queues without a bound, so the
/// client's own 35 s deadline (compare-services.mjs) is the effective cap. This bound is longer than
/// that, so a queued call never turns into a premature SERVICE_BUSY within the client's window; it
/// only stops a pathologically stuck caller that the client has long since abandoned.
const QUEUE_WAIT: Duration = Duration::from_secs(60);

#[derive(Clone)]
struct SearchService {
    backend: search::Search,
    web: reqwest::Client,
    pages: fetch::PageCache,
    reddit: reqwest::Client,
    work: Arc<tokio::sync::Semaphore>,
    tool_router: ToolRouter<Self>,
}

#[tool_router]
impl SearchService {
    fn new(backend: search::Search, web: reqwest::Client, reddit: reqwest::Client) -> Self {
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
        self.run(
            "fetch",
            fetch::run(&self.web, &self.reddit, &self.pages, args),
        )
        .await
    }

    #[tool(
        description = "Filter the public Reddit Hot listing by exact age in minutes and minimum reply count.",
        annotations(read_only_hint = true, open_world_hint = true)
    )]
    async fn reddit_filter(
        &self,
        Parameters(args): Parameters<reddit_filter::Args>,
    ) -> CallToolResult {
        self.run("reddit.filter", reddit_filter::run(&self.reddit, args))
            .await
    }

    async fn run(
        &self,
        operation: &str,
        action: impl Future<Output = Result<String, network::Failure>>,
    ) -> CallToolResult {
        let operation_id = uuid::Uuid::new_v4();
        let start = Instant::now();
        // Queue for a slot like `server.py`'s blocking `BoundedSemaphore(4)`: a concurrent diagnostic
        // must wait, not abort the caller with SERVICE_BUSY. Only a client that has already given up
        // (its HTTP timeout is shorter than this queue bound) is refused.
        let result = match timeout(QUEUE_WAIT, self.work.acquire()).await {
            Ok(Ok(_slot)) => {
                action
                    .instrument(tracing::info_span!("mcp_tool", %operation_id))
                    .await
            }
            Ok(Err(_)) => Err(network::Failure::new("SERVICE_BUSY")),
            Err(_) => Err(network::Failure::new("SERVICE_BUSY")),
        };
        report(operation_id, operation, start, result)
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for SearchService {
    fn get_info(&self) -> ServerConfig {
        let page = serde_json::Map::from_iter([
            ("maxCharacters".into(), fetch::MAX_PAGE_CHARS.into()),
            ("hotFilter".into(), true.into()),
        ]);
        let capabilities = ServerCapabilities::builder()
            .enable_tools()
            .enable_experimental_with([("sp-searchc.fetch".into(), page)].into())
            .build();
        ServerConfig::new(capabilities).with_server_info(Implementation::new(
            env!("CARGO_PKG_NAME"),
            env!("CARGO_PKG_VERSION"),
        ))
    }
}

fn report(
    operation_id: uuid::Uuid,
    operation: &str,
    start: Instant,
    result: Result<String, network::Failure>,
) -> CallToolResult {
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
    let mut engine = configure_search_engine(&upstream).await?;
    match &mut engine {
        Some(engine) => {
            tokio::select! { result = serve(&bind, service) => result, result = engine.watch() => result }
        }
        None => serve(&bind, service).await,
    }
}

async fn configure_search_engine(
    upstream: &str,
) -> Result<Option<search::LocalSearxng>, Box<dyn Error>> {
    let Some(directory) = std::env::var_os("SP_SEARCHC_LOCAL_SEARXNG_DIR") else {
        return Ok(None);
    };
    let operation_id = uuid::Uuid::new_v4();
    let start = Instant::now();
    let engine = search::LocalSearxng::start(std::path::Path::new(&directory), upstream).await;
    let elapsed_ms = start.elapsed().as_millis();
    match engine {
        Ok(engine) => {
            tracing::info!(%operation_id, operation = "search", phase = "startup", result = "ready", elapsed_ms);
            Ok(Some(engine))
        }
        Err(error) => {
            tracing::warn!(%operation_id, operation = "search", phase = "startup", result = "error", code = %error, elapsed_ms);
            Err(error)
        }
    }
}

async fn serve(bind: &str, service: SearchService) -> Result<(), Box<dyn Error>> {
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        // Match `server.py`: reject browser requests from non-loopback origins.
        .with_allowed_origins([
            "http://localhost:*",
            "http://127.0.0.1:*",
            "http://[::1]:*",
            "https://localhost:*",
            "https://127.0.0.1:*",
            "https://[::1]:*",
        ]);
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
    let proxy = match std::env::var("SP_SEARCHC_REDDIT_PROXY") {
        Ok(proxy) => Some(proxy),
        Err(_) if std::env::var("SP_SEARCHC_USE_MANAGED_REDDIT_PROXY").as_deref() == Ok("1") => {
            Some(std::env::var("HTTPS_PROXY")?)
        }
        Err(_) => None,
    };
    Ok(SearchService::new(
        search::Search::new(upstream)?,
        network::public_client()?,
        reddit::client(proxy.as_deref())?,
    ))
}
