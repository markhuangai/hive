mod probe;
pub(crate) use probe::{Probe, test_provider};

use crate::workers::Harness;
use crate::{adapter::Adapter, api::Principal, db, diagnostics::Operation, pricing};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool, types::Json};
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Debug)]
pub struct Error(pub &'static str);
type Result<T> = std::result::Result<T, Error>;
impl Error {
    pub fn status(&self) -> StatusCode {
        match self.0 {
            "owner-required"
            | "session-access-denied"
            | "key-access-denied"
            | "destination-unapproved" => StatusCode::FORBIDDEN,
            "unauthenticated" => StatusCode::UNAUTHORIZED,
            "not-found" => StatusCode::NOT_FOUND,
            "invalid-input" | "invalid-url" | "invalid-provider" | "unsupported-effort"
            | "invalid-envelope" | "invalid-limits" | "invalid-price" | "no-catalog-price" => {
                StatusCode::UNPROCESSABLE_ENTITY
            }
            "storage-failed" | "corrupt-settings" | "config-publication-unconfirmed" => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
            "runner-offline" | "runner-timeout" => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::CONFLICT,
        }
    }
}
impl From<sqlx::Error> for Error {
    fn from(_: sqlx::Error) -> Self {
        Self("storage-failed")
    }
}
impl From<&'static str> for Error {
    fn from(code: &'static str) -> Self {
        Self(code)
    }
}
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "TEXT", rename_all = "lowercase")]
pub enum Provider {
    Claude,
    Openai,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "TEXT", rename_all = "snake_case")]
pub enum Protocol {
    Messages,
    Responses,
    ChatCompletions,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub protocol: Protocol,
    pub id: String,
    pub name: String,
    pub provider: Provider,
    pub base_url: String,
    pub enabled: bool,
    pub revision: i64,
    pub destination_revision: i64,
    pub shared_key_id: Option<String>,
}
#[derive(Serialize, Deserialize, sqlx::FromRow, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub harness: Option<Harness>,
    pub agent_id: String,
    pub connection_id: String,
    pub key_id: String,
    pub destination_revision: i64,
    pub model: String,
    pub effort: Option<String>,
    pub max_turns: i64,
    pub seconds: i64,
    pub budget: Option<f64>,
    pub enabled: bool,
    pub levels: Json<Vec<String>>,
}
#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct Key {
    id: String,
    name: String,
    private_owner: Option<String>,
    version: i64,
    revoked: bool,
    #[serde(skip)]
    ciphertext: Option<String>,
    #[serde(skip)]
    operation_id: String,
    #[serde(skip)]
    recovery_key_id: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewKey {
    id: Uuid,
    name: String,
    private_owner: Option<String>,
    version: i64,
    ciphertext: String,
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Change {
    Connection {
        id: Uuid,
        name: String,
        provider: Provider,
        #[serde(skip_serializing_if = "Option::is_none")]
        protocol: Option<Protocol>,
        base_url: String,
        enabled: bool,
        shared_key_id: Option<Uuid>,
        key: Option<NewKey>,
    },
    Remove {
        id: Uuid,
    },
    Key(NewKey),
    Environment(NewKey),
    EnvironmentRevoke {
        id: Uuid,
    },
    EnvironmentGrant {
        id: Uuid,
        agent_id: String,
        runner_id: Uuid,
        variable: String,
        grant: bool,
    },
    Grant {
        id: Uuid,
        agent_id: String,
        grant: bool,
    },
    Revoke {
        id: Uuid,
    },
    Approve {
        id: Uuid,
        connection_id: Uuid,
        destination_revision: i64,
    },
    Price(pricing::Edit),
    Support {
        connection_id: Uuid,
        model: String,
        levels: Vec<String>,
    },
    Direct {
        agent_id: String,
        connection_id: Uuid,
        model: String,
        effort: Option<String>,
        max_turns: i64,
        seconds: i64,
        #[serde(default = "default_enabled")]
        enabled: bool,
        #[serde(
            default,
            deserialize_with = "present_value",
            skip_serializing_if = "Option::is_none"
        )]
        start_mode: Option<crate::tickets::start::Mode>,
        #[serde(
            default,
            deserialize_with = "present_value",
            skip_serializing_if = "Option::is_none"
        )]
        expected_start_mode_revision: Option<i64>,
    },
    Binding {
        #[serde(skip_serializing_if = "Option::is_none")]
        harness: Option<Harness>,
        agent_id: String,
        connection_id: Uuid,
        key_id: Uuid,
        model: String,
        effort: Option<String>,
        max_turns: i64,
        seconds: i64,
        budget: f64,
        enabled: bool,
        #[serde(default)]
        levels: Vec<String>,
        #[serde(
            default,
            deserialize_with = "present_value",
            skip_serializing_if = "Option::is_none"
        )]
        start_mode: Option<crate::tickets::start::Mode>,
        #[serde(
            default,
            deserialize_with = "present_value",
            skip_serializing_if = "Option::is_none"
        )]
        expected_start_mode_revision: Option<i64>,
    },
    Off {
        agent_id: String,
    },
}
pub(crate) fn present_value<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}
fn default_enabled() -> bool {
    true
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Edit {
    operation_id: Uuid,
    expected_revision: i64,
    #[serde(flatten)]
    change: Change,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lookup {
    agent_id: String,
    key_id: Uuid,
    connection_id: Uuid,
    model: String,
}

impl Edit {
    pub(crate) fn permits_bearer(&self, relay: bool) -> bool {
        matches!(
            self.change,
            Change::Price(_)
                | Change::Support { .. }
                | Change::Direct { .. }
                | Change::Binding { .. }
                | Change::Off { .. }
        ) || (relay
            && matches!(
                self.change,
                Change::Grant { .. } | Change::EnvironmentGrant { .. } | Change::Remove { .. }
            ))
    }
}

pub fn owner(p: &Principal) -> Result<&str> {
    match p {
        Principal::Owner { owner_id } => Ok(owner_id),
        _ => Err(Error("owner-required")),
    }
}
pub(crate) fn label(value: &str) -> Result<&str> {
    if value.trim().is_empty() || value.len() > 200 || value.chars().any(char::is_control) {
        Err(Error("invalid-input"))
    } else {
        Ok(value.trim())
    }
}
pub(crate) fn url(value: &str) -> Result<&str> {
    checked_url(value, false)?;
    Ok(value)
}
pub(crate) fn portable_url(value: &str) -> Result<url::Url> {
    checked_url(value, true)
}
fn checked_url(value: &str, portable: bool) -> Result<url::Url> {
    let authority = match value.split_once("://") {
        Some(("https", rest)) => rest,
        Some(("http", rest)) if portable => rest,
        _ => return Err(Error("invalid-url")),
    };
    if value.len() > 2048
        || authority
            .split('/')
            .next()
            .is_none_or(|host| host.is_empty() || host.contains('@'))
        || value.chars().any(|c| c.is_whitespace() || c.is_control())
        || value.contains('\\')
    {
        return Err(Error("invalid-url"));
    }
    let parsed = url::Url::parse(value).map_err(|_| Error("invalid-url"))?;
    if parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(Error("invalid-url"));
    }
    Ok(parsed)
}
async fn agent(db: &mut SqliteConnection, id: &str) -> Result<()> {
    if !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?)")
        .bind(id)
        .fetch_one(db)
        .await?
    {
        return Err(Error("key-access-denied"));
    }
    Ok(())
}
pub async fn connection(db: &mut SqliteConnection, id: &str) -> Result<Connection> {
    sqlx::query_as("SELECT * FROM provider_connections WHERE id=?")
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or(Error("not-found"))
}
async fn key(db: &mut SqliteConnection, id: &str) -> Result<Key> {
    sqlx::query_as("SELECT * FROM provider_keys WHERE id=? AND NOT revoked")
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or(Error("key-access-denied"))
}
pub(crate) async fn retire_key(
    db: &mut SqliteConnection,
    id: &str,
) -> std::result::Result<(), sqlx::Error> {
    sqlx::query("UPDATE provider_keys SET revoked=1,ciphertext=NULL WHERE id=?")
        .bind(id)
        .execute(&mut *db)
        .await?;
    sqlx::query("DELETE FROM provider_grants WHERE key_id=?")
        .bind(id)
        .execute(&mut *db)
        .await?;
    sqlx::query("DELETE FROM provider_approvals WHERE key_id=?")
        .bind(id)
        .execute(&mut *db)
        .await?;
    sqlx::query(
        "UPDATE provider_connections SET shared_key_id=NULL,
        revision=(SELECT revision+1 FROM hive_runtime) WHERE shared_key_id=?",
    )
    .bind(id)
    .execute(&mut *db)
    .await?;
    release_unused_key(db).await
}

