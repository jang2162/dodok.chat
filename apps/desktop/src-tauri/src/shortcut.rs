//! The app's own settings (`settings.json` in the app config directory, beside `server.json`):
//! the global shortcut that brings the window forward from any app, and starting at login hidden
//! in the tray (spec 6.5), whether the app looks for updates by itself and on which channel. The bundled screen changes them (`?settings=1`, the tray's 「앱 설정…」).

use std::path::{Path, PathBuf};
use std::str::FromStr;

use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Shortcut, ShortcutState};

use crate::channel::{self, Channel};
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
    /// The checks and downloads the app does by itself (src/tray.rs `start_update_check`).
    /// The tray's 「업데이트 확인…」 works either way.
    #[serde(default = "on")]
    pub update_check: bool,
    /// `None`: the person never picked one (`Settings::channel`). Apps up to 0.3.0-preview.2 wrote
    /// `stable` here at their first start, so a saved `stable` may not be a choice; it stays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_channel: Option<Channel>,
}

impl Settings {
    /// The channel to look on. Who installed a preview by hand gets the next ones, until this app
    /// is a stable version.
    pub fn channel(&self, current: &Version) -> Channel {
        self.update_channel
            .unwrap_or(if channel::is_preview(current) {
                Channel::Preview
            } else {
                Channel::Stable
            })
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            shortcut: default_shortcut(),
            autostart: None,
            update_check: true,
            update_channel: None,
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
    let unreadable = || format!("단축키가 올바르지 않습니다. 예: {DEFAULT_SHORTCUT}");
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

/// What a start does with the login item.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoginItem {
    Leave,
    /// The first run: register it and note that this was decided.
    TurnOn,
    /// It starts another copy of the app (the disk image, the folder the app was moved from).
    Correct,
}

/// What this start does with the login item. A debug build (a developer's or an agent's smoke
/// check) never touches it. From a place the app will not stay in (`settled` is false) nothing is
/// registered or decided, so the first run from the real place still turns it on. `registered` is
/// the program the login item starts; `None` with a decided setting means the person removed it,
/// and it stays off.
pub fn login_item(
    settings: &Settings,
    release: bool,
    settled: bool,
    registered: Option<&Path>,
    current: &Path,
) -> LoginItem {
    if !release || !settled {
        return LoginItem::Leave;
    }
    match (settings.autostart, registered) {
        (None, _) => LoginItem::TurnOn,
        (Some(true), Some(program)) if program != current => LoginItem::Correct,
        _ => LoginItem::Leave,
    }
}

/// The program a Launch Agent file starts (the first of `ProgramArguments`).
pub fn launch_agent_program(plist: &str) -> Option<PathBuf> {
    let (_, rest) = plist.split_once("<key>ProgramArguments</key>")?;
    let (_, rest) = rest.split_once("<string>")?;
    let (program, _) = rest.split_once("</string>")?;
    // As auto-launch escapes it; `&amp;` last, so `&amp;lt;` stays `&lt;`.
    let program = program
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&");
    (!program.is_empty()).then(|| PathBuf::from(program))
}

/// The program the registered login item starts. Only macOS keeps a path that goes stale when the
/// app is moved by hand: the Windows installer and the AppImage updater keep theirs.
#[cfg(target_os = "macos")]
fn registered_program<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    // The file auto-launch writes: `<home>/Library/LaunchAgents/<app name>.plist`.
    let file = app
        .path()
        .home_dir()
        .ok()?
        .join("Library/LaunchAgents")
        .join(format!("{}.plist", app.package_info().name));
    launch_agent_program(&std::fs::read_to_string(file).ok()?)
}

#[cfg(not(target_os = "macos"))]
fn registered_program<R: Runtime>(_app: &AppHandle<R>) -> Option<PathBuf> {
    None
}

