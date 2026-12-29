//! The tray icon (spec 6.5): 열기, the unread count, the runner's state, 「러너 연결…」, the app
//! settings, 「업데이트 확인…」 and 종료. The web keeps the count and the runner state current
//! (`tray_update`, Task 7). The runs in progress are not shown (plan 「이 계획이 정한 것」).
//!
//! Updates (spec 6.7) are Rust's alone: the check, the download and the install go through
//! `tauri-plugin-updater` here, and the questions are native dialogs, so the server page gets no
//! updater permission. The app looks by itself (src/schedule.rs) and downloads what it finds, but
//! only the menu item changes — no dialog takes the focus on an automatic path (ADR 0008 5.9).
//! Nothing is installed without the native question right before it (`ask_install`), because the
//! install ends the app and what the page has not saved is gone.

use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, Runtime, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Error as UpdateError, Update, UpdaterExt};

use crate::channel::{self, Channel, Found, ListError};
use crate::commands::types::{ServiceState, UpdateState};
use crate::schedule::{self, Schedule};
use crate::{page_update, shortcut, window};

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

/// The plugin waits for good by default; a hung request must not keep 「확인 중」 forever.
pub const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(15);
/// The check's timeout does not reach the download. One that stops halfway (sleep, another
/// network) must end too, or `UpdateBusy` stays taken until the app quits. It bounds the silence,
/// not the whole download — a slow network still finishes.
pub const UPDATE_STALL_TIMEOUT: Duration = Duration::from_secs(60);

/// Debug builds (`pnpm -F @dodok/desktop dev`, the smoke bundles) check only when asked
/// (`DODOK_DESKTOP_UPDATE_CHECK=1`): a smoke run must not reach github.com, and an update would
/// put a release build where the development one was.
pub fn update_checks_allowed(debug: bool, asked: bool) -> bool {
    !debug || asked
}

fn update_allowed<R: Runtime>(_app: &AppHandle<R>) -> bool {
    #[cfg(test)]
    if tests::stage(_app).is_some() {
        return true;
    }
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

/// The tray's update line once the new version is downloaded and waits for a restart.
pub fn downloaded_label(version: &str) -> String {
    format!("업데이트 {version} 설치하고 다시 시작…")
}

/// The tray's update line while the app downloads it by itself.
pub fn downloading_label(version: &str) -> String {
    format!("업데이트 {version} 다운로드 중…")
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum Busy {
    #[default]
    Free,
    /// The app's own check. `asked`: the person clicked meanwhile and gets the answer when it ends.
    Quiet { asked: bool },
    /// The person's: a dialog is open or comes next.
    Asked,
}

/// One check, download or install at a time.
#[derive(Default)]
pub struct UpdateBusy(Mutex<Busy>);

impl UpdateBusy {
    fn take(&self, next: Busy) -> bool {
        let mut busy = self.0.lock().unwrap();
        let free = *busy == Busy::Free;
        if free {
            *busy = next;
        }
        free
    }

    /// The person's click. `true` when this caller may go on; it must call `end` afterwards.
    /// During the app's own check the click is kept, and that check answers it (`end`).
    pub fn begin(&self) -> bool {
        let mut busy = self.0.lock().unwrap();
        match *busy {
            Busy::Free => {
                *busy = Busy::Asked;
                true
            }
            Busy::Quiet { .. } => {
                *busy = Busy::Quiet { asked: true };
                false
            }
            Busy::Asked => false,
        }
    }

    /// The app's own check. `asked`: a click it carries on from the round before.
    fn begin_quietly(&self, asked: bool) -> bool {
        self.take(Busy::Quiet { asked })
    }

    fn is_asked(&self) -> bool {
        *self.0.lock().unwrap() == Busy::Asked
    }

    /// What the person asked for goes on without them (`recheck`).
    fn turn_quiet(&self) {
        *self.0.lock().unwrap() = Busy::Quiet { asked: false };
    }

    /// `true`: the person clicked during the app's own check and waits for an answer.
    pub fn end(&self) -> bool {
        std::mem::take(&mut *self.0.lock().unwrap()) == Busy::Quiet { asked: true }
    }
}

/// An update and its package.
type Package = (Update, Vec<u8>);

/// A downloaded update (its signature checked), which waits for the person: the next click on the
/// menu item asks about the install right away.
#[derive(Default)]
pub struct Downloaded(Mutex<Option<Found<Package>>>);

impl Downloaded {
    fn holds(&self, channel: Channel, version: &str) -> bool {
        let held = self.0.lock().unwrap();
        held.as_ref()
            .is_some_and(|found| found.channel == channel && found.item.0.version == version)
    }

    fn put(&self, found: Option<Found<Package>>) {
        *self.0.lock().unwrap() = found;
    }
}

/// Whether the app downloads what it finds by itself. The package waits in memory: a few
/// megabytes on macOS and Windows, but the AppImage carries its libraries (86 MB in 0.2.0).
const DOWNLOADS_AHEAD: bool = !cfg!(target_os = "linux");

fn downloads_ahead<R: Runtime>(_app: &AppHandle<R>) -> bool {
    #[cfg(test)]
    if let Some(stage) = tests::stage(_app) {
        return stage.downloads_ahead;
    }
    DOWNLOADS_AHEAD
}

/// The setting 「자동으로 업데이트 확인 및 다운로드」, read right before each step it covers.
fn updates_by_itself<R: Runtime>(app: &AppHandle<R>) -> bool {
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.by_itself();
    }
    shortcut::load(app).update_check
}

/// `endpoint` only in the tests; the app asks the address in `tauri.conf.json`.
async fn find_update_at<R: Runtime>(
    app: &AppHandle<R>,
    endpoint: Option<Url>,
    stall: Duration,
) -> Result<Option<Update>, UpdateError> {
    let mut builder = app
        .updater_builder()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .configure_client(move |client| {
            client
                .connect_timeout(UPDATE_CHECK_TIMEOUT)
                .read_timeout(stall)
        });
    if let Some(endpoint) = endpoint {
        builder = builder.endpoints(vec![endpoint])?;
    }
    builder.build()?.check().await
}

/// Why a check ended without an answer.
#[derive(Debug)]
enum CheckError {
    /// The preview channel's release list.
    List(ListError),
    Update(UpdateError),
}

impl CheckError {
    fn hint(&self) -> &'static str {
        match self {
            CheckError::List(ListError::Unreachable(_)) => NETWORK_HINT,
            CheckError::List(ListError::Refused(_)) => LATER_HINT,
            CheckError::Update(e) => update_failure_hint(e),
        }
    }

    fn for_log(&self) -> String {
        match self {
            CheckError::List(ListError::Unreachable(e) | ListError::Refused(e)) => e.clone(),
            CheckError::Update(e) => update_error_for_log(e),
        }
    }
}

