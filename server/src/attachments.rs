use crate::{
    api::{AppState, Principal},
    db,
    diagnostics::{Operation, runtime_event},
    providers::Error,
    runtime::Scope,
};
use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, State},
    http::StatusCode,
    routing::post,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool};
use uuid::Uuid;

const FILE_LIMIT: usize = 8 * 1024 * 1024;
type Result<T> = std::result::Result<T, Error>;

pub async fn tools(db: &mut SqliteConnection, key: &str, kind: &str) -> Result<Vec<&'static str>> {
    let mut tools = vec![];
    if matches!(kind, "assignment" | "review")
        && sqlx::query_scalar::<_, bool>("SELECT kind='work' FROM tickets WHERE ticket_key=?")
            .bind(key)
            .fetch_one(db)
            .await?
    {
        tools.extend(["attachment_list", "attachment_read"]);
        if kind == "assignment" {
            tools.push("attachment_publish");
        }
        tools.push("attachment_copy");
    }
    Ok(tools)
}

pub fn safe_name(name: &str) -> bool {
    (1..=120).contains(&name.len())
        && !name.starts_with('.')
        && !name.ends_with([' ', '.'])
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" _.-".contains(&b))
}

#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct File {
    id: String,
    name: String,
    size: i64,
    digest: String,
    uploader: String,
    claim_id: String,
}

pub struct Download {
    pub name: String,
    pub bytes: Vec<u8>,
}

async fn access(
    db: &mut SqliteConnection,
    key: &str,
    principal: &Principal,
    scope: Option<&Scope>,
    op: &Operation,
) -> Result<()> {
    if scope.is_some_and(|s| s.ticket_key != key) {
        return Err(Error("attachment-denied"));
    }
    let row=sqlx::query_as::<_,(String,Option<String>,Option<String>)>(
        "SELECT t.kind,a.actor,a.attempt_id FROM tickets t LEFT JOIN ticket_actions a ON
         a.ticket_id=t.id AND a.kind IN ('assignment','review') AND a.paused=0 AND a.slot IS NOT NULL
         WHERE t.ticket_key=?"
    ).bind(key).fetch_optional(&mut *db).await?.ok_or(match principal {
        Principal::Owner { .. } => Error("not-found"),
        Principal::Agent { .. } => Error("attachment-denied"),
    })?;
    let (kind, actor, claim) = row;
    let allowed = kind == "work"
        && match principal {
            Principal::Owner { .. } => scope.is_none(),
            Principal::Agent { agent_id, .. } => {
                actor.as_ref() == Some(agent_id)
                    && claim.is_some()
                    && scope.is_none_or(|s| {
                        &s.agent_id == agent_id && claim.as_ref() == Some(&s.claim_id)
                    })
            }
        };
    if !allowed {
        runtime_event!(op,tracing::Level::WARN,event="ticket.attachment",operationId=%op.id,ticketKey=key,
            executionAttemptId=scope.map(|s|s.id.as_str()),expectedAttemptId=scope.map(|s|s.claim_id.as_str()),
            observedAttemptId=claim.as_deref(),outcome="denied",reason="current-work-handler-required");
        return Err(Error("attachment-denied"));
    }
    if let Some(s) = scope {
        s.check(db).await?;
    }
    Ok(())
}

pub async fn list(
    pool: &SqlitePool,
    key: &str,
    p: &Principal,
    scope: Option<&Scope>,
    op: &Operation,
) -> Result<Value> {
    let mut tx = pool.begin().await?;
    metadata(&mut tx, key, p, scope, op).await
}

pub async fn metadata(
    tx: &mut SqliteConnection,
    key: &str,
    p: &Principal,
    scope: Option<&Scope>,
    op: &Operation,
) -> Result<Value> {
    if scope.is_some_and(|s| !s.permits("attachment_list")) {
        return Err(Error("attachment-denied"));
    }
    access(tx, key, p, scope, op).await?;
    let files=sqlx::query_as::<_,File>("SELECT id,name,size,digest,uploader,claim_id FROM ticket_attachments WHERE ticket_key=? ORDER BY rowid")
        .bind(key).fetch_all(tx).await?;
    runtime_event!(op,tracing::Level::INFO,event="ticket.attachment",operationId=%op.id,ticketKey=key,executionAttemptId=scope.map(|s|s.id.as_str()),outcome="listed",activeCount=files.len());
    Ok(json!({"attachments":files}))
}

