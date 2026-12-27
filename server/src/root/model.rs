use super::tools::Hive;
use super::*;
use crate::{
    portable::{Host, Upstream},
    providers::{Binding, Protocol},
};
use rmcp::{
    ServiceExt,
    model::{CallToolRequestParams, ClientConfig, Tool},
};

const GUIDANCE: &str = include_str!("prompt.txt");
const INVALID: Error = Error("invalid-provider-response");
const MCP: Error = Error("root-tools-unavailable");
const EDIT_FIRST: &str =
    "Please use Edit in Schedules to change the saved task before resuming it.";
const CLARIFY_TASK: &str = "What should the team do, and when should it start?";

pub(super) async fn respond(state: &AppState, turn: &Turn) -> Result<String> {
    let host = state
        .portable
        .as_deref()
        .ok_or(Error("direct-provider-required"))?;
    let mut tx = state.pool.begin().await?;
    let root: String = sqlx::query_scalar("SELECT root_agent_id FROM companies")
        .fetch_one(&mut *tx)
        .await?;
    let binding = providers::binding(&mut tx, &root).await?;
    providers::check_binding(&mut tx, &binding).await?;
    let revision = providers::state(&mut tx).await?.revision;
    let (name, proof): (String, Vec<u8>) = sqlx::query_as(
        "SELECT c.name,p.verifier FROM portable_providers p
         JOIN provider_connections c ON c.id=p.connection_id WHERE c.id=?",
    )
    .bind(&binding.connection_id)
    .fetch_one(&mut *tx)
    .await?;
    let mut turn = turn.clone();
    if let Some(subject) = &turn.subject {
        turn.body = action_context(&mut tx, subject).await?;
    }
    let mut input = vec![];
    if turn.kind == Kind::Chat {
        for message in history(&mut tx, Audience::Root, turn.id, "", 32).await? {
            if matches!(message["role"].as_str(), Some("user" | "assistant")) {
                let mut content = message["body"].as_str().ok_or(INVALID)?.to_owned();
                if !message["receipt"].is_null() {
                    content.push_str(&format!("\n[Hive receipt {}]", message["receipt"]));
                }
                input.push(json!({"role":message["role"],"content":content}));
            }
        }
    } else {
        input.push(json!({"role":"user","content":turn.body}));
    }
    tx.commit().await?;
    let upstream = host.upstream(&name, &proof).await?;
    let hive = Hive {
        state: state.clone(),
        turn,
        revision,
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(binding.seconds as u64);
    // Leave the provider deadline room to persist its bounded failure trace.
    tokio::time::timeout_at(
        deadline + Duration::from_millis(300),
        complete(host, &upstream, &binding, hive, input, deadline),
    )
    .await
    .map_err(|_| Error("provider-timeout"))?
}

fn definition(t: Tool, messages: bool) -> Value {
    if messages {
        json!({"name":t.name,"description":t.description,"input_schema":t.input_schema})
    } else {
        json!({"type":"function","name":t.name,"description":t.description,"parameters":t.input_schema,"strict":false})
    }
}

// Each call commits independently. Resolve conflicting proposals before
// executing the first one, regardless of the order chosen by the provider.
fn check_parallel(kind: Kind, calls: &[exchange::Call]) -> Result<Option<&'static str>> {
    let mut targets = std::collections::HashSet::new();
    let mut proposals = std::collections::HashMap::new();
    for call in calls {
        let name = call.name.as_str();
        let subject = match name {
            "schedule_change" => {
                let edit = tools::schedule_edit(Value::Object(call.args.clone()));
                if !edit.is_ok_and(|change| targets.insert(change.id)) {
                    return Ok(Some(EDIT_FIRST));
                }
                continue;
            }
            // Chat can answer separate questions. An automated turn is
            // bound to a single review, clarification or occurrence.
            "clarification_answer" if kind == Kind::Chat => call
                .args
                .get("clarificationId")
                .and_then(Value::as_str)
                .map(str::trim),
            "clarification_answer" | "ticket_assign" | "schedule_create" | "review_result" => None,
            _ => continue,
        };
        if let Some(previous) = proposals.insert((name, subject), &call.args)
            && previous != &call.args
        {
            if kind != Kind::Chat {
                return Err(INVALID);
            }
            return Ok(Some(if name == "clarification_answer" {
                "What answer should I send the team?"
            } else {
                CLARIFY_TASK
            }));
        }
    }
    Ok(None)
}

