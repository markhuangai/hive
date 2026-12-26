use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Client, Method};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
use std::{path::PathBuf, time::Duration};
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub instance_id: String,
    pub key_id: String,
    pub public_key: String,
}

impl Status {
    /// The process identity reported by the relay is independent of any enrolled
    /// worker. Require the same pinned recovery key as the provider settings.
    pub fn matches_recovery_key(&self, pinned: Option<&str>) -> bool {
        pinned.is_none_or(|expected| expected == self.key_id)
    }
}

pub struct Adapter {
    client: Client,
    service: Zeroizing<String>,
    fingerprint: String,
    pub directory: PathBuf,
}
impl Adapter {
    pub fn configured() -> Option<Self> {
        let directory = PathBuf::from(std::env::var_os("HIVE_SOCKET_DIR")?);
        let service = Zeroizing::new(
            std::fs::read_to_string(std::env::var_os("HIVE_SERVICE_KEY_FILE")?).ok()?,
        );
        let fingerprint = std::env::var("HIVE_RECOVERY_KEY_ID").ok()?;
        if service.trim().len() < 32 || fingerprint.len() != 64 || !directory.is_absolute() {
            return None;
        }
        let client = Client::builder()
            .unix_socket(directory.join("runner.sock"))
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .no_proxy()
            .build()
            .ok()?;
        Some(Self {
            client,
            service,
            directory,
            fingerprint,
        })
    }
    pub async fn call<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Option<&Value>,
    ) -> Result<T, &'static str> {
        let mut req = self
            .client
            .request(
                if body.is_some() {
                    Method::POST
                } else {
                    Method::GET
                },
                format!("http://localhost/v1/{path}"),
            )
            .bearer_auth(self.service.trim());
        if matches!(path, "pricing" | "test") {
            req = req.timeout(Duration::from_secs(17));
        }
        if let Some(input) = body {
            req = req.json(input)
        }
        let response = req.send().await.map_err(|e| {
            if e.is_timeout() {
                "runner-timeout"
            } else {
                "runner-offline"
            }
        })?;
        if !response.status().is_success() {
            return Err("runner-rejected");
        }
        response.json().await.map_err(|_| "invalid-runner-response")
    }
    pub async fn status(&self) -> Result<Status, &'static str> {
        let status: Status = self.call("status", None).await?;
        let spki = status
            .public_key
            .trim()
            .strip_prefix("-----BEGIN PUBLIC KEY-----")
            .and_then(|v| v.strip_suffix("-----END PUBLIC KEY-----"))
            .ok_or("invalid-public-key")?;
        let der = STANDARD
            .decode(spki.split_whitespace().collect::<String>())
            .map_err(|_| "invalid-public-key")?;
        if status.key_id != self.fingerprint
            || crate::db::sha256_hex(&der) != self.fingerprint
            || status.instance_id.is_empty()
        {
            return Err("recovery-key-mismatch");
        }
        Ok(status)
    }
    pub async fn relay(
        &self,
        attempt: &str,
        body: axum::body::Bytes,
        beta: Option<&str>,
        timeout: Duration,
    ) -> reqwest::Result<reqwest::Response> {
        let mut req = self
            .client
            .post("http://localhost/v1/relay")
            .header("x-hive-attempt", attempt)
            .bearer_auth(self.service.trim())
            .timeout(timeout)
            .header("content-type", "application/json")
            .body(body);
        if let Some(value) = beta {
            req = req.header("anthropic-beta", value);
        }
        req.send().await
    }
}
