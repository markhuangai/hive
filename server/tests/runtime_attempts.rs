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

#[path = "support/native.rs"]
mod native;

#[tokio::test]
async fn schema_five_upgrade_preserves_active_identity_claim_and_receipt() {
    upgrade_from(5).await;
}

#[tokio::test]
async fn schema_seven_upgrade_preserves_claim_limits_and_common_effort() {
    upgrade_from(7).await;
}

#[tokio::test]
async fn schema_eight_upgrade_requires_explicit_native_execution_review() {
    upgrade_from(8).await;
}

async fn upgrade_from(version: i64) {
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
    sqlx::migrate!().run_to(version, &pool).await.unwrap();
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
    if version >= 7 {
        let key = Uuid::new_v4().to_string();
        let claude = Uuid::new_v4().to_string();
        let openai = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO provider_keys VALUES(?,'Retired',NULL,1,1,NULL,?,?)")
            .bind(&key)
            .bind(Uuid::new_v4().to_string())
            .bind(Uuid::new_v4().to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        for (connection, kind) in [(&claude, "claude"), (&openai, "openai")] {
            sqlx::query(
                "INSERT INTO provider_connections VALUES(?,?,?,'https://example.org',1,1,1,?)",
            )
            .bind(connection)
            .bind(kind)
            .bind(kind)
            .bind(&key)
            .execute(&mut *tx)
            .await
            .unwrap();
        }
        for (agent, connection, model, levels) in [
            ("Rowan", &claude, "alias", json!(["low", "high"])),
            ("Maya", &claude, "alias", json!(["medium", "low"])),
            ("Ben", &openai, "alias", json!(["high"])),
            ("Ada", &claude, "reversed", json!(["low", "high"])),
            ("Bea", &claude, "reversed", json!(["high", "low"])),
            ("Avery", &claude, "disjoint", json!(["low"])),
            ("Dana", &claude, "disjoint", json!(["high"])),
        ] {
            sqlx::query("INSERT INTO agent_bindings VALUES(?,?,?,1,?,NULL,8,75,2.5,1,?)")
                .bind(&c.ids[agent])
                .bind(connection)
                .bind(&key)
                .bind(model)
                .bind(levels)
                .execute(&mut *tx)
                .await
                .unwrap();
        }
    }
    if version == 8 {
        sqlx::raw_sql(r#"
          INSERT INTO provider_grants SELECT key_id,agent_id FROM agent_bindings;
          INSERT INTO provider_approvals SELECT shared_key_id,id,1 FROM provider_connections;
          INSERT INTO model_prices SELECT id,1,'alias',3,NULL,'{"input":1,"output":2}' FROM provider_connections;
          UPDATE tool_policies SET policy='{"files":"off","web":"off","hosts":[],"shell":"off","commands":[]}';
          INSERT INTO tool_policies(id,agent_id,policy) SELECT 'agent:'||actor,actor,policy FROM ticket_actions,tool_policies WHERE tool_policies.id='instance' LIMIT 1;
          INSERT INTO tool_policies(id,ticket_key,policy) SELECT 'ticket:NS-1','NS-1',policy FROM tool_policies WHERE id='instance';
          INSERT INTO remote_runners(id,name,token_digest,instance,epoch,lease_until,capacity,claude)
            VALUES('old-worker','Legacy',randomblob(32),'session',1,unixepoch()+60,2,1);
          INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,
            status,reason,operation_id,started_at,lease_until,config,generation,runner_id,runner_epoch,runner_instance,token_digest)
            SELECT value,installation_id,actor,'NS-1',a.id,'assignment',value,1,value,'reserved',value,unixepoch(),unixepoch()+60,
            '{"model":"alias"}',1,'old-worker',1,CASE WHEN value='running' THEN 'session' END,randomblob(32)
            FROM (SELECT * FROM ticket_actions LIMIT 1) a,hive_runtime,json_each('["starting","running"]');
          INSERT INTO tool_calls(call_id,attempt_id,tool,target,mode,decision,outcome,reason)
            VALUES('legacy-call','running','shell','command','sandboxed','deny','denied','policy-denied');
        "#).execute(&mut *tx).await.unwrap();
    }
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
    if version == 5 {
        assert_eq!(catalog["bindings"], json!([]));
        return;
    }
    if version == 8 {
        let db = sqlx::SqlitePool::connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(c.service.directory.path().join("hive.sqlite3")),
        )
        .await
        .unwrap();
        for (query, expected) in [
            ("SELECT count(*) FROM provider_grants", 7),
            (
                "SELECT count(*) FROM provider_approvals WHERE destination_revision=1",
                2,
            ),
            (
                "SELECT count(*) FROM model_prices WHERE revision=3 AND json_extract(custom,'$.output')=2",
                2,
            ),
            (
                "SELECT count(*) FROM tool_policies WHERE NOT native_allowed AND json_extract(policy,'$.shell')='off'",
                3,
            ),
            (
                "SELECT count(*) FROM remote_runners WHERE instance IS NULL AND capacity=0 AND NOT compatible AND epoch>1",
                1,
            ),
            (
                "SELECT count(*) FROM runtime_attempts WHERE token_digest IS NULL AND ((id='running' AND status='uncertain') OR (id='starting' AND status='failed'))",
                2,
            ),
            (
                "SELECT count(*) FROM tool_calls WHERE call_id='legacy-call' AND outcome='denied' AND reason='policy-denied'",
                1,
            ),
        ] {
            assert_eq!(
                sqlx::query_scalar::<_, i64>(query)
                    .fetch_one(&db)
                    .await
                    .unwrap(),
                expected,
                "{query}"
            );
        }
    }
    let profiles = catalog["bindings"].as_array().unwrap();
    assert_eq!(profiles.len(), 7);
    for profile in profiles {
        let dormant = profile["agentId"] == c.ids["Ben"];
        assert_eq!(profile["enabled"], false);
        let connection = catalog["connections"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == profile["connectionId"])
            .unwrap();
        assert_eq!(
            connection["protocol"],
            if dormant {
                "chat_completions"
            } else {
                "messages"
            }
        );
        assert_eq!(profile["maxTurns"], 8);
        assert_eq!(profile["seconds"], 75);
        assert_eq!(profile["budget"], 2.5);
        if version == 8 {
            continue;
        }
        let support = catalog["capabilities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| {
                item["connectionId"] == profile["connectionId"]
                    && item["model"] == profile["model"]
                    && item["destinationRevision"] == profile["destinationRevision"]
            })
            .unwrap();
        assert_eq!(support["verified"], false);
        let mut levels: Vec<_> = support["levels"]
            .as_array()
            .unwrap()
            .iter()
            .map(|level| level.as_str().unwrap())
            .collect();
        levels.sort_unstable();
        match profile["model"].as_str().unwrap() {
            "reversed" => assert_eq!(levels, ["high", "low"]),
            "disjoint" => assert!(levels.is_empty()),
            "alias" if dormant => assert_eq!(levels, ["high"]),
            "alias" => assert_eq!(levels, ["low"]),
            other => panic!("unexpected model {other}"),
        }
    }
}

