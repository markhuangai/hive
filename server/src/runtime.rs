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

// Keep the History affordance and the actual Retry write bound to precisely the
// same retained claim. Selection does not authorize a native worker or provider.
macro_rules! retry_denial_sql {
    () => {
        "CASE
        WHEN r.status NOT IN ('failed','cancelled','resolved') THEN 'invalid-transition'
        WHEN EXISTS(SELECT 1 FROM portable_pending) THEN 'pending-write'
        WHEN EXISTS(SELECT 1 FROM hive_runtime WHERE paused) THEN 'paused'
        WHEN EXISTS(SELECT 1 FROM runtime_ticket_blocks b WHERE b.ticket_key=r.ticket_key) THEN 'ticket-restricted'
        WHEN NOT (r.tool IS NULL
            AND EXISTS(SELECT 1 FROM ticket_actions a WHERE a.id=r.action_id AND a.attempt_id=r.claim_id
                AND a.actor=r.agent_id AND a.kind=r.action_kind AND a.slot=r.slot AND NOT a.paused)
            AND NOT EXISTS(SELECT 1 FROM runtime_attempts later
                WHERE later.action_id=r.action_id AND later.generation>r.generation)) THEN 'stale-attempt'
        ELSE NULL END"
    };
}

pub(super) async fn retry_denial(
    db: &mut SqliteConnection,
    attempt_id: &str,
) -> Result<Option<&'static str>> {
    let query = concat!(
        "SELECT ",
        retry_denial_sql!(),
        " FROM runtime_attempts r WHERE r.id=?"
    );
    let denied: Option<String> = sqlx::query_scalar(query)
        .bind(attempt_id)
        .fetch_one(db)
        .await?;
    denied
        .as_deref()
        .map(|reason| match reason {
            "paused" => Ok("paused"),
            "pending-write" => Ok("pending-write"),
            "ticket-restricted" => Ok("ticket-restricted"),
            "stale-attempt" => Ok("stale-attempt"),
            "invalid-transition" => Ok("invalid-transition"),
            _ => Err(Error("corrupt-settings")),
        })
        .transpose()
}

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
    generation: i64,
    can_retry: bool,
    retry_blocked_reason: Option<String>,
    started_at: i64,
    tool: Option<String>,
    connection_id: String,
    provider: String,
    runner_id: Option<String>,
    input_tokens: Option<i64>,
    output_tokens: Option<i64>,
    usage_incomplete: bool,
    cost_usd: Option<f64>,
    price: Option<Json<Value>>,
    provider_exchanges: Json<Vec<Value>>,
    external_calls: Json<Vec<Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryFilter {
    before: Option<Uuid>,
    status: Option<RunStatus>,
    agent_id: Option<String>,
    ticket_key: Option<String>,
}

#[derive(Deserialize, Serialize, sqlx::Type, rmcp::schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "TEXT", rename_all = "lowercase")]
enum RunStatus {
    Starting,
    Running,
    Cancelling,
    Completed,
    Failed,
    Cancelled,
    Uncertain,
    Resolved,
    Retry,
}

impl HistoryFilter {
    fn rule(&self) -> Result<Option<&'static str>> {
        if self.agent_id.is_none() && (self.before.is_some() || self.status.is_some()) {
            return Err(Error("invalid-input"));
        }
        match (self.agent_id.as_deref(), self.ticket_key.as_deref()) {
            (None, None) => Ok(None),
            (Some(id), None) if crate::organization::valid_id(id, "agent-") => Ok(Some("agent")),
            (None, Some(key))
                if key.split_once('-').is_some_and(|(prefix, number)| {
                    crate::organization::valid_prefix(prefix)
                        && number
                            .parse::<i64>()
                            .is_ok_and(|n| n > 0 && n.to_string() == number)
                }) =>
            {
                Ok(Some("ticket"))
            }
            _ => Err(Error("invalid-input")),
        }
    }
}

