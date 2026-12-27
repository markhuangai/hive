mod adapter;
mod api;
mod assets;
mod attachments;
mod bootstrap;
mod config;
mod db;
mod diagnostics;
mod inference;
mod mcp;
mod oauth;
mod organization;
mod portable;
mod pricing;
mod providers;
mod recovery;
mod registry;
mod relay;
mod root;
mod runtime;
mod tickets;
mod tool_policy;
mod workers;

#[cfg(test)]
mod identity_tests;

use axum::{Router, routing::get};
use clap::Parser;
use diagnostics::{Event, Operation};
use std::{path::Path, sync::Arc};
use tower_sessions::{Expiry, SessionManagerLayer, cookie::SameSite};
use tower_sessions_sqlx_store::SqliteStore;

const INACTIVITY: time::Duration = time::Duration::days(7);

fn main() {
    let cli = config::Cli::parse();
    let instance: Arc<str> = uuid::Uuid::new_v4().to_string().into();
    let operation = Operation::new(instance, None, "cli", "startup");
    let mut preparation = bootstrap::Preparation::default();
    let loaded = (|| {
        let guard = if cli.portable_container {
            preparation.prepare(&cli)?
        } else {
            None
        };
        let settings = cli
            .config
            .as_deref()
            .map(portable::Settings::load)
            .transpose()?;
        Ok::<_, String>((settings, guard))
    })();
    let level = loaded
        .as_ref()
        .ok()
        .and_then(|(s, _)| s.as_ref())
        .map(portable::Settings::level);
    if let Err(error) = diagnostics::initialize(level) {
        eprintln!("Cannot initialize Hive logging: {error}");
        std::process::exit(1)
    }
    if cli.portable_container
        && (matches!(cli.command, config::Command::Serve { .. }) || loaded.is_err())
    {
        preparation.emit(
            &operation,
            loaded.as_ref().err().map(String::as_str),
            diagnostics::effective_level(),
        );
    }
    let (settings, guard) = loaded.unwrap_or_else(|reason| {
        if !cli.portable_container {
            operation.emit(
                tracing::Level::ERROR,
                Event {
                    name: "config.load",
                    outcome: "failed",
                },
                &reason,
                None,
                500,
                false,
            );
        }
        std::process::exit(1);
    });
    run(cli, operation, settings, guard);
}

#[tokio::main]
async fn run(
    cli: config::Cli,
    operation: Operation,
    settings: Option<portable::Settings>,
    guard: Option<std::fs::File>,
) {
    let result: RuntimeResult = match cli.command {
        config::Command::CheckConfig => {
            settings.map(|_| ()).ok_or_else(|| "config-required".into())
        }
        config::Command::Recovery(command) => {
            recovery::run(command, &operation, settings.as_ref()).await
        }
        config::Command::Health {
            listen,
            compose_port,
            public_origin,
        } => config::health(listen, compose_port, public_origin).await,
        config::Command::Serve {
            container,
            data_dir,
            listen,
            public_origin,
            compose_port,
        } => {
            serve(
                &data_dir,
                if container {
                    ([0, 0, 0, 0], 4183).into()
                } else {
                    listen
                },
                public_origin,
                compose_port.or(container.then_some(4183)),
                (settings, container),
                guard,
                &operation,
            )
            .await
        }
        config::Command::EnrollCode {
            data_dir,
            valid_seconds,
        } => issue_code(&data_dir, valid_seconds, &operation).await,
    };
    if let Err(error) = result {
        operation.emit(
            tracing::Level::ERROR,
            Event {
                name: "startup",
                outcome: "failed",
            },
            &format!("{error}"),
            None,
            500,
            false,
        );
        std::process::exit(1);
    }
}

type RuntimeResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

