//! The server address: what a person may enter, how it is saved, and which pages count as the
//! server. Everything compares origins (`scheme://host[:port]`), never full URLs, because the
//! capability and the navigation lock are per origin (ADR 0008 5.1·5.4).

use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, Url};

/// Why an address was refused. The text is shown on the address screen as is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerUrlError {
    /// Not a URL, or not http(s), or no host.
    Invalid,
    /// `http://` to anything but this computer: cookies and the token would travel in clear.
    Insecure,
    /// `user:pass@` in the address. A link must carry the address only (spec 6.3).
    Credentials,
}

impl fmt::Display for ServerUrlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Invalid => "서버 주소가 올바르지 않습니다. 예: https://dodok.example.com",
            Self::Insecure => "https 주소만 사용할 수 있습니다(http는 localhost와 127.0.0.1만)",
            Self::Credentials => "주소에 아이디나 비밀번호를 넣을 수 없습니다",
        })
    }
}

impl std::error::Error for ServerUrlError {}

/// The origin of the address a person typed: `https://host[:port]`, host in lower case, the
/// default port dropped, path·query·fragment ignored. An address without a scheme is taken as
/// https. `http://` is accepted only for `localhost` and `127.0.0.1` (development).
pub fn normalize_server_origin(input: &str) -> Result<String, ServerUrlError> {
    let input = input.trim();
    if input.is_empty() {
        return Err(ServerUrlError::Invalid);
    }
    let with_scheme = if input.contains("://") {
        input.to_string()
    } else {
        format!("https://{input}")
    };
    let url = Url::parse(&with_scheme).map_err(|_| ServerUrlError::Invalid)?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ServerUrlError::Credentials);
    }
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or(ServerUrlError::Invalid)?;
    match url.scheme() {
        "https" => {}
        "http" if host == "localhost" || host == "127.0.0.1" => {}
        "http" => return Err(ServerUrlError::Insecure),
        _ => return Err(ServerUrlError::Invalid),
    }
    Ok(url.origin().ascii_serialization())
}

/// Whether `url` is on the saved server origin. `blob:` URLs count by the origin inside them;
/// opaque origins (`data:`, `about:`) never match.
pub fn same_origin(url: &Url, saved: &str) -> bool {
    let Ok(saved) = Url::parse(saved) else {
        return false;
    };
    let ours = saved.origin();
    ours.is_tuple() && url.origin() == ours
}

/// The server a `dodok://connect?server=<url>` link names, as an origin. Any other path, a
/// missing or repeated `server`, or an address `normalize_server_origin` refuses gives `None`:
/// the link is dropped.
pub fn deep_link_server(url: &str) -> Option<String> {
    let url = Url::parse(url).ok()?;
    if url.scheme() != "dodok" || url.host_str() != Some("connect") {
        return None;
    }
    if !(url.path().is_empty() || url.path() == "/") {
        return None;
    }
    let mut servers = url
        .query_pairs()
        .filter(|(k, _)| k == "server")
        .map(|(_, v)| v);
    let server = servers.next()?;
    if servers.next().is_some() {
        return None;
    }
    normalize_server_origin(&server).ok()
}

#[derive(Serialize, Deserialize)]
struct Saved {
    origin: String,
}

fn saved_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("server.json"))
}

/// The saved origin in `path`, if there is one and it is still a valid address.
pub fn read_saved(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let saved: Saved = serde_json::from_str(&text).ok()?;
    normalize_server_origin(&saved.origin).ok()
}

pub fn write_saved(path: &Path, origin: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let text = serde_json::to_string_pretty(&Saved {
        origin: origin.to_string(),
    })?;
    // Write beside and rename, so a crash never leaves half a file that reads as no address.
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)
}

/// The saved server origin (app config dir `server.json`).
pub fn load<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    read_saved(&saved_path(app)?)
}

pub fn save<R: Runtime>(app: &AppHandle<R>, origin: &str) -> std::io::Result<()> {
    let path = saved_path(app).ok_or_else(|| std::io::Error::other("no app config directory"))?;
    write_saved(&path, origin)
}