pub async fn read(
    pool: &SqlitePool,
    p: &Principal,
    filter: HistoryFilter,
    op: &Operation,
) -> Result<Value> {
    history_page(pool, p, filter, op, None).await
}
#[derive(Deserialize, rmcp::schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HistoryQuery {
    agent_id: Option<String>,
    ticket_key: Option<String>,
    status: Option<RunStatus>,
    #[schemars(with = "Option<String>")]
    attempt_id: Option<Uuid>,
    cursor: Option<String>,
}
pub(crate) async fn history(
    pool: &SqlitePool,
    p: &Principal,
    q: HistoryQuery,
    op: &Operation,
) -> Result<Value> {
    if let Some(id) = q.attempt_id {
        if q.agent_id.is_some() || q.ticket_key.is_some() || q.status.is_some() {
            return Err(Error("invalid-input"));
        }
        let mut tx = pool.begin().await?;
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM registry_calls WHERE attempt_id=?")
                .bind(id.to_string())
                .fetch_one(&mut *tx)
                .await?;
        let page = crate::mcp::owner::Page::new(("calls", id, count), q.cursor.as_deref())?;
        let rows=sqlx::query_scalar::<_,Json<Value>>("SELECT json_object('operationId',operation_id,'connectionId',connection_id,'status',status,'durationMs',duration_ms) FROM registry_calls WHERE attempt_id=? ORDER BY rowid LIMIT 26 OFFSET ?").bind(id.to_string()).bind(page.offset as i64).fetch_all(&mut *tx).await?;
        return page.finish(
            rows.into_iter().map(|j| j.0),
            json!({"attemptId":id,"total":count}),
        );
    }
    history_page(
        pool,
        p,
        HistoryFilter {
            agent_id: q.agent_id,
            ticket_key: q.ticket_key,
            status: q.status,
            before: None,
        },
        op,
        Some(q.cursor),
    )
    .await
}
async fn history_page(
    pool: &SqlitePool,
    p: &Principal,
    filter: HistoryFilter,
    op: &Operation,
    query: Option<Option<String>>,
) -> Result<Value> {
    let owner = providers::owner(p)?;
    let rule = filter.rule()?;
    let mut tx = pool.begin().await?;
    let (paused, pinned, company): (bool, Option<String>, Option<String>) = sqlx::query_as(
        "SELECT paused,recovery_key_id,(SELECT id FROM companies) FROM hive_runtime",
    )
    .fetch_one(&mut *tx)
    .await?;
    let page = if let Some(cursor) = query {
        let version:(i64,i64)=sqlx::query_as("SELECT revision,(SELECT coalesce(max(seq),0) FROM change_log WHERE kind IN ('runtime_attempts.insert','runtime_attempts.update')) FROM hive_runtime").fetch_one(&mut *tx).await?;
        Some(crate::mcp::owner::Page::new(
            (
                "history",
                version,
                &filter.agent_id,
                &filter.ticket_key,
                &filter.status,
            ),
            cursor.as_deref(),
        )?)
    } else {
        None
    };
    const PAGE_SIZE: usize = 25;
    let cursor: Option<(i64, i64)> = if let Some(id) = filter.before {
        Some(
            sqlx::query_as(
                "SELECT started_at,rowid FROM runtime_attempts WHERE id=? AND agent_id=?",
            )
            .bind(id.to_string())
            .bind(&filter.agent_id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(Error("invalid-input"))?,
        )
    } else {
        None
    };
    let history_query = concat!(
        "WITH page AS (
           SELECT r.*,r.rowid source_rowid FROM runtime_attempts r
           WHERE (?1 IS NULL OR r.agent_id=?1) AND (?2 IS NULL OR r.ticket_key=?2)
             AND (?3 IS NULL OR r.status=?3)
             AND (?4 IS NULL OR (r.started_at,r.rowid)<(?4,?5))
           ORDER BY r.started_at DESC,r.rowid DESC LIMIT ?6 OFFSET ?7
         ), focused AS (
           SELECT r.*,",
        retry_denial_sql!(),
        " AS retry_denial FROM page r
         ) SELECT *, config->>'$.model' model, config->>'$.effort' effort,
         config->>'$.connectionId' connection_id,coalesce(config->>'$.provider','claude') provider,
         config->>'$.price' price,
         (SELECT json_group_array(json_object('operationId',operation_id,'connectionId',connection_id,'status',status,'durationMs',duration_ms) ORDER BY rowid) FROM registry_calls WHERE ?8 AND attempt_id=r.id) external_calls,
         (SELECT json_group_array(json(CASE WHEN e.kind='provider.usage' THEN e.detail->'$.response'
                                             ELSE e.detail END) ORDER BY e.id)
          FROM runtime_events e WHERE ?8 AND e.attempt_id=r.id AND
            (e.kind='provider.response' OR (e.kind='provider.usage' AND e.detail->'$.response' IS NOT NULL))) provider_exchanges,
         (SELECT SUM(e.detail->>'$.usage.inputTokens') FROM runtime_events e WHERE e.attempt_id=r.id AND e.kind='provider.usage') input_tokens,
         (SELECT SUM(e.detail->>'$.usage.outputTokens') FROM runtime_events e WHERE e.attempt_id=r.id AND e.kind='provider.usage') output_tokens,
         EXISTS(SELECT detail->>'$.requestId' FROM runtime_events WHERE attempt_id=r.id AND kind='provider.send'
                EXCEPT SELECT detail->>'$.requestId' FROM runtime_events WHERE attempt_id=r.id AND kind='provider.usage') usage_incomplete,
         CASE WHEN r.config->>'$.harness' IS NOT NULL THEN
            (SELECT SUM(e.detail->>'$.usage.costUsd') FROM runtime_events e WHERE e.attempt_id=r.id AND e.kind='provider.usage')
         ELSE (SELECT CAST(e.detail->>'$.usage.costUsd' AS REAL) FROM runtime_events e WHERE e.attempt_id=r.id
            AND e.kind IN ('result','failure') ORDER BY e.id DESC LIMIT 1) END cost_usd,
         (r.retry_denial IS NULL) can_retry,NULLIF(r.retry_denial,'invalid-transition') AS retry_blocked_reason
         FROM focused r ORDER BY started_at DESC,source_rowid DESC",
    );
    let mut attempts = sqlx::query_as::<_, Summary>(history_query)
        .bind(&filter.agent_id)
        .bind(&filter.ticket_key)
        .bind(&filter.status)
        .bind(cursor.map(|c| c.0))
        .bind(cursor.map(|c| c.1))
        .bind(if page.is_some() || filter.agent_id.is_some() {
            PAGE_SIZE as i64 + 1
        } else {
            -1
        })
        .bind(page.as_ref().map_or(0, |v| v.offset as i64))
        .bind(page.is_none())
        .fetch_all(&mut *tx)
        .await?;
    if let Some(page) = page {
        let mut readiness = crate::tickets::start::readiness_for(
            &mut tx,
            filter.agent_id.as_deref(),
            filter.ticket_key.as_deref(),
        )
        .await?;
        let portable = crate::portable::active(&mut tx).await?;
        tx.commit().await?;
        if let Some(item) = &mut readiness {
            let available = portable
                || match Adapter::configured() {
                    Some(a) => a
                        .status()
                        .await
                        .is_ok_and(|s| s.matches_recovery_key(pinned.as_deref())),
                    None => false,
                };
            crate::tickets::start::finish_readiness(
                item,
                available,
                Some((p, op, company.as_deref())),
                &mut std::collections::HashSet::new(),
            );
        }
        return page.finish(
            attempts.iter().map(|row| {
                let mut item = json!(row);
                if let Some(v) = item.as_object_mut() {
                    v.remove("externalCalls");
                    v.remove("providerExchanges");
                }
                item
            }),
            json!({"readiness":readiness,"externalCalls":"query by attemptId"}),
        );
    }
    let next_cursor = if filter.agent_id.is_some() && attempts.len() > PAGE_SIZE {
        attempts.truncate(PAGE_SIZE);
        attempts.last().map(|run| &run.id)
    } else {
        None
    };
    let ids = rule.map(|_| attempts.iter().map(|r| r.id.as_str()).collect::<Vec<_>>());
    let calls = crate::tool_policy::history(&mut tx, ids.as_deref()).await?;
    let portable = crate::portable::active(&mut tx).await?;
    let online = portable && crate::portable::online(&mut tx).await?;
    let mut readiness = crate::tickets::start::readiness_for(
        &mut tx,
        filter.agent_id.as_deref(),
        filter.ticket_key.as_deref(),
    )
    .await?;
    tx.commit().await?;
    let available = if portable {
        online
    } else {
        match Adapter::configured() {
            Some(a) => a
                .status()
                .await
                .is_ok_and(|status| status.matches_recovery_key(pinned.as_deref())),
            None => false,
        }
    };
    if let Some(readiness) = &mut readiness {
        crate::tickets::start::finish_readiness(
            readiness,
            portable || available,
            Some((p, op, company.as_deref())),
            &mut std::collections::HashSet::new(),
        );
    }
    if let Some(rule) = rule {
        const SAMPLE: usize = 16;
        let attempt_ids: Vec<_> = attempts
            .iter()
            .take(SAMPLE)
            .map(|r| Uuid::parse_str(&r.id).ok())
            .collect();
        let pairs: Vec<_> = calls
            .iter()
            .take(SAMPLE)
            .map(|call| {
                ["callId", "attemptId"]
                    .map(|field| call[field].as_str().and_then(|s| Uuid::parse_str(s).ok()))
            })
            .collect();
        runtime_event!(op, tracing::Level::INFO, event="runtime.history", operationId=%op.id,
            ownerId=owner, companyId=company.as_deref(), rule, agentId=filter.agent_id.as_deref(),
            ticketKey=filter.ticket_key.as_deref(), paused, runnerAvailable=available,
            attemptCount=attempts.len(), callCount=calls.len(),
            attemptIds=?attempt_ids, callPairs=?pairs,
            omittedAttempts=attempts.len()-attempt_ids.len(), omittedCalls=calls.len()-pairs.len(),
            stage="selection",outcome="selected");
    }
    Ok(
        json!({"portable":portable,"paused":paused,"attempts":attempts,"nextCursor":next_cursor,"runnerAvailable":available,"readiness":readiness,"toolCalls":calls}),
    )
}
#[derive(Deserialize, Serialize, rmcp::schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Control {
    #[schemars(with = "String")]
    operation_id: Uuid,
    #[schemars(with = "String")]
    attempt_id: Uuid,
    #[schemars(with = "ControlAction")]
    action: String,
    #[schemars(required, with = "i64")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expected_generation: Option<i64>,
    #[serde(default)]
    note: String,
}
#[derive(Deserialize, rmcp::schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "lowercase")]
enum ControlAction {
    Retry,
    Cancel,
    Resolve,
}

