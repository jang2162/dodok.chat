//! Signing in with a passkey, which the web view cannot use. The login page asks the app to open
//! the browser (`commands::open_sign_in`); the person confirms there and comes back with a
//! `dodok://sign-in` link; the app hands what the link carries to the page that is waiting.
//!
//! The link proves nothing by itself: the page holds the secret of the request and drops every
//! link that is not its own. The app only makes sure that the page is the server's the link names.
//! Nothing here is logged: the link carries the number. Others can still see it: the deep-link
//! plugin also sends every link to the page as `deep-link://new-url`, and on Windows and Linux it
//! is the argument of a second launch. Without the secret it is worth nothing.

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, Url};

use crate::server;
use crate::window::{self, ServerOrigin};

/// To the login page, with `Returned`.
pub const RETURNED_EVENT: &str = "desktop://sign-in-returned";

/// What a `dodok://sign-in?server=<url>&request=<tag>&code=<number>` link carries. No `Debug`,
/// so the number cannot end up in a log line by accident.
#[derive(Clone, PartialEq, Eq)]
pub struct SignInLink {
    pub server: String,
    /// Which request of the page this answers (22 characters of base64url).
    pub request: String,
    /// Six digits.
    pub code: String,
}

#[derive(Clone, Serialize)]
struct Returned {
    request: String,
    code: String,
}

/// Each of the three exactly once and nothing else; anything odd drops the link.
pub fn parse(url: &Url) -> Option<SignInLink> {
    if url.scheme() != "dodok"
        || url.host_str() != Some("sign-in")
        || !matches!(url.path(), "" | "/")
    {
        return None;
    }
    let (mut server, mut request, mut code) = (None, None, None);
    for (name, value) in url.query_pairs() {
        let slot = match name.as_ref() {
            "server" => &mut server,
            "request" => &mut request,
            "code" => &mut code,
            _ => return None,
        };
        if slot.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    let (request, code) = (request?, code?);
    let tag = request.len() == 22
        && request
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    let number = code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit());
    (tag && number).then_some(SignInLink {
        server: server::normalize_server_origin(&server?).ok()?,
        request,
        code,
    })
}

/// The browser's page for `request` on `origin`. The request goes behind the `#`, so it reaches
/// no server log. `None` when it is not what the server makes: nothing the page sends can lead
/// to another address.
pub fn page_url(origin: &str, request: &str) -> Option<Url> {
    let made_by_server = (1..=2048).contains(&request.len())
        && request
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    if !made_by_server {
        return None;
    }
    let mut url = Url::parse(origin).ok()?;
    url.set_path("/sign-in/app");
    url.set_fragment(Some(request));
    Some(url)
}

