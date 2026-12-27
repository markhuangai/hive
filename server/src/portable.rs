pub(crate) mod capabilities;
pub(crate) mod owner;
use crate::{
    RuntimeResult, db,
    diagnostics::{Operation, runtime_event},
    providers::{self, Error, Protocol},
};
use capabilities::{Declaration, Observation, Previews, Scope as PreviewScope};
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tokio::sync::RwLock;
use uuid::Uuid;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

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
impl Auth {
    fn header_type(self) -> &'static str {
        match self {
            Self::Bearer => "bearer",
            Self::XApiKey => "x-api-key",
        }
    }
}
#[derive(Deserialize, Serialize, ZeroizeOnDrop)]
#[serde(transparent)]
struct EnteredKey(String);

fn destination(base_url: &str, protocol: Protocol) -> Result<url::Url> {
    if protocol == Protocol::ChatCompletions {
        return Err(Error("invalid-provider"));
    }
    providers::portable_url(base_url)
}

fn validate_key(key: &str) -> Result<()> {
    if !(1..=8192).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(Error("invalid-provider"));
    }
    Ok(())
}

fn connection_key(
    prior: Option<&Upstream>,
    base_url: &str,
    protocol: Protocol,
    entered: Option<&EnteredKey>,
) -> Result<(String, &'static str)> {
    let (key, source) = match entered.filter(|v| !v.0.is_empty()) {
        Some(key) => (key.0.as_str(), "entered"),
        None => {
            let p = prior
                .filter(|p| p.base_url == base_url && p.protocol == protocol)
                .ok_or(Error("replacement-key-required"))?;
            (p.api_key.as_str(), "stored")
        }
    };
    validate_key(key)?;
    Ok((key.to_owned(), source))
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
// The verified document already contains every stored key, including the one
// being replaced. A draft may add a key, but never removes any from this check.
#[derive(Clone, Copy)]
struct KnownSecrets<'a> {
    document: &'a Document,
    candidate: Option<&'a str>,
}
impl KnownSecrets<'_> {
    fn matches(self, echo: impl FnMut(&str) -> bool) -> bool {
        std::iter::once(self.document.portal.secret.as_str())
            .chain(self.document.providers.iter().map(|p| p.api_key.as_str()))
            .chain(self.candidate)
            .filter(|secret| !secret.is_empty())
            .any(echo)
    }
    fn permits_text(self, text: &str) -> bool {
        !self.matches(|secret| text.contains(secret))
    }
    fn permits_model(self, id: &str) -> bool {
        providers::model_id(id).is_ok() && self.permits_text(id)
    }
    fn require_no_echo(self, id: &str) -> Result<()> {
        if !self.permits_text(id) {
            return Err(Error("model-credential-echo"));
        }
        Ok(())
    }
    fn permits_host(self, host: &str) -> bool {
        // URL parsing normalizes the host case.
        !self.matches(|secret| {
            host.as_bytes()
                .windows(secret.len())
                .any(|part| part.eq_ignore_ascii_case(secret.as_bytes()))
        })
    }
}
impl Document {
    fn known_secrets<'a>(&'a self, candidate: Option<&'a str>) -> KnownSecrets<'a> {
        KnownSecrets {
            document: self,
            candidate,
        }
    }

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
            destination(&p.base_url, p.protocol)?;
            validate_key(&p.api_key)?;
            let mut ids = HashSet::new();
            for model in &p.allowed_models {
                providers::model_id(model)?;
                self.known_secrets(None).require_no_echo(model)?;
                if !ids.insert(model) || ids.len() > 4096 {
                    return Err(Error("invalid-model-list"));
                }
            }
        }
        Ok(())
    }
    // A model name is optional diagnostic data, not proof of a destination. Do not
    // trust a historical SQLite allowlist or accidentally log a configured secret.
    fn permits_model_log(&self, name: &str, proof: &[u8], model: &str) -> bool {
        self.known_secrets(None).permits_model(model)
            && self.providers.iter().any(|p| {
                p.name == name
                    && p.verifier() == proof
                    && p.allowed_models.iter().any(|id| id == model)
            })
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
    pub(crate) fn permits_reply(&self, text: &str, upstream: &Upstream) -> bool {
        self.document
            .known_secrets(Some(&upstream.api_key))
            .permits_text(text)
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
    pub registry_key: PathBuf,
    pub settings: RwLock<Settings>,
    pub client: reqwest::Client,
    pub shutdown: tokio::sync::watch::Sender<bool>,
    pub link: Option<PathBuf>,
    previews: std::sync::Mutex<Previews>,
}

async fn published_connection(db: &mut SqliteConnection, p: &Upstream) -> Result<String> {
    let mut ids = sqlx::query_scalar::<_, String>(
        "SELECT c.id FROM provider_connections c JOIN portable_providers p ON c.id=p.connection_id
         WHERE c.enabled AND c.name=? AND p.verifier=? LIMIT 2",
    )
    .bind(&p.name)
    .bind(p.verifier())
    .fetch_all(db)
    .await?;
    if ids.len() != 1 {
        return Err(Error("config-reference-mismatch"));
    }
    ids.pop().ok_or(Error("config-reference-mismatch"))
}

impl Host {
    pub fn new(settings: Settings, link: Option<PathBuf>) -> RuntimeResult<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(std::time::Duration::from_secs(5))
            .build()?;
        Ok(Self {
            registry_key: settings.path.with_file_name("registry.key"),
            settings: RwLock::new(settings),
            previews: Default::default(),
            shutdown: tokio::sync::watch::channel(false).0,
            client,
            link,
        })
    }
    fn verified_document<T>(&self, f: impl FnOnce(&Document) -> T) -> Option<T> {
        // Callers may already hold SQLite. Never wait on a settings writer.
        // A stale on-disk document is likewise not proof for dynamic telemetry.
        let settings = self.settings.try_read().ok()?;
        settings.unchanged().ok()?;
        Some(f(&settings.document))
    }
    pub(crate) fn key_hints(&self) -> HashMap<Vec<u8>, String> {
        // The verifier binds each hint to the published name, destination, auth and key.
        self.verified_document(|doc| {
            doc.providers
                .iter()
                .filter_map(|p| {
                    let key = &p.api_key;
                    // Validated portable keys contain only printable ASCII.
                    let hint = if key.len() <= 6 {
                        "*****".to_owned()
                    } else {
                        format!("{}*****{}", &key[..2], &key[key.len() - 4..])
                    };
                    // Asterisks are valid in credentials, including other providers' keys.
                    doc.known_secrets(None)
                        .permits_text(&hint)
                        .then(|| (p.verifier(), hint))
                })
                .collect()
        })
        .unwrap_or_default()
    }
    pub(crate) fn permits_model_log(&self, name: &str, proof: &[u8], model: &str) -> bool {
        self.verified_document(|doc| doc.permits_model_log(name, proof, model))
            .unwrap_or(false)
    }
    pub(crate) fn mask_response(
        &self,
        text: &str,
        upstream: &Upstream,
        incomplete: bool,
    ) -> Option<String> {
        self.verified_document(|doc| {
            let keys = doc
                .providers
                .iter()
                .map(|p| p.api_key.as_str())
                .chain([doc.portal.secret.as_str(), upstream.api_key.as_str()]);
            crate::diagnostics::provider::mask(text, keys, incomplete)
        })
    }
    pub(crate) fn diagnostic_text<'a>(
        &self,
        text: &'a str,
        candidate: Option<&Upstream>,
    ) -> Option<&'a str> {
        self.verified_document(|doc| {
            doc.known_secrets(candidate.map(|p| p.api_key.as_str()))
                .permits_text(text)
        })
        .unwrap_or(false)
        .then_some(text)
    }
    pub(crate) fn diagnostic_fields<'a, const N: usize>(
        &self,
        values: [Option<&'a str>; N],
    ) -> [Option<&'a str>; N] {
        self.verified_document(|doc| {
            let secrets = doc.known_secrets(None);
            values.map(|value| value.filter(|text| secrets.permits_text(text)))
        })
        .unwrap_or([None; N])
    }
    pub(crate) fn diagnostic_target(&self, p: &Upstream, models: bool) -> Result<ProviderTarget> {
        let mut target = p.target(models)?;
        self.review_target(p, &mut target);
        Ok(target)
    }
    fn review_target(&self, p: &Upstream, target: &mut ProviderTarget) {
        let Some(host) = target.host.as_deref() else {
            return;
        };
        match self.verified_document(|doc| doc.known_secrets(Some(&p.api_key)).permits_host(host)) {
            Some(true) => {}
            Some(false) => target.withhold_host(false),
            None => target.withhold_host(true),
        }
    }
    pub async fn upstream(&self, name: &str, proof: &[u8]) -> Result<Upstream> {
        self.settings.read().await.upstream(name, proof)
    }
}

