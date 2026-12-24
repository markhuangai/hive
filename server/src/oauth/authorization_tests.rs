use super::*;
use crate::{
    db,
    portable::{Host, Settings},
};
use axum::{
    body::{Body, to_bytes},
    http::{Method, Request},
};
use std::sync::Arc;
use tower::ServiceExt;
use tower_sessions::SessionManagerLayer;
use tower_sessions_sqlx_store::SqliteStore;

const ORIGIN: &str = "https://owner.hive.test";
const REDIRECT: &str = "http://127.0.0.1:31023/callback";
struct Portal {
    router: Router,
    state: AppState,
    password: String,
    _home: tempfile::TempDir,
}

fn encode(fields: &[(&str, &str)]) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(fields)
        .finish()
}

async fn value(response: Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 65536).await.unwrap()).unwrap()
}

impl Portal {
    async fn new() -> Self {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("portal.yaml");
        let password = Uuid::new_v4().to_string();
        std::fs::write(&path, format!("portal:\n  secret: \"{password}\"\n")).unwrap();
        let pool = db::open(home.path()).await.unwrap();
        let store = SqliteStore::new(pool.clone());
        store.migrate().await.unwrap();
        sqlx::query("INSERT INTO owners VALUES(1,'owner',?,unixepoch())")
            .bind(db::hash_password(&password).unwrap())
            .execute(&pool)
            .await
            .unwrap();
        let state = AppState {
            portable: Some(Arc::new(
                Host::new(Settings::load(&path).unwrap(), None).unwrap(),
            )),
            local_transport: false,
            pool,
            origins: Arc::new(vec![ORIGIN.into(), "http://localhost:4183".into()]),
            loopback_oauth: false,
            instance_id: "test".into(),
            passwords: Arc::new(tokio::sync::Semaphore::new(2)),
        };
        let browser = api::routes().merge(portal()).layer(
            SessionManagerLayer::new(store)
                .with_name("hive.sid")
                .with_path("/api"),
        );
        let app = routes()
            .merge(browser)
            .route("/mcp", get(|| async { StatusCode::OK }));
        Self {
            router: api::observed(app, state.clone()),
            state,
            password,
            _home: home,
        }
    }
    async fn request(
        &self,
        method: Method,
        path: &str,
        extra: &[(&str, &str)],
        body: String,
    ) -> Response {
        let mut request = Request::builder().uri(path).method(method);
        if !extra.iter().any(|(k, _)| *k == "host") {
            request = request.header("host", "owner.hive.test");
        }
        for (k, v) in extra {
            request = request.header(*k, *v);
        }
        self.router
            .clone()
            .oneshot(request.body(Body::from(body)).unwrap())
            .await
            .unwrap()
    }
    async fn get(&self, path: &str, extra: &[(&str, &str)]) -> Response {
        self.request(Method::GET, path, extra, String::new()).await
    }
    async fn post(&self, path: &str, body: String, origin: Option<&str>) -> Response {
        let mut headers = vec![("content-type", "application/x-www-form-urlencoded")];
        if let Some(origin) = origin {
            headers.push(("origin", origin));
        }
        self.request(Method::POST, path, &headers, body).await
    }
    async fn authorize(&self) -> (String, String) {
        let (challenge, verifier) = oauth2::PkceCodeChallenge::new_random_sha256();
        let path = format!(
            "{AUTHORIZE}?{}",
            encode(&[
                ("response_type", "code"),
                ("state", "example"),
                ("client_id", CODEX),
                ("code_challenge_method", "S256"),
                ("code_challenge", challenge.as_str()),
                ("redirect_uri", REDIRECT)
            ])
        );
        let decision = encode(&[("decision", "approve"), ("password", &self.password)]);
        let response = self.post(&path, decision, Some(ORIGIN)).await;
        assert_eq!(response.status(), StatusCode::SEE_OTHER);
        let target = url::Url::parse(
            response
                .headers()
                .get(header::LOCATION)
                .unwrap()
                .to_str()
                .unwrap(),
        )
        .unwrap();
        let outcome = oauth_provider::parse_params(target.query().unwrap()).unwrap();
        assert_eq!(outcome["iss"], ORIGIN);
        assert_eq!(outcome["state"], "example");
        (outcome["code"].clone(), verifier.secret().clone())
    }
    async fn redeem(&self, code: &str, verifier: &str) -> Response {
        self.post(
            "/oauth/token",
            encode(&[
                ("client_id", CODEX),
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", REDIRECT),
                ("code_verifier", verifier),
            ]),
            None,
        )
        .await
    }
    async fn refresh(&self, token: &str) -> Response {
        self.post(
            "/oauth/token",
            encode(&[
                ("client_id", CODEX),
                ("grant_type", "refresh_token"),
                ("refresh_token", token),
            ]),
            None,
        )
        .await
    }
    async fn access(&self, tokens: &Value) -> StatusCode {
        self.get(
            "/mcp",
            &[(
                "authorization",
                &format!("Bearer {}", tokens["access_token"].as_str().unwrap()),
            )],
        )
        .await
        .status()
    }
}

