-- Native execution is granted to an exact owner/installation, enrolled worker and agent.
-- It is not granted by provider eligibility, a Manual selection or a worker heartbeat.
CREATE TABLE runtime_authorizations (
    runner_id TEXT NOT NULL REFERENCES remote_runners(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    installation_id TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    enrollment_digest BLOB NOT NULL CHECK(typeof(enrollment_digest)='blob' AND length(enrollment_digest)=32),
    harness TEXT NOT NULL CHECK(harness IN ('claude','codex')),
    mode TEXT NOT NULL CHECK(mode='native_networked'),
    version INTEGER NOT NULL CHECK(version>0),
    approved INTEGER NOT NULL CHECK(approved IN (0,1)),
    PRIMARY KEY(runner_id,agent_id)
);
CREATE VIEW authorized_runtime_workers AS
    SELECT a.runner_id,a.agent_id,a.harness,a.mode,a.version
    FROM runtime_authorizations a
    JOIN hive_runtime h ON h.installation_id=a.installation_id AND NOT h.paused
    JOIN owners o ON o.owner_id=a.owner_id
    JOIN remote_runners w ON w.id=a.runner_id AND w.token_digest=a.enrollment_digest
        AND w.harness=a.harness AND w.workspace AND w.shell
    WHERE a.approved;

CREATE TABLE runtime_ticket_blocks (
    ticket_key TEXT PRIMARY KEY NOT NULL REFERENCES tickets(ticket_key) ON DELETE CASCADE
);
INSERT INTO runtime_ticket_blocks(ticket_key)
    SELECT ticket_key FROM tool_policies WHERE ticket_key IS NOT NULL AND NOT native_allowed;

-- Preserve the two kinds of hold the old data can support: a disabled binding
-- and a current false native bit with evidence that its scope was written.
-- The instance seed was inserted before the audit trigger; that untouched
-- false, or an absent profile policy, is missing consent rather than a stop.
-- The old change log does not store boolean history. Treat a logged current
-- false conservatively, regardless of the separate legacy sandbox JSON.
CREATE TABLE runtime_authority_upgrade (
    agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    installation_id TEXT NOT NULL,
    reason TEXT NOT NULL CHECK(reason IN ('automation-off','legacy-native-stop',
        'recovery-paused','legacy-approval-unscoped','runtime-approval-required')),
    reported INTEGER NOT NULL DEFAULT 0 CHECK(reported IN (0,1))
);
INSERT INTO runtime_authority_upgrade(agent_id,installation_id,reason)
    SELECT b.agent_id,h.installation_id,CASE
        WHEN NOT b.enabled THEN 'automation-off'
        WHEN EXISTS (
            SELECT 1 FROM tool_policies p WHERE NOT p.native_allowed
              AND (p.id='instance' OR p.agent_id=b.agent_id)
              AND EXISTS (SELECT 1 FROM change_log c WHERE c.subject=p.id
                         AND c.kind IN ('tool_policy.insert','tool_policy.update','tool_policy.saved'))
        ) THEN 'legacy-native-stop'
        WHEN h.paused THEN 'recovery-paused'
        WHEN EXISTS(SELECT 1 FROM tool_policies WHERE id='instance' AND native_allowed)
             AND EXISTS(SELECT 1 FROM tool_policies WHERE agent_id=b.agent_id AND native_allowed)
        THEN 'legacy-approval-unscoped'
        ELSE 'runtime-approval-required'
    END
    FROM effective_bindings b CROSS JOIN hive_runtime h;

UPDATE agent_bindings SET enabled=0 WHERE enabled AND agent_id IN (
    SELECT agent_id FROM runtime_authority_upgrade WHERE reason='legacy-native-stop');
UPDATE portable_bindings SET enabled=0 WHERE enabled AND agent_id IN (
    SELECT agent_id FROM runtime_authority_upgrade WHERE reason='legacy-native-stop');

-- No pre-11 schema recorded owner consent for a particular enrollment and
-- native harness. Broad toggles, even with a matching historic launch, cannot
-- populate runtime_authorizations. An eligible profile waits for fresh approval.

-- An old in-flight attempt cannot carry the new authorization version. Reconcile
-- possibly launched effects or explicitly retry a confirmed not-started attempt.
UPDATE runtime_attempts SET token_digest=NULL,cancel_generation=cancel_generation+1,
    status=CASE WHEN tool IS NOT NULL THEN 'completed' WHEN runner_instance IS NULL THEN 'failed' ELSE 'uncertain' END,
    reason=CASE WHEN tool IS NOT NULL THEN 'tool-committed' WHEN runner_instance IS NULL THEN 'not-started' ELSE 'runtime-upgraded' END
    WHERE status IN ('starting','running','cancelling');

ALTER TABLE tool_policies DROP COLUMN native_allowed;

CREATE TRIGGER log_runtime_authorization_insert AFTER INSERT ON runtime_authorizations BEGIN
    INSERT INTO change_log(kind,subject) VALUES('runtime_authorization.insert',json_array(NEW.runner_id,NEW.agent_id));
END;
CREATE TRIGGER log_runtime_authorization_update AFTER UPDATE ON runtime_authorizations BEGIN
    INSERT INTO change_log(kind,subject) VALUES('runtime_authorization.update',json_array(NEW.runner_id,NEW.agent_id));
END;
CREATE TRIGGER log_runtime_ticket_block_insert AFTER INSERT ON runtime_ticket_blocks BEGIN
    INSERT INTO change_log(kind,subject) VALUES('runtime_ticket_block.set',NEW.ticket_key);
END;
CREATE TRIGGER log_runtime_ticket_block_delete AFTER DELETE ON runtime_ticket_blocks BEGIN
    INSERT INTO change_log(kind,subject) VALUES('runtime_ticket_block.clear',OLD.ticket_key);
END;

-- A stale owner approval must not approve a different enrollment under the
-- same runner ID, even if this worker did not have an authorization to revoke.
CREATE TRIGGER log_runtime_enrollment_revision AFTER UPDATE OF token_digest ON remote_runners
    WHEN NEW.token_digest IS NOT OLD.token_digest BEGIN
    INSERT INTO change_log(kind,subject) VALUES('runtime_authorization.enrollment',NEW.id);
END;

-- Losing the original identity or native mode withdraws that authority. A replacement
-- pairing, worker restart in a different harness, or later return to the old harness
-- cannot silently reinstate consent.
CREATE TRIGGER invalidate_runtime_enrollment
AFTER UPDATE OF token_digest,harness,workspace,shell ON remote_runners
WHEN NEW.token_digest IS NOT OLD.token_digest OR NEW.harness IS NOT OLD.harness
     OR NEW.workspace IS NOT OLD.workspace OR NEW.shell IS NOT OLD.shell
BEGIN
    UPDATE runtime_authorizations SET approved=0,version=version+1
        WHERE runner_id=NEW.id AND approved;
    UPDATE runtime_attempts SET status='cancelling',lease_until=min(lease_until,unixepoch()),
        token_digest=NULL,cancel_generation=cancel_generation+1,reason='runtime-enrollment-changed'
        WHERE runner_id=NEW.id AND status IN ('starting','running')
          AND NEW.token_digest IS OLD.token_digest;
END;

CREATE TABLE portable_pending_evidence (
    operation_id TEXT PRIMARY KEY REFERENCES portable_pending(operation_id) ON DELETE CASCADE,
    provider_name TEXT NOT NULL,
    prior_connection_id TEXT REFERENCES provider_connections(id),
    verifier BLOB NOT NULL CHECK(length(verifier)=32),
    evidence TEXT NOT NULL CHECK(json_type(evidence)='array')
);

-- Append after runtime_authorizations and runtime_ticket_blocks in the one schema-11 migration.
-- Sparse mode rows: revision 0 is the inherited Automatic default.
CREATE TABLE agent_start_modes (
    agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('automatic','manual')),
    revision INTEGER NOT NULL CHECK(revision>0)
);
CREATE TABLE agent_start_mode_receipts (
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    operation_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('automatic','manual')),
    expected_revision INTEGER NOT NULL CHECK(expected_revision>=0),
    revision INTEGER NOT NULL CHECK(revision>=expected_revision),
    PRIMARY KEY(owner_id,operation_id)
);
ALTER TABLE ticket_actions ADD COLUMN start_occurrence TEXT NOT NULL DEFAULT '';
UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)));
CREATE TABLE manual_starts (
    action_id TEXT PRIMARY KEY NOT NULL REFERENCES ticket_actions(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    mode_revision INTEGER NOT NULL CHECK(mode_revision>0),
    occurrence TEXT NOT NULL CHECK(length(occurrence)=32 AND occurrence NOT GLOB '*[^0-9a-f]*'),
    operation_id TEXT NOT NULL UNIQUE CHECK(length(operation_id)=36),
    -- Set only when the authenticated unscoped Root spends this exact owner's selection
    -- on the current ordinary follow-up. This cannot schedule or authorize native work.
    external_source TEXT REFERENCES ticket_messages(id)
      CHECK(external_source IS NULL OR (length(external_source)=40 AND substr(external_source,1,4)='msg-'))
);
CREATE INDEX manual_starts_agent ON manual_starts(agent_id);

-- A retained action is only runnable on explicit Retry or an owner follow-up to a completed
-- Root response. A targeted answer to an inline question releases its named blocker instead;
-- it is not a second, independent chat-triggered generation. This same list feeds projection,
-- manual selection, shared pickup and the native scheduler. It holds no text or credential data.
CREATE VIEW start_action_state AS
SELECT a.id,a.ticket_id,a.actor,a.kind,a.ready_ms,a.paused,a.attempt_id,a.slot,a.claimed_ms,
       a.start_occurrence,
       COALESCE(r.generation,0) AS last_generation,
       CASE WHEN a.paused THEN 0 WHEN a.slot IS NULL THEN 1
       WHEN r.status='retry' THEN 1
       WHEN r.status='completed' AND r.tool='ticket_message_append'
        AND EXISTS(SELECT 1 FROM ticket_messages m WHERE m.ticket_id=a.ticket_id
           AND m.owner_id IS NOT NULL
           AND NOT EXISTS(SELECT 1 FROM clarifications c WHERE c.ticket_id=a.ticket_id
              AND c.owner_key IS NULL AND c.hops->0->>'$.questionMessageId' IS NOT NULL
              AND c.resolution->>'$.sourceMessageId'=m.id)
           AND m.position>(SELECT max(am.position) FROM ticket_messages am
             WHERE am.ticket_id=a.ticket_id AND am.agent_id=a.actor
             AND NOT EXISTS(SELECT 1 FROM clarifications c WHERE c.ticket_id=a.ticket_id
                AND c.owner_key IS NULL AND c.hops->0->>'$.questionMessageId'=am.id)))
        THEN 1 ELSE 0 END AS startable
FROM ticket_actions a LEFT JOIN runtime_attempts r ON r.id=(
  SELECT prev.id FROM runtime_attempts prev
  WHERE prev.action_id=a.id AND prev.agent_id=a.actor AND prev.claim_id=a.attempt_id
  ORDER BY prev.generation DESC LIMIT 1
);
CREATE INDEX runtime_attempt_action_claim_generation ON runtime_attempts(action_id,agent_id,claim_id,generation DESC);

CREATE TRIGGER start_mode_created AFTER INSERT ON agent_start_modes BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_start_modes.insert',NEW.agent_id);
END;
CREATE TRIGGER start_mode_changed AFTER UPDATE ON agent_start_modes WHEN
    NEW.revision<>OLD.revision OR NEW.mode<>OLD.mode BEGIN
    DELETE FROM manual_starts WHERE agent_id=NEW.agent_id;
    INSERT INTO change_log(kind,subject) VALUES('agent_start_modes.update',NEW.agent_id);
END;

CREATE TRIGGER start_occurrence_new AFTER INSERT ON ticket_actions BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE id=NEW.id;
END;
CREATE TRIGGER start_occurrence_changed AFTER UPDATE OF start_occurrence ON ticket_actions WHEN
    NEW.start_occurrence<>OLD.start_occurrence BEGIN
    DELETE FROM manual_starts WHERE action_id=NEW.id;
END;
CREATE TRIGGER start_occurrence_action AFTER UPDATE OF ticket_id,actor,kind,ready_ms,paused,attempt_id,slot,claimed_ms
    ON ticket_actions WHEN NEW.ticket_id<>OLD.ticket_id OR NEW.actor<>OLD.actor OR NEW.kind<>OLD.kind
      OR NEW.ready_ms<>OLD.ready_ms OR NEW.paused<>OLD.paused OR NEW.attempt_id IS NOT OLD.attempt_id
      OR NEW.slot IS NOT OLD.slot OR NEW.claimed_ms IS NOT OLD.claimed_ms BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE id=NEW.id;
END;
CREATE TRIGGER start_occurrence_attempt AFTER INSERT ON runtime_attempts BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE id=NEW.action_id AND actor=NEW.agent_id AND attempt_id=NEW.claim_id;
END;
CREATE TRIGGER start_occurrence_attempt_state AFTER UPDATE OF status,tool ON runtime_attempts WHEN
    NEW.status<>OLD.status OR NEW.tool IS NOT OLD.tool BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE id=NEW.action_id AND actor=NEW.agent_id AND attempt_id=NEW.claim_id
      AND NOT EXISTS(SELECT 1 FROM runtime_attempts later WHERE later.action_id=NEW.action_id
           AND later.claim_id=NEW.claim_id AND later.generation>NEW.generation);
END;
CREATE TRIGGER start_occurrence_owner_reply AFTER INSERT ON ticket_messages WHEN NEW.owner_id IS NOT NULL BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE ticket_id=NEW.ticket_id AND attempt_id IS NOT NULL;
END;
CREATE TRIGGER start_occurrence_runtime_pause AFTER UPDATE OF paused ON hive_runtime
  WHEN NEW.paused AND NOT OLD.paused BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE actor IN (SELECT agent_id FROM agent_start_modes WHERE mode='manual');
    DELETE FROM manual_starts;
END;

CREATE TRIGGER start_occurrence_legacy_binding AFTER UPDATE ON agent_bindings BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE actor=NEW.agent_id;
END;
CREATE TRIGGER start_occurrence_legacy_unbind AFTER DELETE ON agent_bindings BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE actor=OLD.agent_id;
END;
CREATE TRIGGER start_occurrence_portable_binding AFTER UPDATE ON portable_bindings BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE actor=NEW.agent_id;
END;
CREATE TRIGGER start_occurrence_portable_unbind AFTER DELETE ON portable_bindings BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE actor=OLD.agent_id;
END;
CREATE TRIGGER start_occurrence_provider_destination AFTER UPDATE OF destination_revision,enabled ON provider_connections
    WHEN NEW.destination_revision<>OLD.destination_revision OR (OLD.enabled AND NOT NEW.enabled) BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE actor IN (SELECT agent_id FROM effective_bindings WHERE connection_id=NEW.id);
END;
CREATE TRIGGER start_occurrence_provider_key AFTER UPDATE OF revoked,version ON provider_keys
    WHEN (NOT OLD.revoked AND NEW.revoked) OR NEW.version<>OLD.version BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE actor IN (SELECT agent_id FROM effective_bindings WHERE key_id=NEW.id);
END;
CREATE TRIGGER start_occurrence_provider_grant AFTER DELETE ON provider_grants BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE actor=OLD.agent_id
      AND EXISTS(SELECT 1 FROM effective_bindings WHERE agent_id=OLD.agent_id AND key_id=OLD.key_id);
END;
CREATE TRIGGER start_occurrence_worker_revoke AFTER UPDATE OF token_digest ON remote_runners
    WHEN OLD.token_digest IS NOT NULL AND NEW.token_digest IS NOT OLD.token_digest BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE actor IN (SELECT agent_id FROM runtime_authorizations WHERE runner_id=NEW.id AND approved);
END;
CREATE TRIGGER start_occurrence_worker_scope_revoke AFTER UPDATE OF approved ON runtime_authorizations
    WHEN OLD.approved AND NOT NEW.approved BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE actor=NEW.agent_id;
END;
CREATE TRIGGER start_occurrence_ticket_restrict AFTER INSERT ON runtime_ticket_blocks BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE ticket_id=(SELECT id FROM tickets WHERE ticket_key=NEW.ticket_key);
END;
CREATE TRIGGER start_occurrence_ticket_unrestrict AFTER DELETE ON runtime_ticket_blocks BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE ticket_id=(SELECT id FROM tickets WHERE ticket_key=OLD.ticket_key);
END;

-- Audit restrictive mode decisions explicitly so a restore can carry them
-- forward without treating a later Automatic choice as permission.
CREATE TRIGGER log_manual_start_mode_insert AFTER INSERT ON agent_start_modes
    WHEN NEW.mode='manual' BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_start_modes.manual',NEW.agent_id);
END;
CREATE TRIGGER log_manual_start_mode_update AFTER UPDATE OF mode ON agent_start_modes
    WHEN NEW.mode='manual' AND OLD.mode<>'manual' BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_start_modes.manual',NEW.agent_id);
END;

-- Install after the scoped runtime and Start-mode definitions.
CREATE TRIGGER start_occurrence_ticket_reroute AFTER UPDATE OF board_id,assignee_id ON tickets
    WHEN NEW.board_id<>OLD.board_id OR NEW.assignee_id<>OLD.assignee_id BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE ticket_id=NEW.id;
END;
CREATE TRIGGER start_occurrence_provider_approval_revoked AFTER DELETE ON provider_approvals BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
      WHERE actor IN (SELECT agent_id FROM effective_bindings WHERE connection_id=OLD.connection_id
        AND key_id=OLD.key_id AND destination_revision=OLD.destination_revision);
END;
CREATE TRIGGER start_occurrence_secret_scope_revoked AFTER DELETE ON environment_grants BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16))) WHERE actor=OLD.agent_id;
END;

