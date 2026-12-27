use super::*;
use projection::Row;

#[derive(Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub struct Handoff {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    /// Use the top-level orgRevision from ticket_read, even before the first submission.
    expected_revision: i64,
    /// Use ticket.activityCount from the same read.
    expected_activity_count: i64,
    /// Use ticket.messageCount from the same read.
    expected_message_count: i64,
    /// Use your current assignment claimId, matching ticket.state.executionAttemptId.
    expected_attempt_id: String,
    #[schemars(with = "String")]
    recipient_id: AgentId,
    title: String,
    outcome: String,
    #[serde(default)]
    criteria: String,
    #[serde(default)]
    context: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schemars(with = "Vec<String>")]
    attachment_ids: Vec<Uuid>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    required_files: Vec<String>,
    /// For child Work only. True releases your slot and waits for approval on this child.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    blocking: bool,
}

#[derive(Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub struct Children {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    /// Use the top-level orgRevision from ticket_read, even before the first submission.
    expected_revision: i64,
    /// Use ticket.activityCount from the same read.
    expected_activity_count: i64,
    /// Use ticket.messageCount from the same read.
    expected_message_count: i64,
    /// Use your current assignment claimId, matching ticket.state.executionAttemptId.
    expected_attempt_id: String,
    /// Required Work briefs in request order. Every child must be approved.
    #[schemars(length(min = 1))]
    children: Vec<ChildBrief>,
}

#[derive(Deserialize, Serialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars", inline)]
struct ChildBrief {
    #[schemars(with = "String")]
    recipient_id: AgentId,
    title: String,
    outcome: String,
    /// Nonblank acceptance criteria for this child's review.
    #[schemars(length(min = 1))]
    criteria: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    required_files: Vec<String>,
}

pub(super) struct Opened {
    pub id: TicketId,
    pub key: String,
    pub message: String,
}

fn work_brief(
    title: &str,
    outcome: &str,
    criteria: Option<&str>,
    files: &[String],
) -> Result<Value> {
    if files.len() > 32
        || files.iter().collect::<std::collections::HashSet<_>>().len() != files.len()
        || files
            .iter()
            .any(|name| !crate::attachments::safe_name(name))
    {
        return Err(Error::Invalid("invalid-attachments"));
    }
    let mut brief = json!({
        "title":text(title,"missing-title")?,
        "outcome":text(outcome,"missing-outcome")?
    });
    if let Some(criteria) = criteria {
        brief["criteria"] = json!(text(criteria, "missing-criteria")?);
    }
    if !files.is_empty() {
        brief["requiredFiles"] = json!(files);
    }
    Ok(brief)
}

pub(super) struct NewTicket<'a> {
    pub assignee: &'a str,
    pub requester: &'a str,
    pub body: &'a str,
    pub brief: Option<Value>,
    pub parent: Option<&'a TicketId>,
    pub question: Option<(&'a str, &'a str)>,
}

