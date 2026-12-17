//! The runner config at the path the page names (default `~/.dodok-runner/config.json` — spec
//! 5.3): whether a runner is already here and for which server (spec 6.4.3), and the token file
//! beside it.

use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

use crate::commands::types::{CommandError, ConfigLine, ConfigState, TokenStatus};

use super::config_line;

/// The default config, as the runner's `DEFAULT_CONFIG_PATH`.
pub const DEFAULT_CONFIG: &str = "~/.dodok-runner/config.json";

/// The file name every config the page names must have.
pub const CONFIG_FILE_NAME: &str = "config.json";

/// `~`, `~/…` and absolute paths, made absolute and normalized the way the runner's
/// `path.resolve` does (`.`, doubled and trailing `/`), so the service name the runner derives
/// from it is the same. The page names the path, and the connection writes the token beside it
/// and lets the runner replace it, so only a `config.json` under HOME is taken (the person may
/// still keep several runners — `--config` in a terminal works the same way). Relative paths and
/// `..` are refused.
pub fn resolve_config_path(arg: Option<&str>, home: &Path) -> Result<PathBuf, CommandError> {
    let refuse =
        || CommandError::invalid_input("설정 경로는 홈 아래의 …/config.json 이어야 합니다");
    let arg = arg.unwrap_or(DEFAULT_CONFIG);
    if arg.contains('\0') {
        return Err(refuse());
    }
    let raw = if let Some(rest) = arg.strip_prefix("~/") {
        home.join(rest)
    } else if Path::new(arg).is_absolute() {
        PathBuf::from(arg)
    } else {
        return Err(refuse());
    };
    let normal = normalize(&raw).ok_or_else(refuse)?;
    let home = normalize(home).ok_or_else(refuse)?;
    let under_home = normal.starts_with(&home) && normal != home;
    let named_config = normal.file_name().is_some_and(|n| n == CONFIG_FILE_NAME);
    if !under_home || !named_config {
        return Err(refuse());
    }
    Ok(normal)
}

/// An absolute path without `.`, doubled or trailing `/`; `None` with a `..` in it.
fn normalize(path: &Path) -> Option<PathBuf> {
    let mut normal = PathBuf::from("/");
    for part in path.components() {
        match part {
            Component::ParentDir => return None,
            Component::Normal(name) => normal.push(name),
            Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
        }
    }
    Some(normal)
}

/// Whether `text` (a token file's contents) is one runner token line — what the app or the
/// runner's own setup wrote there. Only such a file is replaced by a new token.
pub fn is_runner_token_file(text: &str) -> bool {
    let line = text.strip_suffix('\n').unwrap_or(text);
    let line = line.strip_suffix('\r').unwrap_or(line);
    !line.contains('\n') && super::connect::valid_token(line.trim())
}

/// The token file the runner reads for `config` (`tokenFileFor`): `token` beside it.
pub fn token_file_for(config: &Path) -> PathBuf {
    config
        .parent()
        .unwrap_or_else(|| Path::new("/"))
        .join("token")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigFile {
    server_url: Option<serde_json::Value>,
    token_file: Option<String>,
}

fn origin_of(url: &str) -> Option<String> {
    let url = url::Url::parse(url).ok()?;
    let origin = url.origin();
    origin.is_tuple().then(|| origin.ascii_serialization())
}

/// Which server the config at `path` is for, against the app's `saved_origin` (both compared as
/// origins: `https://h/` and `https://h` are the same). Never changes the file.
pub fn classify(path: &Path, saved_origin: &str) -> ConfigLine {
    let unreadable = |reason: String| ConfigLine {
        reason: Some(reason),
        ..config_line(path, ConfigState::Unreadable)
    };
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return config_line(path, ConfigState::Absent)
        }
        Err(e) => return unreadable(format!("설정 파일을 읽지 못했습니다 — {e}")),
    };
    let file: ConfigFile = match serde_json::from_str(&text) {
        Ok(file) => file,
        Err(_) => return unreadable("설정 파일이 JSON 객체가 아닙니다".to_string()),
    };
    let Some(server_url) = file.server_url.as_ref().and_then(|v| v.as_str()) else {
        return unreadable("설정 파일에 serverUrl 이 없습니다".to_string());
    };
    let Some(origin) = origin_of(server_url) else {
        return unreadable(format!("serverUrl 이 주소가 아닙니다 — {server_url}"));
    };
    let state = if origin_of(saved_origin).as_deref() == Some(origin.as_str()) {
        ConfigState::SameServer
    } else {
        ConfigState::OtherServer
    };
    ConfigLine {
        server_url: Some(server_url.to_string()),
        ..config_line(path, state)
    }
}

