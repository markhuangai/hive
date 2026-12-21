mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::json;
use uuid::Uuid;
use workflow::Company;

#[tokio::test]
async fn direction_obeys_order_and_is_scoped_and_replayable() {
    let mut c = Company::new().await;
    let key = c.assign("Ben").await;
    c.assign("Ben").await;
    c.create().await;
    c.handoff("Rowan", "NS-3", "Maya").await;
    let active = c.claim("Ben", &key).await;
    let ask = json!({
    "question":"Use annual pricing?",
        "routeKind":"brief",
        "blocking":true,
        "expectedAttemptId":active["executionAttemptId"]
    });
    let wait = c.act("Ben", &key, "clarify", ask).await;
    assert_eq!(wait["ticket"]["state"]["status"], "waiting");
    assert_eq!(wait["ticket"]["nextActor"]["agentId"], c.ids["Maya"]);
    c.claim("Ben", "NS-2").await;
    let target = json!({"clarificationId":wait["clarificationId"]});
    c.call("Maya", "/NS-1/clarification_claim", target.clone(), 409)
        .await;
    c.handoff("Maya", "NS-3", "Bea").await;
    let action = c.act("Maya", &key, "clarification_claim", target).await;
    let reply = json!({
    "operationId":Uuid::new_v4(),
        "clarificationId":wait["clarificationId"],
        "expectedAttemptId":action["executionAttemptId"],
        "action":"resolve",
        "decision":"Use annual pricing"
    });
    assert_eq!(
        c.call("Avery", "/NS-1/direction", reply.clone(), 403).await["code"],
        "wrong-respondent"
    );
    let resolved = c.act("Maya", &key, "direction", reply.clone()).await;
    assert_eq!(resolved["ticket"]["state"]["status"], "todo");
    c.service.restart().await;
    let again = c.act("Maya", &key, "direction", reply).await;
    assert_eq!(again["outcome"], "replayed");
    assert_eq!(again["clarifications"], resolved["clarifications"]);
    assert_eq!(c.work("Ben").await["now"][0]["key"], "NS-2");
    assert_eq!(c.work("Maya").await["active"], 0);
    c.service.stop();
    let logs = c.service.logs();
    assert!(!logs.contains("annual pricing"));
    assert!(logs.contains("wrong-respondent"));
}

#[tokio::test]
async fn peer_brief_returns_to_author_and_nonblocking_work_stays_active() {
    let c = Company::new().await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Avery").await;
    let sale = c.claim("Avery", "NS-1").await;
    c.act("Avery", "NS-1", "child", c.brief(&sale, "Maya"))
        .await;
    c.act("Avery", "NS-1", "delegate", c.brief(&sale, "Ada"))
        .await;
    let active = c.claim("Maya", "FIN-1").await;
    let mut ask = json!({
    "question":"Currency?",
        "routeKind":"brief",
        "blocking":false,
        "expectedAttemptId":active["executionAttemptId"]
    });
    let reply = c.act("Maya", "FIN-1", "clarify", ask.clone()).await;
    assert_eq!(reply["ticket"]["state"]["status"], "in-progress");
    ask["blocking"] = json!(true);
    let wait = c.act("Maya", "FIN-1", "clarify", ask).await;
    assert_eq!(wait["ticket"]["nextActor"]["agentId"], c.ids["Avery"]);
    for result in [reply, wait] {
        let a = c
            .act(
                "Avery",
                "FIN-1",
                "clarification_claim",
                json!({"clarificationId":result["clarificationId"]}),
            )
            .await;
        c.act(
            "Avery",
            "FIN-1",
            "direction",
            json!({
                "clarificationId": result["clarificationId"],
                "expectedAttemptId": a["executionAttemptId"],
                "action": "resolve",
                "decision": "EUR"
            }),
        )
        .await;
    }
    c.handoff("Maya", "FIN-1", "Ben").await;
    assert_eq!(
        c.get("Ben", "FIN-1").await["clarifications"][1]["resolution"]["decision"],
        "EUR"
    );
}

