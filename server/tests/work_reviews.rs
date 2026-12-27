mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use uuid::Uuid;
use workflow::Company;

fn submission(a: &Value) -> Value {
    json!({
        "expectedAttemptId": a["executionAttemptId"],
        "result": "Quote calculated",
        "evidence": [{"kind":"note",
        "body": "# total 17"},{"kind":"link",
        "url": "https://example.com",
        "label": "Forecast"}]
    })
}
fn target(a: &Value) -> Value {
    json!({
        "expectedRevisionId": a["revisionId"],
        "expectedRevisionNumber": a["revisionNumber"]
    })
}
fn approve(a: &Value) -> Value {
    let mut t = target(a);
    t["expectedReviewAttemptId"] = a["executionAttemptId"].clone();
    t["decision"] = json!("approve");
    t["operationId"] = json!(Uuid::new_v4());
    t
}

fn children(c: &Company, claim: &Value, who: &[&str]) -> Value {
    let briefs: Vec<_> = who
        .iter()
        .enumerate()
        .map(|(n, name)| {
            json!({
                "recipientId":c.ids[name], "title":format!("Estimate {n}"),
                "outcome":format!("Price item {n}"), "criteria":format!("Cite source {n}")
            })
        })
        .collect();
    json!({
        "operationId": Uuid::new_v4(), "ticketKey": claim["ticket"]["key"],
        "expectedAttemptId":claim["executionAttemptId"], "expectedRevision":c.revision,
        "expectedActivityCount":claim["ticket"]["activityCount"],
        "expectedMessageCount":claim["ticket"]["messageCount"], "children":briefs
    })
}

#[tokio::test]
async fn only_the_current_assignee_can_update_an_active_ticket() {
    let c = Company::new().await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Maya").await;
    for (agent, other) in [("Maya", "Rowan"), ("Ben", "Maya")] {
        let claim = c.claim(agent, "NS-1").await;
        let progress = json!({"expectedAttemptId":claim["executionAttemptId"],"completed":"Checked","next":"Estimate"});
        let note = json!({"body":"Change the scope."});
        let before = c.get("Owner", "NS-1").await;
        assert_eq!(before["replyLocked"], true);
        c.call("Owner", "/NS-1/messages", note.clone(), 409).await;
        for who in ["Owner", other] {
            assert!(
                c.send(who, "/NS-1/progress", progress.clone())
                    .await
                    .status()
                    .is_client_error()
            );
        }
        assert!(
            c.send(other, "/NS-1/messages", note)
                .await
                .status()
                .is_client_error()
        );
        assert_eq!(c.get("Owner", "NS-1").await["messages"], before["messages"]);
        let updated = c.act(agent, "NS-1", "progress", progress).await;
        if agent == "Maya" {
            c.act(agent, "NS-1", "delegate", c.brief(&updated, "Ben"))
                .await;
        }
    }
}

