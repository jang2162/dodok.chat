//! The check lines: Node 22+, a writable npm global prefix, Claude Code (spec 6.4.1). Each runs a
//! fixed program by its absolute path with the allowlisted env.

use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::commands::types::{ClaudeLine, ClaudeStatus, NodeLine, NodeStatus, NpmLine, NpmStatus};

use super::{base_env, run_bounded};

/// The lowest Node major the runner supports (plan Global Constraints).
pub const NODE_MIN_MAJOR: u32 = 22;

/// How long `node`, `npm prefix -g` and `claude --version` may take each.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// The runner's npm package (installed under `<prefix>/lib/node_modules`).
pub const RUNNER_PACKAGE: &str = "@dodok/runner";

/// The first executable `name` in `path` (a PATH value).
pub fn which(name: &str, path: &str) -> Option<PathBuf> {
    path.split(':')
        .filter(|dir| !dir.is_empty())
        .map(|dir| Path::new(dir).join(name))
        .find(|candidate| is_executable(candidate))
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

/// Whether this process may write into `dir` (`access(W_OK)`, as the spike did).
pub fn writable(dir: &Path) -> bool {
    let Ok(c) = CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: a valid NUL-terminated path.
    unsafe { libc::access(c.as_ptr(), libc::W_OK) == 0 }
}

/// The status of a `node -v` answer (`v24.21.0`).
pub fn node_status(version: &str) -> NodeStatus {
    let major = version
        .trim()
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|m| m.parse::<u32>().ok());
    match major {
        Some(major) if major >= NODE_MIN_MAJOR => NodeStatus::Ok,
        _ => NodeStatus::TooOld,
    }
}

/// What the Node line found.
#[derive(Debug, Clone, Default)]
pub struct Node {
    /// The real executable (a mise shim resolved through `process.execPath`).
    pub path: Option<PathBuf>,
    pub version: Option<String>,
}

impl Node {
    pub fn line(&self) -> NodeLine {
        let status = match (&self.path, &self.version) {
            (Some(_), Some(version)) => node_status(version),
            _ => NodeStatus::Missing,
        };
        NodeLine {
            status,
            path: self.path.as_ref().map(|p| p.to_string_lossy().into_owned()),
            version: self.version.clone(),
        }
    }

    pub fn usable(&self) -> bool {
        self.line().status == NodeStatus::Ok
    }
}

fn run(program: &Path, args: &[&str], path: &str, home: &Path) -> Option<String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(home)
        .env_clear()
        .envs(base_env(path));
    let out = run_bounded(command, PROBE_TIMEOUT).ok()?;
    out.ok().then(|| out.stdout.trim().to_string())
}

/// Whether `a` and `b` are the same file once links are followed.
fn same_file(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// `node` on `path`. A shim (mise, asdf) is another program that picks a node by the directory it
/// runs in, so the service must get the installation it ran (`process.execPath` — ADR 0008 5.6).
/// A link to the same file (Homebrew's `/opt/homebrew/bin/node` into a versioned Cellar
/// directory the next `brew upgrade` removes) is kept as found.
pub fn node(path: &str, home: &Path) -> Node {
    let Some(found) = which("node", path) else {
        return Node::default();
    };
    let ran = run(&found, &["-p", "process.execPath"], path, home)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && is_executable(p));
    let real = match ran {
        Some(ran) if !same_file(&found, &ran) => ran,
        _ => found,
    };
    let version = run(&real, &["-v"], path, home);
    Node {
        path: Some(real),
        version,
    }
}

/// What the npm line found.
#[derive(Debug, Clone, Default)]
pub struct Npm {
    pub path: Option<PathBuf>,
    pub prefix: Option<PathBuf>,
    pub runner_version: Option<String>,
    pub writable: bool,
}

/// The status of the npm line: a global prefix this user can write, or a runner already there.
pub fn npm_status(npm_found: bool, prefix_writable: bool, runner_installed: bool) -> NpmStatus {
    if !npm_found {
        NpmStatus::Missing
    } else if prefix_writable || runner_installed {
        NpmStatus::Ok
    } else {
        NpmStatus::NeedsAdmin
    }
}

/// Whether `npm i -g` can write under `prefix`: its `lib/node_modules` and `bin` (or the prefix
/// itself where they do not exist yet).
pub fn prefix_writable(prefix: &Path) -> bool {
    // The nearest existing directory on the way to each place npm writes.
    let nearest = |dir: PathBuf| dir.ancestors().find(|d| d.is_dir()).map(Path::to_path_buf);
    [prefix.join("lib/node_modules"), prefix.join("bin")]
        .into_iter()
        .all(|dir| nearest(dir).is_some_and(|d| writable(&d)))
}

