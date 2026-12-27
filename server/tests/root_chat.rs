#[path = "support/runtime_authority.rs"]
mod runtime_authority;
mod support;
#[path = "support/workflow.rs"]
pub mod workflow;

use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use support::{Service, test_password};
use uuid::Uuid;

async fn get(service: &Service, path: &str) -> Value {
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

async fn post_command(service: &Service, mut command: Value) -> reqwest::Response {
    if command["installationId"].is_null() {
        command["installationId"] = get(service, "/api/root").await["installationId"].clone();
    }
    if command["operationId"].is_null() {
        command["operationId"] = json!(Uuid::new_v4());
    }
    service
        .client
        .post(service.url("/api/root"))
        .header("Origin", &service.base)
        .header("x-operation-id", command["operationId"].as_str().unwrap())
        .json(&command)
        .send()
        .await
        .unwrap()
}

async fn write(service: &Service, command: Value) -> Value {
    post_command(service, command)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

fn retry(message: &Value) -> Value {
    json!({"kind":"retry","turn":message["turn"],"failureId":message["failureId"]})
}

async fn wait(service: &Service, condition: impl Fn(&Value) -> bool) -> Value {
    for _ in 0..150 {
        let snapshot = get(service, "/api/root").await;
        if condition(&snapshot) {
            return snapshot;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("Root did not finish: {}", get(service, "/api/root").await);
}

async fn company(
    protocol: &str,
    respond: impl Fn(Value) -> Value + Send + Sync + Clone + 'static,
) -> Service {
    company_with_key(protocol, &Uuid::new_v4().to_string(), move |body| {
        Json(respond(body))
    })
    .await
}

async fn company_with_key<R: axum::response::IntoResponse + Send + 'static>(
    protocol: &str,
    key: &str,
    respond: impl Fn(Value) -> R + Send + Sync + Clone + 'static,
) -> Service {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = listener.local_addr().unwrap();
    let router = Router::new().fallback(post(move |Json(body): Json<Value>| {
        let result = respond(body);
        async move { result }
    }));
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let mut service = Service::unstarted();
    let config = service.directory.path().join("config.yaml");
    std::fs::write(&config,format!("portal:\n  secret: '{}'\nproviders:\n  - name: Test\n    protocol: {protocol}\n    base_url: 'http://{url}/v1'\n    api_key: '{}'\n    allowed_models: [fixture]\n", test_password(),key)).unwrap();
    service
        .restart_configured(&Default::default(), None, Some(&config))
        .await;
    service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await
        .error_for_status()
        .unwrap();
    let org = service
        .post(
            "/api/company",
            json!({"companyName":"Studio","rootManagerName":"Rowan","operationId":Uuid::new_v4()}),
        )
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let state = get(&service, "/api/providers").await;
    service.post("/api/providers",json!({"kind":"direct","agentId":org["organization"]["rootAgentId"],"connectionId":state["configured"][0]["id"],"model":"fixture","enabled":true,"seconds":60,"maxTurns":8,"operationId":Uuid::new_v4(),"expectedRevision":state["revision"]})).await.error_for_status().unwrap();
    service
}

fn reply(text: &str) -> Value {
    json!({"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":text}]}]})
}

#[tokio::test]
async fn one_conversation_survives_restart_and_can_call_hive_from_a_follow_up() {
    let mut service=company("responses",|body|{
        let input=body["input"].to_string();
        assert!(input.contains("Remember Juniper"));
        assert!(body["tools"].as_array().unwrap().iter().any(|t|t["name"]=="schedule_list"));
        if !input.contains("Is it scheduled?"){return reply("I'll remember Juniper.")}
        assert!(input.contains("I'll remember Juniper."));
        if !input.contains("function_call_output"){
            return json!({"status":"completed","output":[{"type":"function_call","status":"completed","name":"schedule_list","arguments":"{}","call_id":"list"}]})
        }
        assert_eq!(body["input"].as_array().unwrap().last().unwrap()["call_id"],"list");
        assert!(input.contains("schedules"));
        reply("Juniper isn't scheduled.")
    }).await;
    assert_eq!(get(&service, "/api/root").await["messages"], json!([]));
    let send = json!({"kind":"message","body":"Remember Juniper","zone":"UTC","operationId":Uuid::new_v4()});
    let _ = tokio::join!(write(&service, send.clone()), write(&service, send));
    wait(&service, |s| {
        s["messages"][1]["body"] == "I'll remember Juniper."
    })
    .await;
    let config = service.directory.path().join("config.yaml");
    service
        .restart_configured(&Default::default(), None, Some(&config))
        .await;
    write(
        &service,
        json!({"kind":"message","body":"Is it scheduled?","zone":"UTC"}),
    )
    .await;
    let session = wait(&service, |s| {
        s["messages"][3]["body"] == "Juniper isn't scheduled."
    })
    .await;
    assert_eq!(session["messages"][0]["body"], "Remember Juniper");
    assert_eq!(get(&service, "/api/tickets").await["tickets"], json!([]));
    assert!(!service.logs().contains("Juniper"));
}

fn use_tool(name: &str, args: Value) -> Value {
    json!({"status":"completed","output":[{"type":"function_call","name":name,"arguments":args.to_string(),"call_id":"action"}]})
}

fn parallel_calls(name: &str, first: Value, second: Value) -> Value {
    let mut response = use_tool(name, first);
    let mut other = use_tool(name, second)["output"][0].take();
    other["call_id"] = json!("other");
    response["output"].as_array_mut().unwrap().push(other);
    response
}

async fn submit(c: &workflow::Company, who: &str, result: &str) -> Value {
    let claim = c.claim(who, "FIN-1").await;
    c.act(who,"FIN-1","submit",json!({"expectedAttemptId":claim["executionAttemptId"],"result":result,"evidence":[{"kind":"note","body":"Checked against ledger"}]})).await
}

async fn approve(c: &workflow::Company, who: &str, rev: &Value) -> Value {
    decide(c, who, rev, None).await
}

async fn reject_stale(c: &workflow::Company, who: &str, old: &Value) {
    let denied=c.call(who,"/FIN-1/review_start",json!({
        "expectedRevisionId":old["revisionId"],"expectedRevisionNumber":old["revisionNumber"]
    }),409).await;
    assert_eq!(denied["code"], "stale-revision");
}

async fn decide(c: &workflow::Company, who: &str, rev: &Value, feedback: Option<&str>) -> Value {
    let mut args = json!({"expectedRevisionId":rev["revisionId"],"expectedRevisionNumber":rev["revisionNumber"]});
    let claim = c.act(who, "FIN-1", "review_start", args.clone()).await;
    args["expectedReviewAttemptId"] = claim["executionAttemptId"].clone();
    if let Some(changes) = feedback {
        args["decision"] = json!("request-changes");
        args["feedback"] = json!(changes);
    } else {
        args["decision"] = json!("approve");
    }
    args["operationId"] = json!(Uuid::new_v4());
    let decided = c.act(who, "FIN-1", "review_decide", args.clone()).await;
    assert_eq!(
        c.act(who, "FIN-1", "review_decide", args).await["outcome"],
        "replayed"
    );
    decided
}

