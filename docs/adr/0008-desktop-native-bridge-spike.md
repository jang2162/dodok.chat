# ADR 0008 — 데스크톱 스파이크: 원격 페이지의 네이티브 다리 (Tauri 2, macOS)

- 상태: 완료 (실측 — 스크래치의 최소 Tauri 2 앱, 로컬 시험 페이지, `dev:fake` 서버·웹, 모델 런 0회) — 데스크톱 스펙이 「설계에 주는 제약과 추천」 절을 입력으로 받는다
- 날짜: 2026-12-17
- 대상: `docs/superpowers/specs/2026-10-06-native-apps-roadmap.md` 「결정」 표의 결정 3(데스크톱은 Tauri 2)·결정 4(앱 웹뷰는 사람이 실행 중에 입력한 서버 주소를 그대로 연다)와 「스파이크 — 원격 페이지의 네이티브 다리」 절 중 Tauri 쪽. 데스크톱 첫 실행의 「이 컴퓨터를 러너로 연결」 흐름 — 로그인된 웹 페이지가 서버에서 받은 러너 토큰을 네이티브로 넘기고, 네이티브가 점검(Node 22+·npm 전역 설치 가능·`claude`)과 `dodok-runner service install` 을 돌리는 길. Capacitor(모바일)는 이번에 재지 않았다
- 산출 코드: 없다 — 시험 앱·하네스·스크래치 번들은 버렸다
- 근거 원장(git 제외): `.superpowers/sdd/2026-12-17-desktop-spike/spike-report.md`(질문별 명령·출력·설정 조각)와 같은 디렉터리의 `raw/`(시험 앱 소스 사본, 사건 로그, PATH 결과, 숨김 타이머 원자료)

## 1. 결론

| # | 질문 | 답 |
| --- | --- | --- |
| 1 | 실행 중에 정한 원격 출처에서 네이티브 부르기 | **된다.** `remote.urls` 가 빌드 때 값인 문제는 **`Manager::add_capability`**(크레이트 기능 `dynamic-acl`, 기본 켜짐)로 푼다 — 사람이 입력한 주소의 출처로 `CapabilityBuilder::new(…).remote("<출처>").window("main").local(false).permission(…)` 를 실행 중에 더하자, 그 페이지가 앱 명령·알림 플러그인 명령(`is_permission_granted`)·Dock 배지(`core:window:allow-set-badge-count`)·트레이 갱신을 모두 불렀다. 원격 페이지에는 `__TAURI_INTERNALS__` 가 늘 주입되지만, capability 가 없으면 **앱 명령까지 전부 거절**된다(원격 출처면 앱 명령도 ACL 을 본다). 와일드카드는 `http://*:*`·`https://*:*` 면 **메인 창이 옮겨 간 아무 호스트·포트에나** 권한을 주고, `http://*` 는 기본 포트만 맞춘다 |
| 2 | 출처 제한 | **Tauri 가 막는 것** — 다른 포트·다른 호스트로 옮긴 최상위 페이지(ACL 이 IPC 요청의 `Origin` 헤더로 판정해 거절), 서버 페이지 안의 다른 출처 iframe(IPC 초기화 스크립트와 실행마다 바뀌는 열쇠가 **메인 프레임에만** 주입돼 부를 함수가 없다 — 열쇠 없는 원시 IPC 는 500 `missing Tauri-Invoke-Key header`). **직접 해야 하는 것** — 주소를 바꾼 뒤 옛 출처를 막는 것(질문 3), 다른 출처로의 이동 자체를 막는 것(`on_navigation` — iframe 로드도 이 콜백을 지난다) |
| 3 | 주소를 바꾸면 | 새 출처는 **앱을 다시 띄우지 않고** 바로 권한을 얻는다. **옛 출처는 권한을 잃지 않는다** — 런타임 권한을 지우는 API 가 없다. 옛 출처에 `deny-*` capability 를 덧대면 막히지만, 그 주소로 되돌아가도 **영구히 막힌다**(거절이 허용보다 앞선다). 명령 안의 출처 확인(최상위 URL 의 출처 = 저장된 서버 출처)이 그 틈을 막았다. → **주소 바꾸기는 저장 후 앱 재시작** |
| 4 | 토큰 전달과 명령 실행 | **된다.** 페이지가 넘긴 가짜 토큰을 네이티브가 스크래치에 `0600`(`-rw-------`)으로 썼고, `node -v`·`npm prefix -g`(+ prefix·`lib/node_modules`·`bin` 쓰기 가능 여부)·`claude --version` 결과(종료 코드·출력·시간)를 페이지의 promise 로 돌려줬다. 명령마다 12~20ms |
| 5 | GUI 로 띄운 앱의 PATH | Finder 식 실행(`PATH=/usr/bin:/bin:/usr/sbin:/sbin`)이면 **물려받은 PATH 로는 node·claude 를 못 찾는다.** 방법별로 `path_helper` 2ms(Homebrew node 만, claude 없음), 로그인 셸 `zsh -l -c` 26~28ms(Homebrew node v26 + claude), 로그인·대화형 `zsh -l -i -c` **174~482ms**(mise node v24 + claude, stderr 에 셸 설정 오류 279바이트), 알려진 자리 목록 0ms(mise shim → v24 + claude). **방법마다 다른 node 가 잡혔다.** 측정 함정: 터미널에서 `open` 하면 앱이 그 셸의 PATH 를 물려받는다 |
| 6 | 실제 dodok 웹을 웹뷰에 | 로그인 **된다**, 앱을 껐다 켜도 **로그인이 남는다**(번들 id 별 WebKit 저장소), wire 핸드셰이크 **통과**(Origin 이 웹 출처 그대로). **트레이로 숨긴 동안은 기본값이면 죽는다** — 타이머 1초 간격 약 4분 뒤 완전 정지, Socket.IO 는 핑 시간 초과로 끊기고 다시 붙지 않았다. **`background_throttling(Disabled)` 면 5분 동안 타이머 1초 간격(250ms 요청)·소켓 유지**(핑 18회). `Notification` 은 함수가 있지만 `new Notification` 은 `show`·`error` 이벤트 없이 조용히 끝났다, **`PushManager` 없음 — 웹 푸시 불가**, 서비스 워커는 등록·활성·제어까지 된다 |
| 7 | `dodok://` 링크 | **못 쟀다.** macOS 는 실행 중 등록이 안 되고 **`/Applications` 에 설치한 번들에서만** 된다(공식 문서). 스크래치 자리의 번들은 `lsregister` 로 등록해도 `kLSApplicationNotFoundErr` 였다 — 사람의 `/Applications` 를 건드리지 않으려고 더 재지 않았다 |

