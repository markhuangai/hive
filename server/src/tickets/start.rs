use super::*;
use crate::{providers, workers};

type SettingsResult<T> = std::result::Result<T, providers::Error>;

#[derive(
    Clone,
    Copy,
    Debug,
    Default,
    Deserialize,
    PartialEq,
    Eq,
    Serialize,
    sqlx::Type,
    schemars::JsonSchema,
)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "TEXT", rename_all = "lowercase")]
pub(crate) enum Mode {
    #[default]
    Automatic,
    Manual,
}
impl Mode {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Automatic => "automatic",
            Self::Manual => "manual",
        }
    }
}

#[derive(Default, Serialize, sqlx::FromRow)]
pub(crate) struct ModeState {
    pub(crate) mode: Mode,
    pub(crate) revision: i64,
}

pub(crate) async fn get_mode(
    db: &mut SqliteConnection,
    agent_id: &str,
) -> SettingsResult<ModeState> {
    Ok(
        sqlx::query_as("SELECT mode,revision FROM agent_start_modes WHERE agent_id=?")
            .bind(agent_id)
            .fetch_optional(db)
            .await?
            .unwrap_or_default(),
    )
}

pub(crate) async fn set_binding_mode(
    db: &mut SqliteConnection,
    agent_id: &str,
    mode: Option<Mode>,
    expected_revision: Option<i64>,
) -> SettingsResult<()> {
    match (mode, expected_revision) {
        (None, None) => Ok(()),
        (Some(mode), Some(revision)) => set_mode(db, agent_id, mode, revision).await.map(|_| ()),
        _ => Err(providers::Error("invalid-input")),
    }
}

async fn set_mode(
    db: &mut SqliteConnection,
    agent_id: &str,
    mode: Mode,
    expected_revision: i64,
) -> SettingsResult<i64> {
    let previous = get_mode(db, agent_id).await?;
    if expected_revision < 0 {
        return Err(providers::Error("invalid-input"));
    }
    if previous.revision != expected_revision {
        return Err(providers::Error("stale-revision"));
    }
    // An explicit reaffirmation does not discard a queued choice or touch a binding.
    if previous.mode == mode {
        return Ok(previous.revision);
    }
    let revision = previous
        .revision
        .checked_add(1)
        .ok_or(providers::Error("invalid-input"))?;
    sqlx::query(
        "INSERT INTO agent_start_modes(agent_id,mode,revision) VALUES(?,?,?)
         ON CONFLICT(agent_id) DO UPDATE SET mode=excluded.mode,revision=excluded.revision",
    )
    .bind(agent_id)
    .bind(mode)
    .bind(revision)
    .execute(db)
    .await?;
    Ok(revision)
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub(crate) struct ModeEdit {
    #[schemars(with = "String")]
    pub(crate) operation_id: Uuid,
    pub(crate) mode: Mode,
    pub(crate) expected_revision: i64,
}

async fn agent(db: &mut SqliteConnection, agent_id: &str) -> SettingsResult<()> {
    if !valid_id(agent_id, "agent-") {
        return Err(providers::Error("invalid-input"));
    }
    if !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?)")
        .bind(agent_id)
        .fetch_one(db)
        .await?
    {
        return Err(providers::Error("not-found"));
    }
    Ok(())
}

pub(crate) async fn read_mode(
    pool: &SqlitePool,
    principal: &Principal,
    agent_id: &str,
) -> SettingsResult<Value> {
    providers::owner(principal)?;
    let mut tx = pool.begin().await?;
    agent(&mut tx, agent_id).await?;
    let state = get_mode(&mut tx, agent_id).await?;
    tx.commit().await?;
    Ok(json!({"agentId":agent_id,"mode":state.mode,"revision":state.revision}))
}

