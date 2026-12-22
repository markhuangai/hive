use super::{Error, Result};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use sha2::{Digest, Sha256};
use sqlx::SqliteConnection;
use std::{
    fs::File,
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};
use zeroize::Zeroizing;

pub struct Vault(LessSafeKey);
const UNAVAILABLE: Error = Error("registry-key-unavailable");

impl Vault {
    // The first writer holds BEGIN IMMEDIATE. Never replace a key on an existing installation.
    pub async fn load(conn: &mut SqliteConnection, path: &Path) -> Result<Self> {
        let expected: Option<Vec<u8>> = sqlx::query_scalar("SELECT key_hash FROM registry_state")
            .fetch_one(&mut *conn)
            .await?;
        let mut key = Zeroizing::new([0u8; 32]);
        if expected.is_none() && !path.try_exists().map_err(|_| UNAVAILABLE)? {
            getrandom::fill(&mut *key).map_err(|_| UNAVAILABLE)?;
            let parent = path.parent().ok_or(UNAVAILABLE)?;
            let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|_| UNAVAILABLE)?;
            file.write_all(&*key).map_err(|_| UNAVAILABLE)?;
            file.as_file().sync_all().map_err(|_| UNAVAILABLE)?;
            file.persist_noclobber(path).map_err(|_| UNAVAILABLE)?;
            File::open(parent)
                .and_then(|d| d.sync_all())
                .map_err(|_| UNAVAILABLE)?;
        }
        let mut file = File::options()
            .read(true)
            .custom_flags(
                (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
            )
            .open(path)
            .map_err(|_| UNAVAILABLE)?;
        let meta = file.metadata().map_err(|_| UNAVAILABLE)?;
        if !meta.is_file()
            || meta.mode() & 0o077 != 0
            || meta.uid() != rustix::process::geteuid().as_raw()
            || meta.len() != 32
            || meta.nlink() != 1
        {
            return Err(UNAVAILABLE);
        }
        file.read_exact(&mut *key).map_err(|_| UNAVAILABLE)?;
        let hash = Sha256::digest(key.as_slice()).to_vec();
        if let Some(expected) = expected {
            if hash != expected {
                return Err(UNAVAILABLE);
            }
        } else {
            sqlx::query("UPDATE registry_state SET key_hash=? WHERE key_hash IS NULL")
                .bind(hash)
                .execute(conn)
                .await?;
        }
        Ok(Self(LessSafeKey::new(
            UnboundKey::new(&AES_256_GCM, &*key).map_err(|_| UNAVAILABLE)?,
        )))
    }
    pub fn seal(&self, label: &str, bytes: &[u8]) -> Result<Vec<u8>> {
        let mut nonce = [0; 12];
        getrandom::fill(&mut nonce).map_err(|_| UNAVAILABLE)?;
        let mut value = bytes.to_vec();
        self.0
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(label.as_bytes()),
                &mut value,
            )
            .map_err(|_| UNAVAILABLE)?;
        value.extend_from_slice(&nonce);
        Ok(value)
    }
    pub fn open(&self, label: &str, mut sealed: Vec<u8>) -> Result<Zeroizing<Vec<u8>>> {
        let n = sealed.len().checked_sub(12).ok_or(UNAVAILABLE)?;
        let nonce = Nonce::try_assume_unique_for_key(&sealed[n..]).map_err(|_| UNAVAILABLE)?;
        let len = self
            .0
            .open_in_place(nonce, Aad::from(label.as_bytes()), &mut sealed[..n])
            .map_err(|_| UNAVAILABLE)?
            .len();
        sealed.truncate(len);
        Ok(Zeroizing::new(sealed))
    }
}
