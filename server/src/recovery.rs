mod cutover;
mod snapshot;

use crate::{
    RuntimeResult, db,
    diagnostics::{self, Operation},
};
use clap::{Args, Subcommand};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{
    SqlitePool,
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use zeroize::Zeroizing;

const DATABASE: &str = "hive.sqlite3";
const MANIFEST: &str = "manifest.json";
const FORMAT: u8 = 1;

#[derive(Args)]
pub struct Store {
    #[arg(long, default_value = "./hive-data", env = "HIVE_DATA_DIR")]
    data_dir: PathBuf,
}

#[derive(Args)]
pub struct Snapshot {
    #[arg(long)]
    input: PathBuf,
    /// Digest retained separately by the operator at backup time.
    #[arg(long)]
    manifest_sha256: String,
}

#[derive(Subcommand)]
pub enum Command {
    /// Capture a consistent running company into a new directory.
    Backup {
        #[command(flatten)]
        store: Store,
        #[arg(long)]
        output: PathBuf,
    },
    /// Validate an offline snapshot and publish it paused into an empty directory.
    Restore {
        #[command(flatten)]
        store: Store,
        #[command(flatten)]
        snapshot: Snapshot,
    },
    /// Supply a new password on stdin before serving a restored company.
    RecoverOwner {
        #[command(flatten)]
        store: Store,
    },
    /// Pause the isolated source and export changes since the trusted snapshot.
    SourceReport {
        #[command(flatten)]
        store: Store,
        #[command(flatten)]
        snapshot: Snapshot,
        #[arg(long)]
        output: PathBuf,
    },
    /// Apply later denials and confirm remaining permissions. Read owner password on stdin.
    Reconcile {
        #[command(flatten)]
        store: Store,
        #[arg(long)]
        report: PathBuf,
        #[arg(long)]
        report_sha256: String,
        #[arg(long, required = true)]
        source_isolated: bool,
        #[arg(long, required = true)]
        effects_settled: bool,
        /// Confirm the remaining grants and destinations, validating the encrypted keys.
        #[arg(
            long,
            required_unless_present = "disable_providers",
            conflicts_with = "disable_providers"
        )]
        confirm_access: bool,
        /// Clear all destination approvals and disable bindings if keys are unavailable.
        #[arg(long)]
        disable_providers: bool,
    },
    /// Resume only the reviewed installation. Read owner password on stdin.
    Resume {
        #[command(flatten)]
        store: Store,
        #[arg(long)]
        report_sha256: String,
    },
}

#[derive(Debug)]
struct Error(&'static str);

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self(match error.kind() {
            io::ErrorKind::NotFound => "missing-input",
            io::ErrorKind::PermissionDenied => "storage-permission-denied",
            io::ErrorKind::AlreadyExists => "destination-occupied",
            _ => "storage-io-failed",
        })
    }
}
impl From<sqlx::Error> for Error {
    fn from(error: sqlx::Error) -> Self {
        Self(match error {
            sqlx::Error::RowNotFound => "missing-company-or-recovery-state",
            sqlx::Error::Database(ref db) if db.code().as_deref() == Some("11") => "corrupt-sqlite",
            _ => "sqlite-operation-failed",
        })
    }
}
impl From<serde_json::Error> for Error {
    fn from(_: serde_json::Error) -> Self {
        Self("invalid-recovery-document")
    }
}
type Result<T> = std::result::Result<T, Error>;

fn require(valid: bool, cause: &'static str) -> Result<()> {
    if valid { Ok(()) } else { Err(Error(cause)) }
}

pub(super) fn offline(path: &Path) -> std::result::Result<File, &'static str> {
    let lock = File::open(path).map_err(|_| "data-directory-unavailable")?;
    lock.try_lock().map_err(|_| "stop-hive-before-recovery")?;
    Ok(lock)
}

