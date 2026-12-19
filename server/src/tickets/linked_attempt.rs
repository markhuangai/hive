//! The owner thread and its Root action are separate records. Join them without widening
//! ticket_read scope or using a historical hop as the current runtime.
use super::{projection::Row, *};

#[derive(sqlx::FromRow)]
pub(super) struct OwnerLink {
    pub origin_id: TicketId,
    pub origin_key: String,
    pub clarification_id: String,
    pub respondent: String,
    pub resolution: Option<String>,
}

#[derive(sqlx::FromRow)]
pub(super) struct OwnerReply {
    pub ticket_id: TicketId,
    pub ticket_key: String,
    pub message_id: String,
    pub body: String,
}

#[derive(Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "TEXT", rename_all = "lowercase")]
enum AttemptProvenance {
    Current,
    Restored,
}

#[derive(sqlx::FromRow)]
struct MatchingAttempt {
    id: String,
    generation: i64,
    status: String,
    reason: String,
    provenance: Option<AttemptProvenance>,
}

pub(super) async fn latest_owner_reply(
    db: &mut SqliteConnection,
    root_agent_id: &str,
    owner_id: &str,
    origin_key: &str,
    clarification_id: &str,
) -> Result<Option<OwnerReply>> {
    let reply = sqlx::query_as::<_, OwnerReply>(
        "SELECT thread.id AS ticket_id,thread.ticket_key,m.id AS message_id,m.body
         FROM clarifications c
         JOIN tickets origin ON origin.id=c.ticket_id
         JOIN companies company ON company.id=origin.company_id
         JOIN tickets thread ON thread.ticket_key=c.owner_key AND thread.company_id=company.id
         JOIN ticket_messages m ON m.ticket_id=thread.id AND m.owner_id=company.owner_id
         WHERE c.id=?1 AND origin.ticket_key=?2 AND company.owner_id=?3 AND company.root_agent_id=?4
            AND c.respondent=?4 AND c.resolution IS NULL AND thread.id<>origin.id
            AND thread.requester_id=?4 AND thread.assignee_id=?4 AND thread.kind='work'
            AND thread.parent_id IS NULL AND thread.issuer_id=company.board_id AND thread.status='waiting'
         ORDER BY m.position DESC LIMIT 1",
    )
    .bind(clarification_id)
    .bind(origin_key)
    .bind(owner_id)
    .bind(root_agent_id)
    .fetch_optional(db)
    .await?;
    if reply
        .as_ref()
        .is_some_and(|r| !valid_id(&r.message_id, "msg-") || !valid_id(&r.ticket_id.0, "ticket-"))
    {
        return Err(Error::Corrupt);
    }
    Ok(reply)
}

pub(super) async fn reply_instruction(
    db: &mut SqliteConnection,
    root_agent_id: &str,
    owner_id: &str,
    ticket_key: &str,
    action_kind: &str,
    action_id: &str,
    claim_id: &str,
) -> Result<Option<Value>> {
    if action_kind != "clarification" {
        return Ok(None);
    }
    let linked: bool = sqlx::query_scalar(
        "SELECT EXISTS(
            SELECT 1 FROM ticket_actions a
            JOIN clarifications c ON c.id=a.id AND c.ticket_id=a.ticket_id AND c.respondent=a.actor
            JOIN tickets origin ON origin.id=a.ticket_id
            JOIN companies company ON company.id=origin.company_id
            WHERE a.id=?1 AND a.attempt_id=?2 AND origin.ticket_key=?3 AND company.owner_id=?4
              AND company.root_agent_id=?5 AND a.actor=?5 AND a.kind='clarification' AND a.slot IS NOT NULL
              AND NOT a.paused AND c.owner_key IS NOT NULL AND c.resolution IS NULL
        )",
    )
    .bind(action_id)
    .bind(claim_id)
    .bind(ticket_key)
    .bind(owner_id)
    .bind(root_agent_id)
    .fetch_one(&mut *db)
    .await?;
    if !linked {
        return Ok(None);
    }
    let reply = latest_owner_reply(db, root_agent_id, owner_id, ticket_key, action_id)
        .await?
        .ok_or(Error::Conflict("owner-reply-required"))?;
    Ok(Some(json!({
        "tool": "ticket_direction",
        "sourceMessageId": reply.message_id,
        "arguments": {
            "ticketKey": ticket_key,
            "clarificationId": action_id,
            "expectedAttemptId": claim_id,
            "action": "resolve"
        }
    })))
}

