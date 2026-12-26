//! Personal Codex is an OAuth client of Hive. Outbound MCP grants are separate.
mod outbound;
pub(crate) use outbound::{bind, browser_token, machine_token};

use crate::api::{self, AppState, Failure, Principal};
use axum::{
    Extension, Form, Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, OriginalUri, RawQuery, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{Html, IntoResponse, Redirect, Response},
    routing::{get, post},
};
use oauth_provider::{Config, Documents, Provider, Storage};
use oauth_provider_sqlite::SqliteStorage;
use serde::Deserialize;
use serde_json::{Value, json};
use tower_sessions::Session;
use uuid::Uuid;

type Server = Provider<SqliteStorage>;
const CODEX: &str = "https://chatgpt.com/oauth/codex/client.json";
const AUTHORIZE: &str = "/oauth/authorize";
const CALLBACK: &str = "/oauth/callback";
const CALLBACK_SCRIPT: &str = "/oauth/callback.js";
const SIGN_IN: &str = "/api/oauth/sign-in";
const COMPLETE: &str = "/api/oauth/complete";

/// Only Codex's published native client is accepted. Never fetch arbitrary
/// client_id URLs on the server or register a client supplied by the browser.
struct Codex;
#[async_trait::async_trait]
impl Documents for Codex {
    async fn get(&self, url: &str) -> Result<Vec<u8>, String> {
        if url != CODEX {
            return Err("unsupported-client".into());
        }
        Ok(
            json!({"client_id":CODEX,"client_name":"Codex","application_type":"native",
                "client_uri":"https://chatgpt.com/codex","token_endpoint_auth_method":"none",
                "redirect_uris":["http://127.0.0.1/callback","http://localhost/callback"]
            })
            .to_string()
            .into_bytes(),
        )
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/.well-known/oauth-authorization-server", get(metadata))
        .route("/.well-known/oauth-protected-resource/mcp", get(resource))
        .route("/.well-known/oauth-protected-resource", get(resource))
        .route(AUTHORIZE, get(consent).post(decide))
        .route(CALLBACK, get(outbound::callback_page))
        .route(CALLBACK_SCRIPT, get(outbound::callback_script))
        .route("/oauth/token", post(token))
        .route("/oauth/revoke", post(token))
        .layer(DefaultBodyLimit::max(16 * 1024))
}
pub fn portal() -> Router<AppState> {
    Router::new()
        .route("/api/oauth", get(settings))
        .route(SIGN_IN, post(outbound::sign_in))
        .route(COMPLETE, post(outbound::complete))
        .route("/api/oauth/revoke", post(revoke))
}

pub(crate) fn browser_flow(path: &str) -> bool {
    matches!(path, SIGN_IN | COMPLETE | CALLBACK | CALLBACK_SCRIPT)
}

#[derive(Clone)]
pub(crate) struct BrowserCallback(String);

// The browser returns to the portal that started the flow. Only HTTP needs
// the existing loopback exception. Hive's own issuer remains pinned separately.
pub(crate) fn browser_callback(
    app: &AppState,
    headers: &HeaderMap,
    origin: &str,
) -> Option<BrowserCallback> {
    app.portable.as_ref()?;
    (origin.starts_with("https://") || issuer(app, headers) == Some(origin))
        .then(|| BrowserCallback(format!("{origin}{CALLBACK}")))
}

pub(crate) fn issuer<'a>(app: &'a AppState, headers: &HeaderMap) -> Option<&'a str> {
    app.portable.as_ref()?;
    let host = headers.get(header::HOST)?.to_str().ok()?;
    app.origins.iter().map(String::as_str).find(|o| {
        (o.starts_with("https://") || app.loopback_oauth)
            && o.split_once("://").is_some_and(|(_, h)| {
                h == host || (o.starts_with("http://") && host.strip_suffix(":80") == Some(h))
            })
    })
}