#[tokio::test]
async fn required_children_wait_for_every_approved_revision() {
    let mut c = Company::new().await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Maya").await;
    let claim = c.claim("Maya", "NS-1").await;
    let args = children(&c, &claim, &["Ben", "Bea", "Dana", "Ben", "Bea"]);
    let opened = c.mcp("Maya", "ticket_children", args.clone()).await;
    let keys = json!(["FIN-1", "FIN-2", "BIL-1", "FIN-3", "FIN-4"]);
    assert_eq!(opened["createdChildKeys"], keys);
    assert_eq!(opened["requiredChildKeys"], keys);
    assert_eq!(opened["ticket"]["state"]["status"], "waiting");
    assert_eq!(opened["blockers"].as_array().unwrap().len(), 5);
    for (n, key) in keys.as_array().unwrap().iter().enumerate() {
        let child = c.get("Maya", key.as_str().unwrap()).await;
        assert_eq!(
            child["ticket"]["brief"],
            json!({
                "title":format!("Estimate {n}"), "outcome":format!("Price item {n}"),
                "criteria":format!("Cite source {n}")
            })
        );
        assert_eq!(
            child["ticket"]["assigneeAgentId"],
            args["children"][n]["recipientId"]
        );
    }
    let work = c.work("Maya").await;
    assert_eq!(work["active"], 0);
    assert_eq!(work["waiting"][0]["blockerCount"], 5);
    c.service.restart().await;
    // A waiting parent releases the shared manager slot for unrelated Work.
    c.create().await;
    c.handoff("Rowan", "NS-2", "Maya").await;
    let unrelated = c.claim("Maya", "NS-2").await;
    approve_work(&c, "Maya", "NS-2", &unrelated, "Rowan").await;
    let replay = c.mcp("Maya", "ticket_children", args).await;
    assert_eq!(replay["outcome"], "replayed");
    assert_eq!(replay["createdChildKeys"], keys);
    assert_eq!(replay["children"].as_array().unwrap().len(), 5);
    // Two independent corrections. Both assignees can pick up their returned
    // tickets before either has submitted the corrected result.
    for (agent, key) in [("Ben", "FIN-1"), ("Bea", "FIN-2")] {
        let a = c.claim(agent, key).await;
        let rev = c.act(agent, key, "submit", submission(&a)).await;
        let review = c.act("Maya", key, "review_start", target(&rev)).await;
        let mut decision = approve(&review);
        decision["decision"] = json!("request-changes");
        decision["feedback"] = json!("Include the margin");
        c.act("Maya", key, "review_decide", decision).await;
    }
    let returned = c.get("Owner", "NS-1").await;
    assert_eq!(
        returned["children"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|child| child["changesRequested"] == true)
            .count(),
        2
    );
    let ben = c.claim("Ben", "FIN-1").await;
    let bea = c.claim("Bea", "FIN-2").await;
    assert_eq!(c.work("Maya").await["waiting"][0]["blockerCount"], 5);
    assert_eq!(c.work("Ben").await["active"], 1);
    assert_eq!(c.work("Bea").await["active"], 1);
    c.call("Bea", "/FIN-1", Value::Null, 403).await;
    for (agent, key, active) in [
        ("Dana", "BIL-1", c.claim("Dana", "BIL-1").await),
        ("Ben", "FIN-3", c.claim("Ben", "FIN-3").await),
        ("Bea", "FIN-2", bea),
    ] {
        approve_work(&c, agent, key, &active, "Maya").await;
    }
    let fourth = c.claim("Bea", "FIN-4").await;
    approve_work(&c, "Bea", "FIN-4", &fourth, "Maya").await;
    let mut corrected = submission(&ben);
    corrected["result"] = json!("Corrected margin 21%");
    corrected["evidence"][0]["body"] = json!("Revenue less costs");
    corrected["evidence"][1]["url"] = json!("https://example.com/revised");
    let rev = c.act("Ben", "FIN-1", "submit", corrected).await;
    assert_eq!(rev["revisionNumber"], 2);
    let waiting = c.get("Maya", "NS-1").await;
    assert_eq!(waiting["ticket"]["state"]["status"], "waiting");
    assert!(!waiting.to_string().contains("Revenue less costs"));
    assert!(!waiting.to_string().contains("https://example.com/revised"));
    assert_eq!(
        waiting["children"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|child| child["approvedWork"].is_object())
            .count(),
        4
    );
    assert_eq!(c.work("Maya").await["waiting"][0]["blockerCount"], 1);
    c.call("Maya", "/claim", json!({"ticketKey":"NS-1"}), 409)
        .await;
    c.call("Maya", "/NS-1/submit", submission(&claim), 409)
        .await;
    let review = c.act("Maya", "FIN-1", "review_start", target(&rev)).await;
    let decision = approve(&review);
    let mut stale = decision.clone();
    stale["expectedRevisionNumber"] = json!(1);
    c.call("Maya", "/FIN-1/review_decide", stale, 409).await;
    assert_eq!(c.work("Maya").await["waiting"][0]["blockerCount"], 1);
    c.act("Maya", "FIN-1", "review_decide", decision.clone())
        .await;
    c.service.restart().await;
    assert_eq!(
        c.act("Maya", "FIN-1", "review_decide", decision).await["outcome"],
        "replayed"
    );
    let resumed = c.claim("Maya", "NS-1").await;
    assert_ne!(resumed["executionAttemptId"], claim["executionAttemptId"]);
    assert_eq!(
        resumed["ticket"]["originalReadyAt"],
        claim["ticket"]["originalReadyAt"]
    );
    let latest = resumed["children"]
        .as_array()
        .unwrap()
        .iter()
        .find(|ch| ch["ticket"]["key"] == "FIN-1")
        .unwrap();
    assert_eq!(latest["approvedWork"]["result"], "Corrected margin 21%");
    assert_eq!(latest["ticket"]["state"]["approvedRevisionNumber"], 2);
    let sources = &latest["approvedWork"]["evidence"];
    assert_eq!(sources[0]["body"], "Revenue less costs");
    assert_eq!(sources[1]["url"], "https://example.com/revised");
    assert_eq!(sources, &rev["revisions"][1]["evidence"]);
    assert!(!latest["approvedWork"].to_string().contains("# total 17"));
    assert_eq!(
        resumed["activities"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|a| a["kind"] == "ticket-child-approved" && a["toStatus"] == "todo")
            .count(),
        1
    );
    assert!(resumed["revisions"].as_array().unwrap().is_empty());
    approve_work(&c, "Maya", "NS-1", &resumed, "Rowan").await;
}

