mod support;

use serde_json::{Value, json};
use support::{Service, test_password};
use uuid::Uuid;

async fn company() -> (Service, Value) {
    let service = Service::start().await;
    let code = service.code(600);
    for (path, input) in [
        (
            "/api/enroll",
            json!({"code":code,"password":test_password()}),
        ),
        ("/api/sign-in", json!({"password":test_password()})),
    ] {
        assert_eq!(service.post(path, input).await.status(), 200);
    }
    let setup = service.post("/api/company",json!({"operationId":Uuid::new_v4(),"companyName":"Northstar Studio","rootManagerName":"Rowan"})).await.error_for_status().unwrap().json::<Value>().await.unwrap();
    (service, setup["organization"].clone())
}

async fn write(service: &Service, path: &str, input: &Value) -> reqwest::Response {
    service
        .client
        .post(service.url(path))
        .header("Origin", &service.base)
        .header("x-operation-id", input["operationId"].as_str().unwrap())
        .json(input)
        .send()
        .await
        .unwrap()
}

async fn read(service: &Service, path: &str) -> Value {
    service
        .client
        .get(service.url(path))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

#[tokio::test]
async fn owner_request_is_one_durable_record_across_retries_and_restart() {
    let (mut service, org) = company().await;
    let input = json!({"operationId":Uuid::new_v4(),"body":"  Forecast revenue. "});
    let (first, retry) = tokio::join!(
        write(&service, "/api/tickets", &input),
        write(&service, "/api/tickets", &input)
    );
    assert_eq!(first.status(), 200);
    assert_eq!(retry.status(), 200);
    let created = first.json::<Value>().await.unwrap();
    let replay = retry.json::<Value>().await.unwrap();
    assert_eq!(created["ticket"], replay["ticket"]);
    assert_eq!(created["messages"], replay["messages"]);
    assert_ne!(created["outcome"], replay["outcome"]);
    let ticket = &created["ticket"];
    assert_eq!(ticket["key"], "NS-1");
    assert_eq!(ticket["boardId"], org["boardId"]);
    assert_eq!(ticket["assigneeAgentId"], org["rootAgentId"]);
    assert_eq!(ticket["state"]["status"], "todo");
    assert_eq!(ticket["requester"]["kind"], "owner");
    assert_eq!(created["messages"][0]["body"], "Forecast revenue.");
    assert_eq!(created["messages"][0]["sequence"], 1);
    assert_eq!(created["messages"][0]["id"], ticket["openingMessageId"]);
    service.restart().await;
    let detail = read(&service, "/api/tickets/NS-1").await;
    assert_eq!(detail["ticket"], *ticket);
    assert_eq!(detail["messages"], created["messages"]);
    assert_eq!(detail["activities"], created["activities"]);
    let different = json!({"operationId":input["operationId"],"body":"Changed"});
    let conflict = write(&service, "/api/tickets", &different).await;
    assert_eq!(conflict.status(), 409);
    assert_eq!(
        conflict.json::<Value>().await.unwrap()["code"],
        "operation-id-conflict"
    );
    let second = json!({"operationId":Uuid::new_v4(),"body":input["body"]});
    assert_eq!(
        write(&service, "/api/tickets", &second)
            .await
            .json::<Value>()
            .await
            .unwrap()["ticket"]["key"],
        "NS-2"
    );
    let list = read(&service, "/api/tickets").await;
    assert_eq!(list["tickets"].as_array().unwrap().len(), 2);
    assert_eq!(list["tickets"][0], *ticket);
    service.stop();
    assert!(service.log_dir().exists());
    let logs = service.logs();
    assert!(!logs.contains("Forecast revenue."));
    let events: Vec<Value> = logs
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|e| {
            e["event"] == "ticket.create"
                && e["operationId"] == input["operationId"]
                && (e["outcome"] == "committed" || e["outcome"] == "replayed")
        })
        .collect();
    assert_eq!(events.len(), 2);
    assert_ne!(events[0]["requestId"], events[1]["requestId"]);
    for event in events {
        assert_eq!(event["messageId"], ticket["openingMessageId"]);
        assert_eq!(event["messageSequence"], 1);
        assert_eq!(
            event["level"],
            if event["committed"] == true {
                "INFO"
            } else {
                "WARN"
            }
        );
        assert_eq!(event["attempt"], 1);
    }
}

