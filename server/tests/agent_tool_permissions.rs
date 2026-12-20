#[path = "support/runtime_authority.rs"]
mod runtime_authority;
mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use runtime_authority::{PATH, approve, permissions};
use serde_json::{Value, json};
use uuid::Uuid;
use workflow::Company;

async fn enroll(c: &Company, name: &str) -> String {
    c.service
        .post(
            "/api/runners",
            json!({"action":"enroll","operationId":Uuid::new_v4(),"name":name}),
        )
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

// Only API authorization/receipt behavior is under test in this fixture. Native CLI,
// kernel isolation and assignment are exercised in the separate worker suites.
async fn observe_fixture(c: &Company, id: &str, harness: &str) {
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(c.service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let rows = sqlx::query(
        "UPDATE remote_runners SET instance=?1,epoch=1,lease_until=unixepoch()+30,
         harness=?2,compatible=1,workspace=1,shell=1,claude=(?2='claude'),openai=(?2='codex')
         WHERE id=?3 AND token_digest IS NOT NULL",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(harness)
    .bind(id)
    .execute(&db)
    .await
    .unwrap()
    .rows_affected();
    assert_eq!(rows, 1);
    db.close().await;
}

fn edit(runner: &str, agent: &str) -> Value {
    json!({"kind":"approveRuntime","operationId":Uuid::new_v4(),"expectedRevision":0,
        "runnerId":runner,"agentId":agent,"harness":"claude","mode":"native_networked"})
}

#[tokio::test]
async fn creation_grants_only_confirmed_live_runners_or_rolls_back() {
    let c = Company::new().await;
    let first = enroll(&c, "One").await;
    let second = enroll(&c, "Two").await;
    observe_fixture(&c, &first, "claude").await;
    let agent = format!("agent-{}", Uuid::new_v4());
    let body = json!({"expectedRevision":c.revision,"change":{
        "kind":"sme","agentId":agent,"name":"New agent","managerId":c.ids["Rowan"],
        "role":"","responsibilities":"","runtimeApprovals":[
            {"runnerId":first,"harness":"claude","mode":"native_networked","expectedEpoch":1},
            {"runnerId":second,"harness":"codex","mode":"native_networked","expectedEpoch":1}]}});
    let create = |v| c.service.post("/api/organization", v);
    assert_eq!(create(body.clone()).await.status(), 409);
    assert_eq!(permissions(&c).await["revision"], 0);
    observe_fixture(&c, &second, "codex").await;
    let mut duplicate = body.clone();
    duplicate["change"]["runtimeApprovals"][1] = body["change"]["runtimeApprovals"][0].clone();
    assert!(create(duplicate).await.status().is_client_error());
    assert_eq!(create(body.clone()).await.status(), 200);
    assert_eq!(create(body).await.status(), 409);
    let later = enroll(&c, "Later").await;
    observe_fixture(&c, &later, "claude").await;
    let policy = permissions(&c).await;
    let rows = policy["authorizations"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    for runner in [&first, &second] {
        assert!(rows.iter().any(|row| row["agentId"] == agent
            && row["runnerId"] == *runner
            && row["approved"] == true));
    }
    let revoke = json!({"kind":"revokeRuntime","operationId":Uuid::new_v4(),"expectedRevision":policy["revision"],"agentId":agent,"runnerId":first});
    assert_eq!(c.service.post(PATH, revoke).await.status(), 200);
    let policy = permissions(&c).await;
    let enabled: Vec<_> = policy["authorizations"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["approved"] == true)
        .collect();
    assert_eq!(enabled.len(), 1);
    assert_eq!(enabled[0]["runnerId"], second);
}

#[tokio::test]
async fn only_the_owner_can_enable_tools_and_bounds_are_durable() {
    let mut c = Company::new().await;
    let runner = enroll(&c, "One").await;
    observe_fixture(&c, &runner, "claude").await;
    let before = permissions(&c).await;
    assert_eq!(
        before,
        json!({"revision":0,"authorizations":[],"blockedTickets":[]})
    );
    let edit = edit(&runner, &c.ids["Ben"]);
    for agent in ["Rowan", "Ben"] {
        let error = c
            .try_mcp(agent, "tool_policy_write", edit.clone())
            .await
            .unwrap_err();
        assert!(error.to_string().contains("owner-required"));
        let response = reqwest::Client::new()
            .post(c.service.url(PATH))
            .header("Origin", &c.service.base)
            .bearer_auth(&c.tokens[agent])
            .json(&edit)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
    }
    assert_eq!(permissions(&c).await, before);
    for (field, invalid) in [
        ("web", json!("other")),
        ("commands", json!([["sh"]])),
        ("commands", json!([[]])),
        ("hosts", json!(["*"])),
        ("hosts", json!(["https://example.com"])),
        ("files", json!("other")),
        ("root", json!("/")),
        ("agentId", json!("absent")),
        ("runnerId", json!(Uuid::new_v4())),
        ("harness", json!("codex")),
        ("mode", json!("network_allowlist")),
    ] {
        let mut body = edit.clone();
        body[field] = invalid;
        assert!(
            c.service.post(PATH, body).await.status().is_client_error(),
            "{field}"
        );
    }
    assert_eq!(permissions(&c).await, before);
    let receipt = c.service.post(PATH, edit.clone()).await;
    assert_eq!(receipt.status(), 200);
    assert_eq!(receipt.json::<Value>().await.unwrap()["revision"], 1);
    assert_eq!(c.service.post(PATH, edit.clone()).await.status(), 200);
    let mut stale = edit.clone();
    stale["operationId"] = json!(Uuid::new_v4());
    assert_eq!(c.service.post(PATH, stale).await.status(), 409);
    let mut changed = edit.clone();
    changed["agentId"] = json!(c.ids["Maya"]);
    assert_eq!(c.service.post(PATH, changed).await.status(), 409);
    c.service.restart().await;
    let saved = permissions(&c).await;
    assert_eq!(saved["revision"], 1);
    assert_eq!(saved["authorizations"].as_array().unwrap().len(), 1);
    assert_eq!(saved["authorizations"][0]["approved"], true);
    assert_eq!(saved["authorizations"][0]["version"], 1);
    for field in ["runnerId", "agentId", "harness", "mode"] {
        assert_eq!(saved["authorizations"][0][field], edit[field], "{field}");
    }
}

#[tokio::test]
async fn owner_mcp_and_http_share_one_revision_for_ticket_and_runtime_bounds() {
    let mut c = Company::new().await;
    c.create().await;
    let runner = enroll(&c, "Worker").await;
    observe_fixture(&c, &runner, "claude").await;
    let id = Uuid::new_v4();
    let token = c
        .service
        .client
        .post(c.service.url("/api/credential"))
        .header("Origin", &c.service.base)
        .header("x-operation-id", id.to_string())
        .json(&json!({"operationId":id}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    c.tokens
        .insert("Owner", token["token"].as_str().unwrap().to_owned());
    assert_eq!(
        c.mcp("Owner", "tool_policy_read", json!({})).await,
        permissions(&c).await
    );
    let body = edit(&runner, &c.ids["Rowan"]);
    let saved = c.mcp("Owner", "tool_policy_write", body.clone()).await;
    assert_eq!(saved["revision"], 1);
    assert_eq!(
        c.service
            .post(PATH, body)
            .await
            .json::<Value>()
            .await
            .unwrap(),
        saved
    );
    let mut deny = json!({"kind":"setTicketBlock","operationId":Uuid::new_v4(),
        "expectedRevision":1,"ticketKey":"NS-1","blocked":true});
    deny["instance"] = json!(true);
    assert!(
        c.try_mcp("Owner", "tool_policy_write", deny.clone())
            .await
            .is_err()
    );
    deny.as_object_mut().unwrap().remove("instance");
    assert_eq!(c.service.post(PATH, deny).await.status(), 200);
    let after = c.mcp("Owner", "tool_policy_read", json!({})).await;
    assert_eq!(after, permissions(&c).await);
    assert_eq!(after["revision"], 2);
    assert_eq!(after["blockedTickets"], json!(["NS-1"]));
    assert_eq!(after["authorizations"][0]["approved"], true);
}

#[tokio::test]
async fn owner_cannot_authorize_native_execution_with_a_legacy_policy() {
    let c = Company::new().await;
    let commands: Vec<_> = (0..32)
        .map(|i| json!(["echo", "a".repeat(256), i.to_string()]))
        .collect();
    for body in [
        json!({"agentId":c.ids["Ben"],"expectedRevision":0,"operationId":Uuid::new_v4(),
            "files":"off","web":"off","hosts":[],"shell":"allowlisted","commands":commands}),
        json!({"instance":true,"nativeAllowed":true,"expectedRevision":0,"operationId":Uuid::new_v4()}),
        json!({"agentId":c.ids["Ben"],"nativeAllowed":true,"expectedRevision":0,"operationId":Uuid::new_v4()}),
    ] {
        let response = c.service.post(PATH, body).await;
        assert!(response.status().is_client_error());
        assert_eq!(
            response.json::<Value>().await.unwrap()["code"],
            "invalid-input"
        );
    }
    assert_eq!(permissions(&c).await["revision"], 0);
}

#[tokio::test]
async fn scope_does_not_expand_to_other_enrollments_and_revocation_survives_restart() {
    let mut c = Company::new().await;
    c.create().await;
    let worker = enroll(&c, "First").await;
    let other = enroll(&c, "Second").await;
    let too_early = c.service.post(PATH, edit(&worker, &c.ids["Ben"])).await;
    assert_eq!(too_early.status(), 409);
    assert_eq!(
        too_early.json::<Value>().await.unwrap()["code"],
        "runtime-worker-not-ready"
    );
    observe_fixture(&c, &worker, "claude").await;
    observe_fixture(&c, &other, "claude").await;
    assert_eq!(
        approve(&c, &worker, &c.ids["Ben"], "claude").await["revision"],
        1
    );
    let mut revoke = json!({"kind":"revokeRuntime","operationId":Uuid::new_v4(),
        "expectedRevision":1,"runnerId":worker,"agentId":c.ids["Ben"]});
    let mut wrong = revoke.clone();
    wrong["runnerId"] = json!(other);
    assert_eq!(c.service.post(PATH, wrong).await.status(), 404);
    assert_eq!(c.service.post(PATH, revoke.clone()).await.status(), 200);
    assert_eq!(c.service.post(PATH, revoke.clone()).await.status(), 200);
    let prior = revoke["operationId"].as_str().unwrap();
    let receipt = c
        .service
        .client
        .get(c.service.url(&format!("/api/providers/operations/{prior}")))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(receipt["revision"], 2);
    c.service.restart().await;
    let denied = permissions(&c).await;
    assert_eq!(denied["authorizations"].as_array().unwrap().len(), 1);
    assert_eq!(denied["authorizations"][0]["runnerId"], worker);
    assert_eq!(denied["authorizations"][0]["agentId"], c.ids["Ben"]);
    assert_eq!(denied["authorizations"][0]["approved"], false);
    assert_eq!(denied["authorizations"][0]["version"], 2);
    revoke["operationId"] = json!(Uuid::new_v4());
    revoke["expectedRevision"] = json!(2);
    assert_eq!(c.service.post(PATH, revoke).await.status(), 404);
}

#[tokio::test]
async fn replacing_an_enrollment_invalidates_even_the_first_stale_owner_approval() {
    let c = Company::new().await;
    let worker = enroll(&c, "Replaceable").await;
    observe_fixture(&c, &worker, "claude").await;
    let old_choice = edit(&worker, &c.ids["Ben"]);
    let create = json!({"expectedRevision":c.revision,"change":{
        "kind":"team","agentId":format!("agent-{}",Uuid::new_v4()),"name":"Lead",
        "teamName":"Research","prefix":"LAB","managerId":c.ids["Rowan"],
        "role":"","responsibilities":"","runtimeApprovals":[
            {"runnerId":worker,"harness":"claude","mode":"native_networked","expectedEpoch":1}]}});
    // Model replacing a local pairing that retains the same name and runner ID,
    // with a compatible heartbeat under the replacement credential.
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(c.service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    sqlx::query(
        "UPDATE remote_runners SET token_digest=randomblob(32),instance=?,epoch=2
         WHERE id=?",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&worker)
    .execute(&db)
    .await
    .unwrap();
    db.close().await;
    let stale_creation = c.service.post("/api/organization", create).await;
    assert_eq!(stale_creation.status(), 409);
    assert_eq!(
        stale_creation.json::<Value>().await.unwrap()["code"],
        "runtime-worker-not-ready"
    );
    let stale = c.service.post(PATH, old_choice).await;
    assert_eq!(stale.status(), 409);
    assert_eq!(
        stale.json::<Value>().await.unwrap()["code"],
        "stale-revision"
    );
    let denied = permissions(&c).await;
    assert_eq!(denied["authorizations"], json!([]));
    assert_eq!(denied["revision"], 1);
    assert_eq!(
        approve(&c, &worker, &c.ids["Ben"], "claude").await["revision"],
        2,
    );
}
