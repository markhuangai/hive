mod adapter;
mod api;
mod assets;
mod attachments;
mod config;
mod db;
mod diagnostics;
mod mcp;
mod organization;
mod pricing;
mod providers;
mod recovery;
mod relay;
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

#[tokio::main]
async fn main() {
    if let Err(error) = diagnostics::initialize() {
        eprintln!("Cannot initialize Hive logging: {error}");
        std::process::exit(1)
    }
    let instance: Arc<str> = uuid::Uuid::new_v4().to_string().into();
    let operation = Operation::new(instance.clone(), None, "cli", "startup");
    let result = match config::Cli::parse().command {
        config::Command::Recovery(command) => recovery::run(command, &operation).await,
        config::Command::Health {
            listen,
            compose_port,
            public_origin,
        } => config::health(listen, compose_port, public_origin).await,
        config::Command::Serve {
            data_dir,
            listen,
            public_origin,
            compose_port,
        } => {
            serve(
                &data_dir,
                listen,
                public_origin,
                compose_port,
                instance,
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

type RuntimeResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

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

async fn serve(
    path: &Path,
    address: std::net::SocketAddr,
    public: Vec<String>,
    compose_port: Option<u16>,
    instance: Arc<str>,
    operation: &Operation,
) -> RuntimeResult {
    if !address.ip().is_loopback() && public.is_empty() && compose_port.is_none() {
        return Err("Remote listening requires --public-origin with TLS reverse proxy".into());
    }
    std::fs::create_dir_all(path)?;
    let _guard = recovery::offline(path)?;
    let pool = db::open(path).await?;
    recovery::require_recovered(&pool).await?;
    let store = SqliteStore::new(pool.clone());
    store.migrate().await?;
    let listener = tokio::net::TcpListener::bind(address).await?;
    let bound = listener.local_addr()?;
    let origins = config::origins(config::browser_address(bound, compose_port), &public);
    let hosts = origins
        .iter()
        .map(|v| v.split_once("://").unwrap().1.to_string())
        .collect::<Vec<_>>();
    let loopback_http = (bound.ip().is_loopback() || compose_port.is_some()) && public.is_empty();
    let state = api::AppState {
        pool: pool.clone(),
        origins: Arc::new(origins.clone()),
        loopback_http,
        instance_id: instance,
        passwords: Arc::new(tokio::sync::Semaphore::new(4)),
    };
    sqlx::query("UPDATE provider_writes SET status='cancelled' WHERE status='pending'")
        .execute(&pool)
        .await?;
    runtime::start(state.clone()).await?;
    let mcp_config = rmcp::transport::streamable_http_server::StreamableHttpServerConfig::default()
        .with_allowed_hosts(hosts)
        .with_allowed_origins(origins.clone())
        .enforce_origin_validation()
        .with_json_response(true);
    let cancellation = mcp_config.cancellation_token.clone();
    let mcp_pool = pool.clone();
    let mcp = rmcp::transport::streamable_http_server::StreamableHttpService::new(
        move || {
            Ok(mcp::Identity {
                pool: mcp_pool.clone(),
            })
        },
        Arc::new(
            rmcp::transport::streamable_http_server::session::local::LocalSessionManager::default(),
        ),
        mcp_config.clone(),
    );
    let sessions = SessionManagerLayer::new(diagnostics::SessionStore(store))
        .with_name("hive.sid")
        .with_http_only(true)
        .with_secure(!loopback_http)
        .with_same_site(SameSite::Strict)
        .with_expiry(Expiry::OnInactivity(INACTIVITY));
    let browser = api::routes()
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            api::renew_session,
        ))
        .layer(sessions);
    let app = Router::new()
        .merge(browser)
        .merge(workers::routes(state.clone(), mcp_config))
        .route("/", get(assets::index))
        .route("/sign-in", get(assets::index))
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
    tracing::info!(target:"hive",event="listening",address=%bound,appVersion=env!("CARGO_PKG_VERSION"),schemaVersion=db::SCHEMA_VERSION,uiBuild=env!("HIVE_UI_BUILD"),allowedOrigins=?origins,secureCookie=!loopback_http);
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
    let terminate = async move {
        let mut signal = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("SIGTERM handler");
        tokio::select! { _=tokio::signal::ctrl_c()=>{}, _=signal.recv()=>{} }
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
