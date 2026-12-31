# Connect a runner

Run Claude Code, Codex, or OpenCode agents on your own computer and use them in dodok. For anyone with a computer that holds the projects.

A runner is a command-line program, `dodok-runner`. It connects out to the server and opens no port on your computer.

## Before you start

- macOS or Linux, with Node.js 22 or later.
- Claude Code on that computer, signed in. Run `claude` and use `/login` if you are not. For Codex, see [Use Codex](#use-codex). For OpenCode, see [Use OpenCode](#use-opencode).

## 1. Issue a runner token

1. Open **설정** (Settings), then the **연결** (Connections) tab.
2. Select **연결 추가** (Add connection), then **러너** (Runner).
3. Select **새 러너 토큰 발급** (Issue a new runner token), enter a label, and select **발급** (Issue).
4. Copy the token (`drn_…`) and the server address. The token is shown only once.

## 2. Install and start the runner

1. Install the runner.

   ```bash
   npm i -g @dodok/runner
   ```

2. Start it.

   ```bash
   dodok-runner
   ```

3. Answer the questions: the server address, the token, and whether to set a security ceiling. Press Enter at the last question to save and connect.

The terminal prints `연결됨(서버 …)` (connected), and the runner's page shows **연결됨** (Connected).

To keep the runner going after you close the terminal, stop it with Ctrl+C and register it as a service.

```bash
dodok-runner service install
```

## 3. Choose where agents can work

1. On the runner's page, find the **실행 설정** (Run settings) card.
2. Enter a folder in **루트 경로** (Root path), for example `~/src`, and select **루트 추가** (Add root).
3. Select **저장** (Save).

You can add projects only from inside these folders. Keep the list short.

> [!WARNING]
> The permission limits `auto` and `bypassPermissions` let agents run tools without asking. Allowing access outside the working directory lets agents reach files outside the roots. The app asks again before it saves these.

## 4. Add a project and create an agent

1. In the **프로젝트** (Projects) card, select **프로젝트 추가** (Add project), pick a folder, and select **확인하고 추가** (Check and add).
2. Open the project and select **에이전트 만들기** (Create agent).
3. Enter a handle, a name, and instructions, then select **만들기** (Create).

Add the agent to a channel to start talking to it.

In a git project, you can give each task its own worktree: select **워크트리 만들기** (Create worktree) on the project.

## Use Codex

The computer needs Codex 0.180.0 or later, signed in with `codex login`. It works on macOS and Linux.

1. In **실행 설정** (Run settings) on the runner's page, turn on **Codex 켜기** (Turn on Codex) and select **저장** (Save).
2. Check that **에이전트 프로그램** (Agent programs) shows its version and sign-in.
3. When you create an agent, choose a **Codex** model under **프로그램과 모델** (Program and model). You can change it later.

Commands of a Codex agent run in a sandbox. They can read the project folder. Writing files and using the network need your approval. With `acceptEdits`, edits to files inside the project are not asked about.

- `auto` runs as `acceptEdits`.
- Git commits need your approval. If `~/.gitconfig` holds a password or token, every git command does.
- Except in `plan` and `dontAsk`, commands can read `/tmp` without asking. Do not keep secrets there.
- The text in `~/.codex/AGENTS.md` reaches the agent as instructions. The project's `AGENTS.md` and `.codex` do not.
- If you chose to always allow a command in Codex in a terminal, commands you approve in dodok cannot use the network. Remove the allow rules in `~/.codex/rules` to lift this.
- On a computer where the sandbox does not work, the agent does not run. Docker containers and some Linux systems are like this.

To keep the sign-in separate, name a folder in `~/.dodok-runner/config.json` and sign in with that folder.

```json
"programs": { "codex": { "configDir": "~/.dodok-runner/codex" } }
```

```bash
CODEX_HOME=~/.dodok-runner/codex codex login
```

## Use OpenCode

The computer needs OpenCode 2.5.1, 2.6.7, or 2.7.0, signed in with `opencode auth login`. It works on macOS and Linux.

1. In **실행 설정** (Run settings) on the runner's page, turn on **OpenCode 켜기** (Turn on OpenCode) and select **저장** (Save).
2. Check that **에이전트 프로그램** (Agent programs) shows its version and sign-in.
3. When you create an agent, choose an **OpenCode** model under **프로그램과 모델** (Program and model). You can change it later.

> [!WARNING]
> OpenCode has no sandbox. A command you approve can also use files outside the project and the network. Read the whole command on the card before you approve it.

- Editing files and running commands need your approval. With `acceptEdits`, edits to files inside the project are not asked about. `auto` runs as `acceptEdits`.
- Commands you chose to always allow in OpenCode in a terminal are still asked about in dodok. **항상 허용** (Always allow) in dodok lasts only for that run.
- `opencode.json` is not read. You cannot use models and providers that are set only there.
- `AGENTS.md`, plugins, skills, and MCP servers are not used, neither the project's nor your own.
- Other versions do not run. OpenCode updates itself, so it can suddenly show **사용할 수 없음** (Unavailable). Update the runner, or run `opencode upgrade 2.7.0` on that computer.

To keep the sign-in separate, name a folder in `~/.dodok-runner/config.json` and sign in with that folder.

```json
"programs": { "opencode": { "configDir": "~/.dodok-runner/opencode" } }
```

```bash
XDG_DATA_HOME=~/.dodok-runner/opencode opencode auth login --standalone
```

## Files that people attach

The runner saves attached files in `~/.dodok-runner/files` on its computer, not in the project folder. They are deleted 30 days after the agent last ran in that conversation. If they take more than 2 GiB, the conversations unused the longest are deleted first. Deleting a message in dodok does not delete the runner's copy earlier. If an agent read a file from a direct message or private channel that you linked in your message, the runner deletes that file when the run ends.

An agent can read the files of its own conversation without asking. The file tools cannot open files from other conversations. These can still reach them, as they can reach other files on the computer:

- A shell command that you approve, or that the program allows on its own
- An agent whose permission mode is `bypassPermissions`
- A shell command of an agent that may work outside its working directory. For Codex, this applies to everything it reads
- An agent whose project folder contains `~/.dodok-runner`, such as your home folder. It can find these files when it searches the whole project folder, but it still cannot open another conversation's folder directly. For Codex, this applies to everything it reads

## Set a security ceiling

Run settings are changed in the app. To set limits that the app cannot exceed, add a `ceiling` to `~/.dodok-runner/config.json` on the computer.

```json
{
  "serverUrl": "https://chat.example.com",
  "tokenFile": "~/.dodok-runner/token",
  "ceiling": {
    "roots": [{ "id": "src", "path": "~/src", "label": "My repositories" }],
    "programs": { "claude": { "maxPermissionMode": "default", "allowOutsideWorkdir": false } }
  }
}
```

Only the fields in `ceiling` are limited. Select **다시 시작** (Restart) on the runner's page to apply the file.

## Update the runner

When a newer version exists, the runner's page shows **러너 업데이트** (Update runner). Select it, then **업데이트** (Update). If an agent is working, the update starts after the work is done.

To update several runners and Gateways at once, open **설정** (Settings) → **연결** (Connections), select **업데이트** (Update) at the top, choose the ones to update, and select **N개 업데이트** (Update N). They are updated one at a time, and running work is not interrupted. For the ones the app cannot update, you get a command to run on that computer.

## Replace the token

1. Stop the runner.
2. On the runner's page, select **재발급** (Reissue) and copy the new token.
3. Run `dodok-runner token`, paste the token, and start the runner again.

Projects and agents stay as they are.

## Next

- [Work with agents](work-with-agents.md)
- [Connect an OpenClaw Gateway](connect-openclaw.md)
- [Troubleshooting](../troubleshooting.md)