pub async fn control(
    pool: &SqlitePool,
    p: &Principal,
    input: Control,
    operation: &Operation,
) -> Result<Value> {
    control_checked(pool, p, input, operation, None).await
}
pub(crate) async fn control_checked(
    pool: &SqlitePool,
    p: &Principal,
    input: Control,
    operation: &Operation,
    actor: Option<&crate::oauth::OwnerProof>,
) -> Result<Value> {
    providers::owner(p)?;
    let op = input.operation_id.to_string();
    let id = input.attempt_id.to_string();
    let intent = db::digest(&json!(input).to_string());
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(actor) = actor {
        actor.check(&mut tx).await?;
        if input.expected_generation.is_none_or(|n| n < 0) || input.note.len() > 2048 {
            return Err(Error("invalid-input"));
        }
    }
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
    let pending = sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM portable_pending)")
        .fetch_one(&mut *tx)
        .await?;
    if pending && input.action != "cancel" {
        return Err(Error("pending-write"));
    }
    let s = providers::state(&mut tx).await?;
    let (status, remote, agent, action, claim, generation, ticket): (
        String,
        bool,
        String,
        String,
        String,
        i64,
        String,
    ) = sqlx::query_as(
        "SELECT status,runner_id IS NOT NULL,agent_id,action_id,claim_id,generation,ticket_key
             FROM runtime_attempts WHERE id=?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Error("not-found"))?;
    if input
        .expected_generation
        .is_some_and(|expected| expected != generation)
    {
        return Err(Error("stale-attempt"));
    }
    if input.action == "retry"
        && let Some(code) = retry_denial(&mut tx, &id).await?
    {
        runtime_event!(operation,tracing::Level::WARN,event="runtime.control",stage="retry",executionAttemptId=%id,
            operationId=%op,ticketKey=%ticket,agentId=%agent,actionId=%action,expectedAttemptId=%claim,
            generation,reason=code,outcome="rejected",committed=false);
        return Err(Error(code));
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
    if next == "retry" {
        crate::tickets::start::select_retry(
            &mut tx,
            &agent,
            &action,
            &claim,
            generation,
            input.operation_id,
        )
        .await?;
    }
    sqlx::query("INSERT INTO runtime_events(attempt_id,kind,at,detail) VALUES(?,?,?,?)")
        .bind(&id)
        .bind(next)
        .bind(db::now())
        .bind(Json(json!({"operationId":op,"note":input.note})))
        .execute(&mut *tx)
        .await?;
    // The pending YAML publication already reserved the next revision.
    let revision = s.revision + i64::from(!pending);
    sqlx::query("UPDATE hive_runtime SET revision=?")
        .bind(revision)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO provider_writes(operation_id,revision,intent,status) VALUES(?,?,?,'committed')")
        .bind(&op)
        .bind(revision)
        .bind(intent)
        .execute(&mut *tx)
        .await?;
    if let Some(actor) = actor {
        actor.check(&mut tx).await?;
    }
    tx.commit().await?;
    if remote && next == "cancelling" {
        workers::release_relays(vec![id.clone()]);
    }
    runtime_event!(operation,tracing::Level::INFO,event="runtime.control",stage=%input.action,executionAttemptId=%id,
        operationId=%op,ticketKey=%ticket,agentId=%agent,actionId=%action,expectedAttemptId=%claim,generation,
        expectedGeneration=input.expected_generation,observedGeneration=generation,beforeState=%status,afterState=next,
        outcome=next,committed=true);
    Ok(json!({"operationId":op,"revision":revision}))
}

