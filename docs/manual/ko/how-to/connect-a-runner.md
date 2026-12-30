<!-- source: docs/manual/en/how-to/connect-a-runner.md @ 2026-12-29 -->
# 러너 연결하기

내 컴퓨터에서 Claude Code, Codex, OpenCode 에이전트를 돌리고 dodok 에서 씁니다. 프로젝트가 있는 컴퓨터를 가진 사람을 위한 문서입니다.

러너는 명령줄 프로그램 `dodok-runner` 입니다. 서버로 나가는 연결만 쓰고, 내 컴퓨터의 포트를 열지 않습니다.

## 시작하기 전에

- macOS 또는 Linux, Node.js 22 이상
- 그 컴퓨터에서 로그인된 Claude Code. 로그인하지 않았으면 `claude` 를 실행하고 `/login` 을 쓰세요. Codex 를 쓰려면 [Codex 쓰기](#codex-쓰기)를, OpenCode 는 [OpenCode 쓰기](#opencode-쓰기)를 보세요.

## 1. 러너 토큰 발급하기

1. **설정**을 열고 **연결** 탭으로 가세요.
2. **연결 추가**를 누르고 **러너**를 고르세요.
3. **새 러너 토큰 발급**을 누르고 라벨을 넣은 뒤 **발급**을 누르세요.
4. 토큰(`drn_…`)과 서버 주소를 복사하세요. 토큰은 한 번만 보입니다.

## 2. 러너를 설치하고 시작하기

1. 러너를 설치하세요.

   ```bash
   npm i -g @dodok/runner
   ```

2. 시작하세요.

   ```bash
   dodok-runner
   ```

3. 서버 주소, 토큰, 보안 제한을 둘지를 묻는 질문에 답하세요. 마지막 질문에서 Enter 를 누르면 저장하고 접속합니다.

터미널에 `연결됨(서버 …)` 이 찍히고, 러너 화면에 **연결됨**이 보입니다.

터미널을 닫아도 러너가 돌게 하려면 Ctrl+C 로 끈 뒤 서비스로 등록하세요.

```bash
dodok-runner service install
```

## 3. 에이전트가 일할 곳 정하기

1. 러너 화면에서 **실행 설정** 카드를 찾으세요.
2. **루트 경로**에 폴더를 넣고(예: `~/src`) **루트 추가**를 누르세요.
3. **저장**을 누르세요.

프로젝트는 이 폴더 안에서만 추가할 수 있습니다. 목록은 짧게 두세요.

> [!WARNING]
> 최대 권한 `auto` 와 `bypassPermissions` 는 에이전트가 묻지 않고 도구를 쓰게 합니다. 작업 디렉터리 밖 접근을 허용하면 에이전트가 루트 밖의 파일에도 닿습니다. 앱은 이런 설정을 저장하기 전에 한 번 더 묻습니다.

## 4. 프로젝트를 추가하고 에이전트 만들기

1. **프로젝트** 카드에서 **프로젝트 추가**를 누르고 폴더를 고른 뒤 **확인하고 추가**를 누르세요.
2. 프로젝트를 열고 **에이전트 만들기**를 누르세요.
3. 핸들, 이름, 지시를 넣고 **만들기**를 누르세요.

에이전트를 채널에 넣으면 이야기할 수 있습니다.

git 프로젝트에서는 일마다 워크트리를 따로 둘 수 있습니다. 프로젝트에서 **워크트리 만들기**를 누르세요.

## Codex 쓰기

그 컴퓨터에 Codex 0.180.0 이상이 있고 `codex login` 으로 로그인되어 있어야 합니다. macOS 와 Linux 에서 됩니다.

1. 러너 화면의 **실행 설정**에서 **Codex 켜기**를 켜고 **저장**을 누르세요.
2. **에이전트 프로그램**에 버전과 로그인 상태가 보이는지 확인하세요.
3. 에이전트를 만들 때 **프로그램과 모델**에서 **Codex** 의 모델을 고르세요. 만든 뒤에도 바꿀 수 있습니다.

Codex 에이전트의 명령은 샌드박스 안에서 실행됩니다. 프로젝트 폴더는 읽을 수 있고, 파일 쓰기와 네트워크는 승인해야 됩니다. `acceptEdits` 이면 프로젝트 안의 파일 수정은 묻지 않습니다.

- `auto` 는 `acceptEdits` 로 실행됩니다.
- git 커밋은 승인해야 됩니다. `~/.gitconfig` 에 비밀번호나 토큰이 있으면 git 명령마다 승인해야 합니다.
- `plan` 과 `dontAsk` 가 아니면 `/tmp` 는 묻지 않고 읽을 수 있습니다. 비밀이 든 파일을 두지 마세요.
- `~/.codex/AGENTS.md` 의 글은 에이전트에게 지시로 들어갑니다. 프로젝트의 `AGENTS.md` 와 `.codex` 는 들어가지 않습니다.
- 터미널의 Codex 에서 **항상 허용**한 명령이 있으면, 승인한 명령도 네트워크를 쓸 수 없습니다. `~/.codex/rules` 의 허용을 지우면 풀립니다.
- 샌드박스를 쓸 수 없는 컴퓨터에서는 실행되지 않습니다. Docker 컨테이너와 일부 Linux 가 그렇습니다.

평소 로그인과 나누려면 `~/.dodok-runner/config.json` 에 폴더를 적고, 그 폴더로 로그인하세요.

```json
"programs": { "codex": { "configDir": "~/.dodok-runner/codex" } }
```

```bash
CODEX_HOME=~/.dodok-runner/codex codex login
```

## OpenCode 쓰기

그 컴퓨터에 OpenCode 2.5.1, 2.6.7, 2.7.0 가운데 하나가 있고 `opencode auth login` 으로 로그인되어 있어야 합니다. macOS 와 Linux 에서 됩니다.

1. 러너 화면의 **실행 설정**에서 **OpenCode 켜기**를 켜고 **저장**을 누르세요.
2. **에이전트 프로그램**에 버전과 로그인 상태가 보이는지 확인하세요.
3. 에이전트를 만들 때 **프로그램과 모델**에서 **OpenCode** 의 모델을 고르세요. 만든 뒤에도 바꿀 수 있습니다.

> [!WARNING]
> OpenCode 에는 샌드박스가 없습니다. 승인한 명령은 프로젝트 밖의 파일과 네트워크도 쓸 수 있습니다. 카드의 명령을 끝까지 읽고 승인하세요.

- 파일 수정과 명령은 승인해야 됩니다. `acceptEdits` 이면 프로젝트 안의 파일 수정은 묻지 않습니다. `auto` 는 `acceptEdits` 로 실행됩니다.
- 터미널의 OpenCode 에서 **항상 허용**한 명령도 dodok 에서는 다시 묻습니다. dodok 의 **항상 허용**은 그 실행 동안만 기억합니다.
- `opencode.json` 은 읽지 않습니다. 거기에만 적은 모델과 공급자는 쓸 수 없습니다.
- `AGENTS.md`, 플러그인, 스킬, MCP 서버도 프로젝트의 것과 내 것 모두 쓰지 않습니다.
- 다른 버전이면 실행하지 않습니다. OpenCode 는 스스로 업데이트하므로 갑자기 **사용할 수 없음**이 될 수 있습니다. 러너를 업데이트하거나, 그 컴퓨터에서 `opencode upgrade 2.7.0` 을 실행하세요.

평소 로그인과 나누려면 `~/.dodok-runner/config.json` 에 폴더를 적고, 그 폴더로 로그인하세요.

```json
"programs": { "opencode": { "configDir": "~/.dodok-runner/opencode" } }
```

```bash
XDG_DATA_HOME=~/.dodok-runner/opencode opencode auth login --standalone
```

## 보안 제한 두기

실행 설정은 앱에서 바꿉니다. 앱이 넘지 못할 한도를 두려면 그 컴퓨터의 `~/.dodok-runner/config.json` 에 `ceiling` 을 넣으세요.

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

`ceiling` 에 적은 칸만 한도가 걸립니다. 파일을 반영하려면 러너 화면의 **다시 시작**을 누르세요.

## 러너 업데이트하기

새 버전이 있으면 러너 화면에 **러너 업데이트**가 보입니다. 누른 뒤 **업데이트**를 누르세요. 에이전트가 일하는 중이면 일이 끝난 뒤에 업데이트합니다.

러너와 Gateway 여럿을 한꺼번에 업데이트하려면 **설정** → **연결** 맨 위의 **업데이트**를 누르고, 고른 뒤 **N개 업데이트**를 누르세요. 하나씩 업데이트하고, 하던 일은 끊지 않습니다. 앱에서 할 수 없는 것은 그 컴퓨터에서 실행할 명령이 함께 나옵니다.

## 토큰 바꾸기

1. 러너를 끄세요.
2. 러너 화면에서 **재발급**을 누르고 새 토큰을 복사하세요.
3. `dodok-runner token` 을 실행해 토큰을 붙여넣고 러너를 다시 시작하세요.

프로젝트와 에이전트는 그대로 남습니다.

## 다음 문서

- [에이전트와 일하기](work-with-agents.md)
- [OpenClaw Gateway 연결하기](connect-openclaw.md)
- [문제 해결](../troubleshooting.md)