/// The installed runner's version (`<prefix>/lib/node_modules/@dodok/runner/package.json`).
pub fn runner_version(prefix: &Path) -> Option<String> {
    let text = std::fs::read_to_string(
        prefix
            .join("lib/node_modules")
            .join(RUNNER_PACKAGE)
            .join("package.json"),
    )
    .ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    json.get("version")?.as_str().map(str::to_string)
}

impl Npm {
    pub fn line(&self) -> NpmLine {
        NpmLine {
            status: npm_status(
                self.path.is_some(),
                self.writable,
                self.runner_version.is_some(),
            ),
            prefix: self
                .prefix
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            runner_version: self.runner_version.clone(),
        }
    }
}

/// The npm beside `node` (as the runner's `npmBesideNode`), else the one on `path`; its global
/// prefix and what is installed there.
pub fn npm(node: Option<&Path>, path: &str, home: &Path) -> Npm {
    let beside = node
        .and_then(|n| n.parent())
        .map(|dir| dir.join("npm"))
        .filter(|p| is_executable(p));
    let Some(npm) = beside.or_else(|| which("npm", path)) else {
        return Npm::default();
    };
    let prefix = run(&npm, &["prefix", "-g"], path, home)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    let runner_version = prefix.as_deref().and_then(runner_version);
    let writable = prefix.as_deref().is_some_and(prefix_writable);
    Npm {
        path: Some(npm),
        prefix,
        runner_version,
        writable,
    }
}

/// Whether Claude Code is logged in: the login directory exists — `CLAUDE_CONFIG_DIR` when set,
/// else `~/.claude` (the runner's `detectClaudeForSetup`).
pub fn claude_logged_in(config_dir: Option<&str>, home: &Path) -> bool {
    match config_dir.filter(|d| !d.is_empty()) {
        Some(dir) => Path::new(dir).exists(),
        None => home.join(".claude").exists(),
    }
}