#[tokio::test]
async fn evidence_pages_follow_the_approved_revision_and_parent_access() {
    let c = Company::new().await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Maya").await;
    let parent = c.claim("Maya", "NS-1").await;
    let group = c
        .mcp(
            "Maya",
            "ticket_children",
            children(&c, &parent, &["Ben"; 9]),
        )
        .await;
    let first = c.claim("Ben", "FIN-1").await;
    let draft = c.act("Ben", "FIN-1", "submit", submission(&first)).await;
    let review = c.act("Maya", "FIN-1", "review_start", target(&draft)).await;
    let mut changes = approve(&review);
    changes["decision"] = json!("request-changes");
    changes["feedback"] = json!("Include all orders");
    c.act("Maya", "FIN-1", "review_decide", changes).await;

    let claim = c.claim("Ben", "FIN-1").await;
    let mut corrected = submission(&claim);
    let mut notes: Vec<_> = (0..36)
        .map(|n| {
            json!({
                "kind":"note","body":format!("Order {n} {}", "x".repeat(if n<25 {400} else {8000}))
            })
        })
        .collect();
    notes.push(json!({"kind":"link","label":"Invoices","url":"https://example.com/orders"}));
    corrected["evidence"] = Value::Array(notes);
    corrected["ticketKey"] = json!("FIN-1");
    corrected["operationId"] = json!(Uuid::new_v4());
    let rev = c.mcp("Ben", "ticket_submit", corrected).await;
    let read = |cursor: Value| json!({"ticketKey":"NS-1","evidenceCursor":cursor});
    let start = json!({"revisionId":rev["revisionId"],"offset":0});
    assert!(
        c.try_mcp("Maya", "ticket_read", read(start.clone()))
            .await
            .is_err()
    );
    let review = c.act("Maya", "FIN-1", "review_start", target(&rev)).await;
    c.act("Maya", "FIN-1", "review_decide", approve(&review))
        .await;

    // The oldest child is off the first page. Its cursor must still work from
    // the parent without opening up another ticket's tools.
    let latest = c
        .mcp(
            "Maya",
            "ticket_read",
            json!({"ticketKey":"NS-1","historyPage":0}),
        )
        .await;
    assert_eq!(latest["requiredChildKeys"], group["createdChildKeys"]);
    assert_eq!(latest["children"].as_array().unwrap().len(), 8);
    let older = c
        .mcp(
            "Maya",
            "ticket_read",
            json!({"ticketKey":"NS-1","historyPage":latest["nextHistoryPage"]}),
        )
        .await;
    let work = &older["children"][0]["approvedWork"];
    assert!(work.get("evidence").is_none());
    assert_eq!(work["evidenceCursor"], start);
    let mut cursor = start.clone();
    let mut received = Vec::new();
    while !cursor.is_null() {
        assert_eq!(cursor["offset"], received.len());
        let part = c.mcp("Maya", "ticket_read", read(cursor)).await;
        assert_eq!(part["childTicketKey"], "FIN-1");
        assert_eq!(part["approvedRevisionId"], rev["revisionId"]);
        let entries = part["evidence"].as_array().unwrap();
        assert!(!entries.is_empty() && entries.len() <= 25);
        assert!(part.to_string().len() < 74 * 1024);
        received.extend_from_slice(entries);
        cursor = part["nextEvidenceCursor"].clone();
    }
    assert_eq!(Value::Array(received), rev["revisions"][1]["evidence"]);
    assert!(
        c.try_mcp("Rowan", "ticket_read", read(start.clone()))
            .await
            .is_err()
    );
    for invalid in [
        read(json!({"revisionId":draft["revisionId"],"offset":0})),
        read(json!({"revisionId":rev["revisionId"],"offset":999})),
        json!({"ticketKey":"FIN-1","evidenceCursor":start}),
        json!({"ticketKey":"NS-1","historyPage":0,"evidenceCursor":start}),
    ] {
        assert!(c.try_mcp("Maya", "ticket_read", invalid).await.is_err());
    }
}

