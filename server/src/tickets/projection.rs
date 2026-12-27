use super::*;

#[derive(Clone, Copy, PartialEq, sqlx::Type)]
#[sqlx(type_name = "TEXT", rename_all = "kebab-case")]
pub(super) enum Status {
    Todo,
    InProgress,
    Waiting,
    InReview,
    Done,
}
impl Status {
    pub fn label(self) -> &'static str {
        match self {
            Self::Todo => "todo",
            Self::InProgress => "in-progress",
            Self::Waiting => "waiting",
            Self::InReview => "in-review",
            Self::Done => "done",
        }
    }
}
#[derive(sqlx::FromRow)]
pub(super) struct Row {
    pub id: TicketId,
    pub ticket_key: String,
    number: i64,
    issuer_id: String,
    pub board_id: String,
    pub requester_id: String,
    pub assignee_id: String,
    pub parent_id: Option<TicketId>,
    pub kind: String,
    pub status: Status,
    pub ready_ms: i64,
    updated_ms: i64,
    pub brief: Option<String>,
    pub attempt_id: Option<String>,
    claimed_ms: Option<i64>,
    opening_id: String,
    opening_body: String,
    pub message_count: i64,
    latest_ms: i64,
    pub activity_count: i64,
}
impl Row {
    pub fn active(&self) -> bool {
        self.status == Status::InProgress
    }
    pub fn thread(&self, org: &Organization) -> bool {
        self.issuer_id == org.board_id.0 && self.parent_id.is_none()
    }
    pub(super) fn root_owner_work(&self, org: &Organization, owner_id: &str) -> bool {
        self.thread(org)
            && self.kind == "work"
            && self.requester_id == owner_id
            && self.assignee_id == org.root_agent_id.0
    }
}
#[derive(sqlx::FromRow)]
struct Message {
    id: String,
    position: i64,
    owner_id: Option<String>,
    agent_id: Option<String>,
    body: String,
    sent_ms: i64,
    operation_id: String,
}
#[derive(sqlx::FromRow)]
struct History {
    id: String,
    position: i64,
    actor: String,
    at_ms: i64,
    operation_id: String,
    detail: String,
}