async fn contents(db: &mut SqliteConnection, key: &str, id: Uuid) -> Result<Download> {
    let (name, bytes, digest) = sqlx::query_as::<_, (String, Vec<u8>, String)>(
        "SELECT name,data,digest FROM ticket_attachments WHERE ticket_key=? AND id=?",
    )
    .bind(key)
    .bind(id.to_string())
    .fetch_optional(db)
    .await?
    .ok_or(Error("not-found"))?;
    if !safe_name(&name) || bytes.len() > FILE_LIMIT || db::sha256_hex(&bytes) != digest {
        return Err(Error("corrupt-attachment"));
    }
    Ok(Download { name, bytes })
}

pub async fn download(
    pool: &SqlitePool,
    key: &str,
    id: Uuid,
    p: &Principal,
    scope: Option<&Scope>,
    op: &Operation,
) -> Result<Download> {
    let mut tx = pool.begin().await?;
    if scope.is_some_and(|s| !s.permits("attachment_read")) {
        return Err(Error("attachment-denied"));
    }
    access(&mut tx, key, p, scope, op).await?;
    let file = contents(&mut tx, key, id).await?;
    runtime_event!(op,tracing::Level::INFO,event="ticket.attachment",operationId=%op.id,ticketKey=key,
        executionAttemptId=scope.map(|s|s.id.as_str()),attachmentId=%id,byteCount=file.bytes.len(),outcome="read");
    Ok(file)
}

#[derive(Deserialize, rmcp::schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Read {
    pub ticket_key: String,
    pub attachment_id: String,
    pub offset: Option<usize>,
    pub length: Option<usize>,
}

pub async fn read(
    pool: &SqlitePool,
    r: Read,
    p: &Principal,
    scope: Option<&Scope>,
    op: &Operation,
) -> Result<Value> {
    let id = r
        .attachment_id
        .parse()
        .map_err(|_| Error("invalid-input"))?;
    let file = download(pool, &r.ticket_key, id, p, scope, op).await?;
    read_range(&file, &r)
}

// Hosted Root has no runner claim. Its private MCP session revalidates
// this server-built review context in the same transaction as each read.
pub(crate) async fn read_for_review(
    db: &mut SqliteConnection,
    review: &Value,
    r: Read,
    op: &Operation,
) -> Result<Value> {
    if review["ticketKey"] != r.ticket_key
        || !review["attachments"]
            .as_array()
            .is_some_and(|files| files.iter().any(|f| f["id"] == r.attachment_id))
    {
        return Err(Error("attachment-denied"));
    }
    let id = r
        .attachment_id
        .parse()
        .map_err(|_| Error("invalid-input"))?;
    let file = contents(db, &r.ticket_key, id).await?;
    let value = read_range(&file, &r)?;
    runtime_event!(op,tracing::Level::INFO,event="ticket.attachment",operationId=%op.id,
        ticketKey=%r.ticket_key,attachmentId=%id,outcome="read");
    Ok(value)
}

fn read_range(file: &Download, r: &Read) -> Result<Value> {
    let start = r.offset.unwrap_or_default();
    let length = r.length.unwrap_or(16384);
    if !(1..=32768).contains(&length) || start > file.bytes.len() {
        return Err(Error("invalid-input"));
    }
    let end = (start + length).min(file.bytes.len());
    let data = &file.bytes[start..end];
    let (encoding, content) = match std::str::from_utf8(data) {
        Ok(text) => ("utf8", text.to_owned()),
        Err(_) => ("base64", STANDARD.encode(data)),
    };
    Ok(
        json!({"encoding":encoding,"content":content,"offset":start,"nextOffset":end,"size":file.bytes.len()}),
    )
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Publish {
        operation_id: Uuid,
        name: String,
        data: String,
    },
    Copy {
        attachment_id: Uuid,
    },
}

