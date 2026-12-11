use crate::files;
use axum::{
    Json,
    body::Bytes,
    extract::State as AppState,
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::File,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

const VERSIONS: [&str; 2] = ["2025-11-25", "2025-06-18"];
const SESSION_TTL: Duration = Duration::from_secs(1800);

pub struct State {
    sources: HashMap<String, Arc<File>>,
    sessions: Mutex<HashMap<String, Session>>,
    tools: Arc<Semaphore>,
}

#[derive(PartialEq, Eq)]
struct Binding {
    project: String,
    credential: Uuid,
    source: String,
    revision: u64,
    feature_revision: u64,
}
struct Session {
    binding: Binding,
    version: &'static str,
    updated: Instant,
}

impl State {
    pub fn new(sources: HashMap<String, Arc<File>>) -> Self {
        Self {
            sources,
            sessions: Mutex::new(HashMap::new()),
            tools: Arc::new(Semaphore::new(12)),
        }
    }
}

pub fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn header<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    headers.get(key)?.to_str().ok()
}

fn binding(headers: &HeaderMap) -> Option<Binding> {
    let source = header(headers, "x-codemcp-source")
        .filter(|v| identifier(v))?
        .to_owned();
    let project = header(headers, "x-codemcp-project")
        .filter(|v| identifier(v))?
        .to_owned();
    let credential = header(headers, "x-codemcp-credential")?.parse().ok()?;
    let revision = header(headers, "x-codemcp-revision")?.parse().ok()?;
    let feature_revision = match header(headers, "x-codemcp-feature-revision") {
        Some(value) => value.parse().ok()?,
        None => 1,
    };
    Some(Binding {
        source,
        project,
        credential,
        revision,
        feature_revision,
    })
}

pub async fn handle(
    AppState(state): AppState<Arc<State>>,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let started = Instant::now();
    let request_id = header(&headers, "x-request-id")
        .and_then(|v| v.parse::<Uuid>().ok())
        .unwrap_or_else(Uuid::new_v4);
    let response = dispatch(&state, method, &headers, body).await;
    let result = header(response.headers(), "x-codemcp-result").unwrap_or("error");
    let code = header(response.headers(), "x-codemcp-code").unwrap_or("PROTOCOL_ERROR");
    eprintln!(
        "operation=codemcp.request stage=finish requestId={request_id} result={result} code={code} durationMs={}",
        started.elapsed().as_millis()
    );
    response
}

async fn dispatch(state: &State, method: Method, headers: &HeaderMap, body: Bytes) -> Response {
    let Some(binding) = binding(headers) else {
        return fault(StatusCode::FORBIDDEN, "BINDING_DENIED");
    };
    let Some(root) = state.sources.get(&binding.source) else {
        return fault(StatusCode::SERVICE_UNAVAILABLE, "BINDING_NOT_READY");
    };
    match method {
        Method::GET => fault(StatusCode::METHOD_NOT_ALLOWED, "SSE_UNAVAILABLE"),
        Method::DELETE => close(state, headers, &binding),
        Method::POST => dispatch_post(state, headers, binding, root, body).await,
        _ => fault(StatusCode::METHOD_NOT_ALLOWED, "METHOD_DENIED"),
    }
}

async fn dispatch_post(
    state: &State,
    headers: &HeaderMap,
    binding: Binding,
    root: &Arc<File>,
    body: Bytes,
) -> Response {
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return fault(StatusCode::BAD_REQUEST, "INVALID_JSON");
    };
    let Some(name) = message.get("method").and_then(Value::as_str) else {
        return fault(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    };
    let id = message.get("id");
    if message["jsonrpc"] != "2.0"
        || id.is_some_and(|v| !(v.is_i64() || v.as_str().is_some_and(|id| id.len() <= 128)))
    {
        return fault(StatusCode::BAD_REQUEST, "INVALID_REQUEST");
    }
    if name == "initialize" {
        return initialize(state, binding, &message);
    }
    if let Err(response) = session(state, headers, &binding) {
        return response;
    }
    let Some(id) = id else {
        return result(StatusCode::ACCEPTED.into_response(), "success", "OK");
    };
    call(state, root.clone(), id, name, &message["params"]).await
}

