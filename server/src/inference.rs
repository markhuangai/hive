use crate::{
    api::AppState,
    diagnostics::{Operation, provider::Capture, runtime_event},
    providers::{Error, Protocol},
    runtime::{self, Scope},
    workers::Harness,
};
use axum::{
    Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Extension, OriginalUri, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use serde_json::{Value, json};
use sse_core::{SseDecoder, SseEvent};
use std::{
    collections::HashMap,
    num::NonZeroUsize,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Error>;
const LIMIT: usize = 16 * 1024 * 1024;

// Claude can start a nested web request before the tool-use stream ends.
// Wait only within that attempt, without holding a database connection.
#[derive(Default, Clone)]
struct Turns(Arc<Mutex<HashMap<String, Weak<AsyncMutex<()>>>>>);

impl Turns {
    fn for_attempt(&self, id: &str) -> Arc<AsyncMutex<()>> {
        let mut turns = self.0.lock().unwrap();
        turns.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = turns.get(id).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(AsyncMutex::new(()));
        turns.insert(id.to_owned(), Arc::downgrade(&lock));
        lock
    }
}

pub fn routes(app: &AppState) -> Router<AppState> {
    Router::new()
        .route("/v1/messages", post(handle))
        .route("/v1/responses", post(handle))
        .layer(Extension(Turns::default()))
        .layer(DefaultBodyLimit::max(LIMIT))
        .route_layer(axum::middleware::from_fn_with_state(
            app.clone(),
            runtime::authenticate,
        ))
}
#[derive(serde::Deserialize)]
struct InferenceRequest {
    model: String,
    stream: bool,
    output_config: Option<Thinking>,
    reasoning: Option<Thinking>,
    tools: Vec<WireTool>,
    #[serde(default, deserialize_with = "present")]
    mcp_servers: bool,
}

#[derive(serde::Deserialize)]
struct Thinking {
    effort: Option<String>,
}

#[derive(serde::Deserialize)]
struct Tool {
    #[serde(default)]
    name: String,
    #[serde(default, rename = "type")]
    kind: String,
    tools: Option<Vec<Function>>,
}

#[derive(serde::Deserialize)]
struct Function {
    #[serde(default)]
    name: String,
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default, deserialize_with = "present")]
    tools: bool,
}

fn present<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<bool, D::Error> {
    <serde::de::IgnoredAny as serde::Deserialize>::deserialize(d)?;
    Ok(true)
}

#[derive(PartialEq, Clone, Copy)]
enum Inventory {
    Main { fetch: bool, search: bool },
    FetchSummary,
    Search,
}

impl Inventory {
    fn auxiliary(self) -> bool {
        !matches!(self, Self::Main { .. })
    }
}