pub(crate) async fn edit_mode(
    pool: &SqlitePool,
    principal: &Principal,
    agent_id: &str,
    input: ModeEdit,
    op: &Operation,
) -> SettingsResult<Value> {
    let owner = providers::owner(principal)?;
    let operation_id = input.operation_id.to_string();
    if operation_id != op.id {
        return Err(providers::Error("invalid-input"));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    agent(&mut tx, agent_id).await?;
    let state = providers::state(&mut tx).await?;
    if state.paused {
        return Err(providers::Error("paused"));
    }
    let prior: Option<(String, Mode, i64, i64)> = sqlx::query_as(
        "SELECT agent_id,mode,expected_revision,revision FROM agent_start_mode_receipts
         WHERE owner_id=? AND operation_id=?",
    )
    .bind(owner)
    .bind(&operation_id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some((saved_agent, mode, expected, revision)) = prior {
        if saved_agent != agent_id || mode != input.mode || expected != input.expected_revision {
            return Err(providers::Error("operation-id-conflict"));
        }
        crate::diagnostics::runtime_event!(op,tracing::Level::INFO,event="ticket.start_mode",
            ownerId=owner,agentId=agent_id,companyId=%state.company_id,operationId=%operation_id,
            startMode=mode.label(),expectedRevision=input.expected_revision,resultingRevision=revision,
            committed=false,outcome="replayed");
        return Ok(
            json!({"agentId":agent_id,"mode":mode,"revision":revision,"operationId":operation_id}),
        );
    }
    let revision = set_mode(&mut tx, agent_id, input.mode, input.expected_revision).await?;
    sqlx::query(
        "INSERT INTO agent_start_mode_receipts(owner_id,operation_id,agent_id,mode,expected_revision,revision)
         VALUES(?,?,?,?,?,?)",
    )
    .bind(owner)
    .bind(&operation_id)
    .bind(agent_id)
    .bind(input.mode)
    .bind(input.expected_revision)
    .bind(revision)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    crate::diagnostics::runtime_event!(op,tracing::Level::INFO,event="ticket.start_mode",ownerId=owner,
        agentId=agent_id,companyId=%state.company_id,operationId=%operation_id,startMode=input.mode.label(),
        expectedRevision=input.expected_revision,resultingRevision=revision,committed=true,outcome="committed");
    Ok(json!({"agentId":agent_id,"mode":input.mode,"revision":revision,"operationId":operation_id}))
}

#[derive(Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "lowercase")]
#[schemars(crate = "rmcp::schemars")]
pub enum ActionKind {
    Assignment,
    Review,
    Clarification,
    Dispatch,
}
impl ActionKind {
    fn label(&self) -> &'static str {
        match self {
            Self::Assignment => "assignment",
            Self::Review => "review",
            Self::Clarification => "clarification",
            Self::Dispatch => "dispatch",
        }
    }
}

#[derive(Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub struct Select {
    #[schemars(with = "String")]
    pub(super) operation_id: Uuid,
    pub(super) ticket_key: String,
    agent_id: String,
    action_id: String,
    action_kind: ActionKind,
    occurrence: String,
    expected_mode_revision: i64,
    expected_claim_id: Option<String>,
    expected_generation: i64,
}

pub(super) fn ticket_error(error: providers::Error) -> Error {
    match error.0 {
        "storage-failed" | "corrupt-settings" => Error::Corrupt,
        "owner-required" | "ticket-restricted" => Error::Denied(error.0),
        _ => Error::Conflict(error.0),
    }
}

pub(super) async fn selected(
    db: &mut SqliteConnection,
    agent_id: &str,
    action: &board::Action,
    mode: &ModeState,
) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM manual_starts WHERE action_id=? AND agent_id=?
          AND occurrence=? AND mode_revision=? AND external_source IS NULL)",
    )
    .bind(&action.id)
    .bind(agent_id)
    .bind(&action.start_occurrence)
    .bind(mode.revision)
    .fetch_one(db)
    .await
}

pub(super) async fn manual_held(
    db: &mut SqliteConnection,
    agent_id: &str,
    action_id: &str,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM start_action_state a
         JOIN agent_start_modes m ON m.agent_id=a.actor AND m.mode='manual'
         WHERE a.id=? AND a.actor=? AND a.startable AND NOT EXISTS(
          SELECT 1 FROM manual_starts s WHERE s.action_id=a.id AND s.agent_id=a.actor
            AND s.mode_revision=m.revision AND s.occurrence=a.start_occurrence))",
    )
    .bind(action_id)
    .bind(agent_id)
    .fetch_one(db)
    .await?)
}

pub(super) async fn consume(
    db: &mut SqliteConnection,
    agent_id: &str,
    action: &board::Action,
    mode: &ModeState,
) -> Result<()> {
    if mode.mode == Mode::Manual
        && sqlx::query(
            "DELETE FROM manual_starts WHERE action_id=? AND agent_id=? AND occurrence=? AND mode_revision=?
             AND external_source IS NULL",
        )
        .bind(&action.id)
        .bind(agent_id)
        .bind(&action.start_occurrence)
        .bind(mode.revision)
        .execute(db)
        .await?
        .rows_affected() != 1
    {
        return Err(Error::Conflict("manual-start-required"));
    }
    Ok(())
}

