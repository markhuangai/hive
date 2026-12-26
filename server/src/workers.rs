use crate::{
    adapter::Adapter,
    api::{AppState, Principal},
    db,
    diagnostics::{Operation, runtime_event},
    providers::{self, Error},
    runtime, tickets,
};
use axum::{
    Json, Router,
    extract::{Extension, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{Next, from_fn_with_state},
    response::Response,
    routing::post,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool};
use uuid::Uuid;

const LEASE: i64 = 15;
type Result<T> = std::result::Result<T, Error>;

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Inventory {
    id: String,
    name: String,
    revoked: bool,
    available: bool,
    epoch: i64,
    capacity: i64,
    occupied: i64,
    reserved: i64,
    quarantined: i64,
    compatible: bool,
    harness: Option<Harness>,
    cli_version: Option<String>,
    build_revision: Option<String>,
    protocol_version: Option<i64>,
    workspace: bool,
    shell: bool,
    claude: bool,
    openai: bool,
    local_only: bool,
    assigned_agents: sqlx::types::Json<Vec<String>>,
    assignments: sqlx::types::Json<Vec<String>>,
}

pub async fn read(pool: &SqlitePool, principal: &Principal) -> Result<Value> {
    listing(pool, principal, None).await
}
#[derive(Deserialize, rmcp::schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InventoryQuery {
    cursor: Option<String>,
    #[schemars(with = "Option<String>")]
    assignments_for: Option<Uuid>,
}
pub(crate) async fn inventory(
    pool: &SqlitePool,
    p: &Principal,
    input: InventoryQuery,
) -> Result<Value> {
    listing(pool, p, Some(input)).await
}
async fn listing(
    pool: &SqlitePool,
    principal: &Principal,
    query: Option<InventoryQuery>,
) -> Result<Value> {
    providers::owner(principal)?;
    let mut tx = pool.begin().await?;
    let mut page = None;
    if let Some(q) = query {
        let version:(i64,i64,i64)=sqlx::query_as("SELECT (SELECT count(*) FROM remote_runners),(SELECT coalesce(sum(epoch),0) FROM remote_runners),(SELECT coalesce(max(seq),0) FROM change_log WHERE ? AND kind IN ('runtime_attempts.insert','runtime_attempts.update'))").bind(q.assignments_for.is_some()).fetch_one(&mut *tx).await?;
        let cursor = crate::mcp::owner::Page::new(
            ("runners", version, q.assignments_for),
            q.cursor.as_deref(),
        )?;
        if let Some(id) = q.assignments_for {
            let items=sqlx::query_scalar::<_,sqlx::types::Json<Value>>("SELECT json_object('agentId',agent_id,'ticketKey',ticket_key,'attemptId',id) FROM runtime_attempts WHERE runner_id=? AND status IN ('starting','running','cancelling') ORDER BY rowid DESC LIMIT 26 OFFSET ?").bind(id.to_string()).bind(cursor.offset as i64).fetch_all(&mut *tx).await?;
            return cursor.finish(items.into_iter().map(|v| v.0), json!({"runnerId":id}));
        }
        page = Some(cursor);
    }
    let runners = sqlx::query_as::<_, Inventory>(
        "SELECT id,name,local_only,token_digest IS NULL revoked,
        (SELECT json_group_array(a.name || ' · ' || r.ticket_key) FROM runtime_attempts r JOIN agents a ON a.id=r.agent_id WHERE ?1 AND r.runner_id=w.id AND r.status IN ('starting','running','cancelling')) assigned_agents,
        token_digest IS NOT NULL AND lease_until>unixepoch() available,
        epoch,capacity,occupied,quarantined,compatible,harness,cli_version,build_revision,protocol_version,workspace,shell,claude,openai,
        (SELECT count(*) FROM runtime_attempts r WHERE r.runner_id=w.id AND r.runner_epoch=w.epoch
         AND r.status='starting') reserved,
        (SELECT json_group_array(r.ticket_key) FROM runtime_attempts r WHERE ?1 AND r.runner_id=w.id
         AND r.status IN ('starting','running','cancelling')) assignments
        FROM remote_runners w ORDER BY w.rowid DESC LIMIT ?2 OFFSET ?3",
    ).bind(page.is_none()).bind(if page.is_some(){26}else{-1}).bind(page.as_ref().map_or(0,|p|p.offset as i64))
    .fetch_all(&mut *tx)
    .await?;
    let messages = capability(&mut tx, None, Harness::Claude, false, false).await?;
    let responses = capability(&mut tx, None, Harness::Codex, false, false).await?;
    tx.commit().await?;
    if let Some(page) = page {
        return page.finish(runners.into_iter().map(|r|{
            let mut row=json!(r);
            if let Some(v)=row.as_object_mut(){v.remove("assignments");v.remove("assignedAgents");}
            row
        }),json!({"protocolAvailability":{"messages":messages.label(),"responses":responses.label()}}));
    }
    Ok(json!({"runners":runners,"protocolAvailability":{
        "messages":messages.label(),"responses":responses.label()
    }}))
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "action",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Edit {
    Enroll {
        operation_id: Uuid,
        name: String,
    },
    Replace {
        operation_id: Uuid,
    },
    Revoke {
        operation_id: Uuid,
        id: Uuid,
        expected_epoch: i64,
    },
}

pub async fn edit(
    link: Option<&std::path::Path>,
    pool: &SqlitePool,
    principal: &Principal,
    input: Edit,
    op: &Operation,
) -> Result<Value> {
    edit_checked(link, pool, principal, input, op, None).await
}
pub(crate) async fn edit_checked(
    link: Option<&std::path::Path>,
    pool: &SqlitePool,
    principal: &Principal,
    input: Edit,
    op: &Operation,
    guard: Option<&crate::oauth::OwnerProof>,
) -> Result<Value> {
    providers::owner(principal)?;
    let key = match &input {
        Edit::Replace { operation_id }
        | Edit::Enroll { operation_id, .. }
        | Edit::Revoke { operation_id, .. } => operation_id.to_string(),
    };
    let intent = db::digest(&json!(input).to_string());
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(actor) = guard {
        actor.check(&mut tx).await?;
    }
    if let Some((id, prior)) = sqlx::query_as::<_, (String, Vec<u8>)>(
        "SELECT runner_id,intent FROM runner_changes WHERE operation_id=?",
    )
    .bind(&key)
    .fetch_optional(&mut *tx)
    .await?
    {
        if prior != intent {
            return Err(Error("operation-id-conflict"));
        }
        if matches!(input, Edit::Replace { .. }) {
            tx.commit().await?;
            publish_local(pool, link.ok_or(Error("owner-required"))?, op).await?;
        }
        return Ok(json!({"id":id}));
    }
    let mut response = json!({});
    let mut receipts = vec![];
    let mut revoked = None;
    let mut cleanup = None;
    let (id, outcome) = match input {
        Edit::Replace { .. } => {
            if providers::state(&mut tx).await?.paused {
                return Err(Error("paused"));
            }
            (
                pair_local(
                    &mut tx,
                    link.ok_or(Error("owner-required"))?,
                    false,
                    true,
                    op,
                )
                .await?,
                "paired",
            )
        }
        Edit::Enroll { name, .. } => {
            let name = name.trim();
            if name.is_empty() || name.chars().count() > 80 || name.contains(char::is_control) {
                return Err(Error("invalid-input"));
            }
            if providers::state(&mut tx).await?.paused {
                return Err(Error("paused"));
            }
            let id = Uuid::new_v4().to_string();
            let credential = db::secret().map_err(|_| Error("entropy-failed"))?;
            sqlx::query("INSERT INTO remote_runners(id,name,token_digest,name_pending) VALUES(?,?,?,EXISTS(SELECT 1 FROM portable_store))")
                .bind(&id)
                .bind(name)
                .bind(db::digest(&credential))
                .execute(&mut *tx)
                .await?;
            response["token"] = json!(credential.as_str());
            (id, "enrolled")
        }
        Edit::Revoke {
            id, expected_epoch, ..
        } => {
            let id = id.to_string();
            cleanup = sqlx::query_as::<_, (String, Vec<u8>)>(
                "SELECT p.staging,w.token_digest FROM local_publication p JOIN remote_runners w ON w.id=p.runner_id WHERE w.id=? AND w.local_only AND w.token_digest IS NOT NULL",
            ).bind(&id).fetch_optional(&mut *tx).await?;
            revoked = sqlx::query_as::<_, (i64, i64)>(
                "SELECT epoch,lease_until FROM remote_runners WHERE id=?",
            )
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
            if revoked.map(|v| v.0) != Some(expected_epoch) {
                return Err(Error("stale-epoch"));
            }
            if sqlx::query(
                "UPDATE remote_runners SET token_digest=NULL,instance=NULL,lease_until=0,
                epoch=epoch+1,observed_until=0,observed_active='[]' WHERE id=? AND token_digest IS NOT NULL",
            )
            .bind(&id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
                != 1
            {
                return Err(Error("not-found"));
            }
            sqlx::query("DELETE FROM local_publication WHERE runner_id=?")
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            receipts = fence(&mut tx, &id, "runner-revoked").await?;
            (id, "revoked")
        }
    };
    sqlx::query("INSERT INTO runner_changes VALUES(?,?,?)")
        .bind(&key)
        .bind(&id)
        .bind(intent)
        .execute(&mut *tx)
        .await?;
    if let Some(actor) = guard {
        actor.check(&mut tx).await?;
    }
    tx.commit().await?;
    finish_relays(receipts, op);
    if let Some((staging, digest)) = cleanup {
        let cleaned = link.is_some_and(|dir| {
            let path = dir.join(&staging);
            staging.starts_with(".tmp")
                && !staging.contains('/')
                && valid_link(&path, &digest)
                && std::fs::remove_file(path)
                    .and_then(|_| std::fs::File::open(dir)?.sync_all())
                    .is_ok()
        });
        if !cleaned {
            runtime_event!(op,tracing::Level::WARN,event="runner.pair",runnerId=%id,operationId=%key,reason="link-cleanup",outcome="revoked",committed=true);
        }
    }
    if outcome == "paired" {
        publish_local(pool, link.ok_or(Error("owner-required"))?, op).await?;
    }
    response["id"] = json!(id);
    if let Some((epoch, lease)) = revoked {
        runtime_event!(op,tracing::Level::WARN,event="runner.status",runnerId=%id,operationId=%key,ownerId=principal.owner_id(),runnerEpoch=epoch,leaseUntil=lease,reason="runner-revoked",outcome,committed=true);
    } else {
        runtime_event!(op,tracing::Level::INFO,event="runner.status",runnerId=%id,operationId=%key,ownerId=principal.owner_id(),outcome,committed=true);
    }
    Ok(response)
}

fn finish_relays(receipts: Vec<runtime::ExitReceipt>, op: &Operation) {
    if receipts.is_empty() {
        return;
    }
    let ids = receipts.iter().map(|r| r.id.clone()).collect();
    for receipt in receipts {
        receipt.log(op);
    }
    release_relays(ids);
}

pub(super) fn release_relays(ids: Vec<String>) {
    // A slow adapter must not hold up lease expiry or the next heartbeat.
    let Some(adapter) = Adapter::configured() else {
        return;
    };
    tokio::spawn(async move {
        for batch in ids.chunks(4096) {
            if !matches!(adapter.call::<Value>("release", Some(&json!(batch))).await, Ok(r) if r["ok"]==true)
            {
                tracing::warn!(target:"hive",event="runtime.exit",reason="relay-release-unconfirmed");
            }
        }
    });
}

async fn fence(
    db: &mut SqliteConnection,
    id: &str,
    reason: &str,
) -> Result<Vec<runtime::ExitReceipt>> {
    Ok(sqlx::query_as(
        "UPDATE runtime_attempts SET token_digest=NULL,cancel_generation=cancel_generation+1,
         status=CASE WHEN tool IS NOT NULL THEN 'completed' WHEN runner_instance IS NULL THEN 'failed' ELSE 'uncertain' END,
         reason=CASE WHEN tool IS NOT NULL THEN 'tool-committed' WHEN runner_instance IS NULL THEN 'not-started' ELSE ? END
         WHERE runner_id=? AND status IN ('starting','running','cancelling')
         RETURNING id,operation_id,runner_id,runner_epoch,generation,tool,status,reason,
         coalesce(config->>'$.provider','claude') provider",
    ).bind(reason).bind(id).fetch_all(db).await?)
}

pub async fn expire(app: &AppState, restart: bool) -> Result<()> {
    let mut tx = app.pool.begin_with("BEGIN IMMEDIATE").await?;
    let expired = sqlx::query_as::<_, (String, i64)>(
        "UPDATE remote_runners SET instance=NULL,lease_until=0 WHERE instance IS NOT NULL AND
         (? OR lease_until<=unixepoch()) RETURNING id,epoch",
    )
    .bind(restart)
    .fetch_all(&mut *tx)
    .await?;
    let reason = if restart {
        "backend-restarted"
    } else {
        "heartbeat-lost"
    };
    let mut receipts = vec![];
    for (id, _) in &expired {
        receipts.extend(fence(&mut tx, id, reason).await?);
    }
    sqlx::query(
        "UPDATE runtime_attempts SET status='cancelling',reason='expired',
        token_digest=NULL,cancel_generation=cancel_generation+1 WHERE runner_id IS NOT NULL
        AND lease_until<=unixepoch() AND status IN ('starting','running')",
    )
    .execute(&mut *tx)
    .await?;
    receipts.extend(sqlx::query_as::<_,runtime::ExitReceipt>(
        "UPDATE runtime_attempts SET status=CASE WHEN tool IS NULL THEN 'uncertain' ELSE 'completed' END,
         reason=CASE WHEN tool IS NULL THEN 'cancel-timeout' ELSE 'tool-committed' END
         WHERE runner_id IS NOT NULL AND status='cancelling' AND lease_until<=unixepoch()-5
         RETURNING id,operation_id,runner_id,runner_epoch,generation,tool,status,reason,
         coalesce(config->>'$.provider','claude') provider",
    ).fetch_all(&mut *tx).await?);
    tx.commit().await?;
    if !expired.is_empty() || !receipts.is_empty() {
        let op = Operation::new(app.instance_id.clone(), None, "runner", "lease");
        finish_relays(receipts, &op);
        for (id, epoch) in expired {
            runtime_event!(op,tracing::Level::WARN,event="runner.status",runnerId=%id,runnerEpoch=epoch,reason,outcome="offline",committed=true);
        }
    }
    Ok(())
}

#[derive(Clone)]
pub struct Worker {
    pub id: String,
    pub instance: String,
    pub epoch: i64,
    pub(crate) enrollment_digest: Vec<u8>,
}

pub(crate) fn required_build_revision() -> Option<std::borrow::Cow<'static, str>> {
    option_env!("HIVE_BUILD_REVISION")
        .map(std::borrow::Cow::Borrowed)
        .or_else(|| {
            std::env::var("HIVE_BUILD_REVISION")
                .ok()
                .map(std::borrow::Cow::Owned)
        })
        .filter(|v| {
            !v.is_empty()
                && v.len() <= 128
                && v.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-+".contains(&c))
        })
}

fn header<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    let mut values = headers.get_all(key).iter();
    let v = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(v)
}

