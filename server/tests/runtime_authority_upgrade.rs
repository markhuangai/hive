//! Schema-10 migration fixtures only. No worker connects and no provider is contacted.
use sqlx::{SqlitePool, sqlite::SqlitePoolOptions};

const ROOT: &str = "agent-00000000-0000-4000-8000-000000000001";
const OTHER: &str = "agent-00000000-0000-4000-8000-000000000002";
const OFF: &str = "agent-00000000-0000-4000-8000-000000000003";

#[derive(Clone, Copy, Debug)]
enum Store {
    Relay,
    Portable,
}

async fn schema_ten(store: Store) -> SqlitePool {
    let db = SqlitePoolOptions::new()
        .max_connections(1)
        .connect("sqlite::memory:")
        .await
        .unwrap();
    sqlx::migrate!().run_to(10, &db).await.unwrap();
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(
        r#"
        INSERT INTO owners(singleton,owner_id,password_hash,created_at)
          VALUES(1,'fixture-owner','not-an-auth-credential',1);
        INSERT INTO companies(singleton,id,owner_id,name,root_agent_id,board_id,revision,
                             setup_operation_id,setup_company_name,setup_manager_name,created_at)
          VALUES(1,'fixture-company','fixture-owner','Fixture',
            'agent-00000000-0000-4000-8000-000000000001','fixture-board',0,'fixture-setup','Fixture','Root','1');
        INSERT INTO agents(id,company_id,kind,name,manager_id,role,responsibilities,scale,created_at)
          VALUES('agent-00000000-0000-4000-8000-000000000001','fixture-company','manager','Root',NULL,'','',NULL,'1'),
                ('agent-00000000-0000-4000-8000-000000000002','fixture-company','sme','Other',
                 'agent-00000000-0000-4000-8000-000000000001','','',1,'1'),
                ('agent-00000000-0000-4000-8000-000000000003','fixture-company','sme','Off',
                 'agent-00000000-0000-4000-8000-000000000001','','',1,'1');
        INSERT INTO boards(id,company_id,owner_agent_id,team_name,prefix,created_at)
          SELECT 'fixture-board',id,root_agent_id,'Fixture','FX','1' FROM companies;
        INSERT INTO prefixes VALUES('FX','fixture-board','1');
        INSERT INTO tickets(id,ticket_key,number,company_id,issuer_id,board_id,requester_id,
                            assignee_id,kind,status,ready_ms,updated_ms)
          SELECT 'fixture-ticket','FX-1',1,id,board_id,board_id,owner_id,root_agent_id,
            'work','todo',1,1 FROM companies;
        INSERT INTO ticket_actions(id,ticket_id,actor,kind,ready_ms)
          SELECT 'fixture-action',id,assignee_id,'assignment',1 FROM tickets;
        INSERT INTO provider_connections(id,name,provider,base_url,enabled,revision,destination_revision,protocol)
          VALUES('fixture-provider','Fixture','claude','https://127.0.0.1:1',1,1,1,'messages');
        "#,
    )
    .execute(&mut *tx)
    .await
    .unwrap();

    let binding_sql = match store {
        Store::Relay => {
            r#"
            UPDATE hive_runtime SET recovery_key_id=lower(hex(zeroblob(32)));
            INSERT INTO provider_keys(id,name,version,revoked,ciphertext,operation_id,recovery_key_id)
              SELECT 'fixture-key','Fixture',1,0,'synthetic-no-key-envelope','fixture-key-write',recovery_key_id
              FROM hive_runtime;
            UPDATE provider_connections SET shared_key_id='fixture-key';
            INSERT INTO provider_approvals VALUES('fixture-key','fixture-provider',1);
            INSERT INTO provider_grants SELECT 'fixture-key',id FROM agents;
            INSERT INTO model_prices(connection_id,destination_revision,model,revision,custom)
              VALUES('fixture-provider',1,'fixture-model',1,'{"input":1,"output":1}');
            INSERT INTO agent_bindings(agent_id,connection_id,key_id,destination_revision,model,
                                       max_turns,seconds,budget,enabled,levels,harness)
              SELECT id,'fixture-provider','fixture-key',1,'fixture-model',2,30,1,name<>'Off','[]','claude'
              FROM agents;
        "#
        }
        Store::Portable => {
            r#"
            INSERT INTO portable_store(singleton,document_hash) VALUES(1,zeroblob(32));
            INSERT INTO portable_providers(connection_id,verifier,auth,allowed)
              VALUES('fixture-provider',zeroblob(32),'x-api-key','["fixture-model"]');
            INSERT INTO portable_bindings(agent_id,connection_id,destination_revision,model,enabled,harness,max_turns,seconds)
              SELECT id,'fixture-provider',1,'fixture-model',name<>'Off','claude',2,30 FROM agents;
        "#
        }
    };
    sqlx::raw_sql(binding_sql).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    db
}

