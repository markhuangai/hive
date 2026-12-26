mod support;

use rmcp::{
    ServiceExt,
    model::{CallToolRequestParams, ClientConfig, ProtocolVersion},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Value, json};
use support::{Service, test_password};

#[tokio::test]
async fn mcp_setup_is_visible_in_browser_and_survives_restart() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":test_password()}))
            .await
            .status(),
        200
    );
    let mint_id = uuid::Uuid::new_v4().to_string();
    let minted = service
        .client
        .post(service.url("/api/credential"))
        .header("Origin", &service.base)
        .header("x-operation-id", &mint_id)
        .json(&json!({"operationId":mint_id}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let token = minted["token"].as_str().unwrap();
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(service.url("/mcp")).auth_header(token),
    );
    let mcp = ClientConfig::default()
        .with_protocol_version(ProtocolVersion::V_2025_11_25)
        .serve(transport)
        .await
        .unwrap();
    let operation = uuid::Uuid::new_v4().to_string();
    let arguments =
        json!({"operationId":operation,"companyName":"Northstar Studio","rootManagerName":"Rowan"})
            .as_object()
            .unwrap()
            .clone();
    for name in ["companyName", "rootManagerName"] {
        let mut missing = arguments.clone();
        missing.remove(name);
        assert!(
            mcp.call_tool(CallToolRequestParams::new("company_setup").with_arguments(missing))
                .await
                .is_err()
        );
    }
    let setup = mcp
        .call_tool(CallToolRequestParams::new("company_setup").with_arguments(arguments.clone()))
        .await
        .expect("owner must initialize a company through MCP")
        .structured_content
        .unwrap();
    let http_replay = service
        .post("/api/company", Value::Object(arguments.clone()))
        .await;
    assert_eq!(http_replay.status(), 200);
    let request_id = http_replay.headers()["x-operation-id"]
        .to_str()
        .unwrap()
        .to_owned();
    let mut changed = arguments.clone();
    changed.insert("companyName".into(), json!("Other"));
    assert!(
        mcp.call_tool(CallToolRequestParams::new("company_setup").with_arguments(changed))
            .await
            .is_err()
    );
    let replay = mcp
        .call_tool(CallToolRequestParams::new("company_setup").with_arguments(arguments))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(replay["company"]["id"], setup["company"]["id"]);
    assert_eq!(
        replay["organization"]["rootAgentId"],
        setup["organization"]["rootAgentId"]
    );
    assert_eq!(
        replay["organization"]["boardId"],
        setup["organization"]["boardId"]
    );
    assert_eq!(setup["organization"]["boards"][0]["prefix"], "NS");
    mcp.cancel().await.unwrap();
    service.restart().await;
    let identity = service
        .client
        .get(service.url("/api/identity"))
        .send()
        .await
        .unwrap();
    assert_eq!(identity.status(), 200);
    assert_eq!(
        identity.json::<Value>().await.unwrap()["company"]["id"],
        setup["company"]["id"]
    );
    assert!(service.log_dir().exists());
    assert!(
        service
            .logs()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .any(|e| e["operationId"] == request_id
                && e["event"] == "completed"
                && e["committed"] == false
                && e["reason"] == "setup-replayed")
    );
}

