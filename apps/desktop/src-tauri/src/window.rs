//! The main window, `main`: the bundled address screen until a server is saved, then the server's
//! own web. Its navigation is locked to the server origin and the bundled screen; every other
//! link opens in the system browser (ADR 0008 5.4). The web never opens a second window: a
//! same-origin `target=_blank` stays in `main`, and downloads go to the Downloads folder. The
//! only other window is the app's own settings (`settings`, the bundled screen).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent};
use tauri::{
    AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window,
    WindowEvent,
};
use tauri_plugin_opener::OpenerExt;

use crate::server;

pub const MAIN: &str = "main";

/// The small window of the app settings (the tray's 「앱 설정…」): the bundled screen only, with
/// the local capability. The main window stays on the server meanwhile.
pub const SETTINGS: &str = "settings";

/// How long the server's first page may take before the window shows 「서버에 연결할 수 없어요」.
/// WKWebView reports no load error to Tauri (`on_page_load` has only Started and Finished, and a
/// refused connection fires neither), so a missing Finished is the failure signal.
const LOAD_TIMEOUT: Duration = Duration::from_secs(10);

/// The saved server origin this process works with. Set at start from `server.json`, or by the
/// first `set_server` (later changes restart the app — ADR 0008 5.2).
#[derive(Default, Clone)]
pub struct ServerOrigin(Arc<Mutex<Option<String>>>);

impl ServerOrigin {
    pub fn get(&self) -> Option<String> {
        self.0.lock().unwrap().clone()
    }

    pub fn set(&self, origin: Option<String>) {
        *self.0.lock().unwrap() = origin;
    }
}

/// Whether this process was started by the login item (`--hidden`) with a server saved: the
/// main window is made hidden and the app lives in the tray until the person opens it.
#[derive(Default, Clone, Copy)]
pub struct StartHidden(pub bool);

/// Set when the exit under way is a restart the person asked for.
#[derive(Default)]
pub struct RestartShown(AtomicBool);

/// Restarts the app with its window shown. `AppHandle::restart` hands the first launch's
/// arguments on, so an app the login item started would come back hidden.
pub fn restart_shown<R: Runtime>(app: &AppHandle<R>) {
    app.state::<RestartShown>().0.store(true, Ordering::SeqCst);
    app.exit(0);
}

/// At `RunEvent::Exit`: starts the new process if `restart_shown` asked for it.
pub fn finish_restart<R: Runtime>(app: &AppHandle<R>) {
    if app.state::<RestartShown>().0.load(Ordering::SeqCst) {
        // Lets go of the single-instance lock, or the new process hands over to this one and ends.
        app.cleanup_before_exit();
        let env = shown_env(app.env());
        #[cfg(target_os = "macos")]
        if !background() && reopen_in_front(&env) {
            std::process::exit(0);
        }
        tauri::process::restart(&env);
    }
}

/// Opens the app's bundle again and lets it come forward. Tauri's `restart` opens it with
/// `open -g`, which leaves the window behind whatever app is next in line, though the person
/// just clicked 「설치하고 다시 시작」. `false` when it did not start (not a bundle, `open` failed).
#[cfg(target_os = "macos")]
fn reopen_in_front(env: &tauri::Env) -> bool {
    let Ok(binary) = tauri::process::current_binary(env) else {
        return false;
    };
    let Some(bundle) = bundle_of(&binary) else {
        return false;
    };
    std::process::Command::new("/usr/bin/open")
        .arg("-n")
        .arg(bundle)
        .arg("--args")
        .args(env.args_os.iter().skip(1))
        .stdin(std::process::Stdio::null())
        .output()
        .is_ok_and(|output| output.status.success())
}

/// `X.app` of `X.app/Contents/MacOS/<binary>`; `None` for a binary run outside a bundle.
#[cfg(target_os = "macos")]
fn bundle_of(binary: &Path) -> Option<&Path> {
    let macos = binary.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    (macos.ends_with("Contents/MacOS") && bundle.extension()? == "app").then_some(bundle)
}

fn shown_env(mut env: tauri::Env) -> tauri::Env {
    env.args_os.retain(|arg| arg != crate::shortcut::HIDDEN_ARG);
    env
}

/// Whether the server's page has finished loading since the last `load_server`.
#[derive(Default)]
pub struct LoadWatch {
    generation: AtomicU64,
    loaded: AtomicBool,
}

