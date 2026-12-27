use super::*;
use calendar::{Delivery, Details};

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Change {
    Confirm,
    Pause,
    Resume,
    Edit,
    Cancel,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    pub id: Uuid,
    pub version: i64,
    pub action: Change,
    pub details: Option<Details>,
    pub delivery: Option<Delivery>,
}

// Match the editor's trimming before comparing a model-written brief
// with an owner's edit. JavaScript trim also removes the byte-order mark.
fn normalize_brief(details: &mut Details) {
    let trim = |ch: char| ch.is_whitespace() || ch == '\u{feff}';
    details.title = details.title.trim_matches(trim).to_owned();
    details.instructions = details.instructions.trim_matches(trim).to_owned();
}

async fn resolve_target(db: &mut SqliteConnection, d: &mut Details) -> Result<()> {
    match (&d.team, d.manager_id.as_deref()) {
        (Some(team), id) => d.manager_id = Some(manager(db, team, id).await?),
        (None, Some(_)) => return Err(Error("unknown-or-ambiguous-team")),
        (None, None) => {}
    }
    Ok(())
}

pub(super) async fn create(
    db: &mut SqliteConnection,
    turn: &Turn,
    mut args: Value,
) -> Result<Value> {
    let now = db::now();
    if let Some((id, state)) =
        sqlx::query_as::<_, (String, String)>("SELECT id,state FROM root_schedules WHERE turn=?")
            .bind(turn.id)
            .fetch_optional(&mut *db)
            .await?
    {
        return Ok(json!({"id":id,"state":state,"alreadyExists":true}));
    }
    let source = args
        .as_object_mut()
        .and_then(|o| o.remove("sourceTicketKey"));
    let mut details = Details::from_tool(args, &turn.zone, now)?;
    normalize_brief(&mut details);
    resolve_target(db, &mut details).await?;
    if let Some(key) = source {
        // Reuse the selection recorded when this ticket was commissioned.
        // Later edits and handoffs cannot broaden the original permission.
        if !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM root_commissions c JOIN tickets t ON t.id=c.ticket_id
                JOIN ticket_messages m ON m.ticket_id=c.ticket_id AND m.position=1
                JOIN root_handoffs h ON h.ticket_id=c.ticket_id AND h.depth=1
             WHERE t.ticket_key=?1 AND c.turn<?2 AND c.quiet_when=?3 AND m.body=?4
               AND t.brief->>'$.title'=?5 AND c.delivery=?7
               AND CASE WHEN c.fixed_team THEN h.agent=?6 ELSE ?6 IS NULL END)",
        )
        .bind(key.as_str().ok_or(QUIET_REQUIRED)?)
        .bind(turn.id)
        .bind(&details.quiet_when)
        .bind(&details.instructions)
        .bind(&details.title)
        .bind(&details.manager_id)
        .bind(details.delivery.label())
        .fetch_one(&mut *db)
        .await?
        {
            return Err(QUIET_REQUIRED);
        }
    } else {
        validate_quiet(
            &turn.body,
            &details.instructions,
            details.quiet_when.as_deref(),
        )?;
    }
    let next = details.next(now)?.ok_or(Error("past-occurrence"))?;
    let automatic: bool = sqlx::query_scalar("SELECT automatic FROM root_preferences")
        .fetch_one(&mut *db)
        .await?;
    let state = if automatic { "active" } else { "pending" };
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO root_schedules(id,turn,details,team_id,state,due) VALUES(?,?,?,?,?,?)",
    )
    .bind(&id)
    .bind(turn.id)
    .bind(Json(&details))
    .bind(&details.manager_id)
    .bind(state)
    .bind(automatic.then_some(next))
    .execute(db)
    .await?;
    Ok(json!({"id":id,"state":state,"next":next,"details":details}))
}

pub(super) async fn change(db: &mut SqliteConnection, edit: Edit) -> Result<Value> {
    let id = edit.id.to_string();
    let (state, raw, team): (String, String, Option<String>) =
        sqlx::query_as("SELECT state,details,team_id FROM root_schedules WHERE id=? AND version=?")
            .bind(&id)
            .bind(edit.version)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(Error("stale-revision"))?;
    let now = db::now();
    let (mut details, _) = parse_schedule(&raw, team.as_deref(), now)?;
    let updated = match (&edit.action, state.as_str()) {
        (Change::Confirm, "pending") => {
            if let Some(delivery) = edit.delivery {
                details.delivery = delivery
            }
            "active"
        }
        (Change::Pause, "active" | "queued") => "paused",
        (Change::Resume, "paused") => "active",
        (Change::Cancel, "pending") => "cancelled",
        (Change::Edit, "pending" | "active" | "queued" | "paused") => {
            let mut changes = edit.details.ok_or(Error("invalid-input"))?;
            // Preview and save use the same immutable occurrence anchor.
            changes.anchor = details.anchor;
            normalize_brief(&mut changes);
            // Never accept a separately supplied quote. An owner-authored
            // replacement is interpreted at dispatch from its own text.
            changes.quiet_when = details
                .quiet_when
                .filter(|_| changes.instructions == details.instructions);
            if changes.team != details.team || changes.manager_id != details.manager_id {
                resolve_target(db, &mut changes).await?;
            }
            details = changes;
            if state == "queued" {
                "active"
            } else {
                state.as_str()
            }
        }
        _ => return Err(Error("stale-revision")),
    };
    let next = if matches!(edit.action, Change::Cancel | Change::Pause) {
        None
    } else {
        Some(details.next(now)?.ok_or(Error("past-occurrence"))?)
    };
    let due = next.filter(|_| updated == "active");
    sqlx::query(
        "UPDATE root_schedules SET state=?1,details=?2,team_id=?3,version=version+1,due=?4,
            owner_edited=owner_edited OR (details->>'$.instructions')<>(?2->>'$.instructions')
         WHERE id=?5",
    )
    .bind(updated)
    .bind(Json(&details))
    .bind(&details.manager_id)
    .bind(due)
    .bind(&id)
    .execute(&mut *db)
    .await?;
    // Save the new state before retiring the old dispatch. A provider
    // response arriving after this transaction cannot authorize that turn.
    match edit.action {
        Change::Pause => skip_queued(db, Some(&id), "Schedule paused").await?,
        Change::Edit => skip_queued(db, Some(&id), "Schedule edited").await?,
        _ => {}
    }
    Ok(json!({"id":id,"state":updated,"due":due}))
}

