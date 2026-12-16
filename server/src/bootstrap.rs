use crate::{
    config::{Cli, Command},
    db,
    diagnostics::{Operation, runtime_event},
    portable::{Document, Logging, Portal},
    recovery,
};
use rustix::{
    fs::{self, Mode, OFlags},
    process, thread,
    thread::{Gid, Uid},
};
use std::{
    collections::HashSet,
    fs::File,
    io::{self, Write},
    os::unix::fs::MetadataExt,
    path::Path,
};
use zeroize::Zeroizing;

const ID: u32 = 10001;
const DATA: &str = "/data";
const WORKERS: &str = "/run/workers";
const CONFIG: &str = "/etc/hive/config.yaml";

#[derive(Default)]
pub struct Preparation {
    stage: &'static str,
    claimed: Vec<&'static str>,
    created: bool,
}

impl Preparation {
    pub fn emit(&self, op: &Operation, error: Option<&str>, level: &str) {
        macro_rules! report {
            ($severity:expr, $outcome:literal, $decision:expr) => {
                runtime_event!(op, $severity, event="container.prepare", operationId=%op.id,
                    stage=self.stage, attempt=1, effectiveLevel=level,
                    buildRevision=option_env!("HIVE_BUILD_REVISION").unwrap_or("development"),
                    beforeState=?self.claimed,
                    afterState=%format!("uid={} gid={}",process::geteuid().as_raw(),process::getegid().as_raw()),
                    decision=$decision, reason=error.unwrap_or("private-directories-ready"),
                    committed=self.created, outcome=$outcome);
            };
        }
        if error.is_some() {
            report!(tracing::Level::ERROR, "failed", "refused");
        } else {
            report!(
                tracing::Level::INFO,
                "ready",
                if self.created { "created" } else { "reused" }
            );
        }
    }

    pub fn prepare(&mut self, cli: &Cli) -> Result<Option<File>, String> {
        self.stage = "privileges";
        if !thread::no_new_privs().map_err(os_error)? {
            return Err("no-new-privileges-required".into());
        }
        if let Command::Serve {
            container,
            data_dir,
            ..
        } = &cli.command
        {
            self.stage = "arguments";
            if !*container
                || data_dir != Path::new(DATA)
                || cli.config.as_deref() != Some(Path::new(CONFIG))
                || crate::conflicting_configuration()
            {
                return Err("conflicting-configuration".into());
            }
            self.directories()?;
        }
        // Linux rustix credentials are per-thread. No runtime may exist at this point.
        self.stage = "privileges";
        drop_privileges().map_err(os_error)?;
        if !matches!(cli.command, Command::Serve { .. }) {
            self.stage = "load-settings";
            return Ok(None);
        }
        self.stage = "company-lock";
        let data = Path::new(DATA);
        let guard = recovery::offline(data)?;
        self.settings(data, Path::new(WORKERS), Path::new(CONFIG))?;
        Ok(Some(guard))
    }

    fn settings(&mut self, data: &Path, workers: &Path, config: &Path) -> Result<(), String> {
        self.stage = "settings";
        if !data.join("hive.sqlite3").try_exists().map_err(os_error)?
            && (!empty(data)? || !empty(workers)?)
        {
            return Err("missing-database-with-existing-state".into());
        }
        match config.symlink_metadata() {
            Ok(m)
                if m.is_file()
                    && m.nlink() == 1
                    && m.uid() == process::geteuid().as_raw()
                    && m.gid() == process::getegid().as_raw()
                    && m.mode() & 0o7777 == 0o600 => {}
            Ok(m) => return Err(permissions(&m, "regular single-link 10001:10001 0600")),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !empty(data)?
                    || !empty(workers)?
                    || !empty(config.parent().ok_or("config-directory")?)?
                {
                    return Err("missing-config-with-existing-state".into());
                }
                self.stage = "publish-settings";
                publish(config)?;
                self.created = true;
            }
            Err(e) => return Err(os_error(e)),
        }
        self.stage = "load-settings";
        Ok(())
    }

    fn directories(&mut self) -> Result<(), String> {
        let mut seen = HashSet::new();
        let mut fresh = Vec::new();
        for (role, path) in [
            ("company", DATA),
            ("config", "/etc/hive"),
            ("workers", WORKERS),
        ] {
            self.stage = role;
            let flags = OFlags::NOFOLLOW | OFlags::DIRECTORY | OFlags::CLOEXEC;
            let handle = fs::open(path, flags | OFlags::PATH, Mode::empty()).map_err(os_error)?;
            let dir = File::from(handle);
            let meta = dir.metadata().map_err(os_error)?;
            if fs::fstatvfs(&dir)
                .map_err(os_error)?
                .f_flag
                .contains(fs::StatVfsMountFlags::RDONLY)
            {
                return Err("read-only-directory".into());
            }
            if !seen.insert((meta.dev(), meta.ino())) {
                return Err("duplicate-directory".into());
            }
            if private(&meta, 0o700) {
                continue;
            }
            if meta.uid() != 0 || meta.gid() != 0 {
                return Err(permissions(&meta, "empty 0:0 or 10001:10001 0700"));
            }
            let fd =
                fs::openat(&dir, ".", flags | OFlags::RDONLY, Mode::empty()).map_err(os_error)?;
            for entry in fs::Dir::read_from(&fd).map_err(os_error)? {
                if !matches!(
                    entry.map_err(os_error)?.file_name().to_bytes(),
                    b"." | b".."
                ) {
                    return Err("nonempty-root-owned-directory".into());
                }
            }
            fresh.push((role, fd));
        }
        for (role, fd) in fresh {
            self.stage = role;
            fs::fchmod(&fd, Mode::RWXU).map_err(os_error)?;
            fs::fchown(&fd, Some(Uid::from_raw(ID)), Some(Gid::from_raw(ID))).map_err(os_error)?;
            self.claimed.push(role);
        }
        Ok(())
    }
}

