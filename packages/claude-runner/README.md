# @dodok/runner

[dodok](https://github.com/jang2162/dodok.chat) 의 러너 CLI `dodok-runner`. 사람의 머신에서 dodok 앱이 만든 에이전트를 그 머신의 프로젝트 디렉터리에서 돌려(지금 프로그램은 Claude Code — [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk)) dodok 채널에 붙인다. 러너는 서버로 **나가는** 연결 하나(Socket.IO `/runner`)만 쓰고, 머신 쪽 포트는 열지 않는다.

## 설치

Node 22 이상(저장소가 재는 판은 24), macOS 또는 Linux.

```bash
npm i -g @dodok/runner
dodok-runner --version
```

설치할 때 npm 이 Claude Agent SDK(과 플랫폼별 번들 CLI, 약 340 MB, 내려받기는 약 160 MB)를 받는다 — 러너 번들은 SDK 를 품지 않는다.

러너는 이 머신에 **설치된 `claude`** 로 돈다 — 러너를 띄운 셸의 `PATH` 에서 찾고, 없으면 SDK 에 든 번들 CLI 로 돈다. 다른 실행 파일을 쓰려면 설정의 `programs.claude` 에 `"executable": "<경로>"` 를 적는다(그 경로가 없거나 실행할 수 없으면 번들로 돌아가지 않고 그 프로그램을 쓸 수 없다고 알린다). 설정 → 에이전트와 연결의 러너 상세가 판본 뒤에 「(설치됨)」·「(내장)」으로 보인다.

npm 판은 서버와 다른 빌드일 수 있다 — 설정 → 에이전트와 연결의 러너 상세 토큰 줄이 「서버와 다른 빌드입니다」로 알려도 npm 판이면 정상이다. 서버와 **같은 빌드**가 필요하면 그 상세 「설치 안내」의 접힌 「서버와 같은 빌드로 설치」에서 서버가 품은 tgz 를 받아 깐다.

## 준비와 실행

1. **러너 토큰** — dodok 앱 설정 → 에이전트와 연결(`/settings/connection`)의 「＋ 연결 추가 → 러너」. 원문 `drn_…` 은 한 번만 보인다. 그 대화상자의 「서버 주소」 값도 함께 둔다.
2. **실행** — `dodok-runner`. 설정 파일(`~/.dodok-runner/config.json`)이 없으면 터미널에서 차례로 묻는다.
   - 서버 주소 · 러너 토큰(화면에 찍히지 않는다 — 설정 파일 옆 `token`, 기본 `~/.dodok-runner/token` 0600 에 쓴다) · 「보안 제한을 둘까요? (y/N)」 — 기본은 두지 않는다(루트·권한 상한은 붙은 뒤 앱에서 정한다). `y` 면 보안 제한 루트(경로와 라벨, 여럿 가능)와 권한 상한(`default`·`acceptEdits`·`plan`·`auto`·`bypassPermissions` — 끝의 둘은 승인 카드 없이 돌아 경고 뒤 `y` 로 한 번 더 확인한다)을 묻는다(아래 「보안 제한」)
   - 러너가 쓸 Claude Code(설치본·내장)와 로그인 유무도 보여 준다. 로그인이 없으면 다른 터미널에서 `claude` 를 열어 `/login` 한다 — 러너는 이 머신의 평소 Claude Code 로그인(`~/.claude`)을 쓴다.
   - 「저장하고 시작할까요?」에 Enter 면 저장하고 곧바로 붙는다. `연결됨(서버 …)` 이 보이면 붙은 것이다. 끄기는 `Ctrl+C`.
   - 붙은 뒤 앱의 설정 → 에이전트와 연결 → 이 러너 상세 「실행 설정」에서 루트(이 머신의 경로)·권한 상한 등을 정한다. 앱에서 더해 저장한 루트는 러너를 다시 띄우지 않아도 곧바로 「프로젝트 추가」에 나온다.
3. **토큰을 다시 발급했으면** — `dodok-runner token`. 새 토큰만 묻고(화면에 찍히지 않는다) 설정의 `tokenFile` 자리에 쓴다 — 설정 파일은 그대로다. 그다음 러너를 다시 띄운다. 설정이 없거나 `tokenFile` 대신 env `DODOK_RUNNER_TOKEN` 을 쓰면 무엇을 할지 한 줄로 알리고 끝난다.
4. **다시 설정** — `dodok-runner setup`. 덮기 전에 묻고 옛 설정은 `config.json.bak` 으로 둔다. 지금 값(서버 주소·보안 제한 루트·권한 상한)이 기본값이라 Enter 면 그대로다 — 지금 설정에 보안 제한이 있으면(옛 모양 포함) 보안 제한 질문의 기본이 Y 이고, 옛 모양이면 그 값 전체를 `ceiling` 으로 옮겨 새 모양으로 쓴다(`n` 이면 보안 제한을 걷는다). 남긴 루트는 `id` 가 바뀌지 않는다(앱의 루트·프로젝트가 그 `id` 로 가리킨다). 묻지 않는 키(`configDir`·`executable`·`botsDir`·`remoteUpdate`, 보안 제한의 `maxConcurrentRuns`·`browse`·도구 상한 등)도 그대로 둔다.

터미널이 아니면(서비스·파이프) 묻지 않고 끝난다 — 설정 파일을 먼저 만든다.

### 백그라운드로 띄우기

러너는 전경에 머문다(터미널에서 띄우면 시작 때 서비스 상태를 보고 `service install`·`service start` 안내나, 서비스가 이미 돌면 「둘을 함께 띄우면 하나가 끊깁니다」 경고를 한 줄 남긴다). 터미널을 닫아도·재부팅 뒤에도 돌게 하려면 위처럼 한 번 띄워 설정·로그인을 끝내고 `Ctrl+C` 로 끈 뒤, 같은 터미널에서:

```bash
dodok-runner service install        # macOS launchd(LaunchAgent) · Linux systemd(사용자 서비스)에 등록하고 띄운다
dodok-runner service logs -f        # `연결됨` 을 본다
```

`install` 은 설정을 먼저 검사하고(토큰은 `tokenFile` 이어야 한다 — env `DODOK_RUNNER_TOKEN` 은 서비스에 넘기지 않는다), 지금 node·러너의 절대 경로와 지금 셸의 `PATH` 로 서비스를 짓는다. 다른 설정이면 `--config <경로>` 를 붙인다. node 판이나 러너 자리가 바뀌면 `install` 을 다시 부른다(같은 자리에 `npm i -g` 로 올렸으면 `restart`). 나머지는 `service start`·`stop`·`restart`·`status`·`logs [-f]`·`uninstall`(설정·토큰·로그는 남긴다). 종료 코드 2(토큰·판본 문제)는 다시 띄우지 않는다 — `status` 가 알린다. 웹의 「업데이트」는 서비스로 띄운 러너도 서비스 관리자로 다시 시작한다. 생성하는 plist·unit 과 손으로 쓰는 길은 [러너 설치 — 백그라운드로 띄우기](https://github.com/jang2162/dodok.chat/blob/main/docs/guides/docker-deploy.md#러너-설치). `nohup` 은 쓰지 않는다 — 러너가 SIGHUP 을 끄기 신호로 받는다.

### 고급 — 직접 쓰기

설정 파일을 손으로 써도 된다(다른 자리면 `dodok-runner --config <경로>`). 러너는 이 파일을 시작할 때 한 번 읽는다 — 고친 뒤에는 앱의 러너 상세 「다시 시작」(러너가 먼저 `--check-config` 로 검사하고, 깨져 있으면 거절하고 그대로 붙어 있는다. 런이 돌면 거절한다. `remoteUpdate: false` 여도 된다)이나 그 머신의 `dodok-runner service restart`(터미널이면 다시 띄우기)로 반영한다. 토큰은 본문에 적지 않는다 — `tokenFile`(0600) 또는 env `DODOK_RUNNER_TOKEN`. 러너 전용 로그인을 쓰려면 `CLAUDE_CONFIG_DIR=~/.dodok-runner/claude claude` 로 로그인하고 `programs.claude` 에 `"configDir": "~/.dodok-runner/claude"` 를 적는다. 파일에는 머신 값(`serverUrl`·`tokenFile`·`botsDir`·`remoteUpdate`·`programs.<p>.configDir`·`executable`)과 선택 `ceiling` 만 둔다 — 보안 제한 없는 기본 꼴:

```json
{
  "serverUrl": "https://<도메인>",
  "tokenFile": "~/.dodok-runner/token"
}
```

키 설명은 아래 「자세한 것」의 「러너 설치」 4번.

### 실행 설정과 보안 제한

러너의 **실행 설정은 dodok 앱**에서 정한다 — 루트(에이전트가 돌 디렉터리)·켜 둘 프로그램·권한 상한·허용 도구 상한·금지 도구·작업 디렉터리 밖 접근·동시 실행 수·둘러보기·앱 MCP(설정 → 에이전트와 연결의 러너 상세 「실행 설정」, 그 러너의 주인·admin 이상). 러너가 꺼져 있어도 고칠 수 있고, 붙으면 서버가 보낸다. 러너는 받은 설정을 설정 파일 옆 `settings-cache.json`(0600, 서버 주소별)에 두어 붙기 전에도 마지막 설정으로 돈다. 루트 안의 **프로젝트와 에이전트도 앱**(러너·프로젝트 상세)에서 만든다. 서버가 런마다 에이전트 정의를 보내면 러너가 실효 설정 안인지 보고 돌린다.

**보안 제한은 선택이다** — 설정 파일의 `ceiling` 에 같은 이름의 칸(`roots`·`maxConcurrentRuns`·`browse`·`appMcp`·`appMcpCommands`·`programs.<p>.maxPermissionMode`·`disallowedTools`·`allowedToolsCeiling`·`allowOutsideWorkdir`)을 적으면 그 칸을 이 머신에서 묶는다 — 앱 설정이 넘으면 러너가 깎고 앱에 「보안 제한으로 조정됨」으로 보인다. 적지 않은 칸은 보안 제한이 없다. **서버나 앱 계정이 털려도 넘지 못하는 것은 보안 제한에 적은 칸뿐이다** — 보안 제한이 없으면 앱 설정이 곧 실효값이다. 보안 제한에 루트가 없으면 앱이 정한 루트의 절대 경로가 서버에 저장된다(보안 제한에 루트가 있으면 서버는 루트 id·라벨만 안다).

```json
{
  "serverUrl": "https://<도메인>",
  "tokenFile": "~/.dodok-runner/token",
  "ceiling": {
    "roots": [{ "id": "src", "path": "~/src", "label": "내 저장소들" }],
    "programs": { "claude": { "maxPermissionMode": "default", "allowOutsideWorkdir": false } }
  }
}
```

`allowOutsideWorkdir` 를 열면(보안 제한이 없거나 보안 제한이 `true`) 앱에서 에이전트의 「작업 디렉터리 밖 접근 허용」을 켤 수 있고, 켠 에이전트는 루트 밖 파일에도 「밖이라서」 묻지 않고 닿으니 루트가 더는 경계가 아니다. 켠 에이전트의 답·승인 카드·활동 탭은 밖 경로를 가리지 않고 그대로 보인다.

**옛 모양**(`ceiling` 없이 최상위에 `roots`·`programs`…)은 그 값 전체를 보안 제한으로 읽는다 — 적지 않은 보안 칸(밖 접근 막음·`appMcp` `http`·권한 상한 `default`·적지 않은 프로그램 금지)까지 보안 제한이다. 러너는 시작할 때 그 사실을 한 줄 알린다. `ceiling` 과 옛 최상위 `roots` 를 함께 쓰면 거절한다.

### 봇의 도구(앱에서 적는 MCP)

봇 상세의 「도구」에 적은 MCP 서버(`.mcp.json` 의 `mcpServers` 꼴)를 이 머신이 어디까지 받을지는 실행 설정의 앱 MCP(`appMcp`)가 정한다 — 앱의 「실행 설정」에서 고르고, 보안 제한의 `appMcp` 가 있으면 그보다 넓게 받지 않는다. 러너는 서버를 믿지 않고 런마다 다시 판정해, 막은 서버는 빼고 로그에 `bot mcp blocked <이름> <사유>` 한 줄(헤더·env 값 없이)을 남긴다.

- `"appMcp": "http"`(기본) — 원격(http·sse) 서버만. 주소 글자가 `localhost`·`127.0.0.0/8`·`::1`·`10/8`·`172.16/12`·`192.168/16`·`169.254/16`·`fc00::/7`·`fe80::/10` 이면 막는다(이 머신의 로컬 서비스를 부르지 않게). 이름 풀이 뒤의 주소(DNS 리바인딩)까지는 막지 못한다.
- `"appMcp": "off"` — 앱의 MCP 를 모두 막는다.
- `"appMcp": "all"` — stdio(이 머신에서 명령을 띄우는) 서버도 받는다. **이것은 앱의 이 러너 소유자와 관리자를 이 머신에서 코드를 돌려도 되는 사람으로 믿는다는 뜻이다.** 앱 화면에는 명령 목록 칸이 없다 — 보안 제한에 `"appMcpCommands": ["npx", "uvx"]` 를 적으면 `command` 의 마지막 이름(basename)이 그 안에 있을 때만 받지만, 실행 파일만 좁힐 뿐 `args`(`npx -y 아무패키지`)·`env` 로 임의 코드가 돈다. `env` 의 `NODE_OPTIONS`·`LD_PRELOAD`·`LD_LIBRARY_PATH`·`DYLD_*`·`PATH` 는 받지 않는다(명령 목록을 비켜 가는 쉬운 길만 막는다).

```json
{
  "serverUrl": "https://<도메인>",
  "tokenFile": "~/.dodok-runner/token",
  "ceiling": {
    "appMcp": "all",
    "appMcpCommands": ["npx", "uvx"]
  }
}
```

앱에서 고른 「자동 승인」 도구는 허용 도구 상한(`allowedToolsCeiling`)이 있으면 그 목록에 든 이름만 받는다(밖인 이름은 자동 승인에서 빠져 권한 모드대로 묻고, 서버는 붙는다). 실행 설정은 봇의 「이 러너 설정 제어」 도구로는 바꿀 수 없다 — 앱의 「실행 설정」(사람)과 머신의 보안 제한뿐이다.

MCP 설정(헤더·env 값 포함)은 SDK 가 CLI 인자 `--mcp-config` 로 넘겨, CLI 가 도는 동안 같은 머신의 다른 사용자가 `ps` 로 볼 수 있습니다 — 여러 사람이 쓰는 머신에서는 비밀값이 든 서버를 붙이지 마세요.

## 자세한 것

- 설치·설정 키·끊김·업데이트: [docs/guides/docker-deploy.md 「러너 설치」](https://github.com/jang2162/dodok.chat/blob/main/docs/guides/docker-deploy.md#러너-설치)
- 에이전트가 채널에서 받는 것: [docs/guides/agent-guide.md](https://github.com/jang2162/dodok.chat/blob/main/docs/guides/agent-guide.md)
- 이 패키지의 배포 절차: [docs/guides/runner-release.md](https://github.com/jang2162/dodok.chat/blob/main/docs/guides/runner-release.md)

## 라이선스

MIT. Claude Agent SDK 는 이 패키지에 들어 있지 않고 설치할 때 받으며, 그 라이선스를 따른다.
