# 데스크톱 앱 (Tauri 2) 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 가 살아 있으면 과제마다 `scripts/orca-worker.sh` 워커가 구현하고 리뷰어가 따로 본다(AGENTS.md 「작업 방식」).

**Goal:** 사람이 입력한 dodok 서버를 여는 macOS·Windows·Linux 데스크톱 앱을 내고, 첫 실행에서 이 컴퓨터를 러너(OS 서비스)로 붙인다.

**Architecture:** Tauri 2 껍데기(`apps/desktop`)는 서버 주소 입력 화면만 품고 메인 창은 저장된 서버 출처를 연다. 그 출처 하나에만 실행 중 capability 를 주고, 웹(`apps/web`)은 앱 안이면 고정 앱 명령(알림·배지·트레이·러너 점검·연결)을 부른다. 러너 연결은 웹 세션이 토큰을 발급하고 네이티브가 시스템 Node 의 npm·`dodok-runner setup --non-interactive`·`service install` 을 돈다. 서버는 알림 결과를 wire 로도 보내고 러너 토큰이 자기 id 를 묻는 엔드포인트를 더한다.

**Tech Stack:** Tauri 2.13.1(Rust 1.99.0), `tauri-plugin-{notification,single-instance,global-shortcut,autostart,updater,deep-link}`, `ureq`(러너 토큰 확인 HTTP), React 웹(기존), Fastify·Socket.IO 서버(기존), Node 러너 CLI(기존), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-17-desktop-app-design.md`(기술 제약의 정본은 `docs/adr/0008-desktop-native-bridge-spike.md` 5장). 참고 구현 `/Users/jang2162/Projects/Personal/tote-notes`(트레이·단축키·single-instance·업데이트·`release-macos.yml`)·`/Users/jang2162/Projects/Personal/keyring-notes`(자체 호스팅 서버에 붙는 Tauri 앱).

## Global Constraints

- `tauri = { version = "=2.13.1", features = ["tray-icon", "dynamic-acl"] }`, `tauri-build = "=2.8.1"`, `@tauri-apps/cli` `2.13.1` 정확 핀. 플러그인은 `2` 계열(tote-notes 와 같은 표기).
- 번들 id `com.develma.dodok`, productName `dodok`, `bundle.macOS.minimumSystemVersion` `14.0`, `bundle.macOS.hardenedRuntime` `true`. 번들 id 는 바꾸지 않는다(로그인이 묶인다).
- 저장소 `mise.toml` 에 `rust = { version = "1.99.0", components = "rustfmt,clippy" }`.
- 정적 capability 에는 로컬(`tauri://`) 화면 권한만. 원격은 `setup` 에서 저장된 서버 출처 하나로 `CapabilityBuilder::new("server").remote(<출처>).window("main").local(false)` 만 — 와일드카드 금지.
- 위험 명령(`runner_check`·`runner_connect`·`runner_service`) 안에서 `webview.url()` 의 출처를 저장된 출처와 다시 비교한다. 다르면 `"origin mismatch"` 로 거절.
- 앱이 실행하는 프로그램은 고정 목록뿐: `<shell> -l -i -c` / `-l -c`(PATH 받기), `node -v`, `npm prefix -g`, `npm i -g @dodok/runner[@<semver>]`, `dodok-runner setup --non-interactive …`, `dodok-runner service <install|restart|status|logs> …`, `claude --version`. 셸 플러그인 금지, 페이지가 보낸 문자열을 명령으로 쓰지 않는다. `version` 은 정확한 semver(`^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`)만.
- 앱이 띄우는 프로세스의 env 는 허용 목록 `PATH`(로그인 셸에서 받은 값)·`HOME`·`USER`·`LANG`·`LC_ALL`·`TMPDIR` 뿐 — `ANTHROPIC_*` 를 넘기지 않는다.
- 토큰 파일은 같은 디렉터리의 `0600` 임시 파일에 쓰고 `rename`. 디렉터리가 없으면 `0700` 으로 만든다. 명령 출력을 페이지로 돌려줄 때 `drn_` 로 시작하는 토큰은 `drn_…` 로 가린다.
- Node 하한 22(메이저 22 이상). 러너 설정 기본 자리 `~/.dodok-runner/config.json`, 토큰 파일은 `tokenFileFor(configPath)`(설정과 같은 디렉터리의 `token`).
- 메인 웹뷰 `background_throttling(BackgroundThrottlingPolicy::Disabled)`. 자동 경로(알림 도착 등)에서 `show()` 를 부르지 않는다.
- Windows 에서는 러너 명령이 `{"code":"unsupported"}` 로 거절하고 웹은 「Windows 지원 예정」으로 흐리게 보인다.
- 사람이 보는 문구는 한국어, 한 줄 + 「?」 펼침 규칙(연결 탭 통합 스펙). 커밋은 Conventional Commits + 스코프 `desktop`·`web`·`server`·`runner`·`shared`·`ci`·`docs`, 경로를 명시해 stage.

## 앱 명령 계약 (Task 4~8 이 함께 쓴다)

TS 정본 `apps/web/src/desktop/commands.ts`, Rust 는 `apps/desktop/src-tauri/src/commands/types.rs` 에 같은 모양(`#[serde(rename_all = "camelCase")]`).

