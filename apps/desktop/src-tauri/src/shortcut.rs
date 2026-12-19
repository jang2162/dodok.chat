//! The app's own settings (`settings.json` in the app config directory, beside `server.json`):
//! the global shortcut that brings the window forward from any app, and starting at login hidden
//! in the tray (spec 6.5), and whether the app looks for updates by itself. The bundled screen changes them (`?settings=1`, the tray's 「앱 설정…」).

use std::path::PathBuf;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Shortcut, ShortcutState};

use crate::window;

/// The argument the login item starts the app with: no window, just the tray.
pub const HIDDEN_ARG: &str = "--hidden";

/// The shortcut until the person picks another: ⌘⇧D on macOS, Ctrl+Shift+D elsewhere.
pub const DEFAULT_SHORTCUT: &str = if cfg!(target_os = "macos") {
    "Cmd+Shift+D"
} else {
    "Ctrl+Shift+D"
};

const FILE: &str = "settings.json";

fn on() -> bool {
    true
}

fn default_shortcut() -> Option<String> {
    Some(DEFAULT_SHORTCUT.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// `None` (saved as `null`): no global shortcut.
    #[serde(default = "default_shortcut")]
    pub shortcut: Option<String>,
    /// `None`: never decided — the first run of a release build turns it on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autostart: Option<bool>,
    /// The quiet check after launch (src/tray.rs `start_update_check`). The tray's
    /// 「업데이트 확인…」 works either way.
    #[serde(default = "on")]
    pub update_check: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            shortcut: default_shortcut(),
            autostart: None,
            update_check: true,
        }
    }
}

/// What the bundled screen shows and saves.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub shortcut: Option<String>,
    pub default_shortcut: String,
    pub autostart: bool,
    pub update_check: bool,
}

/// The settings in `text` (the file's contents); defaults for a missing or broken file.
pub fn parse(text: Option<&str>) -> Settings {
    text.and_then(|t| serde_json::from_str(t).ok())
        .unwrap_or_default()
}

/// The keys as the global shortcut plugin reads them, or why they cannot be one: there must be a
/// modifier (a bare key would be taken from every app), and media keys are not taken (they need
/// the input monitoring permission on macOS).
pub fn parse_shortcut(keys: &str) -> Result<Shortcut, String> {
    let unreadable = || format!("단축키를 읽을 수 없어요 — 예: {DEFAULT_SHORTCUT}");
    let shortcut = Shortcut::from_str(keys).map_err(|_| unreadable())?;
    let media = matches!(
        shortcut.key,
        Code::MediaPlayPause
            | Code::MediaTrackNext
            | Code::MediaTrackPrevious
            | Code::MediaStop
            | Code::MediaFastForward
            | Code::MediaRewind
    );
    if shortcut.mods.is_empty() || media {
        return Err(unreadable());
    }
    Ok(shortcut)
}

/// Whether this start turns autostart on: the first run of a release build. A debug build (a
/// developer's or an agent's smoke check) never registers itself as a login item on its own.
pub fn first_run_turns_autostart_on(settings: &Settings, release: bool) -> bool {
    release && settings.autostart.is_none()
}

/// Whether the app was started by the login item.
pub fn started_hidden(args: impl IntoIterator<Item = String>) -> bool {
    args.into_iter().any(|arg| arg == HIDDEN_ARG)
}

fn path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join(FILE))
}

pub fn load<R: Runtime>(app: &AppHandle<R>) -> Settings {
    let text = path(app).and_then(|p| std::fs::read_to_string(p).ok());
    parse(text.as_deref())
}

pub fn save<R: Runtime>(app: &AppHandle<R>, settings: &Settings) -> std::io::Result<()> {
    let path = path(app).ok_or_else(|| std::io::Error::other("no app config directory"))?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let text = serde_json::to_string_pretty(settings).map_err(std::io::Error::other)?;
    std::fs::write(path, text)
}

/// The global shortcut plugin, calling `show_main` on a press (the person asked for the window).
pub fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                window::show_main(app);
            }
        })
        .build()
}

/// The login item plugin: it starts the app with `--hidden`. On macOS it registers a Launch Agent,
/// the builder's default — `macos_launcher` exists only on macOS builds, so it is not called.
pub fn autostart_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri_plugin_autostart::Builder::new()
        .args([HIDDEN_ARG])
        .build()
}

/// Registers `keys` as the only global shortcut (none for `None`).
fn register<R: Runtime>(app: &AppHandle<R>, keys: Option<&str>) -> Result<(), String> {
    let shortcuts = app.global_shortcut();
    let _ = shortcuts.unregister_all();
    let Some(keys) = keys else {
        return Ok(());
    };
    let shortcut = parse_shortcut(keys)?;
    shortcuts
        .register(shortcut)
        .map_err(|_| "이 단축키는 다른 앱이 쓰고 있어요 — 다른 키를 골라 주세요".to_string())
}

fn autostart_enabled<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

fn set_autostart<R: Runtime>(app: &AppHandle<R>, on: bool) -> Result<(), String> {
    let launcher = app.autolaunch();
    let result = if on {
        launcher.enable()
    } else {
        launcher.disable()
    };
    result.map_err(|e| format!("자동 실행을 바꾸지 못했어요 — {e}"))
}

