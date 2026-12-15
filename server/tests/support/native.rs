use std::{
    path::Path,
    process::{Child, Command},
};
use uuid::Uuid;

pub struct Worker {
    pub name: String,
    child: Child,
    profiles: Option<(tempfile::TempDir, std::path::PathBuf)>,
}
impl Worker {
    pub fn start(root: &Path, credential: &str, harness: &str, bin: &Path) -> Self {
        Self::with_capacity(root, credential, harness, bin, 1)
    }
    pub fn with_capacity(
        root: &Path,
        credential: &str,
        harness: &str,
        bin: &Path,
        capacity: u16,
    ) -> Self {
        std::fs::write(root.join("identity"), credential).unwrap();
        let name = format!("hive-session-{}", Uuid::new_v4());
        let app = std::fs::canonicalize("../runners/claude").unwrap();
        let helper = env!("CARGO_BIN_EXE_hive-session");
        let mut docker = Command::new("docker");
        if harness == "claude" {
            let digest = Command::new("sha256sum").arg(bin).output().unwrap();
            assert!(digest.status.success());
            docker.env(
                "HIVE_CLAUDE_SHA256",
                std::str::from_utf8(&digest.stdout[..64]).unwrap(),
            );
        }
        docker.arg("run");
        let profiles = std::env::var_os("LLVM_PROFILE_FILE").map(|pattern| {
            let destination = Path::new(&pattern)
                .parent()
                .unwrap()
                .canonicalize()
                .unwrap();
            let dir = tempfile::tempdir_in(&destination).unwrap();
            // The instrumented supervisor writes its default LLVM profile in its working directory.
            docker.args([
                "--workdir",
                "/profiles",
                "--mount",
                &format!("type=bind,src={},dst=/profiles", dir.path().display()),
            ]);
            (dir, destination)
        });
        let child = docker
            .args([
                "--rm",
                "--init",
                "--name",
                &name,
                "--network",
                "none",
                "--read-only",
                "--security-opt=no-new-privileges",
                "--cap-drop=ALL",
                "--cap-add=CHOWN",
                "--cap-add=SETUID",
                "--cap-add=SETGID",
                "--cap-add=KILL",
                "--cap-add=DAC_OVERRIDE",
                "--ipc=none",
                "--tmpfs",
                "/scratch:mode=0711",
                "--tmpfs",
                "/tmp:mode=0700",
                "--pids-limit=2048",
                "--mount",
                &format!("type=bind,src={},dst=/app,readonly", app.display()),
                "--mount",
                &format!("type=bind,src={},dst=/worker,readonly", root.display()),
                "--mount",
                &format!("type=bind,src={helper},dst=/bin/hive-session,readonly"),
                "--mount",
                &format!(
                    "type=bind,src={},dst=/usr/local/bin/{harness},readonly",
                    bin.display()
                ),
                "-e",
                &format!("HIVE_HARNESS={harness}"),
                "-e",
                "HIVE_BUILD_REVISION=local-test",
                "-e",
                "HIVE_CLAUDE_SHA256",
                "-e",
                &format!("HIVE_RUNNER_CAPACITY={capacity}"),
                "-e",
                "HIVE_RUNNER_FILE=/worker/identity",
                "-e",
                "HIVE_WORKER_SOCKET=/worker/worker.sock",
                "node:24-bookworm-slim",
                "node",
                "/app/src/remote.ts",
            ])
            .stderr(std::fs::File::create(root.join("diagnostics")).unwrap())
            .spawn()
            .unwrap();

        Self {
            name,
            child,
            profiles,
        }
    }
    pub fn exited(&mut self) -> bool {
        self.child.try_wait().unwrap().is_some()
    }
}
impl Drop for Worker {
    fn drop(&mut self) {
        if !self.exited() {
            assert!(
                Command::new("docker")
                    .args(["stop", "-t", "10", &self.name])
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
        }
        self.child.wait().unwrap();
        if let Some((dir, destination)) = &self.profiles {
            for entry in std::fs::read_dir(dir.path()).unwrap() {
                let file = entry.unwrap();
                if file.path().extension().is_some_and(|ext| ext == "profraw")
                    && file.file_type().unwrap().is_file()
                {
                    std::fs::rename(
                        file.path(),
                        destination.join(format!("server-{}.profraw", Uuid::new_v4())),
                    )
                    .unwrap();
                }
            }
        }
    }
}
