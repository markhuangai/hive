use crate::{
    adapter::Adapter,
    api::Principal,
    db,
    providers::{self, Binding, Error},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqlitePool, types::Json};
use uuid::Uuid;
type Result<T> = std::result::Result<T, Error>;

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: String,
    agent_id: String,
    ticket_key: String,
    action_kind: String,
    status: String,
    reason: String,
    model: String,
    effort: Option<String>,
    slot: i64,
    started_at: i64,
    tool: Option<String>,
}
pub async fn read(pool: &SqlitePool, p: &Principal) -> Result<Value> {
    providers::owner(p)?;
    let paused: bool = sqlx::query_scalar("SELECT paused FROM hive_runtime")
        .fetch_one(pool)
        .await?;
    let attempts = sqlx::query_as::<_, Summary>(
        "SELECT *, config->>'$.model' model, config->>'$.effort' effort FROM runtime_attempts
         ORDER BY started_at DESC, rowid DESC",
    )
    .fetch_all(pool)
    .await?;
    let available = match Adapter::configured() {
        Some(a) => a.status().await.is_ok(),
        None => false,
    };
    Ok(json!({"paused":paused,"attempts":attempts,"runnerAvailable":available}))
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Control {
    operation_id: Uuid,
    attempt_id: Uuid,
    action: String,
    #[serde(default)]
    note: String,
}
pub async fn control(
    pool: &SqlitePool,
    p: &Principal,
    input: Control,
    operation: &Operation,
) -> Result<Value> {
    providers::owner(p)?;
    let op = input.operation_id.to_string();
    let id = input.attempt_id.to_string();
    let intent = db::digest(&json!(input).to_string());
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some((previous, revision)) = sqlx::query_as::<_, (Vec<u8>, i64)>(
        "SELECT intent,revision FROM provider_writes WHERE operation_id=?",
    )
    .bind(&op)
    .fetch_optional(&mut *tx)
    .await?
    {
        if previous != intent {
            return Err(Error("operation-id-conflict"));
        }
        return Ok(json!({"operationId":op,"revision":revision}));
    }
    let s = providers::state(&mut tx).await?;
    let status: String = sqlx::query_scalar("SELECT status FROM runtime_attempts WHERE id=?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Error("not-found"))?;
    if input.action == "retry" {
        let eligible: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runtime_attempts r JOIN ticket_actions a ON
             a.id=r.action_id AND a.attempt_id=r.claim_id AND a.actor=r.agent_id WHERE
             r.id=? AND r.tool IS NULL AND NOT EXISTS( SELECT 1 FROM runtime_attempts
             later WHERE later.action_id=r.action_id AND later.generation>r.generation))",
        )
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
        if !eligible {
            return Err(Error("stale-attempt"));
        }
    }
    let next = match (input.action.as_str(), status.as_str()) {
        ("cancel", "starting" | "running") => "cancelling",
        ("retry", "failed" | "cancelled" | "resolved") if !s.paused => "retry",
        ("resolve", "uncertain") if !input.note.trim().is_empty() && input.note.len() <= 2048 => {
            "resolved"
        }
        _ => return Err(Error("invalid-transition")),
    };
    sqlx::query(
        "UPDATE runtime_attempts SET status=?, reason='owner-decision', token_digest=NULL,
         lease_until=CASE WHEN ?='cancelling' THEN min(lease_until,?) ELSE lease_until END,
         cancel_generation=cancel_generation+1 WHERE id=?",
    )
    .bind(next)
    .bind(next)
    .bind(db::now())
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO runtime_events(attempt_id,kind,at,detail) VALUES(?,?,?,?)")
        .bind(&id)
        .bind(next)
        .bind(db::now())
        .bind(Json(json!({"operationId":op,"note":input.note})))
        .execute(&mut *tx)
        .await?;
    let revision = s.revision + 1;
    sqlx::query("UPDATE hive_runtime SET revision=?")
        .bind(revision)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO provider_writes VALUES(?,?,?,'committed')")
        .bind(&op)
        .bind(revision)
        .bind(intent)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    runtime_event!(operation,tracing::Level::INFO,event="runtime.control",stage=%input.action,executionAttemptId=%id,operationId=%op,outcome=next,committed=true);
    Ok(json!({"operationId":op,"revision":revision}))
}