#[derive(Default, sqlx::FromRow)]
struct WebCalls {
    fetches: i64,
    searches: i64,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchTool {
    name: String,
    #[serde(rename = "type")]
    kind: String,
    max_uses: u8,
    #[serde(default, deserialize_with = "crate::providers::present_value")]
    allowed_domains: Option<Vec<String>>,
    #[serde(default, deserialize_with = "crate::providers::present_value")]
    blocked_domains: Option<Vec<String>>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum WireTool {
    Search(SearchTool),
    Standard(Tool),
}

fn validate(scope: &Scope, path: &str, body: &Bytes) -> Result<(Protocol, Inventory)> {
    let (b, tools) = scope.request_config();
    let axum::Json(data) =
        axum::Json::<InferenceRequest>::from_bytes(body).map_err(|_| Error("invalid-input"))?;
    let (protocol, thinking) = match (path, b.harness) {
        ("/v1/messages", Some(Harness::Claude)) => (Protocol::Messages, data.output_config),
        ("/v1/responses", Some(Harness::Codex)) => (Protocol::Responses, data.reasoning),
        _ => return Err(Error("incompatible-protocol")),
    };
    if !data.stream || data.model != b.model {
        return Err(Error("unexpected-model"));
    }
    // A selected override must survive the real CLI's wire encoding unchanged. With
    // Provider default, Hive requests no override; the CLI can still choose its native default.
    let wire = thinking.and_then(|v| v.effort);
    if (protocol == Protocol::Responses && wire.as_deref() == Some("max"))
        || (b.effort.is_some() && wire != b.effort)
    {
        return Err(Error("unexpected-effort"));
    }
    let bad = Error("unexpected-tools");
    if data.mcp_servers {
        return Err(bad);
    }
    if protocol == Protocol::Messages && data.tools.is_empty() {
        // This is only a candidate. Authorization requires an unused WebFetch receipt.
        return Ok((protocol, Inventory::FetchSummary));
    }
    if let [WireTool::Search(search)] = data.tools.as_slice() {
        if protocol != Protocol::Messages
            || search.name != "web_search"
            || search.kind != "web_search_20250305"
            || search.max_uses != 8
            || (search.allowed_domains.is_some() && search.blocked_domains.is_some())
        {
            return Err(bad);
        }
        return Ok((protocol, Inventory::Search));
    }
    let mut names = vec![];
    let (mut fetch, mut search) = (false, false);
    for entry in &data.tools {
        let WireTool::Standard(tool) = entry else {
            return Err(bad);
        };
        let name = tool.name.as_str();
        if protocol == Protocol::Messages {
            if name == "web_search" || tool.kind.starts_with("web_search_") {
                return Err(bad);
            }
            if let Some(flag) = match name {
                "WebFetch" => Some(&mut fetch),
                "WebSearch" => Some(&mut search),
                _ => None,
            } {
                if *flag || !tool.kind.is_empty() {
                    return Err(bad);
                }
                *flag = true;
            }
        }
        if tool.kind == "mcp" {
            return Err(bad);
        }
        if tool.kind == "namespace" {
            let hive = name == "mcp__hive";
            if protocol != Protocol::Responses
                || name.is_empty()
                || (!hive && name.starts_with("mcp__"))
            {
                return Err(bad);
            }
            for child in tool.tools.as_ref().ok_or(Error("unexpected-tools"))? {
                if child.kind != "function"
                    || child.tools
                    || child.name.is_empty()
                    || child.name.starts_with("mcp__")
                {
                    return Err(bad);
                }
                if hive {
                    names.push(child.name.as_str());
                }
            }
        } else if tool.tools.is_some() {
            return Err(bad);
        } else if let Some(n) = name.strip_prefix("mcp__hive__") {
            names.push(n);
        } else if name.starts_with("mcp__") {
            return Err(bad);
        }
    }
    if names.len() != tools.len() || !tools.iter().all(|n| names.contains(&n.as_str())) {
        return Err(bad);
    }
    Ok((protocol, Inventory::Main { fetch, search }))
}
struct Exchange {
    app: AppState,
    scope: Scope,
    op: Operation,
    id: Uuid,
}
impl Exchange {
    async fn authorize(
        &self,
        retry: bool,
        inventory: Inventory,
    ) -> Result<(crate::portable::Upstream, WebCalls)> {
        let host = self
            .app
            .portable
            .as_ref()
            .ok_or(Error("configuration-mode-mismatch"))?;
        let mut tx = self.app.pool.begin_with("BEGIN IMMEDIATE").await?;
        let s = &self.scope;
        s.check(&mut tx).await?;
        let b = s.request_config().0;
        let remaining = match inventory {
            Inventory::Main { .. } => WebCalls::default(),
            Inventory::FetchSummary | Inventory::Search => {
                let mut available = sqlx::query_as::<_, WebCalls>(
                    "SELECT coalesce(detail->>'$.webFetches',0) AS fetches,
                            coalesce(detail->>'$.webSearches',0) AS searches FROM runtime_events
                     WHERE attempt_id=? AND kind='provider.usage' ORDER BY id DESC LIMIT 1",
                )
                .bind(&s.id)
                .fetch_optional(&mut *tx)
                .await?
                .unwrap_or_default();
                let count = if inventory == Inventory::Search {
                    &mut available.searches
                } else {
                    &mut available.fetches
                };
                if *count <= 0 {
                    return Err(Error("unexpected-tools"));
                }
                *count -= 1;
                available
            }
        };
        let (name,proof)=sqlx::query_as::<_,(String,Vec<u8>)>("SELECT c.name,p.verifier FROM provider_connections c JOIN portable_providers p ON p.connection_id=c.id WHERE c.id=? AND c.destination_revision=? AND c.enabled").bind(&b.connection_id).bind(b.destination_revision).fetch_one(&mut *tx).await?;
        let (sent,received,finished,retries)=sqlx::query_as::<_,(i64,i64,bool,i64)>("SELECT count(*) FILTER(WHERE kind='provider.send'), count(*) FILTER(WHERE kind='provider.usage'), count(*) FILTER(WHERE kind='provider.usage' AND detail->>'$.terminal'=1) > count(*) FILTER(WHERE kind='runtime.followup'),count(*) FILTER(WHERE kind='provider.retry') FROM runtime_events WHERE attempt_id=?").bind(&s.id).fetch_one(&mut *tx).await?;
        if finished
            || (!retry && sent != received)
            || (retry && (sent != received + 1 || retries != 0))
        {
            return Err(Error("unexpected-retry"));
        }
        if !retry && sent >= b.max_turns {
            return Err(Error("turn-limit"));
        }
        runtime::event(
            &mut tx,
            &s.id,
            if retry {
                "provider.retry"
            } else {
                "provider.send"
            },
            json!({"requestId":self.id}),
        )
        .await?;
        tx.commit().await?;
        let p = host.upstream(&name, &proof).await?;
        self.live().await?;
        if tracing::enabled!(target:"hive",tracing::Level::INFO) {
            let model = host
                .permits_model_log(&name, &proof, &b.model)
                .then_some(b.model.as_str());
            runtime_event!(self.op,tracing::Level::INFO,event="provider.use",operationId=%self.id,parentOperationId=%s.operation_id,executionAttemptId=%s.id,agentId=%s.agent_id,ticketKey=%s.ticket_key,runnerId=s.runner_id.as_deref(),runnerEpoch=s.runner_epoch,connectionId=%b.connection_id,destinationRevision=b.destination_revision,model,omittedModelCount=u8::from(model.is_none()),retryCount=u8::from(retry),outcome="admitted");
        }
        Ok((p, remaining))
    }
    fn check_shutdown(&self) -> Result<()> {
        if self
            .app
            .portable
            .as_ref()
            .is_none_or(|h| *h.shutdown.borrow())
        {
            return Err(Error("shutdown"));
        }
        Ok(())
    }
    async fn live(&self) -> Result<()> {
        self.check_shutdown()?;
        let mut tx = self.app.pool.begin().await?;
        self.scope.check(&mut tx).await?;
        Ok(())
    }
    async fn cancelled(&self) -> Error {
        loop {
            tokio::time::sleep(Duration::from_millis(350)).await;
            if let Err(e) = self.live().await {
                return e;
            }
        }
    }
    async fn record_response(&self, status: Option<StatusCode>, reason: &str, sent: Instant) {
        runtime::record_response(
            &self.app,
            &self.scope.id,
            self.id,
            status.map(|s| s.as_u16()),
            reason,
            sent.elapsed().as_millis() as u64,
        )
        .await;
    }
    async fn send(
        self: &Arc<Self>,
        protocol: Protocol,
        inventory: Inventory,
        body: Bytes,
        headers: HeaderMap,
    ) -> Result<(
        reqwest::Response,
        crate::portable::Upstream,
        Instant,
        WebCalls,
    )> {
        let host = self
            .app
            .portable
            .as_ref()
            .ok_or(Error("configuration-mode-mismatch"))?;
        let beta = headers
            .get("anthropic-beta")
            .filter(|_| protocol == Protocol::Messages);
        if let Some(beta) = beta
            && (beta.len() > 2048
                || !beta
                    .as_bytes()
                    .iter()
                    .all(|c| c.is_ascii_alphanumeric() || b" ,-_".contains(c)))
        {
            return Err(Error("invalid-input"));
        }
        for retry in [false, true] {
            let (upstream, remaining) = self.authorize(retry, inventory).await?;
            if upstream.protocol != protocol {
                return Err(Error("incompatible-protocol"));
            }
            let target = host.diagnostic_target(&upstream, false)?;
            let mut request = upstream
                .request(&host.client, false)
                .header("content-type", "application/json")
                .body(body.clone());
            if let Some(beta) = beta {
                request = request.header("anthropic-beta", beta);
            }
            runtime_event!(self.op,tracing::Level::INFO,event="provider.use",operationId=%self.id,
                parentOperationId=%self.scope.operation_id,executionAttemptId=%self.scope.id,retryCount=u8::from(retry),
                method="POST",providerScheme=target.scheme,providerHost=target.host.as_deref(),providerPort=target.port,
                routeSuffix=target.suffix,prefixSegments=target.prefix_segments,omittedSegments=target.prefix_segments,
                omissionReason=target.omitted,stage="dispatch",dispatched=true,outcome="dispatched");
            let sent = Instant::now();
            let response = tokio::select! {
                response=request.send()=>match response {
                    Ok(response) => response,
                    Err(_) => {
                        self.record_response(None,"provider-transport",sent).await;
                        return Err(Error("provider-transport"));
                    }
                },
                e=self.cancelled()=>return Err(e),
            };
            let status = response.status();
            let upstream_id = response
                .headers()
                .get("request-id")
                .or_else(|| response.headers().get("x-request-id"))
                .and_then(|v| v.to_str().ok())
                .filter(|s| {
                    s.len() <= 100
                        && s.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
                })
                .and_then(|id| host.diagnostic_text(id, Some(&upstream)));
            runtime_event!(self.op,tracing::Level::INFO,event="provider.use",operationId=%self.id,executionAttemptId=%self.scope.id,providerStatus=status.as_u16(),upstreamRequestId=upstream_id,durationMs=sent.elapsed().as_millis() as u64,stage="headers",outcome="received");
            if !status.is_success()
                || !response
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.split(';').next())
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("text/event-stream"))
            {
                let retryable =
                    !retry && (status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error());
                // Only the bounded diagnostic may outlive a disconnected worker, never the retry.
                let exchange = Arc::clone(self);
                let provider = Arc::clone(host);
                tokio::spawn(async move {
                    let mut capture = Capture::default();
                    let cancelled = tokio::select! {
                        () = capture.read(response) => None,
                        e = exchange.cancelled() => Some(e),
                    };
                    capture.incomplete |= cancelled.is_some();
                    let reason = capture.reason(status.as_u16());
                    runtime_event!(exchange.op,tracing::Level::ERROR,event="provider.use",operationId=%exchange.id,executionAttemptId=%exchange.scope.id,
                        providerStatus=status.as_u16(),protocol=?protocol,retryCount=u8::from(retry),durationMs=sent.elapsed().as_millis() as u64,
                        reason,responseBody=if exchange.scope.sensitive() {None} else {capture.body(&provider,&upstream)},truncated=capture.incomplete,outcome="rejected");
                    exchange.record_response(Some(status), reason, sent).await;
                    cancelled.map_or(Ok(()), Err)
                }).await.map_err(|_| Error("provider-transport"))??;
                if retryable {
                    runtime_event!(self.op,tracing::Level::WARN,event="provider.use",operationId=%self.id,executionAttemptId=%self.scope.id,providerStatus=status.as_u16(),outcome="retryable");
                    tokio::time::sleep(Duration::from_secs(1)).await;
                    continue;
                }
                return Err(Error(match status.as_u16() {
                    401 | 403 => "provider-authentication",
                    300..=399 => "provider-redirect",
                    429 => "provider-rate-limit",
                    200..=299 => "unexpected-provider-response",
                    _ => "provider-rejected",
                }));
            }
            return Ok((response, upstream, sent, remaining));
        }
        Err(Error("provider-rejected"))
    }
    async fn record(
        &self,
        usage: Value,
        terminal: bool,
        web_calls: WebCalls,
        status: StatusCode,
        sent: Instant,
    ) -> Result<()> {
        let mut tx = self.app.pool.begin_with("BEGIN IMMEDIATE").await?;
        self.check_shutdown()?;
        self.scope.check_receipt(&mut tx, self.id).await?;
        let receipt = json!({"requestId":self.id,"usage":usage,"terminal":terminal,"webFetches":web_calls.fetches,"webSearches":web_calls.searches});
        if !runtime::store_usage(
            &mut tx,
            &self.scope.id,
            self.id,
            receipt,
            Some((status.as_u16(), sent.elapsed().as_millis() as u64)),
        )
        .await?
        {
            return Err(Error("usage-conflict"));
        }
        tx.commit().await?;
        runtime_event!(self.op,tracing::Level::INFO,event="provider.use",operationId=%self.id,executionAttemptId=%self.scope.id,durationMs=sent.elapsed().as_millis() as u64,inputTokens=usage["inputTokens"].as_u64(),outputTokens=usage["outputTokens"].as_u64(),outcome="confirmed",committed=true);
        Ok(())
    }
    fn error(&self, e: Error) -> Response {
        runtime_event!(self.op,tracing::Level::ERROR,event="provider.use",operationId=%self.id,executionAttemptId=%self.scope.id,reason=e.0,outcome="failed");
        let reason = match e.0 {
            "unexpected-model"
            | "unexpected-effort"
            | "unexpected-tools"
            | "unexpected-retry"
            | "turn-limit"
            | "provider-authentication"
            | "provider-rate-limit"
            | "provider-redirect"
            | "provider-transport"
            | "provider-rejected"
            | "unexpected-provider-response" => e.0,
            "storage-failed" => "authorize-unconfirmed",
            _ => "authorize-denied",
        };
        let code = if reason == "provider-authentication" {
            StatusCode::UNAUTHORIZED
        } else {
            StatusCode::BAD_REQUEST
        };
        (
            code,
            axum::Json(
                json!({"type":"error","error":{"type":"invalid_request_error","message":reason}}),
            ),
        )
            .into_response()
    }
}
impl Drop for Exchange {
    fn drop(&mut self) {
        runtime_event!(self.op,tracing::Level::DEBUG,event="provider.use",operationId=%self.id,executionAttemptId=%self.scope.id,stage="transport",outcome="closed");
    }
}
struct Stream {
    request: Arc<Exchange>,
    turn: Option<OwnedMutexGuard<()>>,
    inventory: Inventory,
    web_calls: WebCalls,
    search: SearchReply,
    response: reqwest::Response,
    upstream: crate::portable::Upstream,
    capture: Capture,
    sent: Instant,
    next_check: tokio::time::Instant,
    protocol: Protocol,
    decoder: SseDecoder,
    tail: Vec<u8>,
    total: usize,
    start: Option<Value>,
    receipt: Option<(Value, bool)>,
    done: bool,
    outcome_recorded: bool,
}
impl Drop for Stream {
    fn drop(&mut self) {
        if self.outcome_recorded {
            return;
        }
        // A downstream disconnect can drop the body without polling chunk() again.
        self.record_failure("provider-transport");
    }
}

