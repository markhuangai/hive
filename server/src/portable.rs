use crate::{
    RuntimeResult, db,
    diagnostics::{Operation, runtime_event},
    providers::{self, Error, Protocol},
};
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};
use std::{
    collections::HashSet,
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tokio::sync::RwLock;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

type Result<T> = std::result::Result<T, Error>;
const MAX_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Document {
    pub portal: Portal,
    #[serde(default)]
    pub logging: Logging,
    #[serde(default)]
    pub providers: Vec<Upstream>,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Portal {
    pub secret: String,
}
impl Drop for Portal {
    fn drop(&mut self) {
        self.secret.zeroize()
    }
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Logging {
    pub level: String,
}
impl Default for Logging {
    fn default() -> Self {
        Self {
            level: "info".into(),
        }
    }
}
#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Auth {
    Bearer,
    XApiKey,
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Upstream {
    pub name: String,
    pub protocol: Protocol,
    pub base_url: String,
    pub api_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth: Option<Auth>,
    #[serde(default)]
    pub allowed_models: Vec<String>,
}
impl Drop for Upstream {
    fn drop(&mut self) {
        self.api_key.zeroize()
    }
}
impl Upstream {
    pub fn scheme(&self) -> Auth {
        self.auth.unwrap_or(if self.protocol == Protocol::Messages {
            Auth::XApiKey
        } else {
            Auth::Bearer
        })
    }
    fn verifier(&self) -> Vec<u8> {
        self.verifier_for(&self.name)
    }
    fn verifier_for(&self, name: &str) -> Vec<u8> {
        let value = Zeroizing::new(
            serde_json::to_vec(&(
                name,
                self.protocol,
                &self.base_url,
                &self.api_key,
                self.scheme(),
            ))
            .expect("strings serialize"),
        );
        use sha2::{Digest, Sha256};
        Sha256::digest(&*value).to_vec()
    }
}
impl Document {
    // Keep the low-entropy portal password out of fast comparison hashes stored in SQLite.
    fn proof(&self) -> Vec<u8> {
        db::digest(&Zeroizing::new(
            serde_json::to_string(&(&self.logging, &self.providers)).expect("string configuration"),
        ))
    }
    fn validate(&self) -> Result<()> {
        if !db::valid_password(&self.portal.secret) || self.portal.secret.trim().is_empty() {
            return Err(Error("invalid-portal-secret"));
        }
        if self.logging.level.parse::<tracing::Level>().is_err() {
            return Err(Error("invalid-log-level"));
        }
        let mut names = HashSet::new();
        for p in &self.providers {
            if p.name.trim() != p.name
                || !names.insert(p.name.as_str())
                || providers::label(&p.name).is_err()
            {
                return Err(Error("invalid-provider-name"));
            }
            providers::url(&p.base_url)?;
            if p.protocol == Protocol::ChatCompletions
                || !(1..=8192).contains(&p.api_key.len())
                || !p.api_key.bytes().all(|b| b.is_ascii_graphic())
            {
                return Err(Error("invalid-provider"));
            }
            let mut ids = HashSet::new();
            for model in &p.allowed_models {
                providers::model_id(model)?;
                if !ids.insert(model) || ids.len() > 4096 {
                    return Err(Error("invalid-model-list"));
                }
            }
        }
        Ok(())
    }
    fn parse(input: &str) -> std::result::Result<Self, String> {
        let doc: Self = serde_saphyr::from_str(input).map_err(|e| {
            e.location().map_or("invalid-yaml".to_owned(), |l| {
                format!("invalid-yaml-line-{}-column-{}", l.line(), l.column())
            })
        })?;
        doc.validate().map_err(|e| e.0.to_owned())?;
        Ok(doc)
    }
}
pub struct Settings {
    path: PathBuf,
    hash: Vec<u8>,
    file_hash: Vec<u8>,
    pub document: Document,
}
fn read(path: &Path) -> Result<Zeroizing<String>> {
    let file = File::options()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(path)
        .map_err(|_| Error("config-unreadable"))?;
    if !file.metadata().is_ok_and(|m| m.is_file()) {
        return Err(Error("config-not-file"));
    }
    let mut raw = Zeroizing::new(String::new());
    file.take(MAX_BYTES + 1)
        .read_to_string(&mut raw)
        .map_err(|_| Error("config-unreadable"))?;
    if raw.len() as u64 > MAX_BYTES {
        return Err(Error("config-too-large"));
    }
    Ok(raw)
}
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
impl Settings {
    pub fn load(path: &Path) -> std::result::Result<Self, String> {
        let path = std::path::absolute(path).map_err(|_| "config-path")?;
        let raw = read(&path).map_err(|e| e.0)?;
        let document = Document::parse(&raw)?;
        let parent = path.parent().ok_or("config-directory")?;
        rustix::fs::access(
            parent,
            rustix::fs::Access::WRITE_OK | rustix::fs::Access::EXEC_OK,
        )
        .map_err(|_| "config-directory-unwritable")?;
        rustix::fs::access(&path, rustix::fs::Access::WRITE_OK).map_err(|_| "config-unwritable")?;
        Ok(Self {
            hash: document.proof(),
            document,
            file_hash: db::digest(&raw),
            path,
        })
    }
    pub fn level(&self) -> &str {
        &self.document.logging.level
    }
    pub fn matches_secret(&self, value: &str) -> bool {
        self.document.portal.secret == value
    }
    pub async fn verify(&self, pool: &SqlitePool) -> Result<()> {
        let rows=sqlx::query_as::<_,(String,Vec<u8>,String)>("SELECT c.name,p.verifier,p.allowed FROM portable_providers p JOIN provider_connections c ON c.id=p.connection_id WHERE c.enabled OR p.review_denied").fetch_all(pool).await?;
        if rows.len() != self.document.providers.len()
            || rows.iter().any(|(name, verifier, allowed)| {
                !self.document.providers.iter().any(|p| {
                    &p.name == name
                        && p.verifier() == *verifier
                        && serde_json::to_string(&p.allowed_models).is_ok_and(|v| &v == allowed)
                })
            })
        {
            return Err(Error("config-reference-mismatch"));
        }
        Ok(())
    }
}

pub struct Host {
    pub settings: RwLock<Settings>,
    pub client: reqwest::Client,
    pub shutdown: tokio::sync::watch::Sender<bool>,
    pub link: Option<PathBuf>,
}
impl Host {
    pub fn new(settings: Settings, link: Option<PathBuf>) -> RuntimeResult<Self> {
        let client = reqwest::Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(std::time::Duration::from_secs(5))
            .build()?;
        Ok(Self {
            settings: RwLock::new(settings),
            shutdown: tokio::sync::watch::channel(false).0,
            client,
            link,
        })
    }
    pub async fn upstream(&self, name: &str, proof: &[u8]) -> Result<Upstream> {
        let settings = self.settings.read().await;
        settings.unchanged()?;
        settings
            .document
            .providers
            .iter()
            .find(|p| p.name == name && p.verifier() == proof)
            .cloned()
            .ok_or(Error("config-reference-mismatch"))
    }
}

pub async fn active(db: &mut SqliteConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM portable_store)")
        .fetch_one(db)
        .await
}

pub async fn initialize(
    pool: &SqlitePool,
    host: Option<&Host>,
    fresh: bool,
    op: &Operation,
) -> Result<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing = active(&mut tx).await?;
    if !fresh && existing != host.is_some() {
        return Err(Error("configuration-mode-mismatch"));
    }
    let Some(host) = host else { return Ok(()) };
    let settings = host.settings.read().await;
    let password = &settings.document.portal.secret;
    let paused: bool = sqlx::query_scalar("SELECT paused FROM hive_runtime")
        .fetch_one(&mut *tx)
        .await?;
    if fresh {
        let hash = db::hash_password(password).map_err(Error)?;
        sqlx::query("INSERT INTO owners VALUES(1,?,?,?)")
            .bind(Uuid::new_v4().to_string())
            .bind(hash)
            .bind(db::now())
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO portable_store(singleton,document_hash) VALUES(1,?)")
            .bind(&settings.hash)
            .execute(&mut *tx)
            .await?;
    } else {
        let hash: String = sqlx::query_scalar("SELECT password_hash FROM owners")
            .fetch_one(&mut *tx)
            .await?;
        if !db::password_matches(password, &hash).map_err(Error)? {
            settled(&mut tx).await?;
            if paused {
                return Err(Error("recovery-portal-mismatch"));
            }
            sqlx::query("UPDATE owners SET password_hash=?")
                .bind(db::hash_password(password).map_err(Error)?)
                .execute(&mut *tx)
                .await?;
            let count = sqlx::query("DELETE FROM tower_sessions")
                .execute(&mut *tx)
                .await?
                .rows_affected();
            sqlx::query("DELETE FROM enrollment_codes")
                .execute(&mut *tx)
                .await?;
            runtime_event!(op,tracing::Level::INFO,event="portal.rotation",operationId=%op.id,rowsMatched=count,outcome="invalidated");
        }
    }
    if !paused {
        reconcile(&mut tx, &settings, fresh, op).await?;
        if let Some(dir) = &host.link {
            crate::workers::pair_local(&mut tx, dir, fresh, false, op).await?;
        }
    }
    tx.commit().await?;
    if !paused
        && !fresh
        && let Some(dir) = &host.link
    {
        crate::workers::publish_local(pool, dir, op).await?;
    }
    runtime_event!(op,tracing::Level::INFO,event="config.loaded",operationId=%op.id,effectiveLevel=settings.level(),paused,outcome="ready");
    Ok(())
}

async fn reconcile(
    db: &mut SqliteConnection,
    settings: &Settings,
    fresh: bool,
    op: &Operation,
) -> Result<()> {
    let prev: Vec<u8> = sqlx::query_scalar("SELECT document_hash FROM portable_store")
        .fetch_one(&mut *db)
        .await?;
    let pending = sqlx::query_as::<_, (String, Vec<u8>, String, i64)>(
        "SELECT operation_id,next_hash,staging,inode FROM portable_pending",
    )
    .fetch_optional(&mut *db)
    .await?;
    let changed = prev != settings.hash;
    let portal_edit = pending.is_some();
    if let Some((id, next, staging, inode)) = pending {
        if changed && next != settings.hash {
            return Err(Error("config-write-ambiguous"));
        }
        let parent = settings.path.parent().ok_or(Error("config-directory"))?;
        let candidate = parent.join(&staging);
        if staging.starts_with(".tmp")
            && !staging.contains('/')
            && candidate != settings.path
            && let Ok(meta) = candidate.symlink_metadata()
            && meta.is_file()
            && meta.mode() & 0o077 == 0
            && meta.ino() as i64 == inode
            && meta.nlink() == 1
            && let Ok(raw) = read(&candidate)
            && let Ok(staged) = Document::parse(&raw)
            && staged.proof() == next
            && staged.portal == settings.document.portal
        {
            std::fs::remove_file(candidate).map_err(|_| Error("config-cleanup"))?;
        }
        File::open(parent)
            .and_then(|f| f.sync_all())
            .map_err(|_| Error("config-directory-sync"))?;
        let status = if changed { "committed" } else { "cancelled" };
        sqlx::query("UPDATE provider_writes SET status=? WHERE operation_id=?")
            .bind(status)
            .bind(&id)
            .execute(&mut *db)
            .await?;
        sqlx::query("DELETE FROM portable_pending")
            .execute(&mut *db)
            .await?;
        runtime_event!(op,tracing::Level::INFO,event="config.settlement",operationId=%id,outcome=status);
    }
    sqlx::query("UPDATE portable_store SET providers_disabled=0 WHERE providers_disabled")
        .execute(&mut *db)
        .await?;
    if !fresh && !changed {
        return Ok(());
    }
    let revision: i64 =
        sqlx::query_scalar("UPDATE hive_runtime SET revision=revision+1 RETURNING revision")
            .fetch_one(&mut *db)
            .await?;
    let old=sqlx::query_as::<_,(String,String,Vec<u8>,String)>("SELECT c.id,c.name,p.verifier,p.allowed FROM provider_connections c JOIN portable_providers p ON c.id=p.connection_id WHERE c.enabled OR p.review_denied").fetch_all(&mut *db).await?;
    // A verified portal write edits one entry. Offline YAML edits carry no rename intent.
    let providers = &settings.document.providers;
    let rename = if portal_edit && providers.len() == old.len() {
        old.iter()
            .find(|v| !providers.iter().any(|p| p.name == v.1))
    } else {
        None
    };
    for (id, name, _, _) in &old {
        if rename.is_some_and(|v| &v.0 == id) {
            continue;
        }
        if !settings.document.providers.iter().any(|p| p.name == *name) {
            sqlx::query("UPDATE portable_providers SET review_denied=0 WHERE connection_id=?")
                .bind(id)
                .execute(&mut *db)
                .await?;
            sqlx::query("UPDATE provider_connections SET enabled=0,revision=?,destination_revision=? WHERE id=?").bind(revision).bind(revision).bind(id).execute(&mut *db).await?;
            sqlx::query("UPDATE portable_bindings SET enabled=0 WHERE connection_id=? AND enabled")
                .bind(id)
                .execute(&mut *db)
                .await?;
        }
    }
    for p in &settings.document.providers {
        let prev = old.iter().find(|v| v.1 == p.name).or(rename);
        let id = prev.map_or_else(|| Uuid::new_v4().to_string(), |v| v.0.clone());
        let proof = p.verifier();
        let allowed =
            serde_json::to_string(&p.allowed_models).map_err(|_| Error("invalid-model-list"))?;
        let replace = prev.is_none_or(|v| v.2 != p.verifier_for(&v.1));
        if !replace && prev.is_some_and(|v| v.1 == p.name && v.3 == allowed) {
            continue;
        }
        let provider = if p.protocol == Protocol::Messages {
            "claude"
        } else {
            "openai"
        };
        let auth = if p.scheme() == Auth::Bearer {
            "bearer"
        } else {
            "x-api-key"
        };
        sqlx::query("INSERT INTO provider_connections(id,name,provider,base_url,enabled,revision,destination_revision,protocol) VALUES(?,?,?,?,1,?,?,?)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name,provider=excluded.provider,base_url=excluded.base_url,protocol=excluded.protocol,revision=excluded.revision,
            destination_revision=CASE WHEN ? THEN excluded.destination_revision ELSE provider_connections.destination_revision END")
            .bind(&id).bind(&p.name).bind(provider).bind(&p.base_url).bind(revision).bind(revision).bind(p.protocol).bind(replace).execute(&mut *db).await?;
        sqlx::query("INSERT INTO portable_providers(connection_id,verifier,auth,allowed) VALUES(?,?,?,?) ON CONFLICT(connection_id) DO UPDATE SET
          verifier=excluded.verifier,auth=excluded.auth,allowed=excluded.allowed,discovered=CASE WHEN ? THEN NULL ELSE discovered END").bind(&id).bind(proof).bind(auth).bind(&allowed).bind(replace).execute(&mut *db).await?;
        sqlx::query("UPDATE portable_bindings SET enabled=0 WHERE connection_id=? AND enabled AND (? OR model NOT IN (SELECT value FROM json_each(?)))")
          .bind(&id).bind(replace).bind(allowed).execute(&mut *db).await?;
    }
    sqlx::query("UPDATE portable_store SET document_hash=?")
        .bind(&settings.hash)
        .execute(db)
        .await?;
    Ok(())
}

pub async fn online(db: &mut SqliteConnection) -> sqlx::Result<bool> {
    sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM remote_runners WHERE compatible AND lease_until>unixepoch() AND capacity>0 AND token_digest IS NOT NULL)").fetch_one(db).await
}
pub async fn settled(db: &mut SqliteConnection) -> Result<()> {
    if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM portable_pending)")
        .fetch_one(db)
        .await?
    {
        return Err(Error("pending-write"));
    }
    Ok(())
}
pub async fn allowed(db: &mut SqliteConnection, id: &str, model: &str) -> sqlx::Result<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM eligible_models WHERE connection_id=? AND model=?)",
    )
    .bind(id)
    .bind(model)
    .fetch_one(db)
    .await
}

