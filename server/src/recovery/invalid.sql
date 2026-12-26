SELECT 1 FROM portable_pending
UNION ALL SELECT 1 FROM registry_state WHERE revision < 0
    OR (key_hash IS NULL AND (EXISTS(SELECT 1 FROM registry_secrets)
        OR EXISTS(SELECT 1 FROM registry_connections) OR EXISTS(SELECT 1 FROM provider_shares)))
    OR length(key_hash)<>32
UNION ALL SELECT 1 FROM provider_shares s WHERE length(encrypted)<=28
    OR NOT EXISTS(SELECT 1 FROM owners WHERE owner_id=s.owner_id)
    OR (reservation IS NOT NULL AND NOT EXISTS(SELECT 1 FROM portable_pending WHERE operation_id=s.reservation))
UNION ALL SELECT 1 FROM registry_writes WHERE pending OR length(intent)<>32
UNION ALL SELECT 1 FROM registry_secrets WHERE version<1 OR length(ciphertext)<=28
UNION ALL SELECT 1 FROM registry_calls WHERE length(input_digest)<>32 OR duration_ms<0
UNION ALL SELECT 1 FROM hive_runtime WHERE paused AND (
    EXISTS(SELECT 1 FROM provider_shares) OR EXISTS(SELECT 1 FROM registry_profiles)
    OR EXISTS(SELECT 1 FROM registry_connections WHERE enabled OR NOT stale)
    OR EXISTS(SELECT 1 FROM registry_calls WHERE status='admitted')
    OR EXISTS(SELECT 1 FROM oauth_pending)
    OR EXISTS(SELECT 1 FROM oauth_grants)
    OR EXISTS(SELECT 1 FROM oauth_clients)
    OR EXISTS(SELECT 1 FROM oauth_families))
UNION ALL SELECT 1 FROM portable_pending_evidence
UNION ALL SELECT 1 FROM local_publication
UNION ALL SELECT 1 FROM portable_providers WHERE length(verifier)<>32 OR NOT EXISTS(SELECT 1 FROM portable_store)
UNION ALL SELECT 1 FROM portable_providers p WHERE
    ((p.discovered IS NULL OR EXISTS(SELECT 1 FROM hive_runtime WHERE paused))
      AND json_array_length(p.selected_models)<>0)
    OR EXISTS(SELECT 1 FROM json_each(p.selected_models) s
        WHERE s.type<>'text'
        OR NOT EXISTS(SELECT 1 FROM json_each(p.allowed) a WHERE a.value=s.value)
        OR EXISTS(SELECT 1 FROM json_each(p.discovered) d WHERE d.value=s.value))
    OR EXISTS(SELECT 1 FROM json_each(p.selected_models) GROUP BY value HAVING count(*)>1)
UNION ALL SELECT 1 FROM portable_bindings b JOIN provider_connections c ON c.id=b.connection_id WHERE b.enabled AND
    (NOT c.enabled OR b.destination_revision<>c.destination_revision OR (b.harness='claude')<>(c.protocol='messages')
    OR NOT EXISTS(SELECT 1 FROM eligible_models m WHERE m.connection_id=b.connection_id AND m.model=b.model))
UNION ALL SELECT 1 FROM remote_runners w WHERE local_only AND id IS NOT (SELECT local_runner FROM portable_store)
-- Old schema-11 revokes could retain the final heartbeat's observation. It is
-- inert without a token, live instance or lease. Validate its shape on source;
-- a paused/restored installation must never retain any worker observations.
UNION ALL SELECT 1 FROM remote_runners w WHERE typeof(w.observed_until)<>'integer' OR w.observed_until<0
    OR typeof(w.observed_active)<>'text'
    OR (w.token_digest IS NULL AND (w.instance IS NOT NULL OR w.lease_until<>0))
    OR (w.observed_until=0 AND json_array_length(w.observed_active)<>0)
    OR (w.observed_until<>0 AND EXISTS(SELECT 1 FROM hive_runtime WHERE paused))
    OR json_array_length(w.observed_active)>w.occupied
    OR EXISTS(SELECT 1 FROM json_each(w.observed_active) GROUP BY value HAVING count(*)>1)
    OR EXISTS(SELECT 1 FROM json_each(w.observed_active) j
        WHERE j.type<>'text' OR length(j.value)<>36 OR length(replace(j.value,'-',''))<>32
            OR j.value GLOB '*[^0-9a-f-]*'
            OR substr(j.value,9,1)<>'-' OR substr(j.value,14,1)<>'-'
            OR substr(j.value,19,1)<>'-' OR substr(j.value,24,1)<>'-')
