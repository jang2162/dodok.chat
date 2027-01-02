// The app commands, read by build.rs (`include!`) for the permission manifest and by
// src/commands/mod.rs for the capabilities. One list so a command never lacks its permission.

/// Commands only the address screen bundled in the app (`tauri://`) may call.
pub const LOCAL_COMMANDS: &[&str] = &[
    "set_server",
    "get_server",
    "get_settings",
    "set_settings",
    "update_info",
    "update_check_now",
    "update_download",
    "update_install",
    "update_notes",
    "set_update_check",
    "set_update_channel",
];

/// Commands the saved server origin may call (plan 「앱 명령 계약」).
pub const REMOTE_COMMANDS: &[&str] = &[
    "machine_info",
    "runner_check",
    "runner_connect",
    "runner_service",
    "set_badge",
    "notify",
    "tray_update",
    "open_document",
    "open_sign_in",
    "open_security",
    "update_state",
    "update_ask",
    "open_app_settings",
];

/// `LOCAL_COMMANDS` then `REMOTE_COMMANDS`: `AppManifest::commands` takes one `'static` slice.
pub const ALL_COMMANDS: &[&str] = &[
    "set_server",
    "get_server",
    "get_settings",
    "set_settings",
    "update_info",
    "update_check_now",
    "update_download",
    "update_install",
    "update_notes",
    "set_update_check",
    "set_update_channel",
    "machine_info",
    "runner_check",
    "runner_connect",
    "runner_service",
    "set_badge",
    "notify",
    "tray_update",
    "open_document",
    "open_sign_in",
    "open_security",
    "update_state",
    "update_ask",
    "open_app_settings",
];
