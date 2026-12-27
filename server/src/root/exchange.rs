//! Validate a complete provider batch before any tool can change Hive.
//! The durable record contains correlation data only (ADR 0016).
use super::*;
use crate::{
    diagnostics::{Operation, provider::Capture, runtime_event},
    portable::{Host, Upstream},
    providers::Protocol,
};
use tokio::time::{Instant, timeout, timeout_at};

const INVALID: Error = Error("invalid-provider-response");

pub(super) struct Call {
    pub id: String,
    pub name: String,
    pub args: serde_json::Map<String, Value>,
}
pub(super) struct Reply {
    pub blocks: Vec<Value>,
    pub calls: Vec<Call>,
    pub text: String,
    pub exchange: String,
}

fn safe_fields(value: &Value, permits: &impl Fn(&str) -> bool) -> bool {
    match value {
        Value::String(s) => permits(s),
        Value::Array(v) => v.iter().all(|item| safe_fields(item, permits)),
        Value::Object(m) => m.values().all(|item| safe_fields(item, permits)),
        _ => true,
    }
}

fn decode(
    mut value: Value,
    messages: bool,
    permits: impl Fn(&str) -> bool,
    exchange: String,
) -> Result<Reply> {
    let field = if messages {
        if value["type"] != "message"
            || value["role"] != "assistant"
            || !matches!(
                value["stop_reason"].as_str(),
                Some("tool_use" | "end_turn" | "stop_sequence")
            )
        {
            return Err(INVALID);
        }
        "content"
    } else {
        if value["status"] != "completed" {
            return Err(INVALID);
        }
        "output"
    };
    let Some(Value::Array(blocks)) = value.get_mut(field).map(Value::take) else {
        return Err(INVALID);
    };
    let mut text = vec![];
    let mut calls = vec![];
    for block in &blocks {
        // Responses can mark the envelope complete while an individual
        // output item is still partial. Validate the batch before dispatch.
        if !messages && block.get("status").is_some_and(|s| s != "completed") {
            return Err(INVALID);
        }
        match block["type"].as_str() {
            Some("text") if messages => text.push(block["text"].as_str().ok_or(INVALID)?),
            Some("message") if !messages && block["role"] == "assistant" => {
                for item in block["content"].as_array().ok_or(INVALID)? {
                    if item["type"] == "output_text" {
                        text.push(item["text"].as_str().ok_or(INVALID)?)
                    }
                }
            }
            Some("tool_use") if messages => {
                calls.push(call(block, "id", block["input"].clone(), &permits)?)
            }
            Some("function_call") if !messages => {
                // Responses encodes the arguments as a second JSON document.
                let args = serde_json::from_str(block["arguments"].as_str().ok_or(INVALID)?)
                    .map_err(|_| INVALID)?;
                calls.push(call(block, "call_id", args, &permits)?);
            }
            _ => {}
        }
    }
    let has_tools = !calls.is_empty();
    if messages && (value["stop_reason"] == "tool_use") != has_tools {
        return Err(INVALID);
    }
    let text = text.join("\n");
    if calls.len() > 12 || !permits(&text) || (calls.is_empty() && checked(&text).is_err()) {
        return Err(INVALID);
    }
    Ok(Reply {
        blocks,
        calls,
        text,
        exchange,
    })
}

fn call(block: &Value, id: &str, args: Value, permits: &impl Fn(&str) -> bool) -> Result<Call> {
    if !safe_fields(&args, permits) {
        return Err(INVALID);
    }
    let Value::Object(args) = args else {
        return Err(INVALID);
    };
    Ok(Call {
        id: block[id].as_str().ok_or(INVALID)?.into(),
        name: block["name"].as_str().ok_or(INVALID)?.into(),
        args,
    })
}

