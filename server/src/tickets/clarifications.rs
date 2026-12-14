use super::*;
use projection::Row;

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Clarify {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    expected_attempt_id: Option<String>,
    route_kind: Route,
    question: String,
    blocking: bool,
}
#[derive(Serialize, Deserialize, schemars::JsonSchema, PartialEq)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "lowercase")]
enum Route {
    Brief,
    Escalation,
}
#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClarificationClaim {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    clarification_id: String,
}
#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Direction {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    clarification_id: String,
    expected_attempt_id: String,
    action: Step,
    #[serde(default)]
    decision: String,
}
#[derive(Serialize, Deserialize, schemars::JsonSchema, PartialEq)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "kebab-case")]
enum Step {
    Resolve,
    EscalateManager,
    EscalateOwner,
    ForwardBrief,
}

#[derive(sqlx::FromRow)]
struct Clarification {
    id: String,
    requester: String,
    respondent: String,
    route: String,
    question: String,
    operation_id: String,
    created_ms: i64,
    updated_ms: i64,
    hops: String,
    owner_key: Option<String>,
    resolution: Option<String>,
}
impl Context<'_> {
    pub(super) async fn check_request(
        &mut self,
        row: &Row,
        expected: Option<&str>,
        review: bool,
    ) -> Result<()> {
        self.f.before = row.status.label();
        if self.owner() {
            return Err(Error::Forbidden);
        }
        let action: Option<(String, String, Option<String>, bool)> = sqlx::query_as(
            "SELECT actor,kind,attempt_id,paused FROM ticket_actions WHERE ticket_id=? AND
             kind IN ('assignment','review')",
        )
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?;
        let (actor, kind, attempt, paused) = action.ok_or(Error::Conflict("claim-required"))?;
        if actor != self.actor() || kind == "review" && (!review || paused) {
            return Err(Error::Forbidden);
        }
        if attempt.as_deref() != expected || attempt.is_none() && !paused {
            return Err(Error::Conflict("claim-required"));
        }
        Ok(())
    }
    async fn blocker_count(&mut self, t: &TicketId) -> Result<i64> {
        Ok(sqlx::query_scalar(
            "SELECT count(*) FROM ticket_blockers WHERE ticket_id=? AND resolved_ms IS NULL",
        )
        .bind(t)
        .fetch_one(&mut *self.db)
        .await?)
    }
    pub(super) async fn block(
        &mut self,
        row: &Row,
        subject: &str,
        kind: &str,
        ms: i64,
    ) -> Result<()> {
        self.f.before_count = self.blocker_count(&row.id).await?;
        self.f.blocker = id("blocker");
        sqlx::query(
            "INSERT INTO ticket_blockers(id,ticket_id,subject,kind,created_ms) VALUES(?,?,?,?,?)",
        )
        .bind(&self.f.blocker)
        .bind(&row.id)
        .bind(subject)
        .bind(kind)
        .bind(ms)
        .execute(&mut *self.db)
        .await?;
        sqlx::query(
            "UPDATE ticket_actions SET paused=1,slot=NULL,attempt_id=NULL,claimed_ms=NULL
             WHERE ticket_id=? AND kind IN ('assignment','review')",
        )
        .bind(&row.id)
        .execute(&mut *self.db)
        .await?;
        sqlx::query("UPDATE tickets SET status='waiting' WHERE id=?")
            .bind(&row.id)
            .execute(&mut *self.db)
            .await?;
        self.f.after_count = self.f.before_count + 1;
        Ok(())
    }
    pub(super) async fn release(&mut self, row: &Row, subject: &str, ms: i64) -> Result<String> {
        self.f.before_count = self.blocker_count(&row.id).await?;
        let blocker: Option<String> = sqlx::query_scalar(
            "UPDATE ticket_blockers SET resolved_ms=?,resolved_by=? WHERE ticket_id=? AND
             subject=? AND resolved_ms IS NULL RETURNING id",
        )
        .bind(ms)
        .bind(self.actor().to_owned())
        .bind(&row.id)
        .bind(subject)
        .fetch_optional(&mut *self.db)
        .await?;
        self.f.after_count = self.blocker_count(&row.id).await?;
        if let Some(b) = blocker {
            self.f.blocker = b;
            if self.f.after_count == 0 {
                let kind: String = sqlx::query_scalar(
                    "UPDATE ticket_actions SET paused=0 WHERE ticket_id=? AND paused=1 AND kind IN
             ('assignment','review') RETURNING kind",
                )
                .bind(&row.id)
                .fetch_one(&mut *self.db)
                .await?;
                let status = if kind == "review" {
                    "in-review"
                } else {
                    "todo"
                };
                let board = self.board(self.agent(&row.assignee_id)?)?.id.clone();
                sqlx::query("UPDATE tickets SET status=?,board_id=? WHERE id=?")
                    .bind(status)
                    .bind(board.0)
                    .bind(&row.id)
                    .execute(&mut *self.db)
                    .await?;
                return Ok(status.into());
            }
        }
        Ok(row.status.label().into())
    }
    pub(super) async fn waiting(&mut self, row: &Row) -> Result<(Value, Actor)> {
        let first: Option<(i64, String)> = sqlx::query_as(
            "SELECT b.created_ms,coalesce(c.respondent,a.actor,q.assignee_id,r.router)
             FROM ticket_blockers b LEFT JOIN clarifications c ON c.id=b.subject LEFT JOIN
             assistance r ON r.id=b.subject LEFT JOIN tickets q ON
             q.ticket_key=r.question_key LEFT JOIN ticket_actions a ON a.ticket_id=q.id
             AND a.kind IN ('review','assignment') WHERE b.ticket_id=? AND b.resolved_ms
             IS NULL ORDER BY b.created_ms,b.rowid LIMIT 1",
        )
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?;
        let (at, respondent) = if let Some(pair) = first {
            pair
        } else {
            sqlx::query_as(
                "SELECT created_ms,respondent FROM clarifications WHERE owner_key=? AND
             resolution IS NULL",
            )
            .bind(&row.ticket_key)
            .fetch_optional(&mut *self.db)
            .await?
            .ok_or(Error::Corrupt)?
        };
        let mut state = json!({"status":"waiting","resumeTo":"todo","waitingSince":utc(at)?});
        let review: Option<(String, i64)> = sqlx::query_as(
            "SELECT r.id,r.number FROM ticket_actions a JOIN revisions r ON r.id=a.id
             WHERE a.ticket_id=? AND a.paused=1",
        )
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?;
        if let Some((id, n)) = review {
            state["resumeTo"] = json!("in-review");
            state["pausedRevisionId"] = json!(id);
            state["pausedRevisionNumber"] = json!(n);
        }
        Ok((state, self.identity(&respondent)?))
    }
    async fn brief_author(&mut self, row: &Row, actor: &str) -> Result<String> {
        let from: Option<String> = sqlx::query_scalar(
            "SELECT actor FROM ticket_activity WHERE ticket_id=? AND json_extract(detail,
             '$.kind')='ticket-delegated' AND json_extract(detail,'$.recipientId')=? ORDER
             BY position DESC LIMIT 1",
        )
        .bind(&row.id)
        .bind(actor)
        .fetch_optional(&mut *self.db)
        .await?;
        let author = from.unwrap_or_else(|| row.requester_id.clone());
        if author == actor || author == self.principal.owner_id() && !self.root() {
            return Err(Error::Conflict("no-respondent"));
        }
        Ok(author)
    }
    async fn owner_thread(&mut self, row: &Row, question: &str, ms: i64) -> Result<String> {
        if !self.root() {
            return Err(Error::Denied("root-required"));
        }
        let root = &self.org.root_agent_id.0;
        let (key, _) = self
            .open(
                board::NewTicket {
                    assignee: root,
                    requester: root,
                    body: &format!("Escalation from {}: {question}", row.ticket_key),
                    brief: None,
                    parent: None,
                    question: None,
                },
                ms,
            )
            .await?;
        sqlx::query(
            "DELETE FROM ticket_actions WHERE ticket_id=(SELECT id FROM tickets WHERE
             ticket_key=?)",
        )
        .bind(&key)
        .execute(&mut *self.db)
        .await?;
        sqlx::query("UPDATE tickets SET status='waiting' WHERE ticket_key=?")
            .bind(&key)
            .execute(&mut *self.db)
            .await?;
        Ok(key)
    }
    pub(super) async fn owner_answer(&mut self, row: &Row, ms: i64) -> Result<()> {
        let clar: Option<(String, String)> = sqlx::query_as(
            "UPDATE clarifications SET respondent=?,updated_ms=? WHERE owner_key=? AND
             respondent=? AND resolution IS NULL RETURNING id,ticket_id",
        )
        .bind(&self.org.root_agent_id.0)
        .bind(ms)
        .bind(&row.ticket_key)
        .bind(self.principal.owner_id())
        .fetch_optional(&mut *self.db)
        .await?;
        if let Some((id, origin)) = clar {
            self.enqueue(
                &TicketId(origin.clone()),
                &id,
                &self.org.root_agent_id.0,
                "clarification",
                ms,
            )
            .await?;
            self.f.clarification = id;
            self.f.origin = origin;
        }
        Ok(())
    }
    pub(super) async fn clarify(&mut self, i: &Clarify, ms: i64) -> Result<(String, Value)> {
        let row = self.find(&i.ticket_key).await?;
        self.check_request(
            &row,
            i.expected_attempt_id.as_deref(),
            i.route_kind == Route::Escalation,
        )
        .await?;
        let question = text(&i.question, "question-empty")?;
        let who = self.actor().to_owned();
        let respondent = if i.route_kind == Route::Brief {
            self.brief_author(&row, &who).await?
        } else {
            self.manager(&who)?
        };
        let cid = id("clar");
        self.f.clarification = cid.clone();
        self.f.respondent = respondent.clone();
        let owner_key = if respondent == self.principal.owner_id() {
            Some(self.owner_thread(&row, &question, ms).await?)
        } else {
            self.enqueue(&row.id, &cid, &respondent, "clarification", ms)
                .await?;
            None
        };
        if i.blocking {
            self.block(&row, &cid, "clarification", ms).await?
        }
        let route = if i.route_kind == Route::Brief {
            "brief"
        } else {
            "escalation"
        };
        let hops = json!([{"at":utc(ms)?,"actor":self.identity(&who)?,"action":"opened","toRespondent":self.identity(&respondent)?}]);
        sqlx::query(
            "INSERT INTO clarifications(id,ticket_id,requester,respondent,route,question,
             operation_id,created_ms,updated_ms,hops,owner_key) VALUES(?,?,?,?,?,?,?,?,?,?,
             ?)",
        )
        .bind(&cid)
        .bind(&row.id)
        .bind(who)
        .bind(&respondent)
        .bind(route)
        .bind(question)
        .bind(&self.op.id)
        .bind(ms)
        .bind(ms)
        .bind(hops.to_string())
        .bind(owner_key)
        .execute(&mut *self.db)
        .await?;
        self.activity(
            &row.id,
            &id("activity"),
            ms,
            json!({
                "kind": "ticket-clarification-opened",
                "clarificationId": cid,
                "routeKind": route,
                "respondent": self.identity(&respondent)?,
                "blocking": i.blocking
            }),
        )
        .await?;
        Ok((row.ticket_key, json!({"clarificationId":cid})))
    }
    pub(super) fn manager(&self, agent: &str) -> Result<String> {
        Ok(self
            .agent(agent)?
            .manager_id
            .as_ref()
            .map_or_else(|| self.principal.owner_id().to_owned(), |m| m.0.clone()))
    }
    async fn pending(&mut self, row: &Row, cid: &str) -> Result<Clarification> {
        self.f.before = row.status.label();
        let c = sqlx::query_as::<_, Clarification>(
            "SELECT * FROM clarifications WHERE id=? AND ticket_id=? AND resolution IS NULL",
        )
        .bind(cid)
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?
        .ok_or(Error::Conflict("clarification-not-open"))?;
        self.f.clarification = c.id.clone();
        self.f.respondent = c.respondent.clone();
        if self.owner() || c.respondent != self.actor() {
            return Err(Error::Denied("wrong-respondent"));
        }
        Ok(c)
    }
    pub(super) async fn clarification_claim(
        &mut self,
        i: &ClarificationClaim,
        ms: i64,
    ) -> Result<(String, Value)> {
        let row = self.find(&i.ticket_key).await?;
        self.pending(&row, &i.clarification_id).await?;
        self.take(
            Some(&i.ticket_key),
            "clarification",
            Some(&i.clarification_id),
            ms,
        )
        .await?;
        Ok((
            row.ticket_key,
            json!({"executionAttemptId":self.f.attempt,"clarificationId":i.clarification_id}),
        ))
    }
    pub(super) async fn direction(&mut self, i: &Direction, ms: i64) -> Result<(String, Value)> {
        let row = self.find(&i.ticket_key).await?;
        let c = self.pending(&row, &i.clarification_id).await?;
        let slot: Option<i64> = sqlx::query_scalar(
            "DELETE FROM ticket_actions WHERE id=? AND actor=? AND attempt_id=? RETURNING slot",
        )
        .bind(&c.id)
        .bind(&c.respondent)
        .bind(&i.expected_attempt_id)
        .fetch_optional(&mut *self.db)
        .await?;
        self.f.slot = slot.ok_or(Error::Conflict("claim-required"))?;
        self.f.attempt = i.expected_attempt_id.clone();
        let actor = self.identity(&c.respondent)?;
        let mut hops = parse(&c.hops)?;
        let list = hops.as_array_mut().ok_or(Error::Corrupt)?;
        let detail = if i.action == Step::Resolve {
            let mut resolution = json!({
            "decidedBy":actor,
                "decidedAt":utc(ms)?,
                "sourceDecision":"Direct respondent direction"
            });
            if let Some(key) = &c.owner_key {
                if !self.root() {
                    return Err(Error::Denied("root-required"));
                }
                let (source, message, body): (String, String, String) = sqlx::query_as(
                    "SELECT t.id,m.id,m.body FROM tickets t JOIN ticket_messages m ON
             m.ticket_id=t.id WHERE t.ticket_key=? AND m.owner_id=? ORDER BY m.position
             DESC LIMIT 1",
                )
                .bind(key)
                .bind(self.principal.owner_id())
                .fetch_one(&mut *self.db)
                .await?;
                self.f.source = message.clone();
                resolution["decision"] = json!(body);
                resolution["decidedBy"] = json!(Actor::Owner);
                resolution["sourceDecision"] = json!(format!("Owner reply via {key}"));
                resolution["ownerThreadTicketKey"] = json!(key);
                resolution["ownerThreadTicketId"] = json!(source);
                resolution["sourceMessageId"] = json!(message);
                sqlx::query("UPDATE tickets SET status='done',updated_ms=? WHERE id=?")
                    .bind(ms)
                    .bind(source)
                    .execute(&mut *self.db)
                    .await?;
            } else {
                resolution["decision"] = json!(text(&i.decision, "decision-empty")?);
            }
            list.push(json!({"at":utc(ms)?,"actor":actor,"action":"resolved"}));
            sqlx::query("UPDATE clarifications SET resolution=?,updated_ms=?,hops=? WHERE id=?")
                .bind(resolution.to_string())
                .bind(ms)
                .bind(hops.to_string())
                .bind(&c.id)
                .execute(&mut *self.db)
                .await?;
            let status = self.release(&row, &c.id, ms).await?;
            json!({
                "kind": "ticket-clarification-resolved",
                "clarificationId": c.id,
                "remainingBlockers": self.f.after_count,
                "toStatus": status
            })
        } else {
            if c.owner_key.is_some() {
                return Err(Error::Conflict("owner-reply-required"));
            }
            let (next, owner_key, action) = match i.action {
                Step::EscalateOwner => (
                    self.principal.owner_id().to_owned(),
                    Some(self.owner_thread(&row, &c.question, ms).await?),
                    "linked-owner-thread",
                ),
                Step::EscalateManager if !self.root() => {
                    (self.manager(&c.respondent)?, None, "escalated")
                }
                Step::ForwardBrief if c.route == "brief" => (
                    self.brief_author(&row, &c.respondent).await?,
                    None,
                    "forwarded",
                ),
                _ => return Err(Error::Invalid("invalid-route")),
            };
            if owner_key.is_none() {
                if next == self.principal.owner_id() {
                    return Err(Error::Conflict("open-owner-thread"));
                }
                self.enqueue(&row.id, &c.id, &next, "clarification", ms)
                    .await?;
            }
            self.f.respondent = next.clone();
            list.push(json!({"at":utc(ms)?,"actor":actor,"action":action,"toRespondent":self.identity(&next)?}));
            sqlx::query(
                "UPDATE clarifications SET respondent=?,updated_ms=?,hops=?,owner_key=? WHERE id=?",
            )
            .bind(&next)
            .bind(ms)
            .bind(hops.to_string())
            .bind(owner_key)
            .bind(&c.id)
            .execute(&mut *self.db)
            .await?;
            json!({
                "kind": "ticket-clarification-advanced",
                "clarificationId": c.id,
                "action": i.action,
                "toRespondent": self.identity(&next)?
            })
        };
        self.activity(&row.id, &id("activity"), ms, detail).await?;
        Ok((row.ticket_key, json!({"clarificationId":c.id})))
    }
    pub(super) async fn directions(&mut self, row: &Row, data: &mut Value) -> Result<()> {
        let mut clarifications = vec![];
        let mut blockers = vec![];
        for c in sqlx::query_as::<_, Clarification>(
            "SELECT * FROM clarifications WHERE ticket_id=? ORDER BY created_ms,rowid",
        )
        .bind(&row.id)
        .fetch_all(&mut *self.db)
        .await?
        {
            let b: Option<String> =
                sqlx::query_scalar("SELECT id FROM ticket_blockers WHERE subject=?")
                    .bind(&c.id)
                    .fetch_optional(&mut *self.db)
                    .await?;
            let status = if c.resolution.is_some() {
                "resolved"
            } else {
                "open"
            };
            let mut item = json!({
            "id":c.id,
                "ticketId":row.id,
                "ticketKey":row.ticket_key,
                "companyId":self.org.company_id,
                "requester":self.identity(&c.requester)?,
                "currentRespondent":self.identity(&c.respondent)?,
                "routeKind":c.route,
                "question":c.question,
                "operationId":c.operation_id,
                "blocking":b.is_some(),
                "createdAt":utc(c.created_ms)?,
                "updatedAt":utc(c.updated_ms)?,
                "hops":parse(&c.hops)?,
                "status":status
            });
            if let Some(key) = c.owner_key {
                item["ownerThreadTicketKey"] = json!(key)
            }
            if let Some(res) = c.resolution {
                item["resolution"] = parse(&res)?;
            }
            if let Some(id) = b {
                item["blockerId"] = json!(id);
                blockers.push(json!({
                    "id":id,
                    "kind":"clarification",
                    "companyId":self.org.company_id,
                    "ticketId":row.id,
                    "clarificationId":c.id,
                    "status":status,
                    "createdAt":utc(c.created_ms)?
                }));
            }
            clarifications.push(item);
        }
        data["clarifications"] = json!(clarifications);
        data["blockers"] = json!(blockers);
        Ok(())
    }
}
