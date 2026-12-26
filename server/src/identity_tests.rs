use crate::{config, db};

#[test]
fn container_keeps_the_local_worker_with_an_https_origin() {
    use clap::Parser;
    let cli = config::Cli::try_parse_from([
        "hive",
        "serve",
        "--container",
        "--config",
        "config.yaml",
        "--public-origin",
        "https://runners.test",
    ])
    .unwrap();
    assert!(matches!(cli.command, config::Command::Serve {
        container: true, public_origin, ..
    } if public_origin == ["https://runners.test"]));
}

#[test]
fn origin_policy_matches_scheme_host_port_and_requires_browser_origin() {
    let allowed = vec![
        "http://127.0.0.1:4183".into(),
        "https://hive.example".into(),
    ];
    assert!(config::allowed_request(
        "127.0.0.1:4183",
        Some("http://127.0.0.1:4183"),
        true,
        &allowed
    ));
    assert!(config::allowed_request(
        "hive.example",
        None,
        false,
        &allowed
    ));
    for (host, origin) in [
        ("hive.example", Some("http://hive.example")),
        ("hive.example", Some("https://hive.example:4000")),
        ("evil.example", Some("https://hive.example")),
        ("hive.example", None),
    ] {
        assert!(!config::allowed_request(host, origin, true, &allowed));
    }
    assert_eq!(
        config::public_origin("https://hive.example").unwrap(),
        "https://hive.example"
    );
    for input in [
        "https://user:secret@hive.example",
        "http://hive.example",
        "https://hive.example/path",
        "https://hive.example/?q=1",
        "https://hive.example/#x",
        "invalid",
    ] {
        assert!(config::public_origin(input).is_err());
    }
}

#[tokio::test]
async fn default_loopback_port_is_accepted_by_the_request_handler() {
    use axum::{body::Body, http::Request};
    use std::sync::Arc;
    use tower::ServiceExt;
    use tower_sessions::SessionManagerLayer;
    use tower_sessions_sqlx_store::SqliteStore;

    let directory = tempfile::tempdir().unwrap();
    let pool = db::open(directory.path()).await.unwrap();
    let store = SqliteStore::new(pool.clone());
    store.migrate().await.unwrap();
    let origins = config::origins("127.0.0.1:80".parse().unwrap(), &[]);
    let state = crate::api::AppState {
        portable: None,
        local_transport: false,
        pool: pool.clone(),
        origins: Arc::new(origins),
        loopback_oauth: true,
        instance_id: "test".into(),
        passwords: Arc::new(tokio::sync::Semaphore::new(4)),
    };
    let app = crate::api::observed(
        crate::api::routes().layer(SessionManagerLayer::new(store)),
        state,
    );
    for (host, origin, expected) in [
        ("127.0.0.1", "http://127.0.0.1", 200),
        ("localhost", "http://localhost", 200),
        ("localhost:80", "http://localhost", 200),
        ("127.0.0.1:80", "http://127.0.0.1", 200),
        ("127.0.0.1:81", "http://127.0.0.1", 403),
        ("127.0.0.1:81", "http://127.0.0.1:81", 200),
    ] {
        let request = Request::get("/api/session")
            .header("Host", host)
            .header("Origin", origin)
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.clone().oneshot(request).await.unwrap().status(),
            expected
        );
    }
    assert!(config::allowed_request(
        "[::1]:80",
        None,
        false,
        &config::origins("[::1]:80".parse().unwrap(), &[])
    ));
    assert_eq!(
        config::origins("[::1]:80".parse().unwrap(), &[])[0],
        "http://[::1]"
    );
    assert_eq!(
        config::origins("127.0.0.1:4183".parse().unwrap(), &[])[0],
        "http://127.0.0.1:4183"
    );
    pool.close().await;
}

