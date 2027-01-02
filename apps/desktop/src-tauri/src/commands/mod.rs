//! App commands and who may call them. The bundled screen (the main window before a server, the
//! settings window) calls the `LOCAL_COMMANDS`
//! (capabilities/local.json); the saved server origin calls the
//! contract commands (`REMOTE_COMMANDS`) through the capability `grant_remote` adds at run time.
//!
//! The runner commands (`runner_check`·`runner_connect`·`runner_service`) check the page's origin
//! again inside (`ensure_server_origin`) and refuse on Windows (`unsupported` — spec 6.4.5).

mod names;
pub mod types;

pub use names::{ALL_COMMANDS, LOCAL_COMMANDS, REMOTE_COMMANDS};

use std::time::Instant;

use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, Runtime, Webview, WebviewWindow};

use crate::channel::Channel;
use crate::shortcut::{self, SettingsView};
use crate::window::{self, ServerOrigin};
use crate::{notify as notifications, page_update, server, sign_in, tray, update};
use types::{
    CommandError, ConnectResult, DesktopOs, MachineInfo, NotifyArgs, RunnerCheck,
    RunnerServiceResult, ServiceAction, ServiceState, UpdateInfo, UpdateState,
};

/// The identifier of the run-time capability for the server origin.
pub const SERVER_CAPABILITY: &str = "server";

/// Permissions the server origin gets besides its app commands: listening for `desktop://…`
/// events. The badge and notifications are the app commands `set_badge` and `notify` only — the
/// plugins' own commands would skip their checks (the 99 cap, the click path, the length cut).
const REMOTE_EXTRA_PERMISSIONS: &[&str] = &["core:event:allow-listen", "core:event:allow-unlisten"];

/// The permission `build.rs` made for app command `name` (`set_badge` → `allow-set-badge`).
pub fn allow_permission(name: &str) -> String {
    format!("allow-{}", name.replace('_', "-"))
}

/// Gives `origin` (one exact origin, never a pattern — ADR 0008 5.1) the contract commands in
/// window `main`. Run-time permissions cannot be taken back, so this runs once per process:
/// at start for the saved origin, or at the first `set_server`.
pub fn grant_remote<R: Runtime>(app: &AppHandle<R>, origin: &str) -> tauri::Result<()> {
    let mut capability = CapabilityBuilder::new(SERVER_CAPABILITY)
        .remote(origin.to_string())
        .window(window::MAIN)
        .local(false);
    for name in REMOTE_COMMANDS {
        capability = capability.permission(allow_permission(name));
    }
    for permission in REMOTE_EXTRA_PERMISSIONS {
        capability = capability.permission(*permission);
    }
    app.add_capability(capability)
}

/// For the dangerous commands (Task 6): the top-level page must be on the saved origin. The ACL
/// already checked the request's `Origin`; this closes the gap before a restart and a wrong
/// setup (ADR 0008 5.3). iframes are the ACL's part — this sees the top-level URL only.
pub fn ensure_server_origin<R: Runtime>(webview: &Webview<R>) -> Result<String, CommandError> {
    let saved = webview
        .app_handle()
        .state::<ServerOrigin>()
        .get()
        .ok_or_else(CommandError::origin_mismatch)?;
    let url = webview.url().map_err(|_| CommandError::origin_mismatch())?;
    if server::same_origin(&url, &saved) {
        Ok(saved)
    } else {
        Err(CommandError::origin_mismatch())
    }
}

/// For the update commands: the server's page in the main window, nowhere else. The ACL gives them
/// to that window and origin alone; this is the second fence.
fn ensure_main_page<R: Runtime>(window: &WebviewWindow<R>) -> Result<(), CommandError> {
    if window.label() != window::MAIN {
        return Err(CommandError::origin_mismatch());
    }
    ensure_server_origin(window.as_ref()).map(|_| ())
}

/// For the bundled screen's commands: the ACL gives them to it alone; the page check is a second
/// fence.
fn ensure_local<R: Runtime>(webview: &Webview<R>) -> Result<(), CommandError> {
    let caller = webview.url().map_err(|_| CommandError::origin_mismatch())?;
    if window::is_local(&caller) {
        Ok(())
    } else {
        Err(CommandError::origin_mismatch())
    }
}

