use crate::{config, db};

#[test]
fn origin_policy_matches_scheme_host_port_and_requires_browser_origin() {
    let allowed = vec![
        "http://127.0.0.1:4183".into(),
        "https://hive.example".into(),
    ];
    assert!(config::allowed_request(
        "127.0.0.1:4183",
        Some("http://127.0.0.1:4183"),
        true,
        &allowed
    ));
    assert!(config::allowed_request(
        "hive.example",
        None,
        false,
        &allowed
    ));
    for (host, origin) in [
        ("hive.example", Some("http://hive.example")),
        ("hive.example", Some("https://hive.example:4000")),
        ("evil.example", Some("https://hive.example")),
        ("hive.example", None),
    ] {
        assert!(!config::allowed_request(host, origin, true, &allowed));
    }
    assert_eq!(
        config::public_origin("https://hive.example").unwrap(),
        "https://hive.example"
    );
    for input in [
        "https://user:secret@hive.example",
        "http://hive.example",
        "https://hive.example/path",
        "https://hive.example/?q=1",
        "https://hive.example/#x",
        "invalid",
    ] {
        assert!(config::public_origin(input).is_err());
    }
}

#[test]
fn random_credentials_are_independent_and_passwords_verify_with_argon2id() {
    let a = db::secret().unwrap();
    let b = db::secret().unwrap();
    assert!(db::valid_secret(&a) && db::valid_secret(&b));
    assert!(db::digest(&a) != db::digest(&b));
    for value in ["", "a", "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!"] {
        assert!(!db::valid_secret(value));
    }
    assert!(!db::valid_password("short"));
    assert!(!db::valid_password(&"a".repeat(257)));
    assert!(db::valid_password("strong test password"));
    let hash = db::hash_password("strong test password").unwrap();
    assert!(hash.starts_with("$argon2id$"));
    assert!(db::verify_password("strong test password", &hash));
    assert!(!db::verify_password("wrong password", &hash));
    assert!(!db::verify_password("strong test password", "invalid"));
}