impl Settings {
    pub(crate) fn upstream(&self, name: &str, proof: &[u8]) -> Result<Upstream> {
        self.unchanged()?;
        self.document
            .providers
            .iter()
            .find(|p| p.name == name && p.verifier() == proof)
            .cloned()
            .ok_or(Error("config-reference-mismatch"))
    }
}

pub(crate) async fn published_model_log<'a>(
    host: Option<&Host>,
    db: &mut SqliteConnection,
    connection_id: &str,
    destination_revision: i64,
    model: &'a str,
) -> Option<&'a str> {
    let host = host?;
    // Optional telemetry must not fail or admit the underlying operation.
    let (name, proof): (String, Vec<u8>) = sqlx::query_as(
        "SELECT c.name,p.verifier FROM provider_connections c
         JOIN portable_providers p ON p.connection_id=c.id
         WHERE c.id=? AND c.destination_revision=? AND c.enabled",
    )
    .bind(connection_id)
    .bind(destination_revision)
    .fetch_optional(db)
    .await
    .ok()
    .flatten()?;
    host.permits_model_log(&name, &proof, model)
        .then_some(model)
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
    let mut settlement = None;
    if !paused {
        settlement = reconcile(&mut tx, &settings, fresh).await?;
        if let Some(dir) = &host.link {
            crate::workers::pair_local(&mut tx, dir, fresh, false, op).await?;
        }
    }
    tx.commit().await?;
    log_settlement(op, settlement);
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
) -> Result<Option<(String, &'static str)>> {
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
    let mut pending_evidence = None;
    let mut settlement = None;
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
        if changed {
            pending_evidence = sqlx::query_as::<_,(String,Vec<u8>,sqlx::types::Json<Vec<Observation>>,Option<String>)>(
                "SELECT provider_name,verifier,evidence,prior_connection_id FROM portable_pending_evidence WHERE operation_id=?"
            ).bind(&id).fetch_optional(&mut *db).await?;
            if pending_evidence.is_some() && !sqlx::query_scalar::<_,bool>(
                "SELECT EXISTS(SELECT 1 FROM provider_writes w,hive_runtime h WHERE w.operation_id=? AND w.revision=h.revision+1)"
            ).bind(&id).fetch_one(&mut *db).await? {
                return Err(Error("config-write-ambiguous"));
            }
        }
        // The child evidence disappears on either commit or cancellation in this same transaction.
        sqlx::query("DELETE FROM portable_pending")
            .execute(&mut *db)
            .await?;
        settlement = Some((id, status));
    }
    sqlx::query("UPDATE portable_store SET providers_disabled=0 WHERE providers_disabled")
        .execute(&mut *db)
        .await?;
    if !fresh && !changed {
        return Ok(settlement);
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
            sqlx::query("UPDATE portable_providers SET review_denied=0,selected_models='[]' WHERE connection_id=?")
                .bind(id)
                .execute(&mut *db)
                .await?;
            sqlx::query("UPDATE provider_connections SET enabled=0,revision=?,destination_revision=? WHERE id=?").bind(revision).bind(revision).bind(id).execute(&mut *db).await?;
            sqlx::query("UPDATE portable_bindings SET enabled=0,invalidated_reason='provider-destination-changed'
                WHERE connection_id=? AND enabled")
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
        let auth = p.scheme().header_type();
        sqlx::query("INSERT INTO provider_connections(id,name,provider,base_url,enabled,revision,destination_revision,protocol) VALUES(?,?,?,?,1,?,?,?)
            ON CONFLICT(id) DO UPDATE SET name=excluded.name,provider=excluded.provider,base_url=excluded.base_url,protocol=excluded.protocol,revision=excluded.revision,
            destination_revision=CASE WHEN ? THEN excluded.destination_revision ELSE provider_connections.destination_revision END")
            .bind(&id).bind(&p.name).bind(provider).bind(&p.base_url).bind(revision).bind(revision).bind(p.protocol).bind(replace).execute(&mut *db).await?;
        // A new destination drops prior presence evidence. Removing a pick also
        // drops its focused confirmation, so a later manual re-add cannot reuse it.
        sqlx::query("INSERT INTO portable_providers(connection_id,verifier,auth,allowed) VALUES(?,?,?,?)
          ON CONFLICT(connection_id) DO UPDATE SET verifier=excluded.verifier,auth=excluded.auth,allowed=excluded.allowed,
            discovered=CASE WHEN ? THEN NULL ELSE discovered END,
            selected_models=CASE WHEN ? THEN '[]' ELSE (
              SELECT json_group_array(s.value) FROM json_each(portable_providers.selected_models) s
              WHERE s.value IN (SELECT value FROM json_each(excluded.allowed))
            ) END")
            .bind(&id).bind(proof).bind(auth).bind(&allowed).bind(replace).bind(replace).execute(&mut *db).await?;
        sqlx::query("UPDATE portable_bindings SET enabled=0,invalidated_reason=CASE WHEN ?1
              THEN 'provider-destination-changed' ELSE 'provider-model-withdrawn' END
             WHERE connection_id=?2 AND enabled AND (?1 OR model NOT IN (SELECT value FROM json_each(?3)))")
          .bind(replace).bind(&id).bind(allowed).execute(&mut *db).await?;
    }
    if let Some((name, verifier, rows, prior_id)) = pending_evidence {
        let p = providers
            .iter()
            .find(|p| p.name == name && p.verifier() == verifier)
            .ok_or(Error("config-reference-mismatch"))?;
        let id = install_selected(db, &settings.document, p, &rows).await?;
        if let Some((op, "committed")) = &settlement {
            sqlx::query("UPDATE provider_writes SET connection_id=? WHERE operation_id=?")
                .bind(&id)
                .bind(op)
                .execute(&mut *db)
                .await?;
        }
        if prior_id.is_some_and(|expected| id != expected) {
            return Err(Error("config-reference-mismatch"));
        }
    }
    sqlx::query("UPDATE portable_store SET document_hash=?")
        .bind(&settings.hash)
        .execute(db)
        .await?;
    Ok(settlement)
}

fn log_settlement(op: &Operation, result: Option<(String, &'static str)>) {
    if let Some((id, status)) = result {
        runtime_event!(op,tracing::Level::INFO,event="config.settlement",operationId=%id,outcome=status);
    }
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
use std::time::{Duration, Instant};
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(20);
const PAGE_TIMEOUT: Duration = Duration::from_secs(5);
const PAGE_LIMIT: usize = 16;
const PAGE_BYTES: usize = 1024 * 1024;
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
        api_key: Option<EnteredKey>,
        allowed_models: Vec<String>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        preview_receipt: Option<Uuid>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        draft_id: Option<Uuid>,
    },
}
#[derive(Deserialize)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Discovery {
    Saved {
        id: Uuid,
        expected_revision: i64,
    },
    Draft {
        expected_revision: i64,
        draft: ConnectionDraft,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConnectionDraft {
    #[serde(default, deserialize_with = "present")]
    id: Option<Uuid>,
    base_url: String,
    protocol: Protocol,
    auth: Auth,
    #[serde(default, deserialize_with = "present")]
    api_key: Option<EnteredKey>,
}
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}
impl Discovery {
    pub fn is_draft(&self) -> bool {
        matches!(self, Self::Draft { .. })
    }
}
async fn revision(db: &mut SqliteConnection, expected: i64) -> Result<()> {
    settled(db).await?;
    let state = providers::state(db).await?;
    check_revision(&state, expected)
}
fn check_revision(state: &providers::State, expected: i64) -> Result<()> {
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
    async fn configured(&self, db: &mut SqliteConnection, id: &str) -> Result<(usize, i64)> {
        let (name, proof, revision) = sqlx::query_as::<_, (String, Vec<u8>, i64)>(
            "SELECT c.name,p.verifier,c.destination_revision FROM provider_connections c
             JOIN portable_providers p ON c.id=p.connection_id WHERE c.id=? AND c.enabled",
        )
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or(Error("not-found"))?;
        self.document
            .providers
            .iter()
            .position(|p| p.name == name && p.verifier() == proof)
            .map(|index| (index, revision))
            .ok_or(Error("config-reference-mismatch"))
    }
}
impl Host {
    pub async fn save(
        &self,
        pool: &SqlitePool,
        edit: Edit,
        op: &Operation,
        owner: &str,
    ) -> Result<Value> {
        self.save_checked(pool, edit, op, owner, None).await
    }
    async fn save_checked(
        &self,
        pool: &SqlitePool,
        edit: Edit,
        op: &Operation,
        owner: &str,
        guard: Option<owner::Save<'_>>,
    ) -> Result<Value> {
        let mut live = self.settings.write().await;
        runtime_event!(op,tracing::Level::DEBUG,event="config.save",operationId=%edit.operation_id,stage="validation",expectedRevision=edit.expected_revision,outcome="started");
        live.unchanged()?;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(g) = &guard {
            g.actor.check(&mut tx).await?;
        }
        let id = edit.operation_id.to_string();
        // Old manual writes retain RC.4's receipt format. A receipt-backed intent is also
        // owner-bound on replay, before consulting the intentionally ephemeral preview cache.
        let intent = if let Some(g) = &guard {
            g.intent.clone()
        } else {
            let body = if matches!(
                &edit.change,
                FileChange::Save {
                    preview_receipt: Some(_),
                    ..
                }
            ) {
                serde_json::to_string(&(owner, &edit))
            } else {
                serde_json::to_string(&edit)
            };
            db::digest(&Zeroizing::new(body.map_err(|_| Error("invalid-input"))?))
        };
        if let Some((previous, status, n, connection)) = sqlx::query_as::<
            _,
            (Vec<u8>, String, i64, Option<String>),
        >(
            "SELECT intent,status,revision,connection_id FROM provider_writes WHERE operation_id=?",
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
            if guard.is_some() {
                return Ok(json!({"operationId":id,"revision":n,"connectionId":connection}));
            }
            return Ok(json!({"operationId":id,"revision":n}));
        }
        revision(&mut tx, edit.expected_revision).await?;
        if let Some(g) = &guard {
            g.check(&mut tx).await?;
        }
        let mut document = live.document.clone();
        let mut observations = None;
        let mut selection_report = vec![];
        let (changed, selected, known_id) = match edit.change {
            FileChange::Remove { remove_id } => {
                let remove_id = remove_id.to_string();
                let name = sqlx::query_scalar::<_,String>("SELECT name FROM provider_connections c JOIN portable_providers p ON p.connection_id=c.id WHERE c.id=? AND (c.enabled OR p.review_denied)")
                    .bind(&remove_id).fetch_optional(&mut *tx).await?.ok_or(Error("not-found"))?;
                let index = document
                    .providers
                    .iter()
                    .position(|p| p.name == name)
                    .ok_or(Error("not-found"))?;
                document.providers.remove(index);
                ("remove".into(), None, Some(remove_id))
            }
            FileChange::Save {
                id,
                name,
                base_url,
                protocol,
                api_key,
                auth,
                allowed_models,
                preview_receipt,
                draft_id,
            } => {
                let id = id.map(|uuid| uuid.to_string());
                let index = if let Some(id) = id.as_deref() {
                    Some(live.configured(&mut tx, id).await?)
                } else {
                    None
                };
                destination(&base_url, protocol)?;
                let (api_key, _) = connection_key(
                    index.map(|(i, _)| &document.providers[i]),
                    &base_url,
                    protocol,
                    api_key.as_ref(),
                )?;
                let updated = Upstream {
                    name,
                    base_url,
                    protocol,
                    api_key,
                    auth,
                    allowed_models,
                };
                let old = index.map(|(index, _)| &document.providers[index]);
                if updated.allowed_models.len() > capabilities::MAX_MODELS {
                    return Err(Error("invalid-model-list"));
                }
                for model in &updated.allowed_models {
                    providers::model_id(model)?;
                    document
                        .known_secrets(Some(&updated.api_key))
                        .require_no_echo(model)?;
                }
                match (preview_receipt, draft_id) {
                    (None, Some(_)) => return Err(Error("preview-expired")),
                    (Some(handle), _) => {
                        if id.is_none() != draft_id.is_some() {
                            return Err(Error("preview-expired"));
                        }
                        let scope = PreviewScope {
                            owner: owner.to_owned(),
                            id: id.clone(),
                            draft: draft_id,
                            revision: edit.expected_revision,
                            verifier: updated.verifier_for(""),
                        };
                        observations = Some(
                            self.previews
                                .lock()
                                .map_err(|_| Error("storage-failed"))?
                                .selected(handle, scope, &updated.allowed_models, Instant::now())?,
                        );
                    }
                    (None, None) => {}
                }
                if tracing::enabled!(target:"hive",tracing::Level::INFO) {
                    let prior = match (&id, index, old) {
                        (Some(id), Some((_, rev)), Some(old))
                            if old.verifier_for("") == updated.verifier_for("") =>
                        {
                            let ids = updated
                                .allowed_models
                                .iter()
                                .map(String::as_str)
                                .collect::<Vec<_>>();
                            capabilities::history(&mut tx, id, rev, &ids).await?
                        }
                        _ => Default::default(),
                    };
                    let received = observations
                        .as_deref()
                        .unwrap_or_default()
                        .iter()
                        .map(|m| (m.id.as_str(), m))
                        .collect::<std::collections::HashMap<_, _>>();
                    selection_report = updated
                        .allowed_models
                        .iter()
                        .map(|model| {
                            if let Some(m) = received.get(model.as_str()) {
                                ModelReport::new(updated.protocol, m, &prior)
                            } else {
                                let p = prior.get(model).map(|(v, b)| (v.as_slice(), *b));
                                let e = capabilities::resolve(updated.protocol, model, p);
                                ModelReport(
                                    model.clone(),
                                    e.levels,
                                    Declaration::Omitted,
                                    e.source,
                                    vec![],
                                )
                            }
                        })
                        .collect();
                }
                let changed = [
                    ("name", old.is_none_or(|v| v.name != updated.name)),
                    (
                        "baseUrl",
                        old.is_none_or(|v| v.base_url != updated.base_url),
                    ),
                    (
                        "protocol",
                        old.is_none_or(|v| v.protocol != updated.protocol),
                    ),
                    ("auth", old.is_none_or(|v| v.scheme() != updated.scheme())),
                    ("apiKey", old.is_none_or(|v| v.api_key != updated.api_key)),
                    (
                        "allowedModels",
                        old.is_none_or(|v| v.allowed_models != updated.allowed_models),
                    ),
                ]
                .into_iter()
                .filter_map(|(field, changed)| changed.then_some(field))
                .collect::<Vec<_>>()
                .join(",");
                let index = index.map_or(document.providers.len(), |(i, _)| i);
                if index < document.providers.len() {
                    document.providers[index] = updated;
                } else {
                    document.providers.push(updated);
                }
                (changed, Some(index), id)
            }
        };
        document.validate()?;
        // Keep an independent guard at serialization using both known documents.
        let mut capture = ModelCapture::new(selection_report, |id| {
            live.document.known_secrets(None).permits_model(id)
                && document.known_secrets(None).permits_model(id)
        });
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
        let connection_id = if next.hash == live.hash {
            let connection_id = known_id.ok_or(Error("config-reference-mismatch"))?;
            if let Some(rows) = observations.as_ref() {
                let p = selected
                    .and_then(|i| next.document.providers.get(i))
                    .ok_or(Error("config-reference-mismatch"))?;
                if install_selected(&mut tx, &next.document, p, rows).await? != connection_id {
                    return Err(Error("config-reference-mismatch"));
                }
            }
            sqlx::query("UPDATE hive_runtime SET revision=?")
                .bind(n)
                .execute(&mut *tx)
                .await?;
            sqlx::query("INSERT INTO provider_writes(operation_id,revision,intent,status,connection_id) VALUES(?,?,?,'committed',?)")
                .bind(&id)
                .bind(n)
                .bind(intent).bind(&connection_id)
                .execute(&mut *tx)
                .await?;
            if let Some(g) = &guard {
                g.check(&mut tx).await?;
            }
            tx.commit().await?;
            connection_id
        } else {
            let parent = next.path.parent().ok_or(Error("config-directory"))?;
            let mut stage =
                tempfile::NamedTempFile::new_in(parent).map_err(|_| Error("config-stage"))?;
            stage
                .write_all(text.as_bytes())
                .and_then(|_| stage.as_file().sync_all())
                .map_err(|_| Error("config-sync"))?;
            sqlx::query("INSERT INTO provider_writes(operation_id,revision,intent,status,connection_id) VALUES(?,?,?,'pending',?)")
                .bind(&id)
                .bind(n)
                .bind(intent).bind(&known_id)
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
            if let Some(rows) = observations.as_ref() {
                let p = selected
                    .and_then(|i| next.document.providers.get(i))
                    .ok_or(Error("config-reference-mismatch"))?;
                sqlx::query("INSERT INTO portable_pending_evidence(operation_id,provider_name,verifier,evidence,prior_connection_id) VALUES(?,?,?,?,?)")
                    .bind(&id).bind(&p.name).bind(p.verifier()).bind(sqlx::types::Json(rows)).bind(known_id.as_deref())
                    .execute(&mut *tx).await?;
            }
            live.unchanged()?;
            if let Some(g) = &guard {
                g.check(&mut tx).await?;
                if let Some(share) = g.share
                    && sqlx::query("UPDATE provider_shares SET reservation=? WHERE id=? AND owner_id=? AND reservation IS NULL AND expires_at>unixepoch()")
                        .bind(&id).bind(share.to_string()).bind(owner).execute(&mut *tx).await?.rows_affected()!=1{
                    return Err(Error("share-unavailable"));
                }
            }
            tx.commit().await?;
            runtime_event!(op,tracing::Level::INFO,event="config.save",operationId=%id,parentOperationId=op.parent_id.as_deref(),
                connectionId=known_id.as_deref(),
                stage="publish",expectedRevision=edit.expected_revision,changedFields=changed.as_str(),
                outcome="pending",committed=false);
            let publication: Result<String> = async {
                // Serialize revocation with the final authorization and rename.
                let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
                if let Some(g) = &guard {
                    g.actor.check(&mut tx).await?;
                    if let Some(share) = g.share {
                        owner::check_share(&mut tx, owner, share, Some(&id)).await?;
                    }
                }
                live.unchanged()?;
                stage
                    .persist(&next.path)
                    .map_err(|_| Error("config-publish"))?;
                File::open(parent)
                    .and_then(|f| f.sync_all())
                    .map_err(|_| Error("config-directory-sync"))?;
                next.unchanged()?;
                let settlement = reconcile(&mut tx, &next, false).await?;
                let connection_id = match known_id.as_ref() {
                    Some(id) => id.clone(),
                    None => {
                        let provider = selected
                            .and_then(|i| next.document.providers.get(i))
                            .ok_or(Error("config-reference-mismatch"))?;
                        published_connection(&mut tx, provider).await?
                    }
                };
                sqlx::query("UPDATE provider_writes SET connection_id=? WHERE operation_id=?")
                    .bind(&connection_id)
                    .bind(&id)
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
                log_settlement(op, settlement);
                Ok(connection_id)
            }
            .await;
            let connection_id = publication.map_err(|error| {
                runtime_event!(op,tracing::Level::ERROR,event="config.save",operationId=%id,stage="publish",reason=error.0,outcome="pending");
                Error("config-publication-unconfirmed")
            })?;
            *live = next;
            connection_id
        };
        if live.unchanged().is_err() {
            capture.withhold_all();
        }
        log_save(op, &id, &connection_id, n, &changed, &capture);
        if guard.is_some() {
            return Ok(json!({"operationId":id,"revision":n,"connectionId":connection_id}));
        }
        Ok(json!({"operationId":id,"revision":n}))
    }
    pub async fn settle(&self, pool: &SqlitePool, id: Uuid, op: &Operation) -> Result<()> {
        self.settle_checked(pool, id, op, None).await
    }
    pub(crate) async fn settle_checked(
        &self,
        pool: &SqlitePool,
        id: Uuid,
        op: &Operation,
        actor: Option<&crate::oauth::OwnerProof>,
    ) -> Result<()> {
        let mut live = self.settings.write().await;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(actor) = actor {
            actor.check(&mut tx).await?;
        }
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
            let settlement = reconcile(&mut tx, &disk, false).await?;
            tx.commit().await?;
            log_settlement(op, settlement);
            *live = disk;
        }
        Ok(())
    }
}
impl Upstream {
    fn suffix(&self, models: bool) -> &'static str {
        match (self.protocol, models) {
            (Protocol::Messages, true) => "/v1/models",
            (Protocol::Messages, false) => "/v1/messages",
            (Protocol::Responses, true) => "/models",
            (Protocol::Responses, false) => "/responses",
            _ => unreachable!("validated configuration"),
        }
    }
    fn target(&self, models: bool) -> Result<ProviderTarget> {
        let url = destination(&self.base_url, self.protocol)?;
        let prefix = url.path().trim_matches('/');
        let prefix_segments = if prefix.is_empty() {
            0
        } else {
            prefix.split('/').count()
        };
        let omitted = (prefix_segments > 0).then_some("sensitive-prefix");
        Ok(ProviderTarget {
            scheme: if url.scheme() == "https" {
                "https"
            } else {
                "http"
            },
            host: url.host_str().map(str::to_owned),
            port: url.port_or_known_default().unwrap_or(0),
            suffix: self.suffix(models),
            prefix_segments,
            omitted,
        })
    }
    pub fn request(&self, client: &reqwest::Client, models: bool) -> reqwest::RequestBuilder {
        let endpoint = format!(
            "{}{}",
            self.base_url.trim_end_matches('/'),
            self.suffix(models)
        );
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
#[derive(Clone)]
pub struct ProviderTarget {
    pub scheme: &'static str,
    pub host: Option<String>,
    pub port: u16,
    pub suffix: &'static str,
    pub prefix_segments: usize,
    pub omitted: Option<&'static str>,
}
impl ProviderTarget {
    fn withhold_host(&mut self, unverified: bool) {
        self.host = None;
        self.omitted = Some(match (unverified, self.prefix_segments > 0) {
            (false, false) => "credential-echo",
            (false, true) => "credential-echo-and-sensitive-prefix",
            (true, false) => "configuration-unverified",
            (true, true) => "configuration-unverified-and-sensitive-prefix",
        });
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
    #[serde(default, deserialize_with = "present")]
    capabilities: Option<Value>,
}

#[derive(Serialize)]
struct ModelReport(String, Vec<String>, Declaration, &'static str, Vec<String>);
impl ModelReport {
    fn new(protocol: Protocol, m: &Observation, prior: &capabilities::Prior) -> Self {
        let e = capabilities::observed(protocol, m, prior);
        Self(
            m.id.clone(),
            e.levels,
            m.declared,
            e.source,
            m.levels.clone(),
        )
    }
}

struct ModelCapture {
    parts: Vec<String>,
    visible: usize,
    omitted: usize,
}
impl ModelCapture {
    fn new(rows: impl IntoIterator<Item = ModelReport>, can_log: impl Fn(&str) -> bool) -> Self {
        let mut omitted = 0;
        let visible = rows
            .into_iter()
            .filter(|row| {
                if can_log(&row.0) {
                    return true;
                }
                omitted += 1;
                false
            })
            .collect::<Vec<_>>();
        Self {
            parts: model_parts(&visible),
            visible: visible.len(),
            omitted,
        }
    }
    fn withhold_all(&mut self) {
        self.parts.clear();
        self.omitted += self.visible;
        self.visible = 0;
    }
}
fn model_parts(models: &[ModelReport]) -> Vec<String> {
    let mut parts = vec![];
    let mut part = String::from("[");
    for model in models {
        let item = serde_json::to_string(model).expect("validated model data");
        if part.len() + item.len() + 2 > 4096 {
            part.push(']');
            parts.push(std::mem::replace(&mut part, String::from("[")));
        }
        if part.len() > 1 {
            part.push(',');
        }
        part.push_str(&item);
    }
    if part.len() > 1 {
        part.push(']');
        parts.push(part);
    }
    parts
}

fn log_save(
    op: &Operation,
    id: &str,
    connection_id: &str,
    revision: i64,
    changed: &str,
    capture: &ModelCapture,
) {
    if !tracing::enabled!(target:"hive", tracing::Level::INFO) {
        return;
    }
    let parts = capture.parts.len();
    for (i, payload) in capture.parts.iter().enumerate() {
        runtime_event!(
            op,
            tracing::Level::INFO,
            event = "config.save",
            operationId = id,
            connectionId = connection_id,
            parentOperationId = op.parent_id.as_deref(),
            stage = "result",
            outcome = "models",
            modelPart = i + 1,
            modelParts = parts,
            modelData = payload.as_str()
        );
    }
    runtime_event!(
        op,
        tracing::Level::INFO,
        event = "config.save",
        operationId = id,
        connectionId = connection_id,
        parentOperationId = op.parent_id.as_deref(),
        stage = "result",
        outcome = "committed",
        changedFields = changed,
        resultingRevision = revision,
        modelCount = capture.visible,
        modelParts = parts,
        omittedModelCount = capture.omitted,
        committed = true
    );
}

// Network discovery releases the database lock. Check the original session
// inside the transaction that publishes results, even after a fresh sign-in.
pub(crate) async fn check_session(
    db: &mut SqliteConnection,
    owner: &str,
    session: &str,
) -> Result<()> {
    if !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM tower_sessions,owners WHERE id=? AND expiry_date>? AND owner_id=?)",
    )
    .bind(session)
    .bind(time::OffsetDateTime::now_utc())
    .bind(owner)
    .fetch_one(db)
    .await?
    {
        return Err(Error("unauthenticated"));
    }
    Ok(())
}

struct DiscoveryRun<'a> {
    op: &'a Operation,
    owner: &'a str,
    auth: owner::Authorization<'a>,
    pool: &'a SqlitePool,
    id: Option<String>,
    expected: i64,
    draft: bool,
    company: Option<String>,
    observed: Option<i64>,
    dispatched: bool,
    stage: &'static str,
    page: usize,
    status: Option<u16>,
    page_started: Option<Instant>,
    page_duration: Option<u64>,
}
impl DiscoveryRun<'_> {
    fn mode(&self) -> &'static str {
        if self.draft { "preview" } else { "refresh" }
    }
    async fn check(&mut self, db: &mut SqliteConnection) -> Result<()> {
        settled(db).await?;
        let state = providers::state(db).await?;
        self.observed = Some(state.revision);
        let result = check_revision(&state, self.expected);
        self.company = Some(state.company_id);
        result?;
        self.auth.check(db, self.owner).await?;
        if sqlx::query_scalar::<_, bool>("SELECT providers_disabled FROM portable_store")
            .fetch_one(db)
            .await?
        {
            return Err(Error("providers-disabled"));
        }
        Ok(())
    }
    fn failed(&self, error: &Error) {
        macro_rules! rejected {
            ($level:expr,$outcome:expr) => {
                runtime_event!(self.op,$level,event="provider.discovery",operationId=%self.op.id,
                    parentOperationId=self.op.parent_id.as_deref(),ownerId=self.owner,companyId=self.company.as_deref(),
                    connectionId=self.id.as_deref(),mode=self.mode(),method="GET",stage=self.stage,
                    expectedRevision=self.expected,observedRevision=self.observed,page=self.page,
                    status=self.status,durationMs=self.page_duration,reason=error.0,outcome=$outcome,
                    dispatched=self.dispatched,committed=false)
            };
        }
        match error.0 {
            "provider-transport"
            | "provider-timeout"
            | "invalid-model-page"
            | "invalid-model-list"
            | "invalid-model-cursor"
            | "model-page-limit"
            | "storage-failed" => {
                rejected!(tracing::Level::ERROR, "failed")
            }
            _ => rejected!(tracing::Level::WARN, "rejected"),
        }
    }
    fn completed(
        &self,
        models: &[Observation],
        revision: i64,
        protocol: Protocol,
        prior: &capabilities::Prior,
        secrets: Option<KnownSecrets<'_>>,
    ) {
        if !tracing::enabled!(target:"hive", tracing::Level::INFO) {
            return;
        }
        let capture = ModelCapture::new(
            models.iter().map(|m| ModelReport::new(protocol, m, prior)),
            |id| secrets.is_some_and(|known| known.permits_model(id)),
        );
        let model_parts = capture.parts.len();
        for (index, payload) in capture.parts.iter().enumerate() {
            runtime_event!(self.op,tracing::Level::INFO,event="provider.discovery",operationId=%self.op.id,
                parentOperationId=self.op.parent_id.as_deref(),connectionId=self.id.as_deref(),
                mode=self.mode(),stage="result",outcome="models",modelPart=index+1,modelParts=model_parts,modelData=payload.as_str());
        }
        runtime_event!(self.op,tracing::Level::INFO,event="provider.discovery",operationId=%self.op.id,
            parentOperationId=self.op.parent_id.as_deref(),ownerId=self.owner,companyId=self.company.as_deref(),
            connectionId=self.id.as_deref(),mode=self.mode(),method="GET",stage="result",
            expectedRevision=self.expected,observedRevision=self.observed,resultingRevision=revision,
            modelCount=capture.visible,modelParts=model_parts,omittedModelCount=capture.omitted,dispatched=true,
            outcome=if self.draft {"preview"} else {"committed"},committed=!self.draft);
    }
}

