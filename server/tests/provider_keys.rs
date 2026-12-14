#[path = "support/provider.rs"]
mod provider;
use provider::{Runner, edit, state};
mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use uuid::Uuid;
use workflow::Company;
#[tokio::test]
async fn forged_references_and_private_grants_fail_without_a_runner() {
    let c = Company::new().await;
    let endpoint = Uuid::new_v4();
    let secret = Uuid::new_v4();
    let write = |revision, kind: &str, fields: serde_json::Value| {
        let mut input = fields;
        input["expectedRevision"] = json!(revision);
        input["operationId"] = json!(Uuid::new_v4());
        input["kind"] = json!(kind);
        c.service.post("/api/providers", input)
    };
    assert_eq!(write(0,"connection",json!({"id":endpoint,"name":"Team","provider":"claude","baseUrl":"https://example.org","enabled":true})).await.status(),200);
    assert_eq!(write(1,"binding",json!({"agentId":c.ids["Ben"],"connectionId":endpoint,"keyId":secret,"model":"example","maxTurns":4,"seconds":10,"budget":1.0,"enabled":true})).await.status(),403);
    assert_eq!(
        write(
            1,
            "grant",
            json!({"id":secret,"agentId":c.ids["Ben"],"grant":true})
        )
        .await
        .status(),
        403
    );
    assert_eq!(write(1,"key",json!({"id":secret,"name":"Private","privateOwner":c.ids["Ben"],"version":1,"ciphertext":"invalid"})).await.status(),422);
}

#[tokio::test]
async fn grants_are_per_identity_and_destination_even_after_rotation() {
    let mut r = Runner::start();
    let ready = r.read();
    let mut c = Company::new().await;
    let env = serde_json::from_value(ready["env"].clone()).unwrap();
    c.service.restart_with(&env).await;
    let start = state(&c).await;
    assert_eq!(start["runnerAvailable"], true);
    let shared = Uuid::new_v4();
    let private = Uuid::new_v4();
    let endpoint = Uuid::new_v4();
    let ben = &c.ids["Ben"];
    let rowan = &c.ids["Rowan"];
    let mut swapped = r.envelope(&start, shared, None, 1);
    swapped["id"] = json!(private);
    edit(&c, swapped, 409).await;
    edit(&c, r.envelope(&start, shared, None, 1), 200).await;
    edit(&c, r.envelope(&start, private, Some(ben), 1), 200).await;
    let connection = |url: &str| json!({"kind":"connection","id":endpoint,"name":"Gateway","baseUrl":url,"provider":"claude","enabled":true,"sharedKeyId":shared});
    let url = ready["url"].as_str().unwrap();
    edit(&c, connection(url), 200).await;
    let grant =
        |id, agent: &str, grant| json!({"kind":"grant","id":id,"agentId":agent,"grant":grant});
    let profile = |agent: &str, key| json!({"kind":"binding","agentId":agent,"connectionId":endpoint,"keyId":key,"enabled":true,"maxTurns":2,"seconds":30,"budget":0.1,"model":"model-a","levels":["high"],"effort":"high"});
    edit(&c, profile(ben, shared), 403).await;
    edit(&c, grant(private, rowan, true), 403).await;
    for key in [shared, private] {
        edit(
            &c,
            json!({"kind":"approve","id":key,"connectionId":endpoint,"destinationRevision":3}),
            200,
        )
        .await;
    }
    edit(&c, profile(rowan, private), 403).await;
    edit(&c, profile(ben, private), 422).await;
    edit(
        &c,
        json!({"kind":"support","connectionId":endpoint,"model":"model-a","levels":["high"]}),
        200,
    )
    .await;
    for who in [ben, rowan] {
        edit(&c, grant(shared, who, true), 200).await;
        edit(&c, profile(who, shared), 200).await;
    }
    let before = state(&c).await;
    let maya = &c.ids["Maya"];
    let ada = &c.ids["Ada"];
    edit(&c, grant(private, maya, true), 403).await;
    edit(&c, profile(maya, private), 403).await;
    edit(&c, profile(ada, shared), 403).await;
    denied_agent_settings(
        &c,
        [grant(shared, ada, true), profile(ada, shared)],
        &before,
    )
    .await;
    let after = state(&c).await;
    for field in ["revision", "keys", "bindings"] {
        assert_eq!(after[field], before[field]);
    }
    let mut bad = profile(ben, shared);
    bad["effort"] = json!("none");
    edit(&c, bad, 422).await;
    edit(&c, json!({"kind":"remove","id":endpoint}), 409).await;
    edit(&c, grant(shared, ben, false), 200).await;
    let current = state(&c).await;
    let reason = |agent: &str| {
        current["bindings"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["agentId"] == agent)
            .unwrap()["reason"]
            .clone()
    };
    assert_eq!(reason(ben), "key-access-denied");
    assert!(reason(rowan).is_null());
    edit(&c, profile(ben, private), 200).await;
    edit(&c, r.envelope(&start, shared, None, 2), 200).await;
    c.service.restart_with(&env).await;
    let saved = state(&c).await;
    assert!(!saved.to_string().contains("ciphertext"));
    assert_eq!(saved["bindings"].as_array().unwrap().len(), 2);
    assert!(
        saved["keys"]
            .as_array()
            .unwrap()
            .iter()
            .any(|k| k["version"] == 2 && k["grants"] == json!([rowan]))
    );
    edit(&c, connection(&format!("{url}/other")), 200).await;
    edit(&c, connection(url), 200).await;
    edit(&c, profile(rowan, shared), 403).await;
    c.service.restart().await;
    edit(&c, json!({"kind":"revoke","id":shared}), 200).await;
    assert_eq!(
        state(&c).await["connections"][0]["sharedKeyId"],
        Value::Null
    );
}

