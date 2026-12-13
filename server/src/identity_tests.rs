use crate::{config, db};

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
                pool: pool.clone(),
                origins: Arc::new(vec!["http://localhost".into()]),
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
