//! Native notifications for what the server sends the person's wire (`me.notify`, Task 7). The
//! web hands each one to the app command `notify`; a click on it shows the window and asks the
//! web to open its conversation (`desktop://navigate`). Arriving never shows the window: `show()`
//! takes focus (ADR 0008 5.9).

use std::collections::VecDeque;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_notification::NotificationExt;

use crate::commands::types::{CommandError, NotifyArgs};
use crate::window;

/// The event a clicked notification sends the main window: the web routes to `url`.
pub const NAVIGATE_EVENT: &str = "desktop://navigate";

/// How many shown notifications remember where a click goes. Older ones just show the window.
const REMEMBERED: usize = 200;

/// Longest title and body shown; the web's own are shorter, this only bounds a bad caller.
const TITLE_MAX: usize = 200;
const BODY_MAX: usize = 1000;

/// The path a click on a notification may open: one on the server's own origin, the same rule as
/// the service worker's `SAFE_URL` — it starts with `/`, not `//`, and has no `\` (which a browser
/// reads as `/`). Anything else (an absolute URL, `javascript:`) opens just the window.
pub fn safe_path(url: &str) -> Option<&str> {
    (url.starts_with('/') && !url.starts_with("//") && !url.contains('\\')).then_some(url)
}

/// Where a click on each recent notification goes, by notification id.
#[derive(Default)]
pub struct Targets {
    next: AtomicI32,
    recent: Mutex<VecDeque<(i32, Option<String>)>>,
}

impl Targets {
    /// A new notification id remembered with the path a click opens.
    pub fn remember(&self, path: Option<String>) -> i32 {
        let id = self.next.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
        let mut recent = self.recent.lock().unwrap();
        recent.push_back((id, path));
        while recent.len() > REMEMBERED {
            recent.pop_front();
        }
        id
    }

    /// The path notification `id` opens; `None` for an unknown id or an unsafe url.
    pub fn target(&self, id: i32) -> Option<String> {
        self.recent
            .lock()
            .unwrap()
            .iter()
            .find(|(known, _)| *known == id)
            .and_then(|(_, path)| path.clone())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Navigate {
    pub url: String,
}

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// Shows one notification. `tag` is not used on desktop: macOS and Windows cannot replace a shown
/// notification through the plugin.
pub fn show<R: Runtime>(app: &AppHandle<R>, args: NotifyArgs) -> Result<(), CommandError> {
    let path = safe_path(&args.url).map(str::to_string);
    let id = app.state::<Targets>().remember(path);
    app.notification()
        .builder()
        .id(id)
        .title(clip(&args.title, TITLE_MAX))
        .body(clip(&args.body, BODY_MAX))
        .show()
        .map_err(|e| CommandError::failed(e.to_string()))
}

/// Listens for clicks: the person clicked, so the window comes forward, and the web opens the
/// conversation when the url was safe.
pub fn init<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let handle = app.clone();
    app.notification()
        .on_action(move |performed| {
            if performed.action_id() != "tap" {
                return;
            }
            let target = performed
                .notification()
                .and_then(|n| handle.state::<Targets>().target(n.id()));
            window::show_main(&handle);
            if let Some(url) = target {
                let _ = handle.emit_to(window::MAIN, NAVIGATE_EVENT, Navigate { url });
            }
        })
        .map_err(|e| tauri::Error::Anyhow(e.into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_url_must_be_same_origin_relative() {
        assert_eq!(safe_path("/c/1"), Some("/c/1"));
        assert_eq!(safe_path("/c/1?m=2#x"), Some("/c/1?m=2#x"));
        assert_eq!(safe_path("/"), Some("/"));
        for bad in [
            "https://x/",
            "http://localhost:3000/c/1",
            "//x",
            "//x/c/1",
            "/\\x",
            "/c\\1",
            "javascript:alert(1)",
            "c/1",
            "",
            " /c/1",
        ] {
            assert_eq!(safe_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_click_finds_the_path_of_its_own_notification() {
        let targets = Targets::default();
        let first = targets.remember(Some("/c/1".into()));
        let unsafe_one = targets.remember(None);
        let second = targets.remember(Some("/c/2".into()));
        assert_ne!(first, second);
        assert_eq!(targets.target(first).as_deref(), Some("/c/1"));
        assert_eq!(targets.target(second).as_deref(), Some("/c/2"));
        assert_eq!(targets.target(unsafe_one), None);
        assert_eq!(targets.target(9999), None);
    }

    #[test]
    fn only_the_recent_notifications_are_remembered() {
        let targets = Targets::default();
        let oldest = targets.remember(Some("/c/old".into()));
        for _ in 0..REMEMBERED {
            targets.remember(Some("/c/x".into()));
        }
        assert_eq!(targets.target(oldest), None);
        assert_eq!(targets.recent.lock().unwrap().len(), REMEMBERED);
    }

    #[test]
    fn clip_counts_characters_not_bytes() {
        assert_eq!(clip("안녕하세요", 2), "안녕");
        assert_eq!(clip("hi", 10), "hi");
    }
}