pub(crate) async fn select_retry(
    db: &mut SqliteConnection,
    agent_id: &str,
    action_id: &str,
    claim_id: &str,
    previous_generation: i64,
    operation_id: Uuid,
) -> SettingsResult<()> {
    let mode = get_mode(db, agent_id).await?;
    if mode.mode != Mode::Manual {
        return Ok(());
    }
    let affected = sqlx::query(
        "INSERT INTO manual_starts(action_id,agent_id,mode_revision,occurrence,operation_id)
         SELECT a.id,a.actor,?,a.start_occurrence,? FROM start_action_state a
         JOIN tickets t ON t.id=a.ticket_id
         WHERE a.id=? AND a.actor=? AND a.attempt_id=? AND a.last_generation=?
           AND a.startable AND NOT EXISTS(
             SELECT 1 FROM runtime_ticket_blocks b WHERE b.ticket_key=t.ticket_key)",
    )
    .bind(mode.revision)
    .bind(operation_id.to_string())
    .bind(action_id)
    .bind(agent_id)
    .bind(claim_id)
    .bind(previous_generation)
    .execute(db)
    .await?
    .rows_affected();
    if affected != 1 {
        return Err(providers::Error("stale-attempt"));
    }
    Ok(())
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ReadyStatus {
    Unconfigured,
    Stopped,
    Paused,
    WaitingForAnswer,
    ConfigurationPending,
    InvalidBinding,
    RestrictedTicket,
    WaitingForStart,
    RunnerMissing,
    RunnerIncompatible,
    RunnerAffinity,
    RunnerBusy,
    AgentBusy,
    TicketBusy,
    AuthorizationRequired,
    RelayUnavailable,
    Queued,
    Idle,
    Running,
    AwaitingConversation,
    Failed,
    TimedOut,
    Uncertain,
    Cancelled,
    RetryReady,
    RetryBlocked,
}

fn readiness(status: ReadyStatus, runner: Option<workers::Harness>) -> Value {
    let name = runner.map(workers::Harness::label);
    let needed = name.unwrap_or("native");
    let (message,next) = match status {
        ReadyStatus::Unconfigured => ("No provider is configured. Save a provider and model for this agent.".into(),"save-provider"),
        ReadyStatus::Stopped => ("Automation is off. Save a valid binding to reactivate it.".into(),"enable-automation"),
        ReadyStatus::Paused => ("Runtime is paused for recovery. Complete recovery before starting work.".into(),"finish-recovery"),
        ReadyStatus::WaitingForAnswer => ("This action is waiting for a required answer. Resolve the named question on its ticket.".into(),"wait-for-answer"),
        ReadyStatus::ConfigurationPending => ("Provider settings are still being applied. Wait for the save to finish.".into(),"wait-for-settings"),
        ReadyStatus::InvalidBinding => ("The saved binding is no longer usable. Review its provider, model, and access.".into(),"review-binding"),
        ReadyStatus::RestrictedTicket => ("Native execution is restricted for this ticket. An owner can review the restriction.".into(),"review-restriction"),
        ReadyStatus::WaitingForStart => ("This agent is in Manual mode. Select Start on one ready action.".into(),"select-start"),
        ReadyStatus::RunnerMissing => (format!("No compatible {needed} runner is online. Connect the required runner."),"connect-runner"),
        ReadyStatus::RunnerIncompatible => (format!("No compatible {needed} runner is online. Check the required runner, build and protocol."),"connect-runner"),
        ReadyStatus::RunnerAffinity => (format!("The enrolled {needed} runner assigned to this agent's environment is unavailable. Connect or reconfigure that runner."),"connect-assigned-runner"),
        ReadyStatus::RunnerBusy => (format!("The matching {needed} runner is busy. Wait for a free slot."),"wait-for-capacity"),
        ReadyStatus::AgentBusy => ("This agent's work slots are occupied. Wait for a free agent slot.".into(),"wait-for-capacity"),
        ReadyStatus::TicketBusy => ("Another execution on this ticket must finish or be reconciled first.".into(),"wait-for-ticket"),
        ReadyStatus::AuthorizationRequired => (format!("Waiting for owner authorization. Review the {needed} runner's native execution scope."),"review-runtime-authorization"),
        ReadyStatus::RelayUnavailable => ("The host relay is offline. Restore the relay before this action can run.".into(),"restore-relay"),
        ReadyStatus::Queued => ("Queued for the next eligible worker poll.".into(),"wait-for-worker"),
        ReadyStatus::Idle => ("No action is waiting to run for this agent.".into(),"none"),
        ReadyStatus::Running => ("An execution attempt is in progress.".into(),"none"),
        ReadyStatus::AwaitingConversation => ("This conversation already has a claim and no new runnable turn. Continue on the original ticket.".into(),"reply-if-needed"),
        ReadyStatus::Failed => ("The last attempt failed and has not been retried. Review the exact attempt.".into(),"review-attempt"),
        ReadyStatus::TimedOut => ("The last attempt timed out. Review that attempt and retry there when appropriate.".into(),"retry-attempt"),
        ReadyStatus::Uncertain => ("The last attempt's result is unknown. Reconcile its outcome before retrying.".into(),"resolve-uncertainty"),
        ReadyStatus::Cancelled => ("The last attempt was cancelled. Review that attempt before retrying.".into(),"review-attempt"),
        ReadyStatus::RetryReady => ("The last attempt was reconciled. Choose Retry on that attempt to start a new one.".into(),"retry-attempt"),
        ReadyStatus::RetryBlocked => ("The recorded attempt cannot be retried. Review the exact attempt in Run history.".into(),"review-attempt"),
    };
    json!({"status":status,"requiredRunner":name,"message":message,"nextAction":next})
}

#[derive(Clone, Copy)]
struct ReadinessTarget<'a> {
    agent: &'a str,
    action: Option<&'a board::Action>,
}

