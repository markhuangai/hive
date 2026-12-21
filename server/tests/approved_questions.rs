mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use uuid::Uuid;
use workflow::Company;
async fn start(c: &Company, who: &str, key: &str, r: &Value) -> Value {
    c.act(
        who,
        key,
        "review_start",
        json!({
            "expectedRevisionId": r["revisionId"],
            "expectedRevisionNumber": r["revisionNumber"]
        }),
    )
    .await
}
fn approval(a: &Value) -> Value {
    json!({
        "operationId": Uuid::new_v4(),
        "decision": "approve",
        "expectedReviewAttemptId": a["executionAttemptId"],
        "expectedRevisionId": a["revisionId"],
        "expectedRevisionNumber": a["revisionNumber"]
    })
}
async fn answer(c: &Company, who: &str, key: &str, result: &str) -> Value {
    let a = c.claim(who, key).await;
    c.act(
        who,
        key,
        "submit",
        json!({
            "expectedAttemptId": a["executionAttemptId"],
            "result": result,
            "evidence": [{"kind":"note",
            "body": "PRIVATE_EVIDENCE"}]
        }),
    )
    .await
}
fn private(v: &Value) {
    assert!(!v.to_string().contains("PRIVATE_"))
}

#[tokio::test]
async fn two_waits_private_changes_and_one_delivery() {
    let mut c = Company::new().await;
    let k = c.assign("Ada").await;
    let a = c.claim("Ada", &k).await;
    let clarify = c
        .act(
            "Ada",
            &k,
            "clarify",
            json!({
                "expectedAttemptId": a["executionAttemptId"],
                "question": "When?",
                "routeKind": "brief",
                "blocking": true
            }),
        )
        .await;
    let args = json!({"targetAgentId":c.ids["Ben"],"questionPrompt":"How much?","blocking":true});
    let req = c.act("Ada", &k, "question", args).await;
    assert_eq!(req["blockers"].as_array().unwrap().len(), 2);
    let clar = c
        .act(
            "Avery",
            &k,
            "clarification_claim",
            json!({"clarificationId":clarify["clarificationId"]}),
        )
        .await;
    let waiting = c
        .act(
            "Avery",
            &k,
            "direction",
            json!({
                "clarificationId": clarify["clarificationId"],
                "expectedAttemptId": clar["executionAttemptId"],
                "action": "resolve",
                "decision": "Today"
            }),
        )
        .await;
    assert_eq!(waiting["ticket"]["state"]["status"], "waiting");
    let dispatched = c
        .act(
            "Avery",
            &k,
            "dispatch",
            json!({"assistanceRequestId":req["assistanceRequestId"]}),
        )
        .await;
    assert_eq!(dispatched["ticket"]["key"], "FIN-1");
    c.handoff("Maya", "FIN-1", "Ben").await;
    let r = answer(&c, "Ben", "FIN-1", "PRIVATE_DRAFT").await;
    c.call("Bea", "/FIN-1", Value::Null, 403).await;
    private(&c.get("Owner", &format!("work/{}", c.ids["Maya"])).await);
    let public = c.get("Ada", "FIN-1").await;
    assert_eq!(public["publicReview"]["queuePosition"], 1);
    assert_eq!(public["publicReview"]["revisionNumber"], 1);
    assert_eq!(public["publicReview"]["reviewStatus"], "queued");
    assert_eq!(public["publicReview"]["reviewer"]["agentId"], c.ids["Maya"]);
    let s = start(&c, "Maya", "FIN-1", &r).await;
    let mut change = approval(&s);
    change["decision"] = json!("request-changes");
    change["feedback"] = json!("PRIVATE_GUIDANCE");
    c.act("Maya", "FIN-1", "review_decide", change).await;
    for who in ["Ada", "Owner", "Avery"] {
        private(&c.get(who, "FIN-1").await);
        private(&c.get(who, &k).await);
    }
    let r2 = answer(&c, "Ben", "FIN-1", "Approved total").await;
    let s2 = start(&c, "Maya", "FIN-1", &r2).await;
    c.call("Maya", "/FIN-1/review_decide", approval(&s), 409)
        .await;
    let input = approval(&s2);
    let db = sqlx::sqlite::SqlitePoolOptions::new()
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(c.service.directory.path().join("hive.sqlite3")),
        )
        .await
        .unwrap();
    sqlx::query("CREATE TRIGGER fail_delivery BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT,'PRIVATE_FAILURE'); END").execute(&db).await.unwrap();
    c.call("Maya", "/FIN-1/review_decide", input.clone(), 500)
        .await;
    assert_eq!(
        c.get("Ada", &k).await["ticket"]["state"]["status"],
        "waiting"
    );
    assert_eq!(
        c.get("Maya", "FIN-1").await["ticket"]["state"]["reviewPhase"],
        "active"
    );
    sqlx::query("DROP TRIGGER fail_delivery")
        .execute(&db)
        .await
        .unwrap();
    db.close().await;
    let other = approval(&s2);
    let (one, two) = tokio::join!(
        c.send("Maya", "/FIN-1/review_decide", input.clone()),
        c.send("Maya", "/FIN-1/review_decide", other.clone())
    );
    let mut statuses = [one.status().as_u16(), two.status().as_u16()];
    statuses.sort();
    assert_eq!(statuses, [200, 409]);
    let winner = if one.status() == 200 { input } else { other };
    drop((one, two));
    c.service.restart().await;
    let replay = c.act("Maya", "FIN-1", "review_decide", winner).await;
    assert_eq!(replay["outcome"], "replayed");
    let origin = c.get("Ada", &k).await;
    private(&origin);
    assert_eq!(origin["ticket"]["state"]["status"], "todo");
    assert_eq!(origin["deliveries"].as_array().unwrap().len(), 1);
    assert_eq!(origin["deliveries"][0]["answer"], "Approved total");
    assert_eq!(
        origin["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["body"] == "Approved total")
            .count(),
        1
    );
    assert_eq!(origin["deliveries"][0]["id"], replay["deliveryId"]);
    c.service.stop();
    let logs = c.service.logs();
    assert!(!logs.contains("PRIVATE_"));
    let events: Vec<Value> = logs
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    for outcome in ["committed", "replayed"] {
        assert!(
            events
                .iter()
                .any(|e| e["deliveryId"] == replay["deliveryId"]
                    && e["outcome"] == outcome
                    && e["originTicketId"] == origin["ticket"]["id"])
        );
    }
    assert!(events.iter().any(|e| e["stage"] == "delivery"
        && e["level"] == "ERROR"
        && e["committed"] == false
        && e["beforeCount"] == 1
        && e["afterCount"] == 0));
}
#[tokio::test]
async fn review_waits_for_root_answer_and_requires_new_claim() {
    let mut c = Company::new().await;
    let k = c.assign("Ben").await;
    let r = answer(&c, "Ben", &k, "Work").await;
    let s = start(&c, "Maya", &k, &r).await;
    let q = c
        .act(
            "Maya",
            &k,
            "question",
            json!({
                "expectedAttemptId": s["executionAttemptId"],
                "targetAgentId": c.ids["Rowan"],
                "blocking": true,
                "questionPrompt": "Policy?"
            }),
        )
        .await;
    assert_eq!(q["questionTicketKey"], "NS-2");
    assert_eq!(
        c.get("Maya", &k).await["ticket"]["state"]["resumeTo"],
        "in-review"
    );
    let result = answer(&c, "Rowan", "NS-2", "Use plan A").await;
    c.edit_ben("Dana", 2).await;
    assert_eq!(
        c.work("Dana").await["waiting"][0]["state"]["pausedRevisionId"],
        r["revisionId"]
    );
    c.call(
        "Maya",
        "/NS-2/review_start",
        json!({"expectedRevisionId":result["revisionId"],"expectedRevisionNumber":1}),
        403,
    )
    .await;
    let owner = start(&c, "Owner", "NS-2", &result).await;
    c.call("Rowan", "/NS-2/review_decide", approval(&owner), 403)
        .await;
    c.act("Owner", "NS-2", "review_decide", approval(&owner))
        .await;
    c.call("Maya", "/NS-1/review_decide", approval(&s), 403)
        .await;
    c.call("Dana", "/NS-1/review_decide", approval(&s), 409)
        .await;
    start(&c, "Dana", &k, &r).await;
}

