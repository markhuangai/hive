#[path = "support/native.rs"]
mod native;
mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use workflow::Company;

#[tokio::test]
async fn only_current_work_handlers_and_owner_can_read_handoffs() {
    let c = Company::new().await;
    c.create().await;
    let list = "/NS-1/attachments";
    let empty = json!({"attachments":[]});
    assert_eq!(c.call("Owner", list, Value::Null, 200).await, empty);
    assert_eq!(c.send("Rowan", list, Value::Null).await.status(), 403);
    assert_eq!(
        c.send("Rowan", "/NS-99/attachments", Value::Null)
            .await
            .status(),
        403
    );
    assert_eq!(
        c.send("Owner", "/NS-99/attachments", Value::Null)
            .await
            .status(),
        404
    );
    let claim = c.claim("Rowan", "NS-1").await;
    assert_eq!(c.call("Rowan", list, Value::Null, 200).await, empty);
    let args = json!({"ticketKey":"NS-1"});
    assert_eq!(c.mcp("Rowan", "attachment_list", args.clone()).await, empty);
    assert!(
        c.try_mcp("Maya", "attachment_list", args.clone())
            .await
            .is_err()
    );
    c.act("Rowan", "NS-1", "delegate", c.brief(&claim, "Maya"))
        .await;
    assert_eq!(c.send("Rowan", list, Value::Null).await.status(), 403);
    assert!(
        c.try_mcp("Rowan", "attachment_list", args.clone())
            .await
            .is_err()
    );
    assert_eq!(c.send("Maya", list, Value::Null).await.status(), 403);
    c.claim("Maya", "NS-1").await;
    assert_eq!(c.mcp("Maya", "attachment_list", args).await, empty);
}

#[tokio::test]
async fn a_claimed_question_never_grants_attachment_access() {
    let c = Company::new().await;
    let key = c.assign("Ada").await;
    let claim = c.claim("Ada", &key).await;
    let q = c
        .act(
            "Ada",
            &key,
            "question",
            json!({"expectedAttemptId":claim["executionAttemptId"],
        "targetAgentId":c.ids["Ben"],"questionPrompt":"Total?","blocking":true}),
        )
        .await;
    c.act(
        "Avery",
        &key,
        "dispatch",
        json!({"assistanceRequestId":q["assistanceRequestId"]}),
    )
    .await;
    c.claim("Maya", "FIN-1").await;
    for who in ["Maya", "Owner"] {
        assert_eq!(
            c.send(who, "/FIN-1/attachments", Value::Null)
                .await
                .status(),
            403
        );
    }
    assert!(
        c.try_mcp("Maya", "attachment_list", json!({"ticketKey":"FIN-1"}))
            .await
            .is_err()
    );
}

#[path = "support/provider.rs"]
pub mod provider;
use provider::{Runner, edit, state};
#[path = "support/runtime_authority.rs"]
mod runtime_authority;
use std::{path::Path, process::Command, time::Duration};
use uuid::Uuid;

fn backup(source: &Path, output: &Path) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_hive"))
        .arg("backup")
        .arg("--data-dir")
        .arg(source)
        .arg("--output")
        .arg(output)
        .output()
        .unwrap()
}