async fn approve_work(c: &Company, who: &str, key: &str, claim: &Value, manager: &str) {
    let rev = c.act(who, key, "submit", submission(claim)).await;
    let review = c.act(manager, key, "review_start", target(&rev)).await;
    let done = c.act(manager, key, "review_decide", approve(&review)).await;
    assert_eq!(done["ticket"]["state"]["status"], "done");
}

#[tokio::test]
async fn children_validate_the_whole_request_and_preserve_the_original_claim() {
    let c = Company::new().await;
    c.create().await;
    c.handoff("Rowan", "NS-1", "Maya").await;
    let claim = c.claim("Maya", "NS-1").await;
    let mut args = children(&c, &claim, &["Ben", "Bea"]);
    args.as_object_mut().unwrap().remove("ticketKey");
    let path = "/NS-1/children";
    for (field, value) in [
        ("recipientId", json!(c.ids["Ada"])),
        ("outcome", json!("  ")),
        ("criteria", json!("  ")),
        ("requiredFiles", json!(["../escape"])),
        ("requiredFiles", json!(["a", "a"])),
        ("title", json!("")),
        ("blocking", json!(false)),
    ] {
        let mut invalid = args.clone();
        invalid["children"][1][field] = value;
        c.call("Maya", path, invalid, 422).await;
    }
    let mut missing = args.clone();
    missing["children"][1]
        .as_object_mut()
        .unwrap()
        .remove("criteria");
    c.call("Maya", path, missing, 422).await;
    let mut empty = args.clone();
    empty["children"] = json!([]);
    c.call("Maya", path, empty, 422).await;
    for field in [
        "expectedRevision",
        "expectedMessageCount",
        "expectedActivityCount",
    ] {
        let mut stale = args.clone();
        stale[field] = json!(999);
        c.call("Maya", path, stale, 409).await;
    }
    c.call("Ben", path, args.clone(), 403).await;
    c.call("Owner", path, args.clone(), 403).await;
    let unchanged = c.get("Maya", "NS-1").await;
    assert_eq!(unchanged["children"], json!([]));
    assert_eq!(unchanged["blockers"], json!([]));
    assert_eq!(unchanged["ticket"]["state"], claim["ticket"]["state"]);
    let opened = c.call("Maya", path, args.clone(), 200).await;
    assert_eq!(opened["createdChildKeys"], json!(["FIN-1", "FIN-2"]));
    args["children"].as_array_mut().unwrap().reverse();
    assert_eq!(
        c.call("Maya", path, args, 409).await["code"],
        "operation-id-conflict"
    );
    assert_eq!(c.get("Maya", "NS-1").await["children"], opened["children"]);
}

