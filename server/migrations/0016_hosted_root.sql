-- One installation has one company, one owner and one Root conversation.
CREATE TABLE root_preferences (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    automatic INTEGER NOT NULL DEFAULT 0 CHECK(automatic IN (0,1))
);
INSERT INTO root_preferences(singleton) VALUES(1);
CREATE TABLE root_operations (
    id TEXT PRIMARY KEY NOT NULL,
    -- NULL reserves an operation accepted on the source after the backup.
    digest BLOB CHECK(length(digest)=32)
);
CREATE TABLE root_turns (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('chat','dispatch','review','clarification')),
    subject TEXT UNIQUE,
    body TEXT NOT NULL,
    zone TEXT NOT NULL,
    created INTEGER NOT NULL,
    reply TEXT,
    fallback TEXT,
    error TEXT,
    -- Turn numbers can be reused after restore. Retry targets one failure.
    failure_id TEXT CHECK((failure_id IS NULL)=(error IS NULL)),
    finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0,1)),
    -- An owner retry stays on its original page until Root answers or
    -- settles the action quietly. Initial internal work remains private.
    retried INTEGER NOT NULL DEFAULT 0 CHECK(retried IN (0,1)),
    in_chat INTEGER AS (kind!='dispatch' AND (kind='chat' OR reply IS NOT NULL
        OR error IS NOT NULL OR (retried AND NOT finished))) VIRTUAL
);
CREATE INDEX pending_root_turns ON root_turns(id) WHERE NOT finished;
CREATE INDEX visible_root_turns ON root_turns(id) WHERE in_chat;
CREATE INDEX open_ticket_ids ON tickets(id) WHERE status<>'done';
-- Only bounded diagnostic metadata belongs in a chat backup.
CREATE TABLE root_exchanges (
    id TEXT PRIMARY KEY NOT NULL,
    turn INTEGER NOT NULL REFERENCES root_turns(id),
    status INTEGER,
    duration_ms INTEGER NOT NULL,
    -- NULL means unconfirmed, including an interrupted exchange.
    usage TEXT CHECK(usage IS NULL OR json_valid(usage)),
    reason TEXT
);
CREATE INDEX root_exchange_turn ON root_exchanges(turn);
CREATE TABLE root_schedules (
    id TEXT PRIMARY KEY NOT NULL,
    turn INTEGER NOT NULL UNIQUE REFERENCES root_turns(id),
    details TEXT NOT NULL CHECK(json_valid(details)),
    team_id TEXT REFERENCES agents(id),
    -- Only the authenticated owner can replace a model-written brief.
    owner_edited INTEGER NOT NULL DEFAULT 0 CHECK(owner_edited IN (0,1)),
    state TEXT NOT NULL CHECK(state IN ('pending','active','queued','paused','cancelled','finished')),
    version INTEGER NOT NULL DEFAULT 1,
    due INTEGER,
    CHECK((state='active')=(due IS NOT NULL))
);
CREATE INDEX due_root_schedules ON root_schedules(due) WHERE state='active';
CREATE TABLE root_runs (
    schedule TEXT NOT NULL REFERENCES root_schedules(id),
    due INTEGER NOT NULL,
    turn INTEGER UNIQUE REFERENCES root_turns(id),
    outcome TEXT NOT NULL CHECK(outcome IN ('queued','working','skipped','failed','summary','dismissed','approval','approved')),
    reason TEXT,
    PRIMARY KEY(schedule,due)
);
CREATE INDEX recent_root_runs ON root_runs(due DESC,schedule);
CREATE UNIQUE INDEX active_root_run ON root_runs(schedule)
    WHERE outcome IN ('queued','working','approval');
-- A run can close after the next deadline but before the timer polls.
-- Record the overlap while closing it. The timer advances the calendar
-- past recorded occurrences without issuing another dispatch.
CREATE TRIGGER skip_root_overlap AFTER UPDATE OF outcome ON root_runs
WHEN OLD.outcome IN ('queued','working','approval')
 AND NEW.outcome IN ('summary','dismissed','approved','failed') BEGIN
    INSERT INTO root_runs(schedule,due,outcome,reason)
    SELECT id,due,'skipped','Previous ticket still open' FROM root_schedules
    WHERE id=OLD.schedule AND state='active' AND due<=unixepoch()
    ON CONFLICT(schedule,due) DO NOTHING;
END;
-- A one-time task has no next date but remains editable until assignment.
-- Settle it with the ticket, dispatch failure or restart. An owner edit or
-- pause changes the schedule first, so the skipped run cannot finish it.
CREATE TRIGGER finish_root_dispatch AFTER UPDATE OF outcome ON root_runs
WHEN OLD.outcome='queued' AND NEW.outcome<>'queued' BEGIN
    UPDATE root_schedules SET state='finished',version=version+1
    WHERE id=NEW.schedule AND state='queued';