pub(super) async fn request(
    host: &Host,
    upstream: &Upstream,
    hive: &tools::Hive,
    body: Value,
    deadline: Instant,
) -> Result<Reply> {
    let op = Operation::new(
        hive.state.instance_id.clone(),
        None,
        "hosted-root",
        "inference",
    );
    let turn = hive.turn.id;
    let outgoing = upstream.request(&host.client, false).json(&body);
    // Serialize admission with provider withdrawal. Do not hold the database
    // writer while the network is in use.
    let mut admission = hive.state.pool.begin_with("BEGIN IMMEDIATE").await?;
    hive.authorize(&mut admission).await?;
    sqlx::query("INSERT INTO root_exchanges(id,turn,duration_ms) VALUES(?,?,0)")
        .bind(&op.id)
        .bind(turn)
        .execute(&mut *admission)
        .await?;
    admission.commit().await?;
    let mut dispatched = false;
    let mut capture = Capture::default();
    let mut status = None;
    let mut usage = None;
    let read = async {
        hive.authorize(&mut *hive.state.pool.acquire().await?)
            .await?;
        dispatched = true;
        runtime_event!(op,tracing::Level::INFO,event="root.provider",operationId=%op.id,
            rootTurnId=turn,protocol=?upstream.protocol,outcome="dispatched");
        let mut response = outgoing
            .send()
            .await
            .map_err(|_| Error("provider-transport"))?;
        let code = response.status();
        status = Some(code.as_u16());
        if !code.is_success() {
            capture.read(response).await;
            return Err(Error(capture.reason(code.as_u16())));
        }
        let mut bytes = zeroize::Zeroizing::new(Vec::new());
        while let Some(chunk) = response.chunk().await.map_err(|_| INVALID)? {
            capture.push(&chunk);
            if bytes.len() + chunk.len() > 1024 * 1024 {
                return Err(INVALID);
            }
            bytes.extend_from_slice(&chunk);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        let counts = &value["usage"];
        usage = match upstream.protocol {
            Protocol::Messages => crate::inference::messages_usage(counts, counts).ok(),
            Protocol::Responses => crate::inference::responses_usage(counts).ok(),
            Protocol::ChatCompletions => None,
        };
        let settings = host.settings.read().await;
        decode(
            value,
            upstream.protocol == Protocol::Messages,
            |s| settings.permits_reply(s, upstream),
            op.id.clone(),
        )
    };
    let result = timeout_at(deadline, read).await.unwrap_or_else(|_| {
        // The turn deadline can cancel Capture::read before its own timeout.
        // Mask any partial credential at the end of the interrupted body.
        capture.incomplete = true;
        Err(Error("provider-timeout"))
    });
    let duration = op.started.elapsed().as_millis() as i64;
    let reason = result.as_ref().err().map(|e| e.0);
    if let Some(code) = reason {
        // Never log an invalid or partially decoded success. An encoded
        // function argument may contain an echoed credential.
        let rejected = status.is_some_and(|s| !(200..300).contains(&s));
        runtime_event!(op,tracing::Level::ERROR,event="root.provider",operationId=%op.id,
            rootTurnId=turn,status,durationMs=duration,reason=code,outcome="failed",
            truncated=capture.incomplete,responseBody=if rejected {capture.body(host,upstream)} else {None});
    } else {
        runtime_event!(op,tracing::Level::DEBUG,event="root.provider",operationId=%op.id,
            rootTurnId=turn,status,durationMs=duration,outcome="captured",
            truncated=capture.incomplete,responseBody=capture.body(host,upstream));
        runtime_event!(op,tracing::Level::INFO,event="root.provider",operationId=%op.id,
            rootTurnId=turn,status,durationMs=duration,outcome="replied");
    }
    let save =
        sqlx::query("UPDATE root_exchanges SET status=?,duration_ms=?,reason=?,usage=? WHERE id=?")
            .bind(status)
            .bind(duration)
            .bind(reason)
            .bind(usage.as_ref().map(Json))
            .bind(&op.id)
            .execute(&hive.state.pool);
    let committed = matches!(timeout(Duration::from_millis(250), save).await, Ok(Ok(result)) if result.rows_affected()==1);
    if !committed {
        runtime_event!(op,tracing::Level::WARN,event="root.provider",operationId=%op.id,rootTurnId=turn,outcome="trace-unconfirmed");
    }
    if !dispatched {
        // A local denial incurs no token charge or missing usage receipt.
        return result;
    }
    if let Some(usage) = usage.filter(|_| committed) {
        runtime_event!(op,tracing::Level::INFO,event="provider.use",operationId=%op.id,
            rootTurnId=turn,inputTokens=usage["inputTokens"].as_u64(),outputTokens=usage["outputTokens"].as_u64(),outcome="confirmed",committed=true);
    } else {
        runtime_event!(op,tracing::Level::WARN,event="provider.use",operationId=%op.id,
            rootTurnId=turn,outcome="incomplete",committed=false);
    }
    result
}

pub(super) async fn exhausted(hive: &tools::Hive, last: &str) -> Error {
    let op = Operation::new(
        hive.state.instance_id.clone(),
        Some(last),
        "hosted-root",
        "inference",
    );
    let save = sqlx::query("UPDATE root_exchanges SET reason='turn-limit' WHERE id=?")
        .bind(last)
        .execute(&hive.state.pool);
    let confirmed =
        matches!(timeout(Duration::from_millis(250),save).await,Ok(Ok(r)) if r.rows_affected()==1);
    runtime_event!(op,tracing::Level::WARN,event="root.provider",operationId=%op.id,rootTurnId=hive.turn.id,
        reason="turn-limit",outcome="stopped",committed=confirmed);
    Error("turn-limit")
}