-- Retained ordinary Root turns use committed, same-ticket conversation receipts made
-- after this assignment was claimed. A human/externally serviced claim is not a
-- fabricated native runtime attempt, but can have a new owner turn at generation 0.
DROP VIEW start_action_state;
CREATE VIEW start_action_state AS
WITH root_turns AS (
  SELECT a.id,a.actor,a.attempt_id,c.owner_id,
   (SELECT m.position FROM ticket_messages m
    JOIN ticket_receipts r ON r.owner_id=c.owner_id AND r.principal_kind='agent'
      AND r.principal_id=a.actor AND r.operation_id=m.operation_id
      AND r.ticket_id=m.ticket_id AND r.message_id=m.id AND r.action='ticket.message.append'
    WHERE m.ticket_id=t.id AND m.agent_id=a.actor AND m.position >
      COALESCE(claim.detail->>'$.messageCountAtClaim',1) AND m.sent_ms>=a.claimed_ms
    ORDER BY m.position DESC LIMIT 1) AS reply_position
  FROM ticket_actions a
  JOIN tickets t ON t.id=a.ticket_id AND t.kind='work' AND t.status='in-progress' AND t.parent_id IS NULL
  JOIN companies c ON c.id=t.company_id AND c.board_id=t.issuer_id AND c.owner_id=t.requester_id
    AND c.root_agent_id=a.actor AND c.root_agent_id=t.assignee_id
  JOIN ticket_activity claim ON claim.id=a.attempt_id AND claim.ticket_id=t.id AND claim.actor=a.actor
  WHERE a.kind='assignment' AND a.slot IS NOT NULL
),
turns AS (
  SELECT tr.id,reply.id AS root_reply_message_id,
   (SELECT m.id FROM ticket_messages m
    JOIN ticket_receipts rr ON rr.owner_id=tr.owner_id AND rr.principal_kind='owner'
      AND rr.principal_id=tr.owner_id AND rr.operation_id=m.operation_id
      AND rr.ticket_id=m.ticket_id AND rr.message_id=m.id AND rr.action='ticket.message.append'
    WHERE m.ticket_id=a.ticket_id AND m.owner_id=tr.owner_id AND m.position>tr.reply_position
    ORDER BY m.position DESC LIMIT 1) AS followup_message_id
  FROM root_turns tr
  JOIN ticket_actions a ON a.id=tr.id
  LEFT JOIN ticket_messages reply ON reply.ticket_id=a.ticket_id AND reply.position=tr.reply_position
)
SELECT a.id,a.ticket_id,a.actor,a.kind,a.ready_ms,a.paused,a.attempt_id,a.slot,a.claimed_ms,
       a.start_occurrence,
       COALESCE(r.generation,0) AS last_generation,
       r.id AS runtime_attempt_id,r.status AS runtime_status,r.reason AS runtime_reason,
       tr.followup_message_id,tr.root_reply_message_id,
       CASE WHEN NOT a.paused AND a.slot IS NOT NULL AND a.attempt_id IS NOT NULL
         AND r.id IS NULL AND tr.root_reply_message_id IS NULL
         THEN 1 ELSE 0 END AS external_pickup,
       CASE WHEN NOT a.paused AND tr.followup_message_id IS NOT NULL AND
         (r.id IS NULL OR (r.status='completed' AND r.tool='ticket_message_append'))
        THEN 1 ELSE 0 END AS root_followup,
       CASE WHEN NOT a.paused AND st.external_source=tr.followup_message_id AND
         (r.id IS NULL OR (r.status='completed' AND r.tool='ticket_message_append'))
        THEN 1 ELSE 0 END AS external_in_progress,
       CASE WHEN a.paused THEN 0 WHEN a.slot IS NULL THEN 1
        WHEN r.status='retry' AND r.reason='owner-decision' THEN 1
        WHEN tr.followup_message_id IS NOT NULL AND st.external_source IS NULL AND
         (r.id IS NULL OR (r.status='completed' AND r.tool='ticket_message_append'))
        THEN 1 ELSE 0 END AS startable
