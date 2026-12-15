use crate::{
    api::{AppState, Principal},
    db,
    diagnostics::{Operation, runtime_event},
    providers::{self, Error},
    runtime::Scope,
};
use axum::{Extension, Json, Router, extract::State, http::StatusCode, routing::post};
use rmcp::model::Tool;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool, types::Json as Stored};
use uuid::Uuid;

type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialOrd, Ord, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Files {
    #[default]
    Off,
    ReadOnly,
    ReadWrite,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialOrd, Ord, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Web {
    #[default]
    Off,
    Allowlist,
    #[serde(rename = "public_web")]
    Public,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialOrd, Ord, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Shell {
    #[default]
    Off,
    Allowlisted,
    Sandboxed,
}

const COMMAND_LIMIT: usize = 32;
// Each surviving prefix comes from the agent, instance or ticket policy.
const PINNED_LIMIT: usize = 3 * COMMAND_LIMIT;

const COMMANDS: &[&str] = &[
    "echo",
    "ls",
    "cat",
    "wc",
    "pwd",
    "head",
    "tail",
    "grep",
    "sha256sum",
    "sleep",
];

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    files: Files,
    web: Web,
    hosts: Vec<String>,
    shell: Shell,
    commands: Vec<Vec<String>>,
}

impl Policy {
    pub fn files_read(&self) -> bool {
        self.files != Files::Off
    }
    pub fn files_write(&self) -> bool {
        self.files == Files::ReadWrite
    }
    pub fn shell(&self) -> bool {
        self.shell != Shell::Off
    }
    pub fn workspace(&self) -> bool {
        self.files_read() || self.shell()
    }

    pub(crate) fn validate(&self) -> Result<()> {
        self.validate_limit(COMMAND_LIMIT)
    }

    fn validate_limit(&self, limit: usize) -> Result<()> {
        if (self.web == Web::Allowlist) == self.hosts.is_empty()
            || (self.shell == Shell::Allowlisted) == self.commands.is_empty()
            || self.hosts.len() > 32
            || self.commands.len() > limit
            || self.hosts.iter().any(|host| {
                host.len() > 253
                    || host.split('.').any(|label| {
                        label.is_empty()
                            || label.len() > 63
                            || label.starts_with('-')
                            || label.ends_with('-')
                            || !label
                                .bytes()
                                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                    })
            })
            || self.commands.iter().any(|prefix| {
                prefix.len() > 16
                    || prefix
                        .first()
                        .is_none_or(|exe| !COMMANDS.contains(&exe.as_str()))
                    || prefix.iter().any(|word| {
                        word.is_empty() || word.len() > 256 || word.chars().any(char::is_control)
                    })
            })
        {
            return Err(Error("invalid-input"));
        }
        Ok(())
    }

    fn narrow(&mut self, bound: Self) {
        self.files = self.files.min(bound.files);
        self.hosts = match (self.web, bound.web) {
            (Web::Public, _) => bound.hosts,
            (_, Web::Public) => std::mem::take(&mut self.hosts),
            _ => self
                .hosts
                .iter()
                .filter(|host| bound.hosts.contains(host))
                .cloned()
                .collect(),
        };
        self.web = self.web.min(bound.web);
        if self.web == Web::Allowlist && self.hosts.is_empty() {
            self.web = Web::Off;
        }
        self.commands = match (self.shell, bound.shell) {
            (Shell::Sandboxed, _) => bound.commands,
            (_, Shell::Sandboxed) => std::mem::take(&mut self.commands),
            _ => {
                let mut common = Vec::new();
                for prefix in &self.commands {
                    for other in &bound.commands {
                        let narrower = if prefix.starts_with(other) {
                            prefix
                        } else if other.starts_with(prefix) {
                            other
                        } else {
                            continue;
                        };
                        if !common.contains(narrower) {
                            common.push(narrower.clone());
                        }
                    }
                }
                common
            }
        };
        self.shell = self.shell.min(bound.shell);
        if self.shell == Shell::Allowlisted && self.commands.is_empty() {
            self.shell = Shell::Off;
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edit {
    operation_id: Uuid,
    expected_revision: i64,
    agent_id: Option<String>,
    ticket_key: Option<String>,
    #[serde(default)]
    instance: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    native_allowed: Option<bool>,
    #[serde(default)]
    files: Files,
    #[serde(default)]
    web: Web,
    #[serde(default)]
    hosts: Vec<String>,
    #[serde(default)]
    shell: Shell,
    #[serde(default)]
    commands: Vec<Vec<String>>,
}

pub fn schema() -> Value {
    json!({"type":"object","additionalProperties":false,
        "required":["operationId","expectedRevision","nativeAllowed"],
        "properties":{"operationId":{"type":"string","format":"uuid"},"expectedRevision":{"type":"integer","minimum":0},
        "agentId":{"type":"string"},"ticketKey":{"type":"string"},"instance":{"type":"boolean"},"nativeAllowed":{"type":"boolean"},
        "files":{"enum":["off","read_only","read_write"]},"web":{"enum":["off","allowlist","public_web"]},
        "shell":{"enum":["off","allowlisted","sandboxed"]},"hosts":{"type":"array","items":{"type":"string"}},
        "commands":{"type":"array","items":{"type":"array","items":{"type":"string"}}}}})
}

async fn revision(db: &mut SqliteConnection) -> Result<i64> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM change_log WHERE kind IN ('tool_policy.insert','tool_policy.update','tool_policy.saved')",
    )
    .fetch_one(db)
    .await?)
}

pub async fn read(pool: &SqlitePool, p: &Principal) -> Result<Value> {
    providers::owner(p)?;
    let mut tx = pool.begin().await?;
    let revision = revision(&mut tx).await?;
    let mut policies = Vec::new();
    let mut ceiling = None;
    for (agent, ticket, policy, native_allowed) in
        sqlx::query_as::<_, (Option<String>, Option<String>, Stored<Policy>, bool)>(
            "SELECT agent_id,ticket_key,policy,native_allowed FROM tool_policies ORDER BY id",
        )
        .fetch_all(&mut *tx)
        .await?
    {
        policy.validate().map_err(|_| Error("corrupt-settings"))?;
        let mut row = json!(policy.0);
        row["nativeAllowed"] = json!(native_allowed);
        if let Some(id) = agent {
            row["agentId"] = json!(id);
        } else if let Some(key) = ticket {
            row["ticketKey"] = json!(key);
        } else {
            ceiling = Some(row);
            continue;
        }
        policies.push(row);
    }
    Ok(
        json!({"revision":revision,"policies":policies,"instance":ceiling.ok_or(Error("corrupt-settings"))?}),
    )
}

pub async fn write(
    pool: &SqlitePool,
    p: &Principal,
    operation: &Operation,
    input: Edit,
) -> Result<Value> {
    let op = input.operation_id.to_string();
    let owner=providers::owner(p).inspect_err(|e|{
        if let Principal::Agent {agent_id,..}=p{
            runtime_event!(operation,tracing::Level::WARN,event="tool.policy",operationId=%op,principalKind="agent",principalId=%agent_id,ownerId=%p.owner_id(),outcome="denied",reason=e.0);
        }
    })?;
    let intent = db::digest(&json!(input).to_string());
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some((previous, status, rev)) = sqlx::query_as::<_, (Vec<u8>, String, i64)>(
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
            return Err(Error("cancelled-write"));
        }
        return Ok(json!({"operationId":op,"revision":rev}));
    }
    let state = providers::state(&mut tx).await?;
    if state.paused {
        return Err(Error("paused"));
    }
    let rev = revision(&mut tx).await?;
    if rev != input.expected_revision {
        return Err(Error("stale-revision"));
    }
    let policy = Policy {
        files: input.files,
        web: input.web,
        hosts: input.hosts,
        shell: input.shell,
        commands: input.commands,
    };
    policy.validate()?;
    let native_allowed = input
        .native_allowed
        .ok_or(Error("native-review-required"))?;
    if policy.workspace() || policy.web != Web::Off {
        return Err(Error("native-review-required"));
    }
    let id = match (&input.agent_id, &input.ticket_key, input.instance) {
        (Some(agent), None, false)
            if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM agents WHERE id=?)")
                .bind(agent)
                .fetch_one(&mut *tx)
                .await? =>
        {
            format!("agent:{agent}")
        }
        (None, Some(key), false)
            if sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM tickets WHERE ticket_key=?)",
            )
            .bind(key)
            .fetch_one(&mut *tx)
            .await? =>
        {
            format!("ticket:{key}")
        }
        (None, None, true) => "instance".to_owned(),
        _ => return Err(Error("invalid-input")),
    };
    sqlx::query("INSERT INTO tool_policies(id,agent_id,ticket_key,policy,native_allowed) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET policy=excluded.policy,native_allowed=excluded.native_allowed")
        .bind(&id).bind(&input.agent_id).bind(&input.ticket_key).bind(sqlx::types::Json(&policy)).bind(native_allowed).execute(&mut *tx).await?;
    let mut cancelled = Vec::new();
    if !native_allowed {
        cancelled = sqlx::query_scalar("UPDATE runtime_attempts SET lease_until=min(lease_until,unixepoch()), status='cancelling', reason='native-revoked', token_digest=NULL, cancel_generation=cancel_generation+1
          WHERE status IN ('starting','running') AND (? OR agent_id=? OR ticket_key=?) RETURNING id")
          .bind(input.instance).bind(&input.agent_id).bind(&input.ticket_key).fetch_all(&mut *tx).await?;
    }
    sqlx::query("INSERT INTO provider_writes VALUES(?,?,?,'committed')")
        .bind(&op)
        .bind(rev + 1)
        .bind(intent)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if !cancelled.is_empty() {
        crate::workers::release_relays(cancelled);
    }
    runtime_event!(operation,tracing::Level::INFO,event="tool.policy",operationId=%op,ownerId=%owner,companyId=%state.company_id,policyId=%id,
        expectedRevision=rev,resultingRevision=rev+1,policyMode="native",grant=native_allowed,outcome="committed",committed=true);
    Ok(json!({"operationId":op,"revision":rev+1}))
}

