use super::*;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use tempfile::{Builder, NamedTempFile};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tower_sessions_sqlx_store::SqliteStore;
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Manifest {
    version: u8,
    app_version: String,
    schema_version: u32,
    pub snapshot_id: Uuid,
    pub source_installation_id: String,
    pub company_id: String,
    pub vault_id: String,
    recovery_key_id: Option<String>,
    started_utc: String,
    completed_utc: String,
    pub cutoff: i64,
    pending_attempts: Vec<String>,
    database_sha256: String,
}

#[derive(sqlx::FromRow)]
pub(super) struct StoreState {
    pub installation_id: String,
    pub company_id: String,
    pub vault_id: String,
    recovery_key_id: Option<String>,
    pub seq: i64,
    pub paused: bool,
}

pub(super) async fn state(pool: &SqlitePool) -> Result<StoreState> {
    Ok(sqlx::query_as(
        "SELECT installation_id,c.id company_id,vault_id,recovery_key_id,paused,
         (SELECT coalesce(max(seq),0) FROM change_log) seq FROM hive_runtime,companies c",
    )
    .fetch_one(pool)
    .await?)
}

pub(super) async fn outstanding(pool: &SqlitePool) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar("SELECT id FROM runtime_attempts WHERE status IN ('starting','running','cancelling','uncertain') ORDER BY id")
        .fetch_all(pool).await?)
}

fn utc() -> Result<String> {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|_| Error("invalid-utc-time"))
}

