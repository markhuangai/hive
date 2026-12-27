use crate::{
    api::Principal,
    diagnostics::{Event, Operation, TicketFields},
    organization::{self, AgentId, BoardId, valid_id},
};
use organization::{Agent, AgentKind, Board, Organization};
use rmcp::schemars;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;
mod clarifications;
pub use clarifications::ClarificationClaim;
pub use clarifications::Clarify;
pub use clarifications::Direction;
pub use clarifications::OwnerClarificationAnswer;
mod linked_attempt;
pub(crate) mod start;
pub use start::Select as TicketStart;
pub(crate) mod reviews;
pub use reviews::ReviewDecide;
pub use reviews::ReviewStart;
pub use reviews::Submit;
mod questions;
pub use questions::Dispatch;
pub use questions::Question;
mod board;
pub(crate) mod commissioned;
mod projection;
pub(crate) mod scheduler;
pub use board::{Children, Handoff};

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub struct EvidenceCursor {
    revision_id: String,
    offset: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Command {
    #[serde(skip)]
    Teams,
    #[serde(rename = "ticket_dispatch")]
    Dispatch(Dispatch),
    #[serde(rename = "ticket_question")]
    Question(Question),
    #[serde(rename = "ticket_review_decide")]
    ReviewDecide(ReviewDecide),
    #[serde(rename = "ticket_review_start")]
    ReviewStart(ReviewStart),
    #[serde(rename = "ticket_progress")]
    Progress(Progress),
    #[serde(rename = "ticket_submit")]
    Submit(Submit),
    #[serde(rename = "ticket_direction")]
    Direction(Direction),
    #[serde(rename = "ticket_clarification_answer")]
    OwnerClarificationAnswer(OwnerClarificationAnswer),
    #[serde(rename = "ticket_start")]
    Start(TicketStart),
    #[serde(rename = "ticket_clarification_claim")]
    ClarificationClaim(ClarificationClaim),
    #[serde(rename = "ticket_clarify")]
    Clarify(Clarify),
    #[serde(rename = "ticket_list")]
    List {},
    #[serde(rename = "ticket_board")]
    Board { board_id: BoardId },
    #[serde(rename = "ticket_work")]
    Work { agent_id: String },
    #[serde(rename = "ticket_delegate")]
    Delegate(Handoff),
    #[serde(rename = "ticket_child")]
    Child(Handoff),
    #[serde(rename = "ticket_children")]
    Children(Children),
    #[serde(rename = "ticket_read")]
    Read {
        ticket_key: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        history_page: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        evidence_cursor: Option<EvidenceCursor>,
    },
    #[serde(rename = "ticket_create")]
    Create { operation_id: Uuid, body: String },
    #[serde(rename = "ticket_claim")]
    Claim {
        operation_id: Uuid,
        ticket_key: Option<String>,
    },
    #[serde(rename = "ticket_message_append")]
    MessageAppend {
        operation_id: Uuid,
        ticket_key: String,
        body: String,
    },
}

// ECMAScript trim includes the byte order mark and excludes NEXT LINE.
fn message_text(value: &str) -> &str {
    value.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

fn normalize_text(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, field) in map {
                if matches!(
                    key.as_str(),
                    "title"
                        | "outcome"
                        | "criteria"
                        | "context"
                        | "question"
                        | "questionPrompt"
                        | "result"
                        | "feedback"
                        | "label"
                        | "url"
                        | "body"
                        | "decision"
                ) && let Value::String(text) = field
                {
                    *text = message_text(text).into();
                } else {
                    normalize_text(field)
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(normalize_text),
        _ => {}
    }
}
impl Command {
    fn event(&self) -> &'static str {
        match self {
            Self::Teams => "organization.status",
            Self::Board { .. } => "ticket.board",
            Self::Work { .. } => "ticket.work",
            Self::Delegate(_) => "ticket.delegate",
            Self::Child(_) => "ticket.child",
            Self::Children(_) => "ticket.children",
            Self::Clarify(_) => "ticket.clarify",
            Self::ClarificationClaim(_) => "ticket.clarification_claim",
            Self::Direction(_) => "ticket.direction",
            Self::OwnerClarificationAnswer(_) => "ticket.clarification_answer",
            Self::Start(_) => "ticket.start",
            Self::Progress(_) => "ticket.progress",
            Self::Submit(_) => "ticket.submit",
            Self::ReviewStart(_) => "ticket.review_start",
            Self::ReviewDecide(_) => "ticket.review_decide",
            Self::Question(_) => "ticket.question",
            Self::Dispatch(_) => "ticket.dispatch",
            Self::List {} => "ticket.list",
            Self::Read { .. } => "ticket.read",
            Self::Create { .. } => "ticket.create",
            Self::Claim { .. } => "ticket.claim",
            Self::MessageAppend { .. } => "ticket.message.append",
        }
    }
    pub fn operation(&self) -> Option<Uuid> {
        match self {
            Self::Clarify(i) => Some(i.operation_id),
            Self::ClarificationClaim(i) => Some(i.operation_id),
            Self::Direction(i) => Some(i.operation_id),
            Self::OwnerClarificationAnswer(i) => Some(i.operation_id),
            Self::Start(i) => Some(i.operation_id),
            Self::Progress(i) => Some(i.operation_id),
            Self::Submit(i) => Some(i.operation_id),
            Self::ReviewStart(i) => Some(i.operation_id),
            Self::ReviewDecide(i) => Some(i.operation_id),
            Self::Question(i) => Some(i.operation_id),
            Self::Dispatch(i) => Some(i.operation_id),
            Self::Children(i) => Some(i.operation_id),
            Self::Delegate(i) | Self::Child(i) => Some(i.operation_id),
            Self::Create { operation_id, .. }
            | Self::Claim { operation_id, .. }
            | Self::MessageAppend { operation_id, .. } => Some(*operation_id),
            _ => None,
        }
    }
    fn key(&self) -> Option<&str> {
        match self {
            Self::Clarify(i) => Some(&i.ticket_key),
            Self::ClarificationClaim(i) => Some(&i.ticket_key),
            Self::Direction(i) => Some(&i.ticket_key),
            Self::OwnerClarificationAnswer(i) => Some(&i.ticket_key),
            Self::Start(i) => Some(&i.ticket_key),
            Self::Progress(i) => Some(&i.ticket_key),
            Self::Submit(i) => Some(&i.ticket_key),
            Self::ReviewStart(i) => Some(&i.ticket_key),
            Self::ReviewDecide(i) => Some(&i.ticket_key),
            Self::Question(i) => Some(&i.ticket_key),
            Self::Dispatch(i) => Some(&i.ticket_key),
            Self::Children(i) => Some(&i.ticket_key),
            Self::Delegate(i) | Self::Child(i) => Some(&i.ticket_key),
            Self::Read { ticket_key, .. } | Self::MessageAppend { ticket_key, .. } => {
                Some(ticket_key)
            }
            Self::Claim { ticket_key, .. } => ticket_key.as_deref(),
            _ => None,
        }
    }
    fn body(&self) -> Option<&str> {
        match self {
            Self::Create { body, .. } | Self::MessageAppend { body, .. } => {
                Some(message_text(body))
            }
            _ => None,
        }
    }
}

#[derive(Debug)]
pub enum Error {
    Denied(&'static str),
    Forbidden,
    Invalid(&'static str),
    Conflict(&'static str),
    Missing,
    Corrupt,
    Storage(sqlx::Error),
}

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Denied(reason) => reason,
            Self::Forbidden => "ticket-access-denied",
            Self::Invalid(reason) | Self::Conflict(reason) => reason,
            Self::Missing => "ticket-not-found",
            Self::Corrupt => "invalid-stored-ticket",
            Self::Storage(_) => "storage-failed",
        }
    }
}
impl From<sqlx::Error> for Error {
    fn from(e: sqlx::Error) -> Self {
        Self::Storage(e)
    }
}

type Result<T> = std::result::Result<T, Error>;

fn now_ms() -> i64 {
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

fn utc(ms: i64) -> Result<String> {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .map_err(|_| Error::Corrupt)?
        .format(&Rfc3339)
        .map_err(|_| Error::Corrupt)
}

#[derive(Serialize, Clone, PartialEq, Eq, sqlx::Type)]
#[sqlx(transparent)]
#[serde(transparent)]
struct TicketId(String);

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum Actor {
    Owner,
    Agent { agent_id: AgentId },
}
pub struct Response {
    pub data: Value,
    pub outcome: &'static str,
}

pub async fn execute(
    pool: &SqlitePool,
    principal: &Principal,
    op: &Operation,
    cmd: Command,
) -> Result<Response> {
    execute_scoped(pool, principal, op, cmd, None).await
}

pub async fn execute_scoped(
    pool: &SqlitePool,
    principal: &Principal,
    op: &Operation,
    cmd: Command,
    scope: Option<&crate::runtime::Scope>,
) -> Result<Response> {
    let name = cmd.event();
    let mut f = TicketFields {
        stage: "authorize",
        ..Default::default()
    };
    op.ticket_event(
        principal,
        Event {
            name,
            outcome: "started",
        },
        "received",
        &f,
    );
    let result = async {
        let mut tx = if cmd.operation().is_some() {
            pool.begin_with("BEGIN IMMEDIATE").await?
        } else {
            pool.begin().await?
        };
        if cmd.operation().is_some()
            && sqlx::query_scalar::<_, bool>("SELECT paused FROM hive_runtime")
                .fetch_one(&mut *tx)
                .await?
        {
            return Err(Error::Conflict("paused"));
        }
        let snapshot = organization::read_from(&mut tx, principal.owner_id())
            .await
            .map_err(|e| match e {
                organization::Error::Storage(e) => Error::Storage(e),
                _ => Error::Corrupt,
            })?
            .ok_or(Error::Conflict("workspace-not-set-up"))?;
        f.company.clone_from(&snapshot.organization.company_id.0);
        if let Some(key) = cmd
            .key()
            .filter(|key| canonical_key(&snapshot.organization, key))
        {
            f.requested = key.to_owned();
        }
        if let Some(scope) = scope {
            if cmd.key() != Some(scope.ticket_key.as_str()) || !scope.permits(&op.route) {
                return Err(Error::Forbidden);
            }
            scope.check(&mut tx).await.map_err(|e| Error::Denied(e.0))?;
        }
        let mut ctx = Context {
            scope,
            reserved_action: None,
            db: &mut tx,
            org: &snapshot.organization,
            principal,
            op,
            f: &mut f,
        };
        let mut response = ctx.run(&cmd).await?;
        let portable = crate::portable::active(&mut tx).await?;
        if let Some(scope) = scope
            && portable
            && matches!(cmd, Command::Read { .. } | Command::Progress(_))
        {
            // Count admitted requests, including a stream still settling its usage.
            // Keep this snapshot outside the stored progress and replay receipt.
            let sent = sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM runtime_events WHERE attempt_id=? AND kind='provider.send'",
            )
            .bind(&scope.id)
            .fetch_one(&mut *tx)
            .await?;
            response.data["remainingTurns"] =
                json!((scope.request_config().0.max_turns - sent).max(0));
        }
        if let Some(scope) = scope
            && cmd.operation().is_some()
        {
            if response.outcome == "replayed" && matches!(cmd, Command::Progress(_)) {
                response.data["attemptFinished"] = json!(false);
                return Ok(response);
            }
            if response.outcome != "committed" {
                return Err(Error::Conflict("operation-id-conflict"));
            }
            response.data["attemptFinished"] = json!(scope.record(&mut tx, op).await?);
        }
        let pinned: Option<String> = if portable {
            None
        } else {
            sqlx::query_scalar("SELECT recovery_key_id FROM hive_runtime")
                .fetch_one(&mut *tx)
                .await?
        };
        f.stage = "commit";
        tx.commit().await?;
        start::finalize_ticket(
            &mut response.data,
            portable,
            pinned.as_deref(),
            principal,
            op,
            &f.company,
        )
        .await;
        if let Some(scope) = scope
            && cmd.operation().is_some()
        {
            scope.committed(op);
        }
        Ok(response)
    }
    .await;
    let (outcome, reason) = match &result {
        Ok(response) => (response.outcome, response.outcome.to_owned()),
        Err(Error::Storage(error)) => (
            "failed",
            error
                .as_database_error()
                .and_then(|e| e.code())
                .and_then(|s| s.parse::<u32>().ok())
                .map_or_else(|| "storage-failed".into(), |code| format!("sqlite-{code}")),
        ),
        Err(error @ Error::Corrupt) => ("failed", error.code().into()),
        Err(error) => ("rejected", error.code().into()),
    };
    op.ticket_event(principal, Event { name, outcome }, &reason, &f);
    result
}

fn canonical_key(org: &Organization, key: &str) -> bool {
    key.split_once('-').is_some_and(|(prefix, num)| {
        org.boards.iter().any(|b| b.prefix == prefix)
            && num
                .parse::<i64>()
                .is_ok_and(|number| number > 0 && number.to_string() == num)
    })
}

fn id(prefix: &str) -> String {
    format!("{prefix}-{}", Uuid::new_v4())
}
fn parse(value: &str) -> Result<Value> {
    serde_json::from_str(value).map_err(|_| Error::Corrupt)
}
fn text(value: &str, empty: &'static str) -> Result<String> {
    let v = message_text(value);
    if v.is_empty() {
        return Err(Error::Invalid(empty));
    }
    if v.contains('\0') || v.len() > 8192 {
        return Err(Error::Invalid("invalid-message"));
    }
    Ok(v.into())
}

struct Context<'a> {
    scope: Option<&'a crate::runtime::Scope>,
    reserved_action: Option<&'a str>,
    db: &'a mut SqliteConnection,
    org: &'a Organization,
    principal: &'a Principal,
    op: &'a Operation,
    f: &'a mut TicketFields,
}
#[derive(sqlx::FromRow)]
struct Receipt {
    action: String,
    requested_key: Option<String>,
    ticket_key: String,
    intent: Option<String>,
    result: String,
    body: Option<String>,
}

