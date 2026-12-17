//! `runner_connect` (spec 6.4.2): ① install the runner when it is missing or another version than
//! asked ② write the token file ③ `setup --non-interactive` ④ `service install`. It stops at the
//! first step that fails and returns every step's output (tokens hidden). Nothing touches an
//! existing config unless the page asked to replace it — the check runs first, before the token
//! file is written (spec 4 「기존 러너를 조용히 덮지 않는다」).

use std::path::Path;
use std::process::Command;
use std::time::Duration;

use crate::commands::types::{
    CommandError, ConfigState, ConnectResult, ConnectStep, ConnectStepName, NpmStatus,
    RunnerConnectArgs,
};

use super::probe::RUNNER_PACKAGE;
use super::{base_env, config, run_bounded, service, Tools};

/// `npm i -g` may take this long (plan Task 6).
const INSTALL_TIMEOUT: Duration = Duration::from_secs(150);

/// An exact version only (plan Global Constraints): `^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`, at most
/// 64 characters. Ranges, tags and anything with a space or a slash are refused.
pub fn valid_version(version: &str) -> bool {
    if version.len() > 64 {
        return false;
    }
    let (core, pre) = match version.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (version, None),
    };
    let numbers: Vec<&str> = core.split('.').collect();
    let core_ok = numbers.len() == 3
        && numbers
            .iter()
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
    let pre_ok = pre.is_none_or(|pre| {
        !pre.is_empty()
            && pre
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    });
    core_ok && pre_ok
}