#[tokio::test]
async fn nested_children_can_ask_for_help_and_reroute_reviews_before_concurrent_approvals() {
    let mut c = Company::new().await;
    c.create().await;
    let root = c.claim("Rowan", "NS-1").await;
    c.mcp(
        "Rowan",
        "ticket_children",
        children(&c, &root, &["Maya", "Avery"]),
    )
    .await;
    let manager = c.claim("Maya", "FIN-1").await;
    c.act("Maya", "FIN-1", "child", c.brief(&manager, "Dana"))
        .await;
    c.mcp(
        "Maya",
        "ticket_children",
        children(&c, &manager, &["Ben", "Bea"]),
    )
    .await;
    let ben = c.claim("Ben", "FIN-2").await;
    let question=c.act("Ben","FIN-2","clarify",json!({"expectedAttemptId":ben["executionAttemptId"],"question":"Which currency?","blocking":true,"routeKind":"brief"})).await;
    let ask = c
        .act(
            "Maya",
            "FIN-2",
            "clarification_claim",
            json!({"clarificationId":question["clarificationId"]}),
        )
        .await;
    c.act("Maya","FIN-2","direction",json!({"expectedAttemptId":ask["executionAttemptId"],"clarificationId":question["clarificationId"],"action":"resolve","decision":"Use USD"})).await;
    assert_eq!(c.work("Maya").await["waiting"][0]["blockerCount"], 2);
    let fresh = c.claim("Ben", "FIN-2").await;
    let rev = c.act("Ben", "FIN-2", "submit", submission(&fresh)).await;
    let old = c.act("Maya", "FIN-2", "review_start", target(&rev)).await;
    c.edit_ben("Avery", 1).await;
    c.call("Maya", "/FIN-2/review_decide", approve(&old), 403)
        .await;
    let sale = c.claim("Avery", "SAL-1").await;
    approve_work(&c, "Avery", "SAL-1", &sale, "Rowan").await;
    let first = c.act("Avery", "FIN-2", "review_start", target(&rev)).await;
    let bea = c.claim("Bea", "FIN-3").await;
    let other = c.act("Bea", "FIN-3", "submit", submission(&bea)).await;
    let second = c.act("Maya", "FIN-3", "review_start", target(&other)).await;
    tokio::join!(
        c.act("Avery", "FIN-2", "review_decide", approve(&first)),
        c.act("Maya", "FIN-3", "review_decide", approve(&second))
    );
    let resumed = c.claim("Maya", "FIN-1").await;
    assert_eq!(
        resumed["activities"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|a| a["kind"] == "ticket-child-approved" && a["toStatus"] == "todo")
            .count(),
        1
    );
    assert_eq!(c.work("Rowan").await["waiting"][0]["blockerCount"], 1);
    assert_eq!(c.work("Dana").await["next"]["key"], "BIL-1");
    // A second stage must not revive earlier approvals or wait for independent work.
    let later = c
        .mcp(
            "Maya",
            "ticket_children",
            children(&c, &resumed, &["Bea", "Dana"]),
        )
        .await;
    assert_eq!(later["createdChildKeys"], json!(["FIN-4", "BIL-2"]));
    assert_eq!(later["requiredChildKeys"], later["createdChildKeys"]);
    assert_eq!(c.work("Maya").await["waiting"][0]["blockerCount"], 2);
}

