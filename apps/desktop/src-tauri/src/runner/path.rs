//! The PATH the person's terminal has. An app started from Finder or the Dock gets
//! `/usr/bin:/bin:/usr/sbin:/sbin` and finds no `node`, `npm` or `claude` (ADR 0008 4.5), so the
//! PATH comes from the person's login shell: `-l -i -c` (reads `.zshrc` too — where mise and nvm
//! live), then `-l -c`, then a list of known places. Every shell gets a deadline: an rc file that
//! waits for input or hangs must not stop the check (plan Review Focus 1).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use crate::commands::types::PathSource;

use super::{base_env, run_bounded, BASE_PATH};

/// What the shell prints around `$PATH`: rc files may print banners and warnings on stdout too.
pub const MARK: &str = "__DODOK_PATH__";

/// The share of the deadline the interactive shell gets; the login shell gets the rest.
const INTERACTIVE_SHARE: f64 = 0.6;

/// `$PATH` as the shell printed it between the two marks; `None` when they are missing or the
/// value is empty.
pub fn between_markers(stdout: &str) -> Option<String> {
    let (_, rest) = stdout.split_once(MARK)?;
    let (path, _) = rest.split_once(MARK)?;
    (!path.trim().is_empty()).then(|| path.trim().to_string())
}

/// The person's login shell (`getpwuid`, as Terminal does) — the app's env has no `SHELL` when
/// Finder started it.
pub fn user_shell() -> PathBuf {
    // SAFETY: getpwuid returns a pointer into static storage or null; it is read at once.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if !pw.is_null() && !(*pw).pw_shell.is_null() {
            let shell = std::ffi::CStr::from_ptr((*pw).pw_shell);
            if let Ok(shell) = shell.to_str() {
                if !shell.is_empty() {
                    return PathBuf::from(shell);
                }
            }
        }
    }
    std::env::var_os("SHELL")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/bin/sh"))
}