async fn authenticate(
    State(app): State<AppState>,
    mut req: Request,
    next: Next,
) -> std::result::Result<Response, StatusCode> {
    let h = req.headers();
    if h.contains_key("cookie") || !header(h, "origin").is_some_and(|v| v.starts_with("https://")) {
        return Err(StatusCode::FORBIDDEN);
    }
    let secret = header(h, "x-hive-runner")
        .filter(|s| db::valid_secret(s))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let enrollment_digest = db::digest(secret);
    let id = sqlx::query_scalar::<_, String>(
        "SELECT id FROM remote_runners WHERE token_digest=? AND (local_only=0 OR ?)",
    )
    .bind(&enrollment_digest)
    .bind(app.local_transport)
    .fetch_optional(&app.pool)
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .ok_or(StatusCode::UNAUTHORIZED)?;
    let instance = header(h, "x-hive-instance")
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or(StatusCode::BAD_REQUEST)?
        .to_string();
    let epoch = header(h, "x-hive-epoch")
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or(StatusCode::BAD_REQUEST)?;
    req.extensions_mut().insert(Worker {
        id,
        instance,
        epoch,
        enrollment_digest,
    });
    Ok(next.run(req).await)
}

pub fn routes(
    app: AppState,
    config: rmcp::transport::streamable_http_server::StreamableHttpServerConfig,
) -> Router<AppState> {
    let routes = if app.portable.is_some() {
        crate::inference::routes(&app).route_layer(from_fn_with_state(app.clone(), authenticate))
    } else {
        Router::new()
    };
    routes.nest(
        "/runner",
        runtime::callbacks(&app, Some(config))
            .route("/v1/poll", post(poll))
            .route_layer(from_fn_with_state(app, authenticate)),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Exit {
    attempt_id: Uuid,
    generation: i64,
    events: Vec<runtime::RunnerEvent>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "TEXT", rename_all = "lowercase")]
pub enum Harness {
    Claude,
    Codex,
}
impl Harness {
    pub(crate) const fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Heartbeat {
    name: Option<String>,
    capacity: i64,
    occupied: i64,
    quarantined: i64,
    harness: Harness,
    cli_version: String,
    build_revision: String,
    protocol_version: i64,
    active: Vec<Uuid>,
    reports: Vec<Exit>,
}

async fn poll(
    State(app): State<AppState>,
    Extension(mut worker): Extension<Worker>,
    Extension(op): Extension<Operation>,
    Json(input): Json<Heartbeat>,
) -> std::result::Result<Json<Value>, StatusCode> {
    let result = heartbeat(&app, &mut worker, &op, input).await;
    result.map(Json).map_err(|error|{
        if error.0!="incompatible-worker" {
            runtime_event!(op,tracing::Level::WARN,event="runner.status",operationId=%op.id,runnerId=%worker.id,
                runnerInstance=%worker.instance,runnerEpoch=worker.epoch,outcome="denied",reason=error.0);
        }
        error.status()
    })
}

async fn heartbeat(
    app: &AppState,
    worker: &mut Worker,
    op: &Operation,
    input: Heartbeat,
) -> Result<Value> {
    // The worker deducts the whole poll round trip, including relay reservation.
    let poll_started_ms = time::OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000;
    if !(0..=256).contains(&input.capacity)
        || input.active.len() > 256
        || input.reports.len() > 256
        || !(0..=256).contains(&input.occupied)
        || !(0..=256).contains(&input.quarantined)
        || input.occupied + input.quarantined > 256
        || input.active.len() as i64 > input.occupied
        || input
            .active
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len()
            != input.active.len()
        || [&input.cli_version, &input.build_revision].iter().any(|v| {
            v.is_empty()
                || v.len() > 128
                || !v
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-+".contains(&c))
        })
    {
        return Err(Error("invalid-input"));
    }
    let mut tx = app.pool.begin_with("BEGIN IMMEDIATE").await?;
    let now = db::now();
    let saved=sqlx::query_as::<_,(Option<String>,i64,i64,i64,Option<Harness>,i64,i64,bool,Option<String>,Option<i64>,String)>(
        "SELECT instance,epoch,lease_until,capacity,harness,occupied,quarantined,compatible,build_revision,protocol_version,observed_active FROM remote_runners
         WHERE id=? AND token_digest=? AND NOT (SELECT paused FROM hive_runtime)",
    ).bind(&worker.id).bind(&worker.enrollment_digest).fetch_optional(&mut *tx).await?.ok_or(Error("runner-disabled"))?;
    let mut receipts = vec![];
    let expired = saved.2 <= now;
    if expired {
        if worker.epoch != 0 {
            return Err(Error("runner-expired"));
        }
        receipts = fence(&mut tx, &worker.id, "heartbeat-lost").await?;
        worker.epoch = saved.1 + 1;
    } else if saved.0.as_ref() != Some(&worker.instance) || worker.epoch != saved.1 {
        runtime_event!(op,tracing::Level::WARN,event="runner.status",runnerId=%worker.id,
            expectedGeneration=saved.1,observedGeneration=worker.epoch,reason="stale-worker",outcome="denied");
        return Err(Error("stale-worker"));
    }
    let expected_build = required_build_revision();
    let direct = app.portable.is_some();
    if direct {
        let name = input
            .name
            .as_deref()
            .filter(|n| {
                !n.is_empty()
                    && n.trim() == *n
                    && n.chars().count() <= 80
                    && !n.contains(char::is_control)
            })
            .ok_or(Error("invalid-runner-name"))?;
        if sqlx::query(
            "UPDATE remote_runners SET name_pending=0 WHERE id=? AND name=? AND local_only=?",
        )
        .bind(&worker.id)
        .bind(name)
        .bind(app.local_transport)
        .execute(&mut *tx)
        .await?
        .rows_affected()
            != 1
        {
            return Err(Error("runner-name-mismatch"));
        }
    }
    let compatible = input.protocol_version == (if direct { 2 } else { 1 })
        && expected_build.as_deref() == Some(input.build_revision.as_str());
    let until = if compatible { now + LEASE } else { 0 };
    let capacity = if compatible { input.capacity } else { 0 };
    let claude = input.harness == Harness::Claude;
    let known = input.active.iter().map(Uuid::to_string).collect::<Vec<_>>();
    sqlx::query(
        "UPDATE remote_runners SET instance=?,epoch=?,lease_until=?,capacity=?,claude=?,openai=?,
        workspace=1,shell=1,harness=?,cli_version=?,build_revision=?,protocol_version=?,compatible=?,occupied=?,quarantined=?,
        observed_until=?,observed_active=? WHERE id=?",
    )
    .bind(compatible.then_some(&worker.instance))
    .bind(worker.epoch)
    .bind(until)
    .bind(capacity)
    .bind(claude)
    .bind(!claude)
    .bind(input.harness)
    .bind(&input.cli_version)
    .bind(&input.build_revision)
    .bind(input.protocol_version)
    .bind(compatible)
    .bind(input.occupied)
    .bind(input.quarantined)
    .bind(now+LEASE)
    .bind(json!(known).to_string())
    .bind(&worker.id)
    .execute(&mut *tx)
    .await?;
    if !compatible {
        if !expired {
            receipts.extend(fence(&mut tx, &worker.id, "incompatible-worker").await?);
        }
        tx.commit().await?;
        finish_relays(receipts, op);
        if saved.7
            || saved.8.as_deref() != Some(input.build_revision.as_str())
            || saved.4 != Some(input.harness)
            || saved.9 != Some(input.protocol_version)
        {
            runtime_event!(op,tracing::Level::WARN,event="runner.status",operationId=%op.id,runnerId=%worker.id,
                runnerEpoch=worker.epoch,buildRevision=%input.build_revision,expectedBuildRevision=expected_build.as_deref(),observedRunner=input.harness.label(),
                protocolVersion=input.protocol_version,runnerCapacity=input.capacity,occupiedSlots=input.occupied,
                quarantinedSlots=input.quarantined,outcome="incompatible",reason="runner-build-or-protocol",committed=true);
        }
        // Keep the existing poll error/status and don't repeat WARN on an unchanged
        // incompatible report that has already been recorded.
        return Err(Error("incompatible-worker"));
    }
    let changed = saved.3 != capacity
        || saved.4 != Some(input.harness)
        || saved.5 != input.occupied
        || saved.6 != input.quarantined
        || !saved.7
        || saved.8.as_deref() != Some(input.build_revision.as_str())
        || saved.9 != Some(input.protocol_version);
    for report in input.reports {
        let id = report.attempt_id.to_string();
        let valid=sqlx::query_scalar::<_,bool>(
            "SELECT EXISTS(SELECT 1 FROM runtime_attempts WHERE id=? AND generation=? AND runner_id=? AND runner_epoch=?)",
        ).bind(&id).bind(report.generation).bind(&worker.id).bind(worker.epoch).fetch_one(&mut *tx).await?;
        if !valid {
            return Err(Error("stale-report"));
        }
        receipts.extend(
            runtime::finish(
                &mut tx,
                &id,
                runtime::Report {
                    status: "exited".into(),
                    events: report.events,
                },
            )
            .await?,
        );
    }
    let active = sqlx::query_as::<_, (String, String)>(
        "SELECT id,status FROM runtime_attempts WHERE runner_id=? AND runner_epoch=?
         AND status IN ('starting','running','cancelling')",
    )
    .bind(&worker.id)
    .bind(worker.epoch)
    .fetch_all(&mut *tx)
    .await?;
    let cancel = known
        .iter()
        .filter(|id| !active.iter().any(|(a, s)| a == *id && s != "cancelling"))
        .collect::<Vec<_>>();
    let seen: Vec<String> =
        serde_json::from_str(&saved.10).map_err(|_| Error("corrupt-settings"))?;
    for (id, status) in &active {
        // A concurrent poll can precede receipt of a new reservation. The lease still
        // bounds an unacknowledged start; don't turn a just-issued job into a failure
        // because another request was in flight. Previously observed work remains fenced.
        if !known.contains(id) && (status != "starting" || seen.contains(id)) {
            receipts.extend(
                runtime::finish(
                    &mut tx,
                    id,
                    runtime::Report {
                        status: "unknown".into(),
                        events: vec![],
                    },
                )
                .await?,
            );
        }
    }
    let reserved = reserved_slots(&mut tx, &worker.id, worker.epoch).await?;
    let relay_pin: Option<String> = if direct {
        None
    } else {
        sqlx::query_scalar("SELECT recovery_key_id FROM hive_runtime")
            .fetch_one(&mut *tx)
            .await?
    };
    tx.commit().await?;
    finish_relays(receipts, op);
    if expired || changed {
        runtime_event!(op,tracing::Level::INFO,event="runner.status",operationId=%op.id,runnerId=%worker.id,
            runnerInstance=%worker.instance,runnerEpoch=worker.epoch,leaseUntil=until,runnerCapacity=input.capacity,
            buildRevision=%input.build_revision,expectedBuildRevision=expected_build.as_deref(),
            cliVersion=%input.cli_version,protocolVersion=input.protocol_version,
            observedRunner=input.harness.label(),activeCount=input.active.len(),occupiedSlots=input.occupied,
            reservedSlots=reserved,quarantinedSlots=input.quarantined,
            capabilities=%json!({"harness":input.harness,"occupied":input.occupied,"quarantined":input.quarantined}),outcome="online",committed=true);
    }
    let mut job = None;
    if input.occupied + input.quarantined < input.capacity {
        let adapter = if direct { None } else { Adapter::configured() };
        let relay_status = match &adapter {
            Some(a) => a
                .status()
                .await
                .ok()
                .filter(|status| status.matches_recovery_key(relay_pin.as_deref())),
            None => None,
        };
        let relay = adapter.as_ref().zip(relay_status.as_ref());
        if direct || relay.is_some() {
            let op = Operation::new(app.instance_id.clone(), None, "runner", "claim");
            // A failed dispatch must not discard the committed lease, reports or cancellation list.
            match assign(app, worker, relay, &op, poll_started_ms).await {
                Ok(assignment) => job = assignment,
                Err(error) => {
                    runtime_event!(op,tracing::Level::ERROR,event="runtime.start",runnerId=%worker.id,reason=error.0,outcome="failed")
                }
            }
        }
    }
    Ok(
        json!({"runnerId":worker.id,"epoch":worker.epoch,"leaseSeconds":LEASE,"cancel":cancel,"job":job}),
    )
}

async fn assign(
    app: &AppState,
    worker: &Worker,
    relay: Option<(&Adapter, &crate::adapter::Status)>,
    op: &Operation,
    poll_started_ms: i128,
) -> Result<Option<Value>> {
    let Some(mut assignment) =
        tickets::scheduler::reserve(&app.pool, app.portable.as_deref(), worker, op).await?
    else {
        return Ok(None);
    };
    let id = assignment["attemptId"]
        .as_str()
        .ok_or(Error("invalid-assignment"))?;
    let deadline = assignment["leaseUntil"]
        .as_i64()
        .ok_or(Error("invalid-assignment"))?;
    // Hold the writer fence until the trusted local relay has accepted this exact reservation.
    // A concurrent scope revocation cannot interleave the check and payload admission.
    let mut tx = app.pool.begin_with("BEGIN IMMEDIATE").await?;
    let scope = sqlx::query_as::<_, runtime::Scope>("SELECT * FROM runtime_attempts WHERE id=?")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    let admission = if !worker.live(&mut tx).await? {
        Err(Error("stale-worker"))
    } else if let Err(error) = scope.check(&mut tx).await {
        Err(error)
    } else if let Some((adapter, status)) = relay {
        let latest: Option<String> = sqlx::query_scalar("SELECT recovery_key_id FROM hive_runtime")
            .fetch_one(&mut *tx)
            .await?;
        if !status.matches_recovery_key(latest.as_deref()) {
            Err(Error("recovery-key-mismatch"))
        } else if matches!(adapter.call::<Value>("reserve",Some(&assignment)).await,Ok(r) if r["ok"]==true)
        {
            scope.check(&mut tx).await.map(|_| ())
        } else {
            Err(Error("relay-unconfirmed"))
        }
    } else if app.portable.is_some() {
        Ok(())
    } else {
        Err(Error("relay-unconfirmed"))
    };
    if let Err(error) = admission {
        let receipt = runtime::finish(
            &mut tx,
            id,
            runtime::Report {
                status: "unknown".into(),
                events: vec![],
            },
        )
        .await?;
        tx.commit().await?;
        release_relays(vec![id.to_owned()]);
        if let Some(receipt) = receipt {
            receipt.log(op);
        }
        if error.0 != "relay-unconfirmed" {
            runtime_event!(op,tracing::Level::WARN,event="runtime.start",runnerId=%worker.id,executionAttemptId=id,reason=error.0,outcome="denied");
        } else {
            runtime_event!(op,tracing::Level::ERROR,event="runtime.start",runnerId=%worker.id,executionAttemptId=id,reason=error.0,outcome="failed");
        }
        return Ok(None);
    }
    tx.commit().await?;
    assignment["remainingMs"] = json!((i128::from(deadline) * 1000 - poll_started_ms).max(0));
    Ok(Some(assignment))
}

impl Worker {
    pub(crate) async fn live(&self, db: &mut SqliteConnection) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM remote_runners WHERE id=? AND instance=?
            AND epoch=? AND token_digest=? AND lease_until>unixepoch())",
        )
        .bind(&self.id)
        .bind(&self.instance)
        .bind(self.epoch)
        .bind(&self.enrollment_digest)
        .fetch_one(db)
        .await?)
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum Availability {
    Missing,
    Incompatible,
    Affinity,
    Busy,
    Unauthorized,
    Available(String),
}

