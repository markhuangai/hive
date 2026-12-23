use std::process::Command;

#[test]
fn container_prepares_private_storage_before_serving() {
    check_container(None, None);
    for supplied in [
        None,
        Some("644"),
        Some("000"),
        Some("200"),
        Some("interrupted"),
    ] {
        check_container(Some(("1101", "1102")), supplied);
    }
}

fn check_container(ids: Option<(&str, &str)>, supplied: Option<&str>) {
    let mut docker = Command::new("docker");
    docker.args(["run", "--rm"]);
    if let Some(case) = supplied {
        docker.arg(format!("--env=SUPPLIED={case}"));
    }
    if let Some((uid, gid)) = ids {
        docker.args([
            format!("--env=USER_UID={uid}"),
            format!("--env=USER_GID={gid}"),
        ]);
    }
    let result = docker
        .args([
            "--network=none", "--read-only", "--security-opt=no-new-privileges",
            "--cap-drop=ALL", "--cap-add=CHOWN", "--cap-add=SETUID", "--cap-add=SETGID",
            "--tmpfs=/data", "--tmpfs=/etc/hive", "--tmpfs=/run/workers", "--tmpfs=/tmp",
            "--workdir=/tmp", "--env=HIVE_DATA_DIR=/data",
            "--mount=type=bind,src=/etc/ssl/certs/ca-certificates.crt,dst=/etc/ssl/certs/ca-certificates.crt,readonly",
            concat!("--mount=type=bind,src=", env!("CARGO_BIN_EXE_hive"), ",dst=/bin/hive,readonly"),
            "debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0",
            "bash", "-eu", "-c", r#"
            uid=${USER_UID:-10001}
            gid=${USER_GID:-10001}
            owner() { setpriv --reuid="$uid" --regid="$gid" --clear-groups "$@"; }
            if env -u USER_GID USER_UID=1101 hive --portable-container serve --container --config /etc/hive/config.yaml 2>error; then exit 1; fi
            grep -q 'set both USER_UID and USER_GID' error
            test "$(stat -c %u /data)" = 0
            if test -n "${SUPPLIED:-}"; then
                chmod 755 /data /etc/hive /run/workers
                printf '# Preserve this file\nportal:\n  secret: "%s"\n' "$(cat /proc/sys/kernel/random/uuid)" >expected
                config=/etc/hive/config.yaml
                unchanged() {
                    before=$(stat -c '%u:%g:%a:%i' /data /etc/hive /run/workers "$config")
                    status=0
                    timeout 10 hive --portable-container serve --container --config "$config" 2>error || status=$?
                    test "$status" = 1
                    grep -q "$1" error
                    test "$before" = "$(stat -c '%u:%g:%a:%i' /data /etc/hive /run/workers "$config")"
                }
                if test "$SUPPLIED" = interrupted; then
                    cp expected "$config"
                    chmod 600 "$config"
                    chown "$uid:$gid" "$config"
                    unchanged unsafe-root-owned-config
                    # Confirmed fresh install: finish only the directory handoff.
                    chmod 700 /etc/hive
                    chown "$uid:$gid" /etc/hive
                elif test "$SUPPLIED" = 644; then
                    ln -s /tmp/expected "$config"
                    unchanged unsafe-root-owned-config
                    unlink "$config"
                    cp expected "$config"
                    chmod 644 "$config"
                    ln "$config" /etc/hive/link
                    unchanged 'unsafe-root-owned-config\|nonempty-root-owned-directory'
                    unlink /etc/hive/link
                    touch /etc/hive/.extra
                    unchanged nonempty-root-owned-directory
                    unlink /etc/hive/.extra
                    touch /run/workers/identity
                    unchanged nonempty-root-owned-directory
                    unlink /run/workers/identity
                    touch /data/hive.sqlite3
                    unchanged nonempty-root-owned-directory
                    unlink /data/hive.sqlite3
                    chmod 700 /data
                    chown "$uid:$gid" /data
                    unchanged nonempty-root-owned-directory
                    chown 0:0 /data
                    chmod 755 /data
                else
                    cp expected "$config"
                    chmod "$SUPPLIED" "$config"
                fi
            fi
            LLVM_PROFILE_FILE=/tmp/server.profraw hive --portable-container serve --container --config /etc/hive/config.yaml >&2 &
            pid=$!
            attempts=0
            until hive --portable-container health >&2; do
                (( ++attempts < 50 )) && jobs -pr | grep -qx "$pid" || exit 1
                sleep 0.2
            done
            for dir in /data /etc/hive /run/workers; do
                test "$(owner stat -c %u:%g:%a "$dir")" = "$uid:$gid:700"
            done
            test "$(owner stat -c %u:%g:%a /etc/hive/config.yaml)" = "$uid:$gid:600"
            if test -n "${SUPPLIED:-}"; then owner cmp expected /etc/hive/config.yaml; fi
            owner test -r /data/hive.sqlite3
            for group in "$gid" 1104; do
                setpriv --reuid=1103 --regid="$group" --clear-groups bash -ec '
                    for dir in /data /etc/hive /run/workers; do
                        test ! -x "$dir"
                        test ! -r "$dir"
                    done
                    test ! -r /etc/hive/config.yaml
                    test ! -r /data/hive.sqlite3
                '
            done
            hive --portable-container check-config --config /etc/hive/config.yaml >&2
            # LLVM creates the file as root at startup but writes it after Hive drops privileges.
            if test -f server.profraw; then chown "$uid:$gid" server.profraw; fi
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
            .arg("-B")
            .arg(format!("../tests/self-host/{script}"))
            .arg(env!("CARGO_BIN_EXE_hive"))
            .status()
            .expect("run portable acceptance");
        assert!(status.success(), "{script}");
    }
}