async fn upgrade(db: &SqlitePool) {
    sqlx::migrate!().run(db).await.unwrap();
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT max(version) FROM _sqlx_migrations")
            .fetch_one(db)
            .await
            .unwrap(),
        17,
    );
    for count in [
        "SELECT count(*) FROM runtime_authorizations",
        "SELECT count(*) FROM authorized_runtime_workers",
    ] {
        assert_eq!(
            sqlx::query_scalar::<_, i64>(count)
                .fetch_one(db)
                .await
                .unwrap(),
            0
        );
    }
}

async fn assert_disposition(db: &SqlitePool, agent: &str, enabled: bool, reason: &str) {
    let actual: (bool, String, bool, bool) = sqlx::query_as(
        "SELECT b.enabled,u.reason,u.reported,u.installation_id=h.installation_id
         FROM effective_bindings b JOIN runtime_authority_upgrade u ON u.agent_id=b.agent_id
         CROSS JOIN hive_runtime h WHERE b.agent_id=?",
    )
    .bind(agent)
    .fetch_one(db)
    .await
    .unwrap();
    assert_eq!(actual, (enabled, reason.to_owned(), false, true), "{agent}");
}

#[tokio::test]
async fn hive_84_old_matching_launch_is_not_owner_approval_for_an_enrollment() {
    for store in [Store::Relay, Store::Portable] {
        let db = schema_ten(store).await;
        let mut tx = db.begin().await.unwrap();
        sqlx::raw_sql(
            r#"
            UPDATE tool_policies SET native_allowed=1,
              policy='{"files":"off","web":"off","hosts":[],"shell":"off","commands":[]}' WHERE id='instance';
            INSERT INTO tool_policies(id,agent_id,policy,native_allowed)
              SELECT 'agent:'||root_agent_id,root_agent_id,policy,1 FROM companies,tool_policies WHERE tool_policies.id='instance';
            INSERT INTO remote_runners(id,name,token_digest,instance,epoch,lease_until,capacity,
                                       compatible,harness,workspace,shell,claude,cli_version,build_revision,protocol_version)
              VALUES('00000000-0000-4000-8000-000000000101','Fixture',randomblob(32),
                '00000000-0000-4000-8000-000000000102',3,unixepoch()+60,1,1,'claude',1,1,1,
                '2.1.347','fixture-build',CASE WHEN EXISTS(SELECT 1 FROM portable_store) THEN 2 ELSE 1 END);
            UPDATE ticket_actions SET attempt_id='fixture-claim',slot=1,claimed_ms=2;
            UPDATE tickets SET status='in-progress';
            INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,
                                         claim_id,slot,status,reason,operation_id,started_at,lease_until,
                                         token_digest,runner_instance,config,generation,runner_id,runner_epoch)
              SELECT 'fixture-runtime',h.installation_id,a.actor,t.ticket_key,a.id,a.kind,a.attempt_id,a.slot,
                'running','launched','fixture-runtime-op',unixepoch(),unixepoch()+60,randomblob(32),w.instance,
                json_object('agentId',a.actor,'instance',w.instance,'harness',w.harness,'provider','claude','model','fixture-model'),
                1,w.id,w.epoch
              FROM hive_runtime h,remote_runners w,tickets t,ticket_actions a;
            INSERT INTO runtime_events(attempt_id,kind,at,detail)
              VALUES('fixture-runtime','runtime.launch',unixepoch(),'{"operationId":"fixture-runtime-op","attempt":1}');
            "#,
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();
        assert!(
            sqlx::query_scalar::<_, bool>(
                "SELECT b.enabled AND a.native_allowed AND i.native_allowed AND w.compatible
                   AND w.token_digest IS NOT NULL AND r.runner_epoch=w.epoch AND r.runner_instance=w.instance
                   AND r.config->>'$.harness'=w.harness AND b.harness=w.harness
                   AND EXISTS(SELECT 1 FROM runtime_events e WHERE e.attempt_id=r.id AND e.kind='runtime.launch')
                 FROM runtime_attempts r JOIN effective_bindings b ON r.agent_id=b.agent_id
                 JOIN tool_policies a ON a.agent_id=b.agent_id JOIN tool_policies i ON i.id='instance'
                 JOIN remote_runners w ON w.id=r.runner_id",
            )
            .fetch_one(&db)
            .await
            .unwrap(),
            "{store:?}: must establish the strongest old launch evidence before upgrade",
        );

        upgrade(&db).await;
        assert_disposition(&db, ROOT, true, "legacy-approval-unscoped").await;
        assert_disposition(&db, OTHER, true, "runtime-approval-required").await;
        assert_disposition(&db, OFF, false, "automation-off").await;
        let fenced = sqlx::query_as::<_, (String, String, bool, i64)>(
            "SELECT status,reason,token_digest IS NULL,generation FROM runtime_attempts",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(
            fenced,
            ("uncertain".into(), "runtime-upgraded".into(), true, 1)
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "SELECT count(*) FROM runtime_events WHERE kind='runtime.launch'"
            )
            .fetch_one(&db)
            .await
            .unwrap(),
            1,
            "history stays visible but does not grant permission",
        );
    }
}

