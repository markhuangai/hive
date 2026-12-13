use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};
use uuid::Uuid;

static SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub struct Event<'a> {
    pub name: &'a str,
    pub outcome: &'a str,
}

#[derive(Clone)]
pub struct Operation {
    pub id: String,
    pub request_id: String,
    pub parent_id: Option<String>,
    pub session_present: bool,
    pub instance_id: Arc<str>,
    pub transport: &'static str,
    pub route: String,
    pub started: Instant,
}

impl Operation {
    pub fn new(
        instance_id: Arc<str>,
        id: Option<&str>,
        transport: &'static str,
        route: &str,
    ) -> Self {
        Self {
            id: id
                .and_then(|v| Uuid::parse_str(v).ok())
                .unwrap_or_else(Uuid::new_v4)
                .to_string(),
            request_id: Uuid::new_v4().to_string(),
            parent_id: None,
            session_present: false,
            instance_id,
            transport,
            route: route.into(),
            started: Instant::now(),
        }
    }

    pub fn emit(
        &self,
        level: tracing::Level,
        event: Event<'_>,
        reason: &str,
        owner: Option<&str>,
        status: u16,
        committed: bool,
    ) {
        let Event {
            name: event,
            outcome,
        } = event;
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed) + 1;
        macro_rules! log {
            ($level:expr) => { tracing::event!(target: "hive", $level,
                event, outcome, reason, operationId = %self.id, requestId = %self.request_id,
                instanceId = %self.instance_id, sessionPresent = self.session_present, parentOperationId = self.parent_id.as_deref().unwrap_or(""), sequence, elapsedMs = self.started.elapsed().as_millis() as u64,
                transport = self.transport, routeFamily = %self.route, ownerId = owner.unwrap_or(""),
                status, committed, attempt = 1, appVersion = env!("CARGO_PKG_VERSION"),
                schemaVersion = crate::db::SCHEMA_VERSION, uiBuild = env!("HIVE_UI_BUILD")) }
        }
        match level {
            tracing::Level::ERROR => log!(tracing::Level::ERROR),
            tracing::Level::WARN => log!(tracing::Level::WARN),
            tracing::Level::DEBUG => log!(tracing::Level::DEBUG),
            tracing::Level::TRACE => log!(tracing::Level::TRACE),
            _ => log!(tracing::Level::INFO),
        }
    }
}

pub fn initialize() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let level = std::env::var("HIVE_LOG").unwrap_or_else(|_| "info".into());
    let parsed = level.parse::<tracing::Level>()?;
    let filter = tracing_subscriber::filter::Targets::new().with_target("hive", parsed);
    tracing_subscriber::fmt()
        .json()
        .flatten_event(true)
        .with_max_level(parsed)
        .with_writer(std::io::stderr)
        .finish()
        .with(filter)
        .try_init()?;
    Ok(())
}

use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};