fn listing_status(status: reqwest::StatusCode) -> Result<()> {
    if status.is_success() {
        return Ok(());
    }
    Err(Error(match status.as_u16() {
        300..=399 => "provider-redirect",
        401 | 403 => "provider-authentication",
        404 => "provider-not-found",
        405 => "provider-method-not-allowed",
        429 => "provider-rate-limit",
        _ => "provider-rejected",
    }))
}
fn listing_transport(error: reqwest::Error) -> Error {
    Error(if error.is_timeout() {
        "provider-timeout"
    } else {
        "provider-transport"
    })
}

impl Host {
    async fn pages(
        &self,
        p: &Upstream,
        key_source: &'static str,
        target: &ProviderTarget,
        file_hash: &[u8],
        run: &mut DiscoveryRun<'_>,
    ) -> Result<Vec<Observation>> {
        let mut models = vec![];
        let mut seen = HashSet::new();
        let mut cursor = None::<String>;
        for page in 1..=PAGE_LIMIT {
            let mut target = target.clone();
            self.review_target(p, &mut target);
            let mut req = p.request(&self.client, true).timeout(PAGE_TIMEOUT);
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
            run.page = page;
            run.status = None;
            {
                let live = self.settings.read().await;
                live.unchanged()?;
                if live.file_hash != file_hash {
                    return Err(Error("config-changed"));
                }
                let mut tx = run.pool.begin().await?;
                run.check(&mut tx).await?;
            }
            run.stage = "dispatch";
            run.dispatched = true;
            runtime_event!(run.op,tracing::Level::INFO,event="provider.discovery",operationId=%run.op.id,
                parentOperationId=run.op.parent_id.as_deref(),connectionId=run.id.as_deref(),
                mode=run.mode(),method="GET",page,cursorPosition=page-1,protocol=?p.protocol,
                pageTimeoutMs=PAGE_TIMEOUT.as_millis() as u64,overallTimeoutMs=DISCOVERY_TIMEOUT.as_millis() as u64,
                limitBytes=PAGE_BYTES,pageLimit=PAGE_LIMIT,
                providerScheme=target.scheme,providerHost=target.host.as_deref(),providerPort=target.port,
                routeSuffix=target.suffix,prefixSegments=target.prefix_segments,
                omittedSegments=target.prefix_segments,omissionReason=target.omitted,
                authType=p.scheme().header_type(),keySource=key_source,
                stage=run.stage,outcome="dispatched");
            let sent = Instant::now();
            run.page_started = Some(sent);
            let mut response = req.send().await.map_err(listing_transport)?;
            let status = response.status();
            run.stage = "headers";
            run.status = Some(status.as_u16());
            runtime_event!(run.op,tracing::Level::INFO,event="provider.discovery",operationId=%run.op.id,
                parentOperationId=run.op.parent_id.as_deref(),connectionId=run.id.as_deref(),mode=run.mode(),method="GET",
                page,protocol=?p.protocol,status=status.as_u16(),durationMs=sent.elapsed().as_millis() as u64,
                stage=run.stage,outcome="received",dispatched=true,committed=false);
            if let Err(error) = listing_status(status) {
                let mut capture = crate::diagnostics::provider::Capture::default();
                capture.read(response).await;
                runtime_event!(run.op,tracing::Level::ERROR,event="provider.discovery",operationId=%run.op.id,
                    page,protocol=?p.protocol,status=status.as_u16(),reason=error.0,
                    responseBody=capture.body(self,p),truncated=capture.incomplete,stage="body",outcome="failed");
                return Err(error);
            }
            run.stage = "body";
            let reading = Instant::now();
            let mut raw = Zeroizing::new(Vec::new());
            let mut capture = crate::diagnostics::provider::Capture::default();
            let parsed = async {
                while let Some(bytes) = response.chunk().await.map_err(listing_transport)? {
                    capture.push(&bytes);
                    if raw.len() + bytes.len() > PAGE_BYTES {
                        return Err(Error("model-page-limit"));
                    }
                    raw.extend_from_slice(&bytes);
                }
                runtime_event!(run.op,tracing::Level::TRACE,event="provider.discovery",operationId=%run.op.id,
                    parentOperationId=run.op.parent_id.as_deref(),mode=run.mode(),page,status=status.as_u16(),
                    byteCount=raw.len(),durationMs=reading.elapsed().as_millis() as u64,stage=run.stage,outcome="read");
                run.stage = "page-validation";
                let data = serde_json::from_slice::<Page>(&raw)
                    .map_err(|_| Error("invalid-model-page"))?;
                if p.protocol == Protocol::Messages && data.has_more.is_none() {
                    return Err(Error("invalid-model-page"));
                }
                if data.has_more == Some(true)
                    && (data.data.is_empty() || data.last_id.as_ref() != data.data.last().map(|m| &m.id)) {
                    return Err(Error("invalid-model-cursor"));
                }
                let count = data.data.len();
                {
                    let live = self.settings.read().await;
                    if live.file_hash != file_hash || live.unchanged().is_err() {
                        return Err(Error("config-changed"));
                    }
                    let secrets = live.document.known_secrets(Some(&p.api_key));
                    for model in data.data {
                        secrets.require_no_echo(&model.id)?;
                        providers::model_id(&model.id).map_err(|_| Error("invalid-model-list"))?;
                        if !seen.insert(model.id.clone()) || seen.len() > 4096 {
                            return Err(Error("invalid-model-list"));
                        }
                        models.push(Observation::from_provider(model.id, model.capabilities));
                    }
                }
                Ok((count, data.has_more, data.last_id))
            }.await;
            let (count, has_more, last_id) = parsed.inspect_err(|error| {
                capture.incomplete |= run.stage == "body";
                runtime_event!(run.op,tracing::Level::ERROR,event="provider.discovery",operationId=%run.op.id,
                    page,status=status.as_u16(),reason=error.0,responseBody=capture.body(self,p),truncated=capture.incomplete,stage=run.stage,outcome="failed");
            })?;
            runtime_event!(run.op,tracing::Level::DEBUG,event="provider.discovery",operationId=%run.op.id,
                page,status=status.as_u16(),responseBody=capture.body(self,p),truncated=capture.incomplete,stage="body",outcome="captured");
            runtime_event!(run.op,tracing::Level::DEBUG,event="provider.discovery",operationId=%run.op.id,
                parentOperationId=run.op.parent_id.as_deref(),mode=run.mode(),page,cursorPosition=page-1,
                byteCount=raw.len(),limitBytes=PAGE_BYTES,modelCount=count,
                durationMs=sent.elapsed().as_millis() as u64,stage=run.stage,outcome="validated");
            if has_more != Some(true) {
                return Ok(models);
            }
            cursor = last_id;
        }
        Err(Error("model-page-limit"))
    }
    pub async fn discover(
        &self,
        pool: &SqlitePool,
        input: Discovery,
        op: &Operation,
        owner: &str,
        session: &str,
    ) -> Result<Value> {
        self.discover_checked(
            pool,
            input,
            op,
            owner,
            owner::Authorization::Session(session),
        )
        .await
    }
    async fn discover_checked(
        &self,
        pool: &SqlitePool,
        input: Discovery,
        op: &Operation,
        owner: &str,
        auth: owner::Authorization<'_>,
    ) -> Result<Value> {
        let (id, expected) = match &input {
            Discovery::Saved {
                id,
                expected_revision,
            } => (Some(*id), *expected_revision),
            Discovery::Draft {
                draft,
                expected_revision,
            } => (draft.id, *expected_revision),
        };
        let mut run = DiscoveryRun {
            op,
            owner,
            auth,
            pool,
            id: id.map(|v| v.to_string()),
            expected,
            draft: input.is_draft(),
            company: None,
            observed: None,
            dispatched: false,
            stage: "validation",
            page: 0,
            status: None,
            page_started: None,
            page_duration: None,
        };
        runtime_event!(op,tracing::Level::INFO,event="provider.discovery",operationId=%op.id,
            parentOperationId=op.parent_id.as_deref(),ownerId=owner,
            connectionId=run.id.as_deref(),mode=run.mode(),method="GET",expectedRevision=expected,
            stage=run.stage,outcome="started",dispatched=false,committed=false);
        let result = self.discover_models(pool, input, &mut run).await;
        if let Err(error) = &result {
            run.failed(error);
        }
        result
    }