/// The address the address screen saves. `url` is what the person typed; it is checked to be a
/// dodok server before it is saved. A first address opens at once; a changed one restarts the
/// app, because the old origin's permissions cannot be taken back (ADR 0008 5.2). The saved
/// address again (「다시 시도」) just loads it.
#[tauri::command]
pub async fn set_server<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    url: String,
) -> Result<String, CommandError> {
    ensure_local(&webview)?;
    let origin = server::normalize_server_origin(&url)
        .map_err(|e| CommandError::invalid_input(e.to_string()))?;
    let current = app.state::<ServerOrigin>().get();
    if current.as_deref() == Some(origin.as_str()) {
        window::load_server(&app, &origin).map_err(|e| CommandError::failed(e.to_string()))?;
        leave_settings(&app, &webview);
        return Ok(origin);
    }
    let checked = origin.clone();
    tauri::async_runtime::spawn_blocking(move || server::check_server(&checked))
        .await
        .map_err(|e| CommandError::failed(e.to_string()))?
        .map_err(|e| CommandError::failed(e.to_string()))?;
    server::save(&app, &origin).map_err(|e| CommandError::failed(e.to_string()))?;
    if current.is_some() {
        window::restart_shown(&app);
        return Ok(origin);
    }
    grant_remote(&app, &origin).map_err(|e| CommandError::failed(e.to_string()))?;
    app.state::<ServerOrigin>().set(Some(origin.clone()));
    window::load_server(&app, &origin).map_err(|e| CommandError::failed(e.to_string()))?;
    leave_settings(&app, &webview);
    Ok(origin)
}

/// A server saved from the settings window (「서버 주소 바꾸기」) opens in the main window: the
/// settings window closes and the main one comes forward (the person's click).
fn leave_settings<R: Runtime>(app: &AppHandle<R>, webview: &Webview<R>) {
    if webview.label() == window::SETTINGS {
        let _ = webview.window().close();
        window::show_main(app);
    }
}

/// The saved server origin, for the address screen to fill in.
#[tauri::command]
pub fn get_server<R: Runtime>(app: AppHandle<R>) -> Option<String> {
    app.state::<ServerOrigin>().get()
}

/// The app settings for the bundled screen (the tray's 「앱 설정…」).
#[tauri::command]
pub fn get_settings<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
) -> Result<SettingsView, CommandError> {
    ensure_local(&webview)?;
    Ok(shortcut::view(&app))
}

/// Saves the global shortcut (`null`: none) and autostart. A shortcut that cannot be read or that
/// another app holds is refused with a sentence the screen shows.
#[tauri::command]
pub fn set_settings<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    shortcut: Option<String>,
    autostart: bool,
) -> Result<SettingsView, CommandError> {
    ensure_local(&webview)?;
    shortcut::update(&app, shortcut, autostart).map_err(CommandError::invalid_input)
}

/// What the settings window shows about the app's update.
#[tauri::command]
pub fn update_info<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
) -> Result<UpdateInfo, CommandError> {
    ensure_local(&webview)?;
    Ok(update::info(&app))
}

/// 「지금 확인」. How it goes comes as `update::INFO_EVENT`.
#[tauri::command]
pub fn update_check_now<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
) -> Result<(), CommandError> {
    ensure_local(&webview)?;
    update::check_now(&app, false);
    Ok(())
}

/// 「다운로드」: looks again first, so what it gets is the newest.
#[tauri::command]
pub fn update_download<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
) -> Result<(), CommandError> {
    ensure_local(&webview)?;
    update::check_now(&app, true);
    Ok(())
}

/// 「설치하고 다시 시작」.
#[tauri::command]
pub async fn update_install<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
) -> Result<(), CommandError> {
    ensure_local(&webview)?;
    update::install_now(&app);
    Ok(())
}

/// The release page of the version the window is about. The address is the app's, not the page's.
#[tauri::command]
pub fn update_notes<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
) -> Result<(), CommandError> {
    ensure_local(&webview)?;
    if let Some(url) = update::notes_url(&app) {
        window::open_external(&app, &url);
    }
    Ok(())
}

