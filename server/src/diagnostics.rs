pub(crate) mod provider;
use std::{
    cell::RefCell,
    future::Future,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};
use tower_sessions::{
    session::{Id, Record},
    session_store,
};
use tower_sessions_sqlx_store::SqliteStore;
use uuid::Uuid;

tokio::task_local! {
    static SESSION_FAILURE: RefCell<Option<String>>;
}

pub async fn session_response<T>(response: impl Future<Output = T>) -> (T, Option<String>) {
    SESSION_FAILURE
        .scope(RefCell::new(None), async {
            let response = response.await;
            let cause = SESSION_FAILURE.with(|failure| failure.take());
            (response, cause)
        })
        .await
}

#[derive(Clone, Debug)]
pub struct SessionStore(pub SqliteStore);

fn session_result<T>(
    operation: &str,
    result: session_store::Result<T>,
) -> session_store::Result<T> {
    if let Err(error) = &result {
        let cause = match error {
            session_store::Error::Encode(_) => "encode".into(),
            session_store::Error::Decode(_) => "decode".into(),
            session_store::Error::Backend(message) => {
                // The pinned SQLx store erases typed errors; retain only its numeric SQLite code.
                message
                    .strip_prefix("error returned from database: (code: ")
                    .and_then(|message| message.split_once(')'))
                    .and_then(|(code, _)| code.parse::<u32>().ok())
                    .map_or_else(|| "backend".into(), |code| format!("sqlite-{code}"))
            }
        };
        SESSION_FAILURE.with(|failure| {
            failure
                .borrow_mut()
                .get_or_insert_with(|| format!("session-{operation}-{cause}"));
        });
    }
    result
}

#[async_trait::async_trait]
impl tower_sessions::SessionStore for SessionStore {
    async fn create(&self, record: &mut Record) -> session_store::Result<()> {
        session_result("create", self.0.create(record).await)
    }

    async fn save(&self, record: &Record) -> session_store::Result<()> {
        session_result("save", self.0.save(record).await)
    }

    async fn load(&self, id: &Id) -> session_store::Result<Option<Record>> {
        session_result("load", self.0.load(id).await)
    }

    async fn delete(&self, id: &Id) -> session_store::Result<()> {
        session_result("delete", self.0.delete(id).await)
    }
}

pub(crate) static SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub struct Event<'a> {
    pub name: &'a str,
    pub outcome: &'a str,
}

pub struct OrganizationFields<'a> {
    pub principal_kind: &'a str,
    pub principal_id: &'a str,
    pub company_id: &'a str,
    pub agent_id: &'a str,
    pub board_id: &'a str,
    pub prefix: &'a str,
    pub previous_manager_id: &'a str,
    pub resulting_manager_id: &'a str,
    pub credential_id: &'a str,
    pub expected_revision: i64,
    pub observed_revision: i64,
    pub resulting_revision: i64,
    pub previous_scale: i64,
    pub resulting_scale: i64,
    pub path_part: &'a str,
    pub decision_part: usize,
    pub decision_parts: usize,
}

impl Default for OrganizationFields<'_> {
    fn default() -> Self {
        Self {
            principal_kind: "",
            principal_id: "",
            company_id: "",
            agent_id: "",
            board_id: "",
            prefix: "",
            previous_manager_id: "",
            resulting_manager_id: "",
            credential_id: "",
            expected_revision: -1,
            observed_revision: -1,
            resulting_revision: -1,
            previous_scale: -1,
            resulting_scale: -1,
            path_part: "",
            decision_part: 0,
            decision_parts: 0,
        }
    }
}

#[derive(Clone)]
pub struct Operation {
    pub id: String,
    pub request_id: String,
    pub parent_id: Option<String>,
    pub session_present: bool,
    pub instance_id: Arc<str>,
    pub transport: &'static str,
    pub route: String,
    pub started: Instant,
}

impl Operation {
    pub fn new(
        instance_id: Arc<str>,
        id: Option<&str>,
        transport: &'static str,
        route: &str,
    ) -> Self {
        Self {
            id: id
                .and_then(|v| Uuid::parse_str(v).ok())
                .unwrap_or_else(Uuid::new_v4)
                .to_string(),
            request_id: Uuid::new_v4().to_string(),
            parent_id: None,
            session_present: false,
            instance_id,
            transport,
            route: route.into(),
            started: Instant::now(),
        }
    }