END;
CREATE TABLE root_commissions (
    ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES tickets(id),
    turn INTEGER UNIQUE NOT NULL REFERENCES root_turns(id),
    fixed_team INTEGER NOT NULL DEFAULT 1 CHECK(fixed_team IN (0,1)),
    instructions TEXT NOT NULL,
    quiet_when TEXT,
    delivery TEXT NOT NULL CHECK(delivery IN ('Summary','Approval request')),
    outcome TEXT,
    reason TEXT
);
-- This is the active path. Past handoffs remain in the immutable ticket history.
CREATE TABLE root_handoffs (
    ticket_id TEXT NOT NULL REFERENCES root_commissions(ticket_id),
    depth INTEGER NOT NULL,
    agent TEXT NOT NULL REFERENCES agents(id),
    PRIMARY KEY(ticket_id,depth),
    UNIQUE(ticket_id,agent)
);
CREATE TABLE root_approvals (
    revision_id TEXT NOT NULL REFERENCES revisions(id),
    reviewer TEXT NOT NULL REFERENCES agents(id),
    decision TEXT NOT NULL CHECK(json_valid(decision)),
    PRIMARY KEY(revision_id,reviewer)
);

-- Only installations which host Root switch away from the ticket inbox.
-- Reserve both the number and the original owner send, without keeping text.
CREATE TABLE retired_root_numbers (
    issuer_id TEXT NOT NULL REFERENCES boards(id),
    number INTEGER NOT NULL CHECK(number>0),
    operation_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY(issuer_id,number)
);
CREATE TEMP TABLE standalone_root AS
    SELECT t.id,t.ticket_key,t.issuer_id,t.number,m.operation_id
    FROM tickets t JOIN companies c ON c.id=t.company_id
    JOIN ticket_messages m ON m.ticket_id=t.id AND m.owner_id=c.owner_id AND m.position=1
    WHERE EXISTS(SELECT 1 FROM portable_store)
      AND t.issuer_id=c.board_id AND t.board_id=c.board_id
      AND t.assignee_id=c.root_agent_id AND t.requester_id=c.owner_id
      AND t.kind='work' AND t.parent_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM tickets child WHERE child.parent_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM ticket_activity h WHERE h.ticket_id=t.id AND h.detail->>'$.kind'='ticket-delegated')
      AND NOT EXISTS(SELECT 1 FROM assistance a WHERE a.origin=t.id OR a.question_key=t.ticket_key)
      AND NOT EXISTS(SELECT 1 FROM ticket_blockers b WHERE b.ticket_id=t.id AND b.resolved_ms IS NULL)
      AND NOT EXISTS(SELECT 1 FROM clarifications q WHERE q.owner_key=t.ticket_key
          OR (q.ticket_id=t.id AND (q.owner_key IS NOT NULL OR q.resolution IS NULL)))
      -- An unused Start selection or execution restriction alone is not a
      -- claim. Both cascade with an otherwise standalone conversation.
      AND NOT EXISTS(SELECT 1 FROM runtime_attempts r WHERE r.ticket_key=t.ticket_key AND r.status IN ('starting','running','cancelling','uncertain'))
      -- start_action_state matches the current claim, slot and generation.
      -- Keep the claim both before and after the owner selects Retry.
      AND NOT EXISTS(SELECT 1 FROM start_action_state a WHERE a.ticket_id=t.id AND (
          (a.runtime_status='retry' AND a.runtime_reason='owner-decision')
          OR (a.runtime_status IN ('failed','cancelled','resolved') AND EXISTS(
              SELECT 1 FROM runtime_attempts r WHERE r.id=a.runtime_attempt_id AND r.tool IS NULL))
          -- Starting an owner review also claims a slot without a runtime.
          OR (a.external_pickup AND NOT (a.kind='review' AND a.actor=c.owner_id))
          OR a.external_in_progress
          -- Automatic external follow-ups have no manual Start. A progress
          -- receipt after this claim's last reply proves work continued.
          -- Compare receipt order because both writes can share a timestamp.
          OR EXISTS(
              SELECT 1 FROM work_progress p
              JOIN ticket_receipts saved ON saved.owner_id=c.owner_id AND saved.principal_kind='agent'
                  AND saved.principal_id=a.actor AND saved.operation_id=p.operation_id AND saved.ticket_id=p.ticket_id
              JOIN ticket_receipts reply ON reply.ticket_id=a.ticket_id AND reply.message_id=a.root_reply_message_id
              WHERE p.ticket_id=a.ticket_id AND p.agent_id=a.actor AND saved.rowid>reply.rowid
                AND saved.action='ticket.progress' AND saved.intent->>'$.runtimeAttempt' IS NULL
                AND saved.intent->>'$.ticket_progress.expectedAttemptId'=a.attempt_id)))
      AND NOT EXISTS(SELECT 1 FROM registry_calls g JOIN runtime_attempts r ON r.id=g.attempt_id WHERE r.ticket_key=t.ticket_key AND g.status IN ('admitted','uncertain'));
INSERT INTO retired_root_numbers SELECT issuer_id,number,operation_id FROM standalone_root;
CREATE TEMP TABLE standalone_attempts AS
    SELECT id FROM runtime_attempts WHERE ticket_key IN (SELECT ticket_key FROM standalone_root);