pub(super) async fn release_unused_key(db: &mut SqliteConnection) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE hive_runtime SET recovery_key_id=NULL
        WHERE NOT EXISTS (SELECT 1 FROM provider_keys WHERE NOT revoked)
        AND NOT EXISTS (SELECT 1 FROM environment_secrets WHERE NOT revoked)",
    )
    .execute(db)
    .await?;
    Ok(())
}

pub async fn binding(db: &mut SqliteConnection, agent: &str) -> Result<Binding> {
    sqlx::query_as("SELECT * FROM effective_bindings WHERE agent_id=?")
        .bind(agent)
        .fetch_optional(db)
        .await?
        .ok_or(Error("unconfigured"))
}

#[derive(sqlx::FromRow)]
pub struct State {
    pub installation_id: String,
    pub paused: bool,
    pub revision: i64,
    pub vault_id: String,
    pub company_id: String,
    pub recovery_key_id: Option<String>,
}
pub async fn state(db: &mut SqliteConnection) -> Result<State> {
    sqlx::query_as("SELECT h.*,c.id company_id FROM hive_runtime h CROSS JOIN companies c")
        .fetch_optional(db)
        .await?
        .ok_or(Error("workspace-not-set-up"))
}
fn context(state: &State, k: &Key) -> Value {
    json!({
        "vaultId":state.vault_id,
        "companyId":state.company_id,
        "secretId":k.id,
        "privateOwner":k.private_owner,
        "version":k.version,
        "operationId":k.operation_id,
        "recoveryKeyId":k.recovery_key_id,
    })
}
async fn permission(
    db: &mut SqliteConnection,
    agent_id: &str,
    key_id: &str,
    c: &Connection,
) -> Result<Key> {
    permitted_key(db, agent_id, key_id, c, true).await
}

async fn permitted_key(
    db: &mut SqliteConnection,
    agent_id: &str,
    key_id: &str,
    c: &Connection,
    with_ciphertext: bool,
) -> Result<Key> {
    if !c.enabled {
        return Err(Error("connection-disabled"));
    }
    // Readiness inspects metadata only. Never materialize ciphertext while projecting a queue.
    let k = if with_ciphertext {
        key(db, key_id).await?
    } else {
        sqlx::query_as::<_,Key>("SELECT id,name,private_owner,version,revoked,NULL AS ciphertext,operation_id,recovery_key_id
             FROM provider_keys WHERE id=? AND NOT revoked AND ciphertext IS NOT NULL")
            .bind(key_id).fetch_optional(&mut *db).await?.ok_or(Error("key-access-denied"))?
    };
    let granted = match &k.private_owner {
        Some(id) => id == agent_id,
        None => {
            sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM provider_grants WHERE key_id=? AND agent_id=?)",
            )
            .bind(key_id)
            .bind(agent_id)
            .fetch_one(&mut *db)
            .await?
        }
    };
    if !granted {
        return Err(Error("key-access-denied"));
    }
    if !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM provider_approvals WHERE key_id=? AND connection_id=? AND
         destination_revision=?)",
    )
    .bind(key_id)
    .bind(&c.id)
    .bind(c.destination_revision)
    .fetch_one(db)
    .await?
    {
        return Err(Error("destination-unapproved"));
    }
    Ok(k)
}

pub(crate) fn model_id(model: &str) -> Result<()> {
    label(model)?;
    if model.starts_with('-')
        || matches!(model, "." | "..")
        || !model
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.:/@".contains(&c))
    {
        return Err(Error("invalid-input"));
    }
    Ok(())
}

fn check_levels(levels: &[String], provider: &Provider) -> Result<()> {
    if levels.iter().collect::<HashSet<_>>().len() != levels.len()
        || levels.iter().any(|v| {
            !matches!(v.as_str(), "low" | "medium" | "high" | "xhigh")
                && !(*provider == Provider::Claude && v == "max")
                && !(*provider == Provider::Openai && matches!(v.as_str(), "none" | "minimal"))
        })
    {
        return Err(Error("unsupported-effort"));
    }
    Ok(())
}

#[derive(sqlx::FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
struct Capability {
    connection_id: String,
    destination_revision: i64,
    model: String,
    levels: Json<Vec<String>>,
    verified: bool,
}

async fn capability(
    db: &mut SqliteConnection,
    c: &Connection,
    model: &str,
) -> Result<Option<Capability>> {
    Ok(sqlx::query_as("SELECT * FROM model_capabilities WHERE connection_id=? AND destination_revision=? AND model=?")
        .bind(&c.id).bind(c.destination_revision).bind(model).fetch_optional(db).await?)
}

async fn validate(db: &mut SqliteConnection, b: &Binding, c: &Connection) -> Result<()> {
    match (b.harness, c.protocol) {
        (Some(Harness::Claude), Protocol::Messages)
        | (Some(Harness::Codex), Protocol::Responses) => {}
        (None, _) => return Err(Error("native-review-required")),
        _ => return Err(Error("incompatible-protocol")),
    }
    model_id(&b.model)?;
    let portable = crate::portable::active(db).await?;
    if !(1..=10000).contains(&b.max_turns)
        || !(1..=86400).contains(&b.seconds)
        || b.budget.is_some_and(|v| v <= 0. || !v.is_finite())
        || b.budget.is_none() != portable
    {
        return Err(Error("invalid-limits"));
    }
    check_levels(&b.levels, &c.provider)?;
    // Catalog entries describe model support. Only the protocol constrains the owner's choice.
    check_levels(b.effort.as_slice(), &c.provider)
}

pub struct Access {
    pub destination_revision: i64,
    pub provider: Provider,
    pub price: Option<pricing::Price>,
    pub version: i64,
    pub revision: i64,
    pub payload: Value,
}
pub(crate) async fn check_binding(db: &mut SqliteConnection, b: &Binding) -> Result<()> {
    admission(db, b, false).await.map(|_| ())
}

pub async fn authorize(db: &mut SqliteConnection, b: &Binding) -> Result<Access> {
    admission(db, b, true).await
}

