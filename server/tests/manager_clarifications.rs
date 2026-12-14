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
