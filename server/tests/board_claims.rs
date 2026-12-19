mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use uuid::Uuid;
use workflow::Company;

#[tokio::test]
async fn ordered_claims_and_drain() {
    let mut c = Company::new().await;
    let directory = c.mcp("Maya", "directory", json!({})).await;
    assert_eq!(directory["orgRevision"], c.revision);
    let reports: Vec<_> = directory["colleagues"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|a| a["managerId"] == c.ids["Maya"])
        .collect();
    assert_eq!(reports.len(), 3);
    assert!(reports.iter().all(|a| a["responsibilities"] == "Forecasts"));
    let first = c.assign("Ben").await;
    c.assign("Bea").await;
    c.assign("Ben").await;
    c.assign("Ben").await;
    let (a, b) = tokio::join!(
        c.call("Ben", "/claim", json!({}), 200),
        c.mcp("Ben", "ticket_claim", json!({"operationId":Uuid::new_v4()}))
    );
    let mut keys = [
        a["ticket"]["key"].as_str().unwrap(),
        b["ticket"]["key"].as_str().unwrap(),
    ];
    keys.sort();
    assert_eq!(keys, ["NS-1", "NS-3"]);
    assert_ne!(
        a["ticket"]["state"]["executionAttemptId"],
        b["ticket"]["state"]["executionAttemptId"]
    );
    c.claim("Bea", "NS-2").await;
    c.edit_ben("Maya", 1).await;
    c.service.restart().await;
    let work = c.work("Ben").await;
    assert_eq!(work["draining"], true);
    assert_eq!(work["active"], 2);
    assert_eq!(work["next"]["key"], "NS-4");
    c.call("Ben", "/claim", json!({}), 409).await;
    c.edit_ben("Maya", 4).await;
    let race = || c.send("Ben", "/claim", json!({"ticketKey":"NS-4"}));
    let (a, b) = tokio::join!(race(), race());
    let (winner, loser) = if a.status() == 200 { (a, b) } else { (b, a) };
    assert_eq!(winner.status(), 200);
    assert_eq!(loser.status(), 409);
    let attempt = winner.json::<Value>().await.unwrap()["executionAttemptId"].clone();
    assert_eq!(
        loser.json::<Value>().await.unwrap()["code"],
        "ticket-already-claimed"
    );
    c.call("Ben", "/claim", json!({"ticketKey":first}), 409)
        .await;
    assert_eq!(
        c.get("Owner", "NS-1").await["ticket"]["requester"]["kind"],
        "owner"
    );
    c.service.stop();
    let events: Vec<Value> = c
        .service
        .logs()
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|e| e["event"] == "ticket.claim" && e["executionAttemptId"] == attempt)
        .collect();
    assert!(
        events
            .iter()
            .any(|e| e["outcome"] == "committed" && e["level"] == "INFO" && e["activeCount"] == 3)
    );
    assert!(
        events
            .iter()
            .any(|e| e["reason"] == "ticket-already-claimed" && e["level"] == "WARN")
    );
}
#[tokio::test]
async fn peer_and_direct_children_have_independent_identity() {
    let mut c = Company::new().await;
    c.create().await;
    let root = c.claim("Rowan", "NS-1").await;
    let mut brief = c.brief(&root, "Avery");
    brief["title"] = json!(" ");
    c.call("Rowan", "/NS-1/delegate", brief, 422).await;
    let brief = c.brief(&root, "Avery");
    c.act("Rowan", "NS-1", "delegate", brief.clone()).await;
    c.call("Rowan", "/NS-1/delegate", brief, 409).await;
    let parent = c.claim("Avery", "NS-1").await;
    let mut input = c.brief(&parent, "Maya");
    input["operationId"] = json!(Uuid::new_v4());
    let lost = c.send("Avery", "/NS-1/child", input.clone()).await;
    assert_eq!(lost.status(), 200);
    drop(lost);
    let saved = c.act("Avery", "NS-1", "child", input.clone()).await;
    assert_eq!(saved["outcome"], "replayed");
    assert_eq!(saved["ticket"]["key"], "FIN-1");
    assert_eq!(saved["ticket"]["assigneeAgentId"], c.ids["Maya"]);
    c.handoff("Maya", "FIN-1", "Ben").await;
    c.service.restart().await;
    let recovered = c.act("Avery", "NS-1", "child", input.clone()).await;
    assert_eq!(recovered["ticket"]["assigneeAgentId"], c.ids["Ben"]);
    assert_eq!(recovered["parent"]["key"], "NS-1");
    assert_eq!(recovered["ticket"]["requester"]["agentId"], c.ids["Avery"]);
    input["operationId"] = json!(Uuid::new_v4());
    let second = c.act("Avery", "NS-1", "child", input).await;
    assert_eq!(second["ticket"]["key"], "FIN-2");
    let local = c
        .act("Avery", "NS-1", "child", c.brief(&parent, "Ada"))
        .await;
    assert_eq!(local["ticket"]["key"], "SAL-1");
    let detail = c.get("Owner", "NS-1").await;
    assert_eq!(detail["children"].as_array().unwrap().len(), 3);
    assert_eq!(detail["ticket"]["state"]["status"], "in-progress");
    c.call("Bea", "/NS-1", Value::Null, 403).await;
}

