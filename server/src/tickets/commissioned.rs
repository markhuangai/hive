//! A hosted turn gets a Root agent identity, never the owner's identity.
//! The ticket mutation and the corresponding chat/run receipt share one writer.
use super::*;
use board::NewTicket;
use projection::Row;
use sqlx::types::Json;

pub(crate) enum Action<'a> {
    Assign {
        manager: &'a str,
        fixed_team: bool,
        title: &'a str,
        instructions: &'a str,
        original: &'a str,
        quiet_when: Option<&'a str>,
        delivery: &'a str,
    },
    Review {
        revision: &'a str,
        decision: &'a str,
        reason: &'a str,
    },
    Answer {
        clarification: &'a str,
        answer: &'a str,
    },
    Read {
        key: &'a str,
    },
}

pub(crate) async fn run(
    db: &mut SqliteConnection,
    op: &Operation,
    turn: i64,
    action: Action<'_>,
) -> Result<Value> {
    let owner_id: String = sqlx::query_scalar("SELECT owner_id FROM companies")
        .fetch_one(&mut *db)
        .await?;
    let snapshot = organization::read_from(db, &owner_id)
        .await
        .map_err(|_| Error::Corrupt)?
        .ok_or(Error::Corrupt)?;
    let org = &snapshot.organization;
    let root = org.root_agent_id.0.clone();
    let principal = Principal::Agent {
        owner_id,
        agent_id: root.clone(),
    };
    let mut f = TicketFields::default();
    let mut ctx = Context {
        scope: None,
        reserved_action: None,
        db,
        org,
        principal: &principal,
        op,
        f: &mut f,
    };
    let ms = now_ms();
    match action {
        Action::Assign {
            manager,
            fixed_team,
            title,
            instructions,
            original,
            quiet_when,
            delivery,
        } => {
            if let Some(key) = sqlx::query_scalar::<_, String>(
                "SELECT t.ticket_key FROM root_commissions c
                 JOIN tickets t ON t.id=c.ticket_id WHERE c.turn=?",
            )
            .bind(turn)
            .fetch_optional(&mut *ctx.db)
            .await?
            {
                return Ok(json!({"ticketKey":key,"alreadyAssigned":true}));
            }
            if manager == root || ctx.agent(manager)?.kind != AgentKind::Manager {
                return Err(Error::Invalid("invalid-manager"));
            }
            let body = text(instructions, "missing-outcome")?;
            let brief = json!({"title":text(title,"missing-title")?,"outcome":body});
            let board::Opened { id, key, .. } = ctx
                .open(
                    NewTicket {
                        assignee: manager,
                        requester: &root,
                        body: &body,
                        brief: Some(brief),
                        parent: None,
                        question: None,
                    },
                    ms,
                )
                .await?;
            sqlx::query("INSERT INTO root_commissions(ticket_id,turn,fixed_team,instructions,quiet_when,delivery) VALUES(?,?,?,?,?,?)")
                .bind(&id).bind(turn).bind(fixed_team).bind(original).bind(quiet_when).bind(delivery).execute(&mut *ctx.db).await?;
            sqlx::query("INSERT INTO root_handoffs VALUES(?,0,?),(?,1,?)")
                .bind(&id)
                .bind(&root)
                .bind(&id)
                .bind(manager)
                .execute(&mut *ctx.db)
                .await?;
            sqlx::query("UPDATE root_runs SET outcome='working' WHERE turn=?")
                .bind(turn)
                .execute(&mut *ctx.db)
                .await?;
            Ok(json!({"ticketKey":key,"managerId":manager}))
        }
        Action::Read { key } => {
            let row = ctx.find(key).await?;
            let mut detail = ctx.detail(&row).await?;
            if row.kind == "question" {
                // Root may be the private reviewer. The owner-facing chat
                // receives the public status, never drafts, evidence or feedback.
                detail = json!({"ticket":detail["ticket"],"publicReview":detail["publicReview"]});
            } else if let Some((commission, progress)) = sqlx::query_as::<
                _,
                (Json<Value>, Option<Json<Value>>),
            >(
                // A later schedule edit must not change the terms of this run.
                // Only the private Root tool gets these and the team's checkpoint.
                "SELECT json_object('managerId',h.agent,'team',b.team_name,
                    'teamSelection',CASE WHEN c.fixed_team THEN 'fixed' ELSE 'per-run' END,
                    'delivery',c.delivery,'quietWhen',c.quiet_when,'outcome',c.outcome,'reason',c.reason),
                    p.data
                 FROM root_commissions c
                 JOIN root_handoffs h ON h.ticket_id=c.ticket_id AND h.depth=1
                 JOIN boards b ON b.owner_agent_id=h.agent
                 LEFT JOIN work_progress p ON p.ticket_id=c.ticket_id
                 WHERE c.ticket_id=?",
            )
            .bind(&row.id)
            .fetch_optional(&mut *ctx.db)
            .await?
            {
                detail["commission"] = commission.0;
                if let Some(progress) = progress {
                    detail["progress"] = progress.0;
                }
            }
            let warning: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM unconfirmed_ticket_calls WHERE ticket_key=?)",
            )
            .bind(&row.ticket_key)
            .fetch_one(&mut *ctx.db)
            .await?;
            detail["unconfirmedExternalCall"] = json!(warning);
            Ok(detail)
        }
        Action::Review {
            revision,
            decision,
            reason,
        } => {
            let (key, n, delivery): (String, i64, String) = sqlx::query_as(
                "SELECT t.ticket_key,r.number,c.delivery FROM revisions r
                 JOIN tickets t ON t.id=r.ticket_id JOIN root_commissions c ON c.ticket_id=t.id
                 WHERE r.id=?",
            )
            .bind(revision)
            .fetch_optional(&mut *ctx.db)
            .await?
            .ok_or(Error::Missing)?;
            ctx.reserved_action = Some(revision);
            let start = ReviewStart {
                operation_id: Uuid::new_v4(),
                ticket_key: key.clone(),
                expected_revision_id: revision.to_owned(),
                expected_revision_number: n,
            };
            let (_, claim) = ctx.review_start(&start, ms).await?;
            let outcome = match decision {
                "changes" => "working",
                "dismiss" => "dismissed",
                "deliver" if delivery == "Approval request" => "approval",
                "deliver" => "summary",
                _ => return Err(Error::Invalid("invalid-decision")),
            };
            let reason = text(reason, "reason-required")?;
            sqlx::query("UPDATE root_commissions SET outcome=?,reason=? WHERE ticket_id=(SELECT ticket_id FROM revisions WHERE id=?)")
                .bind(outcome).bind(&reason).bind(revision).execute(&mut *ctx.db).await?;
            let decide = serde_json::from_value(json!({
                "operationId":Uuid::new_v4(),
                "ticketKey":key,
                "expectedRevisionId":revision,
                "expectedRevisionNumber":n,
                "expectedReviewAttemptId":claim["executionAttemptId"],
                "decision":if decision=="changes" {"request-changes"} else {"approve"},
                "feedback":reason
            }))
            .map_err(|_| Error::Corrupt)?;
            ctx.review_decide(&decide, ms).await?;
            let reply = match outcome {
                "summary" => Some(format!("{key} · {reason}")),
                "approval" => Some(format!("{key} needs your approval. {reason}")),
                _ => None,
            };
            sqlx::query("UPDATE root_turns SET finished=1,reply=? WHERE id=?")
                .bind(reply)
                .bind(turn)
                .execute(&mut *ctx.db)
                .await?;
            Ok(json!({"ticketKey":key,"outcome":outcome}))
        }
        Action::Answer {
            clarification,
            answer,
        } => {
            let key: String = sqlx::query_scalar(
                "SELECT t.ticket_key FROM tickets t JOIN clarifications c ON c.ticket_id=t.id
                 WHERE c.id=? AND c.resolution IS NULL",
            )
            .bind(clarification)
            .fetch_optional(&mut *ctx.db)
            .await?
            .ok_or(Error::Missing)?;
            ctx.reserved_action = Some(clarification);
            let (_, claim) = ctx
                .clarification_claim(
                    &ClarificationClaim {
                        operation_id: Uuid::new_v4(),
                        ticket_key: key.clone(),
                        clarification_id: clarification.to_owned(),
                    },
                    ms,
                )
                .await?;
            let direction = serde_json::from_value(json!({
                "operationId":Uuid::new_v4(),
                "ticketKey":key,
                "clarificationId":clarification,
                "expectedAttemptId":claim["executionAttemptId"],
                "action":"resolve",
                "decision":answer
            }))
            .map_err(|_| Error::Corrupt)?;
            ctx.direction(&direction, ms).await?;
            Ok(json!({"answered":key}))
        }
    }
}