async fn issue_code(path: &Path, valid_seconds: u64, operation: &Operation) -> RuntimeResult {
    let pool = db::open(path).await?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM owners)")
        .fetch_one(&pool)
        .await?;
    if exists {
        return Err("owner-already-enrolled".into());
    }
    let code = db::secret()?;
    sqlx::query("INSERT INTO enrollment_codes(digest,expires_at) VALUES(?,?)")
        .bind(db::digest(&code))
        .bind(db::now() + valid_seconds as i64)
        .execute(&pool)
        .await?;
    println!("{}", code.as_str());
    operation.emit(
        tracing::Level::INFO,
        Event {
            name: "enrollment.code",
            outcome: "issued",
        },
        "host-local",
        None,
        0,
        true,
    );
    pool.close().await;
    Ok(())
}

fn conflicting_configuration() -> bool {
    [
        "HIVE_WORKER_SOCKET",
        "HIVE_SOCKET_DIR",
        "HIVE_SERVICE_KEY_FILE",
        "HIVE_RECOVERY_KEY_ID",
    ]
    .iter()
    .any(|k| std::env::var_os(k).is_some())
}

async fn serve(
    path: &Path,
    address: std::net::SocketAddr,
    public: Vec<String>,
    compose_port: Option<u16>,
    mode: (Option<portable::Settings>, bool),
    guard: Option<std::fs::File>,
    operation: &Operation,
) -> RuntimeResult {
    let (settings, container) = mode;
    if container && settings.is_none() {
        return Err("config-required".into());
    }
    let portable = settings
        .map(|s| portable::Host::new(s, container.then(|| "/run/workers".into())))
        .transpose()?
        .map(Arc::new);
    if portable.is_some() && conflicting_configuration() {
        return Err("conflicting-configuration".into());
    }
    std::fs::create_dir_all(path)?;
    let _guard = match guard {
        Some(guard) => guard,
        None => recovery::offline(path)?,
    };
    let fresh = !path.join("hive.sqlite3").try_exists()?;
    if fresh && portable.is_some() {
        let stage = tempfile::Builder::new()
            .prefix(".hive-init-")
            .tempdir_in(path)?;
        let staged = db::open(stage.path()).await?;
        recovery::require_recovered(&staged).await?;
        SqliteStore::new(staged.clone()).migrate().await?;
        portable::initialize(&staged, portable.as_deref(), true, operation)
            .await
            .map_err(|e| e.0)?;
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&staged)
            .await?;
        staged.close().await;
        let file = stage.path().join("hive.sqlite3");
        std::fs::File::open(&file)?.sync_all()?;
        std::fs::hard_link(file, path.join("hive.sqlite3"))?;
        std::fs::File::open(path)?.sync_all()?;
    }
    let pool = db::open(path).await?;
    recovery::require_recovered(&pool).await?;
    // No in-flight external request survives the serving process. Its peer may
    // already have committed, so preserve the receipt and never redispatch.
    sqlx::query("UPDATE registry_writes SET pending=0 WHERE pending=1")
        .execute(&pool)
        .await?;
    sqlx::query("UPDATE registry_calls SET status='uncertain' WHERE status='admitted'")
        .execute(&pool)
        .await?;
    let store = SqliteStore::new(pool.clone());
    store.migrate().await?;
    portable::initialize(&pool, portable.as_deref(), false, operation)
        .await
        .map_err(|e| e.0)?;
    match tool_policy::take_upgrade_evidence(&pool).await {
        Ok(profiles) => {
            for profile in profiles {
                diagnostics::runtime_event!(operation,tracing::Level::INFO,event="provider.settings",
                    agentId=%profile.agent_id,operationId=%operation.id,stage="schema-upgrade",
                    reason=profile.reason.code(),outcome="applied",committed=true);
            }
        }
        Err(error) => {
            diagnostics::runtime_event!(operation,tracing::Level::ERROR,event="provider.settings",
            operationId=%operation.id,stage="schema-upgrade",reason=error.0,outcome="diagnostic-read-failed")
        }
    }
    let listener = tokio::net::TcpListener::bind(address).await?;
    let bound = listener.local_addr()?;
    let origins = config::origins(config::browser_address(bound, compose_port), &public);
    let hosts = origins
        .iter()
        .map(|v| v.split_once("://").unwrap().1.to_string())
        .collect::<Vec<_>>();
    let loopback_oauth = public.is_empty();
    let state = api::AppState {
        portable,
        local_transport: false,
        pool: pool.clone(),
        origins: Arc::new(origins.clone()),
        loopback_oauth,
        instance_id: operation.instance_id.clone(),
        passwords: Arc::new(tokio::sync::Semaphore::new(4)),
    };
    sqlx::query("UPDATE provider_writes SET status='cancelled' WHERE status='pending'")
        .execute(&pool)
        .await?;
    runtime::start(state.clone()).await?;
    root::start(state.clone()).await?;
    let worker_config =
        rmcp::transport::streamable_http_server::StreamableHttpServerConfig::default()
            .with_allowed_hosts(hosts)
            .with_allowed_origins(origins.clone())
            .enforce_origin_validation()
            .with_json_response(true);
    let cancellation = worker_config.cancellation_token.clone();
    let mcp_pool = pool.clone();
    let mcp_portable = state.portable.clone();
    let mcp = rmcp::transport::streamable_http_server::StreamableHttpService::new(
        move || {
            Ok(mcp::Identity {
                pool: mcp_pool.clone(),
                portable: mcp_portable.clone(),
            })
        },
        Arc::new(
            rmcp::transport::streamable_http_server::session::local::LocalSessionManager::default(),
        ),
        // Public MCP shares the request-relative Origin check in api::observe.
        // Keep the pinned authorities for worker callbacks on their own config.
        worker_config
            .clone()
            .disable_allowed_hosts()
            .disable_allowed_origins(),
    );
    let sessions = SessionManagerLayer::new(diagnostics::SessionStore(store))
        .with_name("hive.sid")
        .with_path(if state.portable.is_some() {
            "/api"
        } else {
            "/"
        })
        .with_http_only(true)
        .with_secure(true)
        .with_same_site(SameSite::Strict)
        .with_expiry(Expiry::OnInactivity(INACTIVITY));
    let browser = if state.portable.is_some() {
        api::routes().merge(oauth::portal())
    } else {
        api::routes()
    };
    let browser = browser
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            api::renew_session,
        ))
        .layer(sessions);
    let public = if state.portable.is_some() {
        oauth::routes()
    } else {
        Router::new()
    };
    let app = public
        .merge(browser)
        .merge(workers::routes(state.clone(), worker_config))
        .route("/", get(assets::index))
        .route("/sign-in", get(assets::index))
        .route("/owner/tickets", get(assets::index))
        .route("/owner/schedules", get(assets::index))
        .route("/owner/tickets/{key}", get(assets::index))
        .route("/owner/tickets/{key}/", get(assets::index))
        .route("/owner/reviews", get(assets::index))
        .route("/owner/reviews/", get(assets::index))
        .route("/owner/settings", get(assets::index))
        .route("/owner/settings/", get(assets::index))
        .route("/owner/teams", get(assets::index))
        .route("/owner/teams/{id}", get(assets::index))
        .route("/owner/agents", get(assets::index))
        .route("/owner/agents/{id}", get(assets::index))
        .route("/assets/{*path}", get(assets::asset))
        .route_service("/mcp", mcp);
    tracing::info!(target:"hive",event="listening",address=%bound,appVersion=env!("CARGO_PKG_VERSION"),schemaVersion=db::SCHEMA_VERSION,uiBuild=env!("HIVE_UI_BUILD"),protocolOrigins=?origins);
    operation.emit(
        tracing::Level::INFO,
        Event {
            name: "startup",
            outcome: "ready",
        },
        "migrations-applied",
        None,
        0,
        false,
    );
    let shutdown = state.portable.clone();
    let terminate = async move {
        let mut signal = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM handler");
        tokio::select! { _=tokio::signal::ctrl_c()=>{}, _=signal.recv()=>{} }
        if let Some(host) = shutdown {
            host.shutdown.send_replace(true);
        }
        cancellation.cancel();
    };
    axum::serve(listener, api::observed(app, state))
        .with_graceful_shutdown(terminate)
        .await?;
    pool.close().await;
    operation.emit(
        tracing::Level::INFO,
        Event {
            name: "shutdown",
            outcome: "completed",
        },
        "signal",
        None,
        0,
        false,
    );
    Ok(())
}