#[tokio::test]
async fn invalid_pending_route_clears_only_its_wait() {
    let mut c = Company::new().await;
    let k = c.assign("Ada").await;
    let a = c.claim("Ada", &k).await;
    for target in ["Ada", "Rowan"] {
        c.call(
            "Ada",
            "/NS-1/question",
            json!({
                "targetAgentId": c.ids[target],
                "expectedAttemptId": a["executionAttemptId"],
                "blocking": true,
                "questionPrompt": "Advice?"
            }),
            422,
        )
        .await;
    }
    c.act(
        "Ada",
        &k,
        "question",
        json!({
            "targetAgentId": c.ids["Ben"],
            "expectedAttemptId": a["executionAttemptId"],
            "blocking": true,
            "questionPrompt": "Advice?"
        }),
    )
    .await;
    let other = c
        .act(
            "Ada",
            &k,
            "clarify",
            json!({"question":"Timing?","routeKind":"brief","blocking":true}),
        )
        .await;
    c.edit_ben("Avery", 1).await;
    assert_eq!(
        c.work("Avery").await["next"]["actionId"],
        other["clarificationId"]
    );
    let waiting = c.get("Ada", &k).await;
    assert_eq!(waiting["ticket"]["state"]["status"], "waiting");
    assert_eq!(waiting["clarifications"][0]["status"], "open");
    let claim = c
        .act(
            "Avery",
            &k,
            "clarification_claim",
            json!({"clarificationId":other["clarificationId"]}),
        )
        .await;
    c.act("Avery",&k,"direction",json!({"clarificationId":other["clarificationId"],"expectedAttemptId":claim["executionAttemptId"],"action":"resolve","decision":"Now"})).await;
    assert_eq!(
        c.get("Ada", &k).await["assistanceRequests"][0]["status"],
        "cancelled"
    );
    c.claim("Ada", &k).await;
}
#[tokio::test]
async fn reporting_edit_revokes_private_review_access_even_on_replay() {
    let mut c = Company::new().await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Avery").await;
    let a = c.claim("Avery", "NS-1").await;
    c.act(
        "Avery",
        "NS-1",
        "question",
        json!({
            "targetAgentId": c.ids["Ben"],
            "expectedAttemptId": a["executionAttemptId"],
            "blocking": false,
            "questionPrompt": "Advice?"
        }),
    )
    .await;
    assert_eq!(c.work("Avery").await["active"], 1);
    c.handoff("Maya", "FIN-1", "Ben").await;
    let r = answer(&c, "Ben", "FIN-1", "PRIVATE_DRAFT").await;
    let input = json!({
    "operationId":Uuid::new_v4(),
        "expectedRevisionId":r["revisionId"],
        "expectedRevisionNumber":1
    });
    let active = c.act("Maya", "FIN-1", "review_start", input.clone()).await;
    assert!(active.to_string().contains("PRIVATE_DRAFT"));
    c.edit_ben("Dana", 2).await;
    private(&c.act("Maya", "FIN-1", "review_start", input).await);
    private(
        &c.mcp("Maya", "ticket_read", json!({"ticketKey":"FIN-1"}))
            .await,
    );
    private(&c.get("Owner", "FIN-1").await);
    assert!(c.work("Dana").await.to_string().contains("PRIVATE_DRAFT"));
}

