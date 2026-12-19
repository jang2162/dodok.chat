//! The tray icon (spec 6.5): 열기, the unread count, the runner's state, 「러너 연결…」, the app
//! settings, 「업데이트 확인…」 and 종료. The web keeps the count and the runner state current
//! (`tray_update`, Task 7). The runs in progress are not shown (plan 「이 계획이 정한 것」).
//!
//! Updates (spec 6.7) are Rust's alone: the check, the download and the install go through
//! `tauri-plugin-updater` here, and the questions are native dialogs, so the server page gets no
//! updater permission. The check at launch only renames the menu item — no dialog takes the
//! focus on an automatic path (ADR 0008 5.9); the person installs from the tray.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::commands::types::ServiceState;
use crate::window;

const TRAY_ID: &str = "dodok";

/// The event 「러너 연결…」 sends the main window: the web opens its runner connect screen.
pub const OPEN_RUNNER_CONNECT_EVENT: &str = "desktop://open-runner-connect";

/// The most the badge and the tray show; the web caps its count the same way.
pub const BADGE_MAX: i64 = 99;

/// An item of the tray menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Item {
    Open,
    Unread,
    Runner,
    Connect,
    Settings,
    Update,
    Quit,
}

impl Item {
    pub const fn id(self) -> &'static str {
        match self {
            Item::Open => "tray:open",
            Item::Unread => "tray:unread",
            Item::Runner => "tray:runner",
            Item::Connect => "tray:connect",
            Item::Settings => "tray:settings",
            Item::Update => "tray:update",
            Item::Quit => "tray:quit",
        }
    }

    pub fn from_id(id: &str) -> Option<Item> {
        [
            Item::Open,
            Item::Unread,
            Item::Runner,
            Item::Connect,
            Item::Settings,
            Item::Update,
            Item::Quit,
        ]
        .into_iter()
        .find(|item| item.id() == id)
    }
}

/// The value the Dock badge gets for `count` unread: `None` clears it, more than 99 shows 99.
pub fn badge_count(count: i64) -> Option<i64> {
    (count > 0).then(|| count.min(BADGE_MAX))
}

/// The tray's unread line.
pub fn unread_label(count: i64) -> String {
    match count {
        ..=0 => "안 읽음 없음".to_string(),
        1..=BADGE_MAX => format!("안 읽음 {count}"),
        _ => format!("안 읽음 {BADGE_MAX}+"),
    }
}

/// The tray's runner line for the state the web last sent (`None`: it could not tell).
pub fn runner_label(state: Option<ServiceState>) -> &'static str {
    match state {
        Some(ServiceState::Running) => "러너: 연결됨",
        Some(ServiceState::Stopped) => "러너: 끊김",
        Some(ServiceState::NotRegistered) => "러너: 없음",
        Some(ServiceState::Unsupported) => "러너: 지원 예정",
        None => "러너: 알 수 없음",
    }
}

/// 「러너 연결…」, or why it is off: Windows does not connect a runner yet (spec 6.4.5).
pub fn connect_label() -> (&'static str, bool) {
    if cfg!(windows) {
        ("러너 연결… (Windows 지원 예정)", false)
    } else {
        ("러너 연결…", true)
    }
}

/// What the tray menu does, apart from the app: the tests stand in a recording one.
pub trait Actions {
    fn open(&self);
    fn connect_runner(&self);
    fn settings(&self);
    fn update(&self);
    fn quit(&self);
}

/// The unread line opens the window as 열기 does; the runner line is a label only.
pub fn act(item: Item, actions: &impl Actions) {
    match item {
        Item::Open | Item::Unread => actions.open(),
        Item::Runner => {}
        Item::Connect => actions.connect_runner(),
        Item::Settings => actions.settings(),
        Item::Update => actions.update(),
        Item::Quit => actions.quit(),
    }
}

struct App<'a, R: Runtime>(&'a AppHandle<R>);

