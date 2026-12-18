use crate::workflow::Company;
use serde_json::{Value, json};
use std::time::Duration;
use uuid::Uuid;

pub const PATH: &str = "/api/tool-policy";

pub async fn permissions(c: &Company) -> Value {
    c.service
        .client
        .get(c.service.url(PATH))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

pub async fn approve(c: &Company, runner_id: &str, agent: &str, harness: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let inventory = c
                .service
                .client
                .get(c.service.url("/api/runners"))
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            if inventory["runners"].as_array().unwrap().iter().any(|r| {
                r["id"] == runner_id
                    && r["available"] == true
                    && r["compatible"] == true
                    && r["harness"] == harness
                    && r["workspace"] == true
                    && r["shell"] == true
                    && r["revoked"] == false
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the exact enrolled worker must report a compatible native runtime");
    change(
        c,
        json!({
            "kind":"approveRuntime","runnerId":runner_id,
            "agentId":agent,"harness":harness,"mode":"native_networked"
        }),
    )
    .await
}

pub async fn change(c: &Company, mut input: Value) -> Value {
    input["expectedRevision"] = permissions(c).await["revision"].clone();
    input["operationId"] = json!(Uuid::new_v4());
    c.service
        .post(PATH, input)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}