#[tokio::test]
async fn hive_84_agent_and_installation_stops_are_independent_of_old_sandbox_json() {
    for store in [Store::Relay, Store::Portable] {
        for instance_stop in [false, true] {
            let db = schema_ten(store).await;
            if instance_stop {
                sqlx::raw_sql(
                    "UPDATE tool_policies SET native_allowed=1 WHERE id='instance';
                     UPDATE tool_policies SET native_allowed=0 WHERE id='instance';",
                )
                .execute(&db)
                .await
                .unwrap();
            } else {
                sqlx::query(
                    "INSERT INTO tool_policies(id,agent_id,policy,native_allowed)
                     SELECT 'agent:'||?1,?1,policy,1 FROM tool_policies WHERE id='instance'",
                )
                .bind(OTHER)
                .execute(&db)
                .await
                .unwrap();
                sqlx::query("UPDATE tool_policies SET native_allowed=0 WHERE agent_id=?")
                    .bind(OTHER)
                    .execute(&db)
                    .await
                    .unwrap();
            }
            let scope = if instance_stop {
                "instance".to_owned()
            } else {
                format!("agent:{OTHER}")
            };
            let prior = sqlx::query_as::<_, (bool, String, String, String)>(
                "SELECT native_allowed,policy->>'$.files',policy->>'$.web',policy->>'$.shell'
                 FROM tool_policies WHERE id=?",
            )
            .bind(&scope)
            .fetch_one(&db)
            .await
            .unwrap();
            assert_eq!(
                prior,
                (
                    false,
                    "read_write".into(),
                    "public_web".into(),
                    "sandboxed".into()
                )
            );
            assert!(
                sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT 1 FROM change_log WHERE kind='tool_policy.saved' AND subject=?)",
                )
                .bind(&scope)
                .fetch_one(&db)
                .await
                .unwrap(),
            );
            sqlx::query(
                "INSERT INTO tool_policies(id,ticket_key,policy,native_allowed)
                 SELECT 'ticket:FX-1','FX-1',policy,0 FROM tool_policies WHERE id='instance'",
            )
            .execute(&db)
            .await
            .unwrap();

            upgrade(&db).await;
            if instance_stop {
                assert_disposition(&db, ROOT, false, "legacy-native-stop").await;
            } else {
                assert_disposition(&db, ROOT, true, "runtime-approval-required").await;
            }
            assert_disposition(&db, OTHER, false, "legacy-native-stop").await;
            assert_disposition(&db, OFF, false, "automation-off").await;
            assert_eq!(
                sqlx::query_scalar::<_, String>("SELECT ticket_key FROM runtime_ticket_blocks")
                    .fetch_one(&db)
                    .await
                    .unwrap(),
                "FX-1",
            );
        }
    }
}

