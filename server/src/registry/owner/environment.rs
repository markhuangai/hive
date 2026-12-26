use super::*;
use crate::registry::profile::{Binding, Grant};

#[derive(Deserialize, Serialize, JsonSchema, PartialEq)]
#[serde(rename_all = "camelCase")]
#[schemars(crate = "rmcp::schemars")]
enum Section {
    Profile,
    Setup,
    Grants,
    Exclusions,
    Bindings,
    Secrets,
}
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub(crate) struct Read {
    agent_id: Option<String>,
    section: Section,
    #[schemars(with = "Option<String>")]
    connection_id: Option<Uuid>,
    cursor: Option<String>,
}
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub(crate) struct Access {
    agent_id: String,
    #[schemars(with = "String")]
    connection_id: Uuid,
    #[schemars(with = "Option<String>")]
    attempt_id: Option<Uuid>,
    cursor: Option<String>,
}
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub(crate) struct Edit {
    agent_id: String,
    #[schemars(with = "String")]
    operation_id: Uuid,
    expected_revision: i64,
    changes: Vec<Patch>,
}
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
#[schemars(crate = "rmcp::schemars")]
enum Patch {
    Grant {
        #[schemars(with = "String")]
        id: Uuid,
        enabled: bool,
        /// Supply the complete exclusion list when granting a large catalog atomically.
        excluded: Option<Vec<String>>,
    },
    Exclude {
        #[schemars(with = "String")]
        id: Uuid,
        tool: String,
        excluded: bool,
    },
    Installer {
        name: String,
        enabled: bool,
    },
    Bind {
        #[schemars(with = "String")]
        secret_id: Uuid,
        target: String,
    },
    Unbind {
        #[schemars(with = "String")]
        secret_id: Uuid,
        target: String,
    },
    Setup {
        script: String,
    },
}

