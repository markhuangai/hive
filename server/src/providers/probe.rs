use super::*;
use crate::diagnostics::{provider::Capture, runtime_event};
use crate::portable::{self, Host, Upstream};
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Probe {
    agent_id: String,
    connection_id: Uuid,
    key_id: Option<Uuid>,
    expected_revision: i64,
    model: String,
    effort: Option<String>,
}

// A portal owner can check an unsaved selection without a binding, ticket or runner assignment.
// Resolve the saved destination and credentials here. Never accept a URL, key value or prompt.
pub(crate) async fn test_provider(
    pool: &SqlitePool,
    host: Option<&Host>,
    input: Probe,
    op: &Operation,
) -> Result<Value> {
    // Resolve settings before opening SQLite, in the same lock order as a provider save.
    let (portable, relay) = if let Some(host) = host {
        (Some((host, host.settings.read().await)), None)
    } else {
        let adapter = Adapter::configured().ok_or(Error("runner-offline"))?;
        let status = adapter.status().await?;
        (None, Some((adapter, status.key_id)))
    };
    let mut tx = pool.begin().await?;
    let s = state(&mut tx).await?;
    if s.paused {
        return Err(Error("paused"));
    }
    if s.revision != input.expected_revision {
        return Err(Error("stale-revision"));
    }
    agent(&mut tx, &input.agent_id).await?;
    let c = connection(&mut tx, &input.connection_id.to_string()).await?;
    if !c.enabled {
        return Err(Error("connection-disabled"));
    }
    if c.protocol == Protocol::ChatCompletions {
        return Err(Error("incompatible-protocol"));
    }
    model_id(&input.model)?;
    check_levels(input.effort.as_slice(), &c.provider)?;
    match (portable, relay, input.key_id) {
        (Some((host, settings)), _, None) => {
            portable::settled(&mut tx).await?;
            if !portable::allowed(&mut tx, &c.id, &input.model).await? {
                return Err(Error("model-not-allowed"));
            }
            let proof: Vec<u8> =
                sqlx::query_scalar("SELECT verifier FROM portable_providers WHERE connection_id=?")
                    .bind(&c.id)
                    .fetch_one(&mut *tx)
                    .await?;
            let upstream = settings.upstream(&c.name, &proof)?;
            tx.commit().await?;
            drop(settings);
            send(host, &upstream, &input, op).await?;
        }
        (_, Some((adapter, pinned)), Some(id)) => {
            let key = permission(&mut tx, &input.agent_id, &id.to_string(), &c).await?;
            if pinned != key.recovery_key_id
                || s.recovery_key_id.as_ref() != Some(&key.recovery_key_id)
            {
                return Err(Error("recovery-key-mismatch"));
            }
            let request = json!({
                "operationId":op.id, "connectionId":c.id,
                "context":context(&s,&key), "ciphertext":key.ciphertext,
                "agentId":input.agent_id, "baseUrl":url(&c.base_url)?,
                "protocol":c.protocol, "model":input.model, "effort":input.effort
            });
            tx.commit().await?;
            let result: String = adapter.call("test", Some(&request)).await?;
            if result != "replied" {
                let code = [
                    "test-timeout",
                    "test-no-reply",
                    "provider-authentication",
                    "provider-redirect",
                    "provider-rate-limit",
                    "provider-unavailable",
                    "provider-transport",
                    "invalid-model",
                    "invalid-thinking",
                ]
                .into_iter()
                .find(|&v| v == result)
                .unwrap_or("test-rejected");
                return Err(Error(code));
            }
        }
        _ => return Err(Error("invalid-input")),
    }
    let current = state(&mut *pool.acquire().await?).await?;
    if current.revision != s.revision
        || current.paused
        || current.installation_id != s.installation_id
    {
        return Err(Error("stale-revision"));
    }
    Ok(json!({"replied":true}))
}

fn transport(error: reqwest::Error) -> Error {
    Error(if error.is_timeout() {
        "test-timeout"
    } else {
        "provider-transport"
    })
}

async fn send(host: &Host, upstream: &Upstream, input: &Probe, op: &Operation) -> Result<()> {
    let greeting = json!([{"role":"user","content":"Hi"}]);
    let mut body = json!({"model":input.model,"stream":false});
    let messages = upstream.protocol == Protocol::Messages;
    if messages {
        body["messages"] = greeting;
        body["max_tokens"] = json!(1024);
    } else {
        body["input"] = greeting;
        body["max_output_tokens"] = json!(1024);
        body["store"] = json!(false);
    }
    if let Some(level) = &input.effort {
        let field = if messages {
            "output_config"
        } else {
            "reasoning"
        };
        body[field] = json!({"effort":level});
    }
    let request = upstream
        .request(&host.client, false)
        .timeout(Duration::from_secs(15))
        .json(&body);
    let start = Instant::now();
    runtime_event!(op,tracing::Level::INFO,event="provider.test",operationId=%op.id,
        connectionId=%input.connection_id,protocol=?upstream.protocol,method="POST",outcome="dispatched");
    let mut capture = Capture::default();
    let mut status = None;
    let result = match request.send().await {
        Ok(response) => {
            status = Some(response.status().as_u16());
            read_reply(response, messages, &mut capture).await
        }
        Err(error) => Err(transport(error)),
    };
    let duration = start.elapsed().as_millis() as u64;
    if let Err(error) = &result {
        runtime_event!(op,tracing::Level::ERROR,event="provider.test",operationId=%op.id,
            status,durationMs=duration,reason=error.0,outcome="failed",truncated=capture.incomplete,
            responseBody=status.and_then(|_|capture.body(host,upstream)));
    } else {
        runtime_event!(op,tracing::Level::DEBUG,event="provider.test",operationId=%op.id,
            status,durationMs=duration,outcome="captured",truncated=capture.incomplete,
            responseBody=capture.body(host,upstream));
        runtime_event!(op,tracing::Level::INFO,event="provider.test",operationId=%op.id,
            status,durationMs=duration,outcome="replied");
    }
    result
}

async fn read_reply(
    mut response: reqwest::Response,
    messages: bool,
    capture: &mut Capture,
) -> Result<()> {
    if !response.status().is_success() {
        let status = response.status().as_u16();
        capture.read(response).await;
        return Err(Error(match capture.reason(status) {
            "provider-rejected" => "test-rejected",
            code => code,
        }));
    }

    let mut bytes = zeroize::Zeroizing::new(Vec::new());
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        capture.incomplete = true;
        transport(error)
    })? {
        capture.push(&chunk);
        if bytes.len() + chunk.len() > 256 * 1024 {
            return Err(Error("test-no-reply"));
        }
        bytes.extend_from_slice(&chunk);
    }
    let reply: Value = serde_json::from_slice(&bytes).map_err(|_| Error("test-no-reply"))?;
    let has_text = |message: &Value, kind: &str| {
        message["role"] == "assistant"
            && message["content"].as_array().is_some_and(|blocks| {
                blocks.iter().any(|b| {
                    b["type"] == kind && b["text"].as_str().is_some_and(|v| !v.trim().is_empty())
                })
            })
    };
    let replied = if messages {
        reply["type"] == "message" && has_text(&reply, "text")
    } else {
        reply["status"] == "completed"
            && reply["output"].as_array().is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item["type"] == "message" && has_text(item, "output_text"))
            })
    };
    if !replied {
        return Err(Error("test-no-reply"));
    }
    Ok(())
}