UNION ALL SELECT 1 FROM portable_store WHERE length(document_hash)<>32 OR EXISTS (SELECT 1 FROM environment_secrets)
UNION ALL SELECT 1 FROM portable_store WHERE EXISTS (SELECT 1 FROM provider_keys) OR EXISTS (SELECT 1 FROM agent_bindings)
UNION ALL
SELECT 1 FROM ticket_messages GROUP BY ticket_id HAVING max(position) <> count(*)
UNION ALL SELECT 1 FROM ticket_activity GROUP BY ticket_id HAVING max(position) <> count(*)
UNION ALL SELECT 1 FROM revisions GROUP BY ticket_id HAVING max(number) <> count(*)
UNION ALL SELECT 1 FROM revisions r JOIN tickets t ON t.id=r.ticket_id
    WHERE t.kind='work' AND json_array_length(r.evidence)=0
UNION ALL SELECT 1 FROM environment_secrets WHERE NOT revoked AND recovery_key_id IS NOT (SELECT recovery_key_id FROM hive_runtime)
UNION ALL SELECT 1 FROM provider_keys k LEFT JOIN provider_versions v ON v.key_id=k.id AND v.version=k.version
    WHERE v.operation_id IS NOT k.operation_id OR v.recovery_key_id IS NOT k.recovery_key_id
       OR v.retired IS NOT k.revoked OR k.version<>(SELECT count(*) FROM provider_versions h WHERE h.key_id=k.id)
       OR (NOT k.revoked AND k.recovery_key_id IS NOT (SELECT recovery_key_id FROM hive_runtime))
UNION ALL SELECT 1 FROM provider_versions v JOIN provider_keys k ON k.id=v.key_id
    WHERE v.version<=0 OR v.version>k.version OR (v.version<k.version AND v.retired<>1)
UNION ALL SELECT 1 FROM ticket_blockers WHERE tie_order IS NULL OR tie_order <= 0
UNION ALL SELECT 1 FROM clarifications WHERE tie_order IS NULL OR tie_order <= 0
UNION ALL SELECT 1 FROM assistance WHERE tie_order IS NULL OR tie_order <= 0
UNION ALL SELECT 1 FROM (SELECT coalesce(max(seq),0) AS last, count(*) AS entries FROM change_log) WHERE last <> entries
UNION ALL SELECT 1 FROM tickets t JOIN boards b ON b.id=t.issuer_id
    LEFT JOIN ticket_counters c ON c.board_id=b.id
    WHERE t.ticket_key <> b.prefix || '-' || t.number OR c.last_number IS NULL OR c.last_number<t.number
       OR t.parent_id IS NOT (SELECT json_extract(a.detail,'$.origin.parentId') FROM ticket_activity a WHERE a.ticket_id=t.id AND a.position=1)
       OR t.parent_id=t.id OR NOT EXISTS(SELECT 1 FROM ticket_messages m WHERE m.ticket_id=t.id)
       OR NOT EXISTS(SELECT 1 FROM ticket_activity a WHERE a.ticket_id=t.id)
UNION ALL SELECT 1 FROM ticket_counters c WHERE c.last_number<>(SELECT count(*) FROM tickets t WHERE t.issuer_id=c.board_id)
    +(SELECT count(*) FROM retired_root_numbers n WHERE n.issuer_id=c.board_id)
UNION ALL SELECT 1 FROM retired_root_numbers n LEFT JOIN ticket_counters c ON c.board_id=n.issuer_id
    WHERE c.last_number IS NULL OR n.number>c.last_number OR n.issuer_id<>(SELECT board_id FROM companies)
       OR EXISTS(SELECT 1 FROM tickets t WHERE t.issuer_id=n.issuer_id AND t.number=n.number)
UNION ALL SELECT 1 FROM root_commissions c JOIN tickets t ON t.id=c.ticket_id JOIN companies co ON co.id=t.company_id
    WHERE t.kind<>'work' OR t.parent_id IS NOT NULL OR t.requester_id<>co.root_agent_id
       OR NOT EXISTS(SELECT 1 FROM root_handoffs h WHERE h.ticket_id=t.id AND h.depth=0 AND h.agent=co.root_agent_id)
       OR t.assignee_id IS NOT (SELECT agent FROM root_handoffs h WHERE h.ticket_id=t.id ORDER BY depth DESC LIMIT 1)