impl<R: Runtime> Actions for App<'_, R> {
    fn open(&self) {
        window::show_main(self.0);
    }

    fn connect_runner(&self) {
        window::show_main(self.0);
        let _ = self.0.emit_to(window::MAIN, OPEN_RUNNER_CONNECT_EVENT, ());
    }

    /// Its own window: the main window stays on the server (spec 6.5 — notifications go on).
    fn settings(&self) {
        let _ = window::open_settings(self.0);
    }

    fn update(&self) {
        check_update_now(self.0);
    }

    fn quit(&self) {
        self.0.exit(0);
    }
}

/// The menu items the web's updates change.
pub struct TrayItems<R: Runtime> {
    unread: MenuItem<R>,
    runner: MenuItem<R>,
    update: MenuItem<R>,
}

/// The last values shown, so an update that changes nothing does not touch the menu.
#[derive(Default)]
pub struct Shown(Mutex<Option<(i64, Option<ServiceState>)>>);

/// Puts the icon in the tray.
pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, Item::Open.id(), "dodok 열기", true, None::<&str>)?;
    let unread = MenuItem::with_id(app, Item::Unread.id(), unread_label(0), true, None::<&str>)?;
    let runner = MenuItem::with_id(
        app,
        Item::Runner.id(),
        runner_label(None),
        false,
        None::<&str>,
    )?;
    let (connect_text, connect_enabled) = connect_label();
    let connect = MenuItem::with_id(
        app,
        Item::Connect.id(),
        connect_text,
        connect_enabled,
        None::<&str>,
    )?;
    let settings = MenuItem::with_id(app, Item::Settings.id(), "앱 설정…", true, None::<&str>)?;
    let update = MenuItem::with_id(
        app,
        Item::Update.id(),
        update_label(None),
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, Item::Quit.id(), "종료", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &unread,
            &PredefinedMenuItem::separator(app)?,
            &runner,
            &connect,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &update,
            &quit,
        ],
    )?;
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("dodok")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app: &AppHandle<R>, event: MenuEvent| {
            if let Some(item) = Item::from_id(event.id().as_ref()) {
                act(item, &App(app));
            }
        });
    // The macOS menu bar wants a template (black and alpha): the system draws it for a light or a
    // dark bar. The other trays show the colour icon.
    #[cfg(target_os = "macos")]
    {
        tray = tray.icon_templated(tauri::include_image!("icons/tray-template.png"));
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    app.manage(TrayItems {
        unread,
        runner,
        update,
    });
    app.manage(Shown::default());
    Ok(())
}