    pub fn emit(
        &self,
        level: tracing::Level,
        event: Event<'_>,
        reason: &str,
        owner: Option<&str>,
        status: u16,
        committed: bool,
    ) {
        let Event {
            name: event,
            outcome,
        } = event;
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
        macro_rules! log {
            ($level:expr) => { tracing::event!(target: "hive", $level,
                event, outcome, reason, operationId = %self.id, requestId = %self.request_id,
                instanceId = %self.instance_id, sessionPresent = self.session_present, parentOperationId = self.parent_id.as_deref().unwrap_or(""), sequence, elapsedMs = self.started.elapsed().as_millis() as u64,
                transport = self.transport, routeFamily = %self.route, ownerId = owner.unwrap_or(""),
                status, committed, attempt = 1, appVersion = env!("CARGO_PKG_VERSION"),
                schemaVersion = crate::db::SCHEMA_VERSION, uiBuild = env!("HIVE_UI_BUILD")) }
        }
        match level {
            tracing::Level::ERROR => log!(tracing::Level::ERROR),
            tracing::Level::WARN => log!(tracing::Level::WARN),
            tracing::Level::DEBUG => log!(tracing::Level::DEBUG),
            tracing::Level::TRACE => log!(tracing::Level::TRACE),
            _ => log!(tracing::Level::INFO),
        }
    }

    pub fn session_renewal(
        &self,
        owner: &str,
        reason: &str,
        previous: Option<time::OffsetDateTime>,
        resulting: Option<time::OffsetDateTime>,
        matched: u64,
        committed: bool,
    ) {
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
        let previous_expiry = previous.map_or(-1, |value| value.unix_timestamp());
        let resulting_expiry = resulting.map_or(-1, |value| value.unix_timestamp());
        macro_rules! log {
            ($level:expr) => { tracing::event!(target: "hive", $level,
                event = "session.renewal", outcome = if committed { "completed" } else { "rejected" },
                reason, operationId = %self.id, requestId = %self.request_id,
                instanceId = %self.instance_id, parentOperationId = self.parent_id.as_deref().unwrap_or(""),
                sessionPresent = self.session_present, sequence,
                elapsedMs = self.started.elapsed().as_millis() as u64, transport = self.transport,
                routeFamily = %self.route, ownerId = owner, status = 0, committed, attempt = 1,
                inactivitySeconds = crate::INACTIVITY.whole_seconds(), previousExpiryUnix = previous_expiry,
                resultingExpiryUnix = resulting_expiry, rowsMatched = matched,
                appVersion = env!("CARGO_PKG_VERSION"), schemaVersion = crate::db::SCHEMA_VERSION,
                uiBuild = env!("HIVE_UI_BUILD")) }
        }
        if committed {
            log!(tracing::Level::INFO);
        } else {
            log!(tracing::Level::WARN);
        }
    }

    pub fn organization_event(
        &self,
        level: tracing::Level,
        event: Event<'_>,
        reason: &str,
        owner: &str,
        committed: bool,
        fields: &OrganizationFields<'_>,
    ) {
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
        macro_rules! log {
            ($level:expr) => { tracing::event!(target: "hive", $level,
                event = event.name, outcome = event.outcome, reason,
                operationId = %self.id, requestId = %self.request_id,
                parentOperationId = self.parent_id.as_deref().unwrap_or(""),
                instanceId = %self.instance_id, sessionPresent = self.session_present, sequence,
                elapsedMs = self.started.elapsed().as_millis() as u64, transport = self.transport,
                routeFamily = %self.route, ownerId = owner, status = 0, committed, attempt = 1,
                appVersion = env!("CARGO_PKG_VERSION"), schemaVersion = crate::db::SCHEMA_VERSION,
                uiBuild = env!("HIVE_UI_BUILD"), principalKind = fields.principal_kind,
                principalId = fields.principal_id, companyId = fields.company_id, agentId = fields.agent_id,
                boardId = fields.board_id, prefix = fields.prefix, credentialId = fields.credential_id,
                previousManagerId = fields.previous_manager_id, resultingManagerId = fields.resulting_manager_id,
                expectedRevision = fields.expected_revision, observedRevision = fields.observed_revision,
                resultingRevision = fields.resulting_revision, previousScale = fields.previous_scale,
                resultingScale = fields.resulting_scale, pathPart = fields.path_part,
                decisionPart = fields.decision_part, decisionParts = fields.decision_parts) }
        }
        match level {
            tracing::Level::ERROR => log!(tracing::Level::ERROR),
            tracing::Level::WARN => log!(tracing::Level::WARN),
            _ => log!(tracing::Level::INFO),
        }
    }
}

static LOG_LEVEL: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
pub fn effective_level() -> &'static str {
    LOG_LEVEL.get().copied().unwrap_or("INFO")
}

pub fn initialize(
    configured: Option<&str>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let level = configured
        .map(str::to_owned)
        .or_else(|| std::env::var("HIVE_LOG").ok())
        .unwrap_or_else(|| "info".into());
    let parsed = level.parse::<tracing::Level>()?;
    LOG_LEVEL.get_or_init(|| parsed.as_str());
    let filter = tracing_subscriber::filter::Targets::new().with_target("hive", parsed);
    tracing_subscriber::fmt()
        .json()
        .flatten_event(true)
        .with_max_level(parsed)
        .with_writer(std::io::stderr)
        .finish()
        .with(filter)
        .try_init()?;
    Ok(())
}