/// What the main window does with a navigation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Nav {
    Allow,
    /// Not ours: open in the system browser, keep the window where it is.
    External,
    Deny,
}

/// Whether `url` is the screen bundled in the app (`tauri://localhost` on macOS·Linux,
/// `http(s)://tauri.localhost` on Windows).
pub fn is_local(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// The navigation rule. The callback sees iframe loads too, so what the web itself loads
/// (`about:blank`, `about:srcdoc`, `data:`, its own `blob:`) is allowed.
pub fn nav_decision(url: &Url, server: Option<&str>) -> Nav {
    if is_local(url) {
        return Nav::Allow;
    }
    if let Some(server) = server {
        if server::same_origin(url, server) {
            return Nav::Allow;
        }
    }
    match url.scheme() {
        "about" if matches!(url.path(), "blank" | "srcdoc") => Nav::Allow,
        "data" => Nav::Allow,
        // A blob URL counts by the origin inside it: only the server's own (checked above).
        "blob" => Nav::Deny,
        "http" | "https" | "mailto" => Nav::External,
        _ => Nav::Deny,
    }
}

/// Whether `path` is one of the server's attachment files. A same-origin new window on them is
/// a download, not a page. Two addresses: the web still links the first one (0.1.0 knows no
/// other) and moves to the second, `/api/v1/orgs/{org}/attachments/…`, in server 1.0.0.
fn is_attachment(path: &str) -> bool {
    let Some(rest) = path.strip_prefix("/api/v1/") else {
        return false;
    };
    let resource = match rest.strip_prefix("orgs/") {
        Some(org) => org.split_once('/').map_or("", |(_slug, resource)| resource),
        None => rest,
    };
    resource.starts_with("attachments/")
}

/// What the main window does with a link that asks for a new window (`target=_blank`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewWindow {
    /// The server's file: download it from the main webview, which has the session.
    Download,
    /// The server's page: open it in the main window.
    Navigate,
    /// Not ours: the system browser.
    External,
    Deny,
}

/// The new-window rule. Same-origin URLs never go to the system browser: it has no session
/// (attachments answer 401) and a conversation link belongs in the app.
pub fn new_window_decision(url: &Url, server: Option<&str>) -> NewWindow {
    if let Some(server) = server {
        if server::same_origin(url, server) {
            // A blob page would replace the web app; download it instead.
            if url.scheme() == "blob" || is_attachment(url.path()) {
                return NewWindow::Download;
            }
            return NewWindow::Navigate;
        }
    }
    match nav_decision(url, None) {
        Nav::External => NewWindow::External,
        _ => NewWindow::Deny,
    }
}

/// Whether the main webview may download `url`: the saved server's files and its own `blob:`
/// URLs only. Before a server is saved nothing downloads.
pub fn download_allowed(url: &Url, server: Option<&str>) -> bool {
    match (url.scheme(), server) {
        ("http" | "https" | "blob", Some(server)) => server::same_origin(url, server),
        _ => false,
    }
}

/// Where a download is saved: `dir` and the last component of the name the webview suggested,
/// with ` (1)`, ` (2)`… before the extension while that name is taken. `None` when the
/// suggestion has no file name (`..`, empty): the download is refused.
pub fn download_destination(dir: &Path, suggested: &Path) -> Option<PathBuf> {
    let name = Path::new(suggested.file_name()?);
    let first = dir.join(name);
    if !first.exists() {
        return Some(first);
    }
    let stem = name.file_stem()?.to_string_lossy().into_owned();
    let ext = name
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|candidate| !candidate.exists())
}

fn on_download<R: Runtime>(webview: tauri::Webview<R>, event: DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => {
            let app = webview.app_handle();
            let server = app.state::<ServerOrigin>().get();
            if !download_allowed(&url, server.as_deref()) {
                return false;
            }
            let Ok(dir) = app.path().download_dir() else {
                return false;
            };
            match download_destination(&dir, destination) {
                Some(path) => {
                    *destination = path;
                    true
                }
                None => false,
            }
        }
        DownloadEvent::Finished { url, success, .. } => {
            // The notification for it is Task 5's; for now the log is all.
            eprintln!(
                "dodok: download {} {url}",
                if success { "finished" } else { "failed" }
            );
            true
        }
        _ => true,
    }
}

