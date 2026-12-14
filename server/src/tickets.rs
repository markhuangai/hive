use crate::{
    api::Principal,
    diagnostics::{Event, Operation, TicketFields},
    organization::{self, AgentId, BoardId, CompanyId, valid_id},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Command {
    #[serde(rename = "ticket_list")]
    List {},
    #[serde(rename = "ticket_read")]
    Read { ticket_key: String },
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

impl Command {
    fn event(&self) -> &'static str {
        match self {
            Self::List {} => "ticket.list",
            Self::Read { .. } => "ticket.read",
            Self::Create { .. } => "ticket.create",
            Self::Claim { .. } => "ticket.claim",
            Self::MessageAppend { .. } => "ticket.message.append",
        }
    }
    pub fn operation(&self) -> Option<Uuid> {
        match self {
            Self::Create { operation_id, .. }
            | Self::Claim { operation_id, .. }
            | Self::MessageAppend { operation_id, .. } => Some(*operation_id),
            _ => None,
        }
    }
    fn key(&self) -> Option<&str> {
        match self {
            Self::Read { ticket_key } | Self::MessageAppend { ticket_key, .. } => Some(ticket_key),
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

#[derive(Serialize, Clone, sqlx::Type)]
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
#[derive(Serialize)]
#[serde(
    tag = "status",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
enum State {
    Todo,
    InProgress {
        claimed_at: String,
        claimed_by_agent_id: AgentId,
        execution_attempt_id: String,
    },
}

struct Root {
    company: CompanyId,
    board: BoardId,
    agent: AgentId,
    owner: String,
    prefix: String,
}

#[derive(sqlx::FromRow)]
struct Row {
    id: TicketId,
    ticket_key: String,
    number: i64,
    requester_id: String,
    assignee_id: String,
    ready_ms: i64,
    creation_id: String,
    attempt_id: Option<String>,
    claimed_ms: Option<i64>,
    claim_operation: Option<String>,
    opening_id: String,
    opening_body: String,
    opening_operation: String,
    opening_owner: String,
    message_count: i64,
    latest_ms: i64,
    latest_agent: Option<String>,
    latest_owner: Option<String>,
}

impl Row {
    fn status(&self) -> &'static str {
        if self.attempt_id.is_some() {
            "in-progress"
        } else {
            "todo"
        }
    }

    fn summary(&self, root: &Root) -> Result<Value> {
        if !valid_id(&self.id.0, "ticket-")
            || !valid_id(&self.creation_id, "activity-")
            || !valid_id(&self.opening_id, "msg-")
            || message_text(&self.opening_body).is_empty()
            || self.ticket_key != format!("{}-{}", root.prefix, self.number)
            || self.requester_id != root.owner
            || self.opening_owner != root.owner
            || self.assignee_id != root.agent.0
            || Uuid::parse_str(&self.opening_operation).is_err()
            || self.message_count < 1
        {
            return Err(Error::Corrupt);
        }
        let state = match (&self.attempt_id, self.claimed_ms, &self.claim_operation) {
            (None, None, None) => State::Todo,
            (Some(id), Some(at), Some(op))
                if valid_id(id, "activity-") && Uuid::parse_str(op).is_ok() =>
            {
                State::InProgress {
                    claimed_at: utc(at)?,
                    claimed_by_agent_id: root.agent.clone(),
                    execution_attempt_id: id.clone(),
                }
            }
            _ => return Err(Error::Corrupt),
        };
        let next = match (&self.latest_owner, &self.latest_agent) {
            (Some(id), None) if *id == root.owner => Actor::Agent {
                agent_id: root.agent.clone(),
            },
            (None, Some(id)) if *id == root.agent.0 && self.attempt_id.is_some() => Actor::Owner,
            _ => return Err(Error::Corrupt),
        };
        let created = utc(self.ready_ms)?;
        Ok(
            json!({"id":self.id,"key":self.ticket_key,"number":self.number,
            "boardId":root.board,"companyId":root.company,"kind":"work","state":state,
            "requester":Actor::Owner,"assigneeAgentId":root.agent,"nextActor":next,
            "openingMessageId":self.opening_id,"openingMessage":self.opening_body,
            "messageCount":self.message_count,"activityCount":if self.attempt_id.is_some(){2}else{1},
            "originalReadyAt":created,"createdAt":created,"updatedAt":utc(self.latest_ms.max(self.claimed_ms.unwrap_or(self.ready_ms)))?}),
        )
    }

    async fn detail(&self, db: &mut SqliteConnection, root: &Root) -> Result<Value> {
        let ticket = self.summary(root)?;
        let mut activities = vec![
            json!({"id":self.creation_id,"ticketId":self.id,"sequence":1,
          "at":utc(self.ready_ms)?,"operationId":self.opening_operation,"kind":"ticket-created","actor":Actor::Owner,"toStatus":"todo"}),
        ];
        if let Some(ms) = self.claimed_ms {
            activities.push(json!({"id":self.attempt_id,"ticketId":self.id,"sequence":2,
              "at":utc(ms)?,"operationId":self.claim_operation,"kind":"ticket-claimed",
              "actor":Actor::Agent{agent_id:root.agent.clone()},"fromStatus":"todo","toStatus":"in-progress"}));
        }
        let rows=sqlx::query_as::<_,Message>("SELECT id,position,owner_id,agent_id,body,sent_ms,operation_id FROM ticket_messages WHERE ticket_id=? ORDER BY position")
            .bind(&self.id).fetch_all(db).await?;
        let mut messages = Vec::with_capacity(rows.len());
        for m in rows {
            if m.position != messages.len() as i64 + 1
                || !valid_id(&m.id, "msg-")
                || Uuid::parse_str(&m.operation_id).is_err()
                || message_text(&m.body).is_empty()
            {
                return Err(Error::Corrupt);
            }
            let actor = match (m.owner_id, m.agent_id) {
                (Some(id), None) if id == root.owner => Actor::Owner,
                (None, Some(id)) if id == root.agent.0 && self.claimed_ms.is_some() => {
                    Actor::Agent {
                        agent_id: root.agent.clone(),
                    }
                }
                _ => return Err(Error::Corrupt),
            };
            messages.push(
                json!({"id":m.id,"sequence":m.position,"ticketId":self.id,"actor":actor,
                "operationId":m.operation_id,"body":m.body,"createdAt":utc(m.sent_ms)?}),
            );
        }
        Ok(json!({"ticket":ticket,"activities":activities,"messages":messages}))
    }
}

#[derive(sqlx::FromRow)]
struct Message {
    id: String,
    position: i64,
    owner_id: Option<String>,
    agent_id: Option<String>,
    body: String,
    sent_ms: i64,
    operation_id: String,
}

async fn rows(db: &mut SqliteConnection, root: &Root, key: Option<&str>) -> Result<Vec<Row>> {
    Ok(sqlx::query_as(
        "SELECT t.*, first.id AS opening_id, first.body AS opening_body,
        first.operation_id AS opening_operation, first.owner_id AS opening_owner,
        last.position AS message_count, last.sent_ms AS latest_ms,
        last.agent_id AS latest_agent, last.owner_id AS latest_owner
        FROM tickets t LEFT JOIN ticket_messages first ON first.ticket_id=t.id AND first.position=1
        LEFT JOIN ticket_messages last ON last.ticket_id=t.id AND last.position=(
            SELECT MAX(position) FROM ticket_messages WHERE ticket_id=t.id)
        WHERE t.company_id=? AND t.board_id=? AND (? IS NULL OR t.ticket_key=?) ORDER BY t.number",
    )
    .bind(&root.company.0)
    .bind(&root.board.0)
    .bind(key)
    .bind(key)
    .fetch_all(db)
    .await?)
}

async fn find(db: &mut SqliteConnection, root: &Root, key: &str) -> Result<Row> {
    let row = rows(db, root, Some(key))
        .await?
        .pop()
        .ok_or(Error::Missing)?;
    row.summary(root)?;
    Ok(row)
}

fn observe(f: &mut TicketFields, row: &Row) {
    f.ticket.clone_from(&row.id.0);
    f.key.clone_from(&row.ticket_key);
    f.attempt = row.attempt_id.clone().unwrap_or_default();
    f.after = row.status();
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
        let snapshot = organization::read_from(&mut tx, principal.owner_id())
            .await
            .map_err(|e| match e {
                organization::Error::Storage(e) => Error::Storage(e),
                _ => Error::Corrupt,
            })?
            .ok_or(Error::Conflict("workspace-not-set-up"))?;
        let org = snapshot.organization;
        let board = org
            .boards
            .iter()
            .find(|b| b.id == org.board_id)
            .ok_or(Error::Corrupt)?;
        let root = Root {
            company: org.company_id,
            board: org.board_id,
            agent: org.root_agent_id,
            owner: principal.owner_id().into(),
            prefix: board.prefix.clone(),
        };
        f.company.clone_from(&root.company.0);
        f.board.clone_from(&root.board.0);
        match principal {
            Principal::Owner { .. } if matches!(cmd, Command::Claim { .. }) => {
                return Err(Error::Forbidden);
            }
            Principal::Agent { agent_id, .. }
                if *agent_id != root.agent.0 || matches!(cmd, Command::Create { .. }) =>
            {
                return Err(Error::Forbidden);
            }
            _ => {}
        }
        f.stage = "validate";
        if let Some(key) = cmd.key() {
            let n = key
                .strip_prefix(&root.prefix)
                .and_then(|s| s.strip_prefix('-'))
                .and_then(|v| v.parse::<i64>().ok());
            if !n.is_some_and(|v| v > 0 && key == format!("{}-{v}", root.prefix)) {
                return Err(Error::Missing);
            }
            f.requested = key.into();
        }
        if let Some(body) = cmd.body() {
            if body.is_empty() {
                return Err(Error::Invalid("message-empty"));
            }
            if body.contains('\0') || body.len() > 8192 {
                return Err(Error::Invalid("invalid-message"));
            }
        }
        f.stage = "read";
        let response = match &cmd {
            Command::List {} => {
                let list = rows(&mut tx, &root, None).await?;
                f.parts = list.len();
                let mut tickets = Vec::with_capacity(list.len());
                for row in list {
                    tickets.push(row.summary(&root)?);
                    observe(&mut f, &row);
                    f.part += 1;
                    op.ticket_event(
                        principal,
                        Event {
                            name,
                            outcome: "selected",
                        },
                        "issued-order",
                        &f,
                    );
                }
                Response {
                    data: json!({"tickets":tickets}),
                    outcome: "completed",
                }
            }
            Command::Read { ticket_key } => {
                let row = find(&mut tx, &root, ticket_key).await?;
                observe(&mut f, &row);
                let data = row.detail(&mut tx, &root).await?;
                f.parts = row.message_count as usize;
                for message in data["messages"].as_array().ok_or(Error::Corrupt)? {
                    f.part += 1;
                    f.message = message["id"].as_str().ok_or(Error::Corrupt)?.into();
                    f.position = f.part as i64;
                    op.ticket_event(
                        principal,
                        Event {
                            name,
                            outcome: "selected",
                        },
                        "message-order",
                        &f,
                    );
                }
                Response {
                    data,
                    outcome: "completed",
                }
            }
            _ => write(&mut tx, &root, principal, op, &cmd, &mut f).await?,
        };
        f.stage = "commit";
        tx.commit().await?;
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

#[derive(sqlx::FromRow)]
struct Receipt {
    action: String,
    requested_key: Option<String>,
    ticket_key: String,
    message_id: Option<String>,
    position: Option<i64>,
    body: Option<String>,
}

async fn write(
    db: &mut SqliteConnection,
    root: &Root,
    principal: &Principal,
    op: &Operation,
    cmd: &Command,
    f: &mut TicketFields,
) -> Result<Response> {
    let actor = organization::fields(principal);
    f.stage = "receipt-read";
    let receipt = sqlx::query_as::<_, Receipt>(
        "SELECT r.action,r.requested_key,t.ticket_key,r.message_id,m.position,m.body
         FROM ticket_receipts r JOIN tickets t ON t.id=r.ticket_id
         LEFT JOIN ticket_messages m ON m.id=r.message_id AND m.ticket_id=t.id
         WHERE r.owner_id=? AND r.principal_kind=? AND r.principal_id=? AND r.operation_id=?",
    )
    .bind(&root.owner)
    .bind(actor.principal_kind)
    .bind(actor.principal_id)
    .bind(&op.id)
    .fetch_optional(&mut *db)
    .await?;
    let (row, outcome) = if let Some(previous) = receipt {
        let row = find(db, root, &previous.ticket_key).await?;
        observe(f, &row);
        f.before = row.status();
        if previous
            .message_id
            .as_deref()
            .is_some_and(|id| !valid_id(id, "msg-"))
        {
            return Err(Error::Corrupt);
        }
        f.message = previous.message_id.unwrap_or_default();
        f.position = previous.position.unwrap_or_default();
        if previous.action != cmd.event()
            || previous.requested_key.as_deref() != cmd.key()
            || previous.body.as_deref() != cmd.body()
        {
            f.stage = if previous.action != cmd.event() {
                "action-mismatch"
            } else if previous.requested_key.as_deref() != cmd.key() {
                "target-mismatch"
            } else {
                "body-mismatch"
            };
            return Err(Error::Conflict("operation-id-conflict"));
        }
        (row, "replayed")
    } else {
        let ms = now_ms();
        let key = match cmd {
            Command::Create { .. } => {
                f.stage = "allocate";
                let number:i64=sqlx::query_scalar("INSERT INTO ticket_counters(board_id,last_number) VALUES(?,1)
                    ON CONFLICT(board_id) DO UPDATE SET last_number=last_number+1 RETURNING last_number")
                    .bind(&root.board.0).fetch_one(&mut *db).await?;
                f.key = format!("{}-{number}", root.prefix);
                f.ticket = format!("ticket-{}", Uuid::new_v4());
                f.before = "absent";
                f.stage = "ticket-insert";
                sqlx::query("INSERT INTO tickets(id,ticket_key,number,company_id,board_id,requester_id,assignee_id,ready_ms,creation_id) VALUES(?,?,?,?,?,?,?,?,?)")
                    .bind(&f.ticket).bind(&f.key).bind(number).bind(&root.company.0).bind(&root.board.0)
                    .bind(&root.owner).bind(&root.agent.0).bind(ms).bind(format!("activity-{}",Uuid::new_v4())).execute(&mut *db).await?;
                f.key.clone()
            }
            Command::Claim { ticket_key, .. } => {
                claim(db, root, op, ms, ticket_key.as_deref(), f).await?
            }
            Command::MessageAppend { ticket_key, .. } => {
                f.stage = "message-authorize";
                let row = find(db, root, ticket_key).await?;
                row.summary(root)?;
                observe(f, &row);
                f.before = row.status();
                f.position = row.message_count;
                if matches!(principal, Principal::Agent { .. }) && row.attempt_id.is_none() {
                    return Err(Error::Conflict("ticket-not-in-progress"));
                }
                row.ticket_key
            }
            _ => unreachable!("reads are handled before ticket writes"),
        };
        if let Some(body) = cmd.body() {
            f.stage = "message-insert";
            f.message = format!("msg-{}", Uuid::new_v4());
            f.position += 1;
            let (owner, agent) = match principal {
                Principal::Owner { owner_id } => (Some(owner_id), None),
                Principal::Agent { agent_id, .. } => (None, Some(agent_id)),
            };
            sqlx::query("INSERT INTO ticket_messages(id,ticket_id,position,owner_id,agent_id,body,sent_ms,operation_id) VALUES(?,?,?,?,?,?,?,?)")
                .bind(&f.message).bind(&f.ticket).bind(f.position).bind(owner).bind(agent).bind(body).bind(ms).bind(&op.id).execute(&mut *db).await?;
        }
        f.stage = "receipt-insert";
        sqlx::query("INSERT INTO ticket_receipts(owner_id,principal_kind,principal_id,operation_id,action,requested_key,ticket_id,message_id) VALUES(?,?,?,?,?,?,?,?)")
            .bind(&root.owner).bind(actor.principal_kind).bind(actor.principal_id).bind(&op.id).bind(cmd.event())
            .bind(cmd.key()).bind(&f.ticket).bind(cmd.body().map(|_|&f.message)).execute(&mut *db).await?;
        (find(db, root, &key).await?, "committed")
    };
    f.stage = "result";
    observe(f, &row);
    let mut data = row.detail(db, root).await?;
    data["outcome"] = json!(outcome);
    if !f.message.is_empty() {
        data["messageId"] = json!(f.message);
    }
    Ok(Response { data, outcome })
}

async fn claim(
    db: &mut SqliteConnection,
    root: &Root,
    op: &Operation,
    ms: i64,
    target: Option<&str>,
    f: &mut TicketFields,
) -> Result<String> {
    f.stage = "capacity";
    let active:Option<(String,String,String)>=sqlx::query_as(
        "SELECT id,ticket_key,attempt_id FROM tickets WHERE assignee_id=? AND attempt_id IS NOT NULL")
        .bind(&root.agent.0).fetch_optional(&mut *db).await?;
    if let Some((id, key, attempt)) = active {
        if !valid_id(&attempt, "activity-") || !valid_id(&id, "ticket-") {
            return Err(Error::Corrupt);
        }
        f.active = id;
        f.attempt = attempt;
        f.before = "in-progress";
        f.after = "in-progress";
        return Err(Error::Conflict(if target == Some(&key) {
            "ticket-already-claimed"
        } else {
            "active-slot-occupied"
        }));
    }
    f.stage = "ready-order";
    let key: String = sqlx::query_scalar(
        "SELECT ticket_key FROM tickets WHERE assignee_id=? AND board_id=? AND attempt_id IS NULL
        ORDER BY ready_ms,number,ticket_key,id LIMIT 1",
    )
    .bind(&root.agent.0)
    .bind(&root.board.0)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(Error::Conflict("no-eligible-ticket"))?;
    let row = find(db, root, &key).await?;
    observe(f, &row);
    f.eligible = row.id.0;
    f.before = "todo";
    if target.is_some_and(|target| target != key) {
        return Err(Error::Conflict("not-oldest-eligible-ticket"));
    }
    f.stage = "claim";
    f.attempt = format!("activity-{}", Uuid::new_v4());
    sqlx::query("UPDATE tickets SET attempt_id=?,claim_operation=?,claimed_ms=? WHERE id=? AND attempt_id IS NULL")
        .bind(&f.attempt).bind(&op.id).bind(ms).bind(&f.ticket).execute(db).await?;
    Ok(key)
}
