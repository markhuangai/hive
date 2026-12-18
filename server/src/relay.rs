use crate::{adapter::Adapter, api::AppState, db, runtime::Scope};
use axum::{
    Extension,
    body::{Body, Bytes},
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use std::time::Duration;

pub async fn inference(
    State(app): State<AppState>,
    Extension(scope): Extension<Scope>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Response, StatusCode> {
    if scope.runner_id.is_none() {
        return Err(StatusCode::FORBIDDEN);
    }
    // The request body may arrive after middleware checked the scope. Revalidate
    // the exact current authority and provider access immediately before forwarding.
    let mut tx = app
        .pool
        .begin()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    scope
        .check(&mut tx)
        .await
        .map_err(|_| StatusCode::FORBIDDEN)?;
    let until = sqlx::query_scalar::<_, i64>(
        "SELECT lease_until FROM runtime_attempts WHERE id=? AND status='running' AND token_digest IS NOT NULL",
    )
    .bind(&scope.id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .ok_or(StatusCode::FORBIDDEN)?;
    tx.commit()
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let seconds = until - db::now();
    if seconds <= 0 {
        return Err(StatusCode::FORBIDDEN);
    }
    let beta = headers
        .get("anthropic-beta")
        .and_then(|v| v.to_str().ok())
        .filter(|v| {
            v.len() <= 2048
                && v.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b" ,-_".contains(&c))
        });
    let adapter = Adapter::configured().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let response = adapter
        .relay(&scope.id, body, beta, Duration::from_secs(seconds as u64))
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut builder = Response::builder()
        .status(response.status())
        .header(header::CACHE_CONTROL, "no-store");
    for name in [header::CONTENT_TYPE, header::RETRY_AFTER] {
        if let Some(value) = response.headers().get(&name) {
            builder = builder.header(name, value);
        }
    }
    builder
        .body(Body::new(reqwest::Body::from(response)))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}