/// `claude` on `path` and its version; without it the runner uses the SDK's bundled CLI.
pub fn claude(path: &str, home: &Path) -> ClaudeLine {
    let logged_in = claude_logged_in(std::env::var("CLAUDE_CONFIG_DIR").ok().as_deref(), home);
    match which("claude", path) {
        Some(found) => ClaudeLine {
            status: ClaudeStatus::Installed,
            version: run(&found, &["--version"], path, home),
            path: Some(found.to_string_lossy().into_owned()),
            logged_in,
        },
        None => ClaudeLine {
            status: ClaudeStatus::BundledOnly,
            path: None,
            version: None,
            logged_in,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn scratch(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("dodok-desktop-probe-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn node_version_below_22_is_too_old() {
        assert_eq!(node_status("v21.9.0"), NodeStatus::TooOld);
        assert_eq!(node_status("v22.0.0"), NodeStatus::Ok);
        assert_eq!(node_status("v24.21.0"), NodeStatus::Ok);
        assert_eq!(node_status("v26.15.0"), NodeStatus::Ok);
        assert_eq!(node_status("v8.17.0"), NodeStatus::TooOld);
        assert_eq!(node_status("22.1.0"), NodeStatus::Ok);
        assert_eq!(node_status("garbage"), NodeStatus::TooOld);
        assert_eq!(node_status(""), NodeStatus::TooOld);
    }

    #[test]
    fn npm_needs_admin_when_prefix_not_writable() {
        let dir = scratch("npm");
        let prefix = dir.join("prefix");
        std::fs::create_dir_all(prefix.join("lib/node_modules")).unwrap();
        std::fs::create_dir_all(prefix.join("bin")).unwrap();
        assert!(prefix_writable(&prefix));
        assert_eq!(npm_status(true, true, false), NpmStatus::Ok);

        std::fs::set_permissions(
            prefix.join("lib/node_modules"),
            std::fs::Permissions::from_mode(0o555),
        )
        .unwrap();
        assert!(!prefix_writable(&prefix));
        assert_eq!(npm_status(true, false, false), NpmStatus::NeedsAdmin);
        // A runner already installed there passes: nothing to install.
        assert_eq!(npm_status(true, false, true), NpmStatus::Ok);
        std::fs::set_permissions(
            prefix.join("lib/node_modules"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        std::fs::set_permissions(prefix.join("bin"), std::fs::Permissions::from_mode(0o555))
            .unwrap();
        assert!(!prefix_writable(&prefix));
        std::fs::set_permissions(prefix.join("bin"), std::fs::Permissions::from_mode(0o755))
            .unwrap();

        // A fresh prefix without lib/node_modules yet: the prefix itself counts.
        let fresh = dir.join("fresh");
        std::fs::create_dir_all(&fresh).unwrap();
        assert!(prefix_writable(&fresh));
        std::fs::set_permissions(&fresh, std::fs::Permissions::from_mode(0o555)).unwrap();
        assert!(!prefix_writable(&fresh));
        std::fs::set_permissions(&fresh, std::fs::Permissions::from_mode(0o755)).unwrap();

        assert_eq!(npm_status(false, false, false), NpmStatus::Missing);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn runner_version_reads_the_installed_package() {
        let dir = scratch("runner");
        assert_eq!(runner_version(&dir), None);
        let pkg = dir.join("lib/node_modules/@dodok/runner");
        std::fs::create_dir_all(&pkg).unwrap();
        std::fs::write(
            pkg.join("package.json"),
            r#"{"name":"@dodok/runner","version":"0.9.1"}"#,
        )
        .unwrap();
        assert_eq!(runner_version(&dir).as_deref(), Some("0.9.1"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn which_finds_the_first_executable() {
        let dir = scratch("which");
        let (a, b) = (dir.join("a"), dir.join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(a.join("node"), "not executable").unwrap();
        std::fs::write(b.join("node"), "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(b.join("node"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:{}", a.display(), b.display());
        assert_eq!(which("node", &path), Some(b.join("node")));
        assert_eq!(which("npm", &path), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Homebrew's `/opt/homebrew/bin/node` links into a versioned Cellar directory that the next
    /// `brew upgrade` removes: the stable link is kept. A version manager's shim is another file
    /// (it picks a node by the directory it runs in): the node it ran is used.
    #[test]
    fn node_keeps_a_stable_link_and_resolves_a_shim() {
        let dir = scratch("link");
        let cellar = dir.join("Cellar/node/26.15.0/bin");
        std::fs::create_dir_all(&cellar).unwrap();
        let real = cellar.join("node");
        std::fs::write(
            &real,
            format!(
                "#!/bin/sh\nif [ \"$1\" = -p ]; then echo {}; else echo v26.15.0; fi\n",
                real.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o755)).unwrap();
        let brew = dir.join("brew/bin");
        std::fs::create_dir_all(&brew).unwrap();
        std::os::unix::fs::symlink(&real, brew.join("node")).unwrap();
        let found = super::node(&format!("{}:/usr/bin:/bin", brew.display()), &dir);
        assert_eq!(found.path, Some(brew.join("node")));

        // A shim: its own script, answering with the node it would run.
        let shims = dir.join("shims");
        std::fs::create_dir_all(&shims).unwrap();
        std::fs::write(
            shims.join("node"),
            format!("#!/bin/sh\nexec {} \"$@\"\n", real.display()),
        )
        .unwrap();
        std::fs::set_permissions(shims.join("node"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        let found = super::node(&format!("{}:/usr/bin:/bin", shims.display()), &dir);
        assert_eq!(found.path, Some(real.clone()));
        assert_eq!(found.version.as_deref(), Some("v26.15.0"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn claude_login_is_the_config_dir_or_dot_claude() {
        let dir = scratch("claude");
        assert!(!claude_logged_in(None, &dir));
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        assert!(claude_logged_in(None, &dir));
        assert!(claude_logged_in(Some(""), &dir));
        assert!(!claude_logged_in(
            Some(dir.join("other").to_str().unwrap()),
            &dir
        ));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A fake node that prints a version: the check finds it on PATH, resolves it and reads `-v`.
    #[test]
    fn node_is_found_and_resolved_on_the_path() {
        let dir = scratch("node");
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let node = bin.join("node");
        std::fs::write(
            &node,
            format!(
                "#!/bin/sh\nif [ \"$1\" = -p ]; then echo {}; else echo v24.21.0; fi\n",
                node.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
        let found = super::node(&format!("{}:/usr/bin:/bin", bin.display()), &dir);
        assert_eq!(found.path.as_deref(), Some(node.as_path()));
        assert_eq!(found.version.as_deref(), Some("v24.21.0"));
        assert!(found.usable());
        assert_eq!(
            super::node("/nonexistent", &dir).line().status,
            NodeStatus::Missing
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