#[path = "support/provider.rs"]
pub mod provider;

use provider::{Runner, edit, state};
use serde_json::Value;
use tokio::time::{Duration, sleep, timeout};
use uuid::Uuid;

struct Automation {
    _worker: native::Worker,
    _root: tempfile::TempDir,
    _relay: Runner,
}

async fn automation(
    c: &mut Company,
    who: &str,
    steps: Value,
) -> (Automation, sqlx::SqlitePool, std::path::PathBuf) {
    let mut runner = Runner::start();
    let ready = runner.read();
    let dir = std::path::PathBuf::from(ready["env"]["HIVE_SOCKET_DIR"].as_str().unwrap());
    std::fs::write(dir.join("script.json"), steps.to_string()).unwrap();
    let root = tempfile::tempdir_in(std::fs::canonicalize("target").unwrap()).unwrap();
    let mut env: std::collections::HashMap<String, String> =
        serde_json::from_value(ready["env"].clone()).unwrap();
    env.insert(
        "HIVE_WORKER_SOCKET".into(),
        root.path().join("worker.sock").display().to_string(),
    );
    env.insert("HIVE_BUILD_REVISION".into(), "local-test".into());
    c.service.restart_with(&env).await;
    let initial = state(c).await;
    assert_eq!(initial["runnerAvailable"], true);
    let key = Uuid::new_v4();
    let connection = Uuid::new_v4();
    let agent = &c.ids[who];
    tool_policy(c, 0, json!({"instance":true,"nativeAllowed":true})).await;
    tool_policy(c, 1, json!({"agentId":agent,"nativeAllowed":true})).await;
    for change in [
        runner.envelope(&initial, key, None, 1),
        json!({"kind":"connection","id":connection,"provider":"openai","protocol":"responses","name":"Gateway","baseUrl":ready["url"],"enabled":true,"sharedKeyId":key}),
        json!({"kind":"approve","id":key,"connectionId":connection,"destinationRevision":2}),
        json!({"kind":"grant","id":key,"agentId":agent,"grant":true}),
        json!({"kind":"price","connectionId":connection,"model":"gpt-5.4","rates":{"input":1,"output":2}}),
        json!({"kind":"binding","harness":"codex","agentId":agent,"connectionId":connection,"keyId":key,"model":"gpt-5.4","maxTurns":6,"seconds":30,"budget":0.1,"enabled":true}),
    ] {
        edit(c, change, 200).await;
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
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(c.service.directory.path().join("hive.sqlite3")),
        )
        .await
        .unwrap();
    (
        Automation {
            _worker: worker,
            _root: root,
            _relay: runner,
        },
        pool,
        dir,
    )
}