/// Starts downloading `url` (on the server origin) in the main webview, which has the session:
/// a click on a temporary `<a download>`.
fn start_download<R: Runtime>(app: &AppHandle<R>, url: &Url) {
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    let Ok(href) = serde_json::to_string(url.as_str()) else {
        return;
    };
    let _ = window.eval(format!(
        "(()=>{{const a=document.createElement('a');a.href={href};a.download='';\
         document.body.appendChild(a);a.click();a.remove();}})()"
    ));
}

fn on_new_window<R: Runtime>(app: &AppHandle<R>, url: &Url) {
    let server = app.state::<ServerOrigin>().get();
    match new_window_decision(url, server.as_deref()) {
        NewWindow::Download => start_download(app, url),
        NewWindow::Navigate => {
            if let Some(window) = app.get_webview_window(MAIN) {
                let _ = window.navigate(url.clone());
            }
        }
        NewWindow::External => open_external(app, url),
        NewWindow::Deny => {}
    }
}

/// The bundled screen's URL with `query` (`failed=1`, `server=<origin>`).
pub fn local_url(query: &[(&str, &str)]) -> Url {
    let base = if cfg!(windows) {
        "http://tauri.localhost/index.html"
    } else {
        "tauri://localhost/index.html"
    };
    let mut url = Url::parse(base).expect("static url");
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    url
}

/// Debug builds started with `DODOK_DESKTOP_BACKGROUND=1` (smoke checks run by agents) open the
/// window without taking focus, so a check never pulls the person's screen away.
pub fn background() -> bool {
    cfg!(debug_assertions) && std::env::var_os("DODOK_DESKTOP_BACKGROUND").is_some()
}

/// Opens `url` in the system browser. Debug builds with `DODOK_DESKTOP_EXTERNAL_LOG=<file>`
/// append it to that file instead, so a smoke check sees the decision without bringing a
/// browser to the front.
pub fn open_external<R: Runtime>(app: &AppHandle<R>, url: &Url) {
    if cfg!(debug_assertions) {
        if let Some(log) = std::env::var_os("DODOK_DESKTOP_EXTERNAL_LOG") {
            use std::io::Write;
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(log)
            {
                let _ = writeln!(file, "{url}");
            }
            return;
        }
    }
    let _ = app.opener().open_url(url.as_str(), None::<&str>);
}

fn decide<R: Runtime>(app: &AppHandle<R>, url: &Url) -> bool {
    let server = app.state::<ServerOrigin>().get();
    match nav_decision(url, server.as_deref()) {
        Nav::Allow => true,
        Nav::External => {
            open_external(app, url);
            false
        }
        Nav::Deny => false,
    }
}

/// Makes the main window, or returns it when it is there already. It opens `origin` when given
/// (the caller has granted it — `commands::grant_remote`), else the bundled address screen.
pub fn open_main<R: Runtime>(
    app: &AppHandle<R>,
    origin: Option<&str>,
) -> tauri::Result<WebviewWindow<R>> {
    if let Some(window) = app.get_webview_window(MAIN) {
        return Ok(window);
    }
    let start = match origin.and_then(|o| Url::parse(o).ok()) {
        Some(url) => WebviewUrl::External(url),
        None => WebviewUrl::App("index.html".into()),
    };
    let nav_app = app.clone();
    let window_app = app.clone();
    let hidden = app.try_state::<StartHidden>().is_some_and(|s| s.0);
    let window = WebviewWindowBuilder::new(app, MAIN, start)
        .title("dodok")
        .visible(!hidden)
        .inner_size(1200.0, 800.0)
        .min_inner_size(480.0, 360.0)
        .focused(!background())
        // Hidden, the page keeps its timers and its socket, so notifications keep coming
        // (ADR 0008 5.7 — macOS 14+).
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        .on_navigation(move |url| decide(&nav_app, url))
        .on_new_window(move |url, _features| {
            on_new_window(&window_app, &url);
            NewWindowResponse::Deny
        })
        // Tauri's own drop handler (on by default) keeps every drag from the page, so nothing could
        // be dropped on the composer. With it off, a drop the page does not take asks to navigate
        // to the file, which `nav_decision` denies.
        .disable_drag_drop_handler()
        // Without a handler wry cancels `<a download>` and shows attachments as a page.
        .on_download(on_download)
        .on_page_load(|window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            let app = window.app_handle();
            if let Some(server) = app.state::<ServerOrigin>().get() {
                if server::same_origin(payload.url(), &server) {
                    app.state::<LoadWatch>()
                        .loaded
                        .store(true, Ordering::SeqCst);
                }
            }
        })
        .build()?;
    if origin.is_some() {
        arm_load_watch(app);
    }
    Ok(window)
}

