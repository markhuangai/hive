use super::*;
use projection::{Row, Status};

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Question {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    expected_attempt_id: Option<String>,
    #[schemars(with = "String")]
    target_agent_id: AgentId,
    question_prompt: String,
    blocking: bool,
}

impl Question {
    pub(crate) const GUIDANCE: &'static str = concat!(
        "Use ticket_question during assignment or review for a reviewed answer from your manager or a sibling team. ",
        "Set targetAgentId to the intended colleague's id from colleagues, questionPrompt to the self-contained request, ",
        "and expectedAttemptId to claimId. Hive routes a specialist's cross-team request through their manager for dispatch. ",
        "Set blocking true when the answer is required, then stop after commit. The approved answer returns to this ticket. ",
        "Use ticket_clarify for direction on the brief or an escalation."
    );
}
#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Dispatch {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    pub(super) assistance_request_id: String,
}
#[derive(sqlx::FromRow)]
struct Request {
    id: String,
    origin: TicketId,
    requester: String,
    router: String,
    receiver: String,
    target: String,
    prompt: String,
    created_ms: i64,
    metadata: String,
    question_key: Option<String>,
    cancelled: bool,
}
struct Route {
    router: String,
    receiver: String,
    kind: &'static str,
}
impl Context<'_> {
    fn route(&self, who: &str, to: &str) -> Result<Route> {
        let sender = self.agent(who)?;
        let target = self.agent(to)?;
        if who == to {
            return Err(Error::Invalid("self-target"));
        }
        if sender.manager_id.as_ref() == Some(&target.id) {
            return Ok(Route {
                router: to.into(),
                receiver: to.into(),
                kind: "to-own-manager",
            });
        }
        let router = self.agent(&self.board(sender)?.owner_agent_id.0)?;
        let receiver = self.agent(&self.board(target)?.owner_agent_id.0)?;
        if receiver.id == router.id
            || router.manager_id.is_none()
            || router.manager_id != receiver.manager_id
        {
            return Err(Error::Invalid("unsupported-route"));
        }
        Ok(Route {
            router: router.id.0.clone(),
            receiver: receiver.id.0.clone(),
            kind: if who == router.id.0 {
                "manager-to-sibling"
            } else {
                "sme-via-manager"
            },
        })
    }
    pub(super) async fn question(&mut self, i: &Question, ms: i64) -> Result<(String, Value)> {
        let row = self.find(&i.ticket_key).await?;
        self.check_request(&row, i.expected_attempt_id.as_deref(), true)
            .await?;
        let who = self.actor().to_owned();
        let Route {
            router,
            receiver,
            kind,
        } = self.route(&who, &i.target_agent_id.0)?;
        let prompt = text(&i.question_prompt, "question-required")?;
        let request = id("assist");
        let mut metadata = json!({
        "id":request,
            "companyId":self.org.company_id,
            "originTicketId":row.id,
            "originTicketKey":row.ticket_key,
            "originBoardId":row.board_id,
            "originKind":if row.status==Status::InReview{"review"}else{"work"},
            "requesterAgentId":who,
            "routingManagerId":router,
            "targetAgentId":i.target_agent_id,
            "receivingBoardId":self.board(self.agent(&receiver)?)?.id,
            "receivingManagerId":receiver,
            "routeKind":kind,
            "blocking":i.blocking,
            "questionPrompt":prompt,
            "status":"pending-dispatch",
            "createdAt":utc(ms)?,
            "operationId":self.op.id
        });
        if i.blocking {
            self.block(&row, &[&request], "question", ms).await?;
            metadata["blockerId"] = json!(self.f.blocker);
        }
        sqlx::query(
            "INSERT INTO assistance(id,origin,requester,router,receiver,target,prompt,
             created_ms,metadata) VALUES(?,?,?,?,?,?,?,?,?)",
        )
        .bind(&request)
        .bind(&row.id)
        .bind(&who)
        .bind(&router)
        .bind(&receiver)
        .bind(&i.target_agent_id.0)
        .bind(&prompt)
        .bind(ms)
        .bind(metadata.to_string())
        .execute(&mut *self.db)
        .await?;
        self.activity(
            &row.id,
            &id("activity"),
            ms,
            json!({
                "kind": "ticket-assistance-requested",
                "assistanceRequestId": request,
                "targetAgentId": i.target_agent_id,
                "routingManagerId": router,
                "receivingManagerId": receiver,
                "blocking": i.blocking
            }),
        )
        .await?;
        let mut extra = json!({"assistanceRequestId":request});
        if kind != "sme-via-manager" {
            let req = self.pending_request(&row, &request).await?;
            extra["questionTicketKey"] = json!(self.send_question(req, ms).await?);
        } else {
            self.enqueue(&row.id, &request, &router, "dispatch", ms)
                .await?;
        }
        Ok((row.ticket_key, extra))
    }
    async fn pending_request(&mut self, row: &Row, id: &str) -> Result<Request> {
        let req: Request = sqlx::query_as(
            "SELECT * FROM assistance WHERE origin=? AND id=? AND question_key IS NULL AND
             cancelled=0",
        )
        .bind(&row.id)
        .bind(id)
        .fetch_optional(&mut *self.db)
        .await?
        .ok_or(Error::Conflict("request-not-pending"))?;

        Ok(req)
    }
    pub(super) async fn dispatch(&mut self, i: &Dispatch, ms: i64) -> Result<(String, Value)> {
        let row = self.find(&i.ticket_key).await?;
        let req = self.pending_request(&row, &i.assistance_request_id).await?;
        if req.router != self.actor() {
            return Err(Error::Denied("wrong-router"));
        }
        let route = self.route(&req.requester, &req.target)?;
        if route.router != req.router || route.receiver != req.receiver {
            return Err(Error::Conflict("route-changed"));
        }
        if let Some(scope) = self.scope {
            if scope.action_id != req.id {
                return Err(Error::Forbidden);
            }
        } else {
            let settled: bool = sqlx::query_scalar(
                "SELECT coalesce((SELECT r.status IN ('failed','cancelled','resolved')
                 FROM ticket_actions a JOIN runtime_attempts r ON r.action_id=a.id
                 AND r.claim_id=a.attempt_id AND r.agent_id=a.actor AND r.slot=a.slot
                 WHERE a.id=? AND a.actor=? AND a.kind='dispatch' AND a.paused=0
                 ORDER BY r.generation DESC LIMIT 1),0)",
            )
            .bind(&req.id)
            .bind(&req.router)
            .fetch_one(&mut *self.db)
            .await?;
            if !settled {
                self.take(Some(&row.ticket_key), "dispatch", Some(&req.id), ms)
                    .await?;
            }
        }
        sqlx::query("DELETE FROM ticket_actions WHERE id=?")
            .bind(&req.id)
            .execute(&mut *self.db)
            .await?;
        let key = self.send_question(req, ms).await?;
        Ok((
            key.clone(),
            json!({"assistanceRequestId":i.assistance_request_id,"questionTicketKey":key}),
        ))
    }
    async fn send_question(&mut self, req: Request, ms: i64) -> Result<String> {
        let board::Opened { key, .. } = self
            .open(
                board::NewTicket {
                    assignee: &req.receiver,
                    requester: &req.requester,
                    body: &req.prompt,
                    brief: None,
                    parent: Some(&req.origin),
                    question: Some((&req.id, &req.target)),
                },
                ms,
            )
            .await?;
        let q = self.find(&key).await?;
        sqlx::query(
            "UPDATE assistance SET question_key=?,metadata=json_set(metadata,'$.status',
             'dispatched','$.questionTicketId',?,'$.questionTicketKey',?,'$.dispatchedAt',
             ?,'$.dispatchedByAgentId',?) WHERE id=?",
        )
        .bind(&key)
        .bind(&q.id)
        .bind(&key)
        .bind(utc(ms)?)
        .bind(self.actor().to_owned())
        .bind(&req.id)
        .execute(&mut *self.db)
        .await?;
        self.activity(
            &req.origin,
            &id("activity"),
            ms,
            json!({
                "kind": "ticket-question-dispatched",
                "assistanceRequestId": req.id,
                "questionTicketId": q.id,
                "questionTicketKey": key,
                "receivingManagerId": req.receiver
            }),
        )
        .await?;
        Ok(key)
    }
    pub(super) async fn deliver(
        &mut self,
        q: &Row,
        revision: &str,
        n: i64,
        result: &str,
        ms: i64,
    ) -> Result<String> {
        let req: Request = sqlx::query_as("SELECT * FROM assistance WHERE question_key=?")
            .bind(&q.ticket_key)
            .fetch_one(&mut *self.db)
            .await?;
        let origin: Row = sqlx::query_as("SELECT * FROM ticket_rows WHERE id=?")
            .bind(&req.origin)
            .fetch_one(&mut *self.db)
            .await?;
        self.f.origin = origin.id.0.clone();
        self.f.stage = "delivery";
        let delivery = id("deliv");
        self.f.delivery = delivery.clone();
        let mut data = json!({
        "id":delivery,
            "companyId":self.org.company_id,
            "questionTicketId":q.id,
            "questionTicketKey":q.ticket_key,
            "originTicketId":origin.id,
            "originTicketKey":origin.ticket_key,
            "revisionId":revision,
            "revisionNumber":n,
            "answer":result,
            "evidence":[],
            "answeredByAgentId":q.assignee_id,
            "approvedBy":self.identity(self.actor())?,
            "deliveredAt":utc(ms)?,
            "operationId":self.op.id
        });
        let status = self.release(&origin, &req.id, ms).await?;
        if !self.f.blocker.is_empty() {
            data["blockerId"] = json!(self.f.blocker);
        }
        sqlx::query("INSERT INTO deliveries VALUES(?,?,?,?)")
            .bind(&delivery)
            .bind(&req.id)
            .bind(revision)
            .bind(data.to_string())
            .execute(&mut *self.db)
            .await?;
        self.message(&origin.id, q.assignee_id.clone(), result, ms)
            .await?;
        self.activity(
            &origin.id,
            &id("activity"),
            ms,
            json!({
                "kind": "ticket-answer-delivered",
                "questionTicketId": q.id,
                "questionTicketKey": q.ticket_key,
                "deliveryId": delivery,
                "remainingBlockers": self.f.after_count,
                "toStatus": status
            }),
        )
        .await?;
        Ok(delivery)
    }
    pub(super) async fn assistance(&mut self, row: &Row, data: &mut Value) -> Result<()> {
        let mut requests = vec![];
        let mut deliveries = vec![];
        let blockers = data["blockers"].as_array_mut().ok_or(Error::Corrupt)?;
        for r in sqlx::query_as::<_, Request>(
            "SELECT * FROM assistance WHERE origin=? ORDER BY created_ms,tie_order",
        )
        .bind(&row.id)
        .fetch_all(&mut *self.db)
        .await?
        {
            let mut item = parse(&r.metadata)?;
            let delivery: Option<String> =
                sqlx::query_scalar("SELECT detail FROM deliveries WHERE request_id=?")
                    .bind(&r.id)
                    .fetch_optional(&mut *self.db)
                    .await?;
            if r.cancelled {
                item["status"] = json!("cancelled");
            }
            if let Some(id) = item.get("blockerId") {
                let mut blocker = json!({
                "id":id,
                    "kind":"question",
                    "companyId":self.org.company_id,
                    "ticketId":row.id,
                    "assistanceRequestId":r.id,
                    "targetAgentId":r.target,
                    "routingManagerId":r.router,
                    "receivingManagerId":r.receiver,
                    "status":if delivery.is_some()||r.cancelled{"resolved"}else{"open"},
                    "createdAt":utc(r.created_ms)?
                });
                if let Some(key) = r.question_key {
                    blocker["questionTicketKey"] = json!(key);
                    blocker["questionTicketId"] = item["questionTicketId"].clone();
                }
                blockers.push(blocker);
            }
            if let Some(d) = delivery {
                deliveries.push(parse(&d)?)
            }
            requests.push(item);
        }
        data["assistanceRequests"] = json!(requests);
        data["deliveries"] = json!(deliveries);
        Ok(())
    }
    pub(super) async fn reconcile_dispatch(&mut self, ms: i64) -> Result<()> {
        for req in sqlx::query_as::<_, Request>(
            "SELECT * FROM assistance WHERE question_key IS NULL AND cancelled=0",
        )
        .fetch_all(&mut *self.db)
        .await?
        {
            if self
                .route(&req.requester, &req.target)
                .is_ok_and(|route| route.router == req.router && route.receiver == req.receiver)
            {
                continue;
            }
            let row: Row = sqlx::query_as("SELECT * FROM ticket_rows WHERE id=?")
                .bind(&req.origin)
                .fetch_one(&mut *self.db)
                .await?;
            sqlx::query("UPDATE assistance SET cancelled=1 WHERE id=?")
                .bind(&req.id)
                .execute(&mut *self.db)
                .await?;
            sqlx::query("DELETE FROM ticket_actions WHERE id=?")
                .bind(&req.id)
                .execute(&mut *self.db)
                .await?;
            self.f.action = req.id.clone();
            self.release(&row, &req.id, ms).await?;
            self.f.ticket = row.id.0;
            self.selected("organization.edit", "dispatch-cancelled");
        }
        Ok(())
    }
}