use crate::{
    api::AppState,
    diagnostics::{Operation, runtime_event},
    mcp, tickets,
};
use axum::{
    Json as Body, Router,
    extract::{Request, State},
    http::{HeaderMap, StatusCode},
    middleware::Next,
    response::Response,
    routing::post,
};
use sqlx::SqliteConnection;
use std::sync::Arc;

#[derive(Clone, sqlx::FromRow)]
pub struct Scope {
    id: String,
    agent_id: String,
    pub ticket_key: String,
    pub action_id: String,
    operation_id: String,
    config: Json<Value>,
    status: String,
    runner_instance: Option<String>,
    generation: i64,
}
impl Scope {
    pub fn tools(kind: &str, root: bool) -> Vec<&'static str> {
        let mut tools = vec!["ticket_read"];
        match kind {
            "assignment" => {
                tools.extend([
                    "ticket_delegate",
                    "ticket_child",
                    "ticket_clarify",
                    "ticket_submit",
                    "ticket_question",
                ]);
                if root {
                    tools.push("ticket_message_append")
                }
            }
            "review" => tools.extend(["ticket_review_decide", "ticket_clarify", "ticket_question"]),
            "dispatch" => tools.push("ticket_dispatch"),
            "clarification" => tools.push("ticket_direction"),
            _ => {}
        }
        tools
    }
    pub fn permits(&self, name: &str) -> bool {
        self.config["tools"]
            .as_array()
            .is_some_and(|tools| tools.iter().any(|tool| tool == name))
    }
    async fn authenticate(db: &mut SqliteConnection, h: &HeaderMap) -> Result<Self> {
        let token = h
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.strip_prefix("Bearer "))
            .ok_or(Error("missing-attempt"))?;
        sqlx::query_as("SELECT * FROM runtime_attempts WHERE token_digest=?")
            .bind(db::digest(token))
            .fetch_optional(db)
            .await?
            .ok_or(Error("unknown-attempt"))
    }
    pub async fn check(&self, db: &mut SqliteConnection) -> Result<Value> {
        let valid: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runtime_attempts r JOIN ticket_actions a ON
             a.id=r.action_id AND a.attempt_id=r.claim_id AND a.actor=r.agent_id AND a.slot=r.slot
             AND a.kind=r.action_kind JOIN tickets t ON t.id=a.ticket_id AND
             t.ticket_key=r.ticket_key JOIN hive_runtime h ON h.installation_id=r.installation_id
             WHERE r.id=? AND r.generation=? AND r.status=? AND r.status IN ('starting','running')
             AND r.cancel_generation=0 AND r.lease_until>? AND r.token_digest IS NOT NULL AND r.tool
             IS NULL AND h.paused=0)",
        )
        .bind(&self.id)
        .bind(self.generation)
        .bind(&self.status)
        .bind(db::now())
        .fetch_one(&mut *db)
        .await?;
        if !valid {
            return Err(Error("attempt-fenced"));
        }
        let b: Binding =
            serde_json::from_value(self.config.0.clone()).map_err(|_| Error("corrupt-settings"))?;
        if b.agent_id != self.agent_id {
            return Err(Error("invalid-agent"));
        }
        let access = providers::authorize(db, &b).await?;
        if self.config["keyVersion"] != access.version {
            return Err(Error("key-rotated"));
        }
        Ok(access.payload)
    }
    pub fn committed(&self, op: &Operation) {
        runtime_event!(op,tracing::Level::INFO,event="runtime.tool",operationId=%op.id,
            parentOperationId=%self.operation_id,executionAttemptId=%self.id,agentId=%self.agent_id,
            ticketKey=%self.ticket_key,tool=%op.route,generation=self.generation,committed=true,outcome="committed");
    }
    pub async fn record(
        &self,
        db: &mut SqliteConnection,
        op: &Operation,
    ) -> std::result::Result<(), sqlx::Error> {
        // A root reply ends the turn even though the owner conversation keeps its claim.
        sqlx::query(
            "UPDATE runtime_attempts AS r SET tool=?1,token_digest=NULL,reason='tool-committed'
             WHERE r.id=?2 AND (?1='ticket_message_append' OR NOT EXISTS(
                SELECT 1 FROM ticket_actions a WHERE a.id=r.action_id AND a.attempt_id=r.claim_id
                AND a.actor=r.agent_id AND a.slot=r.slot AND a.paused=0))",
        )
        .bind(&op.route)
        .bind(&self.id)
        .execute(&mut *db)
        .await?;
        event(
            db,
            &self.id,
            "tool",
            json!({"operationId":op.id,"tool":op.route}),
        )
        .await
    }
}
async fn event(
    db: &mut SqliteConnection,
    id: &str,
    kind: &str,
    detail: Value,
) -> std::result::Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO runtime_events(attempt_id,kind,at,detail) VALUES(?,?,?,?)")
        .bind(id)
        .bind(kind)
        .bind(db::now())
        .bind(Json(detail))
        .execute(db)
        .await?;
    Ok(())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Admission {
    attempt_id: String,
    instance_id: String,
}
async fn admit(
    State(app): State<AppState>,
    headers: HeaderMap,
    uri: axum::http::Uri,
    Body(input): Body<Admission>,
) -> std::result::Result<Body<Value>, StatusCode> {
    let launch = uri.path() == "/v1/launch";
    let op = Operation::new(app.instance_id.clone(), None, "runtime", "admission");
    let mut tx = app
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let s = Scope::authenticate(&mut tx, &headers)
        .await
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    let kind = if launch {
        "runtime.launch"
    } else {
        "provider.use"
    };
    if s.id != input.attempt_id
        || s.config["instance"] != input.instance_id
        || (launch && (s.status != "starting" || s.runner_instance.is_some()))
        || (!launch
            && (s.status != "running" || s.runner_instance.as_ref() != Some(&input.instance_id)))
    {
        runtime_event!(op,tracing::Level::WARN,event=kind,operationId=%s.operation_id,executionAttemptId=%s.id,outcome="denied",reason="attempt-mismatch");
        return Err(StatusCode::FORBIDDEN);
    }
    let payload=s.check(&mut tx).await.map_err(|error|{
        runtime_event!(op,tracing::Level::WARN,event=kind,operationId=%s.operation_id,executionAttemptId=%s.id,agentId=%s.agent_id,outcome="denied",reason=error.0,admitted=false);
        StatusCode::FORBIDDEN
    })?;
    if launch {
        sqlx::query("UPDATE runtime_attempts SET status='running',reason='launched',runner_instance=? WHERE id=?")
            .bind(&input.instance_id).bind(&s.id).execute(&mut *tx).await.map_err(|_|StatusCode::INTERNAL_SERVER_ERROR)?;
    }
    let number: i64 =
        sqlx::query_scalar("SELECT count(*)+1 FROM runtime_events WHERE attempt_id=? AND kind=?")
            .bind(&s.id)
            .bind(kind)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    event(
        &mut tx,
        &s.id,
        kind,
        json!({"operationId":s.operation_id,"attempt":number}),
    )
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    tx.commit()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let effort = s.config["effort"].as_str().unwrap_or("default");
    runtime_event!(op,tracing::Level::INFO,event=kind,operationId=%s.operation_id,executionAttemptId=%s.id,
        agentId=%s.agent_id,ticketKey=%s.ticket_key,actionId=%s.action_id,generation=s.generation,
        model=s.config["model"].as_str(),effort,effectiveEffort=effort,keyId=s.config["keyId"].as_str(),
        keyVersion=s.config["keyVersion"].as_i64(),connectionId=s.config["connectionId"].as_str(),
        destinationRevision=s.config["destinationRevision"].as_i64(),attempt=number,admitted=!launch,
        scope=if payload["context"]["privateOwner"].is_null(){"organization"}else{"private"},
        grant=true,outcome="authorized",committed=true);
    Ok(Body(if launch { json!({"ok":true}) } else { payload }))
}
async fn authenticate(
    State(app): State<AppState>,
    mut req: Request,
    next: Next,
) -> std::result::Result<Response, StatusCode> {
    let mut tx = app
        .pool
        .begin()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let scope = Scope::authenticate(&mut tx, req.headers())
        .await
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    if scope.status != "running" {
        return Err(StatusCode::FORBIDDEN);
    }
    scope
        .check(&mut tx)
        .await
        .map_err(|_| StatusCode::FORBIDDEN)?;
    let owner_id = sqlx::query_scalar("SELECT owner_id FROM owners")
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    drop(tx);
    req.extensions_mut().insert(Principal::Agent {
        owner_id,
        agent_id: scope.agent_id.clone(),
    });
    req.extensions_mut().insert(Operation::new(
        app.instance_id,
        Some(&scope.operation_id),
        "mcp",
        "runtime",
    ));
    req.extensions_mut().insert(scope);
    Ok(next.run(req).await)
}
pub async fn start(app: AppState) -> crate::RuntimeResult {
    let Some(adapter) = Adapter::configured() else {
        if std::env::var_os("HIVE_SOCKET_DIR").is_some() {
            tracing::warn!(target:"hive",event="runtime.socket",reason="invalid-runner-configuration");
        }
        settle_unconfirmed(&app.pool, None, i64::MAX, "runner-offline").await?;
        return Ok(());
    };
    let path = adapter.directory.join("hive.sock");
    if path.try_exists()? {
        use std::os::unix::fs::FileTypeExt;
        if !path.symlink_metadata()?.file_type().is_socket()
            || tokio::net::UnixStream::connect(&path).await.is_ok()
        {
            return Err("socket-in-use".into());
        }
        std::fs::remove_file(&path)?;
    }
    let listener = tokio::net::UnixListener::bind(path)?;
    use rmcp::transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    };
    let pool = app.pool.clone();
    let mcp = StreamableHttpService::new(
        move || Ok(mcp::Identity { pool: pool.clone() }),
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default().with_json_response(true),
    );
    let router = Router::new()
        .route_service("/mcp", mcp)
        .route_layer(axum::middleware::from_fn_with_state(
            app.clone(),
            authenticate,
        ))
        .route("/v1/launch", post(admit))
        .route("/v1/authorize", post(admit))
        .with_state(app.clone());
    tokio::spawn(async move {
        if axum::serve(listener, router).await.is_err() {
            tracing::error!(target:"hive",event="runtime.socket",reason="listener-failed")
        }
    });
    tokio::spawn(async move {
        loop {
            if let Err(e) = tick(&app, &adapter).await {
                tracing::warn!(target:"hive",event="runtime.tick",reason=e.0);
            }
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        }
    });
    Ok(())
}
#[derive(Deserialize)]
struct Ack {
    status: String,
}
#[derive(Deserialize)]
struct Report {
    status: String,
    events: Vec<RunnerEvent>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RunnerEvent {
    sequence: i64,
    kind: String,
    reason: String,
    sdk_version: String,
    subtype: Option<String>,
    usage: Option<Usage>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Usage {
    input_tokens: u64,
    output_tokens: u64,
    cost_usd: f64,
}

async fn tick(app: &AppState, adapter: &Adapter) -> Result<()> {
    let pool = &app.pool;
    let active: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM runtime_attempts WHERE status IN ('starting','running','cancelling')",
    )
    .fetch_all(pool)
    .await?;
    for id in active {
        if let Err(e) = reconcile(app, adapter, &id).await {
            tracing::warn!(target:"hive",event="runtime.status",executionAttemptId=%id,reason=e.0)
        }
    }
    let agents: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT a.actor FROM ticket_actions a
         JOIN agent_bindings b ON b.agent_id=a.actor AND b.enabled
         JOIN hive_runtime h ON NOT h.paused
         JOIN provider_connections c ON c.id=b.connection_id AND c.enabled AND c.provider='claude'
         JOIN provider_keys k ON k.id=b.key_id AND NOT k.revoked AND k.recovery_key_id=h.recovery_key_id
         JOIN provider_approvals p ON p.connection_id=c.id AND p.key_id=k.id
            AND p.destination_revision=c.destination_revision AND b.destination_revision=c.destination_revision
         WHERE (k.private_owner=a.actor OR (k.private_owner IS NULL AND EXISTS(
            SELECT 1 FROM provider_grants g WHERE g.key_id=k.id AND g.agent_id=a.actor)))
         AND a.paused=0 AND (a.slot IS NULL OR EXISTS(
            SELECT 1 FROM runtime_attempts r WHERE r.claim_id=a.attempt_id AND
            (r.status='retry' OR (r.status='completed' AND r.tool='ticket_message_append'))))",
    )
    .fetch_all(pool)
    .await?;
    if agents.is_empty() {
        return Ok(());
    }
    let Ok(status) = adapter.status().await else {
        return Ok(());
    };
    for agent in agents {
        let op = Operation::new(app.instance_id.clone(), None, "runtime", "claim");
        match tickets::scheduler::reserve(pool, &agent, &status.instance_id, &op).await {
            Ok(Some(job)) => {
                let receipt = adapter.call::<Ack>("start", Some(&job)).await;
                if !matches!(receipt,Ok(Ack{status}) if status=="running"||status=="exited") {
                    runtime_event!(op,tracing::Level::WARN,event="runtime.start",operationId=%op.id,executionAttemptId=%job["attemptId"],reason="unconfirmed");
                }
            }
            Ok(None) => {}
            Err(e) => {
                runtime_event!(op,tracing::Level::WARN,event="runtime.claim",operationId=%op.id,agentId=%agent,reason=e.0)
            }
        }
    }
    Ok(())
}
async fn settle_unconfirmed(
    pool: &SqlitePool,
    id: Option<&str>,
    cutoff: i64,
    reason: &str,
) -> std::result::Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE runtime_attempts SET status=CASE WHEN tool IS NULL THEN 'uncertain' ELSE 'completed' END,
         reason=CASE WHEN tool IS NULL THEN ?1 ELSE 'tool-committed' END, token_digest=NULL
         WHERE (?2 IS NULL OR id=?2) AND lease_until<=?3 AND status IN ('starting','running','cancelling')",
    )
    .bind(reason)
    .bind(id)
    .bind(cutoff)
    .execute(pool)
    .await?;
    Ok(())
}

