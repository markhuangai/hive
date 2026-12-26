#[path = "support/runtime_authority.rs"]
mod runtime_authority;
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
    INSERT INTO ticket_actions(id,ticket_id,actor,kind,ready_ms,paused,attempt_id,slot,claimed_ms)
      SELECT id,ticket_id,actor,kind,ready_ms,paused,attempt_id,slot,claimed_ms FROM original.ticket_actions;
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
                "SELECT count(*) FROM tool_policies WHERE json_extract(policy,'$.shell')='off'",
                3,
            ),
            ("SELECT count(*) FROM authorized_runtime_workers", 0),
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
    runner_id: String,
}

async fn automation(
    c: &mut Company,
    who: &str,
    steps: Value,
) -> (Automation, sqlx::SqlitePool, std::path::PathBuf) {
    automation_for(c, &[who], 1, steps).await
}

async fn automation_for(
    c: &mut Company,
    names: &[&str],
    capacity: u16,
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
    for change in [
        runner.envelope(&initial, key, None, 1),
        json!({"kind":"connection","id":connection,"provider":"openai","protocol":"responses","name":"Gateway","baseUrl":ready["url"],"enabled":true,"sharedKeyId":key}),
        json!({"kind":"approve","id":key,"connectionId":connection,"destinationRevision":2}),
        json!({"kind":"price","connectionId":connection,"model":"gpt-5.4","rates":{"input":1,"output":2}}),
    ] {
        edit(c, change, 200).await;
    }
    for who in names {
        let agent = &c.ids[who];
        for change in [
            json!({"kind":"grant","id":key,"agentId":agent,"grant":true}),
            json!({"kind":"binding","harness":"codex","agentId":agent,"connectionId":connection,"keyId":key,"model":"gpt-5.4","maxTurns":6,"seconds":30,"budget":0.1,"enabled":true}),
        ] {
            edit(c, change, 200).await;
        }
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
    let credential = registration["token"].as_str().unwrap();
    let worker = if capacity == 1 {
        native::Worker::start(root.path(), credential, "codex", &codex)
    } else {
        native::Worker::with_capacity(root.path(), credential, "codex", &codex, capacity)
    };
    let runner_id = registration["id"].as_str().unwrap().to_owned();
    for who in names {
        runtime_authority::approve(c, &runner_id, &c.ids[who], "codex").await;
    }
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
            runner_id,
        },
        pool,
        dir,
    )
}