/// Sends the main window to the server origin, and to 「서버에 연결할 수 없어요」 if the page has
/// not loaded within `LOAD_TIMEOUT`. That screen tries again by itself every 30 seconds
/// (`local/main.js`), so a hidden window started before the network was up still gets there.
pub fn load_server<R: Runtime>(app: &AppHandle<R>, origin: &str) -> tauri::Result<()> {
    let url = Url::parse(origin).map_err(|e| tauri::Error::Anyhow(e.into()))?;
    match app.get_webview_window(MAIN) {
        Some(window) => {
            window.navigate(url)?;
            arm_load_watch(app);
        }
        None => {
            open_main(app, Some(origin))?;
        }
    }
    Ok(())
}

fn arm_load_watch<R: Runtime>(app: &AppHandle<R>) {
    let watch = app.state::<LoadWatch>();
    let generation = watch.generation.fetch_add(1, Ordering::SeqCst) + 1;
    watch.loaded.store(false, Ordering::SeqCst);
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(LOAD_TIMEOUT);
        let watch = app.state::<LoadWatch>();
        if watch.generation.load(Ordering::SeqCst) != generation
            || watch.loaded.load(Ordering::SeqCst)
        {
            return;
        }
        if let Some(window) = app.get_webview_window(MAIN) {
            let _ = window.navigate(local_url(&[("failed", "1")]));
        }
    });
}

/// The navigation rule of the settings window: the bundled screen; web links go to the system
/// browser. No server page is ever loaded there.
pub fn settings_nav_decision(url: &Url) -> Nav {
    nav_decision(url, None)
}

/// Opens the settings window, or brings it forward when it is open. Only for the person's click
/// (it takes focus).
pub fn open_settings<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(SETTINGS) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let nav_app = app.clone();
    WebviewWindowBuilder::new(
        app,
        SETTINGS,
        WebviewUrl::External(local_url(&[("settings", "1")])),
    )
    .title("dodok 설정")
    .inner_size(460.0, 720.0)
    .min_inner_size(360.0, 360.0)
    .focused(!background())
    .on_navigation(move |url| match settings_nav_decision(url) {
        Nav::Allow => true,
        Nav::External => {
            open_external(&nav_app, url);
            false
        }
        Nav::Deny => false,
    })
    .on_new_window(|_url, _features| NewWindowResponse::Deny)
    .build()?;
    Ok(())
}

/// Shows the address screen with `server` filled in (a `dodok://connect` link). Saving stays the
/// person's click.
pub fn show_address_screen<R: Runtime>(app: &AppHandle<R>, server: &str) -> tauri::Result<()> {
    let window = open_main(app, None)?;
    window.navigate(local_url(&[("server", server)]))?;
    show_main(app);
    Ok(())
}

