#[path = "support/runtime_authority.rs"]
mod runtime_authority;
mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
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
    let revoke = json!({"action":"revoke","operationId":Uuid::new_v4(),"id":id,"expectedEpoch":0});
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
    assert!(
        logs.lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .any(|e| e["event"] == "runner.status"
                && e["reason"] == "runner-revoked"
                && e["runnerEpoch"].is_number()
                && e["leaseUntil"].is_number())
    );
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

fn ready_before(first: &str, second: &str) -> bool {
    let parse = |value: &str| OffsetDateTime::parse(value, &Rfc3339).expect("RFC 3339 readyAt");
    parse(first) < parse(second)
}

#[test]
fn ready_order_is_strict_across_fractional_second_precisions() {
    let early = "2026-12-15T13:15:28.9Z";
    let late = "2026-12-15T13:15:28.912Z";
    assert!(ready_before(early, late));
    assert!(!ready_before(late, early));
    assert!(!ready_before(early, "2026-12-15T13:15:28.900Z"));
}

#[tokio::test]
async fn one_runner_slot_goes_to_the_oldest_ready_action_across_agents() {
    exercise_slots(1, "cancel").await;
}

#[tokio::test]
async fn concurrent_slots_hold_third_job_until_cancelled_session_is_clean() {
    exercise_slots(2, "cancel").await;
}

#[tokio::test]
async fn concurrent_slots_release_after_completion() {
    exercise_slots(2, "complete").await;
}

#[tokio::test]
async fn concurrent_slots_release_after_failure() {
    exercise_slots(2, "fail").await;
}

#[tokio::test]
async fn concurrent_slots_release_after_timeout() {
    exercise_slots(2, "timeout").await;
}

#[tokio::test]
async fn concurrent_slots_withdraw_running_grant() {
    exercise_slots(2, "withdraw").await;
}

