#[path = "support/native.rs"]
mod native;
#[path = "support/provider.rs"]
mod provider;
use provider::{Runner, edit, state};
use std::collections::HashMap;
use uuid::Uuid;
#[path = "support/runtime_authority.rs"]
mod runtime_authority;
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
    let mut before = c.get("Owner", &key).await;
    assert_eq!(before["deliveries"].as_array().unwrap().len(), 1);
    let mut online_readiness = before
        .as_object_mut()
        .unwrap()
        .remove("readiness")
        .expect("the original ticket has live readiness");
    assert_eq!(online_readiness["ticketKey"], key);
    assert_eq!(
        online_readiness["actionId"],
        before["ticket"]["id"]
            .as_str()
            .expect("the original assignment's persisted ticket id"),
    );
    assert_eq!(online_readiness["actionKind"], "assignment");
    assert_eq!(online_readiness["status"], "unconfigured");
    assert_eq!(online_readiness["nextAction"], "save-provider");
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
    let mut after = c.get("Owner", &key).await;
    let mut restored_readiness = after
        .as_object_mut()
        .unwrap()
        .remove("readiness")
        .expect("the restored ticket has live readiness");
    assert_eq!(restored_readiness["ticketKey"], key);
    assert_eq!(restored_readiness["status"], "paused");
    assert_eq!(restored_readiness["nextAction"], "finish-recovery");
    for view in [&online_readiness, &restored_readiness] {
        assert!(
            view["message"]
                .as_str()
                .is_some_and(|text| !text.is_empty())
        );
    }
    assert_ne!(online_readiness["message"], restored_readiness["message"]);
    for field in ["status", "nextAction", "message"] {
        assert!(
            online_readiness
                .as_object_mut()
                .unwrap()
                .remove(field)
                .is_some()
        );
        assert!(
            restored_readiness
                .as_object_mut()
                .unwrap()
                .remove(field)
                .is_some()
        );
    }
    assert_eq!(
        restored_readiness, online_readiness,
        "recovery changes the live state, not its exact target action",
    );
    assert_eq!(
        after, before,
        "all persisted ticket contents survive recovery"
    );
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

