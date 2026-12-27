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
    pub(super) clarification_id: String,
}
#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerClarificationAnswer {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    clarification_id: String,
    body: String,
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
fn direct_question_message(hops: &Value) -> Option<&str> {
    hops[0]["questionMessageId"]
        .as_str()
        .filter(|id| valid_id(id, "msg-"))
}

impl Context<'_> {
    pub(super) async fn validate_clarification_command(&mut self, cmd: &Command) -> Result<()> {
        match cmd {
            Command::OwnerClarificationAnswer(input) => {
                // This runs before looking up a replay, under the same writer transaction.
                let (_, clarification) = self.owner_question(input).await?;
                if let Some(resolution) = clarification.resolution {
                    let resolution = parse(&resolution)?;
                    if let Some(source) = resolution["sourceMessageId"].as_str()
                        && valid_id(source, "msg-")
                    {
                        self.f.source = source.to_owned();
                    }
                }
            }
            Command::Direction(input) => {
                if let Some(scope) = self.scope
                    && (scope.action_id != input.clarification_id
                        || scope.claim_id != input.expected_attempt_id
                        || scope.ticket_key != input.ticket_key
                        || scope.agent_id != self.actor())
                {
                    return Err(Error::Denied("clarification-claim-mismatch"));
                }
            }
            _ => (),
        }
        Ok(())
    }

    async fn owner_question(
        &mut self,
        input: &OwnerClarificationAnswer,
    ) -> Result<(Row, Clarification)> {
        if !self.owner() {
            return Err(Error::Denied("owner-required"));
        }
        if !valid_id(&input.clarification_id, "clar-") {
            return Err(Error::Invalid("invalid-clarification-id"));
        }
        let row = self.find(&input.ticket_key).await?;
        self.f.before = row.status.label();
        let c = sqlx::query_as::<_, Clarification>(
            "SELECT * FROM clarifications WHERE id=? AND ticket_id=?",
        )
        .bind(&input.clarification_id)
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?
        .ok_or(Error::Conflict("clarification-not-open"))?;
        self.f.clarification.clone_from(&c.id);
        self.f.respondent.clone_from(&c.respondent);
        if !self.direct_owner_source(&row, &c, &parse(&c.hops)?).await? {
            return Err(Error::Denied("not-direct-owner-brief"));
        }
        Ok((row, c))
    }

    // The question stays with its original named parties if the Work is delegated later.
    // Both the visible control and the write/replay validate the same committed opening.
    async fn direct_owner_source(
        &mut self,
        row: &Row,
        c: &Clarification,
        hops: &Value,
    ) -> Result<bool> {
        let owner = self.principal.owner_id();
        let root = &self.org.root_agent_id.0;
        let opened = &hops[0];
        if !self.owner()
            || !row.thread(self.org)
            || row.kind != "work"
            || row.requester_id != owner
            || c.requester != *root
            || c.respondent != owner
            || c.route != "brief"
            || c.owner_key.is_some()
            || opened["action"] != "opened"
            || opened["beforePosition"].as_i64() != Some(0)
            || opened["actor"]["kind"] != "agent"
            || opened["actor"]["agentId"].as_str() != Some(root.as_str())
            || opened["toRespondent"]["kind"] != "owner"
        {
            return Ok(false);
        }
        let Some(message_id) = direct_question_message(hops) else {
            return Ok(false);
        };
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM ticket_receipts r JOIN ticket_messages m
               ON m.id=r.message_id AND m.ticket_id=r.ticket_id AND m.operation_id=r.operation_id
             WHERE r.owner_id=? AND r.principal_kind='agent' AND r.principal_id=?
               AND r.operation_id=? AND r.action='ticket.clarify' AND r.ticket_id=?
               AND r.requested_key=? AND r.result->>'$.clarificationId'=?
               AND m.id=? AND m.agent_id=r.principal_id AND m.body=?)",
        )
        .bind(owner)
        .bind(root)
        .bind(&c.operation_id)
        .bind(&row.id)
        .bind(&row.ticket_key)
        .bind(&c.id)
        .bind(message_id)
        .bind(&c.question)
        .fetch_one(&mut *self.db)
        .await?)
    }

    pub(super) async fn owner_clarification_answer(
        &mut self,
        input: &OwnerClarificationAnswer,
        ms: i64,
    ) -> Result<(String, Value)> {
        let (row, c) = self.owner_question(input).await?;
        if c.resolution.is_some() {
            return Err(Error::Conflict("clarification-not-open"));
        }
        let body = text(&input.body, "answer-empty")?;
        let who = self.actor().to_owned();
        let message = self.message(&row.id, who, &body, ms).await?;
        self.f.source.clone_from(&message);
        let at = utc(ms)?;
        let resolution = json!({
            "decision":body,
            "decidedBy":Actor::Owner,
            "decidedAt":at,
            "sourceDecision":"Direct owner reply",
            "sourceMessageId":message
        });
        let mut hops = parse(&c.hops)?;
        hops.as_array_mut()
            .ok_or(Error::Corrupt)?
            .push(json!({"at":at,"actor":Actor::Owner,"action":"resolved"}));
        let changed = sqlx::query(
            "UPDATE clarifications SET resolution=?,updated_ms=?,hops=?
             WHERE id=? AND ticket_id=? AND resolution IS NULL",
        )
        .bind(resolution.to_string())
        .bind(ms)
        .bind(hops.to_string())
        .bind(&c.id)
        .bind(&row.id)
        .execute(&mut *self.db)
        .await?;
        if changed.rows_affected() != 1 {
            return Err(Error::Conflict("clarification-not-open"));
        }
        let status = self.release(&row, &c.id, ms).await?;
        self.activity(
            &row.id,
            &id("activity"),
            ms,
            json!({
                "kind":"ticket-clarification-resolved",
                "clarificationId":c.id,
                "remainingBlockers":self.f.after_count,
                "toStatus":status
            }),
        )
        .await?;
        Ok((
            row.ticket_key,
            json!({"clarificationId":c.id,"messageId":message}),
        ))
    }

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
        subjects: &[&str],
        kind: &str,
        ms: i64,
    ) -> Result<()> {
        self.f.before_count = self.blocker_count(&row.id).await?;
        if subjects.is_empty() {
            return Err(Error::Corrupt);
        }
        for subject in subjects {
            self.f.blocker = id("blocker");
            sqlx::query(
                "INSERT INTO ticket_blockers(id,ticket_id,subject,kind,created_ms)
                 VALUES(?,?,?,?,?)",
            )
            .bind(&self.f.blocker)
            .bind(&row.id)
            .bind(subject)
            .bind(kind)
            .bind(ms)
            .execute(&mut *self.db)
            .await?;
        }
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
        self.f.after_count = self.f.before_count + subjects.len() as i64;
        Ok(())
    }
    pub(super) async fn release(&mut self, row: &Row, subject: &str, ms: i64) -> Result<String> {
        self.f.before_count = self.blocker_count(&row.id).await?;
        self.f.blocker.clear();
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
        let mut current = row.id.clone();
        let mut since = None;
        let respondent = loop {
            let first: Option<(i64, String, Option<TicketId>)> = sqlx::query_as(
                "SELECT b.created_ms,coalesce(c.respondent,a.actor,q.assignee_id,r.router),
                 CASE WHEN q.status='waiting' THEN q.id END
                 FROM ticket_blockers b LEFT JOIN clarifications c ON c.id=b.subject
                 LEFT JOIN assistance r ON r.id=b.subject
                 LEFT JOIN tickets q ON q.ticket_key=r.question_key OR (b.kind='child' AND q.id=b.subject)
                 LEFT JOIN ticket_actions a ON a.ticket_id=q.id AND a.kind IN ('review','assignment')
                 WHERE b.ticket_id=? AND b.resolved_ms IS NULL ORDER BY b.created_ms,b.tie_order LIMIT 1",
            ).bind(&current).fetch_optional(&mut *self.db).await?;
            if let Some((at, actor, child)) = first {
                since.get_or_insert(at);
                if let Some(id) = child {
                    current = id;
                    continue;
                }
                break actor;
            }
            let (at,actor):(i64,String)=sqlx::query_as(
                "SELECT created_ms,respondent FROM clarifications WHERE owner_key=? AND resolution IS NULL"
            ).bind(&row.ticket_key).fetch_optional(&mut *self.db).await?.ok_or(Error::Corrupt)?;
            since.get_or_insert(at);
            break actor;
        };
        let at = since.ok_or(Error::Corrupt)?;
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
    async fn brief_origin(&mut self, row: &Row, actor: &str, before: i64) -> Result<(String, i64)> {
        let from: Option<(String,i64)> = sqlx::query_as(
            "SELECT actor,position FROM ticket_activity WHERE ticket_id=? AND position<? AND json_extract(detail,
             '$.kind')='ticket-delegated' AND json_extract(detail,'$.recipientId')=? ORDER
             BY position DESC LIMIT 1",
        )
        .bind(&row.id)
        .bind(before).bind(actor)
        .fetch_optional(&mut *self.db).await?;
        Ok(from.unwrap_or_else(|| (row.requester_id.clone(), 0)))
    }

    async fn brief_author(&mut self, row: &Row, actor: &str, before: i64) -> Result<(String, i64)> {
        let (author, position) = self.brief_origin(row, actor, before).await?;
        if author == actor || author == self.principal.owner_id() && !self.root() {
            return Err(Error::Conflict("no-respondent"));
        }
        Ok((author, position))
    }
    async fn owner_thread(&mut self, row: &Row, question: &str, ms: i64) -> Result<String> {
        if !self.root() {
            return Err(Error::Denied("root-required"));
        }
        let root = &self.org.root_agent_id.0;
        let board::Opened { key, .. } = self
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
    pub(super) async fn owner_answer(&mut self, row: &Row, message: &str, ms: i64) -> Result<()> {
        let Some(link) = self.owner_link(row).await? else {
            return Ok(());
        };
        if link.resolution.is_some() {
            return Err(Error::Conflict("clarification-not-open"));
        }
        let root = &self.org.root_agent_id.0;
        if link.respondent == self.principal.owner_id() {
            sqlx::query(
                "UPDATE clarifications SET respondent=?,updated_ms=?
                 WHERE id=? AND ticket_id=? AND owner_key=? AND respondent=? AND resolution IS NULL",
            )
            .bind(root)
            .bind(ms)
            .bind(&link.clarification_id)
            .bind(&link.origin_id)
            .bind(&row.ticket_key)
            .bind(self.principal.owner_id())
            .execute(&mut *self.db)
            .await?;
            self.enqueue(
                &link.origin_id,
                &link.clarification_id,
                root,
                "clarification",
                ms,
            )
            .await?;
        } else if link.respondent != *root {
            return Err(Error::Corrupt);
        }
        self.f.clarification = link.clarification_id;
        self.f.origin = link.origin_id.0;
        self.f.source = message.to_owned();
        self.f.respondent.clone_from(root);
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
        let (respondent, cursor) = if i.route_kind == Route::Brief {
            self.brief_author(&row, &who, i64::MAX).await?
        } else {
            (self.manager(&who)?, 0)
        };
        let cid = id("clar");
        self.f.clarification = cid.clone();
        self.f.respondent = respondent.clone();
        let direct = i.route_kind == Route::Brief
            && self.root()
            && cursor == 0
            && respondent == self.principal.owner_id()
            && row.root_owner_work(self.org, self.principal.owner_id());
        let (owner_key, message) = if direct {
            (
                None,
                Some(self.message(&row.id, who.clone(), &question, ms).await?),
            )
        } else if respondent == self.principal.owner_id() {
            (Some(self.owner_thread(&row, &question, ms).await?), None)
        } else {
            self.enqueue(&row.id, &cid, &respondent, "clarification", ms)
                .await?;
            (None, None)
        };
        if i.blocking {
            self.block(&row, &[&cid], "clarification", ms).await?
        }
        let route = if i.route_kind == Route::Brief {
            "brief"
        } else {
            "escalation"
        };
        let mut hops = json!([{"at":utc(ms)?,"actor":self.identity(&who)?,"action":"opened","beforePosition":cursor,"toRespondent":self.identity(&respondent)?}]);
        if let Some(message) = &message {
            // This durable marker distinguishes new inline questions from pre-existing links.
            hops[0]["questionMessageId"] = json!(message);
        }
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
        let mut receipt = json!({"clarificationId":cid});
        if let Some(message) = message {
            receipt["messageId"] = json!(message);
        }
        Ok((row.ticket_key, receipt))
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
        if self.root()
            && self.op.transport != "hosted-root"
            && sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS(SELECT 1 FROM root_commissions WHERE ticket_id=?)",
            )
            .bind(&row.id)
            .fetch_one(&mut *self.db)
            .await?
        {
            return Err(Error::Denied("hosted-clarification-required"));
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
            "DELETE FROM ticket_actions
             WHERE id=? AND actor=? AND attempt_id=? AND ticket_id=? AND kind='clarification'
             RETURNING slot",
        )
        .bind(&c.id)
        .bind(&c.respondent)
        .bind(&i.expected_attempt_id)
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?;
        self.f.slot = slot.ok_or(Error::Conflict("claim-required"))?;
        self.f.attempt = i.expected_attempt_id.clone();
        self.f.expected_attempt.clone_from(&i.expected_attempt_id);
        let actor = self.identity(&c.respondent)?;
        let mut hops = parse(&c.hops)?;
        let list = hops.as_array_mut().ok_or(Error::Corrupt)?;
        let detail = if i.action == Step::Resolve {
            let mut resolution = json!({
            "decidedBy":actor,
                "decidedAt":utc(ms)?,
                "sourceDecision":"Direct respondent direction"
            });
            if c.owner_key.is_some() {
                if !self.root() {
                    return Err(Error::Denied("root-required"));
                }
                // Re-read at resolution, never trust the source hint captured at pickup.
                let source = super::linked_attempt::latest_owner_reply(
                    self.db,
                    &self.org.root_agent_id.0,
                    self.principal.owner_id(),
                    &row.ticket_key,
                    &c.id,
                )
                .await?
                .ok_or(Error::Conflict("owner-reply-required"))?;
                self.f.source.clone_from(&source.message_id);
                self.f.origin.clone_from(&row.id.0);
                resolution["decision"] = json!(source.body);
                resolution["decidedBy"] = json!(Actor::Owner);
                resolution["sourceDecision"] =
                    json!(format!("Owner reply via {}", source.ticket_key));
                resolution["ownerThreadTicketKey"] = json!(source.ticket_key);
                resolution["ownerThreadTicketId"] = json!(source.ticket_id);
                resolution["sourceMessageId"] = json!(source.message_id);
                sqlx::query("UPDATE tickets SET status='done',updated_ms=? WHERE id=?")
                    .bind(ms)
                    .bind(&source.ticket_id)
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
            let mut cursor = list
                .last()
                .and_then(|h| h["beforePosition"].as_i64())
                .unwrap_or(i64::MAX);
            let (next, owner_key, action) = match i.action {
                Step::EscalateOwner => (
                    self.principal.owner_id().to_owned(),
                    Some(self.owner_thread(&row, &c.question, ms).await?),
                    "linked-owner-thread",
                ),
                Step::EscalateManager if !self.root() => {
                    (self.manager(&c.respondent)?, None, "escalated")
                }
                Step::ForwardBrief if c.route == "brief" && cursor > 0 => {
                    let (author, pos) = self.brief_author(&row, &c.respondent, cursor).await?;
                    cursor = pos;
                    (author, None, "forwarded")
                }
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
            list.push(json!({"at":utc(ms)?,"actor":actor,"action":action,"beforePosition":cursor,"toRespondent":self.identity(&next)?}));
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
    pub(super) async fn reconcile_escalations(
        &mut self,
        changed: &AgentId,
        manager: &str,
        ms: i64,
    ) -> Result<()> {
        let stale: Vec<(String, TicketId, Option<String>)> = sqlx::query_as(
            "SELECT DISTINCT c.id,c.ticket_id,c.owner_key
             FROM clarifications c, json_each(c.hops) h
             WHERE c.resolution IS NULL AND json_extract(h.value,'$.actor.agentId')=?
               AND json_extract(h.value,'$.toRespondent.agentId')<>?
               AND (json_extract(h.value,'$.action')='escalated' OR
                    (c.route='escalation' AND json_extract(h.value,'$.action')='opened'))",
        )
        .bind(&changed.0)
        .bind(manager)
        .fetch_all(&mut *self.db)
        .await?;
        for (cid, ticket, owner_key) in stale {
            let row: Row = sqlx::query_as("SELECT * FROM ticket_rows WHERE id=?")
                .bind(&ticket)
                .fetch_one(&mut *self.db)
                .await?;
            sqlx::query("DELETE FROM ticket_actions WHERE id=?")
                .bind(&cid)
                .execute(&mut *self.db)
                .await?;
            sqlx::query("UPDATE clarifications SET resolution=json_object('cancelled',1),updated_ms=? WHERE id=?")
                .bind(ms).bind(&cid).execute(&mut *self.db).await?;
            if let Some(key) = owner_key {
                sqlx::query("UPDATE tickets SET status='done',updated_ms=? WHERE ticket_key=?")
                    .bind(ms)
                    .bind(key)
                    .execute(&mut *self.db)
                    .await?;
            }
            self.release(&row, &cid, ms).await?;
            sqlx::query("UPDATE tickets SET updated_ms=? WHERE id=?")
                .bind(ms)
                .bind(&ticket)
                .execute(&mut *self.db)
                .await?;
            self.f.ticket = ticket.0;
            self.f.clarification = cid;
            self.selected("organization.edit", "escalation-cancelled");
        }
        Ok(())
    }
    pub(super) async fn directions(&mut self, row: &Row, data: &mut Value) -> Result<()> {
        let mut clarifications = vec![];
        let mut blockers = vec![];
        for c in sqlx::query_as::<_, Clarification>(
            "SELECT * FROM clarifications WHERE ticket_id=? ORDER BY created_ms,tie_order",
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
            let resolution = c.resolution.as_deref().map(parse).transpose()?;
            let hops = parse(&c.hops)?;
            let message = direct_question_message(&hops);
            let can_answer =
                resolution.is_none() && self.direct_owner_source(row, &c, &hops).await?;
            let status = if resolution.is_some() {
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
                "hops":hops,
                "status":status
            });
            if let Some(message) = message {
                item["questionMessageId"] = json!(message);
            }
            if can_answer {
                item["canAnswer"] = json!(true);
            }
            if let Some(key) = c.owner_key {
                item["ownerThreadTicketKey"] = json!(key)
            }
            if let Some(res) = resolution {
                if res["cancelled"] == 1 {
                    item["status"] = json!("cancelled");
                } else {
                    item["resolution"] = res;
                }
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