async fn admission(
    db: &mut SqliteConnection,
    b: &Binding,
    with_ciphertext: bool,
) -> Result<Access> {
    let state = state(db).await?;
    if state.paused {
        return Err(Error("paused"));
    }
    if !b.enabled {
        return Err(Error("automation-off"));
    }
    let c = connection(db, &b.connection_id).await?;
    if c.destination_revision != b.destination_revision {
        return Err(Error("destination-unapproved"));
    }
    if crate::portable::active(db).await? {
        crate::portable::settled(db).await?;
        validate(db, b, &c).await?;
        if b.key_id != c.id || !c.enabled || !crate::portable::allowed(db, &c.id, &b.model).await? {
            return Err(Error("model-not-allowed"));
        }
        return Ok(Access {
            destination_revision: c.destination_revision,
            provider: c.provider,
            price: None,
            version: c.destination_revision,
            revision: c.revision,
            payload: Value::Null,
        });
    }
    let k = permitted_key(db, &b.agent_id, &b.key_id, &c, with_ciphertext).await?;
    if state.recovery_key_id.as_ref() != Some(&k.recovery_key_id) {
        return Err(Error("recovery-key-mismatch"));
    }
    validate(db, b, &c).await?;
    let price = Some(pricing::for_binding(db, b).await?);
    url(&c.base_url)?;
    Ok(Access {
        destination_revision: c.destination_revision,
        provider: c.provider,
        price,
        version: k.version,
        revision: c.revision,
        payload: if with_ciphertext {
            json!({"context":context(&state,&k),"baseUrl":c.base_url,"ciphertext":k.ciphertext})
        } else {
            Value::Null
        },
    })
}

pub async fn read(pool: &SqlitePool, p: &Principal) -> Result<Value> {
    read_catalog(pool, p, None).await
}

