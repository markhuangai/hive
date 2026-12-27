use crate::{
    db,
    diagnostics::{Event, Operation, OrganizationFields},
    tickets::{self, Command},
};
use crate::{providers, runtime};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Extension, FromRequestParts, Path, Query, Request, State},
    http::{HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::sync::Arc;
use tokio::sync::Semaphore;
use tower_sessions::Session;
use uuid::Uuid;
use zeroize::Zeroizing;

#[derive(Clone)]
pub struct AppState {
    pub portable: Option<Arc<crate::portable::Host>>,
    pub local_transport: bool,
    pub pool: SqlitePool,
    pub origins: Arc<Vec<String>>,
    pub loopback_oauth: bool,
    pub instance_id: Arc<str>,
    pub passwords: Arc<Semaphore>,
}

#[derive(Clone, Debug)]
pub enum Principal {
    Owner { owner_id: String },
    Agent { owner_id: String, agent_id: String },
}

impl Principal {
    pub fn owner_id(&self) -> &str {
        match self {
            Self::Owner { owner_id } | Self::Agent { owner_id, .. } => owner_id,
        }
    }
}

#[derive(Clone)]
struct Outcome {
    code: &'static str,
    cause: String,
    committed: bool,
    owner: Option<String>,
}

pub struct Failure {
    pub status: StatusCode,
    code: &'static str,
    cause: String,
    committed: bool,
}

impl Failure {
    pub fn new(status: StatusCode, code: &'static str) -> Self {
        Self {
            status,
            code,
            cause: code.into(),
            committed: false,
        }
    }
    pub(crate) fn storage(error: sqlx::Error) -> Self {
        let cause = error
            .as_database_error()
            .and_then(|v| v.code())
            .map(|v| v.into_owned())
            .unwrap_or_else(|| "storage-connection".into());
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "storage-failed",
            cause,
            committed: false,
        }
    }
    fn session(committed: bool) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "session-store-failed",
            cause: "session-store".into(),
            committed,
        }
    }
}

impl From<crate::organization::Error> for Failure {
    fn from(error: crate::organization::Error) -> Self {
        match error {
            crate::organization::Error::OwnerRequired => {
                Self::new(StatusCode::FORBIDDEN, "owner-required")
            }
            crate::organization::Error::Invalid(code) => {
                Self::new(StatusCode::UNPROCESSABLE_ENTITY, code)
            }
            crate::organization::Error::Conflict(code) => Self::new(StatusCode::CONFLICT, code),
            crate::organization::Error::Cycle(_) => {
                Self::new(StatusCode::CONFLICT, "reporting-cycle")
            }
            crate::organization::Error::Internal(code) => {
                Self::new(StatusCode::INTERNAL_SERVER_ERROR, code)
            }
            crate::organization::Error::Storage(error) => Self::storage(error),
        }
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let mut response =
            (self.status, Json(serde_json::json!({"code":self.code}))).into_response();
        response.extensions_mut().insert(Outcome {
            code: self.code,
            cause: self.cause,
            committed: self.committed,
            owner: None,
        });
        response
    }
}

type ApiResult = Result<Response, Failure>;

pub(crate) fn success(
    body: impl Serialize,
    owner: Option<String>,
    committed: bool,
    reason: &str,
) -> Response {
    let mut response = Json(body).into_response();
    response.extensions_mut().insert(Outcome {
        code: "completed",
        cause: reason.into(),
        committed,
        owner,
    });
    response
}

