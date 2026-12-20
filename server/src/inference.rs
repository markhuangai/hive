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
    num::NonZeroUsize,
    sync::Arc,
    time::{Duration, Instant},
};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Error>;
const LIMIT: usize = 16 * 1024 * 1024;

pub fn routes(app: &AppState) -> Router<AppState> {
    Router::new()
        .route("/v1/messages", post(handle))
        .route("/v1/responses", post(handle))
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
    tools: Vec<Tool>,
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

fn validate(scope: &Scope, path: &str, body: &Bytes) -> Result<Protocol> {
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
    let mut names = vec![];
    for tool in &data.tools {
        let name = tool.name.as_str();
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
    Ok(protocol)
}
struct Exchange {
    app: AppState,
    scope: Scope,
    op: Operation,
    id: Uuid,
}
impl Exchange {
    async fn authorize(&self, retry: bool) -> Result<crate::portable::Upstream> {
        let host = self
            .app
            .portable
            .as_ref()
            .ok_or(Error("configuration-mode-mismatch"))?;
        let mut tx = self.app.pool.begin_with("BEGIN IMMEDIATE").await?;
        let s = &self.scope;
        s.check(&mut tx).await?;
        let b = s.request_config().0;
        let (name,proof)=sqlx::query_as::<_,(String,Vec<u8>)>("SELECT c.name,p.verifier FROM provider_connections c JOIN portable_providers p ON p.connection_id=c.id WHERE c.id=? AND c.destination_revision=? AND c.enabled").bind(&b.connection_id).bind(b.destination_revision).fetch_one(&mut *tx).await?;
        let (sent,received,finished,retries)=sqlx::query_as::<_,(i64,i64,bool,i64)>("SELECT count(*) FILTER(WHERE kind='provider.send'), count(*) FILTER(WHERE kind='provider.usage'), coalesce(max(kind='provider.usage' AND detail->>'$.terminal'=1),0),count(*) FILTER(WHERE kind='provider.retry') FROM runtime_events WHERE attempt_id=?").bind(&s.id).fetch_one(&mut *tx).await?;
        if finished
            || (!retry && (sent != received || sent >= b.max_turns))
            || (retry && (sent != received + 1 || retries != 0))
        {
            return Err(Error("unexpected-retry"));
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
        Ok(p)
    }
    async fn live(&self) -> Result<()> {
        if self
            .app
            .portable
            .as_ref()
            .is_none_or(|h| *h.shutdown.borrow())
        {
            return Err(Error("shutdown"));
        }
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
        body: Bytes,
        headers: HeaderMap,
    ) -> Result<(reqwest::Response, crate::portable::Upstream, Instant)> {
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
            let upstream = self.authorize(retry).await?;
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
                        reason,responseBody=capture.body(&provider,&upstream),truncated=capture.incomplete,outcome="rejected");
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
            return Ok((response, upstream, sent));
        }
        Err(Error("provider-rejected"))
    }
    async fn record(
        &self,
        usage: Value,
        terminal: bool,
        status: StatusCode,
        sent: Instant,
    ) -> Result<()> {
        let mut tx = self.app.pool.begin_with("BEGIN IMMEDIATE").await?;
        self.scope.check(&mut tx).await?;
        let receipt = json!({"requestId":self.id,"usage":usage,"terminal":terminal});
        let prior=sqlx::query_scalar::<_,sqlx::types::Json<Value>>("SELECT detail FROM runtime_events WHERE attempt_id=? AND kind='provider.usage' AND detail->>'$.requestId'=?")
            .bind(&self.scope.id).bind(self.id.to_string()).fetch_optional(&mut *tx).await?;
        if let Some(existing) = &prior {
            if existing.0 != receipt {
                return Err(Error("usage-conflict"));
            }
        } else {
            runtime::event(&mut tx, &self.scope.id, "provider.usage", receipt).await?
        }
        tx.commit().await?;
        if prior.is_none() {
            self.record_response(Some(status), "confirmed", sent).await;
        }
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
}
impl Drop for Stream {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        // A downstream disconnect can drop the body without polling chunk() again.
        self.capture.incomplete = true;
        self.log_stream(Some("provider-transport"));
        let request = Arc::clone(&self.request);
        let status = self.response.status();
        let sent = self.sent;
        tokio::spawn(async move {
            request
                .record_response(Some(status), "provider-transport", sent)
                .await;
        });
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
impl Stream {
    fn message(&mut self, data: &str) -> Result<()> {
        if self.done && data == "[DONE]" {
            return Ok(());
        }
        if self.done {
            return Err(Error("invalid-event-stream"));
        }
        let v: Value = serde_json::from_str(data).map_err(|_| Error("invalid-event-stream"))?;
        let kind = v["type"].as_str().ok_or(Error("invalid-event-stream"))?;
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
            (Protocol::Messages, "message_delta") if v["delta"]["stop_reason"].is_string() => {
                let start = self.start.as_ref().ok_or(Error("missing-usage"))?;
                let u = &v["usage"];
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
                if self.receipt.is_some() {
                    return Err(Error("invalid-event-stream"));
                }
                self.receipt = Some((
                    usage(input, count(&u["output_tokens"])?, read, write, 0)?,
                    v["delta"]["stop_reason"] != "tool_use",
                ));
            }
            (Protocol::Messages, "message_stop") => self.done = true,
            (Protocol::Responses, "response.completed" | "response.incomplete") => {
                let r = &v["response"];
                let u = &r["usage"];
                let input = count(&u["input_tokens"])?;
                let output = count(&u["output_tokens"])?;
                if count(&u["total_tokens"])? != input + output {
                    return Err(Error("invalid-usage"));
                }
                let terminal = kind == "response.incomplete"
                    || !r["output"].as_array().is_some_and(|items| {
                        items
                            .iter()
                            .any(|item| item["type"].as_str().is_some_and(|v| v.ends_with("_call")))
                    });
                self.receipt = Some((
                    usage(
                        input,
                        output,
                        optional(&u["input_tokens_details"]["cached_tokens"])?,
                        0,
                        optional(&u["output_tokens_details"]["reasoning_tokens"])?,
                    )?,
                    terminal,
                ));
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
        let body = if error.is_none()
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
            ) {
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
        if self.done {
            return Ok(None);
        }
        let bytes = loop {
            tokio::select! {
                biased;
                _ = tokio::time::sleep_until(self.next_check) => {
                    self.request.live().await?;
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
                .record(usage, terminal, self.response.status(), self.sent)
                .await?;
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
    let protocol=validate(&request.scope,uri.path(),&body).map_err(|e|{
        runtime_event!(request.op,tracing::Level::WARN,event="provider.use",executionAttemptId=%request.scope.id,reason=e.0,outcome="denied");
        request.error(e)
    })?;
    let (response, upstream, sent) = request
        .send(protocol, body, headers)
        .await
        .map_err(|e| request.error(e))?;
    let stream = Stream {
        request,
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
    };
    let chunks = futures_util::stream::try_unfold(stream, |mut s| async move {
        match s.chunk().await {
            Ok(chunk) => Ok(chunk.map(|b| (b, s))),
            Err(e) => {
                s.done = true;
                if e.0 != "provider-stream-error" {
                    s.capture.incomplete = true;
                }
                s.log_stream(Some(e.0));
                s.request
                    .record_response(Some(s.response.status()), e.0, s.sent)
                    .await;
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