pub(crate) async fn read_catalog(
    pool: &SqlitePool,
    p: &Principal,
    portal: Option<&crate::portable::Host>,
) -> Result<Value> {
    owner(p)?;
    let status = match Adapter::configured() {
        Some(a) => a.status().await.ok(),
        None => None,
    };
    let mut tx = pool.begin().await?;
    let s = state(&mut tx).await?;
    let status = status.filter(|v| v.matches_recovery_key(s.recovery_key_id.as_deref()));
    let connections =
        sqlx::query_as::<_, Connection>("SELECT * FROM provider_connections ORDER BY name,id")
            .fetch_all(&mut *tx)
            .await?;
    let mut keys = vec![];
    for k in sqlx::query_as::<_, Key>("SELECT id,name,private_owner,version,revoked,NULL AS ciphertext,operation_id,recovery_key_id
        FROM provider_keys ORDER BY name,id")
        .fetch_all(&mut *tx)
        .await?
    {
        let grants = sqlx::query_scalar::<_, String>(
            "SELECT agent_id FROM provider_grants WHERE key_id=? ORDER BY agent_id",
        )
        .bind(&k.id)
        .fetch_all(&mut *tx)
        .await?;
        let approved = sqlx::query_as::<_,(String,i64)>("SELECT connection_id, destination_revision FROM provider_approvals WHERE key_id=? ORDER
             BY connection_id").bind(&k.id).fetch_all(&mut *tx).await?.into_iter().map(|(id,rev)|json!({"connectionId":id,"destinationRevision":rev})).collect::<Vec<_>>();
        let mut item = json!(k);
        item["grants"] = json!(grants);
        item["approved"] = json!(approved);
        keys.push(item);
    }
    let portable = crate::portable::active(&mut tx).await?;
    let capabilities: Vec<Value> = if portable {
        // Retain unlisted restrictions in storage but expose only currently listed/allowed IDs.
        let rows=sqlx::query_as::<_,(String,i64,Protocol,String,Option<Json<Vec<String>>>,Option<bool>)>(
            "WITH ids AS (SELECT p.connection_id,a.value AS model FROM portable_providers p,json_each(p.allowed) a
              UNION SELECT p.connection_id,d.value FROM portable_providers p,json_each(p.discovered) d)
             SELECT c.id,c.destination_revision,c.protocol,ids.model,m.levels,m.verified
             FROM ids JOIN provider_connections c ON c.id=ids.connection_id
             LEFT JOIN model_capabilities m ON m.connection_id=c.id AND m.destination_revision=c.destination_revision AND m.model=ids.model
             WHERE c.enabled ORDER BY ids.model,c.id").fetch_all(&mut *tx).await?;
        rows.into_iter().map(|(id,rev,protocol,model,levels,verified)| {
            let e=crate::portable::capabilities::resolve(protocol,&model,
                levels.as_ref().zip(verified).map(|(l,v)|(l.as_slice(),v)));
            json!({"connectionId":id,"destinationRevision":rev,"model":model,"levels":e.levels,"verified":e.verified(),"source":e.source})
        }).collect()
    } else {
        sqlx::query_as::<_,Capability>("SELECT m.* FROM model_capabilities m JOIN provider_connections c ON m.connection_id=c.id AND m.destination_revision=c.destination_revision ORDER BY m.model")
            .fetch_all(&mut *tx).await?.into_iter().map(|row| json!(row)).collect()
    };
    let environment = sqlx::query_as::<_, Key>(
        "SELECT id,name,private_owner,version,revoked,NULL AS ciphertext,operation_id,recovery_key_id
         FROM environment_secrets WHERE NOT revoked ORDER BY name,id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let environment_grants=sqlx::query_as::<_,(String,String,String,String)>("SELECT secret_id,agent_id,runner_id,variable FROM environment_grants ORDER BY agent_id,variable")
        .fetch_all(&mut *tx).await?.into_iter().map(|(id,agent_id,runner_id,variable)|json!({"id":id,"agentId":agent_id,"runnerId":runner_id,"variable":variable})).collect::<Vec<_>>();
    let runners = sqlx::query_as::<_, (String, String)>(
        "SELECT id,name FROM remote_runners WHERE token_digest IS NOT NULL ORDER BY name,id",
    )
    .fetch_all(&mut *tx)
    .await?
    .into_iter()
    .map(|(id, name)| json!({"id":id,"name":name}))
    .collect::<Vec<_>>();
    let catalogs = sqlx::query_as::<_,(String,String,Json<Vec<String>>,bool,Option<String>)>(
        "SELECT m.connection_id,m.key_id,m.models,m.stale,m.stale_reason FROM model_catalogs m
         JOIN provider_keys k ON k.id=m.key_id AND k.version=m.key_version AND NOT k.revoked
         JOIN provider_connections c ON c.id=m.connection_id AND c.protocol=m.protocol
            AND c.destination_revision=m.destination_revision
         JOIN provider_approvals a ON a.key_id=k.id AND a.connection_id=c.id
            AND a.destination_revision=c.destination_revision ORDER BY c.id,k.id"
    ).fetch_all(&mut *tx).await?.into_iter().map(|(connection,key,models,stale,reason)|
        json!({"connectionId":connection,"keyId":key,"models":models.0,"stale":stale,"staleReason":reason})
    ).collect::<Vec<_>>();
    let prices = pricing::read(&mut tx).await?;
    let hints = portal
        .map(crate::portable::Host::key_hints)
        .unwrap_or_default();
    let configured = sqlx::query_as::<_, (
        String, String, Option<Vec<u8>>, Json<Vec<String>>, Option<Json<Vec<String>>>, Json<Vec<String>>,
    )>("SELECT p.connection_id,p.auth,CASE WHEN c.enabled THEN p.verifier END,p.allowed,p.discovered,
           (SELECT json_group_array(m.model ORDER BY m.position) FROM eligible_models m WHERE m.connection_id=p.connection_id)
        FROM portable_providers p JOIN provider_connections c ON c.id=p.connection_id
        WHERE c.enabled OR p.review_denied")
        .fetch_all(&mut *tx).await?.into_iter()
        .map(|(id, auth, verifier, allowed, models, eligible)| {
            let mut item = json!({"id":id,"auth":auth,"allowedModels":allowed,"models":models,"eligibleModels":eligible});
            if let Some(hint) = verifier.and_then(|proof| hints.get(&proof)) {
                item["keyHint"] = json!(hint);
            }
            item
        }).collect::<Vec<_>>();
    let available = status.is_some() || (portable && crate::portable::online(&mut tx).await?);
    let mut bindings = vec![];
    for b in sqlx::query_as::<_, Binding>("SELECT * FROM effective_bindings ORDER BY agent_id")
        .fetch_all(&mut *tx)
        .await?
    {
        let mut item = json!(b);
        let withdrawal = if portable && !b.enabled {
            crate::portable::binding_withdrawal(&mut tx, &b.agent_id).await?
        } else {
            None
        };
        let reason = match check_binding(&mut tx, &b).await {
            Ok(_) if !available => Some("runner-offline"),
            Ok(_) => None,
            Err(e) if e.status().is_server_error() => return Err(e),
            Err(e) => Some(e.0),
        };
        item["reason"] = json!(
            withdrawal
                .map(crate::portable::BindingWithdrawal::cause)
                .or(reason)
        );
        bindings.push(item);
    }
    tx.commit().await?;
    Ok(json!({
        "companyId":s.company_id,
        "vaultId":s.vault_id,
        "revision":s.revision,
        "paused":s.paused,
        "runnerAvailable":available,"portable":portable,"configured":configured,
        "publicKey":status.as_ref().map(|v|&v.public_key),
        "recoveryKeyId":status.as_ref().map(|v|&v.key_id),
        "connections":connections,
        "keys":keys,
        "bindings":bindings,
        "environment":environment,
        "environmentGrants":environment_grants,
        "enrolled":runners,
        "catalogs":catalogs,
        "capabilities":capabilities,
        "prices":prices,
    }))
}

fn secret_context(s: &State, k: &Key, environment: bool) -> Value {
    let mut ctx = context(s, k);
    if environment {
        ctx["purpose"] = json!("session-environment");
    }
    ctx
}

async fn validate_envelope(adapter: &Adapter, s: &State, k: &Key, environment: bool) -> Result<()> {
    let ciphertext = k.ciphertext.as_ref().ok_or(Error("invalid-envelope"))?;
    let proof:Value=adapter.call("validate",Some(&json!({"context":secret_context(s,k,environment),"ciphertext":ciphertext,"installationId":s.installation_id}))).await?;
    if proof["digest"] != db::sha256_hex(ciphertext.as_bytes())
        || proof["operationId"] != k.operation_id
        || proof["installationId"] != s.installation_id
    {
        return Err(Error("invalid-envelope"));
    }
    Ok(())
}
pub async fn verify_keys(pool: &SqlitePool) -> std::result::Result<(), &'static str> {
    let keys = sqlx::query_as::<_, Key>("SELECT * FROM provider_keys WHERE NOT revoked")
        .fetch_all(pool)
        .await
        .map_err(|_| "storage-failed")?;
    let secrets = sqlx::query_as::<_, Key>("SELECT * FROM environment_secrets WHERE NOT revoked")
        .fetch_all(pool)
        .await
        .map_err(|_| "storage-failed")?;
    if keys.is_empty() && secrets.is_empty() {
        return Ok(());
    }
    let adapter = Adapter::configured().ok_or("runner-offline")?;
    let status = adapter.status().await?;
    let mut db = pool.acquire().await.map_err(|_| "storage-failed")?;
    let s = state(&mut db).await.map_err(|e| e.0)?;
    for (k, environment) in keys
        .into_iter()
        .map(|k| (k, false))
        .chain(secrets.into_iter().map(|k| (k, true)))
    {
        if k.recovery_key_id != status.key_id {
            return Err("recovery-key-mismatch");
        }
        validate_envelope(&adapter, &s, &k, environment)
            .await
            .map_err(|e| e.0)?;
    }
    Ok(())
}

pub async fn lookup(
    pool: &SqlitePool,
    p: &Principal,
    input: Lookup,
    op: &Operation,
) -> Result<Value> {
    owner(p)?;
    let adapter = Adapter::configured().ok_or(Error("runner-offline"))?;
    let status = adapter.status().await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let s = state(&mut tx).await?;
    if s.recovery_key_id.as_ref() != Some(&status.key_id) {
        return Err(Error("recovery-key-mismatch"));
    }
    if s.paused {
        return Err(Error("paused"));
    }
    let c = connection(&mut tx, &input.connection_id.to_string()).await?;
    let k = permission(&mut tx, &input.agent_id, &input.key_id.to_string(), &c).await?;
    if c.provider != Provider::Claude {
        return Err(Error("lookup-unsupported"));
    }
    if s.recovery_key_id.as_ref() != Some(&k.recovery_key_id) {
        return Err(Error("recovery-key-mismatch"));
    }
    model_id(&input.model)?;
    let operation = &op.id;
    let admission =
        sqlx::query("INSERT INTO change_log(kind,subject) VALUES('provider.discovery',?)")
            .bind(
                json!([
                    operation,
                    input.agent_id,
                    c.id,
                    c.destination_revision,
                    k.id,
                    k.version,
                    input.model
                ])
                .to_string(),
            )
            .execute(&mut *tx)
            .await?
            .last_insert_rowid();
    let request = json!({
        "operationId":operation,
        "connectionId":c.id,
        "agentId":input.agent_id,
        "destinationRevision":c.destination_revision,
        "model":label(&input.model)?,
        "baseUrl":url(&c.base_url)?,
        "context":context(&s,&k),
        "ciphertext":k.ciphertext,
    });
    tx.commit().await?;
    #[derive(Deserialize)]
    struct Model {
        levels: Vec<String>,
    }
    crate::diagnostics::runtime_event!(op,tracing::Level::INFO,event="provider.discovery",adapter="claude",operationId=%operation,
        connectionId=%c.id,agentId=%input.agent_id,keyId=%k.id,keyVersion=k.version,destinationRevision=c.destination_revision,
        outcome="authorized",admitted=true,committed=true);
    let model: Model = adapter.call("model", Some(&request)).await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let current = state(&mut tx).await?;
    let destination = connection(&mut tx, &c.id).await?;
    // Another lookup can supersede this response without changing the owner's settings revision.
    let superseded = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM change_log WHERE seq>? AND kind='provider.discovery'
         AND subject->>'$[2]'=? AND subject->>'$[3]'=? AND subject->>'$[6]'=?)",
    )
    .bind(admission)
    .bind(&c.id)
    .bind(c.destination_revision)
    .bind(&input.model)
    .fetch_one(&mut *tx)
    .await?;
    if superseded
        || current.paused
        || current.installation_id != s.installation_id
        || current.revision != s.revision
        || destination.destination_revision != c.destination_revision
        || permission(&mut tx, &input.agent_id, &k.id, &destination)
            .await?
            .version
            != k.version
    {
        return Err(Error("stale-revision"));
    }
    check_levels(&model.levels, &c.provider)?;
    sqlx::query(
        "INSERT INTO model_capabilities(connection_id,destination_revision,model,levels) VALUES(?,?,?,?) ON CONFLICT(connection_id,
         destination_revision, model) DO UPDATE SET levels=excluded.levels,verified=1",
    )
    .bind(c.id)
    .bind(c.destination_revision)
    .bind(input.model.trim())
    .bind(Json(&model.levels))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(json!({"levels":model.levels}))
}

