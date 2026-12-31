//! The app's own updates (spec 6.7): the check, the download and the install go through
//! `tauri-plugin-updater` here. The app looks by itself (src/schedule.rs) and downloads what it
//! finds; only the menu item, the page's line and the settings window change — no window opens and
//! nothing takes the focus on an automatic path (ADR 0008 5.9).
//!
//! What came of it is shown in the settings window (`UpdateInfo`), also a failure of the app's own
//! check. Nothing is installed without the person's click there (the window says what is lost) or
//! a yes to the native question the server's page asks for (src/page_update.rs), because the
//! install ends the app and what the page has not saved is gone.

use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use semver::Version;
use tauri::{AppHandle, Emitter, Manager, Runtime, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::{Error as UpdateError, Update, UpdaterExt};

use crate::channel::{self, Channel, Found, ListError};
use crate::commands::types::{UpdateFailure, UpdateInfo, UpdatePhase, UpdateState};
use crate::schedule::{self, Schedule};
use crate::{page_update, shortcut, tray, window};

/// Sent to the settings window when `UpdateInfo` changed. The payload is the new one.
pub const INFO_EVENT: &str = "desktop://update-info";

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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum Busy {
    #[default]
    Free,
    /// A check and the download after it. The settings window shows how it goes.
    Working,
    /// The native question is open, or the install runs.
    Asking,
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

    fn is_asking(&self) -> bool {
        *self.0.lock().unwrap() == Busy::Asking
    }

    fn end(&self) {
        *self.0.lock().unwrap() = Busy::Free;
    }
}

/// An update and its package.
type Package = (Update, Vec<u8>);

/// A downloaded update (its signature checked), which waits for the person.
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

/// What the app knows about its update.
#[derive(Debug, Clone, Default)]
struct Known {
    checking: bool,
    phase: UpdatePhase,
    /// The newest version on the channel, also when it is not newer than this app.
    latest: Option<Version>,
    failure: Option<UpdateFailure>,
}

#[derive(Default)]
pub struct Shown(Mutex<Known>);

fn known<R: Runtime>(app: &AppHandle<R>) -> Known {
    app.state::<Shown>().0.lock().unwrap().clone()
}

/// Changes what is known and shows it: the menu item, the page's line and the settings window.
fn change<R: Runtime>(app: &AppHandle<R>, how: impl FnOnce(&mut Known)) {
    let phase = {
        let state = app.state::<Shown>();
        let mut known = state.0.lock().unwrap();
        how(&mut known);
        known.phase.clone()
    };
    let (text, page) = match &phase {
        UpdatePhase::Unknown | UpdatePhase::Latest => (tray::update_label(None), None),
        UpdatePhase::Found { version } => {
            (tray::update_label(Some(version)), Some((version, false)))
        }
        // Nothing to do about it yet.
        UpdatePhase::Downloading { version, .. } => (tray::downloading_label(version), None),
        UpdatePhase::Ready { version } => (tray::downloaded_label(version), Some((version, true))),
    };
    let page = page.map(|(version, ready)| UpdateState {
        version: version.clone(),
        ready,
    });
    page_update::announce(app, page);
    tray::set_update_text(app, &text);
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        stage.menu(text);
    }
    tell_window(app);
}

/// Also after a setting it shows changed. Nothing when the window is not open.
pub fn tell_window<R: Runtime>(app: &AppHandle<R>) {
    if app.get_webview_window(window::SETTINGS).is_some() {
        let _ = app.emit_to(window::SETTINGS, INFO_EVENT, info(app));
    }
}

/// What the settings window shows.
pub fn info<R: Runtime>(app: &AppHandle<R>) -> UpdateInfo {
    let known = known(app);
    let current = &app.package_info().version;
    let channel = current_channel(app);
    UpdateInfo {
        current: current.to_string(),
        latest: known.latest.as_ref().map(Version::to_string),
        checked_at: checked_at(app),
        channel,
        by_itself: updates_by_itself(app),
        downloads_ahead: downloads_ahead(app),
        checking: known.checking,
        failure: known.failure,
        // A preview the person installed by hand, on the channel that never offers the next one.
        preview_on_stable: channel == Channel::Stable
            && channel::is_preview(current)
            && known.phase == UpdatePhase::Latest,
        phase: known.phase,
    }
}

fn current_channel<R: Runtime>(app: &AppHandle<R>) -> Channel {
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.channel();
    }
    shortcut::load(app).channel(&app.package_info().version)
}

