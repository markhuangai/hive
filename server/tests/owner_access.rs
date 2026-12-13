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
    let wrong_host = service
        .client
        .get(service.url("/"))
        .header("Host", "evil.invalid")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_host.status(), 403);
    let invalid = service
        .post("/api/enroll", json!({"code":"invalid","password":"short"}))
        .await;
    assert_eq!(invalid.status(), 422);
    let absent_owner = service
        .post("/api/sign-in", json!({"password":PASSWORD}))
        .await;
    assert_eq!(absent_owner.status(), 401);
    service.stop();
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
    let future = std::process::Command::new(env!("CARGO_BIN_EXE_hive"))
        .arg("serve")
        .arg("--data-dir")
        .arg(service.directory.path())
        .output()
        .unwrap();
    assert!(!future.status.success());
    let logs = String::from_utf8(future.stderr).unwrap();
    assert!(logs.contains("ERROR") && logs.contains("9999") && !logs.contains("listening"));
    let blocked = tempfile::NamedTempFile::new().unwrap();
    let output = std::process::Command::new(env!("CARGO_BIN_EXE_hive"))
        .arg("serve")
        .arg("--data-dir")
        .arg(blocked.path())
        .output()
        .unwrap();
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
        .post("/api/enroll", json!({"code":expired,"password":PASSWORD}))
        .await;
    assert_eq!(response.status(), 409);
    assert_eq!(
        response.json::<Value>().await.unwrap()["code"],
        "code-expired"
    );
    let code = service.code(600);
    let (a, b) = tokio::join!(
        service.post("/api/enroll", json!({"code":code,"password":PASSWORD})),
        service.post("/api/enroll", json!({"code":code,"password":PASSWORD}))
    );
    assert_eq!(
        [a.status().as_u16(), b.status().as_u16()]
            .iter()
            .filter(|&&s| s == 200)
            .count(),
        1
    );
    let replay = service
        .post("/api/enroll", json!({"code":code,"password":PASSWORD}))
        .await;
    assert_eq!(replay.status(), 409);
    assert_eq!(replay.json::<Value>().await.unwrap()["code"], "code-used");
    let bad = service
        .post("/api/sign-in", json!({"password":"incorrect password"}))
        .await;
    assert_eq!(bad.status(), 401);
    let login = service
        .post("/api/sign-in", json!({"password":PASSWORD}))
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
        .post("/api/sign-in", json!({"password":PASSWORD}))
        .await;
    assert_eq!(login.json::<Value>().await.unwrap()["ownerId"], owner);
    service.stop();
    let logs = service.logs();
    for secret in [&code, &expired, PASSWORD] {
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
        .post("/api/enroll", json!({"code":code,"password":PASSWORD}))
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
    assert!(!logs.contains(&code) && !logs.contains(PASSWORD));
}

#[tokio::test]
async fn real_mcp_client_loses_access_on_the_next_call_after_revocation() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post("/api/enroll", json!({"code":code,"password":PASSWORD}))
            .await
            .status(),
        200
    );
    let owner = service
        .post("/api/sign-in", json!({"password":PASSWORD}))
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
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "identity");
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
    assert!(!logs.contains(PASSWORD));
    assert!(logs.contains("credential-revoked"));
    let events: Vec<Value> = logs
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let read_outcome = |id: &str| {
        events
            .iter()
            .find(|event| event["operationId"] == id && event["outcome"] == "completed")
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
    assert_eq!(rejected["schemaVersion"], 1);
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
    let files = std::fs::read_dir(service.directory.path().join("logs"))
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
        .arg(service.directory.path().join("logs"))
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
            .post("/api/enroll", json!({"code":code,"password":PASSWORD}))
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":PASSWORD}))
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
            .post("/api/enroll", json!({"code":code,"password":PASSWORD}))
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
        .post("/api/sign-in", json!({"password":PASSWORD}))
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
        .post("/api/sign-in", json!({"password":PASSWORD}))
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
        .json(&json!({"password":PASSWORD}))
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
    for secret in [PASSWORD, code.as_str(), "acceptance-session-failure"] {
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
        .post("/api/enroll", json!({"code":code,"password":PASSWORD}))
        .await;
    service
        .post("/api/sign-in", json!({"password":PASSWORD}))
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
    service.stop();
    drop(stream);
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
    use std::process::{Command, Stdio};
    let mut service = Service::start().await;
    service.stop();
    let capture = service.logs();
    let line = format!("{}\n", capture.lines().next().unwrap());
    let directory = tempfile::tempdir().unwrap();
    std::fs::write(
        directory.path().join("service.jsonl"),
        line.repeat((1024 * 1024 - 1) / line.len()),
    )
    .unwrap();
    std::fs::write(directory.path().join("service.jsonl.2"), &line).unwrap();
    std::fs::create_dir(directory.path().join("service.jsonl.3")).unwrap();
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
    collector
        .stdin
        .take()
        .unwrap()
        .write_all(line.as_bytes())
        .unwrap();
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