FROM ticket_actions a
LEFT JOIN turns tr ON tr.id=a.id
LEFT JOIN agent_start_modes mode ON mode.agent_id=a.actor AND mode.mode='manual'
LEFT JOIN manual_starts st ON st.action_id=a.id AND st.agent_id=a.actor AND st.mode_revision=mode.revision
  AND st.occurrence=a.start_occurrence
LEFT JOIN runtime_attempts r ON r.id=(
  SELECT prev.id FROM runtime_attempts prev
  WHERE prev.action_id=a.id AND prev.ticket_key=(SELECT ticket_key FROM tickets WHERE id=a.ticket_id)
    AND prev.agent_id=a.actor AND prev.claim_id=a.attempt_id AND prev.action_kind=a.kind AND prev.slot=a.slot
  ORDER BY prev.generation DESC LIMIT 1
);

-- Only an authenticated ordinary conversation receipt, not a direction answer or linked
-- thread message, changes an owner-Root turn occurrence. Doing this at receipt commit
-- closes the race between competing starts, replies and worker polls.
DROP TRIGGER start_occurrence_owner_reply;
CREATE TRIGGER start_occurrence_root_turn AFTER INSERT ON ticket_receipts
WHEN NEW.action='ticket.message.append' AND NEW.message_id IS NOT NULL BEGIN
    UPDATE ticket_actions SET start_occurrence=lower(hex(randomblob(16)))
    WHERE id IN (
      SELECT a.id FROM ticket_actions a
      JOIN tickets t ON t.id=a.ticket_id AND t.kind='work' AND t.parent_id IS NULL AND t.status='in-progress'
      JOIN companies c ON c.id=t.company_id AND c.board_id=t.issuer_id AND c.owner_id=t.requester_id
        AND c.root_agent_id=a.actor AND c.root_agent_id=t.assignee_id
      WHERE a.ticket_id=NEW.ticket_id AND a.kind='assignment' AND a.slot IS NOT NULL AND NEW.owner_id=c.owner_id
        AND ((NEW.principal_kind='owner' AND NEW.principal_id=c.owner_id)
         OR (NEW.principal_kind='agent' AND NEW.principal_id=a.actor))
    );
