use serde_json::Value;
use std::{
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::Duration,
};

pub fn test_password() -> &'static str {
    static PASSWORD: std::sync::LazyLock<String> =
        std::sync::LazyLock::new(|| uuid::Uuid::new_v4().to_string());
    &PASSWORD
}

pub struct Service {
    child: Option<Child>,
    collector: Option<Child>,
    pub client: reqwest::Client,
    pub base: String,
    pub directory: tempfile::TempDir,
    logs: Vec<PathBuf>,
}

impl Service {
    pub fn unstarted() -> Self {
        let directory = tempfile::tempdir().unwrap();
        Self {
            child: None,
            collector: None,
            client: reqwest::Client::builder()
                .cookie_store(true)
                .build()
                .unwrap(),
            base: String::new(),
            logs: Vec::new(),
            directory,
        }
    }
    pub async fn start() -> Self {
        let mut service = Self::unstarted();
        service.restart().await;
        service
    }
    pub fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }
    pub async fn post(&self, path: &str, body: Value) -> reqwest::Response {
        self.client
            .post(self.url(path))
            .header("Origin", &self.base)
            .json(&body)
            .send()
            .await
            .unwrap()
    }
    pub fn code(&self, seconds: u64) -> String {
        let output = Command::new(env!("CARGO_BIN_EXE_hive"))
            .arg("enroll-code")
            .arg("--data-dir")
            .arg(self.directory.path())
            .arg("--valid-seconds")
            .arg(seconds.to_string())
            .output()
            .unwrap();
        assert!(output.status.success(), "local enrollment CLI must succeed");
        String::from_utf8(output.stdout).unwrap().trim().into()
    }
    pub async fn restart(&mut self) {
        self.restart_with(&std::collections::HashMap::new()).await
    }
    pub async fn restart_with(&mut self, env: &std::collections::HashMap<String, String>) {
        self.restart_with_origin(env, None).await;
    }
    pub async fn restart_with_origin(
        &mut self,
        env: &std::collections::HashMap<String, String>,
        public_origin: Option<&str>,
    ) {
        self.restart_configured(env, public_origin, None).await;
    }
    pub async fn restart_configured(
        &mut self,
        env: &std::collections::HashMap<String, String>,
        public_origin: Option<&str>,
        config: Option<&std::path::Path>,
    ) {
        self.stop();
        let log = self
            .directory
            .path()
            .join(format!("logs-{}", self.logs.len()));
        self.logs.push(log.clone());
        let listen = self.base.strip_prefix("http://").unwrap_or("127.0.0.1:0");
        let mut server = Command::new(env!("CARGO_BIN_EXE_hive"));
        server.arg("serve");
        if let Some(config) = config {
            server.arg("--config").arg(config);
        }
        if let Some(origin) = public_origin {
            server.args(["--public-origin", origin]);
        }
        self.child = Some(
            server
                .envs(env)
                .arg("--data-dir")
                .arg(self.directory.path())
                .arg("--listen")
                .arg(listen)
                .env("HIVE_LOG", "info")
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let stderr = self.child.as_mut().unwrap().stderr.take().unwrap();
        self.collector = Some(
            Command::new("python3")
                .arg(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../scripts/collect-logs.py"
                ))
                .arg(&log)
                .stdin(stderr)
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        let mut reported = false;
        for _ in 0..250 {
            if let Some(status) = self.child.as_mut().unwrap().try_wait().unwrap() {
                self.cleanup();
                let captured = std::fs::read_to_string(log.join("service.jsonl"));
                let cause = match captured {
                    Ok(lines) => lines
                        .lines()
                        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                        .find(|event| event["event"] == "startup" && event["level"] == "ERROR")
                        .and_then(|event| event["reason"].as_str().map(str::to_owned))
                        .unwrap_or_else(|| "no startup error captured".into()),
                    Err(error) => format!("capture unavailable: {error}"),
                };
                panic!("service exited before readiness: {status}; startup: {cause}");
            }
            if let Some(status) = self.collector.as_mut().unwrap().try_wait().unwrap() {
                panic!("collector exited before readiness: {status}");
            }
            let capture = match std::fs::read_to_string(log.join("service.jsonl")) {
                Ok(capture) => capture,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
                Err(error) => panic!("cannot read startup diagnostics: {error}"),
            };
            for line in capture
                .split_inclusive('\n')
                .filter(|line| line.ends_with('\n'))
            {
                let event: Value = serde_json::from_str(line).expect("valid service diagnostic");
                if event["event"] == "listening" {
                    let address: std::net::SocketAddr = event["address"]
                        .as_str()
                        .expect("listening address")
                        .parse()
                        .expect("socket address");
                    assert!(address.ip().is_loopback() && address.port() != 0);
                    let base = format!("http://{address}");
                    assert!(self.base.is_empty() || self.base == base);
                    self.base = base;
                    reported = true;
                    break;
                }
            }
            if reported
                && tokio::time::timeout(Duration::from_secs(1), self.client.get(&self.base).send())
                    .await
                    .is_ok_and(|result| result.is_ok_and(|response| response.status().is_success()))
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("service did not start; safe startup log {}", self.logs());
    }
    pub fn log_dir(&self) -> &std::path::Path {
        self.logs.last().expect("service has been started")
    }
    pub fn logs(&self) -> String {
        self.logs
            .iter()
            .map(|log| {
                let output = Command::new("python3")
                    .arg(concat!(
                        env!("CARGO_MANIFEST_DIR"),
                        "/../scripts/collect-logs.py"
                    ))
                    .arg("--read")
                    .arg(log)
                    .output()
                    .unwrap();
                assert!(output.status.success());
                String::from_utf8(output.stdout).unwrap()
            })
            .collect()
    }
    fn cleanup(&mut self) -> bool {
        fn finish(mut child: Child, terminate: bool) -> bool {
            if terminate && child.try_wait().is_ok_and(|status| status.is_none()) {
                let _ = Command::new("kill")
                    .arg("-TERM")
                    .arg(child.id().to_string())
                    .status();
            }
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            loop {
                match child.try_wait() {
                    Ok(Some(status)) => return status.success(),
                    Ok(None) if std::time::Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(20))
                    }
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        return false;
                    }
                }
            }
        }
        let service_ok = self.child.take().is_none_or(|child| finish(child, true));
        let collector_ok = self
            .collector
            .take()
            .is_none_or(|child| finish(child, false));
        service_ok && collector_ok
    }
    pub fn stop(&mut self) {
        assert!(
            self.cleanup(),
            "service and collector shut down cleanly within five seconds"
        );
    }
}
impl Drop for Service {
    fn drop(&mut self) {
        if !self.cleanup() {
            eprintln!("Hive test processes did not shut down cleanly");
        }
    }
}
