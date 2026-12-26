use super::*;
use projection::{Row, Status};

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Submit {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    expected_attempt_id: String,
    result: String,
    #[serde(default)]
    evidence: Vec<Evidence>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schemars(with = "Vec<String>")]
    attachment_ids: Vec<Uuid>,
}
#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Evidence {
    Note { body: String },
    Link { label: String, url: String },
}
impl Evidence {
    fn validate(&self) -> Result<Value> {
        self.validate_with_id(&id("ev"))
    }
    fn validate_with_id(&self, id: &str) -> Result<Value> {
        match self {
            Self::Note { body } => {
                Ok(json!({"kind":"note","id":id,"body":text(body,"empty-note")?}))
            }
            Self::Link { label, url } => {
                let parsed =
                    url::Url::parse(url.trim()).map_err(|_| Error::Invalid("invalid-url"))?;
                if !matches!(parsed.scheme(), "http" | "https")
                    || parsed.host().is_none()
                    || !parsed.username().is_empty()
                    || parsed.password().is_some()
                {
                    return Err(Error::Invalid("invalid-url"));
                }
                Ok(
                    json!({"kind":"link","id":id,"label":text(label,"empty-label")?,"url":parsed.as_str()}),
                )
            }
        }
    }
}

pub(crate) fn valid_stored_evidence(raw: &str) -> bool {
    let Ok(items) = serde_json::from_str::<Vec<Value>>(raw) else {
        return false;
    };
    let mut ids = std::collections::HashSet::new();
    items.into_iter().all(|mut item| {
        let Some(Value::String(id)) = item.as_object_mut().and_then(|v| v.remove("id")) else {
            return false;
        };
        valid_id(&id, "ev-")
            && serde_json::from_value::<Evidence>(item)
                .is_ok_and(|value| value.validate_with_id(&id).is_ok())
            && ids.insert(id)
    })
}