async fn transfer(
    db: &mut SqliteConnection,
    scope: &Scope,
    p: &Principal,
    op: &Operation,
    request: Request,
) -> Result<Value> {
    let key = &scope.ticket_key;
    // The scoped authority and the current Work handler are checked together
    // in the transaction that reads or publishes the exact ticket's bytes.
    access(db, key, p, Some(scope), op).await?;
    let Request::Publish {
        operation_id,
        name,
        data,
    } = request
    else {
        let Request::Copy { attachment_id } = request else {
            unreachable!()
        };
        if !scope.permits("attachment_copy") {
            return Err(Error("attachment-denied"));
        }
        let file = contents(db, key, attachment_id).await?;
        runtime_event!(op,tracing::Level::INFO,event="ticket.attachment",operationId=%op.id,ticketKey=%key,
            executionAttemptId=%scope.id,attachmentId=%attachment_id,byteCount=file.bytes.len(),outcome="copy-authorized");
        return Ok(json!({"data":STANDARD.encode(file.bytes)}));
    };
    if !scope.permits("attachment_publish") ||
        !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM tickets t JOIN ticket_actions a ON a.ticket_id=t.id WHERE t.kind='work' AND t.ticket_key=? AND t.assignee_id=? AND a.kind='assignment' AND a.attempt_id=?)")
            .bind(key).bind(&scope.agent_id).bind(&scope.claim_id).fetch_one(&mut *db).await? {
        return Err(Error("attachment-denied"));
    }
    if !safe_name(&name) {
        return Err(Error("invalid-input"));
    }
    let bytes = STANDARD.decode(data).map_err(|_| Error("invalid-input"))?;
    if bytes.len() > FILE_LIMIT {
        return Err(Error("attachment-limit"));
    }
    let digest = db::sha256_hex(&bytes);
    let size = bytes.len() as i64;
    let operation_id = operation_id.to_string();
    let existing = sqlx::query_as::<_, (String, String, String, String)>(
        "SELECT id,attempt_id,name,digest FROM ticket_attachments WHERE operation_id=?",
    )
    .bind(&operation_id)
    .fetch_optional(&mut *db)
    .await?;
    if let Some((id, attempt, old_name, old_digest)) = existing {
        if attempt != scope.id || old_name != name || old_digest != digest {
            return Err(Error("operation-id-conflict"));
        }
        return Ok(json!({"id":id,"size":size,"digest":digest,"replayed":true}));
    }
    let (count, total) = sqlx::query_as::<_, (i64, i64)>(
        "SELECT count(*),coalesce(sum(size),0) FROM ticket_attachments WHERE ticket_key=?",
    )
    .bind(key)
    .fetch_one(&mut *db)
    .await?;
    if count >= 32 || total + size > 32 * 1024 * 1024 {
        return Err(Error("attachment-limit"));
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO ticket_attachments(id,ticket_key,name,size,digest,uploader,claim_id,attempt_id,operation_id,data) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .bind(&id).bind(key).bind(name).bind(size).bind(&digest).bind(&scope.agent_id).bind(&scope.claim_id).bind(&scope.id).bind(&operation_id).bind(bytes).execute(&mut *db).await?;
    sqlx::query("INSERT INTO runtime_events(attempt_id,kind,at,detail) VALUES(?,'attachment',unixepoch(),?)")
        .bind(&scope.id).bind(sqlx::types::Json(json!({"attachmentId":id,"operationId":operation_id,"byteCount":size}))).execute(db).await?;
    Ok(json!({"id":id,"size":size,"digest":digest,"replayed":false}))
}

pub fn attempt_routes() -> Router<AppState> {
    Router::new().route(
        "/v1/attachments",
        post(handle).layer(DefaultBodyLimit::max(12 * 1024 * 1024)),
    )
}
async fn handle(
    State(app): State<AppState>,
    Extension(scope): Extension<Scope>,
    Extension(p): Extension<Principal>,
    Extension(op): Extension<Operation>,
    Json(request): Json<Request>,
) -> std::result::Result<Json<Value>, StatusCode> {
    let operation = match &request {
        Request::Publish { operation_id, .. } => operation_id.to_string(),
        _ => op.id.clone(),
    };
    let mut tx = app
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    match transfer(&mut tx, &scope, &p, &op, request).await {
        Ok(result) => {
            tx.commit()
                .await
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            if let Some(id) = result["id"].as_str() {
                runtime_event!(op,tracing::Level::INFO,event="ticket.attachment",operationId=%operation,parentOperationId=%scope.operation_id,
                    executionAttemptId=%scope.id,ticketKey=%scope.ticket_key,agentId=%scope.agent_id,expectedAttemptId=%scope.claim_id,
                    attachmentId=id,byteCount=result["size"].as_i64(),outcome="published",committed=true,replayed=result["replayed"].as_bool());
            }
            Ok(Json(result))
        }
        Err(e) => {
            runtime_event!(op,tracing::Level::WARN,event="ticket.attachment",operationId=%operation,parentOperationId=%scope.operation_id,
                executionAttemptId=%scope.id,expectedAttemptId=%scope.claim_id,ticketKey=%scope.ticket_key,agentId=%scope.agent_id,outcome="denied",reason=e.0);
            Err(status(&e))
        }
    }
}

pub fn status(e: &Error) -> StatusCode {
    match e.0 {
        "attachment-denied" => StatusCode::FORBIDDEN,
        "corrupt-attachment" => StatusCode::INTERNAL_SERVER_ERROR,
        "attachment-limit" => StatusCode::PAYLOAD_TOO_LARGE,
        _ => e.status(),
    }
}
