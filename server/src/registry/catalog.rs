use super::{client::Credential, *};
use rmcp::model::Tool;
use std::collections::HashMap;

#[derive(Serialize, Deserialize)]
pub(super) struct Entry {
    pub definition: Tool,
    pub enabled: bool,
    pub version: Uuid,
}
impl Entry {
    pub fn view(&self) -> Value {
        let t = &self.definition;
        json!({"name":t.name,"description":t.description.as_deref().unwrap_or(""),"inputSchema":t.input_schema,"enabled":self.enabled})
    }
}

#[derive(sqlx::FromRow)]
pub(super) struct Connection {
    pub id: String,
    pub name: String,
    pub url: String,
    pub auth: String,
    pub enabled: bool,
    pub stale: bool,
    pub catalog: Json<Vec<Entry>>,
    pub encrypted: Option<Vec<u8>>,
    pub generation: i64,
}
impl Connection {
    pub async fn load(db: &mut SqliteConnection, id: Uuid) -> Result<Self> {
        sqlx::query_as("SELECT * FROM registry_connections WHERE id=?")
            .bind(id.to_string())
            .fetch_optional(db)
            .await?
            .ok_or(INVALID)
    }
    pub fn view(&self) -> Value {
        json!({"id":self.id,"name":self.name,"url":self.url,"auth":self.auth,"enabled":self.enabled,"stale":self.stale,"tools":self.catalog.iter().map(Entry::view).collect::<Vec<_>>()})
    }
    pub async fn credential(&self, host: &Host, db: &mut SqliteConnection) -> Result<Credential> {
        let vault = Vault::load(db, &host.registry_key).await?;
        let data = vault.open(
            &format!("connection/{}/{}", self.id, self.url),
            self.encrypted
                .clone()
                .ok_or(Error("connection-credential-required"))?,
        )?;
        serde_json::from_slice(&data).map_err(|_| Error("corrupt-settings"))
    }
}

// Serialize model values to compare canonical objects including description, annotations,
// output schema and metadata. Missing definitions are discarded, so a return is a new grant.
fn merge(old: Option<Connection>, definitions: Vec<Tool>, same_destination: bool) -> Vec<Entry> {
    let first = old.is_none();
    let mut previous: HashMap<_, _> = old
        .into_iter()
        .flat_map(|c| c.catalog.0)
        .map(|entry| (entry.definition.name.to_string(), entry))
        .collect();
    definitions
        .into_iter()
        .map(|definition| {
            if same_destination
                && let Some(entry) = previous.remove(definition.name.as_ref())
                && entry.definition == definition
            {
                return entry;
            }
            Entry {
                definition,
                enabled: first,
                version: Uuid::new_v4(),
            }
        })
        .collect()
}

pub(super) struct Discovery {
    pub tools: Vec<Tool>,
    pub failed: bool,
    pub generation: i64,
}
impl Discovery {
    // A transport failure for a saved connection commits the stale state.
    // New connections and tests have no saved catalog to preserve.
    pub(super) fn outcome(result: Result<Vec<Tool>>, generation: i64) -> Result<Self> {
        match result {
            Ok(tools) => Ok(Self {
                tools,
                failed: false,
                generation,
            }),
            Err(_) if generation != 0 => Ok(Self {
                tools: Vec::new(),
                failed: true,
                generation,
            }),
            Err(error) => Err(error),
        }
    }
    pub async fn prepare(
        host: &Host,
        pool: &SqlitePool,
        edit: &Edit,
        owner: &str,
        session: &str,
    ) -> Result<Option<Self>> {
        if !matches!(
            edit.change,
            Change::Connection { .. } | Change::Test { .. } | Change::Refresh { .. }
        ) {
            return Ok(None);
        }
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        check_access(&mut tx, owner, session, edit.expected_revision).await?;
        if sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM registry_writes WHERE operation_id=?)",
        )
        .bind(edit.operation_id.to_string())
        .fetch_one(&mut *tx)
        .await?
        {
            return Err(Error("stale-revision"));
        }
        let saved;
        let (url, credential, generation) = match &edit.change {
            Change::Connection {
                url,
                credential,
                id,
                name,
            }
            | Change::Test {
                url,
                credential,
                id,
                name,
            } => {
                if !valid_display_name(name) {
                    return Err(INVALID);
                }
                if let Some(id) = id {
                    Connection::load(&mut tx, *id).await?;
                }
                (url, credential, 0)
            }
            Change::Refresh { id } => {
                let connection = Connection::load(&mut tx, *id).await?;
                // Fence late responses before releasing the lock for network I/O.
                let generation = sqlx::query_scalar(
                    "UPDATE registry_connections SET generation=generation+1,stale=1
                     WHERE id=? RETURNING generation",
                )
                .bind(id.to_string())
                .fetch_one(&mut *tx)
                .await?;
                let credential = match connection.credential(host, &mut tx).await {
                    Ok(value) => value,
                    Err(error) => {
                        // A key error must keep the last complete list display-only.
                        tx.commit().await?;
                        return Err(error);
                    }
                };
                saved = (connection.url, credential);
                (&saved.0, &saved.1, generation)
            }
            _ => return Ok(None),
        };
        tx.commit().await?;
        let result = credential.discover(host, pool, url, None).await;
        Ok(Some(Self::outcome(result, generation)?))
    }
}