use crate::{
    api::AppState,
    diagnostics::{Operation, runtime_event},
    mcp, workers,
};
use axum::{
    Json as Body, Router,
    extract::{Extension, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::Next,
    response::Response,
    routing::post,
};
use sqlx::SqliteConnection;
use std::sync::Arc;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttemptConfig {
    #[serde(flatten)]
    binding: Binding,
    provider: Option<providers::Provider>,
    key_version: i64,
    instance: String,
    tools: Vec<String>,
    #[serde(default)]
    tool_policy: crate::tool_policy::Policy,
    // Historical records remain readable. No active attempt may lack this pin.
    #[serde(default)]
    runtime_authority: Option<crate::tool_policy::RuntimeAuthority>,
    #[serde(default)]
    environment: Vec<providers::EnvironmentRef>,
    automatic_clarification_revision: Option<i64>,
    registry: Option<crate::registry::Pin>,
}

#[derive(Clone, sqlx::FromRow)]
pub struct Scope {
    pub id: String,
    pub agent_id: String,
    pub ticket_key: String,
    pub action_id: String,
    pub claim_id: String,
    pub operation_id: String,
    config: Json<AttemptConfig>,
    pub status: String,
    pub runner_instance: Option<String>,
    pub runner_id: Option<String>,
    pub runner_epoch: Option<i64>,
    lease_until: i64,
    pub generation: i64,
}
impl Scope {
    pub fn registry(&self) -> Option<&crate::registry::Pin> {
        self.config.registry.as_ref()
    }
    pub fn sensitive(&self) -> bool {
        self.registry().is_some() || !self.config.environment.is_empty()
    }
    pub fn request_config(&self) -> (&Binding, &[String]) {
        (&self.config.binding, &self.config.tools)
    }
    pub fn tools(kind: &str, root: bool, manager_work: bool) -> Vec<&'static str> {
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
                if manager_work {
                    tools.push("ticket_children");
                }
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
        self.config.tools.iter().any(|tool| tool == name)
    }
    pub fn pinned_policy(&self) -> &crate::tool_policy::Policy {
        &self.config.tool_policy
    }
    pub fn adapter(&self) -> &'static str {
        match self.config.provider {
            Some(providers::Provider::Openai) => "openai",
            Some(providers::Provider::Claude) | None => "claude",
        }
    }
    async fn matches_live(
        &self,
        db: &mut SqliteConnection,
        worker: Option<&workers::Worker>,
    ) -> Result<bool> {
        let Some(worker) = worker else {
            return Ok(false);
        };
        if self.runner_id.as_ref() != Some(&worker.id)
            || self.runner_epoch != Some(worker.epoch)
            || self.config.instance != worker.instance
        {
            return Ok(false);
        }
        worker.live(db).await
    }
    pub async fn authenticate(db: &mut SqliteConnection, h: &HeaderMap) -> Result<Self> {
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
    pub async fn check_active(&self, db: &mut SqliteConnection) -> Result<()> {
        self.check_state(db, None).await
    }

    // Only an already admitted portable exchange can finish accounting after its
    // ticket action released the claim. The attempt token stays invalid for all APIs.
    pub(crate) async fn check_receipt(
        &self,
        db: &mut SqliteConnection,
        request: Uuid,
    ) -> Result<()> {
        self.check_state(db, Some(request)).await?;
        self.check_provider(db).await?;
        Ok(())
    }

    async fn check_state(&self, db: &mut SqliteConnection, receipt: Option<Uuid>) -> Result<()> {
        let valid: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM runtime_attempts r JOIN hive_runtime h ON h.installation_id=r.installation_id
             WHERE r.id=? AND r.generation=? AND r.status=? AND r.status IN ('starting','running')
             AND r.cancel_generation=0 AND r.lease_until>? AND h.paused=0
             AND ((r.token_digest IS NOT NULL AND r.tool IS NULL AND EXISTS(
                SELECT 1 FROM ticket_actions a JOIN tickets t ON t.id=a.ticket_id
                WHERE a.id=r.action_id AND a.attempt_id=r.claim_id AND a.actor=r.agent_id AND a.slot=r.slot
                AND a.kind=r.action_kind AND t.ticket_key=r.ticket_key AND a.paused=0))
              OR (r.token_digest IS NULL AND r.tool IS NOT NULL AND r.reason='tool-committed' AND EXISTS(
                SELECT 1 FROM runtime_events e WHERE e.attempt_id=r.id AND e.kind='provider.send'
                AND e.detail->>'$.requestId'=?)))
             AND EXISTS(SELECT 1 FROM remote_runners w WHERE w.id=r.runner_id
                AND w.epoch=r.runner_epoch AND w.instance=(r.config->>'$.instance')
                AND w.compatible AND w.token_digest IS NOT NULL AND w.lease_until>unixepoch()))",
        )
        .bind(&self.id)
        .bind(self.generation)
        .bind(&self.status)
        .bind(db::now())
        .bind(receipt.map(|id| id.to_string()))
        .fetch_one(&mut *db)
        .await?;
        if !valid {
            return Err(Error("attempt-fenced"));
        }
        if self.config.binding.agent_id != self.agent_id {
            return Err(Error("invalid-agent"));
        }
        let (Some(runner), Some(harness), Some(pinned)) = (
            self.runner_id.as_deref(),
            self.config.binding.harness,
            self.config.runtime_authority.as_ref(),
        ) else {
            return Err(Error("runtime-approval-required"));
        };
        let live = crate::tool_policy::runtime_authority(
            db,
            &self.agent_id,
            &self.ticket_key,
            runner,
            harness,
        )
        .await?;
        if &live != pinned {
            return Err(Error("runtime-approval-changed"));
        }
        Ok(())
    }
    // A reservation pins the profile, but the worker cannot use MCP until launch.
    pub(crate) fn running(&self) -> bool {
        self.status == "running"
    }

    pub async fn check(&self, db: &mut SqliteConnection) -> Result<Value> {
        self.check_active(db).await?;
        self.check_provider(db).await
    }

    async fn check_provider(&self, db: &mut SqliteConnection) -> Result<Value> {
        // Ordinary edits are pinned, but switching automation off withdraws live access.
        if !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM effective_bindings WHERE agent_id=? AND enabled)",
        )
        .bind(&self.agent_id)
        .fetch_one(&mut *db)
        .await?
        {
            return Err(Error("automation-off"));
        }
        let access = providers::authorize(db, &self.config.binding).await?;
        if self.config.key_version != access.version {
            return Err(Error("key-rotated"));
        }
        Ok(access.payload)
    }
    pub fn committed(&self, op: &Operation) {
        runtime_event!(op,tracing::Level::INFO,event="runtime.tool",adapter=self.adapter(),runnerId=self.runner_id.as_deref(),operationId=%op.id,
            parentOperationId=%self.operation_id,executionAttemptId=%self.id,agentId=%self.agent_id,
            ticketKey=%self.ticket_key,tool=%op.route,generation=self.generation,committed=true,outcome="committed");
    }
    pub async fn record(
        &self,
        db: &mut SqliteConnection,
        op: &Operation,
    ) -> std::result::Result<bool, sqlx::Error> {
        // A root reply ends the turn even though the owner conversation keeps its claim.
        let finished = sqlx::query(
            "UPDATE runtime_attempts AS r SET tool=?1,token_digest=NULL,reason='tool-committed'
             WHERE r.id=?2 AND (?1='ticket_message_append' OR NOT EXISTS(
                SELECT 1 FROM ticket_actions a WHERE a.id=r.action_id AND a.attempt_id=r.claim_id
                AND a.actor=r.agent_id AND a.slot=r.slot AND a.paused=0))",
        )
        .bind(&op.route)
        .bind(&self.id)
        .execute(&mut *db)
        .await?
        .rows_affected()
            == 1;
        event(
            db,
            &self.id,
            "tool",
            json!({"operationId":op.id,"tool":op.route}),
        )
        .await?;
        Ok(finished)
    }
}
pub(crate) async fn event(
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
    #[serde(default)]
    follow_up: bool,
}
pub fn log_withdrawal(op: &Operation, s: &Scope, id: &str) {
    let outcome = if s.status == "starting" {
        "not-delivered"
    } else {
        "possibly-delivered"
    };
    for grant in s.config.environment.iter().filter(|g| g.id == id) {
        for event in ["secret.access", "runtime.launch"] {
            runtime_event!(op,tracing::Level::WARN,event=event,operationId=%s.operation_id,
                runnerId=s.runner_id.as_deref(),runnerEpoch=s.runner_epoch,leaseUntil=s.lease_until,
                executionAttemptId=%s.id,generation=s.generation,agentId=%s.agent_id,bindingId=%grant.id,
                bindingVersion=grant.version,grantRevision=grant.revision,grant=false,admitted=false,
                reason="grant-changed",outcome,committed=true);
        }
    }
}

