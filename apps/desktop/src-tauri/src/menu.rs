//! The macOS menu bar in the language of the app's screens. Tauri's default menu is English
//! whatever the system's language is; this is the same menu with two items more: 「업데이트 확인…」 and 「앱 설정…」 do what the tray's do
//! (src/tray.rs `Item::from_id`). The items macOS adds
//! itself follow `CFBundleLocalizations` in `Info.plist`.

use tauri::menu::{
    AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
};
use tauri::{AppHandle, Runtime};

use crate::tray::{APP_MENU_SETTINGS, APP_MENU_UPDATE};

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let package = app.package_info();
    let config = app.config();
    let name = &package.name;
    let about = AboutMetadata {
        name: Some(name.clone()),
        version: Some(package.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let separator = || PredefinedMenuItem::separator(app);
    Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                name,
                true,
                &[
                    &PredefinedMenuItem::about(
                        app,
                        Some(&format!("{name}에 관하여")),
                        Some(about),
                    )?,
                    &MenuItem::with_id(app, APP_MENU_UPDATE, "업데이트 확인…", true, None::<&str>)?,
                    &separator()?,
                    &MenuItem::with_id(app, APP_MENU_SETTINGS, "앱 설정…", true, Some("Cmd+,"))?,
                    &separator()?,
                    &PredefinedMenuItem::services(app, Some("서비스"))?,
                    &separator()?,
                    &PredefinedMenuItem::hide(app, Some(&format!("{name} 가리기")))?,
                    &PredefinedMenuItem::hide_others(app, Some("기타 가리기"))?,
                    &separator()?,
                    &PredefinedMenuItem::quit(app, Some(&format!("{name} 종료")))?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "파일",
                true,
                &[&PredefinedMenuItem::close_window(app, Some("창 닫기"))?],
            )?,
            &Submenu::with_items(
                app,
                "편집",
                true,
                &[
                    &PredefinedMenuItem::undo(app, Some("실행 취소"))?,
                    &PredefinedMenuItem::redo(app, Some("다시 실행"))?,
                    &separator()?,
                    &PredefinedMenuItem::cut(app, Some("잘라내기"))?,
                    &PredefinedMenuItem::copy(app, Some("복사"))?,
                    &PredefinedMenuItem::paste(app, Some("붙여넣기"))?,
                    &PredefinedMenuItem::select_all(app, Some("모두 선택"))?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "보기",
                true,
                &[&PredefinedMenuItem::fullscreen(app, Some("전체 화면"))?],
            )?,
            // Tauri hands these two to AppKit by id: macOS puts its window tiling and its search
            // field there.
            &Submenu::with_id_and_items(
                app,
                WINDOW_SUBMENU_ID,
                "창",
                true,
                &[
                    &PredefinedMenuItem::minimize(app, Some("최소화"))?,
                    &PredefinedMenuItem::maximize(app, Some("확대/축소"))?,
                    &separator()?,
                    &PredefinedMenuItem::close_window(app, Some("창 닫기"))?,
                ],
            )?,
            &Submenu::with_id_and_items(app, HELP_SUBMENU_ID, "도움말", true, &[])?,
        ],
    )
}

#[cfg(test)]
mod tests {
    /// The app's screens are Korean only. A language added to them must be added here too, or
    /// macOS names its own menu items in another one.
    #[test]
    fn info_plist_names_the_language_of_the_screens() {
        let plist = include_str!("../Info.plist");
        let screen = include_str!("../../local/index.html");
        assert!(screen.contains(r#"<html lang="ko">"#));
        let listed: Vec<&str> = plist
            .split("<string>")
            .skip(1)
            .filter_map(|rest| rest.split("</string>").next())
            .collect();
        assert_eq!(listed, ["ko", "ko"]);
    }

    /// Every title is written out: one left to Tauri would be English.
    #[test]
    fn no_item_is_left_to_the_english_default() {
        let source = include_str!("menu.rs");
        let build: String = source
            .split("#[cfg(test)]")
            .next()
            .unwrap()
            .split_whitespace()
            .collect();
        assert!(!build.contains("(app,None"));
        // All but the separator take a title.
        let items = build.matches("PredefinedMenuItem::").count();
        assert_eq!(build.matches("(app,Some(").count(), items - 1);
    }
}
