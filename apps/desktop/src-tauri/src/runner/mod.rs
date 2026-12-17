//! Connecting this computer as a runner (spec 6.4, plan Task 6): the checks (`runner_check`), the
//! connection (`runner_connect`) and the service (`runner_service`). macOS and Linux only — the
//! commands refuse on Windows (spec 6.4.5).
//!
//! The app runs a fixed list of programs only (plan Global Constraints): the login shell for its
//! PATH, `node`, `npm`, `claude --version` and the installed `dodok-runner`'s `setup` and
//! `service`. The page never sends a command line, only values that are checked here. Every child
//! gets an allowlisted env — no `ANTHROPIC_*`.

pub mod config;
pub mod connect;
pub mod path;
pub mod probe;
pub mod service;

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::commands::types::{
    CommandError, ConfigLine, ConfigState, PathSource, RunnerCheck, RunnerServiceResult,
    ServiceAction, ServiceState, TokenStatus,
};

/// The system directories every child's PATH ends with.
pub const BASE_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";

/// The env variables a child gets besides `PATH` (plan Global Constraints).
pub const ENV_ALLOWLIST: &[&str] = &["HOME", "USER", "LANG", "LC_ALL", "TMPDIR"];

/// How long the login shells may take, together (plan Review Focus 1).
pub const PATH_TIMEOUT: Duration = Duration::from_secs(5);

/// The env of a child: `PATH` and the allowlisted variables from `parent`, nothing else.
pub fn child_env(
    path: &str,
    parent: impl IntoIterator<Item = (String, String)>,
) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = parent
        .into_iter()
        .filter(|(key, _)| ENV_ALLOWLIST.contains(&key.as_str()))
        .collect();
    env.push(("PATH".to_string(), path.to_string()));
    env
}

/// `child_env` from this process's env.
pub fn base_env(path: &str) -> Vec<(String, String)> {
    child_env(path, std::env::vars())
}

/// Hides runner tokens in output shown to the page: `drn_<secret>` becomes `drn_…`.
pub fn mask_tokens(text: &str) -> String {
    let is_token_byte = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("drn_") {
        let after = &rest[at + 4..];
        let secret = after.bytes().take_while(|b| is_token_byte(*b)).count();
        out.push_str(&rest[..at + 4]);
        if secret > 0 {
            out.push('…');
        }
        rest = &after[secret..];
    }
    out.push_str(rest);
    out
}

/// What a bounded run printed and how it ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunOutput {
    /// `None` when a signal ended it.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl RunOutput {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }

    /// stdout then stderr, trimmed, tokens hidden — what the page sees.
    pub fn shown(&self) -> String {
        let joined = [self.stdout.trim(), self.stderr.trim()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        mask_tokens(&joined)
    }
}

#[derive(Debug)]
pub enum RunError {
    Spawn(std::io::Error),
    TimedOut,
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RunError::Spawn(e) => write!(f, "실행하지 못했습니다 — {e}"),
            RunError::TimedOut => write!(f, "시간 안에 끝나지 않았습니다"),
        }
    }
}

/// How long the pipes may stay open after the child is gone: only a process it left behind (a
/// daemon, a stray `&`) still holds them then, and its output is not the child's.
const PIPE_GRACE: Duration = Duration::from_secs(2);

/// A pipe read on its own thread into a buffer the caller can take at any time, so a pipe that a
/// leftover process keeps open never holds the run.
struct PipeReader {
    buffer: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    done: std::sync::mpsc::Receiver<()>,
}