```ts
export type DesktopOs = "macos" | "windows" | "linux";
export type MachineInfo = { hostname: string; os: DesktopOs; appVersion: string; runnerSupported: boolean };
export type ServiceState = "running" | "stopped" | "not_registered" | "unsupported";
export type RunnerCheck = {
  pathSource: "login_interactive" | "login" | "known_dirs";
  node: { status: "ok" | "missing" | "too_old"; path?: string; version?: string };
  npm: { status: "ok" | "needs_admin" | "missing"; prefix?: string; runnerVersion?: string };
  claude: { status: "installed" | "bundled_only"; path?: string; version?: string; loggedIn: boolean };
  config: {
    path: string; // 펼친 절대 경로
    state: "absent" | "same_server" | "other_server" | "unreadable";
    serverUrl?: string; reason?: string; tokenId?: string; tokenLabel?: string;
    service: ServiceState;
  };
};
export type ConnectResult = { configPath: string; steps: { name: "install" | "token" | "setup" | "service"; ok: boolean; output: string }[] };
// 명령 — 이름과 인자
// machine_info() -> MachineInfo
// runner_check({ configPath?: string }) -> RunnerCheck
// runner_connect({ token: string; configPath?: string; version?: string; replace?: boolean }) -> ConnectResult
// runner_service({ action: "status" | "install" | "restart" | "logs"; configPath?: string }) -> { state: ServiceState; output: string }
//   install 은 이미 있는 설정으로 서비스만 등록한다(토큰 발급 없음 — 「이 서버인데 서비스가 없을 때」)
// set_badge({ count: number }) -> void           // 0 이면 지운다, 99 초과는 99
// notify({ title: string; body: string; url: string; tag: string }) -> void
// tray_update({ unread: number; runner: ServiceState | null }) -> void
// 네이티브 → 웹 이벤트: "desktop://open-runner-connect" (페이로드 없음), "desktop://navigate" { url: string }
```

오류는 `{ code: "unsupported" | "origin_mismatch" | "invalid_input" | "failed"; message: string }` 로 거절(promise reject).

## Review Focus

1. **로그인 셸이 멈추거나 느리다**(대화형 rc 가 입력을 기다림, `-l -i` 482ms 이상) — 5초 넘으면 끊고 다음 방법으로 넘어가 점검이 끝나야 한다. → Task 6 시험 `path_probe_times_out_and_falls_back`.
2. **서버 주소의 꼴이 다양하다**(`https://Dodok.Example.com:443/c/abc`, 끝 슬래시, 대문자 호스트) — 저장은 출처로 정규화되고 `webview.url()` 출처와 같다고 판정돼야 한다. `http://` 는 `localhost`·`127.0.0.1` 만. → Task 4 시험 `normalize_server_origin_*`.
3. **토큰 파일이 이미 `0644` 로 있다** — 연결 뒤에는 `0600` 이어야 한다(임시 파일 + rename). → Task 6 시험 `write_token_replaces_loose_permissions`.
4. **이미 이 서버에 붙은 서비스 러너가 있는 사람**이 앱을 깐다 — 새 토큰을 발급하지 않고 「이미 연결돼 있어요」로 끝나야 한다. → Task 8 시험 `does not issue a token when the machine already runs this server's runner`.
5. **알림 url 이 절대 주소·다른 출처·`//evil`** — 누르면 무시하고 창만 연다(서비스 워커의 `SAFE_URL` 과 같은 규칙: `/` 로 시작하고 `//` 가 아닌 상대 경로만). → Task 5 시험 `notification_url_must_be_same_origin_relative`.

---

### Task 1: 서버 — 알림 결과를 그 사람의 wire 로도 보낸다

**Files:**
- Modify: `packages/shared/src/wire/index.ts`(`ServerToClientEvents` 에 `"me.notify"`)
- Modify: `apps/server/src/realtime/bus.ts`(버스 이벤트 `"me.notify"`)
- Modify: `apps/server/src/realtime/events.ts`(user 룸으로 내보내기 — `me.status` 줄 옆)
- Modify: `apps/server/src/modules/push/service.ts`(`createPushDispatcher` deps 에 `onDeliver`)
- Modify: `apps/server/src/app.ts:1095`(디스패처에 `onDeliver: (userId, payload) => bus.emit("me.notify", { userId, notification: payload })`)
- Test: `apps/server/test/push.service.test.ts`, `apps/server/test/realtime.events.test.ts`

**Interfaces:**
- Produces: wire `"me.notify": (p: { notification: PushPayload }) => void` — user 룸. Task 7 이 받는다.
- Produces: `createPushDispatcher(deps: { …; onDeliver?: (userId: string, payload: PushPayload) => void })`.

- [ ] **Step 1: 실패하는 시험** — `push.service.test.ts` 에 `calls onDeliver once per user that passes watching and dnd filters, even with no web subscriptions`(구독·기기 0개인 사용자에게도 1회, 인자 `(userId, payload)`), `does not call onDeliver when the user is watching the conversation`, `does not call onDeliver under dnd unless approval with allowApprovals`. `realtime.events.test.ts` 에 `me.notify reaches only that user's sockets`.
- [ ] **Step 2: 실패 확인** — `pnpm -F @dodok/server exec vitest run test/push.service.test.ts test/realtime.events.test.ts` → 새 시험 FAIL.
- [ ] **Step 3: 구현** — `forUser` 에서 watching·dnd 거름을 지난 직후, 웹·기기 발송 전에 `deps.onDeliver?.(userId, payload)`(던지면 로그만 — 발송을 막지 않는다). bus·events 는 `me.status` 와 같은 꼴.
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS, 실행 수를 보고에 적는다. `pnpm -F @dodok/server typecheck`.
- [ ] **Step 5: 커밋** — `feat(server): mirror push notifications to the user's wire sockets`