/// Brings the window forward and hands the link to the server's page in it. A link for another
/// server, or one that comes while the window shows something else, changes nothing: no address
/// screen, no navigation. Returns whether the page got it.
pub fn returned<R: Runtime>(app: &AppHandle<R>, link: SignInLink) -> bool {
    window::show_main(app);
    let ours = app.state::<ServerOrigin>().get().as_deref() == Some(link.server.as_str());
    let on_server = app
        .get_webview_window(window::MAIN)
        .and_then(|main| main.url().ok())
        .is_some_and(|page| server::same_origin(&page, &link.server));
    let SignInLink { request, code, .. } = link;
    ours && on_server
        && app
            .emit_to(window::MAIN, RETURNED_EVENT, Returned { request, code })
            .is_ok()
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::time::Duration;

    use tauri::test::mock_builder;
    use tauri::{Listener, WebviewUrl, WebviewWindowBuilder};

    use super::*;

    const TAG: &str = "AbCdEfGhIjKlMnOpQrSt-_";

    fn link(text: &str) -> Option<SignInLink> {
        parse(&text.parse().unwrap())
    }

    #[test]
    fn reads_only_a_whole_sign_in_link() {
        let good = format!(
            "dodok://sign-in?server=https%3A%2F%2FDodok.Example.com&request={TAG}&code=048320"
        );
        let read = link(&good).expect("a whole link");
        assert!(
            read == SignInLink {
                server: "https://dodok.example.com".into(),
                request: TAG.into(),
                code: "048320".into(),
            }
        );
        let server = "server=https://dodok.example.com";
        for odd in [
            format!("dodok://sign-in?{server}&request={TAG}"),
            format!("dodok://sign-in?{server}&code=048320"),
            format!("dodok://sign-in?request={TAG}&code=048320"),
            format!("dodok://sign-in?{server}&request={TAG}&code=048320&code=111111"),
            format!("dodok://sign-in?{server}&{server}&request={TAG}&code=048320"),
            format!("dodok://sign-in?{server}&request={TAG}&code=048320&next=/c/1"),
            format!("dodok://sign-in?{server}&request={TAG}&code=04832"),
            format!("dodok://sign-in?{server}&request={TAG}&code=04832a"),
            format!("dodok://sign-in?{server}&request={TAG}x&code=048320"),
            format!("dodok://sign-in?{server}&request=short&code=048320"),
            format!("dodok://sign-in?server=http://10.0.0.2&request={TAG}&code=048320"),
            format!("dodok://sign-in?server=https://u:p@a.example.com&request={TAG}&code=048320"),
            format!("dodok://sign-in/x?{server}&request={TAG}&code=048320"),
            format!("dodok://connect?{server}&request={TAG}&code=048320"),
            format!("https://sign-in/?{server}&request={TAG}&code=048320"),
        ] {
            assert!(link(&odd).is_none(), "{odd}");
        }
    }

    #[test]
    fn the_page_cannot_choose_the_address() {
        let origin = "https://dodok.example.com";
        assert_eq!(
            page_url(origin, "abc_-.DEF1").map(String::from).as_deref(),
            Some("https://dodok.example.com/sign-in/app#abc_-.DEF1")
        );
        for bad in [
            "",
            "a b",
            "https://evil.example.com/",
            "a#b",
            "a/../b",
            "//evil.example.com",
            "\\evil.example.com",
            "@evil.example.com",
            "a:b",
            "a?next=b",
            "a%2Fb",
            "a\nb",
            "한글",
        ] {
            assert_eq!(page_url(origin, bad), None, "{bad}");
        }
        assert_eq!(page_url(origin, &"a".repeat(2049)), None);
    }

    /// The page hears about a link of its own server only, and only while it is on the screen.
    #[test]
    fn a_link_reaches_the_page_of_its_own_server_only() {
        let origin = ServerOrigin::default();
        origin.set(Some("https://dodok.example.com".into()));
        let app = mock_builder()
            .manage(origin)
            .build(crate::context())
            .unwrap();
        let main = WebviewWindowBuilder::new(&app, window::MAIN, WebviewUrl::default())
            .build()
            .unwrap();
        let (heard, events) = mpsc::channel();
        main.listen(RETURNED_EVENT, move |event| {
            heard.send(event.payload().to_string()).unwrap();
        });
        let of = |server: &str| SignInLink {
            server: server.into(),
            request: TAG.into(),
            code: "048320".into(),
        };
        let quiet = || events.recv_timeout(Duration::from_millis(50)).is_err();

        // The address screen is up: nobody is waiting there.
        assert!(!returned(app.handle(), of("https://dodok.example.com")));
        assert!(quiet());

        main.navigate("https://dodok.example.com/login".parse().unwrap())
            .unwrap();
        assert!(!returned(app.handle(), of("https://other.example.com")));
        assert!(quiet());
        assert_eq!(
            main.url().unwrap().as_str(),
            "https://dodok.example.com/login"
        );

        assert!(returned(app.handle(), of("https://dodok.example.com")));
        let payload: serde_json::Value =
            serde_json::from_str(&events.recv_timeout(Duration::from_secs(1)).unwrap()).unwrap();
        assert_eq!(
            payload,
            serde_json::json!({ "request": TAG, "code": "048320" })
        );

        // The address was just changed: the old server's page is up until the app restarts.
        app.state::<ServerOrigin>()
            .set(Some("https://new.example.com".into()));
        assert!(!returned(app.handle(), of("https://dodok.example.com")));
        assert!(quiet());
    }
}