impl PipeReader {
    fn start(pipe: Option<impl Read + Send + 'static>) -> PipeReader {
        let buffer = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let (tx, done) = std::sync::mpsc::channel();
        let shared = buffer.clone();
        std::thread::spawn(move || {
            if let Some(mut pipe) = pipe {
                let mut chunk = [0u8; 8192];
                loop {
                    match pipe.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => shared.lock().unwrap().extend_from_slice(&chunk[..n]),
                    }
                }
            }
            let _ = tx.send(());
        });
        PipeReader { buffer, done }
    }

    /// What was read by `until` (or end of file, if sooner).
    fn finish(self, until: Instant) -> String {
        let left = until.saturating_duration_since(Instant::now());
        let _ = self.done.recv_timeout(left);
        let bytes = std::mem::take(&mut *self.buffer.lock().unwrap());
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

/// Runs `command` (stdin closed) and collects its output; past `timeout` its whole process group
/// is killed — a shell's own children (`sleep`, a hung rc file) hold the pipes open otherwise.
/// Once the child has ended, the pipes get `PIPE_GRACE` more (never past the deadline): a
/// process that left the group or outlived the child cannot keep the run waiting.
pub fn run_bounded(mut command: Command, timeout: Duration) -> Result<RunOutput, RunError> {
    use std::os::unix::process::CommandExt;
    command.stdin(Stdio::null()).process_group(0);
    command.stdout(Stdio::piped());
    // Callers that do not want stderr set it to null before; piped is the default here.
    let mut child = command
        .stderr(Stdio::piped())
        .spawn()
        .map_err(RunError::Spawn)?;
    let out = PipeReader::start(child.stdout.take());
    let err = PipeReader::start(child.stderr.take());
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => break None,
        }
    };
    let Some(status) = status else {
        // SAFETY: the child leads its own group (process_group(0)); the id is still ours.
        unsafe {
            libc::killpg(child.id() as libc::pid_t, libc::SIGKILL);
        }
        let _ = child.wait();
        // The output of a run that timed out is not shown: the readers are left to end when
        // the pipes close.
        drop((out, err));
        return Err(RunError::TimedOut);
    };
    let until = deadline.min(Instant::now() + PIPE_GRACE);
    Ok(RunOutput {
        code: status.code(),
        stdout: out.finish(until),
        stderr: err.finish(until),
    })
}

/// The person's home: `HOME`, else the password database.
pub fn home_dir() -> Result<PathBuf, CommandError> {
    if let Some(home) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
        return Ok(PathBuf::from(home));
    }
    // SAFETY: as in path::user_shell.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if !pw.is_null() && !(*pw).pw_dir.is_null() {
            if let Ok(dir) = std::ffi::CStr::from_ptr((*pw).pw_dir).to_str() {
                return Ok(PathBuf::from(dir));
            }
        }
    }
    Err(CommandError::failed("홈 디렉터리를 찾지 못했습니다"))
}

/// The computer's name for the runner token label: the host name without `.local`.
pub fn hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is ours and its length is passed.
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
    let name = if ok {
        let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..end]).into_owned()
    } else {
        String::new()
    };
    let name = name.strip_suffix(".local").unwrap_or(&name).to_string();
    if name.is_empty() {
        "this-computer".to_string()
    } else {
        name
    }
}

/// What the checks found that the connection and the service need again.
#[derive(Debug, Clone)]
pub struct Tools {
    pub home: PathBuf,
    /// The PATH children get: the found node's directory first, then the login shell's.
    pub path: String,
    pub path_source: PathSource,
    pub node: probe::Node,
    pub npm: probe::Npm,
}

impl Tools {
    /// The installed runner's entry file, run with the found node.
    pub fn runner(&self) -> Option<service::Runner> {
        let node = self.node.path.clone()?;
        let prefix = self.npm.prefix.clone()?;
        let entry = service::runner_entry(&prefix);
        entry.is_file().then_some(service::Runner { node, entry })
    }
}

/// The login shell's PATH, node and npm (the slow part of a check: the shells).
pub fn find_tools(home: &Path) -> Tools {
    let (login_path, path_source) = path::login_path(home, PATH_TIMEOUT);
    let node = probe::node(&login_path, home);
    let path = match node.path.as_ref().and_then(|p| p.parent()) {
        Some(dir) => format!("{}:{login_path}", dir.display()),
        None => login_path,
    };
    let npm = probe::npm(node.path.as_deref(), &path, home);
    Tools {
        home: home.to_path_buf(),
        path,
        path_source,
        node,
        npm,
    }
}