#[tokio::test]
async fn root_can_wait_for_owner_without_preempting_new_work() {
    let c = Company::new().await;
    c.create().await;
    let active = c.claim("Rowan", "NS-1").await;
    c.act(
        "Rowan",
        "NS-1",
        "messages",
        json!({"body":"Please confirm."}),
    )
    .await;
    let wait = c
        .act(
            "Rowan",
            "NS-1",
            "clarify",
            json!({
                "question": "Which policy?",
                "routeKind": "escalation",
                "blocking": true,
                "expectedAttemptId": active["executionAttemptId"]
            }),
        )
        .await;
    let target = json!({"clarificationId":wait["clarificationId"]});
    c.create().await;
    let fresh = c.claim("Rowan", "NS-3").await;
    c.act("Owner", "NS-2", "messages", json!({"body":"Schedule A"}))
        .await;
    c.call("Rowan", "/NS-1/clarification_claim", target.clone(), 409)
        .await;
    c.act("Rowan", "NS-3", "delegate", c.brief(&fresh, "Maya"))
        .await;
    let a = c.act("Rowan", "NS-1", "clarification_claim", target).await;
    let resolution = c
        .act(
            "Rowan",
            "NS-1",
            "direction",
            json!({
                "clarificationId": wait["clarificationId"],
                "expectedAttemptId": a["executionAttemptId"],
                "action": "resolve"
            }),
        )
        .await;
    assert_eq!(
        resolution["clarifications"][0]["resolution"]["decision"],
        "Schedule A"
    );
    assert_eq!(resolution["ticket"]["state"]["status"], "todo");
    assert_eq!(
        c.claim("Rowan", "NS-1").await["ticket"]["nextActor"]["agentId"],
        c.ids["Rowan"]
    );
}

#[tokio::test]
async fn cannot_skip_an_intermediate_manager() {
    let mut c = Company::new().await;
    c.edit_ben("Dana", 2).await;
    c.create().await;
    for (who, to) in [("Rowan", "Maya"), ("Maya", "Dana"), ("Dana", "Ben")] {
        c.handoff(who, "NS-1", to).await;
    }
    let a = c.claim("Ben", "NS-1").await;
    let req=c.act("Ben","NS-1","clarify",json!({"expectedAttemptId":a["executionAttemptId"],"routeKind":"escalation","blocking":true,"question":"Policy?"})).await;
    let target = json!({"clarificationId":req["clarificationId"]});
    for (who, next) in [("Dana", "Maya"), ("Maya", "Rowan")] {
        c.call(next, "/NS-1/clarification_claim", target.clone(), 403)
            .await;
        let claim = c
            .act(who, "NS-1", "clarification_claim", target.clone())
            .await;
        let step = json!({"clarificationId":req["clarificationId"],"expectedAttemptId":claim["executionAttemptId"],"action":"escalate-manager"});
        c.call(next, "/NS-1/direction", step.clone(), 403).await;
        let routed = c.act(who, "NS-1", "direction", step).await;
        assert_eq!(routed["ticket"]["nextActor"]["agentId"], c.ids[next]);
    }
    let claim = c.act("Rowan", "NS-1", "clarification_claim", target).await;
    let linked=c.act("Rowan","NS-1","direction",json!({"clarificationId":req["clarificationId"],"expectedAttemptId":claim["executionAttemptId"],"action":"escalate-owner"})).await;
    assert_eq!(linked["clarifications"][0]["ownerThreadTicketKey"], "NS-2");
}

#[tokio::test]
async fn reporting_edit_cancels_only_the_invalid_escalation() {
    let mut c = Company::new().await;
    let key = c.assign("Ben").await;
    let a = c.claim("Ben", &key).await;
    let esc=c.act("Ben",&key,"clarify",json!({"routeKind":"escalation","expectedAttemptId":a["executionAttemptId"],"question":"Approval?","blocking":true})).await;
    let claim = c
        .act(
            "Maya",
            &key,
            "clarification_claim",
            json!({"clarificationId":esc["clarificationId"]}),
        )
        .await;
    let brief = c
        .act(
            "Ben",
            &key,
            "clarify",
            json!({"routeKind":"brief","question":"Timing?","blocking":true}),
        )
        .await;
    assert_eq!(
        c.call(
            "Maya",
            "/NS-1/clarification_claim",
            json!({"clarificationId":brief["clarificationId"]}),
            409
        )
        .await["code"],
        "active-slot-occupied"
    );
    c.edit_ben("Dana", 2).await;
    c.call("Maya","/NS-1/direction",json!({"action":"resolve","decision":"Stale","expectedAttemptId":claim["executionAttemptId"],"clarificationId":esc["clarificationId"]}),409).await;
    c.service.restart().await;
    let detail = c.get("Ben", &key).await;
    assert_eq!(detail["clarifications"][0]["status"], "cancelled");
    assert_eq!(detail["clarifications"][1]["status"], "open");
    assert_eq!(detail["ticket"]["state"]["status"], "waiting");
    assert_eq!(c.work("Maya").await["active"], 0);
    let retry = c
        .act(
            "Ben",
            &key,
            "clarify",
            json!({"routeKind":"escalation","question":"Approval?","blocking":true}),
        )
        .await;
    assert_eq!(
        c.work("Dana").await["next"]["actionId"],
        retry["clarificationId"]
    );
}

