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
pub mod sign_in;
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
            take_links(handle);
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
            commands::open_sign_in,
            commands::open_security,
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

/// Opens the links that come while the app runs, and the one that started it. A link given to a
/// second launch (Windows, Linux) comes the same way, through the single-instance plugin.
fn take_links<R: Runtime>(app: &AppHandle<R>) {
    let links = app.clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            open_link(&links, &url);
        }
    });
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        for url in urls {
            open_link(app, &url);
        }
    }
}

/// A `dodok://connect?server=<url>` link: the saved server just comes forward, another one
/// fills the address screen (saving stays the person's click). A `dodok://sign-in` link goes to
/// the login page that waits for it (sign_in.rs). Anything else is dropped.
fn open_link<R: Runtime>(app: &AppHandle<R>, url: &Url) {
    if let Some(link) = sign_in::parse(url) {
        sign_in::returned(app, link);
        return;
    }
    let Some(server) = server::deep_link_server(url.as_str()) else {
        return;
    };
    if app.state::<ServerOrigin>().get().as_deref() == Some(server.as_str()) {
        window::show_main(app);
    } else {
        let _ = window::show_address_screen(app, &server);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{self, Receiver};
    use std::time::Duration;

    use tauri::test::{mock_builder, MockRuntime};
    use tauri::{App, Emitter, Listener, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    use super::*;

    const SERVER: &str = "https://dodok.example.com";
    const LOGIN: &str = "https://dodok.example.com/login";

    /// The app with its window on the login page of the saved server, and what that page hears.
    fn on_login() -> (
        App<MockRuntime>,
        WebviewWindow<MockRuntime>,
        Receiver<String>,
    ) {
        let origin = ServerOrigin::default();
        origin.set(Some(SERVER.into()));
        let app = mock_builder()
            .plugin(tauri_plugin_deep_link::init())
            .manage(origin)
            .build(context())
            .unwrap();
        let main = WebviewWindowBuilder::new(&app, window::MAIN, WebviewUrl::default())
            .build()
            .unwrap();
        main.navigate(LOGIN.parse().unwrap()).unwrap();
        let (heard, events) = mpsc::channel();
        main.listen(sign_in::RETURNED_EVENT, move |event| {
            heard.send(event.payload().to_string()).unwrap();
        });
        (app, main, events)
    }

    fn sign_in_link(server: &str) -> String {
        format!("dodok://sign-in?server={server}&request=AbCdEfGhIjKlMnOpQrSt-_&code=048320")
    }

    /// As the system hands a link to the running app: an event of the deep-link plugin on macOS,
    /// the arguments of a second launch on Windows and Linux.
    fn arrive(app: &App<MockRuntime>, link: &str) {
        if cfg!(any(windows, target_os = "linux")) {
            app.deep_link()
                .handle_cli_arguments(["dodok", link].into_iter());
        } else {
            app.emit("deep-link://new-url", vec![link]).unwrap();
        }
    }

    #[test]
    fn a_sign_in_link_reaches_the_waiting_page_when_its_server_is_the_saved_one() {
        let (app, main, events) = on_login();
        take_links(app.handle());
        for same in [
            "https://dodok.example.com",
            "https://dodok.example.com/",
            "https%3A%2F%2FDodok.Example.COM%3A443%2F",
        ] {
            arrive(&app, &sign_in_link(same));
            let payload = events.recv_timeout(Duration::from_secs(1)).expect(same);
            assert!(payload.contains("048320"));
            assert!(events.try_recv().is_err(), "{same}: once");
        }
        for other in [
            "https://dodok.example.com:8443",
            "https://dodok.example.com.evil.example",
            "https://chat.dodok.example.com",
            "http://localhost:3000",
        ] {
            arrive(&app, &sign_in_link(other));
            assert!(
                events.recv_timeout(Duration::from_millis(50)).is_err(),
                "{other}"
            );
        }
        // Not even the address screen of a `connect` link: the page that waits stays.
        assert_eq!(main.url().unwrap().as_str(), LOGIN);
    }

    /// The app was closed: the link starts it, but the secret of the request is gone with the
    /// page that made it. The login page just opens, and the person can start again there.
    #[test]
    fn a_link_that_starts_the_app_leaves_the_login_page() {
        let (app, main, _events) = on_login();
        if cfg!(any(windows, target_os = "linux")) {
            arrive(&app, &sign_in_link(SERVER));
            assert!(app.deep_link().get_current().unwrap().is_some());
        }
        take_links(app.handle());
        assert_eq!(main.url().unwrap().as_str(), LOGIN);
    }
}