impl Availability {
    pub(crate) fn label(&self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Incompatible => "incompatible",
            Self::Affinity => "environment-affinity",
            Self::Busy => "busy",
            Self::Unauthorized => "authorization-required",
            Self::Available(_) => "available",
        }
    }
}

#[derive(sqlx::FromRow)]
pub(crate) struct WorkerObservation {
    pub(crate) id: String,
    pub(crate) harness: Option<Harness>,
    pub(crate) build_revision: Option<String>,
    pub(crate) lease_until: i64,
    pub(crate) capacity: i64,
    pub(crate) occupied: i64,
    pub(crate) reserved: i64,
    pub(crate) quarantined: i64,
    pub(crate) used: i64,
    matching: bool,
    affinity: bool,
    approved: bool,
}

pub(crate) async fn reserved_slots(
    db: &mut SqliteConnection,
    runner: &str,
    epoch: i64,
) -> sqlx::Result<i64> {
    sqlx::query_scalar("SELECT count(*) FROM runtime_attempts WHERE runner_id=? AND runner_epoch=? AND status='starting'")
        .bind(runner).bind(epoch).fetch_one(db).await
}

// Observation and eligibility come from the same choice. Matching build, actively live
// credential and independent authorization remain required. A recent incompatible
// heartbeat is evidence for diagnosis only, never permission or another live slot.
pub(crate) async fn capability_report(
    db: &mut SqliteConnection,
    agent_id: Option<&str>,
    harness: Harness,
    workspace: bool,
    shell: bool,
) -> Result<(Availability, Option<WorkerObservation>)> {
    let rows: Vec<WorkerObservation> = sqlx::query_as(
        "WITH workers AS (
          SELECT w.id,w.harness,w.build_revision,w.lease_until,w.capacity,w.occupied,w.quarantined,
            (SELECT count(*) FROM runtime_attempts r
              WHERE r.runner_id=w.id AND r.runner_epoch=w.epoch AND r.status='starting') AS reserved,
            w.occupied+(SELECT count(*) FROM runtime_attempts r
              WHERE r.runner_id=w.id AND r.runner_epoch=w.epoch
              AND r.status IN ('starting','running','cancelling') AND NOT EXISTS(
               SELECT 1 FROM json_each(w.observed_active) seen WHERE seen.value=r.id)) AS used,
            COALESCE((w.compatible AND w.instance IS NOT NULL AND w.lease_until>unixepoch()
              AND w.harness=?2 AND (CASE ?2 WHEN 'claude' THEN w.claude ELSE w.openai END)
              AND (NOT ?3 OR w.workspace) AND (NOT ?4 OR w.shell)),0) AS matching,
            (?1 IS NULL OR NOT EXISTS(SELECT 1 FROM environment_grants g
                WHERE g.agent_id=?1 AND g.runner_id<>w.id)) AS affinity,
            (?1 IS NULL OR EXISTS(SELECT 1 FROM authorized_runtime_workers a
              WHERE a.runner_id=w.id AND a.agent_id=?1 AND a.harness=?2)) AS approved
          FROM remote_runners w WHERE w.token_digest IS NOT NULL AND
            ((w.instance IS NOT NULL AND w.lease_until>unixepoch()) OR w.observed_until>unixepoch())
         ) SELECT * FROM workers
           ORDER BY CASE WHEN capacity>quarantined THEN used*1.0/(capacity-quarantined) ELSE 1.0 END,id",
    )
    .bind(agent_id)
    .bind(harness)
    .bind(workspace)
    .bind(shell)
    .fetch_all(db)
    .await?;
    let matches = |w: &WorkerObservation| w.matching && w.affinity;
    let spare = |w: &WorkerObservation| w.used.saturating_add(w.quarantined) < w.capacity;
    let best = rows
        .iter()
        .position(|w| matches(w) && w.approved && spare(w));
    let (status, index) = if let Some(n) = best {
        (Availability::Available(rows[n].id.clone()), Some(n))
    } else if let Some(n) = rows.iter().position(|w| matches(w) && w.approved) {
        (Availability::Busy, Some(n))
    } else if let Some(n) = rows.iter().position(|w| matches(w) && spare(w)) {
        (Availability::Unauthorized, Some(n))
    } else if let Some(n) = rows.iter().position(matches) {
        (Availability::Busy, Some(n))
    } else if let Some(n) = rows.iter().position(|w| w.matching) {
        (Availability::Affinity, Some(n))
    } else if !rows.is_empty() {
        (
            Availability::Incompatible,
            rows.iter()
                .position(|w| w.harness == Some(harness))
                .or(Some(0)),
        )
    } else {
        (Availability::Missing, None)
    };
    Ok((status, index.and_then(|n| rows.into_iter().nth(n))))
}