#[tokio::test]
async fn populated_v4_preserves_claim_and_both_receipts() {
    let mut c = Company::new().await;
    let create = json!({"operationId":Uuid::new_v4(),"body":"Quote request"});
    let claim = json!({"operationId":Uuid::new_v4()});
    c.call("Owner", "", create.clone(), 200).await;
    let saved = c.call("Rowan", "/claim", claim.clone(), 200).await;
    c.service.stop();
    let directory = tempfile::tempdir().unwrap();
    let db = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(directory.path().join("hive.sqlite3"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::migrate!().run_to(4, &db).await.unwrap();
    tower_sessions_sqlx_store::SqliteStore::new(db.clone())
        .migrate()
        .await
        .unwrap();
    sqlx::query("ATTACH DATABASE ? AS source")
        .bind(
            c.service
                .directory
                .path()
                .join("hive.sqlite3")
                .to_str()
                .unwrap(),
        )
        .execute(&db)
        .await
        .unwrap();
    let mut tx = db.begin().await.unwrap();
    for sql in [
        "INSERT INTO owners SELECT * FROM source.owners",
        "INSERT INTO tower_sessions SELECT * FROM source.tower_sessions",
        "INSERT INTO companies SELECT * FROM source.companies",
        "INSERT INTO agents SELECT * FROM source.agents",
        "INSERT INTO boards SELECT * FROM source.boards",
        "INSERT INTO prefixes SELECT * FROM source.prefixes",
        "INSERT INTO agent_credentials SELECT * FROM source.agent_credentials",
        "INSERT INTO ticket_counters SELECT * FROM source.ticket_counters",
        "INSERT INTO tickets SELECT t.id,t.ticket_key,t.number,t.company_id,t.board_id,
             t.requester_id,t.assignee_id,t.ready_ms,h.id,a.id,a.operation_id,a.at_ms FROM
             source.tickets t JOIN source.ticket_activity h ON h.ticket_id=t.id AND
             h.position=1 JOIN source.ticket_activity a ON a.ticket_id=t.id AND
             a.position=2",
        "INSERT INTO ticket_messages SELECT * FROM source.ticket_messages",
        "INSERT INTO ticket_receipts SELECT owner_id,principal_kind,principal_id,
             operation_id,action,requested_key,ticket_id,message_id FROM
             source.ticket_receipts",
    ] {
        sqlx::query(sql).execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
    db.close().await;
    c.service.directory = directory;
    c.service.restart().await;
    let again = c.call("Rowan", "/claim", claim, 200).await;
    for field in ["ticket", "messages", "activities", "executionAttemptId"] {
        assert_eq!(again[field], saved[field]);
    }
    assert_eq!(
        c.call("Owner", "", create, 200).await["outcome"],
        "replayed"
    );
    assert_eq!(c.create().await["ticket"]["key"], "NS-2");
}

#[tokio::test]
async fn equal_ready_time_and_number_use_binary_key() {
    let c = Company::new().await;
    c.create().await;
    let a = c.claim("Rowan", "NS-1").await;
    c.act("Rowan", "NS-1", "child", c.brief(&a, "Maya")).await;
    c.act("Rowan", "NS-1", "delegate", c.brief(&a, "Maya"))
        .await;
    let db = sqlx::sqlite::SqlitePoolOptions::new()
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(c.service.directory.path().join("hive.sqlite3")),
        )
        .await
        .unwrap();
    let mut tx = db.begin().await.unwrap();
    for stmt in [
        "UPDATE tickets SET ready_ms=1000",
        "UPDATE ticket_actions SET ready_ms=1000",
    ] {
        sqlx::query(stmt).execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
    assert_eq!(c.work("Maya").await["next"]["key"], "FIN-1");
    c.call("Maya", "/claim", json!({"ticketKey":"NS-1"}), 409)
        .await;
    c.claim("Maya", "FIN-1").await;
}

#[tokio::test]
async fn owners_team_snapshot_matches_occupied_and_queued_agent_work() {
    let c = Company::new().await;
    c.create().await;
    c.create().await;
    c.claim("Rowan", "NS-1").await;
    let endpoint = c.service.url("/api/teams/status");
    let denied = reqwest::Client::new()
        .get(&endpoint)
        .bearer_auth(&c.tokens["Rowan"])
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);
    let snapshot = c
        .service
        .client
        .get(&endpoint)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    let row = snapshot["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["agentId"] == c.ids["Rowan"])
        .unwrap();
    let agent = c.work("Rowan").await;
    for field in ["target", "active", "draining", "now", "queue", "waiting"] {
        assert_eq!(row[field], agent[field], "{field}");
    }
    assert_eq!(
        row["workingActionIds"],
        json!([agent["now"][0]["actionId"]])
    );
    assert!(agent.get("workingActionIds").is_none());
    assert_eq!(row["latest"]["key"], "NS-1");
    assert_eq!(row["queue"][0]["key"], "NS-2");
}
