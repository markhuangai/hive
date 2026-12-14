mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use uuid::Uuid;
use workflow::Company;

#[tokio::test]
async fn enrollment_is_owner_only_and_revocation_survives_restart() {
    let mut c = Company::new().await;
    let runner = json!({"operationId":Uuid::new_v4(),"action":"enroll","name":"Office"});
    let path = "/api/runners";
    let response = c.service.post(path, runner.clone()).await;
    assert_eq!(
        response.status(),
        200,
        "the owner can register one remote runner"
    );
    let registration = response.json::<Value>().await.unwrap();
    let token = registration["token"].as_str().unwrap();
    let id = registration["id"].as_str().unwrap();
    assert_eq!(token.len(), 43);
    let mut conflict = runner.clone();
    conflict["name"] = json!("Another machine");
    assert_eq!(c.service.post(path, conflict).await.status(), 409);
    assert_eq!(
        c.service
            .post(
                path,
                json!({"action":"enroll","operationId":Uuid::new_v4(),"name":"  "})
            )
            .await
            .status(),
        422
    );
    let replay = c.service.post(path, runner).await;
    assert_eq!(replay.status(), 200);
    assert!(replay.json::<Value>().await.unwrap().get("token").is_none());
    let revoke = json!({"action":"revoke","operationId":Uuid::new_v4(),"id":id});
    let anonymous = reqwest::Client::new();
    for credential in [token, &c.tokens["Ben"]] {
        let response = anonymous
            .post(c.service.url(path))
            .bearer_auth(credential)
            .header("Origin", &c.service.base)
            .json(&revoke)
            .send()
            .await
            .unwrap();
        assert!(response.status().is_client_error());
    }
    let insecure = anonymous
        .post(c.service.url("/runner/v1/poll"))
        .header("Origin", &c.service.base)
        .header("X-Hive-Runner", token)
        .header("X-Hive-Instance", Uuid::new_v4().to_string())
        .header("X-Hive-Epoch", "0")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(insecure.status(), 403);
    let clients = || c.service.client.get(c.service.url(path)).send();
    let saved = clients().await.unwrap().json::<Value>().await.unwrap();
    assert!(!saved.to_string().contains(token));
    assert_eq!(saved["runners"][0]["revoked"], false);
    assert_eq!(c.service.post(path, revoke.clone()).await.status(), 200);
    assert_eq!(c.service.post(path, revoke).await.status(), 200);
    c.service.restart().await;
    let result = c
        .service
        .client
        .get(c.service.url(path))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(result["runners"][0]["revoked"], true);
    assert_eq!(result["runners"][0]["available"], false);
    let logs = c.service.logs();
    assert!(logs.contains("runner.status"));
    assert!(!logs.contains(token));
}

#[tokio::test]
async fn remote_expiry_runs_even_without_a_local_adapter() {
    use tokio::time::{Duration, sleep, timeout};
    let company = Company::new().await;
    let registration = company
        .service
        .post(
            "/api/runners",
            json!({
                "operationId":Uuid::new_v4(),"action":"enroll","name":"Remote"
            }),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(company.service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE remote_runners SET instance=?,epoch=1,lease_until=unixepoch() WHERE id=?")
        .bind(Uuid::new_v4().to_string())
        .bind(registration["id"].as_str().unwrap())
        .execute(&db)
        .await
        .unwrap();
    timeout(Duration::from_secs(3), async {
        while !sqlx::query_scalar::<_, bool>(
            "SELECT instance IS NULL AND lease_until=0 FROM remote_runners",
        )
        .fetch_one(&db)
        .await
        .unwrap()
        {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("expired worker should be fenced independently of local reconciliation");
}

#[test]
fn two_remote_workers_use_the_instrumented_hive_binary() {
    let output = std::process::Command::new("node")
        .current_dir("../runners/claude")
        .env("HIVE_TEST_BINARY", env!("CARGO_BIN_EXE_hive"))
        .env_remove("HIVE_WORKER_TEST_MODE")
        .args(["--test", "test/remote.test.ts"])
        .output()
        .unwrap();
    let report = String::from_utf8_lossy(&output.stdout);
    assert!(
        report.contains("two remote workers") && output.status.success(),
        "Remote HTTPS integration failed. Run node --test test/remote.test.ts in runners/claude against the current HIVE_TEST_BINARY."
    );
}

#[path = "support/provider.rs"]
mod provider;

#[tokio::test]
async fn one_runner_slot_goes_to_the_oldest_ready_action_across_agents() {
    use provider::{Runner, edit, state};
    use tokio::time::{Duration, sleep, timeout};

    let mut company = Company::new().await;
    let (older, newer) = if company.ids["Bea"] > company.ids["Ben"] {
        ("Bea", "Ben")
    } else {
        ("Ben", "Bea")
    };
    let first = company.assign(older).await;
    let second = company.assign(newer).await;
    // Returning work creates a newer queue row but preserves the original ready time.
    let claim = company.claim(older, &first).await;
    let submitted=company.act(older,&first,"submit",json!({
        "expectedAttemptId":claim["executionAttemptId"],"result":"Draft","evidence":[{"kind":"note","body":"Quote"}]
    })).await;
    let mut review = json!({"expectedRevisionId":submitted["revisionId"],"expectedRevisionNumber":submitted["revisionNumber"]});
    let started = company
        .act("Maya", &first, "review_start", review.clone())
        .await;
    review["expectedReviewAttemptId"] = started["executionAttemptId"].clone();
    review["decision"] = json!("request-changes");
    review["feedback"] = json!("Include the margin");
    company.act("Maya", &first, "review_decide", review).await;
    let early = company.work(older).await;
    let late = company.work(newer).await;
    assert_eq!(early["next"]["key"], first);
    assert_eq!(late["next"]["key"], second);
    assert!(early["next"]["readyAt"].as_str().unwrap() < late["next"]["readyAt"].as_str().unwrap());

    let mut runner = Runner::start();
    let ready = runner.read();
    let mut env: std::collections::HashMap<String, String> =
        serde_json::from_value(ready["env"].clone()).unwrap();
    env.insert("HIVE_LOCAL_CAPACITY".into(), "0".into());
    company.service.restart_with(&env).await;
    let key = Uuid::new_v4();
    let connection = Uuid::new_v4();
    for change in [
        runner.envelope(&state(&company).await, key, None, 1),
        json!({"kind":"connection","id":connection,"provider":"claude","name":"Shared","baseUrl":ready["url"],"enabled":true,"sharedKeyId":key}),
        json!({"kind":"approve","id":key,"connectionId":connection,"destinationRevision":2}),
    ] {
        edit(&company, change, 200).await;
    }
    for name in [newer, older] {
        let id = &company.ids[name];
        edit(
            &company,
            json!({"kind":"grant","id":key,"agentId":id,"grant":true}),
            200,
        )
        .await;
        edit(
            &company,
            json!({"kind":"binding","agentId":id,"connectionId":connection,"keyId":key,
             "model":"model-a","maxTurns":1,"seconds":30,"budget":1,"enabled":true}),
            200,
        )
        .await;
    }
    env.insert("HIVE_LOCAL_CAPACITY".into(), "1".into());
    company.service.restart_with(&env).await;
    let history = timeout(Duration::from_secs(10), async {
        loop {
            let history = company
                .service
                .client
                .get(company.service.url("/api/runtime"))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            if let Some(first_attempt) = history["attempts"].as_array().unwrap().last() {
                break first_attempt.clone();
            }
            sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        history["ticketKey"], first,
        "the oldest eligible ticket must receive the only worker slot"
    );
    assert_eq!(history["agentId"], company.ids[older]);
}