async fn exercise_slots(capacity: u16, outcome: &str) {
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
    let early_at = early["next"]["readyAt"].as_str().unwrap();
    let late_at = late["next"]["readyAt"].as_str().unwrap();
    assert!(
        ready_before(early_at, late_at),
        "{early_at} must precede {late_at}"
    );

    let mut runner = Runner::start();
    let ready = runner.read();
    let mut env: std::collections::HashMap<String, String> =
        serde_json::from_value(ready["env"].clone()).unwrap();
    let third = company.assign("Ada").await;
    let root = tempfile::tempdir_in(std::fs::canonicalize("target").unwrap()).unwrap();
    env.insert(
        "HIVE_WORKER_SOCKET".into(),
        root.path().join("worker.sock").display().to_string(),
    );
    env.insert("HIVE_BUILD_REVISION".into(), "local-test".into());
    let host = std::path::PathBuf::from(&env["HIVE_SOCKET_DIR"]);
    let submit = json!({"tool":"ticket_submit","input":{"operationId":"$operationId","ticketKey":"$ticketKey","expectedAttemptId":"$claimId","result":"Checked","evidence":[{"kind":"note","body":"Checked"}]}});
    let mut first_response = match outcome {
        "complete" => submit.clone(),
        "fail" => json!({"status":400}),
        _ => json!({"stall":true}),
    };
    first_response["hold"] = json!(true);
    let shell = |cmd: &str| {
        if std::env::var_os("HIVE_TEST_CLAUDE").is_some() {
            json!({"tool":"Bash","input":{"command":cmd}})
        } else {
            json!({"tool":"exec_command","input":{"cmd":cmd}})
        }
    };
    let setup = shell(
        r#"set -e; test -n "$PROJECT_TOKEN"; touch .prior "$HOME/.prior" "$XDG_CACHE_HOME/.prior" "$XDG_CONFIG_HOME/.prior"; setsid sleep 90 </dev/null >/dev/null 2>&1 & printf '%s%s' session-binding- verified"#,
    );
    let verify = shell(
        r#"set -e; test -z "${PROJECT_TOKEN+x}"; for d in . "$HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME"; do test ! -e "$d/.prior"; done; printf '%s%s' fresh-session- verified"#,
    );
    let script = json!({first.clone():[setup,first_response],second.clone():[{"stall":true}],third.clone():[verify,submit]});
    std::fs::write(host.join("script.json"), script.to_string()).unwrap();
    company.service.restart_with(&env).await;
    let key = Uuid::new_v4();
    let connection = Uuid::new_v4();
    let (harness, provider, protocol, model, bin) = if let Some(path) =
        std::env::var_os("HIVE_TEST_CLAUDE")
    {
        (
            "claude",
            "claude",
            "messages",
            "claude-sonnet-4-6",
            std::path::PathBuf::from(path),
        )
    } else {
        ("codex","openai","responses","gpt-5.4",std::fs::canonicalize("../runners/claude/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex").unwrap())
    };
    for change in [
        runner.envelope(&state(&company).await, key, None, 1),
        json!({"kind":"connection","id":connection,"provider":provider,"protocol":protocol,"name":"Shared","baseUrl":ready["url"],"enabled":true,"sharedKeyId":key}),
        json!({"kind":"approve","id":key,"connectionId":connection,"destinationRevision":2}),
        json!({"kind":"price","connectionId":connection,"model":model,"rates":{"input":1,"output":2}}),
    ] {
        edit(&company, change, 200).await;
    }
    for name in [newer, older, "Ada"] {
        let id = &company.ids[name];
        edit(
            &company,
            json!({"kind":"grant","id":key,"agentId":id,"grant":true}),
            200,
        )
        .await;
        edit(&company,json!({"kind":"binding","harness":harness,"agentId":id,"connectionId":connection,"keyId":key,
             "model":model,"maxTurns":4,"seconds":if name==older && outcome=="timeout"{12}else{60},"budget":1,"enabled":true}),200).await;
    }
    let registration = company
        .service
        .post(
            "/api/runners",
            json!({"operationId":Uuid::new_v4(),"action":"enroll","name":"Concurrent"}),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    let secret = Uuid::new_v4();
    edit(
        &company,
        runner.environment(&state(&company).await, secret, 1),
        200,
    )
    .await;
    edit(&company,json!({"kind":"environmentGrant","agentId":company.ids[older],"runnerId":registration["id"],"id":secret,"variable":"PROJECT_TOKEN","grant":true}),200).await;
    // The relay is deliberately offline while the owner establishes each scope. A
    // worker heartbeat must not start work in this window. After the grant receipts,
    // both ready competitors become dispatchable on the same next poll.
    runner.relay("pause");
    let mut worker = native::Worker::with_capacity(
        root.path(),
        registration["token"].as_str().unwrap(),
        harness,
        &bin,
        capacity,
    );
    let runner_id = registration["id"].as_str().unwrap();
    for who in [newer, "Ada", older] {
        runtime_authority::approve(&company, runner_id, &company.ids[who], harness).await;
    }
    let no_attempts = company
        .service
        .client
        .get(company.service.url("/api/runtime"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(no_attempts["attempts"], json!([]));
    runner.relay("start");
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
    if capacity == 1 {
        return;
    }
    let read = || async {
        company
            .service
            .client
            .get(company.service.url("/api/runtime"))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()["attempts"]
            .as_array()
            .unwrap()
            .clone()
    };
    timeout(Duration::from_secs(25), async {
        while std::fs::read_to_string(host.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count()
            < 3
        {
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("two overlapping native sessions");
    let rows = read().await;
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|r| r["status"] == "running"));
    assert!(rows.iter().any(|r| r["ticketKey"] == second));
    let container_id = || {
        let result = std::process::Command::new("docker")
            .args(["inspect", "--format", "{{.Id}}", &worker.name])
            .output()
            .unwrap();
        assert!(result.status.success());
        result.stdout
    };
    let original_id = container_id();
    assert!(
        std::fs::read_to_string(host.join("requests.jsonl"))
            .unwrap()
            .lines()
            .any(|l| serde_json::from_str::<Value>(l).unwrap()["sessionVerified"] == true),
        "first session setup failed"
    );
    let expected = match outcome {
        "withdraw" => {
            edit(&company,json!({"kind":"environmentGrant","agentId":company.ids[older],"runnerId":registration["id"],"id":secret,"variable":"PROJECT_TOKEN","grant":false}),200).await;
            let logs = company.service.logs();
            for name in ["secret.access", "runtime.launch"] {
                assert!(
                    logs.lines()
                        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                        .any(|e| e["event"] == name
                            && e["grant"] == false
                            && e["bindingId"] == secret.to_string()
                            && e["outcome"] == "possibly-delivered"
                            && e["leaseUntil"].is_number()
                            && e["runnerEpoch"].is_number()),
                    "missing revoked grant diagnostic for {name}"
                );
            }
            "cancelled"
        }
        "cancel" => {
            assert_eq!(company.service.post("/api/runtime",json!({"operationId":Uuid::new_v4(),"attemptId":history["id"],"action":"cancel"})).await.status(),200);
            "cancelled"
        }
        "complete" => "completed",
        "timeout" => "cancelled",
        _ => "failed",
    };
    std::fs::write(host.join("release"), []).unwrap();
    timeout(Duration::from_secs(30), async {
        loop {
            let rows = read().await;
            if rows
                .iter()
                .any(|r| r["ticketKey"] == third && r["status"] == "completed")
            {
                let ended = rows.iter().find(|r| r["ticketKey"] == first).unwrap();
                assert_eq!(ended["status"], expected, "{}", ended["reason"]);
                if outcome == "fail" {
                    let responses = ended["providerExchanges"].as_array().unwrap();
                    let rejected = responses.last().unwrap();
                    assert_eq!(rejected["status"], 400);
                    assert_eq!(rejected["reason"], "provider-rejected");
                    assert!(rejected["durationMs"].is_u64());
                    assert!(Uuid::parse_str(rejected["requestId"].as_str().unwrap()).is_ok());
                    assert!(rejected.get("responseBody").is_none());
                }
                if outcome == "timeout" {
                    assert_eq!(ended["reason"], "timeout");
                }
                assert!(
                    rows.iter()
                        .any(|r| r["ticketKey"] == second && r["status"] == "running")
                );
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("third job reused the released slot");
    assert_eq!(original_id, container_id());
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(company.service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT token_digest IS NULL FROM runtime_attempts WHERE id=?"
        )
        .bind(history["id"].as_str().unwrap())
        .fetch_one(&pool)
        .await
        .unwrap(),
        "earlier session handle still active"
    );
    assert!(
        std::fs::read_to_string(host.join("requests.jsonl"))
            .unwrap()
            .lines()
            .any(|l| serde_json::from_str::<Value>(l).unwrap()["freshVerified"] == true),
        "third session retained previous state"
    );
    assert!(!worker.exited());
    let log = std::fs::read_to_string(root.path().join("diagnostics")).unwrap();
    let freed = log
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .find(|e| e["event"] == "runner.slot" && e["physicalSlot"] == 1 && e["outcome"] == "free")
        .unwrap();
    assert!(
        freed["reapedCount"].as_u64().unwrap() >= 2,
        "detached child was not reaped"
    );
    let transitions: Vec<_> = log
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|e| e["event"] == "runner.slot" && e["physicalSlot"] == 1)
        .map(|e| e["outcome"].clone())
        .collect();
    assert!(transitions.starts_with(&[
        json!("running"),
        json!("cleaning"),
        json!("free"),
        json!("running")
    ]));
}

#[tokio::test]
async fn local_worker_channel_enforces_enrollment_build_and_capacity() {
    let mut c = Company::new().await;
    let worker = tempfile::tempdir().unwrap();
    let path = worker.path().join("worker.sock");
    c.service
        .restart_with(&std::collections::HashMap::from([
            (
                "HIVE_WORKER_SOCKET".to_owned(),
                path.to_str().unwrap().to_owned(),
            ),
            ("HIVE_BUILD_REVISION".to_owned(), "abc123".to_owned()),
        ]))
        .await;
    assert!(
        path.exists(),
        "worker listener is separate from the vault channel"
    );
    let registration = c
        .service
        .post(
            "/api/runners",
            json!({"operationId":Uuid::new_v4(),"action":"enroll","name":"Local"}),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    let client = reqwest::Client::builder()
        .unix_socket(path)
        .build()
        .unwrap();
    let instance = Uuid::new_v4().to_string();
    let poll = |route: &str, revision: &str, token: &str| {
        client.post(format!("http://localhost/runner/v1/{route}"))
        .header("origin","https://localhost").header("x-hive-instance",&instance)
        .header("x-hive-runner",token).header("x-hive-epoch","0")
        .json(&json!({"capacity":1,"occupied":0,"quarantined":1,"harness":"codex","cliVersion":"0.177.4","buildRevision":revision,"protocolVersion":1,"active":[],"reports":[]}))
    };
    let token = registration["token"].as_str().unwrap();
    assert_eq!(
        poll("poll", "abc123", "wrong")
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        poll("authorize", "abc123", token)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        poll("poll", "other", token).send().await.unwrap().status(),
        409
    );
    let inventory = || c.service.client.get(c.service.url("/api/runners")).send();
    let denied = inventory().await.unwrap().json::<Value>().await.unwrap();
    assert_eq!(denied["runners"][0]["compatible"], false);
    let reply = poll("poll", "abc123", token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert!(reply["job"].is_null());
    let saved = inventory().await.unwrap().json::<Value>().await.unwrap();
    let row = &saved["runners"][0];
    assert_eq!(row["harness"], "codex");
    assert_eq!(row["quarantined"], 1);
    assert_eq!(row["capacity"], 1);
    assert_eq!(row["compatible"], true);
    assert_eq!(row["cliVersion"], "0.177.4");
}

#[tokio::test]
async fn node_worker_reports_installed_codex_and_drains() {
    use tokio::time::{Duration, sleep, timeout};
    let mut c = Company::new().await;
    let worker = tempfile::tempdir_in(std::fs::canonicalize("target").unwrap()).unwrap();
    let path = worker.path().join("worker.sock");
    c.service
        .restart_with(&std::collections::HashMap::from([
            (
                "HIVE_WORKER_SOCKET".to_owned(),
                path.to_str().unwrap().to_owned(),
            ),
            ("HIVE_BUILD_REVISION".to_owned(), "local-test".to_owned()),
        ]))
        .await;
    let registration = c
        .service
        .post(
            "/api/runners",
            json!({"operationId":Uuid::new_v4(),"action":"enroll","name":"Codex"}),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    let codex=std::fs::canonicalize("../runners/claude/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex").unwrap();
    let mut child = native::Worker::with_capacity(
        worker.path(),
        registration["token"].as_str().unwrap(),
        "codex",
        &codex,
        0,
    );
    let online = timeout(Duration::from_secs(6), async {
        loop {
            let state = c
                .service
                .client
                .get(c.service.url("/api/runners"))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            let row = &state["runners"][0];
            if row["available"] == true {
                break Some(row.clone());
            }
            if child.exited() {
                break None;
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    if let Ok(Some(ref live)) = online {
        c.service
            .post(
                "/api/runners",
                json!({"action":"revoke","operationId":Uuid::new_v4(),"id":registration["id"],"expectedEpoch":live["epoch"]}),
            )
            .await;
        timeout(Duration::from_secs(4), async {
            while !child.exited() {
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("revoked worker should stop");
    }
    let row = online
        .unwrap()
        .expect("Node worker must enroll through the local socket");
    assert_eq!(row["capacity"], 0);
    assert_eq!(row["harness"], "codex");
    assert_eq!(row["cliVersion"], "0.177.4");
}

#[tokio::test]
async fn enrolled_native_worker_commits_through_mcp() {
    enrolled_execution(false, false).await;
}

#[tokio::test]
async fn occupied_scratch_quarantines_the_slot_without_reuse() {
    enrolled_execution(true, false).await;
}

#[tokio::test]
async fn enrolled_native_cleanup_failure_holds_slot_after_commit() {
    enrolled_execution(false, true).await;
}

async fn enrolled_execution(quarantine: bool, cleanup_fault: bool) {
    use provider::{Runner, edit, state};
    use std::path::PathBuf;
    use tokio::time::{Duration, sleep, timeout};
    let mut relay = Runner::start();
    let ready = relay.read();
    let mut c = Company::new().await;
    let mut env: std::collections::HashMap<String, String> =
        serde_json::from_value(ready["env"].clone()).unwrap();
    let dir = tempfile::tempdir_in(std::fs::canonicalize("target").unwrap()).unwrap();
    let root = dir.path();
    env.insert(
        "HIVE_WORKER_SOCKET".into(),
        root.join("worker.sock").display().to_string(),
    );
    env.insert("HIVE_BUILD_REVISION".into(), "local-test".into());
    c.service.restart_with(&env).await;

    let agent = &c.ids["Ben"];
    let key = Uuid::new_v4();
    let connection = Uuid::new_v4();
    let harness = if std::env::var_os("HIVE_TEST_CLAUDE").is_some() {
        "claude"
    } else {
        "codex"
    };
    let (provider, protocol, model, bin) = if harness == "claude" {
        (
            "claude",
            "messages",
            "claude-sonnet-4-6",
            PathBuf::from(std::env::var_os("HIVE_TEST_CLAUDE").unwrap()),
        )
    } else {
        ("openai","responses","gpt-5.4",std::fs::canonicalize("../runners/claude/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex").unwrap())
    };
    for change in [
        relay.envelope(&state(&c).await, key, Some(agent), 1),
        json!({"kind":"connection","id":connection,"provider":provider,"protocol":protocol,"name":"Gateway","baseUrl":ready["url"],"enabled":true}),
        json!({"kind":"approve","id":key,"connectionId":connection,"destinationRevision":2}),
        json!({"kind":"price","connectionId":connection,"model":model,"rates":{"input":1,"output":2}}),
        json!({"kind":"binding","harness":harness,"agentId":agent,"connectionId":connection,"keyId":key,"model":model,"maxTurns":5,"seconds":45,"budget":1,"enabled":true}),
    ] {
        edit(&c, change, 200).await;
    }
    let host = PathBuf::from(&env["HIVE_SOCKET_DIR"]);
    let check = r#"if test -n "$PROJECT_TOKEN" && test -z "$HIVE_SERVICE_KEY_FILE" && test -z "$HIVE_RUNNER_FILE"; then printf quote > quote.txt; printf '%s%s' session-binding- verified; fi"#;
    let check = if cleanup_fault {
        format!(
            r#"{check}; d=$(printf '%0240d' 0); for i in {{1..20}}; do mkdir "$d" && cd "$d" || exit 1; done; touch keep"#
        )
    } else {
        check.to_owned()
    };
    let shell = if harness == "codex" {
        json!({"tool":"exec_command","input":{"cmd":check}})
    } else {
        json!({"tool":"Bash","input":{"command":check}})
    };
    std::fs::write(host.join("script.json"),json!([shell,{"tool":"attachment_publish","input":{"path":"quote.txt","operationId":"$operationId"}},{"tool":"ticket_submit","input":{"operationId":"$operationId","ticketKey":"$ticketKey","expectedAttemptId":"$claimId","result":"Quote","evidence":[{"kind":"note","body":"Checked costs"}]}}]).to_string()).unwrap();
    let registration = c
        .service
        .post(
            "/api/runners",
            json!({"operationId":Uuid::new_v4(),"action":"enroll","name":"Native"}),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    let secret = Uuid::new_v4();
    edit(&c, relay.environment(&state(&c).await, secret, 1), 200).await;
    edit(&c,json!({"kind":"environmentGrant","agentId":agent,"runnerId":registration["id"],"id":secret,"variable":"PROJECT_TOKEN","grant":true}),200).await;
    let mut worker =
        native::Worker::start(root, registration["token"].as_str().unwrap(), harness, &bin);
    if quarantine {
        timeout(Duration::from_secs(15), async {
            while !std::fs::read_to_string(root.join("diagnostics"))
                .unwrap()
                .contains(r#""outcome":"online""#)
            {
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .unwrap();
        assert!(
            std::process::Command::new("docker")
                .args(["exec", &worker.name, "mkdir", "/scratch/20000"])
                .status()
                .unwrap()
                .success()
        );
    }
    // Queue the next ticket before the first submission puts a review at
    // the head of Maya's queue and before the worker has execution authority.
    let ticket = c.assign("Ben").await;
    let next = if cleanup_fault {
        Some(c.assign("Ben").await)
    } else {
        None
    };
    runtime_authority::approve(&c, registration["id"].as_str().unwrap(), agent, harness).await;
    let attempt = timeout(Duration::from_secs(52), async {
        loop {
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
            if let Some(row) = history["attempts"].as_array().unwrap().first()
                && !matches!(
                    row["status"].as_str(),
                    Some("starting" | "running" | "cancelling")
                )
            {
                break Some(row.clone());
            }
            if worker.exited() {
                break None;
            }
            sleep(Duration::from_millis(200)).await;
        }
    })
    .await;
    if cleanup_fault {
        timeout(Duration::from_secs(10), async {
            while !std::fs::read_to_string(root.join("diagnostics"))
                .unwrap()
                .contains(r#""outcome":"quarantined""#)
            {
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("unremovable scratch must quarantine after exit");
        let next = next.expect("second eligible ticket");
        timeout(Duration::from_secs(15), async {
            loop {
                let inventory = c
                    .service
                    .client
                    .get(c.service.url("/api/runners"))
                    .send()
                    .await
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap();
                let slot = &inventory["runners"][0];
                if slot["quarantined"] == 1 {
                    assert_eq!(slot["available"], true);
                    assert_eq!(slot["reserved"], 0);
                    assert_eq!(slot["capacity"], 1);
                    break;
                }
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("worker must report lost capacity to Hive");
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
        assert!(
            history["attempts"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r["ticketKey"] != next)
        );
    }
    drop(worker);
    let diagnostics = std::fs::read_to_string(root.join("diagnostics")).unwrap();
    let events: Vec<_> = diagnostics
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .map(|e| {
            json!([
                e["event"],
                e["stage"],
                e["outcome"],
                e["status"],
                e["reason"],
                e["capabilities"],
                e["callCount"]
            ])
        })
        .collect();
    let row = attempt
        .ok()
        .flatten()
        .unwrap_or_else(|| panic!("No terminal attempt: {events:?}"));
    assert_eq!(row["ticketKey"], ticket);
    let calls = std::fs::read_to_string(host.join("requests.jsonl")).unwrap();
    let paths = calls
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap()["path"].clone())
        .collect::<Vec<_>>();
    if quarantine {
        assert_eq!(row["status"], "failed");
        assert!(paths.is_empty());
        assert!(!c.service.logs().contains("possibly-delivered"));
        let slot = diagnostics
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|event| event["event"] == "runner.slot" && event["outcome"] == "quarantined")
            .expect("quarantined slot must be visible");
        assert_eq!(slot["level"], "ERROR");
        assert_eq!(slot["freeCount"], 0);
        assert_eq!(slot["reason"], "scratch-unverified");
        return;
    }
    assert_eq!(row["tool"], "ticket_submit", "{} {paths:?}", json!(events));
    assert_eq!(row["status"], "completed");
    if cleanup_fault {
        let slot = diagnostics
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .find(|e| e["event"] == "runner.slot" && e["outcome"] == "quarantined")
            .unwrap();
        assert_eq!(slot["previous"], "cleaning");
        assert_eq!(slot["level"], "ERROR");
        assert_eq!(slot["reason"], "cleanup-failed");
        assert_eq!(slot["freeCount"], 0);
        return;
    }
    let files = c
        .call("Owner", &format!("/{ticket}/attachments"), Value::Null, 200)
        .await;
    let attachments = files["attachments"].as_array().unwrap();
    assert_eq!(attachments.len(), 1, "expected one confirmed CLI upload");
    let id = attachments[0]["id"].as_str().unwrap();
    let response = c
        .send("Owner", &format!("/{ticket}/attachments/{id}"), Value::Null)
        .await;
    assert_eq!(response.bytes().await.unwrap().as_ref(), b"quote");
    assert!(!diagnostics.contains("synthetic-session-fixture"));
    let evidence = c.service.logs();
    let access = evidence
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|e| e["event"] == "secret.access" && e["executionAttemptId"] == row["id"])
        .expect("session grant decision missing from INFO logs");
    assert_eq!(access["bindingId"], secret.to_string());
    assert_eq!(access["bindingVersion"], 1);
    assert!(access["leaseUntil"].is_number() && access["runnerEpoch"].is_number());
    let claim = evidence
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .find(|e| e["event"] == "runtime.claim" && e["executionAttemptId"] == row["id"])
        .unwrap();
    assert_eq!(claim["compatible"], true);
    assert_eq!(claim["keyVersion"], 1);
    assert!(
        diagnostics
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .any(|e| e["event"] == "runner.slot"
                && e["outcome"] == "free"
                && e["reapedCount"].as_u64().is_some_and(|n| n > 0)
                && e["durationMs"].is_number())
    );
    assert_eq!(access["outcome"], "possibly-delivered");
    assert!(!evidence.contains("synthetic-session-fixture") && !evidence.contains("PROJECT_TOKEN"));
    assert!(
        calls
            .lines()
            .any(|line| serde_json::from_str::<Value>(line).unwrap()["sessionVerified"] == true),
        "approved variable unavailable in the native shell"
    );
    assert!(row["costUsd"].as_f64().is_some_and(|v| v > 0.));
    let calls = std::fs::read_to_string(host.join("requests.jsonl")).unwrap();
    let suffix = if harness == "claude" {
        "/v1/messages"
    } else {
        "/responses"
    };
    assert!(
        calls
            .lines()
            .any(|line| serde_json::from_str::<Value>(line).unwrap()["path"]
                .as_str()
                .unwrap()
                .ends_with(suffix)),
        "native CLI must use its own protocol"
    );
    assert!(
        events
            .iter()
            .any(|e| e[0] == "runner.slot" && e[2] == "free")
    );
    assert!(
        calls
            .lines()
            .any(|line| serde_json::from_str::<Value>(line).unwrap()["keyMatched"] == true)
    );
}

#[path = "support/native.rs"]
mod native;