UNION ALL SELECT 1 FROM root_handoffs h GROUP BY h.ticket_id HAVING min(h.depth)<>0 OR max(h.depth)<>count(*)-1
UNION ALL SELECT 1 FROM root_schedules s
    WHERE s.team_id IS NOT json_extract(s.details,'$.managerId')
       OR (s.team_id IS NULL)<>(json_extract(s.details,'$.team') IS NULL)
UNION ALL SELECT 1 FROM root_runs r LEFT JOIN root_commissions c ON c.turn=r.turn
    WHERE (r.outcome IN ('skipped','failed','queued'))<>(c.ticket_id IS NULL)
UNION ALL SELECT 1 FROM ticket_blockers b
    WHERE (b.kind='child' AND NOT EXISTS(
            SELECT 1 FROM tickets t WHERE t.id=b.subject AND t.parent_id=b.ticket_id
            AND t.kind='work' AND (t.status='done')=(b.resolved_ms IS NOT NULL)))
       OR (b.kind='question' AND NOT EXISTS(SELECT 1 FROM assistance a WHERE a.id=b.subject AND a.origin=b.ticket_id))
       OR (b.kind='clarification' AND NOT EXISTS(SELECT 1 FROM clarifications c WHERE c.id=b.subject AND c.ticket_id=b.ticket_id))
UNION ALL SELECT 1 FROM assistance a JOIN tickets q ON q.ticket_key=a.question_key
    WHERE q.kind<>'question' OR q.parent_id IS NOT a.origin OR json_extract(a.metadata,'$.questionTicketId') IS NOT q.id
UNION ALL SELECT 1 FROM tickets t LEFT JOIN assistance a ON a.question_key=t.ticket_key
    LEFT JOIN deliveries d ON d.request_id=a.id
    WHERE t.kind='question' AND (a.id IS NULL OR (t.status='done')<>(d.id IS NOT NULL))
UNION ALL SELECT 1 FROM clarifications c JOIN tickets t ON t.id=c.ticket_id
    JOIN companies co ON co.id=t.company_id
    WHERE json_type(c.hops,'$[0].questionMessageId') IS NOT NULL AND (
        json_type(c.hops,'$[0].questionMessageId')<>'text' OR c.route<>'brief' OR c.owner_key IS NOT NULL
        OR t.kind<>'work' OR t.parent_id IS NOT NULL OR c.requester<>co.root_agent_id
        OR c.respondent<>co.owner_id OR t.requester_id<>c.respondent
        OR NOT EXISTS(
            SELECT 1 FROM ticket_messages q WHERE q.id=c.hops->0->>'$.questionMessageId'
                AND q.ticket_id=c.ticket_id AND q.agent_id=c.requester
                AND q.operation_id=c.operation_id AND q.body=c.question
                AND (c.resolution IS NULL OR EXISTS(
                    SELECT 1 FROM ticket_messages a JOIN ticket_receipts r ON r.message_id=a.id
                    WHERE a.id=c.resolution->>'$.sourceMessageId' AND a.ticket_id=c.ticket_id
                        AND a.owner_id=c.respondent AND a.body=c.resolution->>'$.decision'
                        AND a.position>q.position AND r.ticket_id=c.ticket_id
                        AND r.principal_kind='owner' AND r.owner_id=c.respondent
                        AND r.principal_id=c.respondent AND r.action='ticket.clarification_answer'
                ))
        )
    )
UNION ALL SELECT 1 FROM deliveries d JOIN assistance a ON d.request_id=a.id
    JOIN revisions r ON r.id=d.revision_id JOIN tickets t ON t.id=r.ticket_id
    LEFT JOIN review_decisions v ON v.revision_id=r.id
    WHERE a.question_key IS NOT t.ticket_key OR t.status<>'done'
       OR json_extract(v.decision,'$.deliveryId') IS NOT d.id OR json_extract(v.decision,'$.outcome') IS NOT 'approved'
       OR json_extract(d.detail,'$.answer') IS NOT r.result OR json_extract(d.detail,'$.originTicketId') IS NOT a.origin
       OR json_extract(d.detail,'$.revisionId') IS NOT r.id OR json_extract(d.detail,'$.questionTicketId') IS NOT t.id