#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewStart {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    pub(super) expected_revision_id: String,
    pub(super) expected_revision_number: i64,
}
#[derive(Serialize, Deserialize, schemars::JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewDecide {
    #[schemars(with = "String")]
    pub operation_id: Uuid,
    pub ticket_key: String,
    expected_revision_id: String,
    expected_revision_number: i64,
    expected_review_attempt_id: String,
    decision: Decision,
    #[serde(default)]
    feedback: String,
}
#[derive(Serialize, Deserialize, schemars::JsonSchema, PartialEq)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "kebab-case")]
enum Decision {
    Approve,
    RequestChanges,
}
#[derive(sqlx::FromRow)]
struct Revision {
    id: String,
    number: i64,
    author: String,
    attempt: String,
    submitted_ms: i64,
    operation_id: String,
    result: String,
    evidence: String,
    reviewer: String,
    decision: Option<String>,
    paused: Option<bool>,
    claimed_ms: Option<i64>,
    attempt_id: Option<String>,
}
impl Revision {
    fn phase(&self) -> &'static str {
        if self.paused == Some(true) {
            "paused"
        } else if self.attempt_id.is_some() {
            "active"
        } else {
            "queued"
        }
    }
}
impl Context<'_> {
    pub(super) async fn submit(&mut self, i: &Submit, ms: i64) -> Result<(String, Value)> {
        let row = self.find(&i.ticket_key).await?;
        self.f.before = row.status.label();
        self.f.evidence = i.evidence.len();
        self.f.has_result = !i.result.trim().is_empty();
        if !row.active()
            || row.assignee_id != self.actor()
            || row.attempt_id.as_ref() != Some(&i.expected_attempt_id)
        {
            return Err(Error::Conflict("active-assignment-required"));
        }
        let result = text(&i.result, "result-required")?;
        if row.kind != "work" && !i.attachment_ids.is_empty() {
            return Err(Error::Forbidden);
        }
        self.confirmed_files(&row.ticket_key, &i.attachment_ids)
            .await?;
        if let Some(brief) = &row.brief
            && let Some(files) = parse(brief)?.get("requiredFiles")
        {
            let ids = json!(i.attachment_ids).to_string();
            for file in files.as_array().ok_or(Error::Corrupt)? {
                if !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM ticket_attachments WHERE ticket_key=? AND claim_id=? AND name=? AND id IN (SELECT value FROM json_each(?)))")
                    .bind(&row.ticket_key).bind(&i.expected_attempt_id).bind(file.as_str().ok_or(Error::Corrupt)?).bind(&ids)
                    .fetch_one(&mut *self.db).await? {
                    return Err(Error::Conflict("attachment-unconfirmed"));
                }
            }
        }
        if row.kind == "work" && i.evidence.is_empty() {
            return Err(Error::Invalid("evidence-required"));
        }
        let evidence = i
            .evidence
            .iter()
            .map(Evidence::validate)
            .collect::<Result<Vec<_>>>()?;
        let reviewer = self.first_reviewer(&row).await?;
        let revision = id("rev");
        let n: i64 = sqlx::query_scalar(
            "INSERT INTO revisions(id,ticket_id,number,author,attempt,submitted_ms,
             operation_id,result,evidence) VALUES(?,?,(SELECT count(*)+1 FROM revisions
             WHERE ticket_id=?),?,?,?,?,?,?) RETURNING number",
        )
        .bind(&revision)
        .bind(&row.id)
        .bind(&row.id)
        .bind(&row.assignee_id)
        .bind(&i.expected_attempt_id)
        .bind(ms)
        .bind(&self.op.id)
        .bind(result)
        .bind(json!(evidence).to_string())
        .fetch_one(&mut *self.db)
        .await?;
        self.f.revision = revision.clone();
        self.f.reviewer = reviewer.clone();
        self.f.observed = n;
        sqlx::query("DELETE FROM ticket_actions WHERE id=?")
            .bind(&row.id)
            .execute(&mut *self.db)
            .await?;
        sqlx::query("UPDATE tickets SET status='in-review' WHERE id=?")
            .bind(&row.id)
            .execute(&mut *self.db)
            .await?;
        self.enqueue(&row.id, &revision, &reviewer, "review", ms)
            .await?;
        self.activity(
            &row.id,
            &id("activity"),
            ms,
            json!({
                "kind": "ticket-submitted",
                "revisionId": revision,
                "revisionNumber": n,
                "reviewer": self.identity(&reviewer)?,
                "evidenceCount": evidence.len(),
                "attachmentIds": i.attachment_ids,
                "fromStatus": "in-progress",
                "toStatus": "in-review"
            }),
        )
        .await?;
        Ok((
            row.ticket_key,
            json!({"revisionId":revision,"revisionNumber":n}),
        ))
    }
    async fn current(&mut self, row: &Row, expected: &str, n: i64) -> Result<Revision> {
        self.f.before = row.status.label();
        self.f.expected = n;
        self.f.reviewer = self.current_reviewer(row).await?;
        if self.f.reviewer != self.actor() {
            return Err(Error::Denied("wrong-reviewer"));
        }
        let r = self
            .latest(row)
            .await?
            .ok_or(Error::Conflict("stale-revision"))?;
        self.f.observed = r.number;
        self.f.revision = r.id.clone();
        if row.status != Status::InReview
            || r.reviewer != self.actor()
            || r.number != n
            || r.id != expected
            || r.decision.is_some()
        {
            return Err(Error::Conflict("stale-revision"));
        }
        Ok(r)
    }
    pub(super) async fn review_start(
        &mut self,
        i: &ReviewStart,
        ms: i64,
    ) -> Result<(String, Value)> {
        let row = self.find(&i.ticket_key).await?;
        let r = self
            .current(&row, &i.expected_revision_id, i.expected_revision_number)
            .await?;
        self.take(Some(&row.ticket_key), "review", Some(&r.id), ms)
            .await?;
        let attempt = self.f.attempt.clone();
        self.activity(
            &row.id,
            &attempt,
            ms,
            json!({"kind":"ticket-review-started","revisionId":r.id,"revisionNumber":r.number}),
        )
        .await?;
        Ok((
            row.ticket_key,
            json!({"revisionId":r.id,"revisionNumber":r.number,"executionAttemptId":attempt}),
        ))
    }
    pub(super) async fn review_decide(
        &mut self,
        i: &ReviewDecide,
        ms: i64,
    ) -> Result<(String, Value)> {
        let row = self.find(&i.ticket_key).await?;
        let r = self
            .current(&row, &i.expected_revision_id, i.expected_revision_number)
            .await?;
        if valid_id(&i.expected_review_attempt_id, "activity-") {
            self.f.expected_attempt = i.expected_review_attempt_id.clone();
        }
        if r.attempt_id.as_ref() != Some(&i.expected_review_attempt_id) {
            return Err(Error::Conflict("review-claim-required"));
        }
        self.f.attempt = i.expected_review_attempt_id.clone();
        let approve = i.decision == Decision::Approve;
        let mut decision = json!({
        "outcome":if approve{"approved"}else{"changes-requested"},
            "decidedAt":utc(ms)?,
            "decidedBy":self.identity(self.actor())?
        });
        let mut event = json!({"revisionId":r.id,"revisionNumber":r.number});
        let mut extra = event.clone();
        sqlx::query("DELETE FROM ticket_actions WHERE id=?")
            .bind(&r.id)
            .execute(&mut *self.db)
            .await?;
        if approve {
            event["kind"] = json!("ticket-approved");
            if row.kind == "question" {
                let delivery = self.deliver(&row, &r.id, r.number, &r.result, ms).await?;
                decision["deliveryId"] = json!(delivery);
                event["deliveryId"] = json!(delivery);
                extra["deliveryId"] = json!(delivery);
            }
        } else {
            let feedback = text(&i.feedback, "feedback-required")?;
            decision["feedback"] = json!(feedback);
            event["kind"] = json!("ticket-changes-requested");
            if row.kind == "work" {
                self.message(&row.id, self.actor().to_owned(), &feedback, ms)
                    .await?;
            }
        }
        if self
            .advance_review(&row, &r.id, &decision, &mut event, ms)
            .await?
        {
            return Ok((row.ticket_key, extra));
        }
        if !approve && event.get("toBoardId").is_none() {
            event["toBoardId"] = json!(row.board_id);
            self.enqueue(
                &row.id,
                &row.id.0,
                &row.assignee_id,
                "assignment",
                row.ready_ms,
            )
            .await?;
        }
        let status = if approve { "done" } else { "todo" };
        event["toStatus"] = json!(status);
        sqlx::query("INSERT INTO review_decisions VALUES(?,?,?)")
            .bind(&r.id)
            .bind(&r.reviewer)
            .bind(decision.to_string())
            .execute(&mut *self.db)
            .await?;
        sqlx::query("UPDATE tickets SET status=? WHERE id=?")
            .bind(status)
            .bind(&row.id)
            .execute(&mut *self.db)
            .await?;
        self.activity(&row.id, &id("activity"), ms, event).await?;
        if approve
            && row.kind == "work"
            && let Some(parent) = &row.parent_id
        {
            let origin: Row = sqlx::query_as("SELECT * FROM ticket_rows WHERE id=?")
                .bind(parent)
                .fetch_one(&mut *self.db)
                .await?;
            let status = self.release(&origin, &row.id.0, ms).await?;
            if !self.f.blocker.is_empty() {
                self.activity(
                    parent,
                    &id("activity"),
                    ms,
                    json!({
                        "kind":"ticket-child-approved","childTicketKey":row.ticket_key,
                        "revisionNumber":r.number,"toStatus":status
                    }),
                )
                .await?;
            }
        }
        Ok((row.ticket_key, extra))
    }
    async fn latest(&mut self, row: &Row) -> Result<Option<Revision>> {
        Ok(sqlx::query_as(
            "SELECT * FROM review_rows WHERE ticket_id=? ORDER BY number DESC LIMIT 1",
        )
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?)
    }
    pub(super) async fn review_state(
        &mut self,
        row: &Row,
        next: &mut Actor,
        updated: i64,
    ) -> Result<Value> {
        let Some(r) = self.latest(row).await? else {
            if row.status != Status::Done {
                return Err(Error::Corrupt);
            }
            return Ok(
                json!({"status":"done","completedAt":utc(updated)?,"approvedBy":Actor::Owner}),
            );
        };
        let reviewer = self.identity(&r.reviewer)?;
        if row.status == Status::Done {
            let d = parse(r.decision.as_deref().ok_or(Error::Corrupt)?)?;
            let mut state = json!({
            "status":"done",
                "approvedRevisionId":r.id,
                "approvedRevisionNumber":r.number,
                "completedAt":d["decidedAt"],
                "approvedBy":reviewer
            });
            if let Some(id) = d.get("deliveryId") {
                state["deliveryId"] = id.clone()
            }
            return Ok(state);
        }
        *next = self.identity(&r.reviewer)?;
        let mut state = json!({
        "status":"in-review",
            "revisionId":r.id,
            "revisionNumber":r.number,
            "submittedAt":utc(r.submitted_ms)?,
            "reviewer":reviewer,
            "reviewPhase":r.phase()
        });
        if let Some(at) = r.claimed_ms {
            state["reviewClaimedAt"] = json!(utc(at)?);
            state["reviewClaimedBy"] = json!(reviewer);
            state["reviewAttemptId"] = json!(r.attempt_id);
        }
        Ok(state)
    }
    pub(super) async fn revisions(
        &mut self,
        row: &Row,
        data: &mut Value,
        queue_position: Option<usize>,
    ) -> Result<()> {
        let mut visible = vec![];
        for r in sqlx::query_as::<_, Revision>(
            "SELECT * FROM review_rows WHERE ticket_id=? ORDER BY number",
        )
        .bind(&row.id)
        .fetch_all(&mut *self.db)
        .await?
        {
            let reviewer = self.identity(&r.reviewer)?;
            let mut summary = json!({
            "revisionNumber":r.number,
                "reviewStatus":r.phase(),
                "reviewer":reviewer,
                "submittedAt":utc(r.submitted_ms)?
            });
            let mut item = json!({
            "id":r.id,
                "ticketId":row.id,
                "revision":r.number,
                "kind":row.kind,
                "submittedByAgentId":r.author,
                "submittedAt":utc(r.submitted_ms)?,
                "executionAttemptId":r.attempt,
                "reviewer":reviewer,
                "operationId":r.operation_id
            });
            if let Some(decision) = &r.decision {
                item["decision"] = parse(decision)?;
                summary["reviewStatus"] = item["decision"]["outcome"].clone();
            } else if let Some(at) = r.claimed_ms {
                item["reviewClaimedAt"] = json!(utc(at)?);
                item["reviewClaimedBy"] = json!(reviewer);
                item["reviewAttemptId"] = json!(r.attempt_id);
            } else if r.paused == Some(false) {
                let position = if let Some(position) = queue_position {
                    Some(position)
                } else {
                    let queue = self.queue(&r.reviewer).await?;
                    self.ready_unclaimed(&r.reviewer, &queue)
                        .await?
                        .iter()
                        .position(|a| a.id == r.id)
                        .map(|i| i + 1)
                };
                if let Some(position) = position {
                    summary["queuePosition"] = json!(position);
                }
            }
            item["reviewStatus"] = summary["reviewStatus"].clone();
            data["publicReview"] = summary;
            if row.kind == "work"
                || self.actor() == r.author
                || self.actor() == r.reviewer && self.manager(&r.author)? == self.actor()
            {
                item["result"] = json!(r.result);
                item["evidence"] = parse(&r.evidence)?;
                visible.push(item);
            }
        }
        data["revisions"] = json!(visible);
        Ok(())
    }
}