impl ReadinessTarget<'_> {
    fn view(self, status: ReadyStatus, runner: Option<workers::Harness>) -> Value {
        let mut output = readiness(status, runner);
        let action = self.action;
        if let Some(action) = action {
            output["ticketKey"] = json!(action.ticket_key);
            output["actionId"] = json!(action.id);
            output["actionKind"] = json!(action.kind);
        }
        output["_target"] = json!({
            "agentId":self.agent,
            "ticketKey":action.map(|a|a.ticket_key.as_str()),
            "actionId":action.map(|a|a.id.as_str()),
            "actionKind":action.map(|a|a.kind.as_str()),
            "claimId":action.and_then(|a|a.attempt_id.as_deref()),
            "generation":action.map(|a|a.last_generation),
            "occurrence":action.map(|a|a.start_occurrence.as_str()),
            "sourceMessageId":action.and_then(|a|a.followup_message_id.as_deref()),
        });
        output
    }
}

async fn action_row(
    db: &mut SqliteConnection,
    ticket_key: Option<&str>,
    agent_id: Option<&str>,
) -> SettingsResult<Option<(String, board::Action)>> {
    let found: Option<(String, String)> = sqlx::query_as(
        "SELECT a.actor,a.id FROM start_action_state a
         JOIN tickets t ON t.id=a.ticket_id JOIN agents actor ON actor.id=a.actor
         LEFT JOIN runtime_ticket_blocks block ON block.ticket_key=t.ticket_key
         LEFT JOIN agent_start_modes m ON m.agent_id=a.actor
         WHERE (?1 IS NULL OR t.ticket_key=?1) AND (?2 IS NULL OR a.actor=?2)
         ORDER BY CASE
             WHEN a.runtime_status IN ('starting','running','cancelling') OR a.external_in_progress OR a.external_pickup THEN 0
             WHEN a.runtime_status='uncertain' THEN 1
             WHEN a.startable AND block.ticket_key IS NULL AND (m.mode IS NOT 'manual' OR EXISTS(
                 SELECT 1 FROM manual_starts s WHERE s.action_id=a.id AND s.agent_id=a.actor
                   AND s.mode_revision=m.revision AND s.occurrence=a.start_occurrence AND s.external_source IS NULL)) THEN 2
             WHEN a.startable AND block.ticket_key IS NULL THEN 3
             WHEN block.ticket_key IS NOT NULL THEN 4
             WHEN a.runtime_status IN ('failed','cancelled','resolved') THEN 5
             WHEN a.paused THEN 6 ELSE 7 END,
             a.ready_ms,t.number,t.ticket_key,a.kind,a.id LIMIT 1",
    )
    .bind(ticket_key)
    .bind(agent_id)
    .fetch_optional(&mut *db)
    .await?;
    let Some((actor, id)) = found else {
        return Ok(None);
    };
    let action = sqlx::query_as(
        "SELECT a.*,t.ticket_key FROM start_action_state a JOIN tickets t ON t.id=a.ticket_id WHERE a.id=?",
    ).bind(id).fetch_one(db).await?;
    Ok(Some((actor, action)))
}

pub(crate) async fn readiness_for(
    db: &mut SqliteConnection,
    agent_id: Option<&str>,
    ticket_key: Option<&str>,
) -> SettingsResult<Option<Value>> {
    if (agent_id.is_some() || ticket_key.is_some())
        && let Some((agent, item)) = action_row(db, ticket_key, agent_id).await?
    {
        let mode = get_mode(db, &agent).await?;
        return action_readiness(db, &agent, Some(&item), &mode)
            .await
            .map(Some);
    }
    if let Some(agent) = agent_id {
        let mode = get_mode(db, agent).await?;
        return action_readiness(db, agent, None, &mode).await.map(Some);
    }
    Ok(None)
}

fn separate_relay_status(value: &mut Value, relay_online: bool) {
    if !relay_online && value["status"] == "queued" {
        let runner = match value["requiredRunner"].as_str() {
            Some("Claude Code") => Some(workers::Harness::Claude),
            Some("Codex") => Some(workers::Harness::Codex),
            _ => None,
        };
        let updated = readiness(ReadyStatus::RelayUnavailable, runner);
        value["status"] = updated["status"].clone();
        value["message"] = updated["message"].clone();
        value["nextAction"] = updated["nextAction"].clone();
    }
}