pub(crate) async fn capability(
    db: &mut SqliteConnection,
    agent_id: Option<&str>,
    harness: Harness,
    workspace: bool,
    shell: bool,
) -> Result<Availability> {
    capability_report(db, agent_id, harness, workspace, shell)
        .await
        .map(|(status, _)| status)
}

#[tokio::test]
async fn cleaning_load_and_quarantine_prefer_the_idle_worker() {
    use sqlx::Connection;
    let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
    sqlx::migrate!().run(&mut db).await.unwrap();
    for (id, occupied, quarantined) in [("a", 1, 2), ("b", 0, 0)] {
        sqlx::query("INSERT INTO remote_runners(id,name,token_digest,instance,epoch,lease_until,capacity,compatible,openai,harness,
                    occupied,quarantined) VALUES(?1,?1,randomblob(32),?1,1,unixepoch()+60,4,1,1,'codex',?2,?3)")
            .bind(id).bind(occupied).bind(quarantined).execute(&mut db).await.unwrap();
    }
    assert_eq!(
        capability(&mut db, None, Harness::Codex, false, false)
            .await
            .unwrap(),
        Availability::Available("b".into())
    );
    assert_eq!(
        capability(&mut db, Some("unapproved"), Harness::Codex, false, false)
            .await
            .unwrap(),
        Availability::Unauthorized
    );
    assert_eq!(
        capability(&mut db, None, Harness::Claude, false, false)
            .await
            .unwrap(),
        Availability::Incompatible
    );
}