async fn complete(
    host: &Host,
    upstream: &Upstream,
    binding: &Binding,
    hive: Hive,
    mut input: Vec<Value>,
    deadline: tokio::time::Instant,
) -> Result<String> {
    let (client, server) = tokio::io::duplex(65536);
    let (service, peer) = tokio::join!(
        hive.clone().serve(server),
        ClientConfig::default().serve(client)
    );
    let _service = service.map_err(|_| MCP)?;
    let peer = peer.map_err(|_| MCP)?;
    let messages = upstream.protocol == Protocol::Messages;
    let tools: Vec<_> = peer
        .list_all_tools()
        .await
        .map_err(|_| MCP)?
        .into_iter()
        .map(|t| definition(t, messages))
        .collect();
    let now = jiff::Timestamp::now()
        .in_tz(&hive.turn.zone)
        .map_err(|_| Error("invalid-input"))?;
    let instructions = format!(
        "{GUIDANCE}\nLocal time {now}. Current event {:?}.",
        hive.turn.kind
    );
    let mut last = String::new();
    let mut clarification: Option<&str> = None;
    for _ in 0..binding.max_turns {
        let mut body = if messages {
            json!({"system":instructions,"messages":input,"max_tokens":4096})
        } else {
            json!({"instructions":instructions,"input":input,"store":false,"max_output_tokens":4096,"include":["reasoning.encrypted_content"]})
        };
        body["tools"] = json!(tools);
        body["model"] = json!(binding.model);
        body["stream"] = json!(false);
        if let Some(effort) = &binding.effort {
            body[if messages {
                "output_config"
            } else {
                "reasoning"
            }] = json!({"effort":effort});
        }
        let reply = exchange::request(host, upstream, &hive, body, deadline).await?;
        hive.authorize(&mut *hive.state.pool.acquire().await?)
            .await?;
        if reply.calls.is_empty() {
            return Ok(checked(&reply.text)?.into());
        }
        if reply
            .calls
            .iter()
            .any(|call| !tools.iter().any(|tool| tool["name"] == call.name))
        {
            return Err(Error("not-permitted"));
        }
        if reply.calls.len() > 1
            && let Some(question) = check_parallel(hive.turn.kind, &reply.calls)?
        {
            return Ok(clarification.unwrap_or(question).to_owned());
        }
        last = reply.exchange;
        if messages {
            input.push(json!({"role":"assistant","content":reply.blocks}));
        } else {
            input.extend(reply.blocks);
        }
        // A batch may propose a schedule and an immediate ticket in either order.
        let scheduling = reply
            .calls
            .iter()
            .any(|call| call.name == "schedule_create");
        // Even if the read comes first, the model cannot have seen its
        // result when it proposed a decision in the same response.
        let inspecting = reply
            .calls
            .iter()
            .any(|call| call.name == "attachment_read");
        let mut results = vec![];
        for exchange::Call { id, name, args } in reply.calls {
            // Root may ask a follow-up in its own words. A second attempt
            // cannot drop a rejected constraint, start or resume work.
            let changes_work = matches!(
                name.as_str(),
                "schedule_create" | "schedule_change" | "ticket_assign"
            );
            if changes_work && let Some(question) = clarification {
                return Ok(question.to_owned());
            }
            let output = if inspecting && name == "review_result" {
                json!({"error":"inspect-attachment-first"})
            } else if scheduling && name == "ticket_assign" {
                json!({"error":"conflicting-action"})
            } else {
                let call = CallToolRequestParams::new(name).with_arguments(args);
                let response = peer.call_tool(call).await.map_err(|_| MCP)?;
                if hive.turn.kind != Kind::Chat
                    && response.is_error != Some(true)
                    && sqlx::query_scalar::<_, bool>("SELECT finished FROM root_turns WHERE id=?")
                        .bind(hive.turn.id)
                        .fetch_one(&hive.state.pool)
                        .await?
                {
                    return Ok(String::new());
                }
                response.structured_content.ok_or(MCP)?
            };
            if hive.turn.kind == Kind::Chat && changes_work {
                clarification = match output["error"].as_str() {
                    Some(code) if code == QUIET_REQUIRED.0 => Some(
                        "Please repeat the condition for closing this task quietly, or tell me to report every result.",
                    ),
                    Some("schedule-editor-required") => Some(EDIT_FIRST),
                    Some("invalid-timing" | "past-occurrence") => Some(
                        "When should this task run? Minute and hour intervals start when the schedule is created.",
                    ),
                    Some("invalid-input") => Some(CLARIFY_TASK),
                    Some("unknown-or-ambiguous-team") => Some(
                        "Which team should receive this task? Please give the manager’s name or board prefix.",
                    ),
                    _ => None,
                };
                if let Some(question) = clarification {
                    // Record the need for owner input before the next exchange.
                    // A restart or failed reply must not retry this turn with
                    // the rejected constraint missing.
                    sqlx::query(
                        "UPDATE root_turns SET fallback=coalesce(fallback,?) WHERE id=? AND NOT finished",
                    )
                    .bind(question)
                    .bind(hive.turn.id)
                    .execute(&hive.state.pool)
                    .await?;
                }
            }
            let output = output.to_string();
            results.push(if messages {
                json!({"type":"tool_result","tool_use_id":id,"content":output})
            } else {
                json!({"type":"function_call_output","call_id":id,"output":output})
            });
        }
        if messages {
            input.push(json!({"role":"user","content":results}));
        } else {
            input.extend(results);
        }
    }
    Err(exchange::exhausted(&hive, &last).await)
}