/// A runner token as the server issues it: `drn_` and base64url.
pub fn valid_token(token: &str) -> bool {
    token.strip_prefix("drn_").is_some_and(|body| {
        (1..=200).contains(&body.len())
            && body
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// Refuses bad input before anything runs.
pub fn validate(args: &RunnerConnectArgs) -> Result<(), CommandError> {
    if !valid_token(args.token.trim()) {
        return Err(CommandError::invalid_input("러너 토큰이 아닙니다"));
    }
    if let Some(version) = &args.version {
        if !valid_version(version) {
            return Err(CommandError::invalid_input(format!(
                "러너 판은 정확한 판(예: 1.2.3)이어야 합니다 — {version}"
            )));
        }
    }
    Ok(())
}

/// Whether ① runs: no runner installed, or another version than the one asked for.
pub fn needs_install(installed: Option<&str>, wanted: Option<&str>) -> bool {
    match (installed, wanted) {
        (None, _) => true,
        (Some(installed), Some(wanted)) => installed != wanted,
        (Some(_), None) => false,
    }
}

/// The npm package spec of ①.
pub fn install_spec(version: Option<&str>) -> String {
    match version {
        Some(v) => format!("{RUNNER_PACKAGE}@{v}"),
        None => RUNNER_PACKAGE.to_string(),
    }
}

fn step(name: ConnectStepName, ok: bool, output: impl Into<String>) -> ConnectStep {
    ConnectStep {
        name,
        ok,
        output: super::mask_tokens(&output.into()),
    }
}

fn install(tools: &Tools, version: Option<&str>) -> ConnectStep {
    let name = ConnectStepName::Install;
    let spec = install_spec(version);
    let terminal = format!("터미널에서 npm i -g {spec} 를 실행한 뒤 「다시 점검」을 누르세요");
    if !tools.node.usable() {
        return step(name, false, "Node 22 이상이 필요합니다");
    }
    let Some(npm) = tools.npm.path.as_ref() else {
        return step(name, false, format!("npm 을 찾지 못했습니다 — {terminal}"));
    };
    if tools.npm.line().status == NpmStatus::NeedsAdmin || !tools.npm.writable {
        return step(
            name,
            false,
            format!("관리자 권한이 필요한 자리입니다 — {terminal}"),
        );
    }
    let mut command = Command::new(npm);
    command
        .args(["i", "-g", &spec])
        .current_dir(&tools.home)
        .env_clear()
        .envs(base_env(&tools.path));
    match run_bounded(command, INSTALL_TIMEOUT) {
        Ok(out) if out.ok() => step(name, true, service::tail(&out.shown())),
        Ok(out) => step(name, false, service::tail(&out.shown())),
        Err(e) => step(name, false, format!("npm i -g {spec}: {e}")),
    }
}

/// What `run` checks before it installs or writes anything: an existing config is replaced only
/// when the page asked to and the file is a runner config (`serverUrl` in a JSON object), and the
/// token file beside it is written only when it is missing or holds a runner token (a failed
/// connection that stopped after ② may be run again).
pub fn preflight(
    config_path: &Path,
    saved_origin: &str,
    replace: bool,
) -> Result<(), CommandError> {
    if std::fs::symlink_metadata(config_path).is_ok() {
        if !replace {
            return Err(CommandError::failed(
                "설정 파일이 이미 있습니다 — 바꾸려면 replace 로 다시 부르세요",
            ));
        }
        let state = config::classify(config_path, saved_origin).state;
        if !matches!(state, ConfigState::SameServer | ConfigState::OtherServer) {
            return Err(CommandError::failed(format!(
                "러너 설정 파일이 아닙니다 — {}",
                config_path.display()
            )));
        }
    }
    let token_path = config::token_file_for(config_path);
    match std::fs::read_to_string(&token_path) {
        Ok(text) if config::is_runner_token_file(&text) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(CommandError::failed(format!(
            "러너 토큰 파일이 아닌 파일이 있습니다 — {}",
            token_path.display()
        ))),
    }
}

/// The connection, step by step. `saved_origin` is the server the app opens — the runner is
/// pointed at it, never at a page-sent address.
pub fn run(
    tools: &mut Tools,
    saved_origin: &str,
    config_path: &Path,
    args: &RunnerConnectArgs,
) -> Result<ConnectResult, CommandError> {
    validate(args)?;
    preflight(config_path, saved_origin, args.replace)?;
    let mut result = ConnectResult {
        config_path: config_path.to_string_lossy().into_owned(),
        steps: Vec::new(),
    };

    // ① The runner.
    let wanted = args.version.as_deref();
    if needs_install(tools.npm.runner_version.as_deref(), wanted) {
        let installed = install(tools, wanted);
        let ok = installed.ok;
        result.steps.push(installed);
        if !ok {
            return Ok(result);
        }
        if let Some(prefix) = tools.npm.prefix.as_deref() {
            tools.npm.runner_version = super::probe::runner_version(prefix);
        }
    } else {
        result.steps.push(step(
            ConnectStepName::Install,
            true,
            format!(
                "이미 설치돼 있습니다 — {}",
                tools.npm.runner_version.as_deref().unwrap_or("")
            ),
        ));
    }
    let Some(runner) = tools.runner() else {
        result.steps.push(step(
            ConnectStepName::Token,
            false,
            "설치한 러너를 찾지 못했습니다",
        ));
        return Ok(result);
    };

    // ② The token, beside the config (the runner's tokenFileFor).
    let token_path = config::token_file_for(config_path);
    match config::write_token(&token_path, args.token.trim()) {
        Ok(()) => result.steps.push(step(
            ConnectStepName::Token,
            true,
            format!("토큰을 저장했습니다 — {}", token_path.display()),
        )),
        Err(e) => {
            result.steps.push(step(
                ConnectStepName::Token,
                false,
                format!("토큰을 저장하지 못했습니다 — {e}"),
            ));
            return Ok(result);
        }
    }

    // ③ The config.
    let mut setup = vec!["setup", "--non-interactive", "--server", saved_origin];
    if args.replace {
        setup.push("--replace");
    }
    let out = service::run_runner(&runner, tools, &setup, config_path)?;
    result
        .steps
        .push(step(ConnectStepName::Setup, out.ok(), out.shown()));
    if !out.ok() {
        return Ok(result);
    }

    // ④ The service, with the found node and this PATH written into it.
    let out = service::run_runner(&runner, tools, &["service", "install"], config_path)?;
    result.steps.push(step(
        ConnectStepName::Service,
        out.ok(),
        service::tail(&out.shown()),
    ));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(version: Option<&str>) -> RunnerConnectArgs {
        RunnerConnectArgs {
            token: "drn_AbC123-_xyz".into(),
            config_path: None,
            version: version.map(str::to_string),
            replace: false,
        }
    }

    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    use crate::commands::types::{ErrorCode, PathSource};
    use crate::runner::probe::{Node, Npm};

    const SAVED: &str = "https://h";

    struct Scratch {
        dir: PathBuf,
    }

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "dodok-desktop-connect-{name}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("runner")).unwrap();
            Scratch { dir }
        }
        fn config(&self) -> PathBuf {
            self.dir.join("runner/config.json")
        }
        fn token(&self) -> PathBuf {
            self.dir.join("runner/token")
        }
        /// Tools whose runner is a shell script that prints and fails at ③ (`setup`): no npm, no
        /// node, no real runner runs.
        fn tools(&self) -> Tools {
            let prefix = self.dir.join("prefix");
            let entry = service::runner_entry(&prefix);
            std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
            std::fs::write(&entry, "echo \"fake runner $1\" >&2\nexit 1\n").unwrap();
            Tools {
                home: self.dir.clone(),
                path: super::super::BASE_PATH.to_string(),
                path_source: PathSource::KnownDirs,
                node: Node {
                    path: Some(PathBuf::from("/bin/sh")),
                    version: Some("v24.0.0".into()),
                },
                npm: Npm {
                    path: None,
                    prefix: Some(prefix),
                    runner_version: Some("1.0.0".into()),
                    writable: false,
                },
            }
        }
        fn connect(&self, replace: bool) -> Result<ConnectResult, CommandError> {
            let mut a = args(None);
            a.replace = replace;
            run(&mut self.tools(), SAVED, &self.config(), &a)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    /// An existing config without `replace` is refused before ① and ②: the token file beside it
    /// keeps its contents and permissions (spec 6.4.3).
    #[test]
    fn existing_config_without_replace_is_refused_before_anything() {
        let s = Scratch::new("existing");
        std::fs::write(s.config(), r#"{"serverUrl":"https://h"}"#).unwrap();
        std::fs::write(s.token(), "drn_old\n").unwrap();
        std::fs::set_permissions(s.token(), std::fs::Permissions::from_mode(0o640)).unwrap();
        let refused = s.connect(false).unwrap_err();
        assert_eq!(refused.code, ErrorCode::Failed);
        assert!(
            refused.message.contains("이미 있습니다"),
            "{}",
            refused.message
        );
        assert_eq!(std::fs::read_to_string(s.token()).unwrap(), "drn_old\n");
        assert_eq!(mode(&s.token()), 0o640);
    }

    /// `replace` takes a runner config only (same or other server): another file named
    /// `config.json` is never handed to `setup --replace`, and nothing is written.
    #[test]
    fn replace_refuses_non_runner_file() {
        let s = Scratch::new("replace");
        for other in ["export PATH=/x\n", "{}", r#"{"tokenFile":"~/t"}"#, "[1]"] {
            std::fs::write(s.config(), other).unwrap();
            let refused = s.connect(true).unwrap_err();
            assert_eq!(refused.code, ErrorCode::Failed, "{other}");
            assert_eq!(
                refused.message,
                format!("러너 설정 파일이 아닙니다 — {}", s.config().display()),
                "{other}"
            );
            assert_eq!(std::fs::read_to_string(s.config()).unwrap(), other);
            assert!(!s.token().exists(), "{other}");
        }
        // A runner config — this server's or another's — goes on to ② and ③.
        for runner_config in [
            r#"{"serverUrl":"https://h"}"#,
            r#"{"serverUrl":"https://o"}"#,
        ] {
            std::fs::write(s.config(), runner_config).unwrap();
            let _ = std::fs::remove_file(s.token());
            let result = s.connect(true).unwrap();
            let names: Vec<_> = result.steps.iter().map(|st| st.name).collect();
            assert_eq!(
                names,
                [
                    ConnectStepName::Install,
                    ConnectStepName::Token,
                    ConnectStepName::Setup
                ],
                "{runner_config}"
            );
            assert!(!result.steps[2].ok);
            assert!(result.steps[2].output.contains("fake runner setup"));
        }
    }

    /// A dangling `config.json` link is not 「no config」: `setup` would follow it and write the
    /// config wherever it points, outside the home too. Refused with or without `replace`, and
    /// the token file beside it is not written.
    #[test]
    fn broken_symlink_config_is_refused() {
        let s = Scratch::new("dangling");
        let target = s.dir.join("elsewhere").join("config.json");
        std::os::unix::fs::symlink(&target, s.config()).unwrap();
        for replace in [false, true] {
            let refused = s.connect(replace).unwrap_err();
            assert_eq!(refused.code, ErrorCode::Failed, "replace={replace}");
            assert!(!s.token().exists(), "replace={replace}");
            assert!(!target.exists(), "replace={replace}");
        }
    }

    /// The token file is written when it is missing or holds a runner token (a second try after
    /// ③ failed), and refused when it holds anything else.
    #[test]
    fn token_file_overwritten_only_when_runner_token() {
        let s = Scratch::new("token");
        for other in [
            "ssh-rsa AAAA\n",
            "drn_a\ndrn_b\n",
            "drn_has space\n",
            "",
            "x",
        ] {
            std::fs::write(s.token(), other).unwrap();
            let refused = s.connect(false).unwrap_err();
            assert_eq!(refused.code, ErrorCode::Failed, "{other:?}");
            assert_eq!(
                refused.message,
                format!(
                    "러너 토큰 파일이 아닌 파일이 있습니다 — {}",
                    s.token().display()
                ),
                "{other:?}"
            );
            assert_eq!(std::fs::read_to_string(s.token()).unwrap(), other);
        }
        // A directory where the token file goes.
        std::fs::remove_file(s.token()).unwrap();
        std::fs::create_dir(s.token()).unwrap();
        assert_eq!(s.connect(false).unwrap_err().code, ErrorCode::Failed);
        std::fs::remove_dir(s.token()).unwrap();

        for earlier in [None, Some("drn_earlier\n"), Some("drn_earlier")] {
            match earlier {
                Some(text) => std::fs::write(s.token(), text).unwrap(),
                None => {
                    let _ = std::fs::remove_file(s.token());
                }
            }
            let result = s.connect(false).unwrap();
            assert!(result.steps[1].ok, "{earlier:?}");
            assert_eq!(
                std::fs::read_to_string(s.token()).unwrap(),
                "drn_AbC123-_xyz\n",
                "{earlier:?}"
            );
            assert_eq!(mode(&s.token()), 0o600);
        }
    }

    #[test]
    fn connect_refuses_bad_version_strings() {
        for bad in [
            "latest",
            "^1.0.0",
            "~1.0.0",
            "../x",
            "1.0.0 && rm",
            "1.0.0;rm -rf /",
            "1.0",
            "v1.0.0",
            "1.0.0-",
            "1.0.0-beta/x",
            "1.0.0\n",
            "",
            &format!("1.0.0-{}", "a".repeat(64)),
        ] {
            assert!(!valid_version(bad), "{bad:?}");
            let refused = validate(&args(Some(bad))).unwrap_err();
            assert_eq!(
                refused.code,
                crate::commands::types::ErrorCode::InvalidInput,
                "{bad:?}"
            );
        }
        for good in ["1.0.0", "0.12.3", "10.20.30", "1.0.0-beta.1", "1.0.0-rc-2"] {
            assert!(valid_version(good), "{good}");
            assert!(validate(&args(Some(good))).is_ok());
        }
        assert!(validate(&args(None)).is_ok());
    }

    #[test]
    fn connect_refuses_what_is_not_a_runner_token() {
        for bad in [
            "", "drn_", "abc", "dpt_abc", "drn_a b", "drn_a;rm", "drn_가",
        ] {
            let mut a = args(None);
            a.token = bad.into();
            assert!(validate(&a).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn install_runs_when_missing_or_another_version() {
        assert!(needs_install(None, None));
        assert!(needs_install(None, Some("1.2.3")));
        assert!(needs_install(Some("1.2.2"), Some("1.2.3")));
        assert!(!needs_install(Some("1.2.3"), Some("1.2.3")));
        assert!(!needs_install(Some("1.2.3"), None));
        assert_eq!(install_spec(None), "@dodok/runner");
        assert_eq!(install_spec(Some("1.2.3")), "@dodok/runner@1.2.3");
    }
}