#[tokio::test]
async fn concurrent_sign_out_wins_over_a_loaded_session_read() {
    use axum::{body::Body, http::Request};
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    use tower::ServiceExt;
    use tower_sessions::{
        Expiry, SessionManagerLayer, SessionStore,
        session::{Id, Record},
        session_store,
    };
    use tower_sessions_sqlx_store::SqliteStore;

    #[derive(Debug, Default)]
    struct Gate {
        armed: AtomicBool,
        loaded: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }
    #[derive(Clone, Debug)]
    struct PausingStore {
        inner: SqliteStore,
        gate: Arc<Gate>,
    }
    #[async_trait::async_trait]
    impl SessionStore for PausingStore {
        async fn create(&self, record: &mut Record) -> session_store::Result<()> {
            self.inner.create(record).await
        }
        async fn save(&self, record: &Record) -> session_store::Result<()> {
            self.inner.save(record).await
        }
        async fn delete(&self, id: &Id) -> session_store::Result<()> {
            self.inner.delete(id).await
        }
        async fn load(&self, id: &Id) -> session_store::Result<Option<Record>> {
            let record = self.inner.load(id).await?;
            if self.gate.armed.swap(false, Ordering::SeqCst) {
                self.gate.loaded.notify_one();
                self.gate.release.notified().await;
            }
            Ok(record)
        }
    }

    let directory = tempfile::tempdir().unwrap();
    let pool = db::open(directory.path()).await.unwrap();
    let password = db::secret().unwrap();
    sqlx::query("INSERT INTO owners(owner_id,password_hash,created_at) VALUES(?,?,?)")
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(db::hash_password(&password).unwrap())
        .bind(db::now())
        .execute(&pool)
        .await
        .unwrap();
    let inner = SqliteStore::new(pool.clone());
    inner.migrate().await.unwrap();
    let gate = Arc::new(Gate::default());
    let state = crate::api::AppState {
        portable: None,
        local_transport: false,
        pool: pool.clone(),
        origins: Arc::new(vec![
            "http://localhost".into(),
            "https://hive.example".into(),
        ]),
        loopback_oauth: false,
        instance_id: "test".into(),
        passwords: Arc::new(tokio::sync::Semaphore::new(4)),
    };
    let app = crate::api::observed(
        crate::api::routes()
            .layer(axum::middleware::from_fn_with_state(
                state.clone(),
                crate::api::renew_session,
            ))
            .layer(
                SessionManagerLayer::new(PausingStore {
                    inner,
                    gate: gate.clone(),
                })
                .with_expiry(Expiry::OnInactivity(time::Duration::days(7))),
            ),
        state,
    );
    for logout_first in [false, true] {
        let login = Request::post("/api/sign-in")
            .header("Host", "hive.example")
            .header("Origin", "https://hive.example")
            .header("Content-Type", "application/json")
            .body(Body::from(
                serde_json::json!({"password":password.as_str()}).to_string(),
            ))
            .unwrap();
        let response = app.clone().oneshot(login).await.unwrap();
        assert_eq!(response.status(), 200);
        let cookie = response.headers()["set-cookie"]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        gate.armed.store(true, Ordering::SeqCst);
        let read = Request::get("/api/identity")
            .header("Host", "hive.example")
            .header("Cookie", &cookie)
            .body(Body::empty())
            .unwrap();
        let logout = Request::post("/api/sign-out")
            .header("Host", "hive.example")
            .header("Origin", "https://hive.example")
            .header("Cookie", &cookie)
            .body(Body::empty())
            .unwrap();
        let (first, second) = if logout_first {
            (logout, read)
        } else {
            (read, logout)
        };
        let pending = tokio::spawn(app.clone().oneshot(first));
        tokio::time::timeout(std::time::Duration::from_secs(3), gate.loaded.notified())
            .await
            .unwrap();
        let completed = app.clone().oneshot(second).await.unwrap();
        assert_eq!(completed.status(), 200);
        if logout_first {
            let attributes = completed.headers()["set-cookie"]
                .to_str()
                .unwrap()
                .split("; ")
                .skip(1)
                .collect::<Vec<_>>();
            for required in ["Secure", "HttpOnly", "SameSite=Strict", "Path=/"] {
                assert!(attributes.contains(&required));
            }
            assert!(
                completed.headers()["set-cookie"]
                    .to_str()
                    .unwrap()
                    .contains("Max-Age=604800")
            );
        }
        gate.release.notify_one();
        let old_read = pending.await.unwrap().unwrap();
        assert_eq!(old_read.status(), 200);
        if !logout_first {
            assert!(old_read.headers().get("set-cookie").is_none());
        }
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM tower_sessions")
                .fetch_one(&pool)
                .await
                .unwrap(),
            0
        );
        let read = Request::get("/api/identity")
            .header("Host", "hive.example")
            .header("Cookie", cookie)
            .body(Body::empty())
            .unwrap();
        assert_eq!(app.clone().oneshot(read).await.unwrap().status(), 401);
    }
    pool.close().await;
}

#[test]
fn random_credentials_are_independent_and_passwords_verify_with_argon2id() {
    let a = db::secret().unwrap();
    let b = db::secret().unwrap();
    assert!(db::valid_secret(&a) && db::valid_secret(&b));
    assert!(db::digest(&a) != db::digest(&b));
    for value in ["", "a", "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"] {
        assert!(!db::valid_secret(value));
    }
    assert!(!db::valid_password("short"));
    assert!(!db::valid_password(&"a".repeat(257)));
    assert!(db::valid_password(&a));
    let hash = db::hash_password(&a).unwrap();
    assert!(hash.starts_with("$argon2id$"));
    assert!(db::verify_password(&a, &hash));
    assert!(!db::verify_password(&b, &hash));
    assert!(!db::verify_password(&a, "invalid"));
}