### Task 2: 서버 — 러너 토큰이 자기 id 를 묻는 엔드포인트

**Files:**
- Modify: `packages/shared/src/setup/index.ts`(`RunnerTokenSelf = z.object({ id: Id, label: z.string() })`)
- Modify: `apps/server/src/modules/runners/routes.ts`(새 라우트, ctx 에 `runnerTokenSelf` preHandler)
- Modify: `apps/server/src/app.ts:870-885`(`requireAgentToken({ verify: verifyRunnerToken, guard: agentTokenGuard, path: "runner", route: "self", verified })` 를 ctx 로 넘긴다)
- Test: `apps/server/test/runners.tokens.test.ts`

**Interfaces:**
- Produces: `GET /api/v1/setup/runner-tokens/self` — `Authorization: Bearer drn_…` → 200 `RunnerTokenSelf`, `Cache-Control: no-store`. 세션 쿠키로는 부를 수 없다. Task 6 이 부른다.

- [ ] **Step 1: 실패하는 시험** — `returns id and label for a valid runner token`, `401 for a revoked or unknown token and counts a failure on the shared guard`, `401 with only a session cookie`, `does not include the token or owner fields in the body`(키가 정확히 `["id","label"]`).
- [ ] **Step 2: 실패 확인** — `pnpm -F @dodok/server exec vitest run test/runners.tokens.test.ts` → FAIL.
- [ ] **Step 3: 구현** — `verified` WeakMap 에서 검증 결과(토큰 행)를 읽어 id·label 만 낸다. 실패 카운터는 기존 `agentTokenGuard` 를 그대로 쓴다.
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS + `pnpm -F @dodok/server typecheck`.
- [ ] **Step 5: 커밋** — `feat(server): let a runner token look up its own id`

### Task 3: 러너 CLI — 비대화식 설정, 상태 JSON, 설정 경로별 서비스 이름

**Files:**
- Modify: `packages/claude-runner/src/setup.ts`(`CliPlan` 새 변형·`planCli`·`runNonInteractiveSetup`)
- Modify: `packages/claude-runner/src/main.ts`(`parseArgs` 옵션 `non-interactive`·`server`·`replace`·`json`, `USAGE`)
- Modify: `packages/claude-runner/src/service.ts`(`serviceNames`, `status --json`, 라벨·유닛 상수 쓰는 자리 전부)
- Modify: `packages/claude-runner/src/self-update.ts:317`(재시작이 서비스 이름을 env 에서 읽는다)
- Test: `packages/claude-runner/test/setup.test.ts`, `packages/claude-runner/test/service.test.ts`, `packages/claude-runner/test/self-update.test.ts`

**Interfaces:**
- Produces: `dodok-runner setup --non-interactive --server <url> [--config <경로>] [--replace]` — 토큰은 `tokenFileFor(configPath)` 에 이미 있어야 한다(앱이 먼저 쓴다). 설정 파일 `{ "serverUrl": <url>, "tokenFile": <tokenFileFor 값> }` 를 `0600` 으로 쓴다. 종료 코드: 0 저장, 1 오류(문구 한 줄 stderr). 이미 설정이 있고 `--replace` 가 없으면 1 + `설정 파일이 이미 있습니다 — 바꾸려면 --replace`. 토큰 파일이 없거나 비면 1. url 은 `RunnerConfigFile.shape.serverUrl` 로 검사.
- Produces: `dodok-runner service status --json [--config <경로>]` — stdout 한 줄 `{"kind":"launchd"|"systemd"|null,"registered":bool,"running":bool,"pid":number|null,"lastExit":number|null,"name":string|null}`. 지원 안 되는 OS 도 0 으로 끝나고 `kind:null`.
- Produces: `serviceNames(configPath: string, home: string): { label: string; unit: string }` — 기본 자리면 `chat.dodok.runner`·`dodok-runner`, 아니면 `sha256(절대 configPath)` 앞 8자 `<h>` 를 붙여 `chat.dodok.runner.<h>`·`dodok-runner-<h>`. 서비스 파일 env 에 `DODOK_RUNNER_SERVICE_NAME=<label 또는 unit>` 를 싣는다.

- [ ] **Step 1: 실패하는 시험** — `setup.test.ts`: `planCli returns setup-noninteractive without a TTY when --non-interactive and --server are given`, `planCli returns usage when --non-interactive lacks --server`, `non-interactive setup writes serverUrl and tokenFile with mode 0600`, `refuses to overwrite an existing config without --replace`, `fails when the token file is missing or empty`, `rejects a non-http(s) server url`. `service.test.ts`: `serviceNames keeps the old names for the default config`, `serviceNames suffixes an 8-hex hash for another config path and is stable`, `install writes the hashed label into the plist and DODOK_RUNNER_SERVICE_NAME into its env`, `status --json prints one parseable line for registered, unregistered and unsupported`. `self-update.test.ts`: `restart uses DODOK_RUNNER_SERVICE_NAME when present and the old name otherwise`.
- [ ] **Step 2: 실패 확인** — `pnpm -F @dodok/runner exec vitest run test/setup.test.ts test/service.test.ts test/self-update.test.ts` → FAIL.
- [ ] **Step 3: 구현** — `CliPlan` 에 `{ kind: "setup-noninteractive"; server: string; replace: boolean }`. `serviceRestartCommand(service, uid, name?)` 에 이름 인자를 더하고 기본값은 옛 상수. `serviceHint` 도 `serviceNames` 를 쓴다. 기존 사람 문구·종료 코드는 바꾸지 않는다(앱이 읽는다).
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS, `pnpm -F @dodok/runner typecheck`, `pnpm -F @dodok/runner test`(전체, 실행 수 보고).
- [ ] **Step 5: 문서·커밋** — `docs/guides/live-smoke.md` 「Claude 러너 런 0회 하네스」에 비대화식 설정 한 줄. 판 올림은 Task 9 에서 함께. `feat(runner): non-interactive setup, status --json, per-config service names`

