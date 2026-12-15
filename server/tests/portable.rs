use std::process::Command;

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
