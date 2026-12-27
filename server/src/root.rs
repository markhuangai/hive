//! One durable owner conversation. Only this loop drives the hosted model. Team
//! execution stays in the ordinary ticket queues and never holds up an owner turn.
mod calendar;
pub use calendar::Details;
mod exchange;
mod model;
mod scheduling;
mod tools;

use crate::{
    api::AppState,
    db,
    providers::{self, Error},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{SqliteConnection, SqlitePool, types::Json};
use std::time::Duration;
use uuid::Uuid;
type Result<T> = std::result::Result<T, Error>;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    pub operation_id: Uuid,
    installation_id: String,
    #[serde(flatten)]
    command: Command,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    Message {
        body: String,
        zone: String,
    },
    Preference {
        automatic: bool,
    },
    Schedule {
        #[serde(flatten)]
        edit: Box<scheduling::Edit>,
    },
    Retry {
        turn: i64,
        failure_id: Uuid,
    },
}

fn checked(text: &str) -> Result<&str> {
    let text = text.trim();
    if text.is_empty() || text.len() > 16384 || text.contains('\0') {
        return Err(Error("invalid-input"));
    }
    Ok(text)
}

const QUIET_REQUIRED: Error = Error("dismissal-condition-required");

// A permission belongs to this task. Other owner messages in the same
// conversation do not authorize an unrelated commission.
fn validate_quiet(owner_text: &str, instructions: &str, quote: Option<&str>) -> Result<()> {
    if let Some(quote) = quote
        && (quote.is_empty()
            || quote != quote.trim()
            || !contains_clause(owner_text, quote)
            || !contains_clause(instructions, quote))
    {
        return Err(QUIET_REQUIRED);
    }
    Ok(())
}

fn contains_clause(text: &str, quote: &str) -> bool {
    // The quote may include the final punctuation or stop just before
    // it. Neither side of the decimal point in $2.50 ends a sentence.
    let boundary = |end| {
        let (left, right) = text.split_at(end);
        left.ends_with(['?', '!', '\r', '\n', '。', '！', '？'])
            || (left.ends_with('.') && (right.is_empty() || right.starts_with(char::is_whitespace)))
    };
    text.match_indices(quote).any(|(i, _)| {
        let before = text[..i].trim_end_matches([' ', '\t']);
        let end = i + quote.len();
        (before.is_empty() || boundary(before.len()))
            && (boundary(end)
                || text[end..]
                    .chars()
                    .next()
                    .is_none_or(|ch| boundary(end + ch.len_utf8())))
    })
}

