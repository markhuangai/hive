//! External tools exist only in the intersection of a live and reserved grant.
use super::*;
use crate::{
    db,
    diagnostics::{Operation, runtime_event},
    runtime::Scope,
};
use rmcp::model::{CallToolRequestParams, Tool};
use std::time::Instant;
use tokio::time::timeout;
const DENIED: Error = Error("tool-denied");

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Search {
    query: String,
    cursor: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Call {
    tool_id: String,
    operation_id: Uuid,
    arguments: serde_json::Map<String, Value>,
}

struct Allowed {
    connection: Connection,
    tools: Vec<(String, Tool)>,
}
async fn allowed(db: &mut SqliteConnection, scope: &Scope) -> Result<Vec<Allowed>> {
    scope.check(db).await?;
    let pin = scope.registry().ok_or(DENIED)?;
    let profile = pin.profile(db, &scope.agent_id).await?;
    let mut allowed = vec![];
    for grant in profile.connections {
        let mut connection = Connection::load(db, grant.id).await?;
        if !connection.enabled || connection.stale {
            continue;
        }
        let entries = std::mem::take(&mut connection.catalog.0);
        let tools = entries
            .into_iter()
            .filter(|e| {
                e.enabled
                    && pin.tools.contains(&e.version)
                    && !grant.excluded.contains(e.definition.name.as_ref())
            })
            .map(|e| {
                let opaque = db::sha256_hex(
                    format!("{}/{}/{}", scope.id, connection.id, e.version).as_bytes(),
                );
                (opaque, e.definition)
            })
            .collect();
        allowed.push(Allowed { connection, tools });
    }
    Ok(allowed)
}
async fn search(pool: &SqlitePool, scope: &Scope, input: Search) -> Result<Value> {
    if input.query.len() > 256 {
        return Err(INVALID);
    }
    let query = input.query.trim().to_lowercase();
    let offset = input
        .cursor
        .as_deref()
        .unwrap_or("0")
        .parse::<usize>()
        .map_err(|_| INVALID)?;
    let mut tx = pool.begin().await?;
    let mut tools = vec![];
    let mut total = 0;
    for listing in allowed(&mut tx, scope).await? {
        for (id, tool) in listing.tools {
            let description = tool.description.as_deref().unwrap_or("");
            if !query.is_empty()
                && ![&listing.connection.name, &*tool.name, description]
                    .iter()
                    .any(|v| v.to_lowercase().contains(&query))
            {
                continue;
            }
            if total >= offset && tools.len() < 12 {
                tools.push(json!({"id":id,"connection":listing.connection.name,"name":tool.name,"description":description,"inputSchema":tool.input_schema}));
            }
            total += 1;
        }
    }
    if offset > total {
        return Err(INVALID);
    }
    let end = offset + tools.len();
    Ok(json!({"tools":tools,"total":total,"nextCursor":(end<total).then(||end.to_string())}))
}

impl Call {
    async fn resolve(
        &self,
        db: &mut SqliteConnection,
        scope: &Scope,
    ) -> Result<(Connection, Tool)> {
        for group in allowed(db, scope).await? {
            if let Some((_, tool)) = group.tools.into_iter().find(|(id, _)| id == &self.tool_id) {
                return Ok((group.connection, tool));
            }
        }
        Err(DENIED)
    }
    async fn replay(
        &self,
        db: &mut SqliteConnection,
        scope: &Scope,
        digest: &[u8],
    ) -> Result<Option<Value>> {
        let prior = sqlx::query_as::<_, (String, Vec<u8>, String)>(
            "SELECT attempt_id,input_digest,status FROM registry_calls WHERE operation_id=?",
        )
        .bind(self.operation_id.to_string())
        .fetch_optional(&mut *db)
        .await?;
        if let Some((attempt, hash, status)) = prior {
            // A withdrawn tool cannot be dispatched again, but the same live
            // attempt still needs to know whether its previous write ran.
            scope.check(db).await?;
            if attempt != scope.id || hash != digest {
                return Err(Error("operation-conflict"));
            }
            return Ok(Some(
                json!({"operationId":self.operation_id,"status":status}),
            ));
        }
        Ok(None)
    }

    async fn invoke(
        self,
        pool: &SqlitePool,
        host: &Host,
        scope: &Scope,
        op: &Operation,
    ) -> Result<Value> {
        // Run history and MCP both use RFC UUIDs. A malformed operation ID
        // must never reach the peer or poison an otherwise valid history page.
        if !self.operation_id.is_nil()
            && !self.operation_id.is_max()
            && (self.operation_id.get_variant() != uuid::Variant::RFC4122
                || !(1..=8).contains(&self.operation_id.get_version_num()))
        {
            return Err(INVALID);
        }
        let digest = db::digest(&json!([self.tool_id, self.arguments]).to_string());
        let mut tx = pool.begin().await?;
        if let Some(prior) = self.replay(&mut tx, scope, &digest).await? {
            return Ok(prior);
        }
        let (connection, tool) = self.resolve(&mut tx, scope).await?;
        let credential = connection.credential(host, &mut tx).await?;
        drop(tx);
        let arguments = Value::Object(self.arguments.clone());
        if arguments.to_string().len() > 256 * 1024
            || !client::validator(&tool)?.is_valid(&arguments)
        {
            return Err(INVALID);
        }
        // Session setup and OAuth refresh may block. No writer lock spans network I/O.
        let session = timeout(
            client::DEADLINE,
            credential.connect(host, pool, &connection.url),
        )
        .await
        .map_err(|_| Error("mcp-timeout"))??;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(prior) = self.replay(&mut tx, scope, &digest).await? {
            return Ok(prior);
        }
        let (current, _) = self.resolve(&mut tx, scope).await?;
        if current.generation != connection.generation || current.encrypted != connection.encrypted
        {
            return Err(DENIED);
        }
        if let Credential::Oauth { grant_id } = credential
            && !sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM oauth_grants WHERE id=? AND resource=?)",
            )
            .bind(grant_id.to_string())
            .bind(&connection.url)
            .fetch_one(&mut *tx)
            .await?
        {
            return Err(DENIED);
        }
        let id = self.operation_id.to_string();
        sqlx::query(
            "INSERT INTO registry_calls(operation_id,attempt_id,connection_id,input_digest,status)
             VALUES(?,?,?,?,'admitted')",
        )
        .bind(&id)
        .bind(&scope.id)
        .bind(&connection.id)
        .bind(digest)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        let started = Instant::now();
        let request = CallToolRequestParams::new(tool.name).with_arguments(self.arguments);
        let (status, result, reason) =
            match timeout(client::DEADLINE, session.peer.call_tool(request)).await {
                Ok(Ok(response)) => match serde_json::to_value(response) {
                    Ok(value) if !session.echoed(&value) => {
                        ("confirmed", Some(value), "response-received")
                    }
                    _ => ("confirmed", None, "credential-echo"),
                },
                _ => ("uncertain", None, "response-unconfirmed"),
            };
        let ms = started.elapsed().as_millis() as i64;
        sqlx::query(
            "UPDATE registry_calls SET status=?,duration_ms=? WHERE operation_id=? AND
             status='admitted'",
        )
        .bind(status)
        .bind(ms)
        .bind(&id)
        .execute(pool)
        .await?;
        runtime_event!(op,tracing::Level::INFO,event="registry.call",
            buildRevision=crate::workers::required_build_revision().as_deref(),
            reason,
            executionAttemptId=%scope.id,operationId=%id,parentOperationId=%scope.operation_id,
            connectionId=%connection.id,durationMs=ms,stage="dispatch",outcome=status);
        Ok(json!({"operationId":id,"status":status,"result":result,"reason":reason}))
    }
}

pub(crate) async fn dispatch(
    pool: &SqlitePool,
    host: &Host,
    scope: &Scope,
    op: &Operation,
    name: &str,
    args: Value,
) -> Result<Value> {
    match name {
        "search_tools" => {
            search(
                pool,
                scope,
                serde_json::from_value(args).map_err(|_| INVALID)?,
            )
            .await
        }
        "call_tool" => {
            let mut receipt = serde_json::from_value::<Call>(args)
                .map_err(|_| INVALID)?
                .invoke(pool, host, scope, op)
                .await?;
            if matches!(receipt["status"].as_str(), Some("admitted" | "uncertain")) {
                receipt["guidance"] = json!(
                    "The operation may still complete or already have taken effect. Do not repeat the write. Check the remote state with an authorized read-only lookup. If you cannot verify it, report the uncertainty on the ticket."
                );
            }
            Ok(receipt)
        }
        _ => Err(DENIED),
    }
}
