//! Short-lived, destination-bound key handoff. Only portal requests can enter
//! key material. The owner client can select references, never destinations.
use super::*;
use crate::{mcp::owner::Page, oauth::OwnerProof, registry::vault::Vault};
use rmcp::schemars::JsonSchema;
const INVALID: Error = Error("invalid-input");
const UNAVAILABLE: Error = Error("share-unavailable");

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum ShareCommand {
    Share {
        operation_id: Uuid,
        base_url: String,
        protocol: Protocol,
        auth: Auth,
        api_key: String,
    },
    Revoke {
        id: Uuid,
    },
}
#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub(crate) struct Discover {
    #[schemars(with = "Option<String>")]
    share_id: Option<Uuid>,
    #[schemars(with = "Option<String>")]
    id: Option<Uuid>,
    expected_revision: Option<i64>,
    #[schemars(with = "Option<String>")]
    preview_receipt: Option<Uuid>,
    cursor: Option<String>,
}
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(crate = "rmcp::schemars")]
pub(crate) struct Manage {
    #[schemars(with = "String")]
    operation_id: Uuid,
    expected_revision: i64,
    change: Change,
}
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
#[schemars(crate = "rmcp::schemars")]
enum Change {
    Add {
        #[schemars(with = "String")]
        share_id: Uuid,
        #[schemars(with = "String")]
        preview_receipt: Uuid,
        name: String,
        allowed_models: Vec<String>,
    },
    Edit {
        #[schemars(with = "String")]
        id: Uuid,
        name: Option<String>,
        allowed_models: Option<Vec<String>>,
        #[schemars(with = "Option<String>")]
        preview_receipt: Option<Uuid>,
    },
    Remove {
        #[schemars(with = "String")]
        id: Uuid,
    },
    Refresh {
        #[schemars(with = "String")]
        id: Uuid,
    },
}

// Browser handoff accepts only a reference and the choices for a new provider.
// In particular, it cannot attach a different key or override a destination.
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum ShareUse {
    Discover {
        share_id: Uuid,
        expected_revision: i64,
        preview_receipt: Option<Uuid>,
        cursor: Option<String>,
    },
    Add {
        share_id: Uuid,
        expected_revision: i64,
        operation_id: Uuid,
        preview_receipt: Uuid,
        name: String,
        allowed_models: Vec<String>,
    },
}

pub(super) struct Save<'a> {
    pub actor: &'a OwnerProof,
    pub share: Option<Uuid>,
    pub intent: Vec<u8>,
}
impl Save<'_> {
    pub async fn check(&self, db: &mut SqliteConnection) -> Result<()> {
        self.actor.check(db).await?;
        if let Some(id) = self.share {
            check_share(db, self.actor.owner(), id, None).await?;
        }
        Ok(())
    }
}
#[derive(Clone, Copy)]
pub(super) enum Authorization<'a> {
    Session(&'a str),
    Preview(&'a OwnerProof, Option<Uuid>),
    Refresh(&'a OwnerProof, Uuid),
}
impl Authorization<'_> {
    pub fn share(&self) -> Option<Uuid> {
        if let Self::Preview(_, id) = self {
            *id
        } else {
            None
        }
    }
    pub async fn check(&self, db: &mut SqliteConnection, owner: &str) -> Result<()> {
        match self {
            Self::Session(id) => check_session(db, owner, id).await,
            Self::Preview(actor, id) => {
                actor.check(db).await?;
                if let Some(id) = id {
                    check_share(db, owner, *id, None).await?;
                }
                Ok(())
            }
            Self::Refresh(actor, op) => {
                actor.check(db).await?;
                if !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM provider_writes WHERE operation_id=? AND status='pending')").bind(op.to_string()).fetch_one(db).await?{return Err(Error("cancelled-write"));}
                Ok(())
            }
        }
    }
}
pub(super) async fn check_share(
    db: &mut SqliteConnection,
    owner: &str,
    id: Uuid,
    reservation: Option<&str>,
) -> Result<()> {
    if !sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM provider_shares WHERE id=? AND owner_id=? AND reservation IS ? AND expires_at>unixepoch())").bind(id.to_string()).bind(owner).bind(reservation).fetch_one(db).await?{return Err(UNAVAILABLE);}
    Ok(())
}

