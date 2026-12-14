use clap::{Parser, Subcommand};
use std::{net::SocketAddr, path::PathBuf};
use url::Url;

#[derive(Parser)]
#[command(version, about = "Run your Hive instance")]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    Serve {
        #[arg(long, default_value = "./hive-data", env = "HIVE_DATA_DIR")]
        data_dir: PathBuf,
        #[arg(long, default_value = "127.0.0.1:4183", env = "HIVE_LISTEN")]
        listen: SocketAddr,
        #[arg(long, value_parser = public_origin)]
        public_origin: Vec<String>,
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