/// The tools a check found, kept while the app runs. Finding them starts the person's login
/// shell (`-l -i` — their rc files), `node -v` and `npm prefix -g`, so the tray's status every
/// minute must not do it each time: `runner_check` finds them anew and replaces what is kept,
/// `runner_connect` keeps what its run ended with, and the service commands reuse what is kept,
/// finding once when nothing is yet.
pub struct ToolsCache(Mutex<Option<Tools>>);

/// The app's one cache.
pub static TOOLS: ToolsCache = ToolsCache::new();

impl ToolsCache {
    pub const fn new() -> Self {
        Self(Mutex::new(None))
    }

    fn kept(&self) -> std::sync::MutexGuard<'_, Option<Tools>> {
        // A panic while holding it leaves a whole value behind: keep using it.
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The kept tools for `home`, else `find`'s, kept. The lock is held while finding, so status
    /// calls that meet an empty cache start one shell, not one each.
    pub fn get_or_find(&self, home: &Path, find: impl FnOnce(&Path) -> Tools) -> Tools {
        let mut kept = self.kept();
        match kept.as_ref() {
            Some(tools) if tools.home == home => tools.clone(),
            _ => {
                let tools = find(home);
                *kept = Some(tools.clone());
                tools
            }
        }
    }

    /// `find`'s tools for `home`, replacing what is kept. Found outside the lock: a check that
    /// waits on a slow shell does not hold up a status that has tools already.
    pub fn refresh(&self, home: &Path, find: impl FnOnce(&Path) -> Tools) -> Tools {
        let tools = find(home);
        self.keep(tools.clone());
        tools
    }

    pub fn keep(&self, tools: Tools) {
        *self.kept() = Some(tools);
    }
}

impl Default for ToolsCache {
    fn default() -> Self {
        Self::new()
    }
}

/// `runner_check`: the tools, Claude Code and the runner config at `config_path`.
pub fn check(saved_origin: &str, config_arg: Option<&str>) -> Result<RunnerCheck, CommandError> {
    check_in(&TOOLS, &home_dir()?, saved_origin, config_arg, find_tools)
}

/// [`check`] with the cache, the home and the finder given — the check always finds anew.
pub fn check_in(
    cache: &ToolsCache,
    home: &Path,
    saved_origin: &str,
    config_arg: Option<&str>,
    find: impl FnOnce(&Path) -> Tools,
) -> Result<RunnerCheck, CommandError> {
    let config_path = config::resolve_config_path(config_arg, home)?;
    let tools = cache.refresh(home, find);
    let claude = probe::claude(&tools.path, home);
    let mut line = config::classify(&config_path, saved_origin);
    if line.state == ConfigState::SameServer {
        let found = match config::read_token(&config_path, home) {
            Some(token) => config::lookup_token(saved_origin, &token),
            // No token this server could know: the runner cannot connect with this config.
            None => Err(TokenStatus::Revoked),
        };
        match found {
            Ok((id, label)) => {
                line.token_id = Some(id);
                line.token_label = Some(label);
                line.token_status = Some(TokenStatus::Ok);
            }
            Err(status) => line.token_status = Some(status),
        }
    }
    line.service = match tools.runner() {
        Some(runner) => service::status(&runner, &tools, &config_path).0,
        None => ServiceState::NotRegistered,
    };
    Ok(RunnerCheck {
        path_source: tools.path_source,
        node: tools.node.line(),
        npm: tools.npm.line(),
        claude,
        config: line,
    })
}

/// `runner_service`: `action` on the service of the config at `config_arg`.
pub fn service(
    action: ServiceAction,
    config_arg: Option<&str>,
) -> Result<RunnerServiceResult, CommandError> {
    service_in(&TOOLS, &home_dir()?, action, config_arg, find_tools)
}

