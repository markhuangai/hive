use crate::{
    db,
    diagnostics::{Event, Operation},
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Extension, Request, State},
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
    pub pool: SqlitePool,
    pub origins: Arc<Vec<String>>,
    pub instance_id: Arc<str>,
    pub passwords: Arc<Semaphore>,
}

#[derive(Clone)]
pub struct Principal(pub String);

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
    fn storage(error: sqlx::Error) -> Self {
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

fn success(body: impl Serialize, owner: Option<String>, committed: bool, reason: &str) -> Response {
    let mut response = Json(body).into_response();
    response.extensions_mut().insert(Outcome {
        code: "completed",
        cause: reason.into(),
        committed,
        owner,
    });
    response
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/session", get(session_state))
        .route("/api/enroll", post(enroll))
        .route("/api/sign-in", post(sign_in))
        .route("/api/sign-out", post(sign_out))
        .route("/api/identity", get(identity))
        .route("/api/credential", get(credential).post(mint))
        .route("/api/credential/revoke", post(revoke))
        .layer(DefaultBodyLimit::max(8192))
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
    } else if mcp {
        "/mcp".into()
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
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    let mutation = !mcp
        && !matches!(
            *request.method(),
            axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS
        );
    let mut session_failure = None;
    let mut response = if !crate::config::allowed_request(host, origin, mutation, &state.origins) {
        Failure::new(StatusCode::FORBIDDEN, "origin-denied").into_response()
    } else if mcp {
        let bearer = request
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        match authenticate_mcp(&state, bearer).await {
            Ok(principal) => {
                request.headers_mut().remove(header::AUTHORIZATION);
                request.headers_mut().remove(header::COOKIE);
                request.extensions_mut().insert(principal);
                next.run(request).await
            }
            Err(failure) => failure.into_response(),
        }
    } else {
        let (response, cause) = crate::diagnostics::session_response(next.run(request)).await;
        session_failure = cause;
        response
    };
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
) -> Result<Principal, Failure> {
    let bearer = Zeroizing::new(bearer.unwrap_or_default());
    let raw = bearer
        .as_str()
        .strip_prefix("Bearer ")
        .filter(|v| db::valid_secret(v))
        .ok_or_else(|| Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated"))?;
    let row: Option<(String, Option<i64>)> =
        sqlx::query_as("SELECT owner_id,revoked_at FROM credentials WHERE digest=?")
            .bind(db::digest(raw))
            .fetch_optional(&state.pool)
            .await
            .map_err(Failure::storage)?;
    match row {
        Some((owner, None)) => Ok(Principal(owner)),
        Some(_) => Err(Failure::new(StatusCode::UNAUTHORIZED, "credential-revoked")),
        None => Err(Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated")),
    }
}

async fn owner(session: &Session, state: &AppState) -> Result<String, Failure> {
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
    Ok(success(
        serde_json::json!({"status":"authenticated","ownerId":owner,"company":null}),
        Some(owner),
        false,
        "company-uninitialized",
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

async fn sign_in(
    State(state): State<AppState>,
    session: Session,
    Json(input): Json<PasswordInput>,
) -> ApiResult {
    let password = Zeroizing::new(input.password);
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
    session
        .cycle_id()
        .await
        .map_err(|_| Failure::session(false))?;
    session
        .insert("owner", &owner)
        .await
        .map_err(|_| Failure::session(false))?;
    Ok(success(
        serde_json::json!({"status":"authenticated","ownerId":owner,"company":null}),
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
    let token = db::secret()
        .map_err(|_| Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "random-failed"))?;
    let id = Uuid::new_v4().to_string();
    let result=sqlx::query("INSERT INTO credentials(credential_id,operation_id,owner_id,digest,created_at) VALUES(?,?,?,?,?)").bind(&id).bind(input.operation_id.to_string()).bind(&owner).bind(db::digest(&token)).bind(db::now()).execute(&state.pool).await;
    if let Err(error) = result {
        if error
            .as_database_error()
            .is_some_and(|v| v.is_unique_violation())
        {
            return Err(Failure::new(StatusCode::CONFLICT, "credential-exists"));
        }
        return Err(Failure::storage(error));
    }
    Ok(success(
        serde_json::json!({"id":id,"token":token.as_str()}),
        Some(owner),
        true,
        "credential-active",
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
