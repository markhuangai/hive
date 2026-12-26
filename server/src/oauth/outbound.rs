//! Hive is a client here. Discovery and registration use rmcp, grant
//! exchanges use oauth2. Keep the pending PKCE verifier and refresh token
//! server-side across restarts, never in the browser's URL or storage.
use super::{AppState, BrowserCallback, Failure, api, portal_owner};
use crate::{
    db,
    portable::Host,
    providers::Error,
    registry::{pinned_client, vault::Vault},
};
use axum::{Extension, Json, extract::State, http::HeaderMap, response::Response};
use oauth2::{
    AuthType, AuthUrl, AuthorizationCode, ClientId, ClientSecret, CsrfToken, HttpRequest,
    HttpResponse, PkceCodeChallenge, PkceCodeVerifier, RedirectUrl, RefreshToken, Scope,
    TokenResponse, TokenUrl,
    basic::{BasicClient, BasicTokenResponse, BasicTokenType},
};
use rmcp::transport::auth::{
    AuthorizationManager, OAuthClientConfig, OAuthHttpClient, OAuthHttpClientFuture,
    OAuthHttpRequest,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::SqlitePool;
use std::sync::Arc;
use tokio::sync::Mutex;
use tower_sessions::Session;
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, Error>;
const DENIED: Error = Error("oauth-sign-in-required");
const INVALID: Error = Error("invalid-input");
const DISCOVERY: Error = Error("oauth-discovery-failed");
const EXCHANGE: Error = Error("oauth-token-failed");
fn fail(e: Error) -> Failure {
    Failure::new(e.status(), e.0)
}

fn endpoint(value: &str) -> Result<Url> {
    let url = Url::parse(value).map_err(|_| INVALID)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
        || value.len() > 2048
    {
        return Err(INVALID);
    }
    Ok(url)
}

struct Http {
    resource: Url,
}
impl Http {
    // A configured private resource may publish its own metadata and tokens.
    // Discovered foreign hosts must resolve publicly on every request.
    async fn send(&self, request: HttpRequest) -> std::io::Result<HttpResponse> {
        let (parts, body) = request.into_parts();
        let target =
            endpoint(&parts.uri.to_string()).map_err(|_| std::io::Error::other("invalid-url"))?;
        let client = pinned_client(&target, self.resource.origin() != target.origin())
            .await
            .map_err(|_| std::io::Error::other("invalid-url"))?;
        let mut received = client
            .request(parts.method, target)
            .headers(parts.headers)
            .body(body)
            .send()
            .await
            .map_err(|_| std::io::Error::other("oauth-unavailable"))?;
        if received.status().is_redirection() {
            return Err(std::io::Error::other("oauth-redirect"));
        }
        let mut response = HttpResponse::new(vec![]);
        *response.status_mut() = received.status();
        *response.headers_mut() = std::mem::take(received.headers_mut());
        while let Some(chunk) = received
            .chunk()
            .await
            .map_err(|_| std::io::Error::other("oauth-unavailable"))?
        {
            if response.body().len() + chunk.len() > 64 * 1024 {
                return Err(std::io::Error::other("oauth-oversize"));
            }
            response.body_mut().extend_from_slice(&chunk);
        }
        Ok(response)
    }
}
impl<'a> oauth2::AsyncHttpClient<'a> for Http {
    type Error = std::io::Error;
    type Future =
        std::pin::Pin<Box<dyn Future<Output = std::io::Result<HttpResponse>> + Send + 'a>>;
    fn call(&'a self, request: HttpRequest) -> Self::Future {
        Box::pin(self.send(request))
    }
}
impl OAuthHttpClient for Http {
    fn execute(&self, request: OAuthHttpRequest) -> OAuthHttpClientFuture<'_> {
        Box::pin(async move { Ok(self.send(request.request).await?) })
    }
}