#[tauri::command]
pub fn set_update_check<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    on: bool,
) -> Result<UpdateInfo, CommandError> {
    ensure_local(&webview)?;
    shortcut::save_update_check(&app, on).map_err(CommandError::failed)?;
    Ok(update::info(&app))
}

/// Another channel drops what was found on the old one and checks again.
#[tauri::command]
pub fn set_update_channel<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    channel: Channel,
) -> Result<UpdateInfo, CommandError> {
    ensure_local(&webview)?;
    let current = app.package_info().version.clone();
    let before = shortcut::load(&app).channel(&current);
    shortcut::save_channel(&app, channel).map_err(CommandError::failed)?;
    if channel != before {
        update::channel_changed(&app);
    }
    Ok(update::info(&app))
}

/// Opens the settings window for the server's page, and nothing else: no check, no download, no
/// setting. Returns whether it opened (`page_update::open_settings`).
#[tauri::command]
pub fn open_app_settings<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
) -> Result<bool, CommandError> {
    ensure_main_page(&window)?;
    let in_front = page_update::in_front(&window);
    Ok(page_update::open_settings(&app, in_front, Instant::now()))
}

/// The unread count on the Dock badge: 0 clears it, more than 99 shows 99.
#[tauri::command]
pub fn set_badge<R: Runtime>(app: AppHandle<R>, count: i64) {
    tray::set_badge(&app, count);
}

/// A native notification. It never shows the window; a click on it does, and opens `url` when it
/// is a path on the server (`notify::safe_path`).
#[tauri::command]
pub fn notify<R: Runtime>(
    app: AppHandle<R>,
    title: String,
    body: String,
    url: String,
    tag: String,
) -> Result<(), CommandError> {
    notifications::show(
        &app,
        NotifyArgs {
            title,
            body,
            url,
            tag,
        },
    )
}

/// The tray's unread line and runner line (`runner`: `null` when the web could not tell).
#[tauri::command]
pub fn tray_update<R: Runtime>(app: AppHandle<R>, unread: i64, runner: Option<ServiceState>) {
    tray::update(&app, unread, runner);
}

/// The computer's name (the runner token label) and OS, and whether it can connect a runner.
#[tauri::command]
pub fn machine_info<R: Runtime>(app: AppHandle<R>) -> MachineInfo {
    #[cfg(unix)]
    let hostname = crate::runner::hostname();
    #[cfg(not(unix))]
    let hostname = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "this-computer".into());
    MachineInfo {
        hostname,
        os: DesktopOs::current(),
        app_version: app.package_info().version.to_string(),
        runner_supported: cfg!(unix),
        open_document: true,
        open_settings: true,
        open_sign_in: true,
    }
}

/// The address of a dodok document on `origin`. `id` must be a UUID in its usual form, so nothing
/// the page sends can lead out of `/d/`.
fn document_url(origin: &str, id: &str, version: Option<u32>) -> Option<tauri::Url> {
    let uuid = id.len() == 36
        && id.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        });
    if !uuid {
        return None;
    }
    let mut url = tauri::Url::parse(origin).ok()?;
    url.set_path(&format!("/d/{}", id.to_ascii_lowercase()));
    url.set_query(version.map(|v| format!("v={v}")).as_deref());
    Some(url)
}

/// Opens a document of the saved server in the system browser. The page gives an id and a
/// version, never an address.
#[tauri::command]
pub fn open_document<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    id: String,
    version: Option<u32>,
) -> Result<(), CommandError> {
    let origin = ensure_server_origin(&webview)?;
    let url = document_url(&origin, &id, version)
        .ok_or_else(|| CommandError::invalid_input("not a document id"))?;
    window::open_external(&app, &url);
    Ok(())
}

/// Opens the page that confirms a passkey sign-in in the system browser. The page gives the
/// request the server made, never an address.
#[tauri::command]
pub fn open_sign_in<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
    request: String,
) -> Result<(), CommandError> {
    let origin = ensure_server_origin(&webview)?;
    let url = sign_in::page_url(&origin, &request)
        .ok_or_else(|| CommandError::invalid_input("not a sign-in request"))?;
    window::open_external(&app, &url);
    Ok(())
}

