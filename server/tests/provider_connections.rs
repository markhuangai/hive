mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use uuid::Uuid;
use workflow::Company;

#[tokio::test]
async fn named_connections_are_owned_versioned_and_persistent() {
    let mut c = Company::new().await;
    let ops = "/api/providers";
    let response = c
        .service
        .client
        .get(c.service.url(ops))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let mut ids = vec![];
    for (i, kind) in ["claude", "claude", "openai", "openai"].iter().enumerate() {
        let id = Uuid::new_v4();
        ids.push(id);
        let body = json!({"operationId":Uuid::new_v4(),"expectedRevision":i,"kind":"connection","id":id,"name":format!("Service {i}"),"provider":kind,"baseUrl":"https://example.org/base/v1","enabled":true});
        for _ in 0..2 {
            assert_eq!(c.service.post(ops, body.clone()).await.status(), 200);
        }
    }
    c.service.restart().await;
    let saved = c
        .service
        .client
        .get(c.service.url(ops))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(saved["connections"].as_array().unwrap().len(), 4);
    assert_eq!(saved["keys"], json!([]));
    for id in &ids {
        assert!(saved["connections"].as_array().unwrap().iter().any(|r|r["id"]==id.to_string() && r["baseUrl"]=="https://example.org/base/v1"));
    }
    let change = |revision: i64, url: &str| json!({"operationId":Uuid::new_v4(),"expectedRevision":revision,"kind":"connection","id":ids[0],"name":"Renamed","provider":"claude","baseUrl":url,"enabled":false});
    for url in [
        "https:example.org",
        "https://@example.org",
        "file:///tmp",
        "http://example.org",
        "https://user@example.org",
        "https://example.org/?key=x",
        "https://example.org/#user",
        "bad",
    ] {
        assert_eq!(c.service.post(ops, change(4, url)).await.status(), 422);
    }
    let url = "https://example.net/gateway";
    assert_eq!(c.service.post(ops, change(4, url)).await.status(), 200);
    assert_eq!(c.service.post(ops, change(4, url)).await.status(), 409);
    let res = reqwest::Client::new()
        .get(c.service.url(ops))
        .bearer_auth(&c.tokens["Ben"])
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    let res = reqwest::Client::new()
        .post(c.service.url(ops))
        .header("Origin", &c.service.base)
        .bearer_auth(&c.tokens["Ben"])
        .json(&change(5, url))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    assert_eq!(c.service.post(ops,json!({"operationId":Uuid::new_v4(),"expectedRevision":5,"kind":"remove","id":ids[0]})).await.status(),200);
}
#[tokio::test]
async fn discarded_write_cannot_arrive_late() {
    let c = Company::new().await;
    let id = Uuid::new_v4();
    let path = format!("/api/providers/operations/{id}");
    assert_eq!(c.service.post(&path, json!({})).await.status(), 409);
    let edit = json!({"operationId":id,"expectedRevision":0,"kind":"connection","id":Uuid::new_v4(),"name":"Team","provider":"claude","baseUrl":"https://example.org","enabled":true});
    assert_eq!(c.service.post("/api/providers", edit).await.status(), 409);
    let state = c
        .service
        .client
        .get(c.service.url("/api/providers"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(state["revision"], 0);
}

#[tokio::test]
async fn owner_mcp_and_http_share_the_catalog_and_revision() {
    let mut c = Company::new().await;
    let id = Uuid::new_v4();
    let minted = c
        .service
        .client
        .post(c.service.url("/api/credential"))
        .header("Origin", &c.service.base)
        .header("x-operation-id", id.to_string())
        .json(&json!({"operationId":id}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    c.tokens
        .insert("Owner", minted["token"].as_str().unwrap().to_owned());
    let before = c.mcp("Owner", "provider_settings", json!({})).await;
    assert_eq!(before["revision"], 0);
    let edit = json!({"operationId":Uuid::new_v4(),"kind":"off","agentId":c.ids["Ben"],"expectedRevision":0});
    let mut malformed = edit.clone();
    malformed["agentId"] = json!({"name":"Ben"});
    let forbidden = json!({"operationId":Uuid::new_v4(),"kind":"revoke","id":Uuid::new_v4(),"expectedRevision":0});
    for input in [malformed, forbidden] {
        let error = c
            .try_mcp("Owner", "provider_configure", input)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("invalid-input"));
    }
    let ambiguous = format!(r#"{{"expectedRevision":1,{}"#, &edit.to_string()[1..]);
    let rejected = c
        .service
        .client
        .post(c.service.url("/api/providers"))
        .header("Origin", &c.service.base)
        .header("Content-Type", "application/json")
        .body(ambiguous)
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), 422);
    assert_eq!(
        rejected.json::<Value>().await.unwrap()["code"],
        "invalid-input"
    );
    assert_eq!(
        c.mcp("Owner", "provider_settings", json!({})).await["revision"],
        0
    );
    let receipt = c.mcp("Owner", "provider_configure", edit.clone()).await;
    assert_eq!(receipt["revision"], 1);
    assert_eq!(
        c.service
            .post("/api/providers", edit.clone())
            .await
            .json::<Value>()
            .await
            .unwrap(),
        receipt
    );
    let mut changed = edit;
    changed["agentId"] = json!(c.ids["Rowan"]);
    let conflict = c.service.post("/api/providers", changed).await;
    assert_eq!(conflict.status(), 409);
    assert_eq!(
        conflict.json::<Value>().await.unwrap()["code"],
        "operation-id-conflict"
    );

    let connection = Uuid::new_v4();
    let create = json!({"operationId":Uuid::new_v4(),"expectedRevision":1,"kind":"connection",
        "id":connection,"name":"Chat","provider":"openai","protocol":"responses","baseUrl":"https://example.org/v1","enabled":true});
    assert_eq!(c.service.post("/api/providers", create).await.status(), 200);
    let price = json!({"operationId":Uuid::new_v4(),"expectedRevision":2,"kind":"price",
        "connectionId":connection,"model":"exact/alias","rates":{"input":0,"output":2,"cacheRead":0}});
    for agent in ["Rowan", "Ben"] {
        let denied = c
            .try_mcp(agent, "provider_configure", price.clone())
            .await
            .unwrap_err();
        assert!(denied.to_string().contains("owner-required"));
    }
    let receipt = c.mcp("Owner", "provider_configure", price.clone()).await;
    assert_eq!(receipt["revision"], 3);
    assert_eq!(
        c.service
            .post("/api/providers", price)
            .await
            .json::<Value>()
            .await
            .unwrap(),
        receipt
    );
    let catalog = c.mcp("Owner", "provider_settings", json!({})).await;
    assert_eq!(catalog["prices"][0]["model"], "exact/alias");
    assert_eq!(catalog["prices"][0]["price"]["rates"]["input"], 0.0);
    assert_eq!(catalog["prices"][0]["price"]["rates"]["output"], 2.0);
}

#[tokio::test]
async fn connection_protocol_is_persistent_and_changes_destination() {
    let mut c = Company::new().await;
    let id = Uuid::new_v4();
    for (revision, provider, protocol, expected) in [
        (0, "claude", None, "messages"),
        (1, "openai", Some("responses"), "responses"),
        (2, "openai", Some("chat_completions"), "chat_completions"),
    ] {
        let mut change = json!({"operationId":Uuid::new_v4(),"expectedRevision":revision,"kind":"connection","id":id,"name":"Gateway","provider":provider,"baseUrl":"https://example.org/custom","enabled":true});
        if let Some(p) = protocol {
            change["protocol"] = json!(p);
        }
        assert_eq!(c.service.post("/api/providers", change).await.status(), 200);
        c.service.restart().await;
        let state = c
            .service
            .client
            .get(c.service.url("/api/providers"))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let saved = &state["connections"][0];
        assert_eq!(saved["protocol"], expected);
        assert_eq!(saved["destinationRevision"], revision + 1);
    }
}