// A deliberately inert enrollment row for snapshot/owner protocol tests that
// must not start a CLI or submit any provider request.
async fn snapshot_worker(pool: &sqlx::SqlitePool) -> Uuid {
    let runner = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO remote_runners(id,name,token_digest,instance,epoch,lease_until,
                                 compatible,harness,claude,workspace,shell)
         VALUES(?, 'Snapshot fixture',randomblob(32),?,1,unixepoch()+60,1,'claude',1,1,1)",
    )
    .bind(runner.to_string())
    .bind(Uuid::new_v4().to_string())
    .execute(pool)
    .await
    .unwrap();
    runner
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
    let runner = snapshot_worker(&pool).await;
    runtime_authority::approve(&c, &runner.to_string(), &c.ids["Ben"], "claude").await;
    edit(&c,json!({"kind":"environmentGrant","agentId":c.ids["Ben"],"runnerId":runner,"id":secret,"variable":"PROJECT_TOKEN","grant":true}),200).await;
    sqlx::query("UPDATE runtime_authorizations SET installation_id='mismatched-installation'")
        .execute(&pool)
        .await
        .unwrap();
    rejected(
        cli(
            "backup",
            &dir,
            &[
                "--output",
                invalid.path().join("wrong-runtime").to_str().unwrap(),
            ],
            "",
        ),
        "invalid-order-or-relationship",
    );
    sqlx::query("UPDATE runtime_authorizations SET installation_id=(SELECT installation_id FROM hive_runtime)")
        .execute(&pool)
        .await
        .unwrap();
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
        assert!(
            sqlx::query_scalar::<_, bool>(
                "SELECT NOT approved AND version=2 FROM runtime_authorizations"
            )
            .fetch_one(&db)
            .await
            .unwrap()
        );
        assert!(
            sqlx::query_scalar::<_, bool>(
                "SELECT NOT EXISTS(SELECT 1 FROM authorized_runtime_workers)"
            )
            .fetch_one(&db)
            .await
            .unwrap()
        );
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
async fn authenticated_observations_do_not_poison_revoked_runner_snapshots() {
    let mut c = Company::new().await;
    let reg: Value = c
        .service
        .post(
            "/api/runners",
            json!({
                "action":"enroll","operationId":Uuid::new_v4(),"name":"Snapshot fixture"
            }),
        )
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = reg["id"].as_str().unwrap();
    let token = reg["token"].as_str().unwrap();
    let revision = option_env!("HIVE_BUILD_REVISION").unwrap_or("abc123");
    let origin = "https://worker.test";
    c.service
        .restart_with_origin(
            &HashMap::from([("HIVE_BUILD_REVISION".into(), revision.into())]),
            Some(origin),
        )
        .await;

    // Exercise the real authenticated worker middleware on a private loopback
    // listener. No TLS endpoint, worker process, assignment or provider is used.
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let instance = Uuid::new_v4().to_string();
    let observed = Uuid::new_v4().to_string();
    let poll_url = c.service.url("/runner/v1/poll");
    let poll = || {
        client
            .post(&poll_url)
            .header("Host", "worker.test")
            .header("Origin", origin)
            .header("X-Hive-Runner", token)
            .header("X-Hive-Instance", &instance)
            .header("X-Hive-Epoch", "0")
            .json(
                &json!({"capacity":1,"occupied":1,"quarantined":0,"harness":"codex",
                "cliVersion":"0.177.4","buildRevision":revision,"protocolVersion":1,
                "active":[observed],"reports":[]}),
            )
    };
    let reply: Value = poll()
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reply["runnerId"], id);
    assert!(reply["job"].is_null());
    let source = c.service.directory.path().to_path_buf();
    let db = database(&source).await;
    let (deadline, active, epoch): (i64, String, i64) = sqlx::query_as(
        "SELECT observed_until,observed_active,epoch FROM remote_runners WHERE id=?",
    )
    .bind(id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(deadline > 0);
    assert_eq!(
        serde_json::from_str::<Vec<String>>(&active).unwrap(),
        vec![observed.clone()]
    );
    let revoke =
        json!({"action":"revoke","operationId":Uuid::new_v4(),"id":id,"expectedEpoch":epoch});
    assert_eq!(c.service.post("/api/runners", revoke).await.status(), 200);
    assert_eq!(poll().send().await.unwrap().status(), 401);
    let cleared = "SELECT token_digest IS NULL AND instance IS NULL AND lease_until=0
         AND epoch=?2 AND observed_until=0 AND observed_active='[]'
         AND NOT EXISTS(SELECT 1 FROM authorized_runtime_workers WHERE runner_id=?1)
         FROM remote_runners WHERE id=?1";
    assert!(
        sqlx::query_scalar::<_, bool>(cleared)
            .bind(id)
            .bind(epoch + 1)
            .fetch_one(&db)
            .await
            .unwrap()
    );

    let snapshots = tempfile::tempdir().unwrap();
    for legacy in [false, true] {
        if legacy {
            // Exactly the last authenticated observation retained by the old
            // schema-11 revoke. It is historical evidence, not a live lease.
            sqlx::query("UPDATE remote_runners SET observed_until=?,observed_active=? WHERE id=?")
                .bind(deadline)
                .bind(&active)
                .bind(id)
                .execute(&db)
                .await
                .unwrap();
        }
        let path = snapshots
            .path()
            .join(if legacy { "historical" } else { "current" });
        let proof = backup(&source, &path);
        let dst = tempfile::tempdir().unwrap();
        checked(restore(dst.path(), &path, &proof));
        let restored = database(dst.path()).await;
        assert!(
            sqlx::query_scalar::<_, bool>("SELECT paused FROM hive_runtime")
                .fetch_one(&restored)
                .await
                .unwrap()
        );
        assert!(
            sqlx::query_scalar::<_, bool>(cleared)
                .bind(id)
                .bind(epoch + 1)
                .fetch_one(&restored)
                .await
                .unwrap()
        );
        restored.close().await;
    }
    // Accept the exact retired observation, not malformed data or a live lease
    // attached to a revoked identity. Never publish any failed backup.
    let invalid = snapshots.path().join("invalid");
    for (lease, occupied, ids) in [
        (0, 1, json!(["bad"])),
        (0, 2, json!([observed, observed])),
        (1, 1, json!([observed])),
    ] {
        sqlx::query(
            "UPDATE remote_runners SET lease_until=?,occupied=?,observed_active=? WHERE id=?",
        )
        .bind(lease)
        .bind(occupied)
        .bind(ids.to_string())
        .bind(id)
        .execute(&db)
        .await
        .unwrap();
        rejected(
            cli(
                "backup",
                &source,
                &["--output", invalid.to_str().unwrap()],
                "",
            ),
            "invalid-order-or-relationship",
        );
        assert!(!invalid.exists());
    }
    db.close().await;
}