pub async fn command(pool: &SqlitePool, input: Input) -> Result<Value> {
    let id = input.operation_id.to_string();
    let digest = db::digest(&json!(input).to_string());
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(previous) =
        sqlx::query_scalar::<_, Option<Vec<u8>>>("SELECT digest FROM root_operations WHERE id=?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?
    {
        if previous.ok_or(Error("operation-before-restore"))? != digest {
            return Err(Error("operation-id-conflict"));
        }
    } else {
        let state = providers::state(&mut tx).await?;
        if state.paused {
            return Err(Error("paused"));
        }
        // A restored snapshot can reuse a turn number or schedule version.
        // Settle existing receipts above, but never apply a first-seen command
        // to a different installation than the one the owner saw.
        if input.installation_id != state.installation_id {
            return Err(Error("installation-changed"));
        }
        match input.command {
            Command::Message { body, zone } => {
                calendar::time_zone(&zone)?;
                sqlx::query("INSERT INTO root_turns(kind,body,zone,created) VALUES('chat',?,?,?)")
                    .bind(checked(&body)?)
                    .bind(zone)
                    .bind(db::now())
                    .execute(&mut *tx)
                    .await?;
            }
            Command::Schedule { edit } => {
                scheduling::change(&mut tx, *edit).await?;
            }
            Command::Retry { turn, failure_id } => {
                let updated = sqlx::query(
                    "UPDATE root_turns SET error=NULL,failure_id=NULL,finished=0,retried=1
                     WHERE id=? AND failure_id=? AND kind!='dispatch'",
                )
                .bind(turn)
                .bind(failure_id.to_string())
                .execute(&mut *tx)
                .await?;
                if updated.rows_affected() != 1 {
                    return Err(Error("stale-revision"));
                }
            }
            Command::Preference { automatic } => {
                sqlx::query("UPDATE root_preferences SET automatic=?")
                    .bind(automatic)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        sqlx::query("INSERT INTO root_operations VALUES(?,?)")
            .bind(id)
            .bind(digest)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    snapshot(pool, None).await
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, sqlx::Type, Serialize)]
#[sqlx(type_name = "TEXT", rename_all = "lowercase")]
#[serde(rename_all = "lowercase")]
enum Kind {
    Chat,
    Dispatch,
    Review,
    Clarification,
}

#[derive(sqlx::FromRow, Clone)]
struct Turn {
    id: i64,
    kind: Kind,
    subject: Option<String>,
    body: String,
    zone: String,
    fallback: Option<String>,
}

enum Audience {
    Owner,
    Root,
}

async fn history(
    db: &mut SqliteConnection,
    audience: Audience,
    through: i64,
    search: &str,
    limit: i64,
) -> Result<Vec<Value>> {
    // Tool receipts travel with their turn. A conversational "done" is
    // enough for the owner, but a later provider request needs the real ID.
    let turns = sqlx::query_as::<
        _,
        (
            i64,
            Kind,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<Json<Value>>,
            Option<Json<Value>>,
        ),
    >(
        "SELECT * FROM (
            SELECT u.id, u.kind, u.body, u.reply, u.error, u.failure_id,
              CASE WHEN t.id IS NOT NULL THEN json_object('ticketKey',t.ticket_key)
                   WHEN s.id IS NOT NULL THEN json_object('scheduleId',s.id,'state',s.state)
                   WHEN u.kind='clarification' THEN json_object('clarificationId',u.subject)
              END AS receipt,
              CASE WHEN u.error IS NOT NULL THEN (
                SELECT json_object('operationId',e.id,'status',e.status,'durationMs',e.duration_ms)
                FROM root_exchanges e WHERE e.turn=u.id AND e.reason=u.error ORDER BY e.rowid DESC LIMIT 1
              ) END AS trace
            FROM root_turns u
            LEFT JOIN root_commissions c ON c.turn=u.id
            LEFT JOIN tickets t ON t.id=c.ticket_id
            LEFT JOIN root_schedules s ON s.turn=u.id
            WHERE u.id<=?1 AND u.in_chat
              AND (?4 OR (u.error IS NULL AND (u.finished OR u.id=?1)))
              AND (instr(lower(u.body),lower(?2)) OR instr(lower(u.reply),lower(?2))
                   OR instr(lower(t.ticket_key),lower(?2)))
            ORDER BY u.id DESC LIMIT ?3
        ) ORDER BY id",
    )
    .bind(through)
    .bind(search)
    .bind(limit)
    // Failed turns stay visible to the owner, never as instructions for
    // later actions. An explicit retry reopens that same turn.
    .bind(matches!(audience, Audience::Owner))
    .fetch_all(db)
    .await?;
    let mut messages = vec![];
    for (turn, kind, body, reply, error, failure_id, receipt, trace) in turns {
        if kind == Kind::Chat {
            messages.push(json!({"turn":turn,"role":"user","body":body}));
        }
        let (role, content) = match (reply, error) {
            (Some(reply), _) => ("assistant", reply),
            (_, Some(code)) => ("error", code),
            _ => ("pending", String::new()),
        };
        let mut message = json!({"turn":turn,"role":role,"body":content,"failureId":failure_id,"receipt":receipt,"trace":trace});
        if role == "error" && matches!(kind, Kind::Review | Kind::Clarification) {
            message["retryFor"] = json!({"kind":kind,"ticketKey":body});
        }
        messages.push(message);
    }
    Ok(messages)
}

pub(crate) fn parse_schedule(
    raw: &str,
    team_id: Option<&str>,
    now: i64,
) -> Result<(Details, Option<i64>)> {
    let details: Details = serde_json::from_str(raw).map_err(|_| Error("invalid-timing"))?;
    // The displayed recipient and the dispatch target must agree. A saved
    // quote stays valid only while it belongs to the saved instructions.
    if details.manager_id.as_deref() != team_id
        || details.team.is_some() != team_id.is_some()
        || team_id.is_some_and(|id| !crate::organization::valid_id(id, "agent-"))
    {
        return Err(Error("invalid-input"));
    }
    if let Some(team) = &details.team {
        checked(team)?;
    }
    validate_quiet(
        &details.instructions,
        &details.instructions,
        details.quiet_when.as_deref(),
    )?;
    let next = details.next(now)?;
    Ok((details, next))
}

async fn schedules(db: &mut SqliteConnection) -> Result<(Vec<Value>, Vec<String>)> {
    #[derive(sqlx::FromRow)]
    struct Schedule {
        id: String,
        turn: i64,
        details: String,
        team_id: Option<String>,
        state: String,
        version: i64,
        due: Option<i64>,
        run_count: i64,
    }
    let rows = sqlx::query_as::<_, Schedule>(
        "SELECT id,turn,details,team_id,state,version,due,
            (SELECT count(*) FROM root_runs WHERE schedule=s.id) AS run_count FROM root_schedules s
         WHERE state!='cancelled' OR EXISTS(SELECT 1 FROM root_runs WHERE schedule=s.id)
         ORDER BY turn DESC",
    )
    .fetch_all(db)
    .await?;
    let mut valid = Vec::new();
    let mut invalid = Vec::new();
    let now = db::now();
    for row in rows {
        let Ok((details, preview)) = parse_schedule(&row.details, row.team_id.as_deref(), now)
        else {
            invalid.push(row.id);
            continue;
        };
        let next = if row.state == "pending" {
            preview
        } else {
            row.due
        };
        valid.push(json!({
            "id":row.id, "turn":row.turn, "details":details, "state":row.state,
            "version":row.version, "due":next, "runCount":row.run_count
        }));
    }
    Ok((valid, invalid))
}

const PAGE: i64 = 64;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HistoryPage {
    pub before: Option<i64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunPage {
    schedule: Uuid,
    before: Option<i64>,
}

pub async fn earlier_runs(pool: &SqlitePool, page: RunPage) -> Result<Value> {
    let runs = run_history(&mut *pool.acquire().await?, PAGE, Some(page)).await?;
    Ok(json!({"runs":runs}))
}

async fn run_history(
    db: &mut SqliteConnection,
    limit: i64,
    page: Option<RunPage>,
) -> Result<Vec<Json<Value>>> {
    Ok(sqlx::query_scalar::<_, Json<Value>>(
        "SELECT json_object('schedule',r.schedule,'due',r.due,'outcome',r.outcome,
            'reason',r.reason,'ticketKey',t.ticket_key)
         FROM root_runs r LEFT JOIN root_commissions c ON c.turn=r.turn
         LEFT JOIN tickets t ON t.id=c.ticket_id
         WHERE (?1 IS NULL OR r.schedule=?1) AND r.due<?2 ORDER BY r.due DESC,r.schedule LIMIT ?3",
    )
    .bind(page.as_ref().map(|p| p.schedule.to_string()))
    .bind(page.and_then(|p| p.before).unwrap_or(i64::MAX))
    .bind(limit)
    .fetch_all(db)
    .await?)
}

pub async fn snapshot(pool: &SqlitePool, before: Option<i64>) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let (automatic, installation): (bool, String) = sqlx::query_as(
        "SELECT automatic,installation_id FROM root_preferences CROSS JOIN hive_runtime",
    )
    .fetch_one(&mut *tx)
    .await?;
    let through = before.map_or(i64::MAX, |id| id.saturating_sub(1));
    let messages = history(&mut tx, Audience::Owner, through, "", PAGE).await?;
    let first = messages
        .first()
        .and_then(|m| m["turn"].as_i64())
        .unwrap_or(0);
    let has_earlier: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM root_turns WHERE id<? AND in_chat)")
            .bind(first)
            .fetch_one(&mut *tx)
            .await?;
    // A first review or clarification can finish after newer chat turns
    // have filled the live page. Let the owner refresh its original place
    // without publishing a message for work that may settle quietly.
    let pending_actions = sqlx::query_scalar::<_, i64>(
        "SELECT id FROM root_turns WHERE id BETWEEN ? AND ?
         AND NOT finished AND kind!='dispatch' AND NOT in_chat",
    )
    .bind(first)
    .bind(through)
    .fetch_all(&mut *tx)
    .await?;
    let (schedules, invalid) = schedules(&mut tx).await?;
    // Read recipients in the same snapshot as the schedules. Another tab
    // can create a team and schedule work before this tab sees that team.
    let schedule_teams = sqlx::query_scalar::<_, Json<Value>>(
        "SELECT json_object('ownerAgentId',owner_agent_id,'teamName',team_name,'prefix',prefix)
         FROM boards WHERE owner_agent_id<>(SELECT root_agent_id FROM companies)
         ORDER BY created_at,id",
    )
    .fetch_all(&mut *tx)
    .await?;
    let tickets = sqlx::query_scalar::<_, Json<Value>>(
        "SELECT json_object('turn',c.turn,'key',t.ticket_key,'title',t.brief->>'$.title',
            'status',t.status,'assignee',a.name,'reviewer',coalesce(r.name,CASE WHEN x.actor=co.owner_id THEN 'You' END),
            'outcome',c.outcome,'reason',c.reason,'progress',json(p.data),'schedule',s.schedule,
            'revision',v.id,'reviewAttemptId',x.attempt_id,
            'deliveryTurn',CASE WHEN c.outcome IN ('approval','approved','summary') THEN
                (SELECT max(u.id) FROM root_turns u JOIN revisions rev ON rev.id=u.subject
                 WHERE rev.ticket_id=t.id AND u.reply IS NOT NULL) END)
         FROM root_commissions c JOIN tickets t ON c.ticket_id=t.id
         JOIN companies co ON co.id=t.company_id JOIN agents a ON a.id=t.assignee_id
         LEFT JOIN ticket_actions x ON x.ticket_id=t.id AND x.kind='review'
         LEFT JOIN agents r ON r.id=x.actor LEFT JOIN revisions v ON v.id=x.id
         LEFT JOIN work_progress p ON p.ticket_id=t.id LEFT JOIN root_runs s ON s.turn=c.turn
         WHERE c.ticket_id IN (
            SELECT rc.ticket_id FROM root_turns u JOIN root_commissions rc ON rc.turn=u.id
                WHERE u.id BETWEEN ?1 AND ?2 AND u.kind='chat'
            UNION SELECT rev.ticket_id FROM root_turns u JOIN revisions rev ON rev.id=u.subject
                WHERE u.id BETWEEN ?1 AND ?2 AND u.kind='review' AND u.reply IS NOT NULL
            UNION SELECT rc.ticket_id FROM root_commissions rc WHERE ?3 AND rc.turn IN (
                SELECT turn FROM root_runs ORDER BY due DESC,schedule LIMIT ?4
            )
            UNION SELECT rc.ticket_id FROM root_commissions rc JOIN tickets pending ON pending.id=rc.ticket_id
                WHERE ?3 AND pending.status<>'done'
         )
         ORDER BY c.turn DESC",
    )
    .bind(first)
    .bind(through)
    .bind(before.is_none())
    .bind(PAGE)
    .fetch_all(&mut *tx)
    .await?;
    let runs = run_history(&mut tx, PAGE, None).await?;
    tx.commit().await?;
    Ok(
        json!({"installationId":installation,"hasEarlier":has_earlier,"invalidSchedules":invalid,"runs":runs,
            "messages":messages,"pendingActions":pending_actions,"automatic":automatic,
            "schedules":schedules,"scheduleTeams":schedule_teams,"tickets":tickets}),
    )
}