pub async fn pair_local(
    tx: &mut SqliteConnection,
    dir: &std::path::Path,
    fresh: bool,
    replace: bool,
    op: &Operation,
) -> Result<String> {
    use std::io::Write;
    let id: Option<String> = sqlx::query_scalar("SELECT local_runner FROM portable_store")
        .fetch_one(&mut *tx)
        .await?;
    let path = dir.join("identity");
    let id = match id {
        Some(id) => id,
        None if fresh || replace => {
            let id = Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO remote_runners(id,name,local_only) VALUES(?,'Local Claude',1)",
            )
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            sqlx::query("UPDATE portable_store SET local_runner=?")
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            id
        }
        None => return Err(Error("standalone-store-requires-standalone-server")),
    };
    if !fresh && !replace {
        return Ok(id);
    }
    if fresh && path.try_exists().map_err(|_| Error("link-unavailable"))? {
        return Err(Error("occupied-worker-link"));
    }
    let credential = db::secret().map_err(|_| Error("entropy-failed"))?;
    let mut staging =
        tempfile::NamedTempFile::new_in(dir).map_err(|_| Error("link-unavailable"))?;
    staging
        .write_all(credential.as_bytes())
        .and_then(|_| staging.as_file().sync_all())
        .map_err(|_| Error("link-write"))?;
    let name = staging
        .path()
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or(Error("link-write"))?
        .to_owned();
    if sqlx::query(
        "UPDATE remote_runners SET token_digest=?,epoch=epoch+1,instance=NULL,lease_until=0,
        observed_until=0,observed_active='[]' WHERE id=? AND local_only AND token_digest IS NULL",
    )
    .bind(db::digest(&credential))
    .bind(&id)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        != 1
    {
        return Err(Error("revoke-local-first"));
    }
    sqlx::query("INSERT INTO local_publication VALUES(1,?,?)")
        .bind(&id)
        .bind(name)
        .execute(&mut *tx)
        .await?;
    staging.keep().map_err(|_| Error("link-write"))?;
    std::fs::File::open(dir)
        .and_then(|f| f.sync_all())
        .map_err(|_| Error("link-sync"))?;
    runtime_event!(op,tracing::Level::INFO,event="runner.pair",runnerId=%id,outcome="pending");
    Ok(id)
}