### Task 4: 데스크톱 — 껍데기, 서버 주소, 출처 권한, 창

**Files:**
- Create: `apps/desktop/package.json`(`@dodok/desktop`, 스크립트 `dev`·`build`·`tauri`, devDependency `@tauri-apps/cli@2.13.1`)
- Create: `apps/desktop/local/index.html`·`apps/desktop/local/main.js`(서버 주소 입력·연결 실패 화면 — 정적 HTML, 프레임워크 없음)
- Create: `apps/desktop/src-tauri/{Cargo.toml,build.rs,tauri.conf.json,capabilities/local.json,src/main.rs,src/lib.rs,src/server.rs,src/window.rs,src/commands/mod.rs,src/commands/types.rs}`
- Create: `apps/desktop/src-tauri/icons/*`(`tauri icon` 으로 기존 웹 아이콘에서)
- Modify: `pnpm-workspace.yaml`(필요하면), `mise.toml`(rust 핀), `.gitignore`(`apps/desktop/src-tauri/target`·`gen`)
- Test: `apps/desktop/src-tauri/src/server.rs`(`#[cfg(test)]`)

**Interfaces:**
- Produces: `server::normalize_server_origin(input: &str) -> Result<String, ServerUrlError>` — 출처 문자열(`https://host[:port]`, 기본 포트 생략, 소문자 호스트). `server::same_origin(url: &tauri::Url, saved: &str) -> bool`. `server::load(app) -> Option<String>`·`server::save(app, origin)`(앱 설정 디렉터리 `server.json`).
- Produces: 로컬 명령 `set_server { url }`(로컬 화면 전용 — 첫 저장이면 capability 를 더하고 메인 창을 그 주소로, 이미 주소가 있었으면 저장 후 `app.restart()`), `get_server`.
- Produces: `window::open_main(app, origin)` — 창 `main`, `background_throttling(Disabled)`, `on_navigation` 이 서버 출처·`tauri://`·`about:blank`·`blob:`·`data:` 만 허용하고 나머지는 시스템 브라우저(`tauri-plugin-opener`)로. 닫기 단추는 숨기기.
- Produces: `commands::grant_remote(app, origin)` — 원격 capability 하나에 계약의 모든 앱 명령 권한 + `core:event:allow-listen`·`core:event:allow-unlisten` 뿐 — 배지·알림은 앱 명령(`set_badge`·`notify`)으로만 하고 알림 플러그인·창 권한은 주지 않는다. `build.rs` 는 `AppManifest::new().commands(&[...계약의 명령 전부...])`.
- 서버 확인: 저장 전 `GET <origin>/api/v1/auth/me` 가 200 또는 401 + JSON 봉투(`code` 필드)면 dodok 서버로 본다. 아니면 「dodok 서버가 아닙니다」.
- 연결 실패 화면: 메인 창 첫 로드가 실패하면(`on_page_load` 오류 또는 10초 안에 로드 끝 없음) 로컬 화면을 「서버에 연결할 수 없어요」 + 「다시 시도」·「주소 바꾸기」로 보인다.
- 딥 링크(보조, 스펙 6.3): `tauri-plugin-deep-link` 스킴 `dodok`. `dodok://connect?server=<url>` 은 로컬 화면을 그 주소가 **채워진 채** 연다 — 저장은 사람이 누른다. 다른 경로·자격 증명이 든 url 은 버린다. `server::deep_link_server(url: &str) -> Option<String>`.

- [ ] **Step 1: 실패하는 시험** — `normalize_server_origin_strips_path_slash_and_default_port`(`https://Dodok.Example.com:443/c/x/` → `https://dodok.example.com`), `normalize_server_origin_keeps_custom_port`, `normalize_server_origin_rejects_http_except_localhost`(`http://localhost:3000` 통과, `http://10.0.0.2` 거절), `normalize_server_origin_rejects_non_url_and_credentials`(`https://u:p@h` 거절), `same_origin_compares_scheme_host_port`, `deep_link_server_accepts_only_connect_with_server_param`.
- [ ] **Step 2: 실패 확인** — `cd apps/desktop/src-tauri && cargo test server::` → FAIL(컴파일 오류 포함).
- [ ] **Step 3: 구현** — tote-notes `src-tauri/src/app/windows.rs`·`lifecycle.rs` 꼴. `tauri-plugin-single-instance`(두 번째 실행은 기존 창을 보인다). 주소가 없으면 로컬 화면 창, 있으면 `setup` 에서 `grant_remote` 후 메인 창.
- [ ] **Step 4: 통과 확인** — `cargo test`, `cargo clippy -- -D warnings`, `cargo fmt --check`, `pnpm -F @dodok/desktop tauri build --debug --bundles app` 성공.
- [ ] **Step 5: 스모크** — 워크트리 전용 포트로 `dev:fake` + 웹을 띄우고(ADR 0008 7절 6) 디버그 번들을 `env -i HOME=… USER=… PATH=/usr/bin:/bin:/usr/sbin:/sbin /usr/bin/open -g -n` 로 연다 → 주소 입력 → 로그인 → wire 「연결됨」. 다른 출처 링크가 시스템 브라우저로 가는지. 띄운 것은 PID 로 끄고 ADR 0008 7절 7의 저장소 파일을 지운다.
- [ ] **Step 6: 커밋** — `feat(desktop): tauri shell with server origin capability`

