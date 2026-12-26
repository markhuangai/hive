// All credentials and settings are synthetic. The provider test uses a loopback endpoint.
// The browser tests exercise real listing GETs; here the same Post-GET cache boundary is
// populated directly so we can deterministically exercise both crash/settlement windows.
use super::*;
use crate::{api::Principal, organization};
use std::os::unix::fs::PermissionsExt;

mod readiness;

const MODEL: &str = "claude-opus-4-7";
const EXTRA: &str = "other-fixture-model";

struct Fixture {
    dir: tempfile::TempDir,
    path: PathBuf,
    pool: SqlitePool,
    host: Host,
    owner: String,
    op: Operation,
}
impl Fixture {
    async fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.yaml");
        std::fs::write(&path, format!("portal:\n  secret: {}\n", Uuid::new_v4())).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let pool = db::open(&dir.path().join("db")).await.unwrap();
        let op = Operation::new("fixture".into(), None, "fixture", "capability-publication");
        let host = Host::new(Settings::load(&path).unwrap(), None).unwrap();
        initialize(&pool, Some(&host), true, &op).await.unwrap();
        let owner: String = sqlx::query_scalar("SELECT owner_id FROM owners")
            .fetch_one(&pool)
            .await
            .unwrap();
        organization::setup(
            &pool,
            &Principal::Owner {
                owner_id: owner.clone(),
            },
            organization::SetupInput {
                operation_id: Uuid::new_v4(),
                company_name: "Fixture".into(),
                root_manager_name: "Root".into(),
            },
            &op,
        )
        .await
        .unwrap();
        Self {
            dir,
            path,
            pool,
            host,
            owner,
            op,
        }
    }
    fn provider(&self) -> Upstream {
        Upstream {
            name: "Fixture".into(),
            protocol: Protocol::Messages,
            base_url: "http://127.0.0.1:9".into(),
            api_key: "fixture-capability-key".into(),
            auth: Some(Auth::XApiKey),
            allowed_models: vec![MODEL.into()],
        }
    }
    async fn revision(&self) -> i64 {
        sqlx::query_scalar("SELECT revision FROM hive_runtime")
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }
    async fn request(&self, id: Option<Uuid>, evidence: Option<Vec<Observation>>) -> Value {
        let p = self.provider();
        let revision = self.revision().await;
        let mut value = json!({"id":id,"operationId":Uuid::new_v4(),"expectedRevision":revision,"name":p.name,
            "protocol":p.protocol,"baseUrl":p.base_url,"auth":p.auth,"apiKey":p.api_key,"allowedModels":p.allowed_models});
        if let Some(rows) = evidence {
            let draft = id.is_none().then(Uuid::new_v4);
            let scope = PreviewScope {
                owner: self.owner.clone(),
                id: id.map(|v| v.to_string()),
                draft,
                revision,
                verifier: p.verifier_for(""),
            };
            let handle = self
                .host
                .previews
                .lock()
                .unwrap()
                .record(scope, rows, Instant::now())
                .unwrap();
            value["previewReceipt"] = json!(handle);
            if let Some(draft) = draft {
                value["draftId"] = json!(draft);
            }
        }
        value
    }
    async fn save(&self, value: &Value) -> Result<Value> {
        self.host
            .save(
                &self.pool,
                serde_json::from_value(value.clone()).unwrap(),
                &self.op,
                &self.owner,
            )
            .await
    }
    async fn id(&self) -> Uuid {
        let id: String = sqlx::query_scalar("SELECT connection_id FROM portable_providers")
            .fetch_one(&self.pool)
            .await
            .unwrap();
        Uuid::parse_str(&id).unwrap()
    }
    async fn stored(&self) -> Vec<(String, String, bool)> {
        sqlx::query_as("SELECT model,levels,verified FROM model_capabilities ORDER BY model")
            .fetch_all(&self.pool)
            .await
            .unwrap()
    }
    async fn restart(&mut self) {
        self.host = Host::new(Settings::load(&self.path).unwrap(), None).unwrap();
        initialize(&self.pool, Some(&self.host), false, &self.op)
            .await
            .unwrap();
    }
}

fn high(id: &str) -> Observation {
    Observation::from_provider(
        id.into(),
        Some(json!({"effort":{"supported":true,"high":{"supported":true}}})),
    )
}
fn refused() -> Observation {
    Observation::from_provider(MODEL.into(), Some(json!({"effort":{"supported":false}})))
}

