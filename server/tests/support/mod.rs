use serde_json::Value;
use std::{
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::Duration,
};

pub const PASSWORD: &str = "Hive acceptance password 42!";

pub struct Service {
    child: Option<Child>,
    collector: Option<Child>,
    pub client: reqwest::Client,
    pub base: String,
    pub directory: tempfile::TempDir,
    log: PathBuf,
}

impl Service {
    pub async fn start() -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let directory = tempfile::tempdir().unwrap();
        let log = directory.path().join("logs");
        let mut service = Self {
            child: None,
            collector: None,
            client: reqwest::Client::builder()
                .cookie_store(true)
                .build()
                .unwrap(),
            base: format!("http://{address}"),
            log,
            directory,
        };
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
        self.stop();
        let mut child = Command::new(env!("CARGO_BIN_EXE_hive"))
            .arg("serve")
            .arg("--data-dir")
            .arg(self.directory.path())
            .arg("--listen")
            .arg(self.base.strip_prefix("http://").unwrap())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        self.collector = Some(
            Command::new("python3")
                .arg(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../scripts/collect-logs.py"
                ))
                .arg(&self.log)
                .stdin(child.stderr.take().unwrap())
                .stdout(Stdio::null())
                .spawn()
                .unwrap(),
        );
        self.child = Some(child);
        for _ in 0..250 {
            if self.client.get(&self.base).send().await.is_ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("service did not start; safe startup log {}", self.logs());
    }
    pub fn logs(&self) -> String {
        let output = Command::new("python3")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../scripts/collect-logs.py"
            ))
            .arg("--read")
            .arg(&self.log)
            .output()
            .unwrap();
        assert!(output.status.success());
        String::from_utf8(output.stdout).unwrap()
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