fn initialize(state: &State, binding: Binding, message: &Value) -> Response {
    if message.get("id").is_none() || !message["params"]["protocolVersion"].is_string() {
        return fault(StatusCode::BAD_REQUEST, "INVALID_INITIALIZE");
    }
    let version = VERSIONS
        .into_iter()
        .find(|v| message["params"]["protocolVersion"] == *v)
        .unwrap_or(VERSIONS[0]);
    let mut sessions = state.sessions.lock().expect("session state poisoned");
    sessions.retain(|_, session| session.updated.elapsed() < SESSION_TTL);
    if sessions.len() >= 256 {
        return fault(StatusCode::TOO_MANY_REQUESTS, "SESSION_LIMIT");
    }
    let key = Uuid::new_v4().to_string();
    sessions.insert(
        key.clone(),
        Session {
            binding,
            version,
            updated: Instant::now(),
        },
    );
    let server = json!({"name":"codemcp","version":env!("CARGO_PKG_VERSION")});
    let reply = reply(
        &message["id"],
        json!({"protocolVersion":version, "capabilities":{"tools":{}}, "serverInfo":server}),
    );
    ([("mcp-session-id", key)], reply).into_response()
}

fn session(state: &State, headers: &HeaderMap, binding: &Binding) -> Result<String, Response> {
    let Some(key) = header(headers, "mcp-session-id").filter(|v| v.len() == 36) else {
        return Err(fault(StatusCode::BAD_REQUEST, "SESSION_REQUIRED"));
    };
    let mut sessions = state.sessions.lock().expect("session state poisoned");
    let Some(session) = sessions
        .get_mut(key)
        .filter(|s| s.binding == *binding && s.updated.elapsed() < SESSION_TTL)
    else {
        return Err(fault(StatusCode::NOT_FOUND, "SESSION_NOT_FOUND"));
    };
    if header(headers, "mcp-protocol-version").is_some_and(|version| version != session.version) {
        return Err(fault(StatusCode::BAD_REQUEST, "VERSION_UNSUPPORTED"));
    }
    session.updated = Instant::now();
    Ok(key.to_owned())
}

fn close(state: &State, headers: &HeaderMap, binding: &Binding) -> Response {
    match session(state, headers, binding) {
        Ok(key) => {
            state
                .sessions
                .lock()
                .expect("session state poisoned")
                .remove(&key);
            result(StatusCode::NO_CONTENT.into_response(), "success", "OK")
        }
        Err(error) => error,
    }
}

async fn call(
    state: &State,
    root: Arc<File>,
    id: &Value,
    method: &str,
    params: &Value,
) -> Response {
    match method {
        "ping" => reply(id, json!({})),
        "tools/list" => reply(id, json!({"tools": files::TOOLS.iter().map(tool).collect::<Vec<_>>()})),
        "tools/call" => match state.tools.clone().try_acquire_owned() {
            Ok(permit) => tool_call(root, id, params, permit).await,
            Err(_) => fault(StatusCode::TOO_MANY_REQUESTS, "TOOL_LIMIT"),
        },
        _ => result(Json(json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}})).into_response(), "error", "METHOD_NOT_FOUND"),
    }
}

async fn tool_call(
    root: Arc<File>,
    id: &Value,
    params: &Value,
    permit: OwnedSemaphorePermit,
) -> Response {
    let name = params["name"].as_str().unwrap_or_default().to_owned();
    let args = params["arguments"].clone();
    let executed = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        files::invoke(&root, &name, &args)
    })
    .await
    .unwrap_or(Err("TOOL_FAILED"));
    match executed {
        Ok(data) => reply(
            id,
            json!({"content":[{"type":"text","text":data["text"].as_str().map(str::to_owned).unwrap_or_else(||data.to_string())}],"structuredContent":data}),
        ),
        Err(code) => {
            let response = reply(
                id,
                json!({"content":[{"type":"text","text":code}], "structuredContent":{"code":code}, "isError":true}),
            );
            result(response, "error", code)
        }
    }
}

fn tool((name, description, query): &(&str, &str, bool)) -> Value {
    let mut properties = json!({"path":{"type":"string", "description":"Project-relative path"}});
    if *query {
        properties["query"] = json!({"type":"string","minLength":1,"maxLength":256});
    }
    let required = if *query {
        vec!["query"]
    } else if *name == "read_file" {
        vec!["path"]
    } else {
        vec![]
    };
    json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false},
        "annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false}})
}

fn reply(id: &Value, payload: Value) -> Response {
    result(
        Json(json!({"jsonrpc":"2.0","id":id,"result":payload})).into_response(),
        "success",
        "OK",
    )
}

fn fault(status: StatusCode, code: &'static str) -> Response {
    result(
        (status, Json(json!({"code":code}))).into_response(),
        "error",
        code,
    )
}

fn result(mut response: Response, outcome: &'static str, code: &'static str) -> Response {
    response
        .headers_mut()
        .insert("x-codemcp-result", outcome.parse().unwrap());
    response
        .headers_mut()
        .insert("x-codemcp-code", code.parse().unwrap());
    response
}
