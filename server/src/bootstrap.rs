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
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::Path,
};
use zeroize::Zeroizing;

const LEGACY_ID: u32 = 10001;
const DATA: &str = "/data";
const WORKERS: &str = "/run/workers";
const CONFIG: &str = "/etc/hive/config.yaml";

#[derive(Clone, Copy)]
struct Owner {
    uid: Uid,
    gid: Gid,
}

impl Owner {
    fn configured() -> Result<Self, String> {
        use std::env::var_os;
        let (uid, gid) = match (var_os("USER_UID"), var_os("USER_GID")) {
            (None, None) => (LEGACY_ID, LEGACY_ID),
            (Some(uid), Some(gid)) => (
                parse_id(uid.to_str(), "USER_UID")?,
                parse_id(gid.to_str(), "USER_GID")?,
            ),
            _ => return Err("set both USER_UID and USER_GID".into()),
        };
        for (name, id, path) in [
            ("USER_UID", uid, "/proc/self/uid_map"),
            ("USER_GID", gid, "/proc/self/gid_map"),
        ] {
            let map = std::fs::read_to_string(path).map_err(os_error)?;
            if !mapped(id, &map) {
                return Err(format!("{name} {id} is unmapped in the container"));
            }
        }
        Ok(Self {
            uid: Uid::from_raw(uid),
            gid: Gid::from_raw(gid),
        })
    }
}

fn parse_id(raw: Option<&str>, name: &str) -> Result<u32, String> {
    let id = raw
        .filter(|v| v.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|id| !matches!(*id, 0 | u32::MAX | 20000..=20255));
    id.ok_or_else(|| {
        format!(
            "{name} must be a positive decimal ID below 4294967295 outside worker IDs 20000-20255"
        )
    })
}

// The first and third columns are the start and length inside this user namespace.
fn mapped(id: u32, map: &str) -> bool {
    map.lines().any(|line| {
        let mut fields = line.split_ascii_whitespace();
        let Some(start) = fields.next().and_then(|v| v.parse::<u32>().ok()) else {
            return false;
        };
        let Some(count) = fields.nth(1).and_then(|v| v.parse::<u32>().ok()) else {
            return false;
        };
        id >= start && id - start < count
    })
}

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
        self.stage = "owner";
        let owner = Owner::configured()?;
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
            self.directories(owner)?;
        }
        // Linux rustix credentials are per-thread. No runtime may exist at this point.
        self.stage = "privileges";
        drop_privileges(owner).map_err(os_error)?;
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
        self.stage = "config";
        match config.symlink_metadata() {
            Ok(m)
                if m.is_file()
                    && m.nlink() == 1
                    && m.uid() == process::geteuid().as_raw()
                    && m.gid() == process::getegid().as_raw()
                    && m.mode() & 0o7777 == 0o600 => {}
            Ok(m) => {
                return Err(permissions(
                    &m,
                    &format!(
                        "regular single-link {}:{} 0600",
                        process::geteuid().as_raw(),
                        process::getegid().as_raw()
                    ),
                ));
            }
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

    fn directories(&mut self, owner: Owner) -> Result<(), String> {
        let mut seen = HashSet::new();
        let mut fresh = Vec::new();
        let mut supplied = None;
        let mounts = [
            ("company", DATA),
            ("config", "/etc/hive"),
            ("workers", WORKERS),
        ];
        for (role, path) in mounts {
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
            if meta.uid() == owner.uid.as_raw()
                && meta.gid() == owner.gid.as_raw()
                && meta.mode() & 0o7777 == 0o700
            {
                continue;
            }
            if meta.uid() != 0 || meta.gid() != 0 {
                return Err(permissions(
                    &meta,
                    &format!(
                        "empty 0:0 or {}:{} 0700 (check USER_UID and USER_GID)",
                        owner.uid.as_raw(),
                        owner.gid.as_raw()
                    ),
                ));
            }
            let fd =
                fs::openat(&dir, ".", flags | OFlags::RDONLY, Mode::empty()).map_err(os_error)?;
            for entry in fs::Dir::read_from(&fd).map_err(os_error)? {
                match entry.map_err(os_error)?.file_name().to_bytes() {
                    b"." | b".." => continue,
                    b"config.yaml" if role == "config" && supplied.is_none() => {
                        supplied = Some(root_config(&fd, &meta)?);
                    }
                    _ => return Err("nonempty-root-owned-directory".into()),
                }
            }
            fresh.push((role, fd));
        }
        // A private operator-owned mount may already contain a company or pairing.
        // Never take ownership of supplied settings unless every mount was fresh.
        if let Some(file) = supplied {
            self.stage = "config";
            if fresh.len() != mounts.len() {
                return Err("nonempty-root-owned-directory".into());
            }
            // O_PATH pins even an unreadable file without opening its contents.
            // chmod via procfs targets that descriptor, never a second lookup by name.
            let pinned = format!("/proc/self/fd/{}", file.as_raw_fd());
            fs::chmod(pinned.as_str(), Mode::RUSR | Mode::WUSR).map_err(os_error)?;
            fs::chownat(
                &file,
                "",
                Some(owner.uid),
                Some(owner.gid),
                fs::AtFlags::EMPTY_PATH,
            )
            .map_err(os_error)?;
            self.claimed.push("config.yaml");
        }
        for (role, fd) in fresh {
            self.stage = role;
            fs::fchmod(&fd, Mode::RWXU).map_err(os_error)?;
            fs::fchown(&fd, Some(owner.uid), Some(owner.gid)).map_err(os_error)?;
            self.claimed.push(role);
        }
        Ok(())
    }
}

