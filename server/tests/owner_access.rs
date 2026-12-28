#[path = "support/oauth.rs"]
mod oauth;
mod support;

use rmcp::{
    ServiceExt,
    model::{CallToolRequestParams, ClientConfig, ProtocolVersion},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Value, json};
use support::*;

#[tokio::test]
async fn fresh_instance_reports_uninitialized_identity() {
    let mut service = Service::start().await;
    let response = service
        .client
        .get(service.url("/api/session"))
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        200,
        "fresh instance exposes enrollment state"
    );
    assert_eq!(
        response.json::<Value>().await.unwrap()["status"],
        "enrollment-required"
    );
    for path in [
        "/api/missing",
        "/mcp/missing",
        "/assets/missing.js",
        "/unknown",
    ] {
        let response = service.client.get(service.url(path)).send().await.unwrap();
        assert!(
            !response.status().is_success(),
            "reserved routes cannot fall back to HTML"
        );
        assert!(
            !response
                .headers()
                .get("content-type")
                .is_some_and(|v| v.to_str().unwrap().contains("text/html"))
        );
    }
    for path in ["/", "/sign-in"] {
        let response = service.client.get(service.url(path)).send().await.unwrap();
        assert_eq!(response.status(), 200);
        let html = response.text().await.unwrap();
        assert!(html.contains("/assets/"));
    }
    let wrong = service
        .client
        .post(service.url("/api/enroll"))
        .header("Origin", "http://evil.invalid")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), 403);
    let missing = service
        .client
        .post(service.url("/api/enroll"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 403);
    let method = service
        .client
        .post(service.url("/sign-in"))
        .header("Origin", &service.base)
        .send()
        .await
        .unwrap();
    assert_eq!(method.status(), 405);
    let alternate_host = service
        .client
        .get(service.url("/"))
        .header("Host", "evil.invalid")
        .send()
        .await
        .unwrap();
    assert_eq!(alternate_host.status(), 200);
    let invalid = service
        .post("/api/enroll", json!({"code":"invalid","password":"short"}))
        .await;
    assert_eq!(invalid.status(), 422);
    let absent_owner = service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await;
    assert_eq!(absent_owner.status(), 401);
    service.stop();
}

#[tokio::test]
async fn readiness_uses_each_childs_bound_address_and_preserves_restart_origin() {
    let (mut first, second) = tokio::join!(Service::start(), Service::start());
    assert_ne!(first.base, second.base);
    for service in [&first, &second] {
        let output = std::process::Command::new("ps")
            .args(["-o", "pid=", "--ppid", &std::process::id().to_string()])
            .output()
            .unwrap();
        assert!(output.status.success());
        let directory = service.directory.path().to_string_lossy();
        let arguments = String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .filter_map(|line| line.trim().parse::<u32>().ok())
            .filter_map(|pid| std::fs::read(format!("/proc/{pid}/cmdline")).ok())
            .map(|bytes| {
                bytes
                    .split(|byte| *byte == 0)
                    .filter(|value| !value.is_empty())
                    .map(|value| String::from_utf8(value.to_vec()).unwrap())
                    .collect::<Vec<_>>()
            })
            .find(|args| args.iter().any(|arg| arg == directory.as_ref()))
            .expect("fixture service child must exist");
        let listen = arguments.iter().position(|arg| arg == "--listen").unwrap();
        assert_eq!(
            arguments.get(listen + 1).map(String::as_str),
            Some("127.0.0.1:0")
        );
        let listening = service
            .logs()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .find(|event| event["event"] == "listening")
            .expect("child must report its bound address");
        assert_eq!(
            service.base,
            format!("http://{}", listening["address"].as_str().unwrap())
        );
    }
    let original = first.base.clone();
    first.restart().await;
    assert_eq!(first.base, original);
}

fn assert_no_fixture_children() {
    // Both callers run alone in an isolated test subprocess, after checking shutdown.
    // A nonblocking wait must report ECHILD: None means a live child, and Some
    // proves an exited child was still unreaped. Neither counts as clean teardown.
    let child = rustix::process::wait(rustix::process::WaitOptions::NOHANG);
    assert!(
        matches!(child, Err(rustix::io::Errno::CHILD)),
        "expected no remaining fixture child: {child:?}"
    );
}