#[tokio::test]
async fn only_same_ticket_delegation_requires_handoff_context() {
    let c = Company::new().await;
    c.create().await;
    let claim = c.claim("Rowan", "NS-1").await;
    let mut args = c.brief(&claim, "Maya");
    args["ticketKey"] = json!("NS-1");
    args.as_object_mut().unwrap().remove("context");
    for context in [None, Some("   ")] {
        let mut invalid = args.clone();
        if let Some(value) = context {
            invalid["context"] = json!(value);
        }
        invalid["operationId"] = json!(Uuid::new_v4());
        let rejected = c
            .try_mcp("Rowan", "ticket_delegate", invalid)
            .await
            .unwrap_err();
        assert!(rejected.to_string().contains("invalid-context"));
    }
    args["context"] = json!("Check the quote against the forecast");
    args["operationId"] = json!(Uuid::new_v4());
    let delegated = c.mcp("Rowan", "ticket_delegate", args).await;
    assert_eq!(delegated["ticket"]["key"], "NS-1");

    let claim = c.claim("Maya", "NS-1").await;
    let mut child = c.brief(&claim, "Ben");
    child.as_object_mut().unwrap().remove("context");
    child["ticketKey"] = json!("NS-1");
    child["operationId"] = json!(Uuid::new_v4());
    let created = c.mcp("Maya", "ticket_child", child).await;
    assert_eq!(created["ticket"]["key"], "FIN-1");
}