/// When a check last got an answer, kept over restarts (`update.json` beside `settings.json`).
/// Milliseconds since 1970.
fn checked_at<R: Runtime>(app: &AppHandle<R>) -> Option<u64> {
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.checked_at();
    }
    let text = std::fs::read_to_string(checked_file(app)?).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value["checkedAt"].as_u64()
}

fn checked_now<R: Runtime>(app: &AppHandle<R>) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.checked(now);
    }
    if let Some(file) = checked_file(app) {
        // Only for the window: without it the window says nothing about the last check.
        let _ = std::fs::write(file, serde_json::json!({ "checkedAt": now }).to_string());
    }
}

fn checked_file<R: Runtime>(app: &AppHandle<R>) -> Option<std::path::PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    Some(dir.join("update.json"))
}

/// What a check found: the channel's newest version, and the update when it is newer than this app.
struct Answer {
    channel: Channel,
    latest: Option<Version>,
    update: Option<Update>,
}

/// `endpoint` only in the tests and for the preview channel; else the address in
/// `tauri.conf.json`.
async fn find_update_at<R: Runtime>(
    app: &AppHandle<R>,
    endpoint: Option<Url>,
    stall: Duration,
) -> Result<(Option<Version>, Option<Update>), UpdateError> {
    // The plugin tells nothing about a version that is not newer; the window shows that one too.
    let latest = std::sync::Arc::new(Mutex::new(None));
    let seen = latest.clone();
    let mut builder = app
        .updater_builder()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .version_comparator(move |current, remote| {
            let newer = remote.version > current;
            *seen.lock().unwrap() = Some(remote.version);
            newer
        })
        .configure_client(move |client| {
            client
                .connect_timeout(UPDATE_CHECK_TIMEOUT)
                .read_timeout(stall)
        });
    if let Some(endpoint) = endpoint {
        builder = builder.endpoints(vec![endpoint])?;
    }
    let update = builder.build()?.check().await?;
    let latest = latest.lock().unwrap().take();
    Ok((latest, update))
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
async fn find_update<R: Runtime>(app: &AppHandle<R>) -> Result<Answer, CheckError> {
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
    let (latest, update) = find_update_at(app, endpoint, UPDATE_STALL_TIMEOUT)
        .await
        .map_err(CheckError::Update)?;
    Ok(Answer {
        channel,
        latest,
        update,
    })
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

fn failure(what: &str, hint: &str) -> UpdateFailure {
    UpdateFailure {
        what: what.to_string(),
        hint: hint.to_string(),
    }
}

/// Looks for updates as long as the app runs, in release builds only. While the setting is off or
/// something else is under way, a due check waits.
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
            } else if updates_by_itself(&app) && app.state::<UpdateBusy>().take(Busy::Working) {
                let answered = tauri::async_runtime::block_on(work(&app, false));
                schedule.done(SystemTime::now(), answered);
            } else {
                std::thread::sleep(schedule::TICK);
            }
        }
    });
}

/// The menus' update line: the settings window opens, and looks when there is nothing to show yet.
pub fn look<R: Runtime>(app: &AppHandle<R>) {
    if matches!(known(app).phase, UpdatePhase::Unknown | UpdatePhase::Latest) {
        check_now(app, false);
    }
}

/// 「지금 확인」. `download`: the person asked for the download too,
/// so it goes on whatever the setting says. While one is under way the window already shows it.
pub fn check_now<R: Runtime>(app: &AppHandle<R>, download: bool) {
    if !update_allowed(app) {
        return change(app, |known| {
            known.failure = Some(failure("개발 빌드는 업데이트를 확인하지 않습니다", ""));
        });
    }
    if app.state::<UpdateBusy>().take(Busy::Working) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { work(&app, download).await });
    }
}

