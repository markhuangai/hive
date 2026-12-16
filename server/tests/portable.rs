use std::process::Command;

#[test]
fn container_prepares_private_storage_before_serving() {
    let result = Command::new("docker")
        .args([
            "run", "--rm", "--network=none", "--read-only", "--security-opt=no-new-privileges",
            "--cap-drop=ALL", "--cap-add=CHOWN", "--cap-add=SETUID", "--cap-add=SETGID",
            "--tmpfs=/data", "--tmpfs=/etc/hive", "--tmpfs=/run/workers", "--tmpfs=/tmp",
            "--workdir=/tmp", "--env=HIVE_DATA_DIR=/data",
            "--mount=type=bind,src=/etc/ssl/certs/ca-certificates.crt,dst=/etc/ssl/certs/ca-certificates.crt,readonly",
            concat!("--mount=type=bind,src=", env!("CARGO_BIN_EXE_hive"), ",dst=/bin/hive,readonly"),
            "debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0",
            "bash", "-eu", "-c", r#"
            owner() { setpriv --reuid=10001 --regid=10001 --clear-groups "$@"; }
            LLVM_PROFILE_FILE=/tmp/server.profraw hive --portable-container serve --container --config /etc/hive/config.yaml >&2 &
            pid=$!
            attempts=0
            until hive --portable-container health >&2; do
                (( ++attempts < 50 )) && jobs -pr | grep -qx "$pid" || exit 1
                sleep 0.2
            done
            test "$(owner stat -c %u:%g:%a /etc/hive/config.yaml)" = 10001:10001:600
            # LLVM creates the file as root at startup but writes it after Hive drops privileges.
            if test -f server.profraw; then chown 10001:10001 server.profraw; fi
            owner bash -c 'kill -TERM "$1"' _ "$pid"
            wait "$pid"
            if test -f server.profraw; then owner cat server.profraw; fi
            "#,
        ])
        .output()
        .expect("run isolated Hive server");
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    // The server writes its LLVM profile inside the container's private tmpfs.
    if let Some(pattern) = std::env::var_os("LLVM_PROFILE_FILE") {
        let dir = std::path::Path::new(&pattern).parent().unwrap();
        assert!(!result.stdout.is_empty());
        std::fs::write(
            dir.join(format!("server-{}.profraw", uuid::Uuid::new_v4())),
            result.stdout,
        )
        .unwrap();
    }
}

#[test]
fn portable_installation() {
    for script in ["portable.py", "direct.py"] {
        let status = Command::new("python3")
            .arg(format!("../tests/self-host/{script}"))
            .arg(env!("CARGO_BIN_EXE_hive"))
            .status()
            .expect("run portable acceptance");
        assert!(status.success(), "{script}");
    }
}