fn count(v: &Value) -> Result<u64> {
    v.as_u64()
        .filter(|n| *n <= 9_007_199_254_740_991)
        .ok_or(Error("invalid-usage"))
}
fn optional(v: &Value) -> Result<u64> {
    if v.is_null() { Ok(0) } else { count(v) }
}
fn usage(input: u64, output: u64, read: u64, write: u64, reasoning: u64) -> Result<Value> {
    if read + write > input || reasoning > output || input + output > 9_007_199_254_740_991 {
        return Err(Error("invalid-usage"));
    }
    Ok(
        json!({"inputTokens":input,"outputTokens":output,"cacheRead":read,"cacheWrite":write,"reasoningTokens":reasoning,"costUsd":null}),
    )
}
// Streamed Messages can split usage across two events. Hosted Root
// receives one JSON object and uses the same validation and accounting.
pub(crate) fn messages_usage(start: &Value, u: &Value) -> Result<Value> {
    let field = |key: &str| {
        if u[key].is_null() {
            &start[key]
        } else {
            &u[key]
        }
    };
    let read = optional(field("cache_read_input_tokens"))?;
    let write = optional(field("cache_creation_input_tokens"))?;
    let input = count(field("input_tokens"))? + read + write;
    usage(input, count(&u["output_tokens"])?, read, write, 0)
}