/// Checks, and downloads what it finds. The caller took `UpdateBusy`; it is given back here. A
/// channel picked meanwhile starts it over. Returns whether it got through: a failed check or
/// download is tried again soon, not at the next regular check.
async fn work<R: Runtime>(app: &AppHandle<R>, mut download: bool) -> bool {
    loop {
        let channel = current_channel(app);
        change(app, |known| known.checking = true);
        let done = match find_update(app).await {
            Ok(answer) => {
                checked_now(app);
                change(app, |known| {
                    known.checking = false;
                    known.latest = answer.latest;
                    known.failure = None;
                });
                match answer.update {
                    Some(item) => {
                        let channel = answer.channel;
                        get(app, Found { channel, item }, download).await
                    }
                    None => {
                        app.state::<Downloaded>().put(None);
                        change(app, |known| known.phase = UpdatePhase::Latest);
                        true
                    }
                }
            }
            Err(e) => {
                log_update_error("check", &e);
                change(app, |known| {
                    known.checking = false;
                    known.failure = Some(failure("업데이트를 확인하지 못했습니다", e.hint()));
                    // What an earlier check found still stands. 「최신 버전입니다」 does not.
                    if known.phase == UpdatePhase::Latest {
                        known.phase = UpdatePhase::Unknown;
                    }
                });
                false
            }
        };
        app.state::<UpdateBusy>().end();
        if channel != current_channel(app) && app.state::<UpdateBusy>().take(Busy::Working) {
            // The new channel's check may fail, and would leave the old channel's version there.
            forget(app);
            // The click was for the old channel's version.
            download = false;
            continue;
        }
        return done;
    }
}

/// Downloads the update and keeps it for the person's click. One already kept is not downloaded
/// again; a newer one takes its place. `false`: the download failed.
async fn get<R: Runtime>(app: &AppHandle<R>, found: Found<Update>, asked: bool) -> bool {
    let Found { channel, item } = found;
    let version = item.version.clone();
    let held = app.state::<Downloaded>();
    let ready = || UpdatePhase::Ready {
        version: version.clone(),
    };
    if held.holds(channel, &version) {
        change(app, |known| known.phase = ready());
        return true;
    }
    held.put(None);
    let wanted = || {
        channel == current_channel(app) && (asked || downloads_ahead(app) && updates_by_itself(app))
    };
    let mut failed = None;
    if wanted() {
        change(app, |known| {
            known.phase = UpdatePhase::Downloading {
                version: version.clone(),
                received: 0,
                total: None,
            }
        });
        match fetch(app, &item).await {
            // Switched off or on another channel meanwhile: it is not kept.
            Ok(bytes) if wanted() => {
                held.put(Some(Found {
                    channel,
                    item: (item, bytes),
                }));
                change(app, |known| known.phase = ready());
                return true;
            }
            Ok(_) => {}
            Err(e) => {
                let e = CheckError::Update(e);
                log_update_error("download", &e);
                failed = Some(failure("업데이트를 다운로드하지 못했습니다", e.hint()));
            }
        }
    }
    let done = failed.is_none();
    change(app, |known| {
        known.phase = UpdatePhase::Found { version };
        known.failure = failed;
    });
    done
}

/// Downloads and checks the signature against the key the app carries.
async fn fetch<R: Runtime>(app: &AppHandle<R>, update: &Update) -> Result<Vec<u8>, UpdateError> {
    #[cfg(test)]
    if let Some(stage) = tests::stage(app) {
        return stage.download(app);
    }
    let mut got = 0u64;
    let mut told = Instant::now();
    update
        .download(
            |chunk, length| {
                got += chunk as u64;
                // A package comes in thousands of pieces.
                if told.elapsed() < Duration::from_millis(200) {
                    return;
                }
                told = Instant::now();
                change(app, |known| {
                    if let UpdatePhase::Downloading {
                        received, total, ..
                    } = &mut known.phase
                    {
                        (*received, *total) = (got, length);
                    }
                });
            },
            || {},
        )
        .await
}

/// Nothing found, nothing kept.
fn forget<R: Runtime>(app: &AppHandle<R>) {
    app.state::<Downloaded>().put(None);
    change(app, |known| {
        *known = Known {
            checking: known.checking,
            ..Known::default()
        }
    });
}

/// The person picked another channel: what was found on the old one is dropped, and the new one is
/// checked. A check or a download still running notices by itself (`work`), an open question at its
/// answer.
pub fn channel_changed<R: Runtime>(app: &AppHandle<R>) {
    forget(app);
    if update_allowed(app) {
        check_now(app, false);
    }
}

fn ask<R: Runtime>(
    app: &AppHandle<R>,
    message: String,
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
            "설치하고 다시 시작".to_string(),
            "나중에".to_string(),
        ))
        .show(answer);
}

/// Takes the kept update of the channel the person is on. The caller holds `UpdateBusy`.
fn take_downloaded<R: Runtime>(app: &AppHandle<R>) -> Option<Found<Package>> {
    let channel = current_channel(app);
    app.state::<Downloaded>()
        .0
        .lock()
        .unwrap()
        .take_if(|found| found.channel == channel)
}