END;

-- Receipt evidence from a recent authenticated poll can explain build/protocol
-- incompatibility, but it can never be used as a live lease.
-- Preserve why publisher-driven portable invalidation stopped a binding. Explicit
-- Off never claims to be an invalidation. Existing rows get NULL, not guessed history.
ALTER TABLE portable_bindings ADD COLUMN invalidated_reason TEXT
    CHECK(invalidated_reason IS NULL OR (NOT enabled AND invalidated_reason IN
      ('provider-model-withdrawn','provider-effort-withdrawn','provider-destination-changed')));

ALTER TABLE remote_runners ADD COLUMN observed_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE remote_runners ADD COLUMN observed_active TEXT NOT NULL DEFAULT '[]'
    CHECK(json_valid(observed_active) AND json_type(observed_active)='array' AND json_array_length(observed_active) <= 256);

-- A portal Save may confirm selected models not in the last full discovery.
-- This bounded per-destination delta is not a listing and grants no runtime access.
ALTER TABLE portable_providers ADD COLUMN selected_models TEXT NOT NULL DEFAULT '[]'
    CHECK(json_type(selected_models)='array' AND json_array_length(selected_models)<=4096);
DROP VIEW eligible_models;
CREATE VIEW eligible_models AS
    SELECT p.connection_id,m.value model,m.key position FROM portable_providers p,json_each(p.allowed) m
    WHERE p.discovered IS NULL
      OR m.value IN (SELECT value FROM json_each(p.discovered))
      OR m.value IN (SELECT value FROM json_each(p.selected_models));
