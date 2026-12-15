use crate::{
    adapter::Adapter,
    api::{AppState, Principal},
    db,
    diagnostics::{Operation, runtime_event},
    providers::{self, Error, Provider},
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
    assignments: sqlx::types::Json<Vec<String>>,
}

pub async fn read(pool: &SqlitePool, principal: &Principal) -> Result<Value> {
    providers::owner(principal)?;
    let runners = sqlx::query_as::<_, Inventory>(
        "SELECT id,name,token_digest IS NULL revoked,
        token_digest IS NOT NULL AND lease_until>unixepoch() available,
        epoch,capacity,occupied,quarantined,compatible,harness,cli_version,build_revision,protocol_version,workspace,shell,claude,openai,
        (SELECT json_group_array(r.ticket_key) FROM runtime_attempts r WHERE r.runner_id=w.id
         AND r.status IN ('starting','running','cancelling')) assignments
        FROM remote_runners w ORDER BY w.rowid DESC",
    )
    .fetch_all(pool)
    .await?;
    Ok(json!({"runners":runners}))
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "action",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Edit {
    Enroll { operation_id: Uuid, name: String },
    Revoke { operation_id: Uuid, id: Uuid },
}

pub async fn edit(
    pool: &SqlitePool,
    principal: &Principal,
    input: Edit,
    op: &Operation,
) -> Result<Value> {
    providers::owner(principal)?;
    let key = match &input {
        Edit::Enroll { operation_id, .. } | Edit::Revoke { operation_id, .. } => {
            operation_id.to_string()
        }
    };
    let intent = db::digest(&json!(input).to_string());
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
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
        return Ok(json!({"id":id}));
    }
    let mut response = json!({});
    let mut receipts = vec![];
    let mut revoked = None;
    let (id, outcome) = match input {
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
            sqlx::query("INSERT INTO remote_runners(id,name,token_digest) VALUES(?,?,?)")
                .bind(&id)
                .bind(name)
                .bind(db::digest(&credential))
                .execute(&mut *tx)
                .await?;
            response["token"] = json!(credential.as_str());
            (id, "enrolled")
        }
        Edit::Revoke { id, .. } => {
            let id = id.to_string();
            revoked = sqlx::query_as::<_, (i64, i64)>(
                "SELECT epoch,lease_until FROM remote_runners WHERE id=?",
            )
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
            if sqlx::query(
                "UPDATE remote_runners SET token_digest=NULL,instance=NULL,lease_until=0,
                epoch=epoch+1 WHERE id=? AND token_digest IS NOT NULL",
            )
            .bind(&id)
            .execute(&mut *tx)
            .await?
            .rows_affected()
                != 1
            {
                return Err(Error("not-found"));
            }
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
    tx.commit().await?;
    finish_relays(receipts, op);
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
    tokio::spawn(async move {
        let Some(adapter) = Adapter::configured() else {
            tracing::warn!(target:"hive",event="runtime.exit",reason="runner-offline");
            return;
        };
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
    let id = sqlx::query_scalar::<_, String>("SELECT id FROM remote_runners WHERE token_digest=?")
        .bind(db::digest(secret))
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
    });
    Ok(next.run(req).await)
}

pub fn routes(
    app: AppState,
    config: rmcp::transport::streamable_http_server::StreamableHttpServerConfig,
) -> Router<AppState> {
    Router::new().nest(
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

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "TEXT", rename_all = "lowercase")]
pub enum Harness {
    Claude,
    Codex,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Heartbeat {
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
        runtime_event!(op,tracing::Level::WARN,event="runner.status",operationId=%op.id,runnerId=%worker.id,
            runnerInstance=%worker.instance,runnerEpoch=worker.epoch,outcome="denied",reason=error.0);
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
    let saved=sqlx::query_as::<_,(Option<String>,i64,i64,i64,bool,bool,bool,bool)>(
        "SELECT instance,epoch,lease_until,capacity,claude,openai,workspace,shell FROM remote_runners
         WHERE id=? AND token_digest IS NOT NULL AND NOT (SELECT paused FROM hive_runtime)",
    ).bind(&worker.id).fetch_optional(&mut *tx).await?.ok_or(Error("runner-disabled"))?;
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
    let configured = std::env::var("HIVE_BUILD_REVISION").ok();
    let revision = option_env!("HIVE_BUILD_REVISION").or(configured.as_deref());
    let compatible = input.protocol_version == 1 && revision == Some(input.build_revision.as_str());
    let until = if compatible { now + LEASE } else { 0 };
    let capacity = if compatible { input.capacity } else { 0 };
    let claude = input.harness == Harness::Claude;
    sqlx::query(
        "UPDATE remote_runners SET instance=?,epoch=?,lease_until=?,capacity=?,claude=?,openai=?,
        workspace=1,shell=1,harness=?,cli_version=?,build_revision=?,protocol_version=?,compatible=?,occupied=?,quarantined=? WHERE id=?",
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
    .bind(&worker.id)
    .execute(&mut *tx)
    .await?;
    if !compatible {
        if !expired {
            receipts.extend(fence(&mut tx, &worker.id, "incompatible-worker").await?);
        }
        tx.commit().await?;
        finish_relays(receipts, op);
        return Err(Error("incompatible-worker"));
    }
    let changed = saved.3 != capacity || saved.4 != claude;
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
    let known = input.active.iter().map(Uuid::to_string).collect::<Vec<_>>();
    let cancel = known
        .iter()
        .filter(|id| !active.iter().any(|(a, s)| a == *id && s != "cancelling"))
        .collect::<Vec<_>>();
    for (id, _) in &active {
        if !known.contains(id) {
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
    tx.commit().await?;
    finish_relays(receipts, op);
    if expired || changed {
        runtime_event!(op,tracing::Level::INFO,event="runner.status",operationId=%op.id,runnerId=%worker.id,
            runnerInstance=%worker.instance,runnerEpoch=worker.epoch,leaseUntil=until,runnerCapacity=input.capacity,
            buildRevision=%input.build_revision,cliVersion=%input.cli_version,protocolVersion=input.protocol_version,activeCount=input.active.len(),capabilities=%json!({"harness":input.harness,"occupied":input.occupied,"quarantined":input.quarantined}),outcome="online");
    }
    let mut job = None;
    if input.occupied + input.quarantined < input.capacity
        && let Some(adapter) = Adapter::configured()
        && adapter.status().await.is_ok()
    {
        let op = Operation::new(app.instance_id.clone(), None, "runner", "claim");
        // A failed dispatch must not discard the committed lease, reports or cancellation list.
        match assign(app, worker, &adapter, &op, poll_started_ms).await {
            Ok(assignment) => job = assignment,
            Err(error) => {
                runtime_event!(op,tracing::Level::ERROR,event="runtime.start",runnerId=%worker.id,reason=error.0,outcome="failed")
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
    adapter: &Adapter,
    op: &Operation,
    poll_started_ms: i128,
) -> Result<Option<Value>> {
    let Some(mut assignment) = tickets::scheduler::reserve(&app.pool, worker, op).await? else {
        return Ok(None);
    };
    let id = assignment["attemptId"]
        .as_str()
        .ok_or(Error("invalid-assignment"))?;
    let deadline = assignment["leaseUntil"]
        .as_i64()
        .ok_or(Error("invalid-assignment"))?;
    let reserved =
        matches!(adapter.call::<Value>("reserve",Some(&assignment)).await,Ok(r) if r["ok"]==true);
    let mut tx = app.pool.begin_with("BEGIN IMMEDIATE").await?;
    let admission = if reserved {
        let scope =
            sqlx::query_as::<_, runtime::Scope>("SELECT * FROM runtime_attempts WHERE id=?")
                .bind(id)
                .fetch_one(&mut *tx)
                .await?;
        scope.check(&mut tx).await.map(|_| ())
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
        if reserved {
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
    async fn live(&self, db: &mut SqliteConnection) -> Result<bool> {
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM remote_runners WHERE id=? AND instance=?
            AND epoch=? AND token_digest IS NOT NULL AND lease_until>unixepoch())",
        )
        .bind(&self.id)
        .bind(&self.instance)
        .bind(self.epoch)
        .fetch_one(db)
        .await?)
    }
}

impl Worker {
    pub async fn available(
        &self,
        db: &mut SqliteConnection,
        agent_id: &str,
        provider: &Provider,
        workspace: bool,
        shell: bool,
    ) -> Result<bool> {
        let winner = sqlx::query_scalar::<_, String>(
            "WITH workers AS (
                SELECT id,capacity-quarantined AS capacity,occupied FROM remote_runners
                WHERE token_digest IS NOT NULL AND lease_until>unixepoch() AND compatible AND occupied+quarantined<capacity
                AND (CASE ? WHEN 'claude' THEN claude ELSE openai END)
                AND (NOT ? OR workspace) AND (NOT ? OR shell)
                AND NOT EXISTS(SELECT 1 FROM environment_grants g WHERE g.agent_id=? AND g.runner_id<>remote_runners.id)
            ), slots AS (
                SELECT id,capacity,max(w.occupied,(SELECT count(*) FROM runtime_attempts r WHERE r.runner_id=w.id
                    AND r.status IN ('starting','running','cancelling'))) used FROM workers w
            )
            SELECT id FROM slots WHERE used<capacity ORDER BY used*1.0/capacity,id LIMIT 1",
        )
        .bind(provider)
        .bind(workspace)
        .bind(shell)
        .bind(agent_id)
        .fetch_optional(&mut *db)
        .await?;
        Ok(winner.as_ref() == Some(&self.id) && self.live(db).await?)
    }
}

#[tokio::test]
async fn cleaning_load_and_quarantine_prefer_the_idle_worker() {
    use sqlx::Connection;
    let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
    sqlx::migrate!().run(&mut db).await.unwrap();
    for (id, occupied, quarantined) in [("a", 1, 2), ("b", 0, 0)] {
        sqlx::query("INSERT INTO remote_runners(id,name,token_digest,instance,epoch,lease_until,capacity,compatible,openai,occupied,quarantined)
            VALUES(?1,?1,randomblob(32),?1,1,unixepoch()+60,4,1,1,?2,?3)")
            .bind(id).bind(occupied).bind(quarantined).execute(&mut db).await.unwrap();
    }
    let idle = Worker {
        id: "b".into(),
        instance: "b".into(),
        epoch: 1,
    };
    assert!(
        idle.available(&mut db, "agent", &Provider::Openai, false, false)
            .await
            .unwrap()
    );
}
