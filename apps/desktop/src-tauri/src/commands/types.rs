//! The app command contract (plan 「앱 명령 계약」). The TypeScript side is
//! apps/web/src/desktop/commands.ts; both keep the same shape (camelCase on the wire).

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::channel::Channel;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DesktopOs {
    Macos,
    Windows,
    Linux,
}

impl DesktopOs {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Macos
        } else if cfg!(windows) {
            Self::Windows
        } else {
            Self::Linux
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineInfo {
    pub hostname: String,
    pub os: DesktopOs,
    pub app_version: String,
    pub runner_supported: bool,
    /// This app has the `open_document` command. The web hides the menu when the field is absent.
    pub open_document: bool,
    /// This app has the `open_app_settings` command. Without the field the web says where the
    /// settings are.
    pub open_settings: bool,
    /// This app has `open_sign_in` and `open_security`, and passes `dodok://sign-in` links on.
    /// Without the field the web hides the passkey button and asks for an update.
    pub open_sign_in: bool,
}

/// A newer version of the app. `ready`: downloaded and its signature checked, so `update_ask`
/// has something to ask about; otherwise the person installs it from the tray.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub version: String,
    pub ready: bool,
}

/// What the settings window shows about the app's update (src/update.rs). For the bundled screen
/// only (`local/main.js`); the server's page gets `UpdateState`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current: String,
    /// The newest version on the channel. `None`: not asked yet, or no answer.
    pub latest: Option<String>,
    /// The last check with an answer, in milliseconds since 1970.
    pub checked_at: Option<u64>,
    pub channel: Channel,
    pub by_itself: bool,
    pub downloads_ahead: bool,
    pub checking: bool,
    pub phase: UpdatePhase,
    /// The last check, download or install that failed.
    pub failure: Option<UpdateFailure>,
    /// This app is a preview, and its channel has only older stable versions.
    pub preview_on_stable: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum UpdatePhase {
    /// No answer yet.
    #[default]
    Unknown,
    /// Nothing newer on the channel.
    Latest,
    Found {
        version: String,
    },
    Downloading {
        version: String,
        received: u64,
        total: Option<u64>,
    },
    /// Downloaded and its signature checked.
    Ready {
        version: String,
    },
}

/// Sentences for the person: what did not work, and what to do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UpdateFailure {
    pub what: String,
    pub hint: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceState {
    Running,
    Stopped,
    NotRegistered,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathSource {
    LoginInteractive,
    Login,
    KnownDirs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeStatus {
    Ok,
    Missing,
    TooOld,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeLine {
    pub status: NodeStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NpmStatus {
    Ok,
    NeedsAdmin,
    Missing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NpmLine {
    pub status: NpmStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runner_version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClaudeStatus {
    Installed,
    BundledOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLine {
    pub status: ClaudeStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub logged_in: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigState {
    Absent,
    SameServer,
    OtherServer,
    Unreadable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigLine {
    /// The expanded absolute path.
    pub path: String,
    pub state: ConfigState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_label: Option<String>,
    /// For a config of this server only: whether the server knows its token.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_status: Option<TokenStatus>,
    pub service: ServiceState,
}

/// What the server said about the config's token (`GET /api/v1/setup/runner-tokens/self`):
/// `revoked` — it refused the token (revoked, or not one of its own) or there is no token file;
/// `unknown` — no answer (the server down, a rate limit), so the config may still be fine.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenStatus {
    Ok,
    Revoked,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerCheck {
    pub path_source: PathSource,
    pub node: NodeLine,
    pub npm: NpmLine,
    pub claude: ClaudeLine,
    pub config: ConfigLine,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectStepName {
    Install,
    Token,
    Setup,
    Service,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectStep {
    pub name: ConnectStepName,
    pub ok: bool,
    pub output: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectResult {
    pub config_path: String,
    pub steps: Vec<ConnectStep>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerCheckArgs {
    pub config_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerConnectArgs {
    pub token: String,
    pub config_path: Option<String>,
    pub version: Option<String>,
    #[serde(default)]
    pub replace: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceAction {
    Status,
    Install,
    Restart,
    Logs,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerServiceArgs {
    pub action: ServiceAction,
    pub config_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunnerServiceResult {
    pub state: ServiceState,
    pub output: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyArgs {
    pub title: String,
    pub body: String,
    pub url: String,
    pub tag: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    Unsupported,
    OriginMismatch,
    InvalidInput,
    Failed,
}

/// How every app command refuses: `{ code, message }` (the page's promise rejects with it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CommandError {
    pub code: ErrorCode,
    pub message: String,
}

impl CommandError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Unsupported, message)
    }

    pub fn origin_mismatch() -> Self {
        Self::new(ErrorCode::OriginMismatch, "origin mismatch")
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidInput, message)
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Failed, message)
    }
}

impl fmt::Display for CommandError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for CommandError {}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn contract_shapes_serialize_in_camel_case() {
        let check = RunnerCheck {
            path_source: PathSource::LoginInteractive,
            node: NodeLine {
                status: NodeStatus::TooOld,
                path: Some("/opt/homebrew/bin/node".into()),
                version: Some("v21.9.0".into()),
            },
            npm: NpmLine {
                status: NpmStatus::NeedsAdmin,
                prefix: Some("/usr/local".into()),
                runner_version: None,
            },
            claude: ClaudeLine {
                status: ClaudeStatus::BundledOnly,
                path: None,
                version: None,
                logged_in: false,
            },
            config: ConfigLine {
                path: "/Users/a/.dodok-runner/config.json".into(),
                state: ConfigState::SameServer,
                server_url: Some("https://dodok.example.com".into()),
                reason: None,
                token_id: Some("t1".into()),
                token_label: Some("mac".into()),
                token_status: Some(TokenStatus::Ok),
                service: ServiceState::NotRegistered,
            },
        };
        assert_eq!(
            serde_json::to_value(&check).unwrap(),
            json!({
                "pathSource": "login_interactive",
                "node": { "status": "too_old", "path": "/opt/homebrew/bin/node", "version": "v21.9.0" },
                "npm": { "status": "needs_admin", "prefix": "/usr/local" },
                "claude": { "status": "bundled_only", "loggedIn": false },
                "config": {
                    "path": "/Users/a/.dodok-runner/config.json",
                    "state": "same_server",
                    "serverUrl": "https://dodok.example.com",
                    "tokenId": "t1",
                    "tokenLabel": "mac",
                    "tokenStatus": "ok",
                    "service": "not_registered"
                }
            })
        );
        assert_eq!(
            serde_json::to_value(MachineInfo {
                hostname: "mac".into(),
                os: DesktopOs::Macos,
                app_version: "0.1.0".into(),
                runner_supported: true,
                open_document: true,
                open_settings: true,
                open_sign_in: true,
            })
            .unwrap(),
            json!({ "hostname": "mac", "os": "macos", "appVersion": "0.1.0", "runnerSupported": true, "openDocument": true, "openSettings": true, "openSignIn": true })
        );
        assert_eq!(
            serde_json::to_value(CommandError::origin_mismatch()).unwrap(),
            json!({ "code": "origin_mismatch", "message": "origin mismatch" })
        );
        let args: RunnerConnectArgs =
            serde_json::from_value(json!({ "token": "drn_x", "configPath": "/tmp/c.json" }))
                .unwrap();
        assert_eq!(args.config_path.as_deref(), Some("/tmp/c.json"));
        assert!(!args.replace);
        let args: RunnerServiceArgs =
            serde_json::from_value(json!({ "action": "install" })).unwrap();
        assert_eq!(args.action, ServiceAction::Install);
    }
}
