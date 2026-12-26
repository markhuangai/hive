use super::*;
use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
};
use uuid::Uuid;

struct Peer(Child);
impl Drop for Peer {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn portal_callback_uses_https_or_the_configured_loopback_port_only() {
    let mut hive = Service::unstarted();
    let config = hive.directory.path().join("config.yaml");
    std::fs::write(
        &config,
        format!("portal:\n  secret: \"{}\"\n", test_password()),
    )
    .unwrap();
    let env = std::collections::HashMap::from([("HIVE_COMPOSE_PORT".into(), "4183".into())]);
    hive.restart_configured(&env, None, Some(&config)).await;
    let login = hive
        .post("/api/sign-in", json!({"password":test_password()}))
        .await;
    let cookie = login
        .cookies()
        .find(|c| c.name() == "hive.sid" && c.path() == Some("/api"))
        .unwrap();
    let client = reqwest::Client::new();
    let request = |method, path: &str, host: &str| {
        client
            .request(method, hive.url(path))
            .header("Host", host)
            .header("Cookie", format!("hive.sid={}", cookie.value()))
    };
    for (host, scheme, callback, codex) in [
        (
            "localhost:4183",
            "http",
            Some("http://localhost:4183/oauth/callback"),
            true,
        ),
        ("localhost:4184", "http", None, false),
        ("192.168.1.20:4183", "http", None, false),
        (
            "hive.example",
            "https",
            Some("https://hive.example/oauth/callback"),
            false,
        ),
        (
            "hive.example:8443",
            "https",
            Some("https://hive.example:8443/oauth/callback"),
            false,
        ),
    ] {
        let settings = request(reqwest::Method::GET, "/api/oauth", host)
            .header("x-forwarded-proto", scheme)
            .header("x-forwarded-host", "other.example")
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        // Older tabs use callbackUrl to decide whether the Codex list was read.
        let legacy = if codex { callback } else { None };
        assert_eq!(settings.get("callbackUrl"), Some(&json!(legacy)), "{host}");
        assert_eq!(
            settings.get("browserCallbackUrl"),
            Some(&json!(callback)),
            "{host}"
        );
    }
    for path in ["/api/oauth/sign-in", "/api/oauth/complete"] {
        for origin in [
            None,
            Some("https://other.example"),
            Some("https://hive.example:8443"),
        ] {
            let mut post = request(reqwest::Method::POST, path, "hive.example")
                .header("x-forwarded-proto", "https");
            if let Some(origin) = origin {
                post = post.header("Origin", origin);
            }
            let rejected = post.json(&json!({})).send().await.unwrap();
            assert_eq!(rejected.status(), 403);
            assert_eq!(
                rejected.json::<Value>().await.unwrap()["code"],
                "origin-denied"
            );
        }
    }
}

#[tokio::test]
async fn external_authorization_survives_restart_but_cannot_cross_sessions_or_destinations() {
    let dir = tempfile::tempdir().unwrap();
    let mut peer = Peer(
        Command::new("node")
            .arg("../web/e2e/live/oauth-provider.ts")
            .arg(dir.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut line = String::new();
    BufReader::new(peer.0.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let meta: Value = serde_json::from_str(&line).unwrap();
    let issuer = meta["issuer"].as_str().unwrap();
    let resource = format!("{issuer}/mcp");
    let cert = dir.path().join("fixture.pem");
    let env =
        std::collections::HashMap::from([("SSL_CERT_FILE".into(), cert.display().to_string())]);
    let config = dir.path().join("config.yaml");
    std::fs::write(
        &config,
        format!("portal:\n  secret: \"{}\"\n", test_password()),
    )
    .unwrap();
    let mut hive = Service::unstarted();
    hive.restart_configured(&env, None, Some(&config)).await;
    let login = json!({"password":test_password()});
    assert_eq!(hive.post("/api/sign-in", login.clone()).await.status(), 200);
    let preview = hive
        .post(
            "/api/oauth/sign-in",
            json!({
                "url":resource, "expectedRevision":0, "preview":true, "clientId":"manual"
            }),
        )
        .await;
    assert_eq!(preview.status(), 200);
    assert_eq!(
        preview.json::<Value>().await.unwrap(),
        json!({"issuer":issuer,"tokenUrl":format!("{issuer}/token")})
    );
    let mismatch = hive.post("/api/oauth/sign-in",json!({
        "url":resource,"expectedRevision":0,"clientId":"manual","clientSecret":meta["secret"],
        "confirmedIssuer":issuer,"confirmedTokenUrl":format!("{issuer}/other")
    })).await;
    assert_eq!(mismatch.status(), 403);
    let start = hive
        .post(
            "/api/oauth/sign-in",
            json!({"url":resource,"expectedRevision":0}),
        )
        .await;
    assert_eq!(start.status(), 200);
    let state = start.json::<Value>().await.unwrap();
    let agent = reqwest::Client::builder()
        .tls_certs_merge([reqwest::Certificate::from_pem(&std::fs::read(cert).unwrap()).unwrap()])
        .cookie_store(true)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let response = agent
        .get(state["authorizationUrl"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 302);
    let callback = url::Url::parse(response.headers()["location"].to_str().unwrap()).unwrap();
    assert_eq!(callback.path(), "/oauth/callback");
    let proof = json!({"query":callback.query().unwrap()});
    hive.restart_configured(&env, None, Some(&config)).await;
    for (path, body, allowed) in [
        ("/api/sign-in", login, true),
        ("/api/oauth/complete", proof.clone(), false),
    ] {
        let r = agent
            .post(hive.url(path))
            .header("Origin", &hive.base)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().is_success(), allowed);
    }
    let completed = hive.post("/api/oauth/complete", proof).await;
    assert_eq!(completed.status(), 200);
    let receipt = completed.json::<Value>().await.unwrap();
    assert!(receipt["nonce"] == state["nonce"]);
    let browser = json!({"kind":"oauth","grantId":receipt["grantId"]});
    let machine = json!({"kind":"clientCredentials","tokenUrl":format!("{issuer}/token"),"clientId":"machine","clientSecret":meta["secret"],"scope":"search"});
    let test = |url: &str, credential: &Value| json!({"action":"test","operationId":Uuid::new_v4(),"expectedRevision":0,"name":"External","url":url,"credential":credential});
    assert!(
        !hive
            .post(
                "/api/registry",
                test(&format!("{issuer}/changed"), &browser)
            )
            .await
            .status()
            .is_success()
    );
    for credential in [&browser, &machine] {
        assert_eq!(
            hive.post("/api/registry", test(&resource, credential))
                .await
                .status(),
            200
        );
    }
    let mut save = test(&resource, &browser);
    save["action"] = json!("connection");
    assert_eq!(hive.post("/api/registry", save).await.status(), 200);
    hive.stop();
    assert!(!hive.logs().contains(meta["secret"].as_str().unwrap()));
}