// Pure policy check: synthetic labels and markers only. Neither the provider nor
// a transport is contacted. A legacy DB's claim of eligibility is not sufficient.
#[test]
fn offline_models_and_binding_diagnostics_require_a_safe_published_identity() {
    const STORED: &str = "fixture-stored-marker";
    const OTHER: &str = "fixture-other-marker";
    const PORTAL: &str = "fixture-portal-marker";
    const DRAFT: &str = "fixture-draft-marker";
    let source = |name: &str, key: &str, models: Vec<String>| Upstream {
        name: name.into(),
        protocol: Protocol::Messages,
        base_url: "http://127.0.0.1:9".into(),
        api_key: key.into(),
        auth: None,
        allowed_models: models,
    };
    let mut doc = Document {
        portal: Portal {
            secret: PORTAL.into(),
        },
        logging: Logging::default(),
        providers: vec![
            source("fixture", STORED, vec![MODEL.into()]),
            source("other", OTHER, vec![EXTRA.into()]),
        ],
    };
    let proof = doc.providers[0].verifier();
    let yaml = serde_saphyr::to_string(&doc).unwrap();
    let safe = Document::parse(&yaml).unwrap();
    assert!(safe.permits_model_log("fixture", &proof, MODEL));
    assert!(!safe.permits_model_log("fixture", &[0; 32], MODEL));
    assert!(!safe.permits_model_log("different-destination", &proof, MODEL));
    assert!(!safe.permits_model_log("fixture", &proof, EXTRA));

    for marker in [STORED, OTHER, PORTAL] {
        let withheld = format!("fixture.{marker}");
        doc.providers[0].allowed_models.push(withheld.clone());
        let yaml = serde_saphyr::to_string(&doc).unwrap();
        assert_eq!(
            Document::parse(&yaml).err().as_deref(),
            Some("model-credential-echo")
        );
        // Independently refuse a persisted label even if it matches the exact
        // prior verifier and the document used to admit it.
        assert!(!doc.permits_model_log("fixture", &proof, &withheld));
        doc.providers[0].allowed_models.pop();
    }
    let privacy = safe.known_secrets(Some(DRAFT));
    let report =
        |label: String| ModelReport(label, vec![], Declaration::Omitted, "unknown-model", vec![]);
    let mut rows = ModelCapture::new(
        [STORED, OTHER, PORTAL, DRAFT]
            .into_iter()
            .map(|marker| report(format!("fixture.{marker}")))
            .chain([report(MODEL.into())]),
        |label| privacy.permits_model(label),
    );
    assert!(!privacy.permits_host(&format!("prefix.{}.test", OTHER.to_uppercase())));
    assert!(privacy.permits_host("provider.fixture.test"));
    assert_eq!((rows.visible, rows.omitted, rows.parts.len()), (1, 4, 1));
    let payload = &rows.parts[0];
    assert_eq!(
        serde_json::from_str::<Value>(payload).unwrap(),
        json!([[MODEL, [], "omitted", "unknown-model", []]])
    );
    assert!(
        [STORED, OTHER, PORTAL, DRAFT]
            .iter()
            .all(|marker| !payload.contains(*marker))
    );
    rows.withhold_all();
    assert_eq!((rows.visible, rows.omitted, rows.parts.len()), (0, 5, 0));
}

#[tokio::test]
async fn optional_diagnostics_omit_when_the_file_or_settings_lock_is_unverified() {
    let f = Fixture::new().await;
    let p = f.provider();
    assert_eq!(
        f.host.diagnostic_fields([Some(MODEL), Some(EXTRA)]),
        [Some(MODEL), Some(EXTRA)]
    );
    let target = f.host.diagnostic_target(&p, true).unwrap();
    assert_eq!(target.host.as_deref(), Some("127.0.0.1"));
    {
        let _writer = f.host.settings.write().await;
        assert_eq!(f.host.diagnostic_fields([Some(MODEL)]), [None]);
        let target = f.host.diagnostic_target(&p, true).unwrap();
        assert!(target.host.is_none());
        assert_eq!(target.omitted, Some("configuration-unverified"));
    }
    let contents = std::fs::read_to_string(&f.path).unwrap();
    std::fs::write(
        &f.path,
        format!("{contents}\n# changed outside this process\n"),
    )
    .unwrap();
    assert_eq!(f.host.diagnostic_fields([Some(MODEL)]), [None]);
    assert!(f.host.diagnostic_target(&p, true).unwrap().host.is_none());
}

#[tokio::test]
async fn portal_key_hints_require_a_verified_published_provider() {
    let f = Fixture::new().await;
    let owner = Principal::Owner {
        owner_id: f.owner.clone(),
    };
    f.save(&f.request(None, None).await).await.unwrap();
    let portal = || providers::read_catalog(&f.pool, &owner, Some(&f.host));
    let catalog = portal().await.unwrap();
    assert_eq!(catalog["configured"][0]["keyHint"], "fi*****-key");
    assert!(!catalog.to_string().contains(&f.provider().api_key));
    let external = providers::read(&f.pool, &owner).await.unwrap();
    assert!(external["configured"][0].get("keyHint").is_none());

    {
        let _writer = f.host.settings.write().await;
        assert!(portal().await.unwrap()["configured"][0]["keyHint"].is_null());
    }
    let mut change = f.request(Some(f.id().await), None).await;
    change["apiKey"] = json!("short!");
    f.save(&change).await.unwrap();
    let catalog = portal().await.unwrap();
    assert_eq!(catalog["configured"][0]["keyHint"], "*****");
    assert!(!catalog.to_string().contains("short!"));

    sqlx::query("UPDATE portable_providers SET verifier=zeroblob(32)")
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(portal().await.unwrap()["configured"][0]["keyHint"].is_null());
}

#[tokio::test]
async fn portal_hints_cannot_repeat_another_providers_key() {
    let f = Fixture::new().await;
    let owner = Principal::Owner {
        owner_id: f.owner.clone(),
    };
    // A valid key can look like its own mask or another provider's hint.
    let mut masked = f.request(None, None).await;
    masked["apiKey"] = json!("sk*****abcd");
    f.save(&masked).await.unwrap();
    let mut other = f.request(None, None).await;
    other["name"] = json!("Other");
    other["apiKey"] = json!("sk-synthetic-abcd");
    f.save(&other).await.unwrap();
    let catalog = providers::read_catalog(&f.pool, &owner, Some(&f.host))
        .await
        .unwrap();
    assert_eq!(catalog["configured"].as_array().unwrap().len(), 2);
    assert!(!catalog.to_string().contains("sk*****abcd"));
}