pub(crate) fn responses_usage(u: &Value) -> Result<Value> {
    let input = count(&u["input_tokens"])?;
    let output = count(&u["output_tokens"])?;
    if count(&u["total_tokens"])? != input + output {
        return Err(Error("invalid-usage"));
    }
    usage(
        input,
        output,
        optional(&u["input_tokens_details"]["cached_tokens"])?,
        0,
        optional(&u["output_tokens_details"]["reasoning_tokens"])?,
    )
}

// A compatibility gateway may ask the client to run the provider-only search.
// Never forward or execute that call. A complete, metered response can report
// the unavailable tool to Claude, which decides how to continue the main turn.
#[derive(Default)]
struct SearchReply {
    start: Option<Value>,
    blocks: usize,
    client_id: Option<String>,
    closed: bool,
    delta: Option<Value>,
}

impl SearchReply {
    fn observe(&mut self, kind: &str, event: &Value) -> Result<()> {
        let invalid = Error("invalid-event-stream");
        match kind {
            "message_start" => self.start = Some(event.clone()),
            "content_block_start" => {
                self.blocks += 1;
                let block = &event["content_block"];
                if self.client_id.is_some() {
                    return Err(invalid);
                }
                if block["type"] == "tool_use" {
                    if self.blocks != 1
                        || block["name"] != "web_search"
                        || event["index"] != 0
                        || self.start.is_none()
                        || self.delta.is_some()
                    {
                        return Err(invalid);
                    }
                    let id = block["id"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .ok_or(invalid)?;
                    self.client_id = Some(id.to_owned());
                }
            }
            "content_block_delta" if self.client_id.is_some() => {
                if self.closed
                    || event["index"] != 0
                    || event["delta"]["type"] != "input_json_delta"
                {
                    return Err(invalid);
                }
            }
            "content_block_stop" if self.client_id.is_some() => {
                if self.closed || event["index"] != 0 {
                    return Err(invalid);
                }
                self.closed = true;
            }
            "message_delta" if event["delta"]["stop_reason"].is_string() => {
                if self.client_id.is_some()
                    && (!self.closed || event["delta"]["stop_reason"] != "tool_use")
                {
                    return Err(invalid);
                }
                self.delta = Some(event.clone());
            }
            _ => {}
        }
        Ok(())
    }

    fn unavailable(&mut self) -> Result<Bytes> {
        let start = self.start.take().ok_or(Error("invalid-event-stream"))?;
        let mut delta = self.delta.take().ok_or(Error("invalid-event-stream"))?;
        delta["delta"]["stop_reason"] = json!("end_turn");
        let block = json!({"type":"web_search_tool_result","tool_use_id":self.client_id,
            "content":{"type":"web_search_tool_result_error","error_code":"unavailable"}});
        let mut body = String::new();
        for event in [
            start,
            json!({"type":"content_block_start","index":0,"content_block":block}),
            json!({"type":"content_block_stop","index":0}),
            delta,
            json!({"type":"message_stop"}),
        ] {
            let kind = event["type"]
                .as_str()
                .ok_or(Error("invalid-event-stream"))?;
            body.push_str(&format!("event: {kind}\ndata: {event}\n\n"));
        }
        Ok(Bytes::from(body))
    }
}

impl Stream {
    async fn open(
        request: Arc<Exchange>,
        turns: &Turns,
        path: &str,
        body: Bytes,
        headers: HeaderMap,
    ) -> Result<Self> {
        let (protocol, inventory) = validate(&request.scope, path, &body)?;
        let lock = turns.for_attempt(&request.scope.id);
        let turn = if inventory.auxiliary() {
            tokio::select! {
                turn = lock.lock_owned() => turn,
                e = request.cancelled() => return Err(e),
            }
        } else {
            lock.try_lock_owned()
                .map_err(|_| Error("unexpected-retry"))?
        };
        let (response, upstream, sent, web_calls) =
            request.send(protocol, inventory, body, headers).await?;
        Ok(Self {
            request,
            turn: Some(turn),
            inventory,
            web_calls,
            search: SearchReply::default(),
            response,
            upstream,
            capture: Capture::default(),
            sent,
            protocol,
            next_check: tokio::time::Instant::now() + Duration::from_millis(350),
            decoder: SseDecoder::with_limit(NonZeroUsize::new(1024 * 1024).unwrap()),
            tail: vec![],
            total: 0,
            start: None,
            receipt: None,
            done: false,
            outcome_recorded: false,
        })
    }

