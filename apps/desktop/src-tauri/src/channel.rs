//! The update channel (docs/guides/desktop-release.md 「시험 버전 내기」). `stable` asks the address in
//! `tauri.conf.json`, the fixed release `desktop-latest`. `preview` takes the highest version among
//! the repository's desktop releases, stable ones included, so a preview moves on to the stable
//! version by itself. The same repository releases the runner and the plugin too: only the tags
//! `desktop-v<version>` count.

use std::time::Duration;

use semver::Version;
use serde::{Deserialize, Deserializer, Serialize};
use tauri::Url;

/// What the person picked in the app settings.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    #[default]
    Stable,
    Preview,
}

/// `0.3.0-preview.1`, not `0.3.0`.
pub fn is_preview(version: &Version) -> bool {
    !version.pre.is_empty()
}

/// Anything but `"preview"` is stable: nobody gets a preview without picking it, and an unknown
/// value does not throw the other settings away.
impl<'de> Deserialize<'de> for Channel {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        Ok(match value.as_str() {
            Some("preview") => Channel::Preview,
            _ => Channel::Stable,
        })
    }
}

/// GitHub allows 60 calls an hour from one address without a login. The runner is released far
/// more often than the app, so the page is as long as GitHub gives. The local update check
/// (docs/guides/desktop-release.md 「로컬에서 업데이트 돌려 보기」) sets another address at build time.
pub const RELEASES_API: &str = match option_env!("DODOK_DESKTOP_RELEASES_API") {
    Some(url) => url,
    None => "https://api.github.com/repos/jang2162/dodok.chat/releases?per_page=100",
};

const TAG_PREFIX: &str = "desktop-v";
const MANIFEST: &str = "latest.json";
/// A hundred releases with their notes are well under this.
const LIST_LIMIT: u64 = 10 * 1024 * 1024;

#[derive(Debug, Deserialize)]
pub struct Release {
    pub tag_name: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub assets: Vec<Asset>,
}

#[derive(Debug, Deserialize)]
pub struct Asset {
    pub name: String,
    pub browser_download_url: String,
}

/// The update manifest of the highest desktop version. Drafts, other tags and releases without a
/// manifest (still uploading) do not count.
pub fn newest_manifest(releases: &[Release]) -> Option<(Version, &str)> {
    releases
        .iter()
        .filter(|release| !release.draft)
        .filter_map(|release| {
            let version = Version::parse(release.tag_name.strip_prefix(TAG_PREFIX)?).ok()?;
            let asset = release.assets.iter().find(|asset| asset.name == MANIFEST)?;
            Some((version, asset.browser_download_url.as_str()))
        })
        .max_by(|a, b| a.0.cmp(&b.0))
}

/// Why the preview channel has no answer.
#[derive(Debug, PartialEq, Eq)]
pub enum ListError {
    Unreachable(String),
    /// GitHub answered, but not with the list: its hourly limit, or an outage.
    Refused(String),
}

/// The preview manifest's address. `None`: no desktop release on the page, so the caller asks the
/// stable address instead. Blocking: call it off the main thread.
pub fn preview_manifest(api: &str, timeout: Duration) -> Result<Option<Url>, ListError> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .http_status_as_error(false)
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .into();
    let mut reply = agent
        .get(api)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "dodok-desktop")
        .call()
        .map_err(|e| ListError::Unreachable(e.to_string()))?;
    let status = reply.status();
    if !status.is_success() {
        return Err(ListError::Refused(format!("the release list: {status}")));
    }
    let body = reply
        .body_mut()
        .with_config()
        .limit(LIST_LIMIT)
        .read_to_string()
        .map_err(|e| ListError::Unreachable(e.to_string()))?;
    let releases: Vec<Release> = serde_json::from_str(&body)
        .map_err(|e| ListError::Refused(format!("the release list: {e}")))?;
    newest_manifest(&releases)
        .map(|(_, url)| {
            Url::parse(url).map_err(|e| ListError::Refused(format!("a manifest address: {e}")))
        })
        .transpose()
}

/// Something found on a channel. It is worth nothing once the person picked the other one.
#[derive(Debug)]
pub struct Found<T> {
    pub channel: Channel,
    pub item: T,
}

impl<T> Found<T> {
    pub fn on(self, channel: Channel) -> Option<T> {
        (self.channel == channel).then_some(self.item)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, draft: bool, assets: &[&str]) -> Release {
        Release {
            tag_name: tag.into(),
            draft,
            assets: assets
                .iter()
                .map(|name| Asset {
                    name: name.to_string(),
                    browser_download_url: format!("https://example.com/{tag}/{name}"),
                })
                .collect(),
        }
    }