use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[derive(Default)]
pub struct TicketFields {
    pub action: String,
    pub candidate: String,
    pub recipient: String,
    pub expected_attempt: String,
    pub expected_activity: i64,
    pub expected_messages: i64,
    pub messages: i64,
    pub activities: i64,
    pub delivery: String,
    pub evidence: usize,
    pub has_result: bool,
    pub revision: String,
    pub reviewer: String,
    pub before_count: i64,
    pub after_count: i64,
    pub blocker: String,
    pub clarification: String,
    pub respondent: String,
    pub source: String,
    pub origin: String,
    pub assignee: String,
    pub capacity: i64,
    pub occupied: i64,
    pub slot: i64,
    pub ready_ms: i64,
    pub expected: i64,
    pub observed: i64,
    pub company: String,
    pub board: String,
    pub stage: &'static str,
    pub ticket: String,
    pub key: String,
    pub requested: String,
    pub eligible: String,
    pub active: String,
    pub attempt: String,
    pub message: String,
    pub position: i64,
    pub before: &'static str,
    pub after: &'static str,
    pub part: usize,
    pub parts: usize,
}

impl Operation {
    pub fn ticket_event(
        &self,
        principal: &crate::api::Principal,
        event: Event<'_>,
        reason: &str,
        f: &TicketFields,
    ) {
        let actor = crate::organization::fields(principal);
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
        macro_rules! log {
            ($level:expr) => { tracing::event!(target:"hive",$level,
                event=event.name,outcome=event.outcome,reason,stage=f.stage,
                operationId=%self.id,requestId=%self.request_id,
                parentOperationId=self.parent_id.as_deref().unwrap_or(""),
                instanceId=%self.instance_id, sequence,elapsedMs=self.started.elapsed().as_millis() as u64,
                transport=self.transport,routeFamily=%self.route,appVersion=env!("CARGO_PKG_VERSION"),
                schemaVersion=crate::db::SCHEMA_VERSION,uiBuild=env!("HIVE_UI_BUILD"),
                ownerId=principal.owner_id(),principalKind=actor.principal_kind,principalId=actor.principal_id,
                companyId=%f.company,boardId=%f.board,ticketId=%f.ticket,ticketKey=%f.key,
                requestedKey=%f.requested,eligibleTicketId=%f.eligible,activeTicketId=%f.active,
                attempt=1,executionAttemptId=%f.attempt,targetCapacity=f.capacity,activeCount=f.occupied,slot=f.slot,readyMs=f.ready_ms,originTicketId=%f.origin,assigneeId=%f.assignee,expectedRevision=f.expected,observedRevision=f.observed,messageId=%f.message,messageSequence=f.position,
                candidateId=%f.candidate,actionId=%f.action,recipientId=%f.recipient,expectedAttemptId=%f.expected_attempt,
expectedActivityCount=f.expected_activity,expectedMessageCount=f.expected_messages,activityCount=f.activities,messageCount=f.messages,
effectiveLevel=effective_level(),deliveryId=%f.delivery,evidenceCount=f.evidence,resultPresent=f.has_result,revisionId=%f.revision,reviewerId=%f.reviewer,beforeCount=f.before_count,afterCount=f.after_count,blockerId=%f.blocker,clarificationId=%f.clarification,respondentId=%f.respondent,sourceMessageId=%f.source,beforeState=f.before,afterState=f.after,decisionPart=f.part,decisionParts=f.parts,
                committed=event.outcome=="committed",replayed=event.outcome=="replayed") }
        }
        match event.outcome {
            "failed" => log!(tracing::Level::ERROR),
            "replayed" | "rejected" => log!(tracing::Level::WARN),
            _ => log!(tracing::Level::INFO),
        }
    }
}

macro_rules! runtime_event {
    ($operation:expr,$level:expr,$($fields:tt)*) => {{
        let operation=&$operation;
        tracing::event!(target:"hive",$level,
            instanceId=%operation.instance_id,requestId=%operation.request_id,
            sequence=crate::diagnostics::SEQUENCE.fetch_add(1,std::sync::atomic::Ordering::Relaxed)+1,
            elapsedMs=operation.started.elapsed().as_millis() as u64,
            appVersion=env!("CARGO_PKG_VERSION"),schemaVersion=crate::db::SCHEMA_VERSION,
            uiBuild=env!("HIVE_UI_BUILD"),transport=operation.transport,
            $($fields)*);
    }};
}
pub(crate) use runtime_event;