/// Opens the security settings of the saved server in the system browser: a passkey can be added
/// only there. Takes nothing from the page.
#[tauri::command]
pub fn open_security<R: Runtime>(
    app: AppHandle<R>,
    webview: Webview<R>,
) -> Result<(), CommandError> {
    let origin = ensure_server_origin(&webview)?;
    let mut url = tauri::Url::parse(&origin).map_err(|_| CommandError::origin_mismatch())?;
    url.set_path("/settings/security");
    window::open_external(&app, &url);
    Ok(())
}

/// The newer version of the app the tray shows, if any. Reading only.
#[tauri::command]
pub fn update_state<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
) -> Result<Option<UpdateState>, CommandError> {
    ensure_main_page(&window)?;
    Ok(page_update::state(&app))
}

/// Opens the app's own question about installing what it has downloaded. It takes nothing from
/// the page and tells back only whether the question is open, not the answer: the person gives
/// that in the native dialog.
#[tauri::command]
pub fn update_ask<R: Runtime>(
    app: AppHandle<R>,
    window: WebviewWindow<R>,
) -> Result<bool, CommandError> {
    ensure_main_page(&window)?;
    let in_front = page_update::in_front(&window);
    Ok(page_update::ask(&app, in_front, Instant::now()))
}

/// Runs `work` off the main thread (the login shells, npm and the runner take seconds).
#[cfg(unix)]
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, CommandError> + Send + 'static,
) -> Result<T, CommandError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| CommandError::failed(e.to_string()))?
}

#[cfg(not(unix))]
fn windows_unsupported() -> CommandError {
    CommandError::unsupported("Windows에서 러너 연결은 지원 예정입니다")
}

/// The checks before connecting (spec 6.4.1): node, npm, Claude Code and the runner config at
/// `config_path` (default `~/.dodok-runner/config.json`).
#[tauri::command]
pub async fn runner_check<R: Runtime>(
    webview: Webview<R>,
    config_path: Option<String>,
) -> Result<RunnerCheck, CommandError> {
    let saved = ensure_server_origin(&webview)?;
    #[cfg(unix)]
    return blocking(move || crate::runner::check(&saved, config_path.as_deref())).await;
    #[cfg(not(unix))]
    {
        let _ = (saved, config_path);
        Err(windows_unsupported())
    }
}

/// Connects this computer as a runner of the saved server with `token` (spec 6.4.2). The steps'
/// outputs come back with tokens hidden; a failed step ends it. An existing config is refused
/// unless `replace`.
#[tauri::command]
pub async fn runner_connect<R: Runtime>(
    webview: Webview<R>,
    token: String,
    config_path: Option<String>,
    version: Option<String>,
    replace: Option<bool>,
) -> Result<ConnectResult, CommandError> {
    let saved = ensure_server_origin(&webview)?;
    let args = types::RunnerConnectArgs {
        token,
        config_path,
        version,
        replace: replace.unwrap_or(false),
    };
    #[cfg(unix)]
    return blocking(move || {
        crate::runner::connect::validate(&args)?;
        let home = crate::runner::home_dir()?;
        let config =
            crate::runner::config::resolve_config_path(args.config_path.as_deref(), &home)?;
        // Found anew: the connection installs and writes, so it works from what is there now.
        // What its run ended with (the runner it installed) is kept for the status polls.
        let mut tools = crate::runner::TOOLS.refresh(&home, crate::runner::find_tools);
        let result = crate::runner::connect::run(&mut tools, &saved, &config, &args);
        crate::runner::TOOLS.keep(tools);
        result
    })
    .await;
    #[cfg(not(unix))]
    {
        let _ = (saved, args);
        Err(windows_unsupported())
    }
}

