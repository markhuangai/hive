//! Typed owner operations on existing destinations. Credential-bearing portal
//! edits deliberately have no representation here.
use super::*;
use crate::{db, mcp::owner::Page, oauth::OwnerProof};
use rmcp::schemars::JsonSchema;

mod environment;
pub(crate) use environment::{Access, Edit, Read, access, edit, read};

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub(crate) struct Catalog {
    #[schemars(with = "Option<String>")]
    id: Option<Uuid>,
    #[serde(default)]
    impact: bool,
    tool: Option<String>,
    cursor: Option<String>,
}
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub(crate) struct Test {
    #[schemars(with = "String")]
    id: Uuid,
    expected_revision: i64,
}
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub(crate) struct Update {
    #[schemars(with = "String")]
    operation_id: Uuid,
    expected_revision: i64,
    #[schemars(with = "String")]
    id: Uuid,
    change: Change,
}
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
#[schemars(crate = "rmcp::schemars")]
enum Change {
    Refresh {},
    Rename {
        name: String,
    },
    Enable {
        tool: Option<String>,
        enabled: bool,
        impact_digest: Option<String>,
    },
}

async fn revision(db: &mut SqliteConnection) -> Result<i64> {
    Ok(sqlx::query_scalar("SELECT revision FROM registry_state")
        .fetch_one(db)
        .await?)
}
async fn impact(
    db: &mut SqliteConnection,
    c: &Connection,
    tool: Option<&str>,
    revision: i64,
) -> Result<(String, Vec<String>)> {
    let version = if let Some(tool) = tool {
        Some(
            c.catalog
                .iter()
                .find(|e| e.definition.name == tool)
                .ok_or(INVALID)?
                .version,
        )
    } else {
        None
    };
    let agents = catalog::impact(db, c.id.parse().map_err(|_| INVALID)?, tool).await?;
    let digest = db::sha256_hex(
        json!([revision, c.id, c.generation, tool, version, agents])
            .to_string()
            .as_bytes(),
    );
    Ok((digest, agents))
}

pub(crate) async fn catalog(pool: &SqlitePool, q: Catalog) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let revision = revision(&mut tx).await?;
    let generation: i64 =
        sqlx::query_scalar("SELECT coalesce(sum(generation),0) FROM registry_connections")
            .fetch_one(&mut *tx)
            .await?;
    let page = Page::new(
        ("catalog", revision, generation, q.id, q.impact, &q.tool),
        q.cursor.as_deref(),
    )?;
    let offset = page.offset;
    let Some(id) = q.id else {
        if q.impact || q.tool.is_some() {
            return Err(INVALID);
        }
        let rows=sqlx::query_scalar::<_,Json<Value>>("SELECT json_object('id',id,'name',name,'auth',auth,'generation',generation,'enabled',json(iif(enabled,'true','false')),'stale',json(iif(stale,'true','false')),'toolCount',json_array_length(catalog)) FROM registry_connections ORDER BY name,id LIMIT 26 OFFSET ?")
        .bind(offset as i64).fetch_all(&mut *tx).await?;
        return page.finish(rows.into_iter().map(|r| r.0), json!({"revision":revision}));
    };
    let c = Connection::load(&mut tx, id).await?;
    let mut out = json!({"revision":revision,"id":id,"name":c.name,"generation":c.generation,"enabled":c.enabled,"stale":c.stale});
    if q.impact {
        let (digest, agents) = impact(&mut tx, &c, q.tool.as_deref(), revision).await?;
        out["impactDigest"] = json!(digest);
        out["affectedCount"] = json!(agents.len());
        return page.finish(agents.into_iter().skip(offset).map(Value::String), out);
    }
    let rows = c
        .catalog
        .iter()
        .filter(|e| q.tool.as_deref().is_none_or(|t| e.definition.name == t))
        .skip(offset)
        .map(|e| {
            let mut item = e.view();
            item["version"] = json!(e.version);
            item["outputSchema"] = json!(e.definition.output_schema);
            item["annotations"] = json!(e.definition.annotations);
            item
        });
    page.finish(rows, out)
}

pub(super) struct Probe<'a> {
    actor: &'a OwnerProof,
    id: Uuid,
    generation: i64,
    revision: i64,
    operation: Option<Uuid>,
}
impl Probe<'_> {
    async fn validate(&self, db: &mut SqliteConnection) -> Result<()> {
        self.actor.check(db).await?;
        let valid:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM registry_connections c,registry_state s WHERE c.id=?1 AND c.generation=?2 AND s.revision=?3 AND (?4 IS NULL OR EXISTS(SELECT 1 FROM registry_writes WHERE operation_id=?4 AND pending)))")
        .bind(self.id.to_string()).bind(self.generation).bind(self.revision).bind(self.operation.map(|v|v.to_string())).fetch_one(db).await?;
        if valid {
            Ok(())
        } else {
            Err(Error("stale-revision"))
        }
    }
    pub(super) async fn check(&self, pool: &SqlitePool) -> Result<()> {
        self.validate(&mut *pool.acquire().await?).await
    }
}
pub(crate) async fn test(
    pool: &SqlitePool,
    host: &Host,
    actor: &OwnerProof,
    q: Test,
) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let c = Connection::load(&mut tx, q.id).await?;
    let guard = Probe {
        actor,
        id: q.id,
        generation: c.generation,
        revision: q.expected_revision,
        operation: None,
    };
    guard.validate(&mut tx).await?;
    let auth = c.credential(host, &mut tx).await?;
    tx.commit().await?;
    let tools = auth.discover(host, pool, &c.url, Some(&guard)).await?;
    guard.check(pool).await?;
    Ok(json!({"reachable":true,"toolCount":tools.len(),"revision":q.expected_revision}))
}