### Task 5: 데스크톱 — 상주 기능(트레이·배지·알림·단축키·자동 실행)

**Files:**
- Create: `apps/desktop/src-tauri/src/tray.rs`, `src/notify.rs`, `src/shortcut.rs`
- Modify: `apps/desktop/src-tauri/src/lib.rs`, `src/commands/mod.rs`, `Cargo.toml`, `tauri.conf.json`
- Modify: `apps/desktop/local/index.html`(설정 줄 — 전역 단축키·자동 실행 켜고 끄기, 서버 주소 바꾸기)
- Test: `apps/desktop/src-tauri/src/notify.rs`·`src/tray.rs`(`#[cfg(test)]`)

**Interfaces:**
- Consumes: Task 4 `grant_remote`·`window::open_main`·`server::same_origin`.
- Produces: 명령 `set_badge`·`notify`·`tray_update`(계약). 트레이 메뉴 「열기」·「안 읽음 n」(누르면 열기)·「러너: 연결됨/끊김/없음」·「러너 연결…」(메인 창을 보이고 `desktop://open-runner-connect` 를 보낸다)·「종료」.
- Produces: `notify::safe_path(url: &str) -> Option<&str>` — `/` 로 시작하고 `//` 로 시작하지 않으며 `\` 가 없을 때만. 알림을 누르면 창을 보이고 `desktop://navigate { url }`.
- 전역 단축키 기본값 macOS `Cmd+Shift+D`, 그 밖 `Ctrl+Shift+D`. 자동 실행은 `tauri-plugin-autostart`(인자 `--hidden` — 이 인자로 뜨면 창 없이 트레이만), 기본 켜짐(첫 실행에서 켠다). 설정은 `settings.json`.

- [ ] **Step 1: 실패하는 시험** — `notification_url_must_be_same_origin_relative`(`/c/1` 통과, `https://x/`·`//x`·`/\\x`·`javascript:` 거절), `badge_count_is_clamped_to_99_and_zero_clears`, `tray_label_for_runner_state`(네 상태 + `None` 의 한국어 문구).
- [ ] **Step 2: 실패 확인** — `cargo test notify:: tray::` → FAIL.
- [ ] **Step 3: 구현** — tote-notes `tray.rs`·`global_shortcuts.rs` 꼴. Windows 배지는 `set_overlay_icon` 이 아니라면 생략하고 트레이 문구만(되는 것만 — 스펙 6.5).
- [ ] **Step 4: 통과 확인** — `cargo test`·`clippy`·`fmt --check`·디버그 번들 빌드.
- [ ] **Step 5: 스모크** — Task 4 와 같은 환경에서 페이지 콘솔로 `set_badge {count:3}` → Dock 배지, `tray_update` → 메뉴 문구, `--hidden` 실행이 창 없이 뜨는지. **`notify` 실제 발송은 「알림 허용」 대화상자가 뜰 수 있어 메인 세션에 묻고 기다린다.**
- [ ] **Step 6: 커밋** — `feat(desktop): tray, badge, native notifications, shortcut, autostart`

### Task 6: 데스크톱 — 러너 점검·연결·서비스 명령

**Files:**
- Create: `apps/desktop/src-tauri/src/runner/{mod.rs,path.rs,probe.rs,config.rs,connect.rs,service.rs}`
- Modify: `apps/desktop/src-tauri/src/commands/mod.rs`, `Cargo.toml`(`ureq` rustls)
- Test: 각 파일의 `#[cfg(test)]`

**Interfaces:**
- Consumes: Task 2 `GET /api/v1/setup/runner-tokens/self`, Task 3 `setup --non-interactive`·`service status --json`·`serviceNames`, Task 4 `server::same_origin`.
- Produces: 명령 `machine_info`·`runner_check`·`runner_connect`·`runner_service`(계약 — `install` 동작 포함). 모두 `#[cfg(windows)]` 에서는 `unsupported`(`machine_info` 만 `runnerSupported:false` 로 답한다).
- `path::login_path(timeout: Duration) -> (String, PathSource)` — `getpwuid` 셸로 `-l -i -c 'printf "__DODOK_PATH__%s__DODOK_PATH__" "$PATH"'`(stdout 표식 사이만, stderr 버림, 5초) → `-l -c` → 알려진 자리(ADR 0008 4.5 표의 목록). mise shim 이면 `mise which node` 대신 shim 이 가리키는 실제 `node` 를 `node -p process.execPath` 로 풀어 그 경로를 쓴다.
- `probe::node(path_env) -> NodeLine`(22 미만 `too_old`), `probe::npm(node_path, path_env)`(node 옆 `npm` 우선 — 러너 `npmBesideNode` 와 같다; `prefix -g` 의 `lib/node_modules`·`bin` 쓰기 가능 여부, `<prefix>/lib/node_modules/@dodok/runner/package.json` 의 판), `probe::claude(path_env, home)`(로그인 = `CLAUDE_CONFIG_DIR` 또는 `~/.claude` 디렉터리 유무 — 러너 `detectClaudeForSetup` 과 같은 규칙).
- `config::classify(path, saved_origin) -> ConfigLine` — 없으면 `absent`, JSON 의 `serverUrl` 출처가 저장된 출처와 같으면 `same_server`, 다르면 `other_server`, 못 읽으면 `unreadable`. `same_server` 면 토큰 파일을 읽어 Task 2 엔드포인트로 `tokenId`·`tokenLabel`(실패하면 비운다). 서비스 상태는 설치된 `dodok-runner service status --json`, 러너가 없으면 `not_registered`.
- `connect::run(...)` 순서: ① 러너가 없거나 `version` 과 다르면 `npm i -g @dodok/runner[@version]`(150초 상한) ② 토큰 파일 쓰기 ③ `dodok-runner setup --non-interactive --server <저장된 출처> [--config] [--replace]` ④ `dodok-runner service install [--config]` — **찾은 node 의 절대 경로로 러너 진입 파일을 돌린다**(`<node> <prefix>/lib/node_modules/@dodok/runner/dist/main.js …`, 서비스가 그 node 를 박도록). `npm` 이 `needs_admin` 이면 ①을 하지 않고 `failed` + 터미널 명령 문구.