#[tokio::test]
async fn collector_spawn_failure_reaps_the_service_child() {
    if std::env::var_os("HIVE_TEST_MISSING_COLLECTOR").is_some() {
        let result = tokio::spawn(Service::start()).await;
        assert!(
            result.is_err(),
            "a missing collector must fail fixture setup"
        );
        assert_no_fixture_children();
        return;
    }

    let path = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink("/usr/bin/kill", path.path().join("kill")).unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "collector_spawn_failure_reaps_the_service_child",
            "--nocapture",
        ])
        .env("HIVE_TEST_MISSING_COLLECTOR", "1")
        .env("PATH", path.path())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "missing collector must retain the setup error and reap Hive: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn startup_probe(
    path: &std::path::Path,
    timeout: std::time::Duration,
) -> Result<std::process::Output, &'static str> {
    use std::io::{Read, Seek};
    let mut stderr = tempfile::tempfile().unwrap();
    let mut child = std::process::Command::new(env!("CARGO_BIN_EXE_hive"))
        .arg("serve")
        .arg("--data-dir")
        .arg(path)
        .arg("--listen")
        .arg("127.0.0.1:0")
        .stdout(std::process::Stdio::null())
        .stderr(stderr.try_clone().unwrap())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            stderr.rewind().unwrap();
            let mut captured = Vec::new();
            stderr.read_to_end(&mut captured).unwrap();
            return Ok(std::process::Output {
                status,
                stdout: Vec::new(),
                stderr: captured,
            });
        }
        if std::time::Instant::now() >= deadline {
            child.kill().unwrap();
            child.wait().unwrap();
            return Err("startup-probe-timeout");
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[test]
fn startup_probe_stops_an_unexpected_server() {
    if let Some(path) = std::env::var_os("HIVE_TEST_STARTUP_PROBE") {
        assert!(
            startup_probe(
                std::path::Path::new(&path),
                std::time::Duration::from_millis(250)
            )
            .is_err()
        );
        assert_no_fixture_children();
        return;
    }
    let directory = tempfile::tempdir().unwrap();
    let mut test = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "startup_probe_stops_an_unexpected_server"])
        .env("HIVE_TEST_STARTUP_PROBE", directory.path())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        if let Some(status) = test.try_wait().unwrap() {
            assert!(status.success());
            return;
        }
        if std::time::Instant::now() >= deadline {
            let output = std::process::Command::new("ps")
                .args(["-o", "pid=", "--ppid", &test.id().to_string()])
                .output()
                .unwrap();
            for pid in String::from_utf8(output.stdout).unwrap().lines() {
                let _ = std::process::Command::new("kill")
                    .args(["-TERM", pid.trim()])
                    .status();
            }
            let _ = test.kill();
            let _ = test.wait();
            panic!("startup probe did not stop the unexpected server within its deadline");
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[tokio::test]
async fn startup_refuses_future_schema_and_an_unwritable_data_location() {
    let mut service = Service::start().await;
    service.stop();
    let file = service.directory.path().join("hive.sqlite3");
    let options = sqlx::sqlite::SqliteConnectOptions::new().filename(file);
    let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
    sqlx::query("INSERT INTO _sqlx_migrations(version,description,success,checksum,execution_time) VALUES(9999,'future',1,x'0000',0)").execute(&pool).await.unwrap();
    pool.close().await;
    let future =
        startup_probe(service.directory.path(), std::time::Duration::from_secs(5)).unwrap();
    assert!(!future.status.success());
    let logs = String::from_utf8(future.stderr).unwrap();
    assert!(logs.contains("ERROR") && logs.contains("9999") && !logs.contains("listening"));
    let failure = tokio::spawn(async move {
        service.restart().await;
    })
    .await
    .unwrap_err()
    .into_panic();
    let reason = failure.downcast_ref::<String>().unwrap();
    assert!(
        reason.contains("9999") && reason.contains("startup"),
        "early exit needs the migration cause"
    );
    let blocked = tempfile::NamedTempFile::new().unwrap();
    let output = startup_probe(blocked.path(), std::time::Duration::from_secs(5)).unwrap();
    assert!(!output.status.success());
    let logs = String::from_utf8(output.stderr).unwrap();
    assert!(logs.contains("ERROR") && !logs.contains("listening"));
}

#[tokio::test]
async fn enrollment_is_atomic_codes_expire_and_identity_survives_restart() {
    let mut service = Service::start().await;
    let expired = service.code(1);
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let response = service
        .post(
            "/api/enroll",
            json!({"code":expired,"password":test_password()}),
        )
        .await;
    assert_eq!(response.status(), 409);
    assert_eq!(
        response.json::<Value>().await.unwrap()["code"],
        "code-expired"
    );
    let code = service.code(600);
    let (a, b) = tokio::join!(
        service.post(
            "/api/enroll",
            json!({"code":code,"password":test_password()})
        ),
        service.post(
            "/api/enroll",
            json!({"code":code,"password":test_password()})
        )
    );
    assert_eq!(
        [a.status().as_u16(), b.status().as_u16()]
            .iter()
            .filter(|&&s| s == 200)
            .count(),
        1
    );
    let replay = service
        .post(
            "/api/enroll",
            json!({"code":code,"password":test_password()}),
        )
        .await;
    assert_eq!(replay.status(), 409);
    assert_eq!(replay.json::<Value>().await.unwrap()["code"], "code-used");
    let bad = service
        .post("/api/sign-in", json!({"password":"incorrect password"}))
        .await;
    assert_eq!(bad.status(), 401);
    let login = service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await;
    assert_eq!(login.status(), 200);
    let cookies = login.headers().get("set-cookie").unwrap().to_str().unwrap();
    assert!(cookies.contains("HttpOnly") && cookies.contains("SameSite=Strict"));
    let owner = login.json::<Value>().await.unwrap()["ownerId"].clone();
    service.restart().await;
    let identity = service
        .client
        .get(service.url("/api/identity"))
        .send()
        .await
        .unwrap();
    assert_eq!(identity.status(), 200);
    assert_eq!(identity.json::<Value>().await.unwrap()["ownerId"], owner);
    assert_eq!(service.post("/api/sign-out", json!({})).await.status(), 200);
    assert_eq!(
        service
            .client
            .get(service.url("/api/identity"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let login = service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await;
    assert_eq!(login.json::<Value>().await.unwrap()["ownerId"], owner);
    service.stop();
    let logs = service.logs();
    for secret in [&code, &expired, test_password()] {
        assert!(!logs.contains(secret), "service logs protect secrets");
    }
    assert!(logs.contains("code-used") && logs.contains("code-expired"));
}

#[tokio::test]
async fn enrollment_rolls_back_the_owner_when_code_consumption_fails() {
    let mut service = Service::start().await;
    let code = service.code(600);
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    sqlx::query("CREATE TRIGGER reject_consumption BEFORE UPDATE ON enrollment_codes BEGIN SELECT RAISE(ABORT, 'acceptance-consumption-failure'); END").execute(&pool).await.unwrap();
    let response = service
        .post(
            "/api/enroll",
            json!({"code":code,"password":test_password()}),
        )
        .await;
    assert_eq!(response.status(), 500);
    assert_eq!(
        response.json::<Value>().await.unwrap()["code"],
        "storage-failed"
    );
    assert_eq!(
        service
            .client
            .get(service.url("/api/session"))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["status"],
        "enrollment-required"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM owners")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM enrollment_codes WHERE used_at IS NOT NULL"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        0
    );
    pool.close().await;
    service.stop();
    let logs = service.logs();
    assert!(logs.contains("ERROR") && logs.contains("storage-failed"));
    assert!(!logs.contains(&code) && !logs.contains(test_password()));
}

async fn mcp_credential(service: &Service) -> String {
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":test_password()}))
            .await
            .status(),
        200
    );
    let operation = uuid::Uuid::new_v4().to_string();
    let response = service
        .client
        .post(service.url("/api/credential"))
        .header("Origin", &service.base)
        .header("x-operation-id", &operation)
        .json(&json!({"operationId":operation}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    response.json::<Value>().await.unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn browser_activity_renews_a_seven_day_session_until_expiry() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    let login = service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await;
    assert_eq!(login.status(), 200);
    assert!(
        login
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("Max-Age=604800")
    );
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let initial: time::OffsetDateTime =
        sqlx::query_scalar("SELECT expiry_date FROM tower_sessions")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(initial > time::OffsetDateTime::now_utc() + time::Duration::days(6));
    let near = time::OffsetDateTime::now_utc() + time::Duration::minutes(1);
    sqlx::query("UPDATE tower_sessions SET expiry_date=?")
        .bind(near)
        .execute(&pool)
        .await
        .unwrap();
    let response = service
        .client
        .get(service.url("/api/identity"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(
        response
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("Max-Age=604800")
    );
    let renewed: time::OffsetDateTime =
        sqlx::query_scalar("SELECT expiry_date FROM tower_sessions")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(renewed > time::OffsetDateTime::now_utc() + time::Duration::days(6));
    sqlx::query("UPDATE tower_sessions SET expiry_date=?")
        .bind(time::OffsetDateTime::now_utc() + time::Duration::milliseconds(300))
        .execute(&pool)
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    assert_eq!(
        service
            .client
            .get(service.url("/api/identity"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    pool.close().await;
    service.stop();
}

#[tokio::test]
async fn renewal_failure_preserves_a_committed_credential_response() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":test_password()}))
            .await
            .status(),
        200
    );
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    sqlx::query("CREATE TRIGGER fail_renewal BEFORE UPDATE ON tower_sessions BEGIN SELECT RAISE(ABORT, 'fixture-renewal-failure'); END")
        .execute(&pool).await.unwrap();
    let operation = uuid::Uuid::new_v4().to_string();
    let response = service
        .client
        .post(service.url("/api/credential"))
        .header("Origin", &service.base)
        .header("x-operation-id", &operation)
        .json(&json!({"operationId":operation}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(response.headers().get("set-cookie").is_none());
    let credential = response.json::<Value>().await.unwrap();
    assert!(
        credential["token"]
            .as_str()
            .is_some_and(|value| value.len() == 43)
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM credentials WHERE revoked_at IS NULL")
            .fetch_one(&pool)
            .await
            .unwrap(),
        1
    );
    pool.close().await;
    service.stop();
    let events: Vec<Value> = service
        .logs()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(events.iter().any(|event| event["operationId"] == operation
        && event["event"] == "session.renewal"
        && event["level"] == "WARN"
        && event["reason"] == "session-renewal-sqlite-1811"));
    assert!(events.iter().any(|event| event["operationId"] == operation
        && event["reason"] == "credential-active"
        && event["committed"] == true));
}

#[tokio::test]
async fn settling_an_unseen_mint_cancels_the_delayed_original() {
    let service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":test_password()}))
            .await
            .status(),
        200
    );
    let operation = uuid::Uuid::new_v4().to_string();
    for _ in 0..2 {
        let settled = service
            .post("/api/credential/settle", json!({"operationId":operation}))
            .await;
        assert_eq!(settled.status(), 200);
        let body = settled.json::<Value>().await.unwrap();
        assert_eq!(body["outcome"], "cancelled");
        assert!(body["credential"].is_null());
        assert!(body.get("token").is_none());
    }
    let delayed = service
        .client
        .post(service.url("/api/credential"))
        .header("Origin", &service.base)
        .header("x-operation-id", &operation)
        .json(&json!({"operationId":operation}))
        .send()
        .await
        .unwrap();
    assert_eq!(delayed.status(), 409);
    assert_eq!(
        delayed.json::<Value>().await.unwrap()["code"],
        "mint-cancelled"
    );
    let active = service
        .client
        .get(service.url("/api/credential"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert!(active["credential"].is_null());
}

#[tokio::test]
async fn pending_mint_and_early_snapshot_reconcile_only_after_settlement() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":test_password()}))
            .await
            .status(),
        200
    );
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let lock = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let operation = uuid::Uuid::new_v4().to_string();
    let client = service.client.clone();
    let base = service.base.clone();
    let mint_operation = operation.clone();
    let mint = tokio::spawn(async move {
        client
            .post(format!("{base}/api/credential"))
            .header("Origin", &base)
            .header("x-operation-id", &mint_operation)
            .json(&json!({"operationId":mint_operation}))
            .send()
            .await
            .unwrap()
    });
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let file = service.log_dir().join("service.jsonl");
            let events = tokio::task::spawn_blocking(move || std::fs::read_to_string(file))
                .await
                .unwrap()
                .unwrap();
            if events.lines().any(|line| {
                serde_json::from_str::<Value>(line)
                    .is_ok_and(|e| e["operationId"] == operation && e["outcome"] == "started")
            }) {
                break;
            }

            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    let snapshot = service
        .client
        .get(service.url("/api/credential"))
        .send()
        .await
        .unwrap();
    assert_eq!(snapshot.status(), 200);
    assert!(snapshot.json::<Value>().await.unwrap()["credential"].is_null());
    let client = service.client.clone();
    let base = service.base.clone();
    let settlement_operation = operation.clone();
    let mut settle = tokio::spawn(async move {
        client
            .post(format!("{base}/api/credential/settle"))
            .header("Origin", &base)
            .header("x-parent-operation-id", &settlement_operation)
            .json(&json!({"operationId":settlement_operation}))
            .send()
            .await
            .unwrap()
    });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(150), &mut settle)
            .await
            .is_err()
    );
    lock.commit().await.unwrap();
    let mint = tokio::time::timeout(std::time::Duration::from_secs(5), mint)
        .await
        .unwrap()
        .unwrap();
    let settled = tokio::time::timeout(std::time::Duration::from_secs(5), settle)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(settled.status(), 200);
    let outcome = settled.json::<Value>().await.unwrap();
    assert!(outcome.get("token").is_none());
    match mint.status().as_u16() {
        200 => {
            assert_eq!(outcome["outcome"], "committed");
            let issued = mint.json::<Value>().await.unwrap();
            assert_eq!(outcome["credential"]["id"], issued["id"]);
            assert_eq!(outcome["credential"]["operationId"], operation);
        }
        409 => {
            assert_eq!(outcome["outcome"], "cancelled");
            assert!(outcome["credential"].is_null());
        }
        status => panic!("unexpected mint status {status}"),
    }
    service.restart().await;
    let retry = service
        .post("/api/credential/settle", json!({"operationId":operation}))
        .await;
    assert_eq!(retry.status(), 200);
    let retry = retry.json::<Value>().await.unwrap();
    assert_eq!(retry["outcome"], outcome["outcome"]);
    assert_eq!(retry["credential"], outcome["credential"]);
    assert!(retry.get("token").is_none());
    pool.close().await;
}

#[tokio::test]
async fn lowercase_bearer_authenticates_a_real_mcp_client() {
    let service = Service::start().await;
    let credential = mcp_credential(&service).await;
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        reqwest::header::AUTHORIZATION,
        format!("bearer {credential}").parse().unwrap(),
    );
    let http = reqwest::Client::builder()
        .default_headers(headers)
        .build()
        .unwrap();
    let transport = StreamableHttpClientTransport::with_client(
        http,
        StreamableHttpClientTransportConfig::with_uri(service.url("/mcp")),
    );
    let client = ClientConfig::default()
        .with_protocol_version(ProtocolVersion::V_2025_11_25)
        .serve(transport)
        .await
        .expect("lowercase scheme must authenticate");
    assert!(
        client
            .call_tool(CallToolRequestParams::new("identity"))
            .await
            .is_ok()
    );
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn identity_rejects_unexpected_arguments_on_a_real_mcp_client() {
    let service = Service::start().await;
    let credential = mcp_credential(&service).await;
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(service.url("/mcp")).auth_header(credential),
    );
    let client = ClientConfig::default()
        .with_protocol_version(ProtocolVersion::V_2025_11_25)
        .serve(transport)
        .await
        .unwrap();
    assert!(
        client
            .call_tool(CallToolRequestParams::new("identity"))
            .await
            .is_ok()
    );
    assert!(
        client
            .call_tool(CallToolRequestParams::new("identity").with_arguments(Default::default()))
            .await
            .is_ok()
    );
    let arguments = json!({"extra":true}).as_object().unwrap().clone();
    assert!(
        client
            .call_tool(CallToolRequestParams::new("identity").with_arguments(arguments))
            .await
            .is_err()
    );
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn real_mcp_client_loses_access_on_the_next_call_after_revocation() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    let owner = service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await
        .json::<Value>()
        .await
        .unwrap()["ownerId"]
        .clone();
    assert_eq!(
        service
            .client
            .post(service.url("/mcp"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let absent_read = uuid::Uuid::new_v4().to_string();
    let absent = service
        .client
        .get(service.url("/api/credential"))
        .header("x-operation-id", &absent_read)
        .send()
        .await
        .unwrap();
    assert_eq!(absent.status(), 200);
    assert!(absent.json::<Value>().await.unwrap()["credential"].is_null());
    let operation = uuid::Uuid::new_v4().to_string();
    let mint = service
        .client
        .post(service.url("/api/credential"))
        .header("Origin", &service.base)
        .header("x-operation-id", &operation)
        .json(&json!({"operationId":operation}))
        .send()
        .await
        .unwrap();
    assert_eq!(mint.status(), 200);
    let body = mint.json::<Value>().await.unwrap();
    let token = body["token"].as_str().unwrap();
    let cookie_less = reqwest::Client::new();
    assert_eq!(
        cookie_less
            .get(service.url("/api/identity"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        cookie_less
            .post(service.url("/mcp"))
            .bearer_auth(token)
            .header("Origin", "http://evil.invalid")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let duplicate = service
        .client
        .post(service.url("/api/credential"))
        .header("Origin", &service.base)
        .header("x-operation-id", &operation)
        .json(&json!({"operationId":operation}))
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate.status(), 409);
    assert_eq!(
        duplicate.json::<Value>().await.unwrap()["code"],
        "credential-exists"
    );

    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(service.url("/mcp")).auth_header(token),
    );
    let info = ClientConfig::default().with_protocol_version(ProtocolVersion::V_2025_11_25);
    let client = info
        .serve(transport)
        .await
        .expect("real SDK initialization must succeed");
    let tools = client.list_all_tools().await.unwrap();
    for name in ["ticket_delegate", "ticket_child"] {
        let handoff = tools.iter().find(|t| t.name == name).unwrap();
        let schema = &handoff.input_schema;
        let required = schema["required"].as_array().unwrap();
        assert_eq!(
            required.contains(&json!("context")),
            name == "ticket_delegate",
            "{name} must describe its own context requirement"
        );
        if name == "ticket_delegate" {
            let context = &schema["properties"]["context"];
            assert_eq!(context["minLength"], 1);
            assert!(context.get("default").is_none());
            assert!(
                context["description"]
                    .as_str()
                    .is_some_and(|d| d.contains("nonblank"))
            );
        }
        let revision = &handoff.input_schema["properties"]["expectedRevision"];
        assert!(
            revision["description"]
                .as_str()
                .is_some_and(|d| d.contains("orgRevision"))
        );
    }
    for (name, terms) in [
        (
            "ticket_question",
            ["targetAgentId", "questionPrompt", "blocking", "sibling"],
        ),
        (
            "ticket_clarify",
            ["brief", "escalation", "author", "ticket_question"],
        ),
    ] {
        let help = tools
            .iter()
            .find(|t| t.name == name)
            .unwrap()
            .description
            .as_deref()
            .unwrap();
        for term in terms {
            assert!(help.contains(term), "{name} missing {term}");
        }
    }
    let submit = tools.iter().find(|t| t.name == "ticket_submit").unwrap();
    let properties = &submit.input_schema["properties"];
    assert_eq!(properties["operationId"]["format"], "uuid");
    assert_eq!(properties["attachmentIds"]["items"]["format"], "uuid");
    let help = submit.description.as_deref().unwrap();
    for field in [
        "requiredFiles",
        "current claim",
        "attachmentIds",
        "attachment-unconfirmed",
        "expectedAttemptId",
        "claimId",
        "evidence",
        r#""kind":"note""#,
        r#""kind":"link""#,
        "ticket_progress",
        "ticket_clarify",
        "escalation",
        "blocking",
    ] {
        assert!(
            help.contains(field),
            "Missing blocked work guidance for {field}"
        );
    }
    let direction = tools.iter().find(|t| t.name == "ticket_direction").unwrap();
    let help = direction.description.as_deref().unwrap();
    for field in ["actionId", "claimId", "decision", "linkedOwnerReply"] {
        assert!(
            help.contains(field),
            "Missing clarification guidance for {field}"
        );
    }
    let edit = tools
        .iter()
        .find(|tool| tool.name == "organization_edit")
        .unwrap();
    assert!(
        edit.description
            .as_deref()
            .unwrap()
            .contains("current and future environment bindings")
    );
    let variants = edit.input_schema["properties"]["change"]["oneOf"]
        .as_array()
        .expect("organization_edit must describe each change");
    for kind in ["team", "sme", "profile"] {
        let schema = variants
            .iter()
            .find(|v| v["properties"]["kind"]["const"] == kind)
            .unwrap();
        assert_eq!(schema["additionalProperties"], false);
        for field in ["kind", "agentId", "role", "responsibilities"] {
            assert!(
                schema["required"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(field))
            );
        }
    }
    let mut names = tools
        .iter()
        .map(|tool| tool.name.as_ref())
        .collect::<Vec<_>>();
    names.sort_unstable();
    assert_eq!(
        names,
        [
            "agent_credential_read",
            "agent_credential_revoke",
            "agent_start_mode_read",
            "agent_start_mode_write",
            "attachment_list",
            "attachment_read",
            "company_setup",
            "directory",
            "identity",
            "operation_settle",
            "operation_status",
            "organization_edit",
            "organization_read",
            "provider_configure",
            "provider_settings",
            "runner_inventory",
            "runner_revoke",
            "runtime_control",
            "runtime_history",
            "ticket_board",
            "ticket_child",
            "ticket_children",
            "ticket_claim",
            "ticket_clarification_answer",
            "ticket_clarification_claim",
            "ticket_clarify",
            "ticket_create",
            "ticket_delegate",
            "ticket_direction",
            "ticket_dispatch",
            "ticket_list",
            "ticket_message_append",
            "ticket_progress",
            "ticket_question",
            "ticket_read",
            "ticket_review_decide",
            "ticket_review_start",
            "ticket_start",
            "ticket_submit",
            "ticket_work",
            "tool_policy_read",
            "tool_policy_write"
        ]
    );
    let result = client
        .call_tool(CallToolRequestParams::new("identity"))
        .await
        .unwrap();
    let content = result.structured_content.unwrap();
    assert_eq!(content["ownerId"], owner);
    assert!(content["company"].is_null());
    let reconciled_read = uuid::Uuid::new_v4().to_string();
    let status = service
        .client
        .get(service.url("/api/credential"))
        .header("x-operation-id", &reconciled_read)
        .header("x-parent-operation-id", &operation)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!status.contains(token));
    assert_eq!(
        service
            .post("/api/credential/revoke", json!({"credentialId":body["id"]}))
            .await
            .status(),
        200
    );
    assert!(
        client
            .call_tool(CallToolRequestParams::new("identity"))
            .await
            .is_err(),
        "same established session must lose access"
    );
    let _ = client.cancel().await;
    assert_eq!(service.post("/api/sign-out", json!({})).await.status(), 200);
    service.stop();
    let logs = service.logs();
    assert!(!logs.contains(token));
    assert!(!logs.contains(&code));
    assert!(!logs.contains(test_password()));
    assert!(logs.contains("credential-revoked"));
    let events: Vec<Value> = logs
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let read_outcome = |id: &str| {
        events
            .iter()
            .find(|event| {
                event["operationId"] == id
                    && event["outcome"] == "completed"
                    && event["event"] != "session.renewal"
            })
            .unwrap()
    };
    assert_eq!(read_outcome(&absent_read)["reason"], "credential-absent");
    assert_eq!(
        read_outcome(&reconciled_read)["reason"],
        "credential-active"
    );
    assert_eq!(
        read_outcome(&reconciled_read)["parentOperationId"],
        operation
    );
    assert!(
        events
            .iter()
            .all(|event| event["level"] != "DEBUG" && event["level"] != "TRACE")
    );
    let rejected = events
        .iter()
        .find(|event| event["event"] == "credential-revoked")
        .unwrap();
    assert_eq!(rejected["level"], "WARN");
    assert_eq!(rejected["status"], 401);
    assert_eq!(
        rejected["sessionPresent"], true,
        "revocation is checked in the existing session"
    );
    assert_eq!(rejected["committed"], false);
    let start = events
        .iter()
        .find(|event| {
            event["operationId"] == rejected["operationId"] && event["outcome"] == "started"
        })
        .unwrap();
    assert_eq!(start["requestId"], rejected["requestId"]);
    assert_eq!(start["instanceId"], rejected["instanceId"]);
    assert_eq!(rejected["schemaVersion"], 17);
    assert_eq!(rejected["uiBuild"].as_str().unwrap().len(), 64);
    assert!(rejected["timestamp"].as_str().unwrap().contains('T'));
    assert!(events.iter().any(|event| event["event"] == "identity"
        && event["ownerId"] == owner
        && event["reason"] == "company-uninitialized"));
}

#[tokio::test]
async fn real_request_logs_rotate_and_report_the_capture_boundary() {
    let mut service = Service::start().await;
    for _ in 0..4500 {
        assert_eq!(
            service
                .client
                .get(service.url("/assets/missing.js"))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }
    service.stop();
    let logs = service.logs();
    let events: Vec<Value> = logs
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(events.iter().any(|event| event["level"] == "WARN"
        && event["routeFamily"] == "/assets"
        && event["status"] == 404
        && event["uiBuild"].as_str().is_some_and(|v| v.len() == 64)));
    let sequences: Vec<u64> = events
        .iter()
        .filter_map(|event| event["sequence"].as_u64())
        .collect();
    assert!(
        sequences.first().unwrap() > &1,
        "bounded logs report dropped early events"
    );
    assert!(
        sequences
            .windows(2)
            .all(|window| window[1] == window[0] + 1)
    );
    let files = std::fs::read_dir(service.log_dir())
        .unwrap()
        .map(|v| v.unwrap().metadata().unwrap().len())
        .collect::<Vec<_>>();
    assert!(files.len() <= 4);
    assert!(files.iter().all(|size| *size <= 1024 * 1024));
    let receipt = std::process::Command::new("python3")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../scripts/collect-logs.py"
        ))
        .arg("--read")
        .arg(service.log_dir())
        .output()
        .unwrap();
    assert!(receipt.status.success());
    let retention: Value = serde_json::from_slice(&receipt.stderr).unwrap();
    assert!(retention["earliestRetainedUtc"].is_string());
    assert!(
        retention["instances"]
            .as_object()
            .unwrap()
            .values()
            .any(|instance| instance["truncated"] == true)
    );
}

#[tokio::test]
#[ignore = "run by scripts/check-release.py against the executable-only container"]
async fn packaged_clients() {
    let fixture = std::env::var("HIVE_PACKAGE_FIXTURE").expect("packaging fixture required");
    let data: Value = serde_json::from_slice(&std::fs::read(fixture).unwrap()).unwrap();
    let base = data["url"].as_str().unwrap();
    let client = reqwest::Client::builder()
        .cookie_store(true)
        .build()
        .unwrap();
    let enroll = client
        .post(format!("{base}/api/enroll"))
        .header("Origin", base)
        .json(&json!({"code":data["code"],"password":data["password"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(enroll.status(), 200);
    let login = client
        .post(format!("{base}/api/sign-in"))
        .header("Origin", base)
        .json(&json!({"password":data["password"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(login.status(), 200);
    let owner = login.json::<Value>().await.unwrap()["ownerId"].clone();
    let operation = uuid::Uuid::new_v4().to_string();
    let mint = client
        .post(format!("{base}/api/credential"))
        .header("Origin", base)
        .header("x-operation-id", &operation)
        .json(&json!({"operationId":operation}))
        .send()
        .await
        .unwrap();
    assert_eq!(mint.status(), 200);
    let credential = mint.json::<Value>().await.unwrap();
    let token = credential["token"].as_str().unwrap().to_owned();
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(format!("{base}/mcp")).auth_header(&token),
    );
    let mcp = ClientConfig::default()
        .with_protocol_version(ProtocolVersion::V_2025_11_25)
        .serve(transport)
        .await
        .unwrap();
    let identity = mcp
        .call_tool(CallToolRequestParams::new("identity"))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(identity["ownerId"], owner);
    assert!(identity["company"].is_null());
    let revoke = client
        .post(format!("{base}/api/credential/revoke"))
        .header("Origin", base)
        .json(&json!({"credentialId":credential["id"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(revoke.status(), 200);
    assert!(
        mcp.call_tool(CallToolRequestParams::new("identity"))
            .await
            .is_err()
    );
    let _ = mcp.cancel().await;
    assert_eq!(
        client
            .post(format!("{base}/api/sign-out"))
            .header("Origin", base)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    std::fs::write(
        data["receipt"].as_str().unwrap(),
        json!({"status":"browser-api-and-real-mcp-passed","ownerId":owner}).to_string(),
    )
    .unwrap();
}

#[tokio::test]
async fn stale_revocation_does_not_revoke_a_replacement_credential() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":test_password()}))
            .await
            .status(),
        200
    );
    async fn mint(service: &Service) -> Value {
        let operation = uuid::Uuid::new_v4().to_string();
        let response = service
            .client
            .post(service.url("/api/credential"))
            .header("Origin", &service.base)
            .header("x-operation-id", &operation)
            .json(&json!({"operationId":operation}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        response.json().await.unwrap()
    }
    let first = mint(&service).await;
    assert_eq!(
        service
            .post(
                "/api/credential/revoke",
                json!({"credentialId":first["id"]})
            )
            .await
            .status(),
        200
    );
    let replacement = mint(&service).await;
    let stale = service
        .post(
            "/api/credential/revoke",
            json!({"credentialId":first["id"]}),
        )
        .await;
    assert_eq!(
        stale.status(),
        409,
        "stale tab cannot revoke the replacement"
    );
    assert_eq!(
        stale.json::<Value>().await.unwrap()["code"],
        "credential-changed"
    );
    let current: Value = service
        .client
        .get(service.url("/api/credential"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(current["credential"]["id"], replacement["id"]);
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(service.url("/mcp"))
            .auth_header(replacement["token"].as_str().unwrap()),
    );
    let client = ClientConfig::default().serve(transport).await.unwrap();
    assert!(
        client
            .call_tool(CallToolRequestParams::new("identity"))
            .await
            .is_ok()
    );
    let _ = client.cancel().await;
    service.stop();
}

#[tokio::test]
async fn sign_in_persists_once_and_reports_a_failed_session_insert() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    sqlx::query("CREATE TRIGGER reject_duplicate_session_save BEFORE UPDATE ON tower_sessions BEGIN SELECT RAISE(ABORT, 'duplicate-session-save'); END").execute(&pool).await.unwrap();
    let login = service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await;
    assert_eq!(
        login.status(),
        200,
        "one successful session write must issue its cookie"
    );
    assert!(login.headers().contains_key("set-cookie"));
    assert_eq!(
        service
            .client
            .get(service.url("/api/identity"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    sqlx::query("DROP TRIGGER reject_duplicate_session_save")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("CREATE TRIGGER reject_session_insert BEFORE INSERT ON tower_sessions BEGIN SELECT RAISE(ABORT, 'acceptance-session-failure'); END").execute(&pool).await.unwrap();
    let failed = service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await;
    assert_eq!(failed.status(), 500);
    assert!(!failed.headers().contains_key("set-cookie"));
    let operation = failed.headers()["x-operation-id"]
        .to_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM tower_sessions")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    sqlx::query("DROP TABLE tower_sessions")
        .execute(&pool)
        .await
        .unwrap();
    let missing = reqwest::Client::new()
        .post(service.url("/api/sign-in"))
        .header("Origin", &service.base)
        .json(&json!({"password":test_password()}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 500);
    assert!(!missing.headers().contains_key("set-cookie"));
    let missing_operation = missing.headers()["x-operation-id"]
        .to_str()
        .unwrap()
        .to_owned();
    pool.close().await;
    service.stop();
    let events: Vec<Value> = service
        .logs()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let failed = events
        .iter()
        .find(|event| event["operationId"] == operation && event["outcome"] == "failed")
        .unwrap();
    assert_eq!(failed["event"], "session-store-failed");
    assert_eq!(failed["committed"], false);
    assert_eq!(failed["reason"], "session-create-sqlite-1811");
    let missing = events
        .iter()
        .find(|event| event["operationId"] == missing_operation && event["outcome"] == "failed")
        .unwrap();
    assert_eq!(missing["event"], "session-store-failed");
    assert_eq!(missing["committed"], false);
    assert_eq!(missing["reason"], "session-delete-sqlite-1");
    let logs = service.logs();
    for secret in [test_password(), code.as_str(), "acceptance-session-failure"] {
        assert!(
            !logs.contains(secret),
            "session diagnostics exclude raw values"
        );
    }
}

#[tokio::test]
async fn shutdown_closes_an_open_legacy_mcp_stream() {
    let mut service = Service::start().await;
    let code = service.code(600);
    service
        .post(
            "/api/enroll",
            json!({"code":code,"password":test_password()}),
        )
        .await;
    service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await;
    let operation = uuid::Uuid::new_v4().to_string();
    let mint: Value = service
        .client
        .post(service.url("/api/credential"))
        .header("Origin", &service.base)
        .header("x-operation-id", &operation)
        .json(&json!({"operationId":operation}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let client = reqwest::Client::new();
    let initialize = client.post(service.url("/mcp")).bearer_auth(mint["token"].as_str().unwrap()).header("Accept", "application/json, text/event-stream").json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"shutdown-acceptance","version":"1"}}})).send().await.unwrap();
    assert_eq!(initialize.status(), 200);
    let session = initialize.headers()["mcp-session-id"]
        .to_str()
        .unwrap()
        .to_owned();
    let initialized = client
        .post(service.url("/mcp"))
        .bearer_auth(mint["token"].as_str().unwrap())
        .header("Accept", "application/json, text/event-stream")
        .header("mcp-session-id", &session)
        .header("mcp-protocol-version", "2025-03-26")
        .json(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
        .send()
        .await
        .unwrap();
    assert!(initialized.status().is_success());
    let stream = client
        .get(service.url("/mcp"))
        .bearer_auth(mint["token"].as_str().unwrap())
        .header("Accept", "text/event-stream")
        .header("mcp-session-id", &session)
        .header("mcp-protocol-version", "2025-03-26")
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status(), 200);
    assert_eq!(
        stream.headers()["content-type"]
            .to_str()
            .unwrap()
            .split(';')
            .next(),
        Some("text/event-stream")
    );
    let read = stream.bytes();
    tokio::pin!(read);
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(200), &mut read)
            .await
            .is_err()
    );
    service.stop();
    tokio::time::timeout(std::time::Duration::from_secs(5), &mut read)
        .await
        .expect("stream read must finish after shutdown")
        .expect("stream must end cleanly");
    assert!(service.logs().contains("\"event\":\"shutdown\""));
}

#[tokio::test]
async fn collector_completeness_accepts_out_of_order_real_events() {
    let mut service = Service::start().await;
    service.stop();
    let events: Vec<Value> = service
        .logs()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .filter(|event: &Value| event["sequence"].is_u64())
        .take(3)
        .collect();
    assert_eq!(events.len(), 3);
    let reordered = [&events[1], &events[0], &events[2]];
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(
        directory.path().join("service.jsonl"),
        reordered
            .iter()
            .map(|event| format!("{event}\n"))
            .collect::<String>(),
    )
    .unwrap();
    let output = std::process::Command::new("python3")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../scripts/collect-logs.py"
        ))
        .arg("--read")
        .arg(directory.path())
        .output()
        .unwrap();
    assert!(output.status.success());
    let report: Value = serde_json::from_slice(&output.stderr).unwrap();
    assert_eq!(
        report["earliestRetainedUtc"].as_str(),
        events
            .iter()
            .filter_map(|event| event["timestamp"].as_str())
            .min()
    );
    let instance = report["instances"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap();
    assert_eq!(instance["firstSequence"], 1);
    assert_eq!(instance["gaps"], json!([]));
    assert_eq!(instance["truncated"], false);
    let actual: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        actual,
        reordered.iter().map(|v| (*v).clone()).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn collector_rejects_a_failed_rotation_without_accepting_lost_events() {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    use std::process::{Command, Stdio};
    let mut service = Service::start().await;
    service.stop();
    let capture = service.logs();
    let line = format!("{}\n", capture.lines().next().unwrap());
    let directory = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap();
    let active = directory.path().join("service.jsonl");
    let initial = line.repeat(((1024 * 1024 - 1) / line.len()).saturating_sub(2));
    for (path, content) in [
        (active.clone(), initial.as_bytes()),
        (directory.path().join("service.jsonl.2"), line.as_bytes()),
    ] {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
            .unwrap()
            .write_all(content)
            .unwrap();
    }
    let mut collector = Command::new("python3")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../scripts/collect-logs.py"
        ))
        .arg(directory.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = collector.stdin.take().unwrap();
    input.write_all(line.as_bytes()).unwrap();
    // Introduce the obstruction only after the private destination passed startup
    // validation, so the test still exercises rotation rather than preflight.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while std::fs::metadata(&active).unwrap().len() <= initial.len() as u64 {
        if std::time::Instant::now() >= deadline {
            drop(input);
            let _ = collector.kill();
            let output = collector.wait_with_output().unwrap();
            panic!(
                "collector did not accept the initial event: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    std::fs::create_dir(directory.path().join("service.jsonl.3")).unwrap();
    if let Err(error) = input.write_all(line.repeat(16).as_bytes()) {
        assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe);
    }
    drop(input);
    let result = collector.wait_with_output().unwrap();
    assert!(
        !result.status.success(),
        "failed capture must never be accepted"
    );
    assert!(
        String::from_utf8(result.stderr)
            .unwrap()
            .contains("IsADirectoryError")
    );
}

#[tokio::test]
async fn session_activity_is_scoped_to_one_authenticated_browser() {
    let mut service = Service::start().await;
    let _credential = mcp_credential(&service).await;
    let other = reqwest::Client::builder()
        .cookie_store(true)
        .build()
        .unwrap();
    assert_eq!(
        other
            .post(service.url("/api/sign-in"))
            .header("Origin", &service.base)
            .json(&json!({"password":test_password()}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let near = time::OffsetDateTime::now_utc() + time::Duration::minutes(2);
    assert_eq!(
        sqlx::query("UPDATE tower_sessions SET expiry_date=?")
            .bind(near)
            .execute(&pool)
            .await
            .unwrap()
            .rows_affected(),
        2
    );
    for request in [
        service.client.get(service.url("/")),
        service.client.get(service.url("/assets/missing.js")),
        service.client.get(service.url("/mcp")),
        reqwest::Client::new().get(service.url("/api/session")),
        service.client.post(service.url("/api/company")),
        service
            .client
            .post(service.url("/api/company"))
            .header("Origin", &service.base)
            .json(&json!({})),
    ] {
        let response = request.send().await.unwrap();
        assert!(!response.headers().contains_key("set-cookie"));
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM tower_sessions WHERE expiry_date=?")
                .bind(near)
                .fetch_one(&pool)
                .await
                .unwrap(),
            2
        );
    }
    let saved=service.post("/api/company",json!({"operationId":uuid::Uuid::new_v4(),"companyName":"Northstar Studio","rootManagerName":"Rowan"})).await;
    assert_eq!(saved.status(), 200);
    assert!(
        saved.headers()["set-cookie"]
            .to_str()
            .unwrap()
            .contains("Max-Age=604800")
    );
    let deadlines = sqlx::query_scalar::<_, time::OffsetDateTime>(
        "SELECT expiry_date FROM tower_sessions ORDER BY expiry_date",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(deadlines[0], near);
    assert!(deadlines[1] > near + time::Duration::days(6));
    assert_eq!(service.post("/api/sign-out", json!({})).await.status(), 200);
    let remaining =
        sqlx::query_scalar::<_, time::OffsetDateTime>("SELECT expiry_date FROM tower_sessions")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(remaining, vec![near]);
    assert_eq!(
        other
            .get(service.url("/api/identity"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        service
            .client
            .get(service.url("/api/identity"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    pool.close().await;
    service.stop();
}

#[tokio::test]
async fn schema_one_upgrades_with_the_existing_owner_session_and_mcp_credential() {
    let mut service = Service::start().await;
    let token = mcp_credential(&service).await;
    let identity = service
        .client
        .get(service.url("/api/identity"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    service.stop();
    let old = tempfile::tempdir().unwrap();
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(old.path().join("hive.sqlite3"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::migrate!().run_to(1, &pool).await.unwrap();
    tower_sessions_sqlx_store::SqliteStore::new(pool.clone())
        .migrate()
        .await
        .unwrap();
    sqlx::query("ATTACH DATABASE ? AS source")
        .bind(
            service
                .directory
                .path()
                .join("hive.sqlite3")
                .to_str()
                .unwrap(),
        )
        .execute(&pool)
        .await
        .unwrap();
    for statement in [
        "INSERT INTO owners SELECT * FROM source.owners",
        "INSERT INTO credentials SELECT * FROM source.credentials",
        "INSERT INTO tower_sessions SELECT * FROM source.tower_sessions",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    pool.close().await;
    let _source = std::mem::replace(&mut service.directory, old);
    service.restart().await;
    assert_eq!(
        service
            .client
            .get(service.url("/api/identity"))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        identity
    );
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(service.url("/mcp")).auth_header(token),
    );
    let mcp = ClientConfig::default()
        .with_protocol_version(ProtocolVersion::V_2025_11_25)
        .serve(transport)
        .await
        .unwrap();
    let current = mcp
        .call_tool(CallToolRequestParams::new("identity"))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(current["ownerId"], identity["ownerId"]);
    mcp.cancel().await.unwrap();
    service.stop();
}

#[tokio::test]
async fn published_address_serves_portal_and_rejects_foreign_writes() {
    let service = Service::start().await;
    let host = "192.168.1.253:4183";
    for path in ["/", "/api/session"] {
        let response = service
            .client
            .get(service.url(path))
            .header("Host", host)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{path} on the published IP");
    }
    mcp_credential(&service).await;
    let sign_in = || {
        service
            .client
            .post(service.url("/api/sign-in"))
            .header("Host", host)
            .json(&json!({"password":test_password()}))
    };
    assert_eq!(
        sign_in()
            .header("Origin", format!("http://{host}"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    for origin in [
        "http://foreign.example:4183",
        "https://192.168.1.253:4183",
        "http://192.168.1.253:8183",
        "null",
    ] {
        assert_eq!(
            sign_in()
                .header("Origin", origin)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    assert_eq!(
        sign_in()
            .bearer_auth("invalid")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        sign_in()
            .header("Origin", format!("http://{host}"))
            .header("Origin", "http://foreign.example")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
}

#[tokio::test]
async fn bearer_clients_use_the_published_port_without_a_browser_origin() {
    let mut service = Service::start().await;
    let token = mcp_credential(&service).await;
    let setup = service.post("/api/company",json!({"companyName":"Northstar Studio","rootManagerName":"Rowan","operationId":uuid::Uuid::new_v4()})).await;
    assert_eq!(setup.status(), 200);
    let client = reqwest::Client::new();
    let operation = uuid::Uuid::new_v4();
    let create = || {
        client
            .post(service.url("/api/tickets"))
            .header("Host", "hive.test:8183")
            .bearer_auth(&token)
            .header("x-operation-id", operation.to_string())
            .json(&json!({"operationId":operation, "body":"Published request"}))
    };
    assert_eq!(
        create()
            .header("Cookie", "hive.sid=invalid")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        create()
            .header("Origin", "http://elsewhere.test:8183")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(create().send().await.unwrap().status(), 200);
    for path in ["/mcp", "/runner/", "/v1/messages"] {
        let response = client
            .post(service.url(path))
            .header("Host", "hive.test:8183")
            .header(
                "Origin",
                if path == "/mcp" {
                    "http://other.test"
                } else {
                    "http://hive.test:8183"
                },
            )
            .header(
                "X-Forwarded-Host",
                service.base.trim_start_matches("http://"),
            )
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403, "{path}");
    }
    // The loopback OAuth issuer port must not restrict independent bearer MCP clients.
    service
        .restart_with(&std::collections::HashMap::from([(
            "HIVE_COMPOSE_PORT".into(),
            "1".into(),
        )]))
        .await;
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(service.url("/mcp")).auth_header(token),
    );
    let mcp = ().serve(transport).await.unwrap();
    let result = mcp
        .call_tool(CallToolRequestParams::new("identity"))
        .await
        .unwrap();
    assert_ne!(result.is_error, Some(true));
    mcp.cancel().await.unwrap();
}
