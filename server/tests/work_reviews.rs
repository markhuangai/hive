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
