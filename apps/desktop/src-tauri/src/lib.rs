pub mod commands;
pub mod server;
pub mod window;

use tauri::{AppHandle, Manager, RunEvent, Runtime, Url};
use tauri_plugin_deep_link::DeepLinkExt;

use window::{LoadWatch, ServerOrigin};

/// The app's generated context (config, bundled screen, permission manifests). One expansion per
/// crate — the tests build their mock app from it too.
pub fn context<R: Runtime>() -> tauri::Context<R> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // A smoke check run by an agent must not activate the app over the person's work.
    #[cfg(target_os = "macos")]
    let builder = builder.activate_ignoring_other_apps(!window::background());
    let app = builder
        // The first plugin: a second launch shows this app's window and exits. On Windows and
        // Linux a `dodok://` link arrives the same way and goes on to the deep-link plugin.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            window::show_main(app);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .manage(ServerOrigin::default())
        .manage(LoadWatch::default())
        .on_window_event(window::on_window_event)
        .setup(|app| {
            let handle = app.handle();
            let origin = server::load(handle);
            if let Some(origin) = &origin {
                commands::grant_remote(handle, origin)?;
            }
            handle.state::<ServerOrigin>().set(origin.clone());
            window::open_main(handle, origin.as_deref())?;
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
        ])
        .build(context())
        .expect("error while building dodok");
    app.run(|app, event| {
        // The Dock icon clicked while the window is hidden.
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } = event
        {
            window::show_main(app);
        }
        let _ = (app, event);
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