fn provider(app: &AppState, headers: &HeaderMap) -> Result<Server, StatusCode> {
    let origin = issuer(app, headers).ok_or(StatusCode::FORBIDDEN)?;
    let config = Config::new(
        origin,
        &format!("{origin}{AUTHORIZE}"),
        &format!("{origin}/mcp"),
    )
    .without_dynamic_registration()
    .with_service_name("Hive")
    .with_scopes(&["owner"]);
    Provider::new(config, SqliteStorage::new(app.pool.clone()))
        .map(|p| p.with_documents(Codex))
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

async fn metadata(
    State(app): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    Ok(Json(
        provider(&app, &headers)?.authorization_server_metadata(),
    ))
}
async fn resource(
    State(app): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, StatusCode> {
    let p = provider(&app, &headers)?;
    Ok(Json(
        p.protected_resource_metadata(&p.config().resources[0]),
    ))
}

pub fn challenge(app: &AppState, headers: &HeaderMap, response: &mut Response) {
    if response.status() == StatusCode::UNAUTHORIZED
        && let Some(origin) = issuer(app, headers)
    {
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_str(&format!(
                "Bearer resource_metadata=\"{origin}/.well-known/oauth-protected-resource/mcp\""
            ))
            .expect("configured origin"),
        );
    }
}

// Deliberately outside authenticate_mcp, which is shared by TicketCaller.
// A recovered owner can inspect the portal before the operator resumes the
// installation. Do not let a metadata lookup register a new client in that gap.
async fn active_provider(app: &AppState, headers: &HeaderMap) -> Result<Server, StatusCode> {
    let active = sqlx::query_scalar::<_, bool>("SELECT NOT paused FROM hive_runtime")
        .fetch_one(&app.pool)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if !active {
        return Err(StatusCode::FORBIDDEN);
    }
    provider(app, headers)
}

/// Server-created proof of the exact grant which authorized this request.
/// Recheck it on the caller's transaction after waits and before publication.
#[derive(Clone)]
pub(crate) enum OwnerProof {
    Portal {
        owner: String,
        session: String,
    },
    Bearer {
        owner: String,
        id: String,
    },
    Codex {
        owner: String,
        hash: String,
        family: String,
        resource: String,
    },
}
impl OwnerProof {
    pub fn owner(&self) -> &str {
        match self {
            Self::Portal { owner, .. } | Self::Bearer { owner, .. } | Self::Codex { owner, .. } => {
                owner
            }
        }
    }
    pub async fn check(
        &self,
        db: &mut sqlx::SqliteConnection,
    ) -> Result<(), crate::providers::Error> {
        use crate::providers::Error;
        if sqlx::query_scalar::<_, bool>("SELECT paused FROM hive_runtime")
            .fetch_one(&mut *db)
            .await?
        {
            return Err(Error("paused"));
        }
        let valid: bool = match self {
            Self::Portal { owner, session } => {
                return crate::portable::check_session(db, owner, session).await;
            }
            Self::Bearer { owner, id } => {
                sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM credentials
                 WHERE credential_id=? AND owner_id=? AND revoked_at IS NULL)",
                )
                .bind(id)
                .bind(owner)
                .fetch_one(db)
                .await?
            }
            Self::Codex {
                owner,
                hash,
                family,
                resource,
            } => sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM oauth_tokens t JOIN oauth_families f USING(family_id)
                 WHERE t.subject=? AND t.client_id=? AND t.access_hash=? AND t.resource=?
                 AND t.family_id=? AND t.scope='owner' AND t.revoked_at IS NULL
                 AND f.revoked_at IS NULL AND t.refreshed_at IS NULL
                 AND t.access_expires_at > unixepoch('subsec')*1000000)",
            )
            .bind(owner)
            .bind(CODEX)
            .bind(hash)
            .bind(resource)
            .bind(family)
            .fetch_one(db)
            .await?,
        };
        if valid {
            Ok(())
        } else {
            Err(Error("unauthenticated"))
        }
    }
}

pub async fn authenticate(
    app: &AppState,
    headers: &HeaderMap,
    bearer: Option<String>,
) -> Result<(Principal, Option<OwnerProof>), Failure> {
    let Some(token) = oauth_provider::bearer(bearer.as_deref()).filter(|v| {
        app.portable.is_some()
            && matches!(
                oauth_provider::Prefixes::default().kind(v),
                oauth_provider::token::Kind::Access
            )
    }) else {
        return api::authenticate_mcp(app, bearer).await;
    };
    let denied = || Failure::new(StatusCode::UNAUTHORIZED, "unauthenticated");
    let p = active_provider(app, headers).await.map_err(|_| denied())?;
    let verified = p
        .verify(token, &p.config().resources[0])
        .await
        .map_err(|_| denied())?
        .map_err(|_| denied())?;
    if verified.client_id != CODEX || verified.require(&["owner"]).is_err() {
        return Err(denied());
    }
    let proof = OwnerProof::Codex {
        owner: verified.subject.clone(),
        family: verified.family_id.ok_or_else(denied)?,
        resource: verified.resource,
        hash: oauth_provider::token::digest(token),
    };
    Ok((
        Principal::Owner {
            owner_id: verified.subject,
        },
        Some(proof),
    ))
}