async fn save(
    db: &mut SqliteConnection,
    change: Change,
    revision: i64,
) -> Result<Option<pricing::Saved>> {
    match change {
        Change::Connection {
            id,
            name,
            provider,
            protocol,
            base_url,
            enabled,
            shared_key_id,
            key: inline,
        } => {
            let id = id.to_string();
            let protocol = protocol.unwrap_or(match provider {
                Provider::Claude => Protocol::Messages,
                Provider::Openai => Protocol::ChatCompletions,
            });
            if (provider == Provider::Claude) != (protocol == Protocol::Messages) {
                return Err(Error("invalid-input"));
            }
            let shared = shared_key_id
                .or_else(|| inline.as_ref().map(|key| key.id))
                .map(|id| id.to_string());
            if let Some(k) = &shared
                && key(db, k).await?.private_owner.is_some()
            {
                return Err(Error("key-access-denied"));
            }
            let old =
                sqlx::query_as::<_, Connection>("SELECT * FROM provider_connections WHERE id=?")
                    .bind(&id)
                    .fetch_optional(&mut *db)
                    .await?;
            let destination = if let Some(c) = old
                && c.base_url == base_url
                && c.provider == provider
                && c.protocol == protocol
            {
                c.destination_revision
            } else {
                sqlx::query("DELETE FROM provider_approvals WHERE connection_id=?")
                    .bind(&id)
                    .execute(&mut *db)
                    .await?;
                revision
            };
            sqlx::query("INSERT INTO provider_connections(id, name, provider, base_url, enabled, revision,
                 destination_revision, shared_key_id, protocol) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO
                 UPDATE SET name=excluded.name, provider=excluded.provider, base_url=excluded.base_url,
                 enabled=excluded.enabled, revision=excluded.revision,
                 destination_revision=excluded.destination_revision,
                 shared_key_id=excluded.shared_key_id, protocol=excluded.protocol")
    .bind(id).bind(label(&name)?).bind(provider).bind(url(&base_url)?).bind(enabled).bind(revision).bind(destination).bind(shared).bind(protocol).execute(db).await?;
        }
        Change::Remove { id } => {
            let id = id.to_string();
            if sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM agent_bindings WHERE connection_id=?)",
            )
            .bind(&id)
            .fetch_one(&mut *db)
            .await?
            {
                return Err(Error("connection-in-use"));
            }
            if sqlx::query("DELETE FROM provider_connections WHERE id=?")
                .bind(id)
                .execute(db)
                .await?
                .rows_affected()
                == 0
            {
                return Err(Error("not-found"));
            }
        }
        Change::Key(_) => {}
        Change::Price(price) => return pricing::save(db, price, revision).await.map(Some),
        Change::Support {
            connection_id,
            model,
            levels,
        } => {
            let c = connection(db, &connection_id.to_string()).await?;
            model_id(&model)?;
            check_levels(&levels, &c.provider)?;
            if capability(db, &c, &model)
                .await?
                .is_some_and(|record| record.verified)
            {
                return Err(Error("verified-model"));
            }
            sqlx::query("INSERT INTO model_capabilities VALUES(?,?,?,?,0) ON CONFLICT(connection_id,destination_revision,model)
                DO UPDATE SET levels=excluded.levels")
                .bind(c.id).bind(c.destination_revision).bind(model).bind(Json(levels)).execute(db).await?;
        }
        Change::Grant {
            id,
            agent_id,
            grant,
        } => {
            let id = id.to_string();
            if key(db, &id).await?.private_owner.is_some() {
                return Err(Error("key-access-denied"));
            }
            agent(db, &agent_id).await?;
            sqlx::query(if grant {
                "INSERT OR IGNORE INTO provider_grants(key_id,agent_id) VALUES(?,?)"
            } else {
                "DELETE FROM provider_grants WHERE key_id=? AND agent_id=?"
            })
            .bind(id)
            .bind(agent_id)
            .execute(db)
            .await?;
        }
        Change::Approve {
            id,
            connection_id,
            destination_revision,
        } => {
            key(db, &id.to_string()).await?;
            let c = connection(db, &connection_id.to_string()).await?;
            if !c.enabled || c.destination_revision != destination_revision {
                return Err(Error("destination-unapproved"));
            }
            sqlx::query(
                "INSERT INTO provider_approvals VALUES(?,?,?) ON CONFLICT(key_id, connection_id) DO
                 UPDATE SET destination_revision=excluded.destination_revision",
            )
            .bind(id.to_string())
            .bind(c.id)
            .bind(destination_revision)
            .execute(db)
            .await?;
        }
        Change::Environment(_) => {}
        Change::EnvironmentRevoke { id } => {
            if sqlx::query("UPDATE environment_secrets SET revoked=1,ciphertext=NULL WHERE id=? AND NOT revoked")
                .bind(id.to_string()).execute(&mut *db).await?.rows_affected()!=1 {return Err(Error("not-found"));}
            release_unused_key(db).await?;
        }
        Change::EnvironmentGrant {
            id,
            agent_id,
            runner_id,
            variable,
            grant,
        } => {
            agent(db, &agent_id).await?;
            if !safe_variable(&variable) {
                return Err(Error("invalid-input"));
            }
            let runner = runner_id.to_string();
            let secret = id.to_string();
            if grant {
                if !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM environment_secrets s,remote_runners r WHERE s.id=? AND NOT s.revoked AND r.id=? AND r.token_digest IS NOT NULL)")
                    .bind(&secret).bind(&runner).fetch_one(&mut *db).await? {return Err(Error("session-access-denied"));}
                if sqlx::query("INSERT OR IGNORE INTO environment_grants(agent_id,runner_id,secret_id,variable,revision)
                    SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS(SELECT 1 FROM environment_grants WHERE agent_id=?1 AND runner_id<>?2)
                    AND (SELECT count(*) FROM environment_grants WHERE agent_id=?1)<16")
                    .bind(agent_id).bind(runner).bind(secret).bind(variable).bind(revision).execute(db).await?.rows_affected()!=1 {return Err(Error("binding-conflict"));}
            } else if sqlx::query("DELETE FROM environment_grants WHERE agent_id=? AND runner_id=? AND secret_id=? AND variable=?")
                .bind(agent_id).bind(runner).bind(secret).bind(variable).execute(db).await?.rows_affected()!=1 {return Err(Error("not-found"));}
        }
        Change::Revoke { id } => {
            let id = id.to_string();
            key(db, &id).await?;
            retire_key(db, &id).await?;
        }
        Change::Direct {
            agent_id,
            connection_id,
            model,
            effort,
            max_turns,
            seconds,
            enabled,
            start_mode,
            expected_start_mode_revision,
        } => {
            agent(db, &agent_id).await?;
            let c = connection(db, &connection_id.to_string()).await?;
            let harness = if c.protocol == Protocol::Messages {
                Harness::Claude
            } else {
                Harness::Codex
            };
            let b = Binding {
                harness: Some(harness),
                agent_id,
                connection_id: c.id.clone(),
                key_id: c.id.clone(),
                destination_revision: c.destination_revision,
                model,
                effort,
                max_turns,
                seconds,
                budget: None,
                enabled,
                levels: Json(vec![]),
            };
            validate(db, &b, &c).await?;
            if !c.enabled || !crate::portable::allowed(db, &c.id, &b.model).await? {
                return Err(Error("model-not-allowed"));
            }
            crate::tickets::start::set_binding_mode(
                db,
                &b.agent_id,
                start_mode,
                expected_start_mode_revision,
            )
            .await?;
            sqlx::query("INSERT INTO portable_bindings(agent_id,connection_id,destination_revision,model,effort,enabled,harness,max_turns,seconds) VALUES(?,?,?,?,?,?,?,?,?)
             ON CONFLICT(agent_id) DO UPDATE SET connection_id=excluded.connection_id,destination_revision=excluded.destination_revision,model=excluded.model,effort=excluded.effort,enabled=excluded.enabled,harness=excluded.harness,max_turns=excluded.max_turns,seconds=excluded.seconds,invalidated_reason=NULL")
              .bind(b.agent_id).bind(c.id).bind(c.destination_revision).bind(b.model).bind(b.effort).bind(enabled).bind(harness).bind(max_turns).bind(seconds).execute(db).await?;
        }
        Change::Binding {
            harness,
            agent_id,
            connection_id,
            key_id,
            model,
            effort,
            max_turns,
            seconds,
            budget,
            enabled,
            levels,
            start_mode,
            expected_start_mode_revision,
        } => {
            agent(db, &agent_id).await?;
            let c = connection(db, &connection_id.to_string()).await?;
            permission(db, &agent_id, &key_id.to_string(), &c).await?;
            let b = Binding {
                harness,
                agent_id,
                connection_id: c.id.clone(),
                key_id: key_id.to_string(),
                destination_revision: c.destination_revision,
                model,
                effort,
                max_turns,
                seconds,
                budget: Some(budget),
                enabled,
                levels: Json(levels),
            };
            validate(db, &b, &c).await?;
            if b.enabled {
                pricing::for_binding(db, &b).await?;
            }
            crate::tickets::start::set_binding_mode(
                db,
                &b.agent_id,
                start_mode,
                expected_start_mode_revision,
            )
            .await?;
            sqlx::query(
                "INSERT INTO agent_bindings(agent_id,connection_id,key_id,destination_revision,model,effort,max_turns,seconds,budget,enabled,levels,harness) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(agent_id) DO
                 UPDATE SET connection_id=excluded.connection_id, key_id=excluded.key_id,
                 destination_revision=excluded.destination_revision, model=excluded.model,
                 effort=excluded.effort, max_turns=excluded.max_turns, seconds=excluded.seconds,
                 budget=excluded.budget, enabled=excluded.enabled, levels=excluded.levels,harness=excluded.harness",
            )
            .bind(b.agent_id)
            .bind(b.connection_id)
            .bind(b.key_id)
            .bind(b.destination_revision)
            .bind(b.model)
            .bind(b.effort)
            .bind(max_turns)
            .bind(seconds)
            .bind(budget)
            .bind(enabled)
            .bind(b.levels)
            .bind(b.harness)
            .execute(db)
            .await?;
        }
        Change::Off { agent_id } => {
            agent(db, &agent_id).await?;
            sqlx::query(if crate::portable::active(db).await? {
                "UPDATE portable_bindings SET enabled=0,invalidated_reason=NULL WHERE agent_id=?"
            } else {
                "UPDATE agent_bindings SET enabled=0 WHERE agent_id=?"
            })
            .bind(agent_id)
            .execute(db)
            .await?;
        }
    }
    Ok(None)
}