    fn newest(releases: &[Release]) -> Option<String> {
        newest_manifest(releases).map(|(version, url)| {
            assert_eq!(
                url,
                format!("https://example.com/desktop-v{version}/latest.json")
            );
            version.to_string()
        })
    }

    #[test]
    fn only_preview_is_preview() {
        let read = |text: &str| serde_json::from_str::<Channel>(text).unwrap();
        assert_eq!(read(r#""preview""#), Channel::Preview);
        for other in [
            r#""stable""#,
            r#""beta""#,
            r#""Preview""#,
            "null",
            "1",
            "{}",
        ] {
            assert_eq!(read(other), Channel::Stable, "{other}");
        }
        assert_eq!(Channel::default(), Channel::Stable);
        assert_eq!(
            serde_json::to_string(&Channel::Preview).unwrap(),
            r#""preview""#
        );
    }

    #[test]
    fn versions_are_compared_as_versions() {
        let all = ["latest.json"];
        let list = [
            release("desktop-v0.2.0-preview.9", false, &all),
            release("desktop-v0.2.0-preview.10", false, &all),
            release("desktop-v0.1.0", false, &all),
        ];
        assert_eq!(newest(&list).as_deref(), Some("0.2.0-preview.10"));
    }

    #[test]
    fn a_higher_stable_version_wins() {
        let all = ["latest.json"];
        let list = [
            release("desktop-v0.2.0-preview.3", false, &all),
            release("desktop-v0.2.0", false, &all),
        ];
        assert_eq!(newest(&list).as_deref(), Some("0.2.0"));
    }

    #[test]
    fn other_products_drafts_and_unfinished_releases_do_not_count() {
        let all = ["latest.json"];
        let list = [
            release("runner-v9.0.0", false, &all),
            release("plugin-v9.0.0", false, &all),
            release("server-v9.0.0", false, &all),
            release("v9.0.0", false, &all),
            release("desktop-latest", false, &all),
            release("desktop-vnext", false, &all),
            release("desktop-v0.4.0", true, &all),
            release("desktop-v0.3.0", false, &["dodok_0.3.0_universal.dmg"]),
            release("desktop-v0.2.0-preview.1", false, &all),
        ];
        assert_eq!(newest(&list).as_deref(), Some("0.2.0-preview.1"));
        assert_eq!(newest(&list[..8]), None);
    }

    /// Answers one request with `status` and `body`.
    fn answer(status: &str, body: &str) -> String {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}/releases", listener.local_addr().unwrap());
        let reply = format!(
            "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
            while lines
                .next()
                .is_some_and(|line| !line.unwrap_or_default().is_empty())
            {}
            let _ = stream.write_all(reply.as_bytes());
        });
        address
    }

    fn ask(status: &str, body: &str) -> Result<Option<Url>, ListError> {
        preview_manifest(&answer(status, body), Duration::from_secs(5))
    }

    #[test]
    fn the_list_gives_the_manifest_address() {
        let body = r#"[
            {"tag_name":"runner-v1.0.0","draft":false,"assets":[]},
            {"tag_name":"desktop-v0.2.0-preview.1","draft":false,"prerelease":true,"assets":[
                {"name":"latest.json","browser_download_url":"https://example.com/p1/latest.json"}]}
        ]"#;
        assert_eq!(
            ask("200 OK", body),
            Ok(Some("https://example.com/p1/latest.json".parse().unwrap()))
        );
        assert_eq!(ask("200 OK", "[]"), Ok(None));
    }

    #[test]
    fn the_hourly_limit_and_a_broken_list_are_refusals() {
        for (status, body) in [("403 Forbidden", "{}"), ("200 OK", "<html>")] {
            assert!(matches!(ask(status, body), Err(ListError::Refused(_))));
        }
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", closed.local_addr().unwrap());
        drop(closed);
        assert!(matches!(
            preview_manifest(&address, Duration::from_secs(5)),
            Err(ListError::Unreachable(_))
        ));
    }

    #[test]
    fn what_was_found_on_the_other_channel_is_dropped() {
        let found = |channel| Found { channel, item: 1 };
        assert_eq!(found(Channel::Preview).on(Channel::Preview), Some(1));
        assert_eq!(found(Channel::Preview).on(Channel::Stable), None);
        assert_eq!(found(Channel::Stable).on(Channel::Preview), None);
    }
}