async fn authorization(
    app: &AppState,
    headers: &HeaderMap,
    query: Option<String>,
) -> Result<(Server, oauth_provider::AuthorizationRequest), StatusCode> {
    let p = active_provider(app, headers).await?;
    let query = query
        .filter(|q| q.len() <= 8192)
        .ok_or(StatusCode::BAD_REQUEST)?;
    let params = oauth_provider::parse_params(&query).map_err(|_| StatusCode::BAD_REQUEST)?;
    if params.get("client_id").map(String::as_str) != Some(CODEX) || !params.contains_key("state") {
        return Err(StatusCode::BAD_REQUEST);
    }
    let request = p
        .authorization(&params)
        .await
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let uri = url::Url::parse(&request.redirect_uri).map_err(|_| StatusCode::BAD_REQUEST)?;
    let port = uri
        .port()
        .filter(|p| *p != 0)
        .ok_or(StatusCode::BAD_REQUEST)?;
    if !["127.0.0.1", "localhost"]
        .iter()
        .any(|host| request.redirect_uri == format!("http://{host}:{port}/callback"))
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    Ok((p, request))
}

fn protect(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("same-origin"),
    );
    // Pre-upgrade cookies span loopback ports. Retire the old root cookie
    // before redirecting to the listener. New cookies are limited to /api.
    api::retire_root_cookie(&mut response);
    response
}