fn log_bindings(op: &Operation, s: &Scope, delivered: bool, reason: &str) {
    for grant in &s.config.environment {
        macro_rules! record {
            ($level:expr)=>{runtime_event!(op,$level,event="secret.access",operationId=%s.operation_id,
                runnerId=s.runner_id.as_deref(),runnerEpoch=s.runner_epoch,leaseUntil=s.lease_until,executionAttemptId=%s.id,
                generation=s.generation,agentId=%s.agent_id,bindingId=%grant.id,bindingVersion=grant.version,
                grantRevision=grant.revision,grant=delivered,committed=delivered,reason,
                outcome=if delivered {"possibly-delivered"} else {"not-delivered"})};
        }
        if delivered {
            record!(tracing::Level::INFO);
        } else {
            record!(tracing::Level::WARN);
        }
    }
}

async fn admit(
    State(app): State<AppState>,
    headers: HeaderMap,
    worker: Option<Extension<workers::Worker>>,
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
    if (launch
        && !s
            .matches_live(&mut tx, worker.as_deref())
            .await
            .map_err(|e| e.status())?)
        || (!launch && worker.is_some())
        || s.id != input.attempt_id
        || s.config.instance != input.instance_id
        || (launch && (s.status != "starting" || s.runner_instance.is_some()))
        || (!launch
            && (s.status != "running" || s.runner_instance.as_ref() != Some(&input.instance_id)))
    {
        runtime_event!(op,tracing::Level::WARN,event=kind,adapter=s.adapter(),runnerId=s.runner_id.as_deref(),leaseUntil=s.lease_until,runnerEpoch=s.runner_epoch,operationId=%s.operation_id,executionAttemptId=%s.id,outcome="denied",reason="attempt-mismatch");
        return Err(StatusCode::FORBIDDEN);
    }
    let payload=s.check(&mut tx).await.map_err(|error|{
        runtime_event!(op,tracing::Level::WARN,event=kind,adapter=s.adapter(),runnerId=s.runner_id.as_deref(),leaseUntil=s.lease_until,runnerEpoch=s.runner_epoch,operationId=%s.operation_id,executionAttemptId=%s.id,agentId=%s.agent_id,outcome="denied",reason=error.0,admitted=false);
        StatusCode::FORBIDDEN
    })?;
    if input.follow_up {
        // Only the trusted relay can request a send past its terminal latch.
        if launch
            || !sqlx::query_scalar::<_, bool>(
                "SELECT coalesce((SELECT kind='runtime.followup' FROM runtime_events
                WHERE attempt_id=? ORDER BY id DESC LIMIT 1),0)",
            )
            .bind(&s.id)
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        {
            return Err(StatusCode::FORBIDDEN);
        }
    }
    let mut bindings = json!({});
    if launch {
        let runner = s.runner_id.as_deref().ok_or(StatusCode::FORBIDDEN)?;
        let expected = &s.config.environment;
        if providers::environment_refs(&mut tx, &s.agent_id, runner)
            .await
            .map_err(|e| e.status())?
            != *expected
        {
            log_bindings(&op, &s, false, "grant-changed");
            return Err(StatusCode::FORBIDDEN);
        }
        if !expected.is_empty() {
            let sealed = providers::environment_payload(&mut tx, expected)
                .await
                .map_err(|e| e.status())?;
            // This bounded private Unix-socket call decrypts locally, without a
            // Hive callback or any provider request. Serialize its admission with
            // revocation; after it completes, revalidate in a fresh transaction
            // before admitting launch or returning any plaintext to the worker.
            bindings = Adapter::configured()
                .ok_or(StatusCode::SERVICE_UNAVAILABLE)?
                .call("environment", Some(&sealed))
                .await
                .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
            tx.commit()
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            tx = app
                .pool
                .begin_with("BEGIN IMMEDIATE")
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            let active = Scope::authenticate(&mut tx, &headers).await.map_err(|_| {
                log_bindings(&op, &s, false, "attempt-fenced");
                StatusCode::FORBIDDEN
            })?;
            if active.id != s.id
                || active.status != "starting"
                || active.runner_instance.is_some()
                || !active
                    .matches_live(&mut tx, worker.as_deref())
                    .await
                    .map_err(|e| e.status())?
                || active.config.runtime_authority != s.config.runtime_authority
                || active.config.environment != *expected
                || providers::environment_refs(&mut tx, &s.agent_id, runner)
                    .await
                    .map_err(|e| e.status())?
                    != *expected
                || active.check(&mut tx).await.is_err()
                || bindings.as_object().map(|m| m.len()) != Some(expected.len())
                || expected
                    .iter()
                    .any(|item| !bindings[&item.variable].is_string())
            {
                log_bindings(&op, &s, false, "launch-fenced");
                return Err(StatusCode::FORBIDDEN);
            }
        }
    }
    let mut launch_data = json!({"ok":true,"environment":bindings});
    if launch && let Some(pin) = s.registry() {
        launch_data = pin
            .launch(
                app.portable.as_deref().ok_or(StatusCode::FORBIDDEN)?,
                &mut tx,
                &s.agent_id,
            )
            .await
            .map_err(|e| e.status())?;
    }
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
    let model = if tracing::enabled!(target:"hive",tracing::Level::INFO) {
        let binding = &s.config.binding;
        crate::portable::published_model_log(
            app.portable.as_deref(),
            &mut tx,
            &binding.connection_id,
            binding.destination_revision,
            &binding.model,
        )
        .await
    } else {
        None
    };
    tx.commit()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if launch {
        log_bindings(&op, &s, true, "launch-authorized");
    }
    let effort = s.config.binding.effort.as_deref().unwrap_or("default");
    runtime_event!(op,tracing::Level::INFO,event=kind,adapter=s.adapter(),runnerId=s.runner_id.as_deref(),leaseUntil=s.lease_until,runnerEpoch=s.runner_epoch,operationId=%s.operation_id,executionAttemptId=%s.id,
        agentId=%s.agent_id,ticketKey=%s.ticket_key,actionId=%s.action_id,generation=s.generation,
        model,omittedModelCount=u8::from(model.is_none()),effort,effectiveEffort=effort,keyId=s.config.binding.key_id.as_str(),
        keyVersion=s.config.key_version,connectionId=s.config.binding.connection_id.as_str(),
        destinationRevision=s.config.binding.destination_revision,attempt=number,admitted=true,
        scope=if payload["context"]["privateOwner"].is_null(){"organization"}else{"private"},
        grant=true,outcome="authorized",committed=true);
    Ok(Body(if launch { launch_data } else { payload }))
}
pub(crate) async fn authenticate(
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
    if !scope.running()
        || !scope
            .matches_live(&mut tx, req.extensions().get::<workers::Worker>())
            .await
            .map_err(|e| e.status())?
    {
        return Err(StatusCode::FORBIDDEN);
    }
    // The audit handler separately checks live authorization for starts inside its write transaction.
    if req.uri().path() == crate::tool_policy::AUDIT_PATH {
        scope
            .check_active(&mut tx)
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?;
    } else {
        scope
            .check(&mut tx)
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?;
    }
    let owner_id = sqlx::query_scalar("SELECT owner_id FROM owners")
        .fetch_one(&mut *tx)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    drop(tx);
    for key in ["authorization", "x-hive-runner"] {
        req.headers_mut().remove(key);
    }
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
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UsageReceipt {
    request_id: Uuid,
    usage: Usage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    terminal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RelayFailure {
    request_id: Uuid,
    status: Option<u16>,
    duration_ms: u32,
    reason: RelayReason,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum RelayReason {
    ToolsWithReasoning,
    InvalidModel,
    InvalidTools,
    InvalidThinking,
    ProviderUnavailable,
    ProviderAuthentication,
    ProviderRedirect,
    ProviderRejected,
    ProviderRateLimit,
    ProviderTransport,
    ProviderStreamError,
    InvalidEventStream,
    MissingUsage,
    InvalidUsage,
    UnexpectedProviderResponse,
    ProviderResponseTooLarge,
}

async fn relay_failure(
    State(app): State<AppState>,
    headers: HeaderMap,
    Body(failure): Body<RelayFailure>,
) -> std::result::Result<StatusCode, StatusCode> {
    if failure.status.is_some_and(|s| !(100..=999).contains(&s)) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut tx = app
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let scope = Scope::authenticate(&mut tx, &headers)
        .await
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    if scope.status != "running" || scope.runner_id.is_none() || app.portable.is_some() {
        return Err(StatusCode::FORBIDDEN);
    }
    event(&mut tx, &scope.id, "provider.response", json!(failure))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    tx.commit()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(StatusCode::NO_CONTENT)
}
// A history insert must never roll back usage or replace the provider outcome.
pub(crate) async fn record_response(
    app: &AppState,
    attempt_id: &str,
    request_id: Uuid,
    status: Option<u16>,
    reason: &str,
    duration_ms: u64,
) {
    let write = async {
        let mut db = app.pool.acquire().await?;
        event(&mut db, attempt_id, "provider.response",
            json!({"requestId":request_id,"status":status,"reason":reason,"durationMs":duration_ms})).await
    };
    if !matches!(
        tokio::time::timeout(std::time::Duration::from_millis(250), write).await,
        Ok(Ok(()))
    ) {
        let op = Operation::new(
            app.instance_id.clone(),
            Some(&request_id.to_string()),
            "runtime",
            "provider",
        );
        runtime_event!(op,tracing::Level::WARN,event="provider.use",operationId=%request_id,
            executionAttemptId=attempt_id,reason="storage-failed",outcome="diagnostic-unconfirmed");
    }
}

// Store the summary with usage so acknowledgements require only the mandatory commit.
pub(crate) async fn store_usage(
    db: &mut SqliteConnection,
    attempt_id: &str,
    request_id: Uuid,
    mut receipt: Value,
    timing: Option<(u16, u64)>,
) -> std::result::Result<bool, sqlx::Error> {
    let prior = sqlx::query_scalar::<_,Json<Value>>(
        "SELECT detail FROM runtime_events WHERE attempt_id=? AND kind='provider.usage' AND detail->>'$.requestId'=?"
    ).bind(attempt_id).bind(request_id.to_string()).fetch_optional(&mut *db).await?;
    if let Some(Json(mut existing)) = prior {
        if let Some(fields) = existing.as_object_mut() {
            fields.remove("response");
        }
        return Ok(existing == receipt);
    }
    if let Some((status, duration_ms)) = timing {
        receipt["response"] = json!({"requestId":request_id,"status":status,"reason":"confirmed","durationMs":duration_ms});
    }
    event(db, attempt_id, "provider.usage", receipt).await?;
    Ok(true)
}

#[tokio::test]
async fn usage_replays_ignore_only_the_generated_summary() {
    use sqlx::Connection;
    let mut db = SqliteConnection::connect("sqlite::memory:").await.unwrap();
    sqlx::query("CREATE TABLE runtime_events(attempt_id TEXT, kind TEXT, at TEXT, detail TEXT)")
        .execute(&mut db)
        .await
        .unwrap();
    let id = Uuid::new_v4();
    let receipt = json!({"requestId":id,"usage":{"inputTokens":3},"status":200,"durationMs":10});
    event(&mut db, "legacy", "provider.usage", receipt.clone())
        .await
        .unwrap();
    for attempt in ["legacy", "new"] {
        for elapsed in [10, 20] {
            assert!(
                store_usage(&mut db, attempt, id, receipt.clone(), Some((200, elapsed)))
                    .await
                    .unwrap()
            );
        }
        let mut conflict = receipt.clone();
        conflict["usage"]["inputTokens"] = json!(4);
        assert!(
            !store_usage(&mut db, attempt, id, conflict, Some((200, 10)))
                .await
                .unwrap()
        );
    }
    let rows = sqlx::query_scalar::<_, Option<i64>>(
        "SELECT detail->>'$.response.durationMs' FROM runtime_events ORDER BY attempt_id",
    )
    .fetch_all(&mut db)
    .await
    .unwrap();
    assert_eq!(rows, [None, Some(10)]);
}

async fn record_usage(
    State(app): State<AppState>,
    headers: HeaderMap,
    Body(receipt): Body<UsageReceipt>,
) -> std::result::Result<StatusCode, StatusCode> {
    if receipt
        .status
        .is_some_and(|status| !(200..300).contains(&status))
        || receipt
            .usage
            .cost_usd
            .is_none_or(|v| v < 0.0 || !v.is_finite())
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let mut tx = app
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let scope = Scope::authenticate(&mut tx, &headers)
        .await
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    if scope.status != "running" || scope.runner_id.is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    let timing = receipt
        .status
        .zip(receipt.duration_ms)
        .map(|(status, ms)| (status, u64::from(ms)));
    if !store_usage(
        &mut tx,
        &scope.id,
        receipt.request_id,
        json!(receipt),
        timing,
    )
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    {
        return Err(StatusCode::CONFLICT);
    }
    tx.commit()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(StatusCode::NO_CONTENT)
}

// The worker requests this only after a clean, read-only CLI exit. A new generation
// would replenish both limits. Keep this receipt on the original live attempt.
async fn follow_up(
    State(app): State<AppState>,
    Extension(s): Extension<Scope>,
    Extension(op): Extension<Operation>,
) -> std::result::Result<Body<Value>, StatusCode> {
    admit_follow_up(&app, &s, &op).await.map_err(|e| e.status())
}

async fn admit_follow_up(app: &AppState, s: &Scope, op: &Operation) -> Result<Body<Value>> {
    let mut tx = app.pool.begin_with("BEGIN IMMEDIATE").await?;
    s.check(&mut tx).await?;
    let mode = crate::tickets::start::get_mode(&mut tx, &s.agent_id).await?;
    let runner = s.runner_id.as_deref().ok_or(Error("attempt-fenced"))?;
    if s.registry().is_some_and(|p| p.setup)
        || sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM registry_calls WHERE attempt_id=?)",
        )
        .bind(&s.id)
        .fetch_one(&mut *tx)
        .await?
        || mode.mode != crate::tickets::start::Mode::Automatic
        || s.config.automatic_clarification_revision != Some(mode.revision)
        || providers::environment_refs(&mut tx, &s.agent_id, runner).await? != s.config.environment
        || !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM clarifications WHERE id=? AND respondent=?
             AND owner_key IS NULL AND resolution IS NULL)",
        )
        .bind(&s.action_id)
        .bind(&s.agent_id)
        .fetch_one(&mut *tx)
        .await?
    {
        return Ok(Body(json!({"ok":false})));
    }
    let binding = &s.config.binding;
    let eligible = sqlx::query_scalar::<_, bool>(
        "SELECT count(*) FILTER(WHERE kind='provider.usage') BETWEEN 1 AND ?2-1
            AND count(*) FILTER(WHERE kind='provider.usage' AND detail->>'$.terminal'=1)=1
            AND count(*) FILTER(WHERE kind IN ('runtime.followup','tool'))=0
            AND (?3 IS NULL OR sum(detail->>'$.usage.costUsd') < ?3)
            AND (?3 IS NOT NULL OR count(*) FILTER(WHERE kind='provider.send') =
                                   count(*) FILTER(WHERE kind='provider.usage'))
         FROM runtime_events WHERE attempt_id=?1",
    )
    .bind(&s.id)
    .bind(binding.max_turns)
    .bind(binding.budget)
    .fetch_one(&mut *tx)
    .await?;
    if eligible {
        event(
            &mut tx,
            &s.id,
            "runtime.followup",
            json!({"operationId":op.id}),
        )
        .await?;
        tx.commit().await?;
        runtime_event!(op,tracing::Level::INFO,event="runtime.followup",operationId=%op.id,executionAttemptId=%s.id,agentId=%s.agent_id,ticketKey=%s.ticket_key,generation=s.generation,committed=true);
    }
    Ok(Body(json!({"ok":eligible})))
}

