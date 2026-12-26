use crate::support::{Service, test_password};
use rmcp::{
    ServiceExt,
    model::{CallToolRequestParams, ClientConfig, ProtocolVersion},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Value, json};
use std::collections::HashMap;
use uuid::Uuid;

pub struct Company {
    pub service: Service,
    pub ids: HashMap<&'static str, String>,
    pub tokens: HashMap<&'static str, String>,
    pub boards: HashMap<String, String>,
    pub revision: i64,
}

impl Company {
    pub async fn new() -> Self {
        let service = Service::start().await;
        for (path, body) in [
            (
                "/api/enroll",
                json!({"code":service.code(600),"password":test_password()}),
            ),
            ("/api/sign-in", json!({"password":test_password()})),
        ] {
            assert_eq!(service.post(path, body).await.status(), 200);
        }
        let org = service
            .post(
                "/api/company",
                json!({
                    "companyName": "Northstar Studio",
                    "rootManagerName": "Rowan",
                    "operationId": Uuid::new_v4()
                }),
            )
            .await
            .json::<Value>()
            .await
            .unwrap();
        Self::with_teams(service, org).await
    }
    pub async fn with_teams(service: Service, org: Value) -> Self {
        let mut ids = HashMap::from([(
            "Rowan",
            org["organization"]["rootAgentId"]
                .as_str()
                .unwrap()
                .to_string(),
        )]);
        let mut boards = HashMap::new();
        let mut revision = 0;
        for (name, manager, team, prefix) in [
            ("Maya", "Rowan", "Finance", "FIN"),
            ("Avery", "Rowan", "Sales", "SAL"),
            ("Dana", "Maya", "Billing", "BIL"),
            ("Ben", "Maya", "", ""),
            ("Bea", "Maya", "", ""),
            ("Ada", "Avery", "", ""),
        ] {
            let id = format!("agent-{}", Uuid::new_v4());
            let mut change = json!({
            "kind":"sme",
                "managerId":ids[manager],
                "agentId":id,
                "name":name,
                "role":"",
                "responsibilities":"Forecasts"
            });
            if !team.is_empty() {
                change["kind"] = json!("team");
                change["teamName"] = json!(team);
                change["prefix"] = json!(prefix);
            }
            if name == "Ben" {
                change["scale"] = json!(2)
            }
            let response = service
                .post(
                    "/api/organization",
                    json!({"expectedRevision":revision,"change":change}),
                )
                .await
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            for b in response["organization"]["boards"].as_array().unwrap() {
                boards.insert(
                    b["prefix"].as_str().unwrap().into(),
                    b["id"].as_str().unwrap().into(),
                );
            }
            ids.insert(name, id);
            revision += 1;
        }
        let mut tokens = HashMap::new();
        for (&name, id) in &ids {
            let result = service
                .post(
                    "/api/agent-credential",
                    json!({"agentId":id,"operationId":Uuid::new_v4()}),
                )
                .await
                .error_for_status()
                .unwrap()
                .json::<Value>()
                .await
                .unwrap();
            tokens.insert(name, result["token"].as_str().unwrap().into());
        }
        Self {
            service,
            ids,
            tokens,
            boards,
            revision,
        }
    }
    pub async fn edit_ben(&mut self, manager: &str, scale: i64) {
        let edit = json!({
        "expectedRevision":self.revision,
            "change":{"kind":"profile",
            "managerId":self.ids[manager],
            "agentId":self.ids["Ben"],
            "role":"",
            "responsibilities":"Forecasts",
            "scale":scale}
        });
        assert_eq!(
            self.service.post("/api/organization", edit).await.status(),
            200
        );
        self.revision += 1;
    }
    pub async fn mcp(&self, who: &str, name: &'static str, args: Value) -> Value {
        self.try_mcp(who, name, args).await.unwrap()
    }
    pub async fn try_mcp(
        &self,
        who: &str,
        name: &'static str,
        args: Value,
    ) -> Result<Value, rmcp::ServiceError> {
        let transport = StreamableHttpClientTransport::from_config(
            StreamableHttpClientTransportConfig::with_uri(self.service.url("/mcp"))
                .auth_header(&self.tokens[who]),
        );
        let client = ClientConfig::default()
            .with_protocol_version(ProtocolVersion::V_2025_11_25)
            .serve(transport)
            .await
            .unwrap();
        let r = client
            .call_tool(
                CallToolRequestParams::new(name).with_arguments(args.as_object().unwrap().clone()),
            )
            .await;
        client.cancel().await.unwrap();
        Ok(r?.structured_content.unwrap())
    }
    pub async fn send(&self, who: &str, path: &str, mut body: Value) -> reqwest::Response {
        let url = self.service.url(&format!("/api/tickets{path}"));
        let client = if who == "Owner" {
            self.service.client.clone()
        } else {
            reqwest::Client::new()
        };
        let mut req = if body.is_null() {
            client.get(url)
        } else {
            if body.get("operationId").is_none() {
                body["operationId"] = json!(Uuid::new_v4());
            }
            client
                .post(url)
                .header("Origin", &self.service.base)
                .header("x-operation-id", body["operationId"].as_str().unwrap())
                .json(&body)
        };
        if who != "Owner" {
            req = req.bearer_auth(&self.tokens[who]);
        }
        req.send().await.unwrap()
    }
    pub async fn call(&self, who: &str, path: &str, body: Value, expected: u16) -> Value {
        let response = self.send(who, path, body).await;
        let status = response.status();
        let result = response.json::<Value>().await.unwrap();
        assert_eq!(status, expected, "{who} {path} {:?}", result["code"]);
        result
    }
    pub async fn get(&self, who: &str, key: &str) -> Value {
        self.call(who, &format!("/{key}"), Value::Null, 200).await
    }
    pub async fn act(&self, who: &str, key: &str, action: &str, args: Value) -> Value {
        self.call(who, &format!("/{key}/{action}"), args, 200).await
    }
    pub async fn claim(&self, who: &str, key: &str) -> Value {
        self.call(who, "/claim", json!({"ticketKey":key}), 200)
            .await
    }
    pub async fn create(&self) -> Value {
        self.call("Owner", "", json!({"body":"Quote request"}), 200)
            .await
    }
    pub async fn handoff(&self, who: &str, key: &str, to: &str) -> Value {
        let r = self.claim(who, key).await;
        let directory = reqwest::Client::new()
            .get(self.service.url("/api/directory"))
            .bearer_auth(&self.tokens[who])
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let mut brief = self.brief(&r, to);
        brief["expectedRevision"] = directory["orgRevision"].clone();
        self.act(who, key, "delegate", brief).await
    }
    pub fn brief(&self, r: &Value, to: &str) -> Value {
        json!({
            "expectedRevision": self.revision,
            "expectedActivityCount": r["ticket"]["activityCount"],
            "expectedMessageCount": r["ticket"]["messageCount"],
            "expectedAttemptId": r["ticket"]["state"]["executionAttemptId"],
            "recipientId": self.ids[to],
            "title": "Quote",
            "outcome": "Calculate cost",
            "context": "Forecast experience"
        })
    }
    pub async fn assign(&self, to: &str) -> String {
        let r = self.create().await;
        let key = r["ticket"]["key"].as_str().unwrap();
        let manager = if to == "Ada" { "Avery" } else { "Maya" };
        self.handoff("Rowan", key, manager).await;
        self.handoff(manager, key, to).await;
        key.into()
    }
    pub async fn work(&self, name: &str) -> Value {
        self.get(name, &format!("work/{}", self.ids[name])).await
    }
}