impl Context<'_> {
    pub(super) async fn first_reviewer(&mut self, row: &Row) -> Result<String> {
        let previous: Option<String> = sqlx::query_scalar(
            "SELECT agent FROM root_handoffs WHERE ticket_id=? ORDER BY depth DESC LIMIT 1 OFFSET 1",
        )
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?;
        previous.map_or_else(|| self.manager(&row.assignee_id), Ok)
    }
    pub(super) async fn current_reviewer(&mut self, row: &Row) -> Result<String> {
        let active: Option<String> = sqlx::query_scalar(
            "SELECT a.actor FROM ticket_actions a JOIN root_commissions c ON c.ticket_id=a.ticket_id
             WHERE a.ticket_id=? AND a.kind='review'",
        )
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?;
        if let Some(actor) = active {
            if self.root() && self.op.transport != "hosted-root" {
                return Err(Error::Denied("hosted-review-required"));
            }
            return Ok(actor);
        }
        self.manager(&row.assignee_id)
    }

    // Intermediate approvals keep the same immutable submission. Only its last
    // decision goes in review_decisions, preserving the ordinary Question contract.
    pub(super) async fn advance_review(
        &mut self,
        row: &Row,
        revision: &str,
        decision: &Value,
        event: &mut Value,
        ms: i64,
    ) -> Result<bool> {
        let Some((turn, outcome, reason)) =
            sqlx::query_as::<_, (i64, Option<String>, Option<String>)>(
                "SELECT turn,outcome,reason FROM root_commissions WHERE ticket_id=?",
            )
            .bind(&row.id)
            .fetch_optional(&mut *self.db)
            .await?
        else {
            return Ok(false);
        };
        let actor = self.actor().to_string();
        let approve = decision["outcome"] == "approved";
        let depth = if self.owner() {
            -1
        } else {
            sqlx::query_scalar::<_, i64>(
                "SELECT depth FROM root_handoffs WHERE ticket_id=? AND agent=?",
            )
            .bind(&row.id)
            .bind(&actor)
            .fetch_one(&mut *self.db)
            .await?
        };
        let member = |n: i64| {
            sqlx::query_scalar::<_, String>(
                "SELECT agent FROM root_handoffs WHERE ticket_id=? AND depth=?",
            )
            .bind(row.id.clone())
            .bind(n)
        };
        if !approve || self.root() || self.owner() {
            let state = if !approve {
                "working"
            } else if self.owner() {
                "approved"
            } else {
                outcome.as_deref().ok_or(Error::Corrupt)?
            };
            // Each return replaces the previous instruction on the live run.
            // The individual reviews stay in the ticket history.
            let reason = decision["feedback"].as_str().or(reason.as_deref());
            sqlx::query("UPDATE root_runs SET outcome=?,reason=? WHERE turn=?")
                .bind(state)
                .bind(reason)
                .bind(turn)
                .execute(&mut *self.db)
                .await?;
            sqlx::query("UPDATE root_commissions SET outcome=?,reason=? WHERE ticket_id=?")
                .bind(state)
                .bind(reason)
                .bind(&row.id)
                .execute(&mut *self.db)
                .await?;
        }
        if !approve {
            // Return to the person who handed work up to this reviewer. Owner
            // feedback also goes to the commissioned manager through Root.
            let next = (depth + 1).max(1);
            let agent = member(next).fetch_one(&mut *self.db).await?;
            let board = self.board(self.agent(&agent)?)?.id.clone();
            sqlx::query("DELETE FROM root_handoffs WHERE ticket_id=? AND depth>?")
                .bind(&row.id)
                .bind(next)
                .execute(&mut *self.db)
                .await?;
            sqlx::query("UPDATE tickets SET assignee_id=?,board_id=? WHERE id=?")
                .bind(&agent)
                .bind(&board.0)
                .bind(&row.id)
                .execute(&mut *self.db)
                .await?;
            event["toBoardId"] = json!(board);
            self.enqueue(&row.id, &row.id.0, &agent, "assignment", row.ready_ms)
                .await?;
            return Ok(false);
        }
        let next = if depth > 0 {
            member(depth - 1).fetch_one(&mut *self.db).await?
        } else if depth == 0 && outcome.as_deref() == Some("approval") {
            self.principal.owner_id().to_owned()
        } else {
            return Ok(false);
        };
        sqlx::query("INSERT INTO root_approvals VALUES(?,?,?)")
            .bind(revision)
            .bind(&actor)
            .bind(decision.to_string())
            .execute(&mut *self.db)
            .await?;
        self.enqueue(&row.id, revision, &next, "review", ms).await?;
        event["toStatus"] = json!("in-review");
        event["nextReviewer"] = json!(self.identity(&next)?);
        self.activity(&row.id, &id("activity"), ms, event.clone())
            .await?;
        Ok(true)
    }
}