async fn prepare(
    State(app): State<AppState>,
    Extension(s): Extension<Scope>,
) -> std::result::Result<Body<Value>, StatusCode> {
    let mut tx = app
        .pool
        .begin()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    s.check(&mut tx).await.map_err(|e| e.status())?;
    s.registry()
        .ok_or(StatusCode::FORBIDDEN)?
        .check(&mut tx, &s.agent_id)
        .await
        .map_err(|e| e.status())?;
    Ok(Body(json!({"ok":true})))
}
pub fn callbacks(
    app: &AppState,
    config: Option<rmcp::transport::streamable_http_server::StreamableHttpServerConfig>,
) -> Router<AppState> {
    use rmcp::transport::streamable_http_server::{
        StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager,
    };
    let pool = app.pool.clone();
    let portable = app.portable.clone();
    let remote = config.is_some();
    let mcp = StreamableHttpService::new(
        move || {
            Ok(mcp::Identity {
                pool: pool.clone(),
                portable: portable.clone(),
            })
        },
        Arc::new(LocalSessionManager::default()),
        if let Some(config) = config {
            let hosts = app
                .origins
                .iter()
                .filter_map(|v| v.strip_prefix("https://").map(str::to_owned))
                .collect::<Vec<_>>();
            config.with_allowed_hosts(hosts)
        } else {
            StreamableHttpServerConfig::default().with_json_response(true)
        },
    );
    let routes = Router::new()
        .route_service("/mcp", mcp)
        .route("/v1/clarification", post(follow_up))
        .merge(crate::tool_policy::attempt_routes())
        .merge(crate::attachments::attempt_routes());
    let routes = if app.portable.is_some() {
        routes.route("/v1/prepare", post(prepare))
    } else {
        routes.route(
            "/v1/relay",
            post(crate::relay::inference)
                .layer(axum::extract::DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
    };
    let routes = routes
        .route_layer(axum::middleware::from_fn_with_state(
            app.clone(),
            authenticate,
        ))
        .route("/v1/launch", post(admit));
    if remote {
        routes
    } else {
        routes
            .route("/v1/authorize", post(admit))
            .route("/v1/usage", post(record_usage))
            .route("/v1/provider-failure", post(relay_failure))
    }
}
fn serve_socket(path: std::path::PathBuf, router: Router) -> crate::RuntimeResult {
    use std::os::unix::fs::PermissionsExt;
    if path.try_exists()? {
        use std::os::unix::fs::FileTypeExt;
        if !path.symlink_metadata()?.file_type().is_socket()
            || !matches!(std::os::unix::net::UnixStream::connect(&path), Err(e) if e.kind()==std::io::ErrorKind::ConnectionRefused)
        {
            return Err("socket-in-use".into());
        }
        std::fs::remove_file(&path)?;
    }
    let listener = tokio::net::UnixListener::bind(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o660))?;
    tokio::spawn(async move {
        if axum::serve(listener, router).await.is_err() {
            tracing::error!(target:"hive",event="runtime.socket",reason="listener-failed")
        }
    });
    Ok(())
}

pub async fn start(app: AppState) -> crate::RuntimeResult {
    workers::expire(&app, true).await.map_err(|e| e.0)?;
    if let Some(path) = app
        .portable
        .as_ref()
        .and_then(|h| h.link.as_ref())
        .map(|d| d.join("hive.sock").into_os_string())
        .or_else(|| std::env::var_os("HIVE_WORKER_SOCKET"))
    {
        let mut local = app.clone();
        local.local_transport = true;
        local.origins = Arc::new(vec!["https://localhost".into()]);
        let config = rmcp::transport::streamable_http_server::StreamableHttpServerConfig::default()
            .with_allowed_origins(local.origins.as_ref().clone())
            .enforce_origin_validation()
            .with_json_response(true);
        let router = workers::routes(local.clone(), config)
            .layer(axum::middleware::from_fn_with_state(
                local.clone(),
                crate::api::observe,
            ))
            .with_state(local);
        serve_socket(path.into(), router)?;
    }
    let remote = app.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            if let Err(e) = workers::expire(&remote, false).await {
                tracing::warn!(target:"hive",event="runtime.tick",reason=e.0);
            }
        }
    });
    if app.portable.is_some() {
        return Ok(());
    }
    let Some(adapter) = Adapter::configured() else {
        if std::env::var_os("HIVE_SOCKET_DIR").is_some() {
            tracing::warn!(target:"hive",event="runtime.socket",reason="invalid-runner-configuration");
        }
        settle_unconfirmed(&app.pool, None, i64::MAX, "runner-offline").await?;
        return Ok(());
    };
    let path = adapter.directory.join("hive.sock");
    let router = callbacks(&app, None).with_state(app.clone());
    serve_socket(path, router)?;
    Ok(())
}
#[derive(Deserialize)]
pub struct Report {
    pub status: String,
    pub events: Vec<RunnerEvent>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunnerEvent {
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
    cost_usd: Option<f64>,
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

#[derive(sqlx::FromRow)]
pub struct ExitReceipt {
    pub(super) id: String,
    operation_id: String,
    runner_id: Option<String>,
    runner_epoch: Option<i64>,
    generation: i64,
    provider: String,
    tool: Option<String>,
    status: String,
    reason: String,
}

impl ExitReceipt {
    pub fn log(self, op: &Operation) {
        runtime_event!(op,tracing::Level::INFO,event="runtime.exit",adapter=%self.provider,
            runnerId=self.runner_id.as_deref(),runnerEpoch=self.runner_epoch,generation=self.generation,
            tool=self.tool.as_deref(),executionAttemptId=%self.id,operationId=%self.operation_id,
            outcome=%self.status,reason=%self.reason,committed=true);
    }
}

pub async fn finish(
    tx: &mut SqliteConnection,
    id: &str,
    report: Report,
) -> Result<Option<ExitReceipt>> {
    let (prior, tool, instance, expired): (String, Option<String>, Option<String>,bool) =
        sqlx::query_as("SELECT status,tool,runner_instance,reason IS 'expired' FROM runtime_attempts WHERE id=?")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    if !matches!(prior.as_str(), "starting" | "running" | "cancelling") {
        return Ok(None);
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
                && (1..=48).contains(&result.sdk_version.len())
                && result
                    .sdk_version
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
                && result.subtype.as_ref().is_none_or(|s| {
                    s.len() <= 80
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
                })
                && result
                    .usage
                    .as_ref()
                    .is_none_or(|u| u.cost_usd.is_none_or(|v| v >= 0. && v.is_finite()))
                && exit.reason == "exited"
                && exit.subtype.is_none()
                && exit.usage.is_none()
                && (1..=80).contains(&result.reason.len())
                && result
                    .reason
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c)) =>
        {
            for e in &report.events {
                event(tx, id, &e.kind, json!(e)).await?;
            }
            if tool.is_some() {
                ("completed", "tool-committed")
            } else if matches!(
                result.reason.as_str(),
                "missing-usage"
                    | "usage-unconfirmed"
                    | "invalid-usage"
                    | "tool-unconfirmed"
                    | "setup-failed"
                    | "unconfirmed-cleanup"
            ) {
                ("uncertain", result.reason.as_str())
            } else if expired || result.reason == "timeout" {
                ("cancelled", "timeout")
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
    let (state, reason) = if tool.is_none()
        && sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM registry_calls
         WHERE attempt_id=? AND status IN ('admitted','uncertain'))",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
    {
        ("uncertain", "external-call-unconfirmed")
    } else {
        (state, reason)
    };
    let receipt = sqlx::query_as(
        "UPDATE runtime_attempts SET status=?,reason=?,token_digest=NULL,sequence=? WHERE id=?
         RETURNING id,operation_id,runner_id,runner_epoch,generation,tool,status,reason,
         coalesce(config->>'$.provider','claude') provider",
    )
    .bind(state)
    .bind(reason)
    .bind(report.events.len() as i64)
    .bind(id)
    .fetch_one(tx)
    .await?;
    Ok(Some(receipt))
}
