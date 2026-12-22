mod support;
#[path = "support/workflow.rs"]
pub mod workflow;

use rmcp::{
    ServiceExt,
    model::{CallToolRequestParams, ClientConfig, ProtocolVersion},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Value, json};
use uuid::Uuid;
use workflow::Company;

async fn owner_token(c: &Company) -> String {
    let op = Uuid::new_v4().to_string();
    c.service
        .client
        .post(c.service.url("/api/credential"))
        .header("Origin", &c.service.base)
        .header("x-operation-id", &op)
        .json(&json!({ "operationId": op }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn call_mcp(
    base: &str,
    token: &str,
    name: &'static str,
    args: Value,
) -> Result<Value, String> {
    let transport = StreamableHttpClientTransport::from_config(
        StreamableHttpClientTransportConfig::with_uri(format!("{base}/mcp")).auth_header(token),
    );
    let client = ClientConfig::default()
        .with_protocol_version(ProtocolVersion::V_2025_11_25)
        .serve(transport)
        .await
        .unwrap();
    let response = client
        .call_tool(
            CallToolRequestParams::new(name).with_arguments(args.as_object().unwrap().clone()),
        )
        .await;
    client.cancel().await.unwrap();
    match response {
        Ok(result) => Ok(result.structured_content.unwrap()),
        Err(error) => Err(error.to_string()),
    }
}

#[tokio::test]
async fn ticket_board_lists_accessible_tickets_and_rejects_unknown_boards() {
    let c = Company::new().await;
    let owner = owner_token(&c).await;
    let ns_board = c.boards["NS"].clone();
    let fin_board = c.boards["FIN"].clone();

    let created = call_mcp(
        &c.service.base,
        &owner,
        "ticket_create",
        json!({ "operationId": Uuid::new_v4(), "body": "Quarterly check-in" }),
    )
    .await
    .unwrap();
    let key = created["ticket"]["key"].as_str().unwrap().to_owned();

    let owner_board = call_mcp(
        &c.service.base,
        &owner,
        "ticket_board",
        json!({ "boardId": ns_board }),
    )
    .await
    .unwrap();
    let keys: Vec<&str> = owner_board["tickets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys, vec![key.as_str()]);

    let empty_fin = call_mcp(
        &c.service.base,
        &owner,
        "ticket_board",
        json!({ "boardId": fin_board }),
    )
    .await
    .unwrap();
    assert_eq!(empty_fin["tickets"].as_array().unwrap().len(), 0);

    let root_board = call_mcp(
        &c.service.base,
        &c.tokens["Rowan"],
        "ticket_board",
        json!({ "boardId": c.boards["NS"] }),
    )
    .await
    .unwrap();
    assert_eq!(root_board["tickets"].as_array().unwrap().len(), 1);

    let missing = call_mcp(
        &c.service.base,
        &owner,
        "ticket_board",
        json!({ "boardId": format!("board-{}", Uuid::new_v4()) }),
    )
    .await;
    assert!(missing.is_err());
}

#[tokio::test]
async fn start_mode_and_ticket_start_select_only_the_second_waiting_occurrence() {
    let mut c = Company::new().await;
    let owner = owner_token(&c).await;
    let rowan = c.ids["Rowan"].clone();

    // Agents cannot read or change start mode or start Manual tickets.
    assert!(
        call_mcp(
            &c.service.base,
            &c.tokens["Rowan"],
            "agent_start_mode_read",
            json!({ "agentId": rowan }),
        )
        .await
        .is_err()
    );
    assert!(
        call_mcp(
            &c.service.base,
            &c.tokens["Rowan"],
            "agent_start_mode_write",
            json!({
                "agentId": rowan,
                "operationId": Uuid::new_v4(),
                "expectedRevision": 0,
                "mode": "manual"
            }),
        )
        .await
        .is_err()
    );

    let initial = call_mcp(
        &c.service.base,
        &owner,
        "agent_start_mode_read",
        json!({ "agentId": rowan }),
    )
    .await
    .unwrap();
    assert_eq!(initial["mode"], "automatic");
    assert_eq!(initial["revision"], 0);

    let op = Uuid::new_v4();
    let updated = call_mcp(
        &c.service.base,
        &owner,
        "agent_start_mode_write",
        json!({
            "agentId": rowan,
            "operationId": op,
            "expectedRevision": 0,
            "mode": "manual"
        }),
    )
    .await
    .unwrap();
    assert_eq!(updated["mode"], "manual");
    assert_eq!(updated["revision"], 1);

    // Replay with the same operationId is idempotent.
    let replayed = call_mcp(
        &c.service.base,
        &owner,
        "agent_start_mode_write",
        json!({
            "agentId": rowan,
            "operationId": op,
            "expectedRevision": 0,
            "mode": "manual"
        }),
    )
    .await
    .unwrap();
    assert_eq!(replayed["revision"], 1);

    // Stale expectedRevision is rejected.
    assert!(
        call_mcp(
            &c.service.base,
            &owner,
            "agent_start_mode_write",
            json!({
                "agentId": rowan,
                "operationId": Uuid::new_v4(),
                "expectedRevision": 0,
                "mode": "automatic"
            }),
        )
        .await
        .is_err()
    );

    // Mode persists across restart.
    c.service.restart().await;
    let persisted = call_mcp(
        &c.service.base,
        &owner,
        "agent_start_mode_read",
        json!({ "agentId": rowan }),
    )
    .await
    .unwrap();
    assert_eq!(persisted["mode"], "manual");
    assert_eq!(persisted["revision"], 1);

    // Issue two waiting tickets while Rowan is in Manual mode.
    let first = call_mcp(
        &c.service.base,
        &owner,
        "ticket_create",
        json!({ "operationId": Uuid::new_v4(), "body": "First waiting task" }),
    )
    .await
    .unwrap()["ticket"]["key"]
        .as_str()
        .unwrap()
        .to_owned();
    let second = call_mcp(
        &c.service.base,
        &owner,
        "ticket_create",
        json!({ "operationId": Uuid::new_v4(), "body": "Second waiting task" }),
    )
    .await
    .unwrap()["ticket"]["key"]
        .as_str()
        .unwrap()
        .to_owned();

    // Neither ticket is eligible before explicit selection.
    assert!(
        c.try_mcp(
            "Rowan",
            "ticket_claim",
            json!({ "operationId": Uuid::new_v4(), "ticketKey": first }),
        )
        .await
        .is_err()
    );

    let work = call_mcp(
        &c.service.base,
        &owner,
        "ticket_work",
        json!({ "agentId": rowan }),
    )
    .await
    .unwrap();
    let manual = work["manual"].as_array().unwrap();
    assert_eq!(manual.len(), 2);
    let chosen = &manual[1];
    assert_eq!(chosen["key"], second);

    let start_op = Uuid::new_v4();
    let start_args = json!({
        "operationId": start_op,
        "ticketKey": second,
        "agentId": rowan,
        "actionId": chosen["actionId"],
        "actionKind": chosen["actionKind"],
        "occurrence": chosen["start"]["occurrence"],
        "expectedModeRevision": chosen["start"]["expectedModeRevision"],
        "expectedClaimId": chosen["start"]["expectedClaimId"],
        "expectedGeneration": chosen["start"]["expectedGeneration"],
    });

    // Non-owner cannot start a Manual occurrence.
    assert!(
        call_mcp(
            &c.service.base,
            &c.tokens["Rowan"],
            "ticket_start",
            start_args.clone()
        )
        .await
        .is_err()
    );

    // Owner selects the second waiting ticket.
    let started = call_mcp(&c.service.base, &owner, "ticket_start", start_args.clone())
        .await
        .unwrap();
    assert_eq!(started["outcome"], "committed");

    // Replay returns replayed without side effects.
    let replayed_start = call_mcp(&c.service.base, &owner, "ticket_start", start_args)
        .await
        .unwrap();
    assert_eq!(replayed_start["outcome"], "replayed");

    // Only the second ticket is eligible to claim; the first stays held.
    assert!(
        c.try_mcp(
            "Rowan",
            "ticket_claim",
            json!({ "operationId": Uuid::new_v4(), "ticketKey": first }),
        )
        .await
        .is_err()
    );
    let claimed = c
        .mcp(
            "Rowan",
            "ticket_claim",
            json!({ "operationId": Uuid::new_v4(), "ticketKey": second }),
        )
        .await;
    assert_eq!(claimed["ticket"]["key"], second);
    assert_eq!(claimed["ticket"]["state"]["status"], "in-progress");
}