#[tokio::test]
async fn malformed_submit_explains_the_contract_without_echoing_inputs() {
    let mut c = Company::new().await;
    c.create().await;
    let claim = c.claim("Rowan", "NS-1").await;
    let mut args = submission(&claim);
    args["ticketKey"] = json!("NS-1");
    args["operationId"] = json!(Uuid::new_v4());
    for (field, value) in [
        ("private-property", json!("private-input")),
        ("operationId", json!("private-operation")),
        ("attachmentIds", json!(["private-file"])),
        ("evidence", json!([{"kind":"link","url":"private-url"}])),
    ] {
        let mut bad = args.clone();
        bad[field] = value;
        let error = c
            .try_mcp("Rowan", "ticket_submit", bad)
            .await
            .unwrap_err()
            .to_string();
        let expected = if field == "private-property" {
            "arguments"
        } else {
            field
        };
        assert!(
            error.contains(&format!("invalid-input: {expected}")),
            "{error}"
        );
        assert!(!error.contains("private-"));
    }
    for field in ["operationId", "ticketKey", "expectedAttemptId", "result"] {
        let mut bad = args.clone();
        bad.as_object_mut().unwrap().remove(field);
        let error = c
            .try_mcp("Rowan", "ticket_submit", bad)
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.contains(&format!("invalid-input: {field}")),
            "{error}"
        );
    }
    let saved = c.mcp("Rowan", "ticket_submit", args).await;
    assert_eq!(saved["revisionNumber"], 1);
    c.service.stop();
    let logs = c.service.logs();
    assert_eq!(logs.matches("invalid-submit-input").count(), 8);
    for field in ["arguments", "operationId", "attachmentIds", "evidence"] {
        assert!(logs.contains(&format!(r#""subtype":"{field}""#)));
    }
    assert!(!logs.contains("private-property"));
    for marker in ["private-operation", "private-file", "private-url"] {
        assert!(!logs.contains(marker));
    }
}

#[tokio::test]
async fn ordered_revisions_and_current_manager_only() {
    let mut c = Company::new().await;
    let k = c.assign("Ben").await;
    c.create().await;
    c.handoff("Rowan", "NS-2", "Maya").await;
    let a = c.claim("Ben", &k).await;
    for (result, evidence) in [
        (" ", json!([{"kind":"note","body":"proof"}])),
        ("done", json!([])),
        ("done", json!([{"kind":"note","body":" "}])),
        (
            "done",
            json!([{"kind":"link","label":"bad","url":"file:///tmp"}]),
        ),
        (
            "done",
            json!([{"kind":"link","label":"bad","url":"https://user@example.com"}]),
        ),
        (
            "done",
            json!([{"kind":"link","label":" ","url":"https://example.com"}]),
        ),
    ] {
        c.call("Ben","/NS-1/submit",json!({"expectedAttemptId":a["executionAttemptId"],"result":result,"evidence":evidence}),422).await;
    }
    let one = c.act("Ben", &k, "submit", submission(&a)).await;
    c.create().await;
    c.handoff("Rowan", "NS-3", "Maya").await;
    c.call("Maya", "/NS-1/review_start", target(&one), 409)
        .await;
    c.handoff("Maya", "NS-2", "Ben").await;
    c.service.restart().await;
    assert_eq!(c.work("Maya").await["next"]["revisions"], one["revisions"]);
    let active = c.act("Maya", &k, "review_start", target(&one)).await;
    let mut change = approve(&active);
    change["decision"] = json!("request-changes");
    c.call("Maya", "/NS-1/review_decide", change.clone(), 422)
        .await;
    change["feedback"] = json!("Add margin");
    let returned = c.act("Maya", &k, "review_decide", change).await;
    assert_eq!(returned["messages"][1]["body"], "Add margin");
    c.call("Ben", "/claim", json!({"ticketKey":"NS-2"}), 409)
        .await;
    assert_eq!(c.work("Ben").await["next"]["key"], k);
    c.handoff("Maya", "NS-3", "Bea").await;
    let two = c
        .act("Ben", &k, "submit", submission(&c.claim("Ben", &k).await))
        .await;
    c.call("Maya", "/NS-1/review_decide", approve(&active), 409)
        .await;
    let started = c.act("Maya", &k, "review_start", target(&two)).await;
    c.edit_ben("Avery", 2).await;
    c.call("Maya", "/NS-1/review_decide", approve(&started), 403)
        .await;
    assert_eq!(c.work("Maya").await["active"], 0);
    let last = c.act("Avery", &k, "review_start", target(&two)).await;
    let input = approve(&last);
    let response = c.send("Avery", "/NS-1/review_decide", input.clone()).await;
    assert_eq!(response.status(), 200);
    drop(response);
    c.service.restart().await;
    let done = c.act("Avery", &k, "review_decide", input).await;
    assert_eq!(done["outcome"], "replayed");
    assert_eq!(done["ticket"]["state"]["approvedRevisionNumber"], 2);
    assert_eq!(done["revisions"].as_array().unwrap().len(), 2);
    assert_eq!(c.work("Rowan").await["next"], Value::Null);
}
#[tokio::test]
async fn scale_drains_until_below_target() {
    let mut c = Company::new().await;
    for _ in 0..3 {
        c.assign("Ben").await;
    }
    let a = c.claim("Ben", "NS-1").await;
    let b = c.claim("Ben", "NS-2").await;
    c.edit_ben("Maya", 1).await;
    c.service.restart().await;
    c.act("Ben", "NS-1", "submit", submission(&a)).await;
    c.call("Ben", "/claim", json!({"ticketKey":"NS-3"}), 409)
        .await;
    c.act("Ben", "NS-2", "submit", submission(&b)).await;
    c.claim("Ben", "NS-3").await;
    let work = c.work("Maya").await;
    for (i, item) in work["queue"].as_array().unwrap().iter().enumerate() {
        assert_eq!(item["publicReview"]["queuePosition"], i + 1);
    }
    assert_eq!(work["queue"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn child_approval_leaves_root_parent_active_until_owner_review() {
    let c = Company::new().await;
    c.create().await;
    let root = c.claim("Rowan", "NS-1").await;
    c.act("Rowan", "NS-1", "child", c.brief(&root, "Maya"))
        .await;
    let maya = c.claim("Maya", "FIN-1").await;
    let r = c.act("Maya", "FIN-1", "submit", submission(&maya)).await;
    c.call("Rowan", "/FIN-1/review_start", target(&r), 409)
        .await;
    let parent = c.act("Rowan", "NS-1", "submit", submission(&root)).await;
    c.call("Maya", "/NS-1/review_start", target(&parent), 403)
        .await;
    let claim = c.act("Rowan", "FIN-1", "review_start", target(&r)).await;
    c.act("Rowan", "FIN-1", "review_decide", approve(&claim))
        .await;
    assert_eq!(
        c.get("Owner", "NS-1").await["ticket"]["state"]["status"],
        "in-review"
    );
    let owner = c
        .act("Owner", "NS-1", "review_start", target(&parent))
        .await;
    c.call("Rowan", "/NS-1/review_decide", approve(&owner), 403)
        .await;
    c.act("Owner", "NS-1", "review_decide", approve(&owner))
        .await;
}

#[tokio::test]
async fn blocking_child_releases_only_on_approval_and_returns_the_approved_revision() {
    let c = Company::new().await;
    c.create().await;
    let a = c.claim("Rowan", "NS-1").await;
    let mut child = c.brief(&a, "Maya");
    child["blocking"] = json!(true);
    child["ticketKey"] = json!("NS-1");
    child["operationId"] = json!(Uuid::new_v4());
    for _ in 0..2 {
        assert_eq!(
            c.mcp("Rowan", "ticket_child", child.clone()).await["ticket"]["key"],
            "FIN-1"
        );
    }
    let parent = c.get("Owner", "NS-1").await;
    assert_eq!(parent["ticket"]["state"]["status"], "waiting");
    assert_eq!(parent["blockers"][0]["childTicketKey"], "FIN-1");
    assert_eq!(c.work("Rowan").await["waiting"][0]["waitKey"], "FIN-1");
    c.handoff("Maya", "FIN-1", "Ben").await;
    for n in 1..=2 {
        let claim = c.claim("Ben", "FIN-1").await;
        let detail = c
            .mcp(
                "Ben",
                "ticket_read",
                json!({"ticketKey":"FIN-1","historyPage":0}),
            )
            .await;
        if n == 1 {
            assert!(detail.get("returnedWork").is_none());
        } else {
            assert_eq!(
                detail["returnedWork"],
                json!({"revision":1,"attachmentIds":[]})
            );
        }
        let mut args = submission(&claim);
        args["result"] = json!(format!("Report {n}"));
        let rev = c.act("Ben", "FIN-1", "submit", args).await;
        let active = c.act("Maya", "FIN-1", "review_start", target(&rev)).await;
        let mut decision = approve(&active);
        if n == 1 {
            decision["decision"] = json!("request-changes");
            decision["feedback"] = json!("Add details");
        }
        let p = c.get("Rowan", "NS-1").await;
        assert_eq!(p["ticket"]["state"]["status"], "waiting");
        assert!(p["children"][0].get("approvedWork").is_none());
        for _ in 0..2 {
            c.act("Maya", "FIN-1", "review_decide", decision.clone())
                .await;
        }
    }
    let fresh = c.claim("Rowan", "NS-1").await;
    assert_ne!(fresh["executionAttemptId"], a["executionAttemptId"]);
    let p = c
        .mcp("Rowan", "ticket_read", json!({"ticketKey":"NS-1"}))
        .await;
    assert_eq!(p["children"].as_array().unwrap().len(), 1);
    assert_eq!(p["children"][0]["approvedWork"]["result"], "Report 2");
    assert_eq!(
        p["children"][0]["ticket"]["state"]["approvedRevisionNumber"],
        2
    );
    assert_eq!(p["blockers"][0]["status"], "resolved");
    assert_eq!(
        p["activities"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|a| a["kind"] == "ticket-child-approved")
            .count(),
        1
    );
    let submitted = c.act("Rowan", "NS-1", "submit", submission(&fresh)).await;
    assert_eq!(submitted["ticket"]["state"]["reviewer"]["kind"], "owner");
}
