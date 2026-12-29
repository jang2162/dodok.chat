//! What the server's page may do about the app's update: read that a version is there, and ask
//! for the app's own question about installing it. Nothing else — it gets no updater permission,
//! names no version, address or channel, starts no check and no download, and cannot answer the
//! question. The worst a bad server can do is open that question, so this file limits when.
//! The caller is checked in src/commands/mod.rs (`ensure_main_page`).

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewWindow};

use crate::commands::types::UpdateState;
use crate::{tray, window};

/// Sent to the main window when `UpdateState` changed. The payload is the new one, or `null`.
pub const UPDATE_CHANGED_EVENT: &str = "desktop://update-changed";

/// After 「나중에」 the page cannot open the question again for this long. The tray still can.
pub const QUIET_AFTER_LATER: Duration = Duration::from_secs(60);

/// What the page reads.
#[derive(Default)]
pub struct Shown(Mutex<Option<UpdateState>>);

/// When the person last put the install off.
#[derive(Default)]
pub struct PutOff(Mutex<Option<Instant>>);

pub fn state<R: Runtime>(app: &AppHandle<R>) -> Option<UpdateState> {
    app.state::<Shown>().0.lock().unwrap().clone()
}

/// src/tray.rs tells what it shows in the menu.
pub fn announce<R: Runtime>(app: &AppHandle<R>, state: Option<UpdateState>) {
    let Some(shown) = app.try_state::<Shown>() else {
        return;
    };
    {
        let mut shown = shown.0.lock().unwrap();
        if *shown == state {
            return;
        }
        *shown = state.clone();
    }
    let _ = app.emit_to(window::MAIN, UPDATE_CHANGED_EVENT, state);
}

pub fn put_off<R: Runtime>(app: &AppHandle<R>, now: Instant) {
    if let Some(at) = app.try_state::<PutOff>() {
        *at.0.lock().unwrap() = Some(now);
    }
}

/// Opens the app's question about the update it has downloaded and checked. Without one, in a
/// window the person does not see or right after 「나중에」: nothing. Returns whether the question
/// is open, so that the page can point to the tray instead.
pub fn ask<R: Runtime>(app: &AppHandle<R>, in_front: bool, now: Instant) -> bool {
    let put_off = *app.state::<PutOff>().0.lock().unwrap();
    let quiet = put_off.is_some_and(|at| now.saturating_duration_since(at) < QUIET_AFTER_LATER);
    in_front && !quiet && tray::ask_about_downloaded(app)
}

/// Whether the person sees the window. An error counts as not.
pub fn in_front<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    seen(
        window.is_visible().unwrap_or(false),
        window.is_minimized().unwrap_or(true),
        window.is_focused().unwrap_or(false),
        !cfg!(windows),
    )
}

/// `tells_focus`: not Windows. There the page itself holds the focus once clicked, and the window
/// then says it has none, so a window behind another one counts as seen.
fn seen(visible: bool, minimized: bool, focused: bool, tells_focus: bool) -> bool {
    visible && !minimized && (focused || !tells_focus)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_in_front_is_visible_and_focused_where_it_tells() {
        assert!(seen(true, false, true, true));
        assert!(!seen(true, false, false, true));
        assert!(seen(true, false, false, false));
        for tells_focus in [true, false] {
            assert!(!seen(false, false, true, tells_focus));
            assert!(!seen(true, true, true, tells_focus));
        }
    }
}