fn valid_link(path: &std::path::Path, proof: &[u8]) -> bool {
    use std::os::unix::fs::MetadataExt;
    path.symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.nlink() == 1 && m.len() == 43 && m.mode() & 0o077 == 0)
        && std::fs::read_to_string(path)
            .is_ok_and(|s| db::digest(&zeroize::Zeroizing::new(s)) == proof)
}
pub async fn publish_local(pool: &SqlitePool, dir: &std::path::Path, op: &Operation) -> Result<()> {
    use std::fs;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let (id,proof,staging)=sqlx::query_as::<_,(String,Option<Vec<u8>>,Option<String>)>(
        "SELECT w.id,w.token_digest,p.staging FROM portable_store s JOIN remote_runners w ON w.id=s.local_runner AND w.local_only LEFT JOIN local_publication p ON p.runner_id=w.id"
    ).fetch_one(&mut *tx).await?;
    let Some(proof) = proof else { return Ok(()) };
    let target = dir.join("identity");
    let valid = |path: &std::path::Path| valid_link(path, &proof);
    if let Some(name) = staging {
        if !name.starts_with(".tmp") || name.contains('/') {
            return Err(Error("link-write"));
        }
        let source = dir.join(name);
        if valid(&source) {
            fs::rename(source, &target).map_err(|_| Error("link-write"))?;
        }
        if !valid(&target) {
            return Err(Error("link-unavailable"));
        }
        fs::File::open(dir)
            .and_then(|f| f.sync_all())
            .map_err(|_| Error("link-sync"))?;
        sqlx::query("DELETE FROM local_publication")
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    if valid(&target) {
        runtime_event!(op,tracing::Level::INFO,event="runner.pair",runnerId=%id,outcome="ready",committed=true);
    } else {
        runtime_event!(op,tracing::Level::WARN,event="runner.pair",runnerId=%id,outcome="offline",reason="link-mismatch");
    }
    Ok(())
}

#[tokio::test]
async fn revoke_interrupted_local_publication_removes_only_its_private_staging_file() {
    let dir = tempfile::tempdir().unwrap();
    let pool = db::open(dir.path()).await.unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("INSERT INTO portable_store(singleton,document_hash) VALUES(1,randomblob(32))")
        .execute(&mut *tx)
        .await
        .unwrap();
    let op = Operation::new("test".into(), None, "runner", "pair");
    let id = pair_local(&mut tx, dir.path(), true, false, &op)
        .await
        .unwrap();
    let file: String = sqlx::query_scalar("SELECT staging FROM local_publication")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let other = dir.path().join(".tmp-unrelated");
    std::fs::write(&other, []).unwrap();
    assert!(dir.path().join(&file).exists());
    edit(
        Some(dir.path()),
        &pool,
        &Principal::Owner {
            owner_id: "owner".into(),
        },
        Edit::Revoke {
            operation_id: Uuid::new_v4(),
            id: Uuid::parse_str(&id).unwrap(),
            expected_epoch: 1,
        },
        &op,
    )
    .await
    .unwrap();
    assert!(other.exists() && !dir.path().join(file).exists());
}