pub async fn start(state: AppState) -> crate::RuntimeResult {
    if state.portable.is_none() {
        return Ok(());
    }
    scheduling::tick(&state.pool, true).await.map_err(|e| e.0)?;
    let pool = state.pool.clone();
    tokio::spawn(async move {
        loop {
            if let Err(error) = scheduling::tick(&pool, false).await {
                tracing::warn!(target:"hive",event="root.timer",reason=error.0);
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });
    tokio::spawn(async move {
        loop {
            if let Err(error) = advance(&state).await {
                tracing::warn!(target:"hive",event="root.turn",reason=error.0);
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    });
    Ok(())
}

async fn advance(state: &AppState) -> Result<()> {
    queue_reviews(&state.pool).await?;
    let Some(turn) = sqlx::query_as::<_, Turn>(
        "SELECT * FROM root_turns WHERE NOT finished AND NOT (SELECT paused FROM hive_runtime)
          AND (subject IS NULL OR EXISTS(SELECT 1 FROM hosted_root_actions a WHERE a.id=root_turns.subject AND a.available))
         ORDER BY id LIMIT 1",
    )
    .fetch_optional(&state.pool)
    .await?
    else {
        return Ok(());
    };
    // If the process stopped after committing a tool call, display its
    // receipt without asking a second provider request to repeat the action.
    let response = match &turn.fallback {
        Some(receipt) => Ok(receipt.clone()),
        None => model::respond(state, &turn).await,
    };
    let (reply, error) = match response {
        Ok(reply) if matches!(turn.kind, Kind::Chat | Kind::Clarification) => (Some(reply), None),
        Ok(_) => (None, Some("action-required")),
        Err(error) => (None, Some(error.0)),
    };
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "UPDATE root_turns SET finished=1,reply=coalesce(?,fallback),
         error=CASE WHEN fallback IS NULL THEN ? END,
         failure_id=CASE WHEN fallback IS NULL THEN ? END WHERE id=? AND NOT finished
         AND (subject IS NULL OR EXISTS(SELECT 1 FROM hosted_root_actions a WHERE a.id=root_turns.subject AND a.available))",
    )
    .bind(reply)
    .bind(error)
    .bind(error.map(|_| Uuid::new_v4().to_string()))
    .bind(turn.id)
    .execute(&mut *tx)
    .await?;
    if turn.kind == Kind::Dispatch {
        sqlx::query(
            "UPDATE root_runs SET outcome='failed',reason=? WHERE turn=? AND outcome='queued'",
        )
        .bind(error)
        .bind(turn.id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

// Build internal events from the exact queued action. No synthetic chat
// message is sent to the owner, and review input cannot select another ticket.
async fn queue_reviews(pool: &SqlitePool) -> Result<()> {
    let pending = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM hosted_root_actions a
          WHERE a.available AND NOT EXISTS(SELECT 1 FROM root_turns u WHERE u.subject=a.id))",
    )
    .fetch_one(pool)
    .await?;
    if !pending {
        return Ok(());
    }
    sqlx::query(
        "INSERT INTO root_turns(kind,subject,body,zone,created)
        SELECT a.kind,a.id,t.ticket_key,'UTC',unixepoch()
        FROM hosted_root_actions a JOIN tickets t ON t.id=a.ticket_id
        WHERE a.available AND NOT EXISTS(SELECT 1 FROM root_turns WHERE subject=a.id)
        ORDER BY a.ready_ms,t.number",
    )
    .execute(pool)
    .await?;
    Ok(())
}

// The queued subject pins the action and revision. Answers and external-call
// warnings remain live, including when the owner retries a failed review.
async fn action_context(db: &mut SqliteConnection, subject: &str) -> Result<String> {
    sqlx::query_scalar("SELECT json_object('ticketKey',t.ticket_key,'ownerInstructions',c.instructions,
          'unconfirmedExternalCall',json(CASE WHEN EXISTS(
              SELECT 1 FROM unconfirmed_ticket_calls WHERE ticket_key=t.ticket_key)
              THEN 'true' ELSE 'false' END),
          'brief',json(t.brief),'delivery',c.delivery,'quietWhen',c.quiet_when,'revisionId',v.id,'result',v.result,'evidence',json(v.evidence),
          'attachments',json((SELECT json_group_array(json_object(
                            'id',f.id,'name',f.name,'size',f.size,'digest',f.digest) ORDER BY ids.key)
                         FROM ticket_activity e JOIN json_each(e.detail,'$.attachmentIds') ids
                         JOIN ticket_attachments f ON f.id=ids.value AND f.ticket_key=t.ticket_key
                         WHERE e.ticket_id=v.ticket_id AND e.detail->>'$.kind'='ticket-submitted'
                           AND e.detail->>'$.revisionId'=v.id)),
          'approvals', (SELECT json_group_array(json(d.decision)) FROM root_approvals d WHERE d.revision_id=v.id),
          'corrections',(SELECT json_group_array(json(d.decision) ORDER BY prev.number)
                         FROM review_decisions d JOIN revisions prev ON prev.id=d.revision_id
                         WHERE prev.ticket_id=t.id AND d.decision->>'$.feedback' IS NOT NULL),
          'answers',(SELECT json_group_array(json_object('question',p.question,'answer',p.resolution->>'$.decision')
                        ORDER BY p.updated_ms,p.id)
                     FROM clarifications p WHERE p.ticket_id=t.id AND p.resolution IS NOT NULL),
          'approvedAnswers',(SELECT json_group_array(json_object('questionTicketKey',p.question_key,
                        'question',p.prompt,'answer',d.detail->>'$.answer')
                        ORDER BY d.detail->>'$.deliveredAt',p.tie_order)
                     FROM assistance p JOIN deliveries d ON d.request_id=p.id WHERE p.origin=t.id),
          'question',q.question,'clarificationId',q.id)
        FROM hosted_root_actions a
        JOIN root_commissions c ON c.ticket_id=a.ticket_id JOIN tickets t ON t.id=a.ticket_id
        LEFT JOIN revisions v ON v.id=a.id LEFT JOIN clarifications q ON q.id=a.id
        WHERE a.id=? AND a.available")
      .bind(subject).fetch_optional(db).await?.ok_or(Error("stale-revision"))
}

async fn manager(
    db: &mut SqliteConnection,
    team: &str,
    manager_id: Option<&str>,
) -> Result<String> {
    let matches = sqlx::query_scalar::<_, String>(
        "SELECT owner_agent_id FROM boards WHERE team_name=?1 COLLATE NOCASE
         AND (?2 IS NULL OR owner_agent_id=?2)
         AND owner_agent_id<>(SELECT root_agent_id FROM companies)",
    )
    .bind(checked(team)?)
    .bind(manager_id)
    .fetch_all(db)
    .await?;
    match matches.as_slice() {
        [agent] => Ok(agent.clone()),
        _ => Err(Error("unknown-or-ambiguous-team")),
    }
}

pub fn preview(details: &Details) -> Result<Value> {
    let mut dates = vec![];
    let mut after = db::now();
    for _ in 0..3 {
        let Some(next) = details.next(after)? else {
            break;
        };
        dates.push(next);
        after = next;
    }
    Ok(json!({"dates":dates}))
}