async fn reconcile(app: &AppState, adapter: &Adapter, id: &str) -> Result<()> {
    let pool = &app.pool;
    let op = Operation::new(app.instance_id.clone(), None, "runtime", "status");
    let changed = sqlx::query(
        "UPDATE runtime_attempts SET status='cancelling', reason='expired', token_digest=NULL,
         cancel_generation=cancel_generation+1 WHERE id=? AND lease_until<=? AND status IN
         ('starting','running')",
    )
    .bind(id)
    .bind(db::now())
    .execute(pool)
    .await?;
    let cancelling: bool =
        sqlx::query_scalar("SELECT status='cancelling' FROM runtime_attempts WHERE id=?")
            .bind(id)
            .fetch_one(pool)
            .await?;
    if cancelling
        && let Err(e) = adapter
            .call::<Ack>("cancel", Some(&json!({"attemptId":id})))
            .await
    {
        tracing::warn!(target:"hive",event="runtime.cancel",executionAttemptId=id,reason=e,committed=changed.rows_affected()>0);
    }
    let report = match adapter.call::<Report>(&format!("status/{id}"), None).await {
        Ok(r) if r.status == "running" => {
            if cancelling {
                // Give the runner time to stop its child and publish the exit receipt.
                settle_unconfirmed(pool, Some(id), db::now() - 5, "cancel-timeout").await?;
            }
            return Ok(());
        }
        Ok(r) => r,
        Err(reason) => {
            settle_unconfirmed(pool, Some(id), db::now(), reason).await?;
            return Err(Error(reason));
        }
    };
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let (prior, tool, instance, operation): (String, Option<String>, Option<String>, String) =
        sqlx::query_as(
            "SELECT status,tool,runner_instance,operation_id FROM runtime_attempts WHERE id=?",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    if !matches!(prior.as_str(), "starting" | "running" | "cancelling") {
        return Ok(());
    }
    let (state, reason) = match (report.status.as_str(), report.events.as_slice()) {
        ("unknown", []) if tool.is_some() => ("completed", "tool-committed"),
        ("unknown", []) if instance.is_none() => ("failed", "not-started"),
        ("unknown", []) => ("uncertain", "runner-lost"),
        ("exited", [result, exit])
            if result.sequence == 1
                && exit.sequence == 2
                && exit.kind == "exit"
                && matches!(result.kind.as_str(), "failure" | "result")
                && result.sdk_version == exit.sdk_version
                && result.reason.len() <= 80
                && result
                    .reason
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c)) =>
        {
            for e in &report.events {
                event(&mut tx, id, &e.kind, json!(e)).await?;
            }
            if tool.is_some() {
                ("completed", "tool-committed")
            } else if prior == "cancelling" {
                ("cancelled", result.reason.as_str())
            } else if result.kind == "result" {
                ("failed", "no-submission")
            } else {
                ("failed", result.reason.as_str())
            }
        }
        _ if tool.is_some() => ("completed", "tool-committed"),
        _ => ("uncertain", "invalid-runner-response"),
    };
    sqlx::query(
        "UPDATE runtime_attempts SET status=?,reason=?,token_digest=NULL,sequence=? WHERE id=?",
    )
    .bind(state)
    .bind(reason)
    .bind(report.events.len() as i64)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    runtime_event!(op,tracing::Level::INFO,event="runtime.exit",tool=tool.as_deref(),executionAttemptId=id,operationId=%operation,outcome=state,reason,committed=true);
    Ok(())
}
