use super::{Error, Host, INVALID, Result, SqlitePool};
use reqwest::header::{HeaderName, HeaderValue};
use rmcp::{
    RoleClient, ServiceExt,
    model::{PaginatedRequestParams, Tool},
    service::RunningService,
    transport::{
        StreamableHttpClientTransport,
        streamable_http_client::StreamableHttpClientTransportConfig as Config,
    },
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};
use uuid::Uuid;

const NETWORK: Error = Error("mcp-unavailable");
pub(super) const LIMIT: usize = 1024 * 1024;
pub(super) const DEADLINE: Duration = Duration::from_secs(20);

// Pin the exact validated answers for this session. A configured private service is valid,
// while a metadata endpoint or a redirect from that service must never receive its key.
pub(crate) async fn pinned_client(url: &url::Url, public_only: bool) -> Result<reqwest::Client> {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(INVALID);
    }
    let host = url.host_str().ok_or(INVALID)?.trim_matches(['[', ']']);
    let port = url.port_or_known_default().ok_or(INVALID)?;
    let addresses = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| NETWORK)?
    .map_err(|_| NETWORK)?
    .collect::<Vec<_>>();
    if addresses.is_empty()
        || addresses.iter().any(|a| {
            let ip = a.ip().to_canonical();
            ip.is_unspecified()
                || ip.is_multicast()
                || match ip {
                    std::net::IpAddr::V4(v) => {
                        v.is_link_local()
                            || v.is_broadcast()
                            || v.octets()[0] == 0
                            || (public_only
                                && (v.is_private()
                                    || v.is_loopback()
                                    || v.is_documentation()
                                    || (v.octets()[0] == 100
                                        && (64..128).contains(&v.octets()[1]))
                                    || v.octets()[0] >= 240))
                    }
                    std::net::IpAddr::V6(v) => {
                        v.is_unicast_link_local()
                            || (public_only
                                && (v.is_unique_local()
                                    || v.is_loopback()
                                    || v.segments()[0] & 0xe000 != 0x2000))
                    }
                }
        })
    {
        return Err(Error("invalid-url"));
    }
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .resolve_to_addrs(host, &addresses)
        .connect_timeout(Duration::from_secs(5))
        .timeout(DEADLINE)
        .build()
        .map_err(|_| NETWORK)
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Credential {
    Bearer {
        token: String,
    },
    Headers {
        headers: HashMap<String, String>,
    },
    Oauth {
        grant_id: Uuid,
    },
    ClientCredentials {
        client_id: String,
        client_secret: String,
        token_url: String,
        scope: String,
    },
}
pub(super) struct ConnectionSession {
    pub peer: RunningService<RoleClient, ()>,
    secrets: zeroize::Zeroizing<Vec<String>>,
}

impl ConnectionSession {
    // The SDK supplies the outer field names of Tool and CallToolResult.
    // Only their values (including peer-defined nested keys) can reflect a secret.
    pub fn echoed(&self, value: &serde_json::Value) -> bool {
        match value.as_object() {
            Some(fields) => fields.values().any(|item| self.contains_secret(item)),
            None => self.contains_secret(value),
        }
    }

    // Check decoded JSON keys and values, including escaped strings and nested
    // metadata. The HTTP peer could reflect its Authorization header by mistake.
    fn contains_secret(&self, value: &serde_json::Value) -> bool {
        use serde_json::Value;
        let contains = |s: &str| self.secrets.iter().any(|secret| s.contains(secret));
        match value {
            Value::String(s) => contains(s),
            Value::Array(items) => items.iter().any(|item| self.contains_secret(item)),
            Value::Object(map) => map
                .iter()
                .any(|(key, item)| contains(key) || self.contains_secret(item)),
            // A peer can parse a credential as a JSON scalar before echoing it.
            Value::Number(_) | Value::Bool(_) | Value::Null => {
                self.secrets.contains(&value.to_string())
            }
        }
    }
}

// Discovery and dispatch must accept the same schema dialect. Keep remote
// patterns on the linear-time engine at both boundaries.
pub(super) fn validator(tool: &Tool) -> Result<jsonschema::Validator> {
    jsonschema::options()
        .with_pattern_options(jsonschema::PatternOptions::regex())
        .build(&serde_json::Value::Object((*tool.input_schema).clone()))
        .map_err(|_| Error("invalid-catalog"))
}

