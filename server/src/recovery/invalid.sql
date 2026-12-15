SELECT 1 FROM portable_pending
UNION ALL SELECT 1 FROM local_publication
UNION ALL SELECT 1 FROM portable_providers WHERE length(verifier)<>32 OR NOT EXISTS(SELECT 1 FROM portable_store)
UNION ALL SELECT 1 FROM portable_bindings b JOIN provider_connections c ON c.id=b.connection_id WHERE b.enabled AND
    (NOT c.enabled OR b.destination_revision<>c.destination_revision OR (b.harness='claude')<>(c.protocol='messages')
    OR NOT EXISTS(SELECT 1 FROM eligible_models m WHERE m.connection_id=b.connection_id AND m.model=b.model))
UNION ALL SELECT 1 FROM remote_runners w WHERE local_only AND id IS NOT (SELECT local_runner FROM portable_store)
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
UNION ALL SELECT 1 FROM ticket_blockers b
    WHERE (b.kind='question' AND NOT EXISTS(SELECT 1 FROM assistance a WHERE a.id=b.subject AND a.origin=b.ticket_id))
       OR (b.kind='clarification' AND NOT EXISTS(SELECT 1 FROM clarifications c WHERE c.id=b.subject AND c.ticket_id=b.ticket_id))
UNION ALL SELECT 1 FROM assistance a JOIN tickets q ON q.ticket_key=a.question_key
    WHERE q.kind<>'question' OR q.parent_id IS NOT a.origin OR json_extract(a.metadata,'$.questionTicketId') IS NOT q.id
UNION ALL SELECT 1 FROM tickets t LEFT JOIN assistance a ON a.question_key=t.ticket_key
    LEFT JOIN deliveries d ON d.request_id=a.id
    WHERE t.kind='question' AND (a.id IS NULL OR (t.status='done')<>(d.id IS NOT NULL))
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
LIMIT 1