#[tokio::test]
async fn published_workspace_file_survives_handoff_review_and_verified_backup() {
    let mut c = Company::new().await;
    let mut runner = Runner::start();
    let ready = runner.read();
    let dir = Path::new(ready["env"]["HIVE_SOCKET_DIR"].as_str().unwrap());
    let root = tempfile::tempdir_in(std::fs::canonicalize("target").unwrap()).unwrap();
    let mut env: std::collections::HashMap<String, String> =
        serde_json::from_value(ready["env"].clone()).unwrap();
    env.insert(
        "HIVE_WORKER_SOCKET".into(),
        root.path().join("worker.sock").display().to_string(),
    );
    env.insert("HIVE_BUILD_REVISION".into(), "local-test".into());
    c.service.restart_with(&env).await;
    c.create().await;
    let marker = Uuid::new_v4().to_string();
    let op = Uuid::new_v4();
    let content = format!("estimate-{marker}");
    let publish =
        json!({"tool":"attachment_publish","input":{"operationId":op,"path":"quote.txt"}});
    let steps = json!([
        {"tool":"exec_command","input":{"cmd":format!("printf %s {content} > quote.txt")}},
        publish, publish,
        {"tool":"ticket_progress","input":{"ticketKey":"$ticketKey","operationId":"$operationId","expectedAttemptId":"$claimId","completed":"Calculated the estimate","next":"Review the quote"}},
        {"tool":"ticket_delegate","input":{"operationId":"$operationId","ticketKey":"$ticketKey",
            "expectedAttemptId":"$claimId","recipientId":c.ids["Maya"],"expectedRevision":"$orgRevision",
            "expectedActivityCount":"$activityCount","expectedMessageCount":"$messageCount",
            "title":"Estimate","outcome":"Review the estimate","context":"See attached figures"}}
    ]);
    std::fs::write(dir.join("script.json"), steps.to_string()).unwrap();
    let key = Uuid::new_v4();
    let conn = Uuid::new_v4();
    for change in [
        runner.envelope(&state(&c).await, key, None, 1),
        json!({"kind":"connection","id":conn,"provider":"openai","protocol":"responses","name":"Company","baseUrl":ready["url"],"enabled":true,"sharedKeyId":key}),
        json!({"kind":"approve","id":key,"connectionId":conn,"destinationRevision":2}),
        json!({"kind":"grant","id":key,"agentId":c.ids["Rowan"],"grant":true}),
        json!({"kind":"price","connectionId":conn,"model":"gpt-5.4","rates":{"input":0,"output":0}}),
        json!({"kind":"binding","harness":"codex","agentId":c.ids["Rowan"],"connectionId":conn,"keyId":key,"model":"gpt-5.4","maxTurns":6,"seconds":45,"budget":1,"enabled":true}),
    ] {
        edit(&c, change, 200).await;
    }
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
    let codex=std::fs::canonicalize("../runners/claude/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex").unwrap();
    let worker = native::Worker::start(
        root.path(),
        registration["token"].as_str().unwrap(),
        "codex",
        &codex,
    );
    runtime_authority::approve(
        &c,
        registration["id"].as_str().unwrap(),
        &c.ids["Rowan"],
        "codex",
    )
    .await;
    let run = tokio::time::timeout(Duration::from_secs(40), async {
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
            let row = &history["attempts"][0];
            if matches!(
                row["status"].as_str(),
                Some("completed" | "failed" | "uncertain" | "cancelled")
            ) {
                break row.clone();
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(run["tool"], "ticket_delegate", "{:?}", run["reason"]);
    drop(worker);
    assert!(
        std::fs::read_to_string(root.path().join("diagnostics"))
            .unwrap()
            .lines()
            .any(|line| line.contains(r#""outcome":"free""#))
    );
    edit(&c, json!({"kind":"off","agentId":c.ids["Rowan"]}), 200).await;
    c.service.restart().await;
    let files = c.call("Owner", "/NS-1/attachments", Value::Null, 200).await;
    assert_eq!(files["attachments"].as_array().unwrap().len(), 1);
    let file = &files["attachments"][0];
    let id = file["id"].as_str().unwrap();
    let path = format!("/NS-1/attachments/{id}");
    assert_eq!(file["name"], "quote.txt");
    assert_eq!(file["size"], content.len());
    assert!(file.get("data").is_none());
    assert_eq!(c.send("Rowan", &path, Value::Null).await.status(), 403);
    assert_eq!(c.send("Maya", &path, Value::Null).await.status(), 403);
    let claim = c.claim("Maya", "NS-1").await;
    assert_eq!(claim["progress"]["completed"], "Calculated the estimate");
    for who in ["Maya", "Owner"] {
        let response = c.send(who, &path, Value::Null).await;
        assert_eq!(response.status(), 200);
        assert_eq!(
            response.headers()["content-type"],
            "application/octet-stream"
        );
        assert_eq!(
            response.headers()["content-disposition"],
            "attachment; filename=\"quote.txt\""
        );
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert!(response.bytes().await.unwrap().as_ref() == content.as_bytes());
    }
    let read = json!({"ticketKey":"NS-1","attachmentId":id,"length":8});
    assert_eq!(
        c.mcp("Maya", "attachment_read", read.clone()).await["content"],
        "estimate"
    );
    assert!(
        c.try_mcp("Rowan", "attachment_read", read.clone())
            .await
            .is_err()
    );
    for offset in [content.len() + 1, usize::MAX] {
        let mut range = read.clone();
        range["offset"] = json!(offset);
        assert!(c.try_mcp("Maya", "attachment_read", range).await.is_err());
    }
    assert!(
        c.try_mcp(
            "Maya",
            "attachment_copy",
            json!({"path":"local","attachmentId":id})
        )
        .await
        .is_err()
    );
    let child = c.act("Maya", "NS-1", "child", c.brief(&claim, "Ben")).await;
    let child_key = child["ticket"]["key"].as_str().unwrap();
    assert_ne!(child_key, "NS-1");
    assert_eq!(
        c.send(
            "Owner",
            &format!("/{child_key}/attachments/{id}"),
            Value::Null
        )
        .await
        .status(),
        404
    );
    let review=c.act("Maya","NS-1","submit",json!({"expectedAttemptId":claim["executionAttemptId"],"result":"Complete","evidence":[{"kind":"note","body":"Read the estimate"}]})).await;
    assert_eq!(c.send("Maya", &path, Value::Null).await.status(), 403);
    c.act(
        "Rowan",
        "NS-1",
        "review_start",
        json!({"expectedRevisionId":review["revisionId"],"expectedRevisionNumber":1}),
    )
    .await;
    assert_eq!(
        c.mcp("Rowan", "attachment_read", read).await["content"],
        "estimate"
    );
    let logs = c.service.logs();
    assert!(logs.contains("ticket.attachment") && logs.contains("\"replayed\":true"));
    assert!(!logs.contains(&marker) && !logs.contains("quote.txt"));
    let temp = tempfile::tempdir().unwrap();
    let snapshot = temp.path().join("valid");
    let source = c.service.directory.path();
    let result = backup(source, &snapshot);
    assert!(result.status.success());
    let proof = serde_json::from_slice::<Value>(&result.stdout).unwrap();
    let restored = tempfile::tempdir().unwrap();
    let restore = Command::new(env!("CARGO_BIN_EXE_hive"))
        .args(["restore", "--data-dir"])
        .arg(restored.path())
        .arg("--input")
        .arg(&snapshot)
        .arg("--manifest-sha256")
        .arg(proof["manifestSha256"].as_str().unwrap())
        .output()
        .unwrap();
    assert!(restore.status.success());
    let open = |path: &Path| {
        sqlx::SqlitePool::connect_with(
            sqlx::sqlite::SqliteConnectOptions::new().filename(path.join("hive.sqlite3")),
        )
    };
    let db = open(restored.path()).await.unwrap();
    let bytes: Vec<u8> =
        sqlx::query_scalar("SELECT data FROM ticket_attachments,hive_runtime WHERE paused=1")
            .fetch_one(&db)
            .await
            .unwrap();
    assert!(bytes == content.as_bytes());
    let progress: Value = sqlx::query_scalar("SELECT data FROM work_progress")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(progress["completed"], "Calculated the estimate");
    db.close().await;
    let db = open(source).await.unwrap();
    sqlx::query("UPDATE work_progress SET data=json_set(data,'$.attachmentIds',json_array(?))")
        .bind(Uuid::new_v4().to_string())
        .execute(&db)
        .await
        .unwrap();
    let invalid = backup(source, &temp.path().join("missing-receipt"));
    assert!(
        !invalid.status.success(),
        "backup must reject unconfirmed progress files"
    );
    assert!(String::from_utf8_lossy(&invalid.stderr).contains("invalid-order-or-relationship"));
    sqlx::query("UPDATE work_progress SET data=?")
        .bind(progress)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("UPDATE ticket_attachments SET data=zeroblob(size)")
        .execute(&db)
        .await
        .unwrap();
    db.close().await;
    assert_eq!(c.send("Owner", &path, Value::Null).await.status(), 500);
    assert!(
        !backup(source, &temp.path().join("corrupt"))
            .status
            .success(),
        "backup must verify the content digest"
    );
}

#[tokio::test]
async fn work_progress_replays_only_for_the_current_claim_and_survives_restart() {
    let mut c = Company::new().await;
    let key = c.assign("Ben").await;
    let claim = c.claim("Ben", &key).await;
    let path = format!("/{key}/progress");
    let mut input = json!({"operationId":uuid::Uuid::new_v4(),"expectedAttemptId":claim["executionAttemptId"],"completed":"Checked sources","next":"Calculate quote","attachmentIds":[]});
    let first = c.act("Ben", &key, "progress", input.clone()).await;
    assert_eq!(first["ticket"], claim["ticket"]);
    assert_eq!(first["progress"]["next"], "Calculate quote");
    let replay = c.act("Ben", &key, "progress", input.clone()).await;
    assert_eq!(replay["outcome"], "replayed");
    assert_eq!(first["progress"], replay["progress"]);
    input["next"] = json!("Changed");
    assert_eq!(c.send("Ben", &path, input.clone()).await.status(), 409);
    input["operationId"] = json!(uuid::Uuid::new_v4());
    input["attachmentIds"] = json!([uuid::Uuid::new_v4()]);
    assert_eq!(c.send("Ben", &path, input.clone()).await.status(), 409);
    assert!(!c.send("Maya", &path, input).await.status().is_success());
    c.service.restart_with(&Default::default()).await;
    assert_eq!(c.get("Owner", &key).await["progress"], first["progress"]);
}

#[tokio::test]
async fn delegated_output_requires_a_confirmed_file_before_review() {
    let c = Company::new().await;
    c.create().await;
    let claim = c.claim("Rowan", "NS-1").await;
    let mut brief = c.brief(&claim, "Maya");
    brief["requiredFiles"] = json!(["quote.txt"]);
    c.act("Rowan", "NS-1", "delegate", brief).await;
    let claim = c.claim("Maya", "NS-1").await;
    assert_eq!(
        claim["ticket"]["brief"]["requiredFiles"],
        json!(["quote.txt"])
    );
    let brief = c
        .mcp(
            "Maya",
            "ticket_read",
            json!({"ticketKey":"NS-1","historyPage":0}),
        )
        .await;
    assert_eq!(brief["latestDelegation"]["context"], "Forecast experience");
    let submission = json!({"expectedAttemptId":claim["executionAttemptId"],"result":"Finished","evidence":[{"kind":"note","body":"Reviewed"}]});
    let rejected = c.call("Maya", "/NS-1/submit", submission, 409).await;
    assert_eq!(rejected["code"], "attachment-unconfirmed");
    assert_eq!(
        c.get("Owner", "NS-1").await["ticket"]["state"],
        claim["ticket"]["state"]
    );
    let request = c
        .act(
            "Maya",
            "NS-1",
            "clarify",
            json!({
                "expectedAttemptId":claim["executionAttemptId"], "routeKind":"escalation",
                "question":"The quote cannot be verified. How should we proceed?", "blocking":true
            }),
        )
        .await;
    let manager = c
        .act(
            "Rowan",
            "NS-1",
            "clarification_claim",
            json!({
                "clarificationId":request["clarificationId"]
            }),
        )
        .await;
    assert!(manager["executionAttemptId"].is_string());
}

#[tokio::test]
async fn ticket_history_pages_preserve_opening_and_recheck_access() {
    let c = Company::new().await;
    c.create().await;
    for n in 1..=10 {
        c.act(
            "Owner",
            "NS-1",
            "messages",
            json!({"body":format!("Direction {n}")}),
        )
        .await;
    }
    let read = |page| json!({"ticketKey":"NS-1","historyPage":page});
    let latest = c.mcp("Rowan", "ticket_read", read(0)).await;
    assert_eq!(latest["openingRequest"]["body"], "Quote request");
    assert_eq!(latest["latestOwnerDirection"]["body"], "Direction 10");
    assert_eq!(latest["messages"].as_array().unwrap().len(), 8);
    assert_eq!(latest["messages"][7]["body"], "Direction 10");
    assert_eq!(latest["nextHistoryPage"], 1);
    let earlier = c.mcp("Rowan", "ticket_read", read(1)).await;
    assert_eq!(earlier["messages"].as_array().unwrap().len(), 3);
    assert_eq!(earlier["messages"][2]["body"], "Direction 2");
    assert!(earlier["nextHistoryPage"].is_null());
    assert!(c.try_mcp("Ben", "ticket_read", read(1)).await.is_err());
}