/// Whether the app runs where it will stay. Not from the disk image it came on, nor from the
/// read-only copy macOS runs a quarantined app from until it is moved (App Translocation): the
/// path is gone at the next login.
#[cfg(target_os = "macos")]
pub fn settled(program: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    if program
        .components()
        .any(|c| c.as_os_str() == "AppTranslocation")
    {
        return false;
    }
    let Ok(path) = std::ffi::CString::new(program.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: a valid NUL-terminated path and a buffer of the right type.
    unsafe {
        let mut fs: libc::statfs = std::mem::zeroed();
        libc::statfs(path.as_ptr(), &mut fs) == 0 && fs.f_flags & libc::MNT_RDONLY as u32 == 0
    }
}

#[cfg(not(target_os = "macos"))]
pub fn settled(_program: &Path) -> bool {
    true
}

/// This program, as the autostart plugin names it.
fn current_program() -> Option<PathBuf> {
    std::env::current_exe().ok()?.canonicalize().ok()
}

const NOT_SETTLED: &str =
    "앱을 「응용 프로그램」 폴더로 이동한 뒤에 켤 수 있습니다. 현재 위치는 다시 로그인하면 사라집니다";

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
        .map_err(|_| "이 단축키는 다른 앱에서 사용 중입니다. 다른 키를 선택하세요".to_string())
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
    result.map_err(|e| format!("자동 실행을 변경하지 못했습니다: {e}"))
}

/// At start: the saved shortcut, and in a release build the login item (`login_item`).
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let mut settings = load(app);
    if let Some(current) = current_program() {
        let registered = registered_program(app);
        let release = !cfg!(debug_assertions);
        let todo = login_item(
            &settings,
            release,
            settled(&current),
            registered.as_deref(),
            &current,
        );
        if todo != LoginItem::Leave {
            match set_autostart(app, true) {
                Ok(()) if todo == LoginItem::TurnOn => {
                    settings.autostart = Some(true);
                    let _ = save(app, &settings);
                }
                Ok(()) => {}
                Err(err) => eprintln!("dodok: {err}"),
            }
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
    }
}

/// The two settings of the window's update part. They are saved as soon as they are picked.
pub fn save_update_check<R: Runtime>(app: &AppHandle<R>, on: bool) -> Result<(), String> {
    let mut settings = load(app);
    settings.update_check = on;
    save(app, &settings).map_err(not_saved)
}

pub fn save_channel<R: Runtime>(app: &AppHandle<R>, picked: Channel) -> Result<(), String> {
    let mut settings = load(app);
    settings.update_channel = Some(picked);
    save(app, &settings).map_err(not_saved)
}

fn not_saved(err: std::io::Error) -> String {
    format!("설정을 저장하지 못했습니다: {err}")
}