/// The web's `tray_update`: the unread line, the tooltip and the runner line.
pub fn update<R: Runtime>(app: &AppHandle<R>, unread: i64, runner: Option<ServiceState>) {
    let unread = badge_count(unread).unwrap_or(0);
    if let Some(shown) = app.try_state::<Shown>() {
        let mut last = shown.0.lock().unwrap();
        if *last == Some((unread, runner)) {
            return;
        }
        *last = Some((unread, runner));
    }
    if let Some(items) = app.try_state::<TrayItems<R>>() {
        let _ = items.unread.set_text(unread_label(unread));
        let _ = items.runner.set_text(runner_label(runner));
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = if unread > 0 {
            format!("dodok — {}", unread_label(unread))
        } else {
            "dodok".to_string()
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

/// The web's `set_badge`: the Dock badge (macOS) or the launcher's (some Linux desktops). Windows
/// has no count badge; the tray's unread line stands in (spec 6.5 「되는 것만」).
pub fn set_badge<R: Runtime>(app: &AppHandle<R>, count: i64) {
    #[cfg(not(windows))]
    if let Some(main) = app.get_webview_window(window::MAIN) {
        let _ = main.set_badge_count(badge_count(count));
    }
    #[cfg(windows)]
    let _ = (app, count);
}

/// After launch, so the check never slows the first window down.
pub const UPDATE_STARTUP_DELAY: Duration = Duration::from_secs(10);
/// The plugin waits for good by default; a hung request must not keep 「확인 중」 forever.
pub const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(15);

/// Debug builds (`pnpm -F @dodok/desktop dev`, the smoke bundles) check only when asked
/// (`DODOK_DESKTOP_UPDATE_CHECK=1`): a smoke run must not reach github.com, and an update would
/// put a release build where the development one was.
pub fn update_checks_allowed(debug: bool, asked: bool) -> bool {
    !debug || asked
}

fn update_allowed() -> bool {
    update_checks_allowed(
        cfg!(debug_assertions),
        std::env::var("DODOK_DESKTOP_UPDATE_CHECK").is_ok_and(|value| value == "1"),
    )
}

/// The tray's update line: what the check at launch found, or the plain check.
pub fn update_label(found: Option<&str>) -> String {
    match found {
        Some(version) => format!("업데이트 {version} 설치…"),
        None => "업데이트 확인…".to_string(),
    }
}

/// One check or install at a time: a second click while one runs does nothing.
#[derive(Default)]
pub struct UpdateBusy(AtomicBool);

impl UpdateBusy {
    /// `true` when this caller may go on; it must call `end` afterwards.
    pub fn begin(&self) -> bool {
        !self.0.swap(true, Ordering::SeqCst)
    }

    pub fn end(&self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

async fn find_update<R: Runtime>(app: &AppHandle<R>) -> Result<Option<Update>, String> {
    app.updater_builder()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())
}

fn set_update_label<R: Runtime>(app: &AppHandle<R>, found: Option<&str>) {
    if let Some(items) = app.try_state::<TrayItems<R>>() {
        let _ = items.update.set_text(update_label(found));
    }
}

/// The quiet check at launch: release builds only, and nothing but the menu item changes.
pub fn start_update_check<R: Runtime>(app: &AppHandle<R>) {
    if !update_allowed() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(UPDATE_STARTUP_DELAY);
        if !app.state::<UpdateBusy>().begin() {
            return;
        }
        if let Ok(Some(update)) = tauri::async_runtime::block_on(find_update(&app)) {
            set_update_label(&app, Some(&update.version));
        }
        app.state::<UpdateBusy>().end();
    });
}

fn tell<R: Runtime>(app: &AppHandle<R>, kind: MessageDialogKind, message: String) {
    app.dialog()
        .message(message)
        .title("dodok 업데이트")
        .kind(kind)
        .show(|_| {});
}

/// 「업데이트 확인…」: checks, asks before downloading anything, installs and restarts.
pub fn check_update_now<R: Runtime>(app: &AppHandle<R>) {
    if !update_allowed() {
        tell(
            app,
            MessageDialogKind::Info,
            "개발 빌드는 업데이트를 확인하지 않습니다.".to_string(),
        );
        return;
    }
    if !app.state::<UpdateBusy>().begin() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match find_update(&app).await {
            Ok(Some(update)) => {
                set_update_label(&app, Some(&update.version));
                let ask = format!(
                    "새 판 {} 이 있습니다(지금 {}). 받아서 설치한 뒤 다시 시작할까요?",
                    update.version, update.current_version
                );
                let answer = app.clone();
                app.dialog()
                    .message(ask)
                    .title("dodok 업데이트")
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "설치하고 다시 시작".to_string(),
                        "나중에".to_string(),
                    ))
                    .show(move |yes| {
                        if yes {
                            tauri::async_runtime::spawn(install(answer, update));
                        } else {
                            answer.state::<UpdateBusy>().end();
                        }
                    });
            }
            Ok(None) => {
                tell(
                    &app,
                    MessageDialogKind::Info,
                    format!("최신 판입니다({}).", app.package_info().version),
                );
                app.state::<UpdateBusy>().end();
            }
            Err(e) => {
                tell(
                    &app,
                    MessageDialogKind::Error,
                    format!("업데이트를 확인하지 못했습니다 — {e}"),
                );
                app.state::<UpdateBusy>().end();
            }
        }
    });
}

