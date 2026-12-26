//! Owner settings are revisioned together so an impact preview also pins agent exclusions.
mod execution;
pub(crate) use execution::dispatch;
mod catalog;
mod client;
mod definitions;
pub(crate) mod owner;
mod profile;
use catalog::{Connection, Discovery};
use client::Credential;
pub(crate) use client::pinned_client;
use profile::Profile;
pub(crate) use profile::{Pin, binding_denial, environment_ready, reserve};
pub(crate) mod vault;
use crate::{portable::Host, providers::Error};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool, types::Json};
use uuid::Uuid;
use vault::Vault;

type Result<T> = std::result::Result<T, Error>;
const INVALID: Error = Error("invalid-input");
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edit {
    operation_id: Uuid,
    expected_revision: i64,
    #[serde(flatten)]
    change: Change,
}
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Change {
    Connection {
        id: Option<Uuid>,
        name: String,
        url: String,
        credential: Credential,
    },
    Test {
        id: Option<Uuid>,
        name: String,
        url: String,
        credential: Credential,
    },
    Profile {
        profile: Profile,
    },
    Refresh {
        id: Uuid,
    },
    Tool {
        id: Uuid,
        tool: String,
        enabled: bool,
        affected: Vec<String>,
    },
    Enable {
        id: Uuid,
        enabled: bool,
        #[serde(default)]
        affected: Vec<String>,
    },
    Secret {
        id: Option<Uuid>,
        name: String,
        kind: Kind,
        value: String,
    },
    Revoke {
        id: Uuid,
    },
}
#[derive(Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Kind {
    String,
    File,
}
impl Kind {
    fn label(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::File => "file",
        }
    }
    fn bytes(self, value: String) -> Result<Vec<u8>> {
        let bytes = match self {
            Self::String if !value.contains('\0') && value.len() <= 8192 => value.into_bytes(),
            Self::File => STANDARD.decode(value).map_err(|_| INVALID)?,
            _ => return Err(INVALID),
        };
        if bytes.is_empty() || bytes.len() > 256 * 1024 {
            return Err(INVALID);
        }
        Ok(bytes)
    }
}
fn valid_name(name: &str, max_bytes: usize) -> bool {
    (1..=max_bytes).contains(&name.len()) && name.trim() == name && !name.contains(char::is_control)
}

fn valid_display_name(name: &str) -> bool {
    valid_name(name, 100)
}

fn valid_tool_name(name: &str) -> bool {
    // MCP SEP-986 allows up to 128 ASCII characters in a tool name.
    valid_name(name, 128)
}

pub async fn read(pool: &SqlitePool) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let revision: i64 = sqlx::query_scalar("SELECT revision FROM registry_state")
        .fetch_one(&mut *tx)
        .await?;
    let secrets = sqlx::query_scalar::<_, Json<Value>>(
        "SELECT
         json_object('id',id,'name',name,'kind',kind,'version',version,'revoked',json(iif(ciphertext
         IS NULL,'true','false'))) FROM registry_secrets ORDER BY name",
    )
    .fetch_all(&mut *tx)
    .await?;
    let agents = sqlx::query_scalar::<_, Json<Value>>(
        "SELECT json_object('id',id,'name',name) FROM agents ORDER BY name",
    )
    .fetch_all(&mut *tx)
    .await?;
    let profiles = sqlx::query_scalar::<_, Json<Profile>>(
        "SELECT profile FROM registry_profiles ORDER BY agent_id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let connections =
        sqlx::query_as::<_, Connection>("SELECT * FROM registry_connections ORDER BY name")
            .fetch_all(&mut *tx)
            .await?;
    Ok(
        json!({"revision":revision,"secrets":secrets,"agents":agents,"profiles":profiles,"connections":connections.iter().map(Connection::view).collect::<Vec<_>>()}),
    )
}

pub async fn receipt(pool: &SqlitePool, id: Uuid, cancel: bool) -> Result<Value> {
    let value = operation(pool, id, cancel, None).await?;
    match value["status"].as_str() {
        Some("committed") => Ok(value),
        Some("cancelled") => Err(Error("cancelled-write")),
        Some("pending") => Err(Error("pending-write")),
        _ => Err(Error("not-found")),
    }
}
pub(crate) async fn operation(
    pool: &SqlitePool,
    id: Uuid,
    cancel: bool,
    actor: Option<&crate::oauth::OwnerProof>,
) -> Result<Value> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(actor) = actor {
        actor.check(&mut tx).await?;
    }
    if cancel {
        if sqlx::query_scalar::<_, bool>("SELECT paused FROM hive_runtime")
            .fetch_one(&mut *tx)
            .await?
        {
            return Err(Error("paused"));
        }
        sqlx::query("INSERT INTO registry_writes(operation_id) VALUES(?) ON CONFLICT(operation_id) DO UPDATE SET pending=0 WHERE pending=1")
            .bind(id.to_string()).execute(&mut *tx).await?;
    }
    let row: Option<(Option<i64>, bool, bool)> = sqlx::query_as(
        "SELECT revision,pending,refresh_failed FROM registry_writes WHERE operation_id=?",
    )
    .bind(id.to_string())
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let status = match row {
        None => "absent",
        Some((Some(_), _, _)) => "committed",
        Some((None, true, _)) => "pending",
        _ => "cancelled",
    };
    let mut result = write_receipt(id, row.and_then(|r| r.0), row.is_some_and(|r| r.2));
    result["status"] = json!(status);
    Ok(result)
}
fn write_receipt(operation: Uuid, revision: Option<i64>, refresh_failed: bool) -> Value {
    let mut result = json!({"operationId":operation,"revision":revision});
    if refresh_failed {
        result["refreshFailed"] = json!(true);
    }
    result
}

