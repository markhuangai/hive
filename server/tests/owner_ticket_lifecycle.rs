mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use sqlx::{SqlitePool, sqlite::SqliteConnectOptions};
use uuid::Uuid;
use workflow::Company;

async fn owner_get(c: &Company, path: &str) -> Value {
    c.service
        .client
        .get(c.service.url(path))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

async fn owner_post(c: &Company, path: &str, body: &Value, expected: u16) -> Value {
    let response = c
        .service
        .client
        .post(c.service.url(path))
        .header("Origin", &c.service.base)
        .header("x-operation-id", body["operationId"].as_str().unwrap())
        .json(body)
        .send()
        .await
        .unwrap();
    let status = response.status();
    let result: Value = response.json().await.unwrap();
    assert_eq!(status, expected, "{path}: {:?}", result["code"]);
    result
}

async fn restrict(c: &Company, ticket_key: &str, blocked: bool) {
    let current = owner_get(c, "/api/tool-policy").await;
    owner_post(
        c,
        "/api/tool-policy",
        &json!({
            "operationId":Uuid::new_v4(),"expectedRevision":current["revision"],
            "kind":"setTicketBlock","ticketKey":ticket_key,"blocked":blocked,
        }),
        200,
    )
    .await;
}

async fn handoff(c: &Company, key: &str) -> Value {
    c.get("Owner", key).await["ticket"]["escalationLink"]["handoff"].clone()
}

#[tokio::test]
async fn linked_owner_resolve_and_retry_preserve_the_exact_manual_claim_until_pickup() {
    let c = Company::new().await;
    let origin = c.create().await;
    let key = origin["ticket"]["key"].as_str().unwrap();
    let assignment = c.claim("Rowan", key).await;
    let asked = c
        .act(
            "Rowan",
            key,
            "clarify",
            json!({
                "routeKind":"escalation","blocking":true,"question":"Which period?",
                "expectedAttemptId":assignment["executionAttemptId"],
            }),
        )
        .await;
    let clarification = asked["clarificationId"].as_str().unwrap();
    let linked = asked["clarifications"][0]["ownerThreadTicketKey"]
        .as_str()
        .unwrap();
    let agent = &c.ids["Rowan"];
    let mode_path = format!("/api/agents/{agent}/start-mode");
    let mode = json!({"operationId":Uuid::new_v4(),"mode":"manual","expectedRevision":0});
    assert_eq!(owner_post(&c, &mode_path, &mode, 200).await["revision"], 1);

    c.act("Owner", linked, "messages", json!({"body":"Use Q3."}))
        .await;
    assert_eq!(handoff(&c, linked).await, json!({"status":"manual-hold"}));
    let work_path = format!("work/{agent}");
    let work = c.get("Owner", &work_path).await;
    assert!(work["next"].is_null());
    let item = &work["manual"][0];
    assert_eq!(item["key"], key);
    assert_eq!(item["actionId"], clarification);
    assert_eq!(item["actionKind"], "clarification");
    assert_eq!(item["start"]["selected"], false);
    let select = json!({"agentId":agent,"actionId":clarification,"actionKind":"clarification",
        "occurrence":item["start"]["occurrence"],"expectedClaimId":item["start"]["expectedClaimId"],
        "expectedGeneration":item["start"]["expectedGeneration"],
        "expectedModeRevision":item["start"]["expectedModeRevision"]});
    let start_path = format!("/{key}/start");
    let mut stale = select.clone();
    stale["expectedGeneration"] = json!(1);
    assert_eq!(
        c.call("Owner", &start_path, stale, 409).await["code"],
        "stale-start"
    );
    assert_eq!(handoff(&c, linked).await, json!({"status":"manual-hold"}));
    assert_eq!(
        c.act("Owner", key, "start", select.clone()).await["selected"],
        true
    );
    assert_eq!(handoff(&c, linked).await, json!({"status":"queued"}));
    assert_eq!(
        c.call("Owner", &start_path, select, 409).await["code"],
        "already-selected"
    );
    let reaffirm = json!({"operationId":Uuid::new_v4(),"mode":"manual","expectedRevision":1});
    assert_eq!(
        owner_post(&c, &mode_path, &reaffirm, 200).await["revision"],
        1
    );
    assert_eq!(
        c.get("Owner", &work_path).await["manual"][0]["start"]["selected"],
        true
    );
    let claimed = c
        .act(
            "Rowan",
            key,
            "clarification_claim",
            json!({"clarificationId":clarification}),
        )
        .await;
    let claim = claimed["executionAttemptId"].as_str().unwrap();
    assert_eq!(
        handoff(&c, linked).await,
        json!({"status":"external-claimed","claimId":claim})
    );
    let history_path = format!("/api/runtime?ticketKey={key}");
    assert_eq!(owner_get(&c, &history_path).await["attempts"], json!([]));

    // Record a passive, interrupted history fixture for the real claim. It has no
    // runner identity, token, grant, provider binding or configuration that can run.
    // Every action from here uses the actual authenticated owner endpoint.
    let db = SqlitePool::connect_with(
        SqliteConnectOptions::new().filename(c.service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let attempt = Uuid::new_v4();
    let saved = sqlx::query(
        "INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,
          status,reason,operation_id,started_at,lease_until,config,generation)
         SELECT ?,h.installation_id,a.actor,t.ticket_key,a.id,a.kind,a.attempt_id,a.slot,
          'uncertain','usage-unconfirmed',?,unixepoch(),0,json_object('model','fixture','connectionId',?),1
         FROM start_action_state a JOIN tickets t ON t.id=a.ticket_id CROSS JOIN hive_runtime h
         WHERE t.ticket_key=? AND a.id=? AND a.actor=? AND a.kind='clarification'
            AND a.attempt_id=? AND a.slot IS NOT NULL AND a.last_generation=0",
    ).bind(attempt.to_string()).bind(Uuid::new_v4().to_string()).bind(Uuid::new_v4().to_string())
     .bind(key).bind(clarification).bind(agent).bind(claim).execute(&db).await.unwrap();
    assert_eq!(saved.rows_affected(), 1);
    db.close().await;

    let projection = |status: &str| {
        json!({"status":status,"claimId":claim,"attemptId":attempt,
        "generation":1,"attemptProvenance":"current"})
    };
    assert_eq!(handoff(&c, linked).await, projection("uncertain"));
    assert_eq!(
        owner_get(&c, &history_path).await["readiness"]["status"],
        "uncertain"
    );
    let root_view = c.get("Rowan", linked).await;
    assert_eq!(
        root_view["ticket"]["escalationLink"]["clarificationId"],
        clarification
    );
    assert!(
        root_view["ticket"]["escalationLink"]
            .get("handoff")
            .is_none()
    );
    assert_eq!(
        owner_get(&c, &format!("/api/runtime?ticketKey={linked}")).await["attempts"],
        json!([])
    );

    let resolve = json!({"operationId":Uuid::new_v4(),"attemptId":attempt,"action":"resolve",
        "expectedGeneration":1,"note":"Verified no work had committed."});
    let mut wrong = resolve.clone();
    wrong["expectedGeneration"] = json!(2);
    assert_eq!(
        owner_post(&c, "/api/runtime", &wrong, 409).await["code"],
        "stale-attempt"
    );
    let mut no_note = resolve.clone();
    no_note["note"] = json!(" ");
    assert_eq!(
        owner_post(&c, "/api/runtime", &no_note, 409).await["code"],
        "invalid-transition"
    );
    assert_eq!(handoff(&c, linked).await, projection("uncertain"));
    let receipt = owner_post(&c, "/api/runtime", &resolve, 200).await;
    assert_eq!(receipt["operationId"], resolve["operationId"]);
    assert_eq!(owner_post(&c, "/api/runtime", &resolve, 200).await, receipt);
    assert_eq!(
        owner_post(&c, "/api/runtime", &no_note, 409).await["code"],
        "operation-id-conflict"
    );
    assert_eq!(handoff(&c, linked).await, projection("retry-ready"));

    restrict(&c, key, true).await;
    let mut blocked_view = projection("retry-blocked");
    blocked_view["retryBlockedReason"] = json!("ticket-restricted");
    assert_eq!(handoff(&c, linked).await, blocked_view);
    let retry = json!({"operationId":Uuid::new_v4(),"attemptId":attempt,"action":"retry","expectedGeneration":1});
    assert_eq!(
        owner_post(&c, "/api/runtime", &retry, 409).await["code"],
        "ticket-restricted"
    );
    assert_eq!(handoff(&c, linked).await, blocked_view);
    let history = owner_get(&c, &history_path).await;
    assert_eq!(
        history["attempts"][0]["retryBlockedReason"],
        "ticket-restricted"
    );
    assert_eq!(history["attempts"][0]["canRetry"], false);
    assert_eq!(c.get("Owner", &work_path).await["manual"], json!([]));

    restrict(&c, key, false).await;
    assert_eq!(handoff(&c, linked).await, projection("retry-ready"));
    let retried = owner_post(&c, "/api/runtime", &retry, 200).await;
    assert_eq!(retried["operationId"], retry["operationId"]);
    assert_eq!(owner_post(&c, "/api/runtime", &retry, 200).await, retried);
    assert_eq!(handoff(&c, linked).await, projection("retrying"));
    let history = owner_get(&c, &history_path).await;
    assert_eq!(history["runnerAvailable"], false);
    let attempts = history["attempts"].as_array().unwrap();
    assert_eq!(
        attempts.len(),
        1,
        "Retry is not an execution without a worker pickup"
    );
    assert_eq!(attempts[0]["id"], json!(attempt));
    assert_eq!(attempts[0]["generation"], 1);
    assert_eq!(attempts[0]["status"], "retry");
    assert_eq!(attempts[0]["runnerId"], Value::Null);
    let work = c.get("Owner", &work_path).await;
    let manual = work["manual"].as_array().unwrap();
    assert_eq!(manual.len(), 1);
    assert_eq!(manual[0]["actionId"], clarification);
    assert_eq!(manual[0]["start"]["expectedClaimId"], claim);
    assert_eq!(manual[0]["start"]["expectedGeneration"], 1);
    assert_eq!(manual[0]["start"]["selected"], true);
    assert_eq!(
        c.get("Owner", key).await["ticket"]["state"]["status"],
        "waiting"
    );
}

#[tokio::test]
async fn reporting_change_closes_the_linked_owner_thread_without_releasing_an_unrelated_wait() {
    let mut c = Company::new().await;
    let key = c.assign("Ben").await;
    let assignment = c.claim("Ben", &key).await;
    let escalated = c
        .act(
            "Ben",
            &key,
            "clarify",
            json!({"routeKind":"escalation","blocking":true,
        "question":"Which policy applies?","expectedAttemptId":assignment["executionAttemptId"]}),
        )
        .await;
    let clarification = &escalated["clarificationId"];
    let other = c
        .act(
            "Ben",
            &key,
            "clarify",
            json!({"routeKind":"brief","blocking":true,"question":"What period was assigned?"}),
        )
        .await;
    let request = json!({"clarificationId":clarification});
    let claimed = c
        .act("Maya", &key, "clarification_claim", request.clone())
        .await;
    let mut direction = json!({"clarificationId":clarification,"expectedAttemptId":claimed["executionAttemptId"],"action":"escalate-owner"});
    assert_eq!(
        c.call("Maya", &format!("/{key}/direction"), direction.clone(), 403)
            .await["code"],
        "root-required"
    );
    assert_eq!(
        c.work("Maya").await["now"][0]["attemptId"],
        claimed["executionAttemptId"]
    );
    direction["action"] = json!("escalate-manager");
    c.act("Maya", &key, "direction", direction).await;
    let root = c
        .act("Rowan", &key, "clarification_claim", request.clone())
        .await;
    let opened = c
        .act(
            "Rowan",
            &key,
            "direction",
            json!({"clarificationId":clarification,
        "expectedAttemptId":root["executionAttemptId"],"action":"escalate-owner"}),
        )
        .await;
    let linked = opened["clarifications"][0]["ownerThreadTicketKey"]
        .as_str()
        .unwrap();
    assert_eq!(
        handoff(&c, linked).await,
        json!({"status":"awaiting-owner"})
    );
    c.act(
        "Owner",
        linked,
        "messages",
        json!({"body":"Use current policy."}),
    )
    .await;
    assert_eq!(handoff(&c, linked).await, json!({"status":"queued"}));
    assert_eq!(c.work("Rowan").await["next"]["actionId"], *clarification);

    c.edit_ben("Dana", 2).await;
    let closed = c.get("Owner", linked).await;
    assert_eq!(closed["ticket"]["state"]["status"], "done");
    assert_eq!(
        closed["ticket"]["escalationLink"]["handoff"],
        json!({"status":"cancelled"})
    );
    assert_eq!(
        closed["ticket"]["escalationLink"]["clarificationId"],
        *clarification
    );
    let waiting = c.get("Owner", &key).await;
    assert_eq!(waiting["ticket"]["state"]["status"], "waiting");
    assert_eq!(waiting["ticket"]["nextActor"]["agentId"], c.ids["Maya"]);
    assert_eq!(waiting["clarifications"][0]["id"], *clarification);
    assert_eq!(waiting["clarifications"][0]["status"], "cancelled");
    assert!(waiting["clarifications"][0].get("resolution").is_none());
    assert_eq!(waiting["clarifications"][1]["id"], other["clarificationId"]);
    assert_eq!(waiting["clarifications"][1]["status"], "open");
    assert!(c.work("Rowan").await["next"].is_null());
    assert_eq!(
        c.call(
            "Rowan",
            &format!("/{key}/clarification_claim"),
            request,
            409
        )
        .await["code"],
        "clarification-not-open"
    );
    assert_eq!(
        c.call(
            "Owner",
            &format!("/{linked}/messages"),
            json!({"body":"Late reply"}),
            409
        )
        .await["code"],
        "ticket-closed"
    );
    assert_eq!(c.get("Owner", linked).await["messages"], closed["messages"]);

    let finish = c
        .act(
            "Maya",
            &key,
            "clarification_claim",
            json!({"clarificationId":other["clarificationId"]}),
        )
        .await;
    let resumed = c
        .act(
            "Maya",
            &key,
            "direction",
            json!({"clarificationId":other["clarificationId"],
        "expectedAttemptId":finish["executionAttemptId"],"action":"resolve","decision":"Q3"}),
        )
        .await;
    assert_eq!(resumed["ticket"]["state"]["status"], "todo");
    assert_eq!(resumed["ticket"]["boardId"], c.boards["BIL"]);
    assert_eq!(resumed["clarifications"][0], waiting["clarifications"][0]);
    assert_eq!(resumed["clarifications"][1]["resolution"]["decision"], "Q3");
}

#[tokio::test]
async fn paged_question_history_keeps_the_latest_review_feedback_private() {
    let c = Company::new().await;
    let origin = c.assign("Ada").await;
    let assignment = c.claim("Ada", &origin).await;
    let request = c
        .act(
            "Ada",
            &origin,
            "question",
            json!({"targetAgentId":c.ids["Ben"],
        "expectedAttemptId":assignment["executionAttemptId"],"blocking":true,
        "questionPrompt":"Which sample should we use?"}),
        )
        .await;
    let dispatched = c
        .act(
            "Avery",
            &origin,
            "dispatch",
            json!({"assistanceRequestId":request["assistanceRequestId"]}),
        )
        .await;
    let key = dispatched["questionTicketKey"].as_str().unwrap();
    c.handoff("Maya", key, "Ben").await;
    for revision in 1..=3 {
        let claimed = c.claim("Ben", key).await;
        let submitted = c.act("Ben",key,"submit",json!({"expectedAttemptId":claimed["executionAttemptId"],
            "result":format!("Private fixture draft {revision}"),"evidence":[{"kind":"note","body":"Private fixture evidence"}]})).await;
        assert_eq!(submitted["revisionNumber"], revision);
        if revision != 3 {
            let review = c
                .act(
                    "Maya",
                    key,
                    "review_start",
                    json!({"expectedRevisionId":submitted["revisionId"],
                "expectedRevisionNumber":revision}),
                )
                .await;
            c.act("Maya",key,"review_decide",json!({"expectedRevisionId":submitted["revisionId"],
                "expectedRevisionNumber":revision,"expectedReviewAttemptId":review["executionAttemptId"],
                "decision":"request-changes","feedback":format!("Private fixture feedback {revision}")})).await;
        }
    }
    for who in ["Ada", "Ben", "Maya"] {
        let latest = c
            .mcp(who, "ticket_read", json!({"ticketKey":key,"historyPage":0}))
            .await;
        assert_eq!(latest["nextHistoryPage"], 1);
        let older = c
            .mcp(who, "ticket_read", json!({"ticketKey":key,"historyPage":1}))
            .await;
        assert!(older.get("nextHistoryPage").is_none());
        let activity_count = latest["ticket"]["activityCount"].as_u64().unwrap();
        let activities = latest["activities"].as_array().unwrap();
        assert_eq!(activities.len(), 8);
        let sequence: Vec<_> = older["activities"]
            .as_array()
            .unwrap()
            .iter()
            .chain(activities)
            .map(|event| event["sequence"].as_u64().unwrap())
            .collect();
        assert_eq!(sequence, (1..=activity_count).collect::<Vec<_>>());
        for page in [&latest, &older] {
            assert_eq!(
                page["openingRequest"]["body"],
                "Which sample should we use?"
            );
            assert_eq!(page["latestDelegation"]["recipientId"], c.ids["Ben"]);
            assert_eq!(page["publicReview"]["revisionNumber"], 3);
            assert_eq!(page["publicReview"]["reviewStatus"], "queued");
            if who == "Ada" {
                assert!(page.get("latestReviewFeedback").is_none());
                assert_eq!(page["revisions"], json!([]));
                assert!(!page.to_string().contains("Private fixture"));
            } else {
                assert_eq!(page["latestReviewFeedback"], "Private fixture feedback 2");
            }
        }
        if who != "Ada" {
            assert_eq!(latest["revisions"].as_array().unwrap().len(), 3);
            assert_eq!(latest["revisions"][2]["result"], "Private fixture draft 3");
            assert_eq!(older["revisions"], json!([]));
        }
    }
    assert_eq!(
        c.get("Ada", &origin).await["ticket"]["state"]["status"],
        "waiting"
    );
    assert_eq!(c.get("Ada", &origin).await["deliveries"], json!([]));
}