async fn load(db: &mut SqliteConnection, agent: &str) -> Result<Profile> {
    if !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?)")
        .bind(agent)
        .fetch_one(&mut *db)
        .await?
    {
        return Err(Error("invalid-agent"));
    }
    Ok(Profile::load(db, agent)
        .await?
        .map(|(_, p)| p.0)
        .unwrap_or_else(|| Profile {
            agent_id: agent.into(),
            connections: vec![],
            bindings: vec![],
            installers: vec![],
            setup: String::new(),
        }))
}
async fn secret_kind(db: &mut SqliteConnection, id: Uuid) -> Result<Option<String>> {
    Ok(
        sqlx::query_scalar("SELECT kind FROM registry_secrets WHERE id=?")
            .bind(id.to_string())
            .fetch_optional(db)
            .await?,
    )
}
async fn bindings(db: &mut SqliteConnection, p: &Profile) -> Result<Vec<Value>> {
    let mut rows = vec![];
    for b in &p.bindings {
        let info: Option<(String, String, i64, bool)> = sqlx::query_as(
            "SELECT name,kind,version,ciphertext IS NULL FROM registry_secrets WHERE id=?",
        )
        .bind(b.secret_id.to_string())
        .fetch_optional(&mut *db)
        .await?;
        let mut row = json!(b);
        match info {
            None => row["reason"] = json!("missing-secret"),
            Some((name, kind, version, revoked)) => {
                row["name"] = json!(name);
                row["kind"] = json!(kind);
                row["version"] = json!(version);
                if revoked {
                    row["reason"] = json!("revoked-secret");
                }
            }
        }
        rows.push(row);
    }
    Ok(rows)
}
pub(crate) async fn read(pool: &SqlitePool, q: Read) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let rev = revision(&mut tx).await?;
    let page = Page::new(
        ("environment", rev, &q.section, &q.agent_id, q.connection_id),
        q.cursor.as_deref(),
    )?;
    let offset = page.offset;
    let mut out = json!({"revision":rev});
    if (q.section == Section::Exclusions) != q.connection_id.is_some() {
        return Err(INVALID);
    }
    if q.section == Section::Secrets {
        if q.agent_id.is_some() {
            return Err(INVALID);
        }
        let rows=sqlx::query_scalar::<_,Json<Value>>("SELECT json_object('id',id,'name',name,'version',version,'kind',kind,'revoked',json(iif(ciphertext IS NULL,'true','false'))) FROM registry_secrets ORDER BY name,id LIMIT 26 OFFSET ?").bind(offset as i64).fetch_all(&mut *tx).await?;
        return page.finish(rows.into_iter().map(|r| r.0), out);
    }
    let p = load(&mut tx, q.agent_id.as_deref().ok_or(INVALID)?).await?;
    out["agentId"] = json!(p.agent_id);
    match q.section {
        Section::Profile => {
            if offset != 0 {
                return Err(INVALID);
            }
            out["setupBytes"] = json!(p.setup.len());
            out["setupPaged"] = json!(p.setup.len() > 8192);
            if p.setup.len() <= 8192 {
                out["setup"] = json!(p.setup);
            }
            out["installers"] = json!(p.installers);
            out["grantCount"] = json!(p.connections.len());
            out["bindingCount"] = json!(p.bindings.len());
            if p.bindings.len() <= 25 {
                out["bindings"] = json!(bindings(&mut tx, &p).await?);
            }
            Ok(out)
        }
        Section::Setup => {
            // Even after JSON escaping and MCP's text copy, individual chunks
            // fit the response budget. Split only at UTF-8 character boundaries.
            let mut script = p.setup.as_str();
            let chunks = std::iter::from_fn(|| {
                if script.is_empty() {
                    return None;
                }
                let boundary = script.floor_char_boundary(script.len().min(8192));
                let (chunk, rest) = script.split_at(boundary);
                script = rest;
                Some(json!(chunk))
            });
            page.finish(chunks.skip(offset), out)
        }
        Section::Bindings => {
            page.finish(bindings(&mut tx, &p).await?.into_iter().skip(offset), out)
        }
        Section::Grants => page.finish(
            p.connections
                .iter()
                .skip(offset)
                .map(|g| json!({"id":g.id,"excludedCount":g.excluded.len()})),
            out,
        ),
        Section::Exclusions => {
            let g = p
                .connections
                .iter()
                .find(|g| Some(g.id) == q.connection_id)
                .ok_or(INVALID)?;
            page.finish(g.excluded.iter().skip(offset).map(|t| json!(t)), out)
        }
        Section::Secrets => Err(INVALID),
    }
}
pub(crate) async fn edit(pool: &SqlitePool, actor: &OwnerProof, q: Edit) -> Result<Value> {
    if !(1..=128).contains(&q.changes.len()) {
        return Err(INVALID);
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(replay) = begin(
        &mut tx,
        actor,
        q.operation_id,
        q.expected_revision,
        json!(["agent_environment_edit", q]),
    )
    .await?
    {
        return Ok(replay);
    }
    let mut p = load(&mut tx, &q.agent_id).await?;
    let old = json!(p);
    for change in q.changes {
        match change {
            Patch::Grant {
                id,
                enabled,
                excluded,
            } => {
                if !enabled {
                    if excluded.is_some() {
                        return Err(INVALID);
                    }
                    p.connections.retain(|g| g.id != id);
                    continue;
                }
                let mut grant = p.connections.iter_mut().find(|g| g.id == id);
                if let Some(names) = excluded {
                    let c = Connection::load(&mut tx, id).await?;
                    let known = c
                        .catalog
                        .iter()
                        .map(|e| e.definition.name.as_ref())
                        .collect::<std::collections::HashSet<&str>>();
                    if names.len() > known.len()
                        || names.iter().any(|name| !known.contains(name.as_str()))
                    {
                        return Err(Error("unknown-tool"));
                    }
                    let excluded = names.into_iter().collect();
                    if let Some(g) = grant.take() {
                        g.excluded = excluded;
                    } else {
                        p.connections.push(Grant { id, excluded });
                    }
                } else if grant.is_none() {
                    p.connections.push(Grant {
                        id,
                        excluded: Default::default(),
                    });
                }
            }
            Patch::Exclude { id, tool, excluded } => {
                let g = p
                    .connections
                    .iter_mut()
                    .find(|g| g.id == id)
                    .ok_or(Error("grant-required"))?;
                if excluded {
                    if !Connection::load(&mut tx, id)
                        .await?
                        .catalog
                        .iter()
                        .any(|e| e.definition.name == tool)
                    {
                        return Err(Error("unknown-tool"));
                    }
                    g.excluded.insert(tool);
                } else {
                    g.excluded.remove(&tool);
                }
            }
            Patch::Installer { name, enabled } => {
                if !matches!(name.as_str(), "gh" | "git") {
                    return Err(INVALID);
                }
                if !enabled {
                    p.installers.retain(|v| v != &name);
                } else if !p.installers.contains(&name) {
                    p.installers.push(name);
                }
            }
            Patch::Bind { secret_id, target } => {
                // A workspace file and an environment variable may share a name.
                let kind = secret_kind(&mut tx, secret_id)
                    .await?
                    .ok_or(Error("missing-secret"))?;
                let mut replace = None;
                for b in p.bindings.iter_mut().filter(|b| b.target == target) {
                    if secret_kind(&mut tx, b.secret_id).await?.as_ref() == Some(&kind) {
                        replace = Some(b);
                        break;
                    }
                }
                if let Some(b) = replace {
                    b.secret_id = secret_id;
                } else {
                    p.bindings.push(Binding { secret_id, target });
                }
            }
            Patch::Unbind { target, secret_id } => p
                .bindings
                .retain(|b| b.target != target || b.secret_id != secret_id),
            Patch::Setup { script } => p.setup = script,
        }
    }
    if old != json!(p) {
        p.save(&mut tx, q.expected_revision + 1).await?;
    }
    commit(tx, actor, q.operation_id, q.expected_revision, false).await
}

pub(crate) async fn access(pool: &SqlitePool, q: Access) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let rev = revision(&mut tx).await?;
    let p = load(&mut tx, &q.agent_id).await?;
    let c = Connection::load(&mut tx, q.connection_id).await?;
    let grant = p.connections.iter().find(|g| g.id == q.connection_id);
    let issue = profile::binding_problem(&mut tx, &q.agent_id).await?;
    let ready = issue.is_none();
    let next = if ready {
        reserve(&mut tx, &q.agent_id).await?
    } else {
        None
    };
    let mut blocked = None;
    let mut pinned = None;
    if let Some(id) = q.attempt_id {
        let scope: crate::runtime::Scope =
            sqlx::query_as("SELECT * FROM runtime_attempts WHERE id=? AND agent_id=?")
                .bind(id.to_string())
                .bind(&q.agent_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(Error("not-found"))?;
        pinned = scope.registry().cloned();
        if let Err(error) = scope.check(&mut tx).await {
            blocked = Some(error.0);
        } else if !scope.running() {
            blocked = Some("not-running");
        } else if !scope.permits("call_tool") {
            blocked = Some("tool-denied");
        } else if let Some(pin) = &pinned
            && pin.check(&mut tx, &q.agent_id).await.is_err()
        {
            blocked = Some("environment-changed");
        }
    }
    let page = Page::new(
        (
            "access",
            rev,
            &q.agent_id,
            c.generation,
            c.stale,
            q.connection_id,
            q.attempt_id,
            blocked,
        ),
        q.cursor.as_deref(),
    )?;
    let offset = page.offset;
    let rows = c.catalog.iter().skip(offset).map(|e| {
        let excluded = grant.is_some_and(|g| g.excluded.contains(e.definition.name.as_ref()));
        let reason = if grant.is_none() {
            Some("not-granted")
        } else if excluded {
            Some("excluded")
        } else if !c.enabled {
            Some("connection-disabled")
        } else if c.stale {
            Some("stale-catalog")
        } else if !e.enabled {
            Some("tool-disabled")
        } else {
            issue
        };
        let allowed = next
            .as_ref()
            .is_some_and(|pin| pin.tools.contains(&e.version));
        let live = q.attempt_id.map(|_| {
            allowed
                && blocked.is_none()
                && pinned
                    .as_ref()
                    .is_some_and(|pin| pin.tools.contains(&e.version))
        });
        let live_reason = if live == Some(false) {
            blocked.or(reason).or(Some("not-pinned"))
        } else {
            None
        };
        json!({
            "tool":e.definition.name, "configured":grant.is_some() && !excluded,
            "nextRun":allowed, "reason":reason, "live":live, "liveReason":live_reason
        })
    });
    let broken = bindings(&mut tx, &p)
        .await?
        .into_iter()
        .filter(|b| b.get("reason").is_some())
        .collect::<Vec<_>>();
    page.finish(rows,json!({"revision":rev,"agentId":q.agent_id,"environmentReady":ready,"environmentReason":issue,"brokenBindingCount":broken.len(),"brokenBindings":broken.iter().take(25).collect::<Vec<_>>(),"granted":grant.is_some(),"attemptId":q.attempt_id}))
}
