use clap::{Parser, Subcommand};
use std::{net::SocketAddr, path::PathBuf};
use url::Url;

#[derive(Parser)]
#[command(version, about = "Run your Hive instance")]
pub struct Cli {
    /// Drop container privileges and prepare private storage for the portable server.
    #[arg(long, global = true)]
    pub portable_container: bool,
    #[arg(long, global = true)]
    pub config: Option<PathBuf>,
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    #[command(flatten)]
    Recovery(crate::recovery::Command),
    /// Probe the live listener and owner store from inside the container.
    Health {
        #[arg(long, default_value = "127.0.0.1:4183", env = "HIVE_LISTEN")]
        listen: SocketAddr,
        #[arg(long, env = "HIVE_COMPOSE_PORT", value_parser = clap::value_parser!(u16).range(1..), conflicts_with = "public_origin")]
        compose_port: Option<u16>,
        #[arg(long, value_parser = public_origin)]
        public_origin: Option<String>,
    },
    CheckConfig,
    Serve {
        #[arg(long)]
        container: bool,
        #[arg(long, default_value = "./hive-data", env = "HIVE_DATA_DIR")]
        data_dir: PathBuf,
        #[arg(long, default_value = "127.0.0.1:4183", env = "HIVE_LISTEN")]
        listen: SocketAddr,
        #[arg(long, value_parser = public_origin)]
        public_origin: Vec<String>,
        /// Bridge listener behind a loopback-only Compose publication at this port.
        #[arg(long, env = "HIVE_COMPOSE_PORT", value_parser = clap::value_parser!(u16).range(1..), conflicts_with = "public_origin")]
        compose_port: Option<u16>,
    },
    EnrollCode {
        #[arg(long, default_value = "./hive-data", env = "HIVE_DATA_DIR")]
        data_dir: PathBuf,
        #[arg(long, default_value = "600", value_parser = clap::value_parser!(u64).range(1..=600))]
        valid_seconds: u64,
    },
}

pub fn public_origin(value: &str) -> Result<String, String> {
    let url = Url::parse(value).map_err(|_| "Expected an HTTPS origin".to_string())?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Expected an HTTPS origin without credentials, path, query or fragment".into());
    }
    Ok(url.origin().ascii_serialization())
}

pub fn origins(address: SocketAddr, public: &[String]) -> Vec<String> {
    let mut allowed = public.to_vec();
    if address.ip().is_loopback() {
        for origin in [
            format!("http://{address}"),
            format!("http://localhost:{}", address.port()),
        ] {
            allowed.push(
                Url::parse(&origin)
                    .expect("loopback origin")
                    .origin()
                    .ascii_serialization(),
            );
        }
    }
    allowed
}

pub fn allowed_request(
    host: &str,
    origin: Option<&str>,
    mutation: bool,
    origins: &[String],
) -> bool {
    origins.iter().any(|allowed| {
        let Some(authority) = allowed.split_once("://").map(|(_, v)| v) else {
            return false;
        };
        let default_port = allowed.starts_with("http://")
            && host.strip_suffix(":80") == Some(authority)
            && (matches!(authority, "localhost" | "[::1]")
                || authority
                    .parse::<std::net::Ipv4Addr>()
                    .is_ok_and(|ip| ip.is_loopback()));
        (authority == host || default_port)
            && match origin {
                Some(value) => value == allowed,
                None => !mutation,
            }
    })
}

pub fn browser_address(bound: SocketAddr, compose_port: Option<u16>) -> SocketAddr {
    compose_port.map_or(bound, |port| SocketAddr::from(([127, 0, 0, 1], port)))
}

pub async fn health(
    listen: SocketAddr,
    port: Option<u16>,
    origin: Option<String>,
) -> crate::RuntimeResult {
    let local = SocketAddr::from(([127, 0, 0, 1], listen.port()));
    let host = origin.map_or_else(
        || browser_address(local, port).to_string(),
        |origin| origin.trim_start_matches("https://").to_owned(),
    );
    let response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(4))
        .build()?
        .get(format!("http://{local}/api/session"))
        .header("host", host)
        .send()
        .await?;
    if !response.status().is_success() {
        return Err("listener-not-ready".into());
    }
    let body: serde_json::Value = response.json().await?;
    if !matches!(
        body["status"].as_str(),
        Some("sign-in-required" | "enrollment-required")
    ) {
        return Err("store-not-ready".into());
    }
    Ok(())
}