fn file_sha(path: &Path) -> Result<String> {
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let count = file.read(&mut buf)?;
        if count == 0 {
            break;
        }
        hash.update(&buf[..count]);
    }
    Ok(hash
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

pub(super) fn manifest(input: &Snapshot) -> Result<Manifest> {
    let bytes = read_trusted(&input.input.join(MANIFEST), &input.manifest_sha256)?;
    let m: Manifest = serde_json::from_slice(&bytes)?;
    require(
        m.version == FORMAT
            && m.app_version == env!("CARGO_PKG_VERSION")
            && m.schema_version == db::SCHEMA_VERSION,
        "incompatible-snapshot",
    )?;
    let parse_utc =
        |s: &str| OffsetDateTime::parse(s, &Rfc3339).map_err(|_| Error("invalid-manifest"));
    require(
        m.cutoff >= 0
            && parse_utc(&m.started_utc)? <= parse_utc(&m.completed_utc)?
            && m.started_utc.ends_with('Z')
            && m.completed_utc.ends_with('Z')
            && !m.source_installation_id.is_empty()
            && !m.company_id.is_empty()
            && !m.vault_id.is_empty(),
        "invalid-manifest",
    )?;
    Ok(m)
}

pub(super) async fn backup(path: &Path, output: &Path, op: &Operation) -> Result<()> {
    require(!output.try_exists()?, "destination-occupied")?;
    let parent = output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let stage = Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(parent)?;
    let copy = stage.path().join(DATABASE);
    let source = open(&path.join(DATABASE), true).await?;
    let started_utc = utc()?;
    sqlx::query("VACUUM INTO ?")
        .bind(copy.to_str().ok_or(Error("invalid-output-path"))?)
        .execute(&source)
        .await
        .map_err(|_| Error("snapshot-failed"))?;
    source.close().await;
    let completed_utc = utc()?;
    fs::set_permissions(&copy, fs::Permissions::from_mode(0o600))?;
    File::open(&copy)?.sync_all()?;
    let pool = open(&copy, true).await?;
    let saved = state(&pool).await?;
    require(!saved.paused, "paused-installation")?;
    let pending_attempts = outstanding(&pool).await?;
    validate(&pool).await?;
    pool.close().await;
    let m = Manifest {
        version: FORMAT,
        app_version: env!("CARGO_PKG_VERSION").into(),
        schema_version: db::SCHEMA_VERSION,
        snapshot_id: Uuid::new_v4(),
        source_installation_id: saved.installation_id,
        company_id: saved.company_id,
        vault_id: saved.vault_id,
        recovery_key_id: saved.recovery_key_id,
        started_utc,
        completed_utc,
        cutoff: saved.seq,
        pending_attempts,
        database_sha256: file_sha(&copy)?,
    };
    let bytes = serde_json::to_vec_pretty(&m)?;
    let digest = sha(&bytes);
    protected_write(&stage.path().join(MANIFEST), &bytes)?;
    File::open(stage.path())?.sync_all()?;
    fs::DirBuilder::new().mode(0o700).create(output)?;
    fs::rename(stage.path(), output)?;
    let _ = stage.keep();
    File::open(parent)?.sync_all()?;
    log_stage!(op,tracing::Level::INFO,"backup","snapshot-complete",true,
        snapshotId=%m.snapshot_id,sourceInstallationId=%m.source_installation_id,
        companyId=%m.company_id,vaultId=%m.vault_id,recoveryKeyId=m.recovery_key_id.as_deref().unwrap_or(""),
        cutoff=m.cutoff,outstandingCount=m.pending_attempts.len(),manifestSha256=%digest,databaseSha256=%m.database_sha256);
    println!(
        "{}",
        json!({"snapshotId":m.snapshot_id,"manifestSha256":digest,"cutoff":m.cutoff})
    );
    Ok(())
}

async fn schema(pool: &SqlitePool) -> Result<Vec<(String, String, String)>> {
    Ok(sqlx::query_as("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type,name")
        .fetch_all(pool).await?)
}

async fn validate(pool: &SqlitePool) -> Result<()> {
    let expected = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await?;
    sqlx::migrate!()
        .run(&expected)
        .await
        .map_err(|_| Error("reference-migrations-failed"))?;
    SqliteStore::new(expected.clone())
        .migrate()
        .await
        .map_err(|_| Error("reference-sessions-failed"))?;
    require(
        schema(pool).await? == schema(&expected).await?,
        "schema-mismatch",
    )?;
    let migrations =
        "SELECT version,description,success,checksum FROM _sqlx_migrations ORDER BY version";
    let expected_versions = sqlx::query_as::<_, (i64, String, bool, Vec<u8>)>(migrations)
        .fetch_all(&expected)
        .await?;
    require(
        sqlx::query_as::<_, (i64, String, bool, Vec<u8>)>(migrations)
            .fetch_all(pool)
            .await?
            == expected_versions,
        "migration-history-mismatch",
    )?;
    expected.close().await;
    require(
        sqlx::query_scalar::<_, String>("PRAGMA integrity_check")
            .fetch_one(pool)
            .await?
            == "ok",
        "integrity-check-failed",
    )?;
    require(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(pool)
            .await?
            .is_none(),
        "foreign-key-check-failed",
    )?;
    require(
        sqlx::query(include_str!("invalid.sql"))
            .fetch_optional(pool)
            .await?
            .is_none(),
        "invalid-order-or-relationship",
    )?;
    for (raw, team) in
        sqlx::query_as::<_, (String, Option<String>)>("SELECT details,team_id FROM root_schedules")
            .fetch_all(pool)
            .await
            .map_err(|_| Error("invalid-root-schedule"))?
    {
        crate::root::parse_schedule(&raw, team.as_deref(), db::now())
            .map_err(|_| Error("invalid-root-schedule"))?;
    }
    require(
        sqlx::query(
            "SELECT 1 FROM runtime_attempts, hive_runtime
            WHERE (config->>'$.provider'='openai' OR config->>'$.harness' IS NOT NULL
                OR EXISTS(SELECT 1 FROM portable_store))
            AND (json_type(config,'$.revision') IS NOT 'integer'
                OR config->>'$.revision' NOT BETWEEN 0 AND hive_runtime.revision)",
        )
        .fetch_optional(pool)
        .await?
        .is_none(),
        "invalid-runtime-revision",
    )?;
    for policy in sqlx::query_scalar::<_, sqlx::types::Json<crate::tool_policy::Policy>>(
        "SELECT policy FROM tool_policies",
    )
    .fetch_all(pool)
    .await
    .map_err(|_| Error("invalid-tool-policy"))?
    {
        policy
            .validate()
            .map_err(|_| Error("invalid-tool-policy"))?;
    }
    // Read one bounded file at a time, even when a snapshot contains many tickets.
    let mut cursor = 0i64;
    while let Some((row,name,bytes,digest))=sqlx::query_as::<_,(i64,String,Vec<u8>,String)>(
        "SELECT rowid,name,data,digest FROM ticket_attachments WHERE rowid>? ORDER BY rowid LIMIT 1"
    ).bind(cursor).fetch_optional(pool).await? {
        require(crate::attachments::safe_name(&name) && db::sha256_hex(&bytes)==digest,"invalid-attachment")?;
        cursor=row;
    }
    for evidence in sqlx::query_scalar::<_, String>("SELECT evidence FROM revisions")
        .fetch_all(pool)
        .await?
    {
        require(
            crate::tickets::reviews::valid_stored_evidence(&evidence),
            "invalid-stored-evidence",
        )?;
    }
    Ok(())
}

pub(super) async fn pause(tx: &mut sqlx::SqliteConnection) -> Result<u64> {
    sqlx::query("UPDATE hive_runtime SET paused=1,revision=revision+1")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE runtime_attempts SET status=CASE WHEN tool IS NULL THEN 'uncertain' ELSE 'completed' END,
         reason=CASE WHEN tool IS NULL THEN 'recovery' ELSE 'tool-committed' END,token_digest=NULL
        WHERE status IN ('starting','running','cancelling')",
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE runtime_attempts SET token_digest=NULL WHERE token_digest IS NOT NULL")
        .execute(&mut *tx)
        .await?;
    // A pre-recovery Retry is historical intent, not permission to run after
    // reconciling. Keep its exact claim and generation for a fresh owner decision.
    sqlx::query(
        "UPDATE runtime_attempts SET status='resolved',reason='recovery-retry-held',
         token_digest=NULL,cancel_generation=cancel_generation+1
         WHERE status='retry'",
    )
    .execute(&mut *tx)
    .await?;
    // A restored installation never inherits usable runtime consent or pending Starts.
    // Clear these even if the pause is repeated on an already-paused source.
    sqlx::query("UPDATE runtime_authorizations SET approved=0,version=version+1 WHERE approved")
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM manual_starts")
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE provider_writes SET status='cancelled' WHERE status='pending'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE agent_bindings SET enabled=0 WHERE agent_id IN (SELECT agent_id FROM environment_grants)")
        .execute(&mut *tx).await?;
    sqlx::query("UPDATE portable_bindings SET enabled=0 WHERE enabled")
        .execute(&mut *tx)
        .await?;
    // A snapshot's focused selection may predate a later full discovery. Do
    // not carry that extra positive hint into recovery review or authorization.
    sqlx::query("UPDATE portable_providers SET selected_models='[]' WHERE selected_models<>'[]'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM environment_grants")
        .execute(&mut *tx)
        .await?;
    // A revoked enrollment in a previously written schema-11 source may still
    // carry its last observation. It was never authority; clear it without
    // rotating an already-revoked epoch or counting it as a revoked credential.
    sqlx::query(
        "UPDATE remote_runners SET observed_until=0,observed_active='[]'
        WHERE token_digest IS NULL AND (observed_until<>0 OR observed_active<>'[]')",
    )
    .execute(&mut *tx)
    .await?;
    let mut invalidated = 0;
    for statement in [
        "UPDATE remote_runners SET token_digest=NULL,instance=NULL,epoch=epoch+1,lease_until=0,
            observed_until=0,observed_active='[]' WHERE token_digest IS NOT NULL",
        "DELETE FROM tower_sessions",
        "DELETE FROM enrollment_codes",
        "UPDATE credentials SET revoked_at=unixepoch() WHERE revoked_at IS NULL",
        "UPDATE agent_credentials SET revoked_at=unixepoch() WHERE revoked_at IS NULL",
    ] {
        invalidated += sqlx::query(statement)
            .execute(&mut *tx)
            .await?
            .rows_affected();
    }
    Ok(invalidated)
}

pub(super) async fn restore(path: &Path, input: &Snapshot, op: &Operation) -> Result<()> {
    require(fs::read_dir(path)?.next().is_none(), "destination-occupied")?;
    let m = manifest(input)?;
    log_stage!(op,tracing::Level::INFO,"restore","manifest-verified",false,
        snapshotId=%m.snapshot_id,sourceInstallationId=%m.source_installation_id,manifestSha256=%input.manifest_sha256,cutoff=m.cutoff);
    let source = input.input.join(DATABASE);
    require(
        source.symlink_metadata()?.is_file() && fs::read_dir(&input.input)?.count() == 2,
        "unexpected-snapshot-files",
    )?;
    let stage = Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir()?;
    let copy = stage.path().join(DATABASE);
    fs::copy(source, &copy)?;
    require(
        file_sha(&copy)? == m.database_sha256,
        "database-checksum-mismatch",
    )?;
    fs::set_permissions(&copy, fs::Permissions::from_mode(0o600))?;
    let pool = open(&copy, false).await?;
    validate(&pool).await?;
    let saved = state(&pool).await?;
    require(
        saved.company_id == m.company_id
            && saved.vault_id == m.vault_id
            && saved.installation_id == m.source_installation_id
            && saved.recovery_key_id == m.recovery_key_id
            && !saved.paused
            && saved.seq == m.cutoff
            && outstanding(&pool).await? == m.pending_attempts,
        "snapshot-lineage-mismatch",
    )?;
    log_stage!(op,tracing::Level::INFO,"restore","database-verified",false,
        snapshotId=%m.snapshot_id,databaseSha256=%m.database_sha256,companyId=%m.company_id,vaultId=%m.vault_id);
    let mut tx = pool.begin().await?;
    let invalidated = pause(&mut tx).await?;
    let installation = Uuid::new_v4().to_string();
    sqlx::query("UPDATE hive_runtime SET installation_id=?")
        .bind(&installation)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT OR REPLACE INTO recovery(singleton,snapshot_id,manifest_sha256,source_installation_id,cutoff,previous_password_hash)
        SELECT 1,?,?,?,?,password_hash FROM owners")
        .bind(m.snapshot_id.to_string()).bind(&input.manifest_sha256).bind(&m.source_installation_id).bind(m.cutoff)
        .execute(&mut *tx).await?;
    sqlx::query("UPDATE owners SET password_hash=''")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    validate(&pool).await?;
    pool.close().await;
    require(fs::read_dir(path)?.next().is_none(), "destination-occupied")?;
    let mut destination = NamedTempFile::new_in(path)?;
    io::copy(&mut File::open(&copy)?, &mut destination)?;
    destination.as_file().sync_all()?;
    destination
        .persist_noclobber(path.join(DATABASE))
        .map_err(|e| Error::from(e.error))?;
    File::open(path)
        .and_then(|dir| dir.sync_all())
        .map_err(|_| Error("restore-durability-unconfirmed"))?;
    log_stage!(op,tracing::Level::INFO,"restore","recover-owner-required",true,
        snapshotId=%m.snapshot_id,sourceInstallationId=%m.source_installation_id,installationId=%installation,
        companyId=%m.company_id,vaultId=%m.vault_id,cutoff=m.cutoff,credentialCount=invalidated,
        outstandingCount=m.pending_attempts.len(),paused=true);
    println!(
        "{}",
        json!({"installationId":installation,"snapshotId":m.snapshot_id,"paused":true,"pendingAttempts":m.pending_attempts})
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pause_scrubs_only_focused_portable_presence_evidence() {
        let data = tempfile::tempdir().unwrap();
        let pool = db::open(data.path()).await.unwrap();
        SqliteStore::new(pool.clone()).migrate().await.unwrap();
        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO portable_store(singleton,document_hash) VALUES(1,?)")
            .bind(vec![0u8; 32])
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO provider_connections(id,name,provider,base_url,enabled,revision,destination_revision,protocol)
            VALUES(?,'fixture','claude','http://127.0.0.1:9',1,1,1,'messages')")
            .bind(&id).execute(&pool).await.unwrap();
        sqlx::query(r#"INSERT INTO portable_providers(connection_id,verifier,auth,allowed,discovered,selected_models)
            VALUES(?,?,'x-api-key','["listed","focused"]','["listed"]','["focused"]')"#)
            .bind(&id).bind(vec![1u8;32]).execute(&pool).await.unwrap();
        sqlx::query(r#"INSERT INTO model_capabilities(connection_id,destination_revision,model,levels,verified)
            VALUES(?,1,'focused','["high"]',1)"#)
            .bind(&id).execute(&pool).await.unwrap();

        let models = async || {
            sqlx::query_scalar::<_, String>(
                "SELECT model FROM eligible_models WHERE connection_id=? ORDER BY model",
            )
            .bind(&id)
            .fetch_all(&pool)
            .await
            .unwrap()
        };
        assert_eq!(models().await, ["focused", "listed"]);
        assert!(
            sqlx::query(include_str!("invalid.sql"))
                .fetch_optional(&pool)
                .await
                .unwrap()
                .is_none()
        );
        let mut tx = pool.begin().await.unwrap();
        pause(&mut tx).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(models().await, ["listed"]);
        let (allowed, discovered, selected): (String, String, String) = sqlx::query_as(
            "SELECT allowed,discovered,selected_models FROM portable_providers WHERE connection_id=?"
        ).bind(&id).fetch_one(&pool).await.unwrap();
        assert_eq!(allowed, r#"["listed","focused"]"#);
        assert_eq!(discovered, r#"["listed"]"#);
        assert_eq!(selected, "[]");
        let corroboration: String = sqlx::query_scalar(
            "SELECT levels FROM model_capabilities WHERE connection_id=? AND model='focused'",
        )
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(corroboration, r#"["high"]"#);
        assert!(
            sqlx::query(include_str!("invalid.sql"))
                .fetch_optional(&pool)
                .await
                .unwrap()
                .is_none()
        );
    }
}