impl Context<'_> {
    fn actor(&self) -> &str {
        organization::fields(self.principal).principal_id
    }
    fn owner(&self) -> bool {
        matches!(self.principal, Principal::Owner { .. })
    }
    fn root(&self) -> bool {
        self.actor() == self.org.root_agent_id.0
    }
    fn agent(&self, agent: &str) -> Result<&Agent> {
        self.org
            .agents
            .iter()
            .find(|a| a.id.0 == agent)
            .ok_or(Error::Invalid("invalid-agent"))
    }
    fn board(&self, agent: &Agent) -> Result<&Board> {
        let manager = match agent.kind {
            AgentKind::Sme => agent.manager_id.as_ref().ok_or(Error::Corrupt)?,
            AgentKind::Manager => &agent.id,
        };
        self.org
            .boards
            .iter()
            .find(|b| b.owner_agent_id == *manager)
            .ok_or(Error::Corrupt)
    }
    fn identity(&self, actor: &str) -> Result<Actor> {
        if actor == self.principal.owner_id() {
            Ok(Actor::Owner)
        } else {
            Ok(Actor::Agent {
                agent_id: self.agent(actor)?.id.clone(),
            })
        }
    }
    fn selected(&self, event: &'static str, reason: &str) {
        self.op.ticket_event(
            self.principal,
            Event {
                name: event,
                outcome: "selected",
            },
            reason,
            self.f,
        );
    }
    async fn run(&mut self, cmd: &Command) -> Result<Response> {
        self.f.company.clone_from(&self.org.company_id.0);
        self.f.board.clone_from(&self.org.board_id.0);
        if self.owner() && matches!(cmd, Command::Claim { .. })
            || !self.owner()
                && (matches!(cmd, Command::Create { .. })
                    || matches!(
                        cmd,
                        Command::Start(_) | Command::OwnerClarificationAnswer(_)
                    )
                    || (!self.root()
                        && matches!(cmd, Command::List {} | Command::MessageAppend { .. })))
        {
            return Err(Error::Forbidden);
        }
        self.f.stage = "validate";
        if let Some(key) = cmd.key() {
            if !canonical_key(self.org, key) {
                return Err(Error::Missing);
            }
            self.f.requested = key.into();
        }
        if let Some(body) = cmd.body() {
            text(body, "message-empty")?;
        }
        self.f.stage = "read";
        let data = match cmd {
            Command::Teams => self.teams().await?,
            Command::List {} => self.list(None).await?,
            Command::Board { board_id } => self.list(Some(board_id)).await?,
            Command::Work { agent_id } => self.work(agent_id).await?,
            Command::Read {
                ticket_key,
                history_page,
                evidence_cursor,
            } => {
                let row = self.find(ticket_key).await?;
                let mut detail = self.detail(&row).await?;
                if let Some(cursor) = evidence_cursor {
                    if history_page.is_some() {
                        return Err(Error::Invalid("invalid-input"));
                    }
                    return Ok(Response {
                        data: self.child_evidence(&detail, cursor).await?,
                        outcome: "completed",
                    });
                }
                // A scoped handoff can refresh the ticket but cannot call directory.
                detail["orgRevision"] = json!(self.org.org_revision);
                if let Some(page) = history_page.or(self.scope.map(|_| 0)) {
                    projection::history(&mut detail, page);
                }
                let messages = detail["messages"].as_array().ok_or(Error::Corrupt)?;
                self.f.parts = messages.len();
                for (i, m) in messages.iter().enumerate() {
                    self.f.part = i + 1;
                    self.f.message = m["id"].as_str().ok_or(Error::Corrupt)?.into();
                    self.f.position = m["sequence"].as_i64().ok_or(Error::Corrupt)?;
                    self.selected("ticket.read", "message-order");
                }
                detail
            }
            _ => return self.write(cmd).await,
        };
        Ok(Response {
            data,
            outcome: "completed",
        })
    }

    async fn write(&mut self, cmd: &Command) -> Result<Response> {
        let principal = organization::fields(self.principal);
        if let Command::Progress(input) = cmd {
            let row = self.find(&input.ticket_key).await?;
            if row.kind != "work"
                || !row.active()
                || row.assignee_id != self.actor()
                || row.attempt_id.as_ref() != Some(&input.expected_attempt_id)
            {
                return Err(Error::Conflict("active-assignment-required"));
            }
        }
        self.validate_clarification_command(cmd).await?;
        self.f.stage = "receipt-read";
        let previous = sqlx::query_as::<_, Receipt>(
            "SELECT r.action,r.requested_key,t.ticket_key,r.intent,r.result,m.body FROM
             ticket_receipts r JOIN tickets t ON t.id=r.ticket_id LEFT JOIN
             ticket_messages m ON m.id=r.message_id AND m.ticket_id=t.id WHERE
             r.owner_id=? AND r.principal_kind=? AND r.principal_id=? AND r.operation_id=?",
        )
        .bind(self.principal.owner_id())
        .bind(principal.principal_kind)
        .bind(principal.principal_id)
        .bind(&self.op.id)
        .fetch_optional(&mut *self.db)
        .await?;
        let intent = if let Some(body) = cmd.body() {
            body.into()
        } else {
            let mut value = serde_json::to_value(cmd).map_err(|_| Error::Corrupt)?;
            if matches!(cmd, Command::Progress(_)) {
                value["runtimeAttempt"] = json!(self.scope.map(|s| &s.id));
            }
            normalize_text(&mut value);
            value.to_string()
        };
        let (row, extra, outcome) = if let Some(prev) = previous {
            if prev.action != cmd.event()
                || prev.requested_key.as_deref() != cmd.key()
                || match prev.intent {
                    Some(v) => v != intent,
                    None => prev.body.as_deref() != cmd.body(),
                }
            {
                self.f.stage = if prev.action != cmd.event() {
                    "action-mismatch"
                } else if prev.requested_key.as_deref() != cmd.key() {
                    "target-mismatch"
                } else {
                    "body-mismatch"
                };
                return Err(Error::Conflict("operation-id-conflict"));
            }
            let row = self.find(&prev.ticket_key).await?;
            self.f.before = row.status.label();
            (row, parse(&prev.result)?, "replayed")
        } else {
            // Preserve exact, already-authorized replays. All new state-advancing
            // writes on a retained ordinary Root turn share the same Manual gate.
            if matches!(
                cmd,
                Command::MessageAppend { .. }
                    | Command::Progress(_)
                    | Command::Submit(_)
                    | Command::Delegate(_)
                    | Command::Child(_)
                    | Command::Children(_)
                    | Command::Clarify(_)
                    | Command::Question(_)
            ) && let Some(key) = cmd.key()
            {
                self.admit_external_root_turn(key).await?;
            }
            let (key, extra) = self.mutate(cmd).await?;
            let action_attempt = std::mem::take(&mut self.f.attempt);
            let row = self.find(&key).await?;
            if !action_attempt.is_empty() {
                self.f.attempt = action_attempt;
            }
            self.f.stage = "receipt-insert";
            sqlx::query(
                "INSERT INTO ticket_receipts(owner_id,principal_kind,principal_id,operation_id,
             action,requested_key,ticket_id,message_id,intent,result) VALUES(?,?,?,?,?,?,?,
             ?,?,?)",
            )
            .bind(self.principal.owner_id())
            .bind(principal.principal_kind)
            .bind(principal.principal_id)
            .bind(&self.op.id)
            .bind(cmd.event())
            .bind(cmd.key())
            .bind(&row.id)
            .bind(extra["messageId"].as_str())
            .bind(intent)
            .bind(extra.to_string())
            .execute(&mut *self.db)
            .await?;
            (row, extra, "committed")
        };
        self.f.stage = "result";
        let mut data = self.detail(&row).await?;
        if outcome == "replayed" {
            if let Some(d) = extra["deliveryId"].as_str() {
                self.f.delivery = d.into();
                self.f.origin = row.parent_id.as_ref().ok_or(Error::Corrupt)?.0.clone();
            }
            if let Some(r) = extra["revisionId"].as_str() {
                self.f.revision = r.into();
            }
            if let Some(c) = extra["clarificationId"].as_str() {
                self.f.clarification = c.into();
            }
        }
        if let Some(msg) = extra["messageId"].as_str() {
            self.f.message = msg.into();
            self.f.position = data["messages"]
                .as_array()
                .ok_or(Error::Corrupt)?
                .iter()
                .find(|m| m["id"] == msg)
                .and_then(|m| m["sequence"].as_i64())
                .ok_or(Error::Corrupt)?;
        }
        if let Some(attempt) = extra["executionAttemptId"].as_str() {
            self.f.attempt = attempt.into();
        }
        self.selected(
            cmd.event(),
            if outcome == "replayed" {
                "receipt-match"
            } else {
                "write-accepted"
            },
        );
        for (k, v) in extra.as_object().ok_or(Error::Corrupt)? {
            data[k] = v.clone();
        }
        data["outcome"] = json!(outcome);
        Ok(Response { data, outcome })
    }

    async fn mutate(&mut self, cmd: &Command) -> Result<(String, Value)> {
        let ms = now_ms();
        match cmd {
            Command::Create { body, .. } => {
                // A pre-upgrade browser can still retry a send whose ticket
                // and receipt were retired. Never allocate a replacement.
                if sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT 1 FROM retired_root_numbers WHERE operation_id=?)",
                )
                .bind(&self.op.id)
                .fetch_one(&mut *self.db)
                .await?
                {
                    return Err(Error::Conflict("operation-id-conflict"));
                }
                self.f.before = "absent";
                let board::Opened { key, message, .. } = self
                    .open(
                        board::NewTicket {
                            assignee: &self.org.root_agent_id.0,
                            requester: self.principal.owner_id(),
                            body: message_text(body),
                            brief: None,
                            parent: None,
                            question: None,
                        },
                        ms,
                    )
                    .await?;
                Ok((key, json!({"messageId":message})))
            }
            Command::MessageAppend {
                ticket_key, body, ..
            } => {
                let row = self.find(ticket_key).await?;
                self.f.before = row.status.label();
                if row.status == projection::Status::Done {
                    return Err(Error::Conflict("ticket-closed"));
                }
                if !row.thread(self.org) {
                    return Err(Error::Forbidden);
                }
                if self.reply_locked(&row).await? {
                    return Err(Error::Conflict("ticket-work-active"));
                }
                if !self.owner() && (!row.active() || row.assignee_id != self.actor()) {
                    return Err(Error::Conflict("ticket-not-in-progress"));
                }
                let message = self
                    .message(&row.id, self.actor().to_owned(), message_text(body), ms)
                    .await?;
                if self.owner() {
                    self.owner_answer(&row, &message, ms).await?
                }
                Ok((row.ticket_key, json!({"messageId":message})))
            }
            Command::Claim { ticket_key, .. } => self.claim(ticket_key.as_deref(), ms).await,
            Command::Clarify(i) => self.clarify(i, ms).await,
            Command::ClarificationClaim(i) => self.clarification_claim(i, ms).await,
            Command::Direction(i) => self.direction(i, ms).await,
            Command::OwnerClarificationAnswer(i) => self.owner_clarification_answer(i, ms).await,
            Command::Start(i) => self.select_start(i).await,
            Command::Progress(i) => self.progress(i, ms).await,
            Command::Submit(i) => self.submit(i, ms).await,
            Command::ReviewStart(i) => self.review_start(i, ms).await,
            Command::ReviewDecide(i) => self.review_decide(i, ms).await,
            Command::Question(i) => self.question(i, ms).await,
            Command::Dispatch(i) => self.dispatch(i, ms).await,
            Command::Children(input) => self.children(input, ms).await,
            Command::Delegate(input) | Command::Child(input) => {
                self.handoff(input, matches!(cmd, Command::Child(_)), ms)
                    .await
            }
            _ => unreachable!("reads handled before writes"),
        }
    }

    async fn message(
        &mut self,
        ticket: &TicketId,
        actor: String,
        body: &str,
        ms: i64,
    ) -> Result<String> {
        let message = id("msg");
        let owner = actor == self.principal.owner_id();
        self.f.stage = "message-insert";
        sqlx::query(
            "INSERT INTO ticket_messages(id,ticket_id,position,owner_id,agent_id,body,
             sent_ms,operation_id) VALUES(?,?,(SELECT coalesce(max(position),0)+1 FROM
             ticket_messages WHERE ticket_id=?),?,?,?,?,?)",
        )
        .bind(&message)
        .bind(ticket)
        .bind(ticket)
        .bind(owner.then_some(&actor))
        .bind((!owner).then_some(&actor))
        .bind(body)
        .bind(ms)
        .bind(&self.op.id)
        .execute(&mut *self.db)
        .await?;
        Ok(message)
    }
    async fn activity(
        &mut self,
        ticket: &TicketId,
        activity: &str,
        ms: i64,
        detail: Value,
    ) -> Result<()> {
        self.f.stage = "activity";
        sqlx::query(
            "INSERT INTO ticket_activity(id,ticket_id,position,actor,at_ms,operation_id,
             detail) VALUES(?,?,(SELECT coalesce(max(position),0)+1 FROM ticket_activity
             WHERE ticket_id=?),?,?,?,?)",
        )
        .bind(activity)
        .bind(ticket)
        .bind(ticket)
        .bind(self.actor().to_owned())
        .bind(ms)
        .bind(&self.op.id)
        .bind(detail.to_string())
        .execute(&mut *self.db)
        .await?;
        sqlx::query("UPDATE tickets SET updated_ms=? WHERE id=?")
            .bind(ms)
            .bind(ticket)
            .execute(&mut *self.db)
            .await?;
        Ok(())
    }
}