impl Context<'_> {
    pub(super) async fn find(&mut self, key: &str) -> Result<Row> {
        let row = sqlx::query_as::<_, Row>(
            "SELECT * FROM ticket_rows WHERE company_id=? AND ticket_key=?",
        )
        .bind(&self.org.company_id.0)
        .bind(key)
        .fetch_optional(&mut *self.db)
        .await?
        .ok_or(Error::Missing)?;
        self.observe(&row);
        Ok(row)
    }
    fn observe(&mut self, row: &Row) {
        self.f.ticket.clone_from(&row.id.0);
        self.f.key.clone_from(&row.ticket_key);
        self.f.board.clone_from(&row.board_id);
        self.f.assignee.clone_from(&row.assignee_id);
        self.f.after = row.status.label();
        self.f.ready_ms = row.ready_ms;
        self.f.messages = row.message_count;
        self.f.activities = row.activity_count;
        self.f.attempt.clear();
        if let Some(attempt) = &row.attempt_id {
            self.f.attempt.clone_from(attempt);
        }
    }
    async fn allowed(&mut self, row: &Row) -> Result<bool> {
        if self.owner()
            || self.actor() == row.requester_id
            || self.actor() == row.assignee_id
            || self.root() && row.thread(self.org)
            || self
                .agent(&row.assignee_id)?
                .manager_id
                .as_ref()
                .is_some_and(|a| a.0 == self.actor())
        {
            return Ok(true);
        }
        let who = self.actor().to_owned();
        Ok(sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM ticket_activity WHERE ticket_id=? AND actor=? AND
             json_extract(detail,'$.kind') IN ('ticket-created','ticket-delegated',
             'ticket-clarification-advanced','ticket-clarification-resolved') UNION ALL
             SELECT 1 FROM ticket_actions WHERE ticket_id=? AND actor=?)",
        )
        .bind(&row.id)
        .bind(&who)
        .bind(&row.id)
        .bind(&who)
        .fetch_one(&mut *self.db)
        .await?)
    }
    async fn summary(&mut self, row: &Row) -> Result<Value> {
        let issuer = self
            .org
            .boards
            .iter()
            .find(|b| b.id.0 == row.issuer_id)
            .ok_or(Error::Corrupt)?;
        if row.ticket_key != format!("{}-{}", issuer.prefix, row.number)
            || !valid_id(&row.id.0, "ticket-")
            || !valid_id(&row.opening_id, "msg-")
            || row.activity_count < 1
            || row.message_count < 1
            || message_text(&row.opening_body).is_empty()
            || !self.org.boards.iter().any(|b| b.id.0 == row.board_id)
        {
            return Err(Error::Corrupt);
        }
        let mut next = self.identity(&row.assignee_id)?;
        let state = match row.status {
            Status::Todo => json!({"status":"todo"}),
            Status::InProgress => {
                let attempt = row
                    .attempt_id
                    .as_ref()
                    .filter(|id| valid_id(id, "activity-"))
                    .ok_or(Error::Corrupt)?;
                if row.thread(self.org) && row.assignee_id == self.org.root_agent_id.0 {
                    // A named brief question and its answer are visible conversation messages,
                    // but neither changes whose turn it is in the ordinary Root conversation.
                    let last: Option<(i64, Option<String>)> = sqlx::query_as(
                        "SELECT m.position,m.agent_id FROM ticket_messages m WHERE m.ticket_id=?
                         AND NOT EXISTS(SELECT 1 FROM clarifications c
                            WHERE c.ticket_id=m.ticket_id AND c.route='brief' AND c.owner_key IS NULL
                            AND json_type(c.hops,'$[0].questionMessageId')='text'
                            AND m.id IN (c.hops->>'$[0].questionMessageId',c.resolution->>'$.sourceMessageId'))
                         ORDER BY m.position DESC LIMIT 1",
                    )
                    .bind(&row.id)
                    .fetch_optional(&mut *self.db)
                    .await?;
                    if let Some((position, Some(agent))) = last
                        && agent == row.assignee_id
                    {
                        let count: Option<i64> = sqlx::query_scalar(
                            "SELECT detail->>'$.messageCountAtClaim' FROM ticket_activity
                             WHERE id=? AND ticket_id=?",
                        )
                        .bind(attempt)
                        .bind(&row.id)
                        .fetch_one(&mut *self.db)
                        .await?;
                        if count.is_none_or(|n| position > n) {
                            next = Actor::Owner;
                        }
                    }
                }
                json!({
                    "status": "in-progress",
                    "claimedAt": utc(row.claimed_ms.ok_or(Error::Corrupt)?)?,
                    "claimedByAgentId": row.assignee_id,
                    "executionAttemptId": attempt
                })
            }
            Status::Waiting => {
                let (s, a) = self.waiting(row).await?;
                next = a;
                s
            }
            Status::Done | Status::InReview => {
                self.review_state(row, &mut next, row.updated_ms).await?
            }
        };
        let created = utc(row.ready_ms)?;
        let mut data = json!({"id":row.id,"key":row.ticket_key,"number":row.number,"companyId":self.org.company_id,"boardId":row.board_id,
 "kind":row.kind,"state":state,"requester":self.identity(&row.requester_id)?,"assigneeAgentId":row.assignee_id,"nextActor":next,
 "openingMessage":row.opening_body,"openingMessageId":row.opening_id,"messageCount":row.message_count,"activityCount":row.activity_count,
 "originalReadyAt":created,"createdAt":created,"updatedAt":utc(row.updated_ms.max(row.latest_ms))?});
        if let Some(link) = self.owner_link(row).await? {
            let mut edge = json!({
                "ticketId":link.origin_id,
                "ticketKey":link.origin_key,
                "clarificationId":link.clarification_id
            });
            if self.owner() {
                edge["handoff"] = self.owner_handoff_status(&link).await?;
            }
            data["escalationLink"] = edge;
        }
        if let Some(brief) = &row.brief {
            data["brief"] = parse(brief)?;
        }
        Ok(data)
    }

    pub(super) async fn list(&mut self, board: Option<&BoardId>) -> Result<Value> {
        let rows = if let Some(board) = board {
            if !self.org.boards.iter().any(|b| b.id == *board) {
                return Err(Error::Missing);
            }
            sqlx::query_as::<_, Row>(
                "SELECT * FROM ticket_rows WHERE company_id=? AND board_id=? ORDER BY ready_ms,
             number,ticket_key,id",
            )
            .bind(&self.org.company_id.0)
            .bind(&board.0)
            .fetch_all(&mut *self.db)
            .await?
        } else {
            sqlx::query_as::<_, Row>(
                "SELECT * FROM ticket_rows WHERE company_id=? AND (issuer_id=? OR EXISTS (SELECT 1 FROM root_commissions c WHERE c.ticket_id=ticket_rows.id)) AND parent_id IS
             NULL ORDER BY number,ticket_key",
            )
            .bind(&self.org.company_id.0)
            .bind(&self.org.board_id.0)
            .fetch_all(&mut *self.db)
            .await?
        };
        let mut tickets = vec![];
        let mut selected = vec![];
        for row in rows {
            if self.allowed(&row).await? {
                tickets.push(self.summary(&row).await?);
                selected.push(row);
            }
        }
        self.f.parts = tickets.len();
        for (n, row) in selected.iter().enumerate() {
            self.f.part = n + 1;
            self.observe(row);
            if board.is_some() {
                self.selected("ticket.board", "ready-order")
            } else {
                self.selected("ticket.list", "issued-order")
            }
        }
        Ok(json!({"tickets":tickets}))
    }
    pub(super) async fn teams(&mut self) -> Result<Value> {
        if !self.owner() {
            return Err(Error::Forbidden);
        }
        let mut agents = Vec::new();
        for agent in &self.org.agents {
            let id = &agent.id.0;
            let mut work = self.work_projection(id, true).await?;
            let latest: Option<(String,String,i64)> = sqlx::query_as(
                "SELECT ticket_key,kind,at_ms FROM (
                   SELECT t.ticket_key,json_extract(h.detail,'$.kind') kind,h.at_ms,h.position
                   FROM ticket_activity h JOIN tickets t ON t.id=h.ticket_id
                   WHERE h.actor=? AND t.company_id=?
                   UNION ALL
                   SELECT t.ticket_key,'reply',m.sent_ms,m.position
                   FROM ticket_messages m JOIN tickets t ON t.id=m.ticket_id
                   WHERE m.agent_id=? AND t.company_id=? AND NOT EXISTS
                   (SELECT 1 FROM ticket_activity a WHERE a.operation_id=m.operation_id AND a.actor=m.agent_id)
                 ) ORDER BY at_ms DESC,position DESC,ticket_key DESC LIMIT 1")
                .bind(id).bind(&self.org.company_id.0).bind(id).bind(&self.org.company_id.0)
                .fetch_optional(&mut *self.db).await?;
            if let Some((key, kind, at)) = latest {
                work["latest"] = json!({"key":key,"kind":kind,"at":utc(at)?});
            }
            work["agentId"] = json!(id);
            agents.push(work);
        }
        Ok(json!({"organization":self.org,"agents":agents}))
    }

    pub(super) async fn work(&mut self, agent: &str) -> Result<Value> {
        self.work_projection(agent, false).await
    }

    async fn work_projection(&mut self, agent: &str, teams: bool) -> Result<Value> {
        let actor = if agent == "owner" {
            self.principal.owner_id().to_owned()
        } else {
            agent.into()
        };
        if !self.owner() && actor != self.actor() {
            return Err(Error::Forbidden);
        }
        let target = self.capacity(&actor)?;
        let (profile, mut manual_items) = (self.start_work_info(&actor).await?, Vec::new());
        let mut now = vec![];
        let mut working = vec![];
        let mut ready = vec![];
        let mut waiting = vec![];
        let queue = self.queue(&actor).await?;
        self.f.parts = queue.len();
        self.f.capacity = target;
        self.f.occupied = queue.iter().filter(|a| a.slot.is_some()).count() as i64;
        for (n, a) in queue.iter().enumerate() {
            let row = self.find(&a.ticket_key).await?;
            let mut item = self.summary(&row).await?;
            item["actionKind"] = json!(a.kind);
            item["actionId"] = json!(a.id);
            // Match the full ticket detail order, including resolved requests. A
            // manager's filtered queue can contain only a subset in a different order.
            if self.owner() && !teams {
                let numbering = match a.kind.as_str() {
                    "clarification" => Some(
                        "SELECT n FROM (SELECT id,row_number() OVER (ORDER BY created_ms,tie_order) n
                         FROM clarifications WHERE ticket_id=?) WHERE id=?",
                    ),
                    "dispatch" => Some(
                        "SELECT n FROM (SELECT id,row_number() OVER (ORDER BY created_ms,tie_order) n
                         FROM assistance WHERE origin=?) WHERE id=?",
                    ),
                    _ => None,
                };
                if let Some(query) = numbering {
                    let number: i64 = sqlx::query_scalar(query)
                        .bind(&row.id)
                        .bind(&a.id)
                        .fetch_one(&mut *self.db)
                        .await?;
                    item["actionNumber"] = json!(number);
                }
            }
            item["readyAt"] = json!(utc(a.ready_ms)?);
            if let Some(attempt) = &a.attempt_id {
                item["attemptId"] = json!(attempt);
            }
            let (manual, eligible) = self.start_work_item(&actor, a, &mut item).await?;
            if let Some(manual) = manual {
                manual_items.push(manual);
            }
            let ready_for_queue = !a.paused && eligible;
            if a.kind == "review" {
                let position = (ready_for_queue && a.slot.is_none()).then_some(ready.len() + 1);
                self.revisions(&row, &mut item, position).await?;
            }
            if a.paused {
                let blockers: Vec<(String, Option<String>)> = sqlx::query_as(
                    "SELECT b.kind,coalesce(r.question_key,c.ticket_key) FROM ticket_blockers b
                     LEFT JOIN assistance r ON r.id=b.subject
                     LEFT JOIN tickets c ON b.kind='child' AND c.id=b.subject
                     WHERE b.ticket_id=? AND b.resolved_ms IS NULL ORDER BY b.created_ms,b.tie_order",
                )
                .bind(&row.id)
                .fetch_all(&mut *self.db)
                .await?;
                item["waitKind"] =
                    json!(blockers.first().map_or("clarification", |b| b.0.as_str()));
                item["waitKey"] = json!(
                    blockers
                        .first()
                        .and_then(|b| b.1.as_ref())
                        .unwrap_or(&row.ticket_key)
                );
                item["blockerCount"] = json!(blockers.len());
                waiting.push(item)
            } else if a.slot.is_some() {
                // Retained slots can outlive a run or an ordinary reply. Use the
                // same already-projected handling decision as Work and History.
                if teams && item["readiness"]["status"] == "running" {
                    working.push(a.id.as_str());
                }
                now.push(item)
            } else if ready_for_queue {
                ready.push(item)
            }
            self.f.part = n + 1;
            self.f.ready_ms = a.ready_ms;
            self.f.action = a.id.clone();
            self.f.attempt = a.attempt_id.clone().unwrap_or_default();
            self.f.slot = a.slot.unwrap_or_default();
            self.selected("ticket.work", "action-order");
        }
        let submissions = sqlx::query_as::<_,Row>(
            "SELECT * FROM ticket_rows WHERE company_id=? AND assignee_id=? AND
              (status='in-review' OR (status='waiting' AND EXISTS
                (SELECT 1 FROM ticket_actions a WHERE a.ticket_id=ticket_rows.id AND a.kind='review')))
              ORDER BY ready_ms,number,ticket_key")
            .bind(&self.org.company_id.0).bind(&actor).fetch_all(&mut *self.db).await?;
        for row in submissions {
            let mut item = self.summary(&row).await?;
            item["actionKind"] = json!("review");
            item["actionId"] = json!(row.id);
            item["waitKind"] = json!("review");
            item["waitKey"] = json!(row.ticket_key);
            item["blockerCount"] = json!(0);
            waiting.push(item);
        }
        let active = now.len() as i64;
        self.f.occupied = active;
        let mut result = json!({
            "now":now,
            "next":ready.first(),
            "queue":ready,
            "waiting":waiting,
            "active":active,
            "target":target,
            "draining":active>target
        });
        if teams {
            result["workingActionIds"] = json!(working);
        }
        if actor != self.principal.owner_id() {
            let fields = result.as_object_mut().ok_or(Error::Corrupt)?;
            fields.extend(profile.as_object().ok_or(Error::Corrupt)?.clone());
            fields.insert("manual".into(), json!(manual_items));
        }
        Ok(result)
    }
    pub(super) async fn reply_locked(&mut self, row: &Row) -> Result<bool> {
        if !self.owner() || !row.thread(self.org) {
            return Ok(false);
        }
        Ok(
            sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM claimed_ticket_work WHERE ticket_id=?)",
            )
            .bind(&row.id)
            .fetch_one(&mut *self.db)
            .await?,
        )
    }

    pub(super) async fn detail(&mut self, row: &Row) -> Result<Value> {
        if !self.allowed(row).await? {
            return Err(Error::Forbidden);
        }
        let ticket = self.summary(row).await?;
        let edge = &ticket["escalationLink"];
        let handoff = &edge["handoff"];
        if self.owner()
            && let (
                Some(origin),
                Some(clarification),
                Some(claim),
                Some(attempt),
                Some(generation),
                Some(status),
            ) = (
                edge["ticketKey"].as_str(),
                edge["clarificationId"].as_str(),
                handoff["claimId"].as_str(),
                handoff["attemptId"].as_str(),
                handoff["generation"].as_i64(),
                handoff["status"].as_str(),
            )
        {
            crate::diagnostics::runtime_event!(self.op, tracing::Level::INFO,
                event="runtime.history", rule="linked-owner", stage="selection", outcome="selected",
                companyId=%self.org.company_id.0, ownerId=self.principal.owner_id(),
                operationId=%self.op.id, ticketKey=origin, requestedKey=%row.ticket_key,
                clarificationId=clarification, expectedAttemptId=claim,
                executionAttemptId=attempt, generation, status);
        }
        let mut messages = vec![];
        for m in sqlx::query_as::<_, Message>(
            "SELECT * FROM ticket_messages WHERE ticket_id=? ORDER BY position",
        )
        .bind(&row.id)
        .fetch_all(&mut *self.db)
        .await?
        {
            if m.position != messages.len() as i64 + 1
                || !valid_id(&m.id, "msg-")
                || Uuid::parse_str(&m.operation_id).is_err()
                || message_text(&m.body).is_empty()
            {
                return Err(Error::Corrupt);
            }
            let actor =
                self.identity(m.owner_id.or(m.agent_id).as_deref().ok_or(Error::Corrupt)?)?;
            messages.push(json!({
                "id":m.id,
                "sequence":m.position,
                "ticketId":row.id,
                "actor":actor,
                "operationId":m.operation_id,
                "body":m.body,
                "createdAt":utc(m.sent_ms)?
            }));
        }
        let mut activities = vec![];
        let mut required_keys = vec![];
        let mut last_request = None;
        for h in sqlx::query_as::<_, History>(
            "SELECT * FROM ticket_activity WHERE ticket_id=? ORDER BY position",
        )
        .bind(&row.id)
        .fetch_all(&mut *self.db)
        .await?
        {
            if h.position != activities.len() as i64 + 1
                || !valid_id(&h.id, "activity-")
                || Uuid::parse_str(&h.operation_id).is_err()
            {
                return Err(Error::Corrupt);
            }
            let mut detail = parse(&h.detail)?;
            detail
                .as_object_mut()
                .ok_or(Error::Corrupt)?
                .remove("messageCountAtClaim");
            detail["id"] = json!(h.id);
            detail["ticketId"] = json!(row.id);
            detail["sequence"] = json!(h.position);
            detail["actor"] = json!(self.identity(&h.actor)?);
            detail["at"] = json!(utc(h.at_ms)?);
            detail["operationId"] = json!(h.operation_id);
            // Child requests from one actor and operation form one stage. Build
            // this index before paging so it survives long approval histories.
            if detail["kind"] == "ticket-child-requested" {
                let request = (h.actor, h.operation_id);
                if last_request.as_ref() != Some(&request) {
                    required_keys.clear();
                    last_request = Some(request);
                }
                required_keys.push(detail["childTicketKey"].clone());
            }
            activities.push(detail);
        }
        let mut data = json!({"ticket":ticket,"messages":messages,"activities":activities});
        if self.reply_locked(row).await? {
            data["replyLocked"] = json!(true);
        }
        if !required_keys.is_empty() {
            data["requiredChildKeys"] = json!(required_keys);
        }
        if self.owner()
            && let Some(edge) = data["ticket"].get("escalationLink")
            && let Some(handoff) = edge.get("handoff")
        {
            crate::diagnostics::runtime_event!(self.op,tracing::Level::INFO,event="runtime.history",
                rule="linked-owner",ownerId=self.principal.owner_id(),companyId=%self.org.company_id.0,
                operationId=%self.op.id,requestedKey=%row.ticket_key,ticketKey=edge["ticketKey"].as_str(),
                originTicketId=edge["ticketId"].as_str(),clarificationId=edge["clarificationId"].as_str(),
                expectedAttemptId=handoff["claimId"].as_str(),executionAttemptId=handoff["attemptId"].as_str(),
                generation=handoff["generation"].as_i64(),outcome=handoff["status"].as_str().unwrap_or("unknown"));
        }

        if self.owner()
            && let Some(readiness) =
                super::start::readiness_for(self.db, None, Some(&row.ticket_key))
                    .await
                    .map_err(super::start::ticket_error)?
        {
            data["readiness"] = readiness;
        }
        if row.kind=="work" && let Some(progress)=sqlx::query_scalar::<_,String>(
            "SELECT data FROM work_progress p WHERE ticket_id=? AND (? OR EXISTS(
              SELECT 1 FROM ticket_actions a WHERE a.ticket_id=p.ticket_id AND a.actor=? AND a.attempt_id IS NOT NULL))")
            .bind(&row.id).bind(self.owner()).bind(self.actor().to_owned()).fetch_optional(&mut *self.db).await? {
            data["progress"]=parse(&progress)?;
        }
        let relations = sqlx::query_as::<_, Row>(
            "SELECT * FROM ticket_rows WHERE company_id=? AND (id=? OR parent_id=?) ORDER
             BY ready_ms,number,ticket_key",
        )
        .bind(&self.org.company_id.0)
        .bind(&row.parent_id)
        .bind(&row.id)
        .fetch_all(&mut *self.db)
        .await?;
        let mut children = vec![];
        for link in relations {
            if Some(&link.id) == row.parent_id.as_ref() {
                if self.allowed(&link).await? {
                    data["parent"] = self.summary(&link).await?;
                }
            } else if self.allowed(&link).await? {
                let (detail, returned): (String, Option<String>) = sqlx::query_as(
                    "SELECT detail, (SELECT decision->>'$.outcome' FROM review_rows
                      WHERE ticket_id=a.ticket_id ORDER BY number DESC LIMIT 1)
                     FROM ticket_activity a WHERE ticket_id=? AND position=1",
                )
                .bind(&link.id)
                .fetch_one(&mut *self.db)
                .await?;
                let mut child =
                    json!({"ticket":self.summary(&link).await?,"origin":parse(&detail)?["origin"]});
                if link.status == Status::Todo && returned.as_deref() == Some("changes-requested") {
                    child["changesRequested"] = json!(true);
                }
                if link.kind == "work"
                    && link.status == Status::Done
                    && (self.owner() || self.actor() == link.requester_id)
                {
                    let revision = &child["ticket"]["state"]["approvedRevisionId"];
                    // Eight children can share a launch page. Keep large sources out
                    // of both native prompts and MCP's duplicated JSON responses.
                    let compact = self.reserved_action.is_some()
                        || self.scope.is_some()
                        || self.op.transport == "mcp";
                    let (result,evidence,files):(String,Option<String>,String)=sqlx::query_as(
                        "SELECT r.result,CASE WHEN ? AND length(CAST(r.evidence AS BLOB)) > 8192
                            THEN NULL ELSE r.evidence END, (SELECT json_group_array(json_object(
                            'id',f.id,'name',f.name,'size',f.size,'digest',f.digest))
                            FROM json_each(a.detail,'$.attachmentIds') x JOIN ticket_attachments f
                            ON f.id=x.value AND f.ticket_key=?)
                         FROM revisions r JOIN ticket_activity a ON a.ticket_id=r.ticket_id
                            AND a.detail->>'$.kind'='ticket-submitted' AND a.detail->>'$.revisionId'=r.id
                         WHERE r.ticket_id=? AND r.id=?")
                        .bind(compact).bind(&link.ticket_key).bind(&link.id).bind(revision.as_str().ok_or(Error::Corrupt)?)
                        .fetch_one(&mut *self.db).await?;
                    let mut work = json!({"result":result,"attachments":parse(&files)?});
                    if let Some(evidence) = evidence {
                        work["evidence"] = parse(&evidence)?;
                    } else {
                        work["evidenceCursor"] = json!({"revisionId":revision,"offset":0});
                    }
                    child["approvedWork"] = work;
                }
                children.push(child);
            }
        }
        self.revisions(row, &mut data, None).await?;
        self.directions(row, &mut data).await?;
        self.assistance(row, &mut data).await?;
        let waits = sqlx::query_as::<_,(String,String,i64,Option<i64>)>(
            "SELECT b.id,c.ticket_key,b.created_ms,b.resolved_ms FROM ticket_blockers b
             JOIN tickets c ON c.id=b.subject WHERE b.ticket_id=? AND b.kind='child' ORDER BY b.tie_order")
            .bind(&row.id).fetch_all(&mut *self.db).await?;
        for (id, key, created, resolved) in waits {
            let mut blocker = json!({"kind":"child","id":id,"childTicketKey":key,
                "ticketId":row.id,"companyId":self.org.company_id,"createdAt":utc(created)?,
                "status":if resolved.is_some() {"resolved"} else {"open"}});
            if let Some(at) = resolved {
                blocker["resolvedAt"] = json!(utc(at)?);
            }
            data["blockers"]
                .as_array_mut()
                .ok_or(Error::Corrupt)?
                .push(blocker);
        }
        data["children"] = json!(children);
        Ok(data)
    }

    pub(super) async fn child_evidence(
        &mut self,
        detail: &Value,
        cursor: &EvidenceCursor,
    ) -> Result<Value> {
        // A cursor conveys no permission. Match it against this reader's current
        // approved revision on this parent, before paging the child summaries.
        let child = detail["children"]
            .as_array()
            .ok_or(Error::Corrupt)?
            .iter()
            .find(|child| {
                child["approvedWork"]["evidenceCursor"]["revisionId"] == cursor.revision_id
            })
            .ok_or(Error::Forbidden)?;
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT item.value FROM revisions r, json_each(r.evidence) item
             WHERE r.ticket_id=? AND r.id=? ORDER BY item.key LIMIT 26 OFFSET ?",
        )
        .bind(child["ticket"]["id"].as_str().ok_or(Error::Corrupt)?)
        .bind(&cursor.revision_id)
        .bind(cursor.offset)
        .fetch_all(&mut *self.db)
        .await?;
        if rows.is_empty() {
            return Err(Error::Invalid("invalid-evidence-cursor"));
        }
        let mut out = json!({
            "ticketKey":detail["ticket"]["key"],"childTicketKey":child["ticket"]["key"],
            "approvedRevisionId":cursor.revision_id
        });
        let mut items = Vec::new();
        let mut bytes = 0;
        for row in rows {
            bytes += row.len();
            // Keep a single long link intact and guarantee forward progress.
            if items.len() == 25 || (!items.is_empty() && bytes > 72 * 1024) {
                out["nextEvidenceCursor"] = json!({
                    "revisionId":cursor.revision_id,"offset":cursor.offset as usize + items.len()
                });
                break;
            }
            items.push(parse(&row)?);
        }
        self.f.evidence = items.len();
        out["evidence"] = Value::Array(items);
        Ok(out)
    }
}