DELETE FROM registry_calls WHERE attempt_id IN standalone_attempts;
DELETE FROM tool_calls WHERE attempt_id IN standalone_attempts;
DELETE FROM runtime_events WHERE attempt_id IN standalone_attempts;
DELETE FROM ticket_attachments WHERE ticket_key IN (SELECT ticket_key FROM standalone_root);
DELETE FROM runtime_attempts WHERE id IN standalone_attempts;
DELETE FROM tool_policies WHERE ticket_key IN (SELECT ticket_key FROM standalone_root);
DELETE FROM review_decisions WHERE revision_id IN (SELECT id FROM revisions WHERE ticket_id IN (SELECT id FROM standalone_root));
DELETE FROM revisions WHERE ticket_id IN (SELECT id FROM standalone_root);
DELETE FROM work_progress WHERE ticket_id IN (SELECT id FROM standalone_root);
DELETE FROM ticket_blockers WHERE ticket_id IN (SELECT id FROM standalone_root);
DELETE FROM clarifications WHERE ticket_id IN (SELECT id FROM standalone_root);
DELETE FROM ticket_actions WHERE ticket_id IN (SELECT id FROM standalone_root);
DELETE FROM ticket_receipts WHERE ticket_id IN (SELECT id FROM standalone_root);
DELETE FROM ticket_messages WHERE ticket_id IN (SELECT id FROM standalone_root);
DELETE FROM ticket_activity WHERE ticket_id IN (SELECT id FROM standalone_root);
DELETE FROM tickets WHERE id IN (SELECT id FROM standalone_root);
DROP TABLE standalone_attempts;
DROP TABLE standalone_root;

-- An answer from chat or an escalation cancellation can settle a question
-- outside its own Root turn. Retire an outstanding retry with the question.
CREATE TRIGGER settle_root_clarification AFTER UPDATE OF resolution ON clarifications
WHEN OLD.resolution IS NULL AND NEW.resolution IS NOT NULL BEGIN
    UPDATE root_turns SET finished=1,error=NULL,failure_id=NULL
    WHERE kind='clarification' AND subject=NEW.id AND (NOT finished OR error IS NOT NULL);
END;

CREATE TRIGGER log_root_operation AFTER INSERT ON root_operations BEGIN
    INSERT INTO change_log(kind,subject) VALUES('root.operation',NEW.id);
END;
CREATE TRIGGER log_root_turn AFTER INSERT ON root_turns BEGIN
    INSERT INTO change_log(kind,subject) VALUES('root.turn',NEW.id);
END;
CREATE TRIGGER log_root_receipt AFTER UPDATE ON root_turns BEGIN
    INSERT INTO change_log(kind,subject) VALUES('root.receipt',NEW.id);
END;
CREATE TRIGGER log_root_schedule AFTER INSERT ON root_schedules BEGIN
    INSERT INTO change_log(kind,subject) VALUES('root.schedule',NEW.id);
END;
-- The origin turn can be present in an older backup before the schedule exists.
CREATE TRIGGER log_root_schedule_update AFTER UPDATE ON root_schedules BEGIN
    INSERT INTO change_log(kind,subject) VALUES(
        CASE WHEN NEW.state='cancelled' THEN 'root.schedule.cancelled'
             WHEN OLD.details<>NEW.details OR NEW.state='paused' THEN 'root.schedule.restricted'
             ELSE 'root.schedule' END,json_array(NEW.id,NEW.turn));
END;
CREATE TRIGGER log_root_preference AFTER UPDATE ON root_preferences BEGIN
    INSERT INTO change_log(kind,subject) VALUES(
        CASE WHEN NEW.automatic THEN 'root.preference' ELSE 'root.preference.disabled' END,
        NEW.singleton);
END;

-- Native and hosted turns inherit only the warning, never another attempt's inputs.
CREATE VIEW unconfirmed_ticket_calls AS
    SELECT r.ticket_key FROM runtime_attempts r JOIN registry_calls c ON c.attempt_id=r.id
    WHERE c.status IN ('admitted','uncertain');

-- Recheck authority both when preparing a turn and when calling a tool.
CREATE VIEW hosted_root_actions AS
    SELECT a.id,a.kind,a.ticket_id,a.ready_ms,
           (SELECT count(*) FROM ticket_actions held WHERE held.actor=a.actor AND held.slot IS NOT NULL)
              < (SELECT coalesce(scale,1) FROM agents WHERE id=a.actor) AS available
    FROM start_action_state a JOIN companies co ON a.actor=co.root_agent_id
    JOIN root_commissions c ON c.ticket_id=a.ticket_id JOIN tickets t ON t.id=a.ticket_id
    LEFT JOIN agent_start_modes m ON m.agent_id=a.actor
    WHERE a.kind IN ('review','clarification') AND a.startable AND a.slot IS NULL
      AND NOT (SELECT paused FROM hive_runtime)
      AND NOT EXISTS(SELECT 1 FROM runtime_ticket_blocks b WHERE b.ticket_key=t.ticket_key)
      AND (m.mode IS NOT 'manual' OR EXISTS(
          SELECT 1 FROM manual_starts s WHERE s.action_id=a.id AND s.agent_id=a.actor
            AND s.occurrence=a.start_occurrence AND s.mode_revision=m.revision));
