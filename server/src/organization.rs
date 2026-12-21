use crate::{
    api::Principal,
    diagnostics::{Event, Operation, OrganizationFields},
    tool_policy::{RuntimeApproval, grant_runtime},
};
use serde::{Deserialize, Serialize};
use sqlx::{SqliteConnection, SqlitePool};
use std::collections::{HashMap, HashSet};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};
use uuid::Uuid;

#[derive(Debug)]
pub enum Error {
    OwnerRequired,
    Invalid(&'static str),
    Conflict(&'static str),
    Cycle(Vec<String>),
    Internal(&'static str),
    Storage(sqlx::Error),
}

impl From<sqlx::Error> for Error {
    fn from(error: sqlx::Error) -> Self {
        Self::Storage(error)
    }
}

pub(crate) fn fields(principal: &Principal) -> OrganizationFields<'_> {
    match principal {
        Principal::Owner { owner_id } => OrganizationFields {
            principal_kind: "owner",
            principal_id: owner_id,
            ..Default::default()
        },
        Principal::Agent { agent_id, .. } => OrganizationFields {
            principal_kind: "agent",
            principal_id: agent_id,
            ..Default::default()
        },
    }
}

fn log_setup(
    operation: &Operation,
    principal: &Principal,
    snapshot: &Snapshot,
    outcome: &'static str,
    committed: bool,
) {
    let board = snapshot
        .organization
        .boards
        .iter()
        .find(|board| board.id == snapshot.organization.board_id);
    let mut details = fields(principal);
    details.company_id = &snapshot.company.id.0;
    details.agent_id = &snapshot.organization.root_agent_id.0;
    details.board_id = &snapshot.organization.board_id.0;
    details.prefix = board.map_or("", |board| board.prefix.as_str());
    details.resulting_revision = snapshot.organization.org_revision;
    operation.organization_event(
        if committed {
            tracing::Level::INFO
        } else {
            tracing::Level::WARN
        },
        Event {
            name: "company.setup",
            outcome,
        },
        outcome,
        principal.owner_id(),
        committed,
        &details,
    );
}

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(transparent)]
pub struct AgentId(pub String);
#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(transparent)]
pub struct CompanyId(pub String);
#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(transparent)]
pub struct BoardId(pub String);

pub(crate) fn valid_id(value: &str, prefix: &str) -> bool {
    value
        .strip_prefix(prefix)
        .is_some_and(|id| Uuid::parse_str(id).is_ok())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Company {
    pub id: CompanyId,
    pub name: String,
    pub created_at: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentKind {
    Manager,
    Sme,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: AgentId,
    pub company_id: CompanyId,
    pub kind: AgentKind,
    pub name: String,
    pub manager_id: Option<AgentId>,
    pub role: String,
    pub responsibilities: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<i64>,
    pub created_at: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub id: BoardId,
    pub company_id: CompanyId,
    pub owner_agent_id: AgentId,
    pub team_name: String,
    pub prefix: String,
    pub created_at: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prefix {
    pub prefix: String,
    pub board_id: BoardId,
    pub issued_at: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Organization {
    pub company_id: CompanyId,
    pub root_agent_id: AgentId,
    pub board_id: BoardId,
    pub org_revision: i64,
    pub agents: Vec<Agent>,
    pub boards: Vec<Board>,
    pub prefixes: Vec<Prefix>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Snapshot {
    pub company: Company,
    pub organization: Organization,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetupInput {
    pub operation_id: Uuid,
    pub company_name: String,
    pub root_manager_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EditInput {
    pub expected_revision: i64,
    pub change: Change,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentCredentialInput {
    pub agent_id: AgentId,
    pub operation_id: Uuid,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentRevokeInput {
    pub agent_id: AgentId,
    pub credential_id: Uuid,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Colleague {
    id: AgentId,
    name: String,
    kind: AgentKind,
    manager_id: Option<AgentId>,
    team_name: String,
    prefix: String,
    responsibilities: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    scale: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Directory {
    org_revision: i64,
    company_id: CompanyId,
    colleagues: Vec<Colleague>,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Change {
    Team {
        #[serde(default)]
        runtime_approvals: Vec<RuntimeApproval>,
        agent_id: AgentId,
        manager_id: AgentId,
        team_name: String,
        prefix: String,
        name: String,
        role: String,
        responsibilities: String,
    },
    Sme {
        #[serde(default)]
        runtime_approvals: Vec<RuntimeApproval>,
        agent_id: AgentId,
        manager_id: AgentId,
        name: String,
        role: String,
        responsibilities: String,
        scale: Option<i64>,
    },
    Profile {
        agent_id: AgentId,
        manager_id: Option<AgentId>,
        role: String,
        responsibilities: String,
        scale: Option<i64>,
    },
}

#[derive(sqlx::FromRow)]
struct CompanyRow {
    id: String,
    name: String,
    root_agent_id: String,
    board_id: String,
    revision: i64,
    setup_operation_id: String,
    setup_company_name: String,
    setup_manager_name: String,
    created_at: String,
}
#[derive(sqlx::FromRow)]
struct AgentRow {
    id: String,
    company_id: String,
    kind: String,
    name: String,
    manager_id: Option<String>,
    role: String,
    responsibilities: String,
    scale: Option<i64>,
    created_at: String,
}
#[derive(sqlx::FromRow)]
struct BoardRow {
    id: String,
    company_id: String,
    owner_agent_id: String,
    team_name: String,
    prefix: String,
    created_at: String,
}
#[derive(sqlx::FromRow)]
struct PrefixRow {
    prefix: String,
    board_id: String,
    issued_at: String,
}

fn valid_time(value: &str) -> bool {
    time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339).is_ok()
}

fn invalid_name(value: &str) -> bool {
    value.trim().is_empty() || value.contains('\0')
}

pub(crate) fn valid_prefix(value: &str) -> bool {
    (1..=4).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
}

fn validate(snapshot: &Snapshot) -> Result<(), Error> {
    let org = &snapshot.organization;
    if !valid_id(&snapshot.company.id.0, "company-")
        || snapshot.company.id != org.company_id
        || invalid_name(&snapshot.company.name)
        || !valid_time(&snapshot.company.created_at)
        || org.org_revision < 0
        || !valid_id(&org.root_agent_id.0, "agent-")
        || !valid_id(&org.board_id.0, "board-")
    {
        return Err(Error::Invalid("invalid-stored-company"));
    }
    let agents: HashMap<_, _> = org.agents.iter().map(|agent| (&agent.id, agent)).collect();
    if agents.len() != org.agents.len() {
        return Err(Error::Invalid("invalid-stored-agent"));
    }
    let root = agents
        .get(&org.root_agent_id)
        .ok_or(Error::Invalid("invalid-root"))?;
    if root.kind != AgentKind::Manager || root.manager_id.is_some() {
        return Err(Error::Invalid("invalid-root"));
    }
    let boards: HashMap<_, _> = org
        .boards
        .iter()
        .map(|board| (&board.owner_agent_id, board))
        .collect();
    let prefixes: HashMap<_, _> = org
        .prefixes
        .iter()
        .map(|prefix| (&prefix.prefix, &prefix.board_id))
        .collect();
    if boards.len() != org.boards.len()
        || prefixes.len() != org.prefixes.len()
        || boards
            .get(&root.id)
            .is_none_or(|board| board.id != org.board_id)
    {
        return Err(Error::Invalid("invalid-board"));
    }
    for board in &org.boards {
        if !valid_id(&board.id.0, "board-")
            || board.company_id != org.company_id
            || !valid_prefix(&board.prefix)
            || invalid_name(&board.team_name)
            || !valid_time(&board.created_at)
            || agents
                .get(&board.owner_agent_id)
                .is_none_or(|agent| agent.kind != AgentKind::Manager)
            || prefixes.get(&board.prefix) != Some(&&board.id)
        {
            return Err(Error::Invalid("invalid-board"));
        }
    }
    for prefix in &org.prefixes {
        if !valid_prefix(&prefix.prefix)
            || !valid_id(&prefix.board_id.0, "board-")
            || !valid_time(&prefix.issued_at)
        {
            return Err(Error::Invalid("invalid-prefix"));
        }
    }
    for agent in &org.agents {
        if !valid_id(&agent.id.0, "agent-")
            || agent.company_id != org.company_id
            || invalid_name(&agent.name)
            || !valid_time(&agent.created_at)
            || match agent.kind {
                AgentKind::Manager => agent.scale.is_some() || !boards.contains_key(&agent.id),
                AgentKind::Sme => {
                    agent
                        .scale
                        .is_none_or(|scale| scale <= 0 || scale > 9_007_199_254_740_991)
                        || boards.contains_key(&agent.id)
                }
            }
        {
            return Err(Error::Invalid("invalid-stored-agent"));
        }
        let mut current = agent;
        let mut seen = HashSet::new();
        let mut path = Vec::new();
        while current.id != root.id {
            if !seen.insert(&current.id) {
                path.push(current.id.0.clone());
                return Err(Error::Cycle(path));
            }
            path.push(current.id.0.clone());
            let manager = current
                .manager_id
                .as_ref()
                .and_then(|id| agents.get(id))
                .ok_or(Error::Invalid("invalid-manager"))?;
            if manager.kind != AgentKind::Manager {
                return Err(Error::Invalid("invalid-manager"));
            }
            current = manager;
        }
    }
    Ok(())
}

pub(crate) async fn require_active(db: &mut SqliteConnection) -> Result<(), Error> {
    if sqlx::query_scalar::<_, bool>("SELECT paused FROM hive_runtime")
        .fetch_one(db)
        .await?
    {
        return Err(Error::Conflict("paused"));
    }
    Ok(())
}

pub async fn edit(
    pool: &SqlitePool,
    principal: &Principal,
    input: EditInput,
    operation: &Operation,
) -> Result<Snapshot, Error> {
    if !matches!(principal, Principal::Owner { .. }) {
        return Err(Error::OwnerRequired);
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    require_active(&mut tx).await?;
    let mut snapshot = read_from(&mut tx, principal.owner_id())
        .await?
        .ok_or(Error::Conflict("company-uninitialized"))?;
    let organization = &mut snapshot.organization;
    let observed_revision = organization.org_revision;
    let target = match &input.change {
        Change::Team { agent_id, .. }
        | Change::Sme { agent_id, .. }
        | Change::Profile { agent_id, .. } => agent_id,
    };
    let previous = organization
        .agents
        .iter()
        .find(|agent| &agent.id == target)
        .cloned();
    let reject = |reason: &'static str, prefix: &str, target: &AgentId| {
        let mut details = fields(principal);
        details.company_id = &snapshot.company.id.0;
        if valid_id(&target.0, "agent-") {
            details.agent_id = &target.0;
        }
        details.prefix = prefix;
        details.expected_revision = input.expected_revision;
        details.observed_revision = observed_revision;
        operation.organization_event(
            tracing::Level::WARN,
            Event {
                name: "organization.edit",
                outcome: "rejected",
            },
            reason,
            principal.owner_id(),
            false,
            &details,
        );
        Error::Conflict(reason)
    };
    if input.expected_revision != organization.org_revision {
        return Err(reject("stale-revision", "", target));
    }
    let now = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| Error::Invalid("invalid-time"))?;
    let mut new_board: Option<(Board, Prefix)> = None;
    let (agent, approvals) = match input.change {
        Change::Team {
            agent_id,
            runtime_approvals,
            manager_id,
            team_name,
            prefix,
            name,
            role,
            responsibilities,
        } => {
            if !valid_id(&agent_id.0, "agent-")
                || invalid_name(&name)
                || invalid_name(&team_name)
                || !valid_prefix(&prefix)
            {
                return Err(Error::Invalid("invalid-input"));
            }
            if organization.agents.iter().any(|agent| agent.id == agent_id) {
                return Err(Error::Conflict("invalid-agent"));
            }
            if organization
                .prefixes
                .iter()
                .any(|item| item.prefix == prefix)
            {
                return Err(reject("prefix-taken", &prefix, &agent_id));
            }
            let board_id = BoardId(format!("board-{}", Uuid::new_v4()));
            let board = Board {
                id: board_id.clone(),
                company_id: organization.company_id.clone(),
                owner_agent_id: agent_id.clone(),
                team_name: team_name.trim().into(),
                prefix: prefix.clone(),
                created_at: now.clone(),
            };
            let issued = Prefix {
                prefix,
                board_id,
                issued_at: now.clone(),
            };
            new_board = Some((board, issued));
            (
                Agent {
                    id: agent_id,
                    company_id: organization.company_id.clone(),
                    kind: AgentKind::Manager,
                    name: name.trim().into(),
                    manager_id: Some(manager_id),
                    role: role.trim().into(),
                    responsibilities: responsibilities.trim().into(),
                    scale: None,
                    created_at: now.clone(),
                },
                Some(runtime_approvals),
            )
        }
        Change::Sme {
            agent_id,
            runtime_approvals,
            manager_id,
            name,
            role,
            responsibilities,
            scale,
        } => {
            if !valid_id(&agent_id.0, "agent-")
                || invalid_name(&name)
                || scale.is_some_and(|value| value <= 0 || value > 9_007_199_254_740_991)
            {
                return Err(Error::Invalid("invalid-input"));
            }
            if organization.agents.iter().any(|agent| agent.id == agent_id) {
                return Err(Error::Conflict("invalid-agent"));
            }
            (
                Agent {
                    id: agent_id,
                    company_id: organization.company_id.clone(),
                    kind: AgentKind::Sme,
                    name: name.trim().into(),
                    manager_id: Some(manager_id),
                    role: role.trim().into(),
                    responsibilities: responsibilities.trim().into(),
                    scale: Some(scale.unwrap_or(1)),
                    created_at: now.clone(),
                },
                Some(runtime_approvals),
            )
        }
        Change::Profile {
            agent_id,
            manager_id,
            role,
            responsibilities,
            scale,
        } => {
            let mut agent = organization
                .agents
                .iter()
                .find(|agent| agent.id == agent_id)
                .cloned()
                .ok_or(Error::Conflict("invalid-agent"))?;
            if match agent.kind {
                AgentKind::Manager => scale.is_some(),
                AgentKind::Sme => {
                    scale.is_none_or(|value| value <= 0 || value > 9_007_199_254_740_991)
                }
            } {
                return Err(Error::Invalid("invalid-input"));
            }
            agent.manager_id = manager_id;
            agent.role = role.trim().into();
            agent.responsibilities = responsibilities.trim().into();
            agent.scale = scale;
            (agent, None)
        }
    };
    let is_new = approvals.is_some();
    if is_new {
        organization.agents.push(agent.clone());
    } else {
        *organization
            .agents
            .iter_mut()
            .find(|item| item.id == agent.id)
            .unwrap() = agent.clone();
    }
    if let Some((board, issued)) = &new_board {
        organization.boards.push(board.clone());
        organization.prefixes.push(issued.clone());
    }
    organization.org_revision = organization
        .org_revision
        .checked_add(1)
        .ok_or(Error::Invalid("invalid-input"))?;
    if let Err(error) = validate(&snapshot) {
        if let Error::Cycle(path) = &error {
            let parts = path.len().div_ceil(25);
            for (index, chunk) in path.chunks(25).enumerate() {
                let joined = chunk.join(",");
                let mut details = fields(principal);
                details.company_id = &snapshot.company.id.0;
                details.agent_id = &agent.id.0;
                details.expected_revision = input.expected_revision;
                details.observed_revision = observed_revision;
                details.path_part = &joined;
                details.decision_part = index + 1;
                details.decision_parts = parts;
                operation.organization_event(
                    tracing::Level::WARN,
                    Event {
                        name: "organization.edit",
                        outcome: "rejected",
                    },
                    "reporting-cycle",
                    principal.owner_id(),
                    false,
                    &details,
                );
            }
        }
        return Err(error);
    }
    if let Some(approvals) = &approvals {
        sqlx::query("INSERT INTO agents(id,company_id,kind,name,manager_id,role,responsibilities,scale,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
            .bind(&agent.id.0).bind(&agent.company_id.0).bind(match agent.kind { AgentKind::Manager => "manager", AgentKind::Sme => "sme" })
            .bind(&agent.name).bind(agent.manager_id.as_ref().map(|value| &value.0)).bind(&agent.role).bind(&agent.responsibilities).bind(agent.scale).bind(&agent.created_at).execute(&mut *tx).await?;
        let mut seen = HashSet::new();
        for approval in approvals {
            if !seen.insert(approval.runner_id) {
                return Err(Error::Invalid("invalid-input"));
            }
            if !grant_runtime(
                &mut tx,
                principal.owner_id(),
                &agent.id.0,
                approval.runner_id,
                approval.harness,
                approval.mode,
                Some(approval.expected_epoch),
            )
            .await?
            {
                return Err(Error::Conflict("runtime-worker-not-ready"));
            }
        }
    } else {
        sqlx::query("UPDATE agents SET manager_id=?,role=?,responsibilities=?,scale=? WHERE id=?")
            .bind(agent.manager_id.as_ref().map(|value| &value.0))
            .bind(&agent.role)
            .bind(&agent.responsibilities)
            .bind(agent.scale)
            .bind(&agent.id.0)
            .execute(&mut *tx)
            .await?;
    }
    if let Some((board, issued)) = new_board {
        sqlx::query("INSERT INTO boards(id,company_id,owner_agent_id,team_name,prefix,created_at) VALUES(?,?,?,?,?,?)")
            .bind(&board.id.0).bind(&board.company_id.0).bind(&board.owner_agent_id.0).bind(&board.team_name).bind(&board.prefix).bind(&board.created_at).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO prefixes(prefix,board_id,issued_at) VALUES(?,?,?)")
            .bind(&issued.prefix)
            .bind(&issued.board_id.0)
            .bind(&issued.issued_at)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("UPDATE companies SET revision=? WHERE id=?")
        .bind(snapshot.organization.org_revision)
        .bind(&snapshot.company.id.0)
        .execute(&mut *tx)
        .await?;
    if !is_new {
        crate::tickets::reporting_changed(
            &mut tx,
            &snapshot.organization,
            principal,
            operation,
            &agent.id,
        )
        .await
        .map_err(|e| match e {
            crate::tickets::Error::Storage(e) => Error::Storage(e),
            _ => Error::Internal("ticket-routing"),
        })?;
    }
    tx.commit().await?;
    for approval in approvals.iter().flatten() {
        crate::diagnostics::runtime_event!(operation,tracing::Level::INFO,event="tool.policy",
            operationId=%operation.id,ownerId=principal.owner_id(),companyId=%snapshot.company.id.0,
            runnerId=%approval.runner_id,agentId=%agent.id.0,policyMode="native_networked",
            grant=true,reason="agent-created",outcome="committed",committed=true);
    }
    let mut details = fields(principal);
    details.company_id = &snapshot.company.id.0;
    details.agent_id = &agent.id.0;
    details.expected_revision = input.expected_revision;
    details.observed_revision = observed_revision;
    details.resulting_revision = snapshot.organization.org_revision;
    details.previous_manager_id = previous
        .as_ref()
        .and_then(|value| value.manager_id.as_ref())
        .map_or("", |id| id.0.as_str());
    details.resulting_manager_id = agent.manager_id.as_ref().map_or("", |id| id.0.as_str());
    details.previous_scale = previous
        .as_ref()
        .and_then(|value| value.scale)
        .unwrap_or(-1);
    details.resulting_scale = agent.scale.unwrap_or(-1);
    if let Some(board) = snapshot
        .organization
        .boards
        .iter()
        .find(|board| board.owner_agent_id == agent.id)
    {
        details.board_id = &board.id.0;
        details.prefix = &board.prefix;
    }
    operation.organization_event(
        tracing::Level::INFO,
        Event {
            name: "organization.edit",
            outcome: "completed",
        },
        "organization-saved",
        principal.owner_id(),
        true,
        &details,
    );
    Ok(snapshot)
}

pub fn derive_prefix(name: &str) -> String {
    let normalized: String = name
        .nfkd()
        .filter(|character| !is_combining_mark(*character))
        .flat_map(char::to_uppercase)
        .collect();
    let words: Vec<&str> = normalized
        .split(|character: char| !character.is_ascii_uppercase() && !character.is_ascii_digit())
        .filter(|word| !word.is_empty())
        .collect();
    match words.as_slice() {
        [] => "HQ".into(),
        [word] => word.chars().take(3).collect(),
        _ => words
            .iter()
            .take(4)
            .filter_map(|word| word.chars().next())
            .collect(),
    }
}

pub(crate) async fn read_from(
    conn: &mut SqliteConnection,
    owner: &str,
) -> Result<Option<Snapshot>, Error> {
    let row: Option<CompanyRow> = sqlx::query_as("SELECT id,name,root_agent_id,board_id,revision,setup_operation_id,setup_company_name,setup_manager_name,created_at FROM companies WHERE owner_id=?")
        .bind(owner).fetch_optional(&mut *conn).await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let agent_rows: Vec<AgentRow> = sqlx::query_as("SELECT id,company_id,kind,name,manager_id,role,responsibilities,scale,created_at FROM agents WHERE company_id=? ORDER BY created_at,id")
        .bind(&row.id).fetch_all(&mut *conn).await?;
    let board_rows: Vec<BoardRow> = sqlx::query_as("SELECT id,company_id,owner_agent_id,team_name,prefix,created_at FROM boards WHERE company_id=? ORDER BY created_at,id")
        .bind(&row.id).fetch_all(&mut *conn).await?;
    let prefix_rows: Vec<PrefixRow> =
        sqlx::query_as("SELECT prefix,board_id,issued_at FROM prefixes ORDER BY prefix")
            .fetch_all(&mut *conn)
            .await?;
    let agents = agent_rows
        .into_iter()
        .map(|agent| {
            Ok(Agent {
                id: AgentId(agent.id),
                company_id: CompanyId(agent.company_id),
                kind: match agent.kind.as_str() {
                    "manager" => AgentKind::Manager,
                    "sme" => AgentKind::Sme,
                    _ => return Err(Error::Internal("invalid-stored-agent")),
                },
                name: agent.name,
                manager_id: agent.manager_id.map(AgentId),
                role: agent.role,
                responsibilities: agent.responsibilities,
                scale: agent.scale,
                created_at: agent.created_at,
            })
        })
        .collect::<Result<Vec<_>, Error>>()?;
    let company_id = CompanyId(row.id);
    let snapshot = Snapshot {
        company: Company {
            id: company_id.clone(),
            name: row.name,
            created_at: row.created_at,
        },
        organization: Organization {
            company_id,
            root_agent_id: AgentId(row.root_agent_id),
            board_id: BoardId(row.board_id),
            org_revision: row.revision,
            agents,
            boards: board_rows
                .into_iter()
                .map(|board| Board {
                    id: BoardId(board.id),
                    company_id: CompanyId(board.company_id),
                    owner_agent_id: AgentId(board.owner_agent_id),
                    team_name: board.team_name,
                    prefix: board.prefix,
                    created_at: board.created_at,
                })
                .collect(),
            prefixes: prefix_rows
                .into_iter()
                .map(|prefix| Prefix {
                    prefix: prefix.prefix,
                    board_id: BoardId(prefix.board_id),
                    issued_at: prefix.issued_at,
                })
                .collect(),
        },
    };
    validate(&snapshot).map_err(|_| Error::Internal("invalid-stored-organization"))?;
    Ok(Some(snapshot))
}

pub async fn read(pool: &SqlitePool, principal: &Principal) -> Result<Option<Snapshot>, Error> {
    if !matches!(principal, Principal::Owner { .. }) {
        return Err(Error::OwnerRequired);
    }
    let mut tx = pool.begin().await?;
    let snapshot = read_from(&mut tx, principal.owner_id()).await?;
    tx.commit().await?;
    Ok(snapshot)
}

pub async fn company(pool: &SqlitePool, principal: &Principal) -> Result<Option<Company>, Error> {
    let mut tx = pool.begin().await?;
    let snapshot = read_from(&mut tx, principal.owner_id()).await?;
    tx.commit().await?;
    Ok(snapshot.map(|snapshot| snapshot.company))
}

pub async fn directory(
    pool: &SqlitePool,
    principal: &Principal,
    operation: &Operation,
) -> Result<Directory, Error> {
    let mut tx = pool.begin().await?;
    let snapshot = read_from(&mut tx, principal.owner_id())
        .await?
        .ok_or(Error::Conflict("company-uninitialized"))?;
    let colleagues = colleagues(&snapshot, principal)?;
    tx.commit().await?;
    for (index, colleague) in colleagues.iter().enumerate() {
        let mut details = fields(principal);
        details.company_id = &snapshot.company.id.0;
        details.agent_id = &colleague.id.0;
        details.resulting_manager_id = colleague.manager_id.as_ref().map_or("", |id| id.0.as_str());
        details.prefix = &colleague.prefix;
        details.resulting_scale = colleague.scale.unwrap_or(-1);
        details.decision_part = index + 1;
        details.decision_parts = colleagues.len();
        operation.organization_event(
            tracing::Level::INFO,
            Event {
                name: "directory",
                outcome: "listed",
            },
            "colleague-visible",
            principal.owner_id(),
            false,
            &details,
        );
    }
    let mut details = fields(principal);
    details.company_id = &snapshot.company.id.0;
    details.decision_parts = colleagues.len();
    operation.organization_event(
        tracing::Level::INFO,
        Event {
            name: "directory",
            outcome: "completed",
        },
        "colleagues-listed",
        principal.owner_id(),
        false,
        &details,
    );
    Ok(Directory {
        org_revision: snapshot.organization.org_revision,
        company_id: snapshot.company.id,
        colleagues,
    })
}

pub async fn mint_agent_credential(
    pool: &SqlitePool,
    principal: &Principal,
    input: AgentCredentialInput,
    operation: &Operation,
) -> Result<serde_json::Value, Error> {
    if !matches!(principal, Principal::Owner { .. }) {
        return Err(Error::OwnerRequired);
    }
    if !valid_id(&input.agent_id.0, "agent-") {
        return Err(Error::Invalid("invalid-agent"));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    require_active(&mut tx).await?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM agents JOIN companies ON companies.id=agents.company_id WHERE agents.id=? AND companies.owner_id=?)")
        .bind(&input.agent_id.0).bind(principal.owner_id()).fetch_one(&mut *tx).await?;
    if !exists {
        return Err(Error::Conflict("invalid-agent"));
    }
    let cancelled: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM credential_mint_cancellations WHERE owner_id=? AND subject_id=? AND operation_id=?)")
        .bind(principal.owner_id()).bind(&input.agent_id.0).bind(input.operation_id.to_string()).fetch_one(&mut *tx).await?;
    if cancelled {
        return Err(Error::Conflict("mint-cancelled"));
    }
    let token = crate::db::secret().map_err(|_| Error::Internal("random-failed"))?;
    let digest = crate::db::digest(&token);
    let collision: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM credentials WHERE digest=?)")
            .bind(&digest)
            .fetch_one(&mut *tx)
            .await?;
    if collision {
        return Err(Error::Internal("credential-collision"));
    }
    let id = Uuid::new_v4().to_string();
    let insert = sqlx::query("INSERT INTO agent_credentials(credential_id,operation_id,owner_id,agent_id,digest,created_at) VALUES(?,?,?,?,?,?)")
        .bind(&id).bind(input.operation_id.to_string()).bind(principal.owner_id()).bind(&input.agent_id.0).bind(digest).bind(crate::db::now()).execute(&mut *tx).await;
    if let Err(error) = insert {
        if error
            .as_database_error()
            .is_some_and(|error| error.is_unique_violation())
        {
            return Err(Error::Conflict("credential-exists"));
        }
        return Err(Error::Storage(error));
    }
    tx.commit().await?;
    let mut details = fields(principal);
    details.agent_id = &input.agent_id.0;
    details.credential_id = &id;
    operation.organization_event(
        tracing::Level::INFO,
        Event {
            name: "agent.credential",
            outcome: "created",
        },
        "credential-active",
        principal.owner_id(),
        true,
        &details,
    );
    Ok(serde_json::json!({"id":id,"token":token.as_str()}))
}

pub async fn agent_credential(
    pool: &SqlitePool,
    principal: &Principal,
    agent_id: &AgentId,
) -> Result<Option<(String, String)>, Error> {
    if !matches!(principal, Principal::Owner { .. }) {
        return Err(Error::OwnerRequired);
    }
    if !valid_id(&agent_id.0, "agent-") {
        return Err(Error::Invalid("invalid-agent"));
    }
    let mut tx = pool.begin().await?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM agents JOIN companies ON companies.id=agents.company_id WHERE agents.id=? AND companies.owner_id=?)")
        .bind(&agent_id.0).bind(principal.owner_id()).fetch_one(&mut *tx).await?;
    if !exists {
        return Err(Error::Conflict("invalid-agent"));
    }
    let credential = sqlx::query_as("SELECT credential_id,operation_id FROM agent_credentials WHERE owner_id=? AND agent_id=? AND revoked_at IS NULL")
        .bind(principal.owner_id()).bind(&agent_id.0).fetch_optional(&mut *tx).await?;
    tx.commit().await?;
    Ok(credential)
}

pub async fn revoke_agent_credential(
    pool: &SqlitePool,
    principal: &Principal,
    input: AgentRevokeInput,
    operation: &Operation,
) -> Result<(), Error> {
    if !matches!(principal, Principal::Owner { .. }) {
        return Err(Error::OwnerRequired);
    }
    let result = sqlx::query("UPDATE agent_credentials SET revoked_at=? WHERE owner_id=? AND agent_id=? AND credential_id=? AND revoked_at IS NULL")
        .bind(crate::db::now()).bind(principal.owner_id()).bind(&input.agent_id.0).bind(input.credential_id.to_string()).execute(pool).await?;
    if result.rows_affected() != 1 {
        return Err(Error::Conflict("credential-changed"));
    }
    let credential = input.credential_id.to_string();
    let mut details = fields(principal);
    details.agent_id = &input.agent_id.0;
    details.credential_id = &credential;
    operation.organization_event(
        tracing::Level::INFO,
        Event {
            name: "agent.credential",
            outcome: "revoked",
        },
        "credential-revoked",
        principal.owner_id(),
        true,
        &details,
    );
    Ok(())
}

pub async fn setup(
    pool: &SqlitePool,
    principal: &Principal,
    input: SetupInput,
    operation: &Operation,
) -> Result<(Snapshot, bool), Error> {
    if !matches!(principal, Principal::Owner { .. }) {
        return Err(Error::OwnerRequired);
    }
    let company_name = input.company_name.trim();
    let root_name = input.root_manager_name.trim();
    if company_name.contains('\0') || root_name.contains('\0') {
        return Err(Error::Invalid("invalid-input"));
    }
    if company_name.is_empty() || root_name.is_empty() {
        let reason = if company_name.is_empty() {
            "missing-company-name"
        } else {
            "missing-manager-name"
        };
        operation.organization_event(
            tracing::Level::WARN,
            Event {
                name: "company.setup",
                outcome: "rejected",
            },
            reason,
            principal.owner_id(),
            false,
            &fields(principal),
        );
        return Err(Error::Invalid("missing-name"));
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing: Option<CompanyRow> = sqlx::query_as("SELECT id,name,root_agent_id,board_id,revision,setup_operation_id,setup_company_name,setup_manager_name,created_at FROM companies WHERE owner_id=?")
        .bind(principal.owner_id()).fetch_optional(&mut *tx).await?;
    if let Some(existing) = existing {
        if existing.setup_operation_id != input.operation_id.to_string() {
            let mut details = fields(principal);
            details.company_id = &existing.id;
            details.agent_id = &existing.root_agent_id;
            details.board_id = &existing.board_id;
            details.observed_revision = existing.revision;
            operation.organization_event(
                tracing::Level::WARN,
                Event {
                    name: "company.setup",
                    outcome: "rejected",
                },
                "company-exists",
                principal.owner_id(),
                false,
                &details,
            );
            return Err(Error::Conflict("company-exists"));
        }
        if existing.setup_company_name != company_name || existing.setup_manager_name != root_name {
            let mut details = fields(principal);
            details.company_id = &existing.id;
            operation.organization_event(
                tracing::Level::WARN,
                Event {
                    name: "company.setup",
                    outcome: "rejected",
                },
                "setup-replay-conflict",
                principal.owner_id(),
                false,
                &details,
            );
            return Err(Error::Conflict("setup-replay-conflict"));
        }
        let result = read_from(&mut tx, principal.owner_id())
            .await?
            .ok_or(Error::Invalid("invalid-stored-company"))?;
        tx.commit().await?;
        log_setup(operation, principal, &result, "replayed", false);
        return Ok((result, false));
    }
    let company = format!("company-{}", Uuid::new_v4());
    let root = format!("agent-{}", Uuid::new_v4());
    let board = format!("board-{}", Uuid::new_v4());
    let prefix = derive_prefix(company_name);
    let created = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .map_err(|_| Error::Invalid("invalid-time"))?;
    sqlx::query("INSERT INTO companies(singleton,id,owner_id,name,root_agent_id,board_id,revision,setup_operation_id,setup_company_name,setup_manager_name,created_at) VALUES(1,?,?,?,?,?,0,?,?,?,?)")
        .bind(&company).bind(principal.owner_id()).bind(company_name).bind(&root).bind(&board)
        .bind(input.operation_id.to_string()).bind(company_name).bind(root_name).bind(&created).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO agents(id,company_id,kind,name,manager_id,role,responsibilities,scale,created_at) VALUES(?,?,'manager',?,NULL,'','',NULL,?)")
        .bind(&root).bind(&company).bind(root_name).bind(&created).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO boards(id,company_id,owner_agent_id,team_name,prefix,created_at) VALUES(?,?,?,?,?,?)")
        .bind(&board).bind(&company).bind(&root).bind(company_name).bind(&prefix).bind(&created).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO prefixes(prefix,board_id,issued_at) VALUES(?,?,?)")
        .bind(&prefix)
        .bind(&board)
        .bind(&created)
        .execute(&mut *tx)
        .await?;
    let result = read_from(&mut tx, principal.owner_id())
        .await?
        .ok_or(Error::Invalid("invalid-stored-company"))?;
    tx.commit().await?;
    log_setup(operation, principal, &result, "created", true);
    Ok((result, true))
}

pub(crate) fn colleagues(
    snapshot: &Snapshot,
    principal: &Principal,
) -> Result<Vec<Colleague>, Error> {
    let caller = match principal {
        Principal::Owner { .. } => None,
        Principal::Agent { agent_id, .. } => {
            if !snapshot
                .organization
                .agents
                .iter()
                .any(|agent| &agent.id.0 == agent_id)
            {
                return Err(Error::Invalid("invalid-agent"));
            }
            Some(agent_id.as_str())
        }
    };
    let mut colleagues = Vec::new();
    for agent in &snapshot.organization.agents {
        if caller == Some(agent.id.0.as_str()) {
            continue;
        }
        let manager = if agent.kind == AgentKind::Manager {
            &agent.id
        } else {
            agent
                .manager_id
                .as_ref()
                .ok_or(Error::Invalid("invalid-manager"))?
        };
        let board = snapshot
            .organization
            .boards
            .iter()
            .find(|board| &board.owner_agent_id == manager)
            .ok_or(Error::Invalid("invalid-board"))?;
        colleagues.push(Colleague {
            id: agent.id.clone(),
            name: agent.name.clone(),
            kind: agent.kind,
            manager_id: agent.manager_id.clone(),
            team_name: board.team_name.clone(),
            prefix: board.prefix.clone(),
            responsibilities: agent.responsibilities.clone(),
            scale: agent.scale,
        });
    }
    Ok(colleagues)
}