impl Credential {
    pub(super) fn kind(&self) -> &'static str {
        match self {
            Self::Bearer { .. } => "bearer",
            Self::Headers { .. } => "headers",
            Self::Oauth { .. } => "oauth",
            Self::ClientCredentials { .. } => "clientCredentials",
        }
    }
    pub(super) async fn connect(
        &self,
        host: &Host,
        pool: &SqlitePool,
        url: &str,
    ) -> Result<ConnectionSession> {
        let dest = url::Url::parse(url).map_err(|_| INVALID)?;
        if dest.query().is_some()
            || url.len() > 2048
            || (dest.scheme() != "https"
                && matches!(self, Self::Oauth { .. } | Self::ClientCredentials { .. }))
        {
            return Err(INVALID);
        }
        let http = pinned_client(&dest, false).await?;
        let mut config = Config::with_uri(url.to_owned())
            .reinit_on_expired_session(false)
            .max_json_response_size(LIMIT)
            .max_sse_event_size(LIMIT)
            .max_error_response_size(4096);
        let bearer = match self {
            Self::Headers { headers } => {
                if !(1..=16).contains(&headers.len()) {
                    return Err(INVALID);
                }
                let mut safe = HashMap::new();
                for (name, value) in headers {
                    let name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| INVALID)?;
                    if matches!(
                        name.as_str(),
                        "host"
                            | "connection"
                            | "transfer-encoding"
                            | "content-length"
                            | "content-type"
                            | "accept"
                            | "cookie"
                            | "set-cookie"
                            | "origin"
                            | "referer"
                            | "upgrade"
                            | "forwarded"
                            | "te"
                            | "trailer"
                            | "expect"
                            | "last-event-id"
                    ) || ["mcp-", "proxy-", "sec-", "x-forwarded-", "x-hive-"]
                        .iter()
                        .any(|prefix| name.as_str().starts_with(prefix))
                        || value.trim().is_empty()
                        || value.len() > 8192
                    {
                        return Err(INVALID);
                    }
                    let mut value = HeaderValue::from_str(value).map_err(|_| INVALID)?;
                    value.set_sensitive(true);
                    if safe.insert(name, value).is_some() {
                        return Err(INVALID);
                    }
                }
                config = config.custom_headers(safe);
                None
            }
            Self::Bearer { token } => Some(token.clone()),
            Self::Oauth { grant_id } => {
                Some(crate::oauth::browser_token(pool, host, *grant_id, url).await?)
            }
            Self::ClientCredentials {
                client_id,
                client_secret,
                token_url,
                scope,
            } => Some(
                crate::oauth::machine_token(host, url, token_url, client_id, client_secret, scope)
                    .await?,
            ),
        };
        let mut secrets = zeroize::Zeroizing::new(match self {
            Self::Headers { headers } => {
                let mut secrets = Vec::new();
                for (name, value) in headers {
                    let value = value.trim();
                    secrets.push(value.to_owned());
                    // A service may reflect only the credential after parsing
                    // the Authorization scheme (e.g. Bearer).
                    if name.eq_ignore_ascii_case("authorization")
                        && let Some((_, credential)) = value.split_once(char::is_whitespace)
                        && !credential.trim().is_empty()
                    {
                        secrets.push(credential.trim().to_owned());
                    }
                }
                secrets
            }
            Self::ClientCredentials { client_secret, .. } => vec![client_secret.clone()],
            _ => Vec::new(),
        });
        if let Some(token) = bearer {
            if !(1..=8192).contains(&token.len()) || !token.bytes().all(|b| b.is_ascii_graphic()) {
                return Err(INVALID);
            }
            secrets.push(token.clone());
            config = config.auth_header(token);
        }
        let peer = ()
            .serve(StreamableHttpClientTransport::with_client(
                super::definitions::Definitions(http),
                config,
            ))
            .await
            .map_err(|_| NETWORK)?;
        Ok(ConnectionSession { peer, secrets })
    }
    pub(super) async fn discover(
        &self,
        host: &Host,
        pool: &SqlitePool,
        url: &str,
        access: Option<&super::owner::Probe<'_>>,
    ) -> Result<Vec<Tool>> {
        tokio::time::timeout(DEADLINE, async {
            if let Some(guard) = access {
                guard.check(pool).await?;
            }
            let session = self.connect(host, pool, url).await?;
            let mut tools = vec![];
            let mut names = HashSet::new();
            let mut cursors = HashSet::new();
            let mut params = None;
            let mut bytes = 0;
            loop {
                if let Some(guard) = access {
                    guard.check(pool).await?;
                }
                let page = session.peer.list_tools(params).await.map_err(|_| NETWORK)?;
                for tool in page.tools {
                    let mut definition = serde_json::to_value(&tool).map_err(|_| INVALID)?;
                    let len = serde_json::to_vec(&definition).map_err(|_| INVALID)?.len();
                    if let Some(meta) = definition
                        .get_mut("_meta")
                        .and_then(serde_json::Value::as_object_mut)
                    {
                        meta.remove(super::definitions::DIGEST);
                    }
                    if session.echoed(&definition) {
                        return Err(Error("credential-echo"));
                    }
                    bytes += len;
                    if len > 64 * 1024
                        || bytes > 4 * LIMIT
                        || tools.len() >= 4096
                        || !super::valid_tool_name(&tool.name)
                        || !names.insert(tool.name.to_string())
                    {
                        return Err(Error("invalid-catalog"));
                    }
                    validator(&tool)?;
                    tools.push(tool);
                }
                let Some(cursor) = page.next_cursor else {
                    break;
                };
                if cursor.len() > 4096 || cursors.len() >= 256 || !cursors.insert(cursor.clone()) {
                    return Err(Error("invalid-catalog"));
                }
                params = Some(PaginatedRequestParams::default().with_cursor(Some(cursor)));
            }
            Ok(tools)
        })
        .await
        .map_err(|_| NETWORK)?
    }
}