**로드맵 결정 4 에 대한 판정 — 그대로 간다.** 실행 중에 입력한 주소로 웹뷰를 열고 그 페이지가 네이티브를 부를 수 있다. 바뀌는 것은 둘이다: 주소를 바꾸면 앱을 다시 띄운다(질문 3), 트레이 상주에는 `background_throttling(Disabled)` 가 필요하다(질문 6). 「빌드 때 서버 주소를 박는다」나 「웹 빌드를 앱에 넣는다」로 갈 까닭은 이번 측정에서 나오지 않았다.

## 2. 환경

| 항목 | 값 |
| --- | --- |
| macOS | 27.2.1 (26B131), Apple Silicon |
| WebKit | 시스템 WebKit.framework 22625.2.8.11.9 (Safari 27.2), UA `… AppleWebKit/605.1.15 (KHTML, like Gecko)` |
| Rust·Xcode | cargo·rustc 1.99.0, Xcode 27.3 |
| Tauri | `tauri` 2.13.1(기능 `tray-icon`·`dynamic-acl`), `tauri-build` 2.8.1, `tauri-runtime-wry` 2.14.0, `wry` 0.58.2, `tao` 0.38.0, `tauri-utils` 2.11.1, `@tauri-apps/cli` 2.13.1. crates.io 의 `tauri` 최신은 3.0.0-alpha.7 — 2 의 최신 안정판을 썼다 |
| 플러그인 | `tauri-plugin-notification` 2.8.1, `tauri-plugin-deep-link` 2.6.3 |
| 읽은 문서 | v2.tauri.app — `security/capabilities`, `reference/acl/capability`, `security/runtime-authority`, `plugin/deep-linking`. docs.rs `tauri` 2.13.1 — `Manager::add_capability`, `ipc::CapabilityBuilder`. 그리고 위 판의 소스(`ipc/authority.rs`·`ipc/protocol.rs`·`webview/mod.rs`·`manager/webview.rs`, `tauri-utils` `url.rs`, `wry` `wkwebview/mod.rs`, 알림 플러그인 `desktop.rs`) |
| dodok | `pnpm -F @dodok/server dev:fake`(`PORT=3417`, `APP_ORIGIN=http://localhost:5417`, `DODOK_API_ORIGIN=http://localhost:3417`) + `pnpm -F @dodok/web dev --port 5417 --strictPort`, Node 24.21.0 |