pub(crate) fn finish_readiness(
    value: &mut Value,
    relay_online: bool,
    actor: Option<(&Principal, &Operation, Option<&str>)>,
    observed: &mut std::collections::HashSet<(String, String)>,
) {
    let Some(object) = value.as_object_mut() else {
        return;
    };
    let target = object.remove("_target").unwrap_or_default();
    let worker = object.remove("_worker").unwrap_or_default();
    separate_relay_status(value, relay_online);
    let Some((principal, op, company)) = actor else {
        return;
    };
    let Some(agent) = target["agentId"].as_str() else {
        return;
    };
    if !observed.insert((
        agent.into(),
        target["actionId"].as_str().unwrap_or_default().into(),
    )) {
        return;
    }
    let build = workers::required_build_revision();
    crate::diagnostics::runtime_event!(op,tracing::Level::INFO,event="runtime.readiness",
        ownerId=principal.owner_id(),companyId=company,operationId=%op.id,agentId=agent,
        ticketKey=target["ticketKey"].as_str(),actionId=target["actionId"].as_str(),actionKind=target["actionKind"].as_str(),
        expectedAttemptId=target["claimId"].as_str(),generation=target["generation"].as_i64(),
        actionOccurrence=target["occurrence"].as_str(),sourceMessageId=target["sourceMessageId"].as_str(),
        outcome=value["status"].as_str(),nextAction=value["nextAction"].as_str(),
        requiredRunner=value["requiredRunner"].as_str(),runnerId=worker["id"].as_str(),
        buildRevision=worker["buildRevision"].as_str(),expectedBuildRevision=build.as_deref(),observedRunner=worker["harness"].as_str(),
        leaseUntil=worker["leaseUntil"].as_i64(),runnerCapacity=worker["capacity"].as_i64(),
        occupiedSlots=worker["occupied"].as_i64(),reservedSlots=worker["reserved"].as_i64(),
        quarantinedSlots=worker["quarantined"].as_i64(),
        reason=value["reason"].as_str().or_else(||worker["outcome"].as_str()).or_else(||value["status"].as_str()));
}

fn ticket_readiness(value: &mut Value, g: &mut impl FnMut(&mut Value)) {
    if let Some(agents) = value.get_mut("agents").and_then(Value::as_array_mut) {
        for agent in agents {
            ticket_readiness(agent, g);
        }
    }
    if let Some(ready) = value.get_mut("readiness") {
        g(ready);
    }
    if let Some(ready) = value
        .get_mut("next")
        .and_then(|next| next.get_mut("readiness"))
    {
        g(ready);
    }
    for section in ["queue", "now", "waiting", "manual"] {
        if let Some(items) = value.get_mut(section).and_then(Value::as_array_mut) {
            for item in items {
                if let Some(ready) = item.get_mut("readiness") {
                    g(ready);
                }
            }
        }
    }
}

pub(crate) async fn finalize_ticket(
    value: &mut Value,
    portable: bool,
    pinned: Option<&str>,
    principal: &Principal,
    op: &Operation,
    company: &str,
) {
    let mut queued = false;
    ticket_readiness(value, &mut |ready| queued |= ready["status"] == "queued");
    // Check the private relay at most once, outside a ticket/database transaction. It
    // never makes a missing runner look live on the portable path and grants no authority.
    let relay = portable
        || !queued
        || match crate::adapter::Adapter::configured() {
            Some(adapter) => adapter
                .status()
                .await
                .is_ok_and(|status| status.matches_recovery_key(pinned)),
            None => false,
        };
    let actor =
        matches!(principal, Principal::Owner { .. }).then_some((principal, op, Some(company)));
    let mut seen = std::collections::HashSet::new();
    ticket_readiness(value, &mut |ready| {
        finish_readiness(ready, relay, actor, &mut seen)
    });
}