    async fn discover_models(
        &self,
        pool: &SqlitePool,
        input: Discovery,
        run: &mut DiscoveryRun<'_>,
    ) -> Result<Value> {
        let (p, key_source, connection_revision, file_hash, target, same_destination) = {
            let live = self.settings.read().await;
            live.unchanged()?;
            let mut tx = pool.begin().await?;
            run.check(&mut tx).await?;
            let configured = match &run.id {
                Some(id) => Some(live.configured(&mut tx, id).await?),
                None => None,
            };
            let prior = configured.map(|(index, _)| &live.document.providers[index]);
            let (p, source) = match input {
                Discovery::Saved { .. } => (prior.ok_or(Error("not-found"))?.clone(), "stored"),
                Discovery::Draft { draft, .. } => {
                    destination(&draft.base_url, draft.protocol)?;
                    let (api_key, source) = connection_key(
                        prior,
                        &draft.base_url,
                        draft.protocol,
                        draft.api_key.as_ref(),
                    )?;
                    (
                        Upstream {
                            name: String::new(),
                            allowed_models: vec![],
                            protocol: draft.protocol,
                            base_url: draft.base_url,
                            auth: Some(draft.auth),
                            api_key,
                        },
                        source,
                    )
                }
            };
            tx.commit().await?;
            let mut target = p.target(true)?;
            if target.host.as_deref().is_some_and(|host| {
                !live
                    .document
                    .known_secrets(Some(&p.api_key))
                    .permits_host(host)
            }) {
                target.withhold_host(false);
            }
            let same_destination = prior.is_some_and(|v| v.verifier_for("") == p.verifier_for(""));
            (
                p,
                source,
                configured.map(|(_, revision)| revision),
                live.file_hash.clone(),
                target,
                same_destination,
            )
        };
        let outcome = tokio::time::timeout(
            DISCOVERY_TIMEOUT,
            self.pages(&p, key_source, &target, &file_hash, run),
        )
        .await
        .unwrap_or(Err(Error("provider-timeout")));
        run.page_duration = run.page_started.map(|at| at.elapsed().as_millis() as u64);
        let network_stage = run.stage;
        run.stage = "reauthorization";
        let live = self.settings.read().await;
        live.unchanged()?;
        if live.file_hash != file_hash {
            return Err(Error("config-changed"));
        }
        let mut tx = if run.draft || outcome.is_err() {
            pool.begin().await?
        } else {
            pool.begin_with("BEGIN IMMEDIATE").await?
        };
        run.check(&mut tx).await?;
        if let Some(id) = &run.id
            && Some(live.configured(&mut tx, id).await?.1) != connection_revision
        {
            return Err(Error("stale-revision"));
        }
        let models = match outcome {
            Ok(models) => models,
            Err(error) => {
                live.unchanged()?;
                tx.commit().await?;
                run.stage = network_stage;
                return Err(error);
            }
        };
        let ids: Vec<_> = models.iter().map(|m| m.id.as_str()).collect();
        let prior = match (run.id.as_deref(), connection_revision, same_destination) {
            (Some(id), Some(rev), true) if tracing::enabled!(target:"hive",tracing::Level::INFO) => {
                capabilities::history(&mut tx, id, rev, &ids).await?
            }
            _ => Default::default(),
        };
        let revision = if !run.draft {
            run.stage = "commit";
            let id = run.id.as_deref().ok_or(Error("not-found"))?;
            let rev = connection_revision.ok_or(Error("not-found"))?;
            replace_discovered(&mut tx, id, &ids).await?;
            capabilities::install(&mut tx, id, rev, p.protocol, &models).await?;
            // Only explicit history must survive while an ID is unlisted. Bound inference rows.
            sqlx::query(
                "DELETE FROM model_capabilities WHERE connection_id=? AND destination_revision=?
                AND NOT verified AND model NOT IN(SELECT value FROM json_each(?))",
            )
            .bind(id)
            .bind(rev)
            .bind(sqlx::types::Json(&ids))
            .execute(&mut *tx)
            .await?;
            stop_invalid(&mut tx, id, rev).await?;
            sqlx::query_scalar("UPDATE hive_runtime SET revision=revision+1 RETURNING revision")
                .fetch_one(&mut *tx)
                .await?
        } else {
            run.expected
        };
        live.unchanged()?;
        run.auth.check(&mut tx, run.owner).await?;
        if let owner::Authorization::Refresh(_, operation) = run.auth
            && sqlx::query("UPDATE provider_writes SET revision=?,status='committed' WHERE operation_id=? AND status='pending'").bind(revision).bind(operation.to_string()).execute(&mut *tx).await?.rows_affected()!=1{
            return Err(Error("cancelled-write"));
        }
        tx.commit().await?;
        let mut result = json!({"models":ids,"revision":revision});
        if run.draft {
            let draft = run
                .id
                .is_none()
                .then(|| run.auth.share().unwrap_or_else(Uuid::new_v4));
            let scope = PreviewScope {
                owner: run.owner.to_owned(),
                id: run.id.clone(),
                draft,
                revision,
                verifier: p.verifier_for(""),
            };
            let handle = self
                .previews
                .lock()
                .map_err(|_| Error("storage-failed"))?
                .record(scope, models.clone(), Instant::now())?;
            result["previewReceipt"] = json!(handle);
            if let Some(draft_id) = draft {
                result["draftId"] = json!(draft_id);
            }
        }
        let secrets = live
            .unchanged()
            .is_ok()
            .then(|| live.document.known_secrets(Some(&p.api_key)));
        run.completed(&models, revision, p.protocol, &prior, secrets);
        Ok(result)
    }
}