#[tokio::test]
async fn organization_edits_and_agent_directory_share_persisted_state() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":test_password()}))
            .await
            .status(),
        200
    );
    let setup_id = uuid::Uuid::new_v4().to_string();
    let setup = service.post("/api/company", json!({"operationId":setup_id,"companyName":"Northstar Studio","rootManagerName":"Rowan"})).await;
    assert_eq!(setup.status(), 200);
    let setup = setup.json::<Value>().await.unwrap();
    let root = setup["organization"]["rootAgentId"]
        .as_str()
        .unwrap()
        .to_owned();
    let maya = format!("agent-{}", uuid::Uuid::new_v4());
    let dana = format!("agent-{}", uuid::Uuid::new_v4());
    let ben = format!("agent-{}", uuid::Uuid::new_v4());
    let bea = format!("agent-{}", uuid::Uuid::new_v4());
    let sales = json!({"kind":"team","agentId":format!("agent-{}",uuid::Uuid::new_v4()),"managerId":root,"teamName":"Sales","prefix":"SAL","name":"Avery","role":"Private sales instructions","responsibilities":"Sales"});
    let edits = [
        sales.clone(),
        json!({"kind":"team","agentId":maya,"managerId":root,"teamName":"Finance","prefix":"FIN","name":"Maya","role":"Private manager instructions","responsibilities":"Finance"}),
        json!({"kind":"team","agentId":dana,"managerId":maya,"teamName":"Billing","prefix":"BIL","name":"Dana","role":"Private billing instructions","responsibilities":"Invoices"}),
        json!({"kind":"sme","agentId":ben,"managerId":maya,"name":"Ben","role":"Private Ben instructions","responsibilities":"Invoices, tax"}),
        json!({"kind":"sme","agentId":bea,"managerId":maya,"name":"Bea","role":"Private Bea instructions","responsibilities":"Invoices, tax"}),
        json!({"kind":"profile","agentId":ben,"managerId":maya,"role":"Private Ben instructions","responsibilities":"Invoices, tax","scale":2}),
    ];
    for (revision, change) in edits.into_iter().enumerate() {
        let response = service
            .post(
                "/api/organization",
                json!({"expectedRevision":revision,"change":change}),
            )
            .await;
        assert_eq!(response.status(), 200, "organization edit must succeed");
        assert_eq!(
            response.json::<Value>().await.unwrap()["organization"]["orgRevision"],
            revision + 1
        );
    }
    let mut duplicate = sales.clone();
    duplicate["agentId"] = json!(format!("agent-{}", uuid::Uuid::new_v4()));
    for (revision, reason) in [(5, "stale-revision"), (6, "prefix-taken")] {
        let refused = service
            .post(
                "/api/organization",
                json!({"expectedRevision":revision,"change":duplicate}),
            )
            .await;
        assert_eq!(refused.status(), 409);
        assert_eq!(refused.json::<Value>().await.unwrap()["code"], reason);
    }
    let cycle = service.post("/api/organization", json!({"expectedRevision":6,"change":{
        "kind":"profile","agentId":maya,"managerId":dana,"role":"Private manager instructions","responsibilities":"Finance"
    }})).await;
    assert_eq!(cycle.status(), 409);
    let cancelled = json!({"agentId":ben,"operationId":uuid::Uuid::new_v4()});
    let settled = service
        .post("/api/credential/settle", cancelled.clone())
        .await;
    assert_eq!(
        settled.json::<Value>().await.unwrap()["outcome"],
        "cancelled"
    );
    assert_eq!(
        service
            .post("/api/agent-credential", cancelled)
            .await
            .status(),
        409
    );
    let credential_id = uuid::Uuid::new_v4().to_string();
    let minted = service
        .post(
            "/api/agent-credential",
            json!({"agentId":ben,"operationId":credential_id}),
        )
        .await;
    assert_eq!(minted.status(), 200);
    let minted = minted.json::<Value>().await.unwrap();
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(service.url("/mcp"))
            .auth_header(minted["token"].as_str().unwrap()),
    );
    let mcp = ClientConfig::default()
        .with_protocol_version(ProtocolVersion::V_2025_11_25)
        .serve(transport)
        .await
        .unwrap();
    for tool in ["directory", "identity"] {
        let args = json!({"agentId":bea}).as_object().unwrap().clone();
        assert!(
            mcp.call_tool(CallToolRequestParams::new(tool).with_arguments(args))
                .await
                .is_err()
        );
    }
    assert!(
        mcp.call_tool(CallToolRequestParams::new("organization_read"))
            .await
            .is_err()
    );
    let directory = mcp
        .call_tool(CallToolRequestParams::new("directory"))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert!(directory.to_string().contains("Bea"));
    assert!(!directory.to_string().contains("Private"));
    assert!(
        !directory["colleagues"]
            .as_array()
            .unwrap()
            .iter()
            .any(|agent| agent["id"] == ben)
    );
    for (name, args) in [
        ("agent_credential_read", json!({"agentId":bea})),
        (
            "agent_credential_revoke",
            json!({"agentId":ben,"credentialId":minted["id"]}),
        ),
        (
            "organization_edit",
            json!({"expectedRevision":6,"change":{"kind":"profile","agentId":ben,"managerId":maya,"role":"Private","responsibilities":"Tax","scale":3}}),
        ),
    ] {
        let failure = mcp
            .call_tool(
                CallToolRequestParams::new(name).with_arguments(args.as_object().unwrap().clone()),
            )
            .await
            .unwrap_err();
        assert!(failure.to_string().contains("owner-required"));
    }
    let denied = mcp.call_tool(CallToolRequestParams::new("company_setup").with_arguments(
        json!({"operationId":uuid::Uuid::new_v4(),"companyName":"Other","rootManagerName":"Other"}).as_object().unwrap().clone()
    )).await;
    assert!(denied.is_err());
    let revoked = service
        .post(
            "/api/agent-credential/revoke",
            json!({"agentId":ben,"credentialId":minted["id"]}),
        )
        .await;
    assert_eq!(revoked.status(), 200);
    assert!(
        mcp.call_tool(CallToolRequestParams::new("directory"))
            .await
            .is_err()
    );
    let revoked = service
        .post(
            "/api/credential/settle",
            json!({"agentId":ben,"operationId":credential_id}),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(revoked["outcome"], "revoked");
    assert!(revoked["credential"].is_null());
    let _ = mcp.cancel().await;
    service.restart().await;
    let logs = service.logs();
    assert!(logs.contains("prefix-taken") && logs.contains("stale-revision"));
    assert!(!logs.contains("Private Ben instructions"));
    assert!(
        logs.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .any(|e| e["event"] == "mcp.tool"
                && e["principalId"] == ben
                && e["reason"] == "owner-required"
                && e["level"] == "WARN")
    );
    let events = logs
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .collect::<Vec<_>>();
    assert!(events.iter().any(|e| e["event"] == "organization.edit"
        && e["reason"] == "stale-revision"
        && e["observedRevision"] == 6
        && e["expectedRevision"] == 5));
    assert!(events.iter().any(|e| e["event"] == "organization.edit"
        && e["reason"] == "prefix-taken"
        && e["prefix"] == "SAL"));
    assert!(events.iter().any(|e| e["event"] == "credential.settle"
        && e["agentId"] == ben
        && e["outcome"] == "revoked"
        && e["credentialId"] == minted["id"]));
    let organization = service
        .client
        .get(service.url("/api/organization"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let agents = organization["snapshot"]["organization"]["agents"]
        .as_array()
        .unwrap();
    assert_eq!(agents.iter().filter(|agent| agent["id"] == ben).count(), 1);
    assert_eq!(
        agents.iter().find(|agent| agent["id"] == ben).unwrap()["scale"],
        2
    );
    assert_eq!(
        agents.iter().find(|agent| agent["id"] == dana).unwrap()["managerId"],
        maya
    );
}

#[tokio::test]
async fn setup_rolls_back_and_serializes_browser_and_mcp_competitors() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":test_password()}))
            .await
            .status(),
        200
    );
    let mint_id = uuid::Uuid::new_v4().to_string();
    let minted = service
        .client
        .post(service.url("/api/credential"))
        .header("Origin", &service.base)
        .header("x-operation-id", &mint_id)
        .json(&json!({"operationId":mint_id}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(service.url("/mcp"))
            .auth_header(minted["token"].as_str().unwrap()),
    );
    let mcp = ClientConfig::default()
        .with_protocol_version(ProtocolVersion::V_2025_11_25)
        .serve(transport)
        .await
        .unwrap();
    for (company, manager) in [("", "Rowan"), ("Northstar Studio", "")] {
        let arguments = json!({"operationId":uuid::Uuid::new_v4(),"companyName":company,"rootManagerName":manager}).as_object().unwrap().clone();
        assert!(
            mcp.call_tool(CallToolRequestParams::new("company_setup").with_arguments(arguments))
                .await
                .is_err()
        );
    }
    let pool = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    sqlx::query("CREATE TRIGGER fail_setup BEFORE INSERT ON boards BEGIN SELECT RAISE(ABORT, 'fixture-setup-failure'); END")
        .execute(&pool).await.unwrap();
    let failed_id = uuid::Uuid::new_v4().to_string();
    let failed = service.post("/api/company", json!({"operationId":failed_id,"companyName":"Northstar Studio","rootManagerName":"Rowan"})).await;
    assert_eq!(failed.status(), 500);
    for query in [
        "SELECT COUNT(*) FROM companies",
        "SELECT COUNT(*) FROM agents",
        "SELECT COUNT(*) FROM boards",
        "SELECT COUNT(*) FROM prefixes",
    ] {
        let count: i64 = sqlx::query_scalar(query).fetch_one(&pool).await.unwrap();
        assert_eq!(count, 0);
    }
    sqlx::query("DROP TRIGGER fail_setup")
        .execute(&pool)
        .await
        .unwrap();
    let other = reqwest::Client::builder()
        .cookie_store(true)
        .build()
        .unwrap();
    assert_eq!(
        other
            .post(service.url("/api/sign-in"))
            .header("Origin", &service.base)
            .json(&json!({"password":test_password()}))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    let browser_id = uuid::Uuid::new_v4().to_string();
    let mcp_id = uuid::Uuid::new_v4().to_string();
    let args =
        json!({"operationId":mcp_id,"companyName":"Northstar Studio","rootManagerName":"Rowan"})
            .as_object()
            .unwrap()
            .clone();
    let browser = other.post(service.url("/api/company")).header("Origin", &service.base)
        .json(&json!({"operationId":browser_id,"companyName":"Northstar Studio","rootManagerName":"Rowan"})).send();
    let (browser, tool) = tokio::join!(
        browser,
        mcp.call_tool(CallToolRequestParams::new("company_setup").with_arguments(args.clone()))
    );
    let browser = browser.unwrap();
    assert_eq!(
        usize::from(browser.status() == 200) + usize::from(tool.is_ok()),
        1
    );
    if let Ok(tool) = tool {
        let original = tool.structured_content.unwrap();
        assert_eq!(browser.status(), 409);
        let replay = mcp
            .call_tool(CallToolRequestParams::new("company_setup").with_arguments(args))
            .await
            .unwrap()
            .structured_content
            .unwrap();
        assert_eq!(
            replay["organization"]["boardId"],
            original["organization"]["boardId"]
        );
    } else {
        assert_eq!(browser.status(), 200);
        let original = browser.json::<Value>().await.unwrap();
        let replay = other.post(service.url("/api/company")).header("Origin", &service.base)
            .json(&json!({"operationId":browser_id,"companyName":"Northstar Studio","rootManagerName":"Rowan"})).send().await.unwrap();
        assert_eq!(replay.status(), 200);
        assert_eq!(
            replay.json::<Value>().await.unwrap()["organization"]["boardId"],
            original["organization"]["boardId"]
        );
    }
    for query in [
        "SELECT COUNT(*) FROM companies",
        "SELECT COUNT(*) FROM agents",
        "SELECT COUNT(*) FROM boards",
        "SELECT COUNT(*) FROM prefixes",
    ] {
        let count: i64 = sqlx::query_scalar(query).fetch_one(&pool).await.unwrap();
        assert_eq!(count, 1);
    }
    let call = |name: &'static str, args: Value| {
        CallToolRequestParams::new(name).with_arguments(args.as_object().unwrap().clone())
    };
    let snapshot = mcp
        .call_tool(CallToolRequestParams::new("organization_read"))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    let root = &snapshot["snapshot"]["organization"]["rootAgentId"];
    let mint = || {
        service.post(
            "/api/agent-credential",
            json!({"agentId":root,"operationId":uuid::Uuid::new_v4()}),
        )
    };
    assert!(
        mcp.call_tool(call(
            "agent_credential_mint",
            json!({"agentId":root,"operationId":uuid::Uuid::new_v4()})
        ))
        .await
        .is_err()
    );
    let issued = mint()
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let revoke = || {
        call(
            "agent_credential_revoke",
            json!({"agentId":root,"credentialId":issued["id"]}),
        )
    };
    mcp.call_tool(revoke()).await.unwrap();
    let replacement = mint()
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert!(mcp.call_tool(revoke()).await.is_err());
    let active = service
        .client
        .get(service.url(&format!(
            "/api/agent-credential?agentId={}",
            root.as_str().unwrap()
        )))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(active["credential"]["id"], replacement["id"]);
    let edit = |name: &str, revision: i64| json!({"expectedRevision":revision,"change":{"kind":"sme","agentId":format!("agent-{}",uuid::Uuid::new_v4()),"name":name,"role":"Private role","responsibilities":"Billing","managerId":root}});
    mcp.call_tool(call("organization_edit", edit("First", 0)))
        .await
        .unwrap();
    let browser = other
        .post(service.url("/api/organization"))
        .header("Origin", &service.base)
        .json(&edit("Second", 1))
        .send();
    let (browser, remote) = tokio::join!(
        browser,
        mcp.call_tool(call("organization_edit", edit("Third", 1)))
    );
    assert_eq!(
        browser.unwrap().status(),
        if remote.is_ok() { 409 } else { 200 }
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT revision FROM companies")
            .fetch_one(&pool)
            .await
            .unwrap(),
        2
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM agents")
            .fetch_one(&pool)
            .await
            .unwrap(),
        3
    );
    sqlx::query("UPDATE agents SET created_at='invalid' WHERE kind='sme'")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        service
            .client
            .get(service.url("/api/organization"))
            .send()
            .await
            .unwrap()
            .status(),
        500
    );
    assert!(
        mcp.call_tool(CallToolRequestParams::new("directory"))
            .await
            .is_err()
    );
    let before = sqlx::query_scalar::<_, String>("SELECT id FROM tower_sessions ORDER BY id")
        .fetch_all(&pool)
        .await
        .unwrap();
    let failed_login = service
        .post("/api/sign-in", json!({"password":test_password()}))
        .await;
    assert_eq!(failed_login.status(), 500);
    assert!(!failed_login.headers().contains_key("set-cookie"));
    let after = sqlx::query_scalar::<_, String>("SELECT id FROM tower_sessions ORDER BY id")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert!(before == after, "failed sign-in changed session state");
    pool.close().await;
    let _ = mcp.cancel().await;
    service.stop();
}