#[tokio::test]
async fn hive_84_upgrade_preserves_recovery_pause_without_turning_it_into_approval() {
    let db = schema_ten(Store::Portable).await;
    sqlx::query("UPDATE hive_runtime SET paused=1")
        .execute(&db)
        .await
        .unwrap();

    upgrade(&db).await;
    assert!(
        sqlx::query_scalar::<_, bool>("SELECT paused FROM hive_runtime")
            .fetch_one(&db)
            .await
            .unwrap()
    );
    assert_disposition(&db, ROOT, true, "recovery-paused").await;
    assert_disposition(&db, OTHER, true, "recovery-paused").await;
    assert_disposition(&db, OFF, false, "automation-off").await;
}

#[tokio::test]
async fn pricing_retirement_preserves_enabled_bindings_and_non_monetary_history() {
    let db = schema_ten(Store::Relay).await;
    sqlx::migrate!().run_to(16, &db).await.unwrap();
    sqlx::raw_sql(r#"
       INSERT INTO price_previews VALUES ('fixture-provider',1,'fixture-model','quote','{}');
       INSERT INTO runtime_attempts(id,installation_id,agent_id,ticket_key,action_id,action_kind,
                     claim_id,slot,status,reason,operation_id,started_at,lease_until,config,generation)
       SELECT 'historical',installation_id,'agent-00000000-0000-4000-8000-000000000001',
         'FX-1','fixture-action','assignment','historical-claim',1,'completed','tool-committed',
         'historical-op',1,2,'{"model":"fixture-model","budget":1,"price":{"rates":{"input":1}}}',1
       FROM hive_runtime;
       INSERT INTO runtime_events(attempt_id,kind,at,detail) VALUES
         ('historical','provider.usage',1,'{"usage":{"inputTokens":5,"outputTokens":3,"costUsd":0.1}}');
    "#).execute(&db).await.unwrap();
    sqlx::migrate!().run(&db).await.unwrap();
    for sql in [
        "SELECT count(*) FROM sqlite_schema WHERE name IN ('model_prices','price_previews','model_price_added','model_price_changed')",
        "SELECT count(*) FROM pragma_table_info('agent_bindings') WHERE name='budget'",
        "SELECT count(*) FROM pragma_table_info('effective_bindings') WHERE name='budget'",
        "SELECT count(*) FROM pragma_foreign_key_check",
    ] {
        assert_eq!(
            sqlx::query_scalar::<_, i64>(sql)
                .fetch_one(&db)
                .await
                .unwrap(),
            0,
            "{sql}"
        );
    }
    let bindings: Vec<(String, bool, i64, i64)> = sqlx::query_as(
        "SELECT agent_id,enabled,max_turns,seconds FROM effective_bindings ORDER BY agent_id",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(
        bindings,
        [
            (ROOT.into(), true, 2, 30),
            (OTHER.into(), true, 2, 30),
            (OFF.into(), false, 2, 30)
        ]
    );
    let (config,detail):(String,String)=sqlx::query_as("SELECT config,detail FROM runtime_attempts a JOIN runtime_events e ON e.attempt_id=a.id WHERE a.id='historical'").fetch_one(&db).await.unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&config).unwrap(),
        serde_json::json!({"model":"fixture-model"})
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&detail).unwrap(),
        serde_json::json!({"usage":{"inputTokens":5,"outputTokens":3}})
    );
}

#[tokio::test]
async fn root_usage_upgrade_removes_null_cost_and_keeps_unconfirmed_receipts() {
    let db = schema_ten(Store::Portable).await;
    sqlx::migrate!().run_to(16, &db).await.unwrap();
    sqlx::raw_sql(
        r#"
      INSERT INTO root_turns(id,kind,body,zone,created) VALUES(1,'chat','Hello','UTC',1);
      INSERT INTO root_exchanges(id,turn,duration_ms,usage) VALUES
        ('confirmed',1,3,'{"inputTokens":4,"outputTokens":2,"costUsd":null}'),
        ('unconfirmed',1,1,NULL);
    "#,
    )
    .execute(&db)
    .await
    .unwrap();
    sqlx::migrate!().run(&db).await.unwrap();
    let rows =
        sqlx::query_scalar::<_, Option<String>>("SELECT usage FROM root_exchanges ORDER BY id")
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(
        rows,
        [
            Some(r#"{"inputTokens":4,"outputTokens":2}"#.to_owned()),
            None
        ]
    );
}