async fn replace_discovered(db: &mut SqliteConnection, id: &str, models: &[&str]) -> Result<()> {
    // A new full observation supersedes the smaller positive selections.
    sqlx::query(
        "UPDATE portable_providers SET discovered=?,selected_models='[]' WHERE connection_id=?",
    )
    .bind(sqlx::types::Json(models))
    .bind(id)
    .execute(db)
    .await?;
    Ok(())
}

async fn install_selected(
    db: &mut SqliteConnection,
    document: &Document,
    p: &Upstream,
    rows: &[Observation],
) -> Result<String> {
    let id = published_connection(db, p).await?;
    let rev: i64 =
        sqlx::query_scalar("SELECT destination_revision FROM provider_connections WHERE id=?")
            .bind(&id)
            .fetch_one(&mut *db)
            .await?;
    let allowed: HashSet<_> = p.allowed_models.iter().map(String::as_str).collect();
    if rows.len() > capabilities::MAX_MODELS
        || rows.iter().any(|m| {
            !allowed.contains(m.id.as_str()) || !document.known_secrets(None).permits_model(&m.id)
        })
    {
        return Err(Error("config-reference-mismatch"));
    }
    // Only this explicit Save's applicable positive presence observations can
    // fill gaps in the last full listing. Do not replace or grow that list.
    // Construct the delta from the current bounded allowlist, never the raw preview.
    if !rows.is_empty() {
        let observed = rows.iter().map(|m| m.id.as_str()).collect::<Vec<_>>();
        sqlx::query("UPDATE portable_providers SET selected_models=(
            SELECT json_group_array(a.value) FROM json_each(portable_providers.allowed) a
            WHERE NOT EXISTS (SELECT 1 FROM json_each(portable_providers.discovered) d WHERE d.value=a.value)
              AND (a.value IN (SELECT value FROM json_each(portable_providers.selected_models))
                OR a.value IN (SELECT value FROM json_each(?)))
          ) WHERE connection_id=? AND discovered IS NOT NULL")
            .bind(sqlx::types::Json(&observed))
            .bind(&id)
            .execute(&mut *db)
            .await?;
    }
    capabilities::install(db, &id, rev, p.protocol, rows).await?;
    stop_invalid(db, &id, rev).await?;
    Ok(id)
}