pub async fn native_allowed(db: &mut SqliteConnection, agent: &str, ticket: &str) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM tool_policies WHERE id='instance' AND native_allowed)
        AND EXISTS(SELECT 1 FROM tool_policies WHERE agent_id=? AND native_allowed)
        AND NOT EXISTS(SELECT 1 FROM tool_policies WHERE ticket_key=? AND NOT native_allowed)",
    )
    .bind(agent)
    .bind(ticket)
    .fetch_one(db)
    .await?)
}

pub async fn snapshot(
    db: &mut SqliteConnection,
    agent_id: &str,
    ticket_key: &str,
) -> Result<Policy> {
    let mut agent = Policy::default();
    let mut ceiling = None;
    let mut task = None;
    for (id, Stored(policy)) in sqlx::query_as::<_, (String, Stored<Policy>)>(
        "SELECT id,policy FROM tool_policies WHERE id='instance' OR agent_id=? OR ticket_key=?",
    )
    .bind(agent_id)
    .bind(ticket_key)
    .fetch_all(db)
    .await?
    {
        policy.validate().map_err(|_| Error("corrupt-settings"))?;
        if id == "instance" {
            ceiling = Some(policy);
        } else if id == format!("agent:{agent_id}") {
            agent = policy;
        } else if id == format!("ticket:{ticket_key}") {
            task = Some(policy);
        } else {
            return Err(Error("corrupt-settings"));
        }
    }
    agent.narrow(ceiling.ok_or(Error("corrupt-settings"))?);
    if let Some(bound) = task {
        agent.narrow(bound);
    }
    Ok(agent)
}

