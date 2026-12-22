use landlock::{
    ABI, Access, AccessFs, CompatLevel, Compatible, Ruleset, RulesetAttr, RulesetCreatedAttr,
    RulesetStatus, path_beneath_rules,
};
use rustix::{
    io::Errno,
    process::{Pid, Signal, WaitOptions, kill_process, set_child_subreaper, wait},
    thread::{no_new_privs, set_thread_groups},
};
use std::{
    env, fs, io,
    os::unix::process::CommandExt,
    process::{Command, ExitCode},
    time::{Duration, Instant},
};
use tokio::{
    signal::unix::{SignalKind, signal},
    time::sleep,
};

async fn reap(mut count: u32) -> io::Result<u32> {
    let start = Instant::now();
    loop {
        match wait(WaitOptions::NOHANG) {
            Err(Errno::CHILD) => return Ok(count),
            Err(Errno::INTR) => continue,
            Ok(Some(_)) => {
                count += 1;
                continue;
            }
            Err(error) => return Err(error.into()),
            Ok(None) => {}
        }
        if start.elapsed() > Duration::from_secs(5) {
            return Err(io::ErrorKind::TimedOut.into());
        }
        let signal = if start.elapsed() < Duration::from_secs(1) {
            Signal::TERM
        } else {
            Signal::KILL
        };
        // Only signal our own unreaped children, including newly adopted orphan processes.
        for raw in fs::read_to_string("/proc/thread-self/children")?.split_whitespace() {
            let pid = raw
                .parse()
                .ok()
                .and_then(Pid::from_raw)
                .ok_or(io::ErrorKind::InvalidData)?;
            match kill_process(pid, signal) {
                Ok(()) | Err(Errno::SRCH) => {}
                Err(error) => return Err(error.into()),
            }
        }
        sleep(Duration::from_millis(25)).await;
    }
}

fn restrict(uid: u32) -> Result<(), Box<dyn std::error::Error>> {
    let root = format!("/scratch/{uid}");
    let meta = fs::symlink_metadata(&root)?;
    use std::os::unix::fs::MetadataExt;
    if !meta.is_dir()
        || meta.uid() != 0
        || meta.gid() != uid
        || meta.mode() & 0o777 != 0o710
        || !no_new_privs()?
    {
        return Err("invalid session root".into());
    }
    let read = AccessFs::from_read(ABI::V1);
    let all = AccessFs::from_all(ABI::V1);
    // The supervisor constructs this list from verified, root-owned cache entries.
    // Derive access from individual version directories, never their common parent.
    let tools = env::var("HIVE_TOOL_DIRS").unwrap_or_default();
    let mut selected = Vec::new();
    for id in tools.split(':').filter(|id| !id.is_empty()) {
        if !id.starts_with(|c: char| c.is_ascii_alphabetic())
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-+".contains(&c))
        {
            return Err("invalid installer directory".into());
        }
        let path = format!("/var/lib/hive-tools/{id}");
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_dir() || meta.uid() != 0 || meta.mode() & 0o222 != 0 {
            return Err("unsafe installer directory".into());
        }
        selected.push(path);
    }
    let status = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(all)?
        .create()?
        .add_rules(path_beneath_rules(
            [
                "/usr",
                "/etc/hosts",
                "/etc/resolv.conf",
                "/etc/nsswitch.conf",
                "/etc/passwd",
                "/etc/group",
                "/bin",
                "/lib",
                "/lib64",
                "/dev/urandom",
                "/dev/random",
                "/dev/zero",
                "/proc/cpuinfo",
                "/proc/meminfo",
            ],
            read,
        ))?
        .add_rules(path_beneath_rules(
            ["/etc/ssl/certs", "/etc/ld.so.cache", "/etc/localtime"]
                .into_iter()
                .filter(|path| std::path::Path::new(path).exists()),
            read,
        ))?
        .add_rules(path_beneath_rules(
            ["/dev/null"],
            AccessFs::ReadFile | AccessFs::WriteFile,
        ))?
        .add_rules(path_beneath_rules(
            ["work", "home", "tmp", "cache", "config"].map(|name| format!("{root}/{name}")),
            all,
        ))?
        .add_rules(path_beneath_rules(selected, read))?
        .restrict_self()?;
    if status.ruleset != RulesetStatus::FullyEnforced
        || !status.no_new_privs
        || !matches!(fs::File::open("/proc/self/cmdline"),Err(e) if e.kind()==io::ErrorKind::PermissionDenied)
    {
        return Err("session isolation unavailable".into());
    }
    env::set_current_dir(format!("{root}/work"))?;
    Ok(())
}