/// The token of the config at `path` (its `tokenFile`, `~` expanded), if it can be read.
pub fn read_token(path: &Path, home: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let file: ConfigFile = serde_json::from_str(&text).ok()?;
    let token_file = file.token_file?;
    let token_path = if token_file == "~" {
        return None;
    } else if let Some(rest) = token_file.strip_prefix("~/") {
        home.join(rest)
    } else if Path::new(&token_file).is_absolute() {
        PathBuf::from(token_file)
    } else {
        return None;
    };
    let token = std::fs::read_to_string(token_path).ok()?.trim().to_string();
    (!token.is_empty()).then_some(token)
}

/// Writes `token` to `path` as `0600`: a `0600` temporary file in the same directory renamed over
/// it, so a file that was `0644` before ends up `0600` (`mode()` only applies to new files — ADR
/// 0008 4.4). A missing directory is made `0700`.
pub fn write_token(path: &Path, token: &str) -> std::io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("no directory"))?;
    if !dir.is_dir() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    let name = path
        .file_name()
        .ok_or_else(|| std::io::Error::other("no file name"))?
        .to_string_lossy();
    let temp = dir.join(format!(".{name}.{}.tmp", std::process::id()));
    let written = (|| {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)?;
        // The umask cannot widen 0600, but a umask of 0o077 aside, be exact.
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        file.write_all(format!("{token}\n").as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&temp, path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    written
}

#[derive(Deserialize)]
struct TokenSelf {
    id: String,
    label: String,
}

/// The server's id and label for `token` (`GET /api/v1/setup/runner-tokens/self` — Task 2), or
/// why not: the server refused the token, or gave no answer.
pub fn lookup_token(origin: &str, token: &str) -> Result<(String, String), TokenStatus> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(8)))
        .max_redirects(0)
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .into();
    let mut reply = agent
        .get(format!("{origin}/api/v1/setup/runner-tokens/self"))
        .header("Accept", "application/json")
        .header("Authorization", format!("Bearer {token}"))
        .call()
        .map_err(|e| lookup_failure(&e))?;
    let body = reply
        .body_mut()
        .with_config()
        .limit(16 * 1024)
        .read_to_string()
        .map_err(|_| TokenStatus::Unknown)?;
    let found: TokenSelf = serde_json::from_str(&body).map_err(|_| TokenStatus::Unknown)?;
    Ok((found.id, found.label))
}