// Apply pagination only after the principal-specific projection has removed private material.
pub(super) fn history(detail: &mut Value, page: u32) {
    const LIMIT: usize = 8;
    if let Some(opening) = detail["messages"].get(0).cloned() {
        detail["openingRequest"] = opening;
    }
    if let Some(direction) = detail["messages"].as_array().and_then(|items| {
        items
            .iter()
            .rev()
            .find(|item| item["actor"]["kind"] == "owner")
    }) {
        detail["latestOwnerDirection"] = direction.clone();
    }
    if let Some(handoff) = detail["activities"].as_array().and_then(|items| {
        items
            .iter()
            .rev()
            .find(|item| item["kind"] == "ticket-delegated")
    }) {
        detail["latestDelegation"] = handoff.clone();
    }
    // A later upload with the same name need not be part of the returned revision.
    if detail["ticket"]["kind"] == "work"
        && let Some(revision) = detail["revisions"]
            .as_array()
            .and_then(|items| items.last())
        && revision["reviewStatus"] == "changes-requested"
        && let Some(ids) = detail["activities"].as_array().and_then(|items| {
            items.iter().rev().find(|event| {
                event["kind"] == "ticket-submitted" && event["revisionId"] == revision["id"]
            })?["attachmentIds"]
                .as_array()
        })
    {
        detail["returnedWork"] = json!({"revision":revision["revision"],"attachmentIds":ids});
    }
    if let Some(feedback) = detail["revisions"].as_array().and_then(|items| {
        items
            .iter()
            .rev()
            .find_map(|item| item["decision"].get("feedback"))
    }) {
        detail["latestReviewFeedback"] = feedback.clone();
    }
    if let Some(clarifications) = detail["clarifications"].as_array() {
        // Questions can be answered out of order. Activity position orders decisions
        // even when their timestamps coincide or they fall outside this page.
        detail["latestResolution"] = detail["activities"]
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .rev()
                    .find(|item| item["kind"] == "ticket-clarification-resolved")
            })
            .and_then(|event| {
                clarifications
                    .iter()
                    .find(|c| c["id"] == event["clarificationId"])
            })
            .and_then(|item| item.get("resolution"))
            .cloned()
            .unwrap_or(Value::Null);
    }
    let mut more = false;
    for field in [
        "messages",
        "activities",
        "revisions",
        "clarifications",
        "children",
        "assistanceRequests",
        "deliveries",
    ] {
        if let Some(items) = detail.get_mut(field).and_then(Value::as_array_mut) {
            let end = items
                .len()
                .saturating_sub((page as usize).saturating_mul(LIMIT));
            let start = end.saturating_sub(LIMIT);
            more |= start > 0;
            items.truncate(end);
            items.drain(..start);
        }
    }
    if more {
        detail["nextHistoryPage"] = json!(page.saturating_add(1));
    }
}

#[test]
fn returned_work_uses_only_submitted_ids_before_history_paging() {
    let mut detail = json!({
        "ticket":{"kind":"work"},
        "revisions":[{"id":"second","revision":2,"reviewStatus":"changes-requested"}],
        "attachments":[{"id":"a","name":"report.md"},{"id":"b","name":"report.md"},{"id":"c","name":"report.md"}],
        "activities":[
            {"kind":"ticket-submitted","revisionId":"first","attachmentIds":["a"]},
            {"kind":"ticket-submitted","revisionId":"second","attachmentIds":["b"]}
        ]
    });
    detail["activities"]
        .as_array_mut()
        .unwrap()
        .extend(vec![json!({"kind":"other"}); 9]);
    history(&mut detail, 0);
    assert_eq!(
        detail["returnedWork"],
        json!({"revision":2,"attachmentIds":["b"]})
    );
}