async fn consent(
    State(app): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Response, StatusCode> {
    let (_, request) = authorization(&app, &headers, query).await?;
    Ok(protect(Html(format!(r#"<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Codex · Hive</title>
<style>body{{font:1rem/1.55 system-ui;margin:10vh auto;max-width:32rem;padding:1.5rem;color:#202722}}input,button{{font:inherit;padding:.65rem;border:1px solid #63706a;border-radius:.35rem}}button{{cursor:pointer;margin:1.25rem .5rem 0 0}}button[value=approve]{{background:#164f40;color:white}}input{{display:block;width:100%;box-sizing:border-box}}</style>
<main><h1>Authorize Codex?</h1><p>Codex will have full owner access through Hive MCP. It can read and change tickets, manage agents and authorize runners. It can configure external MCP tools, providers, setup scripts and stored secret assignments. Scripts can disclose assigned secrets. Only you can issue credentials or enter secret values.</p>
<p>Approve only if you started this login. The browser will return to <code>{}</code> on this computer.</p>
<form method="post"><label>Portal password<input type="password" name="password" autocomplete="current-password" required></label>
<button name="decision" value="approve">Authorize Codex</button><button name="decision" value="deny" formnovalidate>Cancel</button></form></main></html>"#,request.redirect_uri)).into_response()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    decision: String,
    #[serde(default)]
    password: String,
}

async fn decide(
    State(app): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    input: Result<Form<Decision>, axum::extract::rejection::FormRejection>,
) -> Result<Response, Failure> {
    let (p, request) = authorization(&app, &headers, query)
        .await
        .map_err(|s| Failure::new(s, "invalid-authorization"))?;
    let Form(input) =
        input.map_err(|_| Failure::new(StatusCode::BAD_REQUEST, "invalid-decision"))?;
    let target = match input.decision.as_str() {
        "approve" => {
            let owner = api::verify_owner_password(&app, input.password).await?;
            p.approve(&request, &owner, &request.scopes)
                .await
                .map_err(|_| {
                    Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "authorization-failed")
                })?
        }
        "deny" => p.deny(&request),
        _ => return Err(Failure::new(StatusCode::BAD_REQUEST, "invalid-decision")),
    };
    Ok(protect(Redirect::to(&target).into_response()))
}

async fn token(
    State(app): State<AppState>,
    headers: HeaderMap,
    OriginalUri(uri): OriginalUri,
    body: Bytes,
) -> Result<Response, StatusCode> {
    let p = active_provider(&app, &headers)
        .await
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    if headers.contains_key(header::COOKIE) || headers.contains_key(header::AUTHORIZATION) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok());
    let raw = std::str::from_utf8(&body).map_err(|_| StatusCode::BAD_REQUEST)?;
    let mut params = oauth_provider::parse_params(raw).map_err(|_| StatusCode::BAD_REQUEST)?;
    if params.get("client_id").map(String::as_str) != Some(CODEX) {
        return Err(StatusCode::BAD_REQUEST);
    }
    // Prevent an unqualified code or refresh grant from crossing issuers.
    let resource = &p.config().resources[0];
    if params
        .entry("resource".into())
        .or_insert_with(|| resource.clone())
        != resource
    {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(json!({"error":"invalid_target"})),
        )
            .into_response());
    }
    let body = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(&params)
        .finish();
    let result = if uri.path() == "/oauth/token" {
        p.token(body.as_bytes(), ct, None)
            .await
            .map(|issued| Json(issued.body()).into_response())
    } else {
        p.revoke(body.as_bytes(), ct, None)
            .await
            .map(|_| StatusCode::OK.into_response())
    };
    Ok(result.unwrap_or_else(|err| {
        (
            StatusCode::from_u16(err.status).unwrap_or(StatusCode::BAD_REQUEST),
            Json(err.body()),
        )
            .into_response()
    }))
}

async fn portal_owner(
    app: &AppState,
    session: &Session,
    headers: &HeaderMap,
) -> Result<String, Failure> {
    if app.portable.is_none() || headers.contains_key(header::AUTHORIZATION) {
        return Err(Failure::new(StatusCode::FORBIDDEN, "owner-required"));
    }
    api::owner(session, app).await
}
async fn settings(
    State(app): State<AppState>,
    session: Session,
    headers: HeaderMap,
    callback: Option<Extension<BrowserCallback>>,
) -> Result<Response, Failure> {
    let owner = portal_owner(&app, &session, &headers).await?;
    let callback = callback.map(|Extension(BrowserCallback(url))| url);
    // Older tabs use callbackUrl to decide whether we could list Codex clients.
    let legacy_callback = issuer(&app, &headers).map(|origin| format!("{origin}{CALLBACK}"));
    let clients = if legacy_callback.is_some() {
        sqlx::query_as::<_, (String, i64)>(
            "SELECT family_id,min(created_at)/1000000 FROM oauth_tokens
             WHERE subject=? AND client_id=? AND revoked_at IS NULL AND refresh_expires_at>unixepoch()*1000000
             GROUP BY family_id ORDER BY min(created_at) DESC",
        )
        .bind(&owner)
        .bind(CODEX)
        .fetch_all(&app.pool)
        .await
        .map_err(Failure::storage)?
        .into_iter()
        .map(|(id, created_at)| json!({"id":id,"createdAt":created_at}))
        .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    Ok(api::success(
        json!({
            "callbackUrl": legacy_callback,
            "browserCallbackUrl": callback,
            "loopbackAvailable": app.loopback_oauth && !app.origins.is_empty(),
            "clients": clients,
        }),
        Some(owner),
        false,
        if callback.is_some() {
            "oauth-read"
        } else {
            "oauth-unavailable"
        },
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revoke {
    id: Uuid,
}
async fn revoke(
    State(app): State<AppState>,
    session: Session,
    headers: HeaderMap,
    input: Result<Json<Revoke>, axum::extract::rejection::JsonRejection>,
) -> Result<Response, Failure> {
    let owner = portal_owner(&app, &session, &headers).await?;
    let Json(input) = input.map_err(|_| Failure::new(StatusCode::BAD_REQUEST, "invalid-input"))?;
    let p = provider(&app, &headers).map_err(|s| Failure::new(s, "invalid-issuer"))?;
    p.storage()
        .revoke_family(&input.id.to_string(), p.now())
        .await
        .map_err(|_| Failure::new(StatusCode::INTERNAL_SERVER_ERROR, "revocation-failed"))?;
    Ok(api::success(
        json!({"ok":true}),
        Some(owner),
        true,
        "oauth-revoked",
    ))
}

#[test]
fn oauth_schema_matches_sqlite_adapter() {
    assert!(include_str!("../migrations/0014_oauth.sql").contains(oauth_provider_sqlite::SCHEMA));
}

#[cfg(test)]
mod authorization_tests;