/// The service of the runner config at `config_path`: its state, or `install` (an existing
/// config, no new token — 「이 서버인데 서비스가 없을 때」), `restart`, the last log lines.
#[tauri::command]
pub async fn runner_service<R: Runtime>(
    webview: Webview<R>,
    action: ServiceAction,
    config_path: Option<String>,
) -> Result<RunnerServiceResult, CommandError> {
    let saved = ensure_server_origin(&webview)?;
    let _ = saved;
    #[cfg(unix)]
    return blocking(move || crate::runner::service(action, config_path.as_deref())).await;
    #[cfg(not(unix))]
    {
        let _ = (action, config_path);
        Err(windows_unsupported())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    #[test]
    fn command_lists_agree() {
        let joined: Vec<&str> = LOCAL_COMMANDS
            .iter()
            .chain(REMOTE_COMMANDS)
            .copied()
            .collect();
        assert_eq!(joined, ALL_COMMANDS);
        assert_eq!(allow_permission("set_badge"), "allow-set-badge");
        assert_eq!(allow_permission("runner_check"), "allow-runner-check");
    }

    fn invoke(
        webview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
        cmd: &str,
        from: &str,
    ) -> Result<(), String> {
        get_ipc_response(
            webview,
            InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: from.parse().unwrap(),
                body: InvokeBody::default(),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
    }

    /// `set_server` refuses a caller whose page is not the bundled screen even when the request
    /// passes the ACL, before it parses or checks anything (no network in either case).
    #[test]
    fn set_server_only_from_the_bundled_screen() {
        let app = mock_builder()
            .manage(ServerOrigin::default())
            .invoke_handler(tauri::generate_handler![set_server])
            .build(crate::context())
            .unwrap();
        let main = WebviewWindowBuilder::new(&app, window::MAIN, WebviewUrl::default())
            .build()
            .unwrap();
        let call = |url: &str| {
            get_ipc_response(
                &main,
                InvokeRequest {
                    cmd: "set_server".into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: "tauri://localhost/index.html".parse().unwrap(),
                    body: InvokeBody::Json(serde_json::json!({ "url": url })),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|_| ())
            .map_err(|e| e["code"].as_str().unwrap_or_default().to_string())
        };

        main.navigate("https://dodok.example.com/c/1".parse().unwrap())
            .unwrap();
        assert_eq!(
            call("https://other.example.com"),
            Err("origin_mismatch".into())
        );

        main.navigate("tauri://localhost/index.html".parse().unwrap())
            .unwrap();
        // Past the guard: an address that is not a URL is the next refusal.
        assert_eq!(call(""), Err("invalid_input".into()));
    }

    /// The resident commands take the contract's arguments: `tray_update { unread, runner }` with
    /// `runner` a state or `null`, `set_badge { count }`.
    #[test]
    fn resident_commands_take_the_contract_arguments() {
        let app = mock_builder()
            .manage(ServerOrigin::default())
            .invoke_handler(tauri::generate_handler![tray_update, set_badge])
            .build(crate::context())
            .unwrap();
        let main = WebviewWindowBuilder::new(&app, window::MAIN, WebviewUrl::default())
            .build()
            .unwrap();
        let server = "https://dodok.example.com";
        grant_remote(app.handle(), server).unwrap();
        let call = |cmd: &str, body: serde_json::Value| {
            get_ipc_response(
                &main,
                InvokeRequest {
                    cmd: cmd.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: format!("{server}/c/1").parse().unwrap(),
                    body: InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        };
        assert_eq!(
            call(
                "tray_update",
                serde_json::json!({ "unread": 3, "runner": "not_registered" })
            ),
            Ok(())
        );
        assert_eq!(
            call(
                "tray_update",
                serde_json::json!({ "unread": 0, "runner": null })
            ),
            Ok(())
        );
        assert!(call(
            "tray_update",
            serde_json::json!({ "unread": 1, "runner": "up" })
        )
        .is_err());
        assert_eq!(
            call("set_badge", serde_json::json!({ "count": 120 })),
            Ok(())
        );
    }

    /// The runner commands pass the ACL from the server origin, then look at the page again: a
    /// main window that moved elsewhere is refused before anything runs. Bad input is refused
    /// before any program runs.
    #[test]
    fn runner_commands_check_the_page_origin_again() {
        let server = "https://dodok.example.com";
        let origin = ServerOrigin::default();
        origin.set(Some(server.to_string()));
        let app = mock_builder()
            .manage(origin)
            .invoke_handler(tauri::generate_handler![
                machine_info,
                runner_check,
                runner_connect,
                runner_service,
                open_document,
                open_sign_in,
                open_security
            ])
            .build(crate::context())
            .unwrap();
        let main = WebviewWindowBuilder::new(&app, window::MAIN, WebviewUrl::default())
            .build()
            .unwrap();
        grant_remote(app.handle(), server).unwrap();
        let call = |cmd: &str, body: serde_json::Value| {
            get_ipc_response(
                &main,
                InvokeRequest {
                    cmd: cmd.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: format!("{server}/c/1").parse().unwrap(),
                    body: InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|r| r.deserialize::<serde_json::Value>().unwrap())
            .map_err(|e| e["code"].as_str().unwrap_or_default().to_string())
        };

        main.navigate("https://evil.example.com/".parse().unwrap())
            .unwrap();
        let token = serde_json::json!({ "token": "drn_abc" });
        assert_eq!(
            call("runner_connect", token.clone()),
            Err("origin_mismatch".into())
        );
        assert_eq!(
            call("runner_check", serde_json::json!({})),
            Err("origin_mismatch".into())
        );
        assert_eq!(
            call("runner_service", serde_json::json!({ "action": "status" })),
            Err("origin_mismatch".into())
        );
        assert_eq!(
            call(
                "open_document",
                serde_json::json!({ "id": "01a2b8c1-8d24-738c-bbb7-92995bba63e9" })
            ),
            Err("origin_mismatch".into())
        );
        assert_eq!(
            call("open_sign_in", serde_json::json!({ "request": "abc.def" })),
            Err("origin_mismatch".into())
        );
        assert_eq!(
            call("open_security", serde_json::json!({})),
            Err("origin_mismatch".into())
        );

        main.navigate(format!("{server}/c/1").parse().unwrap())
            .unwrap();
        let expected = if cfg!(unix) {
            "invalid_input"
        } else {
            "unsupported"
        };
        assert_eq!(
            call(
                "runner_connect",
                serde_json::json!({ "token": "drn_abc", "version": "latest" })
            ),
            Err(expected.into())
        );
        assert_eq!(
            call(
                "runner_connect",
                serde_json::json!({ "token": "not-a-token" })
            ),
            Err(expected.into())
        );
        // Refused before anything opens.
        assert_eq!(
            call(
                "open_document",
                serde_json::json!({ "id": "https://evil.example.com/" })
            ),
            Err("invalid_input".into())
        );
        assert_eq!(
            call(
                "open_sign_in",
                serde_json::json!({ "request": "https://evil.example.com/" })
            ),
            Err("invalid_input".into())
        );
        let info = call("machine_info", serde_json::json!({})).unwrap();
        assert_eq!(info["openDocument"], serde_json::json!(true));
        assert_eq!(info["openSettings"], serde_json::json!(true));
        assert_eq!(info["openSignIn"], serde_json::json!(true));
        assert_eq!(info["runnerSupported"], serde_json::json!(cfg!(unix)));
        assert!(info["hostname"].as_str().is_some_and(|h| !h.is_empty()));
    }

    /// The update commands answer the server's page in the main window only, and take nothing
    /// from it.
    #[test]
    fn update_commands_answer_the_main_page_only() {
        let server = "https://dodok.example.com";
        let origin = ServerOrigin::default();
        origin.set(Some(server.to_string()));
        let app = mock_builder()
            .manage(origin)
            .manage(update::UpdateBusy::default())
            .manage(update::Downloaded::default())
            .manage(update::Shown::default())
            .manage(page_update::Shown::default())
            .manage(page_update::PutOff::default())
            .invoke_handler(tauri::generate_handler![update_state, update_ask])
            .build(crate::context())
            .unwrap();
        let open = |label: &str| {
            WebviewWindowBuilder::new(&app, label, WebviewUrl::default())
                .build()
                .unwrap()
        };
        let main = open(window::MAIN);
        grant_remote(app.handle(), server).unwrap();
        let found = UpdateState {
            version: "9.0.0".into(),
            ready: true,
        };
        page_update::announce(app.handle(), Some(found.clone()));
        let call = |cmd: &str, body: serde_json::Value| {
            get_ipc_response(
                &main,
                InvokeRequest {
                    cmd: cmd.into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: format!("{server}/c/1").parse().unwrap(),
                    body: InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|r| r.deserialize::<serde_json::Value>().unwrap())
            .map_err(|e| e["code"].as_str().unwrap_or_default().to_string())
        };
        let nothing = serde_json::json!({});
        for page in [
            "https://evil.example.com/",
            "https://dodok.example.com.evil.com/",
            "https://dodok.example.com:8443/",
            "http://dodok.example.com/",
        ] {
            main.navigate(page.parse().unwrap()).unwrap();
            for cmd in ["update_state", "update_ask"] {
                let refused = Err("origin_mismatch".into());
                assert_eq!(call(cmd, nothing.clone()), refused, "{cmd} {page}");
            }
        }
        main.navigate(format!("{server}/c/1").parse().unwrap())
            .unwrap();
        let state = serde_json::json!({ "version": "9.0.0", "ready": true });
        assert_eq!(call("update_state", nothing), Ok(state));
        // Whatever the page sends along changes nothing the app shows or holds.
        let sent = serde_json::json!({
            "version": "0.0.1", "url": "https://evil.example.com/x", "channel": "preview"
        });
        assert_eq!(call("update_ask", sent), Ok(serde_json::json!(false)));
        assert_eq!(page_update::state(app.handle()), Some(found));

        // The same origin in another window: refused behind the ACL too.
        let settings = open(window::SETTINGS);
        settings.navigate(server.parse().unwrap()).unwrap();
        assert!(ensure_main_page(&main).is_ok());
        assert!(ensure_main_page(&settings).is_err());
        for cmd in ["update_state", "update_ask"] {
            assert!(not_allowed(&invoke(&settings, cmd, server)), "{cmd}");
            assert!(not_allowed(&invoke(
                &main,
                cmd,
                "https://evil.example.com/"
            )));
        }
    }

    /// The server's page may open the settings window: from the main window in front, not again
    /// right after it opened or closed, and with nothing it sends along.
    #[test]
    fn the_page_opens_the_settings_window_and_nothing_more() {
        let server = "https://dodok.example.com";
        let origin = ServerOrigin::default();
        origin.set(Some(server.to_string()));
        let app = mock_builder()
            .manage(origin)
            .manage(page_update::SettingsMoved::default())
            .invoke_handler(tauri::generate_handler![open_app_settings])
            .build(crate::context())
            .unwrap();
        let main = WebviewWindowBuilder::new(&app, window::MAIN, WebviewUrl::default())
            .build()
            .unwrap();
        grant_remote(app.handle(), server).unwrap();
        main.navigate("https://evil.example.com/".parse().unwrap())
            .unwrap();
        assert!(ensure_main_page(&main).is_err());
        main.navigate(server.parse().unwrap()).unwrap();
        assert!(!not_allowed(&invoke(&main, "open_app_settings", server)));

        let opened = || app.get_webview_window(window::SETTINGS).is_some();
        let handle = app.handle();
        let start = Instant::now() + page_update::QUIET_AFTER_SETTINGS;
        if let Some(window) = app.get_webview_window(window::SETTINGS) {
            window.destroy().unwrap();
        }
        assert!(!page_update::open_settings(handle, false, start), "behind");
        assert!(page_update::open_settings(handle, true, start));
        assert!(opened());
        let soon = start + page_update::QUIET_AFTER_SETTINGS / 2;
        assert!(!page_update::open_settings(handle, true, soon));
        page_update::settings_moved(handle, soon);
        let later = start + page_update::QUIET_AFTER_SETTINGS;
        assert!(!page_update::open_settings(handle, true, later), "closed");
        let later = soon + page_update::QUIET_AFTER_SETTINGS;
        assert!(page_update::open_settings(handle, true, later));
    }

    #[test]
    fn a_document_address_stays_on_the_server() {
        let id = "01a2b8c1-8d24-738c-bbb7-92995bba63e9";
        let at = |id: &str, v| document_url("https://dodok.example.com", id, v).map(String::from);
        assert_eq!(
            at(id, None).as_deref(),
            Some("https://dodok.example.com/d/01a2b8c1-8d24-738c-bbb7-92995bba63e9")
        );
        assert_eq!(
            at(&id.to_uppercase(), Some(3)).as_deref(),
            Some("https://dodok.example.com/d/01a2b8c1-8d24-738c-bbb7-92995bba63e9?v=3")
        );
        for bad in [
            "",
            "../settings",
            "https://evil.example.com/",
            "//evil.example.com/aaaaaaaaaaaaaaaaaaa",
            "01a2b8c1-8d24-738c-bbb7-92995bba63e9/../../x",
            "01a2b8c1-8d24-738c-bbb7-92995bba63e?",
            "01a2b8c1-8d24-738c-bbb7-92995bba63e9@evil.example.com",
            "가가가가가가가가가가가가",
        ] {
            assert_eq!(at(bad, None), None, "{bad}");
        }
    }

    fn not_allowed(result: &Result<(), String>) -> bool {
        matches!(result, Err(e) if e.contains("not allowed"))
    }

    /// The capabilities as the built app has them: the generated context (static local
    /// capability, app and plugin permission manifests) and `grant_remote` for one origin.
    #[test]
    fn grant_remote_lets_only_that_origin_call_the_contract_commands() {
        let app = mock_builder()
            .manage(ServerOrigin::default())
            .invoke_handler(tauri::generate_handler![get_server])
            .build(crate::context())
            .unwrap();
        let main = WebviewWindowBuilder::new(&app, window::MAIN, WebviewUrl::default())
            .build()
            .unwrap();
        let server = "https://dodok.example.com";

        // Before the grant the server page may call nothing.
        assert!(not_allowed(&invoke(&main, "machine_info", server)));

        grant_remote(app.handle(), server).unwrap();

        for name in REMOTE_COMMANDS {
            let result = invoke(&main, name, &format!("{server}/c/1"));
            // Allowed by the ACL; the command itself comes in a later task.
            assert!(!not_allowed(&result), "{name}: {result:?}");
        }
        // Another origin, a lookalike host and another port get nothing.
        for other in [
            "https://evil.example.com/",
            "https://dodok.example.com.evil.com/",
            "https://dodok.example.com:8443/",
            "http://dodok.example.com/",
        ] {
            assert!(
                not_allowed(&invoke(&main, "machine_info", other)),
                "{other}"
            );
        }
        // Notifications and the badge go through the app commands (`notify`·`set_badge` — the
        // path check, the length cut, the 99 cap); the page does not get the plugins' own.
        for plugin_command in [
            "plugin:notification|notify",
            "plugin:notification|is_permission_granted",
            "plugin:notification|request_permission",
            "plugin:window|set_badge_count",
            // Updates go through `update_ask` alone.
            "plugin:updater|check",
            "plugin:updater|download",
            "plugin:updater|install",
            "plugin:updater|download_and_install",
            "plugin:dialog|message",
        ] {
            let result = invoke(&main, plugin_command, &format!("{server}/c/1"));
            assert!(not_allowed(&result), "{plugin_command}: {result:?}");
        }
        // The events the app sends the page (`desktop://…`) stay open to it.
        assert!(!not_allowed(&invoke(
            &main,
            "plugin:event|listen",
            &format!("{server}/c/1")
        )));
        // The server may not save an address or change the app settings; the bundled screen may.
        for local in LOCAL_COMMANDS {
            assert!(not_allowed(&invoke(&main, local, server)), "{local}");
        }
        assert!(invoke(&main, "get_server", "tauri://localhost/index.html").is_ok());
        // The bundled screen does not get the contract commands.
        assert!(not_allowed(&invoke(
            &main,
            "machine_info",
            "tauri://localhost/"
        )));
        // The settings window has the bundled screen's commands, never the server's.
        let settings = WebviewWindowBuilder::new(&app, window::SETTINGS, WebviewUrl::default())
            .build()
            .unwrap();
        assert!(invoke(
            &settings,
            "get_server",
            "tauri://localhost/index.html?settings=1"
        )
        .is_ok());
        for local in LOCAL_COMMANDS {
            let result = invoke(&settings, local, "tauri://localhost/index.html");
            assert!(!not_allowed(&result), "{local}: {result:?}");
        }
        assert!(not_allowed(&invoke(&settings, "machine_info", server)));
        assert!(not_allowed(&invoke(
            &settings,
            "machine_info",
            "tauri://localhost/"
        )));
        // Another window on the server origin gets nothing.
        let other = WebviewWindowBuilder::new(&app, "other", WebviewUrl::default())
            .build()
            .unwrap();
        assert!(not_allowed(&invoke(&other, "machine_info", server)));
    }
}