pub(crate) async fn shares(pool: &SqlitePool, owner: &str, cursor: Option<&str>) -> Result<Value> {
    let mut tx = pool.begin().await?;
    let rev = providers::state(&mut tx).await?.revision;
    let items=sqlx::query_scalar::<_,sqlx::types::Json<Value>>("SELECT json_object('shareId',id,'expiresAt',expires_at) FROM provider_shares WHERE owner_id=? AND expires_at>unixepoch() AND reservation IS NULL ORDER BY expires_at,id").bind(owner).fetch_all(&mut *tx).await?;
    let page = Page::new(("shares", owner, rev, &items), cursor)?;
    page.finish(
        items.into_iter().skip(page.offset).map(|r| r.0),
        json!({"revision":rev}),
    )
}

impl Host {
    pub(crate) async fn use_share(
        &self,
        pool: &SqlitePool,
        actor: &OwnerProof,
        op: &Operation,
        input: ShareUse,
    ) -> Result<Value> {
        match input {
            ShareUse::Discover {
                share_id,
                expected_revision,
                preview_receipt,
                cursor,
            } => {
                self.owner_discover(
                    pool,
                    actor,
                    op,
                    Discover {
                        id: None,
                        share_id: Some(share_id),
                        expected_revision: Some(expected_revision),
                        preview_receipt,
                        cursor,
                    },
                )
                .await
            }
            ShareUse::Add {
                share_id,
                expected_revision,
                operation_id,
                preview_receipt,
                name,
                allowed_models,
            } => {
                self.owner_manage(
                    pool,
                    actor,
                    op,
                    Manage {
                        operation_id,
                        expected_revision,
                        change: Change::Add {
                            share_id,
                            preview_receipt,
                            name,
                            allowed_models,
                        },
                    },
                )
                .await
            }
        }
    }