pub(super) async fn require_recovered(pool: &SqlitePool) -> RuntimeResult {
    if sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM recovery WHERE previous_password_hash IS NOT NULL)",
    )
    .fetch_one(pool)
    .await?
    {
        return Err("recover-owner-required".into());
    }
    Ok(())
}

async fn open(file: &Path, read_only: bool) -> Result<SqlitePool> {
    require(
        file.symlink_metadata()?.is_file(),
        "expected-regular-database",
    )?;
    let options = SqliteConnectOptions::new()
        .filename(file)
        .create_if_missing(false)
        .read_only(read_only)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(10));
    Ok(SqlitePoolOptions::new()
        .max_connections(2)
        .connect_with(options)
        .await?)
}

fn password() -> Result<Zeroizing<String>> {
    let mut password = Zeroizing::new(String::new());
    io::stdin().lock().take(259).read_to_string(&mut password)?;
    if password.ends_with('\n') {
        password.pop();
        if password.ends_with('\r') {
            password.pop();
        }
    }
    require(
        db::valid_password(&password),
        "password-length-12-to-256-bytes",
    )?;
    Ok(password)
}

async fn recover_owner(
    pool: &SqlitePool,
    settings: Option<&crate::portable::Settings>,
) -> Result<()> {
    let previous: Option<String> =
        sqlx::query_scalar("SELECT previous_password_hash FROM recovery WHERE singleton=1")
            .fetch_one(pool)
            .await?;
    let previous = previous.ok_or(Error("owner-already-recovered"))?;
    let password = password()?;
    require(
        settings.is_none_or(|s| s.matches_secret(&password)),
        "recovery-portal-mismatch",
    )?;
    require(
        !db::verify_password(&password, &previous),
        "choose-a-new-password",
    )?;
    let hash = db::hash_password(&password).map_err(Error)?;
    let mut tx = pool.begin().await?;
    sqlx::query("UPDATE owners SET password_hash=?")
        .bind(hash)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE recovery SET previous_password_hash=NULL")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

async fn authorize(pool: &SqlitePool) -> Result<()> {
    let (paused, hash): (bool,String) = sqlx::query_as(
        "SELECT paused,password_hash FROM hive_runtime,owners,recovery WHERE previous_password_hash IS NULL")
        .fetch_one(pool).await?;
    require(paused, "installation-not-paused")?;
    require(
        db::verify_password(&password()?, &hash),
        "owner-authentication-failed",
    )
}

use db::sha256_hex as sha;

fn protected_write(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut out = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    out.write_all(bytes)?;
    out.sync_all()?;
    Ok(())
}

fn read_trusted(path: &Path, expected: &str) -> Result<Vec<u8>> {
    require(
        path.symlink_metadata()?.is_file(),
        "expected-regular-document",
    )?;
    let bytes = fs::read(path)?;
    require(sha(&bytes) == expected, "document-checksum-mismatch")?;
    Ok(bytes)
}

macro_rules! log_stage {
    ($op:expr,$level:expr,$stage:expr,$reason:expr,$committed:expr,$($fields:tt)*) => {
        tracing::event!(target:"hive", $level, event="recovery",stage=$stage,reason=$reason,
            outcome=if $committed {"completed"} else {"pending"},committed=$committed,
            instanceId=%$op.instance_id,operationId=%$op.id,requestId=%$op.request_id,
            sequence=diagnostics::SEQUENCE.fetch_add(1,std::sync::atomic::Ordering::Relaxed)+1,
            elapsedMs=$op.started.elapsed().as_millis() as u64,
            appVersion=env!("CARGO_PKG_VERSION"),schemaVersion=db::SCHEMA_VERSION,uiBuild=env!("HIVE_UI_BUILD"),
            transport="cli", $($fields)*);
    };
}
use log_stage;

pub async fn run(
    command: Command,
    op: &Operation,
    settings: Option<&crate::portable::Settings>,
) -> RuntimeResult {
    let stage = match command {
        Command::Backup { .. } => "backup",
        Command::Restore { .. } => "restore",
        Command::RecoverOwner { .. } => "recover-owner",
        Command::SourceReport { .. } => "source-report",
        Command::Reconcile { .. } => "reconcile",
        Command::Resume { .. } => "resume",
    };
    if let Err(Error(reason)) = execute(command, op, settings).await {
        let level = if matches!(stage, "resume" | "reconcile" | "recover-owner") {
            tracing::Level::WARN
        } else {
            tracing::Level::ERROR
        };
        op.emit(
            level,
            diagnostics::Event {
                name: stage,
                outcome: match (stage, reason) {
                    ("restore", "restore-durability-unconfirmed") => "target-unconfirmed",
                    ("restore", _) => "target-unchanged",
                    _ => "blocked",
                },
            },
            reason,
            None,
            0,
            false,
        );
        return Err(reason.into());
    }
    op.emit(
        tracing::Level::INFO,
        diagnostics::Event {
            name: stage,
            outcome: "completed",
        },
        "committed",
        None,
        0,
        true,
    );
    Ok(())
}

async fn execute(
    command: Command,
    op: &Operation,
    settings: Option<&crate::portable::Settings>,
) -> Result<()> {
    let path = match &command {
        Command::Backup { store, output } => {
            return snapshot::backup(&store.data_dir, output, op).await;
        }
        Command::Restore { store, .. }
        | Command::RecoverOwner { store }
        | Command::SourceReport { store, .. }
        | Command::Reconcile { store, .. }
        | Command::Resume { store, .. } => store.data_dir.clone(),
    };
    let _guard = offline(&path).map_err(Error)?;
    if let Command::Restore { snapshot, .. } = command {
        return snapshot::restore(&path, &snapshot, op).await;
    }
    let pool = open(&path.join(DATABASE), false).await?;
    let portable: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM portable_store)")
        .fetch_one(&pool)
        .await?;
    require(
        portable == settings.is_some(),
        "configuration-mode-mismatch",
    )?;
    if let Some(settings) = settings {
        require(
            !sqlx::query_scalar::<_, bool>("SELECT EXISTS(SELECT 1 FROM portable_pending)")
                .fetch_one(&pool)
                .await?,
            "pending-config-write",
        )?;
        if !matches!(command, Command::RecoverOwner { .. }) {
            let hash: String = sqlx::query_scalar("SELECT password_hash FROM owners")
                .fetch_one(&pool)
                .await?;
            require(
                db::verify_password(&settings.document.portal.secret, &hash),
                "recovery-portal-mismatch",
            )?;
        }
        if !matches!(
            command,
            Command::Reconcile {
                disable_providers: true,
                ..
            } | Command::RecoverOwner { .. }
        ) {
            let disabled: bool =
                sqlx::query_scalar("SELECT providers_disabled FROM portable_store")
                    .fetch_one(&pool)
                    .await?;
            if !disabled || !matches!(command, Command::Resume { .. }) {
                settings.verify(&pool).await.map_err(|e| Error(e.0))?
            }
        }
    }
    let result = match command {
        Command::RecoverOwner { .. } => recover_owner(&pool, settings).await,
        Command::SourceReport {
            snapshot, output, ..
        } => cutover::report(&pool, &snapshot, &output, op).await,
        Command::Reconcile {
            report,
            report_sha256,
            disable_providers,
            source_isolated,
            effects_settled,
            ..
        } => {
            require(source_isolated && effects_settled, "cutover-unconfirmed")?;
            authorize(&pool).await?;
            cutover::reconcile(&pool, &report, &report_sha256, disable_providers, op).await
        }
        Command::Resume { report_sha256, .. } => {
            authorize(&pool).await?;
            cutover::resume(&pool, &report_sha256, op).await
        }
        _ => unreachable!(),
    };
    pool.close().await;
    result
}