async fn fence(db: &mut SqliteConnection, agent: &str) -> Result<()> {
    // The start_occurrence_changed trigger clears queued selections. Rotating
    // the occurrence also rejects delayed Start submissions from another tab.
    sqlx::query(
        "UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE actor=?",
    )
    .bind(agent)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "UPDATE runtime_attempts SET
         status='cancelling',lease_until=min(lease_until,unixepoch()),token_digest=NULL,
         reason='environment-changed',cancel_generation=cancel_generation+1
         WHERE agent_id=? AND status IN ('starting','running') AND tool IS NULL",
    )
    .bind(agent)
    .execute(db)
    .await?;
    Ok(())
}

async fn changed_secret(db: &mut SqliteConnection, id: Uuid) -> Result<()> {
    let agents = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT p.agent_id FROM registry_profiles p,
         json_each(p.profile,'$.bindings') b WHERE b.value->>'$.secretId'=?",
    )
    .bind(id.to_string())
    .fetch_all(&mut *db)
    .await?;
    for agent in agents {
        fence(db, &agent).await?;
    }
    Ok(())
}

pub(crate) async fn check_access(
    db: &mut SqliteConnection,
    owner: &str,
    session: &str,
    expected: i64,
) -> Result<()> {
    crate::portable::check_session(db, owner, session).await?;
    if !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM registry_state WHERE revision=?
         AND NOT EXISTS(SELECT 1 FROM hive_runtime WHERE paused))",
    )
    .bind(expected)
    .fetch_one(db)
    .await?
    {
        return Err(Error("stale-revision"));
    }
    Ok(())
}

pub async fn save(
    host: &Host,
    pool: &SqlitePool,
    edit: Edit,
    owner: &str,
    session: &str,
) -> Result<Value> {
    let discovery = Discovery::prepare(host, pool, &edit, owner, session).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let db = &mut *tx;
    check_access(db, owner, session, edit.expected_revision).await?;
    if matches!(edit.change, Change::Test { .. }) {
        return Ok(catalog::preview(discovery.ok_or(INVALID)?.tools));
    }
    let revision = sqlx::query_scalar::<_, i64>(
        "UPDATE registry_state SET revision=revision+1 RETURNING revision",
    )
    .fetch_one(&mut *db)
    .await?;
    let refresh_failed = discovery.as_ref().is_some_and(|d| d.failed);
    sqlx::query("INSERT INTO registry_writes(operation_id,revision,refresh_failed) VALUES(?,?,?)")
        .bind(edit.operation_id.to_string())
        .bind(revision)
        .bind(refresh_failed)
        .execute(&mut *db)
        .await
        .map_err(|_| Error("operation-conflict"))?;
    match edit.change {
        Change::Test { .. } => return Err(INVALID),
        Change::Connection {
            id,
            name,
            url,
            credential,
        } => {
            catalog::save_connection(
                db,
                host,
                id,
                name,
                url,
                credential,
                discovery.ok_or(INVALID)?.tools,
            )
            .await?
        }
        Change::Refresh { id } => catalog::refresh(db, id, discovery.ok_or(INVALID)?).await?,
        Change::Tool {
            id,
            tool,
            enabled,
            affected,
        } => catalog::toggle(db, id, Some(tool), enabled, affected).await?,
        Change::Enable {
            id,
            enabled,
            affected,
        } => catalog::toggle(db, id, None, enabled, affected).await?,
        Change::Profile { profile } => profile.save(db, revision).await?,
        Change::Secret {
            id,
            name,
            kind,
            value,
        } => {
            if !valid_display_name(&name) {
                return Err(INVALID);
            }
            let bytes = zeroize::Zeroizing::new(kind.bytes(value)?);
            let version = if let Some(id) = id {
                sqlx::query_scalar::<_, i64>(
                    "SELECT version+1 FROM registry_secrets WHERE id=? AND kind=?",
                )
                .bind(id.to_string())
                .bind(kind.label())
                .fetch_optional(&mut *db)
                .await?
                .ok_or(INVALID)?
            } else {
                1
            };
            let id = id.unwrap_or_else(Uuid::new_v4);
            let sealed = Vault::load(db, &host.registry_key)
                .await?
                .seal(&format!("secret/{id}/{version}"), &bytes)?;
            sqlx::query(
                "INSERT INTO registry_secrets VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                 name=excluded.name,version=excluded.version,ciphertext=excluded.ciphertext",
            )
            .bind(id.to_string())
            .bind(name)
            .bind(kind.label())
            .bind(version)
            .bind(sealed)
            .execute(&mut *db)
            .await
            .map_err(|_| Error("secret-name-conflict"))?;
            changed_secret(db, id).await?;
        }
        Change::Revoke { id } => {
            if sqlx::query(
                "UPDATE registry_secrets SET ciphertext=NULL,version=version+1 WHERE id=? AND
                 ciphertext IS NOT NULL",
            )
            .bind(id.to_string())
            .execute(&mut *db)
            .await?
            .rows_affected()
                != 1
            {
                return Err(INVALID);
            }
            changed_secret(db, id).await?;
        }
    }
    tx.commit().await?;
    Ok(write_receipt(
        edit.operation_id,
        Some(revision),
        refresh_failed,
    ))
}