    pub(crate) async fn share(
        &self,
        pool: &SqlitePool,
        owner: &str,
        session: &str,
        command: ShareCommand,
    ) -> Result<Value> {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        check_session(&mut tx, owner, session).await?;
        if providers::state(&mut tx).await?.paused {
            return Err(Error("paused"));
        }
        sqlx::query(
            "DELETE FROM provider_shares WHERE expires_at<=unixepoch() AND reservation IS NULL",
        )
        .execute(&mut *tx)
        .await?;
        let result = match command {
            ShareCommand::Revoke { id } => {
                if sqlx::query(
                    "DELETE FROM provider_shares WHERE owner_id=? AND id=? AND reservation IS NULL",
                )
                .bind(owner)
                .bind(id.to_string())
                .execute(&mut *tx)
                .await?
                .rows_affected()
                    != 1
                {
                    return Err(UNAVAILABLE);
                }
                json!({"revoked":true})
            }
            ShareCommand::Share {
                operation_id,
                base_url,
                protocol,
                auth,
                api_key,
            } => {
                let share = Upstream {
                    name: String::new(),
                    base_url,
                    protocol,
                    auth: Some(auth),
                    api_key,
                    allowed_models: vec![],
                };
                let target = destination(&share.base_url, protocol)?;
                validate_key(&share.api_key)?;
                // The catalog publishes this URL verbatim. Check the original
                // text, escaped path and normalized host before issuing an ID.
                let public = self
                    .verified_document(|doc| {
                        let known = doc.known_secrets(Some(&share.api_key));
                        let decoded = percent_encoding::percent_decode_str(&share.base_url)
                            .decode_utf8_lossy();
                        known.permits_text(&share.base_url)
                            && known.permits_text(&decoded)
                            && target
                                .host_str()
                                .is_some_and(|host| known.permits_host(host))
                    })
                    .ok_or(Error("config-changed"))?;
                if !public {
                    return Err(Error("invalid-url"));
                }
                if let Some(prior) = sqlx::query_scalar::<_,String>(
                    "SELECT share_id FROM provider_share_operations WHERE owner_id=? AND operation_id=?",
                ).bind(owner).bind(operation_id.to_string()).fetch_optional(&mut *tx).await? {
                    let id=Uuid::parse_str(&prior).map_err(|_|UNAVAILABLE)?;
                    let original=self.shared(&mut tx,owner,id).await?;
                    if original.verifier() != share.verifier() {
                        return Err(Error("operation-id-conflict"));
                    }
                    let expires:i64=sqlx::query_scalar("SELECT expires_at FROM provider_shares WHERE id=?")
                        .bind(&prior).fetch_one(&mut *tx).await?;
                    return Ok(json!({"shareId":id,"expiresAt":expires}));
                }
                if sqlx::query_scalar::<_, i64>("SELECT count(*) FROM provider_shares")
                    .fetch_one(&mut *tx)
                    .await?
                    >= 25
                {
                    return Err(Error("too-many-shares"));
                }
                let id = Uuid::new_v4();
                sqlx::query("INSERT INTO provider_share_operations(owner_id,operation_id,share_id) VALUES(?,?,?)")
                    .bind(owner).bind(operation_id.to_string()).bind(id.to_string()).execute(&mut *tx).await?;
                let bytes = Zeroizing::new(serde_json::to_vec(&share).map_err(|_| INVALID)?);
                let sealed = Vault::load(&mut tx, &self.registry_key)
                    .await?
                    .seal(&format!("provider/{owner}/{id}"), &bytes)?;
                let expires:i64=sqlx::query_scalar("INSERT INTO provider_shares(id,owner_id,encrypted,expires_at) VALUES(?,?,?,unixepoch()+600) RETURNING expires_at").bind(id.to_string()).bind(owner).bind(sealed).fetch_one(&mut *tx).await?;
                json!({"shareId":id,"expiresAt":expires})
            }
        };
        tx.commit().await?;
        Ok(result)
    }
    async fn shared(&self, db: &mut SqliteConnection, owner: &str, id: Uuid) -> Result<Upstream> {
        check_share(db, owner, id, None).await?;
        let sealed = sqlx::query_scalar("SELECT encrypted FROM provider_shares WHERE id=?")
            .bind(id.to_string())
            .fetch_one(&mut *db)
            .await?;
        let data = Vault::load(db, &self.registry_key)
            .await?
            .open(&format!("provider/{owner}/{id}"), sealed)?;
        serde_json::from_slice(&data).map_err(|_| UNAVAILABLE)
    }
    pub(crate) async fn owner_discover(
        &self,
        pool: &SqlitePool,
        actor: &OwnerProof,
        op: &Operation,
        q: Discover,
    ) -> Result<Value> {
        if q.id.is_none() && q.share_id.is_none() {
            if q.preview_receipt.is_some() || q.expected_revision.is_some() {
                return Err(INVALID);
            }
            return shares(pool, actor.owner(), q.cursor.as_deref()).await;
        }
        let expected = q.expected_revision.ok_or(INVALID)?;
        let auth = Authorization::Preview(actor, q.share_id);
        let provider = {
            let live = self.settings.read().await;
            live.unchanged()?;
            let mut tx = pool.begin().await?;
            auth.check(&mut tx, actor.owner()).await?;
            revision(&mut tx, expected).await?;
            match (q.id, q.share_id) {
                (Some(id), None) => live.document.providers
                    [live.configured(&mut tx, &id.to_string()).await?.0]
                    .clone(),
                (None, Some(id)) => self.shared(&mut tx, actor.owner(), id).await?,
                _ => return Err(INVALID),
            }
        };
        let (receipt, models) = if let Some(receipt) = q.preview_receipt {
            let scope = PreviewScope {
                owner: actor.owner().into(),
                id: q.id.map(|v| v.to_string()),
                draft: q.share_id,
                revision: expected,
                verifier: provider.verifier_for(""),
            };
            let ids = self
                .previews
                .lock()
                .map_err(|_| Error("storage-failed"))?
                .ids(receipt, &scope, Instant::now())?;
            (receipt, ids)
        } else {
            if q.cursor.is_some() {
                return Err(INVALID);
            }
            let draft = ConnectionDraft {
                id: q.id,
                base_url: provider.base_url.clone(),
                protocol: provider.protocol,
                auth: provider.scheme(),
                api_key: q.share_id.map(|_| EnteredKey(provider.api_key.clone())),
            };
            let result = self
                .discover_checked(
                    pool,
                    Discovery::Draft {
                        draft,
                        expected_revision: expected,
                    },
                    op,
                    actor.owner(),
                    auth,
                )
                .await?;
            (
                serde_json::from_value(result["previewReceipt"].clone()).map_err(|_| INVALID)?,
                serde_json::from_value(result["models"].clone()).map_err(|_| INVALID)?,
            )
        };
        let page = Page::new(
            ("models", q.id, q.share_id, expected, receipt),
            q.cursor.as_deref(),
        )?;
        page.finish(models.into_iter().skip(page.offset).map(Value::String),json!({"revision":expected,"previewReceipt":receipt,"catalogReachable":true,"inferenceTested":false}))
    }