async fn action_readiness(
    db: &mut SqliteConnection,
    agent: &str,
    action: Option<&board::Action>,
    mode: &ModeState,
) -> SettingsResult<Value> {
    let target = ReadinessTarget { agent, action };
    let state = providers::state(db).await?;
    if state.paused {
        return Ok(target.view(ReadyStatus::Paused, None));
    }
    if action.is_some_and(|a| a.paused) {
        return Ok(target.view(ReadyStatus::WaitingForAnswer, None));
    }
    if let Some(item) = action {
        if item.externally_handled() {
            let mut view = target.view(ReadyStatus::Running, None);
            view["message"] = json!(
                "This action is being handled outside a Hive runner. This claim does not start a native attempt."
            );
            return Ok(view);
        }
        let observed = match (
            item.runtime_status.as_deref(),
            item.runtime_reason.as_deref(),
        ) {
            (Some("starting" | "running" | "cancelling"), _) => Some(ReadyStatus::Running),
            (Some("uncertain"), _) => Some(ReadyStatus::Uncertain),
            (Some("failed" | "cancelled"), Some("timeout")) => Some(ReadyStatus::TimedOut),
            (Some("failed"), _) => Some(ReadyStatus::Failed),
            (Some("cancelled"), _) => Some(ReadyStatus::Cancelled),
            (Some("resolved"), _) => Some(ReadyStatus::RetryReady),
            _ => None,
        };
        if let Some(status) = observed {
            if matches!(
                status,
                ReadyStatus::TimedOut
                    | ReadyStatus::Failed
                    | ReadyStatus::Cancelled
                    | ReadyStatus::RetryReady
            ) {
                let attempt_id = item
                    .runtime_attempt_id
                    .as_deref()
                    .ok_or(providers::Error("corrupt-settings"))?;
                // history and Retry itself use this same exact current attempt rule.
                // Generic provider/runner capacity is not evidence that a retry is available.
                if let Some(denial) = crate::runtime::retry_denial(db, attempt_id).await? {
                    let blocked = match denial {
                        "pending-write" => ReadyStatus::ConfigurationPending,
                        "paused" => ReadyStatus::Paused,
                        "ticket-restricted" => ReadyStatus::RestrictedTicket,
                        _ => ReadyStatus::RetryBlocked,
                    };
                    let mut view = target.view(blocked, None);
                    view["reason"] = json!(denial);
                    return Ok(view);
                }
            }
            return Ok(target.view(status, None));
        }
        if crate::tool_policy::ticket_blocked(db, &item.ticket_key).await? {
            return Ok(target.view(ReadyStatus::RestrictedTicket, None));
        }
        if item.slot.is_some() && !item.startable {
            return Ok(target.view(ReadyStatus::AwaitingConversation, None));
        }
    }
    if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM portable_pending)")
        .fetch_one(&mut *db)
        .await?
    {
        return Ok(target.view(ReadyStatus::ConfigurationPending, None));
    }
    let binding = match providers::binding(db, agent).await {
        Ok(binding) => binding,
        Err(providers::Error("unconfigured")) => {
            return Ok(target.view(ReadyStatus::Unconfigured, None));
        }
        Err(error) => return Err(error),
    };
    let harness = binding.harness;
    if !binding.enabled {
        if let Some(reason) = crate::portable::binding_withdrawal(db, agent).await? {
            let mut view = target.view(ReadyStatus::InvalidBinding, harness);
            view["message"] = json!(reason.message());
            view["reason"] = json!(reason.cause());
            return Ok(view);
        }
        return Ok(target.view(ReadyStatus::Stopped, harness));
    }
    let Some(harness) = harness else {
        return Ok(target.view(ReadyStatus::InvalidBinding, None));
    };
    if let Err(error) = providers::check_binding(db, &binding).await {
        return match error.0 {
            "storage-failed" | "corrupt-settings" => Err(error),
            _ => Ok(target.view(ReadyStatus::InvalidBinding, Some(harness))),
        };
    }
    if let Some(item) = action
        && matches!(item.kind.as_str(), "review" | "clarification")
        && let Some((available, failed, waiting)) = sqlx::query_as::<_, (bool, bool, bool)>(
            "SELECT a.available,u.error IS NOT NULL, u.reply IS NOT NULL
             FROM hosted_root_actions a LEFT JOIN root_turns u ON u.subject=a.id WHERE a.id=?",
        )
        .bind(&item.id)
        .fetch_optional(&mut *db)
        .await?
    {
        let (status, message) = if failed {
            (
                ReadyStatus::Failed,
                "Root could not finish this action. Retry in Root chat.",
            )
        } else if waiting {
            (
                ReadyStatus::WaitingForAnswer,
                "Root is waiting for your answer in chat.",
            )
        } else if !available {
            return Ok(target.view(ReadyStatus::AgentBusy, None));
        } else {
            (ReadyStatus::Queued, "Queued for Root on the Hive server.")
        };
        let mut view = target.view(status, None);
        view["message"] = json!(message);
        view["nextAction"] = json!("none");
        return Ok(view);
    }
    if !crate::registry::environment_ready(db, agent).await? {
        let mut view = target.view(ReadyStatus::InvalidBinding, Some(harness));
        view["message"] = json!(
            "A bound secret is unavailable. Replace or remove it in Agent environment before starting work."
        );
        view["nextAction"] = json!("none");
        return Ok(view);
    }
    if let Some(item) = action
        && mode.mode == Mode::Manual
        && item.startable
        && !selected(db, agent, item, mode).await?
    {
        return Ok(target.view(ReadyStatus::WaitingForStart, Some(harness)));
    }
    let mut demand = (false, false);
    if let Some(item) = action {
        if item.slot.is_none() {
            let (occupied, capacity, ticket_active): (i64, i64, bool) = sqlx::query_as(
                "SELECT (SELECT count(*) FROM ticket_actions WHERE actor=?1 AND slot IS NOT NULL),
                        (SELECT coalesce(scale,1) FROM agents WHERE id=?1),
                        EXISTS(SELECT 1 FROM runtime_attempts WHERE ticket_key=?2
                            AND status IN ('starting','running','cancelling','uncertain'))",
            )
            .bind(agent)
            .bind(&item.ticket_key)
            .fetch_one(&mut *db)
            .await?;
            if ticket_active {
                return Ok(target.view(ReadyStatus::TicketBusy, Some(harness)));
            }
            if occupied >= capacity {
                return Ok(target.view(ReadyStatus::AgentBusy, Some(harness)));
            }
        }
        let snapshot = crate::tool_policy::snapshot(db, agent, &item.ticket_key).await?;
        demand = (snapshot.workspace(), snapshot.shell());
    }
    let (available, specimen) =
        workers::capability_report(db, Some(agent), harness, demand.0, demand.1).await?;
    let cause = available.label();
    let status = match available {
        workers::Availability::Missing => ReadyStatus::RunnerMissing,
        workers::Availability::Incompatible => ReadyStatus::RunnerIncompatible,
        workers::Availability::Affinity => ReadyStatus::RunnerAffinity,
        workers::Availability::Busy => ReadyStatus::RunnerBusy,
        workers::Availability::Unauthorized => ReadyStatus::AuthorizationRequired,
        workers::Availability::Available(_) if action.is_none() => ReadyStatus::Idle,
        workers::Availability::Available(_) => ReadyStatus::Queued,
    };
    let mut output = target.view(status, Some(harness));
    if let Some(w) = specimen {
        output["_worker"] = json!({"id":w.id,"harness":w.harness.map(workers::Harness::label),"buildRevision":w.build_revision,
            "leaseUntil":w.lease_until,"capacity":w.capacity,"occupied":w.occupied,"reserved":w.reserved,"quarantined":w.quarantined,"outcome":cause});
    }
    Ok(output)
}