/// Why `check_server` refused an address. Shown on the address screen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckError {
    Unreachable,
    NotDodok,
}

impl fmt::Display for CheckError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Unreachable => "서버에 연결할 수 없습니다. 주소와 네트워크를 확인하세요",
            Self::NotDodok => "dodok 서버가 아닙니다",
        })
    }
}

/// Whether a reply to `GET /api/v1/auth/me` comes from a dodok server: 200 with a JSON object
/// (signed in already), or 401 with the server's error envelope (`{"code": …}`).
pub fn looks_like_dodok(status: u16, body: &str) -> bool {
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    match status {
        200 => true,
        401 => map.get("code").is_some_and(serde_json::Value::is_string),
        _ => false,
    }
}

/// Asks `origin` whether it is a dodok server before the address is saved (plan Task 4
/// 「서버 확인」). Blocking: call it off the main thread.
pub fn check_server(origin: &str) -> Result<(), CheckError> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(8)))
        .http_status_as_error(false)
        .max_redirects(0)
        // The system trust store, like the webview: a self-hosted server signed by a company
        // CA in the keychain must pass here too, or the address screen refuses a server the
        // window can open.
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .into();
    let mut reply = agent
        .get(format!("{origin}/api/v1/auth/me"))
        .header("Accept", "application/json")
        .call()
        .map_err(|_| CheckError::Unreachable)?;
    let status = reply.status().as_u16();
    let body = reply
        .body_mut()
        .with_config()
        .limit(64 * 1024)
        .read_to_string()
        .unwrap_or_default();
    if looks_like_dodok(status, &body) {
        Ok(())
    } else {
        Err(CheckError::NotDodok)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_server_origin_strips_path_slash_and_default_port() {
        assert_eq!(
            normalize_server_origin("https://Dodok.Example.com:443/c/x/"),
            Ok("https://dodok.example.com".to_string())
        );
        assert_eq!(
            normalize_server_origin("  https://dodok.example.com/  "),
            Ok("https://dodok.example.com".to_string())
        );
        assert_eq!(
            normalize_server_origin("https://dodok.example.com?x=1#y"),
            Ok("https://dodok.example.com".to_string())
        );
        assert_eq!(
            normalize_server_origin("dodok.example.com"),
            Ok("https://dodok.example.com".to_string())
        );
        assert_eq!(
            normalize_server_origin("http://localhost:80/"),
            Ok("http://localhost".to_string())
        );
    }

    #[test]
    fn normalize_server_origin_keeps_custom_port() {
        assert_eq!(
            normalize_server_origin("https://dodok.example.com:8443/x"),
            Ok("https://dodok.example.com:8443".to_string())
        );
        assert_eq!(
            normalize_server_origin("http://127.0.0.1:5417"),
            Ok("http://127.0.0.1:5417".to_string())
        );
    }

    #[test]
    fn normalize_server_origin_rejects_http_except_localhost() {
        assert_eq!(
            normalize_server_origin("http://localhost:3000"),
            Ok("http://localhost:3000".to_string())
        );
        assert_eq!(
            normalize_server_origin("http://10.0.0.2"),
            Err(ServerUrlError::Insecure)
        );
        assert_eq!(
            normalize_server_origin("http://dodok.example.com"),
            Err(ServerUrlError::Insecure)
        );
        // Lookalikes of localhost are other hosts.
        assert_eq!(
            normalize_server_origin("http://localhost.evil.com"),
            Err(ServerUrlError::Insecure)
        );
    }

    #[test]
    fn normalize_server_origin_rejects_non_url_and_credentials() {
        assert_eq!(normalize_server_origin(""), Err(ServerUrlError::Invalid));
        assert_eq!(normalize_server_origin("   "), Err(ServerUrlError::Invalid));
        assert_eq!(
            normalize_server_origin("https://"),
            Err(ServerUrlError::Invalid)
        );
        assert_eq!(
            normalize_server_origin("ftp://dodok.example.com"),
            Err(ServerUrlError::Invalid)
        );
        assert_eq!(
            normalize_server_origin("javascript:alert(1)"),
            Err(ServerUrlError::Invalid)
        );
        assert_eq!(
            normalize_server_origin("file:///etc/passwd"),
            Err(ServerUrlError::Invalid)
        );
        assert_eq!(
            normalize_server_origin("https://u:p@h"),
            Err(ServerUrlError::Credentials)
        );
        assert_eq!(
            normalize_server_origin("https://u@dodok.example.com"),
            Err(ServerUrlError::Credentials)
        );
    }

    #[test]
    fn same_origin_compares_scheme_host_port() {
        let saved = "https://dodok.example.com";
        let yes = |u: &str| same_origin(&Url::parse(u).unwrap(), saved);
        assert!(yes("https://dodok.example.com/c/1"));
        assert!(yes("https://DODOK.example.com:443/"));
        assert!(yes("blob:https://dodok.example.com/5b1e"));
        assert!(!yes("http://dodok.example.com/"));
        assert!(!yes("https://dodok.example.com:8443/"));
        assert!(!yes("https://evil.example.com/"));
        assert!(!yes("https://dodok.example.com.evil.com/"));
        assert!(!yes("blob:https://evil.example.com/5b1e"));
        assert!(!yes("data:text/html,hi"));
        assert!(!yes("about:blank"));
        // A saved value that is not an origin matches nothing, even an opaque URL.
        assert!(!same_origin(
            &Url::parse("data:text/html,x").unwrap(),
            "nope"
        ));
        assert!(same_origin(
            &Url::parse("http://localhost:5417/login").unwrap(),
            "http://localhost:5417"
        ));
    }

    #[test]
    fn deep_link_server_accepts_only_connect_with_server_param() {
        assert_eq!(
            deep_link_server("dodok://connect?server=https%3A%2F%2FDodok.Example.com%2Fc%2F1"),
            Some("https://dodok.example.com".to_string())
        );
        assert_eq!(
            deep_link_server("dodok://connect/?server=https://dodok.example.com"),
            Some("https://dodok.example.com".to_string())
        );
        assert_eq!(deep_link_server("dodok://connect"), None);
        assert_eq!(
            deep_link_server("dodok://other?server=https://dodok.example.com"),
            None
        );
        assert_eq!(
            deep_link_server("dodok://connect/extra?server=https://dodok.example.com"),
            None
        );
        assert_eq!(
            deep_link_server("https://connect?server=https://dodok.example.com"),
            None
        );
        assert_eq!(
            deep_link_server("dodok://connect?server=https%3A%2F%2Fu%3Ap%40dodok.example.com"),
            None
        );
        assert_eq!(
            deep_link_server("dodok://connect?server=http://10.0.0.2"),
            None
        );
        assert_eq!(
            deep_link_server(
                "dodok://connect?server=https://a.example.com&server=https://b.example.com"
            ),
            None
        );
        assert_eq!(deep_link_server("not a url"), None);
    }

    #[test]
    fn saved_origin_round_trips_and_ignores_bad_files() {
        let dir =
            std::env::temp_dir().join(format!("dodok-desktop-server-test-{}", std::process::id()));
        let path = dir.join("nested").join("server.json");
        assert_eq!(read_saved(&path), None);
        write_saved(&path, "https://dodok.example.com").unwrap();
        assert_eq!(
            read_saved(&path),
            Some("https://dodok.example.com".to_string())
        );
        std::fs::write(&path, "{\"origin\":\"http://10.0.0.2\"}").unwrap();
        assert_eq!(read_saved(&path), None);
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(read_saved(&path), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn looks_like_dodok_takes_200_json_or_401_envelope() {
        assert!(looks_like_dodok(200, r#"{"id":"u1","handle":"owner"}"#));
        assert!(looks_like_dodok(
            401,
            r#"{"code":"UNAUTHORIZED","message":"로그인이 필요합니다"}"#
        ));
        assert!(!looks_like_dodok(401, r#"{"error":"nope"}"#));
        assert!(!looks_like_dodok(401, "Unauthorized"));
        assert!(!looks_like_dodok(200, "<!doctype html><html></html>"));
        assert!(!looks_like_dodok(404, r#"{"code":"NOT_FOUND"}"#));
    }
}