/// Saves what the bundled screen sent. The shortcut is checked and registered first, so a key
/// another app holds is refused and the old one stays.
pub fn update<R: Runtime>(
    app: &AppHandle<R>,
    shortcut: Option<String>,
    autostart: bool,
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
        if autostart && !current_program().is_some_and(|p| settled(&p)) {
            let _ = register(app, settings.shortcut.as_deref());
            return Err(NOT_SETTLED.to_string());
        }
        set_autostart(app, autostart)?;
    }
    settings.shortcut = shortcut;
    settings.autostart = Some(autostart);
    save(app, &settings).map_err(not_saved)?;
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
    fn who_picked_no_channel_gets_that_of_the_version() {
        let on = |text: &str, version: &str| {
            parse(Some(text)).channel(&Version::parse(version).unwrap())
        };
        for never_picked in ["{}", r#"{"updateChannel":null}"#, r#"{"autostart":true}"#] {
            assert_eq!(on(never_picked, "0.3.0-preview.3"), Channel::Preview);
            // Moved on to the stable version.
            assert_eq!(on(never_picked, "0.3.0"), Channel::Stable);
        }
        // A saved one stays, also the `stable` older apps wrote by themselves.
        for version in ["0.3.0-preview.3", "0.3.0"] {
            assert_eq!(
                on(r#"{"updateChannel":"stable"}"#, version),
                Channel::Stable
            );
            assert_eq!(
                on(r#"{"updateChannel":"preview"}"#, version),
                Channel::Preview
            );
            assert_eq!(
                on(r#"{"updateChannel":"nightly"}"#, version),
                Channel::Stable
            );
        }
        let odd = parse(Some(r#"{"shortcut":null,"updateChannel":"nightly"}"#));
        assert_eq!(odd.shortcut, None);
    }

    /// The first start saves the file for autostart; that is no choice of a channel.
    #[test]
    fn a_channel_nobody_picked_is_not_written() {
        let saved = serde_json::to_string(&Settings::default()).unwrap();
        assert!(!saved.contains("updateChannel"), "{saved}");
        let picked = Settings {
            update_channel: Some(Channel::Stable),
            ..Settings::default()
        };
        let saved = serde_json::to_string(&picked).unwrap();
        assert!(saved.contains(r#""updateChannel":"stable""#), "{saved}");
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

    const HERE: &str = "/Applications/dodok.app/Contents/MacOS/dodok";
    const IMAGE: &str = "/Volumes/dodok/dodok.app/Contents/MacOS/dodok";

    fn decide(autostart: Option<bool>, settled: bool, registered: Option<&str>) -> LoginItem {
        let settings = Settings {
            autostart,
            ..Settings::default()
        };
        let registered = registered.map(Path::new);
        login_item(&settings, true, settled, registered, Path::new(HERE))
    }

    #[test]
    fn the_first_run_from_its_own_place_turns_autostart_on() {
        assert_eq!(decide(None, true, None), LoginItem::TurnOn);
        // From the disk image nothing is decided: the first run after the move does it.
        assert_eq!(decide(None, false, None), LoginItem::Leave);
        let settings = Settings::default();
        let debug = login_item(&settings, false, true, None, Path::new(HERE));
        assert_eq!(debug, LoginItem::Leave);
    }

    #[test]
    fn a_login_item_for_another_copy_is_corrected() {
        assert_eq!(decide(Some(true), true, Some(IMAGE)), LoginItem::Correct);
        assert_eq!(decide(Some(true), true, Some(HERE)), LoginItem::Leave);
        // Opened from a disk image again: the installed one stays registered.
        assert_eq!(decide(Some(true), false, Some(IMAGE)), LoginItem::Leave);
    }

    #[test]
    fn autostart_the_person_turned_off_stays_off() {
        assert_eq!(decide(Some(false), true, None), LoginItem::Leave);
        assert_eq!(decide(Some(false), true, Some(IMAGE)), LoginItem::Leave);
        // On in the settings, but the person removed the login item from the system.
        assert_eq!(decide(Some(true), true, None), LoginItem::Leave);
    }

    #[test]
    fn the_program_of_a_launch_agent_file() {
        // As auto-launch 0.6.1 writes it.
        let plist = |program: &str| {
            format!(
                "<plist version=\"1.0\">\n  <dict>\n  <key>AssociatedBundleIdentifiers</key>\n  \
                 <array><string>x.y</string></array>\n  <key>Label</key>\n  <string>dodok</string>\n  \
                 <key>ProgramArguments</key>\n  <array><string>{program}</string>\
                 <string>--hidden</string></array>\n  </dict>\n</plist>"
            )
        };
        assert_eq!(
            launch_agent_program(&plist(IMAGE)).as_deref(),
            Some(Path::new(IMAGE))
        );
        assert_eq!(
            launch_agent_program(&plist("/a &amp; b/&lt;c&gt;/&amp;lt;")).as_deref(),
            Some(Path::new("/a & b/<c>/&lt;"))
        );
        assert_eq!(launch_agent_program("not a plist"), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_disk_image_and_a_translocated_app_are_not_settled() {
        let here = std::env::current_exe().unwrap();
        assert!(settled(&here));
        // The sealed system volume is read-only, as a disk image is.
        assert!(!settled(Path::new("/bin/ls")));
        assert!(!settled(Path::new(
            "/private/var/folders/x/T/AppTranslocation/1-2/d/dodok.app/Contents/MacOS/dodok"
        )));
        assert!(!settled(Path::new("/no/such/app")));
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