#[test]
fn cancelled_password_requests_retain_the_worker_permit() {
    use crate::api;
    use axum::{body::Body, http::Request};
    use std::{sync::Arc, time::Duration};
    use tower::ServiceExt;
    use tower_sessions::SessionManagerLayer;
    use tower_sessions_sqlx_store::SqliteStore;

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(2)
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let directory = tempfile::tempdir().unwrap();
        let pool = db::open(directory.path()).await.unwrap();
        let password = db::secret().unwrap().to_string();
        let hash = db::hash_password(&password).unwrap();
        sqlx::query("INSERT INTO owners(owner_id,password_hash,created_at) VALUES(?,?,?)")
            .bind(uuid::Uuid::new_v4().to_string())
            .bind(hash)
            .bind(db::now())
            .execute(&pool)
            .await
            .unwrap();
        let store = SqliteStore::new(pool.clone());
        store.migrate().await.unwrap();
        let mut available_during_work = Vec::new();
        for path in ["/api/enroll", "/api/sign-in"] {
            let permits = Arc::new(tokio::sync::Semaphore::new(1));
            let state = api::AppState {
                portable: None,
                local_transport: false,
                pool: pool.clone(),
                origins: Arc::new(vec!["http://localhost".into()]),
                loopback_oauth: true,
                instance_id: "test".into(),
                passwords: permits.clone(),
            };
            let app = api::observed(
                api::routes().layer(SessionManagerLayer::new(store.clone())),
                state,
            );
            let (release, gate) = std::sync::mpsc::channel::<()>();
            let (started, ready) = tokio::sync::oneshot::channel();
            let blocker = tokio::task::spawn_blocking(move || {
                started.send(()).unwrap();
                let _ = gate.recv_timeout(Duration::from_secs(5));
            });
            ready.await.unwrap();
            let body = if path == "/api/enroll" {
                serde_json::json!({"code":db::secret().unwrap().as_str(),"password":password})
            } else {
                serde_json::json!({"password":password})
            };
            let request = Request::post(path)
                .header("Host", "localhost")
                .header("Origin", "http://localhost")
                .header("Content-Type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap();
            let caller = tokio::spawn(app.oneshot(request));
            tokio::time::timeout(Duration::from_secs(3), async {
                while permits.available_permits() != 0 {
                    assert!(!caller.is_finished(), "request must reach password work");
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            caller.abort();
            assert!(caller.await.unwrap_err().is_cancelled());
            available_during_work.push(permits.available_permits());
            drop(release);
            blocker.await.unwrap();
            let returned = tokio::time::timeout(Duration::from_secs(3), permits.acquire())
                .await
                .unwrap()
                .unwrap();
            drop(returned);
            assert_eq!(permits.available_permits(), 1);
        }
        pool.close().await;
        assert_eq!(
            available_during_work,
            [0, 0],
            "queued enrollment and sign-in work own their permits"
        );
    });
}

#[tokio::test]
async fn session_store_diagnostics_are_safe_and_isolated() {
    use crate::diagnostics::{SessionStore, session_response};
    use tower_sessions::{SessionStore as _, session::Record};
    use tower_sessions_sqlx_store::SqliteStore;

    let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
    let inner = SqliteStore::new(pool.clone());
    inner.migrate().await.unwrap();
    let store = SessionStore(inner);
    let mut record = Record {
        id: Default::default(),
        data: Default::default(),
        expiry_date: time::OffsetDateTime::now_utc() + time::Duration::hours(1),
    };
    let (_, cause) = session_response(async {
        store.create(&mut record).await.unwrap();
        store.save(&record).await.unwrap();
        assert!(store.load(&record.id).await.unwrap().is_some());
        store.delete(&record.id).await.unwrap();
        assert!(store.load(&record.id).await.unwrap().is_none());
        store.create(&mut record).await.unwrap();
    })
    .await;
    assert!(cause.is_none());

    sqlx::query("UPDATE tower_sessions SET data=x'c1'")
        .execute(&pool)
        .await
        .unwrap();
    let ((corrupt, cause), (healthy, healthy_cause)) = tokio::join!(
        session_response(async { store.load(&record.id).await }),
        session_response(async { store.load(&Default::default()).await }),
    );
    assert!(corrupt.is_err());
    assert_eq!(cause.as_deref(), Some("session-load-decode"));
    assert!(healthy.unwrap().is_none());
    assert!(healthy_cause.is_none());

    sqlx::query("DROP TABLE tower_sessions")
        .execute(&pool)
        .await
        .unwrap();
    let (_, cause) = session_response(async {
        assert!(store.save(&record).await.is_err());
        assert!(store.delete(&record.id).await.is_err());
    })
    .await;
    assert_eq!(cause.as_deref(), Some("session-save-sqlite-1"));
    let (_, cause) = session_response(store.load(&record.id)).await;
    assert_eq!(cause.as_deref(), Some("session-load-sqlite-1"));

    pool.close().await;
    let (_, cause) = session_response(store.load(&record.id)).await;
    assert_eq!(cause.as_deref(), Some("session-load-backend"));
}

#[test]
fn company_prefix_matches_the_browser() {
    for (name, expected) in [
        ("Northstar Studio", "NS"),
        ("Éclair", "ECL"),
        ("東京", "HQ"),
        ("A B C D E", "ABCD"),
        ("42 Labs", "4L"),
    ] {
        assert_eq!(crate::organization::derive_prefix(name), expected);
    }
}

#[tokio::test]
async fn local_pairing_recovers_an_interrupted_publication_and_respects_revocation() {
    use crate::{diagnostics::Operation, portable};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    let data = tempfile::tempdir().unwrap();
    let link = tempfile::tempdir().unwrap();
    let config = data.path().join("config.yaml");
    fs::write(
        &config,
        format!(
            "portal:\n  secret: \"{}\"\n",
            db::secret().unwrap().as_str()
        ),
    )
    .unwrap();
    fs::set_permissions(&config, fs::Permissions::from_mode(0o600)).unwrap();
    let host = portable::Host::new(
        portable::Settings::load(&config).unwrap(),
        Some(link.path().into()),
    )
    .unwrap();
    let op = Operation::new("test".into(), None, "cli", "serve");
    let pool = db::open(data.path()).await.unwrap();
    portable::initialize(&pool, Some(&host), true, &op)
        .await
        .unwrap();
    let identity = link.path().join("identity");
    assert!(!identity.exists());
    portable::initialize(&pool, Some(&host), false, &op)
        .await
        .unwrap();
    let token = zeroize::Zeroizing::new(fs::read_to_string(&identity).unwrap());
    let proof: Vec<u8> =
        sqlx::query_scalar("SELECT token_digest FROM remote_runners WHERE local_only")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(db::digest(&token) == proof);
    assert_eq!(
        fs::metadata(&identity).unwrap().permissions().mode() & 0o777,
        0o600
    );
    portable::initialize(&pool, Some(&host), false, &op)
        .await
        .unwrap();
    assert!(fs::read_to_string(&identity).unwrap() == *token);
    sqlx::query("UPDATE remote_runners SET token_digest=NULL WHERE local_only")
        .execute(&pool)
        .await
        .unwrap();
    fs::remove_file(&identity).unwrap();
    portable::initialize(&pool, Some(&host), false, &op)
        .await
        .unwrap();
    assert!(!identity.exists());
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM remote_runners")
            .fetch_one(&pool)
            .await
            .unwrap(),
        1
    );
    use crate::{api::Principal, organization, workers};
    use uuid::Uuid;
    let owner = Principal::Owner {
        owner_id: sqlx::query_scalar("SELECT owner_id FROM owners")
            .fetch_one(&pool)
            .await
            .unwrap(),
    };
    organization::setup(
        &pool,
        &owner,
        organization::SetupInput {
            operation_id: Uuid::new_v4(),
            company_name: "Studio".into(),
            root_manager_name: "Rowan".into(),
        },
        &op,
    )
    .await
    .unwrap();
    let replace = |operation_id| {
        workers::edit(
            Some(link.path()),
            &pool,
            &owner,
            workers::Edit::Replace { operation_id },
            &op,
        )
    };
    let operation = Uuid::new_v4();
    fs::create_dir(&identity).unwrap();
    assert!(replace(operation).await.is_err());
    fs::remove_dir(&identity).unwrap();
    let receipt = replace(operation).await.unwrap();
    assert!(identity.is_file());
    let id = Uuid::parse_str(receipt["id"].as_str().unwrap()).unwrap();
    let revoke = |expected_epoch| {
        workers::edit(
            None,
            &pool,
            &owner,
            workers::Edit::Revoke {
                expected_epoch,
                operation_id: Uuid::new_v4(),
                id,
            },
            &op,
        )
    };
    let epoch = workers::read(&pool, &owner).await.unwrap()["runners"][0]["epoch"]
        .as_i64()
        .unwrap();
    revoke(epoch).await.unwrap();
    fs::remove_file(&identity).unwrap();
    fs::create_dir(&identity).unwrap();
    assert!(replace(Uuid::new_v4()).await.is_err());
    assert_eq!(revoke(epoch).await.unwrap_err().0, "stale-epoch");
    let replacement = workers::read(&pool, &owner).await.unwrap()["runners"][0]["epoch"]
        .as_i64()
        .unwrap();
    assert!(replacement > epoch);
    revoke(replacement).await.unwrap();
    assert!(workers::read(&pool, &owner).await.unwrap()["runners"][0]["revoked"] == true);
}
