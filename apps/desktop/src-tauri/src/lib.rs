pub mod channel;
pub mod commands;
#[cfg(target_os = "macos")]
pub mod menu;
pub mod notify;
pub mod page_update;
#[cfg(unix)]
pub mod runner;
pub mod schedule;
pub mod server;
pub mod shortcut;
pub mod tray;
pub mod update;
pub mod window;

use tauri::{AppHandle, Manager, RunEvent, Runtime, Url};
use tauri_plugin_deep_link::DeepLinkExt;

use window::{LoadWatch, ServerOrigin, StartHidden};

/// The app's generated context (config, bundled screen, permission manifests). One expansion per
/// crate — the tests build their mock app from it too.
pub fn context<R: Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Started by the login item: no window, just the tray (it shows once a server is saved —
    // without one there is nothing to wait for in the tray).
    let hidden_arg = shortcut::started_hidden(std::env::args());
    let builder = tauri::Builder::default();
    // A smoke check run by an agent, and the login item, must not activate the app over the
    // person's work.
    #[cfg(target_os = "macos")]
    let builder = builder
        .activate_ignoring_other_apps(!window::background() && !hidden_arg)
        .menu(menu::build);
    let app = builder
        // The first plugin: a second launch shows this app's window and exits. On Windows and
        // Linux a `dodok://` link arrives the same way and goes on to the deep-link plugin.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            window::show_main(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(shortcut::plugin())
        .plugin(shortcut::autostart_plugin())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(ServerOrigin::default())
        .manage(notify::Targets::default())
        .manage(LoadWatch::default())
        .manage(update::UpdateBusy::default())
        .manage(update::Downloaded::default())
        .manage(update::Shown::default())
        .manage(page_update::Shown::default())
        .manage(page_update::PutOff::default())
        .manage(page_update::SettingsMoved::default())
        .manage(window::RestartShown::default())
        .on_window_event(window::on_window_event)
        .setup(move |app| {
            let handle = app.handle();
            let origin = server::load(handle);
            if let Some(origin) = &origin {
                commands::grant_remote(handle, origin)?;
            }
            handle.state::<ServerOrigin>().set(origin.clone());
            handle.manage(StartHidden(hidden_arg && origin.is_some()));
            window::open_main(handle, origin.as_deref())?;
            tray::build(handle)?;
            update::start_update_check(handle);
            notify::init(handle)?;
            shortcut::start(handle);
            let links = handle.clone();
            handle.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    open_link(&links, &url);
                }
            });
            if let Ok(Some(urls)) = handle.deep_link().get_current() {
                for url in urls {
                    open_link(handle, &url);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::set_server,
            commands::get_server,
            commands::get_settings,
            commands::set_settings,
            commands::set_badge,
            commands::notify,
            commands::tray_update,
            commands::open_document,
            commands::update_state,
            commands::update_ask,
            commands::open_app_settings,
            commands::update_info,
            commands::update_check_now,
            commands::update_download,
            commands::update_install,
            commands::update_notes,
            commands::set_update_check,
            commands::set_update_channel,
            commands::machine_info,
            commands::runner_check,
            commands::runner_connect,
            commands::runner_service,
        ])
        .build(context())
        .expect("error while building dodok");
    app.run(|app, event| {
        if matches!(event, RunEvent::Exit) {
            window::finish_restart(app);
        }
        // The Dock icon clicked while the window is hidden.
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } = event
        {
            window::show_main(app);
        }
    });
}

/// A `dodok://connect?server=<url>` link: the saved server just comes forward, another one
/// fills the address screen (saving stays the person's click). Anything else is dropped.
fn open_link(app: &AppHandle, url: &Url) {
    let Some(server) = server::deep_link_server(url.as_str()) else {
        return;
    };
    if app.state::<ServerOrigin>().get().as_deref() == Some(server.as_str()) {
        window::show_main(app);
    } else {
        let _ = window::show_address_screen(app, &server);
    }
}