use serde_json::{Value, json};
use std::time::Duration;
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Edit {
    operation_id: Uuid,
    expected_revision: i64,
    #[serde(flatten)]
    change: FileChange,
}
#[derive(Deserialize, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
enum FileChange {
    Remove {
        remove_id: Uuid,
    },
    Save {
        id: Option<Uuid>,
        name: String,
        base_url: String,
        protocol: Protocol,
        auth: Option<Auth>,
        api_key: Option<String>,
        allowed_models: Vec<String>,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Discovery {
    id: Uuid,
    expected_revision: i64,
}
async fn revision(db: &mut SqliteConnection, expected: i64) -> Result<()> {
    settled(db).await?;
    let state = providers::state(db).await?;
    if state.paused {
        return Err(Error("paused"));
    }
    if state.revision != expected {
        return Err(Error("stale-revision"));
    }
    Ok(())
}
impl Settings {
    fn unchanged(&self) -> Result<()> {
        if db::digest(&read(&self.path)?) != self.file_hash {
            return Err(Error("config-changed"));
        }
        Ok(())
    }
}
impl Host {
    pub async fn save(&self, pool: &SqlitePool, edit: Edit, op: &Operation) -> Result<Value> {
        let mut live = self.settings.write().await;
        runtime_event!(op,tracing::Level::DEBUG,event="config.save",operationId=%edit.operation_id,stage="validation",expectedRevision=edit.expected_revision,outcome="started");
        live.unchanged()?;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        let id = edit.operation_id.to_string();
        let intent = db::digest(&Zeroizing::new(
            serde_json::to_string(&edit).map_err(|_| Error("invalid-input"))?,
        ));
        if let Some((previous, status, n)) = sqlx::query_as::<_, (Vec<u8>, String, i64)>(
            "SELECT intent,status,revision FROM provider_writes WHERE operation_id=?",
        )
        .bind(&id)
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
            return Ok(json!({"operationId":id,"revision":n}));
        }
        revision(&mut tx, edit.expected_revision).await?;
        let mut document = live.document.clone();
        match edit.change {
            FileChange::Remove { remove_id } => {
                let name = sqlx::query_scalar::<_,String>("SELECT name FROM provider_connections c JOIN portable_providers p ON p.connection_id=c.id WHERE c.id=? AND (c.enabled OR p.review_denied)")
                    .bind(remove_id.to_string()).fetch_optional(&mut *tx).await?.ok_or(Error("not-found"))?;
                let index = document
                    .providers
                    .iter()
                    .position(|p| p.name == name)
                    .ok_or(Error("not-found"))?;
                document.providers.remove(index);
            }
            FileChange::Save {
                id,
                name,
                base_url,
                protocol,
                api_key,
                auth,
                allowed_models,
            } => {
                let prior = if let Some(uuid) = id {
                    let c = providers::connection(&mut tx, &uuid.to_string()).await?;
                    Some(
                        document
                            .providers
                            .iter_mut()
                            .find(|v| v.name == c.name && c.enabled)
                            .ok_or(Error("not-found"))?,
                    )
                } else {
                    None
                };
                let api_key = api_key
                    .or_else(|| {
                        prior
                            .as_ref()
                            .filter(|p| p.base_url == base_url && p.protocol == protocol)
                            .map(|p| p.api_key.clone())
                    })
                    .ok_or(Error("replacement-key-required"))?;
                let updated = Upstream {
                    name,
                    base_url,
                    protocol,
                    api_key,
                    auth,
                    allowed_models,
                };
                if let Some(entry) = prior {
                    *entry = updated;
                } else {
                    document.providers.push(updated);
                }
            }
        }
        document.validate()?;
        let text = Zeroizing::new(
            serde_saphyr::to_string(&document).map_err(|_| Error("config-serialize"))?,
        );
        if text.len() as u64 > MAX_BYTES
            || Document::parse(&text).map_err(|_| Error("config-round-trip"))? != document
        {
            return Err(Error("config-round-trip"));
        }
        let next = Settings {
            path: live.path.clone(),
            hash: document.proof(),
            document,
            file_hash: db::digest(&text),
        };
        let n = edit.expected_revision + 1;
        if next.hash == live.hash {
            sqlx::query("UPDATE hive_runtime SET revision=?")
                .bind(n)
                .execute(&mut *tx)
                .await?;
            sqlx::query("INSERT INTO provider_writes VALUES(?,?,?,'committed')")
                .bind(&id)
                .bind(n)
                .bind(intent)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
        } else {
            let parent = next.path.parent().ok_or(Error("config-directory"))?;
            let mut stage =
                tempfile::NamedTempFile::new_in(parent).map_err(|_| Error("config-stage"))?;
            stage
                .write_all(text.as_bytes())
                .and_then(|_| stage.as_file().sync_all())
                .map_err(|_| Error("config-sync"))?;
            sqlx::query("INSERT INTO provider_writes VALUES(?,?,?,'pending')")
                .bind(&id)
                .bind(n)
                .bind(intent)
                .execute(&mut *tx)
                .await?;
            sqlx::query("INSERT INTO portable_pending VALUES(1,?,?,?,?)")
                .bind(&id)
                .bind(&next.hash)
                .bind(
                    stage
                        .path()
                        .file_name()
                        .and_then(|v| v.to_str())
                        .ok_or(Error("config-stage"))?,
                )
                .bind(
                    stage
                        .as_file()
                        .metadata()
                        .map_err(|_| Error("config-stage"))?
                        .ino() as i64,
                )
                .execute(&mut *tx)
                .await?;
            live.unchanged()?;
            tx.commit().await?;
            runtime_event!(op,tracing::Level::INFO,event="config.save",operationId=%id,stage="publish",expectedRevision=edit.expected_revision,outcome="pending");
            let publication: Result<()> = async {
                live.unchanged()?;
                stage
                    .persist(&next.path)
                    .map_err(|_| Error("config-publish"))?;
                File::open(parent)
                    .and_then(|f| f.sync_all())
                    .map_err(|_| Error("config-directory-sync"))?;
                let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
                next.unchanged()?;
                reconcile(&mut tx, &next, false, op).await?;
                tx.commit().await?;
                Ok(())
            }
            .await;
            if let Err(error) = publication {
                runtime_event!(op,tracing::Level::ERROR,event="config.save",operationId=%id,stage="publish",reason=error.0,outcome="pending");
                return Err(Error("config-publication-unconfirmed"));
            }
            *live = next;
        }
        runtime_event!(op,tracing::Level::INFO,event="config.save",operationId=%id,resultingRevision=n,outcome="committed",committed=true);
        Ok(json!({"operationId":id,"revision":n}))
    }
    pub async fn settle(&self, pool: &SqlitePool, id: Uuid, op: &Operation) -> Result<()> {
        let mut live = self.settings.write().await;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        if sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM portable_pending WHERE operation_id=?)",
        )
        .bind(id.to_string())
        .fetch_one(&mut *tx)
        .await?
        {
            let disk = Settings::load(&live.path).map_err(|_| Error("config-unreadable"))?;
            if disk.document.portal != live.document.portal {
                return Err(Error("config-changed"));
            }
            reconcile(&mut tx, &disk, false, op).await?;
            tx.commit().await?;
            *live = disk;
        }
        Ok(())
    }
}
impl Upstream {
    pub fn request(&self, client: &reqwest::Client, models: bool) -> reqwest::RequestBuilder {
        let path = match (self.protocol, models) {
            (Protocol::Messages, true) => "/v1/models",
            (Protocol::Messages, false) => "/v1/messages",
            (Protocol::Responses, true) => "/models",
            (Protocol::Responses, false) => "/responses",
            _ => unreachable!("validated configuration"),
        };
        let endpoint = format!("{}{path}", self.base_url.trim_end_matches('/'));
        let mut req = if models {
            client.get(endpoint)
        } else {
            client.post(endpoint)
        };
        if self.protocol == Protocol::Messages {
            req = req.header("anthropic-version", "2023-06-01")
        }
        match self.scheme() {
            Auth::Bearer => req.bearer_auth(&self.api_key),
            Auth::XApiKey => req.header("x-api-key", &self.api_key),
        }
    }
}
#[derive(Deserialize)]
struct Page {
    data: Vec<Model>,
    has_more: Option<bool>,
    last_id: Option<String>,
}
#[derive(Deserialize)]
struct Model {
    id: String,
    capabilities: Option<Value>,
}
impl Model {
    fn levels(&self, protocol: Protocol) -> Vec<&'static str> {
        let Some(e) = self.capabilities.as_ref().and_then(|c| c.get("effort")) else {
            return vec![];
        };
        if e["supported"] == false {
            return vec![];
        }
        ["none","minimal","low","medium","high","xhigh","max"].into_iter().filter(|v|match protocol{
            Protocol::Messages=>!matches!(*v,"none"|"minimal"),
            _=>*v!="max",
        } && e[*v]["supported"]==true).collect()
    }
}
impl Host {
    async fn pages(&self, p: &Upstream, op: &Operation) -> Result<Vec<Model>> {
        let mut models = vec![];
        let mut seen = HashSet::new();
        let mut cursor = None::<String>;
        for page in 1..=16 {
            let mut req = p
                .request(&self.client, true)
                .timeout(Duration::from_secs(5));
            if let Some(after) = &cursor {
                req = req.query(&[(
                    if p.protocol == Protocol::Messages {
                        "after_id"
                    } else {
                        "after"
                    },
                    after,
                )])
            }
            let mut response = req.send().await.map_err(|_| Error("provider-transport"))?;
            runtime_event!(op,tracing::Level::INFO,event="provider.discovery",operationId=%op.id,page,protocol=?p.protocol,status=response.status().as_u16(),outcome="received");
            if !response.status().is_success() {
                return Err(Error("provider-rejected"));
            }
            let mut raw = vec![];
            while let Some(bytes) = response
                .chunk()
                .await
                .map_err(|_| Error("provider-transport"))?
            {
                if raw.len() + bytes.len() > 1024 * 1024 {
                    return Err(Error("model-page-limit"));
                }
                raw.extend_from_slice(&bytes);
            }
            let data: Page =
                serde_json::from_slice(&raw).map_err(|_| Error("invalid-model-page"))?;
            if p.protocol == Protocol::Messages && data.has_more.is_none() {
                return Err(Error("invalid-model-page"));
            }
            if data.has_more == Some(true)
                && (data.data.is_empty()
                    || data.last_id.as_ref() != data.data.last().map(|m| &m.id))
            {
                return Err(Error("invalid-model-cursor"));
            }
            for model in data.data {
                providers::model_id(&model.id)?;
                if !seen.insert(model.id.clone()) || seen.len() > 4096 {
                    return Err(Error("invalid-model-list"));
                }
                models.push(model)
            }
            if data.has_more != Some(true) {
                return Ok(models);
            }
            cursor = data.last_id;
        }
        Err(Error("model-page-limit"))
    }
    pub async fn discover(
        &self,
        pool: &SqlitePool,
        input: Discovery,
        op: &Operation,
    ) -> Result<Value> {
        let id = input.id.to_string();
        let live = self.settings.read().await;
        live.unchanged()?;
        let mut tx = pool.begin().await?;
        revision(&mut tx, input.expected_revision).await?;
        let c = providers::connection(&mut tx, &id).await?;
        let p = live
            .document
            .providers
            .iter()
            .find(|p| c.enabled && p.name == c.name)
            .ok_or(Error("not-found"))?
            .clone();
        tx.commit().await?;
        drop(live);
        let models = tokio::time::timeout(Duration::from_secs(20), self.pages(&p, op))
            .await
            .map_err(|_| Error("provider-timeout"))??;
        let ids = models.iter().map(|m| &m.id).collect::<Vec<_>>();
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        revision(&mut tx, input.expected_revision).await?;
        sqlx::query("UPDATE portable_providers SET discovered=? WHERE connection_id=?")
            .bind(sqlx::types::Json(&ids))
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM model_capabilities WHERE connection_id=?")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        for model in &models {
            let levels = model.levels(p.protocol);
            if !levels.is_empty() {
                sqlx::query("INSERT INTO model_capabilities VALUES(?,?,?,?,1)")
                    .bind(&id)
                    .bind(c.destination_revision)
                    .bind(&model.id)
                    .bind(sqlx::types::Json(levels))
                    .execute(&mut *tx)
                    .await?;
            }
        }
        sqlx::query("UPDATE portable_bindings AS b SET enabled=0 WHERE connection_id=? AND enabled AND
        (model NOT IN (SELECT model FROM eligible_models WHERE connection_id=b.connection_id) OR
         (effort IS NOT NULL AND NOT EXISTS (SELECT 1 FROM model_capabilities m,json_each(m.levels) l WHERE m.connection_id=b.connection_id AND m.model=b.model AND l.value=b.effort)))")
          .bind(&id).execute(&mut *tx).await?;
        let n: i64 =
            sqlx::query_scalar("UPDATE hive_runtime SET revision=revision+1 RETURNING revision")
                .fetch_one(&mut *tx)
                .await?;
        tx.commit().await?;
        runtime_event!(op,tracing::Level::INFO,event="provider.discovery",operationId=%op.id,connectionId=%id,modelCount=ids.len(),resultingRevision=n,outcome="committed",committed=true);
        Ok(json!({"models":ids,"revision":n}))
    }
}