// A recorded occurrence has no external effect until ticket_assign commits.
// Interruptions before that point skip the occurrence, never replay it.
async fn skip_queued(
    db: &mut SqliteConnection,
    schedule: Option<&str>,
    reason: &str,
) -> Result<()> {
    sqlx::query(
        "UPDATE root_turns SET finished=1 WHERE id IN (
             SELECT turn FROM root_runs WHERE outcome='queued' AND (?1 IS NULL OR schedule=?1))",
    )
    .bind(schedule)
    .execute(&mut *db)
    .await?;
    sqlx::query(
        "UPDATE root_runs SET outcome='skipped',reason=?2
         WHERE outcome='queued' AND (?1 IS NULL OR schedule=?1)",
    )
    .bind(schedule)
    .bind(reason)
    .execute(db)
    .await?;
    Ok(())
}

// The timer only records work. It never waits on the provider and never
// inserts a user message. Its transaction advances the clock exactly once.
pub(super) async fn tick(pool: &SqlitePool, startup: bool) -> Result<()> {
    if !startup
        && !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM root_schedules WHERE state='active' AND due<=?)",
        )
        .bind(db::now())
        .fetch_one(pool)
        .await?
    {
        return Ok(());
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let paused: bool = sqlx::query_scalar("SELECT paused FROM hive_runtime")
        .fetch_one(&mut *tx)
        .await?;
    if startup {
        skip_queued(&mut tx, None, "Missed occurrence").await?;
    }
    let rows = sqlx::query_as::<_, (String, i64, String, Option<String>, bool, bool)>(
        "SELECT id,due,details,team_id,owner_edited,
             EXISTS(SELECT 1 FROM root_runs r WHERE r.schedule=s.id AND r.due=s.due)
         FROM root_schedules s WHERE state='active' AND due<=? ORDER BY due,id",
    )
    .bind(db::now())
    .fetch_all(&mut *tx)
    .await?;
    for (id, due, raw, team, owner_edited, recorded) in rows {
        // Waiting for the writer or processing earlier rows may consume
        // the grace period. Admit each occurrence using the current clock.
        let now = db::now();
        let Ok((details, next)) = parse_schedule(&raw, team.as_deref(), now) else {
            if !recorded {
                sqlx::query("INSERT INTO root_runs(schedule,due,outcome,reason) VALUES(?,?,'failed','Invalid schedule. Check the saved task and timing.')")
                    .bind(&id).bind(due).execute(&mut *tx).await?;
            }
            sqlx::query(
                "UPDATE root_schedules SET due=NULL,state='paused',version=version+1 WHERE id=?",
            )
            .bind(id)
            .execute(&mut *tx)
            .await?;
            continue;
        };
        let busy: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM root_runs WHERE schedule=?
             AND outcome IN ('queued','working','approval'))",
        )
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
        let reason = if startup || paused || now - due > 2 {
            Some("Missed occurrence")
        } else if busy {
            Some("Previous ticket still open")
        } else {
            None
        };
        // Advancing a clock or queuing a one-time task must not invalidate
        // a Pause or Edit that the owner has already sent.
        let state = match next {
            Some(_) => "active",
            None if !recorded && reason.is_none() => "queued",
            None => "finished",
        };
        sqlx::query(
            "UPDATE root_schedules SET due=?1,state=?2,version=version+(?2='finished') WHERE id=?3",
        )
        .bind(next)
        .bind(state)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
        // A closing run may have recorded this overlap already. A clock
        // correction can also put a time from history back on the schedule.
        if recorded {
            continue;
        }
        let turn = if reason.is_none() {
            let brief = json!({"ownerEdited":owner_edited,"instructions":details.instructions,"title":details.title,"team":details.team,"managerId":team,"delivery":details.delivery,"quietWhen":details.quiet_when});
            Some(sqlx::query_scalar::<_,i64>(
                "INSERT INTO root_turns(kind,body,zone,created) VALUES('dispatch',?,?,?) RETURNING id",
            )
            .bind(brief.to_string())
            .bind(details.zone)
            .bind(now)
            .fetch_one(&mut *tx)
            .await?)
        } else {
            None
        };
        sqlx::query("INSERT INTO root_runs(schedule,due,turn,outcome,reason) VALUES(?,?,?,?,?)")
            .bind(&id)
            .bind(due)
            .bind(turn)
            .bind(if turn.is_some() { "queued" } else { "skipped" })
            .bind(reason)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}
