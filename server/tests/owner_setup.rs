#[allow(dead_code)]
mod support;

use rmcp::{
    ServiceExt,
    model::{CallToolRequestParams, ClientConfig},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Value, json};
use support::Service;
use uuid::Uuid;

fn uid() -> Uuid {
    Uuid::new_v4()
}

async fn portable() -> (Service, String) {
    let mut service = Service::unstarted();
    let config = service.directory.path().join("config.yaml");
    let password = uid().to_string();
    std::fs::write(&config, format!("portal:\n  secret: {password}\n")).unwrap();
    service
        .restart_configured(&Default::default(), None, Some(&config))
        .await;
    service
        .post("/api/sign-in", json!({"password":password}))
        .await
        .error_for_status()
        .unwrap();
    let operation = uid().to_string();
    let issued = service
        .client
        .post(service.url("/api/credential"))
        .header("Origin", &service.base)
        .header("x-operation-id", &operation)
        .json(&json!({"operationId":operation}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    (service, issued["token"].as_str().unwrap().to_owned())
}
fn call(name: &'static str, args: Value) -> CallToolRequestParams {
    CallToolRequestParams::new(name).with_arguments(args.as_object().unwrap().clone())
}
async fn connect(
    service: &Service,
    token: &str,
) -> rmcp::service::RunningService<rmcp::RoleClient, ClientConfig> {
    ClientConfig::default()
        .serve(StreamableHttpClientTransport::from_config(
            StreamableHttpClientTransportConfig::with_uri(service.url("/mcp")).auth_header(token),
        ))
        .await
        .unwrap()
}

#[tokio::test]
async fn owner_tools_are_discoverable_without_a_cookie() {
    let (service, token) = portable().await;
    let client = connect(&service, &token).await;
    let tools = client.list_all_tools().await.unwrap();
    let mut names = tools.iter().map(|t| t.name.as_ref()).collect::<Vec<_>>();
    names.sort_unstable();
    let portable_only = [
        "agent_effective_access",
        "agent_environment_edit",
        "agent_environment_read",
        "mcp_catalog",
        "mcp_test",
        "mcp_update",
        "provider_discover",
        "provider_manage",
    ];
    for name in portable_only {
        assert!(names.contains(&name), "missing {name}");
    }
    assert!(!names.contains(&"agent_credential_mint"));
    assert_eq!(names.len(), 49);
    let setup = client
        .call_tool(call(
            "company_setup",
            json!({"operationId":uid(),"companyName":"Research","rootManagerName":"Mark"}),
        ))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    let root = &setup["organization"]["rootAgentId"];
    assert!(root.is_string());
    assert!(
        client
            .call_tool(call(
                "agent_credential_mint",
                json!({"agentId":root,"operationId":uid()})
            ))
            .await
            .is_err()
    );
    let result = client
        .call_tool(call("agent_credential_read", json!({"agentId":root})))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(result["active"], false);
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn a_bearer_cannot_issue_any_runner_key() {
    let (service, token) = portable().await;
    for action in [
        json!({"action":"enroll","name":"Office","operationId":uid()}),
        json!({"action":"replace","operationId":uid()}),
    ] {
        let res = reqwest::Client::new()
            .post(service.url("/api/runners"))
            .bearer_auth(&token)
            .json(&action)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 403);
    }
    let list = service
        .client
        .get(service.url("/api/runners"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(list["runners"], json!([]));
}

#[tokio::test]
async fn saved_environment_and_runner_survive_restart_and_replay() {
    let (mut service, token) = portable().await;
    let client = connect(&service, &token).await;
    let setup = client
        .call_tool(call(
            "company_setup",
            json!({"operationId":uid(),"companyName":"Research","rootManagerName":"Mark"}),
        ))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    let agent = &setup["organization"]["rootAgentId"];
    let secret = uid().to_string();
    service.post("/api/registry",json!({"operationId":uid(),"expectedRevision":0,"action":"secret","name":"Quotes","kind":"string","value":secret})).await.error_for_status().unwrap();
    let refs = client
        .call_tool(call("agent_environment_read", json!({"section":"secrets"})))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert!(!refs.to_string().contains(&secret));
    let reference = &refs["items"][0];
    let op = uid();
    let mut edit = json!({"agentId":agent,"operationId":op,"expectedRevision":refs["revision"],"changes":[
        {"action":"bind","secretId":reference["id"],"target":"QUOTE_TOKEN"},
        {"action":"installer","name":"git","enabled":true},{"action":"setup","script":"git --version"}]});
    let first = client
        .call_tool(call("agent_environment_edit", edit.clone()))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(first["revision"], 2);
    let runner = service
        .post(
            "/api/runners",
            json!({"action":"enroll","name":"Reserved","operationId":uid()}),
        )
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let inventory = client
        .call_tool(call("runner_inventory", json!({})))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(inventory["items"][0]["epoch"], 0);
    assert!(
        !inventory
            .to_string()
            .contains(runner["token"].as_str().unwrap())
    );
    assert_eq!(
        service
            .post(
                "/api/runners",
                json!({"action":"revoke","id":runner["id"],"operationId":uid(),"expectedEpoch":1})
            )
            .await
            .json::<Value>()
            .await
            .unwrap()["code"],
        "stale-epoch"
    );
    let revoke = json!({"operationId":uid(),"id":runner["id"],"expectedEpoch":0});
    client
        .call_tool(call("runner_revoke", revoke.clone()))
        .await
        .unwrap();
    client.cancel().await.unwrap();
    let config = service.directory.path().join("config.yaml");
    service
        .restart_configured(&Default::default(), None, Some(&config))
        .await;
    let client = connect(&service, &token).await;
    client
        .call_tool(call("runner_revoke", revoke))
        .await
        .unwrap();
    assert_eq!(
        client
            .call_tool(call("agent_environment_edit", edit.clone()))
            .await
            .unwrap()
            .structured_content
            .unwrap(),
        first
    );
    edit["changes"][2]["script"] = json!("echo changed");
    assert!(
        client
            .call_tool(call("agent_environment_edit", edit.clone()))
            .await
            .is_err()
    );
    edit["operationId"] = json!(uid());
    assert!(
        client
            .call_tool(call("agent_environment_edit", edit))
            .await
            .is_err()
    );
    let profile = client
        .call_tool(call(
            "agent_environment_read",
            json!({"agentId":agent,"section":"profile"}),
        ))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(profile["setup"], "git --version");
    assert_eq!(profile["installers"], json!(["git"]));
    assert_eq!(profile["bindings"][0]["secretId"], reference["id"]);
    assert!(!profile.to_string().contains(&secret));
    let receipt = client
        .call_tool(call(
            "operation_status",
            json!({"domain":"registry","operationId":op}),
        ))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(receipt["status"], "committed");
    let cancel = uid();
    client
        .call_tool(call(
            "operation_settle",
            json!({"domain":"registry","operationId":cancel}),
        ))
        .await
        .unwrap();
    let status = client
        .call_tool(call(
            "operation_status",
            json!({"domain":"registry","operationId":cancel}),
        ))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(status["status"], "cancelled");
    client.cancel().await.unwrap();
}

// Both peers enforce synthetic credentials and record dispatch counts. A
// successful catalog request cannot stand in for a generation or tools/call.
#[derive(Clone, Default)]
struct Peer {
    key: String,
    gets: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    lists: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    escaped: std::sync::Arc<std::sync::atomic::AtomicBool>,
    large: std::sync::Arc<std::sync::atomic::AtomicBool>,
    fail: std::sync::Arc<std::sync::atomic::AtomicBool>,
    block: std::sync::Arc<std::sync::atomic::AtomicBool>,
    entered: std::sync::Arc<tokio::sync::Notify>,
    resume: std::sync::Arc<tokio::sync::Notify>,
}
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use std::sync::atomic::Ordering::SeqCst;
impl Peer {
    fn accepts(&self, h: &HeaderMap) -> bool {
        h.get("authorization")
            .is_some_and(|v| v == format!("Bearer {}", self.key).as_str())
    }
    async fn models(State(s): State<Self>, h: HeaderMap) -> Response {
        if !s.accepts(&h) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        s.gets.fetch_add(1, SeqCst);
        if s.block.load(SeqCst) {
            s.entered.notify_one();
            s.resume.notified().await;
        }
        let rows = (0..27)
            .map(|i| json!({"id":format!("research-{i}")}))
            .collect::<Vec<_>>();
        Json(json!({"data":rows,"has_more":false})).into_response()
    }
    async fn tools(State(s): State<Self>, h: HeaderMap, Json(req): Json<Value>) -> Response {
        if !s.accepts(&h) {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        let result = match req["method"].as_str() {
            Some("initialize") => {
                json!({"protocolVersion":req["params"]["protocolVersion"],"serverInfo":{"name":"Research","version":"1"},"capabilities":{"tools":{}}})
            }
            Some("notifications/initialized") => return StatusCode::ACCEPTED.into_response(),
            Some("tools/list") => {
                s.lists.fetch_add(1, SeqCst);
                if s.block.load(SeqCst) {
                    s.entered.notify_one();
                    s.resume.notified().await;
                }
                if s.fail.load(SeqCst) {
                    return StatusCode::SERVICE_UNAVAILABLE.into_response();
                }
                let mut tools=["filings","news","shorts","options","audit"].map(|name|json!({"name":name,"description":"Controlled feed","inputSchema":{"type":"object"}})).to_vec();
                if s.escaped.load(SeqCst) {
                    for tool in &mut tools[..2] {
                        tool["description"] = json!("\\".repeat(22_000));
                    }
                }
                if s.large.load(SeqCst) {
                    tools.extend((0..150).map(
                        |i| json!({"name":format!("extra{i}"),"inputSchema":{"type":"object"}}),
                    ));
                }
                json!({"tools":tools})
            }
            _ => return StatusCode::FORBIDDEN.into_response(),
        };
        Json(json!({"jsonrpc":"2.0","id":req["id"],"result":result})).into_response()
    }
    async fn start() -> (Self, String) {
        let state = Self {
            key: uid().to_string(),
            ..Self::default()
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new()
            .route("/approved/models", axum::routing::get(Self::models))
            .route("/mcp", axum::routing::post(Self::tools))
            .with_state(state.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (state, url)
    }
}
type Owner = rmcp::service::RunningService<rmcp::RoleClient, ClientConfig>;
async fn invoke(client: &Owner, name: &'static str, args: Value) -> Value {
    client
        .call_tool(call(name, args))
        .await
        .unwrap_or_else(|e| panic!("{name} failed: {e}"))
        .structured_content
        .unwrap()
}
async fn setup(client: &Owner) -> String {
    invoke(
        client,
        "company_setup",
        json!({"operationId":uid(),"companyName":"Research","rootManagerName":"Mark"}),
    )
    .await["organization"]["rootAgentId"]
        .as_str()
        .unwrap()
        .to_owned()
}
#[tokio::test]
async fn provider_reference_cannot_change_destination_or_be_consumed_twice() {
    let (mut service, token) = portable().await;
    let (peer, url) = Peer::start().await;
    let client = connect(&service, &token).await;
    setup(&client).await;
    let path = "/api/providers/shares";
    let body = json!({"action":"share","operationId":uid(),"baseUrl":format!("{url}/approved"),"protocol":"responses","auth":"bearer","apiKey":peer.key});
    assert_eq!(
        reqwest::Client::new()
            .post(service.url(path))
            .bearer_auth(&token)
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    // A provider destination is public configuration. Its path cannot carry a
    // second copy of a credential, even when pasted as a URL-encoded value.
    let encoded = peer
        .key
        .as_bytes()
        .iter()
        .map(|b| format!("%{b:02X}"))
        .collect::<String>();
    for suffix in [&peer.key, &encoded] {
        let mut exposed = body.clone();
        exposed["baseUrl"] = json!(format!("{url}/approved/{suffix}"));
        let rejected = service.post(path, exposed).await;
        assert_eq!(rejected.status(), 422);
        assert!(!rejected.text().await.unwrap().contains(suffix));
        assert_eq!(
            invoke(&client, "provider_discover", json!({})).await["items"],
            json!([])
        );
        assert!(
            !invoke(&client, "provider_settings", json!({}))
                .await
                .to_string()
                .contains(suffix)
        );
    }
    let share = service
        .post(path, body.clone())
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let list = client
        .call_tool(call("provider_discover", json!({})))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert!(!list.to_string().contains(&peer.key));
    assert_eq!(list["items"][0]["shareId"], share["shareId"]);
    let id = &share["shareId"];
    let rev = &list["revision"];
    let mut args = json!({"shareId":id,"expectedRevision":rev});
    for field in ["baseUrl", "protocol", "auth", "apiKey", "id"] {
        let mut bad = args.clone();
        bad[field] = json!(uid());
        assert!(
            client
                .call_tool(call("provider_discover", bad))
                .await
                .is_err()
        );
    }
    assert_eq!(peer.gets.load(SeqCst), 0);
    let preview = invoke(&client, "provider_discover", args.clone()).await;
    assert_eq!(preview["items"].as_array().unwrap().len(), 25);
    args["previewReceipt"] = preview["previewReceipt"].clone();
    args["cursor"] = preview["nextCursor"].clone();
    assert_eq!(
        invoke(&client, "provider_discover", args).await["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(peer.gets.load(SeqCst), 1);
    let op = uid();
    let add = json!({"expectedRevision":rev,"operationId":op,"change":{"action":"add","name":"Quotes","shareId":id,"previewReceipt":preview["previewReceipt"],"allowedModels":["research-0"]}});
    let mut bad = add.clone();
    bad["change"]["baseUrl"] = json!(format!("{url}/elsewhere"));
    assert!(
        client
            .call_tool(call("provider_manage", bad))
            .await
            .is_err()
    );
    let saved = client
        .call_tool(call("provider_manage", add.clone()))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    let connection = &saved["connectionId"];
    assert!(connection.is_string());
    assert!(!saved.to_string().contains(&peer.key));
    let mut second = add.clone();
    second["operationId"] = json!(uid());
    second["expectedRevision"] = saved["revision"].clone();
    assert!(
        client
            .call_tool(call("provider_manage", second))
            .await
            .is_err()
    );
    let saved_preview = invoke(
        &client,
        "provider_discover",
        json!({"expectedRevision":saved["revision"],"id":connection}),
    )
    .await;
    assert_eq!(saved_preview["inferenceTested"], false);
    let refresh = json!({"operationId":uid(),"expectedRevision":saved["revision"],"change":{"action":"refresh","id":connection}});
    let updated = invoke(&client, "provider_manage", refresh.clone()).await;
    assert_eq!(invoke(&client, "provider_manage", refresh).await, updated);
    assert_eq!(peer.gets.load(SeqCst), 3);
    let renamed=invoke(&client,"provider_manage",json!({"operationId":uid(),"expectedRevision":updated["revision"],"change":{"action":"edit","id":connection,"name":"Renamed"}})).await;
    assert_eq!(&renamed["connectionId"], connection);
    invoke(&client,"provider_manage",json!({"operationId":uid(),"expectedRevision":renamed["revision"],"change":{"action":"remove","id":connection}})).await;
    assert_eq!(service.post(path, body.clone()).await.status(), 409);
    let mut next = body.clone();
    next["operationId"] = json!(uid());
    let unused = service
        .post(path, next)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    service
        .post(path, json!({"action":"revoke","id":unused["shareId"]}))
        .await
        .error_for_status()
        .unwrap();
    client.cancel().await.unwrap();
    let config = service.directory.path().join("config.yaml");
    service
        .restart_configured(&Default::default(), None, Some(&config))
        .await;
    let client = connect(&service, &token).await;
    assert_eq!(invoke(&client, "provider_manage", add.clone()).await, saved);
    assert_eq!(service.post(path, body).await.status(), 409);
    let mut conflict = add;
    conflict["change"]["name"] = json!("Other");
    assert!(
        client
            .call_tool(call("provider_manage", conflict))
            .await
            .is_err()
    );
    let receipt = invoke(
        &client,
        "operation_settle",
        json!({"domain":"provider","operationId":op}),
    )
    .await;
    assert_eq!(&receipt["connectionId"], connection);
    assert_eq!(receipt["status"], "committed");
    assert!(!service.logs().contains(&peer.key));
    client.cancel().await.unwrap();
}

async fn seed_feed(service: &Service, peer: &Peer, url: &str) {
    service.post("/api/registry",json!({"action":"connection","operationId":uid(),"expectedRevision":0,"name":"Market","url":format!("{url}/mcp"),"credential":{"kind":"bearer","token":peer.key}})).await.error_for_status().unwrap();
}

#[tokio::test]
async fn cancelled_catalog_refresh_cannot_publish_a_late_result() {
    let (service, token) = portable().await;
    let (peer, url) = Peer::start().await;
    let client = connect(&service, &token).await;
    setup(&client).await;
    seed_feed(&service, &peer, &url).await;
    let catalog = client
        .call_tool(call("mcp_catalog", json!({})))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    let id = &catalog["items"][0]["id"];
    let probe = client
        .call_tool(call("mcp_test", json!({"id":id,"expectedRevision":1})))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(probe["toolCount"], 5);
    assert_eq!(invoke(&client, "mcp_catalog", json!({})).await, catalog);
    let before = invoke(&client, "mcp_catalog", json!({"id":id})).await;
    assert!(!before.to_string().contains("definitionDigest"));
    let rename = json!({"operationId":uid(),"expectedRevision":1,"id":id,"change":{"action":"rename","name":"Feed"}});
    let result = client
        .call_tool(call("mcp_update", rename.clone()))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(result["revision"], 2);
    assert_eq!(invoke(&client, "mcp_update", rename).await, result);
    let renamed = invoke(&client, "mcp_catalog", json!({"id":id})).await;
    assert_eq!(before["items"], renamed["items"]);
    let op = uid();
    let refresh =
        json!({"operationId":op,"expectedRevision":2,"id":id,"change":{"action":"refresh"}});
    peer.block.store(true, SeqCst);
    let other = connect(&service, &token).await;
    let work = client.call_tool(call("mcp_update", refresh.clone()));
    let cancel = async {
        tokio::time::timeout(std::time::Duration::from_secs(6), peer.entered.notified())
            .await
            .unwrap();
        let read = json!({"operationId":op,"domain":"registry"});
        assert_eq!(
            invoke(&other, "operation_status", read.clone()).await["status"],
            "pending"
        );
        assert!(
            other
                .call_tool(call("mcp_update", refresh.clone()))
                .await
                .is_err()
        );
        assert_eq!(
            invoke(&other, "operation_settle", read).await["status"],
            "cancelled"
        );
        peer.resume.notify_one();
    };
    let (response, _) = tokio::join!(work, cancel);
    assert!(response.is_err());
    assert_eq!(peer.lists.load(SeqCst), 3);
    peer.block.store(false, SeqCst);
    peer.fail.store(true, SeqCst);
    let mut again = refresh;
    again["operationId"] = json!(uid());
    let failed = invoke(&client, "mcp_update", again.clone()).await;
    assert_eq!(failed["revision"], 3);
    assert_eq!(failed["refreshFailed"], true);
    assert_eq!(invoke(&client, "mcp_update", again.clone()).await, failed);
    let stale = invoke(&client, "mcp_catalog", json!({"id":id})).await;
    assert_eq!(stale["stale"], true);
    assert_eq!(stale["revision"], 3);
    assert_eq!(before["items"], stale["items"]);
    let portal_id = uid();
    let portal_receipt = service
        .post(
            "/api/registry",
            json!({"action":"refresh","id":id,"expectedRevision":3,"operationId":portal_id}),
        )
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(portal_receipt["revision"], 4);
    assert_eq!(portal_receipt["refreshFailed"], true);
    for (op, revision) in [(again["operationId"].clone(), 3), (json!(portal_id), 4)] {
        let receipt = invoke(
            &client,
            "operation_status",
            json!({"domain":"registry","operationId":op}),
        )
        .await;
        assert_eq!(receipt["status"], "committed");
        assert_eq!(receipt["refreshFailed"], true);
        assert_eq!(receipt["revision"], revision);
    }
    let portal_stale = portal(&service, "/api/registry").await;
    assert_eq!(portal_stale["connections"][0]["stale"], true);
    assert_eq!(portal_stale["revision"], 4);
    assert_eq!(peer.lists.load(SeqCst), 5);
    peer.fail.store(false, SeqCst);
    again["operationId"] = json!(uid());
    assert!(
        client
            .call_tool(call("mcp_update", again.clone()))
            .await
            .is_err()
    );
    again["expectedRevision"] = json!(4);
    let saved = invoke(&client, "mcp_update", again.clone()).await;
    assert_eq!(invoke(&client, "mcp_update", again).await, saved);
    assert_eq!(peer.lists.load(SeqCst), 6);
    assert_eq!(
        invoke(&client, "mcp_catalog", json!({"id":id})).await["stale"],
        false
    );
    other.cancel().await.unwrap();
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn seven_agent_desk_has_manual_bindings_and_least_privilege() {
    desk_scenario(DeskScenario::ManualReview).await;
}

#[tokio::test]
async fn an_oversized_profile_does_not_starve_the_next_agent() {
    desk_scenario(DeskScenario::RotatedFile).await;
}

enum DeskScenario {
    ManualReview,
    RotatedFile,
}
async fn desk_scenario(scenario: DeskScenario) {
    let (mut service, token) = portable().await;
    let config = service.directory.path().join("config.yaml");
    let revision = option_env!("HIVE_BUILD_REVISION").unwrap_or("test");
    service
        .restart_configured(
            &std::collections::HashMap::from([("HIVE_BUILD_REVISION".into(), revision.into())]),
            Some("https://runners.test"),
            Some(&config),
        )
        .await;
    let (peer, url) = Peer::start().await;
    let client = connect(&service, &token).await;
    let root = setup(&client).await;
    // Prepare a registered, idle worker using the real polling protocol.
    let registration = service
        .post(
            "/api/runners",
            json!({"action":"enroll","name":"Desk","operationId":uid()}),
        )
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let runner = &registration["id"];
    let worker = reqwest::Client::new();
    let instance = uid().to_string();
    let heartbeat = |epoch: &str| {
        worker.post(service.url("/runner/v1/poll"))
        .header("Host","runners.test").header("Origin","https://runners.test")
        .header("x-hive-runner",registration["token"].as_str().unwrap())
        .header("x-hive-instance",&instance).header("x-hive-epoch",epoch)
        .json(&json!({"name":"Desk","capacity":1,"occupied":0,"quarantined":0,"active":[],"reports":[],"harness":"codex","cliVersion":"1.0.0","protocolVersion":2,"buildRevision":revision}))
    };
    let live = heartbeat("0")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(live["runnerId"], *runner);
    assert!(live["job"].is_null());
    let epoch = live["epoch"].to_string();
    seed_feed(&service, &peer, &url).await;
    let shared=service.post("/api/providers/shares",json!({"action":"share","operationId":uid(),"baseUrl":format!("{url}/approved"),"protocol":"responses","auth":"bearer","apiKey":peer.key})).await.error_for_status().unwrap().json::<Value>().await.unwrap();
    let catalog = invoke(&client, "mcp_catalog", json!({})).await;
    let feed = &catalog["items"][0]["id"];
    let provider = invoke(&client, "provider_discover", json!({})).await;
    let preview = invoke(
        &client,
        "provider_discover",
        json!({"shareId":shared["shareId"],"expectedRevision":provider["revision"]}),
    )
    .await;
    let config=invoke(&client,"provider_manage",json!({"operationId":uid(),"expectedRevision":preview["revision"],"change":{"action":"add","shareId":shared["shareId"],"previewReceipt":preview["previewReceipt"],"name":"Controlled","allowedModels":["research-0"]}})).await;
    let manager = format!("agent-{}", uid());
    let mut agents = vec![root.clone(), manager.clone()];
    let tools = ["filings", "news", "shorts", "options", "audit"];
    let brief =
        "Prepare a days-to-weeks research report. Include options, risks and sources. No trading.";
    let mut org=invoke(&client,"organization_edit",json!({"expectedRevision":0,"change":{"kind":"profile","agentId":root,"managerId":null,"role":"Personal assistant","responsibilities":brief}})).await;
    org=invoke(&client,"organization_edit",json!({"expectedRevision":org["organization"]["orgRevision"],"change":{"kind":"team","agentId":manager,"managerId":root,"teamName":"Stock Research","prefix":"STK","name":"Stock Manager","role":"Research manager","responsibilities":brief}})).await;
    let mut rev = 1;
    for (i, name) in ["Company", "News", "Markets", "Options", "Risk"]
        .iter()
        .enumerate()
    {
        let agent = format!("agent-{}", uid());
        org=invoke(&client,"organization_edit",json!({"expectedRevision":org["organization"]["orgRevision"],"change":{"kind":"sme","agentId":agent,"managerId":manager,"name":name,"role":format!("{name} analyst"),"responsibilities":brief}})).await;
        let mut changes = vec![json!({"action":"grant","id":feed,"enabled":true})];
        changes.extend(
            tools
                .iter()
                .filter(|t| **t != tools[i])
                .map(|t| json!({"action":"exclude","id":feed,"tool":t,"excluded":true})),
        );
        let saved = invoke(
            &client,
            "agent_environment_edit",
            json!({"agentId":agent,"expectedRevision":rev,"operationId":uid(),"changes":changes}),
        )
        .await;
        rev = saved["revision"].as_i64().unwrap();
        agents.push(agent);
    }
    assert!(
        heartbeat(&epoch)
            .send()
            .await
            .unwrap()
            .status()
            .is_success()
    );
    let inventory = invoke(&client, "runner_inventory", json!({})).await;
    let row = &inventory["items"][0];
    assert_eq!(row["id"], *runner);
    assert_eq!(row["compatible"], true);
    assert_eq!(row["available"], true);
    let mut policy = invoke(&client, "tool_policy_read", json!({})).await;
    let mut revision = config["revision"].clone();
    for agent in &agents {
        policy=invoke(&client,"tool_policy_write",json!({"kind":"approveRuntime","runnerId":runner,"agentId":agent,"expectedRevision":policy["revision"],"operationId":uid(),"harness":"codex","mode":"native_networked"})).await;
        let binding=invoke(&client,"provider_configure",json!({"operationId":uid(),"expectedRevision":revision,"kind":"direct","agentId":agent,"connectionId":config["connectionId"],"model":"research-0","maxTurns":2,"seconds":60,"startMode":"manual","expectedStartModeRevision":0})).await;
        revision = binding["revision"].clone();
    }
    let impact = invoke(
        &client,
        "mcp_catalog",
        json!({"id":feed,"tool":"news","impact":true}),
    )
    .await;
    assert_eq!(impact["items"], json!([agents[3]]));
    invoke(&client,"mcp_update",json!({"id":feed,"operationId":uid(),"expectedRevision":rev,"change":{"action":"enable","tool":"news","enabled":false}})).await;
    let mut enable = json!({"id":feed,"operationId":uid(),"expectedRevision":rev+1,"change":{"action":"enable","tool":"news","enabled":true,"impactDigest":impact["impactDigest"]}});
    assert!(
        client
            .call_tool(call("mcp_update", enable.clone()))
            .await
            .is_err()
    );
    let fresh = invoke(
        &client,
        "mcp_catalog",
        json!({"id":feed,"tool":"news","impact":true}),
    )
    .await;
    enable["change"]["impactDigest"] = fresh["impactDigest"].clone();
    invoke(&client, "mcp_update", enable).await;
    // Human-only fixture issuance is separate from owner MCP setup.
    let mut credentials = Vec::new();
    for agent in &agents {
        let issued = service
            .post(
                "/api/agent-credential",
                json!({"agentId":agent,"operationId":uid()}),
            )
            .await
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        credentials.push(issued["token"].as_str().unwrap().to_owned());
    }
    if matches!(scenario, DeskScenario::RotatedFile) {
        let registry = invoke(&client, "mcp_catalog", json!({})).await;
        invoke(&client,"agent_environment_edit",json!({"agentId":root,"operationId":uid(),"expectedRevision":registry["revision"],"changes":[{"action":"grant","id":feed,"enabled":true}]})).await;
        let newer =
            queue_after_large_rotation(&service, &client, &credentials[0], &agents, &org).await;
        let poll = heartbeat(&epoch)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let job = &poll["job"];
        assert_eq!(job["ticketKey"], newer);
        let query = json!({"agentId":root,"connectionId":feed,"attemptId":job["attemptId"]});
        let reserved = invoke(&client, "agent_effective_access", query.clone()).await;
        assert_eq!(reserved["items"][0]["nextRun"], true);
        assert_eq!(reserved["items"][0]["live"], false);
        assert_eq!(reserved["items"][0]["liveReason"], "not-running");
        worker
            .post(service.url("/runner/v1/launch"))
            .header("Host", "runners.test")
            .header("Origin", "https://runners.test")
            .header("x-hive-runner", registration["token"].as_str().unwrap())
            .header("x-hive-instance", &instance)
            .header("x-hive-epoch", &epoch)
            .bearer_auth(job["token"].as_str().unwrap())
            .json(&json!({"attemptId":job["attemptId"],"instanceId":job["instance"]}))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let live = invoke(&client, "agent_effective_access", query).await;
        assert_eq!(live["items"][0]["live"], true);
        assert!(live["items"][0]["liveReason"].is_null());
        client.cancel().await.unwrap();
        return;
    }
    let history = client
        .call_tool(call("runtime_history", json!({})))
        .await
        .unwrap()
        .structured_content
        .unwrap();
    assert_eq!(history["items"], json!([]));
    assert!(client.call_tool(call("runtime_control",json!({"operationId":uid(),"attemptId":uid(),"expectedGeneration":1,"action":"cancel"}))).await.unwrap_err().to_string().contains("not-found"));
    client.cancel().await.unwrap();
    let path = service.directory.path().join("config.yaml");
    service
        .restart_configured(&Default::default(), None, Some(&path))
        .await;
    let client = connect(&service, &token).await;
    let policy = portal(&service, "/api/tool-policy").await;
    let providers = portal(&service, "/api/providers").await;
    let registry = portal(&service, "/api/registry").await;
    let mcp_policy = invoke(&client, "tool_policy_read", json!({})).await;
    let mcp_settings = invoke(&client, "provider_settings", json!({})).await;
    assert_eq!(policy["authorizations"], mcp_policy["authorizations"]);
    assert_eq!(providers["bindings"], mcp_settings["bindings"]);
    assert_eq!(policy["authorizations"].as_array().unwrap().len(), 7);
    assert_eq!(providers["bindings"].as_array().unwrap().len(), 7);
    assert_eq!(registry["profiles"].as_array().unwrap().len(), 5);
    for (i, agent) in agents.iter().enumerate() {
        assert!(
            policy["authorizations"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["agentId"] == *agent
                    && row["runnerId"] == *runner
                    && row["approved"] == true
                    && row["harness"] == "codex")
        );
        assert!(
            providers["bindings"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["agentId"] == *agent
                    && row["connectionId"] == config["connectionId"]
                    && row["model"] == "research-0")
        );
        if i >= 2 {
            let saved = registry["profiles"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["agentId"] == *agent)
                .unwrap();
            let grant = &saved["connections"][0];
            assert_eq!(grant["id"], *feed);
            let exclusions = invoke(
                &client,
                "agent_environment_read",
                json!({"section":"exclusions","agentId":agent,"connectionId":feed}),
            )
            .await;
            assert_eq!(grant["excluded"], exclusions["items"]);
        }
        assert_eq!(
            invoke(&client, "agent_start_mode_read", json!({"agentId":agent})).await["mode"],
            "manual"
        );
        let access = client
            .call_tool(call(
                "agent_effective_access",
                json!({"agentId":agent,"connectionId":feed}),
            ))
            .await
            .unwrap()
            .structured_content
            .unwrap();
        let allowed = access["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| v["nextRun"] == true)
            .map(|v| v["tool"].as_str().unwrap())
            .collect::<Vec<_>>();
        if i < 2 {
            assert!(allowed.is_empty());
        } else {
            assert_eq!(allowed, [tools[i - 2]]);
        }
    }
    assert_eq!(peer.gets.load(SeqCst), 1);
    assert_eq!(peer.lists.load(SeqCst), 1);
    exercise_desk(
        &service,
        &client,
        &agents,
        &credentials,
        org["organization"]["orgRevision"].as_i64().unwrap(),
    )
    .await;
    client.cancel().await.unwrap();
}

async fn select(owner: &Owner, agent_id: &str, key: &Value) {
    let work = invoke(owner, "ticket_work", json!({"agentId":agent_id})).await;
    let action = work["manual"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| &item["key"] == key)
        .expect("one manual occurrence");
    let start = &action["start"];
    invoke(owner,"ticket_start",json!({
        "operationId":uid(),"ticketKey":key,"agentId":agent_id,
        "actionId":action["actionId"],"actionKind":action["actionKind"],
        "occurrence":start["occurrence"],"expectedModeRevision":start["expectedModeRevision"],
        "expectedClaimId":start["expectedClaimId"],"expectedGeneration":start["expectedGeneration"]
    })).await;
}
async fn claim(owner: &Owner, agent_id: &str, agent: &Owner, key: &Value) -> Value {
    select(owner, agent_id, key).await;
    invoke(
        agent,
        "ticket_claim",
        json!({"operationId":uid(),"ticketKey":key}),
    )
    .await
}
async fn child(agent: &Owner, work: &Value, to: &str, rev: i64, brief: &str) -> Value {
    let t = &work["ticket"];
    invoke(agent,"ticket_child",json!({
        "ticketKey":t["key"],"operationId":uid(),"expectedRevision":rev,
        "expectedActivityCount":t["activityCount"],"expectedMessageCount":t["messageCount"],
        "expectedAttemptId":work["executionAttemptId"],"recipientId":to,"title":"Stock research",
        "outcome":brief,"blocking":true
    })).await["ticket"]["key"].clone()
}
async fn submit(agent: &Owner, work: &Value, report: &str) -> Value {
    invoke(agent,"ticket_submit",json!({
        "ticketKey":work["ticket"]["key"],"operationId":uid(),"expectedAttemptId":work["executionAttemptId"],
        "result":report,"evidence":[{"kind":"note","body":"Controlled research snapshot"}]
    })).await
}
async fn approve(manager: &Owner, key: &Value, work: &Value) {
    let mut target = json!({"operationId":uid(),"ticketKey":key,"expectedRevisionId":work["revisionId"],"expectedRevisionNumber":work["revisionNumber"]});
    let start = invoke(manager, "ticket_review_start", target.clone()).await;
    target["operationId"] = json!(uid());
    target["decision"] = json!("approve");
    target["expectedReviewAttemptId"] = start["executionAttemptId"].clone();
    invoke(manager, "ticket_review_decide", target).await;
}
async fn exercise_desk(
    service: &Service,
    owner: &Owner,
    agents: &[String],
    credentials: &[String],
    rev: i64,
) {
    let root = connect(service, &credentials[0]).await;
    let manager = connect(service, &credentials[1]).await;
    assert!(
        !manager
            .list_all_tools()
            .await
            .unwrap()
            .iter()
            .any(|t| t.name == "runner_inventory")
    );
    assert!(
        manager
            .call_tool(call("runner_inventory", json!({})))
            .await
            .is_err()
    );
    let ticket = invoke(
        owner,
        "ticket_create",
        json!({"operationId":uid(),"body":"Research the next two weeks. Include options."}),
    )
    .await;
    let key = &ticket["ticket"]["key"];
    let assignment = claim(owner, &agents[0], &root, key).await;
    let research = child(
        &root,
        &assignment,
        &agents[1],
        rev,
        "Compare risks and return a reviewed report",
    )
    .await;
    let mut reviewed = Vec::new();
    for (i, topic) in [
        "Sector earnings",
        "Current news",
        "Borrow and shorts",
        "Listed options",
        "Independent challenge",
    ]
    .iter()
    .enumerate()
    {
        let work = claim(owner, &agents[1], &manager, &research).await;
        let brief = if i == 4 {
            format!("Challenge the evidence in {}", reviewed.join(", "))
        } else {
            topic.to_string()
        };
        let sub = child(&manager, &work, &agents[i + 2], rev, &brief).await;
        let analyst = connect(service, &credentials[i + 2]).await;
        let assignment = claim(owner, &agents[i + 2], &analyst, &sub).await;
        let result = submit(&analyst, &assignment, topic).await;
        select(owner, &agents[1], &sub).await;
        approve(&manager, &sub, &result).await;
        reviewed.push(result["revisionId"].as_str().unwrap().to_string());
        analyst.cancel().await.unwrap();
    }
    let manager_work = claim(owner, &agents[1], &manager, &research).await;
    let evidence = invoke(&manager, "ticket_read", json!({"ticketKey":research})).await;
    assert_eq!(
        evidence["children"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["approvedWork"]["result"].is_string())
            .count(),
        5
    );
    let report = submit(
        &manager,
        &manager_work,
        "Reviewed research with risks and options",
    )
    .await;
    select(owner, &agents[0], &research).await;
    approve(&root, &research, &report).await;
    let final_work = claim(owner, &agents[0], &root, key).await;
    let final_report = submit(
        &root,
        &final_work,
        "Research complete. Awaiting human decision.",
    )
    .await;
    assert_eq!(final_report["ticket"]["state"]["reviewer"]["kind"], "owner");
    root.cancel().await.unwrap();
    manager.cancel().await.unwrap();
}

#[tokio::test]
async fn schema_fourteen_grants_acquire_setup_without_reconnection() {
    use argon2::{Argon2, password_hash::PasswordHasher};
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use sha2::{Digest, Sha256};
    let mut service = Service::unstarted();
    let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    service.base = format!("http://{}", socket.local_addr().unwrap());
    let dir = service.directory.path();
    let password = uid().to_string();
    let config = dir.join("config.yaml");
    std::fs::write(&config, format!("portal:\n  secret: {password}\n")).unwrap();
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(dir.join("hive.sqlite3"))
            .create_if_missing(true),
    )
    .await
    .unwrap();
    sqlx::migrate!().run_to(14, &db).await.unwrap();
    let owner = uid().to_string();
    let hash = Argon2::default()
        .hash_password(password.as_bytes())
        .unwrap()
        .to_string();
    sqlx::query("INSERT INTO owners VALUES(1,?,?,unixepoch())")
        .bind(&owner)
        .bind(hash)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO portable_store(singleton,document_hash) VALUES(1,randomblob(32))")
        .execute(&db)
        .await
        .unwrap();
    let bearer = URL_SAFE_NO_PAD.encode(Sha256::digest(uid().as_bytes()));
    sqlx::query("INSERT INTO credentials VALUES(?,?,?,?,unixepoch(),NULL)")
        .bind(uid().to_string())
        .bind(uid().to_string())
        .bind(&owner)
        .bind(Sha256::digest(bearer.as_bytes()).to_vec())
        .execute(&db)
        .await
        .unwrap();
    let client = "https://chatgpt.com/oauth/codex/client.json";
    let access = oauth_provider::Prefixes::default().new_access();
    let family = uid().to_string();
    sqlx::query("INSERT INTO oauth_clients(client_id,registration,name,redirect_uris,created_at) VALUES(?,'metadata_document','Codex','[]',unixepoch()*1000000)").bind(client).execute(&db).await.unwrap();
    sqlx::query("INSERT INTO oauth_families(family_id) VALUES(?)")
        .bind(&family)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO oauth_tokens(family_id,client_id,subject,access_hash,refresh_hash,resource,scope,created_at,access_expires_at,refresh_expires_at)
        VALUES(?,?,?,?,?,?,'owner',unixepoch()*1000000,(unixepoch()+600)*1000000,(unixepoch()+1200)*1000000)")
        .bind(&family).bind(client).bind(&owner).bind(oauth_provider::token::digest(&access)).bind(oauth_provider::token::digest(&uid().to_string())).bind(service.url("/mcp")).execute(&db).await.unwrap();
    let old = uid();
    sqlx::query("INSERT INTO registry_writes VALUES(?,1)")
        .bind(old.to_string())
        .execute(&db)
        .await
        .unwrap();
    db.close().await;
    drop(socket);
    service
        .restart_configured(&Default::default(), None, Some(&config))
        .await;
    for credential in [&bearer, &access] {
        let client = connect(&service, credential).await;
        assert_eq!(client.list_all_tools().await.unwrap().len(), 49);
        assert_eq!(
            invoke(&client, "mcp_catalog", json!({})).await["items"],
            json!([])
        );
        assert_eq!(
            invoke(
                &client,
                "operation_status",
                json!({"domain":"registry","operationId":old})
            )
            .await["status"],
            "committed"
        );
        client.cancel().await.unwrap();
    }
}

#[tokio::test]
async fn backup_restore_drops_provider_shares_and_grants() {
    let (mut service, token) = portable().await;
    let client = connect(&service, &token).await;
    let agent = setup(&client).await;
    let (peer, url) = Peer::start().await;
    seed_feed(&service, &peer, &url).await;
    let feed = invoke(&client, "mcp_catalog", json!({})).await;
    invoke(&client,"agent_environment_edit",json!({"operationId":uid(),"expectedRevision":1,"agentId":agent,"changes":[{"action":"grant","id":feed["items"][0]["id"],"enabled":true}]})).await;
    service.post("/api/providers/shares",json!({"action":"share","operationId":uid(),"baseUrl":format!("{url}/approved"),"protocol":"responses","auth":"bearer","apiKey":uid()})).await.error_for_status().unwrap();
    assert_eq!(
        invoke(&client, "provider_discover", json!({})).await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    client.cancel().await.unwrap();
    let temp = tempfile::tempdir().unwrap();
    let saved = temp.path().join("backup");
    let restored = temp.path().join("restored");
    let dir = service.directory.path();
    let config = dir.join("config.yaml");
    let backup = std::process::Command::new(env!("CARGO_BIN_EXE_hive"))
        .arg("backup")
        .arg("--config")
        .arg(&config)
        .arg("--data-dir")
        .arg(dir)
        .arg("--output")
        .arg(&saved)
        .output()
        .unwrap();
    assert!(backup.status.success());
    let proof: Value = serde_json::from_slice(&backup.stdout).unwrap();
    std::fs::create_dir(&restored).unwrap();
    let restore = std::process::Command::new(env!("CARGO_BIN_EXE_hive"))
        .arg("restore")
        .arg("--config")
        .arg(&config)
        .arg("--data-dir")
        .arg(&restored)
        .arg("--input")
        .arg(&saved)
        .arg("--manifest-sha256")
        .arg(proof["manifestSha256"].as_str().unwrap())
        .output()
        .unwrap();
    assert!(restore.status.success());
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(restored.join("hive.sqlite3"))
            .read_only(true),
    )
    .await
    .unwrap();
    let paused:bool=sqlx::query_scalar("SELECT paused AND NOT EXISTS(SELECT 1 FROM provider_shares) AND NOT EXISTS(SELECT 1 FROM registry_profiles) AND NOT EXISTS(SELECT 1 FROM registry_connections WHERE enabled OR NOT stale) FROM hive_runtime").fetch_one(&db).await.unwrap();
    assert!(paused);
    service.stop();
}

#[tokio::test]
async fn portal_only_provider_and_secret_operations_are_closed_to_bearers() {
    let (service, token) = portable().await;
    let client = connect(&service, &token).await;
    setup(&client).await;
    for mut change in [
        json!({"kind":"connection","id":uid(),"name":"Other","provider":"claude","baseUrl":"https://example.org","enabled":true}),
        json!({"kind":"key","id":uid(),"name":"K","version":1,"ciphertext":"fixture"}),
        json!({"kind":"environment","id":uid(),"name":"K","version":1,"ciphertext":"fixture"}),
        json!({"kind":"environmentRevoke","id":uid()}),
        json!({"kind":"revoke","id":uid()}),
        json!({"kind":"approve","id":uid(),"connectionId":uid(),"destinationRevision":1}),
    ] {
        change["operationId"] = json!(uid());
        change["expectedRevision"] = json!(1);
        let denied = reqwest::Client::new()
            .post(service.url("/api/providers"))
            .bearer_auth(&token)
            .json(&change)
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), 403, "kind {}", change["kind"]);
        assert!(
            client
                .call_tool(call("provider_configure", change))
                .await
                .is_err()
        );
    }
    let denied=reqwest::Client::new().post(service.url("/api/registry")).bearer_auth(&token).json(&json!({"action":"secret","operationId":uid(),"name":"Key","kind":"string","value":"fixture","expectedRevision":0})).send().await.unwrap();
    assert_eq!(denied.status(), 403);
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn revoke_and_expiry_during_provider_discovery_discard_results() {
    let (service, token) = portable().await;
    let (peer, url) = Peer::start().await;
    let client = connect(&service, &token).await;
    setup(&client).await;
    let path = "/api/providers/shares";
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    for revoke in [true, false] {
        let share=service.post(path,json!({"action":"share","operationId":uid(),"baseUrl":format!("{url}/approved"),"protocol":"responses","auth":"bearer","apiKey":peer.key})).await.error_for_status().unwrap().json::<Value>().await.unwrap();
        let id = &share["shareId"];
        let list = invoke(&client, "provider_discover", json!({})).await;
        let args = json!({"shareId":id,"expectedRevision":list["revision"]});
        peer.block.store(true, SeqCst);
        let changes = async {
            tokio::time::timeout(std::time::Duration::from_secs(5), peer.entered.notified())
                .await
                .unwrap();
            if revoke {
                service
                    .post(path, json!({"action":"revoke","id":id}))
                    .await
                    .error_for_status()
                    .unwrap();
            } else {
                sqlx::query("UPDATE provider_shares SET expires_at=unixepoch()-1")
                    .execute(&db)
                    .await
                    .unwrap();
            }
            peer.resume.notify_one();
        };
        let (result, _) = tokio::join!(
            client.call_tool(call("provider_discover", args.clone())),
            changes
        );
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("share-unavailable")
        );
        assert_eq!(
            service
                .post(
                    "/api/providers/shares/use",
                    json!({"action":"discover","shareId":id,"expectedRevision":list["revision"]})
                )
                .await
                .status(),
            409
        );
        assert!(
            client
                .call_tool(call("provider_discover", args))
                .await
                .is_err()
        );
    }
    assert_eq!(peer.gets.load(SeqCst), 2);
    client.cancel().await.unwrap();
}

async fn portal(service: &Service, path: &str) -> Value {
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
async fn one_portal_approval_never_issues_two_shares() {
    let (service, token) = portable().await;
    let client = connect(&service, &token).await;
    setup(&client).await;
    client.cancel().await.unwrap();
    let path = "/api/providers/shares";
    let mut body = json!({"action":"share","operationId":uid(),"baseUrl":"https://provider.example/v1","protocol":"responses","auth":"bearer","apiKey":"\\".repeat(8192)});
    let (one, two) = tokio::join!(
        service.post(path, body.clone()),
        service.post(path, body.clone())
    );
    let receipt = one
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(
        two.error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap(),
        receipt
    );
    assert_eq!(
        portal(&service, path).await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let mut conflict = body.clone();
    conflict["apiKey"] = json!(uid());
    assert_eq!(service.post(path, conflict).await.status(), 409);
    service
        .post(path, json!({"action":"revoke","id":receipt["shareId"]}))
        .await
        .error_for_status()
        .unwrap();
    assert_eq!(service.post(path, body.clone()).await.status(), 409);
    body["operationId"] = json!(uid());
    service.post(path, body).await.error_for_status().unwrap();
    assert_eq!(
        portal(&service, path).await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn mixed_secret_targets_and_oversized_rotations_preserve_the_correct_binding() {
    let (service, token) = portable().await;
    let client = connect(&service, &token).await;
    let agent = setup(&client).await;
    let (peer, url) = Peer::start().await;
    seed_feed(&service, &peer, &url).await;
    for (i, (kind, value)) in [("string", "fixture"), ("file", "Yg=="), ("file", "Yw==")]
        .into_iter()
        .enumerate()
    {
        service.post("/api/registry",json!({"action":"secret","name":format!("item{i}"),"kind":kind,"value":value,"operationId":uid(),"expectedRevision":i+1})).await.error_for_status().unwrap();
    }
    let registry = portal(&service, "/api/registry").await;
    let secrets = &registry["secrets"];
    let string = &secrets[0]["id"];
    let file = &secrets[1]["id"];
    let replacement = &secrets[2]["id"];
    let feed = &registry["connections"][0]["id"];
    let edit = |rev, changes: Value| json!({"agentId":agent,"operationId":uid(),"expectedRevision":rev,"changes":changes});
    invoke(
        &client,
        "agent_environment_edit",
        edit(
            4,
            json!([
                {"action":"grant","id":feed,"enabled":true},
                {"action":"bind","target":"QUOTE_TOKEN","secretId":string},
                {"action":"bind","target":"QUOTE_TOKEN","secretId":file},
                {"action":"bind","target":"QUOTE_TOKEN","secretId":replacement}
            ]),
        ),
    )
    .await;
    let profile = invoke(
        &client,
        "agent_environment_read",
        json!({"agentId":agent,"section":"profile"}),
    )
    .await;
    assert_eq!(profile["bindingCount"], 2);
    assert_eq!(profile["bindings"][0]["secretId"], *string);
    assert_eq!(profile["bindings"][1]["secretId"], *replacement);
    invoke(
        &client,
        "agent_environment_edit",
        edit(
            5,
            json!([
                {"action":"unbind","target":"QUOTE_TOKEN","secretId":string},
                {"action":"bind","target":"other","secretId":replacement},
                {"action":"bind","target":"third","secretId":replacement}
            ]),
        ),
    )
    .await;
    let profile = invoke(
        &client,
        "agent_environment_read",
        json!({"agentId":agent,"section":"bindings"}),
    )
    .await;
    assert_eq!(profile["items"].as_array().unwrap().len(), 3);
    assert!(
        profile["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["kind"] == "file")
    );
    service.post("/api/registry",json!({"action":"secret","id":replacement,"name":"item2","kind":"file","value":"YXh5".repeat(60000),"operationId":uid(),"expectedRevision":6})).await.error_for_status().unwrap();
    let access = invoke(
        &client,
        "agent_effective_access",
        json!({"agentId":agent,"connectionId":feed}),
    )
    .await;
    assert_eq!(access["environmentReady"], false);
    assert_eq!(access["environmentReason"], "file-bindings-too-large");
    assert_eq!(access["items"][0]["reason"], "file-bindings-too-large");
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn portal_connection_activation_requires_current_impact_and_catalog() {
    let (service, token) = portable().await;
    let client = connect(&service, &token).await;
    let agent = setup(&client).await;
    let (peer, url) = Peer::start().await;
    seed_feed(&service, &peer, &url).await;
    let registry = portal(&service, "/api/registry").await;
    let id = &registry["connections"][0]["id"];
    let toggle = |rev, enabled, affected: Value| json!({"action":"enable","enabled":enabled,"affected":affected,"id":id,"expectedRevision":rev,"operationId":uid()});
    service
        .post("/api/registry", toggle(1, false, json!([])))
        .await
        .error_for_status()
        .unwrap();
    invoke(&client,"agent_environment_edit",json!({"operationId":uid(),"agentId":agent,"expectedRevision":2,"changes":[{"action":"grant","id":id,"enabled":true}]})).await;
    assert_eq!(
        service
            .post("/api/registry", toggle(3, true, json!([])))
            .await
            .json::<Value>()
            .await
            .unwrap()["code"],
        "stale-preview"
    );
    service
        .post("/api/registry", toggle(3, true, json!([agent])))
        .await
        .error_for_status()
        .unwrap();
    service
        .post("/api/registry", toggle(4, false, json!([])))
        .await
        .error_for_status()
        .unwrap();
    let db = sqlx::SqlitePool::connect(
        service
            .directory
            .path()
            .join("hive.sqlite3")
            .to_str()
            .unwrap(),
    )
    .await
    .unwrap();
    sqlx::query("UPDATE registry_connections SET stale=1")
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(
        service
            .post("/api/registry", toggle(5, true, json!([agent])))
            .await
            .json::<Value>()
            .await
            .unwrap()["code"],
        "stale-catalog"
    );
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn grant_with_many_exclusions_is_atomic_and_large_scripts_round_trip() {
    let (service, token) = portable().await;
    let client = connect(&service, &token).await;
    let agent = setup(&client).await;
    let (peer, url) = Peer::start().await;
    peer.large.store(true, SeqCst);
    seed_feed(&service, &peer, &url).await;
    let registry = portal(&service, "/api/registry").await;
    let id = &registry["connections"][0]["id"];
    let script = format!("#{}{}", "\\".repeat(60000), "界".repeat(1800));
    invoke(&client,"agent_environment_edit",json!({"operationId":uid(),"agentId":agent,"expectedRevision":1,"changes":[{"action":"setup","script":script}]})).await;
    let profile = invoke(
        &client,
        "agent_environment_read",
        json!({"agentId":agent,"section":"profile"}),
    )
    .await;
    assert_eq!(profile["setupBytes"], script.len());
    let mut cursor = Value::Null;
    let mut rebuilt = String::new();
    loop {
        let page = invoke(
            &client,
            "agent_environment_read",
            json!({"agentId":agent,"section":"setup","cursor":cursor}),
        )
        .await;
        for chunk in page["items"].as_array().unwrap() {
            rebuilt.push_str(chunk.as_str().unwrap());
        }
        cursor = page["nextCursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    assert!(rebuilt == script);
    let excluded = registry["connections"][0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|t| t["name"] != "news")
        .map(|t| t["name"].clone())
        .collect::<Vec<_>>();
    assert_eq!(excluded.len(), 154);
    let grant = |excluded: Value| json!({"agentId":agent,"operationId":uid(),"expectedRevision":2,"changes":[{"action":"grant","id":id,"enabled":true,"excluded":excluded}]});
    assert!(
        client
            .call_tool(call("agent_environment_edit", grant(json!(["invalid"]))))
            .await
            .is_err()
    );
    assert_eq!(
        invoke(
            &client,
            "agent_environment_read",
            json!({"agentId":agent,"section":"profile"})
        )
        .await["grantCount"],
        0
    );
    invoke(&client, "agent_environment_edit", grant(json!(excluded))).await;
    let stored = portal(&service, "/api/registry").await;
    assert_eq!(
        stored["profiles"][0]["connections"][0]["excluded"]
            .as_array()
            .unwrap()
            .len(),
        154
    );
    let mut allowed = vec![];
    loop {
        let page = invoke(
            &client,
            "agent_effective_access",
            json!({"agentId":agent,"connectionId":id,"cursor":cursor}),
        )
        .await;
        for row in page["items"].as_array().unwrap() {
            if row["nextRun"] == true {
                allowed.push(row["tool"].clone());
            }
        }
        cursor = page["nextCursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    assert_eq!(allowed, vec![json!("news")]);
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn completion_between_pages_invalidates_assignment_and_filtered_history_cursors() {
    let (service, token) = portable().await;
    let client = connect(&service, &token).await;
    let agent = setup(&client).await;
    let ticket = invoke(
        &client,
        "ticket_create",
        json!({"operationId":uid(),"body":"Page the attempts."}),
    )
    .await;
    let runner = service
        .post(
            "/api/runners",
            json!({"action":"enroll","name":"Desk","operationId":uid()}),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    let db = sqlx::SqlitePool::connect_with(
        sqlx::sqlite::SqliteConnectOptions::new()
            .filename(service.directory.path().join("hive.sqlite3")),
    )
    .await
    .unwrap();
    for _ in 0..27 {
        sqlx::query("INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,claim_id,slot,status,reason,operation_id,started_at,lease_until,config,generation,runner_id)
            SELECT ?1,installation_id,?2,?3,?1,'work',?1,1,'running','running',?1,unixepoch(),unixepoch()+3600,json_object('model','demo','connectionId',?1),1,?4 FROM hive_runtime")
            .bind(uid().to_string()).bind(&agent).bind(ticket["ticket"]["key"].as_str().unwrap()).bind(runner["id"].as_str().unwrap()).execute(&db).await.unwrap();
    }
    let mut history = json!({"agentId":agent,"status":"running"});
    let mut tasks = json!({"assignmentsFor":runner["id"]});
    let h = invoke(&client, "runtime_history", history.clone()).await;
    let t = invoke(&client, "runner_inventory", tasks.clone()).await;
    assert_eq!(h["items"].as_array().unwrap().len(), 25);
    assert_eq!(t["items"].as_array().unwrap().len(), 25);
    history["cursor"] = h["nextCursor"].clone();
    tasks["cursor"] = t["nextCursor"].clone();
    assert_eq!(
        invoke(&client, "runner_inventory", tasks.clone()).await["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    sqlx::query("UPDATE runtime_attempts SET status='completed' WHERE id=?")
        .bind(h["items"][0]["id"].as_str().unwrap())
        .execute(&db)
        .await
        .unwrap();
    for (tool, args) in [("runtime_history", history), ("runner_inventory", tasks)] {
        assert!(
            client
                .call_tool(call(tool, args))
                .await
                .unwrap_err()
                .to_string()
                .contains("stale-cursor")
        );
    }
    let target = &h["items"][1];
    let mut cancel = json!({"operationId":uid(),"attemptId":target["id"],"action":"cancel","expectedGeneration":99});
    assert!(
        client
            .call_tool(call("runtime_control", cancel.clone()))
            .await
            .is_err()
    );
    cancel["expectedGeneration"] = target["generation"].clone();
    let receipt = invoke(&client, "runtime_control", cancel.clone()).await;
    assert_eq!(invoke(&client, "runtime_control", cancel).await, receipt);
    let observed = invoke(
        &client,
        "runtime_history",
        json!({"agentId":agent,"status":"cancelling"}),
    )
    .await;
    assert_eq!(observed["items"][0]["id"], target["id"]);
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn refresh_rejects_extra_fields_before_connecting() {
    let (service, token) = portable().await;
    let client = connect(&service, &token).await;
    setup(&client).await;
    let (peer, url) = Peer::start().await;
    seed_feed(&service, &peer, &url).await;
    let before = invoke(&client, "mcp_catalog", json!({})).await;
    let invalid = json!({"id":before["items"][0]["id"],"operationId":uid(),"expectedRevision":1,
        "change":{"action":"refresh","url":"https://other.example","credential":"untrusted"}});
    assert!(client.call_tool(call("mcp_update", invalid)).await.is_err());
    assert_eq!(invoke(&client, "mcp_catalog", json!({})).await, before);
    assert_eq!(peer.lists.load(SeqCst), 1);
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn catalog_pages_fit_after_encoding_escaped_metadata_twice() {
    let (service, token) = portable().await;
    let client = connect(&service, &token).await;
    setup(&client).await;
    let (peer, url) = Peer::start().await;
    peer.escaped.store(true, SeqCst);
    seed_feed(&service, &peer, &url).await;
    let id = &invoke(&client, "mcp_catalog", json!({})).await["items"][0]["id"];
    let first = invoke(&client, "mcp_catalog", json!({"id":id})).await;
    assert!(first["nextCursor"].is_string());
    let second = invoke(
        &client,
        "mcp_catalog",
        json!({"id":id,"cursor":first["nextCursor"]}),
    )
    .await;
    assert!(second["nextCursor"].is_null());
    assert_eq!(
        first["items"].as_array().unwrap().len() + second["items"].as_array().unwrap().len(),
        5
    );
    for page in [&first, &second] {
        assert_eq!(
            page["items"][0]["description"].as_str().unwrap().len(),
            22000
        );
    }
    client.cancel().await.unwrap();
}

// The older assignment stays queued when a file is rotated beyond the aggregate
// limit. A shared worker must still reserve the later, unaffected owner's ticket.
async fn queue_after_large_rotation(
    service: &Service,
    owner: &Owner,
    credential: &str,
    agents: &[String],
    org: &Value,
) -> Value {
    let root = connect(service, credential).await;
    let older = invoke(
        owner,
        "ticket_create",
        json!({"operationId":uid(),"body":"Earlier research"}),
    )
    .await;
    let initial = claim(owner, &agents[0], &root, &older["ticket"]["key"]).await;
    let manager = &agents[1];
    let earlier = child(
        &root,
        &initial,
        manager,
        org["organization"]["orgRevision"].as_i64().unwrap(),
        "Read the filing",
    )
    .await;
    let newer = invoke(
        owner,
        "ticket_create",
        json!({"operationId":uid(),"body":"Separate request"}),
    )
    .await;
    for agent in &agents[..2] {
        let mode = invoke(owner, "agent_start_mode_read", json!({"agentId":agent})).await;
        invoke(owner,"agent_start_mode_write",json!({"agentId":agent,"mode":"automatic","operationId":uid(),"expectedRevision":mode["revision"]})).await;
    }
    let mut secret = json!({"action":"secret","name":"Document","kind":"file","value":"YQ==","operationId":uid(),"expectedRevision":portal(service,"/api/registry").await["revision"]});
    service
        .post("/api/registry", secret.clone())
        .await
        .error_for_status()
        .unwrap();
    let refs = invoke(
        owner,
        "agent_environment_read",
        json!({"section":"secrets"}),
    )
    .await;
    let id = &refs["items"][0]["id"];
    let binds =
        ["a", "b", "c"].map(|target| json!({"action":"bind","target":target,"secretId":id}));
    let edited=invoke(owner,"agent_environment_edit",json!({"agentId":manager,"changes":binds,"expectedRevision":refs["revision"],"operationId":uid()})).await;
    secret["id"] = id.clone();
    secret["operationId"] = json!(uid());
    secret["expectedRevision"] = edited["revision"].clone();
    secret["value"] = json!("YXh5".repeat(60000));
    service
        .post("/api/registry", secret)
        .await
        .error_for_status()
        .unwrap();
    assert_eq!(
        invoke(owner, "ticket_work", json!({"agentId":manager})).await["next"]["key"],
        earlier
    );
    root.cancel().await.unwrap();
    newer["ticket"]["key"].clone()
}

#[tokio::test]
async fn portal_saves_an_approved_share_once_using_the_same_preview_and_receipt_as_mcp() {
    let (service, token) = portable().await;
    let (peer, url) = Peer::start().await;
    let client = connect(&service, &token).await;
    setup(&client).await;
    let path = "/api/providers/shares";
    let use_path = "/api/providers/shares/use";
    let share = service.post(path,json!({"action":"share","operationId":uid(),"baseUrl":format!("{url}/approved"),"protocol":"responses","auth":"bearer","apiKey":peer.key}))
        .await.error_for_status().unwrap().json::<Value>().await.unwrap();
    let list = portal(&service, path).await;
    let id = &share["shareId"];
    let rev = &list["revision"];
    let mut discover = json!({"action":"discover","shareId":id,"expectedRevision":rev});
    let http = reqwest::Client::new();
    assert_eq!(
        http.post(service.url(use_path))
            .bearer_auth(&token)
            .json(&discover)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let mut invalid = discover.clone();
    invalid["baseUrl"] = json!(format!("{url}/elsewhere"));
    assert_eq!(service.post(use_path, invalid).await.status(), 422);
    assert_eq!(peer.gets.load(SeqCst), 0);
    let preview = service
        .post(use_path, discover.clone())
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(preview["inferenceTested"], false);
    assert!(!preview.to_string().contains(&peer.key));
    discover["previewReceipt"] = preview["previewReceipt"].clone();
    discover["cursor"] = preview["nextCursor"].clone();
    let page = service
        .post(use_path, discover)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(page["items"].as_array().unwrap().len(), 2);
    let operation = uid();
    let change = json!({"action":"add","name":"Portal","shareId":id,"previewReceipt":preview["previewReceipt"],"allowedModels":[page["items"][1]]});
    let mut add = change.clone();
    add["operationId"] = json!(operation);
    add["expectedRevision"] = rev.clone();
    assert_eq!(
        http.post(service.url(use_path))
            .bearer_auth(&token)
            .json(&add)
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    let mut invalid = add.clone();
    invalid["apiKey"] = json!(uid());
    assert_eq!(service.post(use_path, invalid).await.status(), 422);
    let saved = service
        .post(use_path, add.clone())
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert!(saved["connectionId"].is_string());
    assert!(!saved.to_string().contains(&peer.key));
    assert_eq!(
        service
            .post(use_path, add)
            .await
            .json::<Value>()
            .await
            .unwrap(),
        saved
    );
    assert_eq!(
        invoke(
            &client,
            "provider_manage",
            json!({"expectedRevision":rev,"operationId":operation,"change":change})
        )
        .await,
        saved
    );
    assert!(
        client
            .call_tool(call(
                "provider_manage",
                json!({"expectedRevision":saved["revision"],"operationId":uid(),"change":change})
            ))
            .await
            .is_err()
    );
    assert_eq!(portal(&service, path).await["items"], json!([]));
    assert_eq!(peer.gets.load(SeqCst), 1);
    assert!(!service.logs().contains(&peer.key));
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn discovery_rechecks_the_original_portal_session_and_owner_token_after_the_get() {
    let (service, token) = portable().await;
    let (peer, url) = Peer::start().await;
    let client = connect(&service, &token).await;
    setup(&client).await;
    let path = "/api/providers/shares";
    let share = service.post(path,json!({"action":"share","operationId":uid(),"baseUrl":format!("{url}/approved"),"protocol":"responses","auth":"bearer","apiKey":peer.key}))
        .await.error_for_status().unwrap().json::<Value>().await.unwrap();
    let list = portal(&service, path).await;
    let args = json!({"shareId":share["shareId"],"expectedRevision":list["revision"]});
    peer.block.store(true, SeqCst);
    let withdraw = async |route: &str, body: Value| {
        tokio::time::timeout(std::time::Duration::from_secs(5), peer.entered.notified())
            .await
            .unwrap();
        service.post(route, body).await.error_for_status().unwrap();
        peer.resume.notify_one();
    };
    let credential = portal(&service, "/api/credential").await;
    let (mcp, _) = tokio::join!(
        client.call_tool(call("provider_discover", args.clone())),
        withdraw(
            "/api/credential/revoke",
            json!({"credentialId":credential["credential"]["id"]})
        )
    );
    assert!(mcp.unwrap_err().to_string().contains("unauthenticated"));
    let _ = client.cancel().await;
    let mut browser = args;
    browser["action"] = json!("discover");
    let (http, _) = tokio::join!(
        service.post("/api/providers/shares/use", browser),
        withdraw("/api/sign-out", json!({}))
    );
    assert_eq!(http.status(), 401);
    assert_eq!(peer.gets.load(SeqCst), 2);
    assert!(!service.logs().contains(&peer.key));
}