async fn settled(c: &Company) -> Value {
    timeout(Duration::from_secs(25), async {
        loop {
            let history = c
                .service
                .client
                .get(c.service.url("/api/runtime"))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            let attempt = &history["attempts"][0];
            if matches!(
                attempt["status"].as_str(),
                Some("completed" | "failed" | "cancelled" | "uncertain")
            ) {
                return attempt.clone();
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("attempt should settle")
}

#[tokio::test]
async fn intermediate_tools_preserve_the_claim_until_submission() {
    let mut c = Company::new().await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Avery").await;
    let steps = json!([
        {"tool":"ticket_child","input":{"operationId":"$operationId","ticketKey":"$ticketKey","expectedAttemptId":"$claimId","recipientId":c.ids["Ada"],"expectedRevision":"$orgRevision","expectedActivityCount":"$activityCount","expectedMessageCount":"$messageCount","title":"Quote","outcome":"Check costs","context":"Forecast"}},
        {"tool":"ticket_clarify","input":{"operationId":"$operationId","ticketKey":"$ticketKey","expectedAttemptId":"$claimId","routeKind":"brief","blocking":false,"question":"When?"}},
        {"tool":"ticket_question","input":{"operationId":"$operationId","ticketKey":"$ticketKey","expectedAttemptId":"$claimId","targetAgentId":c.ids["Ben"],"blocking":false,"questionPrompt":"Total?"}},
        {"tool":"ticket_submit","input":{"operationId":"$operationId","ticketKey":"$ticketKey","expectedAttemptId":"$claimId","result":"Quote","evidence":[{"kind":"note","body":"Checked costs"}]}}
    ]);
    let (_runner, pool, _) = automation(&mut c, "Avery", steps).await;
    let result = settled(&c).await;
    let tools: Vec<String> = sqlx::query_scalar(
        "SELECT detail->>'$.tool' FROM runtime_events WHERE attempt_id=? AND kind='tool' ORDER BY id",
    )
    .bind(result["id"].as_str().unwrap())
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        tools,
        [
            "ticket_child",
            "ticket_clarify",
            "ticket_question",
            "ticket_submit"
        ]
    );
    assert_eq!(result["tool"], "ticket_submit");
    assert_eq!(result["status"], "completed");
}

#[tokio::test]
async fn failed_dispatch_can_be_completed_manually() {
    dispatch_after_settlement(false).await;
}

#[tokio::test]
async fn active_dispatch_requires_confirmed_cancellation_before_manual_completion() {
    dispatch_after_settlement(true).await;
}

async fn dispatch_after_settlement(cancel: bool) {
    let mut c = Company::new().await;
    let key = c.assign("Ada").await;
    let claim = c.claim("Ada", &key).await;
    let req=c.act("Ada",&key,"question",json!({"expectedAttemptId":claim["executionAttemptId"],"targetAgentId":c.ids["Ben"],"blocking":true,"questionPrompt":"Total?"})).await;
    let step = if cancel {
        json!({"stall":true})
    } else {
        json!({"status":401})
    };
    let (_runner, pool, dir) = automation(&mut c, "Avery", json!([step])).await;
    if cancel {
        timeout(Duration::from_secs(20), async {
            while std::fs::metadata(dir.join("requests.jsonl")).unwrap().len() == 0 {
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        let id: String =
            sqlx::query_scalar("SELECT id FROM runtime_attempts WHERE status='running'")
                .fetch_one(&pool)
                .await
                .unwrap();
        c.call(
            "Avery",
            &format!("/{key}/dispatch"),
            json!({"assistanceRequestId":req["assistanceRequestId"]}),
            409,
        )
        .await;
        let response = c
            .service
            .post(
                "/api/runtime",
                json!({"operationId":Uuid::new_v4(),"attemptId":id,"action":"cancel"}),
            )
            .await;
        assert_eq!(response.status(), 200);
    }
    let attempt = settled(&c).await;
    assert_eq!(attempt["actionKind"], "dispatch");
    assert_eq!(
        attempt["status"],
        if cancel { "cancelled" } else { "failed" }
    );
    let answer = c
        .act(
            "Avery",
            &key,
            "dispatch",
            json!({"assistanceRequestId":req["assistanceRequestId"]}),
        )
        .await;
    assert_eq!(answer["ticket"]["key"], "FIN-1");
    assert_eq!(c.work("Avery").await["active"], 0);
}

#[tokio::test]
async fn manual_claim_races_enabled_scheduler_for_one_slot() {
    let mut c = Company::new().await;
    let (_runner, pool, dir) = automation(&mut c, "Rowan", json!([{"stall":true}])).await;
    let sends = || {
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count()
    };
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

async fn tool_policy(c: &Company, revision: i64, mut edit: Value) {
    edit["operationId"] = json!(Uuid::new_v4());
    edit["expectedRevision"] = json!(revision);
    assert_eq!(c.service.post("/api/tool-policy", edit).await.status(), 200);
}

#[tokio::test]
async fn native_shell_cannot_submit_work_by_exiting_successfully() {
    let mut c = Company::new().await;
    let key = c.assign("Ben").await;
    let (_runner,_,dir)=automation(&mut c,"Ben",json!([{"tool":"exec_command","input":{"cmd":"printf done > draft.txt; echo session-binding-verified"}}])).await;
    let attempt = settled(&c).await;
    assert_ne!(attempt["status"], "completed");
    assert!(attempt["tool"].is_null());
    assert!(
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count()
            >= 2
    );
    assert!(
        c.get("Owner", &key).await["revisions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn withdrawing_native_permission_stops_a_held_request() {
    let mut c = Company::new().await;
    let key = c.assign("Ben").await;
    let (_runner,_,dir)=automation(&mut c,"Ben",json!([{"hold":true,"tool":"ticket_submit","input":{"ticketKey":"$ticketKey","expectedAttemptId":"$claimId","operationId":"$operationId","result":"Late","evidence":[{"kind":"note","body":"Late"}]}}])).await;
    timeout(Duration::from_secs(20), async {
        while std::fs::metadata(dir.join("requests.jsonl")).unwrap().len() == 0 {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    tool_policy(&c, 2, json!({"agentId":c.ids["Ben"],"nativeAllowed":false})).await;
    let attempt = settled(&c).await;
    std::fs::write(dir.join("release"), "").unwrap();
    assert_eq!(attempt["status"], "cancelled");
    assert!(
        c.get("Owner", &key).await["revisions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn scoped_history_keeps_order_and_limits_calls_to_matching_attempts() {
    let mut c = Company::new().await;
    c.create().await;
    c.create().await;
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(c.service.directory.path().join("hive.sqlite3")),
        )
        .await
        .unwrap();
    let mut attempts = vec![];
    let mut calls = vec![];
    for (agent, ticket, started, count) in [
        ("Rowan", "NS-1", 1, 18),
        ("Rowan", "NS-2", 3, 1),
        ("Maya", "NS-1", 2, 1),
        ("Rowan", "NS-1", 2, 0),
    ] {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO runtime_attempts
            (id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,status,
             reason,operation_id,started_at,lease_until,config,generation)
            SELECT ?,installation_id,?, ?,?,'work',?,1,'failed','no-submission',?,?,?,
             json_object('model','model-a','connectionId',?),1 FROM hive_runtime",
        )
        .bind(&id)
        .bind(&c.ids[agent])
        .bind(ticket)
        .bind(&id)
        .bind(&id)
        .bind(&id)
        .bind(started)
        .bind(started)
        .bind(Uuid::new_v4().to_string())
        .execute(&pool)
        .await
        .unwrap();
        for _ in 0..count {
            let call = Uuid::new_v4().to_string();
            sqlx::query("INSERT INTO tool_calls(call_id,attempt_id,tool,target,mode,decision,outcome,reason)
                VALUES(?,?,'file_read','workspace-file','read_only','allow','uncertain','authorized')")
                .bind(&call).bind(&id).execute(&pool).await.unwrap();
            calls.push((call, id.clone()));
        }
        attempts.push(id);
    }
    let agent = format!("?agentId={}", c.ids["Rowan"]);
    let read = |query: &str| {
        c.service
            .client
            .get(c.service.url(&format!("/api/runtime{query}")))
    };
    let operation = Uuid::new_v4().to_string();
    for (query, order) in [
        ("?ticketKey=NS-1", vec![3, 2, 0]),
        (&agent, vec![1, 3, 0]),
        ("?ticketKey=NS-3", vec![]),
        ("", vec![1, 3, 2, 0]),
    ] {
        let response = read(query)
            .header(
                "x-operation-id",
                if query == "?ticketKey=NS-1" {
                    operation.clone()
                } else {
                    Uuid::new_v4().to_string()
                },
            )
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let history = response.json::<Value>().await.unwrap();
        let expected: Vec<_> = order.iter().map(|&i| attempts[i].as_str()).collect();
        let ids: Vec<_> = history["attempts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, expected);
        let rows: Vec<_> = history["toolCalls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| {
                (
                    v["callId"].as_str().unwrap(),
                    v["attemptId"].as_str().unwrap(),
                )
            })
            .collect();
        let matching: Vec<_> = calls
            .iter()
            .rev()
            .filter(|(_, id)| expected.contains(&id.as_str()))
            .map(|(call, id)| (call.as_str(), id.as_str()))
            .collect();
        assert_eq!(rows, matching);
    }
    let mut rejected = Vec::new();
    for query in [
        "?agentId=",
        "?ticketKey=NS-01",
        "?ticketKey=NS-1&ticketKey=NS-2",
        "?unknown=private-filter-value",
        &format!("{agent}&ticketKey=NS-1"),
    ] {
        let response = read(query).send().await.unwrap();
        assert!(response.status().is_client_error());
        rejected.push(
            response.headers()["x-operation-id"]
                .to_str()
                .unwrap()
                .to_owned(),
        );
        assert_eq!(
            response.json::<Value>().await.unwrap()["code"],
            "invalid-input"
        );
    }
    assert_eq!(
        reqwest::Client::new()
            .get(c.service.url("/api/runtime?ticketKey=NS-1"))
            .bearer_auth(&c.tokens["Rowan"])
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    c.service.stop();
    let capture = std::process::Command::new("python3")
        .args(["../scripts/collect-logs.py", "--read"])
        .arg(c.service.log_dir())
        .output()
        .unwrap();
    assert!(capture.status.success());
    let report: Value = serde_json::from_slice(&capture.stderr).unwrap();
    let instances = report["instances"].as_object().unwrap();
    assert_eq!(instances.len(), 1);
    let instance = instances.values().next().unwrap();
    assert_eq!(instance["firstSequence"], 1);
    assert_eq!(instance["truncated"], false);
    assert_eq!(instance["gaps"], json!([]));
    let log = String::from_utf8(capture.stdout).unwrap();
    assert!(!log.contains("private-filter-value"));
    let events: Vec<Value> = log
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert!(
        events
            .iter()
            .all(|e| matches!(e["level"].as_str(), Some("INFO" | "WARN" | "ERROR")))
    );
    for id in rejected {
        assert!(events.iter().any(|e| e["operationId"] == id
            && e["level"] == "WARN"
            && e["event"] == "invalid-input"
            && e["routeFamily"] == "/api/runtime"));
    }
    let correlated: Vec<_> = events
        .iter()
        .filter(|e| e["operationId"] == operation)
        .collect();
    let summary = correlated
        .iter()
        .find(|e| e["event"] == "runtime.history")
        .unwrap();
    assert_eq!(summary["level"], "INFO");
    assert_eq!(summary["ticketKey"], "NS-1");
    assert_eq!(summary["attemptCount"], 3);
    assert_eq!(summary["callCount"], 19);
    assert_eq!(summary["omittedCalls"], 3);
    assert!(summary.to_string().len() < 8192);
    for outcome in ["started", "completed"] {
        assert!(
            correlated
                .iter()
                .any(|e| e["requestId"] == summary["requestId"] && e["outcome"] == outcome)
        );
    }
}

fn relay_evidence(dir: &std::path::Path, reason: &str) -> Value {
    let data = std::fs::read_to_string(dir.join("relay.jsonl")).unwrap();
    let entry = data
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .find(|e| e["event"] == "provider.use" && e["reason"] == reason)
        .expect("relay decision missing");
    assert_eq!(entry["routeFamily"], "responses");
    assert!(entry["priceRevision"].is_number() && entry["rates"]["input"] == 1);
    assert!(entry["toolCount"].as_u64().is_some_and(|v| v > 0));
    assert!(
        entry["confirmedInputTokens"].is_number() && entry["confirmedOutputTokens"].is_number()
    );
    entry
}

#[tokio::test]
async fn relay_limits_stop_the_cli_and_preserve_confirmed_spend() {
    let mut c = Company::new().await;
    c.assign("Ben").await;
    let (_runner,_,dir)=automation(&mut c,"Ben",json!([{"status":429},{"tool":"exec_command","input":{"cmd":"echo ready"},"usage":{"input_tokens":150000,"output_tokens":8,"total_tokens":150008}}])).await;
    let attempt = settled(&c).await;
    assert_eq!(attempt["reason"], "budget-limit");
    assert_eq!(
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    assert_eq!(attempt["costUsd"], 0.150016);
    let stopped = relay_evidence(&dir, "budget-limit");
    assert_eq!(stopped["confirmedCostUsd"], attempt["costUsd"]);
    assert_eq!(stopped["retryCount"], 1);
    assert!(
        std::fs::read_to_string(dir.join("relay.jsonl"))
            .unwrap()
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .any(|e| e["providerStatus"] == 429
                && e["level"] == "WARN"
                && e["streamStage"] == "send")
    );
}

#[tokio::test]
async fn relay_limits_require_reconciliation_when_usage_is_missing() {
    let mut c = Company::new().await;
    c.assign("Ben").await;
    let (_runner, _, dir) = automation(&mut c, "Ben", json!([{"usage":null}])).await;
    let attempt = settled(&c).await;
    assert_eq!(attempt["reason"], "missing-usage");
    let missed = relay_evidence(&dir, "missing-usage");
    assert_eq!(missed["streamStage"], "stream");
    assert_eq!(missed["level"], "ERROR");
    assert_eq!(attempt["status"], "uncertain");
    assert_eq!(
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}