pub(crate) async fn reporting_changed(
    db: &mut SqliteConnection,
    org: &Organization,
    principal: &Principal,
    op: &Operation,
    agent: &AgentId,
) -> Result<()> {
    let mut f = TicketFields {
        company: org.company_id.0.clone(),
        ..Default::default()
    };
    let mut ctx = Context {
        scope: None,
        reserved_action: None,
        db,
        org,
        principal,
        op,
        f: &mut f,
    };
    let board = ctx.board(ctx.agent(&agent.0)?)?.id.0.clone();
    let manager = ctx.manager(&agent.0)?;
    let ms = now_ms();
    sqlx::query(
        "UPDATE tickets SET board_id=?,updated_ms=? WHERE assignee_id=? AND
             board_id<>? AND status<>'done'",
    )
    .bind(&board)
    .bind(ms)
    .bind(&agent.0)
    .bind(&board)
    .execute(&mut *ctx.db)
    .await?;
    let reviews: Vec<(String, String, String, i64, bool)> = sqlx::query_as(
        "SELECT a.ticket_id,a.id,a.actor,r.number,a.paused FROM ticket_actions a JOIN
             tickets t ON a.ticket_id=t.id JOIN revisions r ON a.id=r.id WHERE
             t.assignee_id=? AND a.kind='review' AND a.actor<>? AND NOT EXISTS (SELECT 1 FROM root_commissions c WHERE c.ticket_id=t.id)",
    )
    .bind(&agent.0)
    .bind(&manager)
    .fetch_all(&mut *ctx.db)
    .await?;
    for (ticket, revision, previous, n, paused) in reviews {
        sqlx::query(
            "UPDATE ticket_actions SET actor=?,attempt_id=NULL,claimed_ms=NULL,slot=NULL
             WHERE id=?",
        )
        .bind(&manager)
        .bind(&revision)
        .execute(&mut *ctx.db)
        .await?;
        ctx.activity(
            &TicketId(ticket.clone()),
            &id("activity"),
            ms,
            json!({
                "kind": "ticket-review-rerouted",
                "revisionId": revision,
                "revisionNumber": n,
                "previousReviewer": ctx.identity(&previous)?,
                "newReviewer": ctx.identity(&manager)?,
                "paused": paused
            }),
        )
        .await?;
        ctx.f.ticket = ticket;
        ctx.f.revision = revision;
        ctx.f.reviewer = manager.clone();
        ctx.selected("organization.edit", "review-rerouted");
    }
    ctx.reconcile_escalations(agent, &manager, ms).await?;
    ctx.reconcile_dispatch(ms).await?;
    Ok(())
}

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Progress {
    #[schemars(with = "String")]
    operation_id: Uuid,
    ticket_key: String,
    expected_attempt_id: String,
    completed: String,
    next: String,
    #[serde(default)]
    #[schemars(with = "Vec<String>")]
    attachment_ids: Vec<Uuid>,
}