impl Context<'_> {
    pub(super) async fn admit_external_root_turn(&mut self, key: &str) -> Result<()> {
        if self.owner() || self.scope.is_some() {
            return Ok(());
        }
        let row = self.find(key).await?;
        let actor = self.actor().to_owned();
        if !row.active()
            || row.assignee_id != actor
            || !row.root_owner_work(self.org, self.principal.owner_id())
        {
            // A different action or actor must pass its own existing per-command checks.
            return Ok(());
        }
        let mode = get_mode(self.db, &actor).await.map_err(ticket_error)?;
        if mode.mode != Mode::Manual {
            return Ok(());
        }
        let item = sqlx::query_as::<_, board::Action>(
            "SELECT a.*,?1 as ticket_key FROM start_action_state a
             WHERE a.id=?2 AND a.kind='assignment' AND a.actor=?3 AND a.attempt_id=?4",
        )
        .bind(&row.ticket_key)
        .bind(&row.id)
        .bind(&actor)
        .bind(&row.attempt_id)
        .fetch_optional(&mut *self.db)
        .await?
        .ok_or(Error::Conflict("stale-start"))?;
        if item.root_reply_message_id.is_none() && item.runtime_status.is_none() {
            // The earlier exact selection was already consumed by an external claim.
            return Ok(());
        }
        if crate::tool_policy::ticket_blocked(self.db, &item.ticket_key)
            .await
            .map_err(ticket_error)?
        {
            return Err(Error::Denied("ticket-restricted"));
        }
        if item.external_in_progress {
            return Ok(());
        }
        let source = item
            .followup_message_id
            .as_deref()
            .filter(|_| item.root_followup && item.startable)
            .ok_or(Error::Conflict("manual-start-required"))?;
        // Spend the owner's selection once, together with the supported write and its
        // receipt. Other legitimate writes on the same ongoing external turn are not
        // a new Start. A new ordinary reply, mode/revocation or changed claim rotates
        // or clears this row, and recovery deletes it. A native pickup requires NULL.
        let granted=sqlx::query("UPDATE manual_starts SET external_source=?
            WHERE action_id=? AND agent_id=? AND occurrence=? AND mode_revision=? AND external_source IS NULL")
            .bind(source).bind(&item.id).bind(&actor).bind(&item.start_occurrence).bind(mode.revision)
            .execute(&mut *self.db).await?.rows_affected();
        if granted != 1 {
            return Err(Error::Conflict("manual-start-required"));
        }
        self.f.action.clone_from(&item.id);
        self.f.source = source.to_owned();
        self.f.stage = "external-manual-turn";
        Ok(())
    }
    pub(super) async fn select_start(&mut self, input: &Select) -> Result<(String, Value)> {
        if !self.owner() {
            return Err(Error::Forbidden);
        }
        let row = self.find(&input.ticket_key).await?;
        let mode = get_mode(self.db, &input.agent_id)
            .await
            .map_err(ticket_error)?;
        if mode.mode != Mode::Manual || mode.revision != input.expected_mode_revision {
            return Err(Error::Conflict("stale-start-mode"));
        }
        if crate::tool_policy::ticket_blocked(self.db, &row.ticket_key)
            .await
            .map_err(ticket_error)?
        {
            return Err(Error::Denied("ticket-restricted"));
        }
        let queued = self.queue(&input.agent_id).await?;
        let item = queued
            .iter()
            .find(|a| {
                a.id == input.action_id
                    && a.ticket_id == row.id
                    && a.kind == input.action_kind.label()
            })
            .ok_or(Error::Conflict("stale-start"))?;
        if !item.startable
            || item.start_occurrence != input.occurrence
            || item.attempt_id != input.expected_claim_id
            || item.last_generation != input.expected_generation
        {
            return Err(Error::Conflict("stale-start"));
        }
        let inserted = sqlx::query(
            "INSERT INTO manual_starts(action_id,agent_id,mode_revision,occurrence,operation_id)
              VALUES(?,?,?,?,?) ON CONFLICT(action_id) DO NOTHING",
        )
        .bind(&item.id)
        .bind(&input.agent_id)
        .bind(mode.revision)
        .bind(&item.start_occurrence)
        .bind(input.operation_id.to_string())
        .execute(&mut *self.db)
        .await?
        .rows_affected();
        if inserted != 1 {
            return Err(Error::Conflict("already-selected"));
        }
        self.f.expected = input.expected_mode_revision;
        self.f.observed = mode.revision;
        self.f.action.clone_from(&item.id);
        self.f.stage = "manual-selection";
        crate::diagnostics::runtime_event!(self.op,tracing::Level::INFO,event="ticket.pickup",
            ownerId=self.principal.owner_id(),companyId=%self.org.company_id.0,
            operationId=%input.operation_id,agentId=%input.agent_id,ticketKey=%row.ticket_key,
            actionId=%item.id,actionKind=%item.kind,actionOccurrence=%item.start_occurrence,
            startMode="manual",expectedRevision=input.expected_mode_revision,observedRevision=mode.revision,
            expectedAttemptId= item.attempt_id.as_deref(),generation=item.last_generation,
            outcome="selected",reason="waiting-for-claim");
        Ok((
            row.ticket_key,
            json!({"operationId":input.operation_id,"actionId":item.id,"occurrence":item.start_occurrence,"selected":true}),
        ))
    }

    pub(super) async fn start_work_info(&mut self, actor: &str) -> Result<Value> {
        if actor == self.principal.owner_id() {
            return Ok(json!({}));
        }
        let mode = get_mode(self.db, actor).await.map_err(ticket_error)?;
        let ready = readiness_for(self.db, Some(actor), None)
            .await
            .map_err(ticket_error)?;
        Ok(json!({"startMode":mode.mode,"startModeRevision":mode.revision,"readiness":ready}))
    }

    pub(super) async fn start_work_item(
        &mut self,
        actor: &str,
        item: &board::Action,
        data: &mut Value,
    ) -> Result<(Option<Value>, bool)> {
        if actor == self.principal.owner_id() {
            return Ok((None, true));
        }
        let mode = get_mode(self.db, actor).await.map_err(ticket_error)?;
        let ready = action_readiness(self.db, actor, Some(item), &mode)
            .await
            .map_err(ticket_error)?;
        data["readiness"] = ready;
        if mode.mode != Mode::Manual || !item.startable {
            return Ok((None, mode.mode != Mode::Manual));
        }
        let armed = selected(self.db, actor, item, &mode).await?;
        let manual = self.owner().then(|| {
            let mut entry = data.clone();
            let selectable = !matches!(
                data["readiness"]["status"].as_str(),
                Some("restricted-ticket" | "paused" | "waiting-for-answer")
            );
            entry["start"] = json!({
                "occurrence":item.start_occurrence, "selected":armed,
                "expectedClaimId":item.attempt_id, "expectedGeneration":item.last_generation,
                "expectedModeRevision":mode.revision,
                "selectable":selectable,"waitingForStart":!armed&&selectable,
            });
            entry
        });
        Ok((manual, armed))
    }
}