// Reserve the id before any outbound request. Replays precede mutable revision
// checks but never authorization. A cancelled or legacy receipt cannot be reused.
async fn begin(
    db: &mut SqliteConnection,
    actor: &OwnerProof,
    operation: Uuid,
    expected: i64,
    intent: Value,
) -> Result<Option<Value>> {
    actor.check(db).await?;
    let hash = db::digest(&json!([actor.owner(), intent]).to_string());
    #[derive(sqlx::FromRow)]
    struct PriorWrite {
        intent: Option<Vec<u8>>,
        revision: Option<i64>,
        pending: bool,
        refresh_failed: bool,
    }
    let row = sqlx::query_as::<_, PriorWrite>(
        "SELECT intent,revision,pending,refresh_failed FROM registry_writes WHERE operation_id=?",
    )
    .bind(operation.to_string())
    .fetch_optional(&mut *db)
    .await?;
    if let Some(PriorWrite {
        intent: previous,
        revision,
        pending,
        refresh_failed,
    }) = row
    {
        if revision.is_none() && !pending {
            return Err(Error("cancelled-write"));
        }
        if previous.as_ref() != Some(&hash) {
            return Err(Error("operation-id-conflict"));
        }
        if pending {
            return Err(Error("pending-write"));
        }
        return Ok(Some(write_receipt(operation, revision, refresh_failed)));
    }
    if revision(db).await? != expected {
        return Err(Error("stale-revision"));
    }
    sqlx::query("INSERT INTO registry_writes(operation_id,intent,pending) VALUES(?,?,1)")
        .bind(operation.to_string())
        .bind(hash)
        .execute(db)
        .await?;
    Ok(None)
}
async fn commit(
    mut tx: sqlx::Transaction<'_, sqlx::Sqlite>,
    actor: &OwnerProof,
    operation: Uuid,
    expected: i64,
    refresh_failed: bool,
) -> Result<Value> {
    let revision: i64 = sqlx::query_scalar(
        "UPDATE registry_state SET revision=revision+1 WHERE revision=? RETURNING revision",
    )
    .bind(expected)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(Error("stale-revision"))?;
    if sqlx::query(
        "UPDATE registry_writes SET revision=?,pending=0,refresh_failed=? WHERE operation_id=? AND pending",
    )
    .bind(revision)
    .bind(refresh_failed)
    .bind(operation.to_string())
    .execute(&mut *tx)
    .await?
    .rows_affected()
        != 1
    {
        return Err(Error("cancelled-write"));
    }
    actor.check(&mut tx).await?;
    tx.commit().await?;
    Ok(write_receipt(operation, Some(revision), refresh_failed))
}
pub(crate) async fn update(
    pool: &SqlitePool,
    host: &Host,
    actor: &OwnerProof,
    q: Update,
) -> Result<Value> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let id = q.id;
    let op = q.operation_id;
    let rev = q.expected_revision;
    if let Some(replay) = begin(&mut tx, actor, op, rev, json!(["mcp_update", q])).await? {
        return Ok(replay);
    }
    let c = Connection::load(&mut tx, id).await?;
    match q.change {
        Change::Rename { name } => {
            if !valid_display_name(&name) {
                return Err(INVALID);
            }
            sqlx::query("UPDATE registry_connections SET name=? WHERE id=?")
                .bind(name)
                .bind(id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(|_| Error("connection-conflict"))?;
        }
        Change::Enable {
            tool,
            enabled,
            impact_digest,
        } => {
            let agents = if enabled {
                if c.stale {
                    return Err(Error("stale-catalog"));
                }
                let (digest, agents) = impact(&mut tx, &c, tool.as_deref(), rev).await?;
                if impact_digest.as_ref() != Some(&digest) {
                    return Err(Error("stale-preview"));
                }
                agents
            } else {
                vec![]
            };
            catalog::toggle(&mut tx, id, tool, enabled, agents).await?;
        }
        Change::Refresh {} => {
            let generation=sqlx::query_scalar("UPDATE registry_connections SET generation=generation+1,stale=1 WHERE id=? RETURNING generation").bind(id.to_string()).fetch_one(&mut *tx).await?;
            let credential = c.credential(host, &mut tx).await;
            tx.commit().await?;
            let guard = Probe {
                actor,
                id,
                generation,
                revision: rev,
                operation: Some(op),
            };
            let result = async {
                let outcome = credential?.discover(host, pool, &c.url, Some(&guard)).await;
                let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
                guard.validate(&mut tx).await?;
                let discovery = Discovery::outcome(outcome, generation)?;
                let failed = discovery.failed;
                catalog::refresh(&mut tx, id, discovery).await?;
                commit(tx, actor, op, rev, failed).await
            }
            .await;
            if result.is_err() {
                sqlx::query(
                    "UPDATE registry_writes SET pending=0 WHERE operation_id=? AND pending",
                )
                .bind(op.to_string())
                .execute(pool)
                .await?;
            }
            return result;
        }
    }
    commit(tx, actor, op, rev, false).await
}