#[tokio::test]
async fn automatic_children_share_five_slots_and_resume_the_parent_only_after_review() {
    let mut c = Company::new().await;
    let agents = ["Ben", "Bea", "Jia", "Sam", "Ari", "Kim", "Maya"];
    for &name in &agents[2..6] {
        let id = format!("agent-{}", Uuid::new_v4());
        c.service
            .post(
                "/api/organization",
                json!({
                    "expectedRevision":c.revision,
                    "change":{"kind":"sme","managerId":c.ids["Maya"],"agentId":id,
                        "name":name,"role":"","responsibilities":"Forecasts"}
                }),
            )
            .await
            .error_for_status()
            .unwrap();
        c.ids.insert(name, id);
        c.revision += 1;
    }
    c.create().await;
    c.handoff("Rowan", "NS-1", "Maya").await;
    let briefs: Vec<_> = agents[..6].iter().map(|who| json!({
        "recipientId":c.ids[who],"title":format!("{who} forecast"),"outcome":"Price one item","criteria":"Cite the order"
    })).collect();
    let submit = |result: &str| {
        json!({"tool":"ticket_submit","input":{
            "operationId":"$operationId","ticketKey":"$ticketKey","expectedAttemptId":"$claimId",
            "result":result,"evidence":[{"kind":"note","body":"Checked costs"}]
        }})
    };
    let mut synthesize = submit("$approvedResults");
    synthesize["input"]["evidence"][0]["body"] = json!("$approvedSources");
    let mut steps = json!({"NS-1":[
        {"tool":"ticket_children","input":{"operationId":"$operationId","ticketKey":"$ticketKey",
            "expectedAttemptId":"$claimId","expectedRevision":"$orgRevision",
            "expectedActivityCount":"$activityCount","expectedMessageCount":"$messageCount","children":briefs}},
        synthesize
    ]});
    for n in 1..=6 {
        let mut step = submit(&format!("Estimate {n}"));
        step["input"]["evidence"][0]["body"] = json!(format!("Order {n}"));
        step["hold"] = if n == 6 { json!("last") } else { json!(true) };
        steps[format!("FIN-{n}")] = json!([step, {"tool":"ticket_review_decide","input":{
            "operationId":"$operationId","ticketKey":"$ticketKey","expectedReviewAttemptId":"$claimId",
            "expectedRevisionId":"$revisionId","expectedRevisionNumber":"$revisionNumber","decision":"approve"
        }}]);
    }
    let (_runner, pool, dir) = automation_for(&mut c, &agents, 5, steps).await;
    let requests = || {
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count()
    };
    timeout(Duration::from_secs(25), async {
        while requests() < 6 {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("planning and five concurrent native provider requests");
    let running = sqlx::query_scalar::<_, String>(
        "SELECT ticket_key FROM runtime_attempts WHERE status='running' ORDER BY ticket_key",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(running, ["FIN-1", "FIN-2", "FIN-3", "FIN-4", "FIN-5"]);
    assert_eq!(
        c.get("Owner", "FIN-6").await["ticket"]["state"]["status"],
        "todo"
    );
    assert_eq!(c.work("Maya").await["active"], 0);
    std::fs::write(dir.join("release"), "").unwrap();
    timeout(Duration::from_secs(25), async {
        while requests() < 8 || !sqlx::query_scalar::<_,bool>(
            "SELECT EXISTS(SELECT 1 FROM runtime_attempts WHERE tool='ticket_review_decide' AND status='completed')"
        ).fetch_one(&pool).await.unwrap() {
            sleep(Duration::from_millis(50)).await;
        }
    }).await.expect("the manager reviews a completed child while the sixth is active");
    assert_eq!(
        c.get("Owner", "FIN-6").await["ticket"]["state"]["status"],
        "in-progress"
    );
    assert_eq!(
        c.get("Owner", "NS-1").await["ticket"]["state"]["status"],
        "waiting"
    );
    std::fs::write(dir.join("release-last"), "").unwrap();
    timeout(Duration::from_secs(45), async {
        while c.work("Rowan").await["next"]["key"] != "NS-1" {
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the synthesized parent reaches its supervisor");
    let parent = c.get("Rowan", "NS-1").await;
    assert_eq!(
        parent["revisions"][0]["result"],
        "Estimate 1, Estimate 2, Estimate 3, Estimate 4, Estimate 5, Estimate 6"
    );
    assert_eq!(
        parent["revisions"][0]["evidence"][0]["body"],
        "Order 1, Order 2, Order 3, Order 4, Order 5, Order 6"
    );
    let attempts = sqlx::query_as::<_, (String, i64, i64)>(
        "SELECT action_kind, count(*), count(DISTINCT claim_id) FROM runtime_attempts
         WHERE agent_id=? GROUP BY action_kind ORDER BY action_kind",
    )
    .bind(&c.ids["Maya"])
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        attempts,
        [("assignment".into(), 2, 2), ("review".into(), 6, 6)]
    );
    assert_eq!(requests(), 14);
}

#[tokio::test]
async fn large_approved_evidence_does_not_block_native_synthesis() {
    let mut c = Company::new().await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Maya").await;
    let claim = c.claim("Maya", "NS-1").await;
    let briefs: Vec<_> = (1..=5).map(|n| json!({
        "recipientId":c.ids["Ben"],"title":format!("Item {n}"),"outcome":"Price it","criteria":"Cite the orders"
    })).collect();
    let group = c
        .act(
            "Maya",
            "NS-1",
            "children",
            json!({
                "expectedRevision":c.revision,"expectedAttemptId":claim["executionAttemptId"],
                "expectedActivityCount":claim["ticket"]["activityCount"],
                "expectedMessageCount":claim["ticket"]["messageCount"],"children":briefs
            }),
        )
        .await;
    // Each real MCP submission fits the transport limit. Together just the
    // five evidence arrays exceed the 12 MiB native launch limit.
    let evidence =
        vec![json!({"kind":"note","body":format!("Order receipt {}", "x".repeat(8178))}); 320];
    for key in group["createdChildKeys"].as_array().unwrap() {
        let key = key.as_str().unwrap();
        let claim = c.claim("Ben", key).await;
        let rev = c.mcp("Ben","ticket_submit",json!({
            "operationId":Uuid::new_v4(),"ticketKey":key,"expectedAttemptId":claim["executionAttemptId"],
            "result":format!("Estimate {key}"),"evidence":evidence
        })).await;
        let mut target = json!({"expectedRevisionId":rev["revisionId"],"expectedRevisionNumber":1});
        let review = c.act("Maya", key, "review_start", target.clone()).await;
        target["expectedReviewAttemptId"] = review["executionAttemptId"].clone();
        target["decision"] = json!("approve");
        c.act("Maya", key, "review_decide", target).await;
    }
    let page = c
        .try_mcp(
            "Maya",
            "ticket_read",
            json!({"ticketKey":"NS-1","historyPage":0}),
        )
        .await
        .expect("the first page must fit the MCP transport before native pickup");
    assert_eq!(page["ticket"]["state"]["status"], "todo");
    let bytes = page.to_string().len();
    assert!(
        bytes < 12 * 1024 * 1024,
        "first page alone uses {bytes} bytes"
    );
    let steps = json!([
        {"tool":"ticket_read","input":{"ticketKey":"$ticketKey","evidenceCursor":"$approvedCursor"}},
        {"tool":"ticket_submit","expectedToolOutput":"Order receipt x","input":{
            "operationId":"$operationId","ticketKey":"$ticketKey","expectedAttemptId":"$claimId",
            "result":"$approvedResults","evidence":[{"kind":"note","body":"Read FIN-1 evidence"}]
        }}
    ]);
    let (_runner, _, _) = automation(&mut c, "Maya", steps).await;
    assert_eq!(settled(&c).await["status"], "completed");
    let parent = c.get("Rowan", "NS-1").await;
    assert_eq!(parent["ticket"]["state"]["status"], "in-review");
    assert_eq!(
        parent["revisions"][0]["result"],
        "Estimate FIN-1, Estimate FIN-2, Estimate FIN-3, Estimate FIN-4, Estimate FIN-5"
    );
    assert_eq!(
        parent["revisions"][0]["evidence"][0]["body"],
        "Read FIN-1 evidence"
    );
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

async fn finance_question() -> Company {
    let c = Company::new().await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Avery").await;
    let a = c.claim("Avery", "NS-1").await;
    c.act(
        "Avery",
        "NS-1",
        "question",
        json!({
            "expectedAttemptId":a["executionAttemptId"],"targetAgentId":c.ids["Ben"],
            "questionPrompt":"Which costs should a reader check?", "blocking":true
        }),
    )
    .await;
    c
}

async fn escalate_route(c: &Company) -> Value {
    let claim = c.claim("Maya", "FIN-1").await;
    let mut handoff = c.brief(&claim, "Ben");
    handoff["expectedRevision"] = json!(0);
    assert_eq!(
        c.call("Maya", "/FIN-1/delegate", handoff, 409).await["code"],
        "stale-assignment"
    );
    c.act(
        "Maya",
        "FIN-1",
        "clarify",
        json!({
            "expectedAttemptId":claim["executionAttemptId"],"routeKind":"escalation",
            "question":"How can I route a stale handoff?", "blocking":true
        }),
    )
    .await
}

#[tokio::test]
async fn clarification_route_survives_paging_and_a_silent_turn_with_one_delivery() {
    let mut c = finance_question().await;
    for _ in 0..2 {
        let question = escalate_route(&c).await;
        let id = &question["clarificationId"];
        let step = c
            .act(
                "Rowan",
                "FIN-1",
                "clarification_claim",
                json!({"clarificationId":id}),
            )
            .await;
        c.act("Rowan","FIN-1","direction",json!({"clarificationId":id,"expectedAttemptId":step["executionAttemptId"],"action":"resolve","decision":"Check the current claim."})).await;
    }
    escalate_route(&c).await;
    assert!(
        c.get("Maya", "FIN-1").await["ticket"]["activityCount"]
            .as_i64()
            .unwrap()
            > 8
    );
    let steps = json!([
        {"questionRoute":{"recipientId":c.ids["Ben"]},"tool":"ticket_read","input":{"ticketKey":"$ticketKey"}},
        {"questionRoute":{"recipientId":c.ids["Ben"]},"text":"I have inspected the Question."},
        {"questionRoute":{"recipientId":c.ids["Ben"],"followUp":true},
         "tool":"ticket_direction","input":{"ticketKey":"$ticketKey","action":"resolve",
             "clarificationId":"$actionId","expectedAttemptId":"$claimId","operationId":"$operationId",
             "decision":"Use the same key with a fresh read and orgRevision."}}
    ]);
    let (_runner, pool, dir) = automation(&mut c, "Rowan", steps).await;
    let result = settled(&c).await;
    assert_eq!(result["reason"], "tool-committed");
    assert_eq!(result["tool"], "ticket_direction");
    assert_eq!(result["generation"], 1);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM runtime_attempts")
            .fetch_one(&pool)
            .await
            .unwrap(),
        1
    );
    let wire = std::fs::read_to_string(dir.join("requests.jsonl")).unwrap();
    assert_eq!(wire.lines().count(), 3);
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM runtime_events WHERE kind='provider.usage'"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        3
    );
    c.handoff("Maya", "FIN-1", "Ben").await;
    let claim = c.claim("Ben", "FIN-1").await;
    let answer = c.act("Ben","FIN-1","submit",json!({"expectedAttemptId":claim["executionAttemptId"],"result":"Measure checking time."})).await;
    assert!(
        c.get("Avery", "NS-1").await["deliveries"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let review = c
        .act(
            "Maya",
            "FIN-1",
            "review_start",
            json!({"expectedRevisionId":answer["revisionId"],"expectedRevisionNumber":1}),
        )
        .await;
    c.act("Maya","FIN-1","review_decide",json!({"expectedReviewAttemptId":review["executionAttemptId"],"expectedRevisionId":answer["revisionId"],"expectedRevisionNumber":1,"decision":"approve"})).await;
    let origin = c.get("Avery", "NS-1").await;
    assert_eq!(origin["deliveries"].as_array().unwrap().len(), 1);
    assert_eq!(origin["deliveries"][0]["answer"], "Measure checking time.");
    assert_eq!(origin["ticket"]["state"]["status"], "todo");
}

#[tokio::test]
async fn clarification_route_names_the_current_report_for_the_manager() {
    let mut c = finance_question().await;
    let question = escalate_route(&c).await;
    let id = &question["clarificationId"];
    let step = c
        .act(
            "Rowan",
            "FIN-1",
            "clarification_claim",
            json!({"clarificationId":id}),
        )
        .await;
    c.act("Rowan","FIN-1","direction",json!({"clarificationId":id,"expectedAttemptId":step["executionAttemptId"],"action":"resolve","decision":"Delegate to the requested reporter."})).await;
    let steps = json!([{"questionRoute":{"recipientId":c.ids["Ben"],"resolvedBy":c.ids["Rowan"]},
      "tool":"ticket_delegate","input":{"ticketKey":"$ticketKey","recipientId":"$questionRecipientId",
       "operationId":"$operationId","expectedAttemptId":"$claimId","expectedRevision":"$orgRevision",
       "expectedActivityCount":"$activityCount","expectedMessageCount":"$messageCount",
       "title":"Reader check","outcome":"Check costs","context":"Independent opinion"}}]);
    let (_runner, _, _) = automation(&mut c, "Maya", steps).await;
    assert_eq!(settled(&c).await["tool"], "ticket_delegate");
    assert_eq!(
        c.get("Maya", "FIN-1").await["ticket"]["assigneeAgentId"],
        c.ids["Ben"]
    );
}

#[tokio::test]
async fn clarification_route_returns_a_misdirected_brief_to_the_requester_for_dispatch() {
    let mut c = Company::new().await;
    let key = c.assign("Ada").await;
    let claim = c.claim("Ada", &key).await;
    let ask = c.act("Ada", &key, "clarify", json!({
        "routeKind":"brief","blocking":true,"question":"Please obtain a cost check from Ben.",
        "expectedAttemptId":claim["executionAttemptId"]
    })).await;
    let id = &ask["clarificationId"];
    let step = c
        .act(
            "Avery",
            &key,
            "clarification_claim",
            json!({"clarificationId":id}),
        )
        .await;
    let resumed = c
        .act(
            "Avery",
            &key,
            "direction",
            json!({
                "clarificationId":id,"expectedAttemptId":step["executionAttemptId"],
                "action":"resolve","decision":"Ask Ben via a blocking Question on this ticket."
            }),
        )
        .await;
    assert_eq!(resumed["assistanceRequests"], json!([]));
    let steps = json!([{"questionRoute":{"recipientId":null,"resolvedBy":c.ids["Avery"],"colleagueId":c.ids["Ben"]},
        "tool":"ticket_question","input":{"ticketKey":"$ticketKey","expectedAttemptId":"$claimId",
        "targetAgentId":c.ids["Ben"],"blocking":true,"questionPrompt":"Check costs.","operationId":"$operationId"}}]);
    let (_runner, _, _) = automation(&mut c, "Ada", steps).await;
    assert_eq!(settled(&c).await["tool"], "ticket_question");
    let origin = c.get("Ada", &key).await;
    let requests = origin["assistanceRequests"].as_array().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["routingManagerId"], c.ids["Avery"]);
    assert_eq!(requests[0]["targetAgentId"], c.ids["Ben"]);
    let dispatched = c
        .act(
            "Avery",
            &key,
            "dispatch",
            json!({"assistanceRequestId":requests[0]["id"]}),
        )
        .await;
    assert_eq!(dispatched["ticket"]["key"], "FIN-1");
}

#[tokio::test]
async fn clarification_route_stops_after_two_silent_responses() {
    let mut c = finance_question().await;
    escalate_route(&c).await;
    let (_runner, _, dir) = automation(&mut c, "Rowan", json!([{}, {}])).await;
    let result = settled(&c).await;
    assert_eq!(result["reason"], "no-submission");
    assert_eq!(
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count(),
        2
    );
    assert_eq!(
        c.get("Maya", "FIN-1").await["ticket"]["state"]["status"],
        "waiting"
    );
}

#[tokio::test]
async fn clarification_route_does_not_direct_a_former_report_or_continue_after_a_command() {
    let mut c = finance_question().await;
    c.edit_ben("Avery", 1).await;
    escalate_route(&c).await;
    let steps = json!([
        {"questionRoute":{"recipientId":null},"tool":"exec_command","input":{"cmd":"printf done"}},
        {"text":"No direction."}
    ]);
    let (_runner, _, dir) = automation(&mut c, "Rowan", steps).await;
    let result = settled(&c).await;
    assert_eq!(result["reason"], "no-submission");
    assert_eq!(
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count(),
        2
    );
}

async fn set_manual(c: &Company, who: &str) {
    let agent = &c.ids[who];
    let edit = json!({"operationId":Uuid::new_v4(),"mode":"manual","expectedRevision":0});
    c.service
        .client
        .post(c.service.url(&format!("/api/agents/{agent}/start-mode")))
        .header("Origin", &c.service.base)
        .header("x-operation-id", edit["operationId"].as_str().unwrap())
        .json(&edit)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
}

async fn start_manual(c: &Company, who: &str, key: &str) {
    let agent = &c.ids[who];
    let work = c.get("Owner", &format!("work/{agent}")).await;
    assert!(work["next"].is_null());
    assert_eq!(work["manual"][0]["key"], key);
    let selected = &work["manual"][0];
    let mut start = selected["start"].clone();
    start
        .as_object_mut()
        .unwrap()
        .retain(|k, _| k.starts_with("expected") || k == "occurrence");
    start["agentId"] = json!(agent);
    start["actionId"] = selected["actionId"].clone();
    start["actionKind"] = selected["actionKind"].clone();
    c.act("Owner", key, "start", start).await;
}

#[tokio::test]
async fn failed_and_manual_children_need_individual_recovery_and_approval() {
    let mut c = Company::new().await;
    set_manual(&c, "Bea").await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Maya").await;
    let claim = c.claim("Maya", "NS-1").await;
    c.act("Maya", "NS-1", "children", json!({
        "expectedAttemptId":claim["executionAttemptId"],"expectedRevision":c.revision,
        "expectedActivityCount":claim["ticket"]["activityCount"],"expectedMessageCount":claim["ticket"]["messageCount"],
        "children":[{"recipientId":c.ids["Ben"],"title":"Costs","outcome":"Publish costs","criteria":"Show unit costs","requiredFiles":["cost.txt"]},
            {"recipientId":c.ids["Bea"],"title":"Units","outcome":"Count units","criteria":"Reconcile orders"}]
    })).await;
    let steps = json!([
        {"tool":"exec_command","input":{"cmd":"printf 42 > cost.txt"}},
        {"tool":"attachment_publish","input":{"operationId":"$operationId","path":"cost.txt"}},
        {"text":"Stopped before submitting."}
    ]);
    let (_runner, _, _) = automation(&mut c, "Ben", steps).await;
    let failed = settled(&c).await;
    assert_eq!(failed["status"], "failed");
    assert_eq!(failed["reason"], "no-submission");
    assert_eq!(c.work("Maya").await["waiting"][0]["blockerCount"], 2);
    c.call("Bea", "/claim", json!({"ticketKey":"FIN-2"}), 409)
        .await;
    start_manual(&c, "Bea", "FIN-2").await;
    let bea = c.claim("Bea", "FIN-2").await;
    let file = c.get("Owner", "FIN-1/attachments").await["attachments"][0].clone();
    assert_eq!(file["name"], "cost.txt");
    let path = format!("/FIN-1/attachments/{}", file["id"].as_str().unwrap());
    assert_eq!(c.send("Bea", &path, Value::Null).await.status(), 403);
    let ben = c.get("Ben", "FIN-1").await;
    let mut input = json!({"expectedAttemptId":ben["ticket"]["state"]["executionAttemptId"],
        "result":"Verified 42","evidence":[{"kind":"note","body":"Reconciled"}]});
    assert_eq!(
        c.call("Ben", "/FIN-1/submit", input.clone(), 409).await["code"],
        "attachment-unconfirmed"
    );
    input["attachmentIds"] = json!([file["id"]]);
    let units = json!({"expectedAttemptId":bea["executionAttemptId"],"result":"Six",
        "evidence":[{"kind":"note","body":"Counted"}]});
    for (who, key, submission, remaining) in
        [("Bea", "FIN-2", units, 2), ("Ben", "FIN-1", input, 1)]
    {
        let rev = c.act(who, key, "submit", submission).await;
        assert_eq!(
            c.work("Maya").await["waiting"][0]["blockerCount"],
            remaining
        );
        let mut decision =
            json!({"expectedRevisionId":rev["revisionId"],"expectedRevisionNumber":1});
        let review = c.act("Maya", key, "review_start", decision.clone()).await;
        decision["expectedReviewAttemptId"] = review["executionAttemptId"].clone();
        decision["decision"] = json!("approve");
        c.act("Maya", key, "review_decide", decision).await;
    }
    let synthesis = c.claim("Maya", "NS-1").await;
    let receipt = &synthesis["children"][0]["approvedWork"]["attachments"][0];
    for field in ["id", "name", "size", "digest"] {
        assert_eq!(receipt[field], file[field]);
    }
    assert_eq!(c.send("Maya", &path, Value::Null).await.status(), 403);
}

#[tokio::test]
async fn clarification_route_respects_manual_selection() {
    let mut c = finance_question().await;
    escalate_route(&c).await;
    set_manual(&c, "Rowan").await;
    start_manual(&c, "Rowan", "FIN-1").await;
    let (_runner, _, dir) = automation(&mut c, "Rowan", json!([{}])).await;
    let result = settled(&c).await;
    assert_eq!(result["reason"], "no-submission");
    assert_eq!(
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count(),
        1
    );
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
    let (runner,pool,dir)=automation(&mut c,"Ben",json!([{"hold":true,"tool":"ticket_submit","input":{"ticketKey":"$ticketKey","expectedAttemptId":"$claimId","operationId":"$operationId","result":"Late","evidence":[{"kind":"note","body":"Late"}]}}])).await;
    timeout(Duration::from_secs(20), async {
        while std::fs::metadata(dir.join("requests.jsonl")).unwrap().len() == 0 {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    runtime_authority::change(
        &c,
        json!({"kind":"revokeRuntime","runnerId":runner.runner_id,"agentId":c.ids["Ben"]}),
    )
    .await;
    let attempt = settled(&c).await;
    std::fs::write(dir.join("release"), "").unwrap();
    assert_eq!(attempt["status"], "cancelled");
    assert!(
        c.get("Owner", &key).await["revisions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    // The authenticated fake relay is still listening, but neither read surface nor
    // poll dispatch may treat its different recovery identity as this installation's.
    assert_eq!(state(&c).await["runnerAvailable"], true);
    sqlx::query("UPDATE hive_runtime SET recovery_key_id=?")
        .bind("0".repeat(64))
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(state(&c).await["runnerAvailable"], false);
    let history = c
        .service
        .client
        .get(c.service.url(&format!("/api/runtime?ticketKey={key}")))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(history["runnerAvailable"], false);
    assert_eq!(history["attempts"].as_array().unwrap().len(), 1);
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
    for i in 0..25 {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO runtime_attempts
            (id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,status,
             reason,operation_id,started_at,lease_until,config,generation)
             SELECT ?1,installation_id,agent_id,ticket_key,?1,action_kind,?1,slot,'completed',
              reason,?1,3,lease_until,config,generation FROM runtime_attempts WHERE id=?2",
        )
        .bind(&id)
        .bind(&attempts[1])
        .execute(&pool)
        .await
        .unwrap();
        if i == 0 {
            attempts.push(id);
        }
    }
    let page = read(&agent)
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(page["attempts"].as_array().unwrap().len(), 25);
    assert_eq!(page["nextCursor"], attempts[4]);
    assert_eq!(page["toolCalls"], json!([]));
    let older = read(&format!("{agent}&before={}", attempts[4]))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(older["attempts"].as_array().unwrap().len(), 3);
    assert_eq!(older["attempts"][0]["id"], attempts[1]);
    assert_eq!(older["toolCalls"].as_array().unwrap().len(), 19);
    assert!(older["nextCursor"].is_null());
    let failed = read(&format!("{agent}&status=failed"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(failed["attempts"], older["attempts"]);
    let mut rejected = Vec::new();
    for query in [
        &format!("{agent}&before={}", attempts[2]),
        &format!("{agent}&status=unknown"),
        "?ticketKey=NS-1&status=failed",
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

#[tokio::test]
async fn hive_84_schema_ten_upgrade_preserves_explicit_native_stop_without_a_resave() {
    // An actual schema-ten input, not a current database with its version counter changed.
    // Take only the temporary company's identities; do not copy any ticket or runner.
    let mut c = Company::new().await;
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
    sqlx::migrate!().run_to(10, &pool).await.unwrap();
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
        "INSERT INTO owners SELECT singleton,owner_id,password_hash,created_at FROM original.owners;
         INSERT INTO companies SELECT singleton,id,owner_id,name,root_agent_id,board_id,revision,
             setup_operation_id,setup_company_name,setup_manager_name,created_at FROM original.companies;
         INSERT INTO agents SELECT id,company_id,kind,name,manager_id,role,responsibilities,scale,
             created_at FROM original.agents;
         INSERT INTO boards SELECT id,company_id,owner_agent_id,team_name,prefix,created_at FROM original.boards;
         INSERT INTO prefixes SELECT prefix,board_id,issued_at FROM original.prefixes;",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    let key = Uuid::new_v4().to_string();
    let connection = Uuid::new_v4().to_string();
    let recovery = "ab".repeat(32);
    sqlx::query("UPDATE hive_runtime SET recovery_key_id=? WHERE singleton=1")
        .bind(&recovery)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO provider_keys(id,name,version,revoked,ciphertext,operation_id,recovery_key_id)
         VALUES(?,'Fixture',1,0,'unusable-test-envelope',?,?)",
    )
    .bind(&key)
    .bind(Uuid::new_v4().to_string())
    .bind(&recovery)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO provider_connections(id,name,provider,base_url,enabled,revision,
            destination_revision,shared_key_id,protocol)
         VALUES(?,'Fixture','claude','https://127.0.0.1:1',1,1,1,?,'messages')",
    )
    .bind(&connection)
    .bind(&key)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("INSERT INTO provider_approvals VALUES(?,?,1)")
        .bind(&key)
        .bind(&connection)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO model_prices(connection_id,destination_revision,model,revision,custom)
         VALUES(?,1,'fixture-model',1,'{\"input\":1,\"output\":2}')",
    )
    .bind(&connection)
    .execute(&mut *tx)
    .await
    .unwrap();
    for (name, enabled) in [("Rowan", true), ("Maya", false), ("Ben", true)] {
        let agent = &c.ids[name];
        sqlx::query("INSERT INTO provider_grants VALUES(?,?)")
            .bind(&key)
            .bind(agent)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO agent_bindings(agent_id,connection_id,key_id,destination_revision,model,
                max_turns,seconds,budget,enabled,levels,harness)
             VALUES(?,?,?,1,'fixture-model',2,30,0.25,?,'[]','claude')",
        )
        .bind(agent)
        .bind(&connection)
        .bind(&key)
        .bind(enabled)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    // In schema ten the seeded installation row alone is not an owner action. Ben, unlike
    // Rowan, has an explicit revocation with both the policy row and historic change-log entry.
    sqlx::query(
        "INSERT INTO tool_policies(id,agent_id,policy,native_allowed)
         SELECT 'agent:'||?, ?, policy,1 FROM tool_policies WHERE id='instance'",
    )
    .bind(&c.ids["Ben"])
    .bind(&c.ids["Ben"])
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("UPDATE tool_policies SET native_allowed=0 WHERE agent_id=?")
        .bind(&c.ids["Ben"])
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM change_log WHERE subject='agent:'||? AND kind='tool_policy.saved'",
        )
        .bind(&c.ids["Ben"])
        .fetch_one(&mut *tx)
        .await
        .unwrap(),
        1
    );
    tx.commit().await.unwrap();
    pool.close().await;
    c.service.directory = destination;
    c.service.restart().await;
    c.service
        .post("/api/sign-in", json!({"password":support::test_password()}))
        .await
        .error_for_status()
        .unwrap();
    let catalog = state(&c).await;
    for (name, expected) in [("Rowan", true), ("Maya", false), ("Ben", false)] {
        let binding = catalog["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|binding| binding["agentId"] == c.ids[name])
            .expect("the upgrade must preserve the binding");
        assert_eq!(
            binding["enabled"].as_bool(),
            Some(expected),
            "schema-ten upgrade changed intent for {name}: untouched, already off, and explicitly revoked must remain distinct"
        );
    }
}

#[tokio::test]
async fn hive_84_manual_start_survives_restart_and_only_one_poll_can_claim_that_selection() {
    let mut c = Company::new().await;
    let older = c.assign("Ben").await;
    let second = c.assign("Ben").await;
    let agent = &c.ids["Ben"];
    let mode_url = c.service.url(&format!("/api/agents/{agent}/start-mode"));
    let mode_operation = Uuid::new_v4();
    let mode_payload = json!({"operationId":mode_operation,"mode":"manual","expectedRevision":0});
    for _ in 0..2 {
        let response = c
            .service
            .client
            .post(&mode_url)
            .header("Origin", &c.service.base)
            .header("x-operation-id", mode_operation.to_string())
            .json(&mode_payload)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.json::<Value>().await.unwrap()["revision"], 1);
    }
    let work = c.get("Owner", &format!("work/{agent}")).await;
    assert!(work["next"].is_null());
    assert!(work["queue"].as_array().unwrap().is_empty());
    assert_eq!(work["manual"].as_array().unwrap().len(), 2);
    let selected = &work["manual"][1];
    assert_eq!(selected["key"], second);
    let operation = Uuid::new_v4();
    let start = json!({"operationId":operation,"agentId":agent,"actionId":selected["actionId"],
        "actionKind":selected["actionKind"],"occurrence":selected["start"]["occurrence"],
        "expectedModeRevision":selected["start"]["expectedModeRevision"],
        "expectedGeneration":selected["start"]["expectedGeneration"],
        "expectedClaimId":selected["start"]["expectedClaimId"]});
    let path = format!("/{second}/start");
    c.call("Ben", &path, start.clone(), 403).await;
    assert_eq!(
        c.call("Owner", &path, start.clone(), 200).await["outcome"],
        "committed"
    );
    assert_eq!(
        c.call("Owner", &path, start.clone(), 200).await["outcome"],
        "replayed"
    );
    let mut altered = start.clone();
    altered["expectedGeneration"] = json!(7);
    assert_eq!(
        c.call("Owner", &path, altered, 409).await["code"],
        "operation-id-conflict"
    );
    c.service.restart().await;
    let still = c.get("Owner", &format!("work/{agent}")).await;
    assert_eq!(still["next"]["key"], second);
    assert_eq!(still["manual"][0]["start"]["selected"], false);
    assert_eq!(still["manual"][1]["start"]["selected"], true);
    let (left, right) = tokio::join!(
        c.send("Ben", "/claim", json!({"ticketKey":second})),
        c.send("Ben", "/claim", json!({"ticketKey":second})),
    );
    let mut codes = [left.status().as_u16(), right.status().as_u16()];
    codes.sort_unstable();
    assert_eq!(codes, [200, 409]);
    assert_eq!(
        c.get("Owner", &older).await["ticket"]["state"]["status"],
        "todo"
    );
    let later = c.get("Owner", &format!("work/{agent}")).await;
    assert_eq!(
        later["active"], 1,
        "one selection does not fill both Scale slots"
    );
    assert!(later["next"].is_null());
    assert_eq!(later["manual"][0]["key"], older);
    assert_eq!(
        c.call("Owner", &path, start, 200).await["outcome"],
        "replayed"
    );
    let no_run = c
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
        no_run["attempts"],
        json!([]),
        "an external pickup isn't native execution"
    );
}

#[tokio::test]
async fn hive_84_legacy_binding_and_initial_mode_commit_together_and_stale_edit_rolls_back() {
    let c = Company::new().await;
    let root = &c.ids["Rowan"];
    let connection = Uuid::new_v4().to_string();
    let key = Uuid::new_v4().to_string();
    let fingerprint = "a".repeat(64);
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(c.service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let mut tx = db.begin().await.unwrap();
    // Setup only a disposable provider/key/price record at an unreachable HTTPS
    // destination. No relay, worker, usable key, or provider is present.
    sqlx::query("UPDATE hive_runtime SET recovery_key_id=?")
        .bind(&fingerprint)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO provider_keys(id,name,version,ciphertext,operation_id,recovery_key_id)
        VALUES(?,'Unavailable fixture key',1,'unusable.synthetic.envelope.no.dispatch',?,?)",
    )
    .bind(&key)
    .bind(Uuid::new_v4().to_string())
    .bind(&fingerprint)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("INSERT INTO provider_connections(id,name,provider,base_url,enabled,revision,destination_revision,shared_key_id,protocol)
        VALUES(?,'Unavailable fixture','openai','https://127.0.0.1:1/v1',1,1,1,?,'responses')")
        .bind(&connection).bind(&key).execute(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO provider_approvals VALUES(?,?,1)")
        .bind(&key)
        .bind(&connection)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO provider_grants VALUES(?,?)")
        .bind(&key)
        .bind(root)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO model_prices VALUES(?,1,'gpt-5.4',1,NULL,json_object('input',1,'output',2))",
    )
    .bind(&connection)
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();

    let mut binding = json!({"kind":"binding","harness":"codex","agentId":root,"connectionId":connection,
        "keyId":key,"model":"gpt-5.4","maxTurns":6,"seconds":30,"budget":0.1,"enabled":true,
        "startMode":"manual","expectedStartModeRevision":0});
    edit(&c, binding.clone(), 200).await;
    binding["seconds"] = json!(31);
    edit(&c, binding.clone(), 409).await;
    let (mode, revision, seconds): (String, i64, i64) = sqlx::query_as(
        "SELECT m.mode,m.revision,b.seconds
        FROM agent_start_modes m JOIN agent_bindings b ON b.agent_id=m.agent_id WHERE m.agent_id=?",
    )
    .bind(root)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!((mode.as_str(), revision, seconds), ("manual", 1, 30));
    binding.as_object_mut().unwrap().remove("startMode");
    binding
        .as_object_mut()
        .unwrap()
        .remove("expectedStartModeRevision");
    edit(&c, binding, 200).await;
    let (mode, revision, seconds): (String, i64, i64) = sqlx::query_as(
        "SELECT m.mode,m.revision,b.seconds
        FROM agent_start_modes m JOIN agent_bindings b ON b.agent_id=m.agent_id WHERE m.agent_id=?",
    )
    .bind(root)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!((mode.as_str(), revision, seconds), ("manual", 1, 31));
    let key = c.create().await;
    assert_eq!(key["ticket"]["key"], "NS-1");
    let work = c.get("Owner", &format!("work/{root}")).await;
    assert!(work["next"].is_null());
    assert_eq!(
        work["manual"][0]["readiness"]["status"],
        "waiting-for-start"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM runtime_attempts")
            .fetch_one(&db)
            .await
            .unwrap(),
        0
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM runtime_authorizations")
            .fetch_one(&db)
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn hive_86_restricted_retry_is_denied_for_automatic_and_manual_in_the_same_history_gate() {
    let c = Company::new().await;
    c.create().await;
    let claim = c.claim("Rowan", "NS-1").await;
    let actor = &c.ids["Rowan"];
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(c.service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let attempt = Uuid::new_v4();
    let action = &claim["ticket"]["id"];
    sqlx::query("INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,
        status,reason,operation_id,started_at,lease_until,config,generation)
        SELECT ?,installation_id,?,'NS-1',?,'assignment',?,1,'failed','timeout',?,unixepoch(),unixepoch(),
           json_object('model','synthetic','connectionId',?),1 FROM hive_runtime")
        .bind(attempt.to_string()).bind(actor).bind(action.as_str().unwrap())
        .bind(claim["executionAttemptId"].as_str().unwrap()).bind(Uuid::new_v4().to_string())
        .bind(Uuid::new_v4().to_string()).execute(&db).await.unwrap();
    let history = || {
        c.service
            .client
            .get(c.service.url("/api/runtime?ticketKey=NS-1"))
            .send()
    };
    let before = history()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(before["attempts"][0]["canRetry"], true);
    assert_eq!(before["readiness"]["status"], "timed-out");
    runtime_authority::change(
        &c,
        json!({"kind":"setTicketBlock","ticketKey":"NS-1","blocked":true}),
    )
    .await;
    for mode in ["automatic", "manual"] {
        if mode == "manual" {
            let op = Uuid::new_v4();
            c.service
                .client
                .post(c.service.url(&format!("/api/agents/{actor}/start-mode")))
                .header("Origin", &c.service.base)
                .header("x-operation-id", op.to_string())
                .json(&json!({"operationId":op,"mode":"manual","expectedRevision":0}))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
        }
        let denied = history()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(denied["attempts"][0]["canRetry"], false);
        assert_eq!(
            denied["attempts"][0]["retryBlockedReason"],
            "ticket-restricted"
        );
        assert_eq!(denied["readiness"]["status"], "restricted-ticket");
        let op = Uuid::new_v4();
        let request=c.service.post("/api/runtime",
            json!({"operationId":op,"attemptId":attempt,"action":"retry","expectedGeneration":1})).await;
        assert!(request.status().is_client_error());
        assert_eq!(
            request.json::<Value>().await.unwrap()["code"],
            "ticket-restricted"
        );
        let retained: String = sqlx::query_scalar("SELECT status FROM runtime_attempts WHERE id=?")
            .bind(attempt.to_string())
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(retained, "failed");
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM manual_starts")
            .fetch_one(&db)
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn hive_82_external_http_and_mcp_pickup_is_in_progress_until_the_ordinary_turn_ends() {
    for use_mcp in [false, true] {
        let c = Company::new().await;
        let created = c.create().await;
        let actor = &c.ids["Rowan"];
        let id = created["ticket"]["id"].as_str().unwrap();
        let claimed = if use_mcp {
            c.mcp(
                "Rowan",
                "ticket_claim",
                json!({"operationId":Uuid::new_v4(),"ticketKey":"NS-1"}),
            )
            .await
        } else {
            c.claim("Rowan", "NS-1").await
        };
        let claim = claimed["executionAttemptId"].as_str().unwrap();
        assert_eq!(claimed["ticket"]["state"]["executionAttemptId"], claim);
        let history = || {
            c.service
                .client
                .get(c.service.url("/api/runtime?ticketKey=NS-1"))
                .send()
        };
        let teams = || {
            c.service
                .client
                .get(c.service.url("/api/teams/status"))
                .send()
        };
        let tracked = c.get("Owner", "NS-1").await;
        assert_eq!(tracked["readiness"]["status"], "running");
        assert_eq!(tracked["readiness"]["nextAction"], "none");
        assert!(
            tracked["readiness"]["message"]
                .as_str()
                .unwrap()
                .contains("outside a Hive runner")
        );
        let native = history()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(native["readiness"]["status"], "running");
        assert_eq!(native["attempts"], json!([]));
        let active = teams()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let work = active["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["agentId"] == actor.as_str())
            .unwrap();
        assert_eq!(work["workingActionIds"], json!([id]));
        let reply = json!({"operationId":Uuid::new_v4(),"ticketKey":"NS-1","body":"Synthetic end of the ordinary turn"});
        if use_mcp {
            c.mcp("Rowan", "ticket_message_append", reply).await;
        } else {
            c.act(
                "Rowan",
                "NS-1",
                "messages",
                json!({"body":"Synthetic end of the ordinary turn"}),
            )
            .await;
        }
        let waiting = history()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(waiting["readiness"]["status"], "awaiting-conversation");
        assert_eq!(waiting["attempts"], json!([]));
        assert_eq!(
            c.get("Owner", "NS-1").await["ticket"]["state"]["executionAttemptId"],
            claim
        );
        let idle = teams()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let work = idle["agents"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["agentId"] == actor.as_str())
            .unwrap();
        assert_eq!(work["workingActionIds"], json!([]));
    }
}

#[tokio::test]
async fn clarification_route_has_no_follow_up_at_the_turn_limit() {
    let mut c = finance_question().await;
    escalate_route(&c).await;
    let mut steps = vec![json!({"tool":"ticket_read","input":{"ticketKey":"$ticketKey"}}); 5];
    steps.push(json!({}));
    let (_runner, pool, dir) = automation(&mut c, "Rowan", json!(steps)).await;
    assert_eq!(settled(&c).await["reason"], "no-submission");
    assert_eq!(
        std::fs::read_to_string(dir.join("requests.jsonl"))
            .unwrap()
            .lines()
            .count(),
        6
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM runtime_events WHERE kind='runtime.followup'"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        0
    );
}

#[tokio::test]
async fn clarification_route_stops_when_a_session_grant_is_withdrawn() {
    let mut c = finance_question().await;
    let (mut runner, pool, dir) = automation(&mut c, "Rowan", json!([{"hold":true}, {}])).await;
    let secret = Uuid::new_v4();
    edit(
        &c,
        runner._relay.environment(&state(&c).await, secret, 1),
        200,
    )
    .await;
    let grant = |enabled: bool| {
        json!({
            "kind":"environmentGrant","agentId":c.ids["Rowan"],"runnerId":runner.runner_id,
            "id":secret,"variable":"PROJECT_TOKEN","grant":enabled
        })
    };
    edit(&c, grant(true), 200).await;
    escalate_route(&c).await;
    let requests = dir.join("requests.jsonl");
    timeout(Duration::from_secs(20), async {
        while std::fs::metadata(&requests).unwrap().len() == 0 {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    edit(&c, grant(false), 200).await;
    std::fs::write(dir.join("release"), "").unwrap();
    let result = settled(&c).await;
    assert_eq!(result["status"], "cancelled");
    assert_eq!(
        std::fs::read_to_string(requests).unwrap().lines().count(),
        1
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM runtime_events WHERE kind='runtime.followup'"
        )
        .fetch_one(&pool)
        .await
        .unwrap(),
        0
    );
}