- [ ] **Step 1: 실패하는 시험** — `path_probe_reads_between_markers_and_ignores_noise`, `path_probe_times_out_and_falls_back`(가짜 셸 스크립트가 10초 잔다 → 5초 안에 `login` 또는 `known_dirs`), `node_version_below_22_is_too_old`(`v21.9.0`·`v22.0.0`·`v24.21.0`), `npm_needs_admin_when_prefix_not_writable`, `classify_config_same_other_absent_unreadable`(출처 비교는 Task 4 정규화로 — `https://h/` 와 `https://h` 같다), `write_token_replaces_loose_permissions`(미리 `0644` 파일 → `0600`), `connect_refuses_bad_version_strings`(`latest`·`^1.0.0`·`../x`·`1.0.0 && rm`), `child_env_contains_only_allowlist`(`ANTHROPIC_API_KEY` 가 부모에 있어도 자식 env 에 없음), `mask_tokens_in_output`.
- [ ] **Step 2: 실패 확인** — `cargo test runner::` → FAIL.
- [ ] **Step 3: 구현** — 명령마다 처음에 `same_origin(webview.url(), saved)` 확인. 무거운 일은 `tauri::async_runtime::spawn_blocking`.
- [ ] **Step 4: 통과 확인** — `cargo test`·`clippy`·`fmt --check`.
- [ ] **Step 5: 스모크(이 머신의 러너를 건드리지 않는다)** — `HOME` 을 임시 디렉터리로 바꾼 앱 실행에서 `--config <임시>/config.json` 으로 연결: 이 워크트리의 `pnpm -F @dodok/runner pack:runner` tgz 를 `npm i -g --prefix <임시 prefix>` 로 깔아 둔 상태(설치 단계 건너뜀)에서 `runner_check` → `runner_connect` → `dev:fake` 연결 탭에 「연결됨」. **`service install` 은 실제 launchd 를 건드리므로 메인 세션에 묻는다** — 허락이 없으면 ③까지만 재고 ④는 `service status --json` 으로 `not_registered` 만 본다. 모델 런 0회.
- [ ] **Step 6: 커밋** — `feat(desktop): runner check, connect and service commands`

### Task 7: 웹 — 앱 다리, 알림·배지·트레이, 웹 푸시 건너뛰기

**Files:**
- Create: `apps/web/src/desktop/commands.ts`(계약 타입), `apps/web/src/desktop/bridge.ts`, `apps/web/src/desktop/useDesktopResident.ts`
- Modify: `apps/web/src/realtime/WireProvider.tsx:123`(앱 안이면 `syncPushSubscription` 을 부르지 않는다), 웹 푸시 켜기 UI 가 있는 화면(앱 안이면 「데스크톱 앱은 앱 알림을 씁니다」 한 줄)
- Modify: `apps/web/src/app/App.tsx`(앱 안일 때만 `useDesktopResident` 마운트)
- Test: `apps/web/src/desktop/bridge.test.ts`, `apps/web/src/desktop/useDesktopResident.test.tsx`

**Interfaces:**
- Consumes: Task 1 wire `"me.notify"`, 계약의 `set_badge`·`notify`·`tray_update`, 이벤트 `desktop://navigate`.
- Produces: `isDesktop(): boolean`(`"__TAURI_INTERNALS__" in window`), `desktopInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>`(`__TAURI_INTERNALS__.invoke` 를 감싼다 — `@tauri-apps/api` 를 번들에 넣지 않는다), `onDesktopEvent(name: string, fn: (payload: unknown) => void): () => void`(`plugin:event|listen` 과 `transformCallback` 으로 — 해제 함수).
- Produces: `desktopBadgeCount(byConversation): number` — 보관하지 않은 채널 항목의 `mentions` 합, 99 상한.
- 트레이: `tray_update { unread: desktopBadgeCount, runner }` — `runner` 는 마운트 때와 60초마다 `runner_service { action: "status" }` 의 `state`(Windows·실패면 `null`). 무거운 `runner_check`(로그인 셸)는 여기서 부르지 않는다.

