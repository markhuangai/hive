use crate::workflow::Company;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdout, Command, Stdio},
};
use uuid::Uuid;

pub struct Runner(Child, BufReader<ChildStdout>);
impl Runner {
    pub fn start() -> Self {
        Self::with_args(&[])
    }
    pub fn with_args(args: &[&str]) -> Self {
        let mut child = Command::new("node")
            .arg("../web/e2e/live/key-fixture.mjs")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let reader = BufReader::new(child.stdout.take().unwrap());
        Self(child, reader)
    }
    pub fn read(&mut self) -> Value {
        let mut line = String::new();
        self.1.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }
    #[allow(dead_code)]
    pub fn relay(&mut self, state: &str) {
        assert!(matches!(state, "pause" | "start"));
        writeln!(
            self.0.stdin.as_mut().unwrap(),
            "{}",
            json!({"testRelay":state})
        )
        .unwrap();
        assert_eq!(self.read()["relay"], state);
    }
    pub fn environment(&mut self, state: &Value, id: Uuid, version: i64) -> Value {
        let op = Uuid::new_v4();
        let context = json!({"purpose":"session-environment","vaultId":state["vaultId"],"companyId":state["companyId"],"recoveryKeyId":state["recoveryKeyId"],"secretId":id,"operationId":op,"privateOwner":null,"version":version});
        writeln!(
            self.0.stdin.as_mut().unwrap(),
            "{}",
            json!({"context":context,"publicKey":state["publicKey"]})
        )
        .unwrap();
        json!({"kind":"environment","id":id,"operationId":op,"version":version,"name":"Project","privateOwner":null,"ciphertext":self.read()["ciphertext"]})
    }
    pub fn envelope(
        &mut self,
        state: &Value,
        id: Uuid,
        private: Option<&str>,
        version: i64,
    ) -> Value {
        let op = Uuid::new_v4();
        let context = json!({"vaultId":state["vaultId"],"companyId":state["companyId"],"recoveryKeyId":state["recoveryKeyId"],"secretId":id,"operationId":op,"privateOwner":private,"version":version});
        writeln!(
            self.0.stdin.as_mut().unwrap(),
            "{}",
            json!({"context":context,"publicKey":state["publicKey"]})
        )
        .unwrap();
        json!({"kind":"key","id":id,"operationId":op,"version":version,"name":"Synthetic","privateOwner":private,"ciphertext":self.read()["ciphertext"]})
    }
}
impl Drop for Runner {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        let status = self.0.wait().unwrap();
        if !std::thread::panicking() {
            assert!(status.success())
        }
    }
}
pub async fn state(c: &Company) -> Value {
    c.service
        .client
        .get(c.service.url("/api/providers"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}
pub async fn edit(c: &Company, mut edit: Value, expected: u16) {
    let revision = state(c).await["revision"].as_i64().unwrap();
    edit["expectedRevision"] = json!(revision);
    if edit["operationId"].is_null() {
        edit["operationId"] = json!(Uuid::new_v4());
    }
    let response = c.service.post("/api/providers", edit.clone()).await;
    assert_eq!(response.status(), expected);
    let body = response.json::<Value>().await.unwrap();
    if expected == 200 {
        assert_eq!(body["revision"], revision + 1);
        let path = format!(
            "/api/providers/operations/{}",
            edit["operationId"].as_str().unwrap()
        );
        assert_eq!(
            c.service
                .client
                .get(c.service.url(&path))
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap(),
            body
        );
    }
}