    fn record_failure(&mut self, reason: &'static str) -> tokio::task::JoinHandle<()> {
        self.capture.incomplete |= reason != "provider-stream-error";
        self.log_stream(Some(reason));
        let request = Arc::clone(&self.request);
        let status = self.response.status();
        let sent = self.sent;
        self.outcome_recorded = true;
        tokio::spawn(async move {
            request.record_response(Some(status), reason, sent).await;
        })
    }

    fn message(&mut self, data: &str) -> Result<()> {
        if self.done && data == "[DONE]" {
            return Ok(());
        }
        if self.done {
            return Err(Error("invalid-event-stream"));
        }
        let v: Value = serde_json::from_str(data).map_err(|_| Error("invalid-event-stream"))?;
        let kind = v["type"].as_str().ok_or(Error("invalid-event-stream"))?;
        if self.inventory == Inventory::Search {
            self.search.observe(kind, &v)?;
        }
        match (self.protocol, kind) {
            (_, "error" | "response.failed") => {
                self.capture = Capture::default();
                self.capture.push(data.as_bytes());
                return Err(Error("provider-stream-error"));
            }
            (Protocol::Messages, "message_start") => {
                if self.start.is_some() {
                    return Err(Error("invalid-event-stream"));
                }
                let start = &v["message"]["usage"];
                count(&start["input_tokens"])?;
                optional(&start["cache_read_input_tokens"])?;
                optional(&start["cache_creation_input_tokens"])?;
                self.start = Some(start.clone());
            }
            (Protocol::Messages, "content_block_start") => {
                let block = &v["content_block"];
                if block["type"] == "tool_use" {
                    if self.inventory == Inventory::FetchSummary {
                        return Err(Error("invalid-event-stream"));
                    }
                    match (self.inventory, block["name"].as_str()) {
                        (Inventory::Main { fetch: true, .. }, Some("WebFetch")) => {
                            self.web_calls.fetches += 1
                        }
                        (Inventory::Main { search: true, .. }, Some("WebSearch")) => {
                            self.web_calls.searches += 1
                        }
                        _ => {}
                    }
                }
            }
            (Protocol::Messages, "message_delta") if v["delta"]["stop_reason"].is_string() => {
                let start = self.start.as_ref().ok_or(Error("missing-usage"))?;
                let u = &v["usage"];
                let receipt = messages_usage(start, u)?;
                if self.receipt.is_some() {
                    return Err(Error("invalid-event-stream"));
                }
                let tool_use = v["delta"]["stop_reason"] == "tool_use";
                if tool_use && self.inventory.auxiliary() && self.search.client_id.is_none() {
                    return Err(Error("invalid-event-stream"));
                }
                self.receipt = Some((receipt, !tool_use && !self.inventory.auxiliary()));
            }
            (Protocol::Messages, "message_stop") => self.done = true,
            (Protocol::Responses, "response.completed" | "response.incomplete") => {
                let r = &v["response"];
                let u = &r["usage"];
                let receipt = responses_usage(u)?;
                let terminal = kind == "response.incomplete"
                    || !r["output"].as_array().is_some_and(|items| {
                        items
                            .iter()
                            .any(|item| item["type"].as_str().is_some_and(|v| v.ends_with("_call")))
                    });
                self.receipt = Some((receipt, terminal));
                self.done = true;
            }
            _ => {}
        }
        Ok(())
    }
    fn log_stream(&self, error: Option<&str>) {
        let Some(host) = &self.request.app.portable else {
            return;
        };
        let body = if self.request.scope.sensitive() {
            None
        } else if error.is_none()
            || matches!(
                error,
                Some(
                    "provider-stream-error"
                        | "provider-transport"
                        | "provider-response-too-large"
                        | "invalid-utf8"
                        | "invalid-event-stream"
                        | "missing-usage"
                        | "invalid-usage"
                )
            )
        {
            self.capture.body(host, &self.upstream)
        } else {
            None
        };
        if let Some(reason) = error {
            runtime_event!(self.request.op,tracing::Level::ERROR,event="provider.use",operationId=%self.request.id,
                executionAttemptId=%self.request.scope.id,providerStatus=self.response.status().as_u16(),durationMs=self.sent.elapsed().as_millis() as u64,reason,responseBody=body,truncated=self.capture.incomplete,stage="stream",outcome="failed");
        } else {
            runtime_event!(self.request.op,tracing::Level::DEBUG,event="provider.use",operationId=%self.request.id,
                executionAttemptId=%self.request.scope.id,providerStatus=self.response.status().as_u16(),durationMs=self.sent.elapsed().as_millis() as u64,responseBody=body,truncated=self.capture.incomplete,stage="stream",outcome="captured");
        }
    }
    async fn chunk(&mut self) -> Result<Option<Bytes>> {
        if self.inventory != Inventory::Search || self.done {
            return self.next_chunk().await;
        }
        // Keep only this bounded helper response private until its usage is confirmed.
        let mut raw = Vec::new();
        while let Some(bytes) = self.next_chunk().await? {
            if self.search.client_id.is_none() {
                raw.extend_from_slice(&bytes);
            }
        }
        if self.search.client_id.is_some() {
            runtime_event!(self.request.op,tracing::Level::WARN,event="provider.use",operationId=%self.request.id,
                executionAttemptId=%self.request.scope.id,stage="stream",outcome="unavailable",reason="client-web-search");
            return self.search.unavailable().map(Some);
        }
        Ok(Some(Bytes::from(raw)))
    }