#[derive(Clone, Copy, sqlx::Type)]
#[sqlx(type_name = "TEXT")]
pub(crate) enum BindingWithdrawal {
    #[sqlx(rename = "provider-model-withdrawn")]
    ModelWithdrawn,
    #[sqlx(rename = "provider-effort-withdrawn")]
    EffortWithdrawn,
    #[sqlx(rename = "provider-destination-changed")]
    DestinationChanged,
}
impl BindingWithdrawal {
    pub(crate) fn cause(self) -> &'static str {
        match self {
            Self::ModelWithdrawn => "provider-model-withdrawn",
            Self::EffortWithdrawn => "provider-effort-withdrawn",
            Self::DestinationChanged => "provider-destination-changed",
        }
    }
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::ModelWithdrawn => {
                "This binding stopped when the saved model was withdrawn. Choose an allowed model and save again."
            }
            Self::EffortWithdrawn => {
                "Automation stopped after a past thinking level change. Review and save to enable it again."
            }
            Self::DestinationChanged => {
                "The saved provider destination changed or was removed. Review it and save a valid binding."
            }
        }
    }
}

pub(crate) async fn binding_withdrawal(
    db: &mut SqliteConnection,
    agent: &str,
) -> Result<Option<BindingWithdrawal>> {
    Ok(sqlx::query_scalar::<_, Option<BindingWithdrawal>>(
        "SELECT invalidated_reason FROM portable_bindings WHERE agent_id=? AND NOT enabled",
    )
    .bind(agent)
    .fetch_optional(db)
    .await?
    .flatten())
}

async fn stop_invalid(db: &mut SqliteConnection, id: &str, rev: i64) -> Result<()> {
    // Metadata changes alone never disable automation. Retain past invalidations until an owner saves.
    sqlx::query(
        "UPDATE portable_bindings AS b SET enabled=0,
         invalidated_reason=CASE WHEN b.destination_revision<>?2 THEN 'provider-destination-changed'
                                 ELSE 'provider-model-withdrawn' END
         WHERE b.connection_id=?1 AND b.enabled AND (b.destination_revision<>?2 OR NOT EXISTS(
           SELECT 1 FROM eligible_models e WHERE e.connection_id=b.connection_id AND e.model=b.model))"
    ).bind(id).bind(rev).execute(db).await?;
    Ok(())
}

#[cfg(test)]
mod publication_tests;