pub(super) async fn save_connection(
    db: &mut SqliteConnection,
    host: &Host,
    id: Option<Uuid>,
    name: String,
    url: String,
    credential: Credential,
    tools: Vec<Tool>,
) -> Result<()> {
    let old = if let Some(id) = id {
        Some(Connection::load(db, id).await?)
    } else {
        None
    };
    let id = id.unwrap_or_else(Uuid::new_v4);
    let same = old
        .as_ref()
        .is_some_and(|c| c.url == url && c.encrypted.is_some());
    if let Some(c) = &old
        && c.encrypted.is_some()
        && c.auth == "oauth"
        && let Credential::Oauth { grant_id } = c.credential(host, db).await?
        && !matches!(credential,Credential::Oauth{grant_id:g} if g==grant_id)
    {
        sqlx::query("DELETE FROM oauth_grants WHERE id=?")
            .bind(grant_id.to_string())
            .execute(&mut *db)
            .await?;
    }
    let mut entries = merge(old, tools, same);
    // Save always supplies credentials. Keep the owner's reviewed decisions
    // at an unchanged destination, but never lend a new account to an old attempt.
    if same {
        for entry in &mut entries {
            entry.version = Uuid::new_v4();
        }
    }
    let vault = Vault::load(db, &host.registry_key).await?;
    let encrypted = vault.seal(
        &format!("connection/{id}/{url}"),
        &zeroize::Zeroizing::new(serde_json::to_vec(&credential).map_err(|_| INVALID)?),
    )?;
    sqlx::query(
        "INSERT INTO registry_connections(id,name,url,auth,encrypted,catalog)
         VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
         name=excluded.name,url=excluded.url,auth=excluded.auth,
         encrypted=excluded.encrypted,catalog=excluded.catalog,stale=0,generation=generation+1",
    )
    .bind(id.to_string())
    .bind(name)
    .bind(url)
    .bind(credential.kind())
    .bind(encrypted)
    .bind(Json(entries))
    .execute(&mut *db)
    .await
    .map_err(|_| Error("connection-conflict"))?;
    if let Credential::Oauth { grant_id } = credential {
        crate::oauth::bind(db, grant_id, id).await?;
    }
    Ok(())
}
pub(super) async fn refresh(db: &mut SqliteConnection, id: Uuid, result: Discovery) -> Result<()> {
    let old = Connection::load(db, id).await?;
    if old.generation != result.generation {
        return Err(Error("stale-revision"));
    }
    if !result.failed {
        let catalog = merge(Some(old), result.tools, true);
        sqlx::query("UPDATE registry_connections SET stale=0,catalog=? WHERE id=?")
            .bind(Json(catalog))
            .bind(id.to_string())
            .execute(db)
            .await?;
    }
    Ok(())
}
pub(super) async fn impact(
    db: &mut SqliteConnection,
    id: Uuid,
    tool: Option<&str>,
) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar::<_, String>(
        "SELECT p.agent_id FROM registry_profiles p,json_each(p.profile,'$.connections') g
         WHERE g.value->>'$.id'=?1 AND (?2 IS NULL OR NOT EXISTS(
            SELECT 1 FROM json_each(g.value,'$.excluded') WHERE value=?2
         )) ORDER BY p.agent_id",
    )
    .bind(id.to_string())
    .bind(tool)
    .fetch_all(db)
    .await?)
}
pub(super) async fn toggle(
    db: &mut SqliteConnection,
    id: Uuid,
    tool: Option<String>,
    enabled: bool,
    affected: Vec<String>,
) -> Result<()> {
    let mut c = Connection::load(db, id).await?;
    if c.stale && (enabled || tool.is_some()) {
        return Err(Error("stale-catalog"));
    }
    if enabled && impact(db, id, tool.as_deref()).await? != affected {
        return Err(Error("stale-preview"));
    }
    if let Some(tool) = tool {
        let entry = c
            .catalog
            .iter_mut()
            .find(|t| t.definition.name == tool)
            .ok_or(INVALID)?;
        if enabled != entry.enabled {
            entry.enabled = enabled;
            entry.version = Uuid::new_v4();
        }
    } else if enabled != c.enabled {
        c.enabled = enabled;
        for entry in c.catalog.iter_mut() {
            entry.version = Uuid::new_v4()
        }
    }
    sqlx::query("UPDATE registry_connections SET enabled=?,catalog=? WHERE id=?")
        .bind(c.enabled)
        .bind(c.catalog)
        .bind(c.id)
        .execute(db)
        .await?;
    Ok(())
}
pub(super) fn preview(tools: Vec<Tool>) -> Value {
    json!({"tools":merge(None,tools,true).iter().map(Entry::view).collect::<Vec<_>>()})
}