#[tokio::test]
async fn consent_pins_client_issuer_resource_origin_and_redirect() {
    let app = Portal::new().await;
    let metadata = app
        .get("/.well-known/oauth-authorization-server", &[])
        .await;
    let doc = value(metadata).await;
    assert_eq!(doc["issuer"], ORIGIN);
    assert!(doc.get("registration_endpoint").is_none());
    assert_eq!(
        app.get(
            "/.well-known/oauth-authorization-server",
            &[("host", "localhost:4183")]
        )
        .await
        .status(),
        403
    );
    assert_eq!(app.get("/mcp", &[]).await.status(), 401);
    assert_eq!(
        app.get("/.well-known/oauth-protected-resource/mcp", &[])
            .await
            .status(),
        200
    );
    let (challenge, _) = oauth2::PkceCodeChallenge::new_random_sha256();
    let auth = |client: &str, redirect: &str, method: &str| {
        format!(
            "{AUTHORIZE}?{}",
            encode(&[
                ("client_id", client),
                ("redirect_uri", redirect),
                ("code_challenge", challenge.as_str()),
                ("code_challenge_method", method),
                ("response_type", "code"),
                ("state", "state")
            ])
        )
    };
    for path in [
        auth(CODEX, "http://localhost:4183/callback/../other", "S256"),
        auth(
            CODEX,
            "http://127.0.0.1:99/callback?target=elsewhere",
            "S256",
        ),
        auth(CODEX, "http://localhost:83/a/../callback", "S256"),
        auth(CODEX, "https://other.example/callback", "S256"),
        auth(CODEX, REDIRECT, "plain"),
        auth("https://127.0.0.1:8080/custom", REDIRECT, "S256"),
        format!(
            "{}&resource=https://wrong.test/mcp",
            auth(CODEX, REDIRECT, "S256")
        ),
    ] {
        assert_eq!(app.get(&path, &[]).await.status(), 400);
    }
    let valid = auth(CODEX, REDIRECT, "S256");
    assert_eq!(app.get(&valid, &[]).await.status(), 200);
    let deny = "decision=deny";
    assert_eq!(app.post(&valid, deny.into(), None).await.status(), 403);
    assert_eq!(
        app.post(&valid, deny.into(), Some("https://wrong.test"))
            .await
            .status(),
        403
    );
    assert_eq!(
        app.post(
            &valid,
            "decision=approve&password=incorrect".into(),
            Some(ORIGIN)
        )
        .await
        .status(),
        401
    );
    sqlx::query("UPDATE hive_runtime SET paused=1")
        .execute(&app.state.pool)
        .await
        .unwrap();
    assert_eq!(app.get(&valid, &[]).await.status(), 403);
    let decision = encode(&[("decision", "approve"), ("password", &app.password)]);
    assert_eq!(app.post(&valid, decision, Some(ORIGIN)).await.status(), 403);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM oauth_clients")
            .fetch_one(&app.state.pool)
            .await
            .unwrap(),
        0
    );
    sqlx::query("UPDATE hive_runtime SET paused=0")
        .execute(&app.state.pool)
        .await
        .unwrap();
    let (code, verifier) = app.authorize().await;
    assert_eq!(app.redeem(&code, &verifier).await.status(), 200);
    let declined = app.post(&valid, deny.into(), Some(ORIGIN)).await;
    assert_eq!(declined.status(), 303);
    assert!(
        declined.headers()[header::LOCATION]
            .to_str()
            .unwrap()
            .contains("error=access_denied")
    );
    assert_eq!(
        app.request(
            Method::POST,
            "/oauth/token",
            &[("cookie", "hive.sid=stub")],
            String::new()
        )
        .await
        .status(),
        403
    );
}

