use super::Fixture;
use crate::{
    api::Principal,
    diagnostics::Operation,
    runtime,
    tickets::{self, Command},
};
use serde_json::json;
use uuid::Uuid;

fn operation(route: &str, id: Uuid) -> Operation {
    Operation::new(
        "retry-readiness-fixture".into(),
        Some(&id.to_string()),
        "fixture",
        route,
    )
}

#[tokio::test]
async fn pending_portable_publication_and_retry_advice_share_the_exact_attempt_gate() {
    let f = Fixture::new().await;
    let root: String = sqlx::query_scalar("SELECT root_agent_id FROM companies")
        .fetch_one(&f.pool)
        .await
        .unwrap();
    let owner = Principal::Owner {
        owner_id: f.owner.clone(),
    };
    let external = Principal::Agent {
        owner_id: f.owner.clone(),
        agent_id: root.clone(),
    };
    let op = Uuid::new_v4();
    let initial = tickets::execute(
        &f.pool,
        &owner,
        &operation("ticket_create", op),
        Command::Create {
            operation_id: op,
            body: "Synthetic readiness fixture".into(),
        },
    )
    .await
    .unwrap();
    let ticket = initial.data["ticket"]["key"].as_str().unwrap();
    let action = initial.data["ticket"]["id"].as_str().unwrap();
    let op = Uuid::new_v4();
    let claimed = tickets::execute(
        &f.pool,
        &external,
        &operation("ticket_claim", op),
        Command::Claim {
            operation_id: op,
            ticket_key: Some(ticket.into()),
        },
    )
    .await
    .unwrap();
    let claim = claimed.data["executionAttemptId"].as_str().unwrap();
    let attempt = Uuid::new_v4();
    sqlx::query("INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,
        status,reason,operation_id,started_at,lease_until,config,generation)
        SELECT ?,installation_id,?,?,?,'assignment',?,1,'resolved','owner-decision',?,unixepoch(),unixepoch(),
          json_object('model','synthetic','connectionId',?),1 FROM hive_runtime")
        .bind(attempt.to_string()).bind(&root).bind(ticket).bind(action).bind(claim)
        .bind(Uuid::new_v4().to_string()).bind(Uuid::new_v4().to_string()).execute(&f.pool).await.unwrap();

    let read = operation("runtime.history", Uuid::new_v4());
    let before = runtime::read(
        &f.pool,
        &owner,
        serde_json::from_value(json!({"ticketKey":ticket})).unwrap(),
        &read,
    )
    .await
    .unwrap();
    assert_eq!(before["readiness"]["status"], "retry-ready");
    assert_eq!(before["attempts"][0]["canRetry"], true);
    assert_eq!(before["attempts"][0]["id"], attempt.to_string());

    // Inject only the installation's synthetic publication marker. No file
    // mutation, relay, worker, request, secret or tool call is needed.
    let op = Uuid::new_v4().to_string();
    let mut db = f.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query(
        "INSERT INTO provider_writes(operation_id,revision,intent,status)
         SELECT ?,revision+1,zeroblob(32),'pending' FROM hive_runtime",
    )
    .bind(&op)
    .execute(&mut *db)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO portable_pending(singleton,operation_id,next_hash,staging,inode)
        VALUES(1,?,zeroblob(32),'.synthetic-pending-readiness',1)",
    )
    .bind(&op)
    .execute(&mut *db)
    .await
    .unwrap();
    db.commit().await.unwrap();

    let blocked = runtime::read(
        &f.pool,
        &owner,
        serde_json::from_value(json!({"ticketKey":ticket})).unwrap(),
        &read,
    )
    .await
    .unwrap();
    assert_eq!(blocked["attempts"][0]["canRetry"], false);
    assert_eq!(
        blocked["attempts"][0]["retryBlockedReason"],
        "pending-write"
    );
    assert_eq!(blocked["readiness"]["status"], "configuration-pending");
    assert_eq!(blocked["readiness"]["nextAction"], "wait-for-settings");
    assert_eq!(blocked["readiness"]["reason"], "pending-write");
    let detail = tickets::execute(
        &f.pool,
        &owner,
        &operation("ticket_read", Uuid::new_v4()),
        Command::Read {
            ticket_key: ticket.into(),
            history_page: None,
            evidence_cursor: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(detail.data["readiness"], blocked["readiness"]);
    let control = Uuid::new_v4();
    let denied = runtime::control(
        &f.pool,
        &owner,
        serde_json::from_value(json!({
            "operationId":control,"attemptId":attempt,"action":"retry","expectedGeneration":1
        }))
        .unwrap(),
        &operation("runtime.control", control),
    )
    .await
    .unwrap_err();
    assert_eq!(denied.0, "pending-write");
    let stored: (i64, i64) =
        sqlx::query_as("SELECT count(*),max(generation) FROM runtime_attempts")
            .fetch_one(&f.pool)
            .await
            .unwrap();
    assert_eq!(stored, (1, 1));
}
