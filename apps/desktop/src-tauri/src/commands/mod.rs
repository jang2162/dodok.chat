//! App commands and who may call them. The bundled address screen calls `set_server` and
//! `get_server` (capabilities/local.json); the saved server origin calls the contract commands
//! (`REMOTE_COMMANDS`) through the capability `grant_remote` adds at run time.
//!
//! The contract commands are registered by later tasks: `set_badge`·`notify`·`tray_update`
//! (Task 5), `machine_info`·`runner_check`·`runner_connect`·`runner_service` (Task 6). Their
//! permissions exist already (build.rs), so the capability below names them all; until a
//! command is in `invoke_handler`, calling it fails with 「command … not found」.

mod names;
pub mod types;

pub use names::{ALL_COMMANDS, LOCAL_COMMANDS, REMOTE_COMMANDS};

use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, Runtime, Webview};

use crate::server;
use crate::window::{self, ServerOrigin};
use types::CommandError;

/// The identifier of the run-time capability for the server origin.
pub const SERVER_CAPABILITY: &str = "server";

/// Permissions the server origin gets besides its app commands: listening for
/// `desktop://…` events, the Dock badge, and the notification plugin.
const REMOTE_EXTRA_PERMISSIONS: &[&str] = &[
    "core:event:allow-listen",
    "core:event:allow-unlisten",
    "core:window:allow-set-badge-count",
    "notification:default",
];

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
    // The capability gives this to the bundled screen only; the page check is a second fence.
    let caller = webview.url().map_err(|_| CommandError::origin_mismatch())?;
    if !window::is_local(&caller) {
        return Err(CommandError::origin_mismatch());
    }
    let origin = server::normalize_server_origin(&url)
        .map_err(|e| CommandError::invalid_input(e.to_string()))?;
    let current = app.state::<ServerOrigin>().get();
    if current.as_deref() == Some(origin.as_str()) {
        window::load_server(&app, &origin).map_err(|e| CommandError::failed(e.to_string()))?;
        return Ok(origin);
    }
    let checked = origin.clone();
    tauri::async_runtime::spawn_blocking(move || server::check_server(&checked))
        .await
        .map_err(|e| CommandError::failed(e.to_string()))?
        .map_err(|e| CommandError::failed(e.to_string()))?;
    server::save(&app, &origin).map_err(|e| CommandError::failed(e.to_string()))?;
    if current.is_some() {
        app.restart();
    }
    grant_remote(&app, &origin).map_err(|e| CommandError::failed(e.to_string()))?;
    app.state::<ServerOrigin>().set(Some(origin.clone()));
    window::load_server(&app, &origin).map_err(|e| CommandError::failed(e.to_string()))?;
    Ok(origin)
}

/// The saved server origin, for the address screen to fill in.
#[tauri::command]
pub fn get_server<R: Runtime>(app: AppHandle<R>) -> Option<String> {
    app.state::<ServerOrigin>().get()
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
        // The server may not save an address; the bundled screen may.
        assert!(not_allowed(&invoke(&main, "set_server", server)));
        assert!(not_allowed(&invoke(&main, "get_server", server)));
        assert!(invoke(&main, "get_server", "tauri://localhost/index.html").is_ok());
        // The bundled screen does not get the contract commands.
        assert!(not_allowed(&invoke(
            &main,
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
