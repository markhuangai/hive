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
    let receipt = c.mcp("Owner", "provider_configure", edit.clone()).await;
    assert_eq!(receipt["revision"], 1);
    assert_eq!(
        c.service
            .post("/api/providers", edit)
            .await
            .json::<Value>()
            .await
            .unwrap(),
        receipt
    );
}