#[tokio::test]
async fn direct_manager_cannot_delegate_back_and_notes_are_optional() {
    let c = Company::new().await;
    let k = c.assign("Ada").await;
    let directory = c.mcp("Ada", "directory", json!({})).await;
    let ben: Vec<_> = directory["colleagues"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|a| a["id"] == c.ids["Ben"])
        .collect();
    assert_eq!(ben.len(), 1);
    assert_eq!(ben[0]["scale"], 2);
    let a = c.claim("Ada", &k).await;
    c.act("Ada",&k,"question",json!({"targetAgentId":c.ids["Avery"],"blocking":true,"questionPrompt":"Policy?","expectedAttemptId":a["executionAttemptId"]})).await;
    assert_eq!(
        c.get("Ada", &k).await["blockers"][0]["routingManagerId"],
        c.ids["Avery"]
    );
    let manager = c.claim("Avery", "SAL-1").await;
    c.call("Avery", "/SAL-1/delegate", c.brief(&manager, "Ada"), 422)
        .await;
    let mut input = json!({"result":" ","expectedAttemptId":manager["executionAttemptId"]});
    c.call("Avery", "/SAL-1/submit", input.clone(), 422).await;
    input["result"] = json!("Policy A");
    let r = c.act("Avery", "SAL-1", "submit", input).await;
    assert_eq!(r["revisions"][0]["evidence"], json!([]));
    let review = start(&c, "Rowan", "SAL-1", &r).await;
    let mut change = approval(&review);
    change["decision"] = json!("request-changes");
    change["feedback"] = json!(" ");
    c.call("Rowan", "/SAL-1/review_decide", change, 422).await;
    c.act("Rowan", "SAL-1", "review_decide", approval(&review))
        .await;
}