// A missing Origin is only meaningful for a client using a bearer-capable
// handler. Session endpoints (including sign-in, before a cookie exists)
// always require it on writes. Supplied origins are checked in observe.
async fn require_browser_origin(request: Request, next: Next) -> Response {
    if !request.method().is_safe() && !request.headers().contains_key(header::ORIGIN) {
        return Failure::new(StatusCode::FORBIDDEN, "origin-denied").into_response();
    }
    next.run(request).await
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/session", get(session_state))
        .route("/api/enroll", post(enroll))
        .route("/api/sign-in", post(sign_in))
        .route("/api/sign-out", post(sign_out))
        .route("/api/identity", get(identity))
        .route("/api/company", post(setup_company))
        .route("/api/root/runs", get(root_runs))
        .route(
            "/api/root/preview",
            post(root_preview).layer(DefaultBodyLimit::max(65536)),
        )
        .route(
            "/api/root",
            get(root_read).merge(post(root_command).layer(DefaultBodyLimit::max(65536))),
        )
        .route(
            "/api/organization",
            get(organization).post(edit_organization),
        )
        .route(
            "/api/agent-credential",
            get(read_agent_credential).post(mint_agent_credential),
        )
        .route(
            "/api/agent-credential/revoke",
            post(revoke_agent_credential),
        )
        .route("/api/credential", get(credential).post(mint))
        .route("/api/credential/settle", post(settle_mint))
        .route("/api/credential/revoke", post(revoke))
        .route_layer(middleware::from_fn(require_browser_origin))
        .route(
            "/api/registry",
            get(registry_read).merge(post(registry_save).layer(DefaultBodyLimit::max(1024 * 1024))),
        )
        .route(
            "/api/registry/operations/{id}",
            get(registry_receipt).post(registry_receipt),
        )
        .route("/api/directory", get(directory))
        .route("/api/tickets", get(ticket_list).post(ticket_create))
        .route("/api/tickets/claim", post(ticket_claim))
        .route("/api/tickets/board/{id}", get(ticket_board))
        .route(
            "/api/providers",
            get(catalog).merge(post(configure).layer(DefaultBodyLimit::max(48 * 1024))),
        )
        .route(
            "/api/providers/file",
            post(save_file).layer(DefaultBodyLimit::max(1024 * 1024)),
        )
        .route(
            "/api/providers/discover",
            post(discover).layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route("/api/providers/test", post(test_provider))
        .route(
            "/api/providers/shares/use",
            post(use_provider_share).layer(DefaultBodyLimit::max(1024 * 1024)),
        )
        .route(
            "/api/providers/shares",
            get(provider_shares)
                .merge(post(share_provider).layer(DefaultBodyLimit::max(32 * 1024))),
        )
        .route("/api/providers/model", post(model))
        .route("/api/providers/models", post(models))
        .route("/api/providers/pricing", post(pricing))
        .route(
            "/api/providers/operations/{id}",
            get(provider_receipt).post(settle_write),
        )
        .route(
            "/api/tool-policy",
            get(tool_permissions)
                .merge(post(save_permissions).layer(DefaultBodyLimit::max(512 * 1024))),
        )
        .route("/api/runtime", get(attempts).post(control))
        .route("/api/runners", get(runners).post(manage_runner))
        .route("/api/teams/status", get(teams_status))
        .route("/api/tickets/work/{id}", get(ticket_work))
        .route(
            "/api/agents/{id}/start-mode",
            get(agent_start_mode).post(edit_agent_start_mode),
        )
        .route("/api/tickets/{key}/{action}", post(ticket_action))
        .route("/api/tickets/{key}", get(ticket_read))
        .route("/api/tickets/{key}/messages", post(ticket_append))
        .route("/api/tickets/{key}/attachments", get(attachment_list))
        .route(
            "/api/tickets/{key}/attachments/{id}",
            get(attachment_download),
        )
        .layer(DefaultBodyLimit::max(8192))
}

pub(crate) fn retire_root_cookie(response: &mut Response) {
    response.headers_mut().append(
        header::SET_COOKIE,
        HeaderValue::from_static("hive.sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict"),
    );
}

pub async fn renew_session(
    State(state): State<AppState>,
    Extension(operation): Extension<Operation>,
    session: Session,
    request: Request,
    next: Next,
) -> Response {
    let excluded = matches!(
        request.uri().path(),
        "/api/enroll" | "/api/sign-in" | "/api/sign-out"
    );
    let mut response = next.run(request).await;
    let owner = response
        .extensions()
        .get::<Outcome>()
        .and_then(|outcome| outcome.owner.clone());
    if excluded || !response.status().is_success() || owner.is_none() || session.id().is_none() {
        return response;
    }
    let owner = owner.unwrap();
    let id = session.id().unwrap().to_string();
    match refresh_session(&state.pool, &id).await {
        Ok((Some(previous), Some(resulting), 1)) => {
            let cookie = tower_sessions::cookie::Cookie::build(("hive.sid", id))
                .path(if state.portable.is_some() {
                    "/api"
                } else {
                    "/"
                })
                .http_only(true)
                .same_site(tower_sessions::cookie::SameSite::Strict)
                .secure(true)
                .max_age(crate::INACTIVITY)
                .build();
            response.headers_mut().append(
                header::SET_COOKIE,
                HeaderValue::from_str(&cookie.to_string()).expect("session cookie header"),
            );
            operation.session_renewal(&owner, "renewed", Some(previous), Some(resulting), 1, true);
        }
        Ok((previous, resulting, matched)) => {
            operation.session_renewal(&owner, "session-ended", previous, resulting, matched, false);
        }
        Err(reason) => operation.session_renewal(&owner, &reason, None, None, 0, false),
    }
    response
}

async fn refresh_session(
    pool: &SqlitePool,
    id: &str,
) -> Result<
    (
        Option<time::OffsetDateTime>,
        Option<time::OffsetDateTime>,
        u64,
    ),
    String,
> {
    let mut tx = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        pool.begin_with("BEGIN IMMEDIATE"),
    )
    .await
    .map_err(|_| "session-renewal-busy".to_string())?
    .map_err(session_renewal_error)?;
    let now = time::OffsetDateTime::now_utc();
    let previous: Option<time::OffsetDateTime> =
        sqlx::query_scalar("SELECT expiry_date FROM tower_sessions WHERE id=?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(session_renewal_error)?;
    let Some(previous) = previous.filter(|expiry| *expiry > now) else {
        tx.commit().await.map_err(session_renewal_error)?;
        return Ok((previous, None, 0));
    };
    let resulting = previous.max(now + crate::INACTIVITY);
    let matched =
        sqlx::query("UPDATE tower_sessions SET expiry_date=? WHERE id=? AND expiry_date>?")
            .bind(resulting)
            .bind(id)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(session_renewal_error)?
            .rows_affected();
    tx.commit().await.map_err(session_renewal_error)?;
    Ok((Some(previous), Some(resulting), matched))
}

fn session_renewal_error(error: sqlx::Error) -> String {
    error
        .as_database_error()
        .and_then(|value| value.code())
        .map_or_else(
            || "session-renewal-storage".into(),
            |code| format!("session-renewal-sqlite-{code}"),
        )
}

pub async fn observe(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let mcp = path == "/mcp" || path.starts_with("/mcp/");
    let route = if path.starts_with("/api/") {
        request
            .extensions()
            .get::<axum::extract::MatchedPath>()
            .map(|p| p.as_str().to_owned())
            .unwrap_or_else(|| "/api".into())
    } else if path.starts_with("/runner/") {
        "/runner".into()
    } else if mcp {
        "/mcp".into()
    } else if matches!(path, "/v1/messages" | "/v1/responses") {
        path.to_owned()
    } else if path.starts_with("/assets/") {
        "/assets".into()
    } else {
        "ui".into()
    };
    let mut operation = Operation::new(
        state.instance_id.clone(),
        request
            .headers()
            .get("x-operation-id")
            .and_then(|v| v.to_str().ok()),
        if mcp { "mcp" } else { "http" },
        &route,
    );
    operation.session_present = request.headers().contains_key("mcp-session-id");
    operation.parent_id = request
        .headers()
        .get("x-parent-operation-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| Uuid::parse_str(v).ok())
        .map(|v| v.to_string());
    operation.emit(
        tracing::Level::INFO,
        Event {
            name: "request",
            outcome: "started",
        },
        "",
        None,
        0,
        false,
    );
    request.extensions_mut().insert(operation.clone());
    let path = request.uri().path();
    let headers = request.headers();
    let browser_flow = crate::oauth::browser_flow(path);
    let pinned = state.local_transport
        || path.starts_with("/runner/")
        || path.starts_with("/v1/")
        || path.starts_with("/.well-known/")
        || (!browser_flow && (path.starts_with("/oauth/") || path.starts_with("/api/oauth/")));
    let exchange = state.portable.is_some()
        && matches!(path, "/oauth/token" | "/oauth/revoke")
        && !headers.contains_key(header::COOKIE);
    let bearer_client = path.starts_with("/api/")
        && !pinned
        && !browser_flow
        && headers.contains_key(header::AUTHORIZATION)
        && !headers.contains_key(header::COOKIE);
    let require_origin = !request.method().is_safe() && !mcp && !exchange && !bearer_client;
    let origin = crate::config::request_origin(headers, &state.origins, pinned, require_origin);
    let callback = if browser_flow || path == "/api/oauth" {
        origin
            .as_deref()
            .and_then(|origin| crate::oauth::browser_callback(&state, headers, origin))
    } else {
        None
    };
    let mut session_failure = None;
    let mut response = if origin.is_none() || (browser_flow && callback.is_none()) {
        Failure::new(StatusCode::FORBIDDEN, "origin-denied").into_response()
    } else if mcp && ambiguous_credentials(request.headers()) {
        Failure::new(StatusCode::BAD_REQUEST, "ambiguous-credentials").into_response()
    } else if mcp {
        let bearer = request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let auth = if path == "/mcp" {
            crate::oauth::authenticate(&state, request.headers(), bearer).await
        } else {
            authenticate_mcp(&state, bearer).await
        };
        match auth {
            Ok((principal, proof)) => {
                if let Some(proof) = proof {
                    request.extensions_mut().insert(proof);
                }
                request.headers_mut().remove(header::AUTHORIZATION);
                request.headers_mut().remove(header::COOKIE);
                request.extensions_mut().insert(principal);
                next.run(request).await
            }
            Err(failure) => {
                let mut response = failure.into_response();
                if path == "/mcp" {
                    crate::oauth::challenge(&state, request.headers(), &mut response);
                }
                response
            }
        }
    } else {
        if let Some(callback) = callback {
            request.extensions_mut().insert(callback);
        }
        let (response, cause) = crate::diagnostics::session_response(next.run(request)).await;
        session_failure = cause;
        response
    };
    // An old root cookie can shadow the current /api session after an upgrade.
    // Append the deletion after the session layer issues, renews or clears its cookie.
    if state.portable.is_some()
        && route.starts_with("/api/")
        && response.headers().contains_key(header::SET_COOKIE)
    {
        retire_root_cookie(&mut response);
    }
    // Issuance and renewal default to Secure. Only validated HTTP requests
    // need the exception. Deletions can originate from a bare request cookie,
    // so apply the same transport policy to them as well.
    if let Some(origin) = origin {
        let secure = origin.starts_with("https://");
        for (name, value) in response.headers_mut().iter_mut() {
            if name != header::SET_COOKIE || !value.as_bytes().starts_with(b"hive.sid=") {
                continue;
            }
            let mut cookie = tower_sessions::cookie::Cookie::parse(
                value.to_str().expect("ASCII session cookie"),
            )
            .expect("valid session cookie");
            if cookie.secure().unwrap_or(false) != secure {
                cookie.set_secure(secure.then_some(true));
                *value = HeaderValue::from_str(&cookie.to_string()).expect("valid session cookie");
            }
            value.set_sensitive(true);
        }
    }
    if route == "/api/sign-in"
        && response.status().is_server_error()
        && response.extensions().get::<Outcome>().is_none()
    {
        response = Failure::session(false).into_response();
    }
    if let Some(cause) = session_failure
        && let Some(outcome) = response.extensions_mut().get_mut::<Outcome>()
        && outcome.code == "session-store-failed"
    {
        outcome.cause = cause;
    }
    let status = response.status();
    let outcome = response.extensions().get::<Outcome>();
    let code = outcome.map_or(
        if status.is_success() {
            "completed"
        } else {
            "route-rejected"
        },
        |v| v.code,
    );
    let owner = outcome.and_then(|v| v.owner.as_deref());
    let committed = outcome.is_some_and(|v| v.committed);
    let reason = outcome.map_or(code, |v| if v.cause.is_empty() { code } else { &v.cause });
    operation.emit(
        if status.is_server_error() {
            tracing::Level::ERROR
        } else if status.is_client_error() {
            tracing::Level::WARN
        } else {
            tracing::Level::INFO
        },
        Event {
            name: code,
            outcome: if status.is_success() {
                "completed"
            } else if status.is_server_error() {
                "failed"
            } else {
                "rejected"
            },
        },
        reason,
        owner,
        status.as_u16(),
        committed,
    );
    response.headers_mut().insert(
        "x-operation-id",
        HeaderValue::from_str(&operation.id).expect("UUID header"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response.headers_mut().insert("content-security-policy",HeaderValue::from_static("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"));
    response
}

pub async fn authenticate_mcp(
    state: &AppState,
    bearer: Option<String>,
) -> Result<(Principal, Option<crate::oauth::OwnerProof>), Failure> {
    let bearer = Zeroizing::new(bearer.unwrap_or_default());
    let raw = bearer
        .as_str()
        .split_once(' ')
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Bearer"))
        .map(|(_, value)| value)
        .filter(|v| db::valid_secret(v))
        .ok_or_else(|| Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    let row: Option<(String, String, Option<i64>)> =
        sqlx::query_as("SELECT owner_id,credential_id,revoked_at FROM credentials WHERE digest=?")
            .bind(db::digest(raw))
            .fetch_optional(&state.pool)
            .await
            .map_err(Failure::storage)?;
    match row {
        Some((owner_id, id, None)) => Ok((
            Principal::Owner {
                owner_id: owner_id.clone(),
            },
            Some(crate::oauth::OwnerProof::Bearer {
                owner: owner_id,
                id,
            }),
        )),
        Some(_) => Err(Failure::new(StatusCode::UNAUTHORIZED, "credential-revoked")),
        None => {
            let row: Option<(String, String, Option<i64>)> = sqlx::query_as(
                "SELECT owner_id,agent_id,revoked_at FROM agent_credentials WHERE digest=?",
            )
            .bind(db::digest(raw))
            .fetch_optional(&state.pool)
            .await
            .map_err(Failure::storage)?;
            match row {
                Some((owner_id, agent_id, None)) => {
                    Ok((Principal::Agent { owner_id, agent_id }, None))
                }
                Some(_) => Err(Failure::new(StatusCode::UNAUTHORIZED, "credential-revoked")),
                None => Err(Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated")),
            }
        }
    }
}

pub(crate) async fn owner(session: &Session, state: &AppState) -> Result<String, Failure> {
    let id: String = session
        .get("owner")
        .await
        .map_err(|_| Failure::session(false))?
        .ok_or_else(|| Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM owners WHERE owner_id=?)")
        .bind(&id)
        .fetch_one(&state.pool)
        .await
        .map_err(Failure::storage)?;
    if exists {
        Ok(id)
    } else {
        Err(Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated"))
    }
}

async fn session_state(State(state): State<AppState>, session: Session) -> ApiResult {
    let existing: Option<String> = session
        .get("owner")
        .await
        .map_err(|_| Failure::session(false))?;
    if existing.is_some() {
        return identity(State(state), session).await;
    }
    let initialized: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM owners)")
        .fetch_one(&state.pool)
        .await
        .map_err(Failure::storage)?;
    Ok(success(
        serde_json::json!({"status":if initialized{"sign-in-required"}else{"enrollment-required"}}),
        None,
        false,
        if initialized {
            "sign-in-required"
        } else {
            "enrollment-required"
        },
    ))
}

async fn identity(State(state): State<AppState>, session: Session) -> ApiResult {
    let owner = owner(&session, &state).await?;
    let principal = Principal::Owner {
        owner_id: owner.clone(),
    };
    let company = crate::organization::read(&state.pool, &principal)
        .await?
        .map(|snapshot| snapshot.company);
    Ok(success(
        serde_json::json!({"status":"authenticated","ownerId":owner,"company":company,"hostedRoot":state.portable.is_some()}),
        Some(owner),
        false,
        if company.is_some() {
            "company-ready"
        } else {
            "company-uninitialized"
        },
    ))
}

async fn setup_company(
    State(state): State<AppState>,
    session: Session,
    Extension(mut operation): Extension<Operation>,
    Json(input): Json<crate::organization::SetupInput>,
) -> ApiResult {
    let owner = owner(&session, &state).await?;
    operation.id = input.operation_id.to_string();
    let principal = Principal::Owner {
        owner_id: owner.clone(),
    };
    let (snapshot, created) =
        crate::organization::setup(&state.pool, &principal, input, &operation).await?;
    Ok(success(
        snapshot,
        Some(owner),
        created,
        if created {
            "company-ready"
        } else {
            "setup-replayed"
        },
    ))
}

async fn organization(State(state): State<AppState>, session: Session) -> ApiResult {
    let owner = owner(&session, &state).await?;
    let principal = Principal::Owner {
        owner_id: owner.clone(),
    };
    let snapshot = crate::organization::read(&state.pool, &principal).await?;
    Ok(success(
        serde_json::json!({"snapshot":snapshot}),
        Some(owner),
        false,
        "organization-read",
    ))
}

async fn edit_organization(
    State(state): State<AppState>,
    session: Session,
    Extension(operation): Extension<Operation>,
    Json(input): Json<crate::organization::EditInput>,
) -> ApiResult {
    let owner = owner(&session, &state).await?;
    let principal = Principal::Owner {
        owner_id: owner.clone(),
    };
    let snapshot = crate::organization::edit(&state.pool, &principal, input, &operation).await?;
    Ok(success(
        serde_json::json!({"status":"saved","organization":snapshot.organization}),
        Some(owner),
        true,
        "organization-saved",
    ))
}

async fn mint_agent_credential(
    State(state): State<AppState>,
    session: Session,
    Extension(mut operation): Extension<Operation>,
    Json(input): Json<crate::organization::AgentCredentialInput>,
) -> ApiResult {
    let owner = owner(&session, &state).await?;
    operation.id = input.operation_id.to_string();
    let principal = Principal::Owner {
        owner_id: owner.clone(),
    };
    let result =
        crate::organization::mint_agent_credential(&state.pool, &principal, input, &operation)
            .await?;
    Ok(success(result, Some(owner), true, "credential-active"))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AgentCredentialQuery {
    agent_id: crate::organization::AgentId,
}

async fn read_agent_credential(
    State(state): State<AppState>,
    session: Session,
    Query(input): Query<AgentCredentialQuery>,
) -> ApiResult {
    let owner = owner(&session, &state).await?;
    let principal = Principal::Owner {
        owner_id: owner.clone(),
    };
    let active =
        crate::organization::agent_credential(&state.pool, &principal, &input.agent_id).await?;
    Ok(success(
        serde_json::json!({"credential":active.map(|(id,operation_id)|serde_json::json!({"id":id,"operationId":operation_id}))}),
        Some(owner),
        false,
        "agent-credential-read",
    ))
}

async fn revoke_agent_credential(
    State(state): State<AppState>,
    session: Session,
    Extension(operation): Extension<Operation>,
    Json(input): Json<crate::organization::AgentRevokeInput>,
) -> ApiResult {
    let owner = owner(&session, &state).await?;
    let principal = Principal::Owner {
        owner_id: owner.clone(),
    };
    crate::organization::revoke_agent_credential(&state.pool, &principal, input, &operation)
        .await?;
    Ok(success(
        serde_json::json!({"status":"revoked"}),
        Some(owner),
        true,
        "credential-revoked",
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Enrollment {
    code: String,
    password: String,
}

async fn enroll(State(state): State<AppState>, Json(input): Json<Enrollment>) -> ApiResult {
    let password = Zeroizing::new(input.password);
    let code = Zeroizing::new(input.code);
    if !db::valid_password(&password) || !db::valid_secret(&code) {
        return Err(Failure::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid-enrollment",
        ));
    }
    let permit = state
        .passwords
        .clone()
        .try_acquire_owned()
        .map_err(|_| Failure::new(StatusCode::SERVICE_UNAVAILABLE, "password-service"))?;
    let hash = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        db::hash_password(&password)
    })
    .await
    .map_err(|_| Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "password-task"))?
    .map_err(|_| Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "password-hash"))?;
    let mut tx = state
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(Failure::storage)?;
    let row: Option<(i64, Option<i64>)> =
        sqlx::query_as("SELECT expires_at,used_at FROM enrollment_codes WHERE digest=?")
            .bind(db::digest(&code))
            .fetch_optional(&mut *tx)
            .await
            .map_err(Failure::storage)?;
    let reason = match row {
        None => Some("invalid-code"),
        Some((_, Some(_))) => Some("code-used"),
        Some((expires, _)) if expires <= db::now() => Some("code-expired"),
        _ => None,
    };
    if let Some(reason) = reason {
        return Err(Failure::new(StatusCode::CONFLICT, reason));
    }
    let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM owners)")
        .fetch_one(&mut *tx)
        .await
        .map_err(Failure::storage)?;
    if exists {
        return Err(Failure::new(StatusCode::CONFLICT, "owner-exists"));
    }
    let owner = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO owners VALUES(1,?,?,?)")
        .bind(&owner)
        .bind(hash)
        .bind(db::now())
        .execute(&mut *tx)
        .await
        .map_err(Failure::storage)?;
    sqlx::query("UPDATE enrollment_codes SET used_at=? WHERE digest=? AND used_at IS NULL")
        .bind(db::now())
        .bind(db::digest(&code))
        .execute(&mut *tx)
        .await
        .map_err(Failure::storage)?;
    tx.commit().await.map_err(Failure::storage)?;
    Ok(success(
        serde_json::json!({"ownerId":owner,"status":"enrolled"}),
        Some(owner),
        true,
        "owner-enrolled",
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PasswordInput {
    password: String,
}

pub(crate) async fn verify_owner_password(
    state: &AppState,
    password: String,
) -> Result<String, Failure> {
    let password = Zeroizing::new(password);
    if !db::valid_password(&password) {
        return Err(Failure::new(StatusCode::UNAUTHORIZED, "invalid-password"));
    }
    let row: Option<(String, String)> = sqlx::query_as("SELECT owner_id,password_hash FROM owners")
        .fetch_optional(&state.pool)
        .await
        .map_err(Failure::storage)?;
    let (owner, hash) =
        row.ok_or_else(|| Failure::new(StatusCode::UNAUTHORIZED, "not-enrolled"))?;
    let permit = state
        .passwords
        .clone()
        .try_acquire_owned()
        .map_err(|_| Failure::new(StatusCode::SERVICE_UNAVAILABLE, "password-service"))?;
    if !tokio::task::spawn_blocking(move || {
        let _permit = permit;
        db::verify_password(&password, &hash)
    })
    .await
    .map_err(|_| Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "password-task"))?
    {
        return Err(Failure::new(StatusCode::UNAUTHORIZED, "invalid-password"));
    }
    Ok(owner)
}

async fn sign_in(
    State(state): State<AppState>,
    session: Session,
    Json(input): Json<PasswordInput>,
) -> ApiResult {
    let owner = verify_owner_password(&state, input.password).await?;
    let principal = Principal::Owner {
        owner_id: owner.clone(),
    };
    let company = crate::organization::read(&state.pool, &principal)
        .await?
        .map(|snapshot| snapshot.company);
    session
        .cycle_id()
        .await
        .map_err(|_| Failure::session(false))?;
    session
        .insert("owner", &owner)
        .await
        .map_err(|_| Failure::session(false))?;
    Ok(success(
        serde_json::json!({"status":"authenticated","ownerId":owner,"company":company,"hostedRoot":state.portable.is_some()}),
        Some(owner),
        true,
        "signed-in",
    ))
}

async fn sign_out(State(state): State<AppState>, session: Session) -> ApiResult {
    let id = owner(&session, &state).await?;
    session.flush().await.map_err(|_| Failure::session(false))?;
    Ok(success(
        serde_json::json!({"status":"signed-out"}),
        Some(id),
        true,
        "signed-out",
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CredentialInput {
    operation_id: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettlementInput {
    operation_id: Uuid,
    agent_id: Option<crate::organization::AgentId>,
}

async fn credential(State(state): State<AppState>, session: Session) -> ApiResult {
    let owner = owner(&session, &state).await?;
    let active:Option<(String,String)>=sqlx::query_as("SELECT credential_id,operation_id FROM credentials WHERE owner_id=? AND revoked_at IS NULL").bind(&owner).fetch_optional(&state.pool).await.map_err(Failure::storage)?;
    let reason = if active.is_some() {
        "credential-active"
    } else {
        "credential-absent"
    };
    Ok(success(
        serde_json::json!({"credential":active.map(|(id,op)|serde_json::json!({"id":id,"operationId":op}))}),
        Some(owner),
        false,
        reason,
    ))
}

async fn mint(
    State(state): State<AppState>,
    session: Session,
    Extension(operation): Extension<Operation>,
    Json(input): Json<CredentialInput>,
) -> ApiResult {
    let owner = owner(&session, &state).await?;
    if input.operation_id.to_string() != operation.id {
        return Err(Failure::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "operation-mismatch",
        ));
    }
    let mut tx = state
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(Failure::storage)?;
    crate::organization::require_active(&mut tx).await?;
    let cancelled: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM credential_mint_cancellations WHERE owner_id=? AND subject_id=? AND operation_id=?)")
        .bind(&owner).bind(&owner).bind(input.operation_id.to_string())
        .fetch_one(&mut *tx).await.map_err(Failure::storage)?;
    if cancelled {
        return Err(Failure::new(StatusCode::CONFLICT, "mint-cancelled"));
    }
    let token = db::secret()
        .map_err(|_| Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "random-failed"))?;
    let digest = db::digest(&token);
    let collision: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM agent_credentials WHERE digest=?)")
            .bind(&digest)
            .fetch_one(&mut *tx)
            .await
            .map_err(Failure::storage)?;
    if collision {
        return Err(Failure::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "credential-collision",
        ));
    }
    let id = Uuid::new_v4().to_string();
    let result=sqlx::query("INSERT INTO credentials(credential_id,operation_id,owner_id,digest,created_at) VALUES(?,?,?,?,?)").bind(&id).bind(input.operation_id.to_string()).bind(&owner).bind(digest).bind(db::now()).execute(&mut *tx).await;
    if let Err(error) = result {
        if error
            .as_database_error()
            .is_some_and(|v| v.is_unique_violation())
        {
            return Err(Failure::new(StatusCode::CONFLICT, "credential-exists"));
        }
        return Err(Failure::storage(error));
    }
    tx.commit().await.map_err(Failure::storage)?;
    Ok(success(
        serde_json::json!({"id":id,"token":token.as_str()}),
        Some(owner),
        true,
        "credential-active",
    ))
}

async fn settle_mint(
    State(state): State<AppState>,
    session: Session,
    Extension(mut operation): Extension<Operation>,
    Json(input): Json<SettlementInput>,
) -> ApiResult {
    let owner = owner(&session, &state).await?;
    let original = input.operation_id.to_string();
    operation.parent_id = Some(original.clone());
    let mut tx = state
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(Failure::storage)?;
    let subject = input
        .agent_id
        .as_ref()
        .map_or(owner.as_str(), |agent| agent.0.as_str());
    let exact: Option<(String, Option<i64>)> = if input.agent_id.is_some() {
        let exists: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM agents JOIN companies ON companies.id=agents.company_id WHERE agents.id=? AND companies.owner_id=?)")
            .bind(subject).bind(&owner).fetch_one(&mut *tx).await.map_err(Failure::storage)?;
        if !exists {
            return Err(Failure::new(StatusCode::CONFLICT, "invalid-agent"));
        }
        sqlx::query_as("SELECT credential_id,revoked_at FROM agent_credentials WHERE owner_id=? AND agent_id=? AND operation_id=?")
            .bind(&owner).bind(subject).bind(&original).fetch_optional(&mut *tx).await.map_err(Failure::storage)?
    } else {
        sqlx::query_as(
            "SELECT credential_id,revoked_at FROM credentials WHERE owner_id=? AND operation_id=?",
        )
        .bind(&owner)
        .bind(&original)
        .fetch_optional(&mut *tx)
        .await
        .map_err(Failure::storage)?
    };
    let outcome = match &exact {
        Some((_, None)) => "committed",
        Some((_, Some(_))) => "revoked",
        None => {
            sqlx::query("INSERT OR IGNORE INTO credential_mint_cancellations(owner_id,subject_id,operation_id,created_at) VALUES(?,?,?,?)")
                .bind(&owner).bind(subject).bind(&original).bind(db::now())
                .execute(&mut *tx).await.map_err(Failure::storage)?;
            "cancelled"
        }
    };
    let active: Option<(String, String)> = if input.agent_id.is_some() {
        sqlx::query_as("SELECT credential_id,operation_id FROM agent_credentials WHERE owner_id=? AND agent_id=? AND revoked_at IS NULL")
            .bind(&owner).bind(subject).fetch_optional(&mut *tx).await.map_err(Failure::storage)?
    } else {
        sqlx::query_as("SELECT credential_id,operation_id FROM credentials WHERE owner_id=? AND revoked_at IS NULL")
            .bind(&owner).fetch_optional(&mut *tx).await.map_err(Failure::storage)?
    };
    tx.commit().await.map_err(Failure::storage)?;
    operation.organization_event(
        if outcome == "cancelled" {
            tracing::Level::WARN
        } else {
            tracing::Level::INFO
        },
        Event {
            name: "credential.settle",
            outcome,
        },
        outcome,
        &owner,
        true,
        &OrganizationFields {
            principal_kind: "owner",
            principal_id: &owner,
            agent_id: input.agent_id.as_ref().map_or("", |id| id.0.as_str()),
            credential_id: exact.as_ref().map_or("", |(id, _)| id.as_str()),
            ..Default::default()
        },
    );
    Ok(success(
        serde_json::json!({"outcome":outcome,"credential":active.map(|(id,op)|serde_json::json!({"id":id,"operationId":op}))}),
        Some(owner),
        true,
        outcome,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevokeInput {
    credential_id: Uuid,
}

async fn revoke(
    State(state): State<AppState>,
    session: Session,
    Json(input): Json<RevokeInput>,
) -> ApiResult {
    let owner = owner(&session, &state).await?;
    let revoked = sqlx::query("UPDATE credentials SET revoked_at=? WHERE owner_id=? AND credential_id=? AND revoked_at IS NULL")
        .bind(db::now())
        .bind(&owner)
        .bind(input.credential_id.to_string())
        .execute(&state.pool)
        .await
        .map_err(Failure::storage)?;
    if revoked.rows_affected() != 1 {
        return Err(Failure::new(StatusCode::CONFLICT, "credential-changed"));
    }
    Ok(success(
        serde_json::json!({"status":"revoked"}),
        Some(owner),
        true,
        "credential-revoked",
    ))
}

pub fn observed(router: Router<AppState>, state: AppState) -> Router {
    router
        .layer(middleware::from_fn_with_state(state.clone(), observe))
        .with_state(state)
}

fn ambiguous_credentials(headers: &axum::http::HeaderMap) -> bool {
    headers.contains_key(header::AUTHORIZATION)
        && (headers.contains_key(header::COOKIE)
            || headers.get_all(header::AUTHORIZATION).iter().count() > 1)
}

struct TicketCaller {
    principal: Principal,
    operation: Operation,
    browser: bool,
    pool: SqlitePool,
}

impl FromRequestParts<AppState> for TicketCaller {
    type Rejection = Failure;
    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &AppState,
    ) -> Result<Self, Failure> {
        let headers = &parts.headers;
        let browser = !headers.contains_key(header::AUTHORIZATION);
        let principal = if browser {
            let session = Session::from_request_parts(parts, state)
                .await
                .map_err(|_| Failure::session(false))?;
            Principal::Owner {
                owner_id: owner(&session, state).await?,
            }
        } else {
            if ambiguous_credentials(headers) {
                return Err(Failure::new(
                    StatusCode::BAD_REQUEST,
                    "ambiguous-credentials",
                ));
            }
            authenticate_mcp(
                state,
                headers
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned),
            )
            .await?
            .0
        };
        let operation = parts
            .extensions
            .get::<Operation>()
            .cloned()
            .ok_or_else(|| Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "missing-operation"))?;
        Ok(Self {
            principal,
            operation,
            browser,
            pool: state.pool.clone(),
        })
    }
}

impl TicketCaller {
    async fn run(self, command: Command) -> ApiResult {
        if command
            .operation()
            .is_some_and(|id| id.to_string() != self.operation.id)
        {
            return Err(Failure::new(StatusCode::BAD_REQUEST, "operation-mismatch"));
        }
        let response = tickets::execute(&self.pool, &self.principal, &self.operation, command)
            .await
            .map_err(|error| {
                use tickets::Error;
                let status = match error {
                    Error::Missing => StatusCode::NOT_FOUND,
                    Error::Forbidden | Error::Denied(_) => StatusCode::FORBIDDEN,
                    Error::Invalid(_) => StatusCode::UNPROCESSABLE_ENTITY,
                    Error::Conflict(_) => StatusCode::CONFLICT,
                    Error::Corrupt | Error::Storage(_) => StatusCode::INTERNAL_SERVER_ERROR,
                };
                Failure::new(status, error.code())
            })?;
        Ok(success(
            response.data,
            self.browser.then(|| self.principal.owner_id().into()),
            response.outcome == "committed",
            response.outcome,
        ))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MessageInput {
    operation_id: Uuid,
    body: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClaimInput {
    operation_id: Uuid,
    ticket_key: Option<String>,
}

async fn directory(caller: TicketCaller) -> ApiResult {
    let data =
        crate::organization::directory(&caller.pool, &caller.principal, &caller.operation).await?;
    Ok(success(
        data,
        caller.browser.then(|| caller.principal.owner_id().into()),
        false,
        "directory-read",
    ))
}

async fn ticket_list(caller: TicketCaller) -> ApiResult {
    caller.run(Command::List {}).await
}
fn attachment_error(e: providers::Error) -> Failure {
    Failure::new(crate::attachments::status(&e), e.0)
}
async fn attachment_list(c: TicketCaller, Path(key): Path<String>) -> ApiResult {
    let files = crate::attachments::list(&c.pool, &key, &c.principal, None, &c.operation)
        .await
        .map_err(attachment_error)?;
    Ok(success(
        files,
        c.browser.then(|| c.principal.owner_id().into()),
        false,
        "read",
    ))
}
async fn attachment_download(c: TicketCaller, Path((key, id)): Path<(String, Uuid)>) -> ApiResult {
    let file = crate::attachments::download(&c.pool, &key, id, &c.principal, None, &c.operation)
        .await
        .map_err(attachment_error)?;
    let mut response = file.bytes.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"{}\"", file.name))
            .map_err(|_| Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "corrupt-attachment"))?,
    );
    response.extensions_mut().insert(Outcome {
        code: "completed",
        cause: "download".into(),
        committed: false,
        owner: c.browser.then(|| c.principal.owner_id().into()),
    });
    Ok(response)
}
async fn ticket_read(caller: TicketCaller, Path(ticket_key): Path<String>) -> ApiResult {
    caller
        .run(Command::Read {
            ticket_key,
            history_page: None,
            evidence_cursor: None,
        })
        .await
}
async fn ticket_create(caller: TicketCaller, Json(input): Json<MessageInput>) -> ApiResult {
    caller
        .run(Command::Create {
            operation_id: input.operation_id,
            body: input.body,
        })
        .await
}
async fn ticket_claim(caller: TicketCaller, Json(input): Json<ClaimInput>) -> ApiResult {
    caller
        .run(Command::Claim {
            operation_id: input.operation_id,
            ticket_key: input.ticket_key,
        })
        .await
}
async fn ticket_append(
    caller: TicketCaller,
    Path(ticket_key): Path<String>,
    Json(input): Json<MessageInput>,
) -> ApiResult {
    caller
        .run(Command::MessageAppend {
            operation_id: input.operation_id,
            ticket_key,
            body: input.body,
        })
        .await
}

async fn ticket_board(
    caller: TicketCaller,
    Path(board_id): Path<crate::organization::BoardId>,
) -> ApiResult {
    caller.run(Command::Board { board_id }).await
}
async fn teams_status(caller: TicketCaller) -> ApiResult {
    caller.run(Command::Teams).await
}

async fn ticket_work(caller: TicketCaller, Path(agent_id): Path<String>) -> ApiResult {
    caller.run(Command::Work { agent_id }).await
}
async fn ticket_action(
    caller: TicketCaller,
    Path((key, action)): Path<(String, String)>,
    Json(mut args): Json<serde_json::Map<String, serde_json::Value>>,
) -> ApiResult {
    let name = match action.as_str() {
        "delegate" => "ticket_delegate",
        "clarify" => "ticket_clarify",
        "clarification_claim" => "ticket_clarification_claim",
        "direction" => "ticket_direction",
        "clarification_answer" => "ticket_clarification_answer",
        "start" => "ticket_start",
        "progress" => "ticket_progress",
        "submit" => "ticket_submit",
        "review_start" => "ticket_review_start",
        "review_decide" => "ticket_review_decide",
        "question" => "ticket_question",
        "dispatch" => "ticket_dispatch",
        "child" => "ticket_child",
        "children" => "ticket_children",
        _ => return Err(Failure::new(StatusCode::NOT_FOUND, "unknown-action")),
    };
    if args
        .insert("ticketKey".into(), serde_json::Value::String(key))
        .is_some()
    {
        return Err(Failure::new(StatusCode::BAD_REQUEST, "ambiguous-ticket"));
    }
    let cmd = serde_json::from_value(serde_json::json!({(name):args}))
        .map_err(|_| Failure::new(StatusCode::UNPROCESSABLE_ENTITY, "invalid-input"))?;
    caller.run(cmd).await
}

impl TicketCaller {
    fn settings(
        &self,
        response: Result<serde_json::Value, providers::Error>,
        write: bool,
    ) -> ApiResult {
        let value = response.map_err(|e| Failure::new(e.status(), e.0))?;
        Ok(success(
            value,
            self.browser.then(|| self.principal.owner_id().into()),
            write,
            if write { "committed" } else { "read" },
        ))
    }
}
async fn agent_start_mode(c: TicketCaller, Path(agent_id): Path<String>) -> ApiResult {
    c.settings(
        tickets::start::read_mode(&c.pool, &c.principal, &agent_id).await,
        false,
    )
}
async fn edit_agent_start_mode(
    c: TicketCaller,
    Path(agent_id): Path<String>,
    Json(input): Json<tickets::start::ModeEdit>,
) -> ApiResult {
    c.settings(
        tickets::start::edit_mode(&c.pool, &c.principal, &agent_id, input, &c.operation).await,
        true,
    )
}
async fn catalog(State(app): State<AppState>, c: TicketCaller) -> ApiResult {
    let portal = app.portable.as_deref().filter(|_| c.browser);
    c.settings(
        providers::read_catalog(&c.pool, &c.principal, portal).await,
        false,
    )
}
async fn configure(
    State(app): State<AppState>,
    c: TicketCaller,
    input: Result<Json<providers::Edit>, axum::extract::rejection::JsonRejection>,
) -> ApiResult {
    let Json(input) = input.map_err(|error| Failure::new(error.status(), "invalid-input"))?;
    if !c.browser && !input.permits_bearer(app.portable.is_none()) {
        return Err(Failure::new(StatusCode::FORBIDDEN, "browser-required"));
    }
    c.settings(
        providers::write(
            &c.pool,
            app.portable.as_deref(),
            &c.principal,
            &c.operation,
            input,
        )
        .await,
        true,
    )
}
async fn provider_receipt(c: TicketCaller, Path(id): Path<String>) -> ApiResult {
    c.settings(providers::receipt(&c.pool, &c.principal, &id).await, false)
}
async fn test_provider(
    State(app): State<AppState>,
    c: TicketCaller,
    input: Result<Json<providers::Probe>, axum::extract::rejection::JsonRejection>,
) -> ApiResult {
    if !c.browser {
        return Err(Failure::new(StatusCode::FORBIDDEN, "owner-required"));
    }
    let Json(input) = input.map_err(|e| Failure::new(e.status(), "invalid-input"))?;
    c.settings(
        providers::test_provider(&c.pool, app.portable.as_deref(), input, &c.operation).await,
        false,
    )
}
async fn models(c: TicketCaller, Json(input): Json<providers::CatalogRequest>) -> ApiResult {
    c.settings(
        providers::catalog(&c.pool, &c.principal, input, &c.operation).await,
        false,
    )
}
async fn model(c: TicketCaller, Json(input): Json<providers::Lookup>) -> ApiResult {
    c.settings(
        providers::lookup(&c.pool, &c.principal, input, &c.operation).await,
        false,
    )
}
async fn pricing(
    State(app): State<AppState>,
    c: TicketCaller,
    Json(input): Json<crate::pricing::Lookup>,
) -> ApiResult {
    c.settings(
        crate::pricing::lookup(
            &c.pool,
            app.portable.as_deref(),
            &c.principal,
            input,
            &c.operation,
        )
        .await,
        false,
    )
}
async fn tool_permissions(c: TicketCaller) -> ApiResult {
    c.settings(crate::tool_policy::read(&c.pool, &c.principal).await, false)
}
async fn save_permissions(
    c: TicketCaller,
    input: Result<Json<crate::tool_policy::Edit>, axum::extract::rejection::JsonRejection>,
) -> ApiResult {
    let Json(input) = input.map_err(|error| Failure::new(error.status(), "invalid-input"))?;
    c.settings(
        crate::tool_policy::write(&c.pool, &c.principal, &c.operation, input).await,
        true,
    )
}
async fn attempts(
    c: TicketCaller,
    filter: Result<Query<runtime::HistoryFilter>, axum::extract::rejection::QueryRejection>,
) -> ApiResult {
    let Query(filter) =
        filter.map_err(|_| Failure::new(StatusCode::BAD_REQUEST, "invalid-input"))?;
    c.settings(
        runtime::read(&c.pool, &c.principal, filter, &c.operation).await,
        false,
    )
}
async fn runners(State(app): State<AppState>, c: TicketCaller) -> ApiResult {
    let inventory = crate::workers::read(&c.pool, &c.principal)
        .await
        .map(|mut data| {
            data["canReplaceLocal"] = serde_json::json!(
                c.browser && app.portable.as_ref().is_some_and(|h| h.link.is_some())
            );
            data
        });
    c.settings(inventory, false)
}
async fn manage_runner(
    State(app): State<AppState>,
    c: TicketCaller,
    Json(input): Json<crate::workers::Edit>,
) -> ApiResult {
    if !c.browser && !matches!(input, crate::workers::Edit::Revoke { .. }) {
        return Err(Failure::new(StatusCode::FORBIDDEN, "browser-required"));
    }
    c.settings(
        crate::workers::edit(
            app.portable
                .as_ref()
                .filter(|_| c.browser)
                .and_then(|h| h.link.as_deref()),
            &c.pool,
            &c.principal,
            input,
            &c.operation,
        )
        .await,
        true,
    )
}
async fn control(c: TicketCaller, Json(input): Json<runtime::Control>) -> ApiResult {
    c.settings(
        runtime::control(&c.pool, &c.principal, input, &c.operation).await,
        true,
    )
}
async fn settle_write(
    State(app): State<AppState>,
    c: TicketCaller,
    Path(id): Path<Uuid>,
) -> ApiResult {
    if let Some(host) = &app.portable {
        if !c.browser {
            return Err(Failure::new(StatusCode::FORBIDDEN, "owner-required"));
        }
        host.settle(&c.pool, id, &c.operation)
            .await
            .map_err(|e| Failure::new(e.status(), e.0))?;
    }
    c.settings(providers::settle(&c.pool, &c.principal, id).await, true)
}

fn file_host<'a>(
    app: &'a AppState,
    c: &TicketCaller,
) -> Result<&'a crate::portable::Host, Failure> {
    app.portable
        .as_deref()
        .filter(|_| c.browser && providers::owner(&c.principal).is_ok())
        .ok_or_else(|| Failure::new(StatusCode::FORBIDDEN, "owner-required"))
}
async fn provider_shares(State(app): State<AppState>, c: TicketCaller) -> ApiResult {
    file_host(&app, &c)?;
    c.settings(
        crate::portable::owner::shares(&c.pool, c.principal.owner_id(), None).await,
        false,
    )
}
async fn share_provider(
    State(app): State<AppState>,
    c: TicketCaller,
    session: Session,
    input: Result<
        Json<crate::portable::owner::ShareCommand>,
        axum::extract::rejection::JsonRejection,
    >,
) -> ApiResult {
    let host = file_host(&app, &c)?;
    let Json(command) = input.map_err(|e| Failure::new(e.status(), "invalid-input"))?;
    let id = session
        .id()
        .ok_or_else(|| Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    c.settings(
        host.share(&c.pool, c.principal.owner_id(), &id.to_string(), command)
            .await,
        true,
    )
}
async fn use_provider_share(
    State(app): State<AppState>,
    c: TicketCaller,
    session: Session,
    input: Result<Json<crate::portable::owner::ShareUse>, axum::extract::rejection::JsonRejection>,
) -> ApiResult {
    let host = file_host(&app, &c)?;
    let Json(command) = input.map_err(|e| Failure::new(e.status(), "invalid-input"))?;
    let actor = crate::oauth::OwnerProof::Portal {
        owner: c.principal.owner_id().to_owned(),
        session: session
            .id()
            .ok_or_else(|| Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated"))?
            .to_string(),
    };
    let write = matches!(command, crate::portable::owner::ShareUse::Add { .. });
    c.settings(
        host.use_share(&c.pool, &actor, &c.operation, command).await,
        write,
    )
}
async fn save_file(
    State(app): State<AppState>,
    c: TicketCaller,
    input: Result<Json<crate::portable::Edit>, axum::extract::rejection::JsonRejection>,
) -> ApiResult {
    let Json(edit) = input.map_err(|e| Failure::new(e.status(), "invalid-input"))?;
    let result = file_host(&app, &c)?
        .save(&c.pool, edit, &c.operation, c.principal.owner_id())
        .await;
    if let Err(e) = &result {
        if matches!(
            e.0,
            "config-changed" | "stale-revision" | "pending-write" | "preview-expired"
        ) {
            crate::diagnostics::runtime_event!(c.operation,tracing::Level::WARN,event="config.save",operationId=%c.operation.id,reason=e.0,outcome="conflict");
        } else {
            crate::diagnostics::runtime_event!(c.operation,tracing::Level::ERROR,event="config.save",operationId=%c.operation.id,reason=e.0,outcome="failed");
        }
    }
    c.settings(result, true)
}
struct DiscoveryCaller(TicketCaller);

impl FromRequestParts<AppState> for DiscoveryCaller {
    type Rejection = Failure;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        state: &AppState,
    ) -> Result<Self, Failure> {
        TicketCaller::from_request_parts(parts, state)
            .await
            .map(Self)
            .inspect_err(|e| {
                if e.status.is_client_error()
                    && let Some(op) = parts.extensions.get::<Operation>()
                {
                    crate::diagnostics::runtime_event!(op,tracing::Level::WARN,event="provider.discovery",
                        operationId=%op.id,parentOperationId=op.parent_id.as_deref(),
                        stage="authorization",reason=e.code,outcome="rejected",dispatched=false,
                        committed=false,omissionReason="revisions-not-read");
                }
            })
    }
}

async fn discover(
    State(app): State<AppState>,
    DiscoveryCaller(c): DiscoveryCaller,
    session: Session,
    input: Result<Json<crate::portable::Discovery>, axum::extract::rejection::JsonRejection>,
) -> ApiResult {
    let prepare = || {
        let host = file_host(&app, &c)?;
        let id = session
            .id()
            .ok_or_else(|| Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
        let Json(input) = input.map_err(|e| Failure::new(e.status(), "invalid-input"))?;
        Ok::<_, Failure>((host, id.to_string(), input))
    };
    let (host, id, input) = prepare().inspect_err(|e| {
        crate::diagnostics::runtime_event!(c.operation,tracing::Level::WARN,event="provider.discovery",
            operationId=%c.operation.id,parentOperationId=c.operation.parent_id.as_deref(),
            ownerId=c.principal.owner_id(),stage="validation",reason=e.code,
            outcome="rejected",dispatched=false,committed=false);
    })?;
    let write = !input.is_draft();
    let result = host
        .discover(&c.pool, input, &c.operation, c.principal.owner_id(), &id)
        .await;
    c.settings(result, write)
}

async fn registry_read(State(app): State<AppState>, c: TicketCaller) -> ApiResult {
    file_host(&app, &c)?;
    c.settings(crate::registry::read(&c.pool).await, false)
}
async fn registry_save(
    State(app): State<AppState>,
    c: TicketCaller,
    session: Session,
    input: Result<Json<crate::registry::Edit>, axum::extract::rejection::JsonRejection>,
) -> ApiResult {
    let host = file_host(&app, &c)?;
    let Json(edit) = input.map_err(|e| Failure::new(e.status(), "invalid-input"))?;
    let id = session
        .id()
        .ok_or_else(|| Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    c.settings(
        crate::registry::save(host, &c.pool, edit, c.principal.owner_id(), &id.to_string()).await,
        true,
    )
}
async fn registry_receipt(
    method: axum::http::Method,
    State(app): State<AppState>,
    c: TicketCaller,
    Path(id): Path<Uuid>,
) -> ApiResult {
    file_host(&app, &c)?;
    c.settings(
        crate::registry::receipt(&c.pool, id, method == axum::http::Method::POST).await,
        false,
    )
}

async fn root_read(
    State(app): State<AppState>,
    c: TicketCaller,
    Query(page): Query<crate::root::HistoryPage>,
) -> ApiResult {
    file_host(&app, &c)?;
    c.settings(crate::root::snapshot(&c.pool, page.before).await, false)
}

async fn root_runs(
    State(app): State<AppState>,
    c: TicketCaller,
    Query(page): Query<crate::root::RunPage>,
) -> ApiResult {
    file_host(&app, &c)?;
    c.settings(crate::root::earlier_runs(&c.pool, page).await, false)
}

async fn root_command(
    State(app): State<AppState>,
    c: TicketCaller,
    Json(input): Json<crate::root::Input>,
) -> ApiResult {
    file_host(&app, &c)?;
    if input.operation_id.to_string() != c.operation.id {
        return Err(Failure::new(StatusCode::BAD_REQUEST, "operation-mismatch"));
    }
    c.settings(crate::root::command(&c.pool, input).await, true)
}

async fn root_preview(
    State(app): State<AppState>,
    c: TicketCaller,
    Json(details): Json<crate::root::Details>,
) -> ApiResult {
    file_host(&app, &c)?;
    c.settings(crate::root::preview(&details), false)
}