// Keep the checked file open until all three directories pass inspection. A
// nested bind mount must never redirect the ownership change to another file.
fn root_config(dir: &impl std::os::fd::AsFd, parent: &std::fs::Metadata) -> Result<File, String> {
    use fs::{AtFlags, FileType, ResolveFlags};
    let entry = fs::statat(dir, "config.yaml", AtFlags::SYMLINK_NOFOLLOW).map_err(os_error)?;
    if parent.mode() & 0o022 != 0 || FileType::from_raw_mode(entry.st_mode) != FileType::RegularFile
    {
        return Err("unsafe-root-owned-config".into());
    }
    let file = File::from(
        fs::openat2(
            dir,
            "config.yaml",
            OFlags::PATH | OFlags::CLOEXEC | OFlags::NOFOLLOW,
            Mode::empty(),
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
        )
        .map_err(os_error)?,
    );
    let meta = file.metadata().map_err(os_error)?;
    if !meta.is_file()
        || meta.nlink() != 1
        || meta.uid() != 0
        || meta.gid() != 0
        || meta.mode() & 0o022 != 0
        || meta.dev() != entry.st_dev
        || meta.ino() != entry.st_ino
    {
        return Err("unsafe-root-owned-config".into());
    }
    Ok(file)
}

fn os_error(error: impl Into<io::Error>) -> String {
    error.into().to_string()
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

fn drop_privileges(Owner { uid, gid }: Owner) -> io::Result<()> {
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

#[test]
fn portable_account_ids_exclude_root_worker_slots_and_unmapped_values() {
    for invalid in [
        None,
        Some(""),
        Some("0"),
        Some("+1"),
        Some(" 1"),
        Some("-1"),
        Some("20000"),
        Some("20255"),
        Some("4294967295"),
        Some("4294967296"),
    ] {
        assert!(parse_id(invalid, "USER_UID").is_err());
    }
    for valid in [1000, LEGACY_ID, 19999, 20256] {
        assert_eq!(
            parse_id(Some(&valid.to_string()), "USER_GID").unwrap(),
            valid
        );
    }
    let ranges = " 0 1000 1\n 1 100000 65536\n 70000 200000 5\n";
    assert!(mapped(65536, ranges));
    assert!(!mapped(65537, ranges));
    assert!(mapped(70004, ranges));
    assert!(!mapped(70005, ranges));
}