pub async fn current(db: &mut SqliteConnection, scope: &Scope) -> Result<Policy> {
    let mut live = snapshot(db, &scope.agent_id, &scope.ticket_key).await?;
    let pinned = scope.pinned_policy();
    pinned
        .validate_limit(PINNED_LIMIT)
        .map_err(|_| Error("corrupt-settings"))?;
    live.narrow(pinned.clone());
    Ok(live)
}

pub fn definitions() -> Vec<Tool> {
    let text = json!({"type":"string"});
    [
        ("file_read","Read a UTF-8 file from this attempt's workspace",json!({"path":text})),
        ("file_write","Write UTF-8 text to this attempt's workspace",json!({"path":text,"content":text})),
        ("web_read","Read a public HTTP(S) document without credentials",json!({"url":text})),
        ("shell_run","Run a tool by name with literal arguments. Only sandboxed mode supports sh -c.",json!({"command":text,"args":{"type":"array","items":text}})),
    ].into_iter().map(|(name,description,properties)|{
        let required=properties.as_object().unwrap().keys().collect::<Vec<_>>();
        let schema=json!({"type":"object","properties":properties,"required":required,"additionalProperties":false});
        Tool::new(name,description,schema.as_object().unwrap().clone())
    }).collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    call_id: Uuid,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(
    tag = "stage",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Start {
        tool: String,
        path: Option<String>,
        url: Option<String>,
        command: Option<String>,
        args: Option<Vec<String>>,
    },
    Result {
        reason: String,
        duration_ms: u32,
        exit_status: Option<i32>,
        byte_count: u32,
        hop: u8,
        address_class: Option<String>,
    },
}

fn classify(
    policy: &Policy,
    action: &Action,
) -> (&'static str, &'static str, Option<&'static str>) {
    let Action::Start {
        tool,
        path,
        url,
        command,
        args,
    } = action
    else {
        unreachable!()
    };
    match tool.as_str() {
        "file_read" | "file_write" => {
            let reason = if !policy.files_read() || tool == "file_write" && !policy.files_write() {
                Some("files-denied")
            } else if path.as_ref().is_none_or(|s| {
                s.len() > 512
                    || s.contains('\\')
                    || s.chars().any(char::is_control)
                    || s.split('/').any(|part| matches!(part, "" | "." | ".."))
            }) {
                Some("path-escape")
            } else {
                None
            };
            ("file", "workspace-file", reason)
        }
        "web_read" => {
            let parsed = url
                .as_deref()
                .filter(|s| s.len() <= 2048)
                .and_then(|s| url::Url::parse(s).ok());
            let reason = match parsed {
                _ if policy.web == Web::Off => Some("web-denied"),
                Some(u)
                    if matches!(u.scheme(), "https" | "http")
                        && u.username().is_empty()
                        && u.password().is_none()
                        && u.host_str().is_some() =>
                {
                    if policy.web == Web::Allowlist
                        && !policy
                            .hosts
                            .iter()
                            .any(|host| Some(host.as_str()) == u.host_str())
                    {
                        Some("host-not-allowed")
                    } else {
                        None
                    }
                }
                _ => Some("invalid-url"),
            };
            ("web", "http-document", reason)
        }
        "shell_run" => {
            let exe = command.as_deref().unwrap_or_default();
            let target = if exe == "sh" {
                "sh"
            } else {
                COMMANDS
                    .iter()
                    .copied()
                    .find(|candidate| *candidate == exe)
                    .unwrap_or("other-command")
            };
            let permitted = match (policy.shell, args) {
                (_, Some(argv))
                    if argv.len() > 64
                        || argv
                            .iter()
                            .any(|word| word.len() > 8192 || word.contains('\0')) =>
                {
                    false
                }
                (Shell::Sandboxed, Some(argv)) if target == "sh" => {
                    argv.len() == 2 && argv[0] == "-c"
                }
                (Shell::Sandboxed, Some(_)) => target != "other-command",
                (Shell::Allowlisted, Some(argv)) => policy
                    .commands
                    .iter()
                    .any(|prefix| prefix[0] == exe && argv.starts_with(&prefix[1..])),
                _ => false,
            };
            ("shell", target, (!permitted).then_some("command-denied"))
        }
        _ => ("unknown", "unknown", Some("unknown-tool")),
    }
}

pub const AUDIT_PATH: &str = "/v1/tool";

pub fn attempt_routes() -> Router<AppState> {
    Router::new().route(AUDIT_PATH, post(audit))
}

async fn audit(
    State(app): State<AppState>,
    Extension(scope): Extension<Scope>,
    Extension(op): Extension<Operation>,
    Json(request): Json<Request>,
) -> std::result::Result<Json<Value>, StatusCode> {
    record(&app.pool, &scope, &op, request)
        .await
        .map(Json)
        .map_err(|e| e.status())
}

async fn record(
    pool: &SqlitePool,
    scope: &Scope,
    op: &Operation,
    request: Request,
) -> Result<Value> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let id = request.call_id.to_string();
    macro_rules! tool_event {
        ($level:expr,$($fields:tt)*) => {
            runtime_event!(op,$level,operationId=%id,callId=%id,parentOperationId=%scope.operation_id,
                executionAttemptId=%scope.id,workspaceId=%scope.id,expectedAttemptId=%scope.claim_id,
                actionId=%scope.action_id,agentId=%scope.agent_id,ticketKey=%scope.ticket_key,
                generation=scope.generation,runnerId=scope.runner_id.as_deref(),runnerEpoch=scope.runner_epoch,
                adapter=scope.adapter(),$($fields)*)
        };
    }
    match request.action {
        Action::Start { .. } => scope.check(&mut tx).await.map(|_| ()),
        Action::Result { .. } => scope.check_active(&mut tx).await,
    }
    .map_err(|error| {
        tool_event!(
            tracing::Level::WARN,
            event = "tool.call",
            decision = "deny",
            rule = "active-attempt",
            outcome = "denied",
            reason = error.0
        );
        Error("key-access-denied")
    })?;
    match request.action {
        ref action @ Action::Start { ref tool, .. } => {
            let policy = current(&mut tx, scope).await?;
            let (kind, target, mut denial) = classify(&policy, action);
            let mode = match kind {
                "file" => json!(policy.files),
                "web" => json!(policy.web),
                "shell" => json!(policy.shell),
                _ => return Err(Error("invalid-input")),
            };
            if !scope.permits(tool) {
                denial = Some("not-assigned");
            }
            let mode = mode.as_str().unwrap();
            let reason = denial.unwrap_or("authorized");
            let (decision, outcome) = if denial.is_some() {
                ("deny", "denied")
            } else {
                ("allow", "uncertain")
            };
            let inserted=sqlx::query("INSERT INTO tool_calls(call_id,attempt_id,tool,target,mode,decision,outcome,reason) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(call_id) DO NOTHING")
                .bind(&id).bind(&scope.id).bind(tool).bind(target).bind(mode).bind(decision).bind(outcome).bind(reason).execute(&mut *tx).await?;
            if inserted.rows_affected() != 1 {
                return Err(Error("operation-id-conflict"));
            }
            tx.commit().await?;
            macro_rules! event { ($level:expr) => {
                tool_event!($level,event="tool.call",toolKind=kind,tool=%tool,toolTarget=target,policyMode=mode,
                    rule=denial.unwrap_or("effective-policy"),decision,reason,outcome);
            }; }
            if denial.is_some() {
                event!(tracing::Level::WARN);
            } else {
                event!(tracing::Level::INFO);
            }
            Ok(json!({"decision":decision,"reason":reason,"policy":policy}))
        }
        Action::Result {
            reason,
            duration_ms,
            exit_status,
            byte_count,
            hop,
            address_class,
        } => {
            let (decision, outcome) = match reason.as_str() {
                "ok" => ("allow", "completed"),
                "path-escape" | "unsafe-file" | "files-denied" | "command-denied"
                | "web-denied" | "host-not-allowed" | "non-public-address" | "redirect-denied"
                | "invalid-url" | "redirect-limit" | "invalid-input" | "file-exists"
                | "size-limit" => ("deny", "denied"),
                "workspace-unavailable"
                | "sandbox-failed"
                | "timeout"
                | "oom"
                | "command-failed"
                | "network-error"
                | "cancelled"
                | "not-found"
                | "http-error"
                | "invalid-text"
                | "isolation-failed" => ("allow", "failed"),
                _ => return Err(Error("invalid-input")),
            };
            if !matches!(
                address_class.as_deref(),
                None | Some("public" | "non-public" | "invalid")
            ) {
                return Err(Error("invalid-input"));
            }
            let (tool,target,mode)=sqlx::query_as::<_,(String,String,String)>(
                "UPDATE tool_calls SET outcome=?,reason=?,duration_ms=?,exit_status=?,byte_count=?,hop=?,address_class=?
                 WHERE call_id=? AND attempt_id=? AND outcome='uncertain' RETURNING tool,target,mode")
                .bind(outcome).bind(&reason).bind(duration_ms).bind(exit_status)
                .bind(byte_count).bind(hop).bind(&address_class).bind(&id).bind(&scope.id)
                .fetch_optional(&mut *tx).await?.ok_or(Error("operation-id-conflict"))?;
            tx.commit().await?;
            macro_rules! event { ($level:expr) => {
                tool_event!($level,event="tool.result",tool=%tool,toolTarget=%target,policyMode=%mode,
                    rule=if outcome=="denied" {reason.as_str()}else{"execution"},decision,reason=%reason,outcome,
                    durationMs=duration_ms,exitStatus=exit_status,byteCount=byte_count,hop,addressClass=address_class.as_deref());
            }; }
            match outcome {
                "completed" => {
                    event!(tracing::Level::INFO);
                }
                "denied" => {
                    event!(tracing::Level::WARN);
                }
                _ => {
                    event!(tracing::Level::ERROR);
                }
            }
            Ok(json!({"outcome":outcome}))
        }
    }
}

pub async fn history(
    db: &mut SqliteConnection,
    attempt_ids: Option<&[&str]>,
) -> Result<Vec<Value>> {
    let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
        "SELECT json_object('callId',call_id,'attemptId',attempt_id,'tool',tool,'target',target,
        'mode',mode,'decision',decision,'outcome',outcome,'reason',reason,'durationMs',duration_ms,
        'exitStatus',exit_status) FROM tool_calls",
    );
    if let Some(ids) = attempt_ids {
        query
            .push(" WHERE attempt_id IN (SELECT value FROM json_each(")
            .push_bind(Stored(ids))
            .push("))");
    }
    query.push(" ORDER BY rowid DESC");
    Ok(query.build_query_scalar().fetch_all(db).await?)
}

#[tokio::test]
async fn composed_command_prefixes_survive_attempt_storage() {
    let policy = |wide: &str, narrow: &str| {
        let mut commands = vec![vec![wide.to_owned()]];
        commands.extend((0..31).map(|i| vec![narrow.to_owned(), i.to_string()]));
        Policy {
            commands,
            shell: Shell::Allowlisted,
            ..Policy::default()
        }
    };
    let mut pinned = policy("echo", "ls");
    let ceiling = policy("ls", "echo");
    pinned.validate().unwrap();
    ceiling.validate().unwrap();
    pinned.narrow(ceiling);
    assert_eq!(pinned.commands.len(), 62);
    assert!(pinned.validate().is_err());
    let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
    let Stored(restored) = sqlx::query_scalar::<_, Stored<Policy>>("SELECT ?")
        .bind(Stored(&pinned))
        .fetch_one(&pool)
        .await
        .unwrap();
    restored.validate_limit(PINNED_LIMIT).unwrap();
    assert_eq!(restored.commands, pinned.commands);
}