## 3. 시험 앱

- 앱에 든 화면(`tauri://localhost/`)은 주소 입력 하나. 메인 창 `main` 은 `setup` 에서 `WebviewWindowBuilder` 로 `.visible(false).focused(false)` 로 만들었다.
- 앱 명령 — `set_server`(로컬 전용 — 출처에 capability 를 더하고 창을 그 주소로 옮긴다), `whoami`, `write_token { token, checked }`, `probe { strategy }`, `set_badge`, `tray_set`, `report`. `build.rs` 의 `tauri_build::AppManifest::new().commands(&[…])` 로 명령마다 `allow-*`·`deny-*` 권한을 만들었다. 정적 capability 는 로컬 하나뿐이다.
- 원격 권한 방식 셋 — 없음, 실행 중 출처별 `add_capability`, 와일드카드 패턴. 덧붙여 옛 출처에 거절을 덧대는 것, `on_navigation` 잠금, `background_throttling` 정책을 실행 설정으로 바꿨다.
- 클릭 없이 재려고 앱 안에 루프백 TCP 제어 통로(`nav`·`eval`·`hide`·`show`·`quit` 등)를 두고, 페이지 결과는 로컬 하네스로 POST 하거나 `report` 명령으로 앱 로그에 받았다.
- 시험 페이지 하네스는 `127.0.0.1:4417`·`:4418` 두 포트 — 「서버 자리」와 「다른 출처」. 페이지는 명령 8개와 열쇠 없는 원시 IPC 둘을 불러 결과를 적고, 쿼리로 다른 출처 iframe 을 띄운다.

## 4. 측정

### 4.1 원격 출처에서 네이티브 부르기 (질문 1)

| 원격 권한 | `localhost:4417` 페이지에서 |
| --- | --- |
| 없음 | `__TAURI_INTERNALS__` 있음. 앱 명령 `whoami` → `whoami not allowed on window "main", webview "main", URL: http://localhost:4417/ … allowed on: [windows: "main", URL: local]`, 로컬 capability 에 없는 명령 → `write_token not allowed. Permissions associated with this command: allow-write-token`, 플러그인·코어 명령도 같은 거절(디버그 빌드 문구 — 릴리스는 `Command <cmd> not allowed by ACL`) |
| 실행 중 `add_capability`(그 출처) | `whoami`·`write_token`·`probe`·`set_badge`·`tray_set`·`plugin:notification\|is_permission_granted`·`plugin:window\|set_badge_count` 모두 성공 |

- 소스(`webview/mod.rs` `on_message`): 「Check ACL on plugin commands, when the app defined its ACL manifest, or when the request comes from a non-local (remote) origin」 — 원격 출처면 앱 명령도 capability 가 있어야 한다. 문서의 「`invoke_handler` 로 등록한 명령은 모든 창에 허용」은 로컬 출처 이야기다.
- `RuntimeAuthority::add_capability` 는 허용·거절 목록과 scope 에 **덧붙이기만** 한다. 지우는 공개 API 는 없다.
- 와일드카드:

  | `remote.urls` | `localhost:4417` | 옮겨 간 `127.0.0.1:4418` |
  | --- | --- | --- |
  | `http://*` | 거절 | 거절 |
  | `http://*:*` | 허용 | **허용** |
  | `http://localhost:*` | 허용 | 거절 |

  `tauri-utils` 의 `UrlPattern` 은 빈 경로·검색·해시만 `*` 로 채우고 포트는 비워 둔다 — 적지 않은 포트는 기본 포트만 맞는다.
- `http://localhost` 페이지에서 IPC 는 사용자 정의 프로토콜(`ipc://localhost`, fetch)로 그대로 갔다 — postMessage 대체 경고 0건.

### 4.2 출처 제한 (질문 2)

서버 출처 `http://localhost:4417` 에 실행 중 권한을 준 상태.