- [ ] **Step 1: 실패하는 시험** — `isDesktop is false in a plain browser`, `desktopInvoke forwards command and args to __TAURI_INTERNALS__.invoke`, `desktopBadgeCount sums mentions and skips archived channels and caps at 99`, `me.notify calls notify with title body url tag`, `badge updates when unread changes`, `desktop://navigate routes to the given path`, `push subscription sync is skipped inside the app`, `tray runner state polls runner_service status every 60s and sends null on failure`.
- [ ] **Step 2: 실패 확인** — `pnpm -F @dodok/web exec vitest run src/desktop` → FAIL.
- [ ] **Step 3: 구현** — 브라우저 경로는 바뀌지 않는다(모든 갈래가 `isDesktop()` 뒤).
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS, `pnpm -F @dodok/web typecheck`, `pnpm -F @dodok/web test`(혼자, 실행 수 보고).
- [ ] **Step 5: 커밋** — `feat(web): desktop bridge for notifications, badge and tray`

### Task 8: 웹 — 「이 컴퓨터를 러너로 연결」 화면

**Files:**
- Create: `apps/web/src/features/desktop-runner/ConnectRunner.tsx`, `apps/web/src/features/desktop-runner/checkLines.ts`, `apps/web/src/features/desktop-runner/firstRun.ts`
- Modify: `apps/web/src/app/router.tsx`(경로 `/settings/connection/this-computer` — 앱 밖이면 연결 탭으로 돌린다)
- Modify: `apps/web/src/features/connections/NewConnection.tsx`(종류에 「이 컴퓨터」 — 앱 안에서만, Windows 면 「Windows 지원 예정」 흐림)
- Modify: `apps/web/src/desktop/useDesktopResident.ts`(이벤트 `desktop://open-runner-connect` → 그 경로)
- Test: `apps/web/src/features/desktop-runner/ConnectRunner.test.tsx`, `apps/web/src/features/desktop-runner/checkLines.test.ts`, `apps/web/src/features/connections/newConnection.test.tsx`

**Interfaces:**
- Consumes: 계약의 `machine_info`·`runner_check`·`runner_connect`·`runner_service`, 기존 `POST /api/v1/setup/runner-tokens`(라벨 = `hostname` 1~60자), `GET /api/v1/runners` 의 `latestVersion`(있으면 `runner_connect` 의 `version`), 기존 러너 토큰 목록 쿼리(`queryKeys.runnerTokens`)의 `connected`.
- Produces: `checkLines(check: RunnerCheck): { key: "node"|"npm"|"claude"|"config"; ok: boolean; text: string; command?: string }[]`(모자란 줄의 터미널 명령 — npm 은 `npm i -g @dodok/runner`), `shouldOfferFirstRun(storage, userId): boolean`(앱 안·러너 지원·그 사용자에게 처음 — `localStorage` 키 `dodok.desktop.runnerOffered.<userId>`).
- 흐름(스펙 6.2): 점검 → 모두 통과면 「연결」 한 번 → 진행 단계 표시 → 토큰 목록 `connected` 를 2초 간격 60초까지 → 「연결됨」이면 그 러너 상세(「실행 설정」 펼침)로. 실패면 마지막 출력 줄 + 「로그 보기」(`runner_service logs`). `config.state` 별: `same_server` + 서비스 `running` → 토큰 발급 없이 「이미 연결돼 있어요」 + 그 러너 상세 링크(`tokenId`), `same_server` + `not_registered` → 「서비스로 등록」(터미널 러너를 먼저 끄라는 경고를 늘 보인다, 토큰 발급 없이 `runner_service { action: "install" }`), `other_server` → 「이 컴퓨터의 기본 러너는 다른 서버(<주소>)에 붙어 있어요」 + 「새 러너 만들기」(설정 경로 `~/.dodok-runner-<hostname 소문자·영숫자>/config.json`), `unreadable` → 이유만.
- 첫 로그인 뒤 한 번 자동으로 이 화면을 연다(「나중에」 → 다시 안 뜬다, 트레이·연결 탭에서 다시 연다).

- [ ] **Step 1: 실패하는 시험** — `checkLines marks too-old node with the found path and version`, `checkLines gives the npm command when needs_admin`, `does not issue a token when the machine already runs this server's runner`(POST 0회), `issues a token labelled with the hostname and passes it to runner_connect with latestVersion`, `other_server offers a new config path and never passes replace for the default path`, `shows Windows as coming soon and hides the connect button`, `first run opens once per user and not after 나중에`, `NewConnection hides 이 컴퓨터 outside the app`.
- [ ] **Step 2: 실패 확인** — `pnpm -F @dodok/web exec vitest run src/features/desktop-runner src/features/connections/newConnection.test.tsx` → FAIL.
- [ ] **Step 3: 구현** — 화면은 기존 연결 탭 상세(`DetailHeader`·`DetailCard`)의 꼴을 따른다.
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS, `pnpm -F @dodok/web typecheck`, `pnpm -F @dodok/web test`(혼자), `cargo test`.
- [ ] **Step 5: 화면 확인** — Task 6 스모크 환경에서 앱으로 첫 로그인 → 화면 자동 → 점검 줄 → 연결 → 러너 상세. 브라우저(neo)로는 연결 탭에 「이 컴퓨터」가 없는지. 연 탭은 닫는다.
- [ ] **Step 6: 커밋** — `feat(web): connect this computer as a runner from the desktop app`

### Task 9: 릴리스·업데이트·문서