#[tokio::test]
async fn token_rotation_and_replay_never_restore_authority() {
    let app = Portal::new().await;
    let (code, verifier) = app.authorize().await;
    assert_eq!(app.redeem(&code, &"a".repeat(43)).await.status(), 400);
    let issued = value(app.redeem(&code, &verifier).await).await;
    assert_eq!(app.access(&issued).await, 200);
    assert_eq!(app.redeem(&code, &verifier).await.status(), 400);
    assert_eq!(app.access(&issued).await, 401);
    let (code, verifier) = app.authorize().await;
    let issued = value(app.redeem(&code, &verifier).await).await;
    let old = issued["refresh_token"].as_str().unwrap();
    sqlx::query("UPDATE oauth_tokens SET access_expires_at=0")
        .execute(&app.state.pool)
        .await
        .unwrap();
    assert_eq!(app.access(&issued).await, 401);
    let renewed = value(app.refresh(old).await).await;
    assert!(renewed["refresh_token"] != old);
    assert_eq!(app.access(&renewed).await, 200);
    assert_eq!(app.refresh(old).await.status(), 400);
    assert_eq!(app.access(&renewed).await, 401);
    let (code, verifier) = app.authorize().await;
    let issued = value(app.redeem(&code, &verifier).await).await;
    let revoke = encode(&[
        ("client_id", CODEX),
        ("token", issued["access_token"].as_str().unwrap()),
    ]);
    assert_eq!(app.post("/oauth/revoke", revoke, None).await.status(), 200);
    assert_eq!(app.access(&issued).await, 401);
    let (code, verifier) = app.authorize().await;
    let issued = value(app.redeem(&code, &verifier).await).await;
    sqlx::query("UPDATE hive_runtime SET paused=1")
        .execute(&app.state.pool)
        .await
        .unwrap();
    assert_eq!(app.access(&issued).await, 401);
    assert_eq!(
        app.refresh(issued["refresh_token"].as_str().unwrap())
            .await
            .status(),
        401
    );
}

#[tokio::test]
async fn migrate_v12_preserves_owner_and_limits_pending_grants_to_one_connection() {
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    let migrator = sqlx::migrate!();
    migrator.run_to(12, &pool).await.unwrap();
    sqlx::query("INSERT INTO owners VALUES(1,'existing','test',unixepoch())")
        .execute(&pool)
        .await
        .unwrap();
    migrator.run(&pool).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT owner_id FROM owners")
            .fetch_one(&pool)
            .await
            .unwrap(),
        "existing"
    );
    let mut db = pool.acquire().await.unwrap();
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let grant = Uuid::new_v4();
    for id in [first, second] {
        sqlx::query("INSERT INTO registry_connections(id,name,url,auth,encrypted,catalog) VALUES(?,?,'https://example.org/mcp','oauth',X'00','[]')").bind(id.to_string()).bind(id.to_string()).execute(&mut *db).await.unwrap();
    }
    sqlx::query("INSERT INTO oauth_grants(id, resource, encrypted) VALUES(?,'https://example.org/mcp',X'00')").bind(grant.to_string()).execute(&mut *db).await.unwrap();
    bind(&mut db, grant, first).await.unwrap();
    assert!(bind(&mut db, grant, second).await.is_err());
    let stale = Uuid::new_v4();
    sqlx::query("INSERT INTO oauth_grants(id, resource, encrypted, expires_at) VALUES(?,'https://example.org/mcp',X'00',0)").bind(stale.to_string()).execute(&mut *db).await.unwrap();
    assert!(bind(&mut db, stale, second).await.is_err());
}

#[tokio::test]
async fn legacy_bearer_can_start_with_the_oauth_prefix() {
    let app = Portal::new().await;
    let token = format!("oat_{}", "A".repeat(39));
    assert!(db::valid_secret(&token));
    sqlx::query("INSERT INTO credentials VALUES(?,?,'owner',?,unixepoch(),NULL)")
        .bind(Uuid::new_v4().to_string())
        .bind(Uuid::new_v4().to_string())
        .bind(db::digest(&token))
        .execute(&app.state.pool)
        .await
        .unwrap();
    assert_eq!(app.access(&json!({"access_token":token})).await, 200);
}