pub async fn receipt(pool: &SqlitePool, p: &Principal, id: &str) -> Result<Value> {
    owner(p)?;
    let (revision, status): (i64, String) =
        sqlx::query_as("SELECT revision,status FROM provider_writes WHERE operation_id=?")
            .bind(id)
            .fetch_optional(pool)
            .await?
            .ok_or(Error("not-found"))?;
    match status.as_str() {
        "committed" => Ok(json!({"operationId":id,"revision":revision})),
        "pending" => Err(Error("pending-write")),
        _ => Err(Error("cancelled-write")),
    }
}
pub async fn write(
    pool: &SqlitePool,
    portable: Option<&crate::portable::Host>,
    p: &Principal,
    operation: &Operation,
    input: Edit,
) -> Result<Value> {
    let owner_id = owner(p)?;
    let intent = db::digest(&json!(input).to_string());
    let Edit {
        operation_id,
        expected_revision,
        change,
    } = input;
    let op = operation_id.to_string();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let s = state(&mut tx).await?;
    if let Some((previous, status, revision)) = sqlx::query_as::<_, (Vec<u8>, String, i64)>(
        "SELECT intent,status,revision FROM provider_writes WHERE operation_id=?",
    )
    .bind(&op)
    .fetch_optional(&mut *tx)
    .await?
    {
        if previous != intent {
            return Err(Error("operation-id-conflict"));
        }
        if status != "committed" {
            return Err(Error(if status == "pending" {
                "pending-write"
            } else {
                "cancelled-write"
            }));
        }
        return Ok(json!({"operationId":op,"revision":revision}));
    }
    if s.paused {
        return Err(Error("paused"));
    }
    if s.revision != expected_revision {
        crate::diagnostics::runtime_event!(operation,tracing::Level::WARN,event="provider.settings",
            stage="revision",operationId=%op,ownerId=owner_id,companyId=%s.company_id,
            expectedRevision=expected_revision,observedRevision=s.revision,reason="stale-revision",
            outcome="rejected",committed=false);
        return Err(Error("stale-revision"));
    }
    crate::portable::settled(&mut tx).await?;
    if !matches!(change, Change::Off { .. })
        && crate::portable::active(&mut tx).await? != matches!(change, Change::Direct { .. })
    {
        return Err(Error("configuration-mode-mismatch"));
    }
    let revision = s.revision + 1;
    if let Change::Connection { name, base_url, .. } = &change {
        label(name)?;
        url(base_url)?;
    }
    let environment = matches!(&change, Change::Environment(_));
    let candidate = match &change {
        Change::Environment(key) if key.private_owner.is_none() => Some(key),
        Change::Environment(_) => return Err(Error("invalid-input")),
        Change::Key(key) => Some(key),
        Change::Connection {
            key: Some(k),
            shared_key_id,
            ..
        } => {
            if k.private_owner.is_some()
                || k.version != 1
                || shared_key_id.is_some_and(|id| id != k.id)
            {
                return Err(Error("key-access-denied"));
            }
            Some(k)
        }
        _ => None,
    };
    sqlx::query(
        "INSERT INTO provider_writes(operation_id,revision,intent,status) VALUES(?,?,?,'pending')",
    )
    .bind(&op)
    .bind(revision)
    .bind(intent)
    .execute(&mut *tx)
    .await?;
    let mut affected = Vec::new();
    if let Some(k) = candidate {
        if k.ciphertext.split('.').count() != 5 || k.ciphertext.len() > 32768 {
            return Err(Error("invalid-envelope"));
        }
        label(&k.name)?;
        if let Some(agent_id) = &k.private_owner {
            agent(&mut tx, agent_id).await?
        }
        let existing = sqlx::query_as::<_, Key>(if environment {
            "SELECT * FROM environment_secrets WHERE id=?"
        } else {
            "SELECT * FROM provider_keys WHERE id=?"
        })
        .bind(k.id.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        if existing.as_ref().map_or(1, |v| v.version + 1) != k.version
            || existing.is_some_and(|v| v.revoked || v.private_owner != k.private_owner)
        {
            return Err(Error("key-access-denied"));
        }
        let adapter = Adapter::configured().ok_or(Error("runner-offline"))?;
        tx.commit().await?;
        let verified: Result<Key> = async {
            let status = adapter.status().await?;
            if s.recovery_key_id
                .as_ref()
                .is_some_and(|kid| *kid != status.key_id)
            {
                return Err(Error("recovery-key-mismatch"));
            }
            let candidate = Key {
                id: k.id.to_string(),
                name: k.name.clone(),
                private_owner: k.private_owner.clone(),
                version: k.version,
                revoked: false,
                ciphertext: Some(k.ciphertext.clone()),
                operation_id: op.clone(),
                recovery_key_id: status.key_id,
            };
            validate_envelope(&adapter, &s, &candidate, environment).await?;
            Ok(candidate)
        }
        .await;
        tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let current = state(&mut tx).await?;
        let pending:bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM provider_writes WHERE operation_id=? AND status='pending')").bind(&op).fetch_one(&mut *tx).await?;
        if verified.is_err()
            || !pending
            || current.paused
            || current.revision != s.revision
            || current.installation_id != s.installation_id
        {
            sqlx::query("UPDATE provider_writes SET status='cancelled' WHERE operation_id=? AND status='pending'").bind(&op).execute(&mut *tx).await?;
            tx.commit().await?;
            return Err(verified.err().unwrap_or(Error("stale-revision")));
        }
        let k = verified?;
        if environment {
            affected = affected_attempts(&mut tx, &k.id, None).await?;
        }
        sqlx::query("UPDATE hive_runtime SET recovery_key_id=?")
            .bind(&k.recovery_key_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            if environment {"INSERT INTO environment_secrets(id,name,private_owner,version,ciphertext,operation_id,recovery_key_id)
                VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,name=excluded.name,
                ciphertext=excluded.ciphertext,operation_id=excluded.operation_id"}
            else {"INSERT INTO provider_keys(id, name, private_owner, version, ciphertext, operation_id,
             recovery_key_id) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
             version=excluded.version, name=excluded.name, ciphertext=excluded.ciphertext,
             operation_id=excluded.operation_id"},
        )
        .bind(k.id)
        .bind(k.name)
        .bind(k.private_owner)
        .bind(k.version)
        .bind(k.ciphertext)
        .bind(&op)
        .bind(k.recovery_key_id)
        .execute(&mut *tx)
        .await?;
    }
    match &change {
        Change::EnvironmentRevoke { id } => {
            affected = affected_attempts(&mut tx, &id.to_string(), None).await?
        }
        Change::EnvironmentGrant {
            id,
            agent_id,
            grant: false,
            ..
        } => affected = affected_attempts(&mut tx, &id.to_string(), Some(agent_id)).await?,
        _ => {}
    }
    // This optional trail looks up already-published portable model identity at the
    // exact destination, independent of whether the submitted effort is accepted.
    // A syntactically plausible unsaved model or a raw unknown effort is not telemetry.
    let observed = if let Change::Direct {
        agent_id,
        connection_id,
        model,
        effort,
        ..
    } = &change
        && tracing::enabled!(target:"hive",tracing::Level::WARN)
    {
        let saved: Option<(String, String, String, i64, String, Vec<u8>)> = sqlx::query_as(
            "SELECT a.id,c.id,e.model,c.destination_revision,c.name,p.verifier
                 FROM agents a,provider_connections c JOIN eligible_models e ON e.connection_id=c.id
                 JOIN portable_providers p ON p.connection_id=c.id
                 WHERE a.id=? AND c.id=? AND c.enabled AND e.model=?",
        )
        .bind(agent_id)
        .bind(connection_id.to_string())
        .bind(model)
        .fetch_optional(&mut *tx)
        .await?;
        let effort = match effort.as_deref() {
            None => Some("default"),
            Some("none") => Some("none"),
            Some("minimal") => Some("minimal"),
            Some("low") => Some("low"),
            Some("medium") => Some("medium"),
            Some("high") => Some("high"),
            Some("xhigh") => Some("xhigh"),
            Some("max") => Some("max"),
            Some(_) => None,
        };
        saved.map(|(agent, connection, id, destination, name, proof)| {
            let approved = portable.is_some_and(|h| h.permits_model_log(&name, &proof, &id));
            (
                agent,
                connection,
                approved.then_some(id),
                destination,
                effort,
            )
        })
    } else {
        None
    };
    let price = save(&mut tx, change, revision).await.inspect_err(|e| {
        if matches!(e.0,"unsupported-effort"|"model-not-allowed"|"stale-revision") {
            let vals = observed.as_ref();
            crate::diagnostics::runtime_event!(operation,tracing::Level::WARN,event="provider.settings",
                stage="binding",operationId=%op,ownerId=owner_id,companyId=%s.company_id,
                agentId=vals.map(|v|v.0.as_str()),connectionId=vals.map(|v|v.1.as_str()),
                model=vals.and_then(|v|v.2.as_deref()),omittedModelCount=vals.map(|v|v.2.is_none() as u64),
                destinationRevision=vals.map(|v|v.3),effort=vals.and_then(|v|v.4),
                expectedRevision=expected_revision,observedRevision=s.revision,reason=e.0,outcome="rejected",committed=false);
        }
    })?;
    sqlx::query("UPDATE hive_runtime SET revision=?")
        .bind(revision)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE provider_writes SET status='committed' WHERE operation_id=?")
        .bind(&op)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if let Some((agent, connection, model, destination, effort)) = observed {
        crate::diagnostics::runtime_event!(operation,tracing::Level::INFO,event="provider.settings",
            stage="binding",operationId=%op,ownerId=owner_id,companyId=%s.company_id,agentId=%agent,
            connectionId=%connection,model=model.as_deref(),omittedModelCount=model.is_none() as u64,
            effort,destinationRevision=destination,
            expectedRevision=expected_revision,observedRevision=s.revision,resultingRevision=revision,
            outcome="committed",committed=true);
    } else {
        crate::diagnostics::runtime_event!(operation,tracing::Level::INFO,event="provider.settings",operationId=%op,ownerId=owner_id,companyId=%s.company_id,resultingRevision=revision,outcome="committed",committed=true);
    }
    if !affected.is_empty() {
        crate::workers::release_relays(
            affected.iter().map(|(scope, _)| scope.id.clone()).collect(),
        );
    }
    for (attempt, id) in affected {
        crate::runtime::log_withdrawal(operation, &attempt, &id);
    }
    if let Some(saved) = price {
        saved.record(operation, &op, owner_id, &s.company_id, portable);
    }
    Ok(json!({"operationId":op,"revision":revision}))
}

async fn affected_attempts(
    db: &mut SqliteConnection,
    id: &str,
    agent: Option<&str>,
) -> Result<Vec<(crate::runtime::Scope, String)>> {
    let rows = sqlx::query_as(
        "SELECT r.* FROM runtime_attempts r WHERE status IN ('starting','running')
        AND (?1 IS NULL OR r.agent_id=?1) AND EXISTS(SELECT 1 FROM environment_grants g
        WHERE g.agent_id=r.agent_id AND g.runner_id=r.runner_id AND g.secret_id=?2)",
    )
    .bind(agent)
    .bind(id)
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(|r| (r, id.to_owned())).collect())
}

