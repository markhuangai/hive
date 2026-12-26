//! Portable observations are scoped by connection and destination revision (including the key).
//! Never infer from a missing database row: RC.4 omitted rows for BOTH omission and refusal.
use super::{Error, Protocol, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{SqliteConnection, types::Json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::{Duration, Instant};
use uuid::Uuid;

const MESSAGE_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const RESPONSE_LEVELS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh"];
const GPT54: &[&str] = &["low", "medium", "high", "xhigh"];
pub(super) const MAX_MODELS: usize = 4096;

fn limits(protocol: Protocol, id: &str) -> (&'static [&'static str], bool) {
    match (protocol, id) {
        (Protocol::Messages, "claude-opus-4-7") => (MESSAGE_LEVELS, true),
        (Protocol::Responses, "gpt-5.4") => (GPT54, true),
        (Protocol::Messages, _) => (MESSAGE_LEVELS, false),
        (Protocol::Responses, _) => (RESPONSE_LEVELS, false),
        (Protocol::ChatCompletions, _) => (&[], false),
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Debug)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Declaration {
    Omitted,
    Explicit,
    Refused,
    Malformed,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Observation {
    pub id: String,
    pub declared: Declaration,
    pub levels: Vec<String>,
}

impl Observation {
    pub fn from_provider(id: String, capabilities: Option<Value>) -> Self {
        let (declared, levels) = match capabilities.as_ref() {
            None => (Declaration::Omitted, vec![]),
            Some(Value::Object(c)) if c.get("effort").is_none() && !c.is_empty() => {
                (Declaration::Omitted, vec![])
            }
            Some(Value::Object(c)) => match c.get("effort").and_then(Value::as_object) {
                Some(e) if e.get("supported") == Some(&Value::Bool(false)) => {
                    (Declaration::Refused, vec![])
                }
                Some(e) if e.get("supported").is_none_or(Value::is_boolean) => {
                    let mut levels = Vec::new();
                    let mut valid = true;
                    for key in ["none", "minimal", "low", "medium", "high", "xhigh", "max"] {
                        if let Some(flag) = e.get(key) {
                            match flag.get("supported").and_then(Value::as_bool) {
                                Some(true) => levels.push(key.to_owned()),
                                Some(false) => {}
                                None => valid = false,
                            }
                        }
                    }
                    if valid {
                        (Declaration::Explicit, levels)
                    } else {
                        (Declaration::Malformed, vec![])
                    }
                }
                _ => (Declaration::Malformed, vec![]),
            },
            _ => (Declaration::Malformed, vec![]),
        };
        Self {
            id,
            declared,
            levels,
        }
    }
}

// Old positive declarations and explicit empty/refused rows have verified=true. A false row
// records that a real listing omitted the field, not an owner- or provider-verified override.
pub(crate) struct Effective {
    pub levels: Vec<String>,
    pub source: &'static str,
}
impl Effective {
    pub(crate) fn verified(&self) -> bool {
        self.source == "provider"
    }
}

pub(crate) fn resolve(
    protocol: Protocol,
    id: &str,
    stored: Option<(&[String], bool)>,
) -> Effective {
    let (limit, known) = limits(protocol, id);
    let (source, allowed): (_, Vec<String>) = match stored {
        None => ("needs-refresh", vec![]),
        Some((declared, true)) => (
            "provider",
            limit
                .iter()
                .filter(|level| declared.iter().any(|d| d.as_str() == **level))
                .map(|s| (*s).to_owned())
                .collect(),
        ),
        Some((_, false)) if known => (
            "known-model",
            limit.iter().map(|s| (*s).to_owned()).collect(),
        ),
        Some((_, false)) => ("unknown-model", vec![]),
    };
    Effective {
        levels: allowed,
        source,
    }
}

pub(super) type Prior = HashMap<String, (Json<Vec<String>>, bool)>;
pub(super) async fn history(
    db: &mut SqliteConnection,
    id: &str,
    rev: i64,
    ids: &[&str],
) -> Result<Prior> {
    let rows = sqlx::query_as::<_,(String, Json<Vec<String>>, bool)>(
        "SELECT model,levels,verified FROM model_capabilities WHERE connection_id=? AND destination_revision=? AND model IN (SELECT value FROM json_each(?))",
    ).bind(id).bind(rev).bind(Json(ids)).fetch_all(db).await?;
    Ok(rows
        .into_iter()
        .map(|(id, levels, verified)| (id, (levels, verified)))
        .collect())
}

pub(super) fn observed(protocol: Protocol, m: &Observation, prior: &Prior) -> Effective {
    if m.declared == Declaration::Omitted {
        if let Some((levels, true)) = prior.get(&m.id) {
            return resolve(protocol, &m.id, Some((levels, true)));
        }
        resolve(protocol, &m.id, Some((&[], false)))
    } else {
        resolve(protocol, &m.id, Some((&m.levels, true)))
    }
}

pub(super) async fn install(
    db: &mut SqliteConnection,
    id: &str,
    rev: i64,
    protocol: Protocol,
    rows: &[Observation],
) -> Result<()> {
    for m in rows {
        let explicit = m.declared != Declaration::Omitted;
        let eff = resolve(protocol, &m.id, Some((&m.levels, explicit)));
        // A later omission is never a declaration, even when that model left a full catalog
        // temporarily. Keep an earlier verified row, including a verified empty array.
        sqlx::query("INSERT INTO model_capabilities(connection_id,destination_revision,model,levels,verified) VALUES(?,?,?,?,?)
            ON CONFLICT(connection_id,destination_revision,model) DO UPDATE SET levels=excluded.levels,verified=excluded.verified
            WHERE (excluded.verified OR NOT model_capabilities.verified)
              AND (excluded.levels<>model_capabilities.levels OR excluded.verified<>model_capabilities.verified)")
            .bind(id).bind(rev).bind(&m.id).bind(Json(&eff.levels)).bind(explicit).execute(&mut *db).await?;
    }
    Ok(())
}

// A receipt is in-memory only. The verifier includes literal URL, protocol, auth scheme and
// credential; it is never returned to the browser. The separate draft UUID has no authority.
#[derive(PartialEq, Eq)]
pub(super) struct Scope {
    pub owner: String,
    pub id: Option<String>,
    pub draft: Option<Uuid>,
    pub revision: i64,
    pub verifier: Vec<u8>,
}

struct Preview {
    handle: Uuid,
    created: Instant,
    scope: Scope,
    rows: Vec<Observation>,
}

const TTL: Duration = Duration::from_secs(180);
const MAX_PREVIEWS: usize = 16;
#[derive(Default)]
pub(super) struct Previews(VecDeque<Preview>);
impl Previews {
    pub fn record(&mut self, scope: Scope, rows: Vec<Observation>, now: Instant) -> Result<Uuid> {
        if rows.len() > MAX_MODELS {
            return Err(Error("invalid-model-list"));
        }
        self.0
            .retain(|p| now.saturating_duration_since(p.created) < TTL);
        if self.0.len() >= MAX_PREVIEWS {
            self.0.pop_front();
        }
        let handle = Uuid::new_v4();
        self.0.push_back(Preview {
            handle,
            created: now,
            scope,
            rows,
        });
        Ok(handle)
    }
    pub fn ids(&self, handle: Uuid, scope: &Scope, now: Instant) -> Result<Vec<String>> {
        let preview = self
            .0
            .iter()
            .find(|p| {
                p.handle == handle
                    && &p.scope == scope
                    && now.saturating_duration_since(p.created) < TTL
            })
            .ok_or(Error("preview-expired"))?;
        Ok(preview.rows.iter().map(|m| m.id.clone()).collect())
    }
    pub fn selected(
        &mut self,
        handle: Uuid,
        scope: Scope,
        allowed: &[String],
        now: Instant,
    ) -> Result<Vec<Observation>> {
        self.0
            .retain(|p| now.saturating_duration_since(p.created) < TTL);
        let p = self
            .0
            .iter()
            .find(|p| p.handle == handle && p.scope == scope)
            .ok_or(Error("preview-expired"))?;
        let keep: HashSet<_> = allowed.iter().map(String::as_str).collect();
        Ok(p.rows
            .iter()
            .filter(|r| keep.contains(r.id.as_str()))
            .cloned()
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn exact_known_ids_only_and_no_implicit_admission_of_old_rows() {
        let levels = |protocol, id, row| resolve(protocol, id, row).levels;
        assert_eq!(
            levels(Protocol::Responses, "gpt-5.4", Some((&[], false))),
            GPT54
        );
        assert_eq!(
            levels(Protocol::Messages, "claude-opus-4-7", Some((&[], false))),
            MESSAGE_LEVELS
        );
        assert!(levels(Protocol::Responses, "gpt-5.4-preview", Some((&[], false))).is_empty());
        assert!(levels(Protocol::Responses, "gpt-5.4", None).is_empty());
        assert!(levels(Protocol::Messages, "claude-opus-4-7", Some((&[], true))).is_empty());
        let all = ["none", "high", "max"].map(String::from);
        assert_eq!(
            resolve(Protocol::Responses, "other", Some((&all, true))).levels,
            ["none", "high"]
        );
        assert_eq!(
            resolve(Protocol::Responses, "gpt-5.4", Some((&all, true))).levels,
            ["high"]
        );
    }

    #[test]
    fn explicit_denials_survive_omission_and_can_be_replaced() {
        let id = "claude-opus-4-7";
        let omitted = Observation::from_provider(id.into(), None);
        let mut history = Prior::new();
        assert_eq!(
            observed(Protocol::Messages, &omitted, &history).source,
            "known-model"
        );
        for c in [
            json!(null),
            json!({}),
            json!({"effort":{"supported":false,"high":{"supported":true}}}),
            json!({"effort":{}}),
            json!({"effort":{"supported":null,"high":{"supported":true}}}),
            json!({"effort":{"xhigh":null,"high":{"supported":true}}}),
        ] {
            let denied = Observation::from_provider(id.into(), Some(c));
            let result = observed(Protocol::Messages, &denied, &history);
            assert!(result.verified() && result.levels.is_empty());
        }
        history.insert(id.into(), (Json(vec![]), true));
        assert!(
            observed(Protocol::Messages, &omitted, &history)
                .levels
                .is_empty()
        );
        let high = Observation::from_provider(
            id.into(),
            Some(json!({"effort":{"high":{"supported":true}}})),
        );
        assert_eq!(
            observed(Protocol::Messages, &high, &history).levels,
            ["high"]
        );
        history.insert(id.into(), (Json(vec!["high".into()]), true));
        assert_eq!(
            observed(Protocol::Messages, &omitted, &history).levels,
            ["high"]
        );
    }

    #[test]
    fn previews_are_private_bounded_and_never_authorize_after_scope_or_time_changes() {
        let make = || Scope {
            owner: "owner".into(),
            id: None,
            draft: Some(Uuid::nil()),
            revision: 3,
            verifier: vec![1; 32],
        };
        let now = Instant::now();
        let mut previews = Previews::default();
        let handle = previews
            .record(
                make(),
                vec![
                    Observation::from_provider("a".into(), None),
                    Observation::from_provider("b".into(), None),
                ],
                now,
            )
            .unwrap();
        let allowed = ["b".to_owned(), "manual".to_owned()];
        let rows = previews.selected(handle, make(), &allowed, now).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "b");
        for scope in [
            Scope {
                revision: 4,
                ..make()
            },
            Scope {
                id: Some("other".into()),
                ..make()
            },
            Scope {
                draft: None,
                ..make()
            },
            Scope {
                owner: "other".into(),
                ..make()
            },
            Scope {
                verifier: vec![2; 32],
                ..make()
            },
        ] {
            assert!(previews.selected(handle, scope, &allowed, now).is_err());
        }
        assert!(
            previews
                .selected(handle, make(), &allowed, now + TTL)
                .is_err()
        );
        let first = previews.record(make(), vec![], now).unwrap();
        for _ in 0..MAX_PREVIEWS {
            previews.record(make(), vec![], now).unwrap();
        }
        assert!(previews.selected(first, make(), &allowed, now).is_err());
    }
}