#[tokio::test]
async fn names_with_nul_are_rejected_before_storage() {
    let mut service = Service::start().await;
    let code = service.code(600);
    assert_eq!(
        service
            .post(
                "/api/enroll",
                json!({"code":code,"password":test_password()})
            )
            .await
            .status(),
        200
    );
    assert_eq!(
        service
            .post("/api/sign-in", json!({"password":test_password()}))
            .await
            .status(),
        200
    );
    for (company, root) in [("\0Acme", "Rowan"), ("Acme", "Row\0an")] {
        let response=service.post("/api/company",json!({"operationId":uuid::Uuid::new_v4(),"companyName":company,"rootManagerName":root})).await;
        assert_eq!(response.status(), 422);
    }
    let setup=service.post("/api/company",json!({"operationId":uuid::Uuid::new_v4(),"companyName":"Acme","rootManagerName":"Rowan"})).await.json::<Value>().await.unwrap();
    for kind in ["team", "sme"] {
        let mut change = json!({"kind":kind,"agentId":format!("agent-{}",uuid::Uuid::new_v4()),"managerId":setup["organization"]["rootAgentId"],"name":"Be\0a","role":"Accounts","responsibilities":"Tax"});
        if kind == "team" {
            change["name"] = json!("Maya");
            change["teamName"] = json!("Fin\0ance");
            change["prefix"] = json!("FIN");
        }
        assert_eq!(
            service
                .post(
                    "/api/organization",
                    json!({"expectedRevision":0,"change":change})
                )
                .await
                .status(),
            422
        );
    }
    service.stop();
}
