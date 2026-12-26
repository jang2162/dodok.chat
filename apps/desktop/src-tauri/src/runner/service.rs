//! The installed runner's `service` commands (Task 3): `status --json`, `install`, `restart` and
//! `logs` (the last 200 lines, never `-f`). The runner is run as `<node> <entry>` with the node
//! the check found, so `service install` writes that node and this PATH into the service.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use serde::Deserialize;

use crate::commands::types::{CommandError, RunnerServiceResult, ServiceAction, ServiceState};

use super::{base_env, run_bounded, RunOutput, Tools};

/// How long a runner command may take (`service install` waits for launchd to start it).
const SERVICE_TIMEOUT: Duration = Duration::from_secs(60);

/// The longest output handed to the page (the end is kept: the last lines tell what happened).
const OUTPUT_MAX: usize = 16 * 1024;

/// The runner as the app runs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Runner {
    pub node: PathBuf,
    pub entry: PathBuf,
}

/// The runner's entry file in an npm global prefix.
pub fn runner_entry(prefix: &Path) -> PathBuf {
    prefix.join("lib/node_modules/@dodok/runner/dist/main.js")
}

#[derive(Debug, Deserialize)]
struct StatusJson {
    kind: Option<String>,
    registered: bool,
    running: bool,
}

/// The state in `service status --json`'s line: no service manager is `unsupported`, a name
/// another config holds reads as not registered (the runner says `registered:false`).
pub fn parse_status(stdout: &str) -> Option<ServiceState> {
    let status: StatusJson = stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str(line.trim()).ok())?;
    Some(match (status.kind, status.registered, status.running) {
        (None, _, _) => ServiceState::Unsupported,
        (Some(_), false, _) => ServiceState::NotRegistered,
        (Some(_), true, true) => ServiceState::Running,
        (Some(_), true, false) => ServiceState::Stopped,
    })
}

/// The end of `text`, at most `OUTPUT_MAX` bytes, cut on a character boundary.
pub fn tail(text: &str) -> String {
    if text.len() <= OUTPUT_MAX {
        return text.to_string();
    }
    let mut start = text.len() - OUTPUT_MAX;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("…{}", &text[start..])
}

/// Runs the runner with `args` and `--config <config>`.
pub fn run_runner(
    runner: &Runner,
    tools: &Tools,
    args: &[&str],
    config: &Path,
) -> Result<RunOutput, CommandError> {
    let mut command = Command::new(&runner.node);
    command
        .arg(&runner.entry)
        .args(args)
        .arg("--config")
        .arg(config)
        .current_dir(&tools.home)
        .env_clear()
        .envs(base_env(&tools.path));
    run_bounded(command, SERVICE_TIMEOUT).map_err(|e| CommandError::failed(e.to_string()))
}

/// `service status --json` for `config`, and its line for the page.
pub fn status(runner: &Runner, tools: &Tools, config: &Path) -> (ServiceState, String) {
    match run_runner(runner, tools, &["service", "status", "--json"], config) {
        Ok(out) => (
            parse_status(&out.stdout).unwrap_or(ServiceState::NotRegistered),
            out.shown(),
        ),
        Err(e) => (ServiceState::NotRegistered, e.message),
    }
}

/// `runner_service`. `status` always answers; the others refuse with the runner's own words
/// (its last lines) when it exits non-zero.
pub fn act(
    tools: &Tools,
    action: ServiceAction,
    config: &Path,
) -> Result<RunnerServiceResult, CommandError> {
    let Some(runner) = tools.runner() else {
        return match action {
            ServiceAction::Status => Ok(RunnerServiceResult {
                state: ServiceState::NotRegistered,
                output: String::new(),
            }),
            _ => Err(CommandError::failed(
                "러너가 설치되어 있지 않습니다. 먼저 「연결」로 설치하세요",
            )),
        };
    };
    if action == ServiceAction::Status {
        let (state, output) = status(&runner, tools, config);
        return Ok(RunnerServiceResult { state, output });
    }
    let verb = match action {
        ServiceAction::Install => "install",
        ServiceAction::Restart => "restart",
        ServiceAction::Logs => "logs",
        ServiceAction::Status => unreachable!(),
    };
    let out = run_runner(&runner, tools, &["service", verb], config)?;
    if !out.ok() {
        return Err(CommandError::failed(tail(&out.shown())));
    }
    let (state, _) = status(&runner, tools, config);
    Ok(RunnerServiceResult {
        state,
        output: tail(&out.shown()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_json_maps_to_the_contract_states() {
        let line = |kind: &str, registered: bool, running: bool| {
            format!(
                r#"{{"kind":{kind},"registered":{registered},"running":{running},"pid":null,"lastExit":null,"name":"chat.dodok.runner"}}"#
            )
        };
        assert_eq!(
            parse_status(&line("\"launchd\"", true, true)),
            Some(ServiceState::Running)
        );
        assert_eq!(
            parse_status(&line("\"systemd\"", true, false)),
            Some(ServiceState::Stopped)
        );
        assert_eq!(
            parse_status(&line("\"launchd\"", false, false)),
            Some(ServiceState::NotRegistered)
        );
        assert_eq!(
            parse_status(&line("null", false, false)),
            Some(ServiceState::Unsupported)
        );
        // Whatever else the runner printed before its one line.
        assert_eq!(
            parse_status(&format!("warning\n{}\n", line("\"launchd\"", true, true))),
            Some(ServiceState::Running)
        );
        assert_eq!(parse_status("등록: 아니오"), None);
        assert_eq!(parse_status(""), None);
    }

    #[test]
    fn runner_entry_is_the_global_install() {
        assert_eq!(
            runner_entry(Path::new("/opt/homebrew")),
            PathBuf::from("/opt/homebrew/lib/node_modules/@dodok/runner/dist/main.js")
        );
    }

    #[test]
    fn tail_keeps_the_end_on_a_char_boundary() {
        assert_eq!(tail("short"), "short");
        let long = "가".repeat(OUTPUT_MAX);
        let cut = tail(&long);
        assert!(cut.starts_with('…'));
        assert!(cut.len() <= OUTPUT_MAX + '…'.len_utf8());
    }
}