/// [`service`] with the cache, the home and the finder given. Every action uses the kept tools:
/// `status` is the tray's poll, and `install`·`restart`·`logs` come right after a check or a
/// connection that just found them — the runner's entry file is looked at anew each time
/// (`Tools::runner`), and 「다시 점검」 finds everything anew.
pub fn service_in(
    cache: &ToolsCache,
    home: &Path,
    action: ServiceAction,
    config_arg: Option<&str>,
    find: impl FnOnce(&Path) -> Tools,
) -> Result<RunnerServiceResult, CommandError> {
    let config = config::resolve_config_path(config_arg, home)?;
    let tools = cache.get_or_find(home, find);
    service::act(&tools, action, &config)
}

/// The config line before the service and the token are known.
pub fn config_line(path: &Path, state: ConfigState) -> ConfigLine {
    ConfigLine {
        path: path.to_string_lossy().into_owned(),
        state,
        server_url: None,
        reason: None,
        token_id: None,
        token_label: None,
        token_status: None,
        service: ServiceState::NotRegistered,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_env_contains_only_allowlist() {
        let parent = [
            ("HOME", "/Users/a"),
            ("USER", "a"),
            ("LANG", "ko_KR.UTF-8"),
            ("TMPDIR", "/tmp/x"),
            ("PATH", "/usr/bin"),
            ("ANTHROPIC_API_KEY", "sk-ant-secret"),
            ("ANTHROPIC_BASE_URL", "http://x"),
            ("CLAUDE_CONFIG_DIR", "/x"),
            ("DODOK_RUNNER_TOKEN", "drn_secret"),
            ("SSH_AUTH_SOCK", "/tmp/agent"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()));
        let mut env = child_env("/opt/node/bin:/usr/bin", parent);
        env.sort();
        assert_eq!(
            env,
            [
                ("HOME", "/Users/a"),
                ("LANG", "ko_KR.UTF-8"),
                ("PATH", "/opt/node/bin:/usr/bin"),
                ("TMPDIR", "/tmp/x"),
                ("USER", "a"),
            ]
            .map(|(k, v)| (k.to_string(), v.to_string()))
        );
    }

    /// A real child: even with `ANTHROPIC_API_KEY` in this process's env, the child's env lacks it.
    #[test]
    fn a_child_started_with_base_env_sees_no_anthropic_key() {
        std::env::set_var("ANTHROPIC_API_KEY", "sk-ant-test-only");
        let mut command = Command::new("/usr/bin/env");
        command.env_clear().envs(base_env(BASE_PATH));
        let out = run_bounded(command, Duration::from_secs(5)).unwrap();
        std::env::remove_var("ANTHROPIC_API_KEY");
        assert!(out.ok());
        assert!(!out.stdout.contains("ANTHROPIC"), "{}", out.stdout);
        assert!(out.stdout.contains(&format!("PATH={BASE_PATH}")));
    }

    #[test]
    fn mask_tokens_in_output() {
        assert_eq!(
            mask_tokens("토큰 drn_AbC123-_x 저장\nDODOK=drn_zz9"),
            "토큰 drn_… 저장\nDODOK=drn_…"
        );
        assert_eq!(
            mask_tokens("no token here, drn_ alone"),
            "no token here, drn_ alone"
        );
        assert_eq!(mask_tokens("xdrn_secret"), "xdrn_…");
        assert_eq!(mask_tokens("한글drn_비밀"), "한글drn_비밀");
    }

    #[test]
    fn run_bounded_kills_the_whole_group_on_timeout() {
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg("sleep 10 & sleep 10; echo never");
        let start = Instant::now();
        let result = run_bounded(command, Duration::from_millis(300));
        assert!(matches!(result, Err(RunError::TimedOut)));
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "{:?}",
            start.elapsed()
        );
    }

    /// A child that exits while a process it started keeps its stdout open (a daemon, a stray
    /// `&`): the run ends anyway, with what was printed, instead of waiting for that process.
    #[test]
    fn run_bounded_returns_when_a_grandchild_keeps_the_pipe() {
        let mut command = Command::new("/bin/sh");
        command.arg("-c").arg("echo before; sleep 6 & exit 0");
        let start = Instant::now();
        let out = run_bounded(command, Duration::from_secs(30)).unwrap();
        assert!(
            start.elapsed() < Duration::from_millis(4500),
            "{:?}",
            start.elapsed()
        );
        assert!(out.ok());
        assert_eq!(out.stdout.trim(), "before");
    }

    /// The same on a timeout, when a process left the killed group (`setsid`-like) and holds the
    /// pipe: the run ends near the deadline.
    #[test]
    fn run_bounded_timeout_ends_even_if_the_pipe_stays_open() {
        let mut command = Command::new("/usr/bin/perl");
        command
            .arg("-e")
            .arg("use POSIX; if (fork() == 0) { POSIX::setsid(); sleep 6; exit 0 } sleep 30");
        let start = Instant::now();
        let result = run_bounded(command, Duration::from_millis(300));
        assert!(matches!(result, Err(RunError::TimedOut)));
        assert!(
            start.elapsed() < Duration::from_millis(4500),
            "{:?}",
            start.elapsed()
        );
    }

    #[test]
    fn run_output_shows_both_streams_masked() {
        let out = RunOutput {
            code: Some(1),
            stdout: "saved drn_abc\n".into(),
            stderr: "  warn\n".into(),
        };
        assert!(!out.ok());
        assert_eq!(out.shown(), "saved drn_…\nwarn");
    }

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dodok-desktop-mod-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Tools without node (no runner runs) whose PATH names the find that made them.
    fn counted(finds: &std::cell::Cell<u32>, home: &Path) -> Tools {
        finds.set(finds.get() + 1);
        Tools {
            home: home.to_path_buf(),
            path: format!("/find-{}", finds.get()),
            path_source: PathSource::KnownDirs,
            node: probe::Node::default(),
            npm: probe::Npm::default(),
        }
    }

    fn kept_path(cache: &ToolsCache) -> Option<String> {
        cache.kept().as_ref().map(|t| t.path.clone())
    }

    /// The tray polls `status` every minute: it must not start the login shell each time.
    #[test]
    fn status_reuses_cached_tools_and_check_refreshes_them() {
        let home = scratch("cache");
        let cache = ToolsCache::new();
        let finds = std::cell::Cell::new(0);
        let find = |h: &Path| counted(&finds, h);
        let origin = "https://dodok.example.com";

        // Nothing kept yet: the first status finds once, the next ones reuse it.
        for _ in 0..3 {
            let out = service_in(&cache, &home, ServiceAction::Status, None, find).unwrap();
            assert_eq!(out.state, ServiceState::NotRegistered);
        }
        assert_eq!(finds.get(), 1);
        assert_eq!(kept_path(&cache).as_deref(), Some("/find-1"));

        // A check always finds anew and replaces what is kept.
        check_in(&cache, &home, origin, None, find).unwrap();
        assert_eq!(finds.get(), 2);
        assert_eq!(kept_path(&cache).as_deref(), Some("/find-2"));
        check_in(&cache, &home, origin, None, find).unwrap();
        assert_eq!(finds.get(), 3);

        // Statuses after it use the check's tools.
        service_in(&cache, &home, ServiceAction::Status, None, find).unwrap();
        service_in(&cache, &home, ServiceAction::Status, None, find).unwrap();
        assert_eq!(finds.get(), 3);
        assert_eq!(kept_path(&cache).as_deref(), Some("/find-3"));

        // Another home (HOME changed) is not served from the cache.
        let other = scratch("cache-other");
        service_in(&cache, &other, ServiceAction::Status, None, find).unwrap();
        assert_eq!(finds.get(), 4);
        std::fs::remove_dir_all(&home).unwrap();
        std::fs::remove_dir_all(&other).unwrap();
    }

    fn same_server_config(home: &Path, origin: &str, token: Option<&str>) -> PathBuf {
        let dir = home.join(".dodok-runner");
        std::fs::create_dir_all(&dir).unwrap();
        let config = dir.join("config.json");
        std::fs::write(
            &config,
            format!(r#"{{"serverUrl":"{origin}","tokenFile":"~/.dodok-runner/token"}}"#),
        )
        .unwrap();
        if let Some(token) = token {
            std::fs::write(dir.join("token"), token).unwrap();
        }
        config
    }

    /// A server on a local port that answers every request with `status`.
    fn answering(status: &'static str, body: &'static str) -> String {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming().take(4) {
                let Ok(mut stream) = stream else { continue };
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        origin
    }

    fn token_line(home: &Path, origin: &str) -> ConfigLine {
        let cache = ToolsCache::new();
        let finds = std::cell::Cell::new(0);
        check_in(&cache, home, origin, None, |h: &Path| counted(&finds, h))
            .unwrap()
            .config
    }

    #[test]
    fn same_server_token_status_tells_revoked_from_no_answer() {
        // The server knows the token.
        let home = scratch("token-ok");
        let origin = answering("200 OK", r#"{"id":"t1","label":"mac"}"#);
        same_server_config(&home, &origin, Some("drn_good"));
        let line = token_line(&home, &origin);
        assert_eq!(line.state, ConfigState::SameServer);
        assert_eq!(line.token_status, Some(TokenStatus::Ok));
        assert_eq!(line.token_id.as_deref(), Some("t1"));
        assert_eq!(line.token_label.as_deref(), Some("mac"));
        std::fs::remove_dir_all(&home).unwrap();

        // It refuses the token (revoked): `revoked`, no id.
        let home = scratch("token-revoked");
        let origin = answering("401 Unauthorized", r#"{"error":{"code":"UNAUTHORIZED"}}"#);
        same_server_config(&home, &origin, Some("drn_revoked"));
        let line = token_line(&home, &origin);
        assert_eq!(line.token_status, Some(TokenStatus::Revoked));
        assert_eq!(line.token_id, None);
        std::fs::remove_dir_all(&home).unwrap();

        // Rate limited: no word on the token.
        let home = scratch("token-limited");
        let origin = answering("429 Too Many Requests", "{}");
        same_server_config(&home, &origin, Some("drn_good"));
        assert_eq!(
            token_line(&home, &origin).token_status,
            Some(TokenStatus::Unknown)
        );
        std::fs::remove_dir_all(&home).unwrap();

        // Nothing listens: no word either.
        let home = scratch("token-down");
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let origin = format!("http://127.0.0.1:{port}");
        same_server_config(&home, &origin, Some("drn_good"));
        assert_eq!(
            token_line(&home, &origin).token_status,
            Some(TokenStatus::Unknown)
        );
        std::fs::remove_dir_all(&home).unwrap();

        // No token file: nothing this server could know.
        let home = scratch("token-missing");
        let origin = answering("200 OK", r#"{"id":"t1","label":"mac"}"#);
        same_server_config(&home, &origin, None);
        assert_eq!(
            token_line(&home, &origin).token_status,
            Some(TokenStatus::Revoked)
        );
        std::fs::remove_dir_all(&home).unwrap();

        // Another server's config is not asked about.
        let home = scratch("token-other");
        same_server_config(&home, "https://other.example.com", Some("drn_x"));
        let line = token_line(&home, "https://dodok.example.com");
        assert_eq!(line.state, ConfigState::OtherServer);
        assert_eq!(line.token_status, None);
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn hostname_has_no_local_suffix() {
        let name = hostname();
        assert!(!name.is_empty());
        assert!(!name.ends_with(".local"));
    }
}