/// The channel is read here, right before the check. A preview page without a desktop release
/// falls back to the stable address.
async fn find_update<R: Runtime>(app: &AppHandle<R>) -> Result<Option<Found<Update>>, CheckError> {
    let channel = current_channel(app);
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.find(app, channel).await;
    }
    let endpoint = match channel {
        Channel::Stable => None,
        Channel::Preview => tauri::async_runtime::spawn_blocking(|| {
            channel::preview_manifest(channel::RELEASES_API, UPDATE_CHECK_TIMEOUT)
        })
        .await
        .map_err(|e| CheckError::List(ListError::Refused(e.to_string())))?
        .map_err(CheckError::List)?,
    };
    let update = find_update_at(app, endpoint, UPDATE_STALL_TIMEOUT)
        .await
        .map_err(CheckError::Update)?;
    Ok(update.map(|item| Found { channel, item }))
}

fn current_channel<R: Runtime>(app: &AppHandle<R>) -> Channel {
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.channel();
    }
    shortcut::load(app).update_channel
}

/// What the person can do about a failed check, download or install. The error's own words go to
/// the log only (`log_update_error`).
pub fn update_failure_hint(error: &UpdateError) -> &'static str {
    use std::io::ErrorKind;
    match error {
        UpdateError::ReleaseNotFound => {
            "업데이트 정보를 찾지 못했습니다. 릴리스 페이지(github.com/jang2162/dodok.chat/releases)에서 직접 받을 수 있습니다."
        }
        UpdateError::Minisign(_)
        | UpdateError::Base64(_)
        | UpdateError::SignatureUtf8(_)
        | UpdateError::SignedVersionMismatch { .. }
        | UpdateError::MissingSignedVersion => {
            "받은 파일의 서명이 맞지 않아 설치하지 않았습니다. 현재 버전은 그대로 사용할 수 있습니다."
        }
        UpdateError::TargetNotFound(_)
        | UpdateError::TargetsNotFound(_)
        | UpdateError::UnsupportedArch
        | UpdateError::UnsupportedOs => "이 컴퓨터에 맞는 업데이트 파일이 없습니다.",
        // A quarantined app opened from the disk image or 「다운로드」 runs on a read-only mount.
        UpdateError::TempDirNotOnSameMountPoint => MOVE_APP_HINT,
        UpdateError::Io(e) if e.kind() == ErrorKind::ReadOnlyFilesystem => MOVE_APP_HINT,
        UpdateError::Io(e) if e.kind() == ErrorKind::PermissionDenied => {
            "앱 파일을 변경할 권한이 없습니다. 앱을 설치한 계정으로 다시 시도하세요."
        }
        UpdateError::Io(e) if e.kind() == ErrorKind::StorageFull => {
            "디스크 공간이 부족합니다. 공간을 비우고 다시 시도하세요."
        }
        UpdateError::PreviousAppNotRestored(_) => {
            "앱 파일을 되돌리지 못했습니다. 릴리스 페이지(github.com/jang2162/dodok.chat/releases)에서 받아 다시 설치하세요."
        }
        UpdateError::AuthenticationFailed => "관리자 확인이 취소되었습니다. 다시 시도하세요.",
        UpdateError::Reqwest(_) | UpdateError::Network(_) => NETWORK_HINT,
        _ => LATER_HINT,
    }
}

const NETWORK_HINT: &str = "네트워크를 확인하고 다시 시도하세요.";
const LATER_HINT: &str = "잠시 뒤 다시 시도하세요.";

const MOVE_APP_HINT: &str = "앱을 「응용 프로그램」 폴더로 이동해 다시 연 뒤 시도하세요.";

/// The error as it goes to the log. Paths can carry the person's account name, so file errors
/// are named by kind only.
fn update_error_for_log(error: &UpdateError) -> String {
    match error {
        UpdateError::Io(e) => format!("file error ({:?})", e.kind()),
        UpdateError::PreviousAppNotRestored(_) => "previous app not restored".to_string(),
        other => other.to_string(),
    }
}

fn log_update_error(step: &str, error: &CheckError) {
    eprintln!("dodok: update {step} failed: {}", error.for_log());
}

/// What the app knows about its update. The menu item and the page show the same.
enum Line<'a> {
    Nothing,
    /// The person installs it from the tray, which downloads it first.
    Found(&'a str),
    Downloading(&'a str),
    Ready(&'a str),
}

fn show_update<R: Runtime>(app: &AppHandle<R>, line: Line) {
    let (text, page) = match line {
        Line::Nothing => (update_label(None), None),
        Line::Found(version) => (update_label(Some(version)), Some((version, false))),
        // Nothing to do about it yet.
        Line::Downloading(version) => (downloading_label(version), None),
        Line::Ready(version) => (downloaded_label(version), Some((version, true))),
    };
    let page = page.map(|(version, ready)| UpdateState {
        version: version.to_string(),
        ready,
    });
    page_update::announce(app, page);
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.menu(text);
    }
    if let Some(items) = app.try_state::<TrayItems<R>>() {
        let _ = items.update.set_text(text);
    }
}

/// Looks for updates as long as the app runs: release builds only, and nothing but the menu item
/// changes. While the setting is off or something else is under way, a due check waits.
pub fn start_update_check<R: Runtime>(app: &AppHandle<R>) {
    if !update_allowed(app) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let mut schedule = Schedule::new(SystemTime::now());
        loop {
            if let Some(wait) = schedule.wait(SystemTime::now()) {
                std::thread::sleep(wait);
            } else if updates_by_itself(&app) && app.state::<UpdateBusy>().begin_quietly(false) {
                let answered = tauri::async_runtime::block_on(check_quietly(&app));
                schedule.done(SystemTime::now(), answered);
            } else {
                std::thread::sleep(schedule::TICK);
            }
        }
    });
}