    async fn next_chunk(&mut self) -> Result<Option<Bytes>> {
        if self.done {
            return Ok(None);
        }
        let bytes = loop {
            tokio::select! {
                biased;
                _ = tokio::time::sleep_until(self.next_check) => {
                    self.request.check_shutdown()?;
                    let mut tx = self.request.app.pool.begin().await?;
                    self.request.scope.check_receipt(&mut tx, self.request.id).await?;
                    self.next_check = tokio::time::Instant::now() + Duration::from_millis(350);
                }
                v = self.response.chunk() => break v.map_err(|_|Error("provider-transport"))?.ok_or(Error("missing-usage"))?,
            }
        };
        self.capture.push(&bytes);
        self.total += bytes.len();
        runtime_event!(self.request.op,tracing::Level::TRACE,event="provider.use",operationId=%self.request.id,executionAttemptId=%self.request.scope.id,byteCount=self.total,stage="stream",outcome="received");
        if self.total > LIMIT {
            return Err(Error("provider-response-too-large"));
        }
        self.tail.extend_from_slice(&bytes);
        let offset = match std::str::from_utf8(&self.tail) {
            Ok(_) => self.tail.len(),
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            Err(_) => return Err(Error("invalid-utf8")),
        };
        self.tail.drain(..offset);
        let mut data = bytes.clone();
        while let Some(event) = self.decoder.next(&mut data) {
            if let SseEvent::Message(m) = event.map_err(|_| Error("invalid-event-stream"))? {
                self.message(&m.data)?
            }
        }
        if self.done {
            if !self.tail.is_empty() {
                return Err(Error("invalid-utf8"));
            }
            let (usage, terminal) = self.receipt.take().ok_or(Error("missing-usage"))?;
            self.request
                .record(
                    usage,
                    terminal,
                    std::mem::take(&mut self.web_calls),
                    self.response.status(),
                    self.sent,
                )
                .await?;
            self.turn.take();
            self.outcome_recorded = true;
            if tracing::enabled!(target:"hive",tracing::Level::DEBUG) {
                self.log_stream(None);
            }
        }
        Ok(Some(bytes))
    }
}
async fn handle(
    State(app): State<AppState>,
    Extension(scope): Extension<Scope>,
    Extension(op): Extension<Operation>,
    Extension(turns): Extension<Turns>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> std::result::Result<Response, Response> {
    let request = Arc::new(Exchange {
        app,
        scope,
        op,
        id: Uuid::new_v4(),
    });
    let started = Instant::now();
    let stream = match Stream::open(Arc::clone(&request), &turns, uri.path(), body, headers).await {
        Ok(stream) => stream,
        Err(e) => {
            let stage = match e.0 {
                "unexpected-tools" => Some("inventory"),
                "turn-limit" => Some("turns"),
                _ => None,
            };
            if let Some(stage) = stage {
                runtime_event!(request.op,tracing::Level::WARN,event="provider.use",operationId=%request.id,executionAttemptId=%request.scope.id,stage=stage,dispatched=false,reason=e.0,outcome="denied");
                request.record_response(None, e.0, started).await;
            }
            return Err(request.error(e));
        }
    };
    let chunks = futures_util::stream::try_unfold(stream, |mut s| async move {
        match s.chunk().await {
            Ok(chunk) => Ok(chunk.map(|b| (b, s))),
            Err(e) => {
                s.record_failure(e.0).await.map_err(std::io::Error::other)?;
                s.request.error(e);
                Err(std::io::Error::other("incomplete-stream"))
            }
        }
    });
    Response::builder()
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-store")
        .body(Body::from_stream(chunks))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}