pub async fn settle(pool: &SqlitePool, p: &Principal, id: Uuid) -> Result<Value> {
    owner(p)?;
    let id = id.to_string();
    cancel_write(&mut *pool.acquire().await?, &id).await?;
    receipt(pool, p, &id).await
}
pub(crate) async fn cancel_write(db: &mut SqliteConnection, id: &str) -> Result<()> {
    sqlx::query(
        "INSERT INTO provider_writes(operation_id,revision,intent,status) VALUES(?,0, x'','cancelled') ON CONFLICT(operation_id) DO
         UPDATE SET status='cancelled' WHERE status='pending' AND NOT EXISTS (SELECT 1 FROM portable_pending WHERE operation_id=excluded.operation_id)",
    )
    .bind(id)
    .execute(db)
    .await?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogRequest {
    connection_id: Uuid,
    key_id: Uuid,
    agent_id: String,
}

#[derive(Deserialize)]
struct CatalogPage {
    models: Vec<String>,
    next: Option<String>,
}

pub async fn catalog(
    pool: &SqlitePool,
    p: &Principal,
    input: CatalogRequest,
    op: &Operation,
) -> Result<Value> {
    owner(p)?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let s = state(&mut tx).await?;
    let c = connection(&mut tx, &input.connection_id.to_string()).await?;
    let k = permission(&mut tx, &input.agent_id, &input.key_id.to_string(), &c).await?;
    if s.paused {
        return Err(Error("paused"));
    }
    if c.protocol == Protocol::ChatCompletions {
        return Err(Error("lookup-unsupported"));
    }
    sqlx::query("INSERT INTO model_catalogs(connection_id,key_id,destination_revision,protocol,key_version,operation_id)
            VALUES(?,?,?,?,?,?) ON CONFLICT(connection_id,key_id) DO UPDATE SET operation_id=excluded.operation_id,stale=1,stale_reason='refresh-interrupted'")
        .bind(&c.id).bind(&k.id).bind(c.destination_revision).bind(c.protocol).bind(k.version).bind(&op.id)
        .execute(&mut *tx).await?;
    sqlx::query("INSERT INTO change_log(kind,subject) VALUES('provider.discovery',?)")
        .bind(
            json!([
                op.id,
                input.agent_id,
                c.id,
                c.destination_revision,
                k.id,
                k.version,
                null
            ])
            .to_string(),
        )
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let mut models = Vec::new();
    let mut page = 0;
    let result: Result<Value> = async {
    let adapter = Adapter::configured().ok_or(Error("runner-offline"))?;
    let status = adapter.status().await?;
    if s.recovery_key_id.as_ref() != Some(&status.key_id) || k.recovery_key_id != status.key_id {
        return Err(Error("recovery-key-mismatch"));
    }
    let mut seen = HashSet::new();
    let mut cursor: Option<String> = None;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
    for index in 1..=16 {
        page=index;
        let request = json!({"context":context(&s,&k),"ciphertext":k.ciphertext,"baseUrl":url(&c.base_url)?,
            "operationId":op.id,"connectionId":c.id,"page":page,"expectedRevision":s.revision,"protocol":c.protocol,"cursor":cursor,"agentId":input.agent_id});
        let result: CatalogPage =
            tokio::time::timeout_at(deadline, adapter.call("models", Some(&request)))
                .await
                .map_err(|_| Error("runner-timeout"))??;
        for id in result.models {
            model_id(&id)?;
            if models.len() >= 4096 || !seen.insert(id.clone()) {
                return Err(Error("invalid-catalog"));
            }
            models.push(id);
        }
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let current = state(&mut tx).await?;
        let destination = connection(&mut tx, &c.id).await?;
        let active = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM model_catalogs
            WHERE connection_id=? AND key_id=? AND operation_id=?)",
        )
        .bind(&c.id)
        .bind(&k.id)
        .bind(&op.id)
        .fetch_one(&mut *tx)
        .await?;
        if !active
            || current.paused
            || current.installation_id != s.installation_id
            || current.revision != s.revision
            || destination.destination_revision != c.destination_revision
            || destination.protocol != c.protocol
            || permission(&mut tx, &input.agent_id, &k.id, &destination)
                .await?
                .version
                != k.version
        {
            return Err(Error("stale-revision"));
        }
        if result.next.is_none() {
            sqlx::query("UPDATE model_catalogs SET models=?,stale=0,stale_reason=NULL WHERE connection_id=? AND key_id=? AND operation_id=?")
                .bind(Json(&models)).bind(&c.id).bind(&k.id).bind(&op.id).execute(&mut *tx).await?;
            tx.commit().await?;
            crate::diagnostics::runtime_event!(op,tracing::Level::INFO,event="provider.discovery",operationId=%op.id,
                connectionId=%c.id,agentId=%input.agent_id,keyId=%k.id,keyVersion=k.version,destinationRevision=c.destination_revision,
                page,modelCount=models.len(),protocol=?c.protocol,expectedRevision=s.revision,observedRevision=current.revision,outcome="accepted",committed=true);
            return Ok(json!({"models":models}));
        }
        cursor = result.next;
        tx.commit().await?;
    }
    Err(Error("catalog-limit"))
    }.await;
    if let Err(error) = &result {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let observed = state(&mut tx).await?.revision;
        let saved=sqlx::query("UPDATE model_catalogs SET stale_reason=? WHERE connection_id=? AND key_id=? AND operation_id=? AND stale")
            .bind(error.0).bind(&c.id).bind(&k.id).bind(&op.id).execute(&mut *tx).await?.rows_affected()==1;
        tx.commit().await?;
        crate::diagnostics::runtime_event!(op,tracing::Level::WARN,event="provider.discovery",operationId=%op.id,
            connectionId=%c.id,agentId=%input.agent_id,keyId=%k.id,keyVersion=k.version,protocol=?c.protocol,
            expectedRevision=s.revision,observedRevision=observed,page,modelCount=models.len(),
            reason=error.0,outcome="discarded",committed=saved);
    }
    result
}