/// Checks, downloads and only renames the menu item. The caller took `UpdateBusy` quietly; it is
/// given back here. A channel picked meanwhile starts it over. Returns whether it got through: a
/// failed check or download is tried again soon, not at the next regular check.
async fn check_quietly<R: Runtime>(app: &AppHandle<R>) -> bool {
    loop {
        let channel = current_channel(app);
        let result = find_update(app).await;
        let done = match result {
            Ok(Some(found)) => download_quietly(app, found).await,
            Ok(None) => {
                app.state::<Downloaded>().put(None);
                show_update(app, Line::Nothing);
                true
            }
            // What an earlier check found still stands.
            Err(e) => {
                log_update_error("check", &e);
                false
            }
        };
        let asked = app.state::<UpdateBusy>().end();
        if channel != current_channel(app) && app.state::<UpdateBusy>().begin_quietly(asked) {
            // The new channel's check may fail, and would leave the old channel's version there.
            show_update(app, Line::Nothing);
            continue;
        }
        if asked {
            check_update_now(app);
        }
        return done;
    }
}

/// Keeps the package for the person's click. One already kept is not downloaded again; a newer
/// one takes its place. `false`: the download failed.
async fn download_quietly<R: Runtime>(app: &AppHandle<R>, found: Found<Update>) -> bool {
    let Found { channel, item } = found;
    let version = item.version.clone();
    let held = app.state::<Downloaded>();
    if held.holds(channel, &version) {
        show_update(app, Line::Ready(&version));
        return true;
    }
    held.put(None);
    let mut done = true;
    if downloads_ahead(app) && updates_by_itself(app) && channel == current_channel(app) {
        show_update(app, Line::Downloading(&version));
        match fetch(app, &item).await {
            // Switched off or on another channel meanwhile: it is not kept.
            Ok(bytes) if updates_by_itself(app) && channel == current_channel(app) => {
                held.put(Some(Found {
                    channel,
                    item: (item, bytes),
                }));
                show_update(app, Line::Ready(&version));
                return true;
            }
            Ok(_) => {}
            Err(e) => {
                log_update_error("download", &CheckError::Update(e));
                done = false;
            }
        }
    }
    show_update(app, Line::Found(&version));
    done
}

/// The person picked another channel: what was downloaded on the old one is dropped, and the new
/// one is checked quietly. A check or a download still running notices by itself (`still_wanted`).
pub fn channel_changed<R: Runtime>(app: &AppHandle<R>) {
    app.state::<Downloaded>().put(None);
    show_update(app, Line::Nothing);
    if !app.state::<UpdateBusy>().begin_quietly(false) {
        return;
    }
    recheck(app, false);
}

/// Checks the channel the person is on now. `asked`: the person waits for an answer, so the result
/// is told; otherwise only the menu item changes. The caller holds `UpdateBusy`.
fn recheck<R: Runtime>(app: &AppHandle<R>, asked: bool) {
    show_update(app, Line::Nothing);
    if !update_allowed(app) {
        app.state::<UpdateBusy>().end();
        return;
    }
    let app = app.clone();
    if asked {
        tauri::async_runtime::spawn(check_asked(app));
    } else {
        app.state::<UpdateBusy>().turn_quiet();
        tauri::async_runtime::spawn(async move { check_quietly(&app).await });
    }
}

/// Ends a check, download or install that found nothing or failed on `channel`, and tells the
/// result. When the person picked another channel meanwhile, that one is checked instead.
/// `UpdateBusy` is given back before the comparison: a channel picked after it checks by itself.
fn finish<R: Runtime>(
    app: &AppHandle<R>,
    channel: Channel,
    kind: MessageDialogKind,
    message: String,
) {
    app.state::<UpdateBusy>().end();
    if channel == current_channel(app) {
        tell(app, kind, message);
    } else if app.state::<UpdateBusy>().begin() {
        recheck(app, true);
    }
}

/// `None` when the person picked another channel since: that one is checked instead (`asked`:
/// see `recheck`).
fn still_wanted<R: Runtime, T>(
    app: &AppHandle<R>,
    found: Found<T>,
    asked: bool,
) -> Option<Found<T>> {
    let channel = current_channel(app);
    match found.on(channel) {
        Some(item) => Some(Found { channel, item }),
        None => {
            recheck(app, asked);
            None
        }
    }
}

fn tell<R: Runtime>(app: &AppHandle<R>, kind: MessageDialogKind, message: String) {
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.dialog(message);
    }
    app.dialog()
        .message(message)
        .title("dodok 업데이트")
        .kind(kind)
        .show(|_| {});
}

fn ask<R: Runtime>(
    app: &AppHandle<R>,
    message: String,
    yes: &str,
    answer: impl FnOnce(bool) + Send + 'static,
) {
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        stage.dialog(message);
        // No answer left: the dialog stays open.
        if let Some(yes) = stage.next_answer() {
            answer(yes);
        }
        return;
    }
    app.dialog()
        .message(message)
        .title("dodok 업데이트")
        .buttons(MessageDialogButtons::OkCancelCustom(
            yes.to_string(),
            "나중에".to_string(),
        ))
        .show(answer);
}