| 페이지 | `__TAURI_INTERNALS__` | 명령 |
| --- | --- | --- |
| 서버 페이지 | 있음 | 모두 성공 |
| 페이지가 `location.href` 로 옮겨 간 `localhost:4418`(다른 포트) | 있음 | 모두 거절 — `… not allowed on window "main" …, URL: http://localhost:4418/` |
| 옮겨 간 `127.0.0.1:4417`(다른 호스트) | 있음 | 모두 거절 |
| 서버 페이지 안 iframe `localhost:4418` | **없음** | 부를 함수 없음. `parent.__TAURI_INTERNALS__` → `SecurityError`. `fetch('ipc://localhost/whoami')` — 열쇠 헤더 없이 500 `missing Tauri-Invoke-Key header`, 틀린 열쇠면 응답 없음 |

- ACL 의 출처는 IPC 요청의 `Origin` 헤더(`ipc/protocol.rs`) — 프레임의 실제 출처다. 열쇠가 틀리면 앱은 응답하지 않고 버린다.
- 초기화 스크립트는 `for_main_frame_only: true`(`manager/webview.rs`) — iframe 에는 IPC 도 열쇠도 없다.
- 「다른 출처로 옮겨 간 페이지」에도 IPC 는 주입된다 — 권한이 없어 거절될 뿐이다. 그래서 와일드카드면 그 페이지가 모든 권한을 쥔다(4.1 와일드카드 표).
- `on_navigation` 잠금(서버 출처와 `tauri://` 만 허용): 최상위 이동 `localhost:4418` → `false`, 창은 이동 전 페이지에 남았다. **iframe 로드 `localhost:4418` 도 같은 콜백에 와서 막혔다.** 이 시험의 잠금은 출처만 비교해 `about:blank`·`blob:`·`data:` 도 막는다(재지 않음).

### 4.3 주소를 바꾸면 (질문 3)

```
서버 4417 → 4418 로 바꿈:      capability 추가 allow http://localhost:4418
4418 페이지:                   모두 성공
4417 로 되돌아간 페이지:        whoami 성공 {"same":false,"top":"http://localhost:4417","server":"http://localhost:4418"}
                               write_token 성공          ← 옛 출처가 권한을 그대로 쥔다
                               write_token(checked) 실패  "origin mismatch: …"   ← 명령 안 출처 확인
옛 출처에 deny-* 를 덧대는 방식:
  4417 로 되돌아간 페이지:      "whoami explicitly denied on origin remote: http://localhost:4417/" 등
  서버를 다시 4417 로:          여전히 "explicitly denied" — 되돌릴 길이 없다
```

새 출처의 권한은 재시작 없이 들어온다. 회수는 재시작해야만 깨끗하다 — 새 프로세스는 저장된 주소 하나로만 권한을 만든다(이 스파이크는 실행마다 그렇게 시작했다).

### 4.4 토큰 전달과 명령 실행 (질문 4)

- `write_token` — `OpenOptions::new().create(true).write(true).truncate(true).mode(0o600)`. 결과 `{"mode":"600"}`, `ls -l` → `-rw-------`. `mode()` 는 파일을 새로 만들 때만 먹는다 — 이미 있으면 권한이 바뀌지 않으므로 시험은 지우고 만들었다.
- `probe` — 네이티브가 찾은 실행 파일을 절대 경로로 `Command::new(...).env("PATH", …)` 로 돌리고 `access(W_OK)` 로 쓰기 가능 여부를 봤다. 결과 JSON 이 페이지로 돌아왔다. `node -v` 12~20ms, `claude --version` 14~18ms(`2.1.341 (Claude Code)`), `npm prefix -g` 는 PATH 방법에 따라 `/opt/homebrew` 또는 mise 설치 자리(둘 다 쓰기 가능).

### 4.5 GUI 로 띄운 앱의 PATH (질문 5)

- **측정 함정** — 에이전트 셸에서 `open -g -n dkspike.app` 로 띄우자 앱의 `PATH` 가 그 셸의 PATH(mise·Homebrew 포함) 그대로였다. Finder·Dock 실행은 `env -i HOME=… USER=… PATH=/usr/bin:/bin:/usr/sbin:/sbin /usr/bin/open -g -n …` 로 흉내 냈다(`launchctl getenv PATH` 비어 있음). 그때 앱의 env 에 `SHELL` 도 없어 `getpwuid` 로 `/bin/zsh` 를 얻었다.
- 결과(Finder 식):

  | 방법 | 시간 | node | claude |
  | --- | --- | --- | --- |
  | 물려받은 PATH | 0ms | 없음 | 없음 |
  | `/usr/libexec/path_helper -s` | 2ms | Homebrew v26.15.0 | 없음 |
  | `$SHELL -l -c` | 26~28ms | Homebrew v26.15.0 | 있음 |
  | `$SHELL -l -i -c` | 174~482ms | mise v24.21.0 | 있음 |
  | 알려진 자리(`~/.local/share/mise/shims`·`~/.local/bin`·`~/.volta/bin`·`~/.asdf/shims`·`/opt/homebrew/bin`·`/usr/local/bin`·`~/.nvm/versions/node/*/bin`) | 0ms | mise shim → v24.21.0 | 있음 |

