mod support;
#[path = "support/workflow.rs"]
pub mod workflow;
use serde_json::{Value, json};
use uuid::Uuid;
use workflow::Company;

const PATH: &str = "/api/tool-policy";

async fn permissions(c: &Company) -> Value {
    let response = c
        .service
        .client
        .get(c.service.url(PATH))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200, "owner can read tool policy");
    response.json().await.unwrap()
}

#[tokio::test]
async fn only_the_owner_can_enable_tools_and_bounds_are_durable() {
    let mut c = Company::new().await;
    let before = permissions(&c).await;
    assert_eq!(before["revision"], 0);
    assert_eq!(before["policies"], json!([]));
    let edit = json!({"operationId":Uuid::new_v4(),"expectedRevision":0,"agentId":c.ids["Ben"],"nativeAllowed":true});
    for agent in ["Rowan", "Ben"] {
        let error = c
            .try_mcp(agent, "tool_policy_write", edit.clone())
            .await
            .unwrap_err();
        assert!(error.to_string().contains("owner-required"));
        let response = reqwest::Client::new()
            .post(c.service.url(PATH))
            .header("Origin", &c.service.base)
            .bearer_auth(&c.tokens[agent])
            .json(&edit)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
    }
    assert_eq!(permissions(&c).await, before);
    for (field, invalid) in [
        ("web", json!("other")),
        ("commands", json!([["sh"]])),
        ("commands", json!([[]])),
        ("hosts", json!(["*"])),
        ("hosts", json!(["https://example.com"])),
        ("files", json!("other")),
        ("root", json!("/")),
        ("agentId", json!("absent")),
    ] {
        let mut body = edit.clone();
        body[field] = invalid;
        assert!(
            c.service.post(PATH, body).await.status().is_client_error(),
            "{field}"
        );
    }
    assert_eq!(permissions(&c).await, before);
    let receipt = c.service.post(PATH, edit.clone()).await;
    assert_eq!(receipt.status(), 200);
    assert_eq!(receipt.json::<Value>().await.unwrap()["revision"], 1);
    assert_eq!(c.service.post(PATH, edit.clone()).await.status(), 200);
    let mut stale = edit.clone();
    stale["operationId"] = json!(Uuid::new_v4());
    assert_eq!(c.service.post(PATH, stale).await.status(), 409);
    let mut changed = edit.clone();
    changed["nativeAllowed"] = json!(false);
    assert_eq!(c.service.post(PATH, changed).await.status(), 409);
    c.service.restart().await;
    let saved = permissions(&c).await;
    assert_eq!(saved["revision"], 1);
    for field in ["agentId", "nativeAllowed"] {
        assert_eq!(saved["policies"][0][field], edit[field], "{field}");
    }
}

#[tokio::test]
async fn owner_mcp_and_http_share_one_revision_for_ticket_and_instance_bounds() {
    let mut c = Company::new().await;
    c.create().await;
    let id = Uuid::new_v4();
    let token = c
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
        .insert("Owner", token["token"].as_str().unwrap().to_owned());
    assert_eq!(
        c.mcp("Owner", "tool_policy_read", json!({})).await,
        permissions(&c).await
    );
    let mut body = json!({"operationId":Uuid::new_v4(),"expectedRevision":0,"instance":true,"nativeAllowed":true});
    let saved = c.mcp("Owner", "tool_policy_write", body.clone()).await;
    assert_eq!(saved["revision"], 1);
    assert_eq!(
        c.service
            .post(PATH, body.clone())
            .await
            .json::<Value>()
            .await
            .unwrap(),
        saved
    );
    body["operationId"] = json!(Uuid::new_v4());
    body["expectedRevision"] = json!(1);
    body["ticketKey"] = json!("NS-1");
    assert!(
        c.try_mcp("Owner", "tool_policy_write", body.clone())
            .await
            .is_err()
    );
    body["instance"] = json!(false);
    assert_eq!(c.service.post(PATH, body.clone()).await.status(), 200);
    let after = c.mcp("Owner", "tool_policy_read", json!({})).await;
    assert_eq!(after, permissions(&c).await);
    assert_eq!(after["revision"], 2);
    assert_eq!(after["policies"][0]["ticketKey"], "NS-1");
    assert_eq!(after["instance"]["nativeAllowed"], body["nativeAllowed"]);
}

#[tokio::test]
async fn owner_cannot_authorize_native_execution_with_a_legacy_policy() {
    let c = Company::new().await;
    let commands: Vec<_> = (0..32)
        .map(|i| json!(["echo", "a".repeat(256), i.to_string()]))
        .collect();
    let body = json!({"agentId":c.ids["Ben"],"expectedRevision":0,"operationId":Uuid::new_v4(),
        "files":"off","web":"off","hosts":[],"shell":"allowlisted","commands":commands});
    let response = c.service.post(PATH, body).await;
    assert!(response.status().is_client_error());
    assert_eq!(
        response.json::<Value>().await.unwrap()["code"],
        "native-review-required"
    );
    assert_eq!(permissions(&c).await["revision"], 0);
}

#[tokio::test]
async fn native_execution_requires_separate_scope_approvals() {
    let mut c = Company::new().await;
    c.create().await;
    let before = permissions(&c).await;
    assert_eq!(before["instance"]["nativeAllowed"], false);
    for (revision, scope) in [
        (0, json!({"instance":true})),
        (1, json!({"agentId":c.ids["Ben"]})),
        (2, json!({"ticketKey":"NS-1"})),
    ] {
        let mut edit = scope;
        edit["operationId"] = json!(Uuid::new_v4());
        edit["expectedRevision"] = json!(revision);
        edit["nativeAllowed"] = json!(true);
        assert_eq!(c.service.post(PATH, edit.clone()).await.status(), 200);
    }
    c.service.restart().await;
    let saved = permissions(&c).await;
    assert_eq!(saved["instance"]["nativeAllowed"], true);
    assert_eq!(saved["policies"].as_array().unwrap().len(), 2);
    assert!(
        saved["policies"]
            .as_array()
            .unwrap()
            .iter()
            .all(|v| v["nativeAllowed"] == true)
    );
    let mut edit = json!({"ticketKey":"NS-1","expectedRevision":3});
    edit["operationId"] = json!(Uuid::new_v4());
    edit["nativeAllowed"] = json!(false);
    assert_eq!(c.service.post(PATH, edit).await.status(), 200);
    let denied = permissions(&c).await;
    assert!(
        denied["policies"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["ticketKey"] == "NS-1" && v["nativeAllowed"] == false)
    );
}