#[tokio::test]
async fn a_fresh_question_read_supplies_the_handoff_revision_after_a_stale_delegation() {
    let mut c = Company::new().await;
    let key = c.assign("Ada").await;
    let assigned = c.claim("Ada", &key).await;
    let request = c
        .act(
            "Ada",
            &key,
            "question",
            json!({
                "expectedAttemptId":assigned["executionAttemptId"],
                "targetAgentId":c.ids["Ben"],"questionPrompt":"Check the quote","blocking":true
            }),
        )
        .await;
    c.act(
        "Avery",
        &key,
        "dispatch",
        json!({
            "assistanceRequestId":request["assistanceRequestId"]
        }),
    )
    .await;
    let claim = c.claim("Maya", "FIN-1").await;
    let mut args = c.brief(&claim, "Ben");
    args["ticketKey"] = json!("FIN-1");
    args["operationId"] = json!(Uuid::new_v4());
    c.edit_ben("Maya", 1).await;
    let rejected = c
        .try_mcp("Maya", "ticket_delegate", args.clone())
        .await
        .unwrap_err();
    assert!(rejected.to_string().contains("stale-assignment"));

    let read = c
        .mcp(
            "Maya",
            "ticket_read",
            json!({"ticketKey":"FIN-1","historyPage":0}),
        )
        .await;
    assert_eq!(read["orgRevision"], c.revision);
    assert_eq!(
        read["ticket"]["state"]["executionAttemptId"],
        args["expectedAttemptId"]
    );
    assert_eq!(
        read["ticket"]["activityCount"],
        args["expectedActivityCount"]
    );
    assert_eq!(read["ticket"]["messageCount"], args["expectedMessageCount"]);
    args["expectedRevision"] = read["orgRevision"].clone();
    args["operationId"] = json!(Uuid::new_v4());
    let delegated = c.mcp("Maya", "ticket_delegate", args).await;
    assert_eq!(delegated["ticket"]["key"], "FIN-1");
    c.claim("Ben", "FIN-1").await;
    assert_eq!(
        c.get("Ada", &key).await["blockers"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn hive_84_manual_dispatch_clarification_and_review_each_need_their_own_selection() {
    let c = Company::new().await;
    let key = c.assign("Ada").await;
    let assignment = c.claim("Ada", &key).await;
    let clarification=c.act("Ada",&key,"clarify",json!({
        "expectedAttemptId":assignment["executionAttemptId"],"question":"Hidden clarification text fixture",
        "routeKind":"brief","blocking":true
    })).await;
    let request=c.act("Ada",&key,"question",json!({"targetAgentId":c.ids["Ben"],"questionPrompt":"Hidden question prompt fixture","blocking":true})).await;
    for who in ["Avery", "Maya"] {
        let op = Uuid::new_v4();
        assert_eq!(
            c.service
                .client
                .post(
                    c.service
                        .url(&format!("/api/agents/{}/start-mode", c.ids[who]))
                )
                .header("Origin", &c.service.base)
                .header("x-operation-id", op.to_string())
                .json(&json!({"operationId":op,"mode":"manual","expectedRevision":0}))
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
    }
    let select = |who: &str, item: &Value| {
        json!({
            "agentId":c.ids[who],"actionId":item["actionId"],"actionKind":item["actionKind"],
            "occurrence":item["start"]["occurrence"],"expectedClaimId":item["start"]["expectedClaimId"],
            "expectedGeneration":item["start"]["expectedGeneration"],"expectedModeRevision":item["start"]["expectedModeRevision"]
        })
    };
    let work = c.get("Owner", &format!("work/{}", c.ids["Avery"])).await;
    assert!(work["next"].is_null());
    let items = work["manual"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    let dispatch = items
        .iter()
        .find(|item| item["actionKind"] == "dispatch")
        .unwrap();
    let answer_question = items
        .iter()
        .find(|item| item["actionKind"] == "clarification")
        .unwrap();
    let dispatch_payload = json!({"assistanceRequestId":request["assistanceRequestId"]});
    let clarification_payload = json!({"clarificationId":clarification["clarificationId"]});
    c.call(
        "Avery",
        &format!("/{key}/dispatch"),
        dispatch_payload.clone(),
        409,
    )
    .await;
    c.call(
        "Avery",
        &format!("/{key}/clarification_claim"),
        clarification_payload.clone(),
        409,
    )
    .await;
    c.act("Owner", &key, "start", select("Avery", dispatch))
        .await;
    let issued = c.act("Avery", &key, "dispatch", dispatch_payload).await;
    assert_eq!(issued["questionTicketKey"], "FIN-1");
    c.call(
        "Avery",
        &format!("/{key}/clarification_claim"),
        clarification_payload.clone(),
        409,
    )
    .await;
    c.act("Owner", &key, "start", select("Avery", answer_question))
        .await;
    let answered = c
        .act("Avery", &key, "clarification_claim", clarification_payload)
        .await;
    let still=c.act("Avery",&key,"direction",json!({"clarificationId":clarification["clarificationId"],
        "expectedAttemptId":answered["executionAttemptId"],"action":"resolve","decision":"Synthetic result only"})).await;
    assert_eq!(still["ticket"]["state"]["status"], "waiting");
    assert_eq!(
        still["readiness"],
        Value::Null,
        "agent response does not carry owner operator readiness"
    );

    let receiver = c.get("Owner", &format!("work/{}", c.ids["Maya"])).await;
    let assigned = receiver["manual"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["key"] == "FIN-1")
        .unwrap();
    c.act("Owner", "FIN-1", "start", select("Maya", assigned))
        .await;
    c.handoff("Maya", "FIN-1", "Ben").await;
    let response = answer(&c, "Ben", "FIN-1", "Hidden specialist draft fixture").await;
    let reviews = c.get("Owner", &format!("work/{}", c.ids["Maya"])).await;
    assert!(reviews["next"].is_null());
    let review = reviews["manual"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["actionKind"] == "review")
        .unwrap();
    assert_eq!(review["key"], "FIN-1");
    c.call("Maya","/FIN-1/review_start",json!({"expectedRevisionId":response["revisionId"],"expectedRevisionNumber":response["revisionNumber"]}),409).await;
    let selection = c
        .act("Owner", "FIN-1", "start", select("Maya", review))
        .await;
    assert_eq!(selection["ticket"]["state"]["status"], "in-review");
    let review = start(&c, "Maya", "FIN-1", &response).await;
    assert!(review["ticket"]["state"]["approvedRevisionNumber"].is_null());
    let approved = c
        .act("Maya", "FIN-1", "review_decide", approval(&review))
        .await;
    assert_eq!(approved["ticket"]["state"]["status"], "done");
    assert_eq!(
        c.get("Owner", &key).await["ticket"]["state"]["status"],
        "todo"
    );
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
    assert_eq!(history["attempts"], json!([]));
}