/// A refusal of the token itself (401 — revoked or not this server's) is `revoked`; anything
/// else (no connection, a timeout, 429, 5xx) is `unknown`: the token may still be good.
pub fn lookup_failure(error: &ureq::Error) -> TokenStatus {
    match error {
        ureq::Error::StatusCode(401) => TokenStatus::Revoked,
        _ => TokenStatus::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::types::ServiceState;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dodok-desktop-config-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn config_path_is_expanded_and_normalized_like_the_runner() {
        let home = Path::new("/Users/a");
        assert_eq!(
            resolve_config_path(None, home).unwrap(),
            PathBuf::from("/Users/a/.dodok-runner/config.json")
        );
        assert_eq!(
            resolve_config_path(Some("~/.dodok-runner-mac/config.json"), home).unwrap(),
            PathBuf::from("/Users/a/.dodok-runner-mac/config.json")
        );
        assert_eq!(
            resolve_config_path(Some("/Users/a//x/./y/config.json"), home).unwrap(),
            PathBuf::from("/Users/a/x/y/config.json")
        );
        // A trailing slash on HOME changes nothing.
        assert_eq!(
            resolve_config_path(Some("~/r/config.json"), Path::new("/Users/a/")).unwrap(),
            PathBuf::from("/Users/a/r/config.json")
        );
        for bad in [
            "",
            "config.json",
            "./c.json",
            "~",
            "~other/c.json",
            "/tmp/a\0b",
            "/",
        ] {
            assert!(resolve_config_path(Some(bad), home).is_err(), "{bad:?}");
        }
    }

    /// The page may name another config (as `--config` does) but only a `config.json` under HOME:
    /// not a dotfile, not a path outside HOME, not one that climbs out with `..`.
    #[test]
    fn config_path_must_be_config_json_under_home() {
        let home = Path::new("/Users/a");
        for good in [
            "~/.dodok-runner/config.json",
            "~/.dodok-runner-work/config.json",
            "~/somewhere/else/config.json",
            "/Users/a/.dodok-runner/config.json",
        ] {
            assert!(resolve_config_path(Some(good), home).is_ok(), "{good:?}");
        }
        for bad in [
            "~/.zshrc",
            "~/.ssh/authorized_keys",
            "~/.dodok-runner/config.json.bak",
            "~/.dodok-runner/Config.json",
            "/tmp/x/config.json",
            "/etc/config.json",
            "/Users/ab/config.json",
            "/Users/config.json",
            "~/.dodok-runner/../.ssh/config.json",
            "~/../b/config.json",
            "/Users/a/../b/config.json",
            "/Users/a/x/../config.json",
        ] {
            let refused = resolve_config_path(Some(bad), home).unwrap_err();
            assert_eq!(
                refused.code,
                crate::commands::types::ErrorCode::InvalidInput,
                "{bad:?}"
            );
        }
    }

    #[test]
    fn token_file_sits_beside_the_config() {
        assert_eq!(
            token_file_for(Path::new("/Users/a/.dodok-runner/config.json")),
            PathBuf::from("/Users/a/.dodok-runner/token")
        );
    }

    #[test]
    fn classify_config_same_other_absent_unreadable() {
        let dir = scratch("classify");
        let path = dir.join("config.json");
        let saved = "https://h";

        let absent = classify(&path, saved);
        assert_eq!(absent.state, ConfigState::Absent);
        assert_eq!(absent.path, path.to_string_lossy());
        assert_eq!(absent.service, ServiceState::NotRegistered);

        std::fs::write(&path, r#"{"serverUrl":"https://h/","tokenFile":"~/t"}"#).unwrap();
        let same = classify(&path, saved);
        assert_eq!(same.state, ConfigState::SameServer);
        assert_eq!(same.server_url.as_deref(), Some("https://h/"));

        std::fs::write(&path, r#"{"serverUrl":"https://H:443/c/1"}"#).unwrap();
        assert_eq!(classify(&path, saved).state, ConfigState::SameServer);

        std::fs::write(&path, r#"{"serverUrl":"https://other.example.com"}"#).unwrap();
        let other = classify(&path, saved);
        assert_eq!(other.state, ConfigState::OtherServer);
        assert_eq!(
            other.server_url.as_deref(),
            Some("https://other.example.com")
        );

        std::fs::write(&path, r#"{"serverUrl":"https://h:8443"}"#).unwrap();
        assert_eq!(classify(&path, saved).state, ConfigState::OtherServer);

        for broken in [
            "{not json",
            "[]",
            r#"{"tokenFile":"x"}"#,
            r#"{"serverUrl":3}"#,
            r#"{"serverUrl":"not a url"}"#,
        ] {
            std::fs::write(&path, broken).unwrap();
            let line = classify(&path, saved);
            assert_eq!(line.state, ConfigState::Unreadable, "{broken}");
            assert!(line.reason.is_some(), "{broken}");
        }

        // A directory where the file should be.
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert_eq!(classify(&path, saved).state, ConfigState::Unreadable);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn read_token_follows_token_file() {
        let dir = scratch("read");
        let path = dir.join("config.json");
        std::fs::write(dir.join("token"), "drn_abc\n").unwrap();
        std::fs::write(&path, r#"{"serverUrl":"https://h","tokenFile":"~/token"}"#).unwrap();
        assert_eq!(read_token(&path, &dir).as_deref(), Some("drn_abc"));
        std::fs::write(
            &path,
            format!(
                r#"{{"serverUrl":"https://h","tokenFile":"{}"}}"#,
                dir.join("token").display()
            ),
        )
        .unwrap();
        assert_eq!(read_token(&path, &dir).as_deref(), Some("drn_abc"));
        std::fs::write(&path, r#"{"serverUrl":"https://h"}"#).unwrap();
        assert_eq!(read_token(&path, &dir), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn write_token_replaces_loose_permissions() {
        let dir = scratch("token");
        let path = dir.join("token");
        std::fs::write(&path, "old").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_token(&path, "drn_new").unwrap();
        let meta = std::fs::metadata(&path).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "drn_new\n");
        // No temporary file is left beside it.
        let names: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, ["token"]);

        // A missing directory is made 0700.
        let nested = dir.join("new-runner").join("token");
        write_token(&nested, "drn_x").unwrap();
        let dir_mode = std::fs::metadata(nested.parent().unwrap())
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(dir_mode & 0o777, 0o700);
        assert_eq!(
            std::fs::metadata(&nested).unwrap().permissions().mode() & 0o777,
            0o600
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