/// The known places the version managers and package managers put `node` (ADR 0008 4.5), then
/// the system's.
pub fn known_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![
        home.join(".local/share/mise/shims"),
        home.join(".local/bin"),
        home.join(".volta/bin"),
        home.join(".asdf/shims"),
    ];
    // nvm: every installed version, the newest by version number first (`v9` is older than
    // `v22`); a directory not named like a version goes last.
    if let Ok(entries) = std::fs::read_dir(home.join(".nvm/versions/node")) {
        let mut versions: Vec<(Option<Vec<u64>>, PathBuf)> = entries
            .filter_map(|e| e.ok())
            .map(|e| (nvm_version(&e.file_name()), e.path().join("bin")))
            .collect();
        versions.sort_by(|a, b| b.cmp(a));
        dirs.extend(versions.into_iter().map(|(_, dir)| dir));
    }
    dirs.push(PathBuf::from("/opt/homebrew/bin"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    dirs
}

/// `v22.10.0` → `[22, 10, 0]`; `None` for a name that is not a version.
fn nvm_version(name: &std::ffi::OsStr) -> Option<Vec<u64>> {
    let name = name.to_str()?.strip_prefix('v')?;
    name.split('.').map(|part| part.parse().ok()).collect()
}

fn known_path(home: &Path) -> String {
    let mut parts: Vec<String> = known_dirs(home)
        .into_iter()
        .filter(|d| d.is_dir())
        .map(|d| d.to_string_lossy().into_owned())
        .collect();
    parts.push(BASE_PATH.to_string());
    parts.join(":")
}

/// `$PATH` from `shell` with `flags`, or `None` when it fails, prints no marks or misses `timeout`.
fn ask_shell(shell: &Path, flags: &[&str], home: &Path, timeout: Duration) -> Option<String> {
    if timeout.is_zero() {
        return None;
    }
    let script = format!("printf '{MARK}%s{MARK}' \"$PATH\"");
    let mut command = Command::new(shell);
    command
        .args(flags)
        .arg("-c")
        .arg(script)
        .current_dir(home)
        .env_clear()
        .envs(base_env(BASE_PATH));
    let output = run_bounded(command, timeout).ok()?;
    between_markers(&output.stdout)
}

/// The PATH for the person's tools and where it came from: the login shell's (interactive
/// first), else the known places. The whole probe stays within `timeout`.
pub fn login_path_with(shell: &Path, home: &Path, timeout: Duration) -> (String, PathSource) {
    let start = Instant::now();
    let interactive = timeout.mul_f64(INTERACTIVE_SHARE);
    if let Some(path) = ask_shell(shell, &["-l", "-i"], home, interactive) {
        return (path, PathSource::LoginInteractive);
    }
    let left = timeout.saturating_sub(start.elapsed());
    if let Some(path) = ask_shell(shell, &["-l"], home, left) {
        return (path, PathSource::Login);
    }
    (known_path(home), PathSource::KnownDirs)
}

pub fn login_path(home: &Path, timeout: Duration) -> (String, PathSource) {
    login_path_with(&user_shell(), home, timeout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn path_probe_reads_between_markers_and_ignores_noise() {
        assert_eq!(
            between_markers(&format!(
                "Welcome!\nlast login\n{MARK}/opt/homebrew/bin:/usr/bin{MARK}\nbye"
            ))
            .as_deref(),
            Some("/opt/homebrew/bin:/usr/bin")
        );
        assert_eq!(
            between_markers(&format!("{MARK}/a:/b{MARK}{MARK}/c{MARK}")).as_deref(),
            Some("/a:/b")
        );
        assert_eq!(between_markers("/usr/bin:/bin"), None);
        assert_eq!(between_markers(&format!("{MARK}/usr/bin")), None);
        assert_eq!(between_markers(&format!("{MARK}{MARK}")), None);
        assert_eq!(between_markers(""), None);
    }

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dodok-desktop-path-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_shell(dir: &Path, body: &str) -> PathBuf {
        let shell = dir.join("fake-shell");
        std::fs::write(&shell, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
        shell
    }

    #[test]
    fn path_probe_uses_the_interactive_login_shell_first() {
        let dir = scratch("interactive");
        let shell = fake_shell(
            &dir,
            &format!("echo 'rc noise'; echo oops >&2; printf '{MARK}%s{MARK}' \"/mise/bin:$1\""),
        );
        let (path, source) = login_path_with(&shell, &dir, Duration::from_secs(5));
        assert_eq!(source, PathSource::LoginInteractive);
        assert_eq!(path, "/mise/bin:-l");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn path_probe_falls_back_to_the_login_shell_when_interactive_hangs() {
        let dir = scratch("login");
        // The interactive shell waits forever (an rc file reading input); the plain one answers.
        let shell = fake_shell(
            &dir,
            &format!(
                "for a in \"$@\"; do [ \"$a\" = -i ] && exec sleep 10; done\nprintf '{MARK}/brew/bin{MARK}'"
            ),
        );
        let start = Instant::now();
        let (path, source) = login_path_with(&shell, &dir, Duration::from_secs(5));
        assert!(
            start.elapsed() < Duration::from_millis(5500),
            "{:?}",
            start.elapsed()
        );
        assert_eq!(source, PathSource::Login);
        assert_eq!(path, "/brew/bin");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn path_probe_times_out_and_falls_back() {
        let dir = scratch("timeout");
        let shell = fake_shell(&dir, "sleep 10");
        let start = Instant::now();
        let (path, source) = login_path_with(&shell, &dir, Duration::from_secs(5));
        let took = start.elapsed();
        assert!(took < Duration::from_millis(5500), "{took:?}");
        assert!(matches!(source, PathSource::Login | PathSource::KnownDirs));
        assert_eq!(source, PathSource::KnownDirs);
        assert!(path.ends_with(BASE_PATH), "{path}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn known_dirs_list_the_version_managers_and_newest_nvm_first() {
        let dir = scratch("known");
        for v in [
            "v9.11.2", "v22.10.0", "v20.1.0", "v22.3.0", "v24.0.0", "system",
        ] {
            std::fs::create_dir_all(dir.join(".nvm/versions/node").join(v).join("bin")).unwrap();
        }
        let dirs = known_dirs(&dir);
        assert_eq!(dirs[0], dir.join(".local/share/mise/shims"));
        let nvm: Vec<_> = dirs
            .iter()
            .filter(|d| d.starts_with(dir.join(".nvm")))
            .collect();
        assert_eq!(
            nvm,
            [
                // By version number, not by name: v9 is the oldest, v22.10 newer than v22.3.
                &dir.join(".nvm/versions/node/v24.0.0/bin"),
                &dir.join(".nvm/versions/node/v22.10.0/bin"),
                &dir.join(".nvm/versions/node/v22.3.0/bin"),
                &dir.join(".nvm/versions/node/v20.1.0/bin"),
                &dir.join(".nvm/versions/node/v9.11.2/bin"),
                // A name that is not a version goes last.
                &dir.join(".nvm/versions/node/system/bin"),
            ]
        );
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