**Files:**
- Create: `.github/workflows/desktop-release.yml`(태그 `desktop-v*` — macOS universal 서명·공증·업데이트 서명·DMG 공증·스테이플, Windows·Linux 잡, `latest.json` 세 플랫폼, 드래프트 → 공개. tote-notes `release-macos.yml` 꼴, 액션은 커밋 SHA 핀 + 판 주석)
- Create: `docs/guides/desktop-release.md`(tote-notes `docs/guides/release-macos.md` 꼴 — 인증서·API 키·업데이트 서명 키·GitHub 비밀, 「바꾸면 안 되는 것」: 번들 id·업데이트 공개 키)
- Modify: `apps/desktop/src-tauri/tauri.conf.json`(`plugins.updater` — `pubkey` 자리표시는 사람이 키를 만든 뒤 채운다고 문서에 적고, `endpoints` 는 아래 결정, `requireSignedVersion: true`)
- Modify: `.github/workflows/ci.yml`(데스크톱 잡: `cargo fmt --check`·`clippy -D warnings`·`cargo test` — ubuntu, Tauri 시스템 의존성 설치)
- Modify: `packages/claude-runner/package.json`(판 올림 — `docs/guides/runner-release.md` 절차), `docs/guides/project-structure.md`(`apps/desktop` 절), `docs/manual/user-guide.md`(「데스크톱 앱」 절 — 설치·서버 주소·이 컴퓨터를 러너로·SmartScreen 넘기기·알림 허용), `docs/guides/plan.md`(8장 ③ 데스크톱 진행·「이월」: Windows 러너·Windows 서명·알림 겹침·실기기 확인 항목), `.ruler/50-project.md`(명령 줄에 데스크톱 dev·build·release)
- Test: 워크플로는 `actionlint`(`pnpm dlx` 아님 — 있으면) 또는 YAML 파싱, 문서는 눈으로(AGENTS 「oxfmt 는 md 를 보지 않는다」)

**Interfaces:**
- 업데이트 자리 결정: `releases/latest` 는 러너·플러그인 릴리스를 가리킬 수 있으므로 **`https://github.com/<저장소>/releases/download/desktop-latest/latest.json`** — 워크플로가 공개 단계에서 `desktop-latest` 릴리스(프리릴리스 아님, 태그 고정)의 `latest.json` 자산을 갈아 끼운다. 저장소 이름은 `git remote get-url origin` 에서.
- 비밀 이름은 tote-notes 의 일곱(인증서 p12·암호, 서명 신원, API 키 id·발급자·p8, 업데이트 서명 키·암호)을 `DESKTOP_` 접두로.

- [ ] **Step 1:** 워크플로·conf·문서 작성. `apps/desktop/package.json` 판과 `tauri.conf.json` `version` 이 태그와 같은지 워크플로 첫 단계가 검사.
- [ ] **Step 2: 검사** — `pnpm lint`·`pnpm fmt:check`·`pnpm typecheck`, 워크플로 YAML 파싱, `guideline apply` 뒤 `git status` 에 생성물 외 변화 없음.
- [ ] **Step 3: 커밋** — `ci(desktop): signed release workflow and updater` · `docs: desktop app guide, release steps, plan updates` · `chore(runner): bump version for non-interactive setup`

---

## 이 계획이 정한 것 (스펙이 빌더에게 남긴 것·스펙과 다른 것)

- **트레이의 「진행 중 런 수」는 이번에 뺀다** — 이 컴퓨터 러너의 런 수를 웹이 모아 둔 자리가 없다. 러너 상태(연결됨/끊김)만. `plan.md` 8장 「이월」에 올린다(Task 9).
- 러너 설치 판: `GET /api/v1/runners` 의 `latestVersion` 이 있으면 그 판, 없으면 npm 최신(스펙 6.4.2).
- 한 컴퓨터의 서비스 러너 둘: 설정 경로 해시로 서비스 이름을 가른다(Task 3 — 스펙 6.4.3).
- 비대화식 설정 `setup --non-interactive --server`, 서버 확인 `GET /api/v1/auth/me`, 다리는 `__TAURI_INTERNALS__` 를 감싼 얇은 모듈, 단축키 `Cmd/Ctrl+Shift+D`, 로컬 화면은 정적 HTML(스펙 8장).
- 업데이트 자리 `desktop-latest` 릴리스의 `latest.json`(스펙 6.7 의 확인 몫).

## 실행 순서

1. **배치 A(병렬, 워크트리 넷):** Task 1, Task 2, Task 3, Task 4 — 서로 파일이 겹치지 않는다.
2. **배치 B(워크트리 하나, 순서대로):** Task 5 → Task 6 — 둘 다 `lib.rs`·`commands/mod.rs` 를 고친다. Task 2·3·4 병합 뒤.
3. **배치 C(워크트리 하나, 순서대로):** Task 7 → Task 8. Task 1·6 병합 뒤.
4. **배치 D:** Task 9. 러너 판 배포(npm)와 첫 `desktop-v*` 태그는 사람이 한다 — 서명 비밀이 GitHub 에 들어간 뒤.

## 사람이 확인할 것 (스펙 9장 그대로)

실제 https 서버를 앱으로 열어 로그인·wire·알림 한 바퀴, 네이티브 알림의 「알림 허용」, `/Applications` 설치본의 `dodok://` 링크(이번 과제에서 딥 링크는 플러그인 설정·서버 주소 채우기까지만 — 확인은 사람), Windows·Linux 빌드 산출물 실행, 실제 launchd 서비스 등록 한 번.