#[tokio::test]
async fn hive_84_recovery_archives_pending_retry_and_drops_worker_observations() {
    let mut company = Company::new().await;
    company.create().await;
    let claim = company.claim("Rowan", "NS-1").await;
    let claim_id = claim["executionAttemptId"].as_str().unwrap();
    let dir = company.service.directory.path().to_owned();
    let db = database(&dir).await;
    let worker = snapshot_worker(&db).await;
    let attempt = Uuid::new_v4().to_string();
    // Represent a historical legacy configuration revision without making a real
    // binding, allowing execution, or contacting a provider.
    sqlx::query("UPDATE hive_runtime SET revision=max(revision,1)")
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,
            claim_id,slot,status,reason,operation_id,started_at,lease_until,config,generation,
            runner_id,runner_epoch,runner_instance)
         SELECT ?1,h.installation_id,a.actor,t.ticket_key,a.id,a.kind,a.attempt_id,a.slot,
            'retry','owner-decision',?2,unixepoch(),unixepoch(),
            json_object('agentId',a.actor,'instance',w.instance,'harness',w.harness,
                        'model','fixture','connectionId','fixture-connection','revision',h.revision),
            1,w.id,w.epoch,w.instance
         FROM ticket_actions a JOIN tickets t ON t.id=a.ticket_id, hive_runtime h, remote_runners w
         WHERE a.attempt_id=?3 AND w.id=?4",
    )
    .bind(&attempt)
    .bind(Uuid::new_v4().to_string())
    .bind(claim_id)
    .bind(worker.to_string())
    .execute(&db)
    .await
    .unwrap();
    let original = sqlx::query_as::<_, (bool, i64)>(
        "SELECT startable,last_generation FROM start_action_state WHERE attempt_id=?",
    )
    .bind(claim_id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(
        original,
        (true, 1),
        "the old owner Retry was eligible before pause"
    );

    let temp = tempfile::tempdir().unwrap();
    let rejected_output = temp.path().join("invalid-observation");
    sqlx::query("UPDATE remote_runners SET occupied=1,observed_until=unixepoch()+60,observed_active='[\"not-an-attempt-id\"]'")
        .execute(&db).await.unwrap();
    rejected(
        cli(
            "backup",
            &dir,
            &["--output", rejected_output.to_str().unwrap()],
            "",
        ),
        "invalid-order-or-relationship",
    );
    assert!(!rejected_output.exists());
    sqlx::query("UPDATE remote_runners SET observed_active=?")
        .bind(sqlx::types::Json(vec![&attempt]))
        .execute(&db)
        .await
        .unwrap();
    db.close().await;
    let snapshot = temp.path().join("snapshot");
    let digest = backup(&dir, &snapshot);
    company.service.stop();
    checked(source_report(
        &dir,
        &snapshot,
        &digest,
        &temp.path().join("report.json"),
    ));
    let target = tempfile::tempdir().unwrap();
    checked(restore(target.path(), &snapshot, &digest));

    for path in [dir.as_path(), target.path()] {
        let db = database(path).await;
        let archived = sqlx::query_as::<_, (String, String, String, i64, bool)>(
            "SELECT id,status,reason,generation,token_digest IS NULL FROM runtime_attempts WHERE claim_id=?",
        )
        .bind(claim_id)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(
            archived,
            (
                attempt.clone(),
                "resolved".into(),
                "recovery-retry-held".into(),
                1,
                true
            )
        );
        assert_eq!(
            sqlx::query_as::<_, (bool, i64)>(
                "SELECT startable,last_generation FROM start_action_state WHERE attempt_id=?",
            )
            .bind(claim_id)
            .fetch_one(&db)
            .await
            .unwrap(),
            (false, 1),
            "same current claim remains available for a new explicit decision, not an automatic retry",
        );
        assert!(
            sqlx::query_scalar::<_, bool>(
                "SELECT token_digest IS NULL AND observed_until=0 AND observed_active='[]'
                 FROM remote_runners WHERE id=?",
            )
            .bind(worker.to_string())
            .fetch_one(&db)
            .await
            .unwrap(),
        );
    }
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
    let db = database(c.service.directory.path()).await;
    let runner = snapshot_worker(&db).await;
    db.close().await;
    let digest = backup(c.service.directory.path(), &snapshot);
    let saved =
        runtime_authority::approve(&c, &runner.to_string(), &c.ids["Rowan"], "claude").await;
    assert_eq!(saved["revision"], 1);
    let state = runtime_authority::permissions(&c).await;
    assert_eq!(state["authorizations"][0]["approved"], true);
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
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM runtime_authorizations")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT NOT EXISTS(SELECT 1 FROM authorized_runtime_workers)"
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
        json!({"kind":"connection","id":id,"name":"Gateway","baseUrl":"https://example.org/v1","provider":"openai","protocol":"responses","enabled":true}),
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
    let db = database(c.service.directory.path()).await;
    let worker = snapshot_worker(&db).await;
    db.close().await;
    runtime_authority::approve(&c, &worker.to_string(), &c.ids["Rowan"], "claude").await;
    let start = state(&c).await;
    let active = Uuid::new_v4();
    let rotated = Uuid::new_v4();
    let revoked = Uuid::new_v4();
    let private = Uuid::new_v4();
    let normal = Uuid::new_v4();
    let changed = Uuid::new_v4();
    let capability_changed = Uuid::new_v4();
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
    let mut chat = connection(capability_changed, &format!("{url}/v1"));
    chat["provider"] = json!("openai");
    chat["protocol"] = json!("responses");
    edit(&c, chat, 200).await;
    for (key, dest, revision) in [
        (active, normal, 5),
        (rotated, normal, 5),
        (revoked, normal, 5),
        (private, normal, 5),
        (active, changed, 6),
        (active, capability_changed, 7),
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
        json!({"kind":"binding","harness":if dest==capability_changed {"codex"}else{"claude"},"agentId":c.ids[name],"keyId":key,"connectionId":dest,
        "enabled":true,"maxTurns":3,"seconds":30,"model":model,"levels":["high"],"effort":"high"})
    };
    for (dest, model) in [
        (normal, "model-a"),
        (normal, "model-b"),
        (changed, "model-a"),
        (capability_changed, "model-a"),
    ] {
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
        ("Kai", active, capability_changed),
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
    edit(&c,json!({"kind":"support","connectionId":capability_changed,"model":"model-a","levels":["low"]}),200).await;
    let tools = runtime_authority::PATH;
    assert_eq!(
        c.service
            .post(
                tools,
                json!({"kind":"revokeRuntime","operationId":Uuid::new_v4(),
            "expectedRevision":1,"runnerId":worker,"agentId":c.ids["Rowan"]})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        c.service
            .post(
                tools,
                json!({"kind":"setTicketBlock","operationId":Uuid::new_v4(),
            "expectedRevision":2,"ticketKey":"NS-1","blocked":true})
            )
            .await
            .status(),
        200
    );
    let start_mode = format!("/api/agents/{}/start-mode", c.ids["Rowan"]);
    for (revision, mode) in [(0, "manual"), (1, "automatic")] {
        let operation = Uuid::new_v4();
        let response = c
            .service
            .client
            .post(c.service.url(&start_mode))
            .header("Origin", &c.service.base)
            .header("x-operation-id", operation.to_string())
            .json(&json!({
                "operationId": operation,
                "expectedRevision": revision,
                "mode": mode
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "{mode} Start mode");
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({
                "agentId": c.ids["Rowan"],
                "operationId": operation,
                "mode": mode,
                "revision": revision + 1
            })
        );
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
    let capability_changed_enabled = async |pool: &sqlx::SqlitePool| {
        sqlx::query_scalar::<_, bool>("SELECT enabled FROM agent_bindings WHERE connection_id=?")
            .bind(capability_changed.to_string())
            .fetch_one(pool)
            .await
            .unwrap()
    };
    let pool = database(target.path()).await;
    assert!(capability_changed_enabled(&pool).await);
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
    assert!(!capability_changed_enabled(&pool).await);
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
    assert!(saved.get("prices").is_none());
    let policy = runtime_authority::permissions(&c).await;
    assert_eq!(policy["blockedTickets"], json!(["NS-1"]));
    assert_eq!(policy["authorizations"][0]["approved"], false);
    assert_eq!(policy["authorizations"][0]["runnerId"], worker.to_string());
    let restored_mode = c
        .service
        .client
        .get(c.service.url(&start_mode))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(restored_mode["mode"], "manual");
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
    edit(&c,json!({"kind":"binding","harness":"codex","agentId":rowan,"keyId":key,"connectionId":connection,
        "enabled":true,"maxTurns":3,"seconds":60,"model":"gpt-5.4","levels":["high"],"effort":"high"}),200).await;
    let second = Uuid::new_v4();
    edit(&c, runner.envelope(&initial, second, None, 1), 200).await;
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
    runtime_authority::approve(&c, registration["id"].as_str().unwrap(), rowan, "codex").await;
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

#[tokio::test]
async fn relay_pricing_removal_preserves_backup_sequence_and_restore() {
    let mut c = Company::new().await;
    c.service.stop();
    let source = tempfile::tempdir().unwrap();
    let db = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(source.path().join("hive.sqlite3"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::migrate!().run_to(16, &db).await.unwrap();
    sqlx::query("ATTACH DATABASE ? AS original")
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
    sqlx::raw_sql("
        BEGIN;
        INSERT INTO owners SELECT * FROM original.owners;
        INSERT INTO companies SELECT * FROM original.companies;
        INSERT INTO agents SELECT * FROM original.agents;
        INSERT INTO boards SELECT * FROM original.boards;
        INSERT INTO prefixes SELECT * FROM original.prefixes;
        INSERT INTO provider_connections(id,name,provider,base_url,enabled,revision,destination_revision,protocol)
            VALUES('fixture','Fixture','claude','https://127.0.0.1:1',1,1,1,'messages');
        INSERT INTO model_prices VALUES('fixture',1,'alias',2,NULL,json_object('input',1,'output',2));
        UPDATE provider_connections SET name='Renamed',revision=3;
        UPDATE hive_runtime SET revision=3;
        COMMIT;
    ").execute(&db).await.unwrap();
    db.close().await;
    c.service.directory = source;
    c.service.restart().await;
    let temp = tempfile::tempdir().unwrap();
    let snapshot = temp.path().join("snapshot");
    let digest = backup(c.service.directory.path(), &snapshot);
    let dest = tempfile::tempdir().unwrap();
    checked(restore(dest.path(), &snapshot, &digest));
    let restored = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(dest.path().join("hive.sqlite3"))
            .read_only(true),
    )
    .await
    .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT name FROM provider_connections")
            .fetch_one(&restored)
            .await
            .unwrap(),
        "Renamed"
    );
}