- 갈리는 까닭: 이 머신은 `~/.zprofile` 에 `brew shellenv`·`~/.local/bin`, `~/.zshrc` 에 `mise activate zsh` 가 있다 — `-l` 은 `.zprofile` 까지, `-i` 가 붙어야 `.zshrc` 를 읽는다.
- `-l -i` 의 부작용: stderr 에 `can't change option: monitor`·powerlevel10k `gitstatus failed to initialize` — stdout 은 PATH 를 표식으로 감싸 받아 오염이 없었다. 시간은 셸 설정에 달려 같은 머신 두 번에 174ms·482ms.
- nvm·volta·fnm·asdf 는 이 머신에 없어 재지 못했다.

### 4.6 실제 dodok 웹을 웹뷰에 (질문 6)

| 항목 | 결과 |
| --- | --- |
| 로그인 | 웹뷰가 `http://localhost:5417/login?next=%2F` 를 보였고(`/api/v1/auth/me` 401), 같은 출처에서 `POST /api/v1/auth/local {token: dev-fake-local-token}` → 200 → 채널 화면, `me` 200. 로그인 단추를 누르는 대신 그 단추가 부르는 API 를 페이지 안에서 불렀다 |
| wire | `ws://localhost:5417/socket.io/?EIO=4&transport=websocket` 열림, 화면 「연결됨」, 「실시간 연결이 거부」 배너 없음 |
| 앱을 껐다 켬 | 새 프로세스가 같은 주소를 열자 바로 채널 화면, `me` 200. 저장소는 번들이면 번들 id(`~/Library/WebKit/<id>/`, 번들 없이 돌린 실행 파일은 그 이름의 `~/Library/HTTPStorages/<이름>.binarycookies`) |
| `Notification` | 함수 있음. `permission` 은 `http://localhost:4417` `default`, `http://localhost:5417` `granted` — 이 앱은 권한을 요청한 적이 없어 `granted` 의 출처는 모른다. `granted` 인 출처에서 `new Notification(…)` → 4초 동안 `show`·`error`·`close` 이벤트 없음 |
| 서비스 워커 | 등록 → `activated`, `controller` 있음 |
| 웹 푸시 | `PushManager` 없음, `registration.pushManager` 없음 |
| `isSecureContext` | `http://localhost:*` 에서 true |

**숨김 동안 — 기본 정책(Suspend).** 250ms `setInterval` 의 15초당 틱 수(정상 60):

```
한 번도 안 보인 창:      4  0  0
show(작은 창, 30초):     52 60 59
hide 뒤 앱이 활성인 동안: 59 59 58 58 53 59 30     (visibilityState 가 107초 동안 visible 로 남았다)
visibilityState hidden:  3 10 15 15 … 15 (약 4분, 1초 간격) → 5 0 0 0 0 0 1   ← 완전 정지
```

- 소켓: hide 뒤 약 28초에 수신이 멈췄고, 핑 시간 초과(25초 + 20초)로 닫힌 뒤(`1005`) 측정 끝(숨긴 뒤 약 460초)까지 새 WebSocket 을 만들지 않았다. 처음부터 숨어 있던 창의 소켓은 `show` 하자마자 닫힘을 알았다.
- `show()` 는 `.focused(false)` 로 만든 창이어도 **앱을 활성화해 맨 앞으로 가져왔다**(`lsappinfo front` 가 시험 앱).

**숨김 동안 — `background_throttling(Disabled)`.** 창을 한 번도 보이지 않고, 사람은 다른 앱을 쓰는 중:

```
300초: 틱 297(요청대로면 1200), 간격 중앙값 1000ms·p90 1060ms·최대 3946ms, 30초 칸마다 30 30 27 30 30 30 30 30 30 30
소켓: 300초 내내 열림, 들어 18·나감 18, 마지막 수신 16초 전, 화면 「연결됨」
```