/// 「업데이트 확인…」: checks, asks, downloads, asks again, installs and restarts.
pub fn check_update_now<R: Runtime>(app: &AppHandle<R>) {
    if !update_allowed(app) {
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
    let downloaded = app.state::<Downloaded>().0.lock().unwrap().take();
    if let Some(found) = downloaded {
        ask_install(app, found);
        return;
    }
    tauri::async_runtime::spawn(check_asked(app));
}

/// For the page (src/page_update.rs). Only about what is downloaded and checked on the channel the
/// person is on: it never starts a check or a download, and it is not kept for later when
/// something else is under way. Returns whether a question is open now.
pub fn ask_about_downloaded<R: Runtime>(app: &AppHandle<R>) -> bool {
    let downloaded = app.state::<Downloaded>();
    let channel = current_channel(app);
    let there = |found: &Found<Package>| found.channel == channel;
    // While a question is open the package is with it, not here.
    if app.state::<UpdateBusy>().is_asked() {
        return true;
    }
    if !downloaded.0.lock().unwrap().as_ref().is_some_and(there)
        || !app.state::<UpdateBusy>().take(Busy::Asked)
    {
        return false;
    }
    let found = downloaded.0.lock().unwrap().take();
    match found {
        Some(found) => {
            ask_install(app.clone(), found);
            true
        }
        // Another channel was picked in between.
        None => {
            app.state::<UpdateBusy>().end();
            false
        }
    }
}

/// The caller took `UpdateBusy`.
async fn check_asked<R: Runtime>(app: AppHandle<R>) {
    let channel = current_channel(&app);
    match find_update(&app).await {
        Ok(Some(found)) => {
            let Some(found) = still_wanted(&app, found, true) else {
                return;
            };
            let update = &found.item;
            show_update(&app, Line::Found(&update.version));
            let message = format!(
                "새 버전 {}이 있습니다(현재 {}). 다운로드할까요? 설치하기 전에 다시 묻습니다.",
                update.version, update.current_version
            );
            let answer = app.clone();
            ask(&app, message, "다운로드", move |yes| {
                if yes {
                    tauri::async_runtime::spawn(download(answer, found));
                } else if still_wanted(&answer, found, false).is_some() {
                    answer.state::<UpdateBusy>().end();
                }
            });
        }
        Ok(None) => {
            show_update(&app, Line::Nothing);
            finish(
                &app,
                channel,
                MessageDialogKind::Info,
                format!("최신 버전입니다({}).", app.package_info().version),
            )
        }
        Err(e) => fail(&app, channel, "check", "업데이트를 확인하지 못했습니다", &e),
    }
}

fn fail<R: Runtime>(
    app: &AppHandle<R>,
    channel: Channel,
    step: &str,
    what: &str,
    error: &CheckError,
) {
    log_update_error(step, error);
    let message = format!("{what} — {}", error.hint());
    finish(app, channel, MessageDialogKind::Error, message);
}

async fn fetch<R: Runtime>(_app: &AppHandle<R>, update: &Update) -> Result<Vec<u8>, UpdateError> {
    #[cfg(test)]
    if let Some(stage) = tests::stage(_app) {
        return stage.download(_app);
    }
    update.download(|_, _| {}, || {}).await
}

/// Downloads and checks the signature against the key the app carries.
async fn download<R: Runtime>(app: AppHandle<R>, found: Found<Update>) {
    let Some(Found { channel, item }) = still_wanted(&app, found, true) else {
        return;
    };
    match fetch(&app, &item).await {
        Ok(bytes) => ask_install(
            app,
            Found {
                channel,
                item: (item, bytes),
            },
        ),
        Err(e) => fail(
            &app,
            channel,
            "download",
            "업데이트를 다운로드하지 못했습니다",
            &CheckError::Update(e),
        ),
    }
}

/// The restart asks nothing of the page (no `beforeunload`), so the person is asked here, when
/// the download is done and not minutes before.
fn ask_install<R: Runtime>(app: AppHandle<R>, found: Found<Package>) {
    let Some(found) = still_wanted(&app, found, true) else {
        return;
    };
    let message = format!(
        "새 버전 {}을 설치하고 다시 시작할까요? 작성 중인 글처럼 저장하지 않은 것은 사라집니다.",
        found.item.0.version
    );
    let answer = app.clone();
    ask(&app, message, "설치하고 다시 시작", move |yes| {
        let Some(found) = still_wanted(&answer, found, yes) else {
            return;
        };
        if yes {
            let (update, bytes) = found.item;
            install(&answer, found.channel, &update, bytes);
        } else {
            show_update(&answer, Line::Ready(&found.item.0.version));
            page_update::put_off(&answer, Instant::now());
            answer.state::<Downloaded>().put(Some(found));
            answer.state::<UpdateBusy>().end();
        }
    });
}

/// On Windows the installer ends the app itself.
fn install<R: Runtime>(app: &AppHandle<R>, channel: Channel, update: &Update, bytes: Vec<u8>) {
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.install(&update.version);
    }
    match update.install(bytes) {
        Ok(()) => window::restart_shown(app),
        Err(e) => {
            // The package is used up: the next click downloads it again.
            show_update(app, Line::Found(&update.version));
            fail(
                app,
                channel,
                "install",
                "업데이트를 설치하지 못했습니다",
                &CheckError::Update(e),
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::sync::atomic::Ordering;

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
        assert_eq!(
            downloaded_label("0.2.0"),
            "업데이트 0.2.0 설치하고 다시 시작…"
        );
        assert_eq!(downloading_label("0.2.0"), "업데이트 0.2.0 다운로드 중…");
    }

    #[test]
    fn update_busy_lets_one_at_a_time() {
        let busy = UpdateBusy::default();
        assert!(busy.begin());
        assert!(!busy.begin());
        assert!(!busy.end());
        assert!(busy.begin_quietly(false));
        assert!(!busy.begin_quietly(false));
        assert!(!busy.end());
        assert!(busy.begin_quietly(false));
        assert!(!busy.begin());
        assert!(busy.end());
        assert!(busy.begin());
    }

    #[test]
    fn a_failed_update_says_what_to_do() {
        use std::io::{Error, ErrorKind};
        let hint = |e: UpdateError| update_failure_hint(&e);
        assert!(hint(UpdateError::ReleaseNotFound).contains("릴리스 페이지"));
        assert!(hint(UpdateError::MissingSignedVersion).contains("서명이 맞지 않아"));
        assert!(hint(UpdateError::SignedVersionMismatch {
            signed: "0.1.0".into(),
            announced: "0.2.0".into(),
        })
        .contains("서명이 맞지 않아"));
        assert!(
            hint(UpdateError::TargetsNotFound(vec![])).contains("맞는 업데이트 파일이 없습니다")
        );
        assert!(hint(UpdateError::Network("503".into())).contains("네트워크"));
        let io = |kind| UpdateError::Io(Error::from(kind));
        assert_eq!(hint(io(ErrorKind::ReadOnlyFilesystem)), MOVE_APP_HINT);
        assert_eq!(hint(UpdateError::TempDirNotOnSameMountPoint), MOVE_APP_HINT);
        assert!(hint(io(ErrorKind::PermissionDenied)).contains("권한"));
        assert!(hint(io(ErrorKind::Other)).contains("다시 시도"));
    }

    #[test]
    fn the_log_names_file_errors_without_their_paths() {
        let path = "/Users/someone/dodok.app";
        for error in [
            UpdateError::Io(std::io::Error::other(path)),
            UpdateError::PreviousAppNotRestored(path.into()),
        ] {
            assert!(!update_error_for_log(&error).contains("someone"));
        }
        assert!(update_error_for_log(&UpdateError::Network("503".into())).contains("503"));
    }

    /// Answers `latest.json`, then sends the start of the package and goes silent.
    fn stalling_server() -> Url {
        server("99.0.0")
    }

    fn server(version: &'static str) -> Url {
        serve(version, 1000)
    }

    fn whole_server(version: &'static str) -> Url {
        serve(version, "start".len())
    }

    /// `length`: what the package's answer promises; `start` is what comes.
    fn serve(version: &'static str, length: usize) -> Url {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let endpoint = Url::parse(&format!("{base}/latest.json")).unwrap();
        std::thread::spawn(move || {
            let mut open = Vec::new();
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
                let request = lines.next().unwrap().unwrap();
                while lines
                    .next()
                    .is_some_and(|line| !line.unwrap_or_default().is_empty())
                {}
                if request.contains("latest.json") {
                    let body = serde_json::json!({
                        "version": version,
                        "url": format!("{base}/package"),
                        "signature": "x",
                    })
                    .to_string();
                    write!(
                        stream,
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .unwrap();
                } else {
                    stream
                        .write_all(
                            format!("HTTP/1.1 200 OK\r\ncontent-length: {length}\r\n\r\nstart")
                                .as_bytes(),
                        )
                        .unwrap();
                    open.push(stream);
                }
            }
        });
        endpoint
    }

    /// It reads no settings file: the mock app has the real app's identifier.
    #[test]
    fn another_channel_drops_the_downloaded_update() {
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .manage(UpdateBusy::default())
            .manage(Downloaded::default())
            .build(crate::context())
            .unwrap();
        let handle = app.handle();
        let update = tauri::async_runtime::block_on(find_update_at(
            handle,
            Some(stalling_server()),
            UPDATE_STALL_TIMEOUT,
        ))
        .unwrap()
        .unwrap();
        *app.state::<Downloaded>().0.lock().unwrap() = Some(Found {
            channel: Channel::Preview,
            item: (update, Vec::new()),
        });
        channel_changed(handle);
        assert!(app.state::<Downloaded>().0.lock().unwrap().is_none());
        // A debug build does not check, and the next click may.
        assert!(app.state::<UpdateBusy>().begin());
    }

    #[test]
    fn the_release_list_says_what_to_do() {
        let hint = |e| CheckError::List(e).hint();
        assert_eq!(hint(ListError::Unreachable("dns".into())), NETWORK_HINT);
        assert_eq!(hint(ListError::Refused("403".into())), LATER_HINT);
    }

    #[test]
    fn a_download_that_stops_halfway_ends() {
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(crate::context())
            .unwrap();
        let endpoint = stalling_server();
        let (done, result) = std::sync::mpsc::channel();
        let handle = app.handle().clone();
        tauri::async_runtime::spawn(async move {
            let update = find_update_at(&handle, Some(endpoint), Duration::from_millis(300))
                .await
                .unwrap()
                .unwrap();
            let received = std::sync::atomic::AtomicUsize::new(0);
            let ended = update
                .download(
                    |n, _| {
                        received.fetch_add(n, Ordering::SeqCst);
                    },
                    || {},
                )
                .await;
            let _ = done.send((ended.is_err(), received.into_inner()));
        });
        let ended = result.recv_timeout(Duration::from_secs(10));
        assert_eq!(ended, Ok((true, "start".len())));
    }

    /// Stands in for the settings file, the two release addresses, the package, the menu and the
    /// dialogs, so the update flow runs as it is. The mock app has the real app's identifier: its
    /// settings file must not be read.
    pub(super) struct Stage {
        channel: Mutex<Channel>,
        stable: Mutex<Offer>,
        preview: Offer,
        /// `false`: the download fails.
        package: bool,
        pub(super) downloads_ahead: bool,
        by_itself: Mutex<bool>,
        /// What the person does, and during which step.
        act: Mutex<Option<(Step, Act)>>,
        answers: Mutex<Vec<bool>>,
        menu: Mutex<String>,
        dialogs: Mutex<Vec<String>>,
        downloads: Mutex<usize>,
        installed: Mutex<Vec<String>>,
    }

    impl Default for Stage {
        fn default() -> Self {
            Self {
                channel: Mutex::new(Channel::Stable),
                stable: Mutex::new(Offer::Version("98.0.0")),
                preview: Offer::Version("99.0.0"),
                package: true,
                downloads_ahead: true,
                by_itself: Mutex::new(true),
                act: Mutex::default(),
                answers: Mutex::default(),
                menu: Mutex::new(update_label(None)),
                dialogs: Mutex::default(),
                downloads: Mutex::default(),
                installed: Mutex::default(),
            }
        }
    }

    #[derive(Clone, Copy)]
    enum Act {
        PickPreview,
        SwitchOff,
        Click,
    }

    #[derive(Clone, Copy)]
    enum Offer {
        Version(&'static str),
        Latest,
        Broken,
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Step {
        Check,
        Download,
    }

    pub(super) fn stage<R: Runtime>(app: &AppHandle<R>) -> Option<tauri::State<'_, Stage>> {
        app.try_state::<Stage>()
    }

    impl Stage {
        pub(super) fn channel(&self) -> Channel {
            *self.channel.lock().unwrap()
        }

        pub(super) async fn find<R: Runtime>(
            &self,
            app: &AppHandle<R>,
            channel: Channel,
        ) -> Result<Option<Found<Update>>, CheckError> {
            let offer = match channel {
                Channel::Stable => *self.stable.lock().unwrap(),
                Channel::Preview => self.preview,
            };
            let found = match offer {
                Offer::Version(version) => {
                    find_update_at(app, Some(server(version)), UPDATE_STALL_TIMEOUT)
                        .await
                        .map_err(CheckError::Update)
                }
                Offer::Latest => Ok(None),
                Offer::Broken => Err(CheckError::Update(UpdateError::Network("503".into()))),
            };
            self.act_during(app, Step::Check);
            Ok(found?.map(|item| Found { channel, item }))
        }

        pub(super) fn download<R: Runtime>(
            &self,
            app: &AppHandle<R>,
        ) -> Result<Vec<u8>, UpdateError> {
            *self.downloads.lock().unwrap() += 1;
            self.act_during(app, Step::Download);
            if self.package {
                Ok(Vec::new())
            } else {
                Err(UpdateError::Network("503".into()))
            }
        }

        fn act_during<R: Runtime>(&self, app: &AppHandle<R>, step: Step) {
            let due = self.act.lock().unwrap().take_if(|(s, _)| *s == step);
            match due {
                Some((_, Act::PickPreview)) => {
                    *self.channel.lock().unwrap() = Channel::Preview;
                    channel_changed(app);
                }
                Some((_, Act::SwitchOff)) => *self.by_itself.lock().unwrap() = false,
                Some((_, Act::Click)) => check_update_now(app),
                None => {}
            }
        }

        pub(super) fn by_itself(&self) -> bool {
            *self.by_itself.lock().unwrap()
        }

        pub(super) fn install(&self, version: &str) {
            self.installed.lock().unwrap().push(version.to_string());
        }

        pub(super) fn menu(&self, text: String) {
            *self.menu.lock().unwrap() = text;
        }

        pub(super) fn dialog(&self, message: String) {
            self.dialogs.lock().unwrap().push(message);
        }

        pub(super) fn next_answer(&self) -> Option<bool> {
            self.answers.lock().unwrap().pop()
        }
    }

    fn staged(stage: Stage) -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .manage(UpdateBusy::default())
            .manage(Downloaded::default())
            .manage(page_update::Shown::default())
            .manage(page_update::PutOff::default())
            .manage(stage)
            .build(crate::context())
            .unwrap()
    }

    /// The app's own check, to its end.
    fn check_by_itself(app: &tauri::App<tauri::test::MockRuntime>) -> bool {
        assert!(app.state::<UpdateBusy>().begin_quietly(false));
        tauri::async_runtime::block_on(check_quietly(app.handle()))
    }

    fn menu_of(app: &tauri::App<tauri::test::MockRuntime>) -> String {
        app.state::<Stage>().menu.lock().unwrap().clone()
    }

    fn dialogs_of(app: &tauri::App<tauri::test::MockRuntime>) -> Vec<String> {
        app.state::<Stage>().dialogs.lock().unwrap().clone()
    }

    fn installed_of(app: &tauri::App<tauri::test::MockRuntime>) -> Vec<String> {
        app.state::<Stage>().installed.lock().unwrap().clone()
    }

    #[test]
    fn a_found_version_is_downloaded_once_and_waits_without_a_dialog() {
        let app = staged(Stage::default());
        let downloads = || *app.state::<Stage>().downloads.lock().unwrap();
        for _ in 0..3 {
            assert!(check_by_itself(&app));
            assert_eq!(menu_of(&app), downloaded_label("98.0.0"));
            assert_eq!(downloads(), 1);
        }
        // A failed check does not drop what is there; a newer version takes its place.
        let stable = |offer| *app.state::<Stage>().stable.lock().unwrap() = offer;
        stable(Offer::Broken);
        assert!(!check_by_itself(&app));
        assert!(app.state::<Downloaded>().holds(Channel::Stable, "98.0.0"));
        assert_eq!(menu_of(&app), downloaded_label("98.0.0"));
        stable(Offer::Version("98.0.1"));
        assert!(check_by_itself(&app));
        assert!(app.state::<Downloaded>().holds(Channel::Stable, "98.0.1"));
        assert_eq!(
            (downloads(), menu_of(&app)),
            (2, downloaded_label("98.0.1"))
        );
        // Taken back by its release.
        stable(Offer::Latest);
        assert!(check_by_itself(&app));
        assert!(app.state::<Downloaded>().0.lock().unwrap().is_none());
        assert_eq!(menu_of(&app), update_label(None));
        assert!(dialogs_of(&app).is_empty());
        assert!(installed_of(&app).is_empty());
    }

    #[test]
    fn what_is_not_downloaded_ahead_is_only_named() {
        for stage in [
            Stage {
                downloads_ahead: false,
                ..Stage::default()
            },
            Stage {
                by_itself: Mutex::new(false),
                ..Stage::default()
            },
            Stage {
                act: Mutex::new(Some((Step::Download, Act::SwitchOff))),
                ..Stage::default()
            },
        ] {
            let app = staged(stage);
            assert!(check_by_itself(&app));
            assert!(app.state::<Downloaded>().0.lock().unwrap().is_none());
            assert_eq!(menu_of(&app), update_label(Some("98.0.0")));
            assert!(dialogs_of(&app).is_empty());
        }
    }

    /// Tried again soon (`Schedule::done`), and named meanwhile.
    #[test]
    fn a_failed_quiet_download_is_not_done() {
        let app = staged(Stage {
            package: false,
            ..Stage::default()
        });
        assert!(!check_by_itself(&app));
        assert!(app.state::<Downloaded>().0.lock().unwrap().is_none());
        assert_eq!(page_of(&app), Some(("98.0.0".into(), false)));
        assert!(dialogs_of(&app).is_empty());
    }

    /// The new channel's check fails: nothing of the old channel is left to click.
    #[test]
    fn a_channel_that_cannot_be_checked_shows_no_old_version() {
        for step in [Step::Check, Step::Download] {
            let app = staged(Stage {
                preview: Offer::Broken,
                act: Mutex::new(Some((step, Act::PickPreview))),
                ..Stage::default()
            });
            assert!(!check_by_itself(&app));
            assert_eq!((menu_of(&app), page_of(&app)), (update_label(None), None));
        }
    }

    /// The release was taken back after the version was shown.
    #[test]
    fn the_newest_version_leaves_no_older_offer() {
        let app = staged(Stage {
            downloads_ahead: false,
            ..Stage::default()
        });
        check_by_itself(&app);
        *app.state::<Stage>().stable.lock().unwrap() = Offer::Latest;
        assert!(app.state::<UpdateBusy>().begin());
        tauri::async_runtime::block_on(check_asked(app.handle().clone()));
        assert!(dialogs_of(&app)[0].starts_with("최신 버전입니다"));
        assert_eq!((menu_of(&app), page_of(&app)), (update_label(None), None));
    }

    /// The whole package arrives, but its signature is not the release key's.
    #[test]
    fn a_package_with_a_wrong_signature_is_not_handed_over() {
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(crate::context())
            .unwrap();
        let result = tauri::async_runtime::block_on(async {
            let endpoint = whole_server("99.0.0");
            let update = find_update_at(app.handle(), Some(endpoint), UPDATE_STALL_TIMEOUT)
                .await
                .unwrap()
                .unwrap();
            fetch(app.handle(), &update).await
        });
        let error = result.expect_err("handed over");
        assert!(update_failure_hint(&error).contains("서명"), "{error:?}");
    }

    #[test]
    fn a_channel_picked_during_the_quiet_download_drops_it() {
        for step in [Step::Check, Step::Download] {
            let app = staged(Stage {
                act: Mutex::new(Some((step, Act::PickPreview))),
                ..Stage::default()
            });
            assert!(check_by_itself(&app));
            assert!(app.state::<Downloaded>().holds(Channel::Preview, "99.0.0"));
            assert_eq!(menu_of(&app), downloaded_label("99.0.0"));
            assert!(dialogs_of(&app).is_empty());
            assert!(app.state::<UpdateBusy>().begin());
        }
    }

    /// The click is not lost: the answer comes when the app's own check is done, once.
    #[test]
    fn a_click_during_the_quiet_check_is_answered_at_its_end() {
        for step in [Step::Check, Step::Download] {
            let app = staged(Stage {
                act: Mutex::new(Some((step, Act::Click))),
                ..Stage::default()
            });
            check_by_itself(&app);
            let dialogs = dialogs_of(&app);
            assert_eq!(dialogs.len(), 1, "{dialogs:?}");
            assert!(dialogs[0].starts_with("새 버전 98.0.0을 설치하고 다시 시작할까요?"));
        }
    }

    /// The only way to `install` is a yes to the question right before it.
    #[test]
    fn nothing_is_installed_without_a_yes() {
        for (answer, installed) in [
            (None, vec![]),
            (Some(false), vec![]),
            (Some(true), vec!["98.0.0"]),
        ] {
            let app = staged(Stage {
                answers: Mutex::new(answer.into_iter().collect()),
                ..Stage::default()
            });
            check_by_itself(&app);
            check_update_now(app.handle());
            assert_eq!(dialogs_of(&app).len(), 1);
            assert_eq!(installed_of(&app), installed);
            if answer == Some(false) {
                assert!(app.state::<Downloaded>().holds(Channel::Stable, "98.0.0"));
                assert!(app.state::<UpdateBusy>().begin());
            }
        }
    }

    fn page_of(app: &tauri::App<tauri::test::MockRuntime>) -> Option<(String, bool)> {
        page_update::state(app.handle()).map(|s| (s.version, s.ready))
    }

    fn page_asks(app: &tauri::App<tauri::test::MockRuntime>, in_front: bool, now: Instant) -> bool {
        page_update::ask(app.handle(), in_front, now)
    }

    /// The page asks about a checked package only: it starts no check and no download.
    #[test]
    fn the_page_cannot_ask_about_what_is_not_downloaded() {
        let app = staged(Stage {
            downloads_ahead: false,
            answers: Mutex::new(vec![true; 9]),
            ..Stage::default()
        });
        page_asks(&app, true, Instant::now());
        assert_eq!(page_of(&app), None);
        check_by_itself(&app);
        assert_eq!(page_of(&app), Some(("98.0.0".into(), false)));
        page_asks(&app, true, Instant::now());
        std::thread::sleep(Duration::from_millis(200));
        assert!(dialogs_of(&app).is_empty());
        assert_eq!(*app.state::<Stage>().downloads.lock().unwrap(), 0);
        assert!(app.state::<UpdateBusy>().begin());
    }

    #[test]
    fn the_page_opens_the_question_and_the_person_answers_it() {
        for (answer, installed) in [(None, vec![]), (Some(true), vec!["98.0.0"])] {
            let app = staged(Stage {
                answers: Mutex::new(answer.into_iter().collect()),
                ..Stage::default()
            });
            check_by_itself(&app);
            assert_eq!(page_of(&app), Some(("98.0.0".into(), true)));
            assert!(!page_asks(&app, false, Instant::now()));
            assert!(dialogs_of(&app).is_empty(), "a window nobody sees");
            // The first question is still open: asking again does nothing, then or later.
            for _ in 0..3 {
                assert!(page_asks(&app, true, Instant::now()));
            }
            let dialogs = dialogs_of(&app);
            assert_eq!(dialogs.len(), 1, "{dialogs:?}");
            assert!(dialogs[0].starts_with("새 버전 98.0.0을 설치하고 다시 시작할까요?"));
            assert_eq!(installed_of(&app), installed);
        }
    }

    #[test]
    fn after_later_the_page_waits_and_the_tray_does_not() {
        let app = staged(Stage {
            answers: Mutex::new(vec![false; 3]),
            ..Stage::default()
        });
        check_by_itself(&app);
        let start = Instant::now();
        assert!(page_asks(&app, true, start));
        assert!(!page_asks(&app, true, Instant::now()));
        assert!(!page_asks(
            &app,
            true,
            start + page_update::QUIET_AFTER_LATER / 2
        ));
        assert_eq!(dialogs_of(&app).len(), 1);
        assert_eq!(page_of(&app), Some(("98.0.0".into(), true)));
        check_update_now(app.handle());
        assert_eq!(dialogs_of(&app).len(), 2);
        page_asks(&app, true, Instant::now() + page_update::QUIET_AFTER_LATER);
        assert_eq!(dialogs_of(&app).len(), 3);
        assert!(installed_of(&app).is_empty());
    }

    /// A question the page may not open now is not kept: nothing opens by itself afterwards.
    #[test]
    fn the_page_asking_during_a_check_is_dropped() {
        let app = staged(Stage::default());
        check_by_itself(&app);
        assert!(app.state::<UpdateBusy>().begin_quietly(false));
        page_asks(&app, true, Instant::now());
        assert!(!app.state::<UpdateBusy>().end());
        assert!(dialogs_of(&app).is_empty());
        assert!(app.state::<Downloaded>().holds(Channel::Stable, "98.0.0"));
    }

    #[test]
    fn another_channel_takes_the_question_away() {
        let app = staged(Stage::default());
        check_by_itself(&app);
        *app.state::<Stage>().channel.lock().unwrap() = Channel::Preview;
        page_asks(&app, true, Instant::now());
        // Nor does it look on the new channel: that would end in a question too.
        std::thread::sleep(Duration::from_millis(500));
        assert!(dialogs_of(&app).is_empty());
    }

    /// Clicks 「업데이트 확인…」 on the stable channel, says yes to the first `yes` questions and
    /// picks the preview channel during `step`. Returns the dialogs and the menu item once nothing
    /// changes any more, and whether the next click may start.
    fn click_and_switch(
        step: Step,
        yes: usize,
        stable: Offer,
        preview: Offer,
        package: bool,
    ) -> (Vec<String>, String, bool) {
        let app = staged(Stage {
            stable: Mutex::new(stable),
            preview,
            package,
            act: Mutex::new(Some((step, Act::PickPreview))),
            answers: Mutex::new(vec![true; yes]),
            ..Stage::default()
        });
        check_update_now(app.handle());
        let stage = app.state::<Stage>();
        let seen = || {
            (
                stage.dialogs.lock().unwrap().clone(),
                stage.menu.lock().unwrap().clone(),
            )
        };
        let mut last = seen();
        let mut quiet = 0;
        for _ in 0..200 {
            std::thread::sleep(Duration::from_millis(50));
            let now = seen();
            quiet = if now == last { quiet + 1 } else { 0 };
            last = now;
            if quiet == 20 && stage.act.lock().unwrap().is_none() {
                break;
            }
        }
        let free = app.state::<UpdateBusy>().begin();
        (last.0, last.1, free)
    }

    fn offers(dialog: &str, version: &str) -> bool {
        dialog.starts_with(&format!("새 버전 {version}이 있습니다"))
    }

    #[test]
    fn a_channel_picked_during_a_check_gets_its_own_answer() {
        let old = [Offer::Latest, Offer::Broken, Offer::Version("98.0.0")];
        for stable in old {
            let (dialogs, menu, _) =
                click_and_switch(Step::Check, 0, stable, Offer::Version("99.0.0"), true);
            assert_eq!(dialogs.len(), 1, "{dialogs:?}");
            assert!(offers(&dialogs[0], "99.0.0"), "{dialogs:?}");
            assert_eq!(menu, update_label(Some("99.0.0")));
        }
        for stable in old {
            let (dialogs, menu, free) =
                click_and_switch(Step::Check, 0, stable, Offer::Latest, true);
            assert_eq!(dialogs.len(), 1, "{dialogs:?}");
            assert!(dialogs[0].starts_with("최신 버전입니다"), "{dialogs:?}");
            assert_eq!(menu, update_label(None));
            assert!(free);
        }
    }

    #[test]
    fn a_channel_picked_during_a_download_gets_its_own_answer() {
        for package in [true, false] {
            let old = Offer::Version("98.0.0");
            let (dialogs, menu, _) =
                click_and_switch(Step::Download, 1, old, Offer::Version("99.0.0"), package);
            assert_eq!(dialogs.len(), 2, "{dialogs:?}");
            assert!(offers(&dialogs[0], "98.0.0"), "{dialogs:?}");
            assert!(offers(&dialogs[1], "99.0.0"), "{dialogs:?}");
            assert_eq!(menu, update_label(Some("99.0.0")));

            let (dialogs, menu, free) =
                click_and_switch(Step::Download, 1, old, Offer::Latest, package);
            assert_eq!(dialogs.len(), 2, "{dialogs:?}");
            assert!(dialogs[1].starts_with("최신 버전입니다"), "{dialogs:?}");
            assert_eq!(menu, update_label(None));
            assert!(free);
        }
    }

    /// The error belongs to the channel the person is on now.
    #[test]
    fn a_failure_on_the_new_channel_is_told() {
        let (dialogs, menu, free) = click_and_switch(
            Step::Download,
            1,
            Offer::Version("98.0.0"),
            Offer::Broken,
            false,
        );
        assert_eq!(dialogs.len(), 2, "{dialogs:?}");
        assert!(dialogs[1].starts_with("업데이트를 확인하지 못했습니다"));
        assert_eq!(menu, update_label(None));
        assert!(free);
    }
}