/// For the page (src/page_update.rs). Only about what is downloaded and checked on the channel the
/// person is on: it never starts a check or a download, and it is not kept for later when
/// something else is under way. Returns whether a question is open now.
///
/// The restart asks nothing of the page (no `beforeunload`), so the person is asked here.
pub fn ask_about_downloaded<R: Runtime>(app: &AppHandle<R>) -> bool {
    let busy = app.state::<UpdateBusy>();
    // While a question is open the package is with it.
    if busy.is_asking() {
        return true;
    }
    if !busy.take(Busy::Asking) {
        return false;
    }
    let Some(found) = take_downloaded(app) else {
        busy.end();
        return false;
    };
    let message = format!(
        "새 버전 {}을 설치하고 다시 시작할까요? 작성 중인 글처럼 저장하지 않은 것은 사라집니다.",
        found.item.0.version
    );
    let app_then = app.clone();
    ask(app, message, move |yes| {
        let app = app_then;
        if found.channel != current_channel(&app) {
            app.state::<UpdateBusy>().end();
            return channel_changed(&app);
        }
        if yes {
            if !install(&app, found) {
                // The person looks at the server's page, which does not tell.
                let _ = window::open_settings(&app);
            }
        } else {
            page_update::put_off(&app, Instant::now());
            app.state::<Downloaded>().put(Some(found));
            app.state::<UpdateBusy>().end();
        }
    });
    true
}

/// 「설치하고 다시 시작」 in the settings window, which says right there what is lost.
pub fn install_now<R: Runtime>(app: &AppHandle<R>) {
    if !app.state::<UpdateBusy>().take(Busy::Asking) {
        return;
    }
    match take_downloaded(app) {
        Some(found) => {
            install(app, found);
        }
        None => app.state::<UpdateBusy>().end(),
    }
}

/// On Windows the installer ends the app itself. `false`: not installed; the window says why.
fn install<R: Runtime>(app: &AppHandle<R>, found: Found<Package>) -> bool {
    let (update, bytes) = found.item;
    #[cfg(test)]
    let result = match tests::stage(app) {
        Some(stage) => stage.install(&update.version),
        None => update.install(bytes),
    };
    #[cfg(not(test))]
    let result = update.install(bytes);
    match result {
        Ok(()) => {
            #[cfg(test)]
            if tests::stage(app).is_some() {
                return true;
            }
            window::restart_shown(app);
            true
        }
        Err(e) => {
            let e = CheckError::Update(e);
            log_update_error("install", &e);
            // The package is used up: the next click downloads it again.
            change(app, |known| {
                known.phase = UpdatePhase::Found {
                    version: update.version.clone(),
                };
                known.failure = Some(failure("업데이트를 설치하지 못했습니다", e.hint()));
            });
            app.state::<UpdateBusy>().end();
            false
        }
    }
}