pub(crate) fn safe_variable(name: &str) -> bool {
    name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_uppercase())
        && name
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
        && [
            "_TOKEN",
            "_SECRET",
            "_PASSWORD",
            "_API_KEY",
            "_ACCESS_KEY_ID",
            "_SECRET_ACCESS_KEY",
        ]
        .iter()
        .any(|end| name.ends_with(end))
        && ![
            "HIVE",
            "OPENAI",
            "ANTHROPIC",
            "CLAUDE",
            "CODEX",
            "BASH",
            "SHELL",
            "LD",
            "DYLD",
            "NODE",
            "HTTP",
            "HTTPS",
            "ALL",
            "MCP",
            "AZURE_OPENAI",
        ]
        .iter()
        .any(|prefix| name.starts_with(prefix))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, sqlx::FromRow)]
pub struct EnvironmentRef {
    pub id: String,
    pub version: i64,
    pub revision: i64,
    pub variable: String,
}

pub async fn environment_refs(
    db: &mut SqliteConnection,
    agent: &str,
    runner: &str,
) -> Result<Vec<EnvironmentRef>> {
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM environment_grants WHERE agent_id=? AND runner_id<>?)",
    )
    .bind(agent)
    .bind(runner)
    .fetch_one(&mut *db)
    .await?
    {
        return Err(Error("runner-mismatch"));
    }
    let refs=sqlx::query_as::<_,EnvironmentRef>("SELECT s.id,s.version,g.revision,g.variable FROM environment_grants g
        JOIN environment_secrets s ON s.id=g.secret_id WHERE g.agent_id=? AND g.runner_id=? ORDER BY g.variable")
        .bind(agent).bind(runner).fetch_all(db).await?;
    if refs.len() > 16 || refs.iter().any(|g| !safe_variable(&g.variable)) {
        return Err(Error("invalid-environment"));
    }
    Ok(refs)
}

pub async fn environment_payload(
    db: &mut SqliteConnection,
    refs: &[EnvironmentRef],
) -> Result<Value> {
    let s = state(db).await?;
    let mut items = Vec::new();
    for grant in refs {
        let key = sqlx::query_as::<_, Key>(
            "SELECT * FROM environment_secrets WHERE id=? AND version=? AND NOT revoked",
        )
        .bind(&grant.id)
        .bind(grant.version)
        .fetch_one(&mut *db)
        .await?;
        if s.recovery_key_id.as_ref() != Some(&key.recovery_key_id) {
            return Err(Error("recovery-key-mismatch"));
        }
        items.push(json!({"variable":grant.variable,"context":secret_context(&s,&key,true),"ciphertext":key.ciphertext}));
    }
    Ok(json!(items))
}