fn transfer(uid: u32, path: &str, mode: &str) -> io::Result<()> {
    use rustix::fs::{Mode, OFlags, ResolveFlags, openat2};
    use std::{
        io::{Read, Write},
        os::unix::fs::MetadataExt,
        path::Component,
    };
    let binding = mode == "--bind";
    let limit = if binding { 256 * 1024 } else { 8 * 1024 * 1024 };
    let (dir, path) = match path.strip_prefix("~/") {
        Some(relative) if binding => ("home", relative),
        _ => ("work", path),
    };
    if binding
        && ((dir == "home" && matches!(path, ".bash_profile" | ".bash_login"))
            || path.len() > 1024
            || path.contains(char::is_control)
            || path.contains(['~', '\\'])
            || path.split('/').any(|name| {
                name.len() > 255
                    || matches!(
                        name,
                        ".git"
                            | ".codex"
                            | ".claude"
                            | ".config"
                            | ".gitconfig"
                            | ".bashrc"
                            | ".profile"
                    )
            }))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    if path.is_empty()
        || path.len() > 4096
        || path.split('/').any(|part| matches!(part, "" | "." | ".."))
        || std::path::Path::new(path)
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let root = rustix::fs::open(
        format!("/scratch/{uid}"),
        OFlags::PATH | OFlags::DIRECTORY,
        Mode::empty(),
    )?;
    let flags = ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV;
    let mut work = openat2(
        root,
        dir,
        OFlags::DIRECTORY | OFlags::RDONLY,
        Mode::empty(),
        flags,
    )?;
    let mut bytes = Vec::new();
    if mode != "--read" {
        // Walk each component through an already confined descriptor. A concurrent
        // rename or symlink cannot redirect a private file outside this session.
        let mut path = path;
        if binding {
            while let Some((parent, tail)) = path.split_once('/') {
                match rustix::fs::mkdirat(&work, parent, Mode::RWXU) {
                    Ok(()) | Err(Errno::EXIST) => {}
                    Err(error) => return Err(error.into()),
                }
                work = openat2(
                    &work,
                    parent,
                    OFlags::DIRECTORY | OFlags::RDONLY,
                    Mode::empty(),
                    flags,
                )?;
                path = tail;
            }
        }
        io::stdin().take(limit + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > limit {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut file = fs::File::from(openat2(
            work,
            path,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL,
            Mode::RUSR | Mode::WUSR,
            flags,
        )?);
        file.write_all(&bytes)?;
        return file.sync_all();
    }
    let mut file = fs::File::from(openat2(
        &work,
        path,
        OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOCTTY,
        Mode::empty(),
        flags,
    )?);
    let before = file.metadata()?;
    if !before.is_file() || before.uid() != uid || before.nlink() != 1 || before.len() > limit {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    (&mut file).take(limit + 1).read_to_end(&mut bytes)?;
    let after = file.metadata()?;
    let current =
        fs::File::from(openat2(work, path, OFlags::PATH, Mode::empty(), flags)?).metadata()?;
    if before.len() != bytes.len() as u64
        || before.len() != after.len()
        || before.modified()? != after.modified()?
        || before.ctime() != after.ctime()
        || before.ctime_nsec() != after.ctime_nsec()
        || current.ino() != before.ino()
        || current.nlink() != 1
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    io::stdout().write_all(&bytes)
}

fn main() -> io::Result<ExitCode> {
    let mut args = env::args().skip(1).peekable();
    if args.peek().is_some_and(|v| v == "--child") {
        args.next();
        let uid = rustix::process::getuid().as_raw();
        if !(20000..=20255).contains(&uid) || restrict(uid).is_err() {
            return Ok(ExitCode::from(78));
        }
        eprintln!("restricted");
        let program = args.next().ok_or(io::ErrorKind::InvalidInput)?;
        if matches!(program.as_str(), "--read" | "--write" | "--bind") {
            let path = args.next().ok_or(io::ErrorKind::InvalidInput)?;
            return Ok(if transfer(uid, &path, &program).is_ok() {
                ExitCode::SUCCESS
            } else {
                ExitCode::from(2)
            });
        }
        return Err(Command::new(program)
            .args(args)
            .env_remove("HIVE_TOOL_DIRS")
            .stderr(std::process::Stdio::null())
            .exec());
    }
    supervise(args)
}

#[tokio::main(flavor = "current_thread")]
async fn supervise(mut args: impl Iterator<Item = String>) -> io::Result<ExitCode> {
    let uid = args
        .next()
        .and_then(|v| v.parse::<u32>().ok())
        .filter(|v| (20000..=20255).contains(v))
        .ok_or(io::ErrorKind::InvalidInput)?;
    let program = args.next().ok_or(io::ErrorKind::InvalidInput)?;
    if !no_new_privs()? {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    set_thread_groups(&[])?;
    set_child_subreaper(Some(Pid::INIT))?;
    let mut stop = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut child = Command::new(env::current_exe()?)
        .arg("--child")
        .arg(program)
        .args(args)
        .stderr(std::process::Stdio::piped())
        .uid(uid)
        .gid(uid)
        .spawn()?;
    use std::io::{BufRead, BufReader};
    // The loader can emit warnings before this marker. The CLI receives a fresh stderr at exec.
    let restricted = BufReader::new(child.stderr.take().unwrap())
        .lines()
        .map_while(Result::ok)
        .any(|line| line == "restricted");
    eprintln!("ready");
    let mut count = 0;
    let mut stopping = false;
    let outcome = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                count = 1;
                break Ok(match status.code() {
                    _ if !restricted => ExitCode::from(78),
                    Some(0) => ExitCode::SUCCESS,
                    _ => ExitCode::from(2),
                });
            }
            Err(error) => break Err(error),
            // A stop can wake us after the child has already exited. Only
            // report interruption if the child is still running on recheck.
            Ok(None) if stopping => break Ok(ExitCode::from(2)),
            Ok(None) => {}
        }
        tokio::select! {
            _ = stop.recv() => stopping = true,
            _ = interrupt.recv() => stopping = true,
            _ = sleep(Duration::from_millis(25)) => {}
        }
    };
    eprintln!("reaped={}", reap(count).await?);
    outcome
}