`Disabled` 는 wry 가 `WKPreferences.inactiveSchedulingPolicy = none` 으로 옮긴다(macOS 14+). 숨김 페이지의 1초 타이머 정렬은 남는다. `Throttle` 정책은 재지 않았다.

### 4.7 `dodok://` 링크 (질문 7)

- 진짜 `dodok` 을 이 머신에 등록하지 않으려고 `dodok-spike` 로 쟀다. `plugins.deep-link.desktop.schemes` 가 번들 `Info.plist` 의 `CFBundleURLTypes` 로 들어갔다.
- 스크래치 자리 번들을 띄우고 `lsregister -f` 로 등록(`lsregister -dump` 에 `claimed schemes: dodok-spike:`)한 뒤 `open "dodok-spike://connect?server=…"` → `kLSApplicationNotFoundErr (-10814)`.
- 공식 문서 「Registering deep links at runtime is not possible on macOS, so deep links can only be tested on the bundled application, which must be installed in the /Applications directory.」

## 5. 설계에 주는 제약과 추천

1. **권한은 저장된 서버 출처 하나에, 실행 중에 준다(추천).** 정적 capability 에 원격 URL 을 넣지 않는다 — 와일드카드(`https://*:*`)는 메인 창이 옮겨 간 아무 페이지에나 토큰 쓰기·명령 실행 권한을 준다(「원격 출처에서 네이티브 부르기」 절의 와일드카드 표). `setup` 에서 저장된 주소의 출처(`Url::origin().ascii_serialization()`)로 `CapabilityBuilder::new("server").remote(<출처>).window("main").local(false)` 에 원격이 쓸 권한만 싣고 `add_capability` 한다. 주소 입력 화면(앱에 든 로컬 화면)만 `set_server` 를 부른다. 앱 명령은 `build.rs` 의 `AppManifest::commands` 로 권한을 만들어 로컬·원격 권한을 capability 로 명시한다.
2. **주소를 바꾸면 저장하고 앱을 다시 띄운다.** 실행 중 권한은 지울 수 없고, 거절을 덧대면 그 주소로 영영 돌아가지 못한다(「주소를 바꾸면」 절). 첫 입력(권한이 아직 없을 때)만 재시작 없이 `add_capability` 해도 된다. `AppHandle::restart` 자체는 재지 않았다.
3. **출처 확인은 두 겹으로.** ① Tauri ACL — IPC 요청의 `Origin` 헤더로 판정하므로 다른 출처 최상위 페이지와 iframe 을 막는다. ② 위험 명령(토큰 쓰기·`service install`·점검 명령 실행) 안에서 `webview.url()` 의 출처가 저장된 서버 출처와 같은지 다시 본다 — 재시작 전 틈과 설정 실수를 막는다. ②는 최상위 URL 만 보므로 iframe 구분은 ①의 몫이다.
4. **메인 창의 이동을 `on_navigation` 으로 서버 출처와 앱 로컬 화면에 묶고, 나머지는 시스템 브라우저로 연다.** 이 콜백에는 iframe 로드도 오므로 웹이 쓰는 `about:blank`·`blob:`·`data:`·같은 출처 iframe 은 허용 목록에 넣는다 — 무엇이 오는지는 데스크톱 구현 때 웹 화면 전체로 잰다.
5. **러너 연결 명령의 모양.** 페이지는 서버에서 받은 토큰을 앱 명령 하나(예: `runner_connect { token }`)로 넘기고, 네이티브가 `~/.dodok-runner`(또는 `--config` 경로)에 `0600` 으로 쓴다 — 이미 있는 파일은 `mode()` 가 먹지 않으므로 같은 디렉터리에 `0600` 임시 파일을 쓰고 `rename` 한다. 실행하는 명령은 앱에 박힌 고정 목록(`node -v`·`npm prefix -g`·`npm i -g @dodok/runner@<판>`·`dodok-runner service install`·`claude --version`)뿐이고, 페이지는 명령 문자열을 보내지 않는다 — 셸 플러그인을 쓰지 않는다.
6. **PATH 는 사용자 로그인 셸에서 받고, 찾은 node 를 사람에게 보인다.** 순서: `getpwuid` 의 셸로 `-l -i -c 'printf "<표식>%s<표식>" "$PATH"'`(stdout 을 표식으로 잘라 셸 설정의 출력을 버리고, stderr 는 무시하고, 몇 초 시간 초과) → 실패하면 `-l -c` → 알려진 자리 목록. 방법마다 다른 node 가 잡히므로(Homebrew v26 대 mise v24) 점검 화면에 **node 의 절대 경로와 판**을 보이고, 러너 설치·`service install` 은 그 경로로 돌린다. 서비스(launchd)도 GUI 앱처럼 짧은 PATH 로 돈다 — 기존 `dodok-runner service install` 이 node·`claude` 를 절대 경로로 박는지는 이 스파이크가 보지 않았다(스펙에서 확인). mise shim 은 실행하는 자리의 `mise.toml` 을 따르므로 서비스에는 shim 이 아니라 해석된 설치 경로를 쓴다.
7. **트레이 상주에는 `background_throttling(Disabled)` 가 필요하다.** 기본값이면 창을 숨기고 몇 분 뒤 페이지가 멈추고 소켓이 끊긴 채 다시 붙지 않는다 — 「창을 닫아도 알림」이 성립하지 않는다. `Disabled` 여도 숨김 동안 타이머는 1초로 정렬된다 — 웹의 짧은 타이머(강조 2초 등)는 숨김 동안 늦게 돈다. macOS 14 미만은 이 설정이 먹지 않는다.
8. **알림은 네이티브로 낸다(추천).** WKWebView 안의 웹 `Notification` 은 이벤트 없이 조용히 끝났고 `PushManager` 가 없어 웹 푸시도 없다. 웹은 `window.__TAURI_INTERNALS__` 가 있으면 앱 안으로 보고 알림·안 읽음 배지·트레이를 앱 명령으로 보내며, 앱 안에서는 웹 푸시 등록(VAPID)을 건너뛴다. 창이 숨어도 소켓이 살아 있으므로(7) 알림은 wire 로 받을 수 있다 — 다만 지금 웹에는 wire 이벤트로 알림을 만드는 코드가 없고 누구에게 무엇을 보낼지는 서버의 `push/triggers.ts`·`push/service.ts` 가 정하므로, 데스크톱 설계(`docs/superpowers/specs/2026-12-17-desktop-app-design.md` 6.5)는 서버가 그 결과를 그 사람의 wire 로도 보내게 했다(2026-12-17 고침) — 데스크톱용 서버 푸시 통로는 필요 없다(앱이 꺼져 있으면 알림이 없다 — 로그인 때 자동 실행으로 덮는다). 웹이 앱 명령을 부를 때 `@tauri-apps/api` 를 웹 번들에 넣을지 `__TAURI_INTERNALS__.invoke` 를 감싼 얇은 다리를 둘지는 스펙이 고른다.
9. **`show()` 는 앱을 활성화해 포커스를 가져간다.** 트레이 「열기」·Dock 클릭에는 맞지만, 알림 도착 같은 자동 경로에서 창을 띄우지 않는다.
10. **로그인은 번들 id 에 묶인다.** WKWebView 기본 저장소가 번들 id 별이라 번들 id 를 바꾸면 로그인을 잃는다 — 번들 id 는 처음에 정하고 바꾸지 않는다.
11. **딥 링크는 설치본에서만 된다.** 「웹의 `dodok://` 링크로 앱을 열며 주소를 넘김」은 `/Applications` 에 설치한 번들에서만 확인할 수 있다 — 첫 실행의 기본 길은 주소 입력, 딥 링크는 보조로 둔다.