/// Brings the main window forward. Only for what the person did (a second launch, the Dock, a
/// link): `show()` activates the app and takes focus (ADR 0008 5.9).
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// The close button hides the window: the app stays (tray, notifications). Quitting is the app
/// menu or the tray's 「종료」.
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        if window.label() == MAIN {
            api.prevent_close();
            let _ = window.hide();
        }
    }
    if matches!(event, WindowEvent::Destroyed) && window.label() == SETTINGS {
        crate::page_update::settings_moved(window.app_handle(), std::time::Instant::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn navigation_stays_on_server_and_local_screen() {
        let server = Some("https://dodok.example.com");
        assert_eq!(
            nav_decision(&url("https://dodok.example.com/c/1"), server),
            Nav::Allow
        );
        assert_eq!(
            nav_decision(&url("tauri://localhost/index.html"), server),
            Nav::Allow
        );
        assert_eq!(
            nav_decision(&url("http://tauri.localhost/index.html"), server),
            Nav::Allow
        );
        assert_eq!(nav_decision(&url("about:blank"), server), Nav::Allow);
        assert_eq!(nav_decision(&url("about:srcdoc"), server), Nav::Allow);
        assert_eq!(nav_decision(&url("data:text/html,hi"), server), Nav::Allow);
        assert_eq!(
            nav_decision(&url("blob:https://dodok.example.com/1f2e"), server),
            Nav::Allow
        );
    }

    #[test]
    fn navigation_elsewhere_goes_to_the_browser_or_nowhere() {
        let server = Some("https://dodok.example.com");
        assert_eq!(
            nav_decision(&url("https://github.com/x"), server),
            Nav::External
        );
        assert_eq!(
            nav_decision(&url("http://dodok.example.com/"), server),
            Nav::External
        );
        assert_eq!(
            nav_decision(&url("https://dodok.example.com:8443/"), server),
            Nav::External
        );
        assert_eq!(
            nav_decision(&url("mailto:a@example.com"), server),
            Nav::External
        );
        assert_eq!(
            nav_decision(&url("blob:https://evil.example.com/1f2e"), server),
            Nav::Deny
        );
        assert_eq!(nav_decision(&url("about:config"), server), Nav::Deny);
        assert_eq!(nav_decision(&url("file:///etc/passwd"), server), Nav::Deny);
        assert_eq!(
            nav_decision(&url("tauri://evil/index.html"), server),
            Nav::Deny
        );
        assert_eq!(
            nav_decision(&url("dodok://connect?server=x"), server),
            Nav::Deny
        );
        // Before any server is saved, every web page is somebody else's.
        assert_eq!(
            nav_decision(&url("https://dodok.example.com/"), None),
            Nav::External
        );
    }

    /// The webview asks to open a dropped file that the page did not take: the address screen has
    /// no drop handling, and a server may be older than the app.
    #[test]
    fn a_dropped_file_never_replaces_the_page() {
        let dropped = Url::from_file_path(std::env::temp_dir().join("사진 1.png")).unwrap();
        assert_eq!(dropped.scheme(), "file");
        for server in [None, Some("https://dodok.example.com")] {
            assert_eq!(nav_decision(&dropped, server), Nav::Deny);
            assert_eq!(new_window_decision(&dropped, server), NewWindow::Deny);
        }
    }

    #[test]
    fn new_window_on_the_server_stays_in_the_app() {
        let server = Some("https://dodok.example.com");
        let decide = |u: &str| new_window_decision(&url(u), server);
        assert_eq!(
            decide("https://dodok.example.com/api/v1/attachments/a1/content"),
            NewWindow::Download
        );
        assert_eq!(
            decide("https://dodok.example.com/api/v1/orgs/default/attachments/a1?download=1"),
            NewWindow::Download
        );
        assert_eq!(
            decide("https://dodok.example.com/api/v1/orgs/attachments/a1"),
            NewWindow::Navigate
        );
        assert_eq!(
            decide("blob:https://dodok.example.com/5b1e"),
            NewWindow::Download
        );
        assert_eq!(
            decide("https://dodok.example.com/c/1?m=2"),
            NewWindow::Navigate
        );
        // Only the path prefix counts, not a lookalike segment.
        assert_eq!(
            decide("https://dodok.example.com/api/v1/attachmentsx/a1"),
            NewWindow::Navigate
        );
        assert_eq!(decide("https://github.com/x"), NewWindow::External);
        assert_eq!(
            decide("https://dodok.example.com:8443/api/v1/attachments/a1"),
            NewWindow::External
        );
        assert_eq!(decide("mailto:a@example.com"), NewWindow::External);
        assert_eq!(
            decide("blob:https://evil.example.com/5b1e"),
            NewWindow::Deny
        );
        assert_eq!(decide("file:///etc/passwd"), NewWindow::Deny);
        // Before a server is saved, no web page is ours.
        assert_eq!(
            new_window_decision(&url("https://dodok.example.com/c/1"), None),
            NewWindow::External
        );
    }

    #[test]
    fn download_allowed_only_for_saved_origin_and_its_blobs() {
        let server = Some("https://dodok.example.com");
        let allowed = |u: &str| download_allowed(&url(u), server);
        assert!(allowed(
            "https://dodok.example.com/api/v1/attachments/a1/content"
        ));
        assert!(allowed("blob:https://dodok.example.com/5b1e"));
        assert!(!allowed("https://evil.example.com/x.zip"));
        assert!(!allowed("http://dodok.example.com/x.zip"));
        assert!(!allowed("https://dodok.example.com:8443/x.zip"));
        assert!(!allowed("blob:https://evil.example.com/5b1e"));
        assert!(!allowed("data:text/plain,hi"));
        assert!(!allowed("tauri://localhost/index.html"));
        assert!(!download_allowed(
            &url("https://dodok.example.com/x.zip"),
            None
        ));
    }

    #[test]
    fn download_destination_is_unique() {
        let dir = std::env::temp_dir().join(format!(
            "dodok-desktop-download-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let suggested = Path::new("/somewhere/else/report.pdf");
        assert_eq!(
            download_destination(&dir, suggested),
            Some(dir.join("report.pdf"))
        );
        std::fs::write(dir.join("report.pdf"), "1").unwrap();
        assert_eq!(
            download_destination(&dir, suggested),
            Some(dir.join("report (1).pdf"))
        );
        std::fs::write(dir.join("report (1).pdf"), "2").unwrap();
        assert_eq!(
            download_destination(&dir, suggested),
            Some(dir.join("report (2).pdf"))
        );
        std::fs::write(dir.join("README"), "x").unwrap();
        assert_eq!(
            download_destination(&dir, Path::new("README")),
            Some(dir.join("README (1)"))
        );
        assert_eq!(download_destination(&dir, Path::new("..")), None);
        assert_eq!(download_destination(&dir, Path::new("")), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 「앱 설정…」 opens its own small window on the bundled screen; the main window stays on
    /// the server (its socket, notifications and badge keep going). A second click reuses it.
    #[test]
    fn settings_open_in_their_own_window_and_main_stays_on_the_server() {
        let app = tauri::test::mock_builder()
            .manage(ServerOrigin::default())
            .build(crate::context())
            .unwrap();
        let server = "https://dodok.example.com/c/1";
        let main = WebviewWindowBuilder::new(&app, MAIN, WebviewUrl::External(url(server)))
            .build()
            .unwrap();

        open_settings(app.handle()).unwrap();
        let settings = app.get_webview_window(SETTINGS).expect("settings window");
        let at = settings.url().unwrap();
        assert!(is_local(&at), "{at}");
        assert_eq!(at.query(), Some("settings=1"));
        assert_eq!(main.url().unwrap().as_str(), server);

        open_settings(app.handle()).unwrap();
        assert_eq!(app.webview_windows().len(), 2);
        assert_eq!(main.url().unwrap().as_str(), server);
    }

    /// What the settings window may navigate to: the bundled screen only; web links go to the
    /// system browser.
    #[test]
    fn settings_window_stays_on_the_bundled_screen() {
        assert_eq!(
            settings_nav_decision(&url("tauri://localhost/index.html?settings=1")),
            Nav::Allow
        );
        assert_eq!(
            settings_nav_decision(&url("https://dodok.example.com/")),
            Nav::External
        );
        assert_eq!(settings_nav_decision(&url("file:///etc/passwd")), Nav::Deny);
        assert_eq!(settings_nav_decision(&url("tauri://evil/")), Nav::Deny);
    }

    #[test]
    fn local_url_carries_its_query() {
        let failed = local_url(&[("failed", "1")]);
        assert!(is_local(&failed));
        assert_eq!(failed.query(), Some("failed=1"));
        let filled = local_url(&[("server", "https://dodok.example.com")]);
        assert_eq!(
            filled
                .query_pairs()
                .find(|(k, _)| k == "server")
                .map(|(_, v)| v.into_owned()),
            Some("https://dodok.example.com".to_string())
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_a_binary_inside_an_app_bundle_is_opened_as_one() {
        let bundle = |path| bundle_of(Path::new(path));
        assert_eq!(
            bundle("/Applications/dodok.app/Contents/MacOS/dodok"),
            Some(Path::new("/Applications/dodok.app"))
        );
        assert_eq!(bundle("/src/target/debug/dodok"), None);
        assert_eq!(bundle("/src/plain/Contents/MacOS/dodok"), None);
        assert_eq!(bundle("dodok"), None);
    }

    #[test]
    fn a_restart_drops_only_the_hidden_argument() {
        let mut env = tauri::Env::default();
        env.args_os = ["/x", "--hidden", "dodok://connect"]
            .map(Into::into)
            .to_vec();
        assert_eq!(shown_env(env).args_os, ["/x", "dodok://connect"]);
    }
}