    pub(crate) async fn owner_manage(
        &self,
        pool: &SqlitePool,
        actor: &OwnerProof,
        op: &Operation,
        q: Manage,
    ) -> Result<Value> {
        let owner = actor.owner();
        let operation_id = q.operation_id;
        let expected_revision = q.expected_revision;
        let key = operation_id.to_string();
        let intent = db::digest(&json!(["provider_manage", owner, q]).to_string());
        let live = self.settings.read().await;
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        actor.check(&mut tx).await?;
        let prior: Option<(Vec<u8>, String, i64, Option<String>)> = sqlx::query_as(
            "SELECT intent,status,revision,connection_id FROM provider_writes WHERE operation_id=?",
        )
        .bind(&key)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((old, status, n, id)) = prior {
            if old != intent {
                return Err(Error("operation-id-conflict"));
            }
            return match status.as_str() {
                "committed" => Ok(json!({"operationId":key,"revision":n,"connectionId":id})),
                "pending" => Err(Error("pending-write")),
                _ => Err(Error("cancelled-write")),
            };
        }
        revision(&mut tx, expected_revision).await?;
        live.unchanged()?;
        let mut share = None;
        let change = match q.change {
            Change::Refresh { id } => {
                live.configured(&mut tx, &id.to_string()).await?;
                sqlx::query("INSERT INTO provider_writes(operation_id,revision,intent,status,connection_id) VALUES(?,?,?,'pending',?)").bind(&key).bind(expected_revision+1).bind(intent).bind(id.to_string()).execute(&mut *tx).await?;
                tx.commit().await?;
                drop(live);
                let result = self
                    .discover_checked(
                        pool,
                        Discovery::Saved {
                            id,
                            expected_revision,
                        },
                        op,
                        owner,
                        Authorization::Refresh(actor, operation_id),
                    )
                    .await;
                return match result {
                    Ok(value) => Ok(
                        json!({"operationId":key,"revision":value["revision"],"connectionId":id}),
                    ),
                    Err(e) => {
                        sqlx::query("UPDATE provider_writes SET status='cancelled' WHERE operation_id=? AND status='pending'").bind(key).execute(pool).await?;
                        Err(e)
                    }
                };
            }
            Change::Remove { id } => FileChange::Remove { remove_id: id },
            Change::Add {
                share_id,
                preview_receipt,
                name,
                allowed_models,
            } => {
                let p = self.shared(&mut tx, owner, share_id).await?;
                share = Some(share_id);
                FileChange::Save {
                    id: None,
                    name,
                    base_url: p.base_url.clone(),
                    protocol: p.protocol,
                    auth: p.auth,
                    api_key: Some(EnteredKey(p.api_key.clone())),
                    allowed_models,
                    preview_receipt: Some(preview_receipt),
                    draft_id: share,
                }
            }
            Change::Edit {
                id,
                name,
                allowed_models,
                preview_receipt,
            } => {
                let p =
                    &live.document.providers[live.configured(&mut tx, &id.to_string()).await?.0];
                FileChange::Save {
                    id: Some(id),
                    name: name.unwrap_or_else(|| p.name.clone()),
                    base_url: p.base_url.clone(),
                    protocol: p.protocol,
                    auth: p.auth,
                    api_key: None,
                    allowed_models: allowed_models.unwrap_or_else(|| p.allowed_models.clone()),
                    preview_receipt,
                    draft_id: None,
                }
            }
        };
        tx.commit().await?;
        drop(live);
        self.save_checked(
            pool,
            Edit {
                operation_id,
                expected_revision,
                change,
            },
            op,
            owner,
            Some(Save {
                actor,
                share,
                intent,
            }),
        )
        .await
    }
}