## 6. 확인 못 한 것

- **네이티브 알림 실제 발송**(`plugin:notification|notify`) — 처음 보내는 앱이라 macOS 「알림 허용」 대화상자가 사람 화면에 뜰 수 있어 보내지 않았다. **사람 클릭(알림 허용)이 필요해 재지 않음 — 데스크톱 구현 때 사람 확인 항목.** 플러그인의 `permission_state`·`request_permission` 은 데스크톱에서 늘 `Granted` 를 돌려주는 자리표시라 권한 상태를 알려 주지 않는다(`desktop.rs`). 개발 실행(`tauri::is_dev()`)은 `com.apple.Terminal` 이름으로 보낸다.
- 웹 `Notification.requestPermission()` — 대화상자 위험으로 부르지 않았다. `http://localhost:5417` 의 `granted` 가 어디서 왔는지도 모른다.
- **실제 배포 서버(https)를 웹뷰로 여는 확인 — 사람 몫.** 이번 원격 출처는 모두 `http://localhost`·`http://127.0.0.1` 이다. https 페이지에서 `ipc://localhost` fetch 가 막혀 postMessage 로 떨어지면 ACL 출처를 `Origin` 헤더가 아닌 다른 값으로 정한다(`ipc/protocol.rs`) — https 에서 IPC 경로·출처 판정·쿠키(`Secure`)·wire 를 다시 본다.
- 딥 링크(`/Applications` 설치본), 실제 창 닫기 단추와 트레이 메뉴 클릭(`hide` 명령으로 대신했다), `Throttle` 정책, `AppHandle::restart`, nvm 으로 깐 node, `dodok-runner service install` 의 PATH, Windows·Linux(공식 문서는 Linux·Android 에서 iframe 과 창의 요청을 가르지 못한다고 경고한다).