#[tokio::test]
async fn hive_87_direct_owner_brief_keeps_both_questions_and_the_wait_on_one_ticket() {
    let c = Company::new().await;
    let created = c.create().await;
    let key = created["ticket"]["key"].as_str().unwrap();
    let active = c.claim("Rowan", key).await;
    let mut ids = Vec::new();
    for (question, blocking) in [("Which region?", false), ("Which quarter?", true)] {
        let result = c
            .act(
                "Rowan",
                key,
                "clarify",
                json!({
                    "expectedAttemptId": active["executionAttemptId"],
                    "routeKind": "brief",
                    "blocking": blocking,
                    "question": question
                }),
            )
            .await;
        ids.push(result["clarificationId"].as_str().unwrap().to_owned());
        let ticket = &result["ticket"];
        assert_eq!(ticket["key"], key);
        if blocking {
            assert_eq!(ticket["state"]["status"], "waiting");
            assert_eq!(ticket["nextActor"]["kind"], "owner");
            assert_eq!(c.work("Rowan").await["active"], 0);
        } else {
            assert_eq!(ticket["state"]["status"], "in-progress");
            assert_eq!(
                ticket["state"]["executionAttemptId"],
                active["executionAttemptId"]
            );
            assert_eq!(ticket["nextActor"]["agentId"], c.ids["Rowan"]);
            assert_eq!(c.work("Rowan").await["active"], 1);
        }
    }
    assert_ne!(ids[0], ids[1]);
    let listed = c.call("Owner", "", serde_json::Value::Null, 200).await;
    let keys: Vec<_> = listed["tickets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|ticket| ticket["key"].as_str().unwrap())
        .collect();
    assert_eq!(
        keys,
        [key],
        "a direct Root brief must not open a linked ticket"
    );

    let reply = c
        .act(
            "Owner",
            key,
            "messages",
            json!({"body":"A general project note."}),
        )
        .await;
    assert_eq!(reply["ticket"]["state"]["status"], "waiting");
    let items = reply["clarifications"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    for id in ids {
        let item = items.iter().find(|c| c["id"] == id).unwrap();
        assert_eq!(
            item["status"], "open",
            "ordinary chat is not a targeted answer"
        );
        assert!(item["ownerThreadTicketKey"].is_null());
    }
}

#[tokio::test]
async fn hive_87_owner_answers_one_question_replays_across_transports_and_keeps_priority() {
    let mut c = Company::new().await;
    let initial = c.create().await;
    let key = initial["ticket"]["key"].as_str().unwrap();
    let ready = &initial["ticket"]["originalReadyAt"];
    let active = c.claim("Rowan", key).await;
    let mut waits = vec![];
    for (question, expected) in [
        ("Which output?", active["executionAttemptId"].clone()),
        ("Which date?", serde_json::Value::Null),
    ] {
        let asked = c
            .act(
                "Rowan",
                key,
                "clarify",
                json!({
                    "routeKind":"brief","question":question,"blocking":true,
                    "expectedAttemptId":expected
                }),
            )
            .await;
        assert_eq!(asked["ticket"]["state"]["status"], "waiting");
        assert_eq!(asked["ticket"]["nextActor"]["kind"], "owner");
        waits.push(asked["clarificationId"].clone());
    }

    let other = c.create().await;
    let other = other["ticket"]["key"].as_str().unwrap();
    let occupying = c.claim("Rowan", other).await;
    let newer = c.create().await;
    assert_ne!(newer["ticket"]["key"], key);
    let op = Uuid::new_v4();
    let reply = json!({"operationId":op,"clarificationId":waits[1],"body":"Thursday."});
    let path = format!("/{key}/clarification_answer");
    let saved = c.call("Owner", &path, reply.clone(), 200).await;
    let source = &saved["messageId"];
    assert_eq!(saved["outcome"], "committed");
    assert_eq!(saved["clarifications"][0]["status"], "open");
    assert_eq!(
        saved["clarifications"][1]["resolution"]["sourceMessageId"],
        *source
    );
    assert_eq!(saved["ticket"]["state"]["status"], "waiting");

    // The same normalized body with another question is not a replay.
    let mut changed = reply;
    changed["clarificationId"] = waits[0].clone();
    assert_eq!(
        c.call("Owner", &path, changed, 409).await["code"],
        "operation-id-conflict"
    );

    let mint_op = Uuid::new_v4().to_string();
    let credential = c
        .service
        .client
        .post(c.service.url("/api/credential"))
        .header("Origin", &c.service.base)
        .header("x-operation-id", &mint_op)
        .json(&json!({"operationId":mint_op}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    c.tokens
        .insert("Owner", credential["token"].as_str().unwrap().to_owned());
    c.service.restart().await;
    let replay = c
        .mcp(
            "Owner",
            "ticket_clarification_answer",
            json!({
                "ticketKey":key,"operationId":op,"clarificationId":waits[1],
                "body":"  Thursday.  "
            }),
        )
        .await;
    assert_eq!(replay["outcome"], "replayed");
    assert_eq!(replay["messageId"], *source);

    let final_op = Uuid::new_v4();
    let final_answer = c
        .act(
            "Owner",
            key,
            "clarification_answer",
            json!({"operationId":final_op,"clarificationId":waits[0],"body":"A one-page summary."}),
        )
        .await;
    assert_eq!(final_answer["ticket"]["state"]["status"], "todo");
    assert_eq!(final_answer["ticket"]["originalReadyAt"], *ready);
    assert_eq!(
        final_answer["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|message| message["body"] == "Thursday.")
            .count(),
        1
    );
    assert_eq!(
        c.get("Owner", other).await["ticket"]["state"]["executionAttemptId"],
        occupying["executionAttemptId"],
        "resolving the original does not preempt other active work"
    );
    c.act("Rowan", other, "delegate", c.brief(&occupying, "Maya"))
        .await;
    let queued = c.work("Rowan").await;
    assert_eq!(queued["next"]["key"], key);
    assert_eq!(c.claim("Rowan", key).await["ticket"]["key"], key);

    // Use the production collector to reconstruct both waits and releases without bodies.
    c.service.stop();
    let capture = c.service.logs();
    let logs: Vec<serde_json::Value> = capture
        .lines()
        .map(|row| serde_json::from_str(row).unwrap())
        .collect();
    for (index, clarification) in waits.iter().enumerate() {
        let open = logs
            .iter()
            .find(|row| {
                row["event"] == "ticket.clarify"
                    && row["committed"] == true
                    && row["clarificationId"] == *clarification
            })
            .expect("retained log records the named wait");
        assert_eq!(open["effectiveLevel"], "INFO");
        assert_eq!(open["level"], "INFO");
        assert_eq!(open["ticketKey"], key);
        assert_eq!(open["afterState"], "waiting");
        assert_eq!(open["beforeCount"], index);
        assert_eq!(open["afterCount"], index + 1);
    }
    for (operation, target, source, count, after) in [
        (op, &waits[1], source, 2, "waiting"),
        (final_op, &waits[0], &final_answer["messageId"], 1, "todo"),
    ] {
        let complete: Vec<_> = logs
            .iter()
            .filter(|row| {
                row["event"] == "ticket.clarification_answer"
                    && row["committed"] == true
                    && row["operationId"] == operation.to_string()
            })
            .collect();
        assert_eq!(
            complete.len(),
            1,
            "the same operation cannot release a second wait"
        );
        let answer = complete[0];
        assert_eq!(answer["level"], "INFO");
        assert_eq!(answer["effectiveLevel"], "INFO");
        assert_eq!(answer["ticketKey"], key);
        assert_eq!(answer["clarificationId"], *target);
        assert_eq!(answer["sourceMessageId"], *source);
        assert_eq!(answer["beforeCount"], count);
        assert_eq!(answer["afterCount"], count - 1);
        assert_eq!(answer["afterState"], after);
    }
    assert!(logs.iter().any(|row| {
        row["event"] == "ticket.clarification_answer"
            && row["operationId"] == op.to_string()
            && row["replayed"] == true
            && row["committed"] == false
            && row["sourceMessageId"] == *source
    }));
    for text in [
        "Which output?",
        "Which date?",
        "Thursday.",
        "A one-page summary.",
        &c.tokens["Rowan"],
        &c.tokens["Owner"],
    ] {
        assert!(
            !capture.contains(text),
            "strict logs omit fixture bodies and credentials"
        );
    }
}

#[tokio::test]
async fn hive_87_nonblocking_question_does_not_take_an_existing_ordinary_turn() {
    let c = Company::new().await;
    let initial = c.create().await;
    let key = initial["ticket"]["key"].as_str().unwrap();
    let claim = c.claim("Rowan", key).await;
    let sent = c
        .act(
            "Rowan",
            key,
            "messages",
            json!({"body":"Please also review the units."}),
        )
        .await;
    assert_eq!(sent["ticket"]["nextActor"]["kind"], "owner");
    let asked = c
        .act(
            "Rowan",
            key,
            "clarify",
            json!({
                "question":"Which region?", "routeKind":"brief", "blocking":false,
                "expectedAttemptId":claim["executionAttemptId"]
            }),
        )
        .await;
    assert_eq!(asked["ticket"]["nextActor"], sent["ticket"]["nextActor"]);
    let current = c.get("Owner", key).await;
    assert_eq!(current["clarifications"][0]["canAnswer"], true);
    assert_eq!(
        current["clarifications"][0]["questionMessageId"],
        asked["messageId"]
    );
    assert!(asked["clarifications"][0].get("canAnswer").is_none());
    let replied = c
        .act(
            "Owner",
            key,
            "clarification_answer",
            json!({"clarificationId":asked["clarificationId"],"body":"Northwest."}),
        )
        .await;
    assert_eq!(replied["ticket"]["state"], sent["ticket"]["state"]);
    assert_eq!(replied["ticket"]["nextActor"], sent["ticket"]["nextActor"]);
    assert_eq!(
        replied["clarifications"][0]["resolution"]["sourceMessageId"],
        replied["messageId"]
    );
    let ordinary = c
        .act(
            "Owner",
            key,
            "messages",
            json!({"body":"The units look good."}),
        )
        .await;
    assert_eq!(ordinary["ticket"]["nextActor"]["agentId"], c.ids["Rowan"]);
}

#[tokio::test]
async fn hive_87_owner_can_answer_the_original_nonblocking_brief_after_a_work_handoff() {
    let mut c = Company::new().await;
    let initial = c.create().await;
    let key = initial["ticket"]["key"].as_str().unwrap();
    let claim = c.claim("Rowan", key).await;
    let ask = |question: &str| {
        json!({
            "routeKind":"brief", "blocking":false, "question":question,
            "expectedAttemptId":claim["executionAttemptId"]
        })
    };
    let first = c.act("Rowan", key, "clarify", ask("Which region?")).await;
    let second = c.act("Rowan", key, "clarify", ask("Which date?")).await;
    let moved = c
        .act("Rowan", key, "delegate", c.brief(&second, "Maya"))
        .await;
    assert_eq!(moved["ticket"]["id"], initial["ticket"]["id"]);
    assert_eq!(moved["ticket"]["assigneeAgentId"], c.ids["Maya"]);

    // The new assignee starts its own turn, with its own unrelated blocking brief to Root.
    let delegated = c.claim("Maya", key).await;
    let blocked = c
        .act(
            "Maya",
            key,
            "clarify",
            json!({
                "routeKind":"brief","blocking":true,"question":"Which unit for the report?",
                "expectedAttemptId":delegated["executionAttemptId"]
            }),
        )
        .await;
    assert_eq!(blocked["ticket"]["state"]["status"], "waiting");
    assert_eq!(blocked["ticket"]["nextActor"]["agentId"], c.ids["Rowan"]);
    c.service.restart().await;
    let ordinary = c
        .act("Owner", key, "messages", json!({"body":"General comment."}))
        .await;
    let items = ordinary["clarifications"].as_array().unwrap();
    assert_eq!(items.len(), 3);
    for (entry, opening) in items.iter().zip([&first, &second]) {
        assert_eq!(entry["id"], opening["clarificationId"]);
        assert_eq!(entry["status"], "open");
        assert_eq!(entry["questionMessageId"], opening["messageId"]);
        assert_eq!(entry["requester"]["agentId"], c.ids["Rowan"]);
        assert_eq!(entry["currentRespondent"]["kind"], "owner");
        assert_eq!(entry["canAnswer"], true);
        assert!(entry.get("ownerThreadTicketKey").is_none());
    }
    assert_eq!(items[2]["id"], blocked["clarificationId"]);
    assert!(items[2].get("canAnswer").is_none());
    assert!(
        c.get("Maya", key).await["clarifications"][0]
            .get("canAnswer")
            .is_none()
    );

    let path = format!("/{key}/clarification_answer");
    let answer = json!({"operationId":Uuid::new_v4(), "clarificationId":first["clarificationId"], "body":"Northwest."});
    let saved = c.call("Owner", &path, answer.clone(), 200).await;
    let replay = c.call("Owner", &path, answer, 200).await;
    assert_eq!(replay["outcome"], "replayed");
    assert_eq!(replay["messageId"], saved["messageId"]);
    assert_eq!(replay["messages"], saved["messages"]);
    assert_eq!(saved["ticket"]["id"], initial["ticket"]["id"]);
    assert_eq!(
        saved["ticket"]["assigneeAgentId"],
        moved["ticket"]["assigneeAgentId"]
    );
    assert_eq!(saved["ticket"]["boardId"], moved["ticket"]["boardId"]);
    assert_eq!(saved["ticket"]["state"], blocked["ticket"]["state"]);
    assert_eq!(saved["ticket"]["nextActor"], blocked["ticket"]["nextActor"]);
    assert_eq!(
        saved["clarifications"][0]["resolution"]["sourceMessageId"],
        saved["messageId"]
    );
    assert_eq!(saved["clarifications"][1], items[1]);
    assert_eq!(saved["clarifications"][2], items[2]);
    assert!(
        saved["blockers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["clarificationId"] == blocked["clarificationId"] && b["status"] == "open")
    );

    // The manager answers the newest question before the owner answers the older one.
    let id = &blocked["clarificationId"];
    let step = c
        .act(
            "Rowan",
            key,
            "clarification_claim",
            json!({"clarificationId":id}),
        )
        .await;
    c.act("Rowan",key,"direction",json!({"clarificationId":id,"expectedAttemptId":step["executionAttemptId"],"action":"resolve","decision":"Use minutes."})).await;
    let read = |page| json!({"ticketKey":key,"historyPage":page});
    let before = c.mcp("Maya", "ticket_read", read(0)).await;
    assert_eq!(
        before["latestResolution"]["decidedBy"]["agentId"],
        c.ids["Rowan"]
    );
    let last = c
        .act(
            "Owner",
            key,
            "clarification_answer",
            json!({"clarificationId":second["clarificationId"],"body":"Friday."}),
        )
        .await;
    for page in [0, 1] {
        let detail = c.mcp("Maya", "ticket_read", read(page)).await;
        assert_eq!(detail["latestResolution"]["decidedBy"]["kind"], "owner");
        assert_eq!(
            detail["latestResolution"]["sourceMessageId"],
            last["messageId"]
        );
    }
}

#[tokio::test]
async fn hive_86_owner_link_distinguishes_an_external_claim_without_native_history() {
    let c = Company::new().await;
    c.create().await;
    let owner_work = c.claim("Rowan", "NS-1").await;
    let asked = c
        .act(
            "Rowan",
            "NS-1",
            "clarify",
            json!({
                "routeKind":"escalation","blocking":true,"question":"Which plan?",
                "expectedAttemptId":owner_work["executionAttemptId"]
            }),
        )
        .await;
    let linked = asked["clarifications"][0]["ownerThreadTicketKey"]
        .as_str()
        .unwrap();

    let waiting = c.get("Owner", linked).await;
    assert_eq!(
        waiting["ticket"]["escalationLink"]["handoff"],
        json!({"status":"awaiting-owner"})
    );
    c.act("Owner", linked, "messages", json!({"body":"Plan B."}))
        .await;
    let claim = c
        .act(
            "Rowan",
            "NS-1",
            "clarification_claim",
            json!({"clarificationId":asked["clarificationId"]}),
        )
        .await;
    let held = c.get("Owner", linked).await;
    assert_eq!(
        held["ticket"]["escalationLink"]["handoff"],
        json!({"status":"external-claimed","claimId":claim["executionAttemptId"]})
    );
    assert!(
        c.get("Rowan", linked).await["ticket"]["escalationLink"]
            .get("handoff")
            .is_none(),
        "link attempt state belongs in the owner view, not the agent projection"
    );

    let resolved = c
        .act(
            "Rowan",
            "NS-1",
            "direction",
            json!({
                "clarificationId":asked["clarificationId"],
                "expectedAttemptId":claim["executionAttemptId"],"action":"resolve"
            }),
        )
        .await;
    assert_eq!(resolved["ticket"]["state"]["status"], "todo");
    assert_eq!(
        c.get("Owner", linked).await["ticket"]["escalationLink"]["handoff"],
        json!({"status":"resolved"})
    );
}