impl Context<'_> {
    async fn confirmed_files(&mut self, key: &str, ids: &[Uuid]) -> Result<()> {
        if ids.len() > 32 || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
        {
            return Err(Error::Invalid("invalid-attachments"));
        }
        for id in ids {
            if !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM ticket_attachments WHERE ticket_key=? AND id=?)",
            )
            .bind(key)
            .bind(id.to_string())
            .fetch_one(&mut *self.db)
            .await?
            {
                return Err(Error::Conflict("attachment-unconfirmed"));
            }
        }
        Ok(())
    }

    async fn progress(&mut self, i: &Progress, ms: i64) -> Result<(String, Value)> {
        self.confirmed_files(&i.ticket_key, &i.attachment_ids)
            .await?;
        let data = json!({"completed":text(&i.completed,"missing-progress")?,"next":text(&i.next,"missing-next-step")?,
            "attachmentIds":i.attachment_ids,"agentId":self.actor(),"operationId":i.operation_id,"at":utc(ms)?});
        sqlx::query("INSERT INTO work_progress(ticket_id,agent_id,operation_id,data)
            SELECT id,?,?,? FROM tickets WHERE ticket_key=?
            ON CONFLICT(ticket_id) DO UPDATE SET agent_id=excluded.agent_id,operation_id=excluded.operation_id,data=excluded.data")
            .bind(self.actor().to_owned()).bind(i.operation_id.to_string()).bind(data.to_string()).bind(&i.ticket_key)
            .execute(&mut *self.db).await?;
        Ok((i.ticket_key.clone(), json!({"progress":data})))
    }
}
