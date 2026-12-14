mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::json;
use workflow::Company;
#[tokio::test]
async fn unconfigured_runtime_preserves_manual_claims_across_restart() {
    let mut c = Company::new().await;
    c.create().await;
    let response = c
        .service
        .client
        .get(c.service.url("/api/runtime"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let state: serde_json::Value = response.json().await.unwrap();
    assert_eq!(state["attempts"], json!([]));
    assert_eq!(state["runnerAvailable"], false);
    let claim = c.claim("Rowan", "NS-1").await;
    c.service.restart().await;
    assert_eq!(
        c.work("Rowan").await["now"][0]["attemptId"],
        claim["executionAttemptId"]
    );
}

#[test]
fn native_sdk_uses_the_instrumented_hive_binary() {
    let output = std::process::Command::new("node")
        .current_dir("../runners/claude")
        .env("HIVE_TEST_BINARY", env!("CARGO_BIN_EXE_hive"))
        .args([
            "--test",
            "--test-name-pattern",
            "native SDK assignment",
            "test/runner.test.ts",
        ])
        .output()
        .unwrap();
    let report = String::from_utf8_lossy(&output.stdout);
    for line in report.lines().filter(|l| {
        l.contains("native SDK assignment")
            || l.starts_with("  Error:")
            || l.starts_with("  AssertionError")
    }) {
        eprintln!(
            "{}",
            line.split(" (")
                .next()
                .unwrap_or_default()
                .chars()
                .take(132)
                .collect::<String>()
        );
    }
    assert!(
        report.contains("native SDK assignment") && output.status.success(),
        "Native SDK integration failed. Run the focused runner test with HIVE_TEST_BINARY pointing at the current Hive binary."
    );
}

#[tokio::test]
async fn schema_five_upgrade_preserves_active_identity_claim_and_receipt() {
    use uuid::Uuid;
    let mut c = Company::new().await;
    c.create().await;
    let input = json!({"operationId":Uuid::new_v4(),"ticketKey":"NS-1"});
    let saved = c.call("Rowan", "/claim", input.clone(), 200).await;
    c.service.stop();
    let destination = tempfile::tempdir().unwrap();
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(destination.path().join("hive.sqlite3"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::migrate!().run_to(5, &pool).await.unwrap();
    tower_sessions_sqlx_store::SqliteStore::new(pool.clone())
        .migrate()
        .await
        .unwrap();
    sqlx::query("ATTACH DATABASE ? AS original")
        .bind(
            c.service
                .directory
                .path()
                .join("hive.sqlite3")
                .to_str()
                .unwrap(),
        )
        .execute(&pool)
        .await
        .unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::raw_sql(
        "
    INSERT INTO owners SELECT * FROM original.owners;
    INSERT INTO tower_sessions SELECT * FROM original.tower_sessions;
    INSERT INTO companies SELECT * FROM original.companies;
    INSERT INTO agents SELECT * FROM original.agents;
    INSERT INTO boards SELECT * FROM original.boards;
    INSERT INTO prefixes SELECT * FROM original.prefixes;
    INSERT INTO agent_credentials SELECT * FROM original.agent_credentials;
    INSERT INTO ticket_counters SELECT * FROM original.ticket_counters;
    INSERT INTO tickets SELECT * FROM original.tickets;
    INSERT INTO ticket_messages SELECT * FROM original.ticket_messages;
    INSERT INTO ticket_activity SELECT * FROM original.ticket_activity;
    INSERT INTO ticket_actions SELECT * FROM original.ticket_actions;
    INSERT INTO ticket_receipts SELECT * FROM original.ticket_receipts;
 ",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    pool.close().await;
    c.service.directory = destination;
    c.service.restart().await;
    assert_eq!(
        c.call("Rowan", "/claim", input, 200).await["executionAttemptId"],
        saved["executionAttemptId"]
    );
    assert_eq!(
        c.work("Rowan").await["now"][0]["attemptId"],
        saved["executionAttemptId"]
    );
    let catalog = c
        .service
        .client
        .get(c.service.url("/api/providers"))
        .send()
        .await
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    assert_eq!(catalog["bindings"], json!([]));
}

#[path = "support/provider.rs"]
mod provider;

#[tokio::test]
async fn manual_claim_races_enabled_scheduler_for_one_slot() {
    use provider::{Runner, edit, state};
    use serde_json::Value;
    use tokio::time::{Duration, sleep, timeout};
    use uuid::Uuid;
    let mut runner = Runner::start();
    let ready = runner.read();
    let dir = std::path::Path::new(ready["env"]["HIVE_SOCKET_DIR"].as_str().unwrap());
    std::fs::write(dir.join("script.json"), r#"[{"stall":true}]"#).unwrap();
    let sends = || {
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count()
    };
    let mut c = Company::new().await;
    c.service
        .restart_with(&serde_json::from_value(ready["env"].clone()).unwrap())
        .await;
    let initial = state(&c).await;
    assert_eq!(initial["runnerAvailable"], true);
    let key = Uuid::new_v4();
    let connection = Uuid::new_v4();
    let rowan = &c.ids["Rowan"];
    for change in [
        runner.envelope(&initial, key, None, 1),
        json!({"kind":"connection","id":connection,"provider":"claude","name":"Gateway","baseUrl":ready["url"],"enabled":true,"sharedKeyId":key}),
        json!({"kind":"approve","id":key,"connectionId":connection,"destinationRevision":2}),
        json!({"kind":"grant","id":key,"agentId":rowan,"grant":true}),
        json!({"kind":"binding","agentId":rowan,"connectionId":connection,"keyId":key,"model":"model-a","maxTurns":2,"seconds":30,"budget":0.1,"enabled":true}),
    ] {
        edit(&c, change, 200).await;
    }
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(c.service.directory.path().join("hive.sqlite3")),
        )
        .await
        .unwrap();
    c.create().await;
    // Queue both writers across two scheduler ticks before allowing either to commit.
    let lock = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let (manual, ()) = tokio::join!(
        c.send("Rowan", "/claim", json!({"ticketKey":"NS-1"})),
        async {
            sleep(Duration::from_millis(900)).await;
            lock.commit().await.unwrap();
        }
    );
    let automated = match manual.status().as_u16() {
        200 => false,
        409 => true,
        status => panic!("unexpected claim status {status}"),
    };
    if automated {
        timeout(Duration::from_secs(20), async {
            while sends() == 0 {
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
    }
    sleep(Duration::from_millis(900)).await;
    let work = c.work("Rowan").await;
    assert_eq!(work["active"], 1);
    assert_eq!(work["now"].as_array().unwrap().len(), 1);
    let claims: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM ticket_activity WHERE detail->>'$.kind'='ticket-claimed'",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(claims.len(), 1);
    assert_eq!(work["now"][0]["attemptId"], claims[0]);
    let history = c
        .service
        .client
        .get(c.service.url("/api/runtime"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        history["attempts"].as_array().unwrap().len(),
        usize::from(automated)
    );
    assert_eq!(sends(), usize::from(automated));
    let body = manual.json::<Value>().await.unwrap();
    if automated {
        assert_eq!(body["code"], "ticket-already-claimed");
        let attempt = &history["attempts"][0];
        assert_eq!(attempt["ticketKey"], "NS-1");
        assert!(attempt["tool"].is_null());
        assert_eq!(c.service.post("/api/runtime",json!({"operationId":Uuid::new_v4(),"attemptId":attempt["id"],"action":"cancel"})).await.status(),200);
    } else {
        assert_eq!(body["executionAttemptId"], claims[0]);
    }
}