#[derive(Clone, sqlx::FromRow)]
pub(super) struct Action {
    pub id: String,
    pub ticket_id: TicketId,
    pub ticket_key: String,
    pub kind: String,
    pub ready_ms: i64,
    pub slot: Option<i64>,
    pub attempt_id: Option<String>,
    pub paused: bool,
    pub start_occurrence: String,
    pub last_generation: i64,
    pub runtime_attempt_id: Option<String>,
    pub runtime_status: Option<String>,
    pub runtime_reason: Option<String>,
    pub followup_message_id: Option<String>,
    pub root_reply_message_id: Option<String>,
    pub root_followup: bool,
    pub external_in_progress: bool,
    pub external_pickup: bool,
    pub startable: bool,
}
impl Action {
    pub(super) fn externally_handled(&self) -> bool {
        self.external_pickup || self.external_in_progress
    }
}
impl Context<'_> {
    pub(super) async fn open(&mut self, new: NewTicket<'_>, ms: i64) -> Result<Opened> {
        let board = self.board(self.agent(new.assignee)?)?.clone();
        self.f.stage = "allocate";
        let number: i64 = sqlx::query_scalar(
            "INSERT INTO ticket_counters(board_id,last_number) VALUES(?,1) ON
             CONFLICT(board_id) DO UPDATE SET last_number=last_number+1 RETURNING
             last_number",
        )
        .bind(&board.id.0)
        .fetch_one(&mut *self.db)
        .await?;
        let key = format!("{}-{number}", board.prefix);
        let ticket = TicketId(id("ticket"));
        self.f.stage = "ticket-insert";
        sqlx::query(
            "INSERT INTO tickets(id,ticket_key,number,company_id,issuer_id,board_id,
             requester_id,assignee_id,parent_id,kind,status,ready_ms,updated_ms,brief)
             VALUES(?,?,?,?,?,?,?,?,?,?,'todo',?,?,?)",
        )
        .bind(&ticket)
        .bind(&key)
        .bind(number)
        .bind(&self.org.company_id.0)
        .bind(&board.id.0)
        .bind(&board.id.0)
        .bind(new.requester)
        .bind(new.assignee)
        .bind(new.parent)
        .bind(if new.question.is_some() {
            "question"
        } else {
            "work"
        })
        .bind(ms)
        .bind(ms)
        .bind(new.brief.map(|v| v.to_string()))
        .execute(&mut *self.db)
        .await?;
        let message = self
            .message(&ticket, new.requester.into(), new.body, ms)
            .await?;
        let mut detail = json!({"kind":"ticket-created","toStatus":"todo"});
        if let Some(parent) = new.parent {
            detail["origin"] = json!({
            "parentId":parent,
                "receivingBoardId":board.id,
                "firstManagerId":board.owner_agent_id,
                "requestedTargetAgentId":new.assignee
            });
            if let Some((req, target)) = new.question {
                detail["origin"]["requestedTargetAgentId"] = json!(target);
                detail["origin"]["assistanceRequestId"] = json!(req);
                detail["origin"]["dispatchedByAgentId"] = json!(self.actor());
            }
            self.f.origin = parent.0.clone();
        }
        self.activity(&ticket, &id("activity"), ms, detail).await?;
        self.enqueue(&ticket, &ticket.0, new.assignee, "assignment", ms)
            .await?;
        Ok(Opened {
            id: ticket,
            key,
            message,
        })
    }
    pub(super) async fn enqueue(
        &mut self,
        ticket: &TicketId,
        action: &str,
        actor: &str,
        kind: &str,
        ms: i64,
    ) -> Result<()> {
        sqlx::query(
            "INSERT INTO ticket_actions(id,ticket_id,actor,kind,ready_ms) VALUES(?,?,?,?,?)",
        )
        .bind(action)
        .bind(ticket)
        .bind(actor)
        .bind(kind)
        .bind(ms)
        .execute(&mut *self.db)
        .await?;
        Ok(())
    }
    pub(super) async fn queue(&mut self, actor: &str) -> Result<Vec<Action>> {
        Ok(sqlx::query_as(
            "SELECT a.*,t.ticket_key FROM start_action_state a JOIN tickets t ON
             t.id=a.ticket_id WHERE a.actor=? AND t.company_id=?
             AND NOT (? AND a.kind IN ('review','clarification')
               AND EXISTS(SELECT 1 FROM root_commissions WHERE ticket_id=a.ticket_id))
             ORDER BY a.ready_ms,
             t.number,t.ticket_key,a.kind,a.id",
        )
        .bind(actor)
        .bind(&self.org.company_id.0)
        // Hosted actions never occupy a public pickup position. The owner
        // must still be able to see and select manual starts.
        .bind(self.root() && actor == self.actor() && self.op.transport != "hosted-root")
        .fetch_all(&mut *self.db)
        .await?)
    }
    pub(super) fn capacity(&self, actor: &str) -> Result<i64> {
        if actor == self.principal.owner_id() {
            return Ok(1);
        }
        Ok(self.agent(actor)?.scale.unwrap_or(1))
    }
    pub(super) async fn ready_unclaimed<'b>(
        &mut self,
        actor: &str,
        queue: &'b [Action],
    ) -> Result<Vec<&'b Action>> {
        let mode = start::get_mode(self.db, actor)
            .await
            .map_err(start::ticket_error)?;
        let mut eligible = Vec::new();
        for a in queue.iter().filter(|a| a.slot.is_none() && a.startable) {
            if mode.mode == start::Mode::Manual
                && (!start::selected(self.db, actor, a, &mode).await?
                    || crate::tool_policy::ticket_blocked(self.db, &a.ticket_key)
                        .await
                        .map_err(start::ticket_error)?)
            {
                continue;
            }
            eligible.push(a);
        }
        Ok(eligible)
    }
    pub(super) async fn take(
        &mut self,
        target: Option<&str>,
        kind: &str,
        expected: Option<&str>,
        ms: i64,
    ) -> Result<Action> {
        let who = self.actor().to_owned();
        let queue = self.queue(&who).await?;
        self.f.capacity = self.capacity(&who)?;
        self.f.occupied = queue.iter().filter(|a| a.slot.is_some()).count() as i64;
        self.f.stage = "capacity";
        self.f.parts = queue.len();
        for (n, item) in queue.iter().enumerate() {
            self.f.part = n + 1;
            self.f.candidate = item.ticket_id.0.clone();
            self.f.action = item.id.clone();
            self.f.ready_ms = item.ready_ms;
            self.f.slot = item.slot.unwrap_or_default();
            self.selected(
                "ticket.pickup",
                if item.paused {
                    "paused"
                } else if item.slot.is_some() {
                    "occupied"
                } else {
                    "ready"
                },
            );
        }
        self.f.candidate.clear();
        self.f.action.clear();
        self.f.slot = 0;

        if let Some(a) = queue.iter().find(|a| {
            a.slot.is_some()
                && target == Some(&a.ticket_key)
                && a.kind == kind
                && expected.is_none_or(|id| id == a.id)
        }) {
            self.f.active = a.ticket_id.0.clone();
            self.f.attempt = a.attempt_id.clone().ok_or(Error::Corrupt)?;
            return Err(Error::Conflict("ticket-already-claimed"));
        }
        if self.f.occupied >= self.f.capacity {
            let a = queue
                .iter()
                .find(|a| a.slot.is_some())
                .ok_or(Error::Corrupt)?;
            self.f.active = a.ticket_id.0.clone();
            self.f.attempt = a.attempt_id.clone().ok_or(Error::Corrupt)?;
            return Err(Error::Conflict("active-slot-occupied"));
        }
        self.f.stage = "ready-order";
        let slot = (1..=self.f.occupied + 1)
            .find(|n| !queue.iter().any(|a| a.slot == Some(*n)))
            .ok_or(Error::Corrupt)?;
        let choices = self.ready_unclaimed(&who, &queue).await?;
        let a = if let Some(reserved) = self.reserved_action {
            // The internal worker path already ranked actual startable/compatible actions
            // in the same writer transaction; a blocked old action cannot shadow it here.
            choices.into_iter().find(|a| a.id == reserved)
        } else {
            choices.into_iter().next()
        }
        .ok_or(Error::Conflict("no-eligible-ticket"))?;
        self.f.eligible = a.ticket_id.0.clone();
        self.f.action = a.id.clone();
        self.f.ready_ms = a.ready_ms;
        self.f.slot = slot;
        if target.is_some_and(|key| key != a.ticket_key)
            || kind != a.kind
            || expected.is_some_and(|id| id != a.id)
        {
            return Err(Error::Conflict("not-oldest-eligible-ticket"));
        }
        self.f.stage = "claim";
        let mode = start::get_mode(self.db, &who)
            .await
            .map_err(start::ticket_error)?;
        start::consume(self.db, &who, a, &mode).await?;
        self.f.attempt = id("activity");
        let changed = sqlx::query(
            "UPDATE ticket_actions SET attempt_id=?,slot=?,claimed_ms=? WHERE id=? AND
             slot IS NULL AND paused=0",
        )
        .bind(&self.f.attempt)
        .bind(slot)
        .bind(ms)
        .bind(&a.id)
        .execute(&mut *self.db)
        .await?
        .rows_affected();
        if changed != 1 {
            return Err(Error::Conflict("stale-start"));
        }
        self.f.occupied += 1;
        Ok(a.clone())
    }
    pub(super) async fn claim(&mut self, target: Option<&str>, ms: i64) -> Result<(String, Value)> {
        if let Some(key) = target {
            let row = self.find(key).await?;
            if row.assignee_id != self.actor() {
                return Err(Error::Conflict("wrong-agent"));
            }
        }
        let a = self.take(target, "assignment", None, ms).await?;
        self.f.before = "todo";
        let count = sqlx::query(
            "UPDATE tickets SET status='in-progress' WHERE id=? AND status='todo' AND
             assignee_id=? AND board_id=?",
        )
        .bind(&a.ticket_id)
        .bind(self.actor().to_owned())
        .bind(self.board(self.agent(self.actor())?)?.id.0.clone())
        .execute(&mut *self.db)
        .await?
        .rows_affected();
        if count != 1 {
            return Err(Error::Conflict("stale-assignment"));
        }
        let attempt = self.f.attempt.clone();
        let at_claim: i64 =
            sqlx::query_scalar("SELECT count(*) FROM ticket_messages WHERE ticket_id=?")
                .bind(&a.ticket_id)
                .fetch_one(&mut *self.db)
                .await?;
        self.activity(
            &a.ticket_id,
            &attempt,
            ms,
            json!({"kind":"ticket-claimed","messageCountAtClaim":at_claim,"fromStatus":"todo","toStatus":"in-progress"}),
        )
        .await?;
        Ok((a.ticket_key, json!({"executionAttemptId":attempt})))
    }

    async fn handoff_parent(
        &mut self,
        key: &str,
        attempt: &str,
        revision: i64,
        activities: i64,
        messages: i64,
    ) -> Result<Row> {
        let row = self.find(key).await?;
        self.f.before = row.status.label();
        self.f.expected = revision;
        self.f.expected_activity = activities;
        self.f.expected_messages = messages;
        if valid_id(attempt, "activity-") {
            self.f.expected_attempt = attempt.to_owned();
        }
        self.f.observed = self.org.org_revision;
        if self.owner() || self.agent(self.actor())?.kind != AgentKind::Manager {
            return Err(Error::Forbidden);
        }
        if row.assignee_id != self.actor()
            || row.attempt_id.as_deref() != Some(attempt)
            || !row.active()
            || activities != row.activity_count
            || messages != row.message_count
            || revision != self.org.org_revision
        {
            return Err(Error::Conflict("stale-assignment"));
        }
        Ok(row)
    }

    fn handoff_board(&mut self, row: &Row, recipient_id: &AgentId, child: bool) -> Result<BoardId> {
        let sender = self.agent(self.actor())?;
        let recipient = self.agent(&recipient_id.0)?;
        let direct = recipient.manager_id.as_ref() == Some(&sender.id);
        let sibling = recipient.kind == AgentKind::Manager
            && recipient.id != sender.id
            && sender.manager_id.is_some()
            && recipient.manager_id == sender.manager_id;
        if !(direct || child && sibling)
            || child && row.kind != "work"
            || row.kind == "question" && recipient.id.0 == row.requester_id
        {
            return Err(Error::Invalid("invalid-recipient"));
        }
        let board = self.board(recipient)?.id.clone();
        self.f.recipient = recipient.id.0.clone();
        Ok(board)
    }

    async fn open_child(
        &mut self,
        row: &Row,
        recipient: &AgentId,
        brief: Value,
        ms: i64,
    ) -> Result<Opened> {
        let requester = self.actor().to_owned();
        let body = brief["outcome"].as_str().ok_or(Error::Corrupt)?.to_owned();
        self.open(
            NewTicket {
                assignee: &recipient.0,
                requester: &requester,
                body: &body,
                brief: Some(brief),
                parent: Some(&row.id),
                question: None,
            },
            ms,
        )
        .await
    }

    async fn wait_for_children(
        &mut self,
        parent: &Row,
        children: &[Opened],
        ms: i64,
    ) -> Result<()> {
        let subjects: Vec<_> = children.iter().map(|c| c.id.0.as_str()).collect();
        self.block(parent, &subjects, "child", ms).await?;
        for child in children {
            self.activity(&parent.id, &id("activity"), ms, json!({
                "kind":"ticket-child-requested", "childTicketKey":child.key, "toStatus":"waiting"
            })).await?;
        }
        Ok(())
    }

    pub(super) async fn children(&mut self, i: &Children, ms: i64) -> Result<(String, Value)> {
        let row = self
            .handoff_parent(
                &i.ticket_key,
                &i.expected_attempt_id,
                i.expected_revision,
                i.expected_activity_count,
                i.expected_message_count,
            )
            .await?;
        if i.children.is_empty() {
            return Err(Error::Invalid("missing-children"));
        }
        // Validate against one claim. No child becomes runnable before the entire
        // request, its waits and the parent's receipt commit together.
        let mut briefs = Vec::with_capacity(i.children.len());
        for child in &i.children {
            self.handoff_board(&row, &child.recipient_id, true)?;
            briefs.push(work_brief(
                &child.title,
                &child.outcome,
                Some(&child.criteria),
                &child.required_files,
            )?);
        }
        let mut opened = Vec::with_capacity(briefs.len());
        for (child, brief) in i.children.iter().zip(briefs) {
            opened.push(
                self.open_child(&row, &child.recipient_id, brief, ms)
                    .await?,
            );
        }
        self.wait_for_children(&row, &opened, ms).await?;
        let keys: Vec<_> = opened.into_iter().map(|c| c.key).collect();
        Ok((row.ticket_key, json!({"createdChildKeys": keys})))
    }

    pub(super) async fn handoff(
        &mut self,
        i: &Handoff,
        child: bool,
        ms: i64,
    ) -> Result<(String, Value)> {
        let row = self
            .handoff_parent(
                &i.ticket_key,
                &i.expected_attempt_id,
                i.expected_revision,
                i.expected_activity_count,
                i.expected_message_count,
            )
            .await?;
        if (child || row.kind != "work") && !i.attachment_ids.is_empty()
            || row.kind != "work" && !i.required_files.is_empty()
        {
            return Err(Error::Invalid("invalid-attachments"));
        }
        self.confirmed_files(&row.ticket_key, &i.attachment_ids)
            .await?;
        if i.blocking && !child {
            return Err(Error::Invalid("invalid-input"));
        }
        let board = self.handoff_board(&row, &i.recipient_id, child)?;
        let criteria = message_text(&i.criteria);
        let mut brief = work_brief(
            &i.title,
            &i.outcome,
            (!criteria.is_empty()).then_some(criteria),
            &i.required_files,
        )?;
        if child {
            let opened = self.open_child(&row, &i.recipient_id, brief, ms).await?;
            if i.blocking {
                self.wait_for_children(&row, std::slice::from_ref(&opened), ms)
                    .await?;
            }
            return Ok((opened.key, json!({"messageId":opened.message})));
        }
        if let Some(saved) = &row.brief {
            brief = parse(saved)?;
        }
        if !i.required_files.is_empty() {
            let mut required: Vec<String> = brief
                .get("requiredFiles")
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|_| Error::Corrupt)?
                .unwrap_or_default();
            for file in &i.required_files {
                if !required.contains(file) {
                    required.push(file.clone());
                }
            }
            if required.len() > 32 {
                return Err(Error::Invalid("invalid-attachments"));
            }
            brief["requiredFiles"] = json!(required);
        }
        let context = text(&i.context, "invalid-context")?;
        // Reporting lines may have changed since this ticket was delegated.
        if sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM root_handoffs WHERE ticket_id=? AND agent=?)",
        )
        .bind(&row.id)
        .bind(&i.recipient_id.0)
        .fetch_one(&mut *self.db)
        .await?
        {
            return Err(Error::Invalid("invalid-recipient"));
        }
        sqlx::query(
            "INSERT INTO root_handoffs(ticket_id,depth,agent)
             SELECT ticket_id,depth+1,? FROM root_handoffs WHERE ticket_id=? ORDER BY depth DESC LIMIT 1",
        )
        .bind(&i.recipient_id.0)
        .bind(&row.id)
        .execute(&mut *self.db)
        .await?;
        sqlx::query("UPDATE tickets SET board_id=?,assignee_id=?,status='todo',brief=? WHERE id=?")
            .bind(&board.0)
            .bind(&i.recipient_id.0)
            .bind(brief.to_string())
            .bind(&row.id)
            .execute(&mut *self.db)
            .await?;
        sqlx::query(
            "UPDATE ticket_actions SET actor=?,attempt_id=NULL,claimed_ms=NULL,slot=NULL
             WHERE id=?",
        )
        .bind(&i.recipient_id.0)
        .bind(&row.id)
        .execute(&mut *self.db)
        .await?;
        let activity = id("activity");
        self.activity(
            &row.id,
            &activity,
            ms,
            json!({
                "kind": "ticket-delegated",
                "recipientId": i.recipient_id,
                "fromBoardId": row.board_id,
                "toBoardId": board,
                "fromStatus": "in-progress",
                "toStatus": "todo",
                "attachmentIds":i.attachment_ids,
                "context": context
            }),
        )
        .await?;
        Ok((row.ticket_key, json!({"activityId":activity})))
    }
}