impl Context<'_> {
    pub(super) async fn owner_link(&mut self, row: &Row) -> Result<Option<OwnerLink>> {
        let root = &self.org.root_agent_id.0;
        if !row.thread(self.org)
            || row.kind != "work"
            || row.requester_id != *root
            || row.assignee_id != *root
        {
            return Ok(None);
        }
        Ok(sqlx::query_as::<_, OwnerLink>(
            "SELECT origin.id AS origin_id,origin.ticket_key AS origin_key,c.id AS clarification_id,
            c.respondent,c.resolution
            FROM clarifications c JOIN tickets origin ON origin.id=c.ticket_id
            WHERE c.owner_key=? AND origin.company_id=? AND origin.id<>?",
        )
        .bind(&row.ticket_key)
        .bind(&self.org.company_id.0)
        .bind(&row.id)
        .fetch_optional(&mut *self.db)
        .await?)
    }

    pub(super) async fn owner_handoff_status(&mut self, link: &OwnerLink) -> Result<Value> {
        if !self.owner() {
            return Err(Error::Forbidden);
        }
        if let Some(resolution) = &link.resolution {
            return Ok(json!({"status": if parse(resolution)?["cancelled"] == 1 {
                "cancelled"
            } else {
                "resolved"
            }}));
        }
        if link.respondent == self.principal.owner_id() {
            return Ok(json!({"status":"awaiting-owner"}));
        }
        let root = &self.org.root_agent_id.0;
        if link.respondent != *root {
            return Ok(json!({"status":"awaiting-claim"}));
        }
        let action = sqlx::query_as::<_, (Option<String>, Option<i64>)>(
            "SELECT attempt_id,slot FROM ticket_actions
             WHERE id=? AND ticket_id=? AND actor=? AND kind='clarification' AND NOT paused",
        )
        .bind(&link.clarification_id)
        .bind(&link.origin_id)
        .bind(root)
        .fetch_optional(&mut *self.db)
        .await?;
        let Some((claim, slot)) = action else {
            return Ok(json!({"status":"awaiting-claim"}));
        };
        let Some(claim) = claim else {
            let held = super::start::manual_held(self.db, root, &link.clarification_id).await?;
            return Ok(json!({"status": if held { "manual-hold" } else { "queued" }}));
        };
        if !valid_id(&claim, "activity-") || slot.is_none_or(|slot| slot <= 0) {
            return Err(Error::Corrupt);
        }
        // A restore retains the verified database prefix (including this attempt's creation)
        // but rotates the installation identity and clears every runtime capability. The
        // cutoff also proves provenance after repeat restores, whose immediate source ID need
        // not equal the ID that originally ran the attempt. This query never admits a worker.
        let attempt = sqlx::query_as::<_, MatchingAttempt>(
            "SELECT r.id,r.generation,r.status,r.reason,CASE
                WHEN h.installation_id=r.installation_id THEN 'current'
                WHEN x.source_installation_id<>h.installation_id AND r.token_digest IS NULL
                 AND r.status IN ('uncertain','resolved','failed','cancelled','retry','completed')
                 AND EXISTS(SELECT 1 FROM change_log entry WHERE entry.seq<=x.cutoff
                   AND entry.kind='runtime_attempts.insert' AND entry.subject=r.id)
                THEN 'restored' END AS provenance
             FROM runtime_attempts r CROSS JOIN hive_runtime h
             LEFT JOIN recovery x ON x.singleton=h.singleton
             WHERE r.ticket_key=? AND r.action_id=? AND r.claim_id=? AND r.agent_id=?
               AND r.slot=? AND r.action_kind='clarification'
             ORDER BY r.generation DESC,r.rowid DESC LIMIT 1",
        )
        .bind(&link.origin_key)
        .bind(&link.clarification_id)
        .bind(&claim)
        .bind(root)
        .bind(slot)
        .fetch_optional(&mut *self.db)
        .await?;
        let Some(attempt) = attempt else {
            // Ordinary HTTP/MCP pickup reserves the claim but creates no native runtime row.
            // Native claims and their first attempt commit together in the scheduler.
            return Ok(json!({"status":"external-claimed","claimId":claim}));
        };
        let provenance = attempt.provenance.ok_or(Error::Corrupt)?;
        if Uuid::parse_str(&attempt.id).is_err() || attempt.generation <= 0 {
            return Err(Error::Corrupt);
        }
        let retry_blocked = if attempt.status == "resolved" {
            crate::runtime::retry_denial(self.db, &attempt.id)
                .await
                .map_err(super::start::ticket_error)?
        } else {
            None
        };
        let status = match (attempt.status.as_str(), attempt.reason.as_str()) {
            ("cancelled" | "failed", "timeout") => "timeout",
            ("cancelled", _) => "run-cancelled",
            ("resolved", _) if retry_blocked.is_some() => "retry-blocked",
            ("resolved", _) => "retry-ready",
            ("retry", _) => "retrying",
            ("failed", _) => "failed",
            ("uncertain", _) => "uncertain",
            ("starting", _) => "starting",
            ("running", _) => "running",
            ("cancelling", _) => "cancelling",
            // Completed Root linking and the resolution are committed under the same claim.
            _ => return Err(Error::Corrupt),
        };
        let mut view = json!({
            "status":status,
            "claimId":claim,
            "attemptId":attempt.id,
            "generation":attempt.generation,
            "attemptProvenance":provenance
        });
        if let Some(reason) = retry_blocked {
            view["retryBlockedReason"] = json!(if reason == "invalid-transition" {
                "stale-attempt"
            } else {
                reason
            });
        }
        Ok(view)
    }
}
