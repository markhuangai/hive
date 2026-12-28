DROP VIEW effective_bindings;
CREATE VIEW effective_bindings AS
    SELECT agent_id,connection_id,key_id,destination_revision,model,effort,max_turns,seconds,enabled,levels,harness
    FROM agent_bindings WHERE NOT EXISTS (SELECT 1 FROM portable_store)
    UNION ALL
    SELECT agent_id,connection_id,connection_id,destination_revision,model,effort,max_turns,seconds,enabled,'[]',harness
    FROM portable_bindings WHERE EXISTS (SELECT 1 FROM portable_store);

ALTER TABLE agent_bindings DROP COLUMN budget;
DROP TABLE price_previews;
DROP TABLE model_prices;
-- Backup validation requires contiguous sequence numbers, including retired events.
UPDATE change_log SET kind='retired',subject='' WHERE kind IN ('model_prices.insert','model_prices.update');

-- Preserve the original run, outcome, token counts and references to it.
UPDATE runtime_attempts SET config=json_remove(config,'$.price','$.budget')
WHERE json_type(config,'$.price') IS NOT NULL OR json_type(config,'$.budget') IS NOT NULL;
UPDATE runtime_events SET detail=json_remove(detail,'$.usage.costUsd')
WHERE json_type(detail,'$.usage.costUsd') IS NOT NULL;
UPDATE root_exchanges SET usage=json_remove(usage,'$.costUsd')
WHERE json_type(usage,'$.costUsd') IS NOT NULL;