/// The version whose notes the window links to: the new one when there is one, else this one.
pub fn notes_url<R: Runtime>(app: &AppHandle<R>) -> Option<Url> {
    let version = match known(app).phase {
        UpdatePhase::Unknown | UpdatePhase::Latest => app.package_info().version.to_string(),
        UpdatePhase::Found { version }
        | UpdatePhase::Downloading { version, .. }
        | UpdatePhase::Ready { version } => version,
    };
    // Written as a version again, so nothing a manifest says can lead elsewhere.
    let version = Version::parse(&version).ok()?;
    Url::parse(&format!(
        "https://github.com/jang2162/dodok.chat/releases/tag/desktop-v{version}"
    ))
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

    #[test]
    fn update_checks_only_in_release_builds_unless_asked() {
        assert!(update_checks_allowed(false, false));
        assert!(update_checks_allowed(false, true));
        assert!(!update_checks_allowed(true, false));
        assert!(update_checks_allowed(true, true));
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
                .1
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
                .1
                .unwrap();
            fetch(app.handle(), &update).await
        });
        let error = result.expect_err("handed over");
        assert!(update_failure_hint(&error).contains("서명"), "{error:?}");
    }

    /// Stands in for the settings file, the two release addresses, the package, the menu, the
    /// question and the install, so the update flow runs as it is. The mock app has the real app's
    /// identifier: its settings file must not be read.
    pub(super) struct Stage {
        channel: Mutex<Channel>,
        stable: Mutex<Offer>,
        preview: Offer,
        /// `false`: the download fails.
        package: Mutex<bool>,
        installs: bool,
        pub(super) downloads_ahead: bool,
        by_itself: Mutex<bool>,
        /// What the person does, and during which step.
        act: Mutex<Option<(Step, Act)>>,
        answers: Mutex<Vec<bool>>,
        menu: Mutex<Vec<String>>,
        dialogs: Mutex<Vec<String>>,
        downloads: Mutex<usize>,
        installed: Mutex<Vec<String>>,
        checked: Mutex<Option<u64>>,
    }

    impl Default for Stage {
        fn default() -> Self {
            Self {
                channel: Mutex::new(Channel::Stable),
                stable: Mutex::new(Offer::Version("98.0.0")),
                preview: Offer::Version("99.0.0"),
                package: Mutex::new(true),
                installs: true,
                downloads_ahead: true,
                by_itself: Mutex::new(true),
                act: Mutex::default(),
                answers: Mutex::default(),
                menu: Mutex::default(),
                dialogs: Mutex::default(),
                downloads: Mutex::default(),
                installed: Mutex::default(),
                checked: Mutex::default(),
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
        Broken,
    }

    /// Older than this app: nothing to offer.
    const OLDER: Offer = Offer::Version("0.0.1");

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
        ) -> Result<Answer, CheckError> {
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
                Offer::Broken => Err(CheckError::Update(UpdateError::Network("503".into()))),
            };
            self.act_during(app, Step::Check);
            let (latest, update) = found?;
            Ok(Answer {
                channel,
                latest,
                update,
            })
        }

        pub(super) fn download<R: Runtime>(
            &self,
            app: &AppHandle<R>,
        ) -> Result<Vec<u8>, UpdateError> {
            *self.downloads.lock().unwrap() += 1;
            self.act_during(app, Step::Download);
            if *self.package.lock().unwrap() {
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
                Some((_, Act::Click)) => check_now(app, false),
                None => {}
            }
        }

        pub(super) fn by_itself(&self) -> bool {
            *self.by_itself.lock().unwrap()
        }

        pub(super) fn install(&self, version: &str) -> Result<(), UpdateError> {
            if !self.installs {
                return Err(UpdateError::TempDirNotOnSameMountPoint);
            }
            self.installed.lock().unwrap().push(version.to_string());
            Ok(())
        }

        pub(super) fn menu(&self, text: String) {
            self.menu.lock().unwrap().push(text);
        }

        pub(super) fn dialog(&self, message: String) {
            self.dialogs.lock().unwrap().push(message);
        }

        pub(super) fn next_answer(&self) -> Option<bool> {
            self.answers.lock().unwrap().pop()
        }

        pub(super) fn checked_at(&self) -> Option<u64> {
            *self.checked.lock().unwrap()
        }

        pub(super) fn checked(&self, now: u64) {
            *self.checked.lock().unwrap() = Some(now);
        }
    }

    type App = tauri::App<tauri::test::MockRuntime>;

    fn staged(stage: Stage) -> App {
        tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .manage(UpdateBusy::default())
            .manage(Downloaded::default())
            .manage(Shown::default())
            .manage(page_update::Shown::default())
            .manage(page_update::PutOff::default())
            .manage(page_update::SettingsMoved::default())
            .manage(stage)
            .build(crate::context())
            .unwrap()
    }

    /// One round to its end: the app's own, or the person's 「다운로드」.
    fn round(app: &App, download: bool) -> bool {
        assert!(app.state::<UpdateBusy>().take(Busy::Working));
        tauri::async_runtime::block_on(work(app.handle(), download))
    }

    fn check_by_itself(app: &App) -> bool {
        round(app, false)
    }

    /// Waits for what a click started.
    fn settled(app: &App) {
        for _ in 0..200 {
            if *app.state::<UpdateBusy>().0.lock().unwrap() == Busy::Free {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("still busy");
    }

    fn menu_of(app: &App) -> String {
        let stage = app.state::<Stage>();
        let menu = stage.menu.lock().unwrap();
        menu.last()
            .cloned()
            .unwrap_or_else(|| tray::update_label(None))
    }

    fn dialogs_of(app: &App) -> Vec<String> {
        app.state::<Stage>().dialogs.lock().unwrap().clone()
    }

    fn installed_of(app: &App) -> Vec<String> {
        app.state::<Stage>().installed.lock().unwrap().clone()
    }

    fn page_of(app: &App) -> Option<(String, bool)> {
        page_update::state(app.handle()).map(|s| (s.version, s.ready))
    }

    fn page_asks(app: &App, in_front: bool, now: Instant) -> bool {
        page_update::ask(app.handle(), in_front, now)
    }

    fn set_stable(app: &App, offer: Offer) {
        *app.state::<Stage>().stable.lock().unwrap() = offer;
    }

    fn info_of(app: &App) -> UpdateInfo {
        info(app.handle())
    }

    fn ready(version: &str) -> UpdatePhase {
        UpdatePhase::Ready {
            version: version.into(),
        }
    }

    fn found(version: &str) -> UpdatePhase {
        UpdatePhase::Found {
            version: version.into(),
        }
    }

    #[test]
    fn the_newest_version_is_shown_also_when_it_is_this_one_or_older() {
        let app = staged(Stage {
            stable: Mutex::new(OLDER),
            ..Stage::default()
        });
        let before = info_of(&app);
        assert_eq!((before.phase, before.latest), (UpdatePhase::Unknown, None));
        assert_eq!(before.checked_at, None);
        assert!(check_by_itself(&app));
        let after = info_of(&app);
        assert_eq!(after.phase, UpdatePhase::Latest);
        assert_eq!(after.latest.as_deref(), Some("0.0.1"));
        assert!(after.checked_at.is_some());
        assert!(!after.checking && after.failure.is_none());
    }

    /// The case nobody could see: a preview on the stable channel is told it is the newest.
    #[test]
    fn a_preview_on_the_stable_channel_is_told_so() {
        let app = staged(Stage {
            stable: Mutex::new(OLDER),
            preview: OLDER,
            ..Stage::default()
        });
        let preview = channel::is_preview(&app.package_info().version);
        assert!(!info_of(&app).preview_on_stable, "nothing is known yet");
        check_by_itself(&app);
        assert_eq!(info_of(&app).preview_on_stable, preview);
        *app.state::<Stage>().channel.lock().unwrap() = Channel::Preview;
        check_by_itself(&app);
        assert!(!info_of(&app).preview_on_stable);
    }

    #[test]
    fn a_failed_check_says_why_and_is_forgotten_by_the_next_answer() {
        let app = staged(Stage {
            stable: Mutex::new(OLDER),
            ..Stage::default()
        });
        check_by_itself(&app);
        let checked = info_of(&app).checked_at;
        set_stable(&app, Offer::Broken);
        assert!(!check_by_itself(&app));
        let failed = info_of(&app);
        // 「최신 버전입니다」 does not stand next to it, and the time stays that of the answer.
        assert_eq!(failed.phase, UpdatePhase::Unknown);
        assert_eq!(failed.checked_at, checked);
        let failure = failed.failure.unwrap();
        assert_eq!(failure.what, "업데이트를 확인하지 못했습니다");
        assert_eq!(failure.hint, NETWORK_HINT);
        assert!(!failed.checking);
        set_stable(&app, OLDER);
        assert!(check_by_itself(&app));
        assert_eq!(info_of(&app).failure, None);
    }

    #[test]
    fn a_found_version_is_downloaded_once_and_waits_without_a_dialog() {
        let app = staged(Stage::default());
        let downloads = || *app.state::<Stage>().downloads.lock().unwrap();
        for _ in 0..3 {
            assert!(check_by_itself(&app));
            assert_eq!(info_of(&app).phase, ready("98.0.0"));
            assert_eq!(menu_of(&app), tray::downloaded_label("98.0.0"));
            assert_eq!(downloads(), 1);
        }
        // A failed check does not drop what is there; a newer version takes its place.
        set_stable(&app, Offer::Broken);
        assert!(!check_by_itself(&app));
        assert!(app.state::<Downloaded>().holds(Channel::Stable, "98.0.0"));
        assert_eq!(info_of(&app).phase, ready("98.0.0"));
        set_stable(&app, Offer::Version("98.0.1"));
        assert!(check_by_itself(&app));
        assert!(app.state::<Downloaded>().holds(Channel::Stable, "98.0.1"));
        assert_eq!(
            (downloads(), menu_of(&app)),
            (2, tray::downloaded_label("98.0.1"))
        );
        // Taken back by its release.
        set_stable(&app, OLDER);
        assert!(check_by_itself(&app));
        assert!(app.state::<Downloaded>().0.lock().unwrap().is_none());
        assert_eq!(menu_of(&app), tray::update_label(None));
        assert_eq!(page_of(&app), None);
        assert!(dialogs_of(&app).is_empty());
        assert!(installed_of(&app).is_empty());
    }

    #[test]
    fn what_is_not_downloaded_ahead_is_only_named_until_the_person_asks() {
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
            assert_eq!(info_of(&app).phase, found("98.0.0"));
            assert_eq!(menu_of(&app), tray::update_label(Some("98.0.0")));
            assert_eq!(page_of(&app), Some(("98.0.0".into(), false)));
            // 「다운로드」.
            assert!(round(&app, true));
            assert_eq!(info_of(&app).phase, ready("98.0.0"));
            assert!(installed_of(&app).is_empty() && dialogs_of(&app).is_empty());
        }
    }

    /// Tried again soon (`Schedule::done`), and named meanwhile.
    #[test]
    fn a_failed_download_says_so_and_is_not_done() {
        let app = staged(Stage {
            package: Mutex::new(false),
            ..Stage::default()
        });
        assert!(!check_by_itself(&app));
        assert!(app.state::<Downloaded>().0.lock().unwrap().is_none());
        assert_eq!(page_of(&app), Some(("98.0.0".into(), false)));
        let info = info_of(&app);
        assert_eq!(info.phase, found("98.0.0"));
        assert_eq!(
            info.failure.unwrap().what,
            "업데이트를 다운로드하지 못했습니다"
        );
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
            let info = info_of(&app);
            assert_eq!((info.phase, info.latest), (UpdatePhase::Unknown, None));
            assert!(info.failure.is_some());
            assert_eq!(
                (menu_of(&app), page_of(&app)),
                (tray::update_label(None), None)
            );
        }
    }

    #[test]
    fn a_channel_picked_on_the_way_gets_its_own_answer() {
        for step in [Step::Check, Step::Download] {
            for stable in [OLDER, Offer::Broken, Offer::Version("98.0.0")] {
                if step == Step::Download && !matches!(stable, Offer::Version("98.0.0")) {
                    continue;
                }
                let app = staged(Stage {
                    stable: Mutex::new(stable),
                    act: Mutex::new(Some((step, Act::PickPreview))),
                    ..Stage::default()
                });
                assert!(check_by_itself(&app));
                assert!(app.state::<Downloaded>().holds(Channel::Preview, "99.0.0"));
                let info = info_of(&app);
                assert_eq!(info.phase, ready("99.0.0"));
                assert_eq!(info.latest.as_deref(), Some("99.0.0"));
                assert_eq!(info.failure, None);
                assert!(app.state::<UpdateBusy>().take(Busy::Working));
            }
        }
    }

    /// 「다운로드」 was for the version on the old channel: the new one's is only found.
    #[test]
    fn a_download_asked_for_does_not_go_over_to_another_channel() {
        let app = staged(Stage {
            by_itself: Mutex::new(false),
            act: Mutex::new(Some((Step::Download, Act::PickPreview))),
            ..Stage::default()
        });
        assert!(round(&app, true));
        assert_eq!(info_of(&app).phase, found("99.0.0"));
        assert_eq!(*app.state::<Stage>().downloads.lock().unwrap(), 1);
    }

    #[test]
    fn another_channel_drops_the_downloaded_update_and_looks_again() {
        let app = staged(Stage::default());
        check_by_itself(&app);
        *app.state::<Stage>().channel.lock().unwrap() = Channel::Preview;
        channel_changed(app.handle());
        assert!(!app.state::<Downloaded>().holds(Channel::Stable, "98.0.0"));
        settled(&app);
        assert!(app.state::<Downloaded>().holds(Channel::Preview, "99.0.0"));
        assert!(dialogs_of(&app).is_empty());
    }

    /// A click during a check starts no second one.
    #[test]
    fn a_click_on_the_way_changes_nothing() {
        for step in [Step::Check, Step::Download] {
            let app = staged(Stage {
                act: Mutex::new(Some((step, Act::Click))),
                ..Stage::default()
            });
            check_by_itself(&app);
            settled(&app);
            assert_eq!(info_of(&app).phase, ready("98.0.0"));
            assert_eq!(*app.state::<Stage>().downloads.lock().unwrap(), 1);
            assert!(dialogs_of(&app).is_empty());
        }
    }

    /// The menu's line looks only when there is nothing to show yet.
    #[test]
    fn the_menu_does_not_look_again_for_what_it_names() {
        let app = staged(Stage {
            stable: Mutex::new(OLDER),
            ..Stage::default()
        });
        look(app.handle());
        settled(&app);
        assert_eq!(info_of(&app).phase, UpdatePhase::Latest);
        set_stable(&app, Offer::Version("98.0.0"));
        look(app.handle());
        settled(&app);
        assert_eq!(info_of(&app).phase, ready("98.0.0"));
        set_stable(&app, Offer::Version("98.0.1"));
        look(app.handle());
        settled(&app);
        assert_eq!(info_of(&app).phase, ready("98.0.0"));
    }

    #[test]
    fn the_window_installs_only_what_is_downloaded_on_this_channel() {
        let app = staged(Stage::default());
        install_now(app.handle());
        assert!(installed_of(&app).is_empty());
        check_by_itself(&app);
        // During a check, and on another channel.
        assert!(app.state::<UpdateBusy>().take(Busy::Working));
        install_now(app.handle());
        app.state::<UpdateBusy>().end();
        *app.state::<Stage>().channel.lock().unwrap() = Channel::Preview;
        install_now(app.handle());
        assert!(installed_of(&app).is_empty());
        *app.state::<Stage>().channel.lock().unwrap() = Channel::Stable;
        install_now(app.handle());
        assert_eq!(installed_of(&app), ["98.0.0"]);
        // The window says what is lost; it is not asked again.
        assert!(dialogs_of(&app).is_empty());
    }

    #[test]
    fn a_failed_install_says_why_and_can_be_tried_again() {
        let app = staged(Stage {
            installs: false,
            ..Stage::default()
        });
        check_by_itself(&app);
        install_now(app.handle());
        let info = info_of(&app);
        assert_eq!(info.phase, found("98.0.0"));
        let failure = info.failure.unwrap();
        assert_eq!(failure.what, "업데이트를 설치하지 못했습니다");
        assert_eq!(failure.hint, MOVE_APP_HINT);
        assert!(round(&app, true));
        assert_eq!(info_of(&app).phase, ready("98.0.0"));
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
        page_asks(&app, true, Instant::now());
        std::thread::sleep(Duration::from_millis(200));
        assert!(dialogs_of(&app).is_empty() && installed_of(&app).is_empty());
        assert_eq!(*app.state::<Stage>().downloads.lock().unwrap(), 0);
        assert!(app.state::<UpdateBusy>().take(Busy::Working));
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
            assert!(installed_of(&app).is_empty());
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
    fn after_later_the_page_waits_and_the_window_does_not() {
        let app = staged(Stage {
            answers: Mutex::new(vec![false; 2]),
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
        page_asks(&app, true, Instant::now() + page_update::QUIET_AFTER_LATER);
        assert_eq!(dialogs_of(&app).len(), 2);
        assert!(installed_of(&app).is_empty());
        install_now(app.handle());
        assert_eq!(installed_of(&app), ["98.0.0"]);
    }

    /// A question the page may not open now is not kept: nothing opens by itself afterwards.
    #[test]
    fn the_page_asking_during_a_check_is_dropped() {
        let app = staged(Stage::default());
        check_by_itself(&app);
        assert!(app.state::<UpdateBusy>().take(Busy::Working));
        assert!(!page_asks(&app, true, Instant::now()));
        app.state::<UpdateBusy>().end();
        assert!(dialogs_of(&app).is_empty());
        assert!(app.state::<Downloaded>().holds(Channel::Stable, "98.0.0"));
    }

    #[test]
    fn another_channel_takes_the_question_away() {
        let app = staged(Stage::default());
        check_by_itself(&app);
        *app.state::<Stage>().channel.lock().unwrap() = Channel::Preview;
        assert!(!page_asks(&app, true, Instant::now()));
        assert!(dialogs_of(&app).is_empty());
    }

    #[test]
    fn the_notes_are_those_of_the_new_version_or_of_this_one() {
        let app = staged(Stage::default());
        let base = "https://github.com/jang2162/dodok.chat/releases/tag/desktop-v";
        let notes = || notes_url(app.handle()).unwrap().to_string();
        assert_eq!(notes(), format!("{base}{}", app.package_info().version));
        check_by_itself(&app);
        assert_eq!(notes(), format!("{base}98.0.0"));
        change(app.handle(), |known| known.phase = found("../../evil"));
        assert_eq!(notes_url(app.handle()), None);
    }
}