/// Downloads, checks the signature against the key the app carries and installs; on Windows
/// the installer ends the app itself.
async fn install<R: Runtime>(app: AppHandle<R>, update: Update) {
    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) => app.restart(),
        Err(e) => {
            tell(
                &app,
                MessageDialogKind::Error,
                format!("업데이트를 설치하지 못했습니다 — {e}"),
            );
            app.state::<UpdateBusy>().end();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn badge_count_is_clamped_to_99_and_zero_clears() {
        assert_eq!(badge_count(0), None);
        assert_eq!(badge_count(-3), None);
        assert_eq!(badge_count(1), Some(1));
        assert_eq!(badge_count(99), Some(99));
        assert_eq!(badge_count(100), Some(99));
        assert_eq!(badge_count(i64::MAX), Some(99));
    }

    #[test]
    fn unread_label_counts_up_to_99() {
        assert_eq!(unread_label(0), "안 읽음 없음");
        assert_eq!(unread_label(3), "안 읽음 3");
        assert_eq!(unread_label(99), "안 읽음 99");
        assert_eq!(unread_label(250), "안 읽음 99+");
    }

    #[test]
    fn tray_label_for_runner_state() {
        assert_eq!(runner_label(Some(ServiceState::Running)), "러너: 연결됨");
        assert_eq!(runner_label(Some(ServiceState::Stopped)), "러너: 끊김");
        assert_eq!(
            runner_label(Some(ServiceState::NotRegistered)),
            "러너: 없음"
        );
        assert_eq!(
            runner_label(Some(ServiceState::Unsupported)),
            "러너: 지원 예정"
        );
        assert_eq!(runner_label(None), "러너: 알 수 없음");
    }

    #[test]
    fn menu_ids_round_trip() {
        for item in [
            Item::Open,
            Item::Unread,
            Item::Runner,
            Item::Connect,
            Item::Settings,
            Item::Update,
            Item::Quit,
        ] {
            assert_eq!(Item::from_id(item.id()), Some(item));
        }
        assert_eq!(Item::from_id("quit"), None);
        assert_eq!(Item::from_id("tray:nope"), None);
    }

    #[derive(Default)]
    struct Recorded(RefCell<Vec<&'static str>>);

    impl Actions for Recorded {
        fn open(&self) {
            self.0.borrow_mut().push("open");
        }
        fn connect_runner(&self) {
            self.0.borrow_mut().push("connect");
        }
        fn settings(&self) {
            self.0.borrow_mut().push("settings");
        }
        fn update(&self) {
            self.0.borrow_mut().push("update");
        }
        fn quit(&self) {
            self.0.borrow_mut().push("quit");
        }
    }

    #[test]
    fn each_item_does_its_own() {
        for (item, call) in [
            (Item::Open, Some("open")),
            (Item::Unread, Some("open")),
            (Item::Runner, None),
            (Item::Connect, Some("connect")),
            (Item::Settings, Some("settings")),
            (Item::Update, Some("update")),
            (Item::Quit, Some("quit")),
        ] {
            let actions = Recorded::default();
            act(item, &actions);
            assert_eq!(
                actions.0.into_inner(),
                call.into_iter().collect::<Vec<_>>(),
                "{item:?}"
            );
        }
    }

    #[test]
    fn connect_is_off_on_windows_only() {
        let (text, enabled) = connect_label();
        assert_eq!(enabled, !cfg!(windows));
        assert!(text.starts_with("러너 연결…"));
    }

    #[test]
    fn update_checks_only_in_release_builds_unless_asked() {
        assert!(update_checks_allowed(false, false));
        assert!(update_checks_allowed(false, true));
        assert!(!update_checks_allowed(true, false));
        assert!(update_checks_allowed(true, true));
    }

    #[test]
    fn update_label_names_the_found_version() {
        assert_eq!(update_label(None), "업데이트 확인…");
        assert_eq!(update_label(Some("0.2.0")), "업데이트 0.2.0 설치…");
    }

    #[test]
    fn update_busy_lets_one_at_a_time() {
        let busy = UpdateBusy::default();
        assert!(busy.begin());
        assert!(!busy.begin());
        busy.end();
        assert!(busy.begin());
    }
}