fn os_error(error: impl Into<io::Error>) -> String {
    error.into().to_string()
}

fn private(m: &std::fs::Metadata, mode: u32) -> bool {
    m.uid() == ID && m.gid() == ID && m.mode() & 0o7777 == mode
}

fn permissions(m: &std::fs::Metadata, expected: &str) -> String {
    format!(
        "expected {expected}, found {}:{} {:04o} links={}",
        m.uid(),
        m.gid(),
        m.mode() & 0o7777,
        m.nlink()
    )
}

fn drop_privileges() -> io::Result<()> {
    let uid = Uid::from_raw(ID);
    let gid = Gid::from_raw(ID);
    thread::set_thread_groups(&[])?;
    thread::set_thread_res_gid(gid, gid, gid)?;
    thread::set_thread_res_uid(uid, uid, uid)?;
    process::umask(Mode::from_raw_mode(0o077));
    let caps = thread::capabilities(None)?;
    if process::getuid() != uid
        || process::geteuid() != uid
        || process::getgid() != gid
        || process::getegid() != gid
        || !process::getgroups()?.is_empty()
        || !caps.effective.is_empty()
        || !caps.permitted.is_empty()
        || !thread::no_new_privs()?
    {
        return Err(io::Error::other("privilege-drop-failed"));
    }
    Ok(())
}

fn empty(path: &Path) -> Result<bool, String> {
    Ok(path
        .read_dir()
        .map_err(os_error)?
        .next()
        .transpose()
        .map_err(os_error)?
        .is_none())
}

fn publish(path: &Path) -> Result<(), String> {
    let directory = path.parent().ok_or("config-directory")?;
    let document = Document {
        portal: Portal {
            secret: db::secret().map_err(|_| "entropy-failed")?.to_string(),
        },
        logging: Logging::default(),
        providers: Vec::new(),
    };
    let text = Zeroizing::new(serde_saphyr::to_string(&document).map_err(|_| "config-serialize")?);
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(os_error)?;
    file.write_all(text.as_bytes()).map_err(os_error)?;
    file.as_file().sync_all().map_err(os_error)?;
    file.persist_noclobber(path)
        .map_err(|e| os_error(e.error))?;
    File::open(directory)
        .and_then(|dir| dir.sync_all())
        .map_err(os_error)
}

#[test]
fn generated_settings_are_private_valid_and_never_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.yaml");
    publish(&path).unwrap();
    assert_eq!(path.metadata().unwrap().mode() & 0o777, 0o600);
    let settings = crate::portable::Settings::load(&path).unwrap();
    assert!(settings.document.providers.is_empty());
    assert_eq!(settings.level(), "info");
    assert!(db::valid_secret(&settings.document.portal.secret));
    assert!(publish(&path).is_err());
    assert!(
        crate::portable::Settings::load(&path)
            .unwrap()
            .matches_secret(&settings.document.portal.secret)
    );
}

#[test]
fn existing_state_requires_matching_private_settings() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("company");
    let workers = root.path().join("workers");
    let settings = root.path().join("config");
    for dir in [&data, &workers, &settings] {
        std::fs::create_dir(dir).unwrap();
    }
    let path = settings.join("config.yaml");
    let prepare = || Preparation::default().settings(&data, &workers, &path);
    let identity = workers.join("identity");
    File::create(&identity).unwrap();
    assert_eq!(
        prepare().unwrap_err(),
        "missing-database-with-existing-state"
    );
    File::create(data.join("hive.sqlite3")).unwrap();
    assert_eq!(prepare().unwrap_err(), "missing-config-with-existing-state");
    assert!(!path.exists());
    symlink(&identity, &path).unwrap();
    assert!(prepare().unwrap_err().contains("single-link"));
    std::fs::remove_file(&path).unwrap();
    publish(&path).unwrap();
    let original = std::fs::read(&path).unwrap();
    prepare().unwrap();
    assert!(std::fs::read(&path).unwrap() == original);
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(prepare().unwrap_err().contains("0600"));
}