## 7. 다시 재는 법

스크래치 디렉터리에서(저장소 의존성에 넣지 않는다, 글로벌 설치 금지 — `cargo install` 도 쓰지 않는다):

1. CLI — `npm init -y && npm i --ignore-scripts @tauri-apps/cli@<판>`. Cargo 프로젝트는 손으로: `tauri = { version = "=<판>", features = ["tray-icon", "dynamic-acl"] }`, 알림·딥 링크 플러그인, `tauri-build`. 아이콘은 단색 PNG 하나로 `tauri icon`.
2. `build.rs` — `tauri_build::Attributes::new().capabilities_path_pattern("./capabilities/app/*.json").app_manifest(AppManifest::new().commands(&[…]))`. 로컬 capability 하나만 정적으로 두고 원격은 `setup`·주소 입력 명령에서 `app.add_capability(CapabilityBuilder…)`.
3. 메인 창은 `WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into())).visible(false).focused(false)` 에 `.on_navigation(…)`·`.on_page_load(…)`·`.initialization_script(<계측>)`·`.background_throttling(…)`. 클릭 없이 재려면 루프백 TCP 제어 통로를 두고 `navigate`·`eval`·`hide`·`quit` 를 받는다 — **`show` 는 앱을 활성화하므로 사람에게 미리 알린다.**
4. 시험 페이지 — 두 포트(`127.0.0.1:4417`·`:4418`)에서 같은 페이지가 명령마다 `invoke` 결과·오류를 적고(3초 시간 초과 — 열쇠가 틀리면 응답이 없다), `fetch('ipc://localhost/<명령>')` 를 열쇠 없이·틀린 열쇠로 한 번씩, 쿼리로 다른 출처 iframe 을 띄운다. 결과는 하네스로 `no-cors` POST.
5. PATH — `.app` 번들을 `tauri build --debug --bundles app` 으로 만들고 **`env -i HOME=… USER=… PATH=/usr/bin:/bin:/usr/sbin:/sbin /usr/bin/open -g -n <번들>`** 로 띄운다(그냥 `open` 은 셸의 PATH 를 물려준다). 앱이 시작하자 방법별 결과를 파일로 쓰게 한다.
6. dodok 웹 — `PORT=<p> APP_ORIGIN=http://localhost:<w> DODOK_API_ORIGIN=http://localhost:<p> pnpm -F @dodok/server dev:fake` 와 `DODOK_API_ORIGIN=… pnpm -F @dodok/web dev --port <w> --strictPort`(기본 포트 3000·5173 은 쓰지 않는다). 계측 초기화 스크립트가 `window.WebSocket` 을 감싸 열림·닫힘·메시지 수를, 250ms `setInterval` 로 틱을, `visibilitychange` 를 기록하고, `eval` 로 앱 명령 `report` 를 불러 앱 로그로 받는다. 숨김 측정은 최소 5분 — Suspend 의 정지는 `visibilityState` 가 `hidden` 이 된 뒤 약 4분에 왔다.
7. 정리 — 띄운 것은 기록한 PID(와 그 자식)로 끈다. `lsregister -u <번들>`, `~/Library/WebKit/<번들 id·실행 파일 이름>`·`~/Library/HTTPStorages/<이름>.binarycookies`·`~/Library/Caches/<번들 id·이름>` 삭제, `dev:fake` 가 만든 워크트리 `data/` 삭제, 스크래치 삭제.