async fn credential(service: &Service, agent: &Value) -> Value {
    service
        .post(
            "/api/agent-credential",
            json!({"agentId":agent,"operationId":Uuid::new_v4()}),
        )
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

async fn agent_write(
    service: &Service,
    credential: &Value,
    path: &str,
    input: &Value,
) -> reqwest::Response {
    reqwest::Client::new()
        .post(service.url(path))
        .bearer_auth(credential["token"].as_str().unwrap())
        .header("Origin", &service.base)
        .header("x-operation-id", input["operationId"].as_str().unwrap())
        .json(input)
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn the_root_claim_and_follow_up_are_authorized_and_serialized() {
    let (mut service, org) = company().await;
    let root = credential(&service, &org["rootAgentId"]).await;
    let claim = "/api/tickets/claim";
    let messages = "/api/tickets/NS-1/messages";
    let target = json!({"operationId":Uuid::new_v4(),"ticketKey":"NS-1"});
    let next = json!({"operationId":Uuid::new_v4()});
    let question = json!({"operationId":Uuid::new_v4(),"body":"Which year?"});
    assert_eq!(
        agent_write(&service, &root, claim, &next).await.status(),
        409
    );
    for body in ["First", "Second"] {
        let create = json!({"operationId":Uuid::new_v4(),"body":body});
        assert_eq!(
            agent_write(&service, &root, "/api/tickets", &create)
                .await
                .status(),
            403
        );
        assert_eq!(write(&service, "/api/tickets", &create).await.status(), 200);
    }
    let other = format!("agent-{}", Uuid::new_v4());
    let change = json!({"kind":"sme","agentId":other,"managerId":org["rootAgentId"],"name":"Alex","role":"","responsibilities":"Reports"});
    assert_eq!(
        service
            .post(
                "/api/organization",
                json!({"expectedRevision":0,"change":change})
            )
            .await
            .status(),
        200
    );
    let unrelated = credential(&service, &json!(other)).await;
    assert_eq!(
        agent_write(&service, &unrelated, messages, &question)
            .await
            .status(),
        403
    );
    assert_eq!(
        reqwest::Client::new()
            .get(service.url("/api/tickets"))
            .bearer_auth(unrelated["token"].as_str().unwrap())
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(write(&service, claim, &target).await.status(), 403);
    assert_eq!(
        agent_write(&service, &root, messages, &question)
            .await
            .status(),
        409
    );
    let skip = json!({"operationId":Uuid::new_v4(),"ticketKey":"NS-2"});
    assert_eq!(
        agent_write(&service, &root, claim, &skip).await.status(),
        409
    );
    let (left, right) = tokio::join!(
        agent_write(&service, &root, claim, &target),
        agent_write(&service, &root, claim, &next)
    );
    let (winner, op, loser) = if left.status() == 200 {
        (left, &target, right)
    } else {
        (right, &next, left)
    };
    assert_eq!(winner.status(), 200);
    assert_eq!(loser.status(), 409);
    let claimed = winner.json::<Value>().await.unwrap();
    assert_eq!(claimed["ticket"]["key"], "NS-1");
    assert_eq!(
        claimed["ticket"]["state"]["executionAttemptId"],
        claimed["activities"][1]["id"]
    );
    assert_eq!(
        agent_write(&service, &root, claim, &skip)
            .await
            .json::<Value>()
            .await
            .unwrap()["code"],
        "active-slot-occupied"
    );
    let interruption = json!({"operationId":Uuid::new_v4(),"body":"Replace the active request."});
    assert_eq!(write(&service, messages, &interruption).await.status(), 409);
    assert_eq!(
        read(&service, "/api/tickets/NS-1").await["messages"],
        claimed["messages"]
    );
    let asked = agent_write(&service, &root, messages, &question)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(asked["ticket"]["nextActor"]["kind"], "owner");
    let answer = json!({"operationId":question["operationId"],"body":"Next year."});
    assert_eq!(write(&service, messages, &answer).await.status(), 200);
    service.restart().await;
    for (path, input) in [(claim, op), (messages, &question)] {
        let replay = agent_write(&service, &root, path, input)
            .await
            .json::<Value>()
            .await
            .unwrap();
        assert_eq!(replay["outcome"], "replayed");
        assert_eq!(replay["ticket"]["state"], claimed["ticket"]["state"]);
        assert_eq!(replay["messages"].as_array().unwrap().len(), 3);
        assert_eq!(replay["messages"][1], asked["messages"][1]);
        assert_eq!(replay["ticket"]["nextActor"]["agentId"], org["rootAgentId"]);
    }
    assert_eq!(
        write(&service, "/api/tickets/NS-2/messages", &answer)
            .await
            .status(),
        409
    );
    let mixed = service
        .client
        .get(service.url("/api/tickets"))
        .bearer_auth(root["token"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert!(mixed.status().is_client_error());
    let mixed_mcp = service.client.post(service.url("/mcp"))
        .bearer_auth(root["token"].as_str().unwrap())
        .header("Accept","application/json, text/event-stream")
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"ticket-test","version":"1"}}}))
        .send().await.unwrap();
    assert_eq!(mixed_mcp.status(), 400);
    let spoof = json!({"operationId":Uuid::new_v4(),"body":"context","actor":{"kind":"agent"}});
    assert!(
        write(&service, messages, &spoof)
            .await
            .status()
            .is_client_error()
    );
    assert_eq!(
        service
            .post(
                "/api/agent-credential/revoke",
                json!({"agentId":org["rootAgentId"],"credentialId":root["id"]})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        agent_write(&service, &root, messages, &question)
            .await
            .status(),
        401
    );
    assert_eq!(
        read(&service, "/api/tickets").await["tickets"][1]["state"]["status"],
        "todo"
    );
}

#[tokio::test]
async fn upgrade_keeps_the_company_and_aborted_creation_consumes_no_number() {
    let (mut service, org) = company().await;
    let root = credential(&service, &org["rootAgentId"]).await;
    service.stop();
    let old = tempfile::tempdir().unwrap();
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(old.path().join("hive.sqlite3"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::migrate!().run_to(3, &pool).await.unwrap();
    tower_sessions_sqlx_store::SqliteStore::new(pool.clone())
        .migrate()
        .await
        .unwrap();
    sqlx::query("ATTACH DATABASE ? AS source")
        .bind(
            service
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
    for statement in [
        "INSERT INTO owners SELECT * FROM source.owners",
        "INSERT INTO tower_sessions SELECT * FROM source.tower_sessions",
        "INSERT INTO companies SELECT * FROM source.companies",
        "INSERT INTO agents SELECT * FROM source.agents",
        "INSERT INTO boards SELECT * FROM source.boards",
        "INSERT INTO prefixes SELECT * FROM source.prefixes",
        "INSERT INTO agent_credentials SELECT * FROM source.agent_credentials",
    ] {
        sqlx::query(statement).execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
    pool.close().await;
    service.directory = old;
    service.restart().await;
    assert_eq!(
        read(&service, "/api/organization").await["snapshot"]["organization"],
        org
    );
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let input = json!({"operationId":Uuid::new_v4(),"body":"Confidential brief"});
    assert_eq!(read(&service, "/api/tickets").await["tickets"], json!([]));
    sqlx::query("CREATE TRIGGER abort_receipt BEFORE INSERT ON ticket_receipts BEGIN SELECT RAISE(ABORT,'fixture abort'); END").execute(&db).await.unwrap();
    assert_eq!(write(&service, "/api/tickets", &input).await.status(), 500);
    assert_eq!(read(&service, "/api/tickets").await["tickets"], json!([]));
    sqlx::query("DROP TRIGGER abort_receipt")
        .execute(&db)
        .await
        .unwrap();
    let saved = write(&service, "/api/tickets", &input)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(saved["ticket"]["key"], "NS-1");
    assert_eq!(saved["ticket"]["messageCount"], 1);
    assert_eq!(
        agent_write(
            &service,
            &root,
            "/api/tickets/claim",
            &json!({"operationId":Uuid::new_v4()})
        )
        .await
        .status(),
        200
    );
    service.stop();
    let logs = service.logs();
    assert!(!logs.contains("Confidential brief") && !logs.contains("fixture abort"));
    assert!(
        logs.lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .any(|e| e["operationId"] == input["operationId"]
                && e["level"] == "ERROR"
                && e["stage"] == "receipt-insert"
                && e["committed"] == false)
    );
}

#[tokio::test]
async fn malformed_sends_and_unknown_tickets_leave_the_board_empty() {
    let (service, _) = company().await;
    for input in [
        json!({"operationId":Uuid::new_v4(),"body":"  "}),
        json!({"operationId":Uuid::new_v4(),"body":" \u{feff} "}),
        json!({"operationId":Uuid::new_v4(),"body":"hi","actor":"owner"}),
        json!({"operationId":Uuid::new_v4(),"body":"a".repeat(8193)}),
    ] {
        assert!(
            write(&service, "/api/tickets", &input)
                .await
                .status()
                .is_client_error()
        );
    }
    let input = json!({"operationId":Uuid::new_v4(),"body":"Hello"});
    assert!(
        service
            .client
            .post(service.url("/api/tickets"))
            .header("Origin", &service.base)
            .header("x-operation-id", Uuid::new_v4().to_string())
            .json(&input)
            .send()
            .await
            .unwrap()
            .status()
            .is_client_error()
    );
    assert_eq!(
        write(&service, "/api/tickets/NS-4/messages", &input)
            .await
            .status(),
        404
    );
    assert_eq!(read(&service, "/api/tickets").await["tickets"], json!([]));
}

#[tokio::test]
async fn browser_and_service_agree_on_message_boundaries() {
    let (service, _) = company().await;
    let input = json!({"operationId":Uuid::new_v4(),"body":"\u{feff} hello \u{feff}"});
    let saved = write(&service, "/api/tickets", &input)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(saved["messages"][0]["body"], "hello");
    let retry = json!({"operationId":input["operationId"],"body":"hello"});
    assert_eq!(
        write(&service, "/api/tickets", &retry)
            .await
            .json::<Value>()
            .await
            .unwrap()["outcome"],
        "replayed"
    );
    let reply = json!({"operationId":Uuid::new_v4(),"body":"\u{85}Hi"});
    let appended = write(&service, "/api/tickets/NS-1/messages", &reply)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(appended["messages"][1]["body"], reply["body"]);
}

#[tokio::test]
async fn hive_84_external_root_followup_needs_a_new_start_on_the_same_claim_without_an_attempt() {
    let (mut service, org) = company().await;
    let root = credential(&service, &org["rootAgentId"]).await;
    {
        use rmcp::{
            ServiceExt,
            model::{ClientConfig, ProtocolVersion},
            transport::{
                StreamableHttpClientTransport,
                streamable_http_client::StreamableHttpClientTransportConfig,
            },
        };
        let transport = StreamableHttpClientTransport::from_config(
            StreamableHttpClientTransportConfig::with_uri(service.url("/mcp"))
                .auth_header(root["token"].as_str().unwrap()),
        );
        let client = ClientConfig::default()
            .with_protocol_version(ProtocolVersion::V_2025_11_25)
            .serve(transport)
            .await
            .unwrap();
        let names = client.list_all_tools().await.unwrap();
        assert!(names.iter().any(|t| t.name == "ticket_message_append"));
        for name in [
            "agent_start_mode_read",
            "agent_start_mode_write",
            "ticket_clarification_answer",
            "ticket_start",
        ] {
            assert!(!names.iter().any(|t| t.name == name));
        }
        client.cancel().await.unwrap();
    }
    let agent = org["rootAgentId"].as_str().unwrap();
    let mode = format!("/api/agents/{agent}/start-mode");
    let work_url = format!("/api/tickets/work/{agent}");
    let select = "/api/tickets/NS-1/start";
    let messages = "/api/tickets/NS-1/messages";
    assert_eq!(
        write(
            &service,
            &mode,
            &json!({"operationId":Uuid::new_v4(),"mode":"manual","expectedRevision":0})
        )
        .await
        .status(),
        200
    );
    let opening = "private-hive-external-root-opening";
    for body in [opening, "older queued alternate probe"] {
        assert_eq!(
            write(
                &service,
                "/api/tickets",
                &json!({"operationId":Uuid::new_v4(),"body":body})
            )
            .await
            .status(),
            200
        );
    }
    let params = |item: &Value| {
        json!({
            "operationId":Uuid::new_v4(),"agentId":agent,"actionId":item["actionId"],"actionKind":"assignment",
            "occurrence":item["start"]["occurrence"],"expectedClaimId":item["start"]["expectedClaimId"],
            "expectedGeneration":item["start"]["expectedGeneration"],
            "expectedModeRevision":item["start"]["expectedModeRevision"],
        })
    };
    let manual = read(&service, &work_url).await;
    assert!(manual["next"].is_null());
    let first = params(&manual["manual"][0]);
    assert!(first["expectedClaimId"].is_null());
    assert_eq!(write(&service, select, &first).await.status(), 200);
    let claim = agent_write(
        &service,
        &root,
        "/api/tickets/claim",
        &json!({"operationId":Uuid::new_v4(),"ticketKey":"NS-1"}),
    )
    .await
    .error_for_status()
    .unwrap()
    .json::<Value>()
    .await
    .unwrap();
    let claim_id = &claim["executionAttemptId"];
    assert!(!claim_id.is_null());
    let send = |body: &str| json!({"operationId":Uuid::new_v4(),"body":body});
    assert_eq!(
        agent_write(
            &service,
            &root,
            messages,
            &send("private-root-first-response")
        )
        .await
        .status(),
        200
    );
    assert_eq!(
        agent_write(
            &service,
            &root,
            messages,
            &send("private-root-premature-response")
        )
        .await
        .status(),
        409
    );
    let old_reply = send("private-owner-first-followup");
    let new_reply = send("private-owner-latest-followup");
    assert_eq!(write(&service, messages, &old_reply).await.status(), 200);
    let first_turn = read(&service, &work_url).await;
    let retained = &first_turn["manual"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["key"] == "NS-1")
        .unwrap();
    let obsolete = params(retained);
    assert_eq!(obsolete["expectedClaimId"], *claim_id);
    assert_eq!(
        obsolete["expectedGeneration"], 0,
        "an external claim is not a fake native attempt"
    );
    assert_ne!(obsolete["occurrence"], first["occurrence"]);
    assert_eq!(write(&service, select, &obsolete).await.status(), 200);
    assert_eq!(write(&service, messages, &new_reply).await.status(), 200);
    let updated = read(&service, &work_url).await;
    let latest = params(
        updated["manual"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["key"] == "NS-1")
            .unwrap(),
    );
    assert_ne!(latest["occurrence"], obsolete["occurrence"]);
    assert_eq!(latest["expectedClaimId"], *claim_id);
    let mut stale = obsolete.clone();
    stale["operationId"] = json!(Uuid::new_v4());
    assert_eq!(write(&service, select, &stale).await.status(), 409);
    assert_eq!(
        agent_write(
            &service,
            &root,
            messages,
            &send("private-root-awaiting-start")
        )
        .await
        .status(),
        409
    );
    assert_eq!(write(&service, select, &latest).await.status(), 200);
    service.restart().await;
    let reply = send("private-root-followup-on-existing-claim");
    let one = agent_write(&service, &root, messages, &reply)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(one["ticket"]["state"]["executionAttemptId"], *claim_id);
    let same = agent_write(&service, &root, messages, &reply)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(same["outcome"], "replayed");
    assert_eq!(one["messageId"], same["messageId"]);
    assert_eq!(
        agent_write(
            &service,
            &root,
            messages,
            &send("private-root-unselected-third-response")
        )
        .await
        .status(),
        409
    );
    assert_eq!(
        read(&service, "/api/runtime?ticketKey=NS-1").await["attempts"],
        json!([])
    );
    assert_eq!(
        read(&service, "/api/tickets/NS-2").await["ticket"]["state"]["status"],
        "todo"
    );
    service.stop();
    let logs = service.logs();
    assert!(!logs.contains("private-"));
    assert!(!logs.contains(root["token"].as_str().unwrap()));
    let events: Vec<Value> = logs
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(events.iter().any(|e| e["event"] == "ticket.pickup"
        && e["outcome"] == "selected"
        && e["actionOccurrence"] == latest["occurrence"]
        && e["expectedAttemptId"] == *claim_id
        && e["startMode"] == "manual"));
    assert!(events.iter().any(|e| e["event"] == "ticket.start"
        && e["level"] == "WARN"
        && e["reason"] == "stale-start"));
    assert!(
        !events
            .iter()
            .any(|e| e["event"] == "runtime.claim" && e["admitted"] == true)
    );
}

#[tokio::test]
async fn hive_84_manual_retained_root_submit_reuses_the_admitted_turn() {
    gated_retained_root_mutations(false).await;
}

#[tokio::test]
async fn hive_84_manual_retained_root_delegation_reuses_the_admitted_turn() {
    gated_retained_root_mutations(true).await;
}

async fn gated_retained_root_mutations(delegate: bool) {
    let (service, org) = company().await;
    let root = credential(&service, &org["rootAgentId"]).await;
    let actor = org["rootAgentId"].as_str().unwrap();
    let child = format!("agent-{}", Uuid::new_v4());
    let structure=service.post("/api/organization",json!({"expectedRevision":0,"change":{"kind":"team",
        "agentId":child,"managerId":actor,"name":"Fixture manager","teamName":"Fixture team","prefix":"FXT",
        "role":"","responsibilities":"Synthetic Work"}})).await.error_for_status().unwrap().json::<Value>().await.unwrap();
    let revision = structure["organization"]["orgRevision"].as_i64().unwrap();
    let mode = format!("/api/agents/{actor}/start-mode");
    write(
        &service,
        &mode,
        &json!({"operationId":Uuid::new_v4(),"mode":"manual","expectedRevision":0}),
    )
    .await
    .error_for_status()
    .unwrap();
    write(
        &service,
        "/api/tickets",
        &json!({"operationId":Uuid::new_v4(),"body":"Synthetic Work with a real retained claim"}),
    )
    .await
    .error_for_status()
    .unwrap();
    let work_path = format!("/api/tickets/work/{actor}");
    let acknowledge = |item: &Value| {
        json!({
            "operationId":Uuid::new_v4(),"agentId":actor,"actionId":item["actionId"],"actionKind":"assignment",
            "occurrence":item["start"]["occurrence"],"expectedModeRevision":item["start"]["expectedModeRevision"],
            "expectedClaimId":item["start"]["expectedClaimId"],"expectedGeneration":item["start"]["expectedGeneration"],
        })
    };
    let initial = read(&service, &work_path).await;
    let start_path = "/api/tickets/NS-1/start";
    write(&service, start_path, &acknowledge(&initial["manual"][0]))
        .await
        .error_for_status()
        .unwrap();
    let claimed = agent_write(
        &service,
        &root,
        "/api/tickets/claim",
        &json!({"operationId":Uuid::new_v4(),"ticketKey":"NS-1"}),
    )
    .await
    .error_for_status()
    .unwrap()
    .json::<Value>()
    .await
    .unwrap();
    let claim = &claimed["executionAttemptId"];
    let messages = "/api/tickets/NS-1/messages";
    agent_write(
        &service,
        &root,
        messages,
        &json!({"operationId":Uuid::new_v4(),"body":"Synthetic initial Root reply"}),
    )
    .await
    .error_for_status()
    .unwrap();
    write(
        &service,
        messages,
        &json!({"operationId":Uuid::new_v4(),"body":"Synthetic owner next turn"}),
    )
    .await
    .error_for_status()
    .unwrap();
    let before = read(&service, "/api/tickets/NS-1").await;
    let submit_path = "/api/tickets/NS-1/submit";
    let delegate_path = "/api/tickets/NS-1/delegate";
    let submit = || {
        json!({"operationId":Uuid::new_v4(),"expectedAttemptId":claim,"result":"Fixture outcome",
        "evidence":[{"kind":"note","body":"No real files or provider"}]})
    };
    let handoff = |ticket: &Value| {
        json!({"operationId":Uuid::new_v4(),"expectedAttemptId":claim,
        "expectedRevision":revision,"expectedActivityCount":ticket["ticket"]["activityCount"],
        "expectedMessageCount":ticket["ticket"]["messageCount"],"recipientId":child,
        "title":"Follow-up task","outcome":"Synthetic handoff","context":"Fixture workflow only"})
    };
    for (path, input) in [(submit_path, submit()), (delegate_path, handoff(&before))] {
        let denial = agent_write(&service, &root, path, &input).await;
        assert_eq!(denial.status(), 409);
        assert_eq!(
            denial.json::<Value>().await.unwrap()["code"],
            "manual-start-required"
        );
    }
    assert_eq!(
        read(&service, "/api/tickets/NS-1").await["ticket"]["state"],
        before["ticket"]["state"]
    );
    let held = read(&service, &work_path).await;
    assert_eq!(held["manual"][0]["start"]["expectedClaimId"], *claim);
    write(&service, start_path, &acknowledge(&held["manual"][0]))
        .await
        .error_for_status()
        .unwrap();
    let progress_path = "/api/tickets/NS-1/progress";
    let progress = json!({"operationId":Uuid::new_v4(),"expectedAttemptId":claim,"completed":"Examined the fixture","next":"Advance the same turn"});
    let advanced = agent_write(&service, &root, progress_path, &progress)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(advanced["ticket"]["state"]["executionAttemptId"], *claim);
    let replay = agent_write(&service, &root, progress_path, &progress)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(replay["outcome"], "replayed");
    let working = read(&service, &work_path).await;
    assert_eq!(working["readiness"]["status"], "running");
    assert!(working["manual"].as_array().unwrap().is_empty());
    let same = read(&service, "/api/tickets/NS-1").await;
    let (path, input) = if delegate {
        (delegate_path, handoff(&same))
    } else {
        (submit_path, submit())
    };
    let outcome = agent_write(&service, &root, path, &input)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        outcome["ticket"]["state"]["status"],
        if delegate { "todo" } else { "in-review" }
    );
    if delegate {
        assert_eq!(outcome["ticket"]["assigneeAgentId"], child);
    }
    let again = agent_write(&service, &root, path, &input)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(again["outcome"], "replayed");
    assert_eq!(
        read(&service, "/api/runtime?ticketKey=NS-1").await["attempts"],
        json!([])
    );
}
