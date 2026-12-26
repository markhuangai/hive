use super::*;
use std::collections::{BTreeMap, BTreeSet, HashSet};
const CHANGED: Error = Error("environment-changed");

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Profile {
    pub(super) agent_id: String,
    pub connections: Vec<Grant>,
    pub(super) installers: Vec<String>,
    pub(super) bindings: Vec<Binding>,
    pub(super) setup: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Grant {
    pub id: Uuid,
    pub excluded: BTreeSet<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Binding {
    pub(super) secret_id: Uuid,
    pub(super) target: String,
}

fn valid_path(target: &str) -> bool {
    let path = target.strip_prefix("~/").unwrap_or(target);
    !matches!(target, "~/.bash_profile" | "~/.bash_login")
        && path.len() <= 1024
        && !path.contains(['~', '\\'])
        && !path.contains(char::is_control)
        && path.split('/').all(|p| {
            p.len() <= 255
                && !matches!(
                    p,
                    "" | "."
                        | ".."
                        | ".git"
                        | ".claude"
                        | ".codex"
                        | ".config"
                        | ".gitconfig"
                        | ".bashrc"
                        | ".profile"
                )
        })
}

impl Profile {
    pub async fn save(self, db: &mut SqliteConnection, revision: i64) -> Result<()> {
        if let Some((_, current)) = Self::load(db, &self.agent_id).await?
            && json!(current) == json!(self)
        {
            return Ok(());
        }
        if self.connections.len() > 64
            || self.bindings.len() > 32
            || self.installers.len() > 2
            || self
                .installers
                .iter()
                .any(|x| !matches!(x.as_str(), "gh" | "git"))
            || self.installers.windows(2).any(|p| p[0] == p[1])
            || self.setup.contains('\0')
            || self.setup.len() > 65536
            || !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?)")
                .bind(&self.agent_id)
                .fetch_one(&mut *db)
                .await?
        {
            return Err(INVALID);
        }
        let mut seen = HashSet::new();
        for grant in &self.connections {
            if !seen.insert(grant.id) || grant.excluded.iter().any(|s| !valid_tool_name(s)) {
                return Err(INVALID);
            }
            Connection::load(db, grant.id).await?;
        }
        self.versions(db).await?;
        sqlx::query(
            "INSERT INTO registry_profiles(agent_id,revision,profile) VALUES(?,?,?) ON
             CONFLICT(agent_id) DO UPDATE SET revision=excluded.revision,profile=excluded.profile",
        )
        .bind(&self.agent_id)
        .bind(revision)
        .bind(Json(&self))
        .execute(&mut *db)
        .await?;
        fence(db, &self.agent_id).await
    }
    async fn versions(&self, db: &mut SqliteConnection) -> Result<BTreeMap<Uuid, i64>> {
        let mut versions = BTreeMap::new();
        let mut paths: Vec<&std::path::Path> = Vec::new();
        let mut variables = HashSet::new();
        let mut bytes = 0;
        for binding in &self.bindings {
            let (kind, version, size) = sqlx::query_as::<_, (String, i64, i64)>(
                "SELECT kind,version,length(ciphertext) FROM registry_secrets WHERE id=? AND
                 ciphertext IS NOT NULL",
            )
            .bind(binding.secret_id.to_string())
            .fetch_optional(&mut *db)
            .await?
            .ok_or(CHANGED)?;
            let target = &binding.target;
            match kind.as_str() {
                "string" if crate::providers::safe_variable(target) && variables.insert(target) => {
                }
                "file" if valid_path(target) => {
                    // Compare components, keeping ~/ distinct from the workspace.
                    let path = std::path::Path::new(target);
                    if paths
                        .iter()
                        .any(|other| path.starts_with(other) || other.starts_with(path))
                    {
                        return Err(INVALID);
                    }
                    paths.push(path);
                    bytes += size - 28;
                }
                _ => return Err(INVALID),
            }
            versions.insert(binding.secret_id, version);
        }
        if bytes > 512 * 1024 {
            return Err(Error("file-bindings-too-large"));
        }
        if paths.len() > 16 || variables.len() > 16 {
            return Err(INVALID);
        }
        Ok(versions)
    }
    pub async fn load(db: &mut SqliteConnection, agent: &str) -> Result<Option<(i64, Json<Self>)>> {
        Ok(
            sqlx::query_as("SELECT revision,profile FROM registry_profiles WHERE agent_id=?")
                .bind(agent)
                .fetch_optional(db)
                .await?,
        )
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct Pin {
    revision: i64,
    secrets: BTreeMap<Uuid, i64>,
    pub(super) tools: BTreeSet<Uuid>,
    pub installers: Vec<String>,
    pub external: bool,
    pub setup: bool,
}
pub(crate) async fn environment_ready(db: &mut SqliteConnection, agent: &str) -> Result<bool> {
    Ok(binding_problem(db, agent).await?.is_none())
}
pub(super) async fn binding_problem(
    db: &mut SqliteConnection,
    agent: &str,
) -> Result<Option<&'static str>> {
    let Some((_, profile)) = Profile::load(db, agent).await? else {
        return Ok(None);
    };
    match profile.versions(db).await {
        Ok(_) => Ok(None),
        Err(error) => binding_denial(&error).map(Some).ok_or(error),
    }
}

// A bad profile only blocks the affected agent. Storage failures still
// propagate so a worker never proceeds on an incomplete authorization read.
pub(crate) fn binding_denial(error: &Error) -> Option<&'static str> {
    match error.0 {
        "environment-changed" => Some("broken-binding"),
        "file-bindings-too-large" => Some("file-bindings-too-large"),
        "invalid-input" => Some("invalid-binding"),
        _ => None,
    }
}

pub(crate) async fn reserve(db: &mut SqliteConnection, agent: &str) -> Result<Option<Pin>> {
    let Some((revision, profile)) = Profile::load(db, agent).await? else {
        return Ok(None);
    };
    let secrets = profile.versions(db).await?;
    let mut tools = BTreeSet::new();
    for grant in &profile.connections {
        let c = Connection::load(db, grant.id).await?;
        if c.enabled && !c.stale {
            tools.extend(
                c.catalog
                    .iter()
                    .filter(|e| e.enabled && !grant.excluded.contains(e.definition.name.as_ref()))
                    .map(|e| e.version),
            );
        }
    }
    Ok(Some(Pin {
        revision,
        secrets,
        tools,
        external: !profile.connections.is_empty(),
        setup: !profile.setup.is_empty(),
        installers: profile.0.installers,
    }))
}
impl Pin {
    pub async fn check(&self, db: &mut SqliteConnection, agent: &str) -> Result<()> {
        self.profile(db, agent).await.map(|_| ())
    }
    pub(super) async fn profile(&self, db: &mut SqliteConnection, agent: &str) -> Result<Profile> {
        let (revision, profile) = Profile::load(db, agent).await?.ok_or(CHANGED)?;
        if revision != self.revision || profile.versions(db).await? != self.secrets {
            return Err(CHANGED);
        }
        Ok(profile.0)
    }
    pub async fn launch(
        &self,
        host: &Host,
        db: &mut SqliteConnection,
        agent: &str,
    ) -> Result<Value> {
        let profile = self.profile(db, agent).await?;
        let mut env = serde_json::Map::new();
        let mut files = vec![];
        if !profile.bindings.is_empty() {
            let vault = Vault::load(db, &host.registry_key).await?;
            for binding in profile.bindings {
                let id = binding.secret_id;
                let version = self.secrets.get(&id).ok_or(CHANGED)?;
                let (kind, sealed) = sqlx::query_as::<_, (String, Vec<u8>)>(
                    "SELECT kind,ciphertext FROM registry_secrets
                     WHERE id=? AND version=? AND ciphertext IS NOT NULL",
                )
                .bind(id.to_string())
                .bind(version)
                .fetch_optional(&mut *db)
                .await?
                .ok_or(CHANGED)?;
                let bytes = vault.open(&format!("secret/{id}/{version}"), sealed)?;
                if kind == "file" {
                    files.push(json!({"path":binding.target,"value":STANDARD.encode(&*bytes)}))
                } else {
                    env.insert(
                        binding.target,
                        json!(std::str::from_utf8(&bytes).map_err(|_| CHANGED)?),
                    );
                }
            }
        }
        Ok(json!({"ok":true,"environment":env,"files":files,"setup":profile.setup}))
    }
}