UNION ALL SELECT 1 FROM ticket_attachments f JOIN tickets t ON t.ticket_key=f.ticket_key
    JOIN runtime_attempts a ON a.id=f.attempt_id
    WHERE t.kind<>'work' OR a.action_kind<>'assignment' OR a.agent_id<>f.uploader
       OR a.claim_id<>f.claim_id OR a.ticket_key<>f.ticket_key OR f.rowid<=0
       OR NOT EXISTS(SELECT 1 FROM runtime_events e WHERE e.attempt_id=a.id AND e.kind='attachment'
           AND e.detail->>'attachmentId'=f.id AND e.detail->>'operationId'=f.operation_id)
UNION ALL SELECT 1 FROM work_progress p JOIN tickets t ON t.id=p.ticket_id
    WHERE t.kind<>'work' OR p.data->>'agentId' IS NOT p.agent_id OR p.data->>'operationId' IS NOT p.operation_id
       OR json_type(p.data,'$.attachmentIds') IS NOT 'array' OR json_array_length(p.data,'$.attachmentIds')>32
       OR EXISTS(SELECT 1 FROM json_each(p.data,'$.attachmentIds') a
                 WHERE NOT EXISTS(SELECT 1 FROM ticket_attachments f WHERE f.id=a.value AND f.ticket_key=t.ticket_key))
UNION ALL SELECT 1 FROM ticket_attachments GROUP BY ticket_key HAVING count(*)>32 OR sum(size)>33554432
UNION ALL SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM tool_policies WHERE id='instance')
UNION ALL SELECT 1 FROM tool_policies WHERE id IS NOT CASE
    WHEN agent_id IS NOT NULL THEN 'agent:'||agent_id
    WHEN ticket_key IS NOT NULL THEN 'ticket:'||ticket_key ELSE 'instance' END
UNION ALL SELECT 1 FROM tool_calls WHERE decision='deny' AND outcome<>'denied'
UNION ALL SELECT 1 FROM runtime_attempts WHERE (runner_id IS NULL)<>(runner_epoch IS NULL)
UNION ALL SELECT 1 FROM runtime_authorizations a WHERE a.approved AND NOT EXISTS(
    SELECT 1 FROM authorized_runtime_workers w WHERE w.runner_id=a.runner_id AND w.agent_id=a.agent_id)
UNION ALL SELECT 1 FROM runtime_attempts r WHERE r.status IN ('starting','running') AND (
    r.installation_id IS NOT (SELECT installation_id FROM hive_runtime)
    OR r.config->>'$.agentId' IS NOT r.agent_id
    OR json_type(r.config,'$.runtimeAuthority.version') IS NOT 'integer'
    OR EXISTS(SELECT 1 FROM runtime_ticket_blocks t WHERE t.ticket_key=r.ticket_key)
    OR NOT EXISTS(
        SELECT 1 FROM authorized_runtime_workers a JOIN remote_runners w ON w.id=a.runner_id
        WHERE a.agent_id=r.agent_id AND a.runner_id=r.runner_id AND w.epoch=r.runner_epoch
            AND w.instance=r.config->>'$.instance' AND w.compatible
            AND a.version=r.config->>'$.runtimeAuthority.version'
            AND a.harness=r.config->>'$.runtimeAuthority.harness'
            AND a.harness=r.config->>'$.harness'
            AND a.mode=r.config->>'$.runtimeAuthority.mode'))
UNION ALL SELECT 1 FROM ticket_actions
    WHERE length(start_occurrence)<>32 OR start_occurrence GLOB '*[^0-9a-f]*'
UNION ALL SELECT 1 FROM manual_starts s LEFT JOIN agent_start_modes m ON m.agent_id=s.agent_id
    LEFT JOIN start_action_state a ON a.id=s.action_id
    WHERE m.mode IS NOT 'manual' OR s.mode_revision IS NOT m.revision OR s.agent_id IS NOT a.actor
        OR s.occurrence IS NOT a.start_occurrence
        OR (s.external_source IS NULL AND a.startable IS NOT 1)
        OR (s.external_source IS NOT NULL AND
          (a.root_followup IS NOT 1 OR a.external_in_progress IS NOT 1 OR s.external_source IS NOT a.followup_message_id))
        OR EXISTS(SELECT 1 FROM hive_runtime WHERE paused)
        OR length(s.operation_id)<>36 OR length(replace(s.operation_id,'-',''))<>32
        OR s.operation_id GLOB '*[^0-9a-f-]*'
        OR substr(s.operation_id,9,1)<>'-' OR substr(s.operation_id,14,1)<>'-'
        OR substr(s.operation_id,19,1)<>'-' OR substr(s.operation_id,24,1)<>'-'
LIMIT 1