#[tokio::test]
async fn direct_manager_ticket_returns_through_each_actual_handoff_and_root_can_send_it_back() {
    let service = company("responses", |body| {
        let input = body["input"].to_string();
        if input.contains("function_call_output") {
            return reply("Assigned the report.");
        }
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Review")
        {
            assert!(input.contains("Checked against ledger"));
            assert!(input.contains("Include the adjustments"));
            if input.contains("Incomplete") {
                return use_tool(
                    "review_result",
                    json!({"decision":"changes","reason":"Verify the missing tax"}),
                );
            }
            assert!(input.contains("Verify the missing tax"));
            return use_tool(
                "review_result",
                json!({"decision":"deliver","reason":"Revenue including taxes is 42."}),
            );
        }
        use_tool(
            "ticket_assign",
            json!({"team":"Finance","title":"Revenue","instructions":"Check the ledger"}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","body":"Have Finance review revenue","zone":"UTC"}),
    )
    .await;
    wait(&c.service, |s| s["tickets"][0]["key"] == "FIN-1").await;
    assert_eq!(
        c.get("Owner", "FIN-1").await["ticket"]["assigneeAgentId"],
        c.ids["Maya"]
    );
    c.handoff("Maya", "FIN-1", "Dana").await;
    let id = format!("agent-{}", Uuid::new_v4());
    let mut c = c;
    c.service.post("/api/organization",json!({"expectedRevision":c.revision,"change":{"kind":"sme","managerId":c.ids["Dana"],"agentId":id,"name":"Kay","role":"","responsibilities":"Tax"}})).await.error_for_status().unwrap();
    c.tokens.insert(
        "Kay",
        c.service
            .post(
                "/api/agent-credential",
                json!({"agentId":id,"operationId":Uuid::new_v4()}),
            )
            .await
            .json::<Value>()
            .await
            .unwrap()["token"]
            .as_str()
            .unwrap()
            .into(),
    );
    c.ids.insert("Kay", id);
    c.handoff("Dana", "FIN-1", "Kay").await;
    let first = submit(&c, "Kay", "Incomplete totals.").await;
    assert_eq!(
        first["ticket"]["state"]["reviewer"]["agentId"],
        c.ids["Dana"]
    );
    assert_eq!(
        approve(&c, "Dana", &first).await["ticket"]["state"]["reviewer"]["agentId"],
        c.ids["Maya"]
    );
    let returned = decide(&c, "Maya", &first, Some("Include the adjustments")).await;
    assert_eq!(returned["ticket"]["assigneeAgentId"], c.ids["Dana"]);
    c.handoff("Dana", "FIN-1", "Kay").await;
    let adjusted = submit(&c, "Kay", "Incomplete totals with adjustments.").await;
    assert_eq!(adjusted["revisionNumber"], 2);
    assert_eq!(
        adjusted["ticket"]["state"]["reviewer"]["agentId"],
        c.ids["Dana"]
    );
    reject_stale(&c, "Dana", &first).await;
    assert_eq!(
        approve(&c, "Dana", &adjusted).await["ticket"]["state"]["reviewer"]["agentId"],
        c.ids["Maya"]
    );
    reject_stale(&c, "Maya", &first).await;
    let root_review = approve(&c, "Maya", &adjusted).await;
    assert_eq!(
        root_review["ticket"]["state"]["reviewer"]["agentId"],
        c.ids["Rowan"]
    );
    let ready = &c.get("Owner", "FIN-1").await["readiness"];
    if ready["actionKind"] == "review" {
        assert!(ready["requiredRunner"].is_null());
        assert_eq!(ready["status"], "queued");
    }
    wait(&c.service, |s| s["tickets"][0]["status"] == "todo").await;
    let returned = c.get("Owner", "FIN-1").await;
    assert_eq!(returned["ticket"]["assigneeAgentId"], c.ids["Maya"]);
    assert_eq!(returned["messages"][2]["body"], "Verify the missing tax");
    let corrected = submit(&c, "Maya", "Corrected total is 42").await;
    assert_eq!(corrected["revisionNumber"], 3);
    let outcome = wait(&c.service, |s| s["tickets"][0]["status"] == "done").await;
    assert!(
        outcome["messages"]
            .to_string()
            .contains("Revenue including taxes is 42.")
    );
    assert_eq!(
        get(&c.service, "/api/tickets").await["tickets"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        c.get("Owner", "FIN-1").await["ticket"]["state"]["approvedBy"]["agentId"],
        c.ids["Rowan"]
    );
}

#[tokio::test]
async fn changed_reporting_lines_cannot_loop_a_commission_back_to_a_reviewer() {
    let service = company("responses", |body| {
        if body["input"].to_string().contains("function_call_output") {
            return reply("Assigned.");
        }
        use_tool(
            "ticket_assign",
            json!({"team":"Finance","title":"Revenue","instructions":"Check revenue"}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let mut c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","body":"Ask Finance to check revenue","zone":"UTC"}),
    )
    .await;
    wait(&c.service, |s| s["tickets"][0]["key"] == "FIN-1").await;
    c.handoff("Maya", "FIN-1", "Dana").await;
    for (agent, manager) in [("Dana", "Rowan"), ("Maya", "Dana")] {
        c.service
            .post(
                "/api/organization",
                json!({
                    "expectedRevision": c.revision,
                    "change": {
                        "kind":"profile","agentId":c.ids[agent],"managerId":c.ids[manager],
                        "role":"","responsibilities":"Forecasts"
                    }
                }),
            )
            .await
            .error_for_status()
            .unwrap();
        c.revision += 1;
    }
    let claim = c.claim("Dana", "FIN-1").await;
    let rejected = c
        .call("Dana", "/FIN-1/delegate", c.brief(&claim, "Maya"), 422)
        .await;
    assert_eq!(rejected["code"], "invalid-recipient");
    let result = c
        .act(
            "Dana",
            "FIN-1",
            "submit",
            json!({
                "expectedAttemptId":claim["executionAttemptId"],
                "result":"Ready","evidence":[{"kind":"note","body":"Checked ledger"}]
            }),
        )
        .await;
    assert_eq!(
        result["ticket"]["state"]["reviewer"]["agentId"],
        c.ids["Maya"]
    );
}

async fn database(c: &Service) -> sqlx::SqlitePool {
    sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(c.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap()
}

async fn due(db: &sqlx::SqlitePool) {
    // Force a new occurrence even when the preceding run ended in this second.
    sqlx::query(
        "UPDATE root_schedules SET due=max(unixepoch(),coalesce(
            (SELECT max(due)+1 FROM root_runs WHERE schedule=root_schedules.id),0))
         WHERE state='active'",
    )
    .execute(db)
    .await
    .unwrap();
}

#[tokio::test]
async fn confirmation_creates_a_task_and_each_run_skips_overlap_and_requires_a_real_owner_decision()
{
    let service=company("responses",|body|{
        let input=body["input"].to_string();
        let instructions=body["instructions"].as_str().unwrap();
        if input.contains("Why did Finance return FIN-1?") && instructions.contains("event Chat") {
            let last = body["input"].as_array().unwrap().last().unwrap();
            if let Some(output) = last["output"].as_str() {
                let detail: Value = serde_json::from_str(output).unwrap();
                return reply(detail["commission"]["reason"].as_str().unwrap());
            }
            return use_tool("ticket_read",json!({"ticketKey":"FIN-1"}));
        }
        if instructions.contains("event Review"){
            if input.contains("Tax included") {
                assert!(input.contains("Add invoice tax"));
            }
            if input.contains("dismissal-condition-required") {
                return use_tool("review_result",json!({"decision":"deliver","reason":"One invoice needs approval."}))
            }
            // A fragment of an ordinary task is not permission to dismiss.
            return use_tool("review_result",json!({"decision":"dismiss","condition":"Review invoices","reason":"No alert"}))
        }
        if input.contains("function_call_output"){return reply("Check the schedule below.")}
        if instructions.contains("event Dispatch"){
            assert!(!input.contains("Remember Juniper"));
            return use_tool("ticket_assign",json!({"team":"Sales","title":"Send reminders","instructions":"Contact every customer."}))
        }
        use_tool("schedule_create",json!({"title":"Invoice review","team":"Finance","instructions":"Review invoices and request approval","repeat":"Monthly by weekday","weekday":"Friday","week":"Last","time":"09:00","delivery":"Approval request"}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service,json!({"kind":"message","body":"Remember Juniper. Every last Friday at 9 ask Finance to review invoices.","zone":"Europe/London"})).await;
    let preview = wait(&c.service, |s| s["schedules"][0]["state"] == "pending").await;
    assert_eq!(preview["tickets"], json!([]));
    let s = &preview["schedules"][0];
    assert_eq!(s["details"]["zone"], "Europe/London");
    let confirmed = write(
        &c.service,
        json!({"kind":"schedule","id":s["id"],"version":1,"action":"confirm"}),
    )
    .await;
    assert_eq!(confirmed["schedules"][0]["state"], "active");
    let db = database(&c.service).await;
    due(&db).await;
    wait(&c.service, |s| s["tickets"][0]["key"] == "FIN-1").await;
    let manager_view = c.get("Maya", "FIN-1").await;
    assert_eq!(
        manager_view["ticket"]["brief"]["outcome"],
        "Review invoices and request approval"
    );
    assert_eq!(manager_view["ticket"]["brief"]["title"], "Invoice review");
    assert_eq!(
        manager_view["messages"][0]["body"],
        "Review invoices and request approval"
    );
    assert_eq!(
        get(&c.service, "/api/tickets").await["tickets"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    due(&db).await;
    wait(&c.service, |s| s["runs"][0]["outcome"] == "skipped").await;
    let rev = submit(&c, "Maya", "Invoice 16 needs approval").await;
    let approval = wait(&c.service, |s| !s["tickets"][0]["outcome"].is_null()).await;
    assert_eq!(approval["tickets"][0]["outcome"], "approval");
    assert_eq!(approval["tickets"][0]["status"], "in-review");
    assert_eq!(approval["tickets"][0]["reviewer"], "You");
    let returned = decide(&c, "Owner", &rev, Some("Add invoice tax")).await;
    assert_eq!(returned["ticket"]["assigneeAgentId"], c.ids["Maya"]);
    assert_eq!(returned["ticket"]["state"]["status"], "todo");
    let revising = get(&c.service, "/api/root").await;
    assert_eq!(revising["runs"][1]["outcome"], "working");
    assert_eq!(revising["runs"][1]["reason"], "Add invoice tax");
    assert_eq!(revising["tickets"][0]["reason"], "Add invoice tax");
    c.handoff("Maya", "FIN-1", "Dana").await;
    let draft = submit(&c, "Dana", "Tax included on the old date.").await;
    assert_eq!(draft["revisionNumber"], 2);
    decide(&c, "Maya", &draft, Some("Correct the invoice date")).await;
    let returned = get(&c.service, "/api/root").await;
    assert_eq!(returned["tickets"][0]["reason"], "Correct the invoice date");
    assert_eq!(returned["runs"][1]["reason"], "Correct the invoice date");
    let history = get(
        &c.service,
        &format!("/api/root/runs?schedule={}", s["id"].as_str().unwrap()),
    )
    .await;
    assert_eq!(history["runs"][1]["reason"], "Correct the invoice date");
    write(
        &c.service,
        json!({"kind":"message","body":"Why did Finance return FIN-1?","zone":"UTC"}),
    )
    .await;
    let answer = wait(&c.service, |s| {
        s["messages"].as_array().unwrap().last().unwrap()["role"] == "assistant"
    })
    .await;
    assert_eq!(
        answer["messages"].as_array().unwrap().last().unwrap()["body"],
        "Correct the invoice date"
    );
    let second = submit(&c, "Dana", "Tax included on invoice 16.").await;
    assert_eq!(second["revisionNumber"], 3);
    let reviewed = approve(&c, "Maya", &second).await;
    assert_eq!(
        reviewed["ticket"]["state"]["reviewer"]["agentId"],
        c.ids["Rowan"]
    );
    let corrected = wait(&c.service, |s| s["tickets"][0]["outcome"] == "approval").await;
    assert_eq!(corrected["tickets"][0]["revision"], second["revisionId"]);
    assert_eq!(corrected["tickets"][0]["reviewer"], "You");
    assert_eq!(
        corrected["runs"][1]["reason"],
        "One invoice needs approval."
    );
    reject_stale(&c, "Owner", &rev).await;
    // Move the next deadline inside the approval transaction, where a
    // timer tick cannot observe the previous ticket still awaiting approval.
    sqlx::query(
        "CREATE TRIGGER due_during_approval BEFORE UPDATE OF outcome ON root_runs
         WHEN OLD.outcome='approval' AND NEW.outcome='approved' BEGIN
             UPDATE root_schedules SET due=unixepoch() WHERE id=OLD.schedule;
         END",
    )
    .execute(&db)
    .await
    .unwrap();
    assert_eq!(
        approve(&c, "Owner", &second).await["ticket"]["state"]["status"],
        "done"
    );
    let saved = wait(&c.service, |s| {
        s["runs"].as_array().unwrap().len() == 3
            && s["schedules"][0]["due"].as_i64() > s["runs"][0]["due"].as_i64()
    })
    .await;
    assert_eq!(saved["runs"][0]["outcome"], "skipped");
    assert_eq!(saved["runs"][0]["reason"], "Previous ticket still open");
    assert!(saved["runs"][0]["ticketKey"].is_null());
    assert_eq!(saved["tickets"].as_array().unwrap().len(), 1);
    assert_eq!(saved["runs"][2]["outcome"], "approved");
}

#[tokio::test]
async fn waiting_for_a_writer_past_the_cutoff_skips_the_occurrence() {
    let service = company("responses", |body| {
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Dispatch")
        {
            return use_tool("ticket_assign", json!({"team":"Finance"}));
        }
        if body["input"].to_string().contains("function_call_output") {
            return reply("Scheduled.");
        }
        use_tool(
            "schedule_create",
            json!({"title":"Report","instructions":"Check the ledger.",
            "repeat":"Every few minutes","interval":1}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check the ledger every minute."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Scheduled.").await;
    let db = database(&c.service).await;
    let due: i64 = sqlx::query_scalar("UPDATE root_schedules SET due=unixepoch()+2 RETURNING due")
        .fetch_one(&db)
        .await
        .unwrap();
    // WAL readers can see the due time, but the timer cannot admit the
    // occurrence until the writer releases its lock after the grace period.
    let mut writer = db.begin_with("BEGIN IMMEDIATE").await.unwrap();
    let now = sqlx::query_scalar::<_, i64>("SELECT unixepoch()")
        .fetch_one(&mut *writer)
        .await
        .unwrap();
    assert!(now < due);
    tokio::time::sleep(std::time::Duration::from_secs(6)).await;
    writer.commit().await.unwrap();
    let saved = wait(&c.service, |s| !s["runs"][0].is_null()).await;
    assert_eq!(saved["runs"][0]["due"], due);
    assert_eq!(saved["runs"][0]["outcome"], "skipped");
    assert_eq!(saved["runs"][0]["reason"], "Missed occurrence");
    assert!(saved["schedules"][0]["due"].as_i64().unwrap() > due);
    assert_eq!(saved["tickets"], json!([]));
    let dispatches =
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM root_turns WHERE kind='dispatch'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(dispatches, 0);
}

async fn legacy_database(c: &mut workflow::Company, dir: &tempfile::TempDir) -> sqlx::SqlitePool {
    c.service.stop();
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(dir.path().join("hive.sqlite3"))
                .create_if_missing(true),
        )
        .await
        .unwrap();
    sqlx::migrate!().run_to(14, &pool).await.unwrap();
    sqlx::query("ATTACH DATABASE ? AS source")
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
    for sql in [
        "INSERT INTO owners SELECT * FROM source.owners",
        "INSERT INTO companies SELECT * FROM source.companies",
        "INSERT INTO agents SELECT * FROM source.agents",
        "INSERT INTO boards SELECT * FROM source.boards",
        "INSERT INTO prefixes SELECT * FROM source.prefixes",
        "INSERT INTO ticket_counters SELECT * FROM source.ticket_counters",
        "INSERT INTO provider_connections SELECT * FROM source.provider_connections",
        "INSERT INTO portable_store(singleton,document_hash,providers_disabled)
         SELECT singleton,document_hash,providers_disabled FROM source.portable_store",
        "INSERT INTO portable_providers SELECT * FROM source.portable_providers",
        "INSERT INTO portable_bindings SELECT * FROM source.portable_bindings",
        "INSERT INTO tickets SELECT * FROM source.tickets",
        "INSERT INTO ticket_messages SELECT * FROM source.ticket_messages",
        "INSERT INTO ticket_activity SELECT * FROM source.ticket_activity",
        "INSERT INTO revisions SELECT * FROM source.revisions",
        "INSERT INTO review_decisions SELECT * FROM source.review_decisions",
        "INSERT INTO ticket_actions SELECT * FROM source.ticket_actions",
        "INSERT INTO ticket_receipts SELECT * FROM source.ticket_receipts ORDER BY rowid",
        "INSERT INTO work_progress SELECT * FROM source.work_progress",
        // The v14 insert triggers allocate tie_order in the original order.
        "INSERT INTO ticket_blockers SELECT id,ticket_id,subject,kind,created_ms,resolved_ms,resolved_by,NULL
         FROM source.ticket_blockers ORDER BY tie_order",
        "INSERT INTO clarifications SELECT id,ticket_id,requester,respondent,route,question,operation_id,
             created_ms,updated_ms,hops,owner_key,resolution,NULL FROM source.clarifications ORDER BY tie_order",
    ] {
        sqlx::query(sql).execute(&mut *tx).await.unwrap();
    }
    sqlx::query(
        "INSERT INTO portable_store(singleton,document_hash) SELECT 1,randomblob(32)
        WHERE NOT EXISTS(SELECT 1 FROM portable_store)",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    pool
}

#[tokio::test]
async fn upgrade_retires_standalone_requests_followups_and_owner_reviews() {
    for started in [false, true] {
        check_standalone_retirement(started).await;
    }
}

async fn check_standalone_retirement(started: bool) {
    let mut c = workflow::Company::new().await;
    c.create().await;
    let claim = c.claim("Rowan", "NS-1").await;
    let review = c
        .act(
            "Rowan",
            "NS-1",
            "submit",
            json!({
                "expectedAttemptId":claim["executionAttemptId"],
                "result":"Final estimate","evidence":[{"kind":"note","body":"Reconciled"}]
            }),
        )
        .await;
    assert_eq!(review["ticket"]["state"]["status"], "in-review");
    if started {
        c.act(
            "Owner",
            "NS-1",
            "review_start",
            json!({
                "expectedRevisionId":review["revisionId"],
                "expectedRevisionNumber":review["revisionNumber"]
            }),
        )
        .await;
    }
    c.create().await;
    c.claim("Rowan", "NS-2").await;
    c.act(
        "Rowan",
        "NS-2",
        "messages",
        json!({"body":"First estimate"}),
    )
    .await;
    c.act("Owner", "NS-2", "messages", json!({"body":"Include tax"}))
        .await;
    c.create().await;
    let dir = tempfile::tempdir().unwrap();
    let pool = legacy_database(&mut c, &dir).await;
    sqlx::migrate!().run(&pool).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT number FROM retired_root_numbers ORDER BY number")
            .fetch_all(&pool)
            .await
            .unwrap(),
        [1, 2, 3]
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM tickets")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );
    assert!(
        sqlx::query("SELECT 1 FROM ticket_actions WHERE slot IS NOT NULL")
            .fetch_optional(&pool)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(&pool)
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn upgrade_preserves_external_work_until_root_replies() {
    for replied in [false, true] {
        let mut c = workflow::Company::new().await;
        c.create().await;
        c.claim("Rowan", "NS-1").await;
        if replied {
            c.act("Rowan", "NS-1", "messages", json!({"body":"All done."}))
                .await;
        }
        let dir = tempfile::tempdir().unwrap();
        let pool = legacy_database(&mut c, &dir).await;
        sqlx::migrate!().run(&pool).await.unwrap();
        let kept = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM tickets WHERE ticket_key='NS-1')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(kept, !replied);
    }
}

#[tokio::test]
async fn upgrade_keeps_external_progress_on_the_current_root_followup_only() {
    for continued in [true, false] {
        let mut c = workflow::Company::new().await;
        c.create().await;
        let claim = c.claim("Rowan", "NS-1").await;
        let progress = |completed: &str| {
            json!({"expectedAttemptId":claim["executionAttemptId"],
                "completed":completed,"next":"Finish the estimate"})
        };
        c.act("Rowan", "NS-1", "progress", progress("Checked prices"))
            .await;
        c.act(
            "Rowan",
            "NS-1",
            "messages",
            json!({"body":"First estimate"}),
        )
        .await;
        c.act("Owner", "NS-1", "messages", json!({"body":"Include tax"}))
            .await;
        if continued {
            c.act("Rowan", "NS-1", "progress", progress("Checked tax"))
                .await;
        }
        let before = c.get("Owner", "NS-1").await;
        let dir = tempfile::tempdir().unwrap();
        let pool = legacy_database(&mut c, &dir).await;
        sqlx::migrate!().run(&pool).await.unwrap();
        let kept = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM tickets WHERE ticket_key='NS-1')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(kept, continued, "progress after reply: {continued}");
        pool.close().await;
        if continued {
            reopen_upgraded(&mut c, dir).await;
            let after = c.get("Owner", "NS-1").await;
            assert_eq!(after["progress"]["completed"], "Checked tax");
            assert_eq!(after["progress"], before["progress"]);
            assert_eq!(after["ticket"]["state"], before["ticket"]["state"]);
            assert_eq!(after["messages"], before["messages"]);
        }
    }
}

#[tokio::test]
async fn upgrade_keeps_retryable_claims_but_retires_unclaimed_manual_and_restricted_chats() {
    for (status, reason) in [
        ("failed", "no-submission"),
        ("cancelled", "timeout"),
        ("resolved", "owner-decision"),
        ("retry", "owner-decision"),
    ] {
        check_claim_after_upgrade(status, reason).await;
    }
}

async fn check_claim_after_upgrade(status: &str, reason: &str) {
    let mut c = workflow::Company::new().await;
    c.create().await;
    let claim = c.claim("Rowan", "NS-1").await;
    c.create().await;
    c.create().await;
    let dir = tempfile::tempdir().unwrap();
    let pool = legacy_database(&mut c, &dir).await;
    sqlx::migrate!().run_to(15, &pool).await.unwrap();
    // A native attempt can still hold its claim before the owner selects Retry.
    let retry = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,
         status,reason,operation_id,started_at,lease_until,config,generation)
         SELECT ?,h.installation_id,a.actor,t.ticket_key,a.id,a.kind,a.attempt_id,a.slot,
          ?,?,?,unixepoch(),0,json_object('model','fixture','connectionId',?),1
         FROM start_action_state a JOIN tickets t ON t.id=a.ticket_id CROSS JOIN hive_runtime h
         WHERE t.ticket_key='NS-1'",
    )
    .bind(&retry)
    .bind(status)
    .bind(reason)
    .bind(Uuid::new_v4().to_string())
    .bind(Uuid::new_v4().to_string())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO agent_start_modes SELECT root_agent_id,'manual',1 FROM companies")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO manual_starts(action_id,agent_id,mode_revision,occurrence,operation_id)
                 SELECT a.id,a.actor,1,a.start_occurrence,? FROM ticket_actions a
                 JOIN tickets t ON t.id=a.ticket_id WHERE t.ticket_key='NS-2'",
    )
    .bind(Uuid::new_v4().to_string())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO runtime_ticket_blocks(ticket_key) VALUES('NS-3')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::migrate!().run(&pool).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT number FROM retired_root_numbers ORDER BY number")
            .fetch_all(&pool)
            .await
            .unwrap(),
        [2, 3]
    );
    let current = sqlx::query_as::<_, (String, String, String)>(
        "SELECT t.ticket_key,a.attempt_id,a.runtime_attempt_id
         FROM start_action_state a JOIN tickets t ON t.id=a.ticket_id WHERE a.slot=1 AND a.startable=?",
    )
    .bind(status == "retry")
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        current,
        [(
            "NS-1".into(),
            claim["executionAttemptId"].as_str().unwrap().into(),
            retry.clone(),
        )]
    );
    for check in [
        "SELECT 1 FROM manual_starts",
        "SELECT 1 FROM runtime_ticket_blocks",
        "PRAGMA foreign_key_check",
    ] {
        assert!(
            sqlx::query(check)
                .fetch_optional(&pool)
                .await
                .unwrap()
                .is_none()
        );
    }
    assert!(
        sqlx::query(include_str!("../src/recovery/invalid.sql"))
            .fetch_optional(&pool)
            .await
            .unwrap()
            .is_none()
    );
    pool.close().await;
    reopen_upgraded(&mut c, dir).await;
    let history = get(&c.service, "/api/runtime?ticketKey=NS-1").await;
    let attempt = &history["attempts"][0];
    assert_eq!(attempt["id"], retry);
    assert_eq!(attempt["status"], status);
    assert_eq!(attempt["reason"], reason);
    assert_eq!(attempt["canRetry"], status != "retry");
    if status != "retry" {
        c.service
            .post(
                "/api/runtime",
                json!({"operationId":Uuid::new_v4(),"attemptId":retry,"action":"retry","expectedGeneration":1}),
            )
            .await
            .error_for_status()
            .unwrap();
        let retried = get(&c.service, "/api/runtime?ticketKey=NS-1").await;
        assert_eq!(retried["attempts"][0]["status"], "retry");
    }
}

#[tokio::test]
async fn upgrade_only_retires_standalone_root_threads_and_never_reuses_numbers() {
    let mut c = workflow::Company::new().await;
    let delegated = json!({"operationId":Uuid::new_v4(),"body":"Delegated request"});
    c.call("Owner", "", delegated.clone(), 200).await;
    c.handoff("Rowan", "NS-1", "Maya").await;
    c.create().await;
    let claim = c.claim("Rowan", "NS-2").await;
    let mut brief = c.brief(&claim, "Avery");
    brief["blocking"] = json!(true);
    c.act("Rowan", "NS-2", "child", brief).await;
    // A question to the owner can live directly on the original ticket
    // without a second ticket or an active runtime attempt.
    for (key, blocking) in [("NS-3", true), ("NS-4", false)] {
        c.create().await;
        let claim = c.claim("Rowan", key).await;
        c.act(
            "Rowan",
            key,
            "clarify",
            json!({"routeKind":"brief","blocking":blocking,"question":"Which quarter?",
                   "expectedAttemptId":claim["executionAttemptId"]}),
        )
        .await;
    }
    let retired = json!({"operationId":Uuid::new_v4(),"body":"Lost send receipt"});
    c.call("Owner", "", retired.clone(), 200).await;
    let dir = tempfile::tempdir().unwrap();
    let pool = legacy_database(&mut c, &dir).await;
    sqlx::query("INSERT INTO runtime_ticket_blocks(ticket_key) VALUES('NS-1')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::migrate!().run(&pool).await.unwrap();
    let keys =
        sqlx::query_scalar::<_, String>("SELECT ticket_key FROM tickets ORDER BY ticket_key")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(keys, ["NS-1", "NS-2", "NS-3", "NS-4", "SAL-1"]);
    assert_eq!(
        sqlx::query_scalar::<_, String>("SELECT ticket_key FROM runtime_ticket_blocks")
            .fetch_all(&pool)
            .await
            .unwrap(),
        ["NS-1"]
    );
    let open = sqlx::query_as::<_, (String, bool)>(
        "SELECT t.ticket_key, b.id IS NOT NULL FROM clarifications q
         JOIN tickets t ON t.id=q.ticket_id
         LEFT JOIN ticket_blockers b ON b.subject=q.id AND b.resolved_ms IS NULL
         WHERE q.resolution IS NULL AND q.owner_key IS NULL AND q.question='Which quarter?'
         ORDER BY t.ticket_key",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        open,
        [("NS-3".to_owned(), true), ("NS-4".to_owned(), false)]
    );
    assert_eq!(sqlx::query_scalar::<_,i64>("SELECT last_number FROM ticket_counters WHERE board_id=(SELECT board_id FROM companies)").fetch_one(&pool).await.unwrap(),5);
    assert!(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(&pool)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        sqlx::query(include_str!("../src/recovery/invalid.sql"))
            .fetch_optional(&pool)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM root_turns")
            .fetch_one(&pool)
            .await
            .unwrap(),
        0
    );

    // Reopen the upgraded company and answer through the owner API.
    pool.close().await;
    reopen_upgraded(&mut c, dir).await;
    let waiting = c.get("Owner", "NS-3").await;
    let answer = c
        .act(
            "Owner",
            "NS-3",
            "clarification_answer",
            json!({"clarificationId":waiting["clarifications"][0]["id"],"body":"Use Q3."}),
        )
        .await;
    assert_eq!(answer["ticket"]["state"]["status"], "todo");
    // A browser can keep a pending send across the upgrade. Replaying it
    // must neither recreate a retired request nor consume the next number.
    assert_eq!(
        c.call("Owner", "", delegated, 200).await["ticket"]["key"],
        "NS-1"
    );
    assert_eq!(
        c.call("Owner", "", retired, 409).await["code"],
        "operation-id-conflict"
    );
    assert_eq!(c.create().await["ticket"]["key"], "NS-6");
}

async fn reopen_upgraded(c: &mut workflow::Company, dir: tempfile::TempDir) {
    c.service.directory = dir;
    let config = c.service.directory.path().join("config.yaml");
    if !config.exists() {
        std::fs::write(
            &config,
            format!("portal:\n  secret: '{}'\n", test_password()),
        )
        .unwrap();
    }
    c.service
        .restart_configured(&Default::default(), None, Some(&config))
        .await;
    c.service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await
        .error_for_status()
        .unwrap();
}

#[tokio::test]
async fn upgrade_preserves_configured_root_and_the_review_history_of_a_delegated_child() {
    let service = company("responses", |_| reply("Still configured.")).await;
    let org = get(&service, "/api/organization").await;
    let mut c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    let parent = c.create().await;
    let key = parent["ticket"]["key"].as_str().unwrap();
    let claim = c.claim("Rowan", key).await;
    let mut child = c.brief(&claim, "Maya");
    child["blocking"] = json!(true);
    c.act("Rowan", key, "child", child).await;
    c.handoff("Maya", "FIN-1", "Ben").await;
    let estimate = submit(&c, "Ben", "Initial quote").await;
    decide(&c, "Maya", &estimate, Some("Include tax")).await;
    let revised = submit(&c, "Ben", "Tax included").await;
    approve(&c, "Maya", &revised).await;
    let standalone = c.create().await;
    let organization = get(&c.service, "/api/organization").await;
    let providers = get(&c.service, "/api/providers").await;
    let linked = c.get("Owner", key).await;
    let delegated = c.get("Owner", "FIN-1").await;
    assert_eq!(delegated["revisions"].as_array().unwrap().len(), 2);
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.yaml");
    std::fs::copy(c.service.directory.path().join("config.yaml"), &config).unwrap();
    let pool = legacy_database(&mut c, &dir).await;
    // Exercise an installation already upgraded to owner MCP setup.
    sqlx::migrate!().run_to(15, &pool).await.unwrap();
    sqlx::migrate!().run(&pool).await.unwrap();
    for sql in [
        "SELECT * FROM source.portable_providers EXCEPT SELECT * FROM main.portable_providers",
        "SELECT * FROM source.portable_bindings EXCEPT SELECT * FROM main.portable_bindings",
        "SELECT * FROM source.review_decisions EXCEPT SELECT * FROM main.review_decisions",
    ] {
        assert!(
            sqlx::query(sql)
                .fetch_optional(&pool)
                .await
                .unwrap()
                .is_none(),
            "{sql}"
        );
    }
    assert!(
        sqlx::query("SELECT 1 FROM tickets WHERE ticket_key=?")
            .bind(standalone["ticket"]["key"].as_str().unwrap())
            .fetch_optional(&pool)
            .await
            .unwrap()
            .is_none()
    );
    pool.close().await;
    reopen_upgraded(&mut c, dir).await;
    assert_eq!(
        get(&c.service, "/api/organization").await["snapshot"],
        organization["snapshot"]
    );
    let current = get(&c.service, "/api/providers").await;
    for field in ["configured", "bindings"] {
        assert_eq!(current[field], providers[field]);
    }
    for (ticket, before) in [(key, linked), ("FIN-1", delegated)] {
        let after = c.get("Owner", ticket).await;
        for field in [
            "ticket",
            "messages",
            "activities",
            "revisions",
            "children",
            "blockers",
        ] {
            assert_eq!(after[field], before[field], "{ticket} {field}");
        }
    }
    write(
        &c.service,
        json!({"kind":"message","body":"Are you there?","zone":"UTC"}),
    )
    .await;
    wait(&c.service, |s| {
        s["messages"][1]["body"] == "Still configured."
    })
    .await;
}

// Hold the provider response across the owner's command. A read of the
// next chat reply proves Root processed that response before the assertion.
async fn held_dispatch(
    once: bool,
) -> (
    workflow::Company,
    Value,
    tokio::sync::watch::Sender<Option<Value>>,
) {
    use axum::response::IntoResponse;
    use std::sync::Arc;
    let started = Arc::new(tokio::sync::Notify::new());
    let (release, gate) = tokio::sync::watch::channel(None::<Value>);
    let entered = started.clone();
    let service = company_with_key("responses", &Uuid::new_v4().to_string(), move |body| {
        if body["instructions"].as_str().unwrap().contains("event Dispatch") {
            let mut gate = gate.clone();
            entered.notify_one();
            return axum::body::Body::from_stream(futures_util::stream::once(async move {
                let response = gate.wait_for(Option::is_some).await.unwrap();
                Ok::<_, std::convert::Infallible>(response.as_ref().unwrap().to_string())
            })).into_response();
        }
        let last = body["input"].as_array().unwrap().last().unwrap();
        if last["content"] == "Are you there?" {
            return Json(reply("Yes.")).into_response();
        }
        if last["type"] == "function_call_output" {
            return Json(reply("Scheduled.")).into_response();
        }
        Json(use_tool("schedule_create", json!({"title":"Invoice check","instructions":"Check invoices.",
            "team":"Finance","repeat":if once {"Once"} else {"Daily"},"date":"2099-01-01","time":"09:00"
        }))).into_response()
    }).await;
    let org = get(&service, "/api/organization").await;
    let company = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    let service = &company.service;
    write(service, json!({"kind":"preference","automatic":true})).await;
    write(
        service,
        json!({"kind":"message","body":"Schedule the Finance check.","zone":"UTC"}),
    )
    .await;
    let ready = wait(service, |s| s["messages"][1]["body"] == "Scheduled.").await;
    let db = database(service).await;
    sqlx::query(
        "UPDATE root_schedules SET due=unixepoch(),
        details=json_set(details,'$.date',date('now'),'$.time',strftime('%H:%M','now'))",
    )
    .execute(&db)
    .await
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(8), started.notified())
        .await
        .unwrap();
    (company, ready["schedules"][0].clone(), release)
}

async fn finish_skipped_dispatch(
    service: &Service,
    gate: &tokio::sync::watch::Sender<Option<Value>>,
    reason: &str,
) {
    gate.send(Some(use_tool("ticket_assign", json!({"team":"Finance"}))))
        .unwrap();
    write(
        service,
        json!({"kind":"message","body":"Are you there?","zone":"UTC"}),
    )
    .await;
    let state = wait(service, |s| s["messages"][3]["body"] == "Yes.").await;
    assert_eq!(state["tickets"], json!([]));
    assert_eq!(state["runs"][0]["outcome"], "skipped");
    assert_eq!(state["runs"][0]["reason"], reason);
    assert!(state["runs"][0]["ticketKey"].is_null());
}

#[tokio::test]
async fn editing_an_unissued_run_rejects_late_assignment_but_keeps_issued_tickets() {
    let (company, original, gate) = held_dispatch(false).await;
    let service = &company.service;
    let mut changed = original["details"].clone();
    changed["team"] = json!("Sales");
    changed["managerId"] = json!(company.ids["Avery"]);
    changed["delivery"] = json!("Approval request");
    let mut edit = json!({"kind":"schedule","action":"edit","id":original["id"],"version":99,"details":changed});
    assert_eq!(post_command(service, edit.clone()).await.status(), 409);
    edit["version"] = original["version"].clone();
    let mut invalid = edit.clone();
    invalid["details"]["time"] = json!("99:00");
    assert_eq!(post_command(service, invalid).await.status(), 409);
    assert_eq!(
        get(service, "/api/root").await["runs"][0]["outcome"],
        "queued"
    );
    let saved = write(service, edit.clone()).await;
    assert_eq!(saved["runs"][0]["outcome"], "skipped");
    assert_eq!(saved["schedules"][0]["state"], "active");
    assert_eq!(
        saved["schedules"][0]["details"]["delivery"],
        "Approval request"
    );
    finish_skipped_dispatch(service, &gate, "Schedule edited").await;

    // The next occurrence uses the new manager even if the provider
    // suggests Finance. A subsequent edit cannot recall its ticket.
    let db = database(service).await;
    due(&db).await;
    let issued = wait(service, |s| s["runs"][0]["ticketKey"] == "SAL-1").await;
    edit["version"] = issued["schedules"][0]["version"].clone();
    edit["details"] = original["details"].clone();
    let after = write(service, edit).await;
    assert_eq!(after["runs"], issued["runs"]);
    assert_eq!(after["tickets"].as_array().unwrap().len(), 1);
    let delivery: String = sqlx::query_scalar("SELECT delivery FROM root_commissions")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(delivery, "Approval request");
}

#[tokio::test]
async fn a_one_time_task_can_be_paused_until_its_ticket_exists() {
    let (company, original, gate) = held_dispatch(true).await;
    let service = &company.service;
    let queued = get(service, "/api/root").await;
    assert_eq!(queued["runs"][0]["outcome"], "queued");
    assert_eq!(queued["schedules"][0]["state"], "queued");
    assert_eq!(queued["schedules"][0]["version"], original["version"]);
    assert!(queued["schedules"][0]["due"].is_null());
    let mut action = json!({"kind":"schedule","action":"pause","id":original["id"],"version":original["version"]});
    let paused = write(service, action.clone()).await;
    assert_eq!(paused["schedules"][0]["state"], "paused");
    assert!(paused["schedules"][0]["due"].is_null());
    finish_skipped_dispatch(service, &gate, "Schedule paused").await;
    action["action"] = json!("resume");
    action["version"] = paused["schedules"][0]["version"].clone();
    let expired = post_command(service, action).await;
    assert_eq!(expired.status(), 409);
    assert_eq!(
        expired.json::<Value>().await.unwrap()["code"],
        "past-occurrence"
    );
}

#[tokio::test]
async fn editing_a_queued_one_time_task_keeps_its_replacement_active() {
    let (company, original, gate) = held_dispatch(true).await;
    let service = &company.service;
    let edit = json!({"kind":"schedule","action":"edit","id":original["id"],
        "version":original["version"],"details":original["details"]});
    write(service, edit).await;
    finish_skipped_dispatch(service, &gate, "Schedule edited").await;
    let after = get(service, "/api/root").await;
    assert_eq!(after["schedules"][0]["state"], "active");
    assert_eq!(after["schedules"][0]["due"], original["due"]);
}

#[tokio::test]
async fn failed_or_interrupted_one_time_dispatches_finish_without_replay() {
    for restart in [false, true] {
        let (mut company, _, gate) = held_dispatch(true).await;
        let service = &mut company.service;
        let expected = if restart {
            service.stop();
            let config = service.directory.path().join("config.yaml");
            service
                .restart_configured(&Default::default(), None, Some(&config))
                .await;
            "skipped"
        } else {
            gate.send(Some(reply("I could not choose a manager.")))
                .unwrap();
            "failed"
        };
        let after = wait(service, |s| s["runs"][0]["outcome"] == expected).await;
        assert_eq!(after["schedules"][0]["state"], "finished");
        assert_eq!(after["schedules"][0]["version"], 2);
        assert!(after["schedules"][0]["due"].is_null());
        assert_eq!(after["tickets"], json!([]));
    }
}

#[tokio::test]
async fn a_tick_finishes_one_time_work_and_advances_recurring_work_by_one_interval() {
    let service=company("responses",|body| {
        if body["instructions"].as_str().unwrap().contains("event Dispatch") {
            return use_tool("ticket_assign", json!({"team":"Finance"}));
        }
        let input=body["input"].to_string();
        if input.contains("function_call_output") {return reply("Scheduled.");}
        if input.contains("once") {
            return use_tool("schedule_create",json!({"title":"Annual","instructions":"Annual report","repeat":"Once","date":"2099-01-05","time":"09:00"}));
        }
        use_tool("schedule_create",json!({"title":"Hourly","instructions":"Hourly report","repeat":"Every few hours","interval":1}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    for (i, text) in [
        "Report every hour.",
        "Also report once on January 5, 2099 at 9 AM.",
    ]
    .into_iter()
    .enumerate()
    {
        write(
            &c.service,
            json!({"kind":"message","body":text,"zone":"UTC"}),
        )
        .await;
        wait(&c.service, |s| {
            s["messages"][2 * i + 1]["body"] == "Scheduled."
        })
        .await;
    }
    // Move both schedules to the current occurrence. The server owns
    // every subsequent clock change and both dispatches.
    let db = database(&c.service).await;
    sqlx::query(
        "UPDATE root_schedules SET due=unixepoch(), details=CASE details->>'$.repeat'
         WHEN 'Once' THEN json_set(details,'$.date',date('now'),'$.time',strftime('%H:%M','now'))
         ELSE json_set(details,'$.anchor',strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 hour')) END",
    )
    .execute(&db)
    .await
    .unwrap();
    let state = wait(&c.service, |s| s["tickets"].as_array().unwrap().len() == 2).await;
    let once = &state["schedules"][0];
    assert_eq!(once["state"], "finished");
    assert!(once["due"].is_null());
    assert_eq!(once["version"], 2);
    let recurring = &state["schedules"][1];
    assert_eq!(recurring["state"], "active");
    assert_eq!(recurring["version"], 1);
    assert_eq!(
        recurring["due"],
        state["runs"][0]["due"].as_i64().unwrap() + 3600
    );
    assert_eq!(state["runs"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn a_previously_recorded_occurrence_never_blocks_other_schedules_or_startup() {
    let service=company("responses",|body|{
        if body["instructions"].as_str().unwrap().contains("event Dispatch"){
            return use_tool("ticket_assign",json!({"team":"Finance"}));
        }
        if body["input"].to_string().contains("function_call_output") {return reply("Scheduled.");}
        use_tool("schedule_create",json!({"title":"Report","instructions":"Check sales","repeat":"Every few hours","interval":3}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let mut c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    for n in 1..=2 {
        write(
            &c.service,
            json!({"kind":"message","body":"Report sales every three hours.","zone":"UTC"}),
        )
        .await;
        wait(&c.service, |s| {
            s["messages"][n * 2 - 1]["body"] == "Scheduled."
        })
        .await;
    }
    let db = database(&c.service).await;
    let config = c.service.directory.path().join("config.yaml");
    for startup in [false, true] {
        if startup {
            c.service.stop();
        }
        // A clock correction and resume can put an old due time back on
        // the schedule. Only one of the two tasks has already run then.
        let mut tx = db.begin_with("BEGIN IMMEDIATE").await.unwrap();
        sqlx::query("UPDATE root_schedules SET due=unixepoch()-?")
            .bind(if startup { 3600 } else { 0 })
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("INSERT INTO root_runs(schedule,due,outcome,reason)
            SELECT id,due,'skipped','Previously recorded' FROM root_schedules ORDER BY turn LIMIT 1")
            .execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
        if startup {
            c.service
                .restart_configured(&Default::default(), None, Some(&config))
                .await;
        }
        let count = if startup { 4 } else { 2 };
        let result = wait(&c.service, |s| {
            s["runs"].as_array().unwrap().len() == count && s["tickets"][0]["key"] == "FIN-1"
        })
        .await;
        assert_eq!(result["tickets"].as_array().unwrap().len(), 1);
        assert_eq!(
            result["runs"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|r| r["reason"] == "Previously recorded")
                .count(),
            count / 2
        );
        let dispatches: i64 =
            sqlx::query_scalar("SELECT count(*) FROM root_turns WHERE kind='dispatch'")
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(dispatches, 1);
        let advanced: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM root_schedules WHERE state='active' AND due>unixepoch()",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(advanced, 2, "startup={startup}");
    }
}

#[tokio::test]
async fn automatic_messages_provider_skips_downtime_and_records_quiet_results_without_chat_replay()
{
    let mut service=company("messages",|body|{
        assert!(body["messages"].is_array());
        let system=body["system"].as_str().unwrap();
        let (tool,args)=if system.contains("event Review"){
            let input=body["messages"].to_string();
            let reason=if input.contains("tool_result") {
                assert!(input.contains("invalid-input"));
                "Ledger is unchanged."
            }else{ " " };
            ("review_result",json!({"decision":"dismiss","condition":"Close quietly if unchanged","reason":reason}))
        }else if system.contains("event Dispatch"){
            ("ticket_assign",json!({"title":"Ledger","team":"Finance","instructions":"Compare the ledger."}))
        }else if body["messages"].to_string().contains("tool_result"){
            return json!({"type":"message","role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"Scheduled."}]})
        }else{
            ("schedule_create",json!({"title":"Ledger","instructions":"Compare the ledger. Close quietly if unchanged","quietWhen":"Close quietly if unchanged","repeat":"Every few minutes","interval":30}))
        };
        json!({"type":"message","role":"assistant","stop_reason":"tool_use","content":[{"type":"tool_use","id":"step","name":tool,"input":args}]})
    }).await;
    let config = service.directory.path().join("config.yaml");
    write(&service, json!({"kind":"preference","automatic":true})).await;
    write(&service,json!({"kind":"message","body":"Compare our ledger every 30 minutes. Close quietly if unchanged","zone":"UTC"})).await;
    wait(&service, |s| {
        s["messages"][1]["body"] == "Scheduled." && s["schedules"][0]["state"] == "active"
    })
    .await;
    service.stop();
    let db = database(&service).await;
    // Simulate a crash between recording an occurrence and creating its ticket.
    sqlx::query("INSERT INTO root_turns(kind,body,zone,created) VALUES('dispatch','{}','UTC',unixepoch()-7200)")
        .execute(&db).await.unwrap();
    sqlx::query(
        "INSERT INTO root_runs(schedule,due,turn,outcome)
        SELECT id,unixepoch()-7200,(SELECT max(id) FROM root_turns),'queued' FROM root_schedules",
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::query("UPDATE root_schedules SET due=unixepoch()-3600")
        .execute(&db)
        .await
        .unwrap();
    service
        .restart_configured(&Default::default(), None, Some(&config))
        .await;
    let skipped = get(&service, "/api/root").await;
    assert_eq!(skipped["runs"][0]["outcome"], "skipped");
    assert_eq!(skipped["runs"][1]["outcome"], "skipped");
    assert_eq!(skipped["tickets"], json!([]));
    assert_eq!(skipped["automatic"], true);
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    due(&db).await;
    wait(&c.service, |s| s["tickets"][0]["key"] == "FIN-1").await;
    submit(&c, "Maya", "No change").await;
    let done = wait(&c.service, |s| s["runs"][0]["outcome"] == "dismissed").await;
    assert_eq!(done["runs"][0]["reason"], "Ledger is unchanged.");
    assert_eq!(done["messages"], skipped["messages"]);
    assert_eq!(done["tickets"][0]["status"], "done");
    assert_eq!(
        reqwest::Client::new()
            .get(c.service.url("/api/root"))
            .bearer_auth(&c.tokens["Rowan"])
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
}

#[tokio::test]
async fn chat_sees_public_question_status_without_private_review_material() {
    let service = company("responses", |body| {
        let input = body["input"].as_array().unwrap();
        if let Some(output) = input.last().and_then(|item| item["output"].as_str()) {
            let detail: Value = serde_json::from_str(output).unwrap();
            if output.contains("PRIVATE_") || detail.get("commission").is_some() {
                return reply("Private material reached the provider.");
            }
            return reply(
                detail["publicReview"]["reviewStatus"]
                    .as_str()
                    .unwrap_or("No review"),
            );
        }
        use_tool("ticket_read", json!({"ticketKey":"SAL-1"}))
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    let origin = c.assign("Ada").await;
    let a = c.claim("Ada", &origin).await;
    c.act(
        "Ada",
        &origin,
        "question",
        json!({"targetAgentId":c.ids["Avery"],"blocking":true,
        "questionPrompt":"Policy?","expectedAttemptId":a["executionAttemptId"]}),
    )
    .await;
    let manager = c.claim("Avery", "SAL-1").await;
    let rev = c
        .act(
            "Avery",
            "SAL-1",
            "submit",
            json!({"expectedAttemptId":manager["executionAttemptId"],
        "result":"PRIVATE_DRAFT","evidence":[{"kind":"note","body":"PRIVATE_EVIDENCE"}]}),
        )
        .await;
    let mut request = json!({"expectedRevisionId":rev["revisionId"],"expectedRevisionNumber":1});
    let review = c
        .act("Rowan", "SAL-1", "review_start", request.clone())
        .await;
    request["expectedReviewAttemptId"] = review["executionAttemptId"].clone();
    request["decision"] = json!("request-changes");
    request["feedback"] = json!("PRIVATE_FEEDBACK");
    c.act("Rowan", "SAL-1", "review_decide", request).await;
    let reviewer = c.get("Rowan", "SAL-1").await.to_string();
    for marker in ["PRIVATE_DRAFT", "PRIVATE_EVIDENCE", "PRIVATE_FEEDBACK"] {
        assert!(reviewer.contains(marker));
    }
    assert!(
        !c.get("Owner", "SAL-1")
            .await
            .to_string()
            .contains("PRIVATE_")
    );
    write(
        &c.service,
        json!({"kind":"message","body":"How is SAL-1 going?","zone":"UTC"}),
    )
    .await;
    let chat = wait(&c.service, |s| s["messages"][1]["role"] == "assistant").await;
    assert_eq!(chat["messages"][1]["body"], "changes-requested");
}

#[tokio::test]
async fn follow_up_uses_the_persisted_ticket_receipt_even_without_a_key_in_the_reply() {
    let service = company("responses", |body| {
        let input = body["input"].to_string();
        if input.contains("How far along") {
            if !input.contains("FIN-1") {
                return reply("No ticket reference");
            }
            if input.contains("function_call_output") {
                assert!(input.contains("Check the ledger"));
                return reply("Finance has the ledger.");
            }
            return use_tool("ticket_read", json!({"ticketKey":"FIN-1"}));
        }
        if input.contains("function_call_output") {
            return reply("I assigned it.");
        }
        use_tool("ticket_assign", json!({"team":"Finance","title":"Ledger","instructions":"Check the ledger","delivery":"Approval request"}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"message","zone":"UTC","body":"Ask Finance to check our ledger. I must approve it."})).await;
    wait(&c.service, |s| s["messages"][1]["body"] == "I assigned it.").await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"How far along is it?"}),
    )
    .await;
    let chat = wait(&c.service, |s| s["messages"][3]["role"] == "assistant").await;
    assert_eq!(chat["messages"][3]["body"], "Finance has the ledger.");
    assert_eq!(chat["tickets"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn timing_on_an_immediate_assignment_requires_clarification_before_any_work() {
    let service = company("responses", |body| {
        let input = body["input"].to_string();
        let mut args = json!({"team":"Finance","title":"Traffic","instructions":"Check traffic"});
        if !input.contains("function_call_output") {
            args["repeat"] = json!("Weekly");
            args["weekday"] = json!("Monday");
            args["time"] = json!("09:00");
        } else if !input.contains("invalid-timing") {
            return reply("Assigned.");
        }
        // Never let a second call discard the rejected timing.
        use_tool("ticket_assign", args)
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    for (i, automatic) in [false, true].into_iter().enumerate() {
        write(
            &c.service,
            json!({"kind":"preference","automatic":automatic}),
        )
        .await;
        write(&c.service,json!({"kind":"message","body":"Finance should check traffic every Monday at nine.","zone":"UTC"})).await;
        let result = wait(&c.service, |s| {
            s["messages"][2 * i + 1]["role"] == "assistant"
        })
        .await;
        assert_eq!(result["tickets"], json!([]));
        assert_eq!(result["schedules"], json!([]));
        assert!(
            result["messages"][2 * i + 1]["body"]
                .as_str()
                .unwrap()
                .contains('?')
        );
    }
}

#[tokio::test]
async fn parallel_assignments_cannot_discard_the_weekly_timing() {
    let now = json!({"team":"Finance","title":"Traffic","instructions":"Check traffic"});
    let mut weekly = now.clone();
    weekly["repeat"] = json!("Weekly");
    weekly["weekday"] = json!("Monday");
    weekly["time"] = json!("09:00");
    check_parallel_proposals("ticket_assign", now, weekly).await;
}

#[tokio::test]
async fn parallel_schedules_cannot_discard_a_future_start() {
    let now = json!({"team":"Finance","title":"Traffic","instructions":"Check traffic",
        "repeat":"Every few hours","interval":2});
    let mut later = now.clone();
    later["date"] = json!("2099-01-01");
    later["time"] = json!("09:00");
    check_parallel_proposals("schedule_create", now, later).await;
}

#[tokio::test]
async fn parallel_schedules_must_agree_even_when_both_times_are_valid() {
    let morning = json!({"team":"Finance","title":"Traffic","instructions":"Check traffic",
        "repeat":"Daily","time":"09:00"});
    let mut noon = morning.clone();
    noon["time"] = json!("12:00");
    check_parallel_proposals("schedule_create", morning, noon).await;
}

async fn check_parallel_proposals(tool: &'static str, first: Value, second: Value) {
    let service = company("responses", move |body| {
        let last = body["input"].as_array().unwrap().last().unwrap();
        if last["type"] == "function_call_output" {
            return reply("Saved.");
        }
        match last["content"].as_str().unwrap() {
            "Use the first option." => parallel_calls(tool, first.clone(), first.clone()),
            "Use the later time." => parallel_calls(tool, second.clone(), first.clone()),
            _ => parallel_calls(tool, first.clone(), second.clone()),
        }
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    let mut index = 1;
    for automatic in [true, false] {
        write(
            &c.service,
            json!({"kind":"preference","automatic":automatic}),
        )
        .await;
        for body in ["Ask Finance to check traffic later.", "Use the later time."] {
            write(
                &c.service,
                json!({"kind":"message","body":body,"zone":"UTC"}),
            )
            .await;
            let chat = wait(&c.service, |s| s["messages"][index]["role"] == "assistant").await;
            assert_eq!(chat["tickets"], json!([]), "{body} automatic={automatic}");
            assert_eq!(chat["schedules"], json!([]), "{body} automatic={automatic}");
            assert!(
                chat["messages"][index]["body"]
                    .as_str()
                    .unwrap()
                    .contains('?')
            );
            index += 2;
        }
    }
    // Matching calls in the next turn still share one receipt.
    write(
        &c.service,
        json!({"kind":"message","body":"Use the first option.","zone":"UTC"}),
    )
    .await;
    let chat = wait(&c.service, |s| s["messages"][index]["role"] == "assistant").await;
    assert_eq!(chat["messages"][index]["body"], "Saved.");
    if tool == "ticket_assign" {
        assert_eq!(chat["tickets"].as_array().unwrap().len(), 1);
        assert_eq!(chat["schedules"], json!([]));
    } else {
        assert_eq!(chat["tickets"], json!([]));
        assert_eq!(chat["schedules"].as_array().unwrap().len(), 1);
        assert_eq!(chat["schedules"][0]["state"], "pending");
    }
}

#[tokio::test]
async fn conflicting_dispatches_cannot_pick_the_first_team() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let runs = Arc::new(AtomicUsize::new(0));
    let service = company("responses", move |body| {
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Dispatch")
        {
            let finance = json!({"team":"Finance"});
            let sales = json!({"team":"Sales"});
            return match runs.fetch_add(1, Ordering::SeqCst) {
                0 => parallel_calls("ticket_assign", finance, sales),
                1 => parallel_calls("ticket_assign", sales, finance),
                _ => parallel_calls("ticket_assign", finance.clone(), finance),
            };
        }
        if body["input"].to_string().contains("function_call_output") {
            return reply("Scheduled.");
        }
        use_tool(
            "schedule_create",
            json!({"title":"Report","instructions":"Check the ledger.",
            "repeat":"Every few hours","interval":2}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check the ledger every two hours."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Scheduled.").await;
    let db = database(&c.service).await;
    for i in 1..=3 {
        due(&db).await;
        let state = wait(&c.service, |s| {
            s["runs"].as_array().unwrap().len() == i && s["runs"][0]["outcome"] != "queued"
        })
        .await;
        if i < 3 {
            assert_eq!(state["tickets"], json!([]));
            assert_eq!(state["runs"][0]["outcome"], "failed");
            assert_eq!(state["runs"][0]["reason"], "invalid-provider-response");
        } else {
            assert_eq!(state["tickets"].as_array().unwrap().len(), 1);
            assert_eq!(state["runs"][0]["ticketKey"], "FIN-1");
        }
    }
}

#[tokio::test]
async fn conflicting_clarification_answers_keep_the_request_open() {
    let question = std::sync::Arc::new(std::sync::OnceLock::new());
    let service = company("responses", move |body| {
        if body["instructions"].as_str().unwrap().contains("event Clarification") {
            let context: Value = serde_json::from_str(body["input"][0]["content"].as_str().unwrap()).unwrap();
            question.set(context["clarificationId"].as_str().unwrap().to_owned()).unwrap();
            let answer = |quarter: &str| json!({"clarificationId":context["clarificationId"],"answer":quarter});
            return parallel_calls("clarification_answer",answer("Q2"),answer("Q3"));
        }
        if body["input"].to_string().contains("function_call_output") {
            return reply("Assigned.");
        }
        if let Some(id) = question.get() {
            return parallel_calls("clarification_answer",
                json!({"clarificationId":id,"answer":"Q2"}),
                json!({"clarificationId":format!(" {id} "),"answer":"Q3"}));
        }
        use_tool("ticket_assign",json!({"team":"Finance","title":"Ledger","instructions":"Check the ledger."}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check the ledger."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    let claim = c.claim("Maya", "FIN-1").await;
    c.act("Maya","FIN-1","clarify",json!({"question":"Which quarter?","routeKind":"brief","blocking":true,"expectedAttemptId":claim["executionAttemptId"]})).await;
    let held = wait(&c.service, |s| {
        s["tickets"][0]["status"] != "waiting" || s["messages"][2]["role"] == "error"
    })
    .await;
    assert_eq!(held["tickets"][0]["status"], "waiting");
    assert_eq!(held["messages"][2]["body"], "invalid-provider-response");
    assert_eq!(held["messages"][2]["retryFor"]["kind"], "clarification");
    // The tool trims IDs. Whitespace cannot make two answers independent.
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Use the most recent quarter."}),
    )
    .await;
    let chat = wait(&c.service, |s| {
        s["messages"].as_array().unwrap().last().unwrap()["role"] == "assistant"
    })
    .await;
    assert_eq!(chat["tickets"][0]["status"], "waiting");
    assert!(chat["messages"][4]["body"].as_str().unwrap().ends_with('?'));
}

#[tokio::test]
async fn conflicting_reviews_cannot_dismiss_or_return_the_ticket_by_call_order() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let attempts = Arc::new(AtomicUsize::new(0));
    let service = company("responses", move |body| {
        let condition = "Close quietly if unchanged.";
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Review")
        {
            let dismiss = json!({"decision":"dismiss","reason":"No change.","condition":condition});
            let changes = json!({"decision":"changes","reason":"Recheck the balance."});
            return match attempts.fetch_add(1, Ordering::SeqCst) {
                0 => parallel_calls("review_result", dismiss, changes),
                1 => parallel_calls("review_result", changes, dismiss),
                _ => parallel_calls("review_result", dismiss.clone(), dismiss),
            };
        }
        if body["input"].to_string().contains("function_call_output") {
            return reply("Assigned.");
        }
        use_tool(
            "ticket_assign",
            json!({"team":"Finance","title":"Report",
            "instructions":"Check the ledger. Close quietly if unchanged.","quietWhen":condition}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service,json!({"kind":"message","zone":"UTC","body":"Check the ledger. Close quietly if unchanged."})).await;
    let assigned = wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    let rev = submit(&c, "Maya", "Unchanged.").await;
    let mut previous = Value::Null;
    for _ in 0..2 {
        let held = wait(&c.service, |s| {
            s["tickets"][0]["status"] != "in-review"
                || (s["messages"][2]["role"] == "error"
                    && s["messages"][2]["failureId"] != previous)
        })
        .await;
        assert_eq!(held["tickets"][0]["status"], "in-review");
        assert_eq!(held["tickets"][0]["revision"], rev["revisionId"]);
        assert!(held["tickets"][0]["outcome"].is_null());
        assert_eq!(held["messages"][2]["body"], "invalid-provider-response");
        previous = held["messages"][2]["failureId"].clone();
        write(&c.service, retry(&held["messages"][2])).await;
    }
    let done = wait(&c.service, |s| s["tickets"][0]["status"] == "done").await;
    assert_eq!(done["tickets"][0]["outcome"], "dismissed");
    assert_eq!(done["tickets"][0]["reason"], "No change.");
    assert_eq!(done["messages"], assigned["messages"]);
}

#[tokio::test]
async fn an_unconfirmed_proposal_cannot_also_issue_a_ticket_or_confirm_itself() {
    let service = company("responses", |body| {
        let input = body["input"].to_string();
        if input.contains("function_call_output") {
            return reply(if input.contains("conflicting-action") {
                "Awaiting your confirmation."
            } else {
                "Both actions attempted."
            });
        }
        let create = use_tool(
            "schedule_create",
            json!({"title":"Ledger","instructions":"Audit","repeat":"Daily","time":"09:00"}),
        );
        let assign = use_tool(
            "ticket_assign",
            json!({"team":"Finance","title":"Ledger","instructions":"Audit"}),
        );
        // The provider can return parallel tool calls in either order.
        json!({"status":"completed","output":[assign["output"][0],create["output"][0]]})
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Audit our ledger daily at nine."}),
    )
    .await;
    let chat = wait(&c.service, |s| s["messages"][1]["role"] == "assistant").await;
    assert_eq!(chat["schedules"][0]["state"], "pending");
    assert_eq!(chat["tickets"], json!([]));
    assert_eq!(chat["messages"][1]["body"], "Awaiting your confirmation.");
}

#[tokio::test]
async fn a_question_to_root_returns_to_the_same_chat_and_releases_the_team_ticket() {
    let service = company("responses", |body| {
        let input = &body["input"];
        let text = input.to_string();
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Clarification")
        {
            assert!(text.contains("Which quarter"));
            check_warning(&body);
            assert_eq!(body["tools"].as_array().unwrap().len(), 1);
            return reply("Finance needs a quarter. Which one?");
        }
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Review")
        {
            assert!(text.contains("Which quarter?") && text.contains("Use Q3"));
            check_warning(&body);
            return use_tool(
                "review_result",
                json!({"decision":"deliver","reason":"Quarterly totals checked."}),
            );
        }
        if text.contains("Use Q3") {
            if text.contains("function_call_output") {
                assert!(text.contains("answered"));
                return reply("I told Finance to use Q3.");
            }
            let message = input[2]["content"].as_str().unwrap();
            let receipt: Value = serde_json::from_str(
                message
                    .split_once("[Hive receipt ")
                    .unwrap()
                    .1
                    .trim_end_matches(']'),
            )
            .unwrap();
            return use_tool(
                "clarification_answer",
                json!({
                    "clarificationId":receipt["clarificationId"],"answer":"Use Q3"
                }),
            );
        }
        if !text.contains("function_call_output") {
            return use_tool("team_list", json!({}));
        }
        assert!(text.contains("Maya"));
        if text.contains("FIN-1") {
            return reply("I asked Finance.");
        }
        use_tool(
            "ticket_assign",
            json!({"team":"Finance","title":"Revenue","instructions":"Check the ledger"}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","body":"Please check revenue.","zone":"UTC"}),
    )
    .await;
    wait(&c.service, |s| {
        s["messages"][1]["body"] == "I asked Finance."
    })
    .await;
    let claim = c.claim("Maya", "FIN-1").await;
    earlier_unconfirmed_call(&c.service).await;
    c.act(
        "Maya",
        "FIN-1",
        "clarify",
        json!({
            "question":"Which quarter?","routeKind":"brief","blocking":true,
            "expectedAttemptId":claim["executionAttemptId"]
        }),
    )
    .await;
    let question = wait(&c.service, |s| {
        s["messages"][2]["body"] == "Finance needs a quarter. Which one?"
    })
    .await;
    assert_eq!(question["tickets"][0]["status"], "waiting");
    let ticket = c.get("Owner", "FIN-1").await;
    let ready = &ticket["readiness"];
    assert_eq!(ready["actionKind"], "clarification");
    assert_eq!(ready["status"], "waiting-for-answer");
    assert!(ready["requiredRunner"].is_null());
    assert_eq!(ready["nextAction"], "none");
    write(
        &c.service,
        json!({"kind":"message","body":"Use Q3","zone":"UTC"}),
    )
    .await;
    let answered = wait(&c.service, |s| {
        s["messages"][4]["body"] == "I told Finance to use Q3."
    })
    .await;
    assert_eq!(answered["tickets"][0]["status"], "todo");
    submit(&c, "Maya", "Revenue: 42").await;
    wait(&c.service, |s| s["tickets"][0]["outcome"] == "summary").await;
    assert_eq!(
        get(&c.service, "/api/tickets").await["tickets"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn provider_interruption_after_saving_a_proposal_keeps_a_single_usable_receipt() {
    let service = company("responses", |body| {
        if body["input"].to_string().contains("function_call_output") {
            return json!({"status":"incomplete","output":[]});
        }
        use_tool(
            "schedule_create",
            json!({"title":"Taxes","instructions":"Review taxes","repeat":"Daily","time":"08:00"}),
        )
    })
    .await;
    write(
        &service,
        json!({"kind":"message","body":"Check taxes daily at 8 AM","zone":"UTC"}),
    )
    .await;
    let result = wait(&service, |s| s["messages"][1]["role"] != "pending").await;
    assert_eq!(result["schedules"][0]["state"], "pending");
    assert_eq!(result["messages"][1]["role"], "assistant");
    assert!(
        result["messages"][1]["body"]
            .as_str()
            .unwrap()
            .contains("confirm")
    );
    let id = &result["schedules"][0]["id"];
    let a = json!({"kind":"schedule","action":"confirm","id":id,"version":1,"operationId":Uuid::new_v4()});
    let b = json!({"operationId":Uuid::new_v4(),"kind":"schedule","action":"cancel","id":id,"version":1});
    let (a, b) = tokio::join!(post_command(&service, a), post_command(&service, b));
    let statuses = [a.status().as_u16(), b.status().as_u16()];
    assert!(
        statuses.contains(&200) && statuses.contains(&409),
        "{statuses:?}"
    );
    assert_eq!(get(&service, "/api/root").await["tickets"], json!([]));
}

#[tokio::test]
async fn search_recalls_older_owner_turns_without_sending_the_whole_company_history() {
    let service = company("responses", |body| {
        let input = body["input"].to_string();
        if !input.contains("function_call_output") {
            assert!(!input.contains("Juniper"));
            return use_tool("conversation_search", json!({"query":"project name"}));
        }
        assert!(input.contains("Juniper"));
        reply("The project was Juniper.")
    })
    .await;
    let db = database(&service).await;
    sqlx::query("WITH RECURSIVE turns(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM turns WHERE n<35)
        INSERT INTO root_turns(kind,body,zone,created,reply,finished)
        SELECT 'chat',CASE WHEN n=1 THEN 'Project name Juniper' ELSE 'Hello' END,'UTC',unixepoch(),'Saved',1 FROM turns")
        .execute(&db).await.unwrap();
    write(
        &service,
        json!({"kind":"message","body":"What did we call it?","zone":"UTC"}),
    )
    .await;
    let saved = wait(&service, |s| {
        s["messages"][71]["body"] == "The project was Juniper."
    })
    .await;
    assert_eq!(saved["messages"][0]["body"], "Project name Juniper");
    assert_eq!(saved["tickets"], json!([]));
}

fn saved_company(service: &Service) -> tempfile::TempDir {
    let bin = env!("CARGO_BIN_EXE_hive");
    let backup = tempfile::tempdir().unwrap();
    let snapshot = backup.path().join("snapshot");
    let receipt = std::process::Command::new(bin)
        .args(["backup", "--data-dir"])
        .arg(service.directory.path())
        .arg("--output")
        .arg(&snapshot)
        .output()
        .unwrap();
    assert!(receipt.status.success(), "online backup failed");
    let proof: Value = serde_json::from_slice(&receipt.stdout).unwrap();
    let restored = tempfile::tempdir().unwrap();
    let status = std::process::Command::new(bin)
        .args(["restore", "--data-dir"])
        .arg(restored.path())
        .arg("--input")
        .arg(&snapshot)
        .arg("--manifest-sha256")
        .arg(proof["manifestSha256"].as_str().unwrap())
        .output()
        .unwrap();
    assert!(status.status.success(), "restore failed");
    restored
}

#[tokio::test]
async fn restored_root_history_keeps_reviewed_work_and_cannot_dispatch_during_recovery() {
    let service = company("responses", |body| {
        let event = body["instructions"].as_str().unwrap();
        if event.contains("event Dispatch") {
            return use_tool(
                "ticket_assign",
                json!({"team":"Finance","title":"Review","instructions":"Check files"}),
            );
        }
        if event.contains("event Review") {
            return use_tool(
                "review_result",
                json!({"decision":"deliver","reason":"All matched."}),
            );
        }
        if body["input"].to_string().contains("function_call_output") {
            return reply("Task scheduled.");
        }
        use_tool(
            "schedule_create",
            json!({"title":"Files","instructions":"Check files","repeat":"Daily","time":"09:00"}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    write(
        &c.service,
        json!({"kind":"message","body":"Check files daily at 9 AM","zone":"UTC"}),
    )
    .await;
    wait(&c.service, |s| {
        s["messages"][1]["body"] == "Task scheduled."
    })
    .await;
    due(&database(&c.service).await).await;
    wait(&c.service, |s| s["tickets"][0]["key"] == "FIN-1").await;
    submit(&c, "Maya", "All match").await;
    let session = wait(&c.service, |s| s["runs"][0]["outcome"] == "summary").await;
    let restored = saved_company(&c.service);
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(restored.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let (paused,automatic,count):(bool,bool,i64)=sqlx::query_as(
        "SELECT paused,automatic,(SELECT count(*) FROM root_commissions) FROM hive_runtime,root_preferences"
    ).fetch_one(&db).await.unwrap();
    assert!(paused && automatic);
    assert_eq!(count, 1);
    let message =
        sqlx::query_scalar::<_, String>("SELECT reply FROM root_turns WHERE kind='review'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(message, session["messages"][2]["body"]);
    let run=sqlx::query_as::<_,(String,String)>(
        "SELECT r.outcome,ticket_key FROM root_runs r JOIN root_commissions c ON c.turn=r.turn JOIN tickets t ON t.id=c.ticket_id"
    ).fetch_one(&db).await.unwrap();
    assert_eq!(run, ("summary".into(), "FIN-1".into()));

    // A syntactically valid JSON object must not make an unusable backup.
    let db = database(&c.service).await;
    let mut detached = session["schedules"][0]["details"].clone();
    detached["quietWhen"] = json!("Close quietly if unchanged.");
    for details in [detached, json!({})] {
        sqlx::query("UPDATE root_schedules SET details=?")
            .bind(details.to_string())
            .execute(&db)
            .await
            .unwrap();
        let out = tempfile::tempdir().unwrap();
        let invalid = std::process::Command::new(env!("CARGO_BIN_EXE_hive"))
            .args(["backup", "--data-dir"])
            .arg(c.service.directory.path())
            .arg("--output")
            .arg(out.path().join("invalid"))
            .output()
            .unwrap();
        assert!(!invalid.status.success(), "corrupt schedule was backed up");
    }
}

#[tokio::test]
async fn changing_an_interval_preserves_the_previewed_clock_and_skips_invalid_siblings() {
    let service = company("responses", |body| {
        if body["input"].to_string().contains("function_call_output") { return reply("Scheduled."); }
        use_tool("schedule_create",json!({"title":"Metrics","instructions":"Report metrics","repeat":"Every few hours","interval":3}))
    }).await;
    write(&service, json!({"kind":"preference","automatic":true})).await;
    write(
        &service,
        json!({"kind":"message","body":"Report metrics every three hours.","zone":"UTC"}),
    )
    .await;
    wait(&service, |s| s["messages"][1]["body"] == "Scheduled.").await;
    let db = database(&service).await;
    sqlx::query("UPDATE root_schedules SET details=json_set(details,'$.anchor',strftime('%Y-%m-%dT%H:%M:%SZ','now','-30 minutes'))")
        .execute(&db).await.unwrap();
    let session = get(&service, "/api/root").await;
    let item = &session["schedules"][0];
    let mut edit = item["details"].clone();
    edit["interval"] = json!(4);
    let preview = service
        .post("/api/root/preview", edit.clone())
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let saved = write(
        &service,
        json!({"kind":"schedule","id":item["id"],"version":1,"action":"edit","details":edit}),
    )
    .await;
    assert_eq!(saved["schedules"][0]["due"], preview["dates"][0]);
    let mut broken = vec![];
    let mut tx = db.begin().await.unwrap();
    let corrupt = |field: &str, value: &str| {
        let mut details = item["details"].clone();
        details[field] = json!(value);
        details
    };
    let mut mismatched = corrupt("team", "Finance");
    mismatched["managerId"] = json!(format!("agent-{}", Uuid::new_v4()));
    for details in [
        json!({}),
        corrupt("quietWhen", ""),
        corrupt("quietWhen", "Unrelated permission."),
        corrupt("team", " "),
        corrupt("anchor", "2026-01-01T00:00:00+01:00"),
        mismatched,
    ] {
        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO root_turns(kind,body,zone,created,finished) VALUES('chat','Test','UTC',unixepoch(),1)")
            .execute(&mut *tx).await.unwrap();
        sqlx::query(
            "INSERT INTO root_schedules(id,turn,details,state,due)
            VALUES(?,(SELECT max(id) FROM root_turns),?,'active',unixepoch())",
        )
        .bind(&id)
        .bind(details.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
        broken.push(id);
    }
    sqlx::query("UPDATE root_schedules SET due=unixepoch()-30 WHERE id=?")
        .bind(item["id"].as_str().unwrap())
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    for _ in 0..60 {
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM root_runs WHERE outcome IN ('skipped','failed')",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        if count == 1 + broken.len() as i64 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let snapshot = get(&service, "/api/root").await;
    broken.reverse();
    assert_eq!(snapshot["invalidSchedules"], json!(broken));
    assert_eq!(snapshot["messages"][1]["body"], "Scheduled.");
    assert_eq!(snapshot["schedules"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["schedules"][0]["id"], item["id"]);
    assert_eq!(snapshot["schedules"][0]["version"], 2);
    let states=sqlx::query_as::<_,(String,String)>("SELECT state,outcome FROM root_schedules s JOIN root_runs r ON s.id=r.schedule ORDER BY r.due")
        .fetch_all(&db).await.unwrap();
    assert_eq!(states.len(), 1 + broken.len());
    assert_eq!(states[0], ("active".into(), "skipped".into()));
    assert!(
        states[1..]
            .iter()
            .all(|(s, r)| s == "paused" && r == "failed")
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM root_turns WHERE kind='dispatch'")
            .fetch_one(&db)
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn invented_dismissal_permission_is_rejected_before_the_schedule_is_saved() {
    let service=company("responses",|body|{
        if body["input"].to_string().contains("function_call_output") {
            assert!(body["input"].to_string().contains("dismissal-condition-required"));
            return reply("I need explicit permission to close quietly.");
        }
        use_tool("schedule_create",json!({"title":"Metrics","instructions":"Report metrics. Close quietly if unchanged","quietWhen":"Close quietly if unchanged","repeat":"Daily","time":"12:00"}))
    }).await;
    write(
        &service,
        json!({"kind":"message","body":"Report metrics at noon daily.","zone":"UTC"}),
    )
    .await;
    let result = wait(&service, |s| s["messages"][1]["role"] == "assistant").await;
    assert_eq!(result["schedules"], json!([]));
}

#[tokio::test]
async fn private_provider_rejections_keep_a_trace_without_leaking_into_the_conversation() {
    let service = company_with_key("responses", &Uuid::new_v4().to_string(), |_| {
        (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({"error":{"message":"private gateway explanation","param":"tools"}})),
        )
    })
    .await;
    write(
        &service,
        json!({"kind":"message","zone":"UTC","body":"Private finance query"}),
    )
    .await;
    let chat = wait(&service, |s| s["messages"][1]["role"] == "error").await;
    let failure = &chat["messages"][1];
    assert_eq!(failure["body"], "invalid-tools");
    let trace = &failure["trace"];
    assert_eq!(trace["status"], 400);
    assert!(trace["durationMs"].is_u64());
    let id = trace["operationId"].as_str().unwrap();
    assert!(Uuid::parse_str(id).is_ok());
    assert!(!chat.to_string().contains("private gateway explanation"));
    let logs = service.logs();
    assert!(
        logs.lines()
            .any(|line| line.contains(id) && line.contains("invalid-tools"))
    );
    assert!(
        !logs.contains("private gateway explanation") && !logs.contains("Private finance query")
    );
}

#[tokio::test]
async fn incomplete_provider_batches_cannot_commission_work() {
    for (protocol, cases) in [
        ("responses", ["incomplete", "in_progress", "mixed"]),
        ("messages", ["end_turn", "stop_sequence", "tool_use"]),
    ] {
        let service = company(protocol, move |body| {
            let args = json!({"team":"Finance","title":"Receipts","instructions":"Check the ledger"});
            if protocol == "messages" {
                let last = body["messages"].as_array().unwrap().last().unwrap();
                let Some(reason) = last["content"].as_str() else {
                    return json!({"type":"message","role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"Assigned."}]});
                };
                let block = if reason == "tool_use" {
                    json!({"type":"text","text":"Assigned."})
                } else {
                    json!({"type":"tool_use","id":"step","name":"ticket_assign","input":args})
                };
                return json!({"type":"message","role":"assistant","stop_reason":reason,"content":[block]});
            }
            let last = body["input"].as_array().unwrap().last().unwrap();
            if last["type"] == "function_call_output" {
                return reply("Assigned.");
            }
            let mut batch = use_tool("ticket_assign", args);
            if last["content"] == "mixed" {
                batch["output"][0]["status"] = json!("completed");
                batch["output"].as_array_mut().unwrap().push(json!({"type":"message","role":"assistant","status":"incomplete","content":[]}));
            } else {
                batch["output"][0]["status"] = last["content"].clone();
            }
            batch
        }).await;
        let org = get(&service, "/api/organization").await;
        let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
        for (n, case) in cases.into_iter().enumerate() {
            write(
                &c.service,
                json!({"kind":"message","zone":"UTC","body":case}),
            )
            .await;
            let i = 2 * n + 1;
            let chat = wait(&c.service, |s| s["messages"][i]["role"] != "pending").await;
            assert_eq!(chat["tickets"], json!([]), "{protocol} {case}");
            assert_eq!(chat["schedules"], json!([]));
            assert_eq!(chat["messages"][i]["body"], "invalid-provider-response");
            assert!(chat["messages"][i].get("retryFor").is_none());
        }
    }
}

#[tokio::test]
async fn private_provider_fields_cannot_leak_from_decoded_text_or_mcp_arguments() {
    for protocol in ["responses", "messages"] {
        let key = format!("fixture{}\\\"tail", Uuid::new_v4());
        let echo = key.clone();
        let service=company_with_key(protocol,&key,move |body|{
            let args=json!({"title":"Report","instructions":echo,"repeat":"Daily","time":"13:00"});
            let is_tool=body.to_string().contains("Save a task");
            Json(match (protocol,is_tool) {
                ("responses",false)=>reply(&echo),
                ("responses",true)=>use_tool("schedule_create",args),
                (_,false)=>json!({"type":"message","role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":echo}]}),
                (_,true)=>json!({"type":"message","role":"assistant","stop_reason":"tool_use","content":[{"type":"tool_use","id":"step","name":"schedule_create","input":args}]})
            })
        }).await;
        for (n, text) in ["Hello", "Save a task"].iter().enumerate() {
            write(&service, json!({"kind":"message","zone":"UTC","body":text})).await;
            let i = 2 * n + 1;
            let chat = wait(&service, |s| s["messages"][i]["role"] != "pending").await;
            assert!(
                chat["messages"][i]["role"] == "error"
                    && chat["messages"][i]["body"] == "invalid-provider-response"
            );
            assert!(chat["schedules"] == json!([]));
        }
        assert!(!service.logs().contains(&key));
    }
    let service = company_with_key("responses", "p", |_| Json(reply("OK"))).await;
    write(
        &service,
        json!({"kind":"message","zone":"UTC","body":"Hello"}),
    )
    .await;
    let chat = wait(&service, |s| s["messages"][1]["role"] != "pending").await;
    assert_eq!(chat["messages"][1]["body"], "OK");
}

#[tokio::test]
async fn asking_about_a_scheduled_run_discovers_its_ticket_and_live_progress() {
    let service=company("responses",|body|{
        let input=body["input"].to_string();
        if body["instructions"].as_str().unwrap().contains("event Dispatch"){
            return use_tool("ticket_assign",json!({"team":"Finance","title":"Ledger","instructions":"Check unpaid invoices"}))
        }
        if input.contains("How far along") {
            if !input.contains("function_call_output") {return use_tool("schedule_list",json!({}));}
            if !input.contains("FIN-1") {return reply("Missing scheduled reference");}
            if !input.contains("ticket_read"){return use_tool("ticket_read",json!({"ticketKey":"FIN-1"}))}
            if input.contains("Reviewed seven receipts") && input.contains("Check the eighth") {return reply("Seven receipts checked.")}
            return reply("Missing the team's latest progress.")
        }
        if input.contains("function_call_output") {return reply("Scheduled.")}
        use_tool("schedule_create",json!({"title":"Ledger","instructions":"Review receipts","repeat":"Daily","time":"10:00"}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Review receipts at 10 daily"}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Scheduled.").await;
    due(&database(&c.service).await).await;
    wait(&c.service, |s| s["tickets"][0]["key"] == "FIN-1").await;
    let claim = c.claim("Maya", "FIN-1").await;
    c.act("Maya","FIN-1","progress",json!({"expectedAttemptId":claim["executionAttemptId"],"completed":"Reviewed seven receipts","next":"Check the eighth","attachmentIds":[]})).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"How far along is today's review?"}),
    )
    .await;
    let chat = wait(&c.service, |s| s["messages"][3]["role"] == "assistant").await;
    assert_eq!(chat["messages"][3]["body"], "Seven receipts checked.");
    assert_eq!(chat["messages"].as_array().unwrap().len(), 4);
    assert!(c.get("Rowan", "FIN-1").await["progress"].is_null());

    // Repeated skips must not push an unfinished ticket out of Root's reach.
    let db = database(&c.service).await;
    sqlx::raw_sql(
        "UPDATE root_runs SET due=due-65*86400;
         WITH RECURSIVE days(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM days WHERE n<65)
         INSERT INTO root_runs(schedule,due,outcome,reason)
         SELECT r.schedule,r.due+days.n*86400,'skipped','Previous ticket still open'
         FROM root_runs r,days WHERE r.outcome='working';",
    )
    .execute(&db)
    .await
    .unwrap();
    let older = get(&c.service, "/api/root").await;
    assert_eq!(older["schedules"][0]["runCount"], 66);
    assert!(
        older["runs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["outcome"] == "skipped")
    );
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"How far along is that same review now?"}),
    )
    .await;
    let chat = wait(&c.service, |s| s["messages"][5]["role"] == "assistant").await;
    assert_eq!(chat["messages"][5]["body"], "Seven receipts checked.");
}

#[tokio::test]
async fn an_occupied_root_slot_defers_review_without_blocking_chat_or_requiring_a_retry() {
    let reviews = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let calls = reviews.clone();
    let service = company("responses", move |body| {
        let input = body["input"].to_string();
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Review")
        {
            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            return use_tool(
                "review_result",
                json!({"decision":"deliver","reason":"Ledger verified."}),
            );
        }
        if input.contains("Are you there?") {
            return reply("Yes.");
        }
        if input.contains("function_call_output") {
            return reply("Assigned.");
        }
        use_tool(
            "ticket_assign",
            json!({"team":"Finance","title":"Report","instructions":"Review receipts"}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    let legacy = c.create().await;
    let key = legacy["ticket"]["key"].as_str().unwrap();
    let claim = c.claim("Rowan", key).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Review receipts."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    submit(&c, "Maya", "Receipts total 42.").await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Are you there?"}),
    )
    .await;
    wait(&c.service, |s| s["messages"].to_string().contains("Yes.")).await;
    // A second chat round crosses the review queue's next eligibility check.
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Are you there?"}),
    )
    .await;
    wait(&c.service, |s| {
        s["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["body"] == "Yes.")
            .count()
            == 2
    })
    .await;
    assert_eq!(reviews.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(
        c.get("Owner", "FIN-1").await["readiness"]["status"],
        "agent-busy"
    );
    c.act("Rowan", key, "delegate", c.brief(&claim, "Avery"))
        .await;
    wait(&c.service, |s| s["tickets"][0]["status"] == "done").await;
    assert_eq!(reviews.load(std::sync::atomic::Ordering::SeqCst), 1);
}

#[tokio::test]
async fn automatic_tasks_reject_an_unknown_time_zone_before_persisting_it() {
    let service=company("responses",|body|{
        let input=body["input"].to_string();
        if input.contains("function_call_output"){
            return reply(if input.contains("invalid-timing") {"Which time zone?"}else{"Scheduled."})
        }
        use_tool("schedule_create",json!({"zone":"Etc/Unknown","title":"Ledger","instructions":"Review ledger","repeat":"Daily","time":"10:00"}))
    }).await;
    write(&service, json!({"kind":"preference","automatic":true})).await;
    write(
        &service,
        json!({"kind":"message","zone":"UTC","body":"Review ledger daily at ten."}),
    )
    .await;
    let chat = wait(&service, |s| s["messages"][1]["role"] == "assistant").await;
    assert_eq!(chat["messages"][1]["body"], "Which time zone?");
    assert_eq!(chat["schedules"], json!([]));
}

#[tokio::test]
async fn private_provider_timeout_and_turn_limit_keep_the_exchange_reference() {
    let service = company_with_key("responses", &Uuid::new_v4().to_string(), |_| {
        axum::body::Body::from_stream(futures_util::stream::pending::<std::io::Result<Vec<u8>>>())
    })
    .await;
    sqlx::query("UPDATE portable_bindings SET seconds=1")
        .execute(&database(&service).await)
        .await
        .unwrap();
    write(
        &service,
        json!({"kind":"message","zone":"UTC","body":"Slow request"}),
    )
    .await;
    let chat = wait(&service, |s| s["messages"][1]["role"] == "error").await;
    assert_eq!(chat["messages"][1]["body"], "provider-timeout");
    let trace = &chat["messages"][1]["trace"];
    assert_eq!(trace["status"], 200);
    assert!(trace["durationMs"].as_u64().unwrap() >= 800);
    assert!(
        service
            .logs()
            .contains(trace["operationId"].as_str().unwrap())
    );
    let service = company("responses", |_| use_tool("team_list", json!({}))).await;
    sqlx::query("UPDATE portable_bindings SET max_turns=1")
        .execute(&database(&service).await)
        .await
        .unwrap();
    write(
        &service,
        json!({"kind":"message","zone":"UTC","body":"Who is here?"}),
    )
    .await;
    let chat = wait(&service, |s| s["messages"][1]["role"] == "error").await;
    assert_eq!(chat["messages"][1]["body"], "turn-limit");
    let trace = &chat["messages"][1]["trace"];
    assert!(
        service
            .logs()
            .lines()
            .any(|line| line.contains(trace["operationId"].as_str().unwrap())
                && line.contains("turn-limit"))
    );
}

#[tokio::test]
async fn answering_a_failed_clarification_in_chat_retires_its_retry() {
    let service = company("responses", |body| {
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Clarification")
        {
            return json!({"status":"incomplete"});
        }
        let input = body["input"].as_array().unwrap();
        let output = input.last().and_then(|item| item["output"].as_str());
        if body["input"].to_string().contains("Use Q3") {
            let Some(output) = output else {
                return use_tool("ticket_read", json!({"ticketKey":"FIN-1"}));
            };
            if output.contains("answered") {
                return reply("Answered.");
            }
            let detail: Value = serde_json::from_str(output).unwrap();
            return use_tool(
                "clarification_answer",
                json!({"clarificationId":detail["clarifications"][0]["id"],"answer":"Use Q3"}),
            );
        }
        if output.is_some() {
            return reply("Assigned.");
        }
        use_tool(
            "ticket_assign",
            json!({"title":"Ledger","team":"Finance","instructions":"Review ledger"}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check the ledger."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    let claim = c.claim("Maya", "FIN-1").await;
    c.act(
        "Maya",
        "FIN-1",
        "clarify",
        json!({"question":"Which quarter?","routeKind":"brief","blocking":true,
            "expectedAttemptId":claim["executionAttemptId"]}),
    )
    .await;
    let failed = wait(&c.service, |s| s["messages"][2]["role"] == "error").await;
    assert_eq!(failed["messages"][2]["retryFor"]["kind"], "clarification");
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Use Q3"}),
    )
    .await;
    let answered = wait(&c.service, |s| {
        s["messages"].as_array().unwrap().last().unwrap()["body"] == "Answered."
    })
    .await;
    assert_eq!(answered["tickets"][0]["status"], "todo");
    let detail = c.get("Owner", "FIN-1").await;
    assert_eq!(
        detail["clarifications"][0]["resolution"]["decision"],
        "Use Q3"
    );
    let stale = post_command(&c.service, retry(&failed["messages"][2])).await;
    assert_eq!(stale.status(), 409);
    assert_eq!(
        stale.json::<Value>().await.unwrap()["code"],
        "stale-revision"
    );
    assert_eq!(answered["messages"].as_array().unwrap().len(), 4);
}

#[tokio::test]
async fn a_private_clarification_neither_enters_the_public_root_queue_nor_blocks_ordinary_claims() {
    let first = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    let service = company("responses", move |body| {
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Clarification")
        {
            if first.swap(false, std::sync::atomic::Ordering::Relaxed) {
                return json!({"status":"incomplete"});
            }
            return reply("Should Finance use Q3?");
        }
        if body["input"].to_string().contains("function_call_output") {
            return reply("Assigned.");
        }
        use_tool(
            "ticket_assign",
            json!({"title":"Ledger","team":"Finance","instructions":"Review ledger"}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check the ledger."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    let claim = c.claim("Maya", "FIN-1").await;
    let q=c.act("Maya","FIN-1","clarify",json!({"question":"Which quarter?","routeKind":"brief","blocking":true,"expectedAttemptId":claim["executionAttemptId"]})).await;
    let failed = wait(&c.service, |s| s["messages"][2]["role"] == "error").await;
    assert_eq!(
        failed["messages"][2]["retryFor"],
        json!({"kind":"clarification","ticketKey":"FIN-1"})
    );
    write(&c.service, retry(&failed["messages"][2])).await;
    wait(&c.service, |s| {
        s["messages"][2]["body"] == "Should Finance use Q3?"
    })
    .await;
    let ordinary = c.create().await;
    let key = ordinary["ticket"]["key"].as_str().unwrap();
    let work = c.work("Rowan").await;
    assert_eq!(work["queue"].as_array().unwrap().len(), 1);
    c.call(
        "Rowan",
        "/FIN-1/clarification_claim",
        json!({"clarificationId":q["clarificationId"]}),
        403,
    )
    .await;
    assert_eq!(c.claim("Rowan", key).await["ticket"]["key"], key);
}

#[tokio::test]
async fn two_teams_named_finance_can_be_disambiguated_for_immediate_and_scheduled_work() {
    let other = format!("agent-{}", Uuid::new_v4());
    let manager = other.clone();
    let service=company("responses",move |body|{
        let input=body["input"].to_string();
        if body["instructions"].as_str().unwrap().contains("event Dispatch"){
            return use_tool("ticket_assign",json!({"team":"Finance","managerId":manager,"title":"Balance","instructions":"Review balance"}));
        }
        if input.contains("unknown-or-ambiguous-team") {return reply("Which Finance manager?")}
        if !input.contains("Every morning") && input.contains("FNE-1"){ return reply("Assigned to Mia.") }
        if input.contains("scheduleId") || input.contains("pending"){return reply("Check Mia's schedule.")}
        if input.contains("Every morning") {
            return use_tool("schedule_create",json!({"title":"Balance","instructions":"Review balance","team":"Finance","managerId":manager,"repeat":"Daily","time":"09:00"}))
        }
        if input.contains("Mia please") {
            if !input.contains("function_call_output"){return use_tool("team_list",json!({}));}
            assert!(input.contains("FNE") && input.contains(&manager));
            return use_tool("ticket_assign",json!({"team":"Finance","managerId":manager,"title":"Balance","instructions":"Review balance"}))
        }
        use_tool("ticket_assign",json!({"team":"Finance","title":"Balance","instructions":"Review balance"}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    c.service
        .post(
            "/api/organization",
            json!({"expectedRevision":c.revision,"change":{
                "kind":"team","agentId":other,"managerId":c.ids["Rowan"],"name":"Mia",
                "teamName":"Finance","prefix":"FNE","role":"","responsibilities":"East"
            }}),
        )
        .await
        .error_for_status()
        .unwrap();
    for (i, body) in [
        "Finance, check the balance",
        "Mia please",
        "Every morning at 9 have Mia do this",
    ]
    .iter()
    .enumerate()
    {
        write(
            &c.service,
            json!({"kind":"message","zone":"UTC","body":body}),
        )
        .await;
        let chat = wait(&c.service, |s| {
            s["messages"][i * 2 + 1]["role"] != "pending"
        })
        .await;
        if i == 0 {
            assert_eq!(chat["messages"][1]["body"], "Which Finance manager?");
            assert_eq!(chat["tickets"], json!([]));
        } else {
            assert_eq!(chat["tickets"][0]["key"], "FNE-1");
            assert_eq!(chat["tickets"][0]["assignee"], "Mia");
        }
    }
    let chat = get(&c.service, "/api/root").await;
    let item = &chat["schedules"][0];
    assert_eq!(item["details"]["managerId"], other);
    let mut changed = item["details"].clone();
    changed["managerId"] = json!(c.ids["Maya"]);
    let edit = write(
        &c.service,
        json!({"kind":"schedule","id":item["id"],"version":1,"action":"edit","details":changed}),
    )
    .await;
    assert_eq!(edit["schedules"][0]["details"]["managerId"], c.ids["Maya"]);
    write(
        &c.service,
        json!({"kind":"schedule","id":item["id"],"version":2,"action":"confirm"}),
    )
    .await;
    due(&database(&c.service).await).await;
    let started = wait(&c.service, |s| s["tickets"].as_array().unwrap().len() == 2).await;
    assert_eq!(started["tickets"][0]["key"], "FIN-1");
    assert_eq!(started["tickets"][0]["assignee"], "Maya");
}

async fn completed_attempt(db: &sqlx::SqlitePool, key: &str) -> String {
    let attempt = Uuid::new_v4().to_string();
    let stored=sqlx::query(
        "INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,
         status,reason,operation_id,started_at,lease_until,config,generation)
         SELECT ?,h.installation_id,a.actor,t.ticket_key,a.id,a.kind,a.attempt_id,a.slot,
          'completed','committed',?,unixepoch(),0,json_object('model','fixture'),1
         FROM start_action_state a JOIN tickets t ON t.id=a.ticket_id CROSS JOIN hive_runtime h
         WHERE t.ticket_key=? AND a.slot IS NOT NULL",
    ).bind(&attempt).bind(Uuid::new_v4().to_string()).bind(key).execute(db).await.unwrap();
    assert_eq!(stored.rows_affected(), 1);
    attempt
}

// Model the immutable upload receipt. Submission and review go through the service.
async fn stored_file(db: &sqlx::SqlitePool, key: &str, id: Uuid, bytes: &[u8]) {
    use sha2::{Digest, Sha256};
    let attempt = completed_attempt(db, key).await;
    sqlx::query(
        "INSERT INTO ticket_attachments(id,ticket_key,name,size,digest,uploader,claim_id,attempt_id,operation_id,data)
         SELECT ?,ticket_key,'ledger.csv',?,lower(hex(?)),agent_id,claim_id,id,?,? FROM runtime_attempts WHERE id=?",
    )
    .bind(id.to_string())
    .bind(bytes.len() as i64)
    .bind(Sha256::digest(bytes).to_vec())
    .bind(Uuid::new_v4().to_string())
    .bind(bytes)
    .bind(attempt)
    .execute(db).await.unwrap();
}

#[tokio::test]
async fn root_reads_only_files_selected_for_the_revision_under_review() {
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let other = Uuid::new_v4();
    let respond = move |body: Value| {
        let input = body["input"].as_array().unwrap();
        let can_read = body["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "attachment_read");
        if !body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Review")
        {
            assert!(!can_read);
            if input.len() > 1 {
                return reply("Assigned.");
            }
            return use_tool(
                "ticket_assign",
                json!({
                    "team":"Finance","title":"Charges",
                    "instructions":"Check the attached ledger for duplicates."
                }),
            );
        }
        assert!(can_read);
        let review: Value = serde_json::from_str(input[0]["content"].as_str().unwrap()).unwrap();
        let original = review["result"] == "No duplicates";
        let file = &review["attachments"][0];
        assert_eq!(
            review["attachments"].as_array().map(Vec::len),
            Some(1),
            "{review}"
        );
        assert_eq!(file["id"], json!(if original { first } else { second }));
        assert_eq!(file["name"], "ledger.csv");
        assert_eq!(file["digest"].as_str().unwrap().len(), 64);
        assert_eq!(file["size"], if original { 32778 } else { 3 });
        assert!(!body.to_string().contains("PRIVATE_OTHER_TICKET"));
        if input.len() == 1 {
            assert!(!input[0].to_string().contains("1234,1234"));
            let read = |id: Uuid, key: &str, length: usize| json!({"ticketKey":key,"attachmentId":id,"length":length});
            let current = if original { first } else { second };
            let excluded = if original { second } else { first };
            let calls = [
                read(excluded, "FIN-1", 8),
                read(other, "STU-1", 8),
                read(other, "FIN-1", 8),
                read(current, "FIN-1", 32769),
                read(current, "FIN-1", 32768),
            ];
            let output = calls
                .iter()
                .enumerate()
                .map(|(i, args)| {
                    json!({"type":"function_call","name":"attachment_read",
                        "arguments":args.to_string(),"call_id":format!("read{i}")})
                })
                .collect::<Vec<_>>();
            return json!({"status":"completed","output":output});
        }
        let outputs = input
            .iter()
            .filter(|part| part["type"] == "function_call_output")
            .map(|part| serde_json::from_str::<Value>(part["output"].as_str().unwrap()).unwrap())
            .collect::<Vec<_>>();
        for denied in &outputs[..3] {
            assert_eq!(denied, &json!({"error":"attachment-denied"}));
        }
        assert_eq!(outputs[3], json!({"error":"invalid-input"}));
        if original {
            assert_eq!(outputs[4]["encoding"], "utf8");
            assert_eq!(outputs[4]["content"].as_str().unwrap().len(), 32768);
            assert_eq!(outputs[4]["nextOffset"], 32768);
            if outputs.len() == 5 {
                return use_tool(
                    "attachment_read",
                    json!({
                        "ticketKey":"FIN-1","attachmentId":first,"offset":outputs[4]["nextOffset"]
                    }),
                );
            }
            assert_eq!(outputs[5]["content"], "1234,1234\n");
            return use_tool(
                "review_result",
                json!({
                    "decision":"changes","reason":"Remove the duplicate charge."
                }),
            );
        }
        assert_eq!(outputs[4]["encoding"], "base64");
        assert_eq!(outputs[4]["content"], "//79");
        use_tool(
            "review_result",
            json!({
                "decision":"changes","reason":"Send a readable ledger."
            }),
        )
    };
    let service = company("responses", respond).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    let db = database(&c.service).await;
    let key = c.assign("Ada").await;
    assert_eq!(key, "STU-1");
    c.claim("Ada", &key).await;
    stored_file(&db, &key, other, b"PRIVATE_OTHER_TICKET").await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check the attached ledger for duplicates."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    for (id, result, reason) in [
        (first, "No duplicates", "Remove the duplicate charge."),
        (second, "Corrected", "Send a readable ledger."),
    ] {
        let claim = c.claim("Maya", "FIN-1").await;
        if id == first {
            let mut data = vec![b' '; 32768];
            data.extend_from_slice(b"1234,1234\n");
            stored_file(&db, "FIN-1", first, &data).await;
            stored_file(&db, "FIN-1", second, &[255, 254, 253]).await;
        }
        c.act("Maya","FIN-1","submit",json!({"expectedAttemptId":claim["executionAttemptId"],
          "result":result,"evidence":[{"kind":"note","body":"See attached ledger."}],"attachmentIds":[id]})).await;
        let state = wait(&c.service, |s| {
            s["tickets"][0]["status"] == "todo" || s["messages"][2]["role"] == "error"
        })
        .await;
        assert_eq!(
            state["tickets"][0]["reason"], reason,
            "Review error: {}",
            state["messages"][2]["body"]
        );
        assert_eq!(state["tickets"][0]["assignee"], "Maya");
        assert!(!state.to_string().contains("1234,1234"));
    }
    assert!(!c.service.logs().contains("1234,1234"));
}

#[tokio::test]
async fn a_review_must_see_the_file_it_requested_before_closing() {
    for read_first in [true, false] {
        check_batched_review(read_first).await;
    }
}

async fn check_batched_review(read_first: bool) {
    let file = Uuid::new_v4();
    let respond = move |body: Value| {
        let review = body["system"].as_str().unwrap().contains("event Review");
        let messages = body["messages"].as_array().unwrap();
        let call = |id: &str, name: &str, args: Value| json!({"type":"tool_use","id":id,"name":name,"input":args});
        let condition = "Close quietly if unchanged.";
        let content = if !review {
            if messages.len() > 1 {
                return json!({"type":"message","role":"assistant","stop_reason":"end_turn",
                        "content":[{"type":"text","text":"Assigned."}]});
            }
            vec![call(
                "assign",
                "ticket_assign",
                json!({"team":"Finance","title":"Totals",
                    "instructions":"Check totals. Close quietly if unchanged.","quietWhen":condition}),
            )]
        } else if messages.len() == 1 {
            let read = call(
                "file",
                "attachment_read",
                json!({"ticketKey":"FIN-1","attachmentId":file}),
            );
            let decision = call(
                "decide",
                "review_result",
                json!({
                    "decision":"dismiss","condition":condition,"reason":"Unchanged."
                }),
            );
            if read_first {
                vec![read, decision]
            } else {
                vec![decision, read]
            }
        } else {
            let results = messages.last().unwrap()["content"].to_string();
            assert!(results.contains("Total increased by 40"));
            assert!(results.contains("inspect-attachment-first"));
            vec![call(
                "summary",
                "review_result",
                json!({
                    "decision":"deliver","reason":"The total increased."
                }),
            )]
        };
        json!({"type":"message","role":"assistant","stop_reason":"tool_use","content":content})
    };
    let service = company("messages", respond).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check totals. Close quietly if unchanged."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    let claim = c.claim("Maya", "FIN-1").await;
    stored_file(
        &database(&c.service).await,
        "FIN-1",
        file,
        b"Total increased by 40",
    )
    .await;
    c.act("Maya","FIN-1","submit",json!({"expectedAttemptId":claim["executionAttemptId"],
        "result":"Unchanged","evidence":[{"kind":"note","body":"See ledger."}],"attachmentIds":[file]})).await;
    let done = wait(&c.service, |s| {
        s["tickets"][0]["status"] == "done" || s["messages"][2]["role"] == "error"
    })
    .await;
    assert_eq!(done["tickets"][0]["outcome"], "summary");
    assert_eq!(done["messages"][2]["body"], "FIN-1 · The total increased.");
}

// A lost external receipt and the team's committed ticket action can coexist.
async fn earlier_unconfirmed_call(service: &Service) {
    let db = database(service).await;
    let attempt = completed_attempt(&db, "FIN-1").await;
    sqlx::query("INSERT INTO registry_connections(id,name,url,auth,catalog) VALUES('private-registry','Internal','https://private-registry.invalid','none','[]')")
        .execute(&db).await.unwrap();
    sqlx::query(
        "INSERT INTO registry_calls(operation_id,attempt_id,connection_id,input_digest,status)
        VALUES('private-operation',?,'private-registry',X'0102','uncertain')",
    )
    .bind(attempt)
    .execute(&db)
    .await
    .unwrap();
}

fn check_warning(request: &Value) {
    let event: Value =
        serde_json::from_str(request["input"][0]["content"].as_str().unwrap()).unwrap();
    assert_eq!(event["unconfirmedExternalCall"], true);
    let prompt = request["instructions"].as_str().unwrap();
    assert!(prompt.contains("read-only") && prompt.contains("uncertainty"));
    let body = request.to_string();
    assert!(!body.contains("private-registry") && !body.contains("private-operation"));
}

#[tokio::test]
async fn provider_outage_keeps_hosted_reviews_private_while_a_root_runner_picks_up_other_work() {
    use axum::http::StatusCode;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    let available = Arc::new(AtomicBool::new(false));
    let online = available.clone();
    let mut service = company_with_key("responses", &Uuid::new_v4().to_string(), move |body| {
        let answer = if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Review")
        {
            if !online.load(Ordering::SeqCst) {
                return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
            }
            use_tool(
                "review_result",
                json!({"decision":"deliver","reason":"Ledger checked."}),
            )
        } else if body["input"].to_string().contains("function_call_output") {
            reply("Assigned.")
        } else {
            use_tool(
                "ticket_assign",
                json!({"team":"Finance","title":"Ledger","instructions":"Check totals."}),
            )
        };
        (StatusCode::OK, Json(answer))
    })
    .await;
    let config = service.directory.path().join("config.yaml");
    let build = option_env!("HIVE_BUILD_REVISION").unwrap_or("test");
    service
        .restart_configured(
            &std::collections::HashMap::from([("HIVE_BUILD_REVISION".into(), build.into())]),
            Some("https://runners.test"),
            Some(&config),
        )
        .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Ask Finance to check totals."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    let revision = submit(&c, "Maya", "Totals agree.").await;
    let failure = wait(&c.service, |s| {
        s["messages"][2]["body"] == "provider-unavailable"
    })
    .await;
    let denied = c
        .call(
            "Rowan",
            "/FIN-1/review_start",
            json!({
                "expectedRevisionId":revision["revisionId"],"expectedRevisionNumber":1
            }),
            403,
        )
        .await;
    assert_eq!(denied["code"], "hosted-review-required");

    let registration = c
        .service
        .post(
            "/api/runners",
            json!({
                "operationId":Uuid::new_v4(),"action":"enroll","name":"Office"
            }),
        )
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let worker = reqwest::Client::new();
    let instance = Uuid::new_v4().to_string();
    let heartbeat = json!({
        "name":"Office","capacity":1,"occupied":0,"quarantined":0,"active":[],"reports":[],
        "harness":"codex","cliVersion":"1.0.0","protocolVersion":2,"buildRevision":build
    });
    let poll = async |epoch: i64| {
        worker
            .post(c.service.url("/runner/v1/poll"))
            .header("Host", "runners.test")
            .header("Origin", "https://runners.test")
            .header("x-hive-runner", registration["token"].as_str().unwrap())
            .header("x-hive-instance", &instance)
            .header("x-hive-epoch", epoch)
            .json(&heartbeat)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    };
    let live = poll(0).await;
    runtime_authority::approve(
        &c,
        registration["id"].as_str().unwrap(),
        &c.ids["Rowan"],
        "codex",
    )
    .await;

    // The failed review is older. A public runner must skip it, even with a
    // compatible provider and an explicit runtime grant for Root.
    let ordinary = c.create().await;
    let assignment = poll(live["epoch"].as_i64().unwrap()).await;
    let job = &assignment["job"];
    assert_eq!(job["ticketKey"], ordinary["ticket"]["key"]);
    assert_eq!(job["agentId"], c.ids["Rowan"]);
    assert_eq!(job["actionKind"], "assignment");
    let db = database(&c.service).await;
    assert_eq!(
        sqlx::query_scalar::<_, i64>(
            "SELECT count(*) FROM runtime_attempts WHERE ticket_key='FIN-1'"
        )
        .fetch_one(&db)
        .await
        .unwrap(),
        0
    );
    let pending = get(&c.service, "/api/root").await;
    assert_eq!(pending["tickets"][0]["revision"], revision["revisionId"]);
    assert_eq!(pending["tickets"][0]["status"], "in-review");
    c.act(
        "Rowan",
        job["ticketKey"].as_str().unwrap(),
        "submit",
        json!({
            "expectedAttemptId":job["claimId"],"result":"Quote ready.",
            "evidence":[{"kind":"note","body":"Checked prices."}]
        }),
    )
    .await;
    available.store(true, Ordering::SeqCst);
    write(&c.service, retry(&failure["messages"][2])).await;
    let done = wait(&c.service, |s| s["tickets"][0]["outcome"] == "summary").await;
    assert_eq!(done["messages"][2]["body"], "FIN-1 · Ledger checked.");
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM review_decisions WHERE revision_id=?)"
        )
        .bind(revision["revisionId"].as_str().unwrap())
        .fetch_one(&db)
        .await
        .unwrap()
    );
}

#[tokio::test]
async fn an_unsuccessful_hosted_review_leaves_later_ordinary_root_work_claimable() {
    let reviews = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let service = company("responses", move |body| {
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Review")
        {
            if reviews.fetch_add(1, std::sync::atomic::Ordering::Relaxed) < 2 {
                return reply("No decision made.");
            }
            return use_tool(
                "review_result",
                json!({"decision":"deliver","reason":"Ledger checked."}),
            );
        }
        if body["input"].to_string().contains("function_call_output") {
            return reply("Assigned.");
        }
        use_tool(
            "ticket_assign",
            json!({"team":"Finance","title":"Receipts","instructions":"Check the ledger"}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check the ledger."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    submit(&c, "Maya", "Ledger balanced.").await;
    wait(&c.service, |s| {
        s["messages"][2]["body"] == "action-required"
    })
    .await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check last quarter too."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][4]["body"] == "Assigned.").await;
    let claim = c.claim("Maya", "FIN-2").await;
    c.act("Maya","FIN-2","submit",json!({"expectedAttemptId":claim["executionAttemptId"],"result":"Also balanced.","evidence":[{"kind":"note","body":"Previous ledger"}]})).await;
    let failed = wait(&c.service, |s| {
        s["messages"][5]["body"] == "action-required"
    })
    .await;
    for (i, key) in [(2, "FIN-1"), (5, "FIN-2")] {
        assert_eq!(
            failed["messages"][i]["retryFor"],
            json!({"kind":"review","ticketKey":key})
        );
    }
    write(&c.service, retry(&failed["messages"][5])).await;
    let retried = wait(&c.service, |s| {
        s["messages"][5]["body"] == "FIN-2 · Ledger checked."
    })
    .await;
    assert_eq!(retried["messages"][2], failed["messages"][2]);
    assert_eq!(retried["tickets"][0]["key"], "FIN-2");
    assert_eq!(retried["tickets"][0]["status"], "done");
    assert_eq!(retried["tickets"][1]["status"], "in-review");
    let ordinary = c.create().await;
    let key = ordinary["ticket"]["key"].as_str().unwrap();
    assert_eq!(c.claim("Rowan", key).await["ticket"]["key"], key);
}

#[tokio::test]
async fn automatic_intervals_with_an_explicit_start_require_clarification_instead_of_running_early()
{
    let service=company("responses",|body|{
        let input=body["input"].to_string();
        if input.contains("function_call_output"){
            if input.contains("invalid-timing") {
                return reply("Can this interval start now instead?");
            }
            return reply("Scheduled.");
        }
        use_tool("schedule_create",json!({"title":"Metrics","instructions":"Check visits","repeat":"Every few hours","interval":2,"date":"2099-01-01","time":"09:00"}))
    }).await;
    write(&service, json!({"kind":"preference","automatic":true})).await;
    write(&service,json!({"kind":"message","body":"Every two hours starting 2099-01-01 at 09:00 check visits","zone":"UTC"})).await;
    let snapshot = wait(&service, |s| s["messages"][1]["role"] == "assistant").await;
    assert_eq!(snapshot["schedules"], json!([]));
    assert_eq!(
        snapshot["messages"][1]["body"],
        "Can this interval start now instead?"
    );
    assert_eq!(snapshot["tickets"], json!([]));
}

#[tokio::test]
async fn resume_cannot_drop_a_delivery_or_time_edit_even_on_a_stripped_retry() {
    let service = company("responses", |body| {
        let input = body["input"].as_array().unwrap();
        let request = input.iter().rfind(|v| v["role"] == "user").unwrap()["content"]
            .as_str()
            .unwrap();
        let outputs: Vec<Value> = input
            .iter()
            .filter(|item| item["type"] == "function_call_output")
            .map(|item| serde_json::from_str(item["output"].as_str().unwrap()).unwrap())
            .collect();
        if outputs.is_empty() {
            if request.starts_with("Schedule") {
                return use_tool(
                    "schedule_create",
                    json!({"title":"Review","instructions":"Check traffic",
                    "repeat":"Daily","date":"2099-01-01","time":"09:00"}),
                );
            }
            return use_tool("schedule_list", json!({}));
        }
        if request.starts_with("Schedule")
            || outputs.len() > 2
            || (outputs.len() == 2 && outputs[1].get("error").is_none())
        {
            return reply("Saved.");
        }
        let task = &outputs[0]["schedules"][0];
        let action = if request == "Pause." {
            "pause"
        } else {
            "resume"
        };
        let mut args = json!({"id":task["id"],"version":task["version"],"action":action});
        // After a rejection the provider tries again without the requested change.
        if outputs.len() == 1 {
            match request {
                "Resume, then edit." | "Edit, then resume." | "Resume or pause?" => {
                    let mut plain = use_tool("schedule_change", args.clone())["output"][0].take();
                    plain["call_id"] = json!("plain");
                    if request == "Resume or pause?" {
                        args["action"] = json!("pause");
                    } else {
                        args["delivery"] = json!("Approval request");
                    }
                    let edit = use_tool("schedule_change", args)["output"][0].take();
                    let mut calls = [plain, edit];
                    if request.starts_with("Edit") {
                        calls.reverse();
                    }
                    return json!({"status":"completed","output":calls});
                }
                "Resume with approval." => args["delivery"] = json!("Approval request"),
                "Resume at noon." => {
                    args["details"] = task["details"].clone();
                    args["details"]["time"] = json!("12:00");
                }
                _ => (),
            }
        }
        use_tool("schedule_change", args)
    })
    .await;
    write(&service, json!({"kind":"preference","automatic":true})).await;
    for (i, (message, state, version)) in [
        (
            "Schedule daily traffic checks at 09:00 from 2099-01-01.",
            "active",
            1,
        ),
        ("Pause.", "paused", 2),
        ("Resume with approval.", "paused", 2),
        ("Resume at noon.", "paused", 2),
        ("Edit, then resume.", "paused", 2),
        ("Resume, then edit.", "paused", 2),
        ("Resume or pause?", "paused", 2),
        ("Resume as saved.", "active", 3),
    ]
    .into_iter()
    .enumerate()
    {
        write(
            &service,
            json!({"kind":"message","zone":"UTC","body":message}),
        )
        .await;
        let index = 2 * i + 1;
        let snapshot = wait(&service, |s| s["messages"][index]["role"] == "assistant").await;
        let task = &snapshot["schedules"][0];
        assert_eq!(task["state"], state, "{message}");
        assert_eq!(task["version"], version);
        assert_eq!(task["details"]["delivery"], "Summary");
        assert_eq!(task["details"]["time"], "09:00");
        assert_eq!(task["due"].is_null(), state == "paused");
        assert!(snapshot["tickets"].as_array().unwrap().is_empty());
        if state == "paused" && message != "Pause." {
            assert!(
                snapshot["messages"][index]["body"]
                    .as_str()
                    .unwrap()
                    .contains("Schedules")
            );
        }
    }
}

#[tokio::test]
async fn rejected_timing_still_requires_clarification_after_an_interrupted_exchange() {
    use axum::response::IntoResponse;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    for restart in [true, false] {
        let calls = Arc::new(AtomicUsize::new(0));
        let requests = calls.clone();
        let rejected = Arc::new(tokio::sync::Notify::new());
        let entered = rejected.clone();
        let mut service = company_with_key("responses",&Uuid::new_v4().to_string(),move |body| {
            let call = requests.fetch_add(1, Ordering::SeqCst);
            if body["input"].to_string().contains("invalid-timing") {
                entered.notify_one();
                if restart {
                    let pending=futures_util::stream::pending::<Result<String,std::convert::Infallible>>();
                    return axum::body::Body::from_stream(pending).into_response();
                }
                return Json(json!({"status":"failed"})).into_response();
            }
            if body["input"].to_string().contains("function_call_output") {
                return Json(reply("Saved.")).into_response();
            }
            let mut args = json!({"title":"Traffic","instructions":"Check traffic","repeat":"Every few hours","interval":2});
            if call==0 {
                args["date"]=json!("2099-01-01");
                args["time"]=json!("09:00");
            }
            Json(use_tool("schedule_create",args)).into_response()
        }).await;
        write(&service, json!({"kind":"preference","automatic":true})).await;
        write(&service,json!({"kind":"message","zone":"UTC","body":"Check traffic every two hours starting 2099-01-01 at 09:00."})).await;
        tokio::time::timeout(std::time::Duration::from_secs(8), rejected.notified())
            .await
            .unwrap();
        if restart {
            let config = service.directory.path().join("config.yaml");
            service
                .restart_configured(&Default::default(), None, Some(&config))
                .await;
        }
        let result = wait(&service, |s| s["messages"][1]["role"] != "pending").await;
        assert_eq!(result["schedules"], json!([]));
        assert_eq!(result["tickets"], json!([]));
        assert_eq!(result["messages"][1]["role"], "assistant");
        assert!(
            result["messages"][1]["body"]
                .as_str()
                .unwrap()
                .contains('?')
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        let retry = post_command(
            &service,
            json!({"kind":"retry","turn":result["messages"][1]["turn"],"failureId":Uuid::new_v4()}),
        )
        .await;
        assert_eq!(retry.status(), 409);
    }
}

#[tokio::test]
async fn invalid_timing_cannot_be_retried_as_immediate_or_unconstrained_work() {
    let service = company("responses", |body| {
        let input = body["input"].to_string();
        let mut args = json!({"title":"Metrics","instructions":"Check traffic","team":"Finance"});
        if input.contains("invalid-timing") {
            if input.contains("ticket instead") {
                return use_tool("ticket_assign", args);
            }
            args["repeat"] = json!("Every few hours");
            args["interval"] = json!(2);
        } else {
            args["repeat"] = json!("Every few hours");
            args["interval"] = json!(2);
            args["date"] = json!("2099-01-01");
            args["time"] = json!("09:00");
        }
        if input.matches("function_call_output").count() > 1 {
            return reply("Saved.");
        }
        use_tool("schedule_create", args)
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    for (i, text) in [
        "Check traffic every two hours starting at 9 AM on 2099-01-01.",
        "Keep that start time. Do not create a ticket instead.",
    ]
    .into_iter()
    .enumerate()
    {
        write(
            &c.service,
            json!({"kind":"message","zone":"UTC","body":text}),
        )
        .await;
        let result = wait(&c.service, |s| {
            s["messages"][2 * i + 1]["role"] == "assistant"
        })
        .await;
        assert_eq!(result["schedules"], json!([]));
        assert_eq!(result["tickets"], json!([]));
        assert!(
            result["messages"][2 * i + 1]["body"]
                .as_str()
                .unwrap()
                .contains('?')
        );
    }
}

#[tokio::test]
async fn quiet_permission_must_include_the_full_decimal_threshold() {
    for (threshold, valid) in [
        ("$2", false),
        ("$2.", false),
        ("$2.50", true),
        ("$2.50.", true),
    ] {
        let service = company("responses", move |body| {
            if body["input"].to_string().contains("function_call_output") {
                return reply(
                    if body["input"]
                        .to_string()
                        .contains("dismissal-condition-required")
                    {
                        "Please confirm the threshold."
                    } else {
                        "Scheduled."
                    },
                );
            }
            let quote = format!("Close quietly if the balance exceeds {threshold}");
            use_tool(
                "schedule_create",
                json!({"title":"Balance","instructions":format!("Check balance. {quote}"),
                    "quietWhen":quote,"repeat":"Daily","time":"09:00"}),
            )
        })
        .await;
        write(&service, json!({"kind":"preference","automatic":true})).await;
        write(&service,json!({"kind":"message","body":"Check balance daily at 9. Close quietly if the balance exceeds $2.50.","zone":"UTC"})).await;
        let result = wait(&service, |s| s["messages"][1]["role"] == "assistant").await;
        if valid {
            assert_eq!(result["schedules"][0]["state"], "active");
            assert_eq!(
                result["schedules"][0]["details"]["quietWhen"],
                format!("Close quietly if the balance exceeds {threshold}")
            );
        } else {
            assert_eq!(result["schedules"], json!([]), "{threshold}");
            assert_eq!(
                result["messages"][1]["body"],
                "Please confirm the threshold."
            );
        }
    }
}

#[tokio::test]
async fn a_quiet_condition_can_only_continue_the_same_task_not_authorize_unrelated_work() {
    let service=company("responses",|body|{
        let input=body["input"].to_string();
        let quote="Close quietly if unchanged.";
        if input.contains("function_call_output"){
            return reply(if input.contains("dismissal-condition-required") {"Need permission."} else {"Saved."});
        }
        if input.contains("every Friday") {
            return use_tool("schedule_create",json!({"sourceTicketKey":"FIN-1","title":"Traffic","team":"Finance",
                "instructions":"Check traffic. Close quietly if unchanged.","quietWhen":quote,
                "repeat":"Weekly","weekday":"Friday","time":"09:00"}))
        }
        if input.contains("Payroll") {
            let mut args=json!({"title":"Payroll","team":"Finance","instructions":"Check payroll. Close quietly if unchanged.","quietWhen":quote,"delivery":"Approval request"});
            if input.contains("daily") {
                args["repeat"]=json!("Daily");
                args["time"]=json!("09:00");
                args["sourceTicketKey"]=json!("FIN-1");
                return use_tool("schedule_create",args);
            }
            return use_tool("ticket_assign",args)
        }
        use_tool("ticket_assign",json!({"title":"Traffic","team":"Finance","instructions":"Check traffic. Close quietly if unchanged.","quietWhen":quote}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    for (i, (prompt, expected)) in [
        ("Check traffic. Close quietly if unchanged.", "Saved."),
        ("Payroll needs my approval.", "Need permission."),
        (
            "Check Payroll daily and ask me for approval.",
            "Need permission.",
        ),
        (
            "Have Finance do the same traffic check as FIN-1 every Friday at nine.",
            "Saved.",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        write(
            &c.service,
            json!({"kind":"message","body":prompt,"zone":"UTC"}),
        )
        .await;
        let state = wait(&c.service, |s| {
            s["messages"][i * 2 + 1]["role"] == "assistant"
        })
        .await;
        assert_eq!(state["messages"][i * 2 + 1]["body"], expected);
        assert_eq!(state["tickets"].as_array().unwrap().len(), 1);
        if i < 3 {
            assert_eq!(state["schedules"], json!([]));
        } else {
            assert_eq!(state["schedules"][0]["state"], "active");
            assert_eq!(state["schedules"][0]["details"]["managerId"], c.ids["Maya"]);
            assert_eq!(
                state["schedules"][0]["details"]["quietWhen"],
                "Close quietly if unchanged."
            );
        }
    }
}

#[tokio::test]
async fn repeat_a_quiet_run_from_ticket_read_after_editing_future_delivery() {
    let service = company("responses", |body| {
        let event = body["instructions"].as_str().unwrap();
        if event.contains("event Dispatch") {
            return use_tool("ticket_assign", json!({"team":"Finance"}));
        }
        if event.contains("event Review") {
            return use_tool("review_result", json!({"decision":"dismiss",
                "condition":"Close quietly if unchanged.","reason":"Visits are steady."}));
        }
        let last = body["input"].as_array().unwrap().last().unwrap();
        if let Some(output) = last["output"].as_str() {
            let detail: Value = serde_json::from_str(output).unwrap();
            if detail["ticket"]["key"] == "FIN-1" {
                let ticket = &detail["ticket"];
                let original = &detail["commission"];
                if original["teamSelection"] != "fixed" || original["outcome"] != "dismissed" || original["reason"] != "Visits are steady." {
                    return reply("Missing the original decision.");
                }
                // The provider only knows the ticket number and new timing.
                return use_tool("schedule_create", json!({
                    "sourceTicketKey":ticket["key"],"title":ticket["brief"]["title"],
                    "instructions":ticket["openingMessage"],"team":original["team"],
                    "managerId":original["managerId"],"delivery":original["delivery"],
                    "quietWhen":original["quietWhen"],"repeat":"Weekly","weekday":"Friday","time":"09:00"
                }));
            }
            return reply(if detail.get("error").is_some() { "Rejected." } else { "Proposed." });
        }
        if last["content"] == "Repeat FIN-1 every Friday at nine." {
            return use_tool("ticket_read", json!({"ticketKey":"FIN-1"}));
        }
        use_tool("schedule_create", json!({"title":"Traffic","team":"Finance",
            "instructions":"Check traffic. Close quietly if unchanged.",
            "quietWhen":"Close quietly if unchanged.","repeat":"Daily","time":"09:00"}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"message","body":"Have Finance check traffic daily at nine. Close quietly if unchanged.","zone":"UTC"})).await;
    let preview = wait(&c.service, |s| s["messages"][1]["role"] == "assistant").await;
    let item = &preview["schedules"][0];
    write(
        &c.service,
        json!({"kind":"schedule","id":item["id"],"version":1,
        "action":"confirm","delivery":"Approval request"}),
    )
    .await;
    due(&database(&c.service).await).await;
    wait(&c.service, |s| s["runs"][0]["ticketKey"] == "FIN-1").await;
    submit(&c, "Maya", "Unchanged").await;
    wait(&c.service, |s| s["runs"][0]["outcome"] == "dismissed").await;
    // Revert future runs to the original preview's Summary choice.
    write(
        &c.service,
        json!({"kind":"schedule","id":item["id"],"version":2,
        "action":"edit","details":item["details"]}),
    )
    .await;
    write(
        &c.service,
        json!({"kind":"message","body":"Repeat FIN-1 every Friday at nine.","zone":"UTC"}),
    )
    .await;
    let state = wait(&c.service, |s| s["messages"][3]["role"] == "assistant").await;
    assert_eq!(state["messages"][3]["body"], "Proposed.");
    let repeated = &state["schedules"][0];
    assert_eq!(repeated["state"], "pending");
    assert_eq!(repeated["details"]["weekday"], "Friday");
    assert_eq!(repeated["details"]["managerId"], c.ids["Maya"]);
    assert_eq!(
        repeated["details"]["quietWhen"],
        "Close quietly if unchanged."
    );
    assert_eq!(repeated["details"]["delivery"], "Approval request");
    assert_eq!(state["schedules"][1]["details"]["delivery"], "Summary");
    assert_eq!(state["tickets"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn repeating_a_quiet_run_cannot_drop_the_original_fixed_team() {
    for fixed in [true, false] {
        let service = company("responses", move |body| {
            let event = body["instructions"].as_str().unwrap();
            if event.contains("event Dispatch") {
                return use_tool("ticket_assign", json!({"team":"Finance"}));
            }
            if event.contains("event Review") {
                return use_tool("review_result", json!({"decision":"dismiss",
                    "condition":"Close quietly if unchanged.","reason":"No changes."}));
            }
            let last = body["input"].as_array().unwrap().last().unwrap();
            if let Some(output) = last["output"].as_str() {
                return reply(if output.contains("dismissal-condition-required") {
                    "Need permission."
                } else {
                    "Saved."
                });
            }
            let mut task = json!({"title":"Traffic","instructions":"Check traffic. Close quietly if unchanged.",
                "quietWhen":"Close quietly if unchanged.","repeat":"Daily","time":"09:00"});
            if last["content"] == "Repeat FIN-1 every day at ten." {
                // The provider omits the team when copying the prior permission.
                task["sourceTicketKey"] = json!("FIN-1");
                task["time"] = json!("10:00");
            } else if fixed {
                task["team"] = json!("Finance");
            }
            use_tool("schedule_create", task)
        }).await;
        let org = get(&service, "/api/organization").await;
        let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
        write(&c.service, json!({"kind":"preference","automatic":true})).await;
        let prompt = if fixed {
            "Have Finance check traffic daily at nine. Close quietly if unchanged."
        } else {
            "Check traffic daily at nine. Close quietly if unchanged."
        };
        write(
            &c.service,
            json!({"kind":"message","body":prompt,"zone":"UTC"}),
        )
        .await;
        wait(&c.service, |s| s["messages"][1]["body"] == "Saved.").await;
        due(&database(&c.service).await).await;
        wait(&c.service, |s| s["runs"][0]["ticketKey"] == "FIN-1").await;
        submit(&c, "Maya", "Unchanged").await;
        wait(&c.service, |s| s["runs"][0]["outcome"] == "dismissed").await;
        write(
            &c.service,
            json!({"kind":"message","body":"Repeat FIN-1 every day at ten.","zone":"UTC"}),
        )
        .await;
        let state = wait(&c.service, |s| s["messages"][3]["role"] == "assistant").await;
        let schedules = state["schedules"].as_array().unwrap();
        if fixed {
            assert_eq!(
                schedules.len(),
                1,
                "a repeat lost the fixed Finance recipient"
            );
            assert_eq!(state["messages"][3]["body"], "Need permission.");
            assert_eq!(schedules[0]["details"]["managerId"], c.ids["Maya"]);
        } else {
            assert_eq!(schedules.len(), 2);
            assert_eq!(schedules[0]["state"], "active");
            assert_eq!(schedules[0]["details"]["time"], "10:00");
            assert!(schedules[0]["details"]["managerId"].is_null());
        }
    }
}

#[tokio::test]
async fn immediate_work_keeps_the_named_team_when_repeating_quiet_permission() {
    let service = company("responses", |body| {
        if body["instructions"].as_str().unwrap().contains("event Review") {
            return use_tool("review_result", json!({"decision":"dismiss",
                "condition":"Close quietly if unchanged.","reason":"No changes."}));
        }
        let last = body["input"].as_array().unwrap().last().unwrap();
        let mut task = json!({"title":"Traffic","instructions":"Check traffic. Close quietly if unchanged.",
            "quietWhen":"Close quietly if unchanged."});
        if last["content"] == "Have Finance check traffic. Close quietly if unchanged." {
            task["team"] = json!("Finance");
            return use_tool("ticket_assign", task);
        }
        if last["content"] == "Keep the same team for FIN-1." {
            return use_tool("ticket_read", json!({"ticketKey":"FIN-1"}));
        }
        if let Some(output) = last["output"].as_str() {
            let result: Value = serde_json::from_str(output).unwrap();
            if result["error"] == "dismissal-condition-required" {
                return reply("Need permission.");
            }
            if result["commission"]["teamSelection"] != "fixed" {
                return reply("Checked.");
            }
            task["team"] = result["commission"]["team"].clone();
            task["managerId"] = result["commission"]["managerId"].clone();
        }
        task["sourceTicketKey"] = json!("FIN-1");
        task["repeat"] = json!("Every few hours");
        task["interval"] = json!(1);
        use_tool("schedule_create", task)
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    write(&c.service, json!({"kind":"message","body":"Have Finance check traffic. Close quietly if unchanged.","zone":"UTC"})).await;
    wait(&c.service, |s| s["messages"][1]["role"] == "assistant").await;
    submit(&c, "Maya", "Traffic unchanged").await;
    wait(&c.service, |s| s["tickets"][0]["outcome"] == "dismissed").await;
    write(
        &c.service,
        json!({"kind":"message","body":"Repeat FIN-1 every hour.","zone":"UTC"}),
    )
    .await;
    let rejected = wait(&c.service, |s| s["messages"][3]["role"] == "assistant").await;
    assert_eq!(rejected["schedules"].as_array().unwrap().len(), 0);
    assert_eq!(rejected["messages"][3]["body"], "Need permission.");
    write(
        &c.service,
        json!({"kind":"message","body":"Keep the same team for FIN-1.","zone":"UTC"}),
    )
    .await;
    let saved = wait(&c.service, |s| s["messages"][5]["role"] == "assistant").await;
    assert_eq!(saved["schedules"].as_array().unwrap().len(), 1);
    assert_eq!(saved["schedules"][0]["details"]["managerId"], c.ids["Maya"]);
    assert_eq!(saved["schedules"][0]["state"], "active");
}

#[tokio::test]
async fn repeating_a_quiet_task_can_leave_team_selection_to_each_occurrence() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let dispatches = Arc::new(AtomicUsize::new(0));
    let service = company("responses", move |body| {
        let event = body["instructions"].as_str().unwrap();
        if event.contains("event Dispatch") {
            let team = if dispatches.fetch_add(1, Ordering::Relaxed) == 0 {
                "Sales"
            } else {
                "Finance"
            };
            return use_tool("ticket_assign", json!({"team":team}));
        }
        if event.contains("event Review") {
            return use_tool("review_result", json!({"decision":"dismiss",
                "condition":"Close quietly if unchanged.","reason":"No changes."}));
        }
        let input = body["input"].to_string();
        if input.contains("function_call_output") {
            if input.contains("dismissal-condition-required") {
                return reply("Need permission.");
            }
            return reply("Checked.");
        }
        let mut task = json!({"title":"Traffic","instructions":"Check traffic. Close quietly if unchanged.",
            "quietWhen":"Close quietly if unchanged."});
        // Copying the last manager must not pin a team that Root chose itself.
        let last = body["input"].as_array().unwrap().last().unwrap();
        for (key, team) in [("FIN-1","Finance"), ("SAL-1","Sales")] {
            if last["content"] == format!("Repeat {key} daily at nine.") {
                task["sourceTicketKey"] = json!(key);
                task["team"] = json!(team);
                task["repeat"] = json!("Daily");
                task["time"] = json!("09:00");
                return use_tool("schedule_create", task);
            }
        }
        if input.contains("every hour") {
            task["sourceTicketKey"] = json!("FIN-1");
            task["repeat"] = json!("Every few hours");
            task["interval"] = json!(1);
            return use_tool("schedule_create", task);
        }
        task["team"] = json!("Finance");
        task["teamSelection"] = json!("per-run");
        use_tool("ticket_assign", task)
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    write(
        &c.service,
        json!({"kind":"message","body":"Check traffic. Close quietly if unchanged.","zone":"UTC"}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Checked.").await;
    submit(&c, "Maya", "Traffic unchanged").await;
    wait(&c.service, |s| s["tickets"][0]["outcome"] == "dismissed").await;
    write(
        &c.service,
        json!({"kind":"message","body":"Repeat FIN-1 every hour.","zone":"UTC"}),
    )
    .await;
    let state = wait(&c.service, |s| s["messages"][3]["role"] == "assistant").await;
    assert_eq!(state["schedules"].as_array().unwrap().len(), 1);
    assert!(state["schedules"][0]["details"]["managerId"].is_null());
    let db = database(&c.service).await;
    due(&db).await;
    wait(&c.service, |s| s["runs"][0]["ticketKey"] == "SAL-1").await;
    let claim = c.claim("Avery", "SAL-1").await;
    c.act(
        "Avery",
        "SAL-1",
        "submit",
        json!({
            "expectedAttemptId":claim["executionAttemptId"],"result":"Traffic unchanged",
            "evidence":[{"kind":"note","body":"Checked visits"}]
        }),
    )
    .await;
    wait(&c.service, |s| s["runs"][0]["outcome"] == "dismissed").await;
    due(&db).await;
    wait(&c.service, |s| s["runs"][0]["ticketKey"] == "FIN-2").await;
    for (i, key) in ["FIN-1", "SAL-1"].into_iter().enumerate() {
        write(
            &c.service,
            json!({"kind":"message","body":format!("Repeat {key} daily at nine."),"zone":"UTC"}),
        )
        .await;
        let index = 5 + i * 2;
        let rejected = wait(&c.service, |s| s["messages"][index]["role"] == "assistant").await;
        assert_eq!(rejected["schedules"].as_array().unwrap().len(), 1, "{key}");
        assert_eq!(rejected["messages"][index]["body"], "Need permission.");
    }
}

#[tokio::test]
async fn noncanonical_time_cannot_break_the_conversation_or_pending_schedules() {
    let service = company("responses", |body| {
        let input = body["input"].to_string();
        if input.contains("function_call_output") {
            return reply(if input.contains("invalid-timing") {
                "Please confirm the time."
            } else {
                "Check the preview."
            });
        }
        let time = if input.contains("09:00") {
            "09:00"
        } else {
            "T0900"
        };
        use_tool(
            "schedule_create",
            json!({"title":"Metrics","instructions":"Check traffic","repeat":"Daily","time":time}),
        )
    })
    .await;
    for (i, text) in ["Check traffic every morning at nine.", "09:00"]
        .into_iter()
        .enumerate()
    {
        write(&service, json!({"kind":"message","zone":"UTC","body":text})).await;
        let state = wait(&service, |s| {
            s["messages"][2 * i + 1]["role"] == "assistant"
        })
        .await;
        assert_eq!(state["schedules"].as_array().unwrap().len(), i);
        if i == 0 {
            assert_eq!(state["messages"][1]["body"], "Please confirm the time.");
        } else {
            assert_eq!(state["schedules"][0]["state"], "pending");
            assert_eq!(state["schedules"][0]["details"]["time"], "09:00");
        }
    }
}

#[tokio::test]
async fn automation_never_discards_conflicting_calendar_fields() {
    let service=company("responses",|body|{
        let input=body["input"].to_string();
        if input.contains("function_call_output") {
            return reply(if input.contains("invalid-timing"){"Which timing did you mean?"}else{"Scheduled."});
        }
        let mut args=json!({"title":"Report","instructions":"Check sales","repeat":"Weekly","weekday":"Monday","time":"09:00","interval":2});
        if input.contains("daily"){
            args["repeat"]=json!("Daily");
            args.as_object_mut().unwrap().remove("interval");
        }
        use_tool("schedule_create",args)
    }).await;
    write(&service, json!({"kind":"preference","automatic":true})).await;
    for (n, prompt) in [
        "Review sales every two weeks on Monday at 09:00",
        "Actually, daily on Monday at 09:00",
    ]
    .iter()
    .enumerate()
    {
        write(
            &service,
            json!({"kind":"message","body":prompt,"zone":"UTC"}),
        )
        .await;
        let result = wait(&service, |s| {
            s["messages"][n * 2 + 1]["role"] == "assistant"
        })
        .await;
        assert_eq!(result["schedules"], json!([]));
        assert_eq!(
            result["messages"][n * 2 + 1]["body"],
            "Which timing did you mean?"
        );
    }
}

#[tokio::test]
async fn old_messages_and_runs_are_read_in_pages_and_active_work_stays_visible() {
    let service=company("responses",|body|{
        let input=body["input"].to_string();
        if input.contains("function_call_output"){return reply("Saved.")}
        if input.contains("daily"){return use_tool("schedule_create",json!({"title":"Traffic","instructions":"Check traffic","repeat":"Daily","time":"09:00"}))}
        use_tool("ticket_assign",json!({"team":"Finance","title":"Report","instructions":"Check sales"}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    for (i, body) in ["Please check sales", "Check traffic daily at 9 AM"]
        .iter()
        .enumerate()
    {
        write(
            &c.service,
            json!({"kind":"message","body":body,"zone":"UTC"}),
        )
        .await;
        wait(&c.service, |s| s["messages"][i * 2 + 1]["body"] == "Saved.").await;
    }
    let db = database(&c.service).await;
    sqlx::query(
        "WITH RECURSIVE turns(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM turns WHERE n<128)
        INSERT INTO root_turns(kind,body,zone,created,reply,finished)
        SELECT 'chat','Hello','UTC',unixepoch(),'Saved',1 FROM turns",
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::query(
        "WITH RECURSIVE times(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM times WHERE n<128)
        INSERT INTO root_turns(kind,body,zone,created,finished)
        SELECT 'dispatch',n,'UTC',unixepoch(),1 FROM times",
    )
    .execute(&db)
    .await
    .unwrap();
    // Many quiet completions can lie between two visible messages. Only the
    // recent runs and the older, still open commission belong in a live poll.
    sqlx::raw_sql(
        "INSERT INTO root_runs(schedule,due,turn,outcome,reason)
         SELECT s.id,u.body,u.id,'dismissed','Unchanged' FROM root_turns u,root_schedules s
         WHERE u.kind='dispatch';
         INSERT INTO tickets(id,ticket_key,number,company_id,issuer_id,board_id,requester_id,
                             assignee_id,kind,status,ready_ms,updated_ms,brief)
         SELECT 'history-'||r.turn,'FIN-'||(r.due+1),r.due+1,t.company_id,t.issuer_id,t.board_id,
                t.requester_id,t.assignee_id,t.kind,'done',t.ready_ms,t.updated_ms,t.brief
         FROM root_runs r,tickets t WHERE t.ticket_key='FIN-1';
         INSERT INTO root_commissions(ticket_id,turn,instructions,quiet_when,delivery,outcome,reason)
         SELECT 'history-'||turn,turn,'Check traffic','Close quietly if unchanged','Summary',
                outcome,reason FROM root_runs;",
    )
    .execute(&db)
    .await
    .unwrap();
    let latest = get(&c.service, "/api/root").await;
    assert_eq!(latest["messages"].as_array().unwrap().len(), 128);
    assert_eq!(latest["tickets"].as_array().unwrap().len(), 65);
    assert_eq!(latest["tickets"][64]["key"], "FIN-1");
    assert_eq!(latest["runs"].as_array().unwrap().len(), 64);
    assert_eq!(latest["schedules"][0]["runCount"], 128);
    let mut page = latest.clone();
    for _ in 0..2 {
        let before = page["messages"][0]["turn"].as_i64().unwrap();
        page = get(&c.service, &format!("/api/root?before={before}")).await;
        assert_eq!(
            page["messages"].as_array().unwrap().last().unwrap()["turn"],
            before - 1
        );
    }
    assert_eq!(page["messages"][0]["body"], "Please check sales");
    assert_eq!(page["hasEarlier"], false);
    let schedule = latest["schedules"][0]["id"].as_str().unwrap();
    let prior = get(
        &c.service,
        &format!("/api/root/runs?schedule={schedule}&before=65"),
    )
    .await;
    assert_eq!(prior["runs"][0]["due"], 64);
    assert_eq!(prior["runs"][63]["due"], 1);
}

#[tokio::test]
async fn reconciliation_does_not_reenable_a_paused_schedule_or_automatic_confirmation() {
    use axum::response::IntoResponse;
    use std::{
        io::Write,
        path::Path,
        process::{Command, Stdio},
        sync::atomic::{AtomicBool, Ordering},
    };
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    let gate = release.clone();
    let fail_first = std::sync::Arc::new(AtomicBool::new(true));
    let service = company_with_key("responses", &Uuid::new_v4().to_string(), move |body| {
        let event = body["instructions"].as_str().unwrap();
        if event.contains("event Review") {
            return Json(use_tool("review_result",json!({"decision":"dismiss","condition":"Close quietly if unchanged.","reason":"Sales are unchanged."}))).into_response();
        }
        if event.contains("event Dispatch") {
            return Json(use_tool("ticket_assign",json!({"team":"Finance"}))).into_response();
        }
        if body["input"].to_string().contains("function_call_output") {
            return Json(reply("Scheduled.")).into_response();
        }
        let last = &body["input"].as_array().unwrap().last().unwrap()["content"];
        if last == "Who is on duty?" || last == "Check the ledger" || (last == "Check travel daily" && fail_first.swap(false, Ordering::SeqCst)) {
            return Json(json!({"status":"failed"})).into_response();
        }
        if last == "Check travel daily" {
            return Json(use_tool("schedule_create",json!({"title":"Travel","instructions":"Check travel","repeat":"Daily","time":"11:00"}))).into_response();
        }
        if last == "Check payroll now" {
            return Json(use_tool("ticket_assign",json!({"team":"Finance","title":"Payroll","instructions":"Check payroll"}))).into_response();
        }
        if last == "Check stock daily at 09:00" {
            return Json(use_tool("schedule_create",json!({"title":"Stock","instructions":"Check stock","repeat":"Daily","time":"09:00"}))).into_response();
        }
        if last.as_str().unwrap().starts_with("Check expenses") {
            let gate = gate.clone();
            return axum::body::Body::from_stream(futures_util::stream::once(async move {
                gate.notified().await;
                let task = use_tool("schedule_create", json!({
                    "title":"Expenses","instructions":"Check expenses","repeat":"Daily","time":"10:00"
                }));
                Ok::<_, std::convert::Infallible>(task.to_string())
            })).into_response();
        }
        Json(use_tool(
            "schedule_create",
            json!({"title":"Report","instructions":"Check sales. Close quietly if unchanged.","quietWhen":"Close quietly if unchanged.","repeat":"Daily","time":"09:00"}),
        )).into_response()
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","body":"Check stock daily at 09:00","zone":"UTC"}),
    )
    .await;
    let pending = wait(&c.service, |s| s["messages"][1]["body"] == "Scheduled.").await;
    let stock = &pending["schedules"][0];
    assert_eq!(stock["state"], "pending");
    let source_id = &pending["installationId"];
    let preference = json!({"kind":"preference","automatic":true,"operationId":Uuid::new_v4(),"installationId":source_id});
    write(&c.service, preference.clone()).await;
    write(
        &c.service,
        json!({"kind":"message","body":"Check sales daily at 09:00. Close quietly if unchanged.","zone":"UTC"}),
    )
    .await;
    wait(&c.service, |s| s["messages"][3]["body"] == "Scheduled.").await;
    due(&database(&c.service).await).await;
    wait(&c.service, |s| s["tickets"][0]["key"] == "FIN-1").await;
    submit(&c, "Maya", "No change").await;
    let state = wait(&c.service, |s| s["runs"][0]["outcome"] == "dismissed").await;
    let mut service = c.service;
    let base = service.directory.path().to_path_buf();
    let config = base.join("config.yaml");
    let temp = tempfile::tempdir().unwrap();
    let restored_dir = tempfile::tempdir_in(temp.path()).unwrap();
    let restored = restored_dir.path().to_path_buf();
    let snapshot = temp.path().join("snapshot");
    let report = temp.path().join("report.json");
    let replacement = Uuid::new_v4().to_string();
    let run = |action: &str, dir: &Path, args: &[&str], auth: bool| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_hive"))
            .args([action, "--config"])
            .arg(&config)
            .arg("--data-dir")
            .arg(dir)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        if auth {
            writeln!(child.stdin.take().unwrap(), "{replacement}").unwrap();
        }
        let result = child.wait_with_output().unwrap();
        assert!(result.status.success(), "recovery command failed: {action}");
        if result.stdout.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&result.stdout).unwrap()
        }
    };
    // Both errors are retryable at backup time. Only one later creates work.
    async fn failed_turn(service: &Service, text: &str) -> Value {
        let accepted = write(service, json!({"kind":"message","body":text,"zone":"UTC"})).await;
        let index = accepted["messages"].as_array().unwrap().len() - 1;
        let failed = wait(service, |s| s["messages"][index]["role"] == "error").await;
        failed["messages"][index].clone()
    }
    let unrelated = failed_turn(&service, "Who is on duty?").await;
    let travel = failed_turn(&service, "Check travel daily").await;
    // Root has accepted these three requests, but none has a receipt yet.
    for text in [
        "Check expenses daily at 10:00",
        "Check expenses again daily at 10:00",
        "Check payroll now",
    ] {
        write(&service, json!({"kind":"message","body":text,"zone":"UTC"})).await;
    }
    let manifest = run(
        "backup",
        &base,
        &["--output", snapshot.to_str().unwrap()],
        false,
    );
    release.notify_one();
    let active = wait(&service, |s| s["schedules"].as_array().unwrap().len() == 3).await;
    write(
        &service,
        json!({"kind":"schedule","action":"pause","version":1,"id":active["schedules"][0]["id"]}),
    )
    .await;
    write(&service, json!({"kind":"preference","automatic":false})).await;
    release.notify_one();
    let draft = wait(&service, |s| s["schedules"][0]["state"] == "pending").await;
    write(
        &service,
        json!({"kind":"schedule","action":"cancel","version":1,"id":draft["schedules"][0]["id"]}),
    )
    .await;
    wait(&service, |s| {
        s["messages"].as_array().unwrap().last().unwrap()["receipt"]["ticketKey"] == "FIN-2"
    })
    .await;
    // This tab lost its Retry before the command reached the source.
    let ledger = failed_turn(&service, "Check the ledger").await;
    let mut unsent = retry(&ledger);
    unsent["operationId"] = json!(Uuid::new_v4());
    unsent["installationId"] = source_id.clone();
    // The owner edited the draft on the source, then clicked Confirm offline.
    let mut details = stock["details"].clone();
    details["time"] = json!("17:00");
    let edited = write(
        &service,
        json!({"kind":"schedule","action":"edit","id":stock["id"],
        "version":stock["version"],"details":details}),
    )
    .await;
    let evening = edited["schedules"].as_array().unwrap().last().unwrap();
    assert_eq!(evening["state"], "pending");
    assert_eq!(evening["details"]["time"], "17:00");
    let offline_confirm = json!({"kind":"schedule","action":"confirm","id":evening["id"],
        "version":evening["version"],"operationId":Uuid::new_v4(),"installationId":source_id});
    // This request arrived entirely after the backup. Its tab lost the reply.
    let lost = json!({"kind":"message","body":"Check payroll now","zone":"UTC","operationId":Uuid::new_v4(),"installationId":source_id});
    write(&service, lost.clone()).await;
    wait(&service, |s| {
        s["messages"].as_array().unwrap().last().unwrap()["receipt"]["ticketKey"] == "FIN-3"
    })
    .await;
    write(&service, retry(&travel)).await;
    let travel_preview = |s: &Value| {
        s["schedules"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["turn"] == travel["turn"])
            .cloned()
    };
    let retried = wait(&service, |s| travel_preview(s).is_some()).await;
    let trip = travel_preview(&retried).unwrap();
    assert_eq!(trip["state"], "pending");
    write(
        &service,
        json!({"kind":"schedule","action":"cancel","version":trip["version"],"id":trip["id"]}),
    )
    .await;
    write(
        &service,
        json!({"kind":"schedule","action":"pause","version":1,"id":state["schedules"][0]["id"]}),
    )
    .await;
    service.stop();
    let snapshot_args = [
        "--input",
        snapshot.to_str().unwrap(),
        "--manifest-sha256",
        manifest["manifestSha256"].as_str().unwrap(),
    ];
    let source = run(
        "source-report",
        &base,
        &[&snapshot_args[..], &["--output", report.to_str().unwrap()]].concat(),
        false,
    );
    run("restore", &restored, &snapshot_args, false);
    let updated = std::fs::read_to_string(&config)
        .unwrap()
        .replace(test_password(), &replacement);
    std::fs::write(&config, updated).unwrap();
    run("recover-owner", &restored, &[], true);
    let digest = source["reportSha256"].as_str().unwrap();
    run(
        "reconcile",
        &restored,
        &[
            "--report",
            report.to_str().unwrap(),
            "--report-sha256",
            digest,
            "--source-isolated",
            "--effects-settled",
            "--confirm-access",
        ],
        true,
    );
    run("resume", &restored, &["--report-sha256", digest], true);
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new().filename(restored.join("hive.sqlite3")),
    )
    .await
    .unwrap();
    let result = sqlx::query_as::<_, (bool, bool, String, Option<i64>)>(
        "SELECT paused,automatic,state,due FROM hive_runtime,root_preferences,root_schedules WHERE id=?",
    )
    .bind(state["schedules"][0]["id"].as_str().unwrap())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(result, (false, false, "pending".into(), None));
    let prevented = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM root_turns WHERE kind='chat' AND body LIKE 'Check expenses%'
         AND finished AND reply IS NOT NULL AND error IS NULL",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        prevented, 2,
        "recovery must prevent replay before Root restarts"
    );
    let settled = sqlx::query_as::<_, (String, bool, bool, bool)>(
        "SELECT body,finished,error IS NULL,reply IS NOT NULL FROM root_turns
         WHERE kind='chat' AND body IN ('Check payroll now','Check travel daily','Who is on duty?')
         ORDER BY body",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        settled,
        vec![
            ("Check payroll now".into(), true, true, true),
            ("Check travel daily".into(), true, true, true),
            ("Who is on duty?".into(), true, false, false),
        ]
    );
    pool.close().await;
    let mut recovered = Service::unstarted();
    recovered.directory = restored_dir;
    recovered
        .restart_configured(&Default::default(), None, Some(&config))
        .await;
    recovered
        .post("/api/sign-in", json!({"password":replacement}))
        .await
        .error_for_status()
        .unwrap();
    let preview = get(&recovered, "/api/root").await;
    assert_ne!(preview["installationId"], *source_id);
    assert_eq!(preview["schedules"].as_array().unwrap().len(), 2);
    let morning = &preview["schedules"][1];
    assert_eq!(morning["id"], evening["id"]);
    assert_eq!(morning["version"], evening["version"]);
    assert_eq!(morning["details"]["time"], "09:00");
    assert_eq!(morning["state"], "pending");
    let rejected = post_command(&recovered, offline_confirm).await;
    assert_eq!(rejected.status(), 409, "17:00 confirmation activated 09:00");
    assert_eq!(
        rejected.json::<Value>().await.unwrap()["code"],
        "installation-changed"
    );
    assert_eq!(get(&recovered, "/api/root").await["schedules"][1], *morning);
    // A receipt in the backup still settles normally without repeating its write.
    assert_eq!(write(&recovered, preference).await["automatic"], false);
    let replay = post_command(&recovered, lost.clone()).await;
    assert_eq!(replay.status(), 409);
    assert_eq!(
        replay.json::<Value>().await.unwrap()["code"],
        "operation-before-restore"
    );
    let unchanged = get(&recovered, "/api/root").await;
    assert_eq!(unchanged["messages"], preview["messages"]);
    assert_eq!(unchanged["tickets"], preview["tickets"]);
    assert!(
        !std::fs::read_to_string(&report)
            .unwrap()
            .contains("Check payroll now")
    );
    // The first new turn reuses the ledger request's number. The saved Retry
    // must leave this unrelated failure untouched, even after signing back in.
    let payroll = failed_turn(&recovered, "Review payroll").await;
    assert_eq!(ledger["turn"], payroll["turn"]);
    assert_ne!(ledger["failureId"], payroll["failureId"]);
    let wrong = post_command(&recovered, unsent).await;
    assert_eq!(wrong.status(), 409, "Retry reopened a different request");
    let after = get(&recovered, "/api/root").await;
    assert_eq!(after["messages"].as_array().unwrap().last(), Some(&payroll));
    // The restored provider is disabled. An explicit retry fails again on
    // the same turn. Its receipt may be replayed, but the old selection may not.
    let mut selected = retry(&payroll);
    selected["operationId"] = json!(Uuid::new_v4());
    write(&recovered, selected.clone()).await;
    let failed_again = wait(&recovered, |s| {
        s["messages"].as_array().unwrap().last().unwrap()["role"] == "error"
    })
    .await;
    let latest = failed_again["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(latest["turn"], payroll["turn"]);
    assert_ne!(latest["failureId"], payroll["failureId"]);
    assert_eq!(
        write(&recovered, selected).await["messages"],
        failed_again["messages"]
    );
    assert_eq!(
        post_command(&recovered, retry(&payroll)).await.status(),
        409
    );
    let stale = post_command(&recovered, retry(&travel)).await;
    assert_eq!(stale.status(), 409);
    write(&recovered, retry(&unrelated)).await;
    assert!(
        preview["messages"]
            .to_string()
            .contains("was not recreated")
    );
    let item = &preview["schedules"][0];
    assert_eq!(item["state"], "pending");
    assert_eq!(item["runCount"], 1);
    assert_eq!(preview["runs"][0]["reason"], "Sales are unchanged.");
    write(
        &recovered,
        json!({"kind":"schedule","action":"cancel","id":item["id"],"version":item["version"]}),
    )
    .await;
    let cancelled = get(&recovered, "/api/root").await;
    assert_eq!(cancelled["schedules"][0]["state"], "cancelled");
    assert_eq!(cancelled["schedules"][0]["runCount"], 1);
    assert_eq!(cancelled["runs"], preview["runs"]);
    let confirmed = write(
        &recovered,
        json!({"kind":"schedule","action":"confirm",
        "id":morning["id"],"version":morning["version"]}),
    )
    .await;
    assert_eq!(confirmed["schedules"][1]["state"], "active");
    let mut fresh = lost;
    fresh["operationId"] = json!(Uuid::new_v4());
    fresh["installationId"] = preview["installationId"].clone();
    let accepted = write(&recovered, fresh).await;
    assert_eq!(
        accepted["messages"].as_array().unwrap().len(),
        cancelled["messages"].as_array().unwrap().len() + 2
    );
}

#[tokio::test]
async fn failed_instructions_stay_in_chat_but_only_an_explicit_retry_activates_them() {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    let first = Arc::new(AtomicBool::new(true));
    let service = company("responses", move |body| {
        if first.swap(false, Ordering::SeqCst) {
            return json!({"status":"failed"});
        }
        let input = body["input"].to_string();
        if input.contains("function_call_output") {
            return reply("Assigned.");
        }
        if input.contains("Check payroll") {
            return use_tool(
                "ticket_assign",
                json!({"title":"Payroll","team":"Finance","instructions":"Check payroll"}),
            );
        }
        reply("I am Root.")
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","body":"Check payroll with Finance.","zone":"UTC"}),
    )
    .await;
    let failed = wait(&c.service, |s| s["messages"][1]["role"] == "error").await;
    write(
        &c.service,
        json!({"kind":"message","body":"Who are you?","zone":"UTC"}),
    )
    .await;
    let next = wait(&c.service, |s| s["messages"][3]["role"] == "assistant").await;
    assert_eq!(next["tickets"], json!([]));
    assert_eq!(next["messages"][3]["body"], "I am Root.");
    assert_eq!(next["messages"][1]["role"], "error");
    write(&c.service, retry(&failed["messages"][1])).await;
    let retried = wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    assert_eq!(retried["tickets"].as_array().unwrap().len(), 1);
    assert_eq!(retried["tickets"][0]["key"], "FIN-1");
}

#[tokio::test]
async fn hosted_usage_is_confirmed_per_exchange_for_both_protocols_and_never_invented() {
    for protocol in ["messages", "responses"] {
        let service=company(protocol, move |body|{
            let messages=protocol=="messages";
            let mut value=if messages {json!({"type":"message","role":"assistant","stop_reason":"end_turn","content":[{"type":"text","text":"Done."}]})} else {reply("Done.")};
            let text=body[if messages{"messages"}else{"input"}].as_array().unwrap().last().unwrap()["content"].as_str().unwrap();
            if text=="With usage" {
                value["usage"]=if messages {json!({"input_tokens":11,"cache_read_input_tokens":3,"cache_creation_input_tokens":2,"output_tokens":8})}
                    else {json!({"input_tokens":16,"input_tokens_details":{"cached_tokens":3},"output_tokens":8,"output_tokens_details":{"reasoning_tokens":2},"total_tokens":24})};
            } else if text=="Malformed usage" {
                value["usage"]=json!({"input_tokens":-1,"output_tokens":42,"total_tokens":41});
            }
            value
        }).await;
        for (i, body) in ["With usage", "No usage", "Malformed usage"]
            .iter()
            .enumerate()
        {
            write(&service, json!({"kind":"message","body":body,"zone":"UTC"})).await;
            wait(&service, |s| s["messages"][i * 2 + 1]["body"] == "Done.").await;
        }
        let db = database(&service).await;
        let rows = sqlx::query_as::<_, (String, i64, Option<sqlx::types::Json<Value>>)>(
            "SELECT id,turn,usage FROM root_exchanges ORDER BY turn",
        )
        .fetch_all(&db)
        .await
        .unwrap();
        assert_eq!(rows.len(), 3);
        let logs = service.logs();
        let (id, turn, usage) = &rows[0];
        let usage = &usage.as_ref().unwrap().0;
        assert_eq!(usage["inputTokens"], 16);
        assert_eq!(usage["outputTokens"], 8);
        assert_eq!(usage["cacheRead"], 3);
        assert_eq!(
            usage["cacheWrite"],
            if protocol == "messages" { 2 } else { 0 }
        );
        assert_eq!(
            usage["reasoningTokens"],
            if protocol == "messages" { 0 } else { 2 }
        );
        assert_eq!(*turn, 1);
        assert!(logs.lines().any(|l| l.contains(id)
            && l.contains("inputTokens")
            && l.contains("outputTokens")
            && l.contains("confirmed")));
        for (missing, _, receipt) in &rows[1..] {
            assert!(receipt.is_none());
            assert!(
                logs.lines()
                    .any(|l| l.contains(missing) && l.contains("incomplete"))
            );
        }
    }
}

#[tokio::test]
async fn timing_edits_cannot_convert_a_model_brief_to_owner_permission_or_lose_a_quote() {
    let service=company("responses",|body|{
        if body["input"].to_string().contains("function_call_output") {return reply("Scheduled.");}
        let mut args=json!({"title":"Sales","instructions":"Check sales. Close quietly if unchanged.\n",
            "repeat":"Daily","time":"09:00"});
        if body["input"].to_string().contains("Close quietly") {
            args["quietWhen"]=json!("Close quietly if unchanged.");
        }
        use_tool("schedule_create",args)
    }).await;
    write(&service, json!({"kind":"preference","automatic":true})).await;
    let db = database(&service).await;
    for (i, text) in [
        "Check sales daily at nine.",
        "Check sales daily at nine. Close quietly if unchanged.",
    ]
    .into_iter()
    .enumerate()
    {
        write(&service, json!({"kind":"message","body":text,"zone":"UTC"})).await;
        let state = wait(&service, |s| {
            s["messages"][2 * i + 1]["body"] == "Scheduled."
        })
        .await;
        let item = &state["schedules"][0];
        let mut details = item["details"].clone();
        let expected = if i == 0 {
            Value::Null
        } else {
            json!("Close quietly if unchanged.")
        };
        assert_eq!(details["quietWhen"], expected);
        details["instructions"] = json!(details["instructions"].as_str().unwrap().trim());
        details["time"] = json!("10:00");
        let edited=write(&service,json!({"kind":"schedule","id":item["id"],"action":"edit","version":item["version"],"details":details})).await;
        assert_eq!(edited["schedules"][0]["details"]["quietWhen"], expected);
        let owner: bool = sqlx::query_scalar("SELECT owner_edited FROM root_schedules WHERE id=?")
            .bind(item["id"].as_str().unwrap())
            .fetch_one(&db)
            .await
            .unwrap();
        assert!(
            !owner,
            "A clock edit cannot authorize a model-written quiet condition"
        );
    }
}

#[tokio::test]
async fn owner_edits_can_add_change_and_revoke_quiet_instructions_for_later_runs() {
    let service=company("responses",|body|{
        let input=body["input"].to_string();
        let system=body["instructions"].as_str().unwrap();
        if system.contains("event Review"){
            if input.contains("dismissal-condition-required") || input.contains("Report every result.") {
                return use_tool("review_result",json!({"decision":"deliver","reason":"Reported."}));
            }
            let condition=if input.contains("below 5%") {"Close quietly below 5%."}else{"Close quietly if unchanged."};
            return use_tool("review_result",json!({"decision":"dismiss","condition":condition,"reason":"No change."}));
        }
        if system.contains("event Dispatch"){
            let mut args=json!({"team":"Finance","quietWhen":"Close quietly if unchanged."});
            if input.contains("below 5%") {args["quietWhen"]=json!("Close quietly below 5%.");}
            if input.contains("dismissal-condition-required") {args=json!({"team":"Finance"});}
            return use_tool("ticket_assign",args);
        }
        if input.contains("function_call_output"){return reply("Scheduled.");}
        use_tool("schedule_create",json!({"title":"Traffic","instructions":"Check traffic.","repeat":"Daily","time":"11:00"}))
    }).await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(&c.service, json!({"kind":"preference","automatic":true})).await;
    write(
        &c.service,
        json!({"kind":"message","body":"Check traffic daily at 11:00","zone":"UTC"}),
    )
    .await;
    let mut state = wait(&c.service, |s| s["messages"][1]["body"] == "Scheduled.").await;
    let db = database(&c.service).await;
    for (i, (instruction, outcome)) in [
        ("Close quietly if unchanged.", "dismissed"),
        ("Close quietly below 5%.", "dismissed"),
        ("Report every result.", "summary"),
    ]
    .iter()
    .enumerate()
    {
        let item = &state["schedules"][0];
        let mut details = item["details"].clone();
        details["instructions"] = json!(format!("Check traffic. {instruction}"));
        let edit = write(&c.service,json!({"kind":"schedule","action":"edit","id":item["id"],"version":item["version"],"details":details})).await;
        assert_eq!(
            edit["schedules"][0]["details"]["instructions"],
            details["instructions"]
        );
        due(&db).await;
        let key = format!("FIN-{}", i + 1);
        wait(&c.service, |s| s["tickets"][0]["key"] == key).await;
        let claim = c.claim("Maya", &key).await;
        c.act("Maya",&key,"submit",json!({"expectedAttemptId":claim["executionAttemptId"],"result":"Unchanged","evidence":[{"kind":"note","body":"Zero change"}]})).await;
        state = wait(&c.service, |s| {
            s["runs"][0]["outcome"] == "dismissed" || s["runs"][0]["outcome"] == "summary"
        })
        .await;
        assert_eq!(state["runs"][0]["outcome"], *outcome);
        let saved: Option<String> =
            sqlx::query_scalar("SELECT quiet_when FROM root_commissions WHERE turn=?")
                .bind(state["tickets"][0]["turn"].as_i64().unwrap())
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!(saved.as_deref(), (i < 2).then_some(*instruction));
    }
}

#[tokio::test]
async fn approved_cross_team_answer_invalidates_a_held_root_review() {
    use axum::response::IntoResponse;
    let (observed, mut contexts) = tokio::sync::mpsc::unbounded_channel();
    let (release, gate) = tokio::sync::watch::channel(false);
    let service = company_with_key("responses", &Uuid::new_v4().to_string(), move |body| {
        if body["instructions"]
            .as_str()
            .unwrap()
            .contains("event Review")
        {
            let context = body["input"][0]["content"].as_str().unwrap().to_owned();
            let decision = if context.contains("Three refunds") {
                json!({"decision":"changes","reason":"Include the three refunds."})
            } else {
                json!({"decision":"deliver","reason":"No refunds."})
            };
            observed.send(context).unwrap();
            let mut gate = gate.clone();
            return axum::body::Body::from_stream(futures_util::stream::once(async move {
                gate.wait_for(|ready| *ready).await.unwrap();
                Ok::<_, std::convert::Infallible>(use_tool("review_result", decision).to_string())
            }))
            .into_response();
        }
        if body["input"].to_string().contains("function_call_output") {
            return Json(reply("Assigned.")).into_response();
        }
        Json(use_tool(
            "ticket_assign",
            json!({"team":"Finance","title":"Balance",
            "instructions":"Check this quarter's balance."}),
        ))
        .into_response()
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check this quarter's balance."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    let finance = c.claim("Maya", "FIN-1").await;
    let request = c
        .act(
            "Maya",
            "FIN-1",
            "question",
            json!({
                "targetAgentId":c.ids["Ada"],"questionPrompt":"Any refunds?","blocking":false,
                "expectedAttemptId":finance["executionAttemptId"]
            }),
        )
        .await;
    let key = request["questionTicketKey"].as_str().unwrap();
    c.handoff("Avery", key, "Ada").await;
    let claim = c.claim("Ada", key).await;
    let draft = c
        .act(
            "Ada",
            key,
            "submit",
            json!({"expectedAttemptId":claim["executionAttemptId"],
        "result":"Three refunds","evidence":[{"kind":"note","body":"PRIVATE_EVIDENCE"}]}),
        )
        .await;
    let mut approval = json!({"expectedRevisionId":draft["revisionId"],"expectedRevisionNumber":1});
    let review = c.act("Avery", key, "review_start", approval.clone()).await;
    c.act(
        "Maya",
        "FIN-1",
        "submit",
        json!({"expectedAttemptId":finance["executionAttemptId"],
        "result":"No refunds.","evidence":[{"kind":"note","body":"Quarterly balance"}]}),
    )
    .await;
    let before = tokio::time::timeout(std::time::Duration::from_secs(8), contexts.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(!before.contains("Three refunds") && !before.contains("PRIVATE_EVIDENCE"));
    approval["expectedReviewAttemptId"] = review["executionAttemptId"].clone();
    approval["decision"] = json!("approve");
    c.act("Avery", key, "review_decide", approval).await;
    assert_eq!(
        c.get("Maya", "FIN-1").await["deliveries"][0]["answer"],
        "Three refunds"
    );
    release.send(true).unwrap();
    let stale = wait(&c.service, |s| !s["messages"][2].is_null()).await;
    assert_eq!(stale["tickets"][0]["status"], "in-review");
    assert_eq!(stale["messages"][2]["body"], "stale-revision");
    write(&c.service, retry(&stale["messages"][2])).await;
    let after = tokio::time::timeout(std::time::Duration::from_secs(8), contexts.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(after.contains("Any refunds?") && after.contains("Three refunds"));
    assert!(!after.contains("PRIVATE_EVIDENCE"));
    let changed = wait(&c.service, |s| s["tickets"][0]["status"] == "todo").await;
    assert_eq!(
        changed["tickets"][0]["reason"],
        "Include the three refunds."
    );
    assert_eq!(changed["messages"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn review_retry_uses_the_direction_received_since_the_original_attempt() {
    let service = company("responses", |body| {
        let system = body["instructions"].as_str().unwrap();
        let input = &body["input"];
        let text = input.to_string();
        if system.contains("event Clarification") {
            return reply("Which quarter?");
        }
        if system.contains("event Review") {
            if text.contains("Use Q3") {
                return use_tool(
                    "review_result",
                    json!({"decision":"changes","reason":"Use Q3, as confirmed."}),
                );
            }
            return reply("No decision.");
        }
        if text.contains("Use Q3") {
            if text.contains("function_call_output") {
                return reply("Answered.");
            }
            let receipt: Value = serde_json::from_str(
                input[2]["content"]
                    .as_str()
                    .unwrap()
                    .split_once("[Hive receipt ")
                    .unwrap()
                    .1
                    .trim_end_matches(']'),
            )
            .unwrap();
            return use_tool(
                "clarification_answer",
                json!({"clarificationId":receipt["clarificationId"],"answer":"Use Q3"}),
            );
        }
        if text.contains("function_call_output") {
            return reply("Assigned.");
        }
        use_tool(
            "ticket_assign",
            json!({"team":"Finance","title":"Revenue","instructions":"Check quarterly revenue."}),
        )
    })
    .await;
    let org = get(&service, "/api/organization").await;
    let c = workflow::Company::with_teams(service, org["snapshot"].clone()).await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Check revenue."}),
    )
    .await;
    wait(&c.service, |s| s["messages"][1]["body"] == "Assigned.").await;
    let claim = c.claim("Maya", "FIN-1").await;
    c.act("Maya","FIN-1","clarify",json!({"question":"Which quarter?","routeKind":"brief","blocking":false,"expectedAttemptId":claim["executionAttemptId"]})).await;
    wait(&c.service, |s| s["messages"][2]["body"] == "Which quarter?").await;
    c.act("Maya","FIN-1","submit",json!({"expectedAttemptId":claim["executionAttemptId"],"result":"Q2 was flat.","evidence":[{"kind":"note","body":"Q2 ledger"}]})).await;
    let failed = wait(&c.service, |s| {
        s["messages"][3]["body"] == "action-required"
    })
    .await;
    write(
        &c.service,
        json!({"kind":"message","zone":"UTC","body":"Use Q3"}),
    )
    .await;
    wait(&c.service, |s| s["messages"][5]["body"] == "Answered.").await;
    write(&c.service, retry(&failed["messages"][3])).await;
    let retried = wait(&c.service, |s| {
        s["tickets"][0]["status"] == "todo" || s["messages"][3]["role"] == "error"
    })
    .await;
    assert_eq!(retried["tickets"][0]["status"], "todo");
    assert_eq!(retried["tickets"][0]["reason"], "Use Q3, as confirmed.");
}

#[tokio::test]
async fn withdrawing_access_at_exchange_admission_prevents_private_provider_dispatch() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let calls = Arc::new(AtomicUsize::new(0));
    let received = calls.clone();
    let service = company("responses", move |_| {
        received.fetch_add(1, Ordering::SeqCst);
        reply("Unexpected dispatch.")
    })
    .await;
    let db = database(&service).await;
    // Commit the same denial as the owner's Off command precisely as the
    // admission write completes, before the HTTP exchange can start.
    sqlx::query(
        "CREATE TRIGGER disable_root_at_admission AFTER INSERT ON root_exchanges BEGIN
        UPDATE portable_bindings SET enabled=0;
        UPDATE hive_runtime SET revision=revision+1;
    END;",
    )
    .execute(&db)
    .await
    .unwrap();
    write(
        &service,
        json!({"kind":"message","body":"Private ledger question.","zone":"UTC"}),
    )
    .await;
    let finished = wait(&service, |s| s["messages"][1]["role"] != "pending").await;
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert_eq!(finished["messages"][1]["body"], "stale-revision");
}

#[tokio::test]
async fn timing_clarification_cannot_silently_drop_a_requested_quiet_condition() {
    let service = company("responses", |body| {
        let inputs = body["input"].as_array().unwrap();
        let current = inputs.iter().rfind(|v| v["role"] == "user").unwrap();
        if current["content"].as_str().unwrap().starts_with("Every Monday") {
            return reply("What time?");
        }
        let mut args = json!({"title":"Ledger","instructions":"Review invoices. Close quietly if unchanged.",
            "quietWhen":"Close quietly if unchanged.","repeat":"Weekly","weekday":"Monday","time":"09:00"});
        if let Some(last) = inputs.iter().rfind(|v| v["type"] == "function_call_output") {
            if !last["output"].as_str().unwrap().contains("dismissal-condition-required") {
                return reply("Scheduled.");
            }
            // A provider might retry by stripping a rejected permission.
            args.as_object_mut().unwrap().remove("quietWhen");
        }
        use_tool("schedule_create", args)
    })
    .await;
    write(&service, json!({"kind":"preference","automatic":true})).await;
    for (i, text) in [
        "Every Monday review invoices. Close quietly if unchanged.",
        "9 AM.",
        "Close quietly if unchanged.",
    ]
    .into_iter()
    .enumerate()
    {
        write(&service, json!({"kind":"message","zone":"UTC","body":text})).await;
        let state = wait(&service, |s| {
            s["messages"][2 * i + 1]["role"] == "assistant"
        })
        .await;
        if i < 2 {
            assert_eq!(state["schedules"], json!([]));
            assert_eq!(state["tickets"], json!([]));
            if i == 1 {
                assert!(
                    state["messages"][3]["body"]
                        .as_str()
                        .unwrap()
                        .contains("repeat")
                );
            }
        } else {
            assert_eq!(state["schedules"].as_array().unwrap().len(), 1);
            let item = &state["schedules"][0];
            assert_eq!(item["state"], "active");
            assert_eq!(item["details"]["time"], "09:00");
            assert_eq!(item["details"]["quietWhen"], "Close quietly if unchanged.");
        }
    }
}