/// At start: the saved shortcut, and on the first release run the login item.
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let mut settings = load(app);
    if first_run_turns_autostart_on(&settings, !cfg!(debug_assertions)) {
        match set_autostart(app, true) {
            Ok(()) => {
                settings.autostart = Some(true);
                let _ = save(app, &settings);
            }
            Err(err) => eprintln!("dodok: {err}"),
        }
    }
    if let Err(err) = register(app, settings.shortcut.as_deref()) {
        eprintln!("dodok: global shortcut {:?}: {err}", settings.shortcut);
    }
}

/// The settings as the bundled screen shows them. Autostart is read from the system: the person
/// may have removed the login item there.
pub fn view<R: Runtime>(app: &AppHandle<R>) -> SettingsView {
    let settings = load(app);
    SettingsView {
        shortcut: settings.shortcut,
        default_shortcut: DEFAULT_SHORTCUT.to_string(),
        autostart: autostart_enabled(app),
        update_check: settings.update_check,
    }
}

/// Saves what the bundled screen sent. The shortcut is checked and registered first, so a key
/// another app holds is refused and the old one stays.
pub fn update<R: Runtime>(
    app: &AppHandle<R>,
    shortcut: Option<String>,
    autostart: bool,
    update_check: bool,
) -> Result<SettingsView, String> {
    let shortcut = shortcut
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut settings = load(app);
    if let Some(keys) = &shortcut {
        parse_shortcut(keys)?;
    }
    if let Err(err) = register(app, shortcut.as_deref()) {
        let _ = register(app, settings.shortcut.as_deref());
        return Err(err);
    }
    if autostart != autostart_enabled(app) {
        set_autostart(app, autostart)?;
    }
    settings.shortcut = shortcut;
    settings.autostart = Some(autostart);
    settings.update_check = update_check;
    save(app, &settings).map_err(|e| format!("설정을 저장하지 못했어요 — {e}"))?;
    Ok(view(app))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri_plugin_global_shortcut::Modifiers;

    #[test]
    fn a_missing_or_broken_file_gives_the_defaults() {
        assert_eq!(parse(None), Settings::default());
        assert_eq!(parse(Some("{not json")), Settings::default());
        assert_eq!(parse(Some("[]")), Settings::default());
        assert_eq!(
            parse(Some("{}")).shortcut.as_deref(),
            Some(DEFAULT_SHORTCUT)
        );
        assert_eq!(parse(Some("{}")).autostart, None);
    }

    #[test]
    fn a_saved_null_shortcut_stays_off() {
        let off = parse(Some(r#"{"shortcut":null,"autostart":false}"#));
        assert_eq!(off.shortcut, None);
        assert_eq!(off.autostart, Some(false));
        let custom = parse(Some(r#"{"shortcut":"Alt+Space","autostart":true}"#));
        assert_eq!(custom.shortcut.as_deref(), Some("Alt+Space"));
        let round = serde_json::to_string(&off).unwrap();
        assert_eq!(parse(Some(&round)), off);
    }

    #[test]
    fn update_check_is_on_until_turned_off() {
        assert!(Settings::default().update_check);
        // A file from before this setting.
        assert!(parse(Some(r#"{"shortcut":null,"autostart":false}"#)).update_check);
        let off = parse(Some(r#"{"updateCheck":false}"#));
        assert!(!off.update_check);
        assert!(!parse(Some(&serde_json::to_string(&off).unwrap())).update_check);
    }

    #[test]
    fn default_shortcut_is_cmd_or_ctrl_shift_d() {
        let shortcut = parse_shortcut(DEFAULT_SHORTCUT).unwrap();
        assert_eq!(shortcut.key, Code::KeyD);
        let primary = if cfg!(target_os = "macos") {
            Modifiers::SUPER
        } else {
            Modifiers::CONTROL
        };
        assert_eq!(shortcut.mods, primary | Modifiers::SHIFT);
    }

    #[test]
    fn a_shortcut_needs_a_modifier_and_no_media_key() {
        assert!(parse_shortcut("CmdOrCtrl+Alt+K").is_ok());
        assert!(parse_shortcut("Alt+Space").is_ok());
        for bad in [
            "D",
            "Shift",
            "",
            "Cmd+",
            "Cmd+Shift+Nope",
            "Ctrl+MediaPlayPause",
        ] {
            assert!(parse_shortcut(bad).is_err(), "{bad}");
        }
        assert!(parse_shortcut("D").unwrap_err().contains("예:"));
    }

    #[test]
    fn autostart_turns_on_only_on_a_first_release_run() {
        let fresh = Settings::default();
        assert!(first_run_turns_autostart_on(&fresh, true));
        assert!(!first_run_turns_autostart_on(&fresh, false));
        let decided_off = Settings {
            autostart: Some(false),
            ..Settings::default()
        };
        assert!(!first_run_turns_autostart_on(&decided_off, true));
        let decided_on = Settings {
            autostart: Some(true),
            ..Settings::default()
        };
        assert!(!first_run_turns_autostart_on(&decided_on, true));
    }

    #[test]
    fn hidden_only_with_the_login_item_argument() {
        let args = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(started_hidden(args(&[
            "/Applications/dodok.app/x",
            "--hidden"
        ])));
        assert!(!started_hidden(args(&["/Applications/dodok.app/x"])));
        assert!(!started_hidden(args(&["/x", "--hiddenx"])));
    }
}
