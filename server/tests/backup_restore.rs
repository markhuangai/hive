#[path = "support/native.rs"]
mod native;
#[path = "support/provider.rs"]
mod provider;
use provider::{Runner, edit, state};
use std::collections::HashMap;
use uuid::Uuid;
mod support;
#[path = "support/workflow.rs"]
pub mod workflow;

use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
};
use workflow::Company;

fn cli(action: &str, dir: &Path, args: &[&str], input: &str) -> Output {
    cli_with(action, dir, args, input, &HashMap::new())
}
fn cli_with(
    action: &str,
    dir: &Path,
    args: &[&str],
    input: &str,
    env: &HashMap<String, String>,
) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_hive"))
        .envs(env)
        .args([action, "--data-dir"])
        .arg(dir)
        .args(args)
        .env("HIVE_LOG", "info")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if !input.is_empty() {
        writeln!(child.stdin.take().unwrap(), "{input}").unwrap();
    }
    child.wait_with_output().unwrap()
}

fn backup(source: &Path, path: &Path) -> String {
    let result = cli("backup", source, &["--output", path.to_str().unwrap()], "");
    assert!(
        result.status.success(),
        "an online backup must succeed while Hive serves the company"
    );
    let manifest: Value =
        serde_json::from_slice(&fs::read(path.join("manifest.json")).unwrap()).unwrap();
    assert!(manifest["cutoff"].is_number());
    let proof: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(proof["snapshotId"], manifest["snapshotId"]);
    proof["manifestSha256"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn online_backup_preserves_an_approved_answer_and_rejects_old_access() {
    let mut c = Company::new().await;
    let key = c.assign("Ada").await;
    let a = c.claim("Ada", &key).await;
    let q = c
        .act(
            "Ada",
            &key,
            "question",
            json!({
                "expectedAttemptId":a["executionAttemptId"], "targetAgentId":c.ids["Ben"],
                "questionPrompt":"Estimate?", "blocking":true
            }),
        )
        .await;
    c.act(
        "Avery",
        &key,
        "dispatch",
        json!({"assistanceRequestId":q["assistanceRequestId"]}),
    )
    .await;
    c.handoff("Maya", "FIN-1", "Ben").await;
    let b = c.claim("Ben", "FIN-1").await;
    let revision = c.act("Ben","FIN-1","submit",json!({
        "expectedAttemptId":b["executionAttemptId"],"result":"17",
        "evidence":[{"kind":"note","body":"Private worksheet"},{"kind":"link","url":"https://example.org/worksheet","label":"Worksheet"}]
    })).await;
    let mut review =
        json!({"expectedRevisionId":revision["revisionId"],"expectedRevisionNumber":1});
    let start = c.act("Maya", "FIN-1", "review_start", review.clone()).await;
    let pending = tempfile::tempdir().unwrap();
    let private_snapshot = pending.path().join("before-review");
    let pending_digest = backup(c.service.directory.path(), &private_snapshot);
    let paused = tempfile::tempdir().unwrap();
    checked(restore(paused.path(), &private_snapshot, &pending_digest));
    let private = database(paused.path()).await;
    let question: (String, String, String, i64) = sqlx::query_as(
        "SELECT parent.status,r.id,a.attempt_id,(SELECT count(*) FROM deliveries)
         FROM tickets t JOIN tickets parent ON parent.id=t.parent_id
         JOIN revisions r ON r.ticket_id=t.id JOIN ticket_actions a ON a.id=r.id
         JOIN ticket_blockers b ON b.ticket_id=parent.id AND b.resolved_ms IS NULL
         WHERE t.ticket_key='FIN-1' AND t.status='in-review' AND a.kind='review'",
    )
    .fetch_one(&private)
    .await
    .unwrap();
    assert_eq!(question.0, "waiting");
    assert_eq!(question.1, revision["revisionId"]);
    assert_eq!(question.2, start["executionAttemptId"]);
    assert_eq!(question.3, 0);
    private.close().await;
    review["expectedReviewAttemptId"] = start["executionAttemptId"].clone();
    review["decision"] = json!("approve");
    c.act("Maya", "FIN-1", "review_decide", review).await;
    let before = c.get("Owner", &key).await;
    assert_eq!(before["deliveries"].as_array().unwrap().len(), 1);
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("company");
    let digest = backup(c.service.directory.path(), &snapshot);
    let next = c.create().await;
    assert_eq!(next["ticket"]["key"], "NS-2");
    c.service.stop();
    let restored = tempfile::tempdir().unwrap();
    let args = [
        "--input",
        snapshot.to_str().unwrap(),
        "--manifest-sha256",
        &digest,
    ];
    let result = cli("restore", restored.path(), &args, "");
    assert!(result.status.success());
    let original = std::mem::replace(&mut c.service.directory, restored);
    let password = uuid::Uuid::new_v4().to_string();
    let recovered = cli("recover-owner", c.service.directory.path(), &[], &password);
    assert!(recovered.status.success());
    c.service.restart().await;
    assert_eq!(
        c.service
            .client
            .get(c.service.url("/api/organization"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(c.send("Rowan", "/NS-1", Value::Null).await.status(), 401);
    assert_eq!(
        c.service
            .post("/api/sign-in", json!({"password":support::test_password()}))
            .await
            .status(),
        401
    );
    assert_eq!(
        c.service
            .post("/api/sign-in", json!({"password":password}))
            .await
            .status(),
        200
    );
    assert_eq!(c.get("Owner", &key).await, before);
    assert!(
        c.send("Owner", "/NS-2", Value::Null)
            .await
            .status()
            .is_client_error()
    );
    assert!(original.path().join("hive.sqlite3").exists());
    assert!(!c.service.logs().contains("Private worksheet"));
}

fn checked(output: Output) -> Vec<u8> {
    let reasons: Vec<String> = String::from_utf8_lossy(&output.stderr)
        .lines()
        .filter_map(|line| {
            let event = serde_json::from_str::<Value>(line).ok()?;
            event["reason"].as_str().map(str::to_owned)
        })
        .collect();
    assert!(output.status.success(), "CLI rejected command {reasons:?}");
    output.stdout
}

fn rejected(output: Output, reason: &str) {
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).lines().any(|line| {
            serde_json::from_str::<Value>(line).is_ok_and(|e| e["reason"] == reason)
        }),
        "expected rejection reason {reason}"
    );
}

fn restore(destination: &Path, snapshot: &Path, digest: &str) -> Output {
    cli(
        "restore",
        destination,
        &[
            "--input",
            snapshot.to_str().unwrap(),
            "--manifest-sha256",
            digest,
        ],
        "",
    )
}

fn source_report(dir: &Path, snapshot: &Path, digest: &str, report: &Path) -> Output {
    cli(
        "source-report",
        dir,
        &[
            "--input",
            snapshot.to_str().unwrap(),
            "--manifest-sha256",
            digest,
            "--output",
            report.to_str().unwrap(),
        ],
        "",
    )
}

fn reconcile(dir: &Path, report: &Path, digest: &str, password: &str) -> Output {
    reconcile_with(dir, report, digest, password, &HashMap::new())
}

fn reconcile_with(
    dir: &Path,
    report: &Path,
    digest: &str,
    password: &str,
    env: &HashMap<String, String>,
) -> Output {
    cli_with(
        "reconcile",
        dir,
        &[
            "--report",
            report.to_str().unwrap(),
            "--report-sha256",
            digest,
            "--source-isolated",
            "--effects-settled",
            "--confirm-access",
        ],
        password,
        env,
    )
}

fn resume(dir: &Path, digest: &str, password: &str) -> Output {
    cli("resume", dir, &["--report-sha256", digest], password)
}

fn sha(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

async fn database(dir: &Path) -> sqlx::SqlitePool {
    sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(dir.join("hive.sqlite3"))
            .create_if_missing(false),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn pausing_and_restoring_invalidate_remote_workers() {
    let mut c = Company::new().await;
    let mut r = Runner::start();
    let ready = r.read();
    c.service
        .restart_with(&serde_json::from_value(ready["env"].clone()).unwrap())
        .await;
    let secret = Uuid::new_v4();
    edit(&c, r.environment(&state(&c).await, secret, 1), 200).await;
    let runner = Uuid::new_v4();
    let dir = c.service.directory.path().to_owned();
    let pool = database(&dir).await;
    let invalid = tempfile::tempdir().unwrap();
    sqlx::query("UPDATE environment_secrets SET recovery_key_id='mismatch'")
        .execute(&pool)
        .await
        .unwrap();
    rejected(
        cli(
            "backup",
            &dir,
            &["--output", invalid.path().join("wrong").to_str().unwrap()],
            "",
        ),
        "invalid-order-or-relationship",
    );
    sqlx::query(
        "UPDATE environment_secrets SET recovery_key_id=(SELECT recovery_key_id FROM hive_runtime)",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO remote_runners(id,name,token_digest,instance,epoch,lease_until) VALUES(?, 'Worker',randomblob(32),?,1,unixepoch()+60)")
        .bind(runner.to_string()).bind(Uuid::new_v4().to_string()).execute(&pool).await.unwrap();
    edit(&c,json!({"kind":"environmentGrant","agentId":c.ids["Ben"],"runnerId":runner,"id":secret,"variable":"PROJECT_TOKEN","grant":true}),200).await;
    pool.close().await;
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("before");
    let digest = backup(&dir, &snapshot);
    c.service.stop();
    checked(source_report(
        &dir,
        &snapshot,
        &digest,
        &tmp.path().join("report.json"),
    ));
    let restored = tempfile::tempdir().unwrap();
    checked(restore(restored.path(), &snapshot, &digest));
    for path in [dir.as_path(), restored.path()] {
        let db = database(path).await;
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM environment_grants")
                .fetch_one(&db)
                .await
                .unwrap(),
            0
        );
        assert!(sqlx::query_scalar::<_,bool>("SELECT token_digest IS NULL AND instance IS NULL AND epoch=2 AND lease_until=0 FROM remote_runners").fetch_one(&db).await.unwrap());
        db.close().await;
    }
    let target = restored.path();
    let report = tmp.path().join("report.json");
    let proof = sha(&fs::read(&report).unwrap());
    let password = Uuid::new_v4().to_string();
    checked(cli("recover-owner", target, &[], &password));
    checked(cli(
        "reconcile",
        target,
        &[
            "--report",
            report.to_str().unwrap(),
            "--report-sha256",
            &proof,
            "--source-isolated",
            "--effects-settled",
            "--disable-providers",
        ],
        &password,
    ));
    let db = database(target).await;
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT recovery_key_id IS NULL FROM hive_runtime")
            .fetch_one(&db)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn restore_preserves_admission_and_execution_denials_as_distinct_tool_outcomes() {
    let company = Company::new().await;
    company.create().await;
    let source = company.service.directory.path();
    let db = database(source).await;
    let agent = &company.ids["Rowan"];
    let id = Uuid::new_v4().to_string();
    let audit = "SELECT call_id,decision,outcome,reason FROM tool_calls ORDER BY tool";
    let policy = json!({"files":"read_write","web":"allowlist","hosts":["localhost"],"shell":"off","commands":[]});
    sqlx::query("INSERT INTO tool_policies(id,agent_id,policy) VALUES(?,?,?)")
        .bind(format!("agent:{agent}"))
        .bind(agent)
        .bind(policy)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO runtime_attempts
        (id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,status,
         reason,operation_id,started_at,lease_until,config,generation)
        SELECT ?,installation_id,?,'NS-1',?,'assignment',?,1,'failed','no-submission',?,1,1,
         json_object('model','model-a','connectionId',?),1 FROM hive_runtime",
    )
    .bind(&id)
    .bind(agent)
    .bind(&id)
    .bind(&id)
    .bind(&id)
    .bind(Uuid::new_v4().to_string())
    .execute(&db)
    .await
    .unwrap();
    for (tool, target, mode, decision, outcome, reason) in [
        (
            "file_write",
            "workspace-file",
            "file",
            "allow",
            "completed",
            "ok",
        ),
        (
            "file_read",
            "workspace-file",
            "file",
            "deny",
            "denied",
            "path-escape",
        ),
        (
            "web_read",
            "http-document",
            "web",
            "allow",
            "denied",
            "non-public-address",
        ),
    ] {
        sqlx::query("INSERT INTO tool_calls(call_id,attempt_id,tool,target,mode,decision,outcome,reason) VALUES(?,?,?,?,?,?,?,?)")
            .bind(Uuid::new_v4().to_string()).bind(&id).bind(tool).bind(target).bind(mode)
            .bind(decision).bind(outcome).bind(reason).execute(&db).await.unwrap();
    }
    type Receipt = (String, String, String, String);
    let original: Vec<Receipt> = sqlx::query_as(audit).fetch_all(&db).await.unwrap();
    assert_eq!(
        original
            .iter()
            .map(|(_, d, o, r)| (d.as_str(), o.as_str(), r.as_str()))
            .collect::<Vec<_>>(),
        [
            ("deny", "denied", "path-escape"),
            ("allow", "completed", "ok"),
            ("allow", "denied", "non-public-address")
        ]
    );
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("audit");
    let digest = backup(source, &snapshot);
    let target = tempfile::tempdir().unwrap();
    checked(restore(target.path(), &snapshot, &digest));
    let restored = database(target.path()).await;
    assert_eq!(
        sqlx::query_as::<_, Receipt>(audit)
            .fetch_all(&restored)
            .await
            .unwrap(),
        original
    );
    let policy = "SELECT policy FROM tool_policies WHERE agent_id IS NOT NULL";
    assert_eq!(
        sqlx::query_scalar::<_, String>(policy)
            .fetch_one(&restored)
            .await
            .unwrap(),
        sqlx::query_scalar::<_, String>(policy)
            .fetch_one(&db)
            .await
            .unwrap()
    );
    sqlx::query("UPDATE OR IGNORE tool_calls SET call_id=NULL")
        .execute(&restored)
        .await
        .unwrap();
    let missing_ids: i64 =
        sqlx::query_scalar("SELECT count(*) FROM tool_calls WHERE call_id IS NULL")
            .fetch_one(&restored)
            .await
            .unwrap();
    assert_eq!(missing_ids, 0);
    restored.close().await;
    sqlx::query("UPDATE tool_calls SET outcome='completed' WHERE decision='deny'")
        .execute(&db)
        .await
        .unwrap();
    rejected(
        cli(
            "backup",
            source,
            &["--output", tmp.path().join("invalid").to_str().unwrap()],
            "",
        ),
        "invalid-order-or-relationship",
    );
    db.close().await;
}

#[tokio::test]
async fn reconciliation_does_not_copy_a_later_native_approval() {
    let mut c = Company::new().await;
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("before");
    let target = tempfile::tempdir().unwrap();
    let report = tmp.path().join("cutover.json");
    let digest = backup(c.service.directory.path(), &snapshot);
    let saved = c
        .service
        .post(
            "/api/tool-policy",
            json!({"operationId":Uuid::new_v4(),"expectedRevision":0,
        "instance":true,"nativeAllowed":true}),
        )
        .await;
    assert_eq!(saved.status(), 200);
    let state = c
        .service
        .client
        .get(c.service.url("/api/tool-policy"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(state["revision"], 1);
    c.service.stop();
    checked(source_report(
        c.service.directory.path(),
        &snapshot,
        &digest,
        &report,
    ));
    checked(restore(target.path(), &snapshot, &digest));
    let password = Uuid::new_v4().to_string();
    checked(cli("recover-owner", target.path(), &[], &password));
    checked(reconcile(
        target.path(),
        &report,
        &sha(&fs::read(&report).unwrap()),
        &password,
    ));
    let pool = database(target.path()).await;
    let policy: Value = sqlx::query_scalar("SELECT policy FROM tool_policies WHERE id='instance'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(state["instance"]["nativeAllowed"], true);
    assert_eq!(policy["shell"], "off");
    assert!(
        !sqlx::query_scalar::<_, bool>(
            "SELECT native_allowed FROM tool_policies WHERE id='instance'"
        )
        .fetch_one(&pool)
        .await
        .unwrap()
    );
}

#[tokio::test]
async fn failed_report_staging_preserves_source_access() {
    let mut c = Company::new().await;
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("before");
    let digest = backup(c.service.directory.path(), &snapshot);
    c.service.stop();
    rejected(
        source_report(
            c.service.directory.path(),
            &snapshot,
            &digest,
            &tmp.path().join("missing/report.json"),
        ),
        "missing-input",
    );
    c.service.restart().await;
    assert_eq!(state(&c).await["paused"], false);
    c.create().await;
    c.claim("Rowan", "NS-1").await;
}

#[tokio::test]
async fn owner_reviews_later_effects_in_each_direction_before_resuming() {
    let mut c = Company::new().await;
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("before");
    let target = tempfile::tempdir().unwrap();
    let report = tmp.path().join("cutover.json");
    c.create().await;
    let original = c.get("Owner", "NS-1").await;
    let password = uuid::Uuid::new_v4().to_string();
    let digest = backup(c.service.directory.path(), &snapshot);
    let database_hash = sha(&fs::read(snapshot.join("hive.sqlite3")).unwrap());
    let later = c.create().await;
    rejected(
        source_report(c.service.directory.path(), &snapshot, &digest, &report),
        "stop-hive-before-recovery",
    );
    checked(restore(target.path(), &snapshot, &digest));
    rejected(
        cli("serve", target.path(), &["--listen", "127.0.0.1:0"], ""),
        "recover-owner-required",
    );
    rejected(
        cli(
            "recover-owner",
            target.path(),
            &[],
            support::test_password(),
        ),
        "choose-a-new-password",
    );
    checked(cli("recover-owner", target.path(), &[], &password));
    rejected(
        cli("recover-owner", target.path(), &[], &password),
        "owner-already-recovered",
    );
    rejected(
        resume(target.path(), &digest, &password),
        "reconcile-before-resume",
    );
    c.service.stop();
    let source = std::mem::replace(&mut c.service.directory, target);
    let reply: Value = serde_json::from_slice(&checked(source_report(
        source.path(),
        &snapshot,
        &digest,
        &report,
    )))
    .unwrap();
    let proof = sha(&fs::read(&report).unwrap());
    assert_eq!(reply["reportSha256"], proof);
    let details: Value = serde_json::from_slice(&fs::read(&report).unwrap()).unwrap();
    assert!(
        details["receipts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item[2] == later["ticket"]["id"])
    );
    assert!(details["lastSequence"].as_i64() > details["cutoff"].as_i64());
    c.service.restart().await;
    assert_eq!(
        c.service
            .post("/api/sign-in", json!({"password":password}))
            .await
            .status(),
        200
    );
    assert_eq!(
        c.call("Owner", "", json!({"body":"Still paused"}), 409)
            .await["code"],
        "paused"
    );
    let mut results = Vec::new();
    for (path, input) in [
        (
            "/api/organization",
            json!({"expectedRevision":c.revision,
            "change":{"kind":"profile","agentId":c.ids["Ben"],"managerId":c.ids["Maya"],
            "role":"","responsibilities":"Forecasts","scale":3}}),
        ),
        ("/api/credential", json!({"operationId":Uuid::new_v4()})),
        (
            "/api/agent-credential",
            json!({"agentId":c.ids["Ada"],"operationId":Uuid::new_v4()}),
        ),
    ] {
        let response = c
            .service
            .client
            .post(c.service.url(path))
            .header("Origin", &c.service.base)
            .header(
                "x-operation-id",
                input["operationId"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| Uuid::new_v4().to_string()),
            )
            .json(&input)
            .send()
            .await
            .unwrap();
        results.push((
            response.status().as_u16(),
            response.json::<Value>().await.unwrap()["code"].clone(),
        ));
    }
    assert_eq!(results, vec![(409, json!("paused")); 3]);
    c.service.stop();
    let restored = c.service.directory.path();
    rejected(
        reconcile(restored, &report, &proof, support::test_password()),
        "owner-authentication-failed",
    );
    rejected(
        reconcile(restored, &report, &digest, &password),
        "document-checksum-mismatch",
    );
    checked(reconcile(restored, &report, &proof, &password));
    rejected(
        resume(restored, &digest, &password),
        "reconcile-before-resume",
    );
    checked(resume(restored, &proof, &password));
    rejected(
        resume(restored, &proof, &password),
        "installation-not-paused",
    );
    c.service.restart().await;
    assert_eq!(c.get("Owner", "NS-1").await, original);
    assert_eq!(c.create().await["ticket"]["key"], "NS-2");
    let restored_work = c.create().await;
    c.service.stop();
    let reverse = tmp.path().join("switchback.json");
    checked(source_report(
        c.service.directory.path(),
        &snapshot,
        &digest,
        &reverse,
    ));
    let reverse_bytes = fs::read(&reverse).unwrap();
    let reverse_doc: Value = serde_json::from_slice(&reverse_bytes).unwrap();
    assert!(
        reverse_doc["receipts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item[2] == restored_work["ticket"]["id"])
    );
    let second = sha(&reverse_bytes);
    rejected(
        reconcile(source.path(), &report, &proof, support::test_password()),
        "stale-or-incomplete-source-report",
    );
    checked(reconcile(
        source.path(),
        &reverse,
        &second,
        support::test_password(),
    ));
    checked(resume(source.path(), &second, support::test_password()));
    assert_eq!(
        sha(&fs::read(snapshot.join("hive.sqlite3")).unwrap()),
        database_hash
    );
    assert_eq!(
        sha(&fs::read(snapshot.join("manifest.json")).unwrap()),
        digest
    );
}

#[tokio::test]
async fn invalid_sources_and_partial_or_tampered_snapshots_leave_the_target_untouched() {
    let c = Company::new().await;
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("before");
    let target = tempfile::tempdir().unwrap();
    let bad = tmp.path().join("invalid");
    rejected(
        cli(
            "backup",
            target.path(),
            &["--output", bad.to_str().unwrap()],
            "",
        ),
        "missing-input",
    );
    assert!(!bad.exists());
    let id = Uuid::new_v4();
    edit(
        &c,
        json!({"kind":"connection","id":id,"name":"Price check","baseUrl":"https://example.org/v1","provider":"openai","protocol":"responses","enabled":true}),
        200,
    )
    .await;
    edit(
        &c,
        json!({"kind":"price","connectionId":id,"model":"alias","rates":{"input":0,"output":1}}),
        200,
    )
    .await;
    c.create().await;
    let claim = c.claim("Rowan", "NS-1").await;
    c.act(
        "Rowan",
        "NS-1",
        "submit",
        json!({"expectedAttemptId":claim["executionAttemptId"],
        "result":"17","evidence":[{"kind":"note","body":"Protected note"}]}),
    )
    .await;
    let digest = backup(c.service.directory.path(), &snapshot);
    rejected(
        cli(
            "backup",
            c.service.directory.path(),
            &["--output", snapshot.to_str().unwrap()],
            "",
        ),
        "destination-occupied",
    );
    rejected(
        restore(target.path(), &snapshot, "untrusted"),
        "document-checksum-mismatch",
    );
    rejected(
        restore(tmp.path(), &snapshot, &digest),
        "destination-occupied",
    );
    fs::create_dir(&bad).unwrap();
    let manifest = fs::read(snapshot.join("manifest.json")).unwrap();
    let mut info: Value = serde_json::from_slice(&manifest).unwrap();
    info["schemaVersion"] = json!(99);
    let bytes = serde_json::to_vec(&info).unwrap();
    fs::write(bad.join("manifest.json"), &bytes).unwrap();
    rejected(
        restore(target.path(), &bad, &sha(&bytes)),
        "incompatible-snapshot",
    );
    fs::write(bad.join("manifest.json"), &manifest).unwrap();
    rejected(restore(target.path(), &bad, &digest), "missing-input");
    fs::write(bad.join("hive.sqlite3"), [0u8; 16]).unwrap();
    rejected(
        restore(target.path(), &bad, &digest),
        "database-checksum-mismatch",
    );
    for (statement, cause) in [
        ("CREATE TABLE unexpected(value TEXT)", "schema-mismatch"),
        (
            "UPDATE tool_policies SET policy=json_set(policy,'$.web','allowlist') WHERE id='instance'",
            "invalid-tool-policy",
        ),
        (
            "UPDATE model_prices SET custom=json_set(custom,'$.input',-1)",
            "invalid-model-pricing",
        ),
        (
            r#"UPDATE model_prices SET catalog='{"catalogProvider":"vendor","catalogModel":"chat","fetchedAt":1,"rates":{"input":1,"output":-1}}'"#,
            "invalid-model-pricing",
        ),
        (
            "UPDATE _sqlx_migrations SET success=0 WHERE version=1",
            "migration-history-mismatch",
        ),
        (
            "UPDATE ticket_messages SET position=50",
            "invalid-order-or-relationship",
        ),
        (
            "UPDATE revisions SET evidence='[{\"id\":\"ev-9c19c5eb-074c-4e61-8cd9-4dca7497428a\",\"kind\":\"link\",\"label\":\"Bad\",\"url\":\"file:///tmp/unused\"}]'",
            "invalid-stored-evidence",
        ),
        (
            "UPDATE revisions SET evidence='[]'",
            "invalid-order-or-relationship",
        ),
        (
            "UPDATE hive_runtime SET vault_id='unrelated'",
            "snapshot-lineage-mismatch",
        ),
    ] {
        fs::copy(snapshot.join("hive.sqlite3"), bad.join("hive.sqlite3")).unwrap();
        let db = database(&bad).await;
        sqlx::query(statement).execute(&db).await.unwrap();
        db.close().await;
        let mut info: Value = serde_json::from_slice(&manifest).unwrap();
        info["databaseSha256"] = json!(sha(&fs::read(bad.join("hive.sqlite3")).unwrap()));
        let bytes = serde_json::to_vec(&info).unwrap();
        fs::write(bad.join("manifest.json"), &bytes).unwrap();
        rejected(restore(target.path(), &bad, &sha(&bytes)), cause);
        assert_eq!(fs::read_dir(target.path()).unwrap().count(), 0);
    }
    checked(restore(target.path(), &snapshot, &digest));
    assert!(target.path().join("hive.sqlite3").exists());
}

#[tokio::test]
async fn online_snapshot_omits_an_uncommitted_edit_and_preserves_claim_order() {
    let c = Company::new().await;
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("cutoff");
    c.assign("Ben").await;
    let first = c.claim("Ben", "NS-1").await;
    c.assign("Ben").await;
    let db = database(c.service.directory.path()).await;
    let mut writer = db.begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query("UPDATE agents SET scale=3 WHERE id=?")
        .bind(&c.ids["Ben"])
        .execute(&mut *writer)
        .await
        .unwrap();
    backup(c.service.directory.path(), &snapshot);
    writer.commit().await.unwrap();
    let copy = database(&snapshot).await;
    let scale = "SELECT scale FROM agents WHERE id=?";
    assert_eq!(
        sqlx::query_scalar::<_, i64>(scale)
            .bind(&c.ids["Ben"])
            .fetch_one(&copy)
            .await
            .unwrap(),
        2
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(scale)
            .bind(&c.ids["Ben"])
            .fetch_one(&db)
            .await
            .unwrap(),
        3
    );
    let actions:Vec<(String,Option<String>)>=sqlx::query_as("SELECT t.ticket_key,a.attempt_id FROM ticket_actions a JOIN tickets t ON t.id=a.ticket_id WHERE a.actor=? ORDER BY a.ready_ms,t.number")
        .bind(&c.ids["Ben"]).fetch_all(&copy).await.unwrap();
    assert_eq!(
        actions,
        vec![
            (
                "NS-1".into(),
                Some(first["executionAttemptId"].as_str().unwrap().into())
            ),
            ("NS-2".into(), None)
        ]
    );
    copy.close().await;
    db.close().await;
}

#[tokio::test]
async fn restore_cancels_an_interrupted_rotation_before_replay_or_settlement() {
    let mut runner = Runner::start();
    let fixture = runner.read();
    let env: HashMap<String, String> = serde_json::from_value(fixture["env"].clone()).unwrap();
    let mut c = Company::new().await;
    c.service.restart_with(&env).await;
    let initial = state(&c).await;
    let key = Uuid::new_v4();
    let original = runner.envelope(&initial, key, None, 1);
    edit(&c, original.clone(), 200).await;
    let connection = Uuid::new_v4();
    edit(
        &c,
        json!({"kind":"connection","id":connection,"provider":"claude","baseUrl":fixture["url"],
        "enabled":true,"name":"Gateway","sharedKeyId":key}),
        200,
    )
    .await;
    edit(
        &c,
        json!({"kind":"approve","id":key,"connectionId":connection,"destinationRevision":2}),
        200,
    )
    .await;
    let mut rotation = runner.envelope(&initial, key, None, 2);
    rotation["expectedRevision"] = state(&c).await["revision"].clone();
    let operation = rotation["operationId"].as_str().unwrap();
    let receipt = format!("/api/providers/operations/{operation}");
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("pending");
    let report = tmp.path().join("source.json");
    let target = tempfile::tempdir().unwrap();

    // Hold the runner's status connection after Hive commits the pending write.
    let listener = tokio::net::UnixListener::bind(tmp.path().join("runner.sock")).unwrap();
    let mut stalled = env.clone();
    stalled.insert(
        "HIVE_SOCKET_DIR".into(),
        tmp.path().to_str().unwrap().into(),
    );
    c.service.restart_with(&stalled).await;
    let (interrupted, digest) =
        tokio::join!(c.service.post("/api/providers", rotation.clone()), async {
            let (stream, _) =
                tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                    .await
                    .unwrap()
                    .unwrap();
            let digest = backup(c.service.directory.path(), &snapshot);
            drop(stream);
            digest
        });
    assert_eq!(interrupted.status(), 503);
    let check = async |dir: &Path, expected: &str| {
        let pool = database(dir).await;
        let status: String =
            sqlx::query_scalar("SELECT status FROM provider_writes WHERE operation_id=?")
                .bind(operation)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, expected);
        let versions: Vec<(i64, String, bool)> = sqlx::query_as(
            "SELECT version,operation_id,retired FROM provider_versions WHERE key_id=?",
        )
        .bind(key.to_string())
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(versions.len(), 1);
        assert_eq!(versions[0].0, 1);
        assert_eq!(versions[0].1, original["operationId"]);
        assert!(!versions[0].2);
        pool.close().await;
    };
    check(&snapshot, "pending").await;
    c.service.stop();
    let source = std::mem::replace(&mut c.service.directory, target);
    checked(source_report(source.path(), &snapshot, &digest, &report));
    let proof = sha(&fs::read(&report).unwrap());
    let restored = c.service.directory.path();
    checked(restore(restored, &snapshot, &digest));
    check(restored, "cancelled").await;
    let password = Uuid::new_v4().to_string();
    checked(cli("recover-owner", restored, &[], &password));
    checked(reconcile_with(restored, &report, &proof, &password, &env));
    checked(cli_with(
        "resume",
        restored,
        &["--report-sha256", &proof],
        &password,
        &env,
    ));
    c.service.restart_with(&env).await;
    assert_eq!(
        c.service
            .post("/api/sign-in", json!({"password":password}))
            .await
            .status(),
        200
    );
    for response in [
        c.service
            .client
            .get(c.service.url(&receipt))
            .send()
            .await
            .unwrap(),
        c.service.post("/api/providers", rotation.clone()).await,
        c.service.post(&receipt, json!({})).await,
    ] {
        assert_eq!(response.status(), 409);
        assert_eq!(
            response.json::<Value>().await.unwrap()["code"],
            "cancelled-write"
        );
    }
    check(c.service.directory.path(), "cancelled").await;
    let saved = state(&c).await;
    assert_eq!(saved["paused"], false);
    assert_eq!(saved["runnerAvailable"], true);
    assert_eq!(saved["keys"][0]["version"], 1);
    assert_eq!(saved["keys"][0]["revoked"], false);
    assert_eq!(
        fs::metadata(Path::new(&env["HIVE_SOCKET_DIR"]).join("requests.jsonl"))
            .unwrap()
            .len(),
        0
    );
}

#[tokio::test]
async fn later_denials_survive_regrant_rotation_and_destination_reversion() {
    let mut r = Runner::start();
    let fixture = r.read();
    let env = serde_json::from_value(fixture["env"].clone()).unwrap();
    let mut c = Company::new().await;
    c.service.restart_with(&env).await;
    let kai = format!("agent-{}", Uuid::new_v4());
    let add = json!({"expectedRevision":c.revision,"change":{"kind":"sme","name":"Kai",
        "agentId":kai,"managerId":c.ids["Rowan"],"role":"","responsibilities":"Forecast"}});
    assert_eq!(c.service.post("/api/organization", add).await.status(), 200);
    c.ids.insert("Kai", kai);
    c.create().await;
    let claim = c.claim("Rowan", "NS-1").await;
    c.act(
        "Rowan",
        "NS-1",
        "submit",
        json!({"expectedAttemptId":claim["executionAttemptId"],"result":"Forecast",
            "evidence":[{"kind":"note","body":"Reviewed prices"}]}),
    )
    .await;
    let tools = "/api/tool-policy";
    let granted = json!({"operationId":Uuid::new_v4(),"expectedRevision":0,"agentId":c.ids["Rowan"],
        "nativeAllowed":true});
    assert_eq!(c.service.post(tools, granted).await.status(), 200);
    let start = state(&c).await;
    let active = Uuid::new_v4();
    let rotated = Uuid::new_v4();
    let revoked = Uuid::new_v4();
    let private = Uuid::new_v4();
    let normal = Uuid::new_v4();
    let changed = Uuid::new_v4();
    let priced = Uuid::new_v4();
    for key in [active, rotated, revoked] {
        edit(&c, r.envelope(&start, key, None, 1), 200).await;
    }
    edit(&c, r.envelope(&start, private, Some(&c.ids["Ada"]), 1), 200).await;
    let url = fixture["url"].as_str().unwrap();
    let connection = |id, base: &str| json!({"kind":"connection","id":id,"provider":"claude","baseUrl":base,"enabled":true,"name":"Gateway","sharedKeyId":active});
    let mut shared = connection(normal, url);
    shared["sharedKeyId"] = json!(rotated);
    edit(&c, shared, 200).await;
    edit(&c, connection(changed, url), 200).await;
    let mut chat = connection(priced, &format!("{url}/v1"));
    chat["provider"] = json!("openai");
    chat["protocol"] = json!("responses");
    edit(&c, chat, 200).await;
    let price = |input| json!({"kind":"price","connectionId":priced,"model":"model-a","rates":{"input":input,"output":2}});
    edit(&c, price(1), 200).await;
    for (key, dest, revision) in [
        (active, normal, 5),
        (rotated, normal, 5),
        (revoked, normal, 5),
        (private, normal, 5),
        (active, changed, 6),
        (active, priced, 7),
    ] {
        edit(
            &c,
            json!({"kind":"approve","id":key,"connectionId":dest,"destinationRevision":revision}),
            200,
        )
        .await;
    }
    let authorize = |key, name: &str, grant| json!({"kind":"grant","id":key,"agentId":c.ids[name],"grant":grant});
    let bind = |name: &str, key, dest, model: &str| {
        json!({"kind":"binding","harness":if dest==priced {"codex"}else{"claude"},"agentId":c.ids[name],"keyId":key,"connectionId":dest,
        "enabled":true,"maxTurns":3,"seconds":30,"budget":0.5,"model":model,"levels":["high"],"effort":"high"})
    };
    for (dest, model) in [
        (normal, "model-a"),
        (normal, "model-b"),
        (changed, "model-a"),
        (priced, "model-a"),
    ] {
        if dest != priced {
            edit(&c,json!({"kind":"price","connectionId":dest,"model":model,"rates":{"input":1,"output":2}}),200).await;
        }
        edit(
            &c,
            json!({"kind":"support","connectionId":dest,"model":model,"levels":["high"]}),
            200,
        )
        .await;
    }
    for (name, key, dest) in [
        ("Ben", active, normal),
        ("Rowan", active, normal),
        ("Maya", rotated, normal),
        ("Avery", revoked, normal),
        ("Dana", active, changed),
        ("Bea", active, normal),
        ("Ada", private, normal),
        ("Kai", active, priced),
    ] {
        if key != private {
            edit(&c, authorize(key, name, true), 200).await;
        }
        edit(&c, bind(name, key, dest, "model-a"), 200).await;
    }
    let before = state(&c).await;
    let chat_binding = before["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["agentId"] == c.ids["Kai"])
        .unwrap();
    assert_eq!(chat_binding["enabled"], true);
    assert!(chat_binding["reason"].is_null());
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("before");
    let target = tempfile::tempdir().unwrap();
    let report = tmp.path().join("source.json");
    let digest = backup(c.service.directory.path(), &snapshot);
    let altered = tmp.path().join("altered");
    fs::create_dir(&altered).unwrap();
    fs::copy(snapshot.join("hive.sqlite3"), altered.join("hive.sqlite3")).unwrap();
    let db = database(&altered).await;
    sqlx::query("UPDATE provider_versions SET retired=1")
        .execute(&db)
        .await
        .unwrap();
    db.close().await;
    let mut manifest: Value =
        serde_json::from_slice(&fs::read(snapshot.join("manifest.json")).unwrap()).unwrap();
    manifest["databaseSha256"] = json!(sha(&fs::read(altered.join("hive.sqlite3")).unwrap()));
    let bytes = serde_json::to_vec(&manifest).unwrap();
    fs::write(altered.join("manifest.json"), &bytes).unwrap();
    rejected(
        restore(target.path(), &altered, &sha(&bytes)),
        "invalid-order-or-relationship",
    );
    edit(&c, authorize(active, "Ben", false), 200).await;
    edit(&c, authorize(active, "Ben", true), 200).await;
    edit(&c, r.envelope(&start, rotated, None, 2), 200).await;
    edit(&c, json!({"kind":"revoke","id":revoked}), 200).await;
    edit(&c, connection(changed, &format!("{url}/new")), 200).await;
    edit(&c, connection(changed, url), 200).await;
    edit(&c, bind("Bea", active, normal, "model-b"), 200).await;
    edit(&c, price(4), 200).await;
    let off = json!({"nativeAllowed":false,"files":"off","web":"off","hosts":[],"shell":"off","commands":[]});
    for (revision, field, value) in [
        (1, "instance", json!(true)),
        (2, "agentId", json!(c.ids["Rowan"])),
        (3, "ticketKey", json!("NS-1")),
    ] {
        let mut restriction = off.clone();
        restriction[field] = value;
        restriction["expectedRevision"] = json!(revision);
        restriction["operationId"] = json!(Uuid::new_v4());
        assert_eq!(c.service.post(tools, restriction).await.status(), 200);
    }
    c.service.stop();
    checked(source_report(
        c.service.directory.path(),
        &snapshot,
        &digest,
        &report,
    ));
    checked(restore(target.path(), &snapshot, &digest));
    let password = Uuid::new_v4().to_string();
    checked(cli("recover-owner", target.path(), &[], &password));
    let proof = sha(&fs::read(&report).unwrap());
    let review = || reconcile_with(target.path(), &report, &proof, &password, &env);
    let priced_enabled = async |pool: &sqlx::SqlitePool| {
        sqlx::query_scalar::<_, bool>("SELECT enabled FROM agent_bindings WHERE connection_id=?")
            .bind(priced.to_string())
            .fetch_one(pool)
            .await
            .unwrap()
    };
    let pool = database(target.path()).await;
    assert!(priced_enabled(&pool).await);
    let envelope: String = sqlx::query_scalar("SELECT ciphertext FROM provider_keys WHERE id=?")
        .bind(active.to_string())
        .fetch_one(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE provider_keys SET ciphertext=(SELECT ciphertext FROM provider_keys WHERE id=?) WHERE id=?")
        .bind(private.to_string()).bind(active.to_string()).execute(&pool).await.unwrap();
    pool.close().await;
    rejected(review(), "runner-rejected");
    rejected(
        resume(target.path(), &proof, &password),
        "reconcile-before-resume",
    );
    let pool = database(target.path()).await;
    assert!(!priced_enabled(&pool).await);
    sqlx::query("UPDATE provider_keys SET ciphertext=? WHERE id=?")
        .bind(envelope)
        .bind(active.to_string())
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
    checked(review());
    checked(cli_with(
        "resume",
        target.path(),
        &["--report-sha256", &proof],
        &password,
        &env,
    ));
    let _original = std::mem::replace(&mut c.service.directory, target);
    c.service.restart_with(&env).await;
    assert_eq!(
        c.service
            .post("/api/sign-in", json!({"password":password}))
            .await
            .status(),
        200
    );
    let saved = state(&c).await;
    assert_eq!(saved["prices"], before["prices"]);
    let policy = c
        .service
        .client
        .get(c.service.url(tools))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(policy["instance"], off);
    let mut agent = off.clone();
    agent["agentId"] = json!(c.ids["Rowan"]);
    let mut ticket = off;
    ticket["ticketKey"] = json!("NS-1");
    assert_eq!(policy["policies"], json!([agent, ticket]));
    for name in ["Rowan", "Ada", "Ben", "Maya", "Avery", "Dana", "Bea", "Kai"] {
        let binding = saved["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["agentId"] == c.ids[name])
            .unwrap();
        assert_eq!(
            binding["enabled"],
            matches!(name, "Rowan" | "Ada"),
            "{name}"
        );
    }
    for key in [rotated, revoked] {
        let retired = saved["keys"]
            .as_array()
            .unwrap()
            .iter()
            .find(|k| k["id"] == key.to_string())
            .unwrap();
        assert_eq!(retired["revoked"], true);
        assert_eq!(retired["grants"], json!([]));
        assert_eq!(retired["approved"], json!([]));
    }
    let shared = saved["connections"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == normal.to_string())
        .unwrap();
    assert!(shared["sharedKeyId"].is_null());
    assert_eq!(
        fs::metadata(Path::new(&env["HIVE_SOCKET_DIR"]).join("requests.jsonl"))
            .unwrap()
            .len(),
        0
    );
}

#[tokio::test]
async fn a_restored_live_attempt_requires_reconciliation_before_manual_recovery() {
    let mut runner = Runner::start();
    let fixture = runner.read();
    let mut env: HashMap<String, String> = serde_json::from_value(fixture["env"].clone()).unwrap();
    let mut c = Company::new().await;
    let root = tempfile::tempdir_in(std::fs::canonicalize("target").unwrap()).unwrap();
    env.insert(
        "HIVE_WORKER_SOCKET".into(),
        root.path().join("worker.sock").display().to_string(),
    );
    env.insert("HIVE_BUILD_REVISION".into(), "local-test".into());
    let dir = Path::new(&env["HIVE_SOCKET_DIR"]);
    fs::write(dir.join("script.json"), br#"[{"stall":true}]"#).unwrap();
    c.service.restart_with(&env).await;
    let initial = state(&c).await;
    let key = Uuid::new_v4();
    let connection = Uuid::new_v4();
    let rowan = &c.ids["Rowan"];
    edit(&c, runner.envelope(&initial, key, None, 1), 200).await;
    edit(&c,json!({"kind":"connection","id":connection,"provider":"openai","protocol":"responses","baseUrl":fixture["url"],"enabled":true,"name":"Gateway","sharedKeyId":key}),200).await;
    edit(
        &c,
        json!({"kind":"approve","id":key,"connectionId":connection,"destinationRevision":2}),
        200,
    )
    .await;
    edit(
        &c,
        json!({"kind":"grant","id":key,"agentId":rowan,"grant":true}),
        200,
    )
    .await;
    edit(
        &c,
        json!({"kind":"support","connectionId":connection,"model":"gpt-5.4","levels":["high"]}),
        200,
    )
    .await;
    edit(&c,json!({"kind":"price","connectionId":connection,"model":"gpt-5.4","rates":{"input":1,"output":2}}),200).await;
    edit(&c,json!({"kind":"binding","harness":"codex","agentId":rowan,"keyId":key,"connectionId":connection,
        "enabled":true,"maxTurns":3,"seconds":60,"budget":1,"model":"gpt-5.4","levels":["high"],"effort":"high"}),200).await;
    let second = Uuid::new_v4();
    edit(&c, runner.envelope(&initial, second, None, 1), 200).await;
    for (revision, mut scope) in [(0, json!({"instance":true})), (1, json!({"agentId":rowan}))] {
        scope["expectedRevision"] = json!(revision);
        scope["nativeAllowed"] = json!(true);
        scope["operationId"] = json!(Uuid::new_v4());
        assert_eq!(
            c.service.post("/api/tool-policy", scope).await.status(),
            200
        );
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
    c.create().await;
    let sends = || {
        fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count()
    };
    for _ in 0..220 {
        if sends() > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(sends(), 1);
    let tmp = tempfile::tempdir().unwrap();
    let snapshot = tmp.path().join("open");
    let target = tempfile::tempdir().unwrap();
    let report = tmp.path().join("isolated.json");
    let digest = backup(c.service.directory.path(), &snapshot);
    let manifest: Value =
        serde_json::from_slice(&fs::read(snapshot.join("manifest.json")).unwrap()).unwrap();
    let attempt = manifest["pendingAttempts"][0].as_str().unwrap();
    let control = |action: &str| json!({"action":action,"attemptId":attempt,"operationId":Uuid::new_v4(),"note":"Source cancelled without a tool receipt"});
    assert_eq!(
        c.service
            .post("/api/runtime", control("cancel"))
            .await
            .status(),
        200
    );
    let runtime = |service: &support::Service| service.client.get(service.url("/api/runtime"));
    for _ in 0..120 {
        let status = runtime(&c.service)
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        if status["attempts"][0]["status"] == "cancelled" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    drop(worker);
    c.service.stop();
    let source = std::mem::replace(&mut c.service.directory, target);
    let receipt: Value = serde_json::from_slice(&checked(source_report(
        source.path(),
        &snapshot,
        &digest,
        &report,
    )))
    .unwrap();
    assert_eq!(receipt["pendingAttempts"], json!([]));
    let proof = sha(&fs::read(&report).unwrap());
    let target = c.service.directory.path();
    checked(restore(target, &snapshot, &digest));
    let password = Uuid::new_v4().to_string();
    checked(cli("recover-owner", target, &[], &password));
    rejected(
        reconcile(target, &report, &proof, &password),
        "unresolved-attempts",
    );
    c.service.restart_with(&env).await;
    assert_eq!(
        c.service
            .post("/api/sign-in", json!({"password":password}))
            .await
            .status(),
        200
    );
    let saved = runtime(&c.service)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(saved["attempts"][0]["id"], attempt);
    assert_eq!(saved["attempts"][0]["status"], "uncertain");
    assert_eq!(
        c.service
            .post("/api/runtime", control("retry"))
            .await
            .status(),
        409
    );
    assert_eq!(
        c.service
            .post("/api/runtime", control("resolve"))
            .await
            .status(),
        200
    );
    c.service.stop();
    let target = c.service.directory.path();
    checked(cli(
        "reconcile",
        target,
        &[
            "--report",
            report.to_str().unwrap(),
            "--report-sha256",
            &proof,
            "--source-isolated",
            "--effects-settled",
            "--disable-providers",
        ],
        &password,
    ));
    checked(resume(target, &proof, &password));
    c.service.restart_with(&env).await;
    let settings = state(&c).await;
    assert_eq!(settings["bindings"][0]["enabled"], false);
    assert_eq!(settings["keys"][0]["approved"], json!([]));
    assert_eq!(settings["recoveryKeyId"], initial["recoveryKeyId"]);
    assert!(
        settings["keys"]
            .as_array()
            .unwrap()
            .iter()
            .all(|k| k["revoked"] == false)
    );
    let mut replacement = Runner::start();
    let other = replacement.read();
    let new_env: HashMap<String, String> = serde_json::from_value(other["env"].clone()).unwrap();
    c.service.restart_with(&new_env).await;
    assert_eq!(state(&c).await["runnerAvailable"], false);
    edit(&c, json!({"kind":"revoke","id":key}), 200).await;
    assert_eq!(state(&c).await["runnerAvailable"], false);
    edit(&c, json!({"kind":"revoke","id":second}), 200).await;
    let unpinned = state(&c).await;
    assert_eq!(unpinned["runnerAvailable"], true);
    assert_ne!(unpinned["recoveryKeyId"], initial["recoveryKeyId"]);
    edit(
        &c,
        replacement.envelope(&unpinned, Uuid::new_v4(), None, 1),
        200,
    )
    .await;
    c.service.restart_with(&env).await;
    assert_eq!(state(&c).await["runnerAvailable"], false);
    assert_eq!(
        fs::metadata(Path::new(&new_env["HIVE_SOCKET_DIR"]).join("requests.jsonl"))
            .unwrap()
            .len(),
        0
    );
    assert_eq!(sends(), 1);
}