#[tokio::test]
async fn discovery_and_binding_require_the_approved_agent_key_and_model() {
    let mut r = Runner::start();
    let ready = r.read();
    let mut c = Company::new().await;
    let env = serde_json::from_value(ready["env"].clone()).unwrap();
    c.service.restart_with(&env).await;
    let start = state(&c).await;
    let shared = Uuid::new_v4();
    let connection = Uuid::new_v4();
    let ben = &c.ids["Ben"];
    let mut sealed = r.envelope(&start, shared, None, 1);
    let op = sealed["operationId"].take();
    sealed.as_object_mut().unwrap().remove("operationId");
    sealed.as_object_mut().unwrap().remove("kind");
    let mut create = json!({"kind":"connection","operationId":op,"id":connection,"name":"Gateway","baseUrl":ready["url"],"provider":"claude","enabled":true,"key":sealed});
    edit(&c, create.clone(), 200).await;
    let lookup = json!({"agentId":ben,"connectionId":connection,"keyId":shared,"model":"model-a"});
    let model = "/api/providers/model";
    let log = std::path::Path::new(ready["env"]["HIVE_SOCKET_DIR"].as_str().unwrap())
        .join("requests.jsonl");
    let sends = || std::fs::read_to_string(&log).unwrap().lines().count();
    assert_eq!(c.service.post(model, lookup.clone()).await.status(), 403);
    edit(
        &c,
        json!({"kind":"grant","id":shared,"agentId":ben,"grant":true}),
        200,
    )
    .await;
    assert_eq!(c.service.post(model, lookup.clone()).await.status(), 403);
    assert_eq!(sends(), 0);
    edit(
        &c,
        json!({"kind":"approve","id":shared,"connectionId":connection,"destinationRevision":1}),
        200,
    )
    .await;
    let directory = log.parent().unwrap();
    std::fs::write(directory.join("script.json"), r#"[{"hold":true}]"#).unwrap();
    let (stale, ()) = tokio::join!(c.service.post(model, lookup.clone()), async {
        tokio::time::timeout(std::time::Duration::from_secs(4), async {
            while sends() == 0 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        edit(
            &c,
            json!({"kind":"support","connectionId":connection,"model":"model-a","levels":["low"]}),
            200,
        )
        .await;
        std::fs::write(directory.join("release"), "").unwrap();
    });
    assert_eq!(stale.status(), 409);
    assert_eq!(state(&c).await["capabilities"][0]["levels"], json!(["low"]));
    let found = c
        .service
        .post(model, lookup.clone())
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert!(found["levels"].as_array().unwrap().contains(&json!("high")));
    assert_eq!(sends(), 2);
    assert_eq!(c.work("Ben").await["now"], json!([]));
    let mut profile = json!({"kind":"binding","agentId":ben,"connectionId":connection,"keyId":shared,"enabled":true,"maxTurns":2,"seconds":30,"budget":0.1,"model":"model-a","levels":["high"],"effort":"high"});
    edit(&c, profile.clone(), 200).await;
    for (field, value) in [
        ("maxTurns", json!(0)),
        ("seconds", json!(-1)),
        ("budget", json!(0)),
        ("model", json!("..")),
        ("levels", json!(["high", "high"])),
    ] {
        let mut invalid = profile.clone();
        invalid[field] = value;
        edit(&c, invalid, 422).await;
    }
    create.as_object_mut().unwrap().remove("key");
    create.as_object_mut().unwrap().remove("operationId");
    create["name"] = json!("Renamed");
    edit(&c, create.clone(), 200).await;
    let saved = state(&c).await;
    assert!(saved["connections"][0]["sharedKeyId"].is_null());
    assert_eq!(saved["bindings"][0]["keyId"], shared.to_string());
    assert!(saved["bindings"][0]["reason"].is_null());
    create["enabled"] = json!(false);
    edit(&c, create.clone(), 200).await;
    assert_eq!(c.service.post(model, lookup.clone()).await.status(), 409);
    create["enabled"] = json!(true);
    create["provider"] = json!("openai");
    edit(&c, create, 200).await;
    let revision = state(&c).await["connections"][0]["destinationRevision"].clone();
    edit(&c,json!({"kind":"approve","id":shared,"connectionId":connection,"destinationRevision":revision}),200).await;
    profile["levels"] = json!(["none"]);
    profile["effort"] = json!("none");
    edit(&c, profile.clone(), 422).await;
    edit(
        &c,
        json!({"kind":"support","connectionId":connection,"model":"model-a","levels":["none"]}),
        200,
    )
    .await;
    edit(&c, profile, 200).await;
    assert_eq!(state(&c).await["bindings"][0]["reason"], "price-required");
    for rates in [
        json!({"input":-1,"output":5}),
        json!({"input":1,"output":2,"tiers":[{"size":10,"input":3,"output":3},{"size":5,"input":4,"output":6}]}),
    ] {
        edit(
            &c,
            json!({"kind":"price","connectionId":connection,"model":"model-a","rates":rates}),
            422,
        )
        .await;
    }
    edit(&c,json!({"kind":"price","connectionId":connection,"model":"model-a","rates":{"input":0,"output":0}}),200).await;
    assert!(state(&c).await["bindings"][0]["reason"].is_null());
    assert_eq!(c.service.post(model, lookup).await.status(), 409);
    assert_eq!(sends(), 2);
}

async fn denied_agent_settings(c: &Company, edits: [Value; 2], before: &Value) {
    use rmcp::{
        ServiceExt,
        model::{CallToolRequestParams, ClientConfig, ProtocolVersion},
        transport::{
            StreamableHttpClientTransport,
            streamable_http_client::StreamableHttpClientTransportConfig,
        },
    };

    let token = &c.tokens["Ada"];
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(c.service.url("/mcp")).auth_header(token),
    );
    let client = ClientConfig::default()
        .with_protocol_version(ProtocolVersion::V_2025_11_25)
        .serve(transport)
        .await
        .unwrap();
    let mut calls = vec![CallToolRequestParams::new("provider_settings")];
    for mut change in edits {
        change["operationId"] = json!(Uuid::new_v4());
        change["expectedRevision"] = before["revision"].clone();
        let response = reqwest::Client::new()
            .post(c.service.url("/api/providers"))
            .header("Origin", &c.service.base)
            .bearer_auth(token)
            .json(&change)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
        calls.push(
            CallToolRequestParams::new("provider_configure")
                .with_arguments(change.as_object().unwrap().clone()),
        );
    }
    for call in calls {
        let failure = client.call_tool(call).await.unwrap_err();
        assert!(failure.to_string().contains("owner-required"));
    }
    client.cancel().await.unwrap();
}

#[tokio::test]
async fn revoked_key_rejects_delayed_rotation_even_with_a_fresh_revision() {
    let mut r = Runner::start();
    let ready = r.read();
    let mut c = Company::new().await;
    c.service
        .restart_with(&serde_json::from_value(ready["env"].clone()).unwrap())
        .await;
    let key = Uuid::new_v4();
    let start = state(&c).await;
    edit(&c, r.envelope(&start, key, None, 1), 200).await;
    let saved = state(&c).await;
    let mut delayed = r.envelope(&saved, key, None, 2);
    delayed["expectedRevision"] = saved["revision"].clone();
    edit(&c, json!({"kind":"revoke","id":key}), 200).await;
    assert_eq!(
        c.service
            .post("/api/providers", delayed.clone())
            .await
            .status(),
        409
    );
    edit(&c, delayed, 403).await;
    let current = state(&c).await;
    assert_eq!(current["revision"], 2);
    assert_eq!(current["keys"][0]["revoked"], true);
    assert_eq!(current["keys"][0]["version"], 1);
    let pool = sqlx::sqlite::SqlitePoolOptions::new()
        .connect_with(
            sqlx::sqlite::SqliteConnectOptions::new()
                .filename(c.service.directory.path().join("hive.sqlite3"))
                .read_only(true),
        )
        .await
        .unwrap();
    let record: (bool, i64, bool) =
        sqlx::query_as("SELECT revoked,version,ciphertext IS NULL FROM provider_keys WHERE id=?")
            .bind(key.to_string())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(record, (true, 1, true));
    let log = std::path::Path::new(ready["env"]["HIVE_SOCKET_DIR"].as_str().unwrap())
        .join("requests.jsonl");
    assert_eq!(std::fs::metadata(log).unwrap().len(), 0);
}

#[tokio::test]
async fn max_key_envelope_fits_only_the_provider_write_route() {
    let mut runner = Runner::with_args(&["--max-key"]);
    let ready = runner.read();
    let mut c = Company::new().await;
    c.service
        .restart_with(&serde_json::from_value(ready["env"].clone()).unwrap())
        .await;
    let start = state(&c).await;
    let key = Uuid::new_v4();
    let mut input = runner.envelope(&start, key, None, 1);
    input["expectedRevision"] = json!(0);
    assert!(input["ciphertext"].as_str().unwrap().len() > 8192);
    assert_eq!(c.service.post("/api/providers", input).await.status(), 200);
    edit(&c, runner.envelope(&start, key, None, 2), 200).await;
    assert_eq!(state(&c).await["keys"][0]["version"], 2);
    assert_eq!(
        c.service
            .post(
                "/api/tickets",
                json!({"operationId":Uuid::new_v4(),"body":"x".repeat(8192)})
            )
            .await
            .status(),
        413
    );
    assert_eq!(c.service.post("/api/providers",json!({"kind":"off","agentId":"x".repeat(48*1024),"operationId":Uuid::new_v4(),"expectedRevision":2})).await.status(),413);
}

#[tokio::test]
async fn prices_follow_the_accepted_alias_and_destination_without_removing_overrides_on_refresh() {
    let mut runner = Runner::start();
    let ready = runner.read();
    let mut c = Company::new().await;
    c.service
        .restart_with(&serde_json::from_value(ready["env"].clone()).unwrap())
        .await;
    let id = Uuid::new_v4();
    let connection = |base: &str| json!({"kind":"connection","id":id,"name":"Gateway","baseUrl":base,"provider":"openai","enabled":true});
    let base = ready["url"].as_str().unwrap();
    edit(&c, connection(base), 200).await;
    let lookup = "/api/providers/pricing";
    let request = |model: &str| json!({"connectionId":id,"model":"wire/alias","catalogProvider":"vendor","catalogModel":model});
    let owner = || c.service.post(lookup, request("actual-model"));
    let denied = reqwest::Client::new()
        .post(c.service.url(lookup))
        .header("Origin", &c.service.base)
        .bearer_auth(&c.tokens["Ben"])
        .json(&request("actual-model"))
        .send()
        .await
        .unwrap();
    assert_eq!(denied.status(), 403);
    let legacy = c
        .service
        .post(lookup, request("legacy"))
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(legacy["catalog"]["rates"]["tiers"][0]["size"], 200000);
    let quote = owner()
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(quote["catalog"]["rates"]["input"], 2.0);
    assert_eq!(quote["catalog"]["rates"]["tiers"][0]["size"], 272000);
    assert_eq!(
        quote["catalog"]["rates"]["tiers"].as_array().unwrap().len(),
        1
    );
    let price = |quote: &Value, model: &str| json!({"kind":"price","connectionId":id,"model":model,"quoteId":quote["quoteId"]});
    assert_eq!(state(&c).await["prices"], json!([]));
    edit(&c, price(&quote, "unrelated"), 409).await;
    edit(&c, price(&quote, "wire/alias"), 200).await;
    let override_price = json!({"kind":"price","connectionId":id,"model":"wire/alias","rates":{"input":0,"output":1,"reasoning":3}});
    edit(&c, override_price, 200).await;
    let refreshed = owner()
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    edit(&c, price(&quote, "wire/alias"), 409).await;
    edit(&c, price(&refreshed, "wire/alias"), 200).await;
    assert_eq!(
        c.service.post(lookup, request("missing")).await.status(),
        422
    );
    let saved = state(&c).await;
    assert_eq!(saved["prices"][0]["price"]["source"], "override");
    assert_eq!(saved["prices"][0]["price"]["rates"]["input"], 0.0);
    edit(
        &c,
        json!({"kind":"price","connectionId":id,"model":"wire/alias","reset":true}),
        200,
    )
    .await;
    assert_eq!(
        state(&c).await["prices"][0]["price"]["source"],
        "models.dev"
    );
    edit(&c, connection(&format!("{base}/replacement")), 200).await;
    assert_eq!(state(&c).await["prices"], json!([]));
    edit(&c, price(&refreshed, "wire/alias"), 409).await;
}