#[tokio::test]
async fn selected_receipt_only_same_file_replay_and_rotation() {
    let mut f = Fixture::new().await;
    let disk = std::fs::read(&f.path).unwrap();
    let add = f.request(None, Some(vec![high(MODEL), high(EXTRA)])).await;
    assert_eq!(std::fs::read(&f.path).unwrap(), disk);
    assert!(f.stored().await.is_empty());
    let mut stale = add.clone();
    stale["draftId"] = json!(Uuid::new_v4());
    assert_eq!(f.save(&stale).await.unwrap_err().0, "preview-expired");
    assert!(f.stored().await.is_empty());
    let saved = f.save(&add).await.unwrap();
    assert_eq!(
        f.stored().await,
        [(MODEL.into(), r#"["high"]"#.into(), true)]
    );
    assert!(
        sqlx::query_scalar::<_, Option<String>>("SELECT discovered FROM portable_providers")
            .fetch_one(&f.pool)
            .await
            .unwrap()
            .is_none()
    );
    f.restart().await;
    assert_eq!(f.save(&add).await.unwrap(), saved);
    let id = f.id().await;
    let same_file = f.request(Some(id), Some(vec![refused()])).await;
    let original_file = std::fs::read(&f.path).unwrap();
    let mut changed_key = same_file.clone();
    changed_key["apiKey"] = json!("rotated-fixture-key");
    assert_eq!(f.save(&changed_key).await.unwrap_err().0, "preview-expired");
    let saved = f.save(&same_file).await.unwrap();
    assert_eq!(std::fs::read(&f.path).unwrap(), original_file);
    assert_eq!(f.stored().await, [(MODEL.into(), "[]".into(), true)]);
    let omitted = f
        .request(
            Some(id),
            Some(vec![Observation::from_provider(MODEL.into(), None)]),
        )
        .await;
    f.save(&omitted).await.unwrap();
    assert_eq!(f.stored().await, [(MODEL.into(), "[]".into(), true)]);
    f.restart().await;
    assert_eq!(f.save(&same_file).await.unwrap(), saved);
    let before = f.request(Some(id), Some(vec![high(MODEL)])).await;
    let no_evidence = f.request(Some(id), None).await;
    f.save(&no_evidence).await.unwrap();
    let mut rebased = before.clone();
    rebased["expectedRevision"] = json!(f.revision().await);
    assert_eq!(f.save(&before).await.unwrap_err().0, "stale-revision");
    assert_eq!(f.save(&rebased).await.unwrap_err().0, "preview-expired");
    let mut rotated = f.request(Some(id), None).await;
    rotated["apiKey"] = json!("another-fixture-key");
    f.save(&rotated).await.unwrap();
    let current:i64=sqlx::query_scalar("SELECT count(*) FROM model_capabilities m JOIN provider_connections c ON c.id=m.connection_id AND c.destination_revision=m.destination_revision")
        .fetch_one(&f.pool).await.unwrap();
    assert_eq!(
        current, 0,
        "a key rotation without new evidence must not copy an old result"
    );
}

#[tokio::test]
async fn explicit_save_confirms_only_the_observed_pick_without_growing_a_full_listing() {
    const NOT_SEEN: &str = "allowed-but-not-observed";
    const NOT_SELECTED: &str = "observed-but-not-allowed";
    let discovered = std::iter::once(MODEL.to_owned())
        .chain((1..capabilities::MAX_MODELS).map(|i| format!("prior-fixture-model-{i}")))
        .collect::<Vec<_>>();
    let raw = discovered.iter().map(String::as_str).collect::<Vec<_>>();
    for same_file in [true, false] {
        let f = Fixture::new().await;
        let before = if same_file {
            json!([MODEL, EXTRA, NOT_SEEN])
        } else {
            json!([MODEL, NOT_SEEN])
        };
        let mut initial = f.request(None, None).await;
        initial["allowedModels"] = before.clone();
        f.save(&initial).await.unwrap();
        let connection = f.id().await;
        let id = connection.to_string();
        let mut db = f.pool.acquire().await.unwrap();
        replace_discovered(&mut db, &id, &raw).await.unwrap();
        drop(db);
        let eligible = async |model: &str| {
            let mut db = f.pool.acquire().await.unwrap();
            allowed(&mut db, &id, model).await.unwrap()
        };
        assert!(eligible(MODEL).await);
        assert!(!eligible(EXTRA).await);

        let evidence = || Some(vec![high(EXTRA), high(NOT_SELECTED)]);
        let mut stale = f.request(Some(connection), evidence()).await;
        stale["allowedModels"] = json!([MODEL, EXTRA, NOT_SEEN]);
        let mut manual = f.request(Some(connection), None).await;
        manual["allowedModels"] = before.clone();
        f.save(&manual).await.unwrap();
        assert!(
            !eligible(EXTRA).await,
            "manual save must not infer presence"
        );
        assert_eq!(f.save(&stale).await.unwrap_err().0, "stale-revision");
        stale["expectedRevision"] = json!(f.revision().await);
        assert_eq!(f.save(&stale).await.unwrap_err().0, "preview-expired");
        assert!(f.stored().await.is_empty());

        let previous_file = std::fs::read(&f.path).unwrap();
        let revision = f.revision().await;
        let mut selection = f.request(Some(connection), evidence()).await;
        selection["allowedModels"] = json!([MODEL, EXTRA, NOT_SEEN]);
        assert_eq!(f.revision().await, revision);
        assert_eq!(std::fs::read(&f.path).unwrap(), previous_file);
        assert!(
            !eligible(EXTRA).await,
            "preview must not change eligibility"
        );
        f.save(&selection).await.unwrap();
        assert_eq!(std::fs::read(&f.path).unwrap() == previous_file, same_file);
        assert!(eligible(MODEL).await);
        assert!(eligible(EXTRA).await);
        assert!(!eligible(NOT_SELECTED).await);
        assert!(!eligible(NOT_SEEN).await);
        assert_eq!(
            f.stored().await,
            [(EXTRA.into(), r#"["high"]"#.into(), true)]
        );
        let principal = Principal::Owner {
            owner_id: f.owner.clone(),
        };
        let catalog = providers::read(&f.pool, &principal).await.unwrap();
        assert_eq!(catalog["configured"][0]["models"], json!(&discovered));
        assert_eq!(
            catalog["configured"][0]["eligibleModels"],
            json!([MODEL, EXTRA])
        );

        let agent: String = sqlx::query_scalar("SELECT root_agent_id FROM companies")
            .fetch_one(&f.pool)
            .await
            .unwrap();
        let binding = serde_json::from_value(json!({
            "operationId":Uuid::new_v4(),"expectedRevision":f.revision().await,"kind":"direct",
            "agentId":agent,"connectionId":connection,"model":EXTRA,"effort":"high","seconds":30,"maxTurns":2,
        })).unwrap();
        providers::write(&f.pool, Some(&f.host), &principal, &f.op, binding)
            .await
            .unwrap();

        if same_file {
            let mut remove = f.request(Some(connection), None).await;
            remove["allowedModels"] = json!([MODEL, NOT_SEEN]);
            f.save(&remove).await.unwrap();
            let mut readd = f.request(Some(connection), None).await;
            readd["allowedModels"] = json!([MODEL, EXTRA, NOT_SEEN]);
            f.save(&readd).await.unwrap();
        } else {
            let mut tx = f.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
            replace_discovered(&mut tx, &id, &raw).await.unwrap();
            let dest: i64 = sqlx::query_scalar(
                "SELECT destination_revision FROM provider_connections WHERE id=?",
            )
            .bind(&id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            stop_invalid(&mut tx, &id, dest).await.unwrap();
            tx.commit().await.unwrap();
        }
        assert!(
            !eligible(EXTRA).await,
            "a newer withdrawal supersedes selected confirmation"
        );
        assert!(eligible(MODEL).await);
        let catalog = providers::read(&f.pool, &principal).await.unwrap();
        assert_eq!(catalog["bindings"][0]["enabled"], false);
        assert_eq!(catalog["configured"][0]["models"], json!(&discovered));
        assert_eq!(catalog["configured"][0]["eligibleModels"], json!([MODEL]));
        for query in [
            "SELECT count(*) FROM runtime_authorizations",
            "SELECT count(*) FROM runtime_attempts",
        ] {
            assert_eq!(
                sqlx::query_scalar::<_, i64>(query)
                    .fetch_one(&f.pool)
                    .await
                    .unwrap(),
                0
            );
        }
    }
}

#[tokio::test]
async fn restart_only_publishes_the_receipt_evidence_if_its_exact_file_was_installed() {
    let mut f = Fixture::new().await;
    let add = f.request(None, Some(vec![high(MODEL)])).await;
    f.save(&add).await.unwrap();
    let id = f.id().await;
    {
        let mut db = f.pool.acquire().await.unwrap();
        replace_discovered(&mut db, &id.to_string(), &[MODEL])
            .await
            .unwrap();
    }
    for published in [false, true] {
        let live = Settings::load(&f.path).unwrap();
        let mut next = live.document.clone();
        next.providers[0].name = "Renamed fixture".into();
        next.providers[0].allowed_models.push(EXTRA.into());
        let p = &next.providers[0];
        let mut staged = tempfile::NamedTempFile::new_in(f.dir.path()).unwrap();
        staged
            .write_all(serde_saphyr::to_string(&next).unwrap().as_bytes())
            .unwrap();
        staged.as_file().sync_all().unwrap();
        let ino = staged.as_file().metadata().unwrap().ino() as i64;
        let (_, stage) = staged.keep().unwrap();
        let op = Uuid::new_v4().to_string();
        let revision = f.revision().await + 1;
        let mut tx = f.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        sqlx::query("INSERT INTO provider_writes(operation_id,revision,intent,status) VALUES(?,?,?,'pending')")
            .bind(&op)
            .bind(revision)
            .bind(vec![9u8; 32])
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("INSERT INTO portable_pending VALUES(1,?,?,?,?)")
            .bind(&op)
            .bind(next.proof())
            .bind(stage.file_name().unwrap().to_str().unwrap())
            .bind(ino)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO provider_shares(id,owner_id,encrypted,expires_at,reservation)
                     SELECT ?,owner_id,randomblob(48),unixepoch()+600,? FROM owners",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&op)
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query("INSERT INTO portable_pending_evidence(operation_id,provider_name,verifier,evidence,prior_connection_id) VALUES(?,?,?,?,?)")
            .bind(&op).bind(&p.name).bind(p.verifier()).bind(sqlx::types::Json(vec![refused(), high(EXTRA)]))
            .bind(id.to_string()).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            f.stored().await,
            [(MODEL.into(), r#"["high"]"#.into(), true)],
            "pending intent is not a publication"
        );
        if published {
            std::fs::rename(&stage, &f.path).unwrap();
        }
        f.restart().await;
        let status: String =
            sqlx::query_scalar("SELECT status FROM provider_writes WHERE operation_id=?")
                .bind(&op)
                .fetch_one(&f.pool)
                .await
                .unwrap();
        assert_eq!(status, if published { "committed" } else { "cancelled" });
        let connection: Option<String> =
            sqlx::query_scalar("SELECT connection_id FROM provider_writes WHERE operation_id=?")
                .bind(&op)
                .fetch_one(&f.pool)
                .await
                .unwrap();
        assert_eq!(connection, published.then(|| id.to_string()));
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM provider_shares")
                .fetch_one(&f.pool)
                .await
                .unwrap(),
            0
        );
        assert_eq!(f.id().await, id);
        assert_eq!(
            f.stored().await[0].1,
            if published { "[]" } else { r#"["high"]"# }
        );
        let mut db = f.pool.acquire().await.unwrap();
        assert_eq!(
            allowed(&mut db, &id.to_string(), EXTRA).await.unwrap(),
            published
        );
        let raw: sqlx::types::Json<Vec<String>> =
            sqlx::query_scalar("SELECT discovered FROM portable_providers")
                .fetch_one(&mut *db)
                .await
                .unwrap();
        assert_eq!(raw.0, [MODEL]);
        let pending: i64 = sqlx::query_scalar("SELECT count(*) FROM portable_pending_evidence")
            .fetch_one(&f.pool)
            .await
            .unwrap();
        assert_eq!(pending, 0);
        assert!(!stage.exists());
    }
}

#[tokio::test]
async fn binding_save_enables_by_default_and_keeps_off_and_mode_independent() {
    let f = Fixture::new().await;
    let mut add = f.request(None, Some(vec![high(MODEL), high(EXTRA)])).await;
    add["allowedModels"] = json!([MODEL, EXTRA]);
    f.save(&add).await.unwrap();
    let id = f.id().await;
    let agent: String = sqlx::query_scalar("SELECT root_agent_id FROM companies")
        .fetch_one(&f.pool)
        .await
        .unwrap();
    let principal = Principal::Owner {
        owner_id: f.owner.clone(),
    };
    let submit = async |mut body: Value| {
        body["operationId"] = json!(Uuid::new_v4());
        body["expectedRevision"] = json!(f.revision().await);
        providers::write(
            &f.pool,
            Some(&f.host),
            &principal,
            &f.op,
            serde_json::from_value(body).unwrap(),
        )
        .await
    };
    let mut direct = json!({"kind":"direct","agentId":agent,"connectionId":id,"model":MODEL,"effort":"high","maxTurns":3,"seconds":30});
    let mut first = direct.clone();
    first["startMode"] = json!("manual");
    first["expectedStartModeRevision"] = json!(0);
    submit(first).await.unwrap();
    let state = async || {
        sqlx::query_as::<_,(String,Option<String>,bool,String,i64)>(
            "SELECT b.model,b.effort,b.enabled,m.mode,m.revision FROM portable_bindings b JOIN agent_start_modes m USING(agent_id) WHERE b.agent_id=?"
        ).bind(&agent).fetch_one(&f.pool).await.unwrap()
    };
    assert_eq!(
        state().await,
        (MODEL.into(), Some("high".into()), true, "manual".into(), 1)
    );
    direct["model"] = json!(EXTRA);
    direct["enabled"] = json!(false);
    submit(direct.clone()).await.unwrap();
    assert!(!state().await.2);
    // Provider settings alone never activate a binding that the owner stopped.
    let mut unchanged = f.request(Some(id), None).await;
    unchanged["allowedModels"] = json!([MODEL, EXTRA]);
    f.save(&unchanged).await.unwrap();
    assert!(!state().await.2);
    let mut bad = direct.clone();
    bad["model"] = json!(MODEL);
    bad["startMode"] = json!("automatic");
    bad["expectedStartModeRevision"] = json!(0);
    assert_eq!(submit(bad).await.unwrap_err().0, "stale-revision");
    assert_eq!(
        state().await,
        (EXTRA.into(), Some("high".into()), false, "manual".into(), 1)
    );
    direct.as_object_mut().unwrap().remove("enabled");
    direct["model"] = json!(MODEL);
    submit(direct.clone()).await.unwrap();
    assert_eq!(
        state().await,
        (MODEL.into(), Some("high".into()), true, "manual".into(), 1)
    );
    let denied = f.request(Some(id), Some(vec![refused()])).await;
    f.save(&denied).await.unwrap();
    assert_eq!(
        state().await,
        (MODEL.into(), Some("high".into()), true, "manual".into(), 1)
    );
    submit(direct.clone()).await.unwrap();
    for invalid in ["none", "minimal", "unknown"] {
        direct["effort"] = json!(invalid);
        assert_eq!(
            submit(direct.clone()).await.unwrap_err().0,
            "unsupported-effort"
        );
    }
    direct["effort"] = Value::Null;
    submit(direct).await.unwrap();
    assert_eq!(
        state().await,
        (MODEL.into(), None, true, "manual".into(), 1)
    );
    submit(json!({"kind":"off","agentId":agent})).await.unwrap();
    assert!(!state().await.2);
}

#[tokio::test]
async fn provider_test_uses_the_published_auth_and_model_without_saving() {
    use axum::{Json, Router, http::HeaderMap, routing::post};
    let f = Fixture::new().await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut config = f.request(None, None).await;
    config["baseUrl"] = json!(format!("http://{}/prefix", listener.local_addr().unwrap()));
    config["auth"] = json!("bearer");
    f.save(&config).await.unwrap();
    let (observed, mut calls) = tokio::sync::mpsc::unbounded_channel();
    let log = f.dir.path().join("provider-test.jsonl");
    let subscriber = tracing_subscriber::fmt()
        .json()
        .flatten_event(true)
        .with_max_level(tracing::Level::DEBUG)
        .with_writer(std::sync::Mutex::new(File::create(&log).unwrap()))
        .finish();
    let _trace = tracing::subscriber::set_default(subscriber);
    let app = Router::new().route(
        "/prefix/v1/messages",
        post(
            move |headers: HeaderMap, Json(input): Json<Value>| async move {
                observed.send((headers, input.clone())).unwrap();
                let content = if input.get("output_config").is_some() {
                    json!([{"type":"text","text":"hello fixture-capability-key"}])
                } else {
                    json!([{"type":"thinking","thinking":"no public reply fixture-capability-key"}])
                };
                Json(json!({"type":"message","role":"assistant","content":content}))
            },
        ),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let agent: String = sqlx::query_scalar("SELECT root_agent_id FROM companies")
        .fetch_one(&f.pool)
        .await
        .unwrap();
    let revision = f.revision().await;
    let connection = f.id().await;
    let check = async |model: &str, effort: Option<&str>| {
        let input = serde_json::from_value(json!({"agentId":agent,"expectedRevision":revision,
            "connectionId":connection,"model":model,"effort":effort}))
        .unwrap();
        providers::test_provider(&f.pool, Some(&f.host), input, &f.op).await
    };
    assert_eq!(check(EXTRA, None).await.unwrap_err().0, "model-not-allowed");
    assert_eq!(
        check(MODEL, Some("none")).await.unwrap_err().0,
        "unsupported-effort"
    );
    assert!(calls.try_recv().is_err());
    assert_eq!(
        check(MODEL, Some("max")).await.unwrap(),
        json!({"replied":true})
    );
    let (headers, body) = calls.try_recv().unwrap();
    assert!(headers["authorization"] == format!("Bearer {}", f.provider().api_key));
    assert!(!headers.contains_key("x-api-key"));
    assert_eq!(
        body,
        json!({"model":MODEL,"messages":[{"role":"user","content":"Hi"}],
        "max_tokens":1024,"stream":false,"output_config":{"effort":"max"}})
    );
    assert_eq!(check(MODEL, None).await.unwrap_err().0, "test-no-reply");
    assert!(calls.try_recv().unwrap().1.get("output_config").is_none());
    assert_eq!(f.revision().await, revision);

    // Queue a withdrawal ahead of credential resolution while the original model is still eligible.
    let mut withdrawal = f.request(Some(connection), None).await;
    withdrawal["baseUrl"] = config["baseUrl"].clone();
    withdrawal["auth"] = config["auth"].clone();
    withdrawal["allowedModels"] = json!([]);
    let guard = f.host.settings.read().await;
    let save = f.save(&withdrawal);
    let probe = check(MODEL, Some("max"));
    tokio::pin!(save, probe);
    tokio::select! {
        biased;
        _ = &mut save => panic!("save must wait for the settings lock"),
        _ = &mut probe => panic!("test must wait for the pending save"),
        _ = tokio::time::sleep(std::time::Duration::from_millis(100)) => {}
    }
    drop(guard);
    let (saved, result) = tokio::join!(save, probe);
    saved.unwrap();
    assert_eq!(result.unwrap_err().0, "stale-revision");
    assert!(
        calls.try_recv().is_err(),
        "withdrawn model received a test request"
    );

    let raw = std::fs::read_to_string(log).unwrap();
    assert!(!raw.contains(&f.provider().api_key));
    let events: Vec<Value> = raw
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|e| e["event"] == "provider.test" && e["operationId"] == f.op.id)
        .collect();
    assert_eq!(
        events
            .iter()
            .filter(|e| e["outcome"] == "dispatched")
            .count(),
        2
    );
    for (outcome, level) in [("captured", "DEBUG"), ("failed", "ERROR")] {
        let event = events.iter().find(|e| e["outcome"] == outcome).unwrap();
        assert_eq!(event["level"], level);
        assert_eq!(event["status"], 200);
        assert!(event["durationMs"].is_u64());
        assert!(
            event["responseBody"]
                .as_str()
                .unwrap()
                .contains("[REDACTED]")
        );
    }
    server.abort();
}

#[tokio::test]
async fn effort_metadata_is_advisory_and_past_invalidations_remain_off() {
    let f = Fixture::new().await;
    let config = f.request(None, Some(vec![high(MODEL)])).await;
    f.save(&config).await.unwrap();
    let id = f.id().await;
    let principal = Principal::Owner {
        owner_id: f.owner.clone(),
    };
    let agent: String = sqlx::query_scalar("SELECT root_agent_id FROM companies")
        .fetch_one(&f.pool)
        .await
        .unwrap();
    let revision = f.revision().await;
    let initial: providers::Edit = serde_json::from_value(json!({
        "operationId":Uuid::new_v4(),"expectedRevision":revision,"kind":"direct","agentId":agent,
        "connectionId":id,"model":MODEL,"effort":"high","seconds":30,"maxTurns":2,
    }))
    .unwrap();
    providers::write(&f.pool, Some(&f.host), &principal, &f.op, initial)
        .await
        .unwrap();
    {
        let live = f.host.settings.read().await;
        let mut tx = f.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        install_selected(&mut tx, &live.document, &f.provider(), &[refused()])
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    let catalog = providers::read(&f.pool, &principal).await.unwrap();
    assert_eq!(catalog["bindings"][0]["enabled"], true);
    assert_eq!(catalog["bindings"][0]["reason"], "runner-offline");
    // An upgrade must not silently re-enable previously stopped automation.
    sqlx::query("UPDATE portable_bindings SET enabled=0,invalidated_reason='provider-effort-withdrawn' WHERE agent_id=?")
        .bind(&agent).execute(&f.pool).await.unwrap();
    let catalog = providers::read(&f.pool, &principal).await.unwrap();
    assert_eq!(catalog["bindings"][0]["enabled"], false);
    assert_eq!(catalog["bindings"][0]["effort"], "high");
    assert_eq!(
        catalog["bindings"][0]["reason"],
        "provider-effort-withdrawn"
    );
    let mut db = f.pool.acquire().await.unwrap();
    let display = crate::tickets::start::readiness_for(&mut db, Some(&agent), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(display["status"], "invalid-binding");
    assert_eq!(display["nextAction"], "review-binding");
    assert_eq!(display["reason"], "provider-effort-withdrawn");
    drop(db);
    let off: providers::Edit = serde_json::from_value(json!({"operationId":Uuid::new_v4(),
        "expectedRevision":f.revision().await,"kind":"off","agentId":agent}))
    .unwrap();
    providers::write(&f.pool, Some(&f.host), &principal, &f.op, off)
        .await
        .unwrap();
    assert_eq!(
        providers::read(&f.pool, &principal).await.unwrap()["bindings"][0]["reason"],
        "automation-off"
    );
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM runtime_attempts")
            .fetch_one(&f.pool)
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn model_withdrawal_and_destination_change_remain_distinct_until_explicit_rebind() {
    let f = Fixture::new().await;
    let mut initial = f.request(None, None).await;
    initial["allowedModels"] = json!([MODEL, EXTRA]);
    f.save(&initial).await.unwrap();
    let id = f.id().await;
    let agent: String = sqlx::query_scalar("SELECT root_agent_id FROM companies")
        .fetch_one(&f.pool)
        .await
        .unwrap();
    let principal = Principal::Owner {
        owner_id: f.owner.clone(),
    };
    let bind = async |model: &str| {
        let edit = serde_json::from_value(json!({
            "kind": "direct",
            "agentId": agent,
            "connectionId": id,
            "model": model,
            "maxTurns": 2,
            "seconds": 30,
            "expectedRevision": f.revision().await,
            "operationId": Uuid::new_v4()
        }))
        .unwrap();
        providers::write(&f.pool, Some(&f.host), &principal, &f.op, edit).await
    };
    let stopped = async |model: &str, reason: &str, guidance: &str| {
        let catalog = providers::read(&f.pool, &principal).await.unwrap();
        let binding = &catalog["bindings"][0];
        assert_eq!(binding["agentId"], agent);
        assert_eq!(binding["connectionId"], id.to_string());
        assert_eq!(binding["model"], model);
        assert_eq!(binding["enabled"], false);
        assert_eq!(binding["reason"], reason);
        let mut db = f.pool.acquire().await.unwrap();
        let readiness = crate::tickets::start::readiness_for(&mut db, Some(&agent), None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(readiness["status"], "invalid-binding");
        assert_eq!(readiness["nextAction"], "review-binding");
        assert_eq!(readiness["reason"], reason);
        assert!(readiness["message"].as_str().unwrap().contains(guidance));
    };
    let install_listing = async |models: &[&str]| {
        // Inject only the completed listing at the existing post-GET storage boundary.
        // These are names, not settings changes, model calls, or agent authorizations.
        let mut tx = f.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        let id = id.to_string();
        let revision: i64 =
            sqlx::query_scalar("SELECT destination_revision FROM provider_connections WHERE id=?")
                .bind(&id)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
        replace_discovered(&mut tx, &id, models).await.unwrap();
        stop_invalid(&mut tx, &id, revision).await.unwrap();
        tx.commit().await.unwrap();
    };
    install_listing(&[MODEL, EXTRA]).await;
    bind(MODEL).await.unwrap();
    install_listing(&[EXTRA]).await;
    stopped(
        MODEL,
        "provider-model-withdrawn",
        "saved model was withdrawn",
    )
    .await;

    let revision = f.revision().await;
    assert_eq!(bind(MODEL).await.unwrap_err().0, "model-not-allowed");
    assert_eq!(f.revision().await, revision);
    install_listing(&[MODEL, EXTRA]).await;
    stopped(
        MODEL,
        "provider-model-withdrawn",
        "saved model was withdrawn",
    )
    .await;
    bind(EXTRA).await.unwrap();

    let mut moved = f.request(Some(id), None).await;
    moved["baseUrl"] = json!("http://127.0.0.1:10");
    moved["allowedModels"] = json!([MODEL, EXTRA]);
    f.save(&moved).await.unwrap();
    stopped(
        EXTRA,
        "provider-destination-changed",
        "saved provider destination changed",
    )
    .await;
    assert_eq!(f.id().await, id);
    bind(EXTRA).await.unwrap();
    let active = providers::read(&f.pool, &principal).await.unwrap();
    assert_eq!(active["bindings"][0]["enabled"], true);
    assert_eq!(active["runnerAvailable"], false);
    assert_eq!(active["bindings"][0]["reason"], "runner-offline");
    let attempts: i64 = sqlx::query_scalar("SELECT count(*) FROM runtime_attempts")
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert_eq!(attempts, 0);
}

#[tokio::test]
async fn active_settings_settlement_keeps_an_interrupted_save_distinct_from_a_new_save() {
    let f = Fixture::new().await;
    let add = f.request(None, None).await;
    f.save(&add).await.unwrap();
    let id = f.id().await;
    let original_file = std::fs::read(&f.path).unwrap();
    let revision = f.revision().await;
    let mut request = f.request(Some(id), None).await;
    request["allowedModels"] = json!([EXTRA]);
    let operation = Uuid::parse_str(request["operationId"].as_str().unwrap()).unwrap();

    // The process was interrupted after journaling and before renaming its staged file.
    let mut staged_document = Settings::load(&f.path).unwrap().document;
    staged_document.providers[0].allowed_models = vec![EXTRA.into()];
    let mut stage = tempfile::NamedTempFile::new_in(f.dir.path()).unwrap();
    stage
        .write_all(
            serde_saphyr::to_string(&staged_document)
                .unwrap()
                .as_bytes(),
        )
        .unwrap();
    stage.as_file().sync_all().unwrap();
    let inode = stage.as_file().metadata().unwrap().ino() as i64;
    let (_, stage) = stage.keep().unwrap();
    let parsed: Edit = serde_json::from_value(request.clone()).unwrap();
    let intent = db::digest(&serde_json::to_string(&parsed).unwrap());
    let mut tx = f.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
    sqlx::query(
        "INSERT INTO provider_writes(operation_id,revision,intent,status) VALUES(?,?,?,'pending')",
    )
    .bind(operation.to_string())
    .bind(revision + 1)
    .bind(intent)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("INSERT INTO portable_pending VALUES(1,?,?,?,?)")
        .bind(operation.to_string())
        .bind(staged_document.proof())
        .bind(stage.file_name().unwrap().to_str().unwrap())
        .bind(inode)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();

    let write_status = async || -> String {
        sqlx::query_scalar("SELECT status FROM provider_writes WHERE operation_id=?")
            .bind(operation.to_string())
            .fetch_one(&f.pool)
            .await
            .unwrap()
    };
    f.host.settle(&f.pool, Uuid::new_v4(), &f.op).await.unwrap();
    assert_eq!(write_status().await, "pending");
    assert_eq!(f.save(&request).await.unwrap_err().0, "pending-write");
    assert_eq!(std::fs::read(&f.path).unwrap(), original_file);

    // A separately opened settings file no longer describes the same pending edit.
    let mut independent = Settings::load(&f.path).unwrap().document;
    independent.logging.level = "debug".into();
    std::fs::write(&f.path, serde_saphyr::to_string(&independent).unwrap()).unwrap();
    assert_eq!(
        f.host
            .settle(&f.pool, operation, &f.op)
            .await
            .unwrap_err()
            .0,
        "config-write-ambiguous"
    );
    assert_eq!(write_status().await, "pending");
    assert_eq!(f.revision().await, revision);
    assert!(stage.is_file());

    std::fs::write(&f.path, &original_file).unwrap();
    f.host.settle(&f.pool, operation, &f.op).await.unwrap();
    assert_eq!(write_status().await, "cancelled");
    assert_eq!(f.revision().await, revision);
    assert_eq!(std::fs::read(&f.path).unwrap(), original_file);
    assert!(!stage.exists());
    assert_eq!(f.save(&request).await.unwrap_err().0, "cancelled-write");
    let next = Uuid::new_v4();
    request["operationId"] = json!(next);
    assert_eq!(
        f.save(&request).await.unwrap(),
        json!({"operationId": next, "revision": revision + 1})
    );
    let current = Settings::load(&f.path).unwrap();
    assert_eq!(current.document.providers[0].allowed_models, [EXTRA]);
    assert_eq!(write_status().await, "cancelled");
}

#[test]
fn portable_file_validation_reports_which_operator_setting_needs_correction() {
    let dir = tempfile::tempdir().unwrap();
    let file = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
    let valid = Document {
        portal: Portal {
            secret: Uuid::new_v4().to_string(),
        },
        logging: Logging::default(),
        providers: vec![Upstream {
            name: "Local catalog fixture".into(),
            protocol: Protocol::Messages,
            base_url: "http://127.0.0.1:9".into(),
            api_key: Uuid::new_v4().to_string(),
            auth: None,
            allowed_models: vec![MODEL.into(), EXTRA.into()],
        }],
    };
    let valid_text = serde_saphyr::to_string(&valid).unwrap();
    std::fs::write(file.path(), valid_text.as_bytes()).unwrap();
    assert!(Settings::load(file.path()).is_ok());

    let mut empty_portal = valid.clone();
    empty_portal.portal.secret.clear();
    let mut unsupported_log = valid.clone();
    unsupported_log.logging.level = "verbose".into();
    let mut duplicate_provider = valid.clone();
    duplicate_provider
        .providers
        .push(valid.providers[0].clone());
    let mut unsupported_protocol = valid.clone();
    unsupported_protocol.providers[0].protocol = Protocol::ChatCompletions;
    let mut empty_key = valid.clone();
    empty_key.providers[0].api_key.clear();
    let mut duplicate_model = valid.clone();
    duplicate_model.providers[0]
        .allowed_models
        .push(MODEL.into());
    for (candidate, reason) in [
        (empty_portal, "invalid-portal-secret"),
        (unsupported_log, "invalid-log-level"),
        (duplicate_provider, "invalid-provider-name"),
        (unsupported_protocol, "invalid-provider"),
        (empty_key, "invalid-provider"),
        (duplicate_model, "invalid-model-list"),
    ] {
        std::fs::write(file.path(), serde_saphyr::to_string(&candidate).unwrap()).unwrap();
        assert_eq!(Settings::load(file.path()).err().as_deref(), Some(reason));
    }

    // A document made oversized only by an extra comment is rejected before parsing.
    let oversized = format!("{valid_text}\n#{}", "x".repeat(MAX_BYTES as usize));
    std::fs::write(file.path(), oversized).unwrap();
    assert_eq!(
        Settings::load(file.path()).err().as_deref(),
        Some("config-too-large")
    );
    std::fs::write(file.path(), valid_text).unwrap();
    assert!(Settings::load(file.path()).is_ok());
}