fn valid(raw: &str) -> bool {
    !raw.is_empty() && raw.len() <= 8192 && !raw.contains(char::is_control)
}
fn bearer(token: &BasicTokenResponse) -> Result<String> {
    let access = token.access_token().secret();
    if !valid(access)
        || token
            .expires_in()
            .is_some_and(|duration| duration.is_zero())
        || token.token_type() != &BasicTokenType::Bearer
        || !access.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(EXCHANGE);
    }
    Ok(access.clone())
}
pub(crate) async fn machine_token(
    _host: &Host,
    url: &str,
    token_url: &str,
    client_id: &str,
    client_secret: &str,
    scope: &str,
) -> Result<String> {
    endpoint(url)?;
    if !valid(client_id)
        || !valid(client_secret)
        || scope.len() > 2048
        || scope.contains(char::is_control)
    {
        return Err(INVALID);
    }
    // Both locations are entered explicitly by the owner.
    let http = Http {
        resource: endpoint(token_url)?,
    };
    let client = BasicClient::new(ClientId::new(client_id.into()))
        .set_client_secret(ClientSecret::new(client_secret.into()))
        .set_token_uri(TokenUrl::new(token_url.into()).map_err(|_| INVALID)?);
    let result = client
        .exchange_client_credentials()
        .add_extra_param("resource", url)
        .add_scopes(scope.split_ascii_whitespace().map(|s| Scope::new(s.into())))
        .request_async(&http)
        .await
        .map_err(|_| EXCHANGE)?;
    bearer(&result)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Start {
    expected_revision: i64,
    url: String,
    client_id: Option<String>,
    client_secret: Option<String>,
    #[serde(default)]
    preview: bool,
    confirmed_issuer: Option<String>,
    confirmed_token_url: Option<String>,
    #[serde(default)]
    scope: String,
}

#[derive(Serialize, Deserialize)]
struct Client {
    url: String,
    token_url: String,
    id: String,
    secret: Option<String>,
    post_secret: bool,
}
impl Client {
    fn client(&self) -> BasicClient {
        let mut client = BasicClient::new(ClientId::new(self.id.clone()));
        if let Some(secret) = &self.secret {
            client = client.set_client_secret(ClientSecret::new(secret.clone()));
        }
        if self.post_secret {
            client = client.set_auth_type(AuthType::RequestBody);
        }
        client
    }
    fn token_url(&self) -> Result<TokenUrl> {
        TokenUrl::new(self.token_url.clone()).map_err(|_| INVALID)
    }
}

#[derive(Serialize, Deserialize)]
struct Pending {
    client: Client,
    issuer: String,
    require_issuer: bool,
    callback: String,
    nonce: Uuid,
    verifier: String,
}

enum Prepared {
    Review {
        issuer: String,
        token_url: String,
    },
    SignIn {
        pending: Box<Pending>,
        authorization_url: String,
        state: String,
    },
}

impl Start {
    async fn prepare(self, callback: String) -> Result<Prepared> {
        let resource = endpoint(&self.url)?;
        if self.client_id.as_deref().is_some_and(|s| !valid(s))
            || self
                .client_secret
                .as_deref()
                .is_some_and(|s| !valid(s) || self.client_id.is_none())
            || self.scope.len() > 2048
            || self.scope.contains(char::is_control)
        {
            return Err(INVALID);
        }
        let confirmed = self.confirmed_issuer.is_some() || self.confirmed_token_url.is_some();
        if (self.preview && (confirmed || self.client_secret.is_some()))
            || ((self.preview || confirmed) && self.client_id.is_none())
        {
            return Err(INVALID);
        }
        let http = Arc::new(Http {
            resource: resource.clone(),
        });
        let mut manager = AuthorizationManager::new_with_oauth_http_client(resource.clone(), http)
            .await
            .map_err(|_| DISCOVERY)?;
        let resolved = manager.resolve_metadata().await.map_err(|_| DISCOVERY)?;
        if !resolved.source.is_discovered() {
            return Err(DISCOVERY);
        }
        let meta = resolved.metadata;
        let issuer = meta.issuer.as_deref().ok_or(DISCOVERY)?.to_owned();
        endpoint(&issuer)?;
        let authorize = endpoint(&meta.authorization_endpoint)?;
        pinned_client(&authorize, authorize.origin() != resource.origin()).await?;
        let token = endpoint(&meta.token_endpoint)?;
        pinned_client(&token, token.origin() != resource.origin()).await?;
        if meta
            .code_challenge_methods_supported
            .as_ref()
            .is_some_and(|methods| !methods.iter().any(|s| s == "S256"))
        {
            return Err(DISCOVERY);
        }
        // Preview only metadata. Never register a client, store a secret or
        // create a pending authorization in this branch. A manual secret must
        // be bound to the exact destinations from a fresh discovery below.
        if self.preview {
            return Ok(Prepared::Review {
                issuer,
                token_url: token.into(),
            });
        }
        if (self.client_secret.is_some() || confirmed)
            && (self.confirmed_issuer.as_deref() != Some(&issuer)
                || self.confirmed_token_url.as_deref() != Some(token.as_str()))
        {
            return Err(Error("destination-unapproved"));
        }
        let require_issuer = meta
            .additional_fields
            .get("authorization_response_iss_parameter_supported")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let post_secret = meta
            .additional_fields
            .get("token_endpoint_auth_methods_supported")
            .and_then(|v| v.as_array())
            .is_some_and(|a| {
                a.iter().any(|m| m == "client_secret_post")
                    && !a.iter().any(|m| m == "client_secret_basic")
            });
        let scopes = self.scope.split_ascii_whitespace().collect::<Vec<_>>();
        let (id, secret) = if let Some(id) = self.client_id {
            (id, self.client_secret)
        } else {
            endpoint(
                meta.registration_endpoint
                    .as_deref()
                    .ok_or(Error("oauth-client-required"))?,
            )?;
            manager.set_metadata(meta);
            if callback.starts_with("https://") {
                // rmcp defaults to native for loopback HTTP. Hosted portals are
                // web clients. register_client supplies the ID after registration.
                manager
                    .configure_client(
                        OAuthClientConfig::new("", &callback).with_application_type("web"),
                    )
                    .map_err(|_| DISCOVERY)?;
            }
            let registered = manager
                .register_client("Hive", &callback, &scopes)
                .await
                .map_err(|_| Error("oauth-client-required"))?;
            (registered.client_id, registered.client_secret)
        };
        if !valid(&id) || secret.as_deref().is_some_and(|s| !valid(s)) {
            return Err(DISCOVERY);
        }
        let client = Client {
            url: self.url,
            token_url: token.into(),
            id,
            secret,
            post_secret,
        };
        let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
        let (uri, state) = client
            .client()
            .set_auth_uri(AuthUrl::from_url(authorize))
            .set_redirect_uri(RedirectUrl::new(callback.clone()).map_err(|_| INVALID)?)
            .authorize_url(CsrfToken::new_random)
            .set_pkce_challenge(challenge)
            .add_extra_param("resource", client.url.as_str())
            .add_scopes(scopes.into_iter().map(|s| Scope::new(s.into())))
            .url();
        let pending = Pending {
            client,
            issuer,
            require_issuer,
            callback,
            nonce: Uuid::new_v4(),
            verifier: verifier.secret().clone(),
        };
        Ok(Prepared::SignIn {
            pending: Box::new(pending),
            authorization_url: uri.into(),
            state: state.secret().clone(),
        })
    }
}

fn session_hash(session: &Session) -> Result<Vec<u8>> {
    Ok(db::digest(&session.id().ok_or(DENIED)?.to_string()))
}

pub(super) async fn sign_in(
    State(app): State<AppState>,
    Extension(BrowserCallback(callback)): Extension<BrowserCallback>,
    session: Session,
    headers: HeaderMap,
    input: std::result::Result<Json<Start>, axum::extract::rejection::JsonRejection>,
) -> std::result::Result<Response, Failure> {
    let owner = portal_owner(&app, &session, &headers).await?;
    let Json(input) = input.map_err(|_| fail(INVALID))?;
    let revision = input.expected_revision;
    let session_id = session.id().ok_or_else(|| fail(DENIED))?.to_string();
    {
        let mut tx = app.pool.begin().await.map_err(Failure::storage)?;
        crate::registry::check_access(&mut tx, &owner, &session_id, revision)
            .await
            .map_err(fail)?;
    }
    let prepared =
        tokio::time::timeout(std::time::Duration::from_secs(30), input.prepare(callback))
            .await
            .map_err(|_| fail(DISCOVERY))?
            .map_err(fail)?;
    let mut tx = app
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(Failure::storage)?;
    crate::registry::check_access(&mut tx, &owner, &session_id, revision)
        .await
        .map_err(fail)?;
    let (pending, authorization_url, state) = match prepared {
        Prepared::Review { issuer, token_url } => {
            return Ok(api::success(
                json!({"issuer":issuer,"tokenUrl":token_url}),
                Some(owner),
                false,
                "oauth-read",
            ));
        }
        Prepared::SignIn {
            pending,
            authorization_url,
            state,
        } => (pending, authorization_url, state),
    };
    let host = app.portable.as_ref().ok_or_else(|| fail(DENIED))?;
    let vault = Vault::load(&mut tx, &host.registry_key)
        .await
        .map_err(fail)?;
    let sealed = vault
        .seal(
            &format!("pending/{state}"),
            &Zeroizing::new(serde_json::to_vec(&pending).map_err(|_| fail(INVALID))?),
        )
        .map_err(fail)?;
    sqlx::query("DELETE FROM oauth_grants WHERE expires_at<=unixepoch()")
        .execute(&mut *tx)
        .await
        .map_err(Failure::storage)?;
    sqlx::query("DELETE FROM oauth_pending WHERE expires_at<=unixepoch()")
        .execute(&mut *tx)
        .await
        .map_err(Failure::storage)?;
    sqlx::query("INSERT INTO oauth_pending VALUES(?,?,?,?,unixepoch()+600,?)")
        .bind(db::digest(&state))
        .bind(&owner)
        .bind(db::digest(&session_id))
        .bind(revision)
        .bind(sealed)
        .execute(&mut *tx)
        .await
        .map_err(Failure::storage)?;
    tx.commit().await.map_err(Failure::storage)?;
    Ok(api::success(
        json!({"authorizationUrl":authorization_url,"nonce":pending.nonce}),
        Some(owner),
        true,
        "oauth-started",
    ))
}

#[derive(Serialize, Deserialize)]
struct Grant {
    client: Client,
    access: String,
    refresh: Option<String>,
    expires: i64,
}
impl Grant {
    fn new(client: Client, tokens: BasicTokenResponse, prior: Option<String>) -> Result<Self> {
        let access = bearer(&tokens)?;
        let refresh = tokens.refresh_token().map(|r| r.secret().clone()).or(prior);
        let expires = tokens.expires_in().map_or(i64::MAX, |s| {
            db::now().saturating_add(s.as_secs().try_into().unwrap_or(i64::MAX))
        });
        Ok(Self {
            client,
            access,
            refresh,
            expires,
        })
    }
    fn seal(&self, vault: &Vault, id: Uuid) -> Result<Vec<u8>> {
        let bytes = Zeroizing::new(serde_json::to_vec(self).map_err(|_| EXCHANGE)?);
        vault.seal(&format!("grant/{id}/{}", self.client.url), &bytes)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Callback {
    query: String,
}

pub(super) async fn complete(
    State(app): State<AppState>,
    Extension(BrowserCallback(callback)): Extension<BrowserCallback>,
    session: Session,
    headers: HeaderMap,
    input: std::result::Result<Json<Callback>, axum::extract::rejection::JsonRejection>,
) -> std::result::Result<Response, Failure> {
    let owner = portal_owner(&app, &session, &headers).await?;
    let Json(input) = input.map_err(|_| fail(INVALID))?;
    let params = oauth_provider::parse_params(&input.query).map_err(|_| fail(INVALID))?;
    let state = params
        .get("state")
        .filter(|s| valid(s))
        .ok_or_else(|| fail(INVALID))?;
    let host = app.portable.as_ref().ok_or_else(|| fail(DENIED))?;
    let mut tx = app
        .pool
        .begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(Failure::storage)?;
    let (revision,encrypted)=sqlx::query_as::<_,(i64,Vec<u8>)>("DELETE FROM oauth_pending WHERE state_hash=? AND owner_id=? AND session_hash=? AND revision=(SELECT revision FROM registry_state) AND expires_at>unixepoch() AND NOT EXISTS(SELECT 1 FROM hive_runtime WHERE paused) RETURNING revision,encrypted")
        .bind(db::digest(state)).bind(&owner).bind(session_hash(&session).map_err(fail)?).fetch_optional(&mut *tx).await.map_err(Failure::storage)?.ok_or_else(||fail(DENIED))?;
    let vault = Vault::load(&mut tx, &host.registry_key)
        .await
        .map_err(fail)?;
    let pending: Pending = serde_json::from_slice(
        &vault
            .open(&format!("pending/{state}"), encrypted)
            .map_err(fail)?,
    )
    .map_err(|_| fail(DENIED))?;
    // A different portal cannot consume the initiating portal's pending sign-in.
    if pending.callback != callback {
        return Err(fail(DENIED));
    }
    // Commit the one-use receipt before contacting the issuer. No retries
    // after an ambiguous response, and no database lock during network I/O.
    tx.commit().await.map_err(Failure::storage)?;
    let code = params
        .get("code")
        .filter(|s| valid(s))
        .ok_or_else(|| fail(DENIED))?;
    if params.contains_key("error")
        || params
            .get("iss")
            .map_or(pending.require_issuer, |v| v != &pending.issuer)
    {
        return Err(fail(DENIED));
    }
    let http = Http {
        resource: endpoint(&pending.client.url).map_err(fail)?,
    };
    let tokens = pending
        .client
        .client()
        .set_token_uri(pending.client.token_url().map_err(fail)?)
        .set_redirect_uri(RedirectUrl::new(pending.callback).map_err(|_| fail(INVALID))?)
        .exchange_code(AuthorizationCode::new(code.clone()))
        .set_pkce_verifier(PkceCodeVerifier::new(pending.verifier))
        .add_extra_param("resource", pending.client.url.as_str())
        .request_async(&http)
        .await
        .map_err(|_| fail(EXCHANGE))?;
    let grant = Grant::new(pending.client, tokens, None).map_err(fail)?;
    let id = Uuid::new_v4();
    let sealed = grant.seal(&vault, id).map_err(fail)?;
    let affected=sqlx::query("INSERT INTO oauth_grants(id,resource,encrypted) SELECT ?,?,? FROM registry_state WHERE revision=? AND NOT EXISTS(SELECT 1 FROM hive_runtime WHERE paused) AND EXISTS(SELECT 1 FROM tower_sessions WHERE id=? AND expiry_date>?)")
        .bind(id.to_string()).bind(&grant.client.url).bind(sealed).bind(revision).bind(session.id().ok_or_else(||fail(DENIED))?.to_string()).bind(time::OffsetDateTime::now_utc()).execute(&app.pool).await.map_err(Failure::storage)?.rows_affected();
    if affected != 1 {
        return Err(fail(Error("stale-revision")));
    }
    Ok(api::success(
        json!({"grantId":id,"nonce":pending.nonce}),
        Some(owner),
        true,
        "oauth-authorized",
    ))
}

// Bind the short-lived browser receipt in the same transaction as the
// connection. A grant saved on another connection cannot be reused.
pub(crate) async fn bind(
    db: &mut sqlx::SqliteConnection,
    grant: Uuid,
    connection: Uuid,
) -> Result<()> {
    let bound = sqlx::query("UPDATE oauth_grants SET connection_id=?,expires_at=NULL WHERE id=? AND (connection_id=? OR expires_at>unixepoch())")
        .bind(connection.to_string()).bind(grant.to_string()).bind(connection.to_string()).execute(db).await?.rows_affected();
    if bound != 1 {
        return Err(DENIED);
    }
    Ok(())
}

// Hive has one supervisor per company. Bounded lock stripes let unrelated
// grants refresh in parallel without retaining an unbounded per-id map.
static RENEWALS: [Mutex<()>; 64] = [const { Mutex::const_new(()) }; 64];
pub(crate) async fn browser_token(
    pool: &SqlitePool,
    host: &Host,
    grant_id: Uuid,
    url: &str,
) -> Result<String> {
    let _guard = RENEWALS[usize::from(grant_id.as_bytes()[0]) % RENEWALS.len()]
        .lock()
        .await;
    let mut db = pool.acquire().await?;
    let sealed=sqlx::query_scalar::<_,Vec<u8>>("SELECT encrypted FROM oauth_grants WHERE id=? AND resource=? AND (expires_at IS NULL OR expires_at>unixepoch()) AND NOT EXISTS(SELECT 1 FROM hive_runtime WHERE paused)").bind(grant_id.to_string()).bind(url).fetch_optional(&mut *db).await?.ok_or(DENIED)?;
    let vault = Vault::load(&mut db, &host.registry_key).await?;
    drop(db);
    let grant: Grant =
        serde_json::from_slice(&vault.open(&format!("grant/{grant_id}/{url}"), sealed)?)
            .map_err(|_| DENIED)?;
    if grant.client.url != url {
        return Err(DENIED);
    }
    // The early renewal window applies only when the server issued a refresh token.
    let renew_before = if grant.refresh.is_some() { 30 } else { 0 };
    if grant.expires > db::now() + renew_before {
        return Ok(grant.access);
    }
    let refresh = grant.refresh.ok_or(DENIED)?;
    let http = Http {
        resource: endpoint(url)?,
    };
    let tokens = grant
        .client
        .client()
        .set_token_uri(grant.client.token_url()?)
        .exchange_refresh_token(&RefreshToken::new(refresh.clone()))
        .add_extra_param("resource", url)
        .request_async(&http)
        .await
        .map_err(|_| EXCHANGE)?;
    let grant = Grant::new(grant.client, tokens, Some(refresh))?;
    if sqlx::query("UPDATE oauth_grants SET encrypted=? WHERE id=? AND resource=? AND (expires_at IS NULL OR expires_at>unixepoch()) AND NOT EXISTS(SELECT 1 FROM hive_runtime WHERE paused)").bind(grant.seal(&vault,grant_id)?).bind(grant_id.to_string()).bind(url).execute(pool).await?.rows_affected()!=1 { return Err(DENIED) }
    Ok(grant.access)
}

pub(super) async fn callback_page() -> impl axum::response::IntoResponse {
    (
        [(axum::http::header::REFERRER_POLICY, "no-referrer")],
        axum::response::Html(
            r#"<!doctype html><html lang="en"><meta charset="utf-8"><title>Hive sign-in</title><main>Completing sign-in…</main><script src="/oauth/callback.js"></script></html>"#,
        ),
    )
}
pub(super) async fn callback_script() -> impl axum::response::IntoResponse {
    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/javascript; charset=utf-8",
        )],
        include_str!("callback.js"),
    )
}
