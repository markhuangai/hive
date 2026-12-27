use super::*;
use crate::providers;
use snapshot::{manifest, outstanding, state};
use uuid::Uuid;

#[derive(Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    seq: i64,
    kind: String,
    subject: String,
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Key {
    id: String,
    version: i64,
    revoked: bool,
    operation_id: String,
    recovery_key_id: String,
    private_owner: Option<String>,
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Destination {
    id: String,
    destination_revision: i64,
    enabled: bool,
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Attempt {
    id: String,
    agent_id: String,
    ticket_key: String,
    claim_id: String,
    status: String,
    tool: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Report {
    version: u8,
    snapshot_id: Uuid,
    manifest_sha256: String,
    company_id: String,
    vault_id: String,
    installation_id: String,
    previous_report_sha256: Option<String>,
    cutoff: i64,
    last_sequence: i64,
    changes: Vec<Change>,
    attempts: Vec<Attempt>,
    external_calls: Vec<(String, String, String, String)>,
    receipts: Vec<(String, String, String)>,
    events: Vec<(String, String, i64)>,
    keys: Vec<Key>,
    environment: Vec<Key>,
    grants: Vec<(String, String)>,
    destinations: Vec<Destination>,
    approvals: Vec<(String, String, i64)>,
}

#[derive(sqlx::FromRow)]
struct Recovery {
    snapshot_id: String,
    source_installation_id: String,
    manifest_sha256: String,
    cutoff: i64,
    issued_report_sha256: Option<String>,
    peer_report_sha256: Option<String>,
    reviewed_seq: Option<i64>,
    previous_password_hash: Option<String>,
}

async fn record(pool: &SqlitePool) -> Result<Option<Recovery>> {
    Ok(sqlx::query_as("SELECT * FROM recovery")
        .fetch_optional(pool)
        .await?)
}

impl Report {
    fn complete(&self) -> bool {
        self.cutoff >= 0
            && self.last_sequence >= self.cutoff
            && self.last_sequence - self.cutoff == self.changes.len() as i64
            && self
                .changes
                .iter()
                .enumerate()
                .all(|(i, c)| c.seq == self.cutoff + i as i64 + 1)
    }
}

pub(super) async fn report(
    pool: &SqlitePool,
    snapshot: &Snapshot,
    output: &Path,
    op: &Operation,
) -> Result<()> {
    require(
        !output.try_exists()? && !output.is_symlink(),
        "destination-occupied",
    )?;
    let m = manifest(snapshot)?;
    let current = state(pool).await?;
    let old = record(pool).await?;
    let previous = old
        .as_ref()
        .filter(|r| r.manifest_sha256 == snapshot.manifest_sha256)
        .and_then(|r| r.peer_report_sha256.clone());
    require(
        current.company_id == m.company_id
            && current.vault_id == m.vault_id
            && current.seq >= m.cutoff
            && (current.installation_id == m.source_installation_id || previous.is_some())
            && (!current.paused
                || old.as_ref().is_some_and(|r| {
                    r.manifest_sha256 == snapshot.manifest_sha256
                        && r.previous_password_hash.is_none()
                        && r.issued_report_sha256.is_some()
                })),
        "source-lineage-mismatch",
    )?;
    let parent = output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut staged = tempfile::NamedTempFile::new_in(parent)?;
    let directory = File::open(parent)?;
    let mut tx = pool.begin().await?;
    require(
        !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM local_publication)")
            .fetch_one(&mut *tx)
            .await?,
        "pending-local-pairing",
    )?;
    let invalidated = snapshot::pause(&mut tx).await?;
    let last_sequence = sqlx::query_scalar("SELECT coalesce(max(seq),0) FROM change_log")
        .fetch_one(&mut *tx)
        .await?;
    let report=Report{
        version:FORMAT,snapshot_id:m.snapshot_id,manifest_sha256:snapshot.manifest_sha256.clone(),
        company_id:current.company_id,vault_id:current.vault_id,installation_id:current.installation_id,
        previous_report_sha256:previous,cutoff:m.cutoff,last_sequence,
        changes:sqlx::query_as("SELECT * FROM change_log WHERE seq>? ORDER BY seq").bind(m.cutoff).fetch_all(&mut *tx).await?,
        attempts:sqlx::query_as("SELECT id,agent_id,ticket_key,claim_id,status,tool FROM runtime_attempts ORDER BY id").fetch_all(&mut *tx).await?,
        external_calls:sqlx::query_as("SELECT operation_id,attempt_id,connection_id,status FROM registry_calls ORDER BY operation_id").fetch_all(&mut *tx).await?,
        receipts:sqlx::query_as("SELECT operation_id,action,ticket_id FROM ticket_receipts WHERE operation_id IN
            (SELECT subject FROM change_log WHERE kind='ticket_receipts.insert' AND seq>?) ORDER BY operation_id")
            .bind(m.cutoff).fetch_all(&mut *tx).await?,
        events:sqlx::query_as("SELECT attempt_id,kind,at FROM runtime_events WHERE attempt_id IN
            (SELECT subject FROM change_log WHERE kind='runtime_events.insert' AND seq>?) ORDER BY id")
            .bind(m.cutoff).fetch_all(&mut *tx).await?,
        environment:sqlx::query_as("SELECT id,version,revoked,private_owner,operation_id,recovery_key_id FROM environment_secrets ORDER BY id").fetch_all(&mut *tx).await?,
        keys:sqlx::query_as("SELECT id,version,revoked,private_owner,operation_id,recovery_key_id FROM provider_keys ORDER BY id").fetch_all(&mut *tx).await?,
        grants:sqlx::query_as("SELECT key_id,agent_id FROM provider_grants ORDER BY key_id,agent_id").fetch_all(&mut *tx).await?,
        destinations:sqlx::query_as("SELECT id,destination_revision,enabled FROM provider_connections ORDER BY id").fetch_all(&mut *tx).await?,
        approvals:sqlx::query_as("SELECT key_id,connection_id,destination_revision FROM provider_approvals ORDER BY key_id,connection_id").fetch_all(&mut *tx).await?,
    };
    require(report.complete(), "incomplete-source-history")?;
    let bytes = serde_json::to_vec_pretty(&report)?;
    let digest = sha(&bytes);
    staged.write_all(&bytes)?;
    staged.as_file().sync_all()?;
    // Never publish a report that would let the peer resume before this source is paused.
    sqlx::query("INSERT OR REPLACE INTO recovery(singleton,snapshot_id,manifest_sha256,source_installation_id,cutoff,
            issued_report_sha256,peer_report_sha256) VALUES(1,?,?,?,?,?,?)")
        .bind(m.snapshot_id.to_string()).bind(&snapshot.manifest_sha256).bind(&m.source_installation_id)
        .bind(m.cutoff).bind(&digest).bind(&report.previous_report_sha256).execute(&mut *tx).await?;
    tx.commit().await?;
    staged
        .persist_noclobber(output)
        .map_err(|e| e.error)
        .and_then(|_| directory.sync_all())
        .map_err(|_| Error("source-paused-report-unconfirmed"))?;
    let pending = outstanding(pool).await?;
    log_stage!(op,tracing::Level::INFO,"source-report","isolated",true,
        snapshotId=%m.snapshot_id,installationId=%report.installation_id,cutoff=m.cutoff,lastSequence=last_sequence,
        credentialCount=invalidated,reportSha256=%digest,outstandingCount=pending.len(),paused=true);
    println!(
        "{}",
        json!({"reportSha256":digest,"cutoff":m.cutoff,"lastSequence":last_sequence,"pendingAttempts":pending})
    );
    Ok(())
}

async fn denials(pool: &SqlitePool, report: &Report, disable: bool) -> Result<u64> {
    let mut tx = pool.begin().await?;
    let mut count = 0;
    let keys: Vec<Key> = sqlx::query_as("SELECT * FROM provider_keys WHERE NOT revoked")
        .fetch_all(&mut *tx)
        .await?;
    for key in keys {
        if !report.keys.iter().any(|k| {
            k.id == key.id
                && !k.revoked
                && k.version == key.version
                && k.operation_id == key.operation_id
                && k.recovery_key_id == key.recovery_key_id
                && k.private_owner == key.private_owner
        }) {
            providers::retire_key(&mut tx, &key.id).await?;
            count += 1;
        }
    }
    for key in sqlx::query_as::<_, Key>("SELECT * FROM environment_secrets WHERE NOT revoked")
        .fetch_all(&mut *tx)
        .await?
    {
        if disable
            || !report.environment.iter().any(|k| {
                k.id == key.id
                    && !k.revoked
                    && k.version == key.version
                    && k.operation_id == key.operation_id
                    && k.recovery_key_id == key.recovery_key_id
            })
        {
            count +=
                sqlx::query("UPDATE environment_secrets SET revoked=1,ciphertext=NULL WHERE id=?")
                    .bind(&key.id)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected();
        }
    }
    providers::release_unused_key(&mut tx).await?;
    let destinations: Vec<Destination> =
        sqlx::query_as("SELECT * FROM provider_connections WHERE enabled")
            .fetch_all(&mut *tx)
            .await?;
    for dest in destinations {
        if !report.destinations.iter().any(|d| {
            d.id == dest.id && d.destination_revision == dest.destination_revision && d.enabled
        }) {
            sqlx::query("UPDATE portable_providers SET review_denied=1 WHERE connection_id=?")
                .bind(&dest.id)
                .execute(&mut *tx)
                .await?;
            count += sqlx::query(
                "UPDATE provider_connections SET enabled=0,revision=revision+1 WHERE id=?",
            )
            .bind(dest.id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
    }
    let grants: Vec<(String, String)> =
        sqlx::query_as("SELECT key_id,agent_id FROM provider_grants")
            .fetch_all(&mut *tx)
            .await?;
    for grant in grants {
        let subject = serde_json::to_string(&grant)?;
        if !report.grants.contains(&grant)
            || report
                .changes
                .iter()
                .any(|c| c.kind == "grant.removed" && c.subject == subject)
        {
            count += sqlx::query("DELETE FROM provider_grants WHERE key_id=? AND agent_id=?")
                .bind(grant.0)
                .bind(grant.1)
                .execute(&mut *tx)
                .await?
                .rows_affected();
        }
    }
    let approvals: Vec<(String, String, i64)> =
        sqlx::query_as("SELECT key_id,connection_id,destination_revision FROM provider_approvals")
            .fetch_all(&mut *tx)
            .await?;
    for approval in approvals {
        let subject = serde_json::to_string(&[&approval.0, &approval.1])?;
        if disable
            || !report.approvals.contains(&approval)
            || report
                .changes
                .iter()
                .any(|c| c.kind == "approval.removed" && c.subject == subject)
        {
            count +=
                sqlx::query("DELETE FROM provider_approvals WHERE key_id=? AND connection_id=?")
                    .bind(approval.0)
                    .bind(approval.1)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected();
        }
    }
    for change in &report.changes {
        if change.kind == "root.operation" {
            // A tab can retry a lost response even when the request itself
            // came after the backup. Reserve its ID without importing the input.
            let id =
                Uuid::parse_str(&change.subject).map_err(|_| Error("invalid-recovery-document"))?;
            count +=
                sqlx::query("INSERT INTO root_operations(id) VALUES(?) ON CONFLICT(id) DO NOTHING")
                    .bind(id.to_string())
                    .execute(&mut *tx)
                    .await?
                    .rows_affected();
        }
        // Never copy a later credential from the source. A changed credential
        // or tool policy requires a new owner decision on the restored host.
        // A source restriction survives rollback. Never copy the newer
        // prompt or grant execution based on the older task definition.
        if change.kind == "root.preference.disabled" {
            count += sqlx::query("UPDATE root_preferences SET automatic=0 WHERE automatic")
                .execute(&mut *tx)
                .await?
                .rows_affected();
        }
        let handled_turn = if change.kind == "root.chat.action" {
            Some(serde_json::from_str::<i64>(&change.subject)?)
        } else if matches!(
            change.kind.as_str(),
            "root.schedule.restricted" | "root.schedule.cancelled"
        ) {
            let (id, turn): (Uuid, i64) = serde_json::from_str(&change.subject)?;
            let state = if change.kind == "root.schedule.cancelled" {
                "cancelled"
            } else {
                "pending"
            };
            count += sqlx::query(
                "UPDATE root_schedules SET state=?,due=NULL,version=version+1
                WHERE id=? AND state IN ('active','queued','paused','pending')",
            )
            .bind(state)
            .bind(id.to_string())
            .execute(&mut *tx)
            .await?
            .rows_affected();
            Some(turn)
        } else {
            None
        };
        if let Some(turn) = handled_turn {
            // Only turns from the shared backup have the same identity.
            // Settle both the worker queue and owner Retry without importing
            // later work or replacing a receipt already in the snapshot.
            count += sqlx::query(
                "UPDATE root_turns SET finished=1,error=NULL,failure_id=NULL,
                    reply='Root handled this request after the backup. The work was not recreated. Check the original result before asking again.'
                 WHERE id=? AND kind='chat' AND (NOT finished OR error IS NOT NULL) AND fallback IS NULL
                   AND EXISTS(SELECT 1 FROM change_log WHERE kind='root.turn'
                       AND subject=CAST(root_turns.id AS TEXT) AND seq<=?)",
            )
            .bind(turn)
            .bind(report.cutoff)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        if change.kind == "registry.secret" {
            count += sqlx::query(
                "UPDATE registry_secrets SET ciphertext=NULL,version=version+1
                 WHERE id=? AND ciphertext IS NOT NULL",
            )
            .bind(&change.subject)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        if change.kind == "registry.connection" {
            count += sqlx::query(
                "UPDATE registry_connections SET encrypted=NULL,enabled=0,stale=1
                 WHERE id=? AND encrypted IS NOT NULL",
            )
            .bind(&change.subject)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        if change.kind == "runtime_ticket_block.set" {
            // A later denial is safe to apply. A later unblocking never removes
            // the restored ticket's restriction without fresh owner review.
            count += sqlx::query(
                "INSERT OR IGNORE INTO runtime_ticket_blocks(ticket_key)
                 SELECT ticket_key FROM tickets WHERE ticket_key=?",
            )
            .bind(&change.subject)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        if change.kind == "agent_start_modes.manual" {
            count += sqlx::query(
                "INSERT INTO agent_start_modes(agent_id,mode,revision)
                 SELECT id,'manual',1 FROM agents WHERE id=?
                 ON CONFLICT(agent_id) DO UPDATE SET mode='manual',revision=agent_start_modes.revision+1
                 WHERE agent_start_modes.mode<>'manual'",
            )
            .bind(&change.subject)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        if matches!(
            change.kind.as_str(),
            "tool_policy.insert" | "tool_policy.update" | "tool_policy.saved"
        ) {
            if let Some(key) = change.subject.strip_prefix("ticket:") {
                count += sqlx::query(
                    "INSERT OR IGNORE INTO runtime_ticket_blocks(ticket_key)
                     SELECT ticket_key FROM tickets WHERE ticket_key=?",
                )
                .bind(key)
                .execute(&mut *tx)
                .await?
                .rows_affected();
            }
            count += sqlx::query(r#"UPDATE tool_policies SET policy='{"files":"off","web":"off","hosts":[],"shell":"off","commands":[]}'
              WHERE id=? AND (policy->>'files'<>'off' OR policy->>'shell'<>'off' OR policy->>'web'<>'off')"#)
                .bind(&change.subject).execute(&mut *tx).await?.rows_affected();
        }
        if change.kind.starts_with("model_prices.") || change.kind.starts_with("capabilities.") {
            count += sqlx::query(
                "UPDATE agent_bindings SET enabled=0 WHERE connection_id=? AND enabled",
            )
            .bind(&change.subject)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        }
        if change.kind.starts_with("agent_bindings.") {
            for statement in [
                "UPDATE agent_bindings SET enabled=0 WHERE agent_id=? AND enabled",
                "UPDATE portable_bindings SET enabled=0 WHERE agent_id=? AND enabled",
            ] {
                count += sqlx::query(statement)
                    .bind(&change.subject)
                    .execute(&mut *tx)
                    .await?
                    .rows_affected();
            }
        }
    }
    count+=sqlx::query("UPDATE agent_bindings AS b SET enabled=0 WHERE enabled AND NOT EXISTS(
        SELECT 1 FROM provider_connections c JOIN provider_keys k ON k.id=b.key_id
        JOIN provider_approvals a ON a.connection_id=c.id AND a.key_id=k.id
        WHERE c.id=b.connection_id AND c.enabled AND NOT k.revoked AND a.destination_revision=c.destination_revision
        AND b.destination_revision=c.destination_revision AND (k.private_owner=b.agent_id OR (k.private_owner IS NULL AND EXISTS(
        SELECT 1 FROM provider_grants g WHERE g.key_id=k.id AND g.agent_id=b.agent_id))))").execute(&mut *tx).await?.rows_affected();
    sqlx::query("UPDATE hive_runtime SET revision=revision+1")
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE recovery SET reviewed_seq=NULL")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(count)
}

pub(super) async fn reconcile(
    pool: &SqlitePool,
    file: &Path,
    digest: &str,
    disable: bool,
    op: &Operation,
) -> Result<()> {
    let report: Report = serde_json::from_slice(&read_trusted(file, digest)?)?;
    let target = state(pool).await?;
    let r = record(pool)
        .await?
        .ok_or(Error("no-recovery-in-progress"))?;
    require(
        report.version == FORMAT
            && report.complete()
            && report.manifest_sha256 == r.manifest_sha256
            && r.snapshot_id == report.snapshot_id.to_string()
            && r.cutoff == report.cutoff
            && target.company_id == report.company_id
            && report.vault_id == target.vault_id
            && report.installation_id != target.installation_id
            && report.previous_report_sha256 == r.issued_report_sha256
            && (r.issued_report_sha256.is_some()
                || report.installation_id == r.source_installation_id),
        "stale-or-incomplete-source-report",
    )?;
    let denied = denials(pool, &report, disable).await?;
    if denied > 0 {
        log_stage!(op,tracing::Level::WARN,"reconcile","later-access-denied",true,
            snapshotId=%r.snapshot_id,rowsMatched=denied,reportSha256=digest,paused=true);
    }
    require(
        !report.attempts.iter().any(|a| {
            matches!(
                a.status.as_str(),
                "starting" | "running" | "cancelling" | "uncertain"
            )
        }) && outstanding(pool).await?.is_empty(),
        "unresolved-attempts",
    )?;
    if !disable {
        providers::verify_keys(pool).await.map_err(Error)?;
    }
    sqlx::query("UPDATE portable_store SET providers_disabled=?")
        .bind(disable)
        .execute(pool)
        .await?;
    sqlx::query("UPDATE recovery SET peer_report_sha256=?,reviewed_seq=(SELECT coalesce(max(seq),0) FROM change_log)")
        .bind(digest).execute(pool).await?;
    log_stage!(op,tracing::Level::INFO,"reconcile","reviewed",true,
        snapshotId=%r.snapshot_id,installationId=%target.installation_id,sourceInstallationId=%report.installation_id,
        cutoff=r.cutoff,lastSequence=report.last_sequence,reportSha256=digest,paused=true);
    Ok(())
}

pub(super) async fn resume(pool: &SqlitePool, digest: &str, op: &Operation) -> Result<()> {
    let r = record(pool)
        .await?
        .ok_or(Error("no-recovery-in-progress"))?;
    let saved = state(pool).await?;
    require(
        r.peer_report_sha256.as_deref() == Some(digest)
            && r.reviewed_seq == Some(saved.seq)
            && outstanding(pool).await?.is_empty(),
        "reconcile-before-resume",
    )?;
    require(
        !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM runtime_authorizations WHERE approved)
                OR EXISTS(SELECT 1 FROM manual_starts)",
        )
        .fetch_one(pool)
        .await?,
        "recovery-controls-not-cleared",
    )?;
    if sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM provider_approvals) OR EXISTS(SELECT 1 FROM environment_secrets WHERE NOT revoked)")
        .fetch_one(pool)
        .await?
    {
        providers::verify_keys(pool).await.map_err(Error)?;
    }
    sqlx::query("UPDATE hive_runtime SET paused=0,revision=revision+1")
        .execute(pool)
        .await?;
    log_stage!(op,tracing::Level::INFO,"resume","owner-confirmed",true,
        snapshotId=%r.snapshot_id,installationId=%saved.installation_id,reportSha256=digest,paused=false);
    Ok(())
}
