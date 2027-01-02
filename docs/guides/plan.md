# dodok.chat — 에이전트 네이티브 메신저 개발 계획서

작성일: 2026-09-14 · 상태(2026-12-18) — 실사용 순서(8장 「다음 순서 — 실사용」)에서 쓰면서 나온 기능으로 채널 세션·에이전트 DM·러너 일반화와 러너 평소 claude 로그인·플러그인 설치 한 줄·프로필·접속 상태·「에이전트와 연결」 탭 통합(연결의 주인·Gateway 승인)·사람 간 DM·파일함을 끝냈다. 다음은 같은 순서 ① 의 실제 서버 배포·웹 확인(사람 몫 — 로컬 검증까지는 끝), ② 의 쓰면서 나온 수정·기능(기본 메신저 로드맵 `docs/superpowers/specs/2026-11-02-messenger-basics-roadmap.md` 은 A 메시지 수정·삭제까지 끝, 2026-12-17)과 ③ 앱(데스크톱은 0.2.0 릴리스, 2026-12-26)이고, 남은 것은 8장 「이월」.

지난 변경 이력은 `docs/superpowers/reports/2026-12-20-plan-history-report.md` 에 있다. 이 문서에는 지금의 결정과 남은 일만 둔다.

## 1. 개요

### 1.1 한 줄 정의

사람과 AI 에이전트가 **같은 채널에서 동등한 참여자로 대화하는 메신저**. Slack/Discord처럼 채널로 주제를 나누되, 에이전트의 스트리밍 응답·작업 로그·버튼/선택 같은 인터랙티브 UI를 1급 기능으로 지원한다. 1차 연동 대상은 OpenClaw이며, 이후 Claude Code, Codex, Hermes 등을 같은 어댑터 인터페이스로 붙인다. 프로젝트 이름은 **dodok.chat**, 코드·설정·플러그인 id는 **`dodok`**이다.

### 1.2 목표

- **MVP (개인용)**: 웹앱 + PWA에서 OpenClaw 에이전트 여러 개를 채널별로 배치하고, 멘션 기반으로 대화·협업시킨다.
- **확장 (팀용)**: 워크스페이스/멤버/권한 개념을 처음부터 데이터 모델에 두어, 팀 단위 플랫폼으로 전환할 때 스키마 재설계를 피한다.
- **후속**: 데스크톱(Tauri)·모바일(Capacitor 또는 네이티브) 앱, Claude/Codex/Hermes 직접 연동.

### 1.3 확정된 방향 (v0.3 + v0.4)

| 항목 | 결정 |
| --- | --- |
| OpenClaw 연동 방식 | **하이브리드** — 전용 채널 플러그인(라우팅·UI 컴포넌트·채널 프롬프트) + Gateway WS 클라이언트(토큰 스트리밍·툴 이벤트·승인) |
| 멀티에이전트 발언 규칙 | **멘션 + 자동 릴레이** — @멘션된 에이전트가 응답, 에이전트가 다른 에이전트를 @멘션하면 앱이 릴레이 (턴 제한·루프 가드) |
| 기술 스택 / 실행 형태 | **TypeScript 풀스택 + 셀프호스팅** — React(Vite) PWA, Node 백엔드(Fastify + Socket.IO), PostgreSQL(0.3.0 에서 SQLite 를 옮겼다), Docker Compose |
| Gateway 배치 | **본인 운영 원격 Gateway에 연결이 기본**. 플러그인은 Gateway 호스트에 설치되어 우리 서버의 브리지로 아웃바운드 WSS 접속. 로컬 개발은 `openclaw --dev`(Compose 동반 기동 프로필은 뺐다 — 배포 패키징 스펙 결정 5) |
| 버전 정책 | `@openclaw/gateway-client`·`@openclaw/gateway-protocol`·`openclaw`(플러그인 SDK)를 **Gateway와 같은 버전으로 정확히 핀**. 시작 버전 2026.9.4, 지금 2026.12.1(2026-12-03), 프로토콜 v4 |
| 산출물 | 마크다운 계획서 (본 문서) + 구성 가이드(`docs/guides/project-structure.md`), 저장소에 저장 |

---

## 2. 요구사항 정리

### 2.1 기능 요구사항

| ID | 요구사항 | MVP | 비고 |
| --- | --- | --- | --- |
| F-1 | OpenClaw 에이전트 연동 (메시지 송수신, 세션 유지) | ✅ | 하이브리드 구조 |
| F-2 | 채널 생성/관리로 대화 주제 분리 | ✅ | 워크스페이스 > 채널 > 스레드(스레드는 Phase 4 ①) |
| F-3 | 한 채널에 여러 에이전트 배치, 에이전트 간 소통 | ✅ | 멘션 + 릴레이 |
| F-4 | 채널별 프롬프트 (시스템 지시) | ✅ | 채널 프롬프트 + 에이전트별 채널 오버라이드 |
| F-5 | OpenClaw UI 입력 네이티브 지원 (텍스트·버튼·선택·모달) | ✅ | Discord 플러그인의 components 규약 대응 |
| F-6 | 스트리밍 채팅 (토큰 단위 델타) | ✅ | Gateway `chat`/`agent` 이벤트 |
| F-7 | 에이전트 작업 기록(툴 호출·실행 상태) 확인 | ✅ | `agent`(`stream:"tool"`)/`session.operation` 이벤트 → 활동 패널 |
| F-8 | 실행 승인(exec approval) 응답 | ✅(기본) | 버튼으로 승인/거부 |
| F-9 | 첨부파일·이미지 | △ | MVP는 이미지 업로드/표시까지 |
| F-10 | Claude Code / Codex / Hermes 연동 | 후속 | 어댑터 인터페이스만 MVP에서 정의 |
| F-11 | 데스크톱/모바일 앱 | 후속 | PWA로 대체 |
| F-12 | 팀 워크스페이스 (멤버 초대·권한) | 후속 | 초대·멤버·역할(owner·admin·member)은 Phase 4 ② — OIDC·채널별 권한은 후속 |

### 2.2 비기능 요구사항

- **셀프호스팅 우선**: 메신저 서버(API + 웹 — 앱 컨테이너 하나)는 Docker Compose로 기동하고, HTTPS 는 각 서버의 리버스 프록시가 맡는다. OpenClaw Gateway는 기본적으로 **별도 호스트에서 본인이 운영하는 원격 Gateway**에 `wss://`로 연결하고, 우리 채널 플러그인은 그 Gateway 호스트에 설치되어 우리 서버의 브리지 엔드포인트로 **아웃바운드 WSS** 접속한다. 따라서 서버의 브리지·웹·API는 리버스 프록시(TLS)로 외부에 노출되어야 한다. Gateway 를 Compose 로 동반 기동하는 옵션은 두지 않는다(배포 패키징 스펙 결정 5 — 개발은 `openclaw --dev`).
- **오프라인 내성**: PWA로 최근 채널 캐시, 재접속 시 `chat.history` 델타 커서로 복구.
- **확장 가능한 인증**: MVP는 단일 사용자(로컬 토큰), 이후 OIDC/이메일 로그인 추가 가능하도록 `users`/`memberships` 테이블 선반영. Phase 4 ② 가 멤버의 이메일·비밀번호 로그인(초대로 가입)을 더했다 — owner 는 로컬 토큰 그대로, OIDC 는 후속.
- **관측성**: 에이전트 런(run) 단위로 이벤트를 저장해 사후 재생(replay) 가능.
- **비용 통제**: 에이전트 간 릴레이 턴 수 상한, 채널별 일일 런 상한(옵션).

### 2.3 범위 밖 (MVP)

음성/영상, E2E 암호화, 외부 메신저(Slack/Discord) 브리지, 플러그인 마켓, 과금.

---

## 3. 조사 결과: OpenClaw 연동 지점

OpenClaw는 단일 장기 실행 **Gateway 데몬**(기본 포트 18789)이 모든 채널·에이전트·세션을 관리하고, 타입이 있는 WebSocket API(요청/응답 + 서버 푸시 이벤트)를 제공한다. 우리 앱과 맞닿는 지점은 두 가지다.

### 3.1 Gateway 클라이언트 (WS API) — 스트리밍·작업 로그·승인용

기준 버전: `@openclaw/gateway-client` / `@openclaw/gateway-protocol` **2026.9.4** (2026-09-14 npm latest). 아래 사실은 해당 버전의 `protocol.schema.json`, 패키지 README/CHANGELOG, 공식 문서(`rpc-bootstrap-and-events`)를 대조해 확인했다.

2026.11.10 으로 올릴 때(2026-11-27) 두 판의 `protocol.schema.json` 을 견줬다 — 프로토콜은 v4 그대로(`PROTOCOL_VERSION`·`MIN_CLIENT_PROTOCOL_VERSION` 모두 4)이고, 우리가 쓰는 메서드·이벤트(`connect`·`hello-ok`·`agents.list`·`chat.send`·`chat.abort`·`sessions.*`·`approval.resolve`·`chat`·`agent`·`session.message`·`session.approval`)의 바뀜은 선택 필드·열거 값 추가뿐이다(`chat` status 의 새 `phase`, error 의 `errorKind: "unknown"` 등 — 어댑터는 `z.string()`·`looseObject` 로 읽어 그대로 지나간다).

2026.12.1 로 올릴 때(2026-12-03)도 같은 견주기를 했다 — 프로토콜은 v4 그대로(`version.mjs` 가 두 판에서 같다)이고, 메서드는 더해지기만 했다(`sessions.steerTarget`·`sessions.steerActive`·`sessions.files.stat` 등 10개, 빠진 것 없음). 우리가 쓰는 메서드·이벤트 중 정의가 바뀐 것은 `agents.list` 결과(에이전트의 선택 필드 `description`·`recommendedPrompts`·`thinkingInheritedDefault`, `sessionPlacement.hasDispatchableCloudProfile`)·`sessions.list` 결과(세션 줄의 선택 필드와 `createdSurface` 열거 값 추가 — 어댑터는 `sessions.list` 를 부르지 않는다)·`sessions.subscribe` 인자(선택 `searchTitlesOnly`)·`chat.history` 결과(`pendingInputs` 항목의 선택 `cancelledByUser` 가 선택 `endCause` 열거로 바뀜 — 어댑터는 `kind`·`messages`·`deltaCursor` 만 읽는다)뿐이고, `connect`·`hello-ok`·`chat.send`·`chat.abort`·`chat.inject`·`sessions.reset`·`sessions.messages.subscribe`·`approval.resolve`·`chat`·`agent`·`session.approval` 의 정의는 그대로다. 클라이언트 타입은 `DeviceIdentity`·`GatewayClientHostDeps` 가 타입 전용 export 가 되고 선택 콜백 하나가 더해졌다.

- **프로토콜 v4** (`PROTOCOL_VERSION = 4`, `MIN_CLIENT_PROTOCOL_VERSION = 4`). 일반 클라이언트는 `minProtocol: 4, maxProtocol: 4`로 고정 협상. v5 후보 변경(`SessionsPatchMutation`의 `execSecurity/execAsk` 제거 등)은 CHANGELOG의 "Deferred to the next wire version"에 보류 중이므로, 와이어 버전 상승은 명시적 파손 이벤트로 취급한다. 패키지 버전(`YYYY.M.PATCH`)과 와이어 버전은 별개다.
- **버전 핀**: 정확 핀(`--save-exact`)하고 **배포하는 Gateway와 같은 버전**으로 맞춘다. 현재 Gateway는 2026.9.2, npm 최신은 2026.9.4 → Phase 0 첫 단계에서 Gateway를 2026.9.4로 올린 뒤 핀한다. Node `>=22.19.0` 필요.
- **핸드셰이크**: 클라이언트는 Gateway의 `connect.challenge` 이벤트를 기다린 뒤 `connect` 요청을 보낸다(`GatewayClient`가 처리, 챌린지 없는 폴백 없음). `ConnectParams`에는 `minProtocol/maxProtocol`, `client`, `caps`, `role`, `scopes`, `device`(서명된 디바이스 아이덴티티), `auth`(token / bootstrapToken / deviceToken / password 등)가 들어간다. 응답 `hello-ok`는 협상된 `protocol`, `server`, **`features` 맵(`methods`, `events`, `capabilities`)**, 초기 `snapshot`, `auth`(발급된 디바이스 토큰 — 실측은 단수 `deviceToken`이며 스키마의 복수 `deviceTokens`는 오지 않았다), `policy`(`maxPayload`, `maxBufferedBytes`, `tickIntervalMs`)를 돌려준다. **`features`는 참고 목록이지 지원의 진실이 아니다**(ADR 0001: `features`에 없는 메서드도 호출되고, 없는 메서드와 스코프 부족이 똑같이 `FORBIDDEN`/`MISSING_SCOPE`로 온다). 가용성은 호출해서 판정하고, 그 응답에는 기능만 끄고 연결은 유지한다.
- **인증·페어링**: `role: "operator"` + 스코프 `operator.read`(히스토리·세션·이벤트), `operator.write`(전송·세션 변경), `operator.approvals`(승인). **`operator.admin` 도 함께 요청한다**(그 까닭이던 「새 대화」의 `sessions.reset` 은 채널 세션이 걷었다 — 지금 admin 이 필요한 호출이 있는지는 8장 「이월」 「채널 세션」 묶음, 10장 #15). Ed25519 디바이스 아이덴티티로 챌린지에 서명 → `connect` → 원격에서는 첫 `connect`가 `NOT_PAIRED`(`details.code: "PAIRING_REQUIRED"`, `details.requestId`)로 거절되지만 **공유 토큰이 있으면 수 초 뒤 자동 승인된다**(dev 루프백 + 공유 토큰은 거절 없이 붙고 요청한 `operator.admin`까지 부여, 디바이스 토큰 미발급 — ADR 0003 2절; 원격에서 admin이 부여되는지는 미확인)(ADR 0001, `retryable:false`를 보고 포기하면 놓친다) → 2~5초 간격으로 재시도하고, 지속될 때만 사람에게 `openclaw devices approve <requestId>`를 안내 → 발급된 디바이스 토큰 저장. **디바이스 키·토큰 저장은 호스트(우리 서버)의 책임**이다 — `GatewayClient`는 `hostDeps`(`loadOrCreateDeviceIdentity`, `signDevicePayload`, `publicKeyRawBase64UrlFromPem`)를 통해서만 접근하며 OpenClaw의 로컬 자격 증명을 자동으로 읽지 않는다.
- **전송 보안**: 원격 연결은 `wss://` 필수. Node 클라이언트는 루프백·사설망·`.local`/`.ts.net`에 한해 평문 `ws://`를 허용하지만 암호화는 아니다.
- 클라이언트 capability 선언: 문서상 `tool-events`(툴 실행 실시간 이벤트), `approvals`, `session-scoped-events`. 정본은 `@openclaw/gateway-protocol/client-info`의 `GATEWAY_CLIENT_CAPS` 상수다(세 이름 모두 있음). `hello-ok.features.capabilities`는 서버 기능 플래그라 선언한 caps를 에코하지 않으며, 선언 효과는 행동으로만 드러난다(`tool-events`를 선언하면 `session.tool` 대신 `agent`로 받는다). **선언한 것은 반드시 구현**한다.
- 핵심 메서드 (스키마 존재 확인)
  - `chat.send` — 세션에 메시지 전송. 파라미터: `sessionKey`, `agentId`, `message`, **`idempotencyKey`(필수 — 응답 `runId`가 이 값과 같다)**, `mentions`, `queueMode`(`steer`/`followup`/`collect`/`interrupt`), `fastMode`, `deliver`, **`originatingChannel`/`originatingTo`/`originatingAccountId`/`originatingThreadId`**, `replyToId`, `attachments`, `timeoutMs` 등. 배달의 열쇠는 `originating*`가 아니라 **`deliver:true`**다 — `originating*`는 `operator.admin`이 필요하고 `deliver` 없이는 배달 경로가 아니며, channel-scoped 세션은 `deliver:true`만으로 세션 `deliveryContext`를 상속한다. 배달은 `sendText`(agentId·runId 없음)로 오고 턴은 owner 권한으로 돈다 → MVP에서 대체 경로로 쓰지 않는다(ADR 0003 6·7.3). 응답은 `{ runId, status: "started" }` — `messageSeq`는 여기 없고 `session.message`의 필드다. `sessions.create` 없이 `chat.send`만으로 세션이 생성된다(`sessionKey`와 `sessionId`는 다른 값).
  - `chat.history` — 표시용 정규화된 트랜스크립트. `sessionKey`, `agentId`, `cursor`, `limit`, `maxBytes` 등. 요청 파라미터는 `cursor`, 응답 필드가 `deltaCursor`이며 커서 호출은 `{kind:"delta"}` 또는 `{kind:"reset"}`. **claude-cli 세션은 `deltaCursor`가 오지 않고 커서 호출은 늘 `reset`**(CLI 바인딩 없는 세션에서만 delta). 커서 호출에서 `limit`은 무시된다. 일반 응답 메시지는 전사 메시지(`__openclaw.seq`), delta 항목은 `session.message` 봉투(`messageSeq`)로 모양이 다르다(ADR 0003 5절).
  - `chat.abort` — 필수는 `sessionKey`(+`agentId`/`runId`/`preserveSideRuns`), `clearQueued` 옵션.
  - `sessions.subscribe` — 응답은 `{subscribed: true}`뿐이다(로스터 스냅샷·`inFlightRun` 없음). 로스터는 `sessions.list`, 재접속 복구는 `sessions.list` + `chat.history`(`deltaCursor` 증분은 claude-cli 세션에서 성립하지 않으므로 전체 치환이 기본, 커서는 최적화 — ADR 0003 5·7.2). `sessions.messages.subscribe({includeApprovals:true})` 응답의 `approvalReplay`가 승인 카드 복구원이다.
  - `sessions.create/patch/reset/delete`, `sessions.messages.subscribe({ includeApprovals: true })`, `sessions.title.prepare`.
  - `approval.get/resolve/history`, `exec.approval.request/get/list/resolve/waitDecision`, `exec.approvals.get/set`, `plugin.approval.list/request/waitDecision/resolve`(`get`은 없다). 승인 이력은 30일 보관, first-answer-wins.
- 핵심 이벤트
  - `chat` — 페이로드는 항상 `runId`, `sessionKey`, `agentId`, `seq`를 담고 `state`로 구분: **`delta`**(`deltaText` 증분, `message` 누적 스냅샷, `replace` 플래그), **`final`**(`message`만 — `usage`·`stopReason`·`model`·비용은 같은 시점의 `session.message`에 있다), **`status`**(`phase`, `retry`), **`error`**(`errorMessage`, `errorKind`, `errorDetail` — provider/model/httpStatus 등), **`aborted`**. 서브에이전트가 만든 런은 `spawnedBy`로 부모를 가리킨다. `seq`는 순서용이며 연속이 아니다(빠른 델타가 병합되며 건너뛴다) — 빈 칸을 유실로 보지 않는다.
  - `agent` — 런 단위 스트림(`runId`, `seq`, `stream`, `ts`, `data`, `isHeartbeat`). 재접속 후 `runId`+`seq`로 순서 복원.
  - `session.message`, `session.operation`, `session.tool`, `session.approval`, `session.observer` — 공식 문서(`rpc-bootstrap-and-events`)에 명시. `session.operation`은 현재 스키마에서 `operation: "compact"`(컨텍스트 압축)만 정의되어 있다. **툴 진행은 `agent`의 `stream: "tool"`(phase `start`/`result`)로 받는다** — `tool-events`를 선언한 연결(= `chat.send`를 보낸 우리 연결)은 `session.tool` 수신 대상에서 제외된다(ADR 0001 5.3). `features.events`에는 `mentions.changed`도 있다(멘션 릴레이 설계에서 확인). 이벤트명 목록은 `hello-ok.features.events`(60개)로 보되 참고 목록으로 다룬다.
  - 시스템: `presence`, `tick`, `health`, `heartbeat`, `shutdown`. 이벤트 프레임은 `seq`·`stateVersion`을 실을 수 있다.

### 3.2 채널 플러그인 — 라우팅·UI 컴포넌트·채널 프롬프트용

- 진입점: 권장은 `defineChannelPluginEntry({ plugin, setRuntime })`(`openclaw/plugin-sdk/plugin-entry`; `definePluginEntry` + `registerChannel` 도 동작하지만 감싼 형태가 표준, ADR 0002 3.1). 매니페스트(`openclaw.plugin.json`)에 `channels`·`channelConfigs`, `package.json` 에 `openclaw.channel` 을 두고 **런타임 dependencies 없이 단일 번들**로 배포한다. 플러그인 SDK는 `openclaw` 패키지의 `./plugin-sdk/*` 서브패스로 제공되며, 관련 진입점으로 `channel-message`(`ChannelMessageActionAdapter`), `channel-contract`, `channel-config-schema`(채널 설정 스키마 빌더), `channel-mention-gating`, `channel-inbound`/`channel-outbound`, `channel-reply-pipeline`, `channel-streaming-config`, `discord`(컴포넌트 빌더 `buildDiscordComponentMessage`, `DiscordComponentMessageSpec` 참조용)가 있다. `openclaw` 패키지는 unpacked 200MB급이므로 플러그인 패키지의 devDependency로만 두고 Gateway와 같은 버전으로 핀한다.
- 코어가 공용 `message` 툴·프롬프트 배선·세션 관리를 소유하고, 채널 플러그인은 **액션 디스커버리·capability·채널 고유 스키마 조각**만 담당(`ChannelMessageActionAdapter.describeMessageTool`). 즉 Discord의 `components`처럼 **우리 채널만의 UI 스키마를 message 툴에 끼워 넣을 수 있다** — 실측으로 동작한다(ADR 0002 6절: 모델이 첫 시도에 `components` 를 채워 호출). **단 SDK 방침은 provider-native 스키마 조각을 막고 `presentation` capability 를 권하므로 향후 차단 리스크가 있다**(ADR 0002 12절 결정 2).
- `accountId`, `currentChannelId`, `chatType`, `currentThreadTs`, `currentMessageId`, `sessionKey`, `sessionId`, `agentId` 는 **message 툴 디스커버리·실행 컨텍스트**에서 코어가 주는 스코프다. 인바운드는 반대로 플러그인이 `buildContext`·`dispatch` 에 `route`·`reply`·`sender` 를 **넘기는** 쪽이다(ADR 0002 4.1·5.2).
- 채널 설정 스키마에는 `ReplyToModeSchema`, `ChannelBotLoopProtectionSchema`(채널 단위 봇 루프 보호) 등이 포함된다. 봇 루프 보호는 **플러그인이 인바운드에 `botLoopProtection` 사실을 넘길 때만** 코어가 동작한다(5.3, ADR 0002 7절).
- 추가 확장점: `registerTool`(에이전트 툴), Gateway 메서드 등록, HTTP 라우트, 백그라운드 서비스, 설정 쓰기(`runtime.config.mutateConfigFile`; `channel-config-writes` 는 쓰기 **권한 판정** 모듈이지 쓰기가 아니다 — ADR 0002 8절).
- **원격 배치**: 플러그인은 Gateway 프로세스 안에서 실행되므로 Gateway 호스트에 설치한다(호스트에서 `openclaw plugins install <tarball> --force --accept-capabilities`; tarball 은 `pnpm pack` — `openclaw plugins pack` 은 채널 플러그인을 거부한다. Gateway RPC `plugins.install` 은 clawhub/official 소스만 받으므로 원격 설치는 호스트 작업이다. 안정화 후 npm `@dodok/openclaw-plugin` 퍼블리시. ADR 0002 3.3·9절). 플러그인 계정 설정에 우리 서버의 브리지 URL·토큰을 넣고, 플러그인이 **아웃바운드**로 접속한다. Gateway 호스트에서 우리 서버로의 egress만 있으면 되고, Gateway 쪽 인바운드 포트를 추가로 열 필요는 없다.

### 3.3 Discord 플러그인의 인터랙티브 UI 규약 (우리가 미러링할 대상)

- 에이전트는 `message` 툴에 `components` 페이로드를 붙여 전송: `{ channel: "discord", action: "send", to, message: "fallback", components: { reusable, text, blocks: [...], modal: {...} } }`.
- 블록 종류: 텍스트 섹션, 구분선, **액션 로우(버튼 최대 5개 또는 셀렉트 1개)**, 미디어 갤러리, 파일, **모달(필드 최대 5개)**.
- 버튼: 이모지·링크 변형, 스타일 `success`/`danger`/기본, `allowedUsers`로 사용자 제한.
- 셀렉트: `string`/`user`/`role`/`mentionable`/`channel`, 옵션 최대 25개.
- 모달 필드: `text`/`checkbox`/`radio`/`select`/`role-select`/`user-select`. 트리거 버튼 자동 생성.
- 사용자의 상호작용 결과는 **일반 인바운드 메시지로 에이전트에게 되돌아감**(replyToMode 준수). 기본 1회용, `reusable: true`면 만료까지 반복. 콜백 TTL 기본 30분, 최대 24시간.
- 실행 승인: `channels.discord.execApprovals.{enabled, approvers, target}` — 버튼 기반 승인, 승인자만 상호작용 가능.
- 채널 단위 설정: `guilds.<id>.requireMention`, `channels.<id>.requireMention`, `channels.<id>.systemPrompt`, `channels.<id>.skills`, `channels.<id>.users`, `replyToMode`(`off|first|all|batched`). → 우리 플러그인도 같은 형태의 채널별 설정을 갖추면 "채널별 프롬프트"(F-4)와 "멘션 게이트"(F-3)를 OpenClaw 관례대로 구현할 수 있다.

### 3.4 멀티에이전트

- `agents.entries[]`에 `agentId`별로 워크스페이스(SOUL.md, AGENTS.md)·상태 디렉터리·세션 스토어(SQLite) 분리. `openclaw agents add <id>`.
- 바인딩: `{ agentId, match: { channel, accountId, peer } }`, **가장 구체적인 매치 우선**(exact peer → parent peer → wildcard → guild+roles → guild → team → account → channel → default).
- 세션 키: DM은 `agent:<agentId>:main`, 그룹은 채널/피어 기반 키.
- 에이전트 간 소통: `tools.agentToAgent.allow`로 허용 쌍 제한, `sessions_send/list/history` 툴, 서브에이전트 위임(코디네이터→스페셜리스트 프리셋).
- Gateway 요청에서 `agentId`를 지정하면 바인딩을 우회해 특정 에이전트에 직접 전달 가능.

### 3.5 후속 연동 대상 요약

| 대상 | 연동 경로 (예상) | 비고 |
| --- | --- | --- |
| Claude Code | Claude Agent SDK (TS/Python) — 스트리밍 메시지·툴 이벤트·권한 콜백 | 로컬 프로세스 실행 필요 |
| Codex | `codex app-server`(JSON-RPC, 공개 프로토콜; TS 클라이언트 존재) 또는 Codex SDK | 로컬 프로세스 |
| Hermes Agent | 자체 메시징 게이트웨이(30+ 플랫폼) + OpenAI 호환 API 서버 | 커스텀 어댑터 문서 부재, 조사 필요 |

---

## 4. 아키텍처

### 4.1 구성도

```mermaid
flowchart LR
  subgraph Client["웹앱 / PWA (React + Vite)"]
    UI[채널 UI · 스트리밍 뷰 · 활동 패널 · 컴포넌트 렌더러]
  end

  subgraph Server["dodok 서버 (Node/TS, 셀프호스팅, 리버스 프록시 TLS)"]
    API[REST + Socket.IO 허브]
    Router[채널 라우터<br/>멘션 파싱 · 릴레이 · 루프 가드]
    Adapters[에이전트 어댑터 레이어]
    OCAdapter[OpenClaw 어댑터]
    Bridge[플러그인 브리지 엔드포인트<br/>/bridge · WSS · 토큰]
    DB[(PostgreSQL)]
  end

  subgraph OpenClaw["OpenClaw Gateway (원격 호스트, 본인 운영)"]
    Plugin[dodok 채널 플러그인<br/>registerChannel + components 스키마]
    Agents[에이전트 A / B / C<br/>agents.entries]
    WS[Gateway WS API v4]
  end

  UI <-- "Socket.IO / HTTP" --> API
  API --> Router --> Adapters --> OCAdapter
  OCAdapter --- Bridge
  Plugin -- "아웃바운드 WSS 접속<br/>인바운드 전달 · message 툴 아웃바운드 · 컴포넌트 결과" --> Bridge
  Plugin --> Agents
  OCAdapter -- "operator 클라이언트 (wss)<br/>chat.send · chat.history · session.* · approvals" --> WS
  WS --> Agents
  API --> DB
```

### 4.2 두 경로의 역할 분담

| 관심사 | 채널 플러그인 경로 | Gateway 클라이언트 경로 |
| --- | --- | --- |
| 사용자 메시지 → 에이전트 | ✅ 인바운드 (바인딩·멘션 게이트 활용) | 대체 경로는 MVP 미사용 — `deliver:true`로 배달은 되지만 agentId·runId 없는 `sendText`이고 owner 권한 턴이 된다(ADR 0003 6·7.3) |
| 에이전트 최종 응답 | ✅ 아웃바운드 (`message` 툴) | `chat` 이벤트 `state: final`의 `message` 스냅샷으로도 수신 |
| 버튼/셀렉트/모달 | ✅ 우리 채널의 `components` 스키마 | — |
| 토큰 스트리밍 | 편집 기반(제한적) | ✅ `chat` `state: delta`의 `deltaText` / `agent` 이벤트 |
| 툴 실행 로그 | — | ✅ `agent`(`stream:"tool"`), `session.operation`(압축) |
| 실행 승인 | 플러그인 approval 버튼 가능 | ✅ `approval.*`, `exec.approval.*`, `session.approval` |
| 세션 히스토리 복구 | — | ✅ `chat.history` 전체 치환(claude-cli), `deltaCursor`는 CLI 바인딩 없는 세션에서만 최적화(ADR 0003 5절) |

플러그인이 "정식 채널"이 되면 OpenClaw 입장에서 우리 앱은 Discord와 같은 위치가 되어, 바인딩·그룹 정책·컴포넌트·승인 설정을 기존 문서 그대로 재사용할 수 있다. Gateway 클라이언트는 여기에 실시간성과 관측성을 더한다.

### 4.3 메시지 흐름 (예: 사용자가 `@researcher` 멘션)

1. 클라이언트가 Socket.IO로 메시지 전송 → 서버가 저장(`messages`) → 채널 룸 구독자에게 브로드캐스트.
2. 채널 라우터가 멘션을 파싱해 대상 에이전트(`researcher`)를 결정. 채널 프롬프트 + 에이전트별 오버라이드를 컨텍스트로 합성.
3. OpenClaw 어댑터가 브리지(플러그인이 열어 둔 WSS 연결)로 인바운드 전달(`peer = channel:<id>`, `agentId = researcher`).
4. 동시에 Gateway 클라이언트가 해당 세션 키의 `chat`/`agent`(`stream:"tool"`) 이벤트를 구독 → 델타·툴 이벤트를 `runs`/`run_events`에 저장하며 클라이언트에 실시간 릴레이.
5. 에이전트가 `message` 툴로 최종 응답(선택적으로 `components`) 전송 → 플러그인 → 브리지 → 서버 → 메시지 확정, 스트리밍 버퍼를 최종 본문으로 교체.
6. 응답에 `@planner` 멘션이 있으면 라우터가 릴레이 규칙 검사 후 2단계부터 반복. 턴 카운터가 상한에 도달하면 "사람 개입 필요" 시스템 메시지로 종료.
7. 사용자가 버튼 클릭 → 서버가 `component_interactions` 저장 → 브리지로 플러그인에 전달 → 인바운드 메시지로 변환해 원래 에이전트에게 전달(Discord 규약과 동일).

### 4.4 재접속·복구

- 클라이언트: 마지막 `messageSeq`를 보관, 재접속 시 서버에 이후 메시지 요청.
- 서버 ↔ Gateway: 재접속을 "새 프로젝션"으로 취급 — `sessions.subscribe` 재수립 → 선택 세션 `chat.history` 치환(커서는 최적화, `reset`이면 전체 치환) → `inFlightRun` 채택(응답 필드는 스키마에 있으나 미관찰, ADR 0003 5.1) → 이후 `agent` 이벤트를 `runId`+`seq`로 정합.
- 플러그인 ↔ 서버 브리지: 플러그인이 지수 백오프로 재접속. 끊긴 동안의 아웃바운드(에이전트 응답·컴포넌트 결과)는 플러그인 쪽 큐에 보관 후 재전송, 서버는 `runId`/메시지 id로 중복 제거.

### 4.5 배포 토폴로지

| 구성 요소 | 위치 | 노출 |
| --- | --- | --- |
| dodok 서버(API·Socket.IO·브리지·웹) | 본인 서버 A (Docker Compose — 루트 `compose.yaml`, 앱 컨테이너 하나) | 서버가 `/`(웹), `/api`, `/socket.io`, `/bridge/*`, `/runner/*`, `/hooks/*`, `/mcp` 를 한 포트로 낸다. 브리지 WebSocket 은 Socket.IO 네임스페이스 `/bridge` 라 `/socket.io` 로 지나고(ADR 0002), `/bridge/*` 는 플러그인의 첨부 HTTP(`/bridge/attachments`)다. 호스트에는 루프백 포트 하나만 열고, TLS 는 서버 A 의 리버스 프록시가 끝내 모든 경로를 그 포트로 넘긴다(`TRUST_PROXY` 는 그 프록시 주소) |
| OpenClaw Gateway + dodok 플러그인 + 에이전트 | 본인 서버 B (원격, 이미 운영 중) | 우리 서버가 `wss://`로 접속. 플러그인은 `/bridge`로 아웃바운드 접속. 추가 인바운드 포트 불필요 |
| 로컬 개발 | 개발 PC | 서버는 `pnpm -F @dodok/server dev`. Gateway는 원격에 붙거나 `openclaw --dev`로 로컬 기동(Compose 동반 기동 `--profile gateway` 는 뺐다 — 배포 패키징 스펙 결정 5). 원격 플러그인이 개발 PC의 브리지에 붙어야 할 때는 터널(cloudflared/tailscale 등)로 `DODOK_BRIDGE_URL`을 만든다 |

A와 B가 같은 호스트여도 된다 — Gateway 는 Compose 밖에서 따로 돈다. 배포 절차는 `docs/guides/docker-deploy.md`.

---

## 5. 핵심 설계

### 5.1 도메인 모델

- **Workspace**: 최상위 컨테이너. MVP는 1개 자동 생성. 팀 전환 시 다수.
- **User / Membership**: owner 1명(첫 설정에서 만든 계정) + 초대로 들인 admin·member(Phase 4 ②). `role` 에는 guest 도 있지만 쓰지 않는다 — 역할과 권한은 팀 스펙 `docs/superpowers/specs/2026-09-26-team-members-design.md` 「역할과 권한」 절, 10장 #22.
- **Agent**: 워크스페이스에 등록된 에이전트 프로필. `provider`(openclaw/runner — 러너면 러너 안에서 돌릴 `program` claude/codex/opencode 와 프로젝트·모델·권한·도구, 러너 일반화 스펙), `providerAgentId`(OpenClaw `agentId`), 표시 이름, 아바타, 기본 프롬프트, 활성 여부.
- **Channel**: 주제 단위. `prompt`(채널 프롬프트), `relayPolicy`(최대 릴레이 턴, 허용 에이전트 쌍), `visibility`.
- **ChannelMember**: 사람 또는 에이전트의 채널 참여. 에이전트인 경우 `promptOverride`, `mentionAliases`, `autoRespond`(멘션 없이도 응답할지, 기본 false).
- **Message**: `author`(user|agent|system), 본문(마크다운), 첨부, `components`(렌더용 JSON), `replyTo`, `runId`(에이전트 메시지일 때), `seq`.
- **Run**: 에이전트 1회 실행. `sessionKey`, `providerRunId`, 상태(queued/streaming/tool/awaiting_approval/done/error/aborted), 토큰·비용 메타.
- **RunEvent**: 런의 이벤트 로그(델타·툴 시작/종료·승인 요청/결정·에러). 활동 패널과 재생의 원천.
- **ComponentInteraction**: 버튼/셀렉트/모달 제출 기록. `componentId`, `userId`, `payload`, `deliveredToAgentAt`.
- **Approval**: OpenClaw approval id 미러. 상태·결정자·만료.

### 5.2 채널 프롬프트 합성 규칙

에이전트가 채널에서 메시지를 받을 때 컨텍스트 = `[채널 프롬프트] + [해당 에이전트의 채널 오버라이드] + [채널 참여자 목록(사람/에이전트, 멘션 방법)] + [릴레이 규칙 요약]`. OpenClaw 에이전트 자체의 SOUL.md/AGENTS.md는 건드리지 않는다.

주입 경로는 두 가지 후보가 있다. (a) Discord 플러그인이 지원하는 채널별 설정(`channels.<id>.systemPrompt`, `channels.<id>.requireMention`, `channels.<id>.skills`)과 같은 형태로 우리 플러그인 설정에 채널 프롬프트를 두고, 앱에서 프롬프트가 바뀌면 Gateway 설정을 갱신하는 방식. (b) 플러그인 인바운드 메시지에 **채널 컨텍스트 프리픽스**로 붙이는 방식. (a)가 OpenClaw 관례와 맞아 기본안으로 하되 — 단 **claude-cli 백엔드에서는 CLI 세션 시작 시점에만 들어가고 드리프트·Gateway 재시작으로 갱신되지 않는다**(ADR 0003 3절; 기존 세션 반영은 리셋·키 회전 또는 인바운드 (b)/(c) `ChannelPromptContext`) — 에이전트별 오버라이드처럼 동적인 부분은 (b)로 보완한다.

Gateway가 원격이므로 (a)의 "설정 갱신"은 우리 서버가 직접 파일을 만질 수 없다. 후보는 두 가지: (a-1) 서버가 브리지로 플러그인에 "채널 설정 변경"을 보내고 **플러그인이 `runtime.config.mutateConfigFile` 로 Gateway 설정을 갱신**(`channel-config-writes` 는 권한 판정 모듈), (a-2) Gateway WS의 설정 메서드를 operator 클라이언트로 호출. (a-1)이 플러그인 하나로 닫혀 단순하므로 기본안이다. 스파이크 2 미리보기(ADR 0002 8절): 반영은 `applied: "live"`(재시작 불필요)이고 **새 세션에는 들어가지만 claude-cli 의 기존 세션에는 두 턴 연속 반영되지 않았다** — 기존 세션 갱신은 스파이크 3에서 쟀다: `sessions.reset` = 반영, Gateway 재시작 = 미반영, 다른 백엔드 = 미측정. 원인은 Claude CLI가 `--resume` 시 세션 생성 때의 `prompt_snapshot`으로 재개하는 것(추정, ADR 0003 3.2). 권고는 (a) 기준선 + 서버가 세션 시작 리비전을 기억해 현재와 다르면 `ChannelPromptContext`로 동봉(ADR 0003 7.1, 결정 대기).

### 5.3 멀티에이전트 발언 규칙 (멘션 + 자동 릴레이)

- 사람 메시지: `@에이전트` 멘션된 대상만 응답. 멘션이 없으면 `autoRespond=true`인 에이전트(채널당 최대 1개 권장)만 응답.
- 에이전트 메시지 안의 `@다른에이전트`: 라우터가 릴레이. 조건 — `relayPolicy.allowPairs`에 포함, 현재 대화 스레드의 릴레이 턴 수 < `maxRelayTurns`(기본 4), 동일 (from,to,본문 해시) 반복 감지 시 차단.
- 상한 도달 시: 시스템 메시지 "릴레이 한도 도달 — 계속하려면 사람이 멘션하세요" + 이어가기 버튼.
- **OpenClaw 내부 에이전트 간 통신(`sessions_send`)은 MVP에서 차단 (결정됨)**. 이유와 설정은 5.8 참고. 같은 에이전트가 자기 작업을 쪼개는 서브에이전트(`sessions_spawn`)는 허용하되, 자식 세션은 활동 패널에서 "하위 작업"으로 표시(`chat` 이벤트의 `spawnedBy`로 식별).
- **OpenClaw 채널 봇 루프 보호와의 관계**(ADR 0002 7절 실측): 코어 보호는 **플러그인이 에이전트 작성 인바운드에 `botLoopProtection` 사실을 넘길 때만** 동작한다 — 넘기지 않으면 기본값은 릴레이를 막지 않는다. 넘기면 기본 예산 20회/60초·쿨다운 60초이고, 초과 시 인바운드는 런 없이 `admission: drop, reason: bot-loop-protection` 으로 떨어지며(브리지 ack 는 `{}`), `enabled: false` 로 즉시 해제된다. 권고안은 (2) 사실을 넘기되 코어 예산을 우리 `maxRelayTurns` 보다 느슨하게 두어 안전망으로만 쓰는 것이며, drop 사유를 브리지 계약에 싣는 것까지 함께 정한다(ADR 0002 12절 결정 3·4).

### 5.4 네이티브 UI 컴포넌트 규약 (`components` v1)

Discord 플러그인 규약을 상위 집합으로 미러링하되, Discord 전용 타입(role/channel/mentionable select)은 제외하고 웹에 맞는 타입을 추가한다.

```jsonc
{
  "components": {
    "reusable": false,
    "ttlMs": 1800000,          // 기본 30분, 최대 24h
    "text": "어떤 방식으로 진행할까요?",
    "blocks": [
      { "type": "section", "text": "**옵션을 선택하세요**" },
      { "type": "separator" },
      { "type": "actions", "items": [
        { "type": "button", "id": "go_fast", "label": "빠르게", "style": "primary", "emoji": "⚡" },
        { "type": "button", "id": "go_safe", "label": "안전하게", "style": "success" },
        { "type": "button", "id": "cancel",  "label": "취소",    "style": "danger",
          "allowedUsers": ["user_123"] }
      ]},
      { "type": "actions", "items": [
        { "type": "select", "id": "target", "placeholder": "대상 선택", "multi": false,
          "options": [ { "value": "web", "label": "웹" }, { "value": "api", "label": "API" } ] }
      ]},
      { "type": "media", "items": [ { "url": "artifact://img_1", "alt": "미리보기" } ] },
      { "type": "file", "url": "artifact://report.pdf", "name": "report.pdf" }
    ],
    "modal": {
      "id": "details", "title": "세부 정보", "triggerLabel": "입력하기",
      "fields": [
        { "type": "text", "id": "title", "label": "제목", "required": true },
        { "type": "textarea", "id": "desc", "label": "설명" },
        { "type": "select", "id": "priority", "label": "우선순위",
          "options": [ { "value": "p1", "label": "높음" }, { "value": "p2", "label": "보통" } ] },
        { "type": "checkbox", "id": "notify", "label": "완료 시 알림" }
      ]
    }
  }
}
```

제약: 액션 로우당 버튼 ≤ 5 또는 셀렉트 1, 셀렉트 옵션 ≤ 25, 모달 필드 ≤ 5 (Discord와 동일하게 두어 에이전트 프롬프트 호환성 유지). 웹 추가 타입: `textarea`, `date`, `number`, `multi select`. 상호작용 결과는 `{ componentId, blockId, values, userId }`를 사람이 읽을 수 있는 텍스트로 변환해 인바운드 메시지로 에이전트에게 전달하고, 원본 JSON은 `component_interactions`에 저장.

### 5.5 스트리밍

- 서버는 Gateway `chat` 이벤트(`state: delta`)의 `deltaText`를 런별 버퍼에 누적하며 클라이언트에 `run.delta` 이벤트로 중계. `replace` 플래그가 오면 버퍼를 `message` 스냅샷으로 치환. 클라이언트는 임시 "스트리밍 메시지 버블"에 렌더.
- 에이전트 최종 응답이 플러그인 경로로 도착하면 버블을 확정 메시지로 교체(본문은 플러그인 경로 기준, 중복 방지 키 = `runId` — `replyOptions.runId` 로 Gateway runId 가 우리 runId 와 같아진다, ADR 0002 4.3). `message` 툴로 답한 런은 최종 텍스트가 `terminalReply.disposition: "silent"` 로 억제되는데 그 전에 `chat` delta 가 한두 조각 샐 수 있으므로, `final`/lifecycle 로 silent 가 확정되면 미리보기 버블을 지운다(ADR 0002 5.2). 플러그인 경로가 일정 시간 내 도착하지 않으면 `state: final`의 `message` 스냅샷으로 확정하고 "미리보기 기준" 표시.
- `state: error`/`aborted`는 런 상태를 갱신하고 버블에 오류/중단 표시.
- 백프레셔: 델타를 50ms 단위로 코얼레싱, 클라이언트당 미전송 큐 상한. Gateway `hello-ok.policy.maxBufferedBytes`를 존중.
- 중단: 사용자의 "중지" → `chat.abort({ key, runId })`.

### 5.6 작업 기록(활동 패널)

- `agent` `stream:"tool"`(툴 호출 start/result·인자·결과 요약), `agent` 이벤트의 `stream`별 데이터, `session.operation`(현재는 컨텍스트 압축 `compact`), `exec.*` 노드 이벤트(명령·exitCode·bounded output)를 `run_events`로 저장.
- UI: 메시지 옆 "작업 보기" 토글 → 타임라인(툴명·소요시간·상태·접힌 상세). 런 목록 뷰에서 채널 전체 활동을 시간순으로 확인.
- 승인 요청은 활동 패널과 채널 본문 양쪽에 버튼 카드로 노출, `approval.resolve`로 응답. Gateway 쪽 30일 보관과 별도로 우리 DB에 미러.
- 주의: 노드 exec 이벤트는 best-effort(내구성 있는 원장이 아님) — 누락 가능성을 UI에 표기.

### 5.7 에이전트 어댑터 인터페이스 (후속 연동 대비)

```ts
interface AgentAdapter {
  id: "openclaw" | "claude" | "codex" | "hermes";
  connect(config): Promise<void>;
  listAgents(): Promise<AgentProfile[]>;
  send(input: { agentId; channelId; sessionKey; text; context; attachments? }): Promise<{ runId }>;
  abort(runId): Promise<void>;
  onEvent(handler: (e: RunEvent) => void): Unsubscribe;   // delta | tool | approval | final | error
  resolveApproval?(approvalId, decision): Promise<void>;
  deliverInteraction(runIdOrSession, interaction): Promise<void>;  // 버튼/모달 결과
}
```

OpenClaw 어댑터가 첫 구현. Claude Agent SDK/Codex app-server는 로컬 프로세스 관리(spawn, 워크스페이스 경로, 권한 콜백)가 추가로 필요하므로 별도 "로컬 러너" 서비스로 분리한다.

### 5.8 OpenClaw 세션·내부 위임 설계 (결정 사항)

**세션 키 단위 — 대화(채널의 세션)마다 에이전트별 1세션.** 키 형식은 OpenClaw 그룹 관례를 따른다: `agent:<agentId>:dodok:channel:<conversationId>` — 두 번째 값은 채널 id 가 아니라 대화 id 다(채널 세션 스펙 `docs/superpowers/specs/2026-10-25-channel-sessions-design.md` 결정 3, 세션 기능 전 채널의 「이전 대화」만 id 가 채널 id 와 같다) (DM은 `agent:<agentId>:dodok:direct:<userId>`). OpenClaw에서 세션은 "에이전트별 대화 컨텍스트(트랜스크립트·컨텍스트 윈도우·압축)"이므로, 에이전트 3개가 있는 채널의 대화 하나에는 세션도 3개다. 각 에이전트는 자기 세션에 전달된 메시지만 기억하므로, 우리 플러그인은 멘션으로 트리거된 인바운드에 **그 대화의 최근 메시지 N개(다른 에이전트 발언 포함)를 컨텍스트 창으로 동봉**해 "같은 방에 있다"는 감각을 준다. 같은 세션에서는 런이 직렬이라 동일 에이전트를 연속 멘션하면 두 번째는 큐잉(`queueMode: followup` 기본)되고, 서로 다른 에이전트는 세션이 다르므로 병렬 실행된다. `groupScope: "main"`(에이전트 메인 세션 공유)은 채널 간 컨텍스트가 섞이므로 쓰지 않는다. 세션을 리셋하는 명령은 없다 — 새로 시작하려면 사람이 새 대화(세션)를 연다. 스레드는 스레드마다 에이전트 하위 세션 `agent:<agentId>:dodok:channel:<conversationId>:thread:<rootId 소문자>`(10장 #19) — 그 대화의 세션과 병렬로 돌고, 대화를 문맥에 싣지 않는다(스레드·검색 스펙 `docs/superpowers/specs/2026-09-25-threads-search-design.md`).

**내부 위임(`sessions_send`) — MVP 차단.** OpenClaw 기본값은 `tools.agentToAgent.enabled: true`, `tools.sessions.visibility: "all"`이라 아무 설정 없이 두면 에이전트가 다른 에이전트·다른 채널의 세션에 직접 메시지를 보낼 수 있다. 우리가 관리하는 OpenClaw 설정에서 `tools.agentToAgent.enabled: false`, `tools.sessions.visibility: "tree"`(자기 세션 + 자기가 스폰한 자식만; 루트 `sessions` 키는 설정 스키마가 거부한다 — ADR 0002)로 명시한다. 차단 근거: (1) 교환 내용이 채널 기록 밖에서 일어나 F-3/F-7의 "소통·작업 기록 확인"이 깨진다. (2) 응답 후 자동 실행되는 "announce step"이 요청자/대상 전달 컨텍스트에 답을 다시 게시하는데, 이를 끌 수 있는 설정이 없고(#7463 미해결, #105503 요청 중) 멀티에이전트 구성에서 엉뚱한 채팅에 게시되는 버그(#55981)가 보고되어 있다. (3) 루프 제한이 OpenClaw 내장 상한으로 걸려 우리 `relayPolicy`와 이중으로 동작한다. (4) 채널 A의 에이전트가 채널 B 세션을 읽을 수 있어 채널 분리 원칙과 충돌한다. 후속 단계에서 announce 비활성화 옵션이 생기면, 허용 쌍(`allow`)을 채널 `relayPolicy`와 동기화하고 `sessions_send` 툴 이벤트를 "위임 카드"로 채널에 표시하는 방식으로 재검토한다.

---

## 6. 데이터 모델 (초안)

```
workspaces(id, name, created_at)
users(id, workspace_id, email, display_name, auth_provider)
memberships(id, workspace_id, user_id, role)
agents(id, workspace_id, provider, provider_agent_id, name, avatar, base_prompt, enabled)
channels(id, workspace_id, name, topic, prompt, relay_policy_json, visibility, created_by)
channel_members(id, channel_id, member_type[user|agent], member_id, prompt_override, auto_respond, aliases_json)
messages(id, channel_id, seq, author_type, author_id, body_md, attachments_json, components_json, reply_to, run_id, created_at)
runs(id, channel_id, agent_id, trigger_message_id, session_key, provider_run_id, status, started_at, ended_at, usage_json, relay_depth)
run_events(id, run_id, seq, type, payload_json, created_at)
component_interactions(id, message_id, component_id, user_id, payload_json, delivered_at)
approvals(id, run_id, provider_approval_id, kind, status, decided_by, decided_at, expires_at)
push_subscriptions(id, user_id, session_id, endpoint, keys_json, user_agent, created_at)
```

PostgreSQL, Drizzle ORM. 0.2.x 까지는 SQLite 였고 0.3.0 이 옮긴다(`docs/guides/tenancy.md`, `docs/superpowers/specs/2026-12-25-saas-readiness-design.md`).

---

## 7. 기술 스택

| 레이어 | 선택 | 이유 |
| --- | --- | --- |
| 프런트 | React 19 + Vite + TypeScript, TanStack Query/Router, Zustand, Tailwind, `vite-plugin-pwa` | PWA 설치·오프라인 캐시, 이후 Tauri/Capacitor 래핑 용이 |
| 렌더링 | Streamdown(스트리밍 마크다운) + shiki(코드), 자체 컴포넌트 렌더러 | 에이전트 출력·UI 블록 |
| 백엔드 | Node 24(openclaw 2026.9.4 의 engines 에 맞춰 `mise.toml` 핀 — 2026.12.1 의 engines `>=24.16.0 <25 \|\| >=26.1.0` 도 맞는다) + Fastify(REST) + **Socket.IO**(실시간; 채널 = 룸, 자동 재연결·ack), Zod 스키마 공유 | 장기 WS 연결·스트리밍에 적합, Open WebUI·OpenClaw 플러그인 사례와 동일 |
| DB | PostgreSQL, Drizzle ORM | 0.3.0 에서 SQLite 를 옮겼다 |
| OpenClaw | `@openclaw/gateway-client`, `@openclaw/gateway-protocol`, `openclaw`(plugin-sdk) — **2026.12.1 정확 핀, Gateway와 동일 버전** | 공식 경로 |
| 모노레포 | pnpm workspaces + Turborepo: `apps/web`, `apps/server`, `packages/shared`(타입·컴포넌트 스키마·이벤트·wire 계약), `packages/openclaw-plugin`, `packages/openclaw-adapter`. npm 스코프 `@dodok/*` | 스키마 단일 소스 |
| 배포 | Docker Compose(앱 컨테이너 하나 — 서버 번들이 웹까지 낸다, 루트 `compose.yaml`, 배포 호스트에서 소스로 빌드. HTTPS 는 각 서버의 리버스 프록시, 서버별 값은 `compose.override.yaml`), 기본은 원격 Gateway 연결. 로컬 Gateway 동반 기동(`--profile gateway`)은 뺐다(배포 패키징 스펙 결정 5) | 셀프호스팅 |
| 테스트 | Vitest, Playwright(E2E), `protocol.schema.json` 기반 계약 테스트 | |

### 7.1 오픈소스 활용 맵 — 직접 만들지 않을 것

원칙: **채널·멀티에이전트 라우팅·OpenClaw 어댑터·컴포넌트 규약만 우리가 만들고**, 나머지는 검증된 오픈소스를 가져다 쓴다. 후보는 라이선스가 허용적(MIT/Apache/BSD)이고 TS 스택과 맞는 것을 우선했다.

#### (A) 베이스 앱을 포크할 것인가 → 아니오, 단 Open WebUI Channels는 벤치마크

| 후보 | 평가 | 결론 |
| --- | --- | --- |
| **Open WebUI "Channels"** | 사람+모델이 같은 채널에서 대화, `@모델` 멘션, 스레드/리액션, 스트리밍, 툴 호출·추론 블록 표시까지 이미 구현. **OpenClaw↔Open WebUI Channels 플러그인**(Skyzi000, MIT)도 존재 — OpenClaw가 봇 유저로 채널에 참여(REST+Socket.IO, 멘션 트리거, 스레드, 업로드, 타이핑 표시). | 스택이 Svelte+Python이라 우리 TS 스택과 불일치. v0.6.6부터 **브랜딩 유지 조항**(30일 내 사용자 50명 초과 시 브랜딩 제거 불가) → 팀 플랫폼 확장 시 걸림. 채널 프롬프트·에이전트 간 릴레이·버튼/모달 없음. **포크 대신 Phase 0에서 "이미 되는 것"의 기준선으로 써보고, 플러그인의 봇-인-채널 패턴(멘션·스레드·타이핑)을 우리 플러그인에 그대로 차용.** |
| Rocket.Chat / Mattermost / Zulip | 성숙한 팀 메신저지만 Meteor/Go/Python 스택, 에이전트 스트리밍·툴 로그 개념 없음, 규모가 커서 개조 비용 > 신규 구현 비용. | 베이스로 부적합. 후속 단계에 "브리지 대상"으로만 고려. |
| Revolt / Spacebar | Discord 클론(Rust/TS). UI 참고는 가능하나 에이전트 기능 전무. | UI/UX 참고용. |
| OpenClaw 커뮤니티 웹 UI (openclaw-web-ui, clawUI, openClaw-web-interface 등) | 단일 에이전트 채팅 클라이언트. Gateway 클라이언트 연결·페어링·히스토리 코드는 참고 가치 있음. | Gateway 연결 코드 참고. 채널 개념이 없어 베이스 부적합. |

#### (B) 레이어별 재사용 후보

| 레이어 | 1순위 | 대안 | 비고 |
| --- | --- | --- | --- |
| **스트리밍 마크다운 렌더** | **Streamdown**(Vercel) — react-markdown 드롭인, 미완성 마크다운 처리, Shiki 코드, KaTeX, Mermaid, `rehype-harden` 보안 | react-markdown + remark-gfm + shiki 직접 조합 | AI SDK 없이 단독 사용 가능. 스트리밍 버블·최종 메시지 모두 이걸로 |
| **AI 메시지 UI 조각** | **AI Elements**(Vercel, shadcn 레지스트리) — Message, Tool(툴 호출 카드), Reasoning, CodeBlock, PromptInput, Actions | assistant-ui(MIT, 헤드리스 프리미티브) | AI Elements는 복사-소유 방식이라 AI SDK 타입에 묶이지 않게 우리 `RunEvent`로 매핑해 사용. assistant-ui는 "단일 어시스턴트 스레드" 모델이라 멀티유저 채널과 충돌 소지 → 툴 호출 UI만 참고 |
| **기본 UI 킷** | **`@develma/ui` + Tailwind**, lucide 아이콘(2026-12-24 shadcn/ui 에서 옮김) | Mantine | 버튼/셀렉트/모달/시트 등 `components` v1 렌더러의 재료 |
| **메시지 목록 가상화** | **TanStack Virtual**(MIT) | react-virtuoso(기본 MIT; "Message List" 제품은 상용) | 역방향 스크롤·하단 고정 처리만 직접 |
| **메시지 작성기(@멘션)** | **Tiptap**(MIT 코어) + Mention 확장 + 마크다운 직렬화 | Lexical(Meta, MIT) | 사람/에이전트 멘션 자동완성, 슬래시 커맨드, 이미지 붙여넣기 |
| **JSON → 폼/모달 렌더** | 우리 `components` 스키마를 **Zod**로 정의하고 `@develma/ui` 부품으로 직접 렌더(규모가 작음) | react-jsonschema-form(Apache-2.0) | 모달 필드 ≤5 제약이라 자체 렌더러가 더 가벼움 |
| **이모지/리액션** | emoji-mart | — | 쓰지 않는다 — 리액션은 고정 8종이라 피커가 메뉴 하나다(리액션 스펙 결정 2) |
| **에이전트 이벤트 표준** | **AG-UI**(MIT) 이벤트 모델을 내부 `RunEvent` 형식으로 채택 — TEXT_MESSAGE_*, TOOL_CALL_START/ARGS/END, STATE_*, CUSTOM | 자체 정의 | OpenClaw `chat`/`agent`(`stream:"tool"`) 이벤트를 AG-UI로 정규화하면 후속 Claude/Codex/Hermes 어댑터가 같은 형식으로 합류. CopilotKit·Pydantic AI·Mastra 등 1st-party 커넥터 존재 |
| **선언적 UI 규약** | A2UI(Google, Apache-2.0) — OpenClaw도 `/__openclaw__/a2ui/` 호스팅 | — | v1은 Discord 미러링 규약으로 갔고, 고칠 수 있는 카드는 A2UI 1.0 으로 만들었다(1단계 — 표시와 버튼. 서버 0.11.0). 2단계의 입력 폼은 서버 0.14.0, 러너 0.27.0, 플러그인 0.8.0 이고 배포 전이다. 진짜 모델로 20번 봤다(`docs/superpowers/reports/2026-12-30-a2ui-forms-live-smoke-report.md`). `docs/superpowers/specs/2026-12-29-a2ui-design.md` |
| **실시간 전송** | **Socket.IO**(MIT) — 룸, 자동 재연결, ack, 바이너리 (확정) | `ws` + 자체 프로토콜 | Open WebUI·OpenClaw 플러그인 사례와 동일. 채널 = 룸 |
| **HTTP/검증** | Fastify + Zod(스키마 공유) | Hono | |
| **DB/ORM** | Drizzle + PostgreSQL | Prisma | |
| **인증** | **Better Auth**(MIT) — 이메일/패스키/OIDC·SSO, **조직·팀·멀티테넌트 플러그인**, Drizzle 어댑터 | Auth.js | MVP는 단일 사용자로 두되 팀 확장 시 재작업 없이 켤 수 있음. 팀(Phase 4 ②)은 organization 플러그인을 쓰지 않고 우리 `memberships` + Better Auth 내부 어댑터로 가입시킨다(10장 #23) |
| **PWA·푸시** | **vite-plugin-pwa + Workbox**(서비스워커·오프라인 캐시), **web-push**(Node, VAPID) | — | iOS는 홈 화면 설치 PWA에서만 푸시 가능(16.4+) → 설치 안내 UI 필요 |
| **파일 업로드** | Uppy(MIT) 또는 단순 multipart + sharp 썸네일 | tus 재개 가능 업로드 | MVP는 단순 multipart |
| **검색** | PostgreSQL `pg_trgm` | Meilisearch | 0.2.x 까지는 SQLite FTS5 `trigram` |
| **로깅/관측** | pino, OpenTelemetry | — | |
| **OpenClaw 연동** | `@openclaw/gateway-client`, `@openclaw/gateway-protocol`, `openclaw/plugin-sdk/*`; **Discord 플러그인 소스**(components 구현 참조), **openclaw-open-webui-channels**(봇-인-채널 패턴 참조) | — | 2026.12.1 핀 |
| **데스크톱/모바일(후속)** | Tauri(데스크톱), Capacitor(모바일) | Electron / React Native | 같은 웹 번들 재사용 |

#### (C) 직접 만드는 것 (차별점)

채널·멤버십·에이전트 도메인 모델, 멘션 라우터와 릴레이 루프 가드, OpenClaw 채널 플러그인(+ `components` 스키마 조각, 브리지 클라이언트), OpenClaw 어댑터(브리지 서버 + Gateway 클라이언트 이벤트 정규화), `components` v1 렌더러, 활동 패널(런 타임라인), 승인 카드.

---

## 8. 로드맵

Phase 0(검증 스파이크)·1(MVP 코어)·2(인터랙티브 UI·작업 기록)·3(안정화·개인용 릴리스)은 끝났다. 끝난 항목의 기록과 확인 방법은 `docs/superpowers/reports/2026-12-20-plan-history-report.md` 「로드맵 — 끝난 단계」에 있다. 항목이 끝나면 그 줄을 여기서 지우고, 남은 문제만 아래 「이월」에 적는다(기록은 스펙·계획과 커밋이 갖는다).

### Phase 4 — 확장 (후속, 순서는 재검토)

- 앱: Tauri 데스크톱(트레이·알림), Capacitor 모바일 또는 네이티브. 로드맵 `docs/superpowers/specs/2026-10-06-native-apps-roadmap.md` — 하위 프로젝트 넷 가운데 **서버: 네이티브 푸시와 기기 등록**은 아래대로 끝났고, 스파이크(`docs/adr/0008-desktop-native-bridge-spike.md`)와 데스크톱(아래 「다음 순서 — 실사용」 ③)은 구현까지 끝났고, 모바일은 아직 스펙 전이다.
- 에이전트 내부 위임 결과 요약 게시, 채널 템플릿.

### 다음 순서 — 실사용 (2026-10-19 결정)

Phase 4 의 남은 확장(Codex·Hermes 어댑터 등)보다 실제로 써 보는 것을 먼저 한다.

1. **서버에 배포하고 웹으로 쓸 수 있는지 확인한다.** 사용자의 서버는 Komodo Git Repo Stack 으로 올리고, 80·443 은 이미 다른 리버스 프록시(Caddy 컨테이너)가 잡고 있다. 그래서 배포 구성은 앱 컨테이너 하나(루트 `compose.yaml`)만 올리고, 프록시와 잇는 구성은 서버마다 덮어쓰기 파일(`compose.override.yaml`)로 맞춘다. 절차는 `docs/guides/docker-deploy.md` 체크리스트, 결과는 그 문서 「사람이 한 번 따라 한 결과」 표에 적는다.
2. **쓰면서 나온 수정·기능을 구현한다.** 원인이 분명한 결함은 바로 고치고, 설계가 필요한 기능은 브레인스토밍·스펙을 거친다. 미루는 것은 아래 「이월」에 적는다.
   - 대화 화면 다듬기(승인 카드를 그것을 낸 실행 안에 두고 화면 밖이면 작성기 위 알림 줄, 도구 줄을 읽는 말과 diff 로, 폰의 빈 작성기 한 줄, Mermaid 그림, 본문 폭 상한과 코드 복사 단추 고정, 글 복사, 참여자 목록의 프로필·DM) → **구현 완료**(2026-12-20 — 실기기 확인 전) — 스펙 `docs/superpowers/specs/2026-12-20-chat-view-polish-design.md`, 계획 `docs/superpowers/plans/2026-12-20-chat-view-polish.md`, 사용 `docs/guides/web-behavior.md`. 남은 것은 아래 「이월」 의 「대화 화면 다듬기」.
   - 보내기 전 첨부 사진 크게 보기 → **구현 완료**(2026-12-20 — 실기기 확인 전) — 사용 `docs/guides/web-behavior.md` 「파일 첨부」 절. 남은 것은 아래 「이월」 의 「대화 화면 다듬기」.
   - 세션 고정과 내가 만드는 그룹(세션 목록을 고정 → 내 그룹 → 나머지로, 메뉴와 끌어다 놓기로 옮기고, 사람·채널마다 서버에 저장해 기기끼리 맞춘다) → **구현 완료**(2026-12-20 — 실기기 확인 전) — 스펙 `docs/superpowers/specs/2026-12-20-session-groups-design.md`, 계획 `docs/superpowers/plans/2026-12-20-session-groups.md`, 사용 `docs/guides/web-behavior.md` 「세션 고정과 그룹」 절. 남은 것은 아래 「이월」 의 「세션 고정과 그룹」.
   - 아이콘 단추 툴팁(아이콘만 있는 단추에 마우스를 올리거나 키보드로 옮겨 가면 이름이 뜬다 — 터치 제외) → **구현 완료**(2026-12-20) — 스펙 `docs/superpowers/specs/2026-12-20-icon-tooltips-design.md`, 계획 `docs/superpowers/plans/2026-12-20-icon-tooltips.md`, 사용 `docs/guides/web-behavior.md` 「화면 구성」 절. 남은 것은 아래 「이월」 의 「아이콘 단추 툴팁」.
   - 첨부 파일 보기(PDF·텍스트를 내려받지 않고 창에서 읽는다 — 작성기 칩·메시지·카드·파일함) → **구현 완료**(2026-12-20 — 실기기·데스크톱 앱 확인 전) — 스펙 `docs/superpowers/specs/2026-12-20-file-viewer-design.md`, 계획 `docs/superpowers/plans/2026-12-20-file-viewer.md`, 사용 `docs/guides/web-behavior.md` 「파일 보기」 절. 남은 것은 아래 「이월」 의 「첨부 파일 보기」.
   - 서브에이전트 보기(러너 에이전트가 띄운 서브에이전트의 활동을 작성기 위 알약·오른쪽 패널·활동 탭에서 실시간으로 보고, 끝난 뒤에도 다시 본다) → **구현·브라우저 확인까지**(2026-12-22 — 러너 0.20.0 배포와 실제 CLI 실연 전) — 스펙 `docs/superpowers/specs/2026-12-21-subagent-view-design.md`, 계획 `docs/superpowers/plans/2026-12-21-subagent-view.md`, 사용 `docs/guides/web-behavior.md` 「서브에이전트 보기」 절. 남은 것은 아래 「이월」 의 「서브에이전트 보기」.
   - 문서(에이전트나 사람이 만든 HTML·마크다운을 카드·패널·전체 화면에서 읽고, 같은 주소에 버전을 쌓고, 사람이 켠 버전만 기간을 정해 링크로 공개한다) → **1단계와 3단계 배포**(서버 0.4.0), **2단계 구현**(2026-12-28 — 에이전트의 문서 도구, 새 버전 알림, 메시지로 만들기, 데스크톱의 「브라우저로 열기」, 공개 화면의 인쇄. 배포·모델 확인 전) — 스펙 `docs/superpowers/specs/2026-12-27-documents-design.md`, 사용 `docs/guides/web-behavior.md` 「문서」 절. 남은 것은 그 스펙 7장의 단계.
   - 현황판(채널마다 일의 목록을 두고, 항목을 에이전트에게 맡기고, 결과를 확인해 닫는다) → **1단계부터 3단계 완료, 4단계 구현**(2026-12-29 — 1단계 서버 0.6.0. 2단계 서버 0.7.0, 러너 0.21.0, 플러그인 0.4.0. 3단계 서버 0.8.0, 러너 0.22.0, 플러그인 0.5.0. 고침 서버 0.9.0, 러너 0.22.1, 플러그인 0.5.1. 4단계 서버 0.10.0, 러너 0.23.0 은 배포 전) — 스펙 `docs/superpowers/specs/2026-12-28-board-design.md`, 계획 `docs/superpowers/plans/2026-12-28-board-stage1.md`·`2026-12-28-board-stage2.md`·`2026-12-29-board-stage3.md`·`2026-12-29-board-stage4.md`, 사용 `docs/guides/web-behavior.md` 「현황」 절. 남은 것은 러너를 서비스로 실행할 때 `gh` 로그인이 보이는지 확인하는 것.
   - 작은 개선 셋(목록의 작업 중 표시, 러너와 플러그인의 일괄 업데이트, 데스크톱 앱의 주기 확인과 미리 받기) → **구현**(2026-12-29 — 서버 0.11.0, 데스크톱 시험 버전 0.3.0-preview.1 은 배포 전. 앱의 업데이트는 GitHub 의 macOS 에서 끝까지 봤다. 진짜 러너와 Gateway 두 대 이상의 일괄 업데이트와, 서명하고 공증한 앱의 업데이트가 남았다) — 스펙 `docs/superpowers/specs/2026-12-29-small-three-design.md`, 사용 `docs/guides/web-behavior.md` 「목록의 작업 중 표시」·「업데이트 한꺼번에」·「데스크톱 앱」 절.
   - 실행 프로그램(러너에서 Codex 를 쓰고, 한 세션에서 Claude Code 와 바꾼다) → **1단계와 2단계 구현**(2026-12-30 — 1단계 서버 0.11.0, 러너 0.24.0, 진짜 Codex 와 모델로 확인. 2단계 전환과 고르는 창은 서버 0.12.0, 러너 0.25.0 — 배포 전. 진짜 모델로 6번 보아 넘긴 대화 속의 부탁을 다시 하지 않았다. 바꾼 Codex 가 앞 프로그램이 한 일을 말하지 않는 것이 남았다, `docs/superpowers/reports/2026-12-30-program-switch-live-report.md`). **3단계(OpenCode)도 구현했다** — 배포 전이다. 진짜 모델로 9번 보아 모두 바라던 대로였다(`docs/superpowers/reports/2026-12-30-opencode-live-report.md`). 스펙 `docs/superpowers/specs/2026-12-29-agent-programs-design.md`, 사용 `docs/guides/web-behavior.md` 「러너 에이전트 칩」 절.
   - 화면의 구성(앱을 열면 홈, ⌘K 한 창에서 찾기, 사이드바에 서는 설정 메뉴, 좁은 창의 세션 목록과 대화 머리) → **구현**(2027-01-02, 서버 0.21.0 — 배포 전, 실기기 확인 전) — 사용 `docs/guides/web-behavior.md` 「홈」·「검색」·「설정」 절. 남은 것은 아래 「이월」 의 「홈과 찾기」.
3. **데스크톱·모바일 앱을 만들고 배포한다.** 로드맵 `docs/superpowers/specs/2026-10-06-native-apps-roadmap.md` 의 스파이크·데스크톱·모바일 하위 프로젝트다. 앱은 배포된 웹을 감싸므로 1·2 로 웹이 안정된 뒤에 시작한다. Xcode·실기기·스토어 계정처럼 사람이 가진 도구가 필요하다.
   - 데스크톱 앱(Tauri 2 — 사람이 입력한 서버의 웹을 열고, 트레이·네이티브 알림·배지·전역 단축키·로그인 때 자동 실행, 앱 안에서 이 컴퓨터를 러너(OS 서비스)로 연결, 앱 자체 업데이트) → **0.2.0 릴리스**(2026-12-26 `desktop-v0.2.0`. 시험 버전 `desktop-v0.2.0-preview.1` 을 주인이 macOS 에서 써 보고 냈다. 첫 릴리스는 2026-12-21 `desktop-v0.1.0`, 러너 0.19.0 도 그때 npm 에 나갔다) — 스파이크 `docs/adr/0008-desktop-native-bridge-spike.md`, 스펙 `docs/superpowers/specs/2026-12-17-desktop-app-design.md`, 계획 `docs/superpowers/plans/2026-12-17-desktop-app.md`, 구성 `docs/guides/project-structure.md` 「`apps/desktop`」 절, 릴리스 `docs/guides/desktop-release.md`, 사용 `docs/guides/web-behavior.md` 「데스크톱 앱」 절, 스모크 `docs/guides/live-smoke.md` 「데스크톱 앱 스모크」 절. 남은 것은 아래 「이월」 의 「데스크톱 앱」.

### 이월 — 남은 문제(이월 정리 뒤 시점, 2026-11-01)

고치지 않고 알고 넘긴 것을 한곳에 모았다. 「출처」의 약호(c2-t1 등)는 그 묶음 작업의 태스크·리뷰 번호다. 지난 정리 기록은 `docs/superpowers/reports/2026-12-20-plan-history-report.md` 「이월 정리 기록」에 있다.

**components 계약·서버(Phase 2 ②)**

- **서버 wire 핸들러의 ack 모양이 타입으로 안 걸린다** — `realtime/socket.ts` 의 `reply(ack: unknown, …)` 라 wire 계약(`Ack<{ interactionId: Id }>`)을 서버 쪽에서 타입으로 확인하지 않는다. 핸들러 안에서 모양을 바꾸면 tsc 는 조용하고 테스트만 잡는다. 출처: c2-t1 재리뷰. 미룬 까닭: Phase 1 부터의 기존 성질이고, 지금은 테스트가 그물이다.

**웹 렌더(Phase 2 의존성 — 의존성을 더해야 한다)** — 「한국어 강조·구두점 경계」는 Phase 2 ① 태스크 1 에서 `@streamdown/cjk` 1.0.3 으로 해결했다.

- 마크다운 이미지(`![](https://…)`)는 지금도 **불러오지 않고 새 탭 링크로** 보인다(추적 픽셀 차단). 첨부 이미지는 Phase 2 ③ 이 본문 아래 격자로 그린다(위 「이미지 첨부」).

**서버**

- usage 의 출력 토큰·비용은 OpenClaw claude-cli 파서가 `result` 값을 전사에 싣지 않아 틀린다(입력·캐시 토큰은 맞다). 운영 화면은 「측정 불가」, 후속(캐시 토큰 계약·upstream 요청)은 `docs/adr/0005-usage-values.md` 「후속」 절. 활동 패널의 비용·토큰 표시도 같은 까닭으로 쓸 수 없다. 금액 상한은 이것이 풀린 뒤에 정한다(아래 「운영 보강(Phase 3 ③)」의 열린 문제).
- 정본이 먼저 오고 Gateway 이벤트가 없는 퇴화 경로에서 늦은 답이 다음 런에 붙을 수 있다 — `docs/superpowers/reports/2026-09-15-server-core-live-smoke-report.md` 「5.4 틀린 것·고칠 것」 4번(남음).
- 재접속 구독 ack 의 `pendingApprovals` 는 **채널 단위**라, 다른 채널의 미해결 승인은 새로고침하면 돌아오지 않는다(요구·확정 실시간 팬아웃만 워크스페이스 룸이다 — 스펙 4.6). 출처: Phase 2 ① p2-t12s 리뷰. 미룬 까닭: 복구 경로를 워크스페이스 단위로 넓히면 ack 페이로드 상한·정렬을 다시 정해야 해서 범위가 커진다. 결정(2026-11-01): 그대로 — 새로고침 외 경로가 있고, 넓히면 ack 상한을 다시 정해야 한다.
- **`providerApprovalId` 만 어댑터의 상한 처리 밖이라 그 필드는 fail-open 이 아니다** — shared `Approval` 은 `.max(200)` 을 걸지만(`packages/shared/src/domain/index.ts` 의 `Approval`) 어댑터 `MAX` 에 이 필드가 없고 정규화가 Gateway id 를 그대로 싣는다(`packages/openclaw-adapter/src/gateway/approvals.ts` 의 `normalize`, 프레임 스키마 `GlobalFrame`·`Snapshot` 의 `id` 도 `min(1)` 뿐이라 상한이 없다). 200자를 넘는 id 가 오면 잘리거나 버려지는 대신 `rowToApproval` → `parseStored` 가 `INTERNAL` 로 터진다(`apps/server/src/modules/approvals/store.ts`·`apps/server/src/http/validate.ts`). 출처: Phase 2 ① p2-t11 재리뷰. 미룬 까닭: 실물 id 는 `plugin:<uuid>` 라 지금 닿지 않는 자리이고, 고치려면 이 필드도 상한 처리에 넣을지(버릴 수 없는 키라 자를 수도 버릴 수도 없다 — 승인을 떨구는 수밖에) 를 먼저 정해야 해서 fail-open 판정 자체를 다시 연다. 결정(2026-11-01): 그대로 — 실물 id 는 `plugin:<uuid>` 라 200자를 넘지 않는다.
- **`redactUrl` 의 토큰 꼴에 낱말 경계가 없어 우연한 낱말도 가린다** — `dit_`·`drt_`(그리고 앞서 있던 `whk_`·`dpt_`) 꼴이 낱말 안에서도 맞아 `edit_history`→`edit_hist…`, `credit_card`→`credit_card…` 처럼 로그가 과하게 잘린다(`apps/server/src/logger.ts`). 지금 라우트에는 해당하는 경로가 없다. 퍼센트 인코딩한 `/join/dit%5F…` 는 가리지 않는다(정상 링크에는 생기지 않는다). 출처: 2026-11-10 배포 전 수정 리뷰(`3bbd5de3`).
- **운영 의존성 취약 권고가 전이 경로로 남았다(critical 1·high 10, 2026-11-10 `pnpm audit --prod`)** — `proxy-addr`(critical)·`body-parser` 는 `@modelcontextprotocol/sdk`>`express` 경유(서버와 `@anthropic-ai/claude-agent-sdk`), `undici`·`vite`·`source-map-js` 는 `better-auth` 의 peer `vitest` 경유, `seroval` 은 웹 `@tanstack/react-router` 경유다. 직접 의존성(better-auth 1.7.7·MCP SDK 1.32.0·zod 4.6.6)은 `3bbd5de3` 에서 올렸다. 상위 판 올림이나 `overrides` 로 닫는다.
- **러너의 설치본 claude(결정 #27) 뒤 남은 것** — ① 판본은 재접속 hello 때만 갱신된다(사람이 claude 를 업데이트해도 러너를 다시 띄우기 전엔 옛 판이 보인다) ② connect 처리기가 `detect` 의 `--version`(최대 5초)을 기다려 세대 확인 없는 hello 경쟁 창이 넓어졌다 ③ 막는 도구 이름·MCP 시한·stderr 꼬리 해석이 내장 2.1.283 기준이라 설치본 판이 크게 바뀌면 다시 본다 ④ 런 시점에 설정 `executable` 경로를 다시 검사하지 않는다 ⑤ 실제 5초를 기다리는 시험이 하나 있다. 출처: 2026-11-10 runner-installed-cli 리뷰.
- **러너의 SDK 를 0.3.283 에서 0.3.358 로 올렸다(2026-12-31, 내장 Claude Code 2.1.283 → 2.1.358)** — 진짜 CLI 와 가짜 모델로 옛것과 새것을 견줬다(`packages/claude-runner/test/claude-real.run.test.ts` — 내장으로 늘 돌고 `DODOK_CLAUDE_BIN` 으로 설치본을 더한다). 우리가 고정한 것: 봇의 MCP 설정은 2.1.326 이상에만 stdin 으로 준다(`mcpServersDelivery`), 설정은 명령줄로(`settingsDelivery`), 자동 검사가 답하지 못한 도구가 있어도 답을 오류로 바꾸지 않는다. `fork` 서브에이전트는 Claude Code 의 기본값을 따른다(2.1.302 부터 켜져 있다). 좋아진 것: 내장 CLI 에서 백그라운드 작업 뒤의 이어지는 답이 사라지던 것(끝 알림의 순서가 2.1.292 에서 바뀌었다). 달라진 채로 둔 것: 백그라운드 명령은 30분에 멈춘다(모델이 최대 2시간까지 늘린다), 1M 모델의 자동 압축이 40만 토큰쯤에서 돈다, 5.6 모델의 기본 추론 강도는 medium 이다. SDK 는 다음 판에서 `settingsDelivery` 의 기본값과 MCP SDK v2 를 예고했다.
- **러너 첫 실행 마법사(`dodok-runner`·`setup`·`token`) 뒤 남은 것** — ① `setup` 이 기존 `tokenFile` 을 존중하는 줄은 시험이 잡지 못한다(시험의 기존 값이 기본 자리와 같다 — 동작은 pty 로 확인) ② 루트 경로만 바꾸는 길이 없어 빼고 다시 더하면 새 id 다 ③ 새로 더한 루트 경로는 `~` 로 줄이지 않고 절대 경로로 저장한다. 출처: 2026-11-11 runner-setup-wizard 재리뷰.
- **여러 에이전트 답 묶음 뒤 남은 것** — ① 내가 쓴 루트의 묶음 안에 안 읽은 답이 있으면 「새 메시지」 구분선이 묶음 뒤 첫 남의 글 앞으로 밀리거나 없다(설계 「묶음 안 메시지는 루트 자리」를 글자대로 따른 결과 — 답을 놓치기 쉬워 루트 앞에 세울지 사람이 정한다) ② 결과로 가기는 묶음 행의 시작으로 스크롤해, 줄이 많고 펼친 줄이 아래면 강조된 글이 뷰포트 밖일 수 있다(jsdom 에서 재지 않음) ③ `computeBundles` 가 갱신마다 새 `Bundle` 을 만들어 묶음 행 memo 가 늘 다시 그린다(성능) ④ 서버 `withRootRuns` 는 루트마다 32 상한을 JS 에서 세고 SQL 은 상한 없이 모두 읽는다(런이 수백 쌓이면 윈도 함수로) ⑤ 오프라인 사본 복원 직후~다시 받기 전에는 `rootRuns` 의 낡은 진행 상태로 줄이 「응답 중」일 수 있다 ⑥ 「답 도착」 칩·결과로 가기는 브라우저로 보지 않았다(jsdom 시험만). 출처: 2026-11-24 reply-bundle 리뷰·재리뷰.
- **답 묶음 「여럿을 부른 글」 기준(2026-11-26) 뒤 남은 것** — ① 줄 안 글이 1명을 부른 뒤 둘째 런이 붙으면 줄 안에 보이던 답이 새 하위 묶음의 접힌 줄로 들어가 높이가 줄고 스크롤이 튈 수 있다(멘션 런은 거의 동시에 생겨 창이 짧다 — 최상위는 옛 설계부터 같다) ② `bundles.ts` 앵커 사슬의 깊이 상한(32) 근처에서 하위 묶음 parent 판정과 따라온 런 배치가 한 칸 어긋나 묶음 행이 그려지지 않을 수 있다(기본 `maxRelayTurns` 4 라 닿지 않는다) ③ 백그라운드 추가 응답 런이 원 런의 trigger 를 이어받아 그 글의 `rootRuns` 에 실려, 같은 에이전트의 메시지 없는 둘째 줄이 선다(이번 변경 전부터). 출처: 리뷰 보고(multi-call-bundle, 사소 2·3·4)
- **스레드 안 다중 호출 메인 표시(2026-11-26) 뒤 남은 것** — ① 메인 묶음 줄의 내용은 그 스레드의 첫 페이지(`THREAD_PAGE` 50)뿐이라, 답글이 50개 넘는 스레드의 옛 루트 줄은 메시지가 비거나 일부만 보인다(줄은 런으로 서고 답은 스레드에 그대로) ② 서버가 스레드 글의 `alsoInChannel` 을 나중에 켤 때 `channel.activity` 를 다시 내지 않아 사이드바 굵게가 실시간으로 안 켜진다(다음 현황에서 맞춰진다) ③ 메인 묶음 줄 안 스레드 답에는 「답 도착」 칩이 뜨지 않는다(줄 상태 점·스트리밍 버블로는 보인다). 출처: 리뷰 보고(thread-multi-call, 사소 2·3)
- **`dodok-runner service`(2026-11-27) 뒤 남은 것** — ① 서비스 실행 줄에 `process.execArgv`(node 플래그)를 싣지 않는다(npm 설치본은 플래그가 없어 영향 없음) ② systemd `status` 가 `systemctl show` 실패(사용자 버스 없음 등)를 보지 않아 「멈춤(알 수 없음)」으로 0 을 낸다 ③ install 은 셸에 `CLAUDE_CONFIG_DIR` 이 있고 설정에 `configDir` 이 없을 때 경고하지 않는다 — 서비스가 다른 Claude 로그인으로 돌 수 있음을 문서로만 안다 ④ Linux systemd·실제 npm 판의 서비스 모드 원격 업데이트는 단위 시험으로만 쟀다(macOS launchd 는 이 Mac 에서 install~uninstall 을 실측). 출처: 리뷰 보고(runner-service, 사소)
- **반응·스레드 소식 커서가 같은 밀리초에 달린 것을 놓친다** — `reactions_seen_at`·`thread_replies_seen_at` 모두 `created_at > 커서` 로 고르고 커서를 고른 것의 최댓값으로 올리므로, 조회 뒤 그 최댓값과 같은 ms 에 달린 반응·답글은 다음 런에도 실리지 않는다. 고치려면 (시각, id) 커서로 바꿔야 해 두 커서를 함께 다룬다. 출처: 2026-11-24 thread-updates 리뷰 사소 (a).
- **러너 「작업 디렉터리 밖 접근 허용」 뒤 남은 것(2026-11-27)** — ① 켜면 CLI 에 파일 시스템 루트(`--add-dir /`)를 더한다 — 밖 경로의 묻기·막기가 「안」과 같아질 뿐 민감 파일(`.git`·셸 설정 등) 묻기는 CLI 몫이라 판본마다 다를 수 있다(번들 CLI 2.1.283 실측만 — 런 0회 하네스) ② `mcp__dodok__post` 의 `files` 는 켜도 작업 디렉터리 안만 받는다(밖 파일은 에이전트가 안으로 복사해 보낸다) — 일부러 남김 ③ (닫힘 — 2026-12-19 사용자 결정) 켠 에이전트는 답·승인 카드·활동 탭의 밖 경로를 가리지 않는다. 가리면 안내한 명령을 쓸 수 없고 어느 파일을 승인하는지 알 수 없어서다. 대신 호스트 경로가 그 대화를 보는 사람 모두에게 보인다 ④ 러너가 끊긴 동안은 서버가 상한 대조를 건너뛴다(권한 상한과 같은 규칙 — 런에서 러너·어댑터가 거절) ⑤ 제어 도구로는 바꿀 수 없다(러너 구성은 REST·웹만 — 러너 일반화 스펙 6장) ⑥ `dev:fake` 의 `/__devfake/runner` 훅은 이 상한을 바꾸지 못한다(dev-fake 는 열림, 제한 러너는 막힘으로 고정) ⑦ Windows 러너는 전제 밖이다 — 더하는 루트는 작업 디렉터리의 드라이브 루트(`parse(workdir).root`, 예: `C:\`) 하나라 다른 드라이브(`D:\` 등)는 켜도 계속 「밖」이다(러너의 macOS·Linux 전제 — 파일 보내기와 같다) ⑧ 권한 모드가 「계획(plan)」·「묻지 않고 거절(dontAsk)」이어도 켜면 밖 **읽기**는 묻지 않고 열린다(모드가 막는 것은 쓰기·셸이다 — `docker-deploy.md` 「러너 설치」 4번) ⑨ 이 값은 프로필 스펙 결정 3(권한 모드·도구는 admin·연결 주인만)의 예외로 member 도 받는다 — Agent `runner.outsideWorkdir`(켰을 때만 `true`), 에이전트 상세에 값만 보인다. 그 에이전트가 파일 시스템 전체에 닿는다는 사실은 부르는 사람도 알아야 해서다.
- **러너가 끊겨 있으면 세션 설정 저장 때 권한 상한 대조를 건너뛴다** — 주인·admin 이 상한 위 값을 저장할 수 있고, 다음 실행에서 러너가 `RUNNER_CEILING` 으로 거절한다(의도 — 코드 주석에 근거). 출처: 2026-11-11 session-settings 리뷰 건 2.
- **런 상한을 기본 없음으로 바꾼 뒤(10장 #30) 남은 것** — ① 상한 없는 에이전트의 런은 신호가 끊기면 사람 「중지」까지 열려 있다: Gateway 재접속 뒤 툴이 열려 있거나 승인이 걸린 런(어댑터 `RECONNECT_RUN_GRACE_MS` 가 시계를 걸지 않는 쪽), 승인 행 없이 `awaiting_approval` 에 든 런(`armApprovalWatchdog` 가 런 시계로 물러나는 쪽), 제공자 대기열의 `queued`(앞 런이 끝나기를 기다린다)는 모두 상한을 두지 않는다 — 같은 세션의 다음 런도 그동안 기다린다. **Gateway WS 가 끊긴 채 다시 붙지 않는 동안의 열린 런**도 같다 — 어댑터 `gateway-connection.ts` 의 `onState` 는 down 이면 재접속 유예 시계만 지우고 열린 런을 닫지 않는다(닫는 길은 재접속 뒤 `reconcileOpenRuns` 의 `RECONNECT_RUN_GRACE_MS` 120초와 연결 끄기·삭제의 `closeOpenRuns` 뿐). 전에는 `runMs` 600초가 닫았다. 응답 정본은 플러그인 경로라 WS 단절만으로 닫으면 플러그인으로 정상 끝날 런을 죽일 수 있어 코드로 닫지 않았다. 지금의 탈출구는 사람 「중지」(어댑터 abort 가 실패해도 `abort_requested` 로 닫힌다). 나중 해법 후보: Gateway down 이 오래 이어지고 **그 Gateway 의 플러그인(/bridge)도 끊겼을 때** 열린 런을 `emitConnectionClosed` 로 닫는다(리뷰 2026-11-27) ② 바꾼 상한은 새로 거는 시계부터다(지금 도는 런의 시계는 그대로) ③ OpenClaw Gateway 의 `agents.defaults.timeoutSeconds`(기본 48시간)로 Gateway 가 끊은 런이 dodok 에 어떻게 닫히는지 실연으로 재지 않았다. 미룬 까닭: 「몇 시간 연속 작업」을 막지 않는 것이 먼저고(사용자 요청 2026-11-27), 끊긴 런은 「중지」로 닫힌다.
- **세션 초대 뒤 남은 것** — ① 자동화가 올린 글은 초대한 에이전트를 멘션해도 부르지 못한다(새지 않는 쪽) ② 내보낸 뒤 그 Gateway 에 채널 프롬프트가 남는다(채널 멤버 빼기와 같은 수준 — 함께 다룬다) ③ 원시 멘션 토큰 경로의 서비스 시험이 비어 있다 ④ 일반 채널에서는 제어 도구 읽기(`read_messages`·`list_conversations`·`search_messages`)가 시킨 사람 권한이라 초대한 에이전트도 그 사람이 볼 수 있는 다른 세션을 읽는다(의도 — 헤더·agent-guide 문구를 「불리지 않는다」로 맞췄다. DM·그룹 DM 은 그 세션 하나 — 스펙 I21) ⑤ DM·그룹 DM 초대 에이전트의 `get_run`·`search_messages` 는 자기 세션의 것도 막힌다(채널 단위 조회라 그 DM 을 통째로 뺀다 — 새지 않는 쪽) ⑥ 옛 플러그인·옛 러너는 초대가 있는 DM 세션에도 DM 줄을 「… 님과 1:1」, 초대받은 쪽의 세션 초대 줄을 「이 채널의 다른 세션」으로 그린다(shared 문구 — 참여자·릴레이 규칙 줄과 `dm.direct` 빼기는 서버 값이라 맞다). 옛 플러그인은 원래 DM 에이전트와 같은 Gateway 의 초대 에이전트 런에도 설정의 DM 지시(`GroupSystemPrompt`)를 쓴다. 플러그인 재설치·러너 새 판으로 풀린다 ⑦ 초대 에이전트가 받는 두 문구가 원래 에이전트 기준이다 — 다른 DM 에 닿았을 때의 `OUT_OF_SCOPE` 문구(「지금 런의 DM 하나만」), DM 세션에 초대된 러너 에이전트가 받는 DM 틀(「direct message with @owner」, 규칙은 빈 채) — 해는 없고 고칠 길은 `unreadableError` 가 초대 에이전트면 초대 문구를 쓰고, 러너 틀은 자기 자신이 `invited` 면 첫 문단을 바꾸는 것. 출처: 2026-11-13 session-invite 리뷰, 2026-11-28 dm-invite 리뷰 F6·재리뷰 R2.
- **`scripts/orca-worker.sh` 목록 읽기가 이 머신 모든 프로젝트의 Run 을 읽는다** — Run 레코드에 저장소 표시가 없어(키: id·objective·coordinator_handle…) 거를 길이 없다. 2026-11-13 에 8개씩 겹쳐 읽게 고쳐 attach·stop·reap 이 60초대에서 10~17초가 됐지만 호출 수(Run 수만큼)는 그대로다 — Run 이 더 쌓이면 다시 느려진다. Orca 가 Run 에 저장소를 싣거나 Run 을 지우는 명령을 주면 그때 거른다. 주 프로세스에만 TERM/KILL 이 가면 겹쳐 읽던 일꾼이 끝까지 읽는다(이월 가능). 워커가 브랜치를 `jang2162/` 접두 없이 `<슬러그>` 로 만드는 것도 그날 처음 봤다.

**웹**

- **12px 미만 글자가 두 화면에 남았다(2026-11-19 UI 점검 U9)** — 「자동화」 화면(`apps/web/src/features/automations/AutomationsPage.tsx` 의 배지 둘)과 작성기 멘션 후보(`apps/web/src/features/composer/MentionList.tsx` 의 「AI」 배지)가 아직 `text-[10px]` 다. 출처: `docs/superpowers/specs/2026-11-19-ui-polish-design.md` 3장 U9. 미룬 까닭: 그 점검이 본 화면(메시지·머리·사이드바) 밖이다 — 고칠 때는 메시지 머리의 「AI」 배지(U2 — 12px·로봇 아이콘·에이전트 색 18% 배경)와 같은 꼴로 맞춘다.
- **이미 끊긴 세션에서 로그아웃하면 여전히 이동 전에 비워 셸이 다시 받는다** — 로그아웃 POST 가 401 이면 `MutationCache.onError` 가 먼저 `onUnauthorized` 를 불러 `/login` 이동만 걸고(`leaveToLoginThenReset`), 이어 `useLogout` 의 `onSettled` 가 `pathname === "/login"` 을 보고 곧바로 `resetClientState` 를 부른다(`apps/web/src/features/auth/mutations.ts`). 셸이 아직 마운트된 채 비워지므로 이 길에서만 다시 받기 401 이 남고, 그 자리 주석(「onUnauthorized 가 먼저 비우고 로그인으로 보냈다」)도 이제 틀리다. 같은 사람의 상태를 일찍 비우는 쪽이라 보안 경계는 아니다(코드 읽기 — 시험으로 재현하지 않았다). 로그아웃 단추 길(401 5건 → 로그인 화면의 me 1건)과 세션이 밖에서 끝나는 길(13건)은 이월 정리(2026-11-01)가 이동 커밋(`onBeforeRouteMount`) 안에서 비우게 바꿔 닫았다. 고칠 길: 그 갈래에서 `resetClientState` 를 빼고(진행 중인 `leaveToLoginThenReset` 이 비운다) 주석을 고친 뒤, `mutations.test.tsx` 「세션이 이미 끊겨 로그아웃이 401 이어도…」에 「401 뒤 나가는 요청은 로그인 화면의 me 확인뿐」 단언을 더한다.
- **로그아웃 도우미 `leaveToLoginThenReset` 이 `features/auth/mutations.ts` 에 있다** — 세션 만료 길(`apps/web/src/app/createApp.ts` 의 `onUnauthorized`)도 같은 도우미를 쓰려고 `createApp.ts` 가 `@/features/auth/mutations` 를 들인다(순환은 없다 — `mutations.ts` 는 `api/*`·`app/session`·`pwa/push` 만 들인다). 자리는 `app/session.ts` 가 더 자연스럽지만 그 배치의 목록 밖이라 옮기지 않았다. 동작 결함은 아니다.
- **`lastSeq` 재구독 뒤 갱신은 보는 세션의 최신 한 쪽만이다** — 재구독(채널에 돌아옴·재접속·빈틈을 본 이벤트의 `catchUp`)이 이어 받기로 끝나면 관찰자가 있는 세션마다 첫 페이지(`TIMELINE_FIRST_PAGE`)를 REST 로 다시 받아 이미 가진 메시지(카드 결과 줄·`consumed`·반응·본문)를 갈아 끼운다(`apps/web/src/realtime/subscriptions.ts` 의 `refreshWatched`, 이월 정리 2026-11-01 — 「옛 카드의 결과 줄을 갱신하지 않는다」를 닫았다). 남은 한계: ① 위로 올려 불러온 옛 쪽은 갱신되지 않는다 ② 열린 스레드 패널(`qk.thread`)의 메시지는 그대로다 ③ 관찰자가 없는(받아 두고 지금 안 보는) 세션은 부르지 않는다 — 다시 열면 캐시 그대로다 ④ REST 를 받은 뒤 넣기까지 마이크로태스크 사이에 다른 갈아 끼우기(결과로 가기)가 끼면 덮을 수 있다(`jump.ts` 의 `replace` 와 같은 창) ⑤ 실패는 조용하다(토스트 없음) ⑥ 커서가 있는 채널에 다시 들어올 때마다 보는 세션의 첫 페이지 본문 전체를 한 번 더 받는다(보는 세션은 보통 1개 — 설계대로).
- **초점·타이머 낮은 것(Phase 2 ② 태스크 8 곁가지)** — 모두 낮음. 출처: c2-t8 리뷰 「이월」 ①·④·⑤(같은 절의 ②·③ 은 c2-t8 수정 라운드 1·2 가 테스트와 `resetNowTick` 으로 닫았다. 「켜짐 전이 첫 프레임이 옛 시각이다」와 「닫기」의 수정자 클릭은 이월 정리(2026-10-31)가 닫았다). 미룬 까닭: 태스크 8 수정 브리프가 범위 밖으로 뒀고, 값을 잃지 않는다.
  - **넓은 화면 패널을 브라우저 뒤로 가기로 내리면 초점이 `body` 로 떨어진다** — 초점 옮기기는 「닫기」 링크에만 걸려 있다(`app/layout/PanelTabs.tsx`). 같은 줄에 있던 수정자 클릭(Cmd/Ctrl/Shift/Alt 클릭에도 초점을 헤더로 옮김)은 이월 정리(2026-10-31)가 닫았다.
- **끝난 런 타임라인 무효화는 활동 패널이 떠 있을 때만 돈다** — `ActivityPanel` 이 새로 빠진(`vanished`) 런의 `qk.runEvents` 를 무효화하는데 `vanished` 가 컴포넌트 ref 라, 패널을 닫은 채 끊겼다 붙으면 그 캐시는 낡은 채다. 다음 마운트가 REST 목록을 새로 받으므로 원래 증상(패널을 연 채 끊김)은 닫혔다. `seenVanished` 는 가지치기가 없지만 마운트 수명이다.
- **날짜 칸 키 롤오버 시험은 전이 흉내다** — `modal.test.tsx` 의 `dateSegment` 는 keydown 기본 동작을 흉내 낼 뿐 실브라우저의 세그먼트 입력이 아니다. 부분 입력끼리 바뀌는 것(`2026`→`2027`)은 새 판정(keydown·keyup 사이에 값이 달라졌나)이 못 본다 — 문구가 여전히 참이라 손해는 없다.
- **사이드바 섹션 뒤 남은 것** — ① `@dnd-kit` 이 진입 청크에 정적으로 들어간다(약 29KB gz — 지연 로딩 후보) ② `PUT /api/v1/me/sidebar` 응답이 걷힌 id 로 그 채널 id 의 존재 여부를 드러낸다(이름은 안 실린다 — 스펙이 정한 동작) ③ 계약 상한보다 Fastify 본문 상한(1 MiB)이 먼저 413 으로 막는다 ④ 섹션을 접으면 지금 연 채널도 숨는다(슬랙은 연 것은 보인다). 실기기 iOS·Android 길게 눌러 끌기는 사람이 볼 것. 출처: 2026-11-11 sidebar-sections 리뷰.

**문서**

- **PWA 스펙의 R4 가 없는 절을 가리킨다(스펙은 이력이라 그대로 둔다)** — `docs/superpowers/specs/2026-09-23-pwa-push-design.md` 11장 R4 줄의 「`docs/guides/browser-verification.md`「PWA·서비스 워커를 볼 때」」는 그 문서에 없는 절이다. 지금 절차는 `docs/guides/live-smoke.md` 「푸시 확인 절차 (`dev:fake`, 모델 런 0회)」다. 이월 정리(2026-10-31)가 스펙 본문의 인용을 고쳤다가 되돌렸다 — 스펙 본문은 고치지 않는다(`docs/guides/worktree-workflow.md` 「스펙은 이력 문서다」). 출처: d1-t5 가 인용을 대조하다 찾음.

**러너 백그라운드 작업** — 스펙 `docs/superpowers/specs/2026-11-24-runner-background-tasks-design.md`.

- **러너** —
  - 런 도중 서버의 지원 표시(hello 결과 `features`)가 바뀌면, 그 전에 CLI 로 간 「항상 허용」 세션 규칙이 붙든 프로세스에 남을 수 있다(러너 리뷰).
  - release·pump 끝의 대기 풀기 두 줄은 시험이 없다(러너 리뷰).
  - 이미 끊긴 signal 로 연 추가 응답 턴은 interrupt 하지 않는다(러너 리뷰).
  - 러너 종료(`settleRuns`)가 추가 응답 턴을 기다리지 않는다(러너 리뷰).
  - 붙든 프로세스의 dodok MCP·제어 도구 목록은 첫 런의 값으로 고정된다 — `runnerControl` 차이는 D6 표시(「일부 설정은 이전 값으로 실행」)에 안 잡힌다(러너 리뷰).
  - `notices`·`taskSends` 맵이 러너 수명 동안 세션 수만큼 쌓인다(러너 리뷰).
  - ~~러너를 `kill -9` 하면 붙든 CLI 와 백그라운드 셸이 고아로 남는다(실물 검증 B)~~ → **해결**(2026-11-25): 러너가 CLI 를 직접 띄워 설정 디렉터리의 `state/cli-processes.json` 에 적고, 다음 시작 때 죽은 러너가 남긴 CLI(시작 시각·명령이 같은 것만)에 SIGTERM → 2초 뒤 남은 CLI·자손 SIGKILL. SIGHUP 도 정상 종료 길. 남은 틈은 CLI 가 먼저 죽고 셸만 남은 경우·감싸개 실행 파일의 첫 1초(`docs/guides/live-smoke.md` 11절). 리뷰 `review-orphans-report.md`·`rereview-orphans-report.md`.
  - 실패 카드 글이 길면 덧붙인 stderr 꼬리가 카드 길이 상한에서 잘린다 · 정리의 pid 재확인(N3)·자기 pid 가드(N4) 시험은 가짜 OS 로만 잰다(재검토 nit).
  - ~~「종료」로 끈 작업의 알림(`status: stopped`)이 그 세션의 다음 런 입력에 실려 모델이 그 알림에도 답할 수 있다(실물 검증 A)~~ → **해결**(2026-11-25): 알림이 섞이는 것은 CLI 동작이라 그대로 두고, 러너가 사람이 「종료」로 끈 작업을 세션별로 기억해 그 세션의 다음 프롬프트 런에 「그 꺼짐 알림에는 따로 답하지 않는다」 줄을 한 번 붙인다(명령 런은 미룬다).
- **서버** —
  - ~~한도 거절이면 같은 스레드에 시스템 글이 둘 남는다(서버 리뷰)~~ → **해결**(2026-11-25): 추가 응답 길은 런 관문을 `announce: false` 로 불러 「이어서 답하지 못했습니다」 글 하나만 남긴다(운영 사건은 그대로, 「하루 한 번」 알림 기록은 쓰지 않는다).
  - 에이전트를 다른 러너로 옮긴 뒤에도 옛 러너가 그 세션의 작업을 올릴 수 있다 — 소유 대조가 「그 연결이 그 세션의 런을 맡은 적 있음」까지 받는다(서버 리뷰).
  - 끊긴 러너의 첫 `tasks.update` 가 소유 대조에 걸리면 그 자리에서 resync 가 시작되지 않는다(실해 없음 — 30초 뒤 판정은 그대로)(서버 리뷰).
- **웹** —
  - ~~활동 탭 「전체」 수에 「이전 런의 백그라운드 작업」 묶음의 런이 들지 않는다(웹 리뷰)~~ → **해결**(2026-11-25): 「전체」 수도 「진행 중」과 같은 집합 계산으로 묶음 런을 더한다.
  - 묶음 안 다른 런의 같은 이름 「종료」 단추의 접근 이름이 겹친다(번호는 한 런 안에서만 붙는다)(웹 리뷰).
  - REST 재조회로 원래 런이 목록에 들어와 묶음에서 카드로 옮겨 가는 경로는 시험이 없다(실시간으로 들어오는 경로만 있다)(웹 리뷰).
  - D6 표시는 이벤트를 받아 둔 런에만 보인다 — 접힌 옛 런은 이벤트를 부르지 않는 원칙 때문이다(웹 리뷰).
  - 채널에 다시 들어올 때 구독 ack 가 오기 전 잠깐 옛 작업 값이 보인다(웹 리뷰).
- **범위 밖으로 남긴 것** — OpenClaw 에이전트의 백그라운드 작업 · 작업 출력 실시간 보기 · 러너 재시작을 넘어 작업 살리기.

**플러그인·OpenClaw 버전(2026-09-23, components 실연 결함 1 뒤)** — 결함 1(모델 런의 `message` 툴 「bridge is not running」)은 2026.9.5 의 번들 이중 평가가 원인이었고 전역 레지스트리로 고쳤고 **실물에서 확인했다**(c2-t16, 모델 런 0회 — `docs/guides/live-smoke.md` 「가짜 claude CLI — 결함 1·2 재현·합격 확인(정본)」·`docs/superpowers/reports/2026-09-23-plugin-registry-fix-live-smoke-report.md`, `docs/adr/0004-plugin-global-registry.md`). 출처는 c2-t14 원인 가르기(모델 런 0회)·c2-t15 구현, 실물 확인 절차는 `docs/guides/live-smoke.md` 「런 0회 하네스 — 모델 없이 모델 런의 툴 경로를 두드리기」 절.

- **결함 2(`ask_user`)의 뒷 두 층이 남았다.** 첫 층(`sendText` 도 두 번째 인스턴스에서 돌아 「bridge is not running」)은 ADR 0004 로 같이 닫혔다(실물 확인됨 — c2-t16 에서 `ask_user` 가 다음 층까지 갔다). ①(`sendText` 가 에이전트를 `unknown` 으로 적어 서버가 거절하던 것)은 2026-12-31 에 닫혔다 — 코어가 주는 세션 키의 에이전트로 보내고, 세션 키가 없으면(cron 의 명령 작업과 실패 알림) 까닭을 적어 거절한다. 남은 것: ② 전달돼도 **텍스트뿐이라 선택지 컨트롤이 없다**. 9.5 CHANGELOG 의 「Structured channel questions」(채널이 에이전트 질문의 선택지를 네이티브로 받는 새 계약)과 **겹치는지부터 본다** — `ask_user` 를 dodok 카드로 그릴지는 그 계약과 우리 `components` 를 맞대고 정한다(모델이 components 보다 `ask_user` 를 먼저 고른다는 관찰 — `docs/superpowers/reports/2026-09-23-components-v1-live-smoke-report.md` 「10.4 틀린 것·고칠 것」 3 — 과 같은 판단이다). 미룬 까닭: 에이전트를 가리는 규칙과 새 upstream 계약 조사가 필요한 설계 일이다. 결정(2026-11-01): 원격 Gateway 판을 본 뒤 한 스펙으로 묶는다 — 원격 플러그인 재배포가 따라오고, 원격 판을 모르면 다시 열 수 있다.
- **길 C — 인스턴스 무관 전송.** `handleAction`·`sendText` 가 브리지 소켓 대신 서버 HTTP(브리지 오리진 + 토큰)로 아웃바운드를 보내고, 상관(`runId`·`replyTo`)은 **서버가** 세션 키의 활성 런으로 정한다. 플러그인의 `correlations`(지우는 자리가 없어 세션 키 수만큼 남는다 — 채널 × 에이전트라 지금은 문제없다)와 「운영자가 보낸 카드가 끝난 런에 붙는다」(`docs/superpowers/reports/2026-09-23-components-v1-live-smoke-report.md` 「10.4 틀린 것·고칠 것」 5)가 함께 사라진다. 미룬 까닭: 새 엔드포인트·인증·dedupe·스펙 변경에 브리지 단일 연결 원칙에 두 번째 통로를 둘지 결정이 필요하다(ADR 0004 3절). **올릴 신호**: OpenClaw 가 플러그인을 별도 realm·워커·프로세스로 격리한다는 신호(9.5 CHANGELOG 「worker-backed keyed and conditional state operations」가 방향) — 그러면 전역 레지스트리가 깨진다. 버전을 올릴 때 `docs/guides/live-smoke.md` 「가짜 claude CLI — 결함 1·2 재현·합격 확인(정본)」 하네스를 한 번 돌리면 먼저 안다. 결정(2026-11-01): 원격 Gateway 판을 본 뒤 한 스펙으로 묶는다 — 원격 플러그인 재배포가 따라오고, 원격 판을 모르면 다시 열 수 있다.
- **9.5 라이브 재로드를 쓰기 전에 볼 것** — 전역 레지스트리의 삭제 가드는 **Map 만** 지킨다(c2-t15 리뷰 L2·L3). ① `finally` 의 `setStatus({running:false, connected:false})` 는 `releaseBridge` 결과와 무관하게 돈다. 핫 리로드에서 B 가 `onReady` 로 connected 를 보고한 뒤 A 의 finally 가 오면, 같은 계정을 down 으로 덮을 수 있다. 계정 상태가 인스턴스별인지 계정별인지는 확인하지 않았다(9.5 SDK). 지금은 라이브 재로드를 쓰지 않는다(`packages/openclaw-plugin/src/channel.ts`). ② 두 세대 브리지가 겹치면 서버가 옛 연결을 `replaced` 로 끊는다. 옛 클라이언트는 `disconnect` 핸들러에서 `scheduleReconnect` 를 걸고, `system.notice replaced` 를 받아도 재연결을 멈추지 않는다. 그래서 옛 세대가 abort 될 때까지 **두 연결이 서로 교체하는 핑퐁**이 가능하다. 이번 변경 전에도 같았다(`packages/openclaw-plugin/src/bridge-client.ts` 의 `scheduleReconnect`·`packages/openclaw-adapter/src/bridge/server.ts`). 고칠 자리: `releaseBridge` 가 false 면 status 를 건드리지 않는 방안, `replaced` 공지를 받으면 재연결하지 않도록 할지 — 9.5 재로드를 쓸 때 정한다.
- **dev Gateway 가 스스로 업데이트해 정확 핀이 조용히 깨진다.** OpenClaw.app 이 2026-09-20 에 9.4 → 9.5 로 올랐고(앱 번들 `bin/openclaw` 심링크 수정 시각), 저장소 핀(`openclaw`·`@openclaw/gateway-*` `2026.9.4`)과 실연 Gateway 가 달라진 채 결함 1 을 만났다. 실연 전 `oc --version` 적기(`docs/guides/live-smoke.md` 「전제」 절)는 알아챌 뿐 막지 못한다. **사람이 할 일**: 앱의 자동 업데이트를 끌 수 있는지 확인한다. 그다음 핀 정책(9.5 로 올릴지 — 저장소 devDependency·`pluginApi`·`docs/guides/live-smoke.md` 「전제」 절)을 원격 버전과 함께 정한다(ADR 0004 3절 길 B). 앱 2026.9.6(2026-09-24 자동 업데이트)부터 번들에 CLI 가 없어, 실연 CLI 는 스크래치 npm 설치로 버전을 고정한다(`docs/guides/live-smoke.md` 「전제」 절) — 앱 업데이트가 더는 실연 Gateway 버전을 바꾸지 않는다. 다만 dev 설정을 9.6 CLI 로 한 번 쓰면 9.5 로 되돌리지 못할 수 있다(9.4↔9.5 가 그랬다, 9.6 은 재지 않음 — s2-t7 걱정 1). 원격이 9.6 으로 오르면 dev 도 한 방향으로 따라 올린다.
- **원격(배포) Gateway 버전을 아직 모른다.** 원격이 9.5 이상이면 ADR 0004 이전 번들은 배포에서도 에이전트가 카드를 못 보낸다. 서버가 이제 접속 로그에 싣는다 — `"gateway connected"` 의 `gatewayVersion`(hello-ok `server.version`)·`gatewayBuildId`(`server.buildId`, 같은 버전 문자열의 두 빌드를 가른다 — 없으면 `null`)와 `"bridge plugin hello"` 의 `gatewayVersion`(플러그인의 `runtime.version`). **원격에 한 번 붙으면 알 수 있다**(사람 몫, `docs/guides/live-smoke.md` 「원격 Gateway 에서 같은 절차를 돌릴 때 다른 점」 절) — 붙으면 운영 화면·연결 페이지가 저장소 핀과 다른 버전을 「저장소가 검증한 버전(<핀>)과 다릅니다」로 알리고 사건 `gateway_version_untested` 를 남긴다. ⚠ 같은 줄의 `pluginBuiltWithSdk`(옛 `sdkVersion`)는 빌드 때 박힌 상수라 Gateway 버전이 아니다.
- **2026.11.10 으로 올렸다(2026-11-27) — 모델 런 경로는 그 판에서 아직 안 쟀다.** 세 패키지를 `2026.11.10`(npm latest)으로 정확 핀하고 `OPENCLAW_PINNED_VERSION`·가짜 Gateway·가짜 플러그인의 기본 판을 핀에 묶었다. 잰 것(모델 런 0회): 두 판의 `protocol.schema.json`·클라이언트 타입 견주기(프로토콜 v4 그대로, 우리가 쓰는 메서드·이벤트는 선택 필드·열거 값 추가뿐 — 3.1절), 플러그인이 쓰는 SDK 하위 경로·심볼이 모두 있고 쓰는 것에 `@deprecated` 없음(2027-01 첫 stable 에서 빠지는 동기 SQLite API 는 쓰지 않는다), 스크래치 CLI 2026.11.10(`6ea542f`)으로 설치 스크립트가 부르는 명령·플래그(`gateway status --json --no-probe` 의 `service.loaded`, `gateway stop --force`, `plugins install --force --accept-capabilities` 비대화형, `plugins inspect --json` 의 `status`·`channelIds`·`rootDir`, `config patch --stdin`), 플러그인 설치·로드·번들 sha, 실물 Gateway WS 핸드셰이크(`operator.admin`)·브리지 hello(`gatewayVersion 2026.11.10`)·`agents.list`·버전 사건 없음. **안 잰 것**: 모델 런을 거치는 길 — `message` 툴 최종 답 억제(`docs/guides/agent-guide.md` — 판마다 다르다), 첨부 `media` fact, components 카드, 승인 카드, 스레드 delivery-mirror, ADR 0004 번들 이중 평가. 다음 실연 전에 `docs/guides/live-smoke.md` 「가짜 claude CLI — 결함 1·2 재현·합격 확인(정본)」 하네스를 11.10 에서 한 번 돈다. **사람 몫: 원격 Gateway 를 2026.11.10 으로 올린다**(결정 #8 의 「Gateway 와 같은 PR」을 이 PR 혼자는 못 지킨다) — 그 전까지 Gateway 상세·운영 상태 카드의 「저장소가 검증한 버전(2026.11.10)과 다릅니다」, 운영 사건 「검증 안 된 Gateway 버전」, 플러그인 「다른 빌드입니다」(번들에 박힌 SDK 판 상수가 바뀌어 sha256 이 달라진다)는 예상된 것이다(순서·화면은 `docs/guides/docker-deploy.md` 「업데이트」 의 OpenClaw 핀 문단). lockfile 은 OpenClaw 밖 해석도 바꿨다 — 러너 `@anthropic-ai/claude-agent-sdk`(0.3.283 정확 핀 그대로)의 피어 `@anthropic-ai/sdk` 0.120.0→0.137.0·`@modelcontextprotocol/sdk` 1.32.0→1.32.2, 서버 drizzle 의 피어 `pg` 8.23.0→8.23.1, vite 의 피어 `yaml` 2.9.0→2.9.1, 피어 `@opentelemetry/api` 1.10.0 추가. 모두 openclaw 2026.11.10 이 정확 핀한 의존성(`@anthropic-ai/sdk` 0.137.0·`@modelcontextprotocol/sdk` 1.32.2·`pg` 8.23.1·`yaml` 2.9.1, `@openclaw/ai` 의 `@opentelemetry/api`)을 pnpm 이 워크스페이스의 피어 해석에 함께 쓴 결과라, main 의 lockfile 에서 출발해 `pnpm install --lockfile-only` 로 다시 만들어도 같은 결과다(9.4 때도 러너의 `@anthropic-ai/sdk` 피어는 openclaw 의 0.120.0 을 따랐다). 러너는 두 SDK 를 직접 import 하지 않고, npm 으로 깐 러너는 사용자 머신에서 피어를 따로 푼다. 묶으려면 러너 devDependency 나 `overrides` 가 필요해 하지 않았다. 남은 것: 11.10 CLI 가 `PATH` 의 더 새 Node(이 머신은 Homebrew 26)로 다시 떠 실연이 저장소 Node 24 핀과 다른 런타임으로 돈다(`docs/guides/live-smoke.md` 「전제」) — 재현성이 필요하면 다음 실연 때 `oc()` 의 `PATH` 에서 Homebrew 를 빼는 법을 정한다.
  - **옛 Gateway 와 섞일 때.** 서버 ↔ 9.x Gateway 는 프로토콜이 같아(v4) 그대로 붙고, 운영 사건 `gateway_version_untested`(info)와 「저장소가 검증한 버전과 다릅니다」가 뜬다. 플러그인 `openclaw.compat.pluginApi` 하한은 **`>=2026.9.4` 그대로 뒀다** — `openclaw`·`openclaw/*` 가 번들 바깥(external)이라 11.10 으로 빌드한 번들은 hello 의 `pluginBuiltWithSdk` 문자열 말고는 9.4 로 빌드한 것과 같고(플러그인 소스는 이번에 바뀌지 않았다), 하한을 올리면 아직 9.x 인 원격 호스트에서 설치 한 줄이 설치 단계(`pluginApi` 는 설치 때 검사된다)에서 막힌다. 9.4 Gateway 위에서 다시 재지는 않았다. 원격을 11.10 으로 올린 뒤 플러그인이 11.10 에만 있는 API 를 쓰게 되면 그때 하한을 올린다.
  - **11.10 이 플러그인 설치 때 남기는 경고.** 「Plugin runtime compatibility」 — `runtime-code-generation`(번들된 zod 의 `Function` JIT)과 `host-patch`(`globalThis` 쓰기 — zod 전역 설정과 ADR 0004 전역 레지스트리). 「Compiled hosts may interpret or disallow」 라 지금은 경고뿐이다. 호스트가 이것을 막기 시작하면 ADR 0004 「길 C」 의 올릴 신호로 본다(zod 는 `z.config({ jitless: true })` 로 JIT 를 끌 수 있다 — 재지 않았다). Gateway 기동 때 「OpenClaw can't verify where this plugin came from … plugins.allow」 경고도 뜨지만 로드는 된다.
  - **핀을 올릴 때 「이어 감」 판정의 전제를 다시 본다.** 플러그인 `packages/openclaw-plugin/src/session-continuity.ts` 는 OpenClaw 세션 항목의 `lifecycleRevision` 을 없음까지 값으로 비교한다 — 전제는 「리셋하는 길은 모두 새 값을 뽑는다」(11.10 근거 `dist/get-reply-C7sh3gUj.mjs:113` `he?crypto.randomUUID()`·`dist/session-reset-service-DdP9xLmH.mjs:23`, 보통 인바운드로 생긴 dodok 세션에는 값이 없다). 새 판에서 리셋이 값을 그대로 두거나 지우면 리셋 뒤 턴이 앞 대화를 잃는다 — 새 판의 같은 자리를 읽고 `docs/superpowers/reports/2026-11-27-context-dedup-report.md` 8 의 control UI 리셋 실연을 한 번 돌린다.
- **2026.12.1 로 올렸다(2026-12-03) — 모델 런 경로는 그 판에서 아직 안 쟀다.** 세 패키지를 `2026.12.1`(2026-12-02 배포 npm latest)로 정확 핀했다 — 플러그인 0.1.1(`minHostVersion` `>=2026.9.4`)을 새 SDK 로 빌드해 올리려는 것이고 플러그인 판·`pluginApi`·`minHostVersion` 하한은 그대로다. 가짜 Gateway·가짜 플러그인은 11.10 때 `OPENCLAW_PINNED_VERSION` 에 묶어 둬 따로 고칠 것이 없었다. 시험의 `2026.11.10`(`gateways.test.ts`·`setup.status.test.ts`·`setup.plugin-install-script.test.ts` 의 `STUB_OC_VERSION` 기본값·플러그인 `channel.test.ts`·`check-pack.test.ts`·shared `plugin-npm.test.ts`)은 핀이 아니라 「하한보다 높은 Gateway 판」 예시라 그대로 뒀다. 잰 것(모델 런 0회): 두 판의 `protocol.schema.json`·클라이언트 타입 견주기(프로토콜 v4 그대로, 메서드는 더해지기만 — 3.1절), 플러그인이 import 하는 SDK 하위 경로 8개·심볼 18개가 모두 있고 `@deprecated` 없음, `min-host-version`·`package-compat` 검사는 11.10 과 바이트까지 같은 파일(`dist/package-compat-rJypqhZh.mjs`), 「이어 감」 전제(위 11.10 항목의 셋째 하위 줄) — 12.1 의 `dist/get-reply-Bj2LUwvr.mjs:117` 이 여전히 `lifecycleRevision:he?crypto.randomUUID():…`(`he=!J` — 이어 갈 항목이 없을 때 새 값)이고 `dist/session-reset-service-CIbpWUjp.mjs:25` 의 리셋 항목도 `lifecycleRevision:randomUUID()`, 스크래치 CLI 2026.12.1(`6a27c35`, `OPENCLAW_HOME`·포트 19031)으로 설치 스크립트가 부르는 명령·플래그(`gateway status --json --no-probe` 의 `service.loaded`(서비스 없음 → `false`), `gateway stop --help` 의 `--force`, `plugins install --force --accept-capabilities` 비대화형, `plugins inspect --json` 의 `status: loaded`·`channelIds: [dodok]`·`rootDir`, `config patch --stdin` — 떠 있지 않을 때와 떠 있는 Gateway 에 RPC 로 둘 다), `pack:plugin` tgz 설치·로드·번들 sha256 같음, **`npm:` 꼴 설치** — 스크래치 가짜 레지스트리(`npm_config_registry`)에 0.1.1 과 맨 판 `minHostVersion: "2026.9.4"` 로 고친 0.1.0 꼴을 올려 `plugins install npm:@dodok/openclaw-plugin@<판>` — 0.1.0 꼴은 `must use a semver floor` 로 거부(0.1.0 거부 재현), 0.1.1 은 설치·`status: loaded`, 실물 Gateway WS 핸드셰이크(`operator.admin` 까지)·`gatewayVersion 2026.12.1`·`gatewayBuildId 2026.12.1-release-6a27c358fd6c-…`, 브리지 hello(`gatewayVersion 2026.12.1`·`pluginBuiltWithSdk 2026.12.1`·`pluginVersion 0.1.1`), `agents.list`(`GET /agents/discover` → `main`), 운영 상태 `drift: false`·운영 사건 0건. Gateway 가 띄운 가짜 claude 호출은 `auth status --json` 8번·모델 찾기(`--print … --tools`) 3번뿐이었다(모델 턴 아님). 설치 때 「Plugin runtime compatibility」 경고 5줄(`runtime-code-generation` 3·`host-patch` 2)은 11.10 과 같은 경고뿐이다(위 11.10 항목의 둘째 하위 줄). **안 잰 것**: 모델 런을 거치는 길(11.10 항목과 같은 목록 — `message` 툴 최종 답 억제, 첨부 `media` fact, components 카드, 승인 카드, 스레드 delivery-mirror, ADR 0004 번들 이중 평가)과 `docs/superpowers/reports/2026-11-27-context-dedup-report.md` 8 의 control UI 리셋 실연(이번에는 12.1 dist 의 같은 자리를 읽기만 했다) — 다음 실연 전에 `docs/guides/live-smoke.md` 「가짜 claude CLI — 결함 1·2 재현·합격 확인(정본)」 하네스와 그 리셋 실연을 12.1 에서 한 번 돈다. **사람 몫: 원격 Gateway 를 2026.12.1 로 올린다**(지금 원격은 2026.11.11 — 바로 아래 「원격 업데이트가 「업데이트 중…」에서 멈췄다」) — 그 전까지 「저장소가 검증한 버전(2026.12.1)과 다릅니다」·운영 사건 「검증 안 된 Gateway 버전」·플러그인 「다른 빌드입니다」는 예상된 것이다(`docs/guides/docker-deploy.md` 「업데이트」 의 OpenClaw 핀 문단). 플러그인 0.1.1 npm 게시도 사람 몫이다. lockfile 이 OpenClaw 밖 해석도 바꿨다 — 서버·어댑터 fastify 의 `fast-uri` 4.1.4→4.2.3(`@fastify/ajv-compiler`·`fast-json-stringify`), 서버 better-auth 의 `@opentelemetry/semantic-conventions` 1.43.0→1.44.0. 둘 다 openclaw 가 정확 핀한 판(11.10·12.1 모두 `fast-uri` 4.2.3·semconv 1.44.0)이라 pnpm 이 이번 재해석에서 한 판으로 모은 결과이고, 옛 판(`fast-uri` 4.1.4·semconv 1.43.0)은 lockfile 에서 빠졌다. 나머지(`undici` 8.12.3→8.12.4 — openclaw 몫만, jsdom 의 8.12.3 은 그대로·`@babel/parser` 8.0.10→8.1.3·`token-types` 6.1.2→6.2.0·`tar` 등 빠짐)는 openclaw 의존 트리 안이다. 남은 것: 12.1 CLI 도 `PATH` 의 더 새 Node(Homebrew 26.14.0)로 다시 뜬다(`openclaw: Retrying with …`) — 11.10 항목의 「남은 것」 그대로.
- **2027년 1월 첫 정식판 준비(2026-12-31)** — 그 판에서 없어진다고 적힌 것 가운데 플러그인·어댑터가 쓰던 것은 `onAgentRunStart` 하나였다. 새 이름 `onPreparedAgentRunStart` 를 함께 넘긴다(`packages/openclaw-plugin/src/inbound.ts` `runStartCallbacks`). 하한(2026.9.4)이 새 이름이 있는 판으로 오르면 옛 이름과 `test/deprecated-sdk.test.ts` 의 예외를 함께 뺀다. 1월판은 아직 나오지 않아 2026.12.24 에서 옛 이름을 없앤 사본으로만 봤다 — 나오면 진짜로 다시 본다. 같이 본 것: 2026.9.4 에서는 `getSessionEntryAsync` 가 없어 「이어 감」 판정이 늘 「전부 싣기」이고, 어댑터의 `chat.abort` 로 실행이 멈추지 않는다(고치기 전 플러그인도 같다).
- **OpenClaw 의 Code Mode 에서 우리 도구의 결과가 `{"ok":true}` 로만 보이던 것(2026-12-31)** — Code Mode 는 도구의 `content` 가 아니라 `details` 를 모델의 프로그램에 준다. 기본값 `auto` 는 claude-opus-5-5 같은 모델에서 켜진다. 결과를 `details` 에도 실었다(`packages/openclaw-plugin/src/tool-result.ts` — 칸 이름은 글과 같게 두고 `ok` 만 더한다). 저장되는 자리는 그대로(OpenClaw 의 대화 기록과 실행 기록)이고 그 안의 사본만 는다. `outputSchema` 는 선언하지 않았다 — 서버의 결과가 스키마와 어긋나면 이미 실행한 뒤에 실패로 바뀐다. 하려면 도구마다 결과의 계약을 shared 에 먼저 둔다.
- **원격 업데이트가 「업데이트 중…」에서 멈추던 것 — 원인을 찾아 고쳤다(2026-12-29)** — OpenClaw 는 자기 LaunchAgent 안에서 온 `gateway stop` 을 거부하는데 플러그인이 스크립트를 분리된 자식으로 띄워 늘 거기에 걸렸고, Gateway 가 내려가지 않으니 실패가 서버에 가지 않았다. macOS 면 임시 launchd 작업으로 띄우고, 실패는 지금의 연결로 알린다. 0.5.0 까지의 플러그인은 macOS 에서 스스로 올릴 수 없어 화면이 터미널 명령을 보인다. 진짜 서비스 위의 확인은 `.github/workflows/plugin-update-check.yml`(launchd·systemd)
- **플러그인 npm 첫 판과 실물 한 바퀴(2026-12-01)** — 0.1.0 은 올렸고(2026-12-01, 로컬 — 레지스트리 메타 `dodok.bridgeProtocol: 1`·`minHostVersion: 2026.9.4` 확인) trusted publisher 도 등록했다. 남은 사람 몫: 실물 Gateway 에서 설치 한 줄(npm 갈래)·옛 플러그인(0.0.0)의 서버 tgz 업데이트 → npm 업데이트 한 바퀴를 본다. 남은 작은 것: `/llms.txt` 는 부팅 때 렌더해 npm 판 값을 싣지 않고, 서버에 플러그인 파일이 없으면 Gateway 절이 멈춘다(npm 판만 있는 개발 서버에서만).
- ~~**플러그인 판 번호가 늘 `0.0.0` 이다**~~ → **닫음(2026-12-01)** — ② npm 배포로 했다(아래 8장 완료 줄 「플러그인 npm 배포」). ClawHub 게시·Gateway RPC 원격 설치는 그대로 다음 단계. 옛 기록: 「설정 → 에이전트와 연결」의 「플러그인 <판>」은 `packages/openclaw-plugin/package.json` 의 `version` 인데 한 번도 올리지 않아 늘 `0.0.0` 이다(빌드가 같은지는 sha256 으로 견주므로 판정은 맞다). 고칠 길 둘: ① 판 대신 빌드 해시 앞자리를 보인다(작다) ② 러너처럼 `@dodok/openclaw-plugin` 을 npm 으로 낸다 — 판 번호·`plugin-v*` 태그 CI·「판 · 최신」 표시·업데이트를 npm 에서, 서버가 품은 tgz 는 「서버와 같은 빌드」 대안으로. ② 는 서버와 커밋이 갈라지므로 프로토콜 호환 판정과 「이 판이 받는 Gateway 판」 표기가 필요하고, 호스트 셸 없는 원격 설치는 npm 이 아니라 ClawHub 게시라야 된다(Gateway RPC `plugins.install` 은 clawhub·official 만 — ADR 0002 9절). 사람이 방향을 정한다.
- **dodok 사람은 OpenClaw owner 가 아니다 — 주인 DM 에서도(2026-11-28 조사).** 사용자 리포트: DM 에서 owner 가 Gateway 재시작을 시켰는데 「gateway needs the owner's authority, and this turn was not started by the owner」. 핀 SDK 의 `senderIsOwner` 는 Gateway 설정 `commands.ownerAllowFrom`·Control UI 의 `operator.admin`·연결된 운영자 프로필로만 정해지고 채널 플러그인이 owner 를 표시할 공개 자리가 없다. 실물(런 0회)에서 채널·주인 DM 모두 거부, `commands.ownerAllowFrom: ["dodok:user:owner"]` 를 넣으면 DM·채널 모두 owner. 길: ⓐ 플러그인이 주인 DM 을 owner 로(공개 SDK 로 불가) ⓑ 운영자에게 그 설정을 문서로 안내 ⓒ 그대로. 추천 ⓑ(기본 ⓒ) — 안내할 것(DM 만이 아니라 그 사람의 채널 턴도 owner, owner 전용 툴에 `terminal`·`computer`, 목록이 계정을 가르지 않아 한 Gateway 에 dodok 서버 둘이면 쓰지 않음, dodok 의 Gateway 주인 변경을 따라가지 않음, owner 전용 텍스트 명령(`/config` 류 — dodok 명령 갈래는 `allowTextCommands: true`)도 열림, 그 사람의 채널 턴 「최근 대화」에 웹훅 자동화 글·첨부·링크 펼치기 같은 바깥 입력도 실림 — 리뷰 R4)— 사용자가 ⓑ 를 골라(2026-11-28) `docs/guides/docker-deploy.md` 「OpenClaw owner 권한 — dodok 사람에게 줄 때」 절에 적었다. 코드는 바꾸지 않았다(기본은 owner 아님). 출처: `docs/superpowers/reports/2026-11-28-openclaw-owner-authority-report.md`.
- **OpenClaw 대화 라벨의 시험·주석이 좁다(2026-11-28 dm-meta 리뷰 R1~R3)** — ① 서러게이트 쌍 자르기 시험이 짝수 맞춤이라 `Array.from` → `split("")` 변이를 못 잡는다(고칠 길: 홀수 맞춤 — 제목 `"a" + "😀".repeat(200)` — 으로 시험) ② 핸들 접기·공백뿐인 채널 이름 갈래에 시험이 없다(스키마·서버 검증이 막아 실해 없음) ③ `packages/openclaw-plugin/src/inbound.ts` `conversationLabel` 주석과 이 문서 완료 줄의 「라벨은 모델 입력 두 칸과 세션 origin 라벨에만」은 좁다 — 핀 SDK 는 세션 항목 `subject`/`groupChannel`·도구 정책 인자에도 쓴다(모두 표시·정책 인자, 키는 안 만든다). 동작 위험이 없어 미뤘다.

**첨부·이미지(Phase 2 ③, 2026-09-23)** — 스펙 `docs/superpowers/specs/2026-09-23-attachments-design.md` 10장(열린 문제)·11장(구현과 맞춘 것).

- **사람이 채팅에 쓴 호스트 경로가 모델 문맥에 들어갈 수 있다** — Gateway 는 프롬프트 속 절대 이미지 경로를 찾아, 허용 루트 안이면 모델에 자동으로 붙인다(스파이크 1-16). 우리 쪽 텍스트(본문·문맥 줄·자리표시)에는 경로를 쓰지 않지만, 사람이 `/Users/…/x.png` 를 타이핑하면 그 호스트 이미지가 들어갈 수 있다. 출처: 스펙 10장, 스파이크 보고서 걱정 1. 미룬 까닭: 막으려면 서버가 사람 글을 고쳐 보내는 규칙(어떤 꼴을 어떻게 바꿀지)을 새로 정해야 한다. 원격 호스트에서는 Gateway 의 미디어 허용 루트가 먼저 좁힌다(스파이크 1-16 — `tools.fs.workspaceOnly` 가 이 경로에도 걸리는지는 재지 않았다, `docs/guides/live-smoke.md` 「원격 Gateway 에서 같은 절차를 돌릴 때 다른 점」 절). 결정(2026-11-01): 그대로 — 서로 아는 2~10명 규모에서 배포 전에 막을 사고가 아니고, 서버 가림 한 겹은 스펙이 필요한 크기다. 배포 뒤 실사용에서 다시 본다.
- **5 MiB 가까운 이미지가 Anthropic 이미지 상한에 걸리는지 모른다** — 스파이크가 5.32 MiB PNG 가 claude CLI 까지 그대로 가는 것은 봤지만 모델 런으로 재지는 않았다. 우리 상한 5 MB(5,242,880 바이트)가 방어선이다. 단, 에이전트가 올린 이미지가 릴레이로 다음 에이전트에게 갈 때는 인바운드 상한이 20 MiB 라(스펙 11장), 5~6 MiB 이미지가 그대로 간다(6 MiB 넘는 것은 Gateway 가 재압축, 스파이크 1-12). 출처: 스펙 10장, 스파이크 걱정 4. 미룬 까닭: 모델 런이 필요하다 — 실연(a3-t11)의 모델 런은 작은 이미지(`word.png` 10,619B)만 썼다(8.68 MB 는 가짜 CLI 런의 릴레이 — `docs/superpowers/reports/2026-09-23-attachments-live-smoke-report.md` 「13.2 합격 기준」 6). 큰 이미지 한 장의 모델 런이 따로 필요하다.
- **9.4 런타임에서 인바운드 `media` fact·`@경로` 가 같은지 모른다** — 실물로 잰 것은 2026.9.5(스파이크·실연 a3-t11)뿐이다. 구현은 9.4 SDK 타입과 로더 코드를 읽어 맞췄지만(a3-t5), 실물 Gateway 에서는 돌지 않았다. 출처: 스펙 10장, 스파이크 걱정 5. 미룬 까닭: 원격 Gateway 버전을 아직 모른다(아래 「플러그인·OpenClaw 버전」). 버전을 본 뒤 `docs/guides/live-smoke.md` 「첨부 재기 (Phase 2 ③)」 로 한 번 돈다.
- **Gateway 호스트에 이미지 사본이 셋 남는다** — 플러그인이 저장한 원본(`media/inbound/`, 기본값으로 영구), claude CLI 복사본(`<ws>/.openclaw-cli-images/`, 7일 스윕), 스테이징(`<ws>/media/inbound/openclaw-staged-*`, 정리 코드를 못 찾음). 출처: 스펙 결정 6·10장, 스파이크 걱정 3. 미룬 까닭: 설계가 운영 설정(`attachments.ttlHours`)에 맡겼다 — 너무 빨리 지우면 이력 재생에서 이미지가 빠진다. 설치 안내는 `docs/guides/live-smoke.md` 「원격 Gateway 에서 같은 절차를 돌릴 때 다른 점」 절.
- **실연(a3-t11, `docs/superpowers/reports/2026-09-23-attachments-live-smoke-report.md`)이 잰 것 — 판정 둘과 `channel.ts` 배선.** 배선(단위 테스트가 못 잡는 변이 세 자리)과 Ruling 2 의 전제는 실물로 확인했다. **남은 것은 느린 링크다** — Ruling 1 의 ack 상한도, Ruling 2 의 연장 상한(정본이 final 뒤 31·45ms 에 와 연장이 쓰인 적 없음)도 루프백에서는 두드려지지 않았다. 출처: 원장 Ruling 1·2, a3-t4 보고서 걱정 1~3, a3-t5 재리뷰 3·변이 표 끝, a3-t11 보고서 「Ruling 1·2 의 전제」·합격 기준 6·7. 미룬 까닭: 느린 링크는 루프백 실연에서 재지 못했다(a3-t11) — 원격 Gateway 에서 잰다.
  - Ruling 1(인바운드 ack = 10초 + 이미지당 30초) — **루프백 정상 경로만 확인**(ack 3장 117ms·8.7 MB 175ms·새 세션 873ms, 재전송·deliveryId 중복 0). 틀리면: 한 장 받기가 30초를 넘는 느린 링크에서 ack 전에 재전송돼 같은 런이 **두 번 돌 수 있다**(플러그인에 `deliveryId` dedupe 가 없고, Gateway 가 같은 runId 를 거르는지는 재지 않았다). 상한은 이미지 수만 보고 크기는 안 본다.
  - Ruling 2(`MEDIA:` 줄당 finalizing +30초, 최대 120초)가 틀리면: 120초 넘는 업로드는 **같은 답이 두 번** 저장된다(두 번째에만 첨부). 정본이 아예 안 오는 런도 `MEDIA:` 줄이 있으면 최대 120초 「마무리 중」으로 보인다. — **전제는 맞았다**: 실제 `gateway_final` 스냅샷에 `MEDIA:` 줄이 남는다(하네스·모델 런 ② 프레임 덤프). 이번 실연에서 정본은 final 뒤 31·45ms 에 와 연장이 실제로 쓰인 적은 없다.
  - 플러그인 `channel.ts` 가 순수 함수(`shouldDeliverFinal`·`inboundSaveArgs`·`loaderOptions`)를 **우회하는** 변이 3건은 테스트가 못 잡는다(스펙 8.2 방침 — SDK 를 import 하는 파일이다). 실연 합격 기준 6 이 셋 다 실물로 확인했다(미디어 전용 응답이 보내짐 · 8.68 MB PNG 인바운드 — `maxBytes` 전달 · 워크스페이스 상대 경로 `media` 업로드 — `mediaAccess`). 앞으로는 `docs/guides/live-smoke.md` 「첨부 재기 (Phase 2 ③)」 하네스를 다시 돌려야 잡힌다(자동 테스트로는 여전히 안 잡힌다).
- **`artifact://` 이름 해석에 본질적으로 모호한 셋이 남았다** — 웹 `resolveRef`(대안 B, Ruling 5)는 ① `a%20b c.pdf`(`%20` 문자열과 공백이 함께 든 이름 — 플러그인이 `a%20b%20c.pdf` 로 보낸다)를 못 찾고(「첨부를 찾을 수 없습니다」) ② 첨부 `[a%20b.pdf, a b.pdf]` 에서 뒤를 뜻한 `a%20b.pdf` 를 앞 첨부로 푼다 ③ `[50% a b.pdf, 50% a%20b.pdf]` 에서 뒤를 뜻한 것을 앞 첨부로 푼다(전에는 missing). 테스트가 지금 결과를 단언한다. 출처: a3-c1 리뷰 2절 표, a3-c2 보고서(표·걱정). 미룬 까닭: 인코딩된 문자열만으로는 원래 이름을 가를 수 없다. ①은 그런 이름 하나만 있어도 나고, ②·③ 은 한 메시지에 이름이 이렇게 겹쳐야 난다.
- **`artifact://` 이름 해석의 NFC 맞춤으로 「정확히 같은 이름 우선」이 사라졌다** — `resolveRef`(`apps/web/src/features/attachments/resolve.ts`)가 ref 후보와 첨부 이름을 모두 NFC 로 맞춰 견주므로(이월 정리 2026-11-01 — 서버의 NFC 저장·백필과 맞춤), 한 메시지에 NFC·NFD 로만 다른 같은 이름 첨부가 둘 있으면 ref 가 정확히 가리킨 쪽이 아니라 첨부 순서상 먼저인 쪽을 고른다. 지금 서버에서는 닿지 않는다 — 서버가 이름을 NFC 로 저장하고 부팅 때 옛 행을 백필해 두 꼴이 함께 있는 메시지가 생기지 않는다(정규화 전부터 정확히 같은 이름 둘은 전에도 먼저인 쪽이었다). 고칠 길(선택): 첫 패스는 정확 비교, 둘째 패스는 NFC 비교.
- **격자에서 불러오지 못한 이미지도 크게 보기 목록에 남는다** — 그 칸은 파일 카드로 물러나지만 뷰어 목록은 `MessageAttachments` 가 미리 만든다. 이웃 이미지에서 ←/→ 로 넘기면 깨진 이미지를 볼 수 있다. 출처: a3-t6 보고서 걱정, a3-t6 리뷰 「못 잰 것」. 미룬 까닭: 드문 경우이고 결함으로 올리지 않았다.
- **종료 중 쉬는 연결을 닫는 `onResponse` 훅이 요청마다 돈다(기록만 — 고칠 필요 없다)** — 이 훅(`apps/server/src/app.ts`)이 앱의 유일한 전역 `onResponse` 라 Fastify 가 모든 요청에 훅 러너를 돈다(종료가 아니면 불리언 하나·`done()` 하나). 비용 0 의 대안은 `shutdown()` 에서 `fastify.close()` 가 끝날 때까지 짧은 `setInterval` 로 `closeIdleConnections()` 를 부르는 것이다. 이 훅이 「쉬고 있는 keep-alive 연결이 서버 종료를 붙잡는다」를 닫은 고침이다(이월 정리 2026-11-01 — 원인은 `io.close()` 순서도 `forceCloseConnections` 도 아니라, close 순간 응답이 아직 안 끝난 연결을 Node 의 `closeIdleConnections()` 가 한 번만 건너뛰고 다시 닫지 않는 것이었다).
- **마우스로 연 크게 보기를 닫은 뒤의 초점을 실제 Safari 에서 보지 않았다** — 뷰어는 닫을 때 기본 복귀를 막고(`onCloseAutoFocus` 의 `preventDefault`) 연 버튼으로 직접 돌려준다. Safari 는 클릭해도 버튼에 초점을 주지 않아 두 길이 갈릴 수 있는데, 같은 엔진인 Playwright WebKit(1440·390px)에서는 연 버튼으로 돌아간다. 출처: a3-t6 리뷰 n2. 남은 것은 사람 몫(`docs/guides/live-smoke.md` 「첨부(Phase 2 ③) — 사람이 볼 것」).
- **코어가 프롬프트에 스테이징 호스트 경로를 붙인다(실연 관찰 B)** — 이미지 인바운드 때 Gateway 코어가 claude CLI 프롬프트에 장마다 `[media attached i/N: <스테이징 호스트 경로> …]` 줄을 붙인다(`<ws>/media/inbound/openclaw-staged-<uuid>/…` — 가짜 CLI 의 `hostPathLines` 로 봤다). 우리 텍스트가 아니라 코어가 넣는 것이다. 모델이 이 경로를 답에 옮겨 쓰면 채널 본문에 호스트 경로가 들어간다. 우리 쪽 방어는 없다. 스트리밍 필터(스펙 11장 Ruling 6)는 줄 머리 `MEDIA:` 만 보므로 이것을 막지 않는다. 출처: `docs/superpowers/reports/2026-09-23-attachments-live-smoke-report.md` 「13.4 틀린 것·고칠 것」 B, a3-t11 보고서 「새로 찾은 결함」 관찰 B·걱정 2, a3-t12 보고서 걱정 3. 미룬 까닭: 코어가 넣는 텍스트라 우리 코드로 프롬프트에서 뺄 수 없다(a3-t11 걱정 2). 막으려면 에이전트 본문의 호스트 경로 꼴을 고쳐 싣는 규칙을 새로 정해야 한다. 위 「사람이 채팅에 쓴 호스트 경로」(스펙 10장)와 같은 계열이라 함께 정한다. 결정(2026-11-01): 그대로 — 위 「사람이 채팅에 쓴 호스트 경로」와 같은 까닭(러너 sink 한 겹과 문서 경고로 둔다).
- **활동 탭의 툴 인자·결과에 호스트 경로가 있다(실연 관찰 C)** — 모델 런 ② 의 `Write` 인자 `file_path` 와 결과 `File created successfully at: /Users/…` 가 `TOOL_CALL_ARGS`·`TOOL_CALL_RESULT` 로 `run_events` 에 저장되고 활동 탭 툴 타임라인에 보인다. Ruling 6 필터는 텍스트 델타에만 걸린다. `TOOL_CALL_ARGS` 는 일부러 그대로 두었다(테스트로 잠갔다 — a3-t12 보고서). 출처: `docs/superpowers/reports/2026-09-23-attachments-live-smoke-report.md` 「13.4 틀린 것·고칠 것」 C, a3-t11 보고서 관찰 C, a3-t12 보고서 걱정 3. 미룬 까닭: 툴 타임라인이 원문을 보여 주는 것은 Phase 2 ① 부터의 설계다. 「호스트 경로를 드러내지 않는다」(스펙 9장)를 활동 탭까지 넓힐지는 판단이 필요하다(`docs/superpowers/reports/2026-09-23-attachments-live-smoke-report.md` 「13.4 틀린 것·고칠 것」 C). 결정(2026-11-01): 그대로 — 위 「사람이 채팅에 쓴 호스트 경로」와 같은 까닭(러너 sink 한 겹과 문서 경고로 둔다).
- **Gateway 가 아웃바운드 스테이징 사본을 24시간 남긴다(실연 관찰 E)** — 툴 `media` 와 최종 응답 `MEDIA:` 줄은 Gateway 코어를 지나며 `~/.openclaw-dev/media/outbound/<이름>---<uuid>.<ext>` 사본을 남긴다. a3-t11 에서 8개, a3-t13 에서 런마다 1개가 생겼다. 툴로 보낸 8.7 MB PNG 는 **JPEG 4,047,716B** 사본도 생겼다(서버에는 원본 PNG 가 갔다). 위 「사본 셋」에 더해지는 넷째 사본이다. `MEDIA:` 줄의 사본은 스파이크 2-7, 툴 `media` 의 사본은 실연(a3-t11 관찰 E)이 처음 봤다. Gateway 가 24시간 뒤 지우는 것은 스파이크 보고서 「언제 지워도 되는가」(`OUTBOUND_STAGING_TTL_MS`, 코드 읽기)다. 출처: `docs/superpowers/reports/2026-09-23-attachments-live-smoke-report.md` 「13.4 틀린 것·고칠 것」 E·`docs/guides/live-smoke.md` 「첨부 재기 (Phase 2 ③)」 「끝나면」, a3-t11 보고서 관찰 E. 미룬 까닭: 실연이 결함이 아닌 관찰로 올렸다(판단 필요). 우리 코드가 만드는 사본이 아니고 코어가 스스로 지운다 — 「사본 셋」과 함께 운영 설정·설치 안내(`docs/guides/live-smoke.md` 「원격 Gateway 에서 같은 절차를 돌릴 때 다른 점」 절)에서 다룬다.
- **코드 펜스 안 `MEDIA:` 줄과 NBSP 들여쓰기 `MEDIA:` 줄은 코어와 다르게 다룬다** — 코어는 코드 펜스 안 `MEDIA:` 줄을 남기는데, 우리 스트리밍 필터·폴백(`apps/server/src/modules/runs/media-lines.ts`)은 펜스를 보지 않아 페이로드가 경로·URL·확장자 꼴이거나 공백이 없으면 펜스 안이어도 걷는다(걷는 쪽 — 띄어 쓴 산문 줄은 이월 정리 2026-11-01 뒤로 펜스 안이어도 남는다, `isProseMediaLine`). 반대로 NBSP 들여쓰기 `MEDIA:` 줄은 코어 `trimStart()` 가 뽑는데 우리 `[ \t]*` 는 걷지 않는다(새는 쪽 — 모델이 그렇게 쓸 일은 거의 없다). 같은 묶음이던 「`Media: …` 로 시작하는 보통 글 줄도 걷는다」(a3-t12 재리뷰 N-1)는 이월 정리(2026-11-01)가 닫았다 — 줄이 끝났을 때 페이로드가 경로·URL·확장자 꼴이 아니고 공백이 든 산문이면 필터·폴백 둘 다 내보낸다. 출처: a3-t12 리뷰 「정본과 스트리밍의 일치」 1·「경계」(Nit).

**PWA·푸시(Phase 2 ④, 2026-09-24)** — 스펙 `docs/superpowers/specs/2026-09-23-pwa-push-design.md` 10장(열린 문제)·11장(구현과 맞춘 것).

- **실기기(iOS 16.4+ 홈 화면 PWA·안드로이드 Chrome) 푸시를 안 봤다** — 이번 확인은 데스크톱 Chromium(Google Chrome for Testing)이다. 출처: 스펙 결정 5·10장. 미룬 까닭: 푸시·서비스 워커는 보안 출처에서만 돌고, 실기기에는 HTTPS 배포가 필요하다 — 그 패키징(위 Phase 3 「Docker Compose 패키징」)은 끝났고, 사람이 `docs/guides/docker-deploy.md` 체크리스트 6을 한 번 따라 하고 그 문서 「사람이 한 번 따라 한 결과」에 적으면 닫힌다. 그때 `DODOK_VAPID_SUBJECT` 를 실제 연락처로 둔다(Apple 은 로컬 주체를 `403 BadJwtToken` 으로 거부 — `docs/guides/live-smoke.md` 「원격 배포에서 VAPID 키 옮기기」).
- **iOS 는 오래 안 쓴 설치 PWA 의 저장소를 지울 수 있다** — 오프라인 사본이 사라질 수 있다. 출처: 스펙 10장. 미룬 까닭: 플랫폼 정책이라 앱이 막을 수 없고, 사본이 없으면 지금처럼 오류 화면이다(스펙 7장).
- **푸시 서비스로 가는 메타데이터(언제·몇 번)는 드러난다** — 페이로드는 암호화되고 누가·어디·무엇만 싣지만, 발송 시각과 횟수는 FCM·APNs 가 본다. 출처: 스펙 10장. 미룬 까닭: 웹 푸시의 구조다. 줄이려면 알림 종류를 끄는 설정(스펙 1장 「후속」)이 먼저다.
- **presence 가 틀리는 두 방향** — ① 서버 재시작 직후 presence 가 빈 몇 초 동안은 보고 있어도 푸시가 간다(스펙 10장). ② 네트워크 단절·절전처럼 연결이 닫히지 않고 끊긴 탭의 소켓은 socket.io ping 제한(25초+20초)까지 presence 에 남아, 그동안 그 채널 푸시가 과하게 걸러진다. 탭 닫기·하드 이동은 해당하지 않는다 — p4-c1 이 닫기 방식 다섯·프록시 경유/직접 17조합을 재 보니 서버 disconnect 가 9~590ms 안에 왔고 그 전에 `visible:false` 가 먼저 도착했다(실연 p4-t9 가 본 「45초 억제」는 서버 로그 없이 도착 여부로만 본 것이라 GCM 연결 지연과 섞였다 — `docs/superpowers/reports/2026-09-24-pwa-push-live-smoke-report.md` 「14.4.3 새로 찾은 것」 B 정정). p4-t7 「확인됨」 2 는 강제 종료된 스크립트의 브라우저 페이지가 떠 있던 것. 또 서버는 `presence.update` 의 `channelId` 를 검증하지 않고 사용자당 소켓 수 상한도 없다(p4-t3 보고서 걱정 — 남의 채널 id 는 자기 알림을 덜 받게 할 뿐이고, 끊김마다 지워 새지는 않는다). 미룬 까닭: 모두 몇 초~수십 초의 틈이거나 자기 자신에게만 닿는다. presence 를 저장하거나 ping 을 줄이는 것은 비용이 이득보다 크다.
- **가려졌지만 `visible` 인 창이 있으면 승인 알림이 아무 데도 안 뜰 수 있다** — 같은 채널을 연 창이 다른 창에 **부분적으로 가려졌거나 포커스가 없어도** `document.visibilityState` 는 `visible` 이다. 그러면 서버는 「보고 있음」으로 푸시를 거르고(스펙 결정 2), 이 기기에 푸시가 켜져 있으면 탭 안 승인 알림도 쉰다(결정 8). 사람이 그 창을 안 보고 있으면 승인 요청을 놓친다. 출처: 원장 「이월(판단 필요)」, p4-t7 뒤. 미룬 까닭: 판단이 필요하다 — `document.hasFocus()` 를 presence 에 더하면 반대로 옆 창에서 보고 있는 사람에게도 푸시가 간다. 실제로 놓치는지는 사람이 본다(`docs/guides/live-smoke.md` 「사람이 볼 것 (자동화가 원리상 못 잰 것)」).
- **실연 모델 런의 알림이 브라우저에 뜨지 않았다(1회 관찰) — 새 프로필 첫 몇 분의 FCM 누락과 같은 줄기로 보인다** — p4-t9 모델 런에서 서버는 발송했고 `chrome://gcm-internals` 에 `Data msg received 723 bytes` 가 찍혔지만 15초 안에 `getNotifications()` 가 비어 있었다(직후 하네스 재현은 2초 도착). p4-c1 도 새 프로필에서 서버 201 인데 20초 안에 5건 중 3건이 안 온 것을 봤다(데워진 프로필은 3/3, 1.7~1.9초). 출처: p4-t9 보고서 「새로 찾은 것」 3, p4-c1 보고서 걱정. 미룬 까닭: 발송(서버 201)·수신(GCM 기록)까지 dodok 쪽 증거는 정상이고 원인이 Chromium·FCM 쪽으로 보인다. 사람이 실제 Chrome(자동화 인자 없음)에서 한 번 본다(14.3). 이제 `LOG_LEVEL=debug` 서버 로그로 거름·발송을 가를 수 있다.
- **서버만 죽고 브라우저는 온라인이면 토스트가 배너와 같은 말을 한 번 더 한다** — 오프라인 배너는 me 재시도(1초·2초) 뒤 약 3초에 뜨고, 그 사이 다른 쿼리의 재요청 실패가 기존 규칙대로 「서버에 연결할 수 없습니다」 토스트 하나를 낸다. 기기가 오프라인인 경우는 R7 로 닫혔다(요청 0·토스트 0). 출처: p4-t4 보고서 걱정 3, p4-t4 리뷰 실측 2. 미룬 까닭: 기존 `queryClient` 토스트 규칙(한 id 로 하나만)이고, 서버 사망을 브라우저가 미리 알 길이 없다.
- **localStorage 를 못 쓰는 브라우저는 앱을 열 때마다 기기 구독을 해지한다** — 플래그(켠 사용자 id)가 없으면 누가 켰는지 몰라 동기화가 해지한다. 출처: p4-t5 보고서 걱정 3. 미룬 까닭: 그런 브라우저(사생활 모드 등)는 대개 푸시 자체가 안 된다.
- **알려진 경고 셋(결함 아님, 고치지 않는다)** — 웹 빌드 `inlineDynamicImports option is deprecated`(vite-plugin-pwa#912)·`[baseline-browser-mapping] … over two months old`(#928), 서버 `url.parse()` 폐기 경고 DEP0169(web-push 3.6.7 내부, Node 24). 출처: 계획 Global Constraints·Self-Review 「실행 전 이슈 확인」. 미룬 까닭: 동작 영향이 없고, web-push 는 upstream main 에만 고침이 있고 3년째 릴리스가 없다(web-push#978). 의존성은 정확 핀으로 둔다(vite-plugin-pwa#933 — 메인테이너가 workbox 포크를 준비 중).

**배포 패키징(Phase 3 ①, 2026-09-24)** — 스펙 `docs/superpowers/specs/2026-09-24-deploy-packaging-design.md` 11장(열린 문제)·12장(구현과 맞춘 것), 운영 절차 `docs/guides/docker-deploy.md`.

- **실제 서버·도메인·폰으로 배포를 한 번도 안 했다** — 자동 검증은 이 Mac 의 로컬 Compose 까지다(스펙 결정 6) — 지금은 `scripts/check-deploy.sh` 의 두 모드(`app` 은 앱 직결, `proxy` 는 검사가 그때 만드는 임시 Caddy 앞단 `https://localhost:8443`·내부 CA). 실제 서버 프록시의 HTTPS 인증서, 원격 Gateway 페어링·`gatewayVersion`, 원격 플러그인의 `wss://<도메인>/bridge` 접속과 첨부 HTTP, iOS·안드로이드 푸시는 아직 실물로 안 봤다. 출처: 스펙 결정 6·10장. 미룬 까닭: 외부 서버·DNS·인증서는 되돌리기 어렵고 바깥에 드러나 사람 절차로 정했다 — `docs/guides/docker-deploy.md` 체크리스트를 따라 하고 「사람이 한 번 따라 한 결과」 표를 채운다.
- **「볼륨째 옮기기」 명령은 돌려 보지 않았다** — `docs/guides/docker-deploy.md` 「볼륨째 옮기기(첨부 포함)」의 `tar` 두 줄(앱 이미지의 `tar`, `-u 0`, 풀고 나서 `chown`). 출처: d1-t5(문서만 쓴 명령). 미룬 까닭: 백업·복원은 로컬 검증이 쟀고, 이것은 호스트를 옮길 때만 쓴다 — 처음 쓰는 사람이 결과 절에 적는다.
- **같은 밀리초에 백업 둘이 돌면 rename 이 경쟁해 한쪽이 `ENOTEMPTY` 로 실패한다(시끄럽게 실패)** — 「백업의 낮은 셋」 중 남은 하나다(원본이 잠겼을 때의 사유 문구와 `.partial-*` 정리 변이 사례는 이월 정리(2026-10-31)가 닫았다). 출처: d1-t2 재리뷰, 원장 「Task 2」 이월. 미룬 까닭: 조용한 데이터 손실이 아니고, 백업은 사람·cron 이 하루 한 번 돌린다.
- **요청 경로 안의 런타임 모듈 해석은 번들 스모크가 못 잡는다** — `bundle:smoke` 는 가지치기한 운영 배치에서 **부팅 경로**만 돈다. 의존성을 올린 뒤 요청을 처리하다 번들 밖 `node_modules` 를 찾는 코드가 생기면 운영에서만 그 요청이 죽는다. 다시 재는 법은 `apps/server/scripts/build.mjs` 머리 주석(비내장 `require`·`import`·`createRequire`·`.resolve(` 전수). 배너의 `__filename`·`__dirname` 두 줄도 검사가 없다(방어일 뿐 — 지워도 스모크는 초록). 출처: d1-t1·d1-t3 보고서. 미룬 까닭: 실행 없이 번들 전체를 판정하는 도구가 없다 — 의존성을 올리는 작업의 확인 항목으로 둔다.
- **이미지 빌드가 npm 레지스트리에 닿아야 하고, 어느 파일이 바뀌어도 다시 빌드한다** — `pnpm deploy --prod --legacy` 는 Docker 안에서 `--offline` 을 못 쓴다(`ERR_PNPM_NO_OFFLINE_META`). 루트 `Dockerfile` 은 `COPY . .` 뒤라 문서 한 줄만 바뀌어도 서버·웹 빌드를 다시 한다(웹 산출물은 웹 빌드 ID 가 내용 해시라 같게 나온다 — 단 `Dockerfile` 자신과 루트 `.gitignore`·`.npmrc` 도 해시 입력이라 그 파일만 고쳐도 ID 가 바뀐다). 출처: d1-t3 보고서 걱정. 미룬 까닭: 개인 배포 규모에서 받아들였다. BuildKit 캐시 마운트는 buildx 없는 Docker 에서 깨진다(루트 `Dockerfile` 주석).
- **스펙 11장 열린 문제 셋** — 이미지 레지스트리·자동 빌드(CI), Postgres 전환, 백업을 다른 호스트·오브젝트 저장소로 보내기(지금 백업은 같은 볼륨 안이라 호스트와 함께 잃는다 — `docs/guides/docker-deploy.md` 「백업」의 `compose cp` 로 꺼내는 것은 사람 몫). 넷째였던 Gateway 버전 드리프트 감지는 Phase 3 ③ 이 운영 사건으로 넣었다. 출처: 스펙 11장. 미룬 까닭: 개인용 한 호스트 배포에 아직 필요 없다.

**설정 마법사(Phase 3 ②, 2026-09-25)** — 스펙 `docs/superpowers/specs/2026-09-24-setup-wizard-design.md` 「열린 문제」·「구현과 맞춘 것」 장, 운영 절차 `docs/guides/docker-deploy.md`.

- **폐기해도 플러그인은 까닭을 모른다** — 폐기는 그 토큰의 브리지 세션을 사유 `revoked` 로 끊지만(어댑터 `revokeSessions`) 플러그인에 `system.notice { reason: "revoked" }` 를 보내지 않는다. 플러그인은 끊김으로만 보고 재접속을 되풀이하다 거절된다(서버 거절 로그는 주소마다 1분에 한 줄). 출처: s2-t2 리뷰 (3). 미룬 까닭: shared 브리지 계약(`system.notice` 의 사유)을 바꿔야 한다 — 원격 플러그인 재배포가 따라온다. 결정(2026-11-01): 원격 Gateway 판을 본 뒤 한 스펙으로 묶는다 — 원격 플러그인 재배포가 따라오고, 원격 판을 모르면 다시 열 수 있다.
- **플러그인 빌드 가드는 글자 확인이라 거짓 음성·양성이 있다** — `packages/openclaw-plugin/scripts/build.mjs` 가 산출물 글자로 번들 해시 두 자리를 확인한다(주석·문자열 안의 같은 글자, esbuild 가 식을 바꿔 쓰는 경우). 같은 줄에 있던 「가드가 실패해도 `dist/` 가 남는다」·「오류 문구가 고칠 자리를 말하지 않는다」는 이월 정리(2026-10-31)가 닫았다. 출처: s2-t1 재리뷰(원장 「Task 1」 이월). 미룬 까닭: 낮음 — 해시가 조용히 사라지는 주 경로(define 치환·hello 줄 삭제)는 잡는다.
- **설치 명령·설정 상자가 스크롤된다는 게 안 보일 수 있다** — 발급 대화상자의 「설치 명령」과 설정 → 에이전트와 연결의 승인 명령, 러너 설치 안내의 설정 예시(JSON)는 줄 구조를 지키고 제 상자 안에서 가로로 스크롤한다(`CopyBlock` 기본, 토큰만 `wrap`). macOS 의 오버레이 스크롤바(스크롤할 때만 보임)에서는 넘치는 끝이 잘린 것처럼 보일 수 있다. 안: JSON 상자만 줄바꿈(`whitespace-pre-wrap` + `break-all` — 들여쓰기는 유지, 복사 값은 같다)으로 바꾸는 한 줄 prop 변경. 명령은 줄바꿈이 한 명령을 두 줄로 읽히게 해 그대로 둔다. 출처: s2-c1 리뷰, 원장 Ruling(s2-c1). 미룬 까닭: 복사 버튼이 정본 경로라 차단이 아니다 — 사람이 오버레이 스크롤바에서 한 번 보고 정한다(아래 사람이 볼 것).
- **눈에 `env` 로 보이는 라벨은 발급된다** — 라벨 `env` 거절은 trim(유니코드 공백 포함)·대소문자 무시까지다. 전각(`ｅｎｖ`)·키릴 `е`·제로폭 공백·결합 부호가 섞인 라벨은 그대로 저장된다. 웹은 `label === "env"` 정확 비교로 「.env 에서 이어받음」을 그리므로 이어받은 토큰으로 잘못 보이지는 않는다. 출처: s2-t3 재리뷰 N1. 미룬 까닭: 낮음 — 발급은 owner 만 하고, 기계 판별은 틀리지 않는다.
- **이동이 막혀 있는 동안 401 이 나면 로그인 뒤 `next` 가 가려던 곳이 된다** — 원문 대화상자가 사람의 이동(예: `/agents`)을 막고 있을 때 세션이 끝나면, 401 의 `/login` 이 먼저 가고(`ignoreBlocker`) 이어서 대화상자가 사라지며 막아 둔 이동이 흘러가 `/login?next=%2Fagents` 에 닿는다(히스토리 2개). 끝은 로그인 화면이고 원문은 0 이다. 출처: s2-t5 재리뷰 2 O2. 미룬 까닭: 낮음 — `next` 도 사람이 가려던 곳이다.
- **설치 스크립트가 넣는 `bridgeUrl` 은 서버 공개 주소에서 나온다** — 발급 대화상자의 설치 명령이 받는 스크립트는 `DODOK_BRIDGE_URL`(없으면 `PUBLIC_URL` 에서 유도)을 계정 설정의 `bridgeUrl` 로 넣는다. Gateway 가 서버에 닿는 주소가 공개 주소와 다른 배치(내부망·터널)에서 그 명령을 돌리면 플러그인 접속 주소가 공개 주소로 정해진다. 실연은 `DODOK_BRIDGE_URL` 을 dev 주소로 둬서 피했다(`docs/guides/live-smoke.md` 「브리지 토큰 교체 — 사람이 따라 할 절차」). 출처: s2-t7 걱정 3. 미룬 까닭: 기본 배치(공개 도메인 하나, 서버의 리버스 프록시가 모든 경로를 앱 포트 하나로 보낸다)에서는 두 주소가 같다 — 다르면 `DODOK_BRIDGE_URL` 을 Gateway 쪽 주소로 둔다.
- **사람이 볼 것** — 자동화가 원리상 또는 도구 한계로 못 잰 셋. ① 원문이 보이는 채 탭을 닫으면 브라우저가 떠날지 묻는가(`beforeunload` — CDP 로 제어되는 페이지는 프롬프트가 억제된다), 취소하면 탭이 남는가 ② 페어링 대기 명령 블록 — 실제 Gateway 의 페어링 대기에서 요청 id·`openclaw devices approve` 가 보이고 5분 뒤 강조되는가(dev:fake 에 페어링 대기 상태가 없다 — 통합 테스트가 상태의 `requestId` 까지 본다) ③ macOS 오버레이 스크롤바에서 설치 명령·설정 상자가 스크롤된다는 게 보이는가(위 줄). 출처: s2-t6b 보고서 「확인 불가」·「사람이 볼 것」, 원장. 결과는 실제 배포(`docs/guides/docker-deploy.md` 「사람이 한 번 따라 한 결과」) 때 함께 본다.
- **발급 대화상자의 「짧게 끊긴다」 문장은 시험이 잠그지 않는다** — `apps/web/src/features/setup/IssueTokenDialog.tsx` 의 그 문장을 지워도 초록이다(`getByText` 한 줄로 잠글 수 있다).

**운영 보강(Phase 3 ③, 2026-09-25)** — 스펙 `docs/superpowers/specs/2026-09-25-ops-hardening-design.md` 「열린 문제」·「구현과 맞춘 것」 장, 운영 절차 `docs/guides/docker-deploy.md` 「운영 화면」 절.

- **스펙 「열린 문제」 다섯** — 금액·토큰 상한(위 「서버」의 usage 줄이 풀린 뒤), 운영 사건의 푸시·웹훅 알림(지금은 화면 배지뿐 — 스펙 결정 2), 푸시 발송 재시도, 여러 서버 프로세스가 나눠 쓰는 레이트리밋 상태(지금은 메모리 — 재시작하면 풀린다), 레이트리밋 숫자를 화면에서 바꾸기(지금은 `modules/ops/limits.ts` 상수). 출처: 스펙 「열린 문제」. 미룬 까닭: 1인 셀프호스팅 한 프로세스에 아직 필요 없고, 금액은 값을 믿을 수 없다.
- **「다시 실행」 버튼은 24시간 산다** — components 계약의 `ttlMs` 상한이라, 한도에 막혀 버튼을 남겨 둔 사람이 24시간 넘게 지나면(09:00 에 막히면 다음 날 09:00 뒤) 만료다 — 그때는 다시 멘션한다. 출처: o3-t2 걱정 1(스펙 「구현과 맞춘 것」). 미룬 까닭: 넘기려면 shared 계약을 바꿔야 한다.
- **묶인 `disk_low` 줄은 확인 전까지 오류로 남는다** — 같은 줄이 묶일 때 심각도는 높은 쪽을 남긴다(오류가 주의로 내려가지 않게). 그래서 디스크가 오류 → 주의로 회복돼도 그 줄은 「모두 확인」 전까지 오류이고 배지의 오류 수에 남는다. 출처: o3-t8a 리뷰 관찰(원장 — 수용). 미룬 까닭: 확인 전에는 가장 나빴던 상태를 보이는 것이 의도다 — 지금 여유는 상태 카드가 보인다.
- **채널을 빠르게 오가면 정보 사건이 남는다** — 5.7초에 48번 전환하면 `ratelimit` `wire:run.events.replay`·`wire:presence.update` 가 정보(배지에 안 잡힘)로 각 ×7 남았다. 전송은 막히지 않는다(replay 는 자기 버킷 — 스펙 「구현과 맞춘 것」 R3). 출처: o3-t8b 관찰 O4(수용). 미룬 까닭: 사람 속도로는 거의 안 나고 배지를 울리지 않는다.
- **레이트리밋이 걸릴 때마다 사건 DB 쓰기가 한 번이다** — emit·로그는 1초로 모이지만 select+update 는 걸릴 때마다라, 버려야 할 `typing` 폭주가 정상 처리보다 비싸진다(로그인한 사용자만 가능). 출처: o3-t3 리뷰 M2(판정 R3b — 수용). 고칠 방향: key 별 메모리 누적 뒤 주기적으로 한 번 쓴다. 결정(2026-11-01): 그대로 — 1인 규모에서 수용됐다.
- **`ops.event` 마다 owner·admin 의 모든 탭이 `GET /api/v1/ops/status` 를 다시 부른다** — 사이드바 배지가 늘 관찰하므로 운영 화면 밖에서도. 서버가 같은 줄을 1초로 모으고 React Query 가 진행 중인 요청을 취소하므로 겹치지 않는다. 출처: o3-c1 보고 「판단 거리」(수용). 문제가 되면 kind 로 거르거나 디바운스한다.
- **낮은 관찰 몇** — REST 사용자당 상한에 이미지 받기(`GET /api/v1/attachments/:id`)가 들어가 이미지 수백 장인 채널을 처음 열 때 닿을 수 있다 · 사용자당 소켓 상한은 동시에 도착한 핸드셰이크끼리 서로를 못 봐 조금 넘을 수 있다 · 어댑터 `createBridgeServer` 의 시계 기본값은 여전히 `Date.now`(서버는 늘 단조 시계를 넘긴다) · 다시 실행 런에는 `triggerInteractionId` 가 없어 누가 눌렀는지는 run_error 카드의 결과 줄에만 있다 · 런 표의 `blocked` 는 사건 줄의 `last_at` 으로 기간을 가려 1시간 창으로 묶인 줄이 기간 시작 직전에 시작했으면 통째로 들어온다 · 상태 카드의 DB 크기는 `page_count × page_size` 라 체크포인트 전 WAL 이 빠진다 · 운영 목록의 채널 한도 줄은 지금 캐시에 있는 채널 이름만 찾는다(지운 채널은 「(채널)」) · 모델 런의 wire `RUN_STARTED` 에 `providerRunId` 가 비어 찍혔다(DB 에는 있다 — 재지 않음). 출처: o3-t3·o3-t2·o3-t5·o3-c1·o3-t7 보고서.
- **`downMs` 는 서버가 본 끊김이다** — Gateway 가 다시 떠도 어댑터 재접속 백오프(`packages/openclaw-adapter/src/gateway/connection-manager.ts` 의 `backoff.maxMs`, 상한 30초)만큼 더 센다. 운영자용 설명은 `docs/guides/docker-deploy.md` 「운영 화면」 절의 최근 사건 항목. 사람 판단. 출처: `docs/superpowers/reports/2026-09-25-ops-hardening-live-smoke-report.md` 「16.5 새로 찾은 것 (코드는 고치지 않았다)」(o3-t9a).
- **`run_failed` 는 에이전트별 한 줄이라 코드가 마지막 것만 남는다** — key `agent:<id>` 로 묶이며 `detail.code` 를 덮어써, 앞 실패의 코드는 목록에서 사라진다. 출처: `docs/superpowers/reports/2026-09-25-ops-hardening-live-smoke-report.md` 「16.5 새로 찾은 것 (코드는 고치지 않았다)」(o3-t9a). 결정(2026-11-01): 그대로 — 1인 규모에서 수용됐다.
- **Better Auth 세션 행에 로그인 IP 전체가 남는다** — `session.ip_address`(Better Auth 가 로그인 요청에서 채운다 — 서버가 `TRUST_PROXY` 로 판정한 클라이언트 주소 `request.ip` 만 내부 헤더 `x-dodok-client-ip` 로 넘긴다, `apps/server/src/auth/index.ts` 의 `CLIENT_IP_HEADER`). 서버 로그의 주소는 IPv4 /24·IPv6 /48 로 줄였지만 이 열은 로그가 아니라 그 밖이다. 세션이 지워지면 함께 지워진다(로그아웃·만료 청소 등). 우리 코드는 이 열을 읽지 않는다. 고칠 방향: Better Auth `advanced.ipAddress.disableIpTracking` 또는 세션 생성 훅으로 줄인 값만 넣기 — 같은 옵션이 Better Auth 자체 레이트리밋의 IP 추적도 끄므로 그 관계를 먼저 본다. 출처: cd-srv 항목 3(로그 IP 가림)의 확인. 미룬 까닭: 사용자가 고른 길은 「로그에만 영향」이었다. 결정(2026-11-01): 제품 판단으로 따로 — 로그 정책 결정이 필요하다.

**문서화(Phase 3 ④, 2026-09-25)** — `docs/guides/agent-guide.md`.

- **붙여 넣을 블록의 효과를 재지 않았다** — 블록이 모델에게 `ask_user` 대신 `components` 카드를 고르게 하는지(components 실연에서 모델은 `ask_user` 를 먼저 골랐다 — `docs/superpowers/reports/2026-09-23-components-v1-live-smoke-report.md`)는 모델 런이 필요하다. 다음 실연 몫. 출처: p3d-t1 보고서.
- **블록 산문 속 제약 숫자는 테스트 밖이다** — 예시 JSON 은 `agent-guide-examples.test.ts` 가 계약으로 잠그지만, 붙여 넣을 블록과 표의 숫자(버튼 5·옵션 25·칸 5·20 MiB 등)와 모델용 `COMPONENTS_DESCRIPTION` 은 사람이 맞춘다. 계약 숫자를 바꾸면 세 자리(`ComponentsV1`·`COMPONENTS_DESCRIPTION`·가이드)를 함께 고친다. 출처: p3d-t1 보고서.
- **`AGENTS.md` 를 고친 뒤 새 세션이 필요하다는 것은 문서 근거다** — OpenClaw 문서 「Agent workspace」(세션 시작 때 읽는다)와 claude-cli 가 시스템 프롬프트를 세션 시작 때 고정한다는 ADR 0003 에서 끌어낸 것이고, `AGENTS.md` 로 직접 재지는 않았다. 출처: p3d-t1 보고서.

**스레드·검색(Phase 4 ①, 2026-09-26)** — 스펙 `docs/superpowers/specs/2026-09-25-threads-search-design.md` 「열린 문제」·「구현과 맞춘 것」 장, ADR 0006.

- **플러그인·계약의 낮은 것(p4t-t2 리뷰 Minor)** — 모두 정상 모델 호출로는 거의 안 닿는다. 「코어의 명시적 「최상위」 표지를 거절하지 않는다」와 「route precedence 순서를 고정하는 테스트가 없다」는 이월 정리(2026-10-31)가 닫았다. 미룬 까닭: 태스크 2 병합을 막지 않았고 뒤 태스크 범위 밖이었다.
  - **dodok 이 아닌 세션에서 `threadId` 를 주고 dodok 채널로 보내면 mirror 자리와 실제 전송 자리가 갈린다** — route 는 스레드 키가 되는데 `handleAction` 은 그 세션을 못 풀어 스레드를 싣지 않고 채널 최상위로 보낸다(서버는 런 없는 정본으로 저장) → 최상위 메시지가 스레드 전사에 mirror 된다. 다른 채널(텔레그램 등) 세션의 교차 전송에서만 닿는다. 고칠 방향: route 도 「우리 세션이 아니면 `threadId` 무시」, 또는 `handleAction` 도 그 `threadId` 를 싣기. 결정(2026-11-01): 원격 Gateway 판을 본 뒤 한 스펙으로 묶는다 — 원격 플러그인 재배포가 따라오고, 원격 판을 모르면 다시 열 수 있다.
- **스레드 런 대기 중 옛 플러그인이 붙으면 `PLUGIN_OUTDATED` 가 아니라 `ADAPTER_ERROR:INTERNAL` 카드다** — `PLUGIN_OUTDATED` 는 보낼 때 붙은 플러그인이 있을 때만 판정한다(스펙 「구현과 맞춘 것」). 붙은 플러그인이 없어 어댑터가 기다렸다가 새로 붙은 옛 플러그인에 보내면 hello 대조를 지나지 않는다. 새지도 조용하지도 않고 「다시 실행」도 있다(옛 번들을 읽어 판단 — 재지 않음). **어댑터만으로는 못 고친다**(이월 정리 2026-10-31 이 해 보고 멈췄다): 어댑터 `AdapterError.code` 는 shared `ErrorCode`(`packages/shared/src/common.ts`)인데 거기에 `PLUGIN_OUTDATED` 가 없고, 오케스트레이터 `dispatchError`(`apps/server/src/modules/runs/orchestrator.ts`)는 `TIMEOUT`·`ADAPTER_UNAVAILABLE`·`ADAPTER_PROTOCOL` 밖의 코드를 모두 `ADAPTER_ERROR:<code>` 로 싼다. 고칠 길: `dispatchError` 가 `PLUGIN_OUTDATED` 를 그대로 통과시키고, 어댑터가 그 코드를 실을 길을 정한다(shared `ErrorCode` 에 더하거나, 어댑터가 `INTERNAL` + 메시지 머리 `PLUGIN_OUTDATED:` 로 던지고 `dispatchError` 가 `ADAPTER_PROTOCOL:` 처럼 머리를 읽는다). 어댑터 쪽 자리는 `packages/openclaw-adapter/src/connection/gateway-connection.ts` 의 `deliver()` — `waitForReady` 뒤 `continue` 직전에, 붙은 hello 의 `capabilities` 에 `threads` 가 없고 스레드 런(`parseDodokSessionKey(input.sessionKey)?.threadRootId`)이면 던진다. 출처: p4t-t5 보고서 걱정 1·리뷰 m1. 미룬 까닭: 오케스트레이터·shared 를 함께 바꿔야 한다.
- **옛 데이터에 `Dev`·`dev` 가 함께 저장돼 있으면 에이전트 조회가 하나를 고른다** — 승인 `findAgentId`·런 없는 정본 `agentIdFor` 는 대소문자를 무시하고(`providerAgentIdIs`) `.get()` 이 먼저 준 행을 쓴다. 등록이 이제 소문자만 받아 새로 생길 수는 없다(판정 R4). 출처: p4t-t5 수정 보고서 m2. 미룬 까닭: 옛 데이터에만 있는 경계이고 관측되지 않았다.
- **lastSeq 재동기화가 200개를 넘겨 REST 로 이어 받으면, 그 구간 답글의 옛 루트 요약(칩)은 새로고침 전까지 낡는다** — `threadRoots` 는 구독 첫 쪽에만 있다(판정 R2). 첫 쪽 안 루트·REST 로 온 루트는 읽을 때의 요약이라 맞다. 출처: p4t-t6 리뷰 m6. 미룬 까닭: 드물고 새로고침으로 풀린다.
- **끝난 스레드 런은 그 스레드 패널을 열 때만 런 스토어에서 지워진다** — 닫힌 스레드의 끝난 런은 세션 동안 메모리에 남는다(채널 런도 그 채널을 열 때만 지워지는 같은 성질, 동작 영향 없음). 출처: p4t-t6 리뷰 m7·수정 보고서. 미룬 까닭: 지우려면 채널 쪽 훅이 스레드 런의 숨김 타이머까지 돌려야 한다.
- **이미 들른 채널의 결과로 가기와 catchUp 의 `fresh` 가 겹치면 「메시지를 찾을 수 없습니다」가 잘못 뜬다** — 캐시가 있는 채널은 around 를 곧바로 부르는데, 그 사이 catchUp 이 5쪽을 넘겨 `fresh` 로 가면 다시 얹힌 `fromLatest` 가 around 결과를 덮는다. 드물다. 출처: p4t-t7 리뷰 m9. 미룬 까닭: 알려진 한계로 둔다.
- **낮은 관찰 몇** — 스레드를 around 로 갈아 끼운 직후 `staleThreads`(REST 이어 받기가 있었을 때)가 스레드를 다시 받으면 목록이 최신 50 으로 돌아가 보던 자리가 바뀐다(강조는 끝난 뒤, p4t-t7 보고서 걱정·리뷰 m10 — 브라우저로 재지 않았다) · 200 초과 끊김 뒤 REST 이어 받기가 연 스레드를 다시 받으면 패널에서 올려 둔 과거 페이지가 버려지고 끝으로 간다(p4t-t6 보고서 걱정 2) · 새 구독(루트만)은 채널의 최대 seq 를 알려 주지 않아, 마지막 루트 뒤에 답글이 있던 채널은 첫 이벤트에서 catchUp 이 한 번 돈다(p4t-t6 보고서 「계획과 달라진 것」 4 — 계약을 바꾸지 않고는 못 없앤다) · 손으로 친 답글 id 주소(`/c/:id/t/<답글 id>`)는 루트로 옮겨 주지 않고 「스레드를 찾을 수 없습니다」다(웹이 만드는 링크는 늘 루트) · 스레드 작성기는 입력 중 표시를 보내지 않는다(wire `Typing` 이 채널 단위) · bm25 커서는 페이지 사이 새 메시지가 들어오면 조금 흔들린다 · 2글자(LIKE) 경로는 `created_at` 인덱스 없이 전 테이블을 훑는다(수십만 행이면 다시 본다) · 스니펫 위치는 JS `toLowerCase`, FTS 는 SQLite 유니코드 접기라 어긋나면 표시 없는 본문 머리로 떨어진다(p4t-t3 보고서 걱정) · 사이드바 검색 칸의 `⌘K` 표시는 플랫폼을 가리지 않는다(단축키는 둘 다 받는다, p4t-t7 보고서 걱정).
- **`message` 툴을 쓴 런의 최종 답이 9.5 에서는 런이 닫힌 뒤 같은 `runId` 의 둘째 메시지로 온다** — 9.5 는 최종 답을 억제하지 않는다(채널·스레드 모두). 툴 전송이 먼저 정본으로 와 런이 `done` 으로 닫히고, 최종 답은 그 뒤 저장·라우팅되지만 `RUN_FINISHED.messageIds` 에는 없다. 웹·푸시가 그 목록에 기대는 곳이 있는지는 보지 않았다. 출처: `docs/superpowers/reports/2026-09-26-threads-live-smoke-report.md`. 미룬 까닭: 화면에는 두 메시지가 다 보이고 결함으로 드러난 곳이 없다.
- **같은 스레드 둘째 턴의 `--resume`·원격 Gateway 판의 스레드는 실물로 못 쟀다** — 가짜 CLI 는 claude 전사를 안 만들어 둘째 턴이 늘 새 세션이고, 모델 런 상한(2회)은 카드와 채널 기준값에 썼다. 출처: 같은 절·ADR 0006 「확인 못 한 것」. 미룬 까닭: 모델 런이 더 필요하다.
- **스펙 「열린 문제」** — 스레드 읽음 상태·스레드 목록 화면·스레드를 채널로 올리기, 스레드 자동 리셋(코어 `session.resetByType.thread`), 봇 루프 예산을 스레드별로 쪼갤지(지금은 채널과 공유), 원격 Gateway 판에서의 스레드 동작, 의미 검색·첨부 내용·툴 인자 검색. 출처: 스펙 「열린 문제」. 미룬 까닭: 이번 사이클 범위 밖(스펙 결정 1).
- **사람이 볼 것** — 출처: p4t-t8b 「확인 못한 것」·「사람이 볼 것」. 자동 검증이 1280px 만 쟀거나 원리상 못 잰 것이다.
  - **390px 기능 항목 대부분** — 브라우저 검증은 390px 에서 레이아웃·가로 스크롤·시트 초점(항목 3)만 봤다. 스레드 열기·답·칩, 새로고침, 동시 스트리밍, `PLUGIN_OUTDATED`, 검색(390 시트에서 사이드바 검색 칸으로 열 때 두 시트의 초점)은 1280px 만이다.
  - **떨어진 창 흐름** — 결과로 가기 뒤 「최신 메시지로」·그 사이 새 메시지 도착·떨어진 창에서 작성기로 보내기, 다음 쪽 429(m8)를 브라우저로 재지 않았다(단위 테스트까지). 결과로 가기 뒤 다른 채널로 갔다 돌아오면 떨어진 창이 남아 있는 것(의도)이 어색하지 않은지도.
  - **진짜 알림 클릭으로 스레드 열기** — 서비스 워커 안 합성 클릭은 user activation 이 없어 `focus()` 가 거절된다. 고친 서비스 워커가 그때도 이동하는 것까지는 봤다(p4t-c1). 실제 OS 알림을 눌러 창이 앞으로 오고 스레드가 열리는지는 사람이 본다(`docs/guides/live-smoke.md` 「PWA·푸시(Phase 2 ④) — 푸시 확인 절차」 절의 사람 몫과 함께).
  - **실제 한글 입력기 상태의 ⌘K/Ctrl+K** — 브라우저 검증은 `key:"ㅁ", code:"KeyK"` 합성 keydown 으로만 봤다.
- **`wire-cli send --thread` 에 시험이 없다** — `scripts/wire-cli.ts` 의 `threadRootId` 전달을 지워도 잡는 시험이 없다(wire-cli 시험 파일이 없다). 근거는 `dev:fake` 위 손 확인(`send … --thread <rootId>`)뿐이다.

**팀(Phase 4 ②, 2026-09-27)** — 스펙 `docs/superpowers/specs/2026-09-26-team-members-design.md` 「열린 문제」·「구현과 맞춘 것」 장, 운영 절차 `docs/guides/docker-deploy.md` 「멤버 초대·비밀번호 재설정·비활성화」 절.

- **비활성화의 예외 경로** — `deactivateMember`(`apps/server/src/modules/members/service.ts`)가 세션을 지운 뒤 트랜잭션이 실패하면 운영 사건 `member_deactivate_failed` 를 남기고 500 이다 — membership 이 그대로라 다시 부르면 이어진다. 출처: 채널 보관·멤버 비활성화 태스크 2 보고서.
- **무효 화면의 주소에는 (죽은) 토큰이 남는다** — 스펙 7장은 수락·재설정이 「끝나면」 주소에서 걷는다. 무효(쓰임·만료·폐기·없음) 화면은 그대로 둔다. 그 토큰은 이미 무효라 해는 없다. 출처: p4m-t5 리뷰 M-d(기록만).
- **채널 에이전트의 별칭(`aliases`)는 웹에 편집 UI 가 없다** — 서버는 별칭을 member 에게도 열어 두었다(`MEMBER_EDITABLE_AGENT_MEMBER_FIELDS`). UI 를 만들면 그 목록에 맞춰 member 에게 열어야 한다. 그래서 브라우저 검증은 member 가 별칭을 바꿀 수 있는지 화면으로 못 봤다(서버 매트릭스 테스트만). 출처: p4m-t6 리뷰 m3, p4m-t7b 「사람이 볼 것」. 결정(2026-11-01): 미룬다 — 쓰는 사람이 나오면.
- **재설정 수락에서 세션 삭제가 실패하면 링크가 되돌려진다** — 비밀번호 변경은 됐는데 세션 삭제가 실패하면 링크는 되돌려지고(다시 쓸 수 있다) 옛 세션도 산다 — 다시 제출하면 끝난다. 출처: p4m-t3 리뷰 m6. 같은 줄의 다른 경계(본인이 「내 계정」에서 비밀번호를 바꿔도 관리자가 앞서 발급한 재설정 링크가 산다)는 이월 정리(2026-11-01)가 닫았다. 결정(2026-11-01): 그대로 — 결정은 본인 변경 때 링크 폐기만 골랐다.
- **낮은 관찰 몇** — Better Auth 설정의 `minPasswordLength` 가 16 이라 스펙의 12 와 숫자가 둘로 보인다(우리 경로는 이 값을 쓰지 않는다 — 스펙 「구현과 맞춘 것」, p4m-t3 리뷰 m5) · 운영 사건 key 가 `member_deactivate_failed` 는 사람마다(`member:<userId>`), `invite_accept_failed` 는 고정(`invite:accept`)이다(p4m-t4 수정 보고서 — 통일 판정 없음). 같은 줄에 있던 `invite not found` 영문 문구·`members.accept.test.ts` 의 옛 버킷 주석은 이월 정리(2026-10-31)가 고쳤고, `OWNER_HANDLE` 의 `left-` 예약(예약 자체를 걷었다)·나간 멤버의 `@unknown`(에이전트 문맥이 비활성 멤버까지 푼다)은 이미 사라져 지웠다.
- **shared 만 바뀌어도 플러그인 번들 sha 가 달라진다** — Gateway 상세가 「다른 빌드」로 본다. 번들이 shared 를 품기 때문이라 틀린 판정은 아니고 보수적이다. 출처: 같은 절. 미룬 까닭: 재설치 안내가 한 번 더 뜰 뿐이다.
- **스펙 「열린 문제」** — 공개 채널의 참여·나가기 UI, OIDC·패스키, owner 넘기기·owner 둘, 멀티 Gateway, 초대·재설정 메일 발송. 출처: 스펙 「열린 문제」. 미룬 까닭: 이번 사이클 범위 밖(스펙 결정 1·2·7 — 서로 아는 2~10명 규모).
- **사람이 볼 것** — 출처: p4m-t7b 「사람이 볼 것」.
  - **실제 멘션 푸시 알림 표시** — dev 웹은 서비스 워커가 꺼져 있어 브라우저 검증은 서버의 발송 시도(가짜 구독으로 `push send failed … ECONNREFUSED` 1건)와 「그 채널을 보고 있으면 거름」까지만 봤다. 서비스 워커가 켜진 빌드본 + 실제 FCM 으로 사람 둘 사이의 멘션 알림이 뜨는지는 `docs/guides/live-smoke.md` 「PWA·푸시(Phase 2 ④) — 푸시 확인 절차」 절의 사람 몫과 함께 본다.
  - **채널 별칭** — 위 「별칭·공개 범위」 줄. UI 가 생기면 member 로 한 번 본다.
- **멤버 표 이메일 말줄임에 시험이 없다** — `apps/web/src/features/members/MembersPage.tsx` 의 `truncate` 를 `break-all` 로 되돌려도 초록이다(jsdom 은 CSS 를 못 잰다). 근거는 브라우저 수치(390px 에서 문서 `scrollWidth` 390, 말줄임)뿐이다.

**Claude 러너(Phase 4 ③, 2026-09-29)** — 스펙 `docs/superpowers/specs/2026-09-27-claude-runner-design.md` 「열린 문제」·「구현과 맞춘 것」 장, ADR 0007 「확인 못 한 것」, 설치 `docs/guides/docker-deploy.md` 「러너 설치」 절.

- **러너 세션은 채널 규칙이나 에이전트 지시가 바뀌면 세션 이력을 잃는다** — 서버가 리비전(채널 리비전 또는 에이전트 지시 리비전)이 바뀐 뒤 첫 런을 새 Claude 세션으로 연다(「최근 대화」 인용 밖의 앞 도구 결과·긴 작업 문맥이 사라진다). 리비전은 채널 하나라 한 에이전트의 채널 지시만 바꿔도 그 채널의 모든 러너 세션이 새로 시작한다. 이력을 살리는 길은 ADR 0007 「규칙이 바뀐 뒤 이어 간 세션」 절의 ⓑ′(규칙이 바뀐 뒤 첫 런에만 시스템 쪽 틀 안에 알림 — 세션 행에 「마지막으로 실은 리비전」 열이 필요하고, 의심 없이 따르는지 모델 런으로 재야 한다), 에이전트만 좁히려면 세션 행이 채널 지시의 리비전을 따로 기억해야 한다. 값을 되돌려 저장해도(A→B→A) 새로 시작한다. 채널 지시·릴레이 정책 변경이 새 세션으로 이어지는 통합 테스트는 없다(채널 프롬프트 변경만 있다 — 코드는 같은 리비전을 본다). 미룬 까닭: 새 세션은 새 규칙을 따른다는 것만 확실하고, ⓑ′ 는 모델 런이 드는 판단이다.
- **러너를 `SIGKILL` 로 죽이면 CLI 가 고아로 남아 그 턴을 끝까지 돈다** — 러너 프로세스만 죽고 CLI 가 API 스트림을 끝까지 받아 답을 세션 전사에 남긴다. 모델이면 아무도 못 볼 답에 비용이 들고, 「다시 실행」의 `resume` 요청에 채널에 없던 답이 이력으로 실린다. 덮개 닫기·서버 끊김은 러너가 `interrupt()` 하므로 해당하지 않는다. 출처: `docs/superpowers/reports/2026-09-29-claude-runner-harness-live-smoke-report.md` 「19.4 새로 찾은 것 (코드는 고치지 않았다)」. 미룬 까닭: 러너 프로세스가 갑자기 죽을 때만이다 — 사람이 두기로 정했다. 고칠 길은 CLI 를 러너와 함께 끝나게 묶거나, 다음 런 시작 때 그 세션의 남은 CLI 를 찾아 끝내기.
- ~~`runner_down` 은 이 서버 프로세스에서 붙은 적 있는 토큰만 본다~~ — 운영 사건 정리(2026-12-07)가 러너 끊김을 사건에서 뺐다(노트북을 덮으면 끊기는 것은 예상한 일이라 「최근 사건」을 덮었다). 러너 끊김은 연결 탭의 접속 점과 상태 카드의 「러너 n대 붙음」으로만 보이고, 마이그레이션 `0052_drop_runner_down_events` 가 쌓인 줄을 지웠다.
- **경로 가림이 못 알아보는 모양** — `-I/…`, `file://localhost/…`, 잘린 JSON 폴백 안 `\/`, 작업 디렉터리 밖 공백 든 경로의 꼬리, 명령 치환 바로 뒤(`$(…)/…`·`${…}/…` — 서비스 이름을 경로로 잘못 가리지 않으려 일부러), Windows 경로, 가린 키가 겹칠 때 뒤 것만 남음. 목록은 `packages/claude-runner/src/mask.ts` 머리 주석 「보지 않는 것」. 거꾸로 작업 디렉터리 밖 절대 경로는 시스템 경로도 가린다 — 활동 탭 도구 결과에서 셰뱅 `#!/bin/sh` 가 `#!<작업 디렉터리 밖>` 으로 보인다(실연). 모델은 원문을 받는다.
- **채널 규칙 틀 이스케이프의 닮은꼴 《(U+300A)** 는 `&lt;` 로 바꾸지 않는다.
- **승인 요약의 글자 이스케이프 범위** — `\p{Mn}`·`\p{Co}`·`\p{Cn}`·외톨이 서로게이트는 이스케이프하지 않는다(효과 없음 확인). 부류 이스케이프 탓에 정당한 전각 공백·NBSP·ZWNJ 도 `\u{…}` 로 보인다. 같은 줄이던 「가운데 생략에 명령을 묻을 수 있다(카드에서 전체를 볼 길이 없다)」는 이월 정리(2026-11-01)가 러너 승인 카드에 「전체 보기」를 붙여 닫았다(옛 러너는 다시 설치해야 보인다).
- **`artifact://` 이름의 공백** — SDK MCP 층이 핸들러 전에 검사해, 모델이 공백 든 이름을 인코딩하지 않으면 입력 오류다(도구 설명에 「공백은 퍼센트 인코딩」). 모델이 따르는지는 모른다 — 실연은 `post` 를 모델로 보지 않았다.
- **러너 로그에 런마다 SDK 경고 `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`(`mcp__dodok__post` 와 제어 도구 스물넷을 늘어놓는 한 줄)** — 의도한 미리 허용이라 해롭지 않다.
- **채널 규칙 변경 뒤 앞 세션 전사가 러너 머신에 남는다** — 서버는 새 UUID 를 정할 뿐 러너에 알리지 않는다(스펙 2장대로). 닫은 dodok 세션의 Claude 세션 전사도 그대로 남는다(세션은 지우지 않는다). 지우려면 러너가 SDK `deleteSession`. 결정(2026-11-01): 그대로 — 낮음(스펙 2장대로).
- **러너 설치 안내 설정 예시의 `serverUrl` 이 공개 주소 파생**(dev 에서는 웹 오리진) — 이월 「설치 스크립트가 넣는 `bridgeUrl` 은 서버 공개 주소에서 나온다」와 같은 줄기. dev 에서 그 주소로 붙으면 `/runner/attachments` 가 Vite 프록시에 없어 첨부 HTTP 만 실패할 것이다(재지 않음).
- **웹 몇 가지** — member 에게도 「중지」 버튼(역할 매트릭스상 대화는 누구나) · 390px 에서 설치 명령 `<pre>` 가 자체 가로 스크롤로 파일 이름 끝이 가려진다 · 러너 토큰 파일 경로·serverUrl 규칙이 웹에 한 번 더 적혀 있다 · `docker-deploy.md` 러너 절과 웹 설치 명령을 대조하는 테스트가 없다. 첫 항목이던 「run_error 카드가 서버 코드를 그대로 보인다」는 이월 정리(2026-11-01)가 코드를 접힌 「자세히」로 옮겨 닫았다. 결정(2026-11-01): member 「중지」는 그대로 — 대화는 누구나다. 나머지 셋은 결정 밖으로 남는다.
- **스펙 「열린 문제」** — SDK 라이선스(러너 공개 배포는 법무 판단), 계정 이메일을 문맥에서 빼는 법, 읽기 전용 Bash 자동 허용의 경계·`PreToolUse` 훅, 서버 호스트 안 러너. 미룬 까닭: 이번 범위 밖.
- **사람이 볼 것** — 실제 러너 머신에서 `npm install -g` 부터 로그인·실행까지(`docker-deploy.md` 「러너 설치」).
- **러너 로거 연결(`main.ts`)을 잠그는 시험이 없다** — `packages/claude-runner/src/main.ts` 가 `createClaudeDriver` 에 `logger` 를 넘기는 줄을 빼도 claude-runner 시험이 모두 통과한다(`run.test.ts` 는 `ctx.log` 를 직접 넘긴다). 그래서 세션 길 로그(`dodok-runner: 실행 <runId> 세션 resume|새로 열기`)는 실연 때 눈으로 본다(`docs/guides/live-smoke.md`). 고칠 길: `drivers/claude/index.ts` 에서 `opts.logger` 가 `ctx.log` 로 가는 시험 하나.
- **`activity.test.tsx` 의 tiptap 플레이크 고침은 구분력이 없다** — `afterEach` 가 `cleanup()` 뒤 한 틱(5ms)을 넘겨 `Editor.destroy` 가 환경 해체 전에 돌게 했지만, 「window is not defined」는 단독으로 재현되지 않는 부하 플레이크라 되돌려 실패하는 시험이 없다(근거는 `Editor.prototype.destroy` 스파이 탐침). 다시 보이면 이월 정리(2026-10-31)가 지운 「테스트 빈틈 몇」의 그 항목을 실패 줄과 함께 되살린다.

**멀티 Gateway(2026-10-05)** — 스펙 `docs/superpowers/specs/2026-10-04-multi-gateway-design.md` 「열린 문제」·「구현과 맞춘 것」 장.

- **같은 id 를 이름 그대로 가져온 두 에이전트가 채널 메시지 작성자에서 갈리지 않는다** — 둘 다 이름이 `main` 이고, 핸들·Gateway 는 멘션 칩·에이전트 화면·채널 설정·운영 「에이전트별」 표에만 보인다(운영 표는 이월 정리 2026-11-01 이 이름 옆에 `@핸들 · Gateway 이름` 을 붙였다). 고칠 길: 가져오기에서 이름 겹침 경고. 출처: `docs/superpowers/reports/2026-10-05-multi-gateway-live-smoke-report.md`. 결정(2026-11-01): 이름 겹침 경고는 결정 밖으로 남는다 — 결정은 운영 표만 골랐다.
- **옮기기로 닫힌 대기 런의 카드가 일반 문구다** — 「@<에이전트> 실행이 실패했습니다: ADAPTER_UNAVAILABLE」. 「옮겨서 닫힘」을 가를 사유 코드가 서버에 없다. 출처: t4 리뷰 m3·t7 판단. 결정(2026-11-01): 미룬다.
- **끊긴(켜진) Gateway 의 에이전트를 멘션하면 120초 「대기 중」 뒤에야 실패한다** — 인바운드 제한시간 그대로다. 꺼진 Gateway 는 곧바로 실패한다. 출처: t10 실연.
- **연결 점 「모두 끊김 빨강」은 거의 나오지 않는다** — 끊긴 켜진 Gateway 는 `reconnecting` 이라 노랑이다(스펙 「구현과 맞춘 것」 판정 S1 — 배너가 함께 뜬다). 빨강을 보이려면 「붙은 것 0」의 기준을 다시 정해야 한다.
- **스펙 「열린 문제」** — 사람마다 자기 Gateway(`owner_user_id`), 한 Gateway 를 dodok 서버 여러 곳에, Gateway 공유 토큰 암호화, 다른 에이전트 러너. 미룬 까닭: 이번 범위 밖.
- **`dev:fake` 고정 Gateway 안내 문구에 시험이 없다** — `apps/server/scripts/dev-fake.ts` 의 안내(끈 Gateway·폐기한 고정 토큰)를 바꿔도 `dev-fake.test.ts` 가 초록이다.

**채널 보관·멤버 비활성화(2026-10-06)** — 스펙 `docs/superpowers/specs/2026-10-06-channel-archive-member-deactivate-design.md` 「열린 문제」·「구현과 맞춘 것」 장.

- **비활성화한 사람의 「작성 중…」 표시가 다른 탭에 약 5초 남는다** — 끊기기 직전에 보낸 typing 이 만료될 때까지다. 출처: t4 리뷰 관찰.
- **관리자가 초대를 만들 때는 비활성 멤버의 이메일인지 알 수 없다** — 초대 링크에 이메일이 없어 409 는 수락 때 난다. 미리 막으려면 초대 만들기에 이메일 칸이 필요하다. 출처: t2 보고서·조율자 판정. 결정(2026-11-01): 미룬다.
- **스펙 「열린 문제」** — 채널 영구 삭제(메시지·첨부·FTS 정리), 계정 데이터 삭제 요청, 기본 채널(보관할 수 없는 채널). 미룬 까닭: 이번 범위 밖.

**읽지 않음(2026-10-06)** — 스펙 `docs/superpowers/specs/2026-10-05-unread-design.md` 「열린 문제」·「구현과 맞춘 것」 장.

- **서버 `conversation.read` 가 세션 하나의 그 위치 뒤에 온 activity 까지 지운다** — 다른 기기가 그 세션을 N 까지 읽는 사이 그 세션에 N+1 이 와 있었으면 이 탭은 N+1 을 굵게·배지로 보이지 않는다(다음 재연결 스냅숏에서 바로잡힌다). 출처: t3 보고 「알고 남긴 것」. 미룬 까닭: 「틀린 배지보다 없는 배지」 쪽 오차이고, 읽은 기기가 끝을 보고 있으면 곧 N+1 도 읽음이 된다. 고칠 길: 스토어 항목이 읽음 위치 뒤에 받은 activity 의 최상위·멘션 여부를 들고, 서버 read 가 그 위치 뒤의 것은 남긴다. 결정(2026-11-01): 그대로 — 규모가 커지면 다시 본다.
- **배너 진입 기존 사례 하나에 단계가 더해졌다** — `MessageList.test.tsx` 「…구분선이 생겨도 보던 자리를 끌고 가지 않는다」가 이제 첫 루트 가운데에서 시작해 「받은 창 끝까지 내리는」 단계를 넣었다(단언은 같다). 그 사례를 다시 손볼 때 이 단계의 까닭을 본다.

**리액션(2026-10-07)** — 스펙 `docs/superpowers/specs/2026-10-05-reactions-design.md` 「열린 문제」·「구현과 맞춘 것」 장.

- **러너 대기열에서 시작 전에 중지된 런의 반응은 다시 실리지 않는다** — 러너가 `queued: true` 로 받으면 받아들여진 것이라 커서가 오른다. 출처: t2 리뷰 볼 것 2(변이 F), t2 수정 보고(단위 테스트로 지금 동작을 잠갔다). 미룬 까닭: 스펙 「받아들여졌을 때」의 정의 그대로이고 OpenClaw 의 ack 뒤 중지와 같은 꼴이다. 고칠 길: 러너 런은 커서 올리기를 러너의 시작 신호(`RUN_STARTED`) 뒤로 미룬다(`apps/server/src/modules/runs/orchestrator.ts` 의 받아들여진 경로). 결정(2026-11-01): 그대로 — 스펙 정의 그대로이고, 실사용에서 보이면 다시 본다.
- **반응 블록만으로는 어느 메시지인지 가리지 못할 수 있다** — 블록에 메시지 id·시각이 없어, 같은 짧은 답(「완료했습니다」 등)이 이어지면 인용이 같다. 본문이 없는 메시지(카드·파일만)는 `""` 로 실린다. 출처: t5 실연 「새로 찾은 것」, t1 리뷰 「스펙 쪽에 남길 질문」(스펙 「구현과 맞춘 것」 장의 판정 — 지금은 그대로). 미룬 까닭: 실제 답은 글이 달라 드물고, 바꾸면 두 어댑터의 문구(`formatReactionFacts`)와 에이전트 가이드가 함께 바뀐다. 고칠 길: 줄에 그 메시지의 `[HH:MM]`(「최근 대화」와 같은 표기 — 워크스페이스 시간대, `시각 기준:` 줄)을 붙이고, 빈 본문은 `apps/server/src/modules/runs/context.ts` 의 첨부 자리표시(`[이미지 N장]`·`[파일: 이름]`)와 같은 꼴(`[카드]` 등)로 — `InboundReaction` 에 필드를 더하면 옛 플러그인은 버린다. 결정(2026-11-01): 그대로 — 스펙 정의 그대로다(필드를 더하면 옛 플러그인을 버린다).
- **관찰 둘** — Radix 메뉴의 ↑·↓·Home·End 초점 이동은 한 틱 미뤄지고(`setTimeout`) ←·→(`moveAcross`)는 곧바로라, 같은 틱 안에 섞어 누르면 차례가 틀어진다 — 사람 속도(키 사이 수십 ms)에서는 맞게 움직였다(t5 브라우저). 루트 `pnpm test` 한 번에서 서버 32건이 실패하고 다시 돌리면 재현되지 않은 적이 있다 — 원인 모름, 실패가 나면 vitest 의 `FAIL` 줄과 오류를 옮겨 적는다(서버 테스트 로그의 `violates contract` 는 의도된 로그다 — t3 보고·t3 리뷰 「플레이크 조사」). 미룬 까닭: 둘 다 재현·영향이 없다. 고칠 길: 앞의 것은 `moveAcross` 도 같은 꼴로 미루면 되고, 뒤의 것은 다시 나면 그 `FAIL` 줄로 원인을 본다.

**자동화(2026-10-07)** — 스펙 `docs/superpowers/specs/2026-10-05-automations-design.md` 「열린 문제」·「구현과 맞춘 것」 장.

- **member 의 검색 결과에는 자동화 이름이 없고, 메시지의 자동화 이름은 받은 때의 것이다** — 메시지 하이드레이션이 자동화 글에 `automationName` 을 붙여 member 도 「⚙ 자동화 · <이름>」을 보지만(이월 정리 2026-11-01 — 「member 의 화면에는 자동화 이름이 없다(PA6)」를 닫았다), 검색 결과(`SearchHit`)에는 그 필드가 없어 member 의 결과 줄은 「⚙ 자동화」로 남는다. 또 이름을 바꿔도 메시지 갱신을 팬아웃하지 않아 member 의 캐시 메시지는 새로 불러온 뒤에야 새 이름이다(admin 은 목록 우선이라 곧바로). 고칠 길: `SearchHit` 에 `automationName`, 이름 바뀜은 아래 「다른 탭에서 자동화 이름을 바꾸면」 줄의 wire 이벤트와 함께.
- **자동화 목록 정렬** — 목록은 만든 차례뿐이다(이름·다음 실행·채널로 정렬·묶기 없음). 출처: t3 보고 2장(「만든 차례」). 미룬 까닭: 자동화 수가 적은 동안은 문제가 없다. 고칠 길: `features/automations/AutomationsPage.tsx` 에 정렬 선택, 또는 서버 `listAutomations` 의 `orderBy`.
- **다른 탭에서 자동화 이름을 바꾸면 이 탭의 작성자 표시가 옛 이름으로 남는다** — 웹은 탭이 다시 보일 때(`visibilitychange` → visible) 자동화 글이 보이면 목록을 다시 받는다(이월 정리 2026-10-31). 같은 탭을 보고만 있는 동안은 옛 이름이다 — 이름 바뀜 wire 이벤트가 없다. 출처: t4 리뷰 m2. 고칠 길: 자동화 이름 바뀜 wire 이벤트. 같은 「웹의 작은 것 셋」 줄의 @ 후보 `maxLength`·운영 상태 조회 실패 문구는 이월 정리가 닫았다.
- **「지금 실행」의 누름 무시가 시험으로 잠기지 않았다** — `AutomationsPage.tsx` 의 `onClick` 안 `if (!run.isPending)` 을 지워도 automations 시험이 통과한다(사례는 `aria-disabled`·`toBeEnabled()` 만 잰다 — 켜기 스위치 쪽은 잠겼다). 고칠 길: 진행 중에 한 번 더 눌러 POST 가 한 번인지 세는 단언.
- **`ConfirmDialog` 의 같은 틱 가드는 타이머 순서에 기댄다** — 누른 뒤 `setTimeout(0)` 안에서 진행 중이 아니면 가드를 푼다. react-query 의 진행 알림이 그보다 먼저 그려진다는 전제이고, 어긋나면 두 번째 누름이 한 틱 뒤 다시 통한다. 지금 호출자(삭제·보관·제거)에서는 실패하지 않았고 이중 DELETE 시험이 이 순서를 잠근다.
- **`ops/routes.ts` 가 `rescheduleAll` 에 `request.log` 를 넘기는지 시험이 없다** — noop 로거로 바꿔도 `automations.routes.test.ts` 가 초록이다(200·설정 저장·null 만 본다). 고칠 길: 라우트 시험에서 로거 spy 로 warn 한 줄 단언.
- **셀 수 없는 예약이 멈춘 것을 사람이 볼 길이 warn 로그뿐이다** — 시간대를 바꿀 때 `rescheduleAll` 은 그 예약을 null 로 두고 warn 만 남긴다(운영 사건·응답 필드 없음 — 틱의 `markFailed` 와 다르다). 설정 화면에는 「다음 실행 없음」으로만 보인다.

**네이티브 푸시(서버, 2026-10-12)** — 스펙 `docs/superpowers/specs/2026-10-06-native-push-design.md` 「열린 문제」·「구현과 맞춘 것」 장.

- **중앙 푸시 중계는 없다** — 설정 자리 `PUSH_RELAY_URL` 은 0.2.0 에서 지웠다(값이 있으면 경고만 한다). 스토어 공개 앱으로 가는 날 구현하려면 서버 → 중계는 「기기 토큰 + 최소 페이로드」만 보내야 하고 중계 인증·남용 방지가 필요하다. 출처: 스펙 「열린 문제」. 미룬 까닭: 지금 배포는 「직접 빌드한 앱」이라 배포자가 자기 Apple·Firebase 계정으로 보낸다(로드맵 결정 2).
- **실제 APNs·FCM 로 나가는 발송은 사람이 한 번 봐야 한다** — 자동 테스트는 로컬 가짜 서버뿐이라 자격 증명이 맞는지·`sandbox`/`production` 이 빌드와 맞는지·알림이 기기에 뜨는지는 안 잰다. 절차는 `docs/guides/live-smoke.md` 「네이티브 푸시 손 확인」 절, 결과는 `docs/guides/docker-deploy.md` 「사람이 한 번 따라 한 결과」 의 「네이티브 푸시」 줄. 닫히는 때: 자격 증명과 기기 토큰이 생기는 모바일 하위 프로젝트.
- **앱이 토큰을 등록하는 흐름은 서버 밖이다** — 서버는 등록·해제·능력 API 까지다. 로그인 뒤 토큰을 받아 `POST /api/v1/push/devices` 로 올리고 로그아웃에 `DELETE` 하는 흐름, 앱 웹뷰에서 웹 푸시 구독 UI 를 숨기고 「앱 알림」 상태를 보이는 것, 「이 기기에 푸시가 켜져 있으면 탭 안 승인 알림은 쉰다」를 앱에도 적용하는 것은 모바일 하위 프로젝트(앱 태스크)가 한다. 세션당 기기 한 행(PN5)은 그 앱이 세션 토큰을 기기 전용 저장소에 둔다는 전제다.
- **알림 동작 버튼·배지 수는 없다** — 승인 허용·거절·빠른 답장(APNs 카테고리·FCM 액션)과 앱 아이콘 배지(APNs `badge` 를 안 읽음 수로 채우는 것 — 읽지 않음의 합계가 필요하다). 출처: 로드맵 「범위 밖」·스펙 「열린 문제」.

**제어 MCP(2026-10-13)** — 스펙 `docs/superpowers/specs/2026-10-06-control-mcp-design.md` 「열린 문제」·「구현과 맞춘 것」 장.

- **브리지 `control.call` 에는 프레임 버킷이 없다** — 틀린 runId 를 되풀이하는 플러그인은 호출마다 기본 키 조회 하나를 버킷 없이 일으킨다(맞는 runId 는 제어 서비스의 주체별 60/분이 막는다). `/bridge` 에 원래 프레임 버킷이 없어(`outbound.message` 도 무제한) 함께 다룬다. 출처: t4 판단 6, t4 리뷰 L3. 결정(2026-11-01): 그대로 — 낮음.
- **플러그인 소켓이 끊긴 사이 카드를 허용하면 실행되고 에이전트는 「결과를 모릅니다」를 받는다** — 브리지 끊김은 런을 끝내지 않아 카드가 열린 채다. 「결과를 모른다」 문구(되풀이하지 말라)가 두 번째 카드를 막는 유일한 장치이고, 실제 모델이 그 문구를 따르는지는 모른다. 끊김은 실연에서 재지 않았다. 출처: t4 리뷰 L2, t5 보고 「끊김·타임아웃 결과 문구」.
- **OpenClaw claude-cli 런의 MCP 도구 대기 상한** — 약 6분 반(300~330초에 전송 오류, 90초 뒤 `transport dropped mid-call … was lost`)에 끊기는 것은 그대로이고, 실연의 진짜 CLI 2.1.283·Gateway 9.5 에서 쟀다(`docs/superpowers/reports/2026-10-13-control-mcp-live-smoke-report.md` 「25.2 합격 기준」 6). **OpenClaw 경로의 확인 카드는 5분으로 줄여 도구가 「만료」를 깨끗이 받게 했다**(`CONTROL_CONFIRM_TTL_BRIDGE_MS`, 스펙 「구현과 맞춘 것」 「통로」). 남은 것: 전송 오류가 생기는 자리(loopback `node:http` 서버 `requestTimeout` 300초인지, CLI 의 HTTP 클라이언트인지)를 가려 upstream 에 내면 카드를 10분으로 되돌릴 수 있다. Gateway 호스트의 claude 판이 바뀌면 다시 잰다 — 5분 카드를 실제로 두고 `EXPIRED` 를 받는 모습은 실연에서 재지 않았다(단위·통합 테스트만). 출처: t5 리뷰 R2, t7 실연·수정.
- **`hookContext.runId` 가 없으면 플러그인은 대조 없이 보낸다** — 9.5 에서는 오고 상관관계 `providerRunId` 와 같았다(실연 기준 4). 「없으면 거절」로 조일지는 원격 Gateway 판을 본 뒤 정한다(9.4 dist 코드도 싣는다 — t5 리뷰). 출처: t5 리뷰 R1, t5 수정 보고.
- **새 채널에 에이전트를 넣은 직후의 멘션이 `ADAPTER_ERROR:INTERNAL`(`PreparedModelCatalogConfigReplacedError`)로 실패할 수 있다** — 9.5 실연에서 0.1초 뒤 보낸 멘션 한 번. 채널 프롬프트 동기화의 설정 쓰기와 런 준비가 겹친 것으로 보인다. 다시 보내면 된다(「다시 실행」 카드가 남는다). 출처: t7 실연 「새로 찾은 것」.
- **Claude Code 2.1.296 이 연결마다 `server/discover`(프로토콜 2026-07-28)를 먼저 보내 400 을 받는다** — SDK 1.30.0 이 모르는 요청이라 클라이언트가 `initialize` 로 물러선다. 동작은 맞고 요청 로그에 400 이 한 줄씩 남는다. SDK 를 올리면 사라질 수 있다(정확 핀 — 올릴 때 `bundle:smoke` 의 `/mcp` 단계). 출처: t7 바깥 손 확인.
- **openclaw-adapter 테스트가 한 번 간헐 실패했다** — 루트 `pnpm test --force` 한 번에 1건 실패, 단독 2회·전체 재실행은 통과(태스크 5 수정, 그 변경과 무관한 패키지). 테스트 이름을 남기지 못했다. 태스크 7 의 루트 `pnpm test --force` 두 번에서는 재현되지 않았다(321 통과). 재현되면 이름과 함께 여기에 적는다.
- **웹 서비스 워커의 `NAVIGATION_DENYLIST` 에 `/mcp` 가 없다** — `apps/web/src/pwa/sw-logic.ts`. 서버는 `/mcp`·`/mcp/` 의 탐색(GET)을 404 JSON 으로 답하지만(`apps/server/src/http/web-static.ts`), 서비스 워커가 설치된 브라우저에서 주소창으로 `/mcp` 를 열면 index.html(SPA)로 가로채인다. 바깥 MCP 클라이언트의 POST 는 탐색이 아니라 영향이 없다. 고칠 길: 목록에 `/^\/mcp(\/|\?|$)/` 를 더하고 `sw-logic.test.ts` 「NAVIGATION_DENYLIST」에 사례를 더한다.

**채널 세션(2026-10-26)** — 스펙 `docs/superpowers/specs/2026-10-25-channel-sessions-design.md` 「구현과 맞춘 것」 장.

- **`DEFAULT_GATEWAY_SCOPES` 의 `operator.admin`** — `packages/openclaw-adapter/src/gateway/client.ts`. 그 스코프를 요청한 까닭이던 「새 대화」(`sessions.reset`)를 걷어, 어댑터가 부르는 메서드(`chat.abort`·`agents.list`·`sessions.messages.subscribe`·`approval.resolve`) 가운데 admin 이 필요한 것이 확인되지 않는다. 빼면 페어링된 디바이스의 스코프가 달라져 원격 Gateway 에서 다시 승인이 필요할 수 있고, Gateway 는 **없는 메서드도** `MISSING_SCOPE operator.admin` 으로 답하므로(ADR 0001) admin 을 빼면 「메서드가 없다」와 「권한이 없다」를 더 가르기 어렵다 — 빼기 전에 `originating*`(ADR 0003)과 스코프 표를 실물 Gateway 에서 다시 잰다. 출처: t2 보고 6장 3·t2 리뷰.
- **읽지 않음 스냅숏·사이드바 합이 세션 수에 비례해 커진다** — `unreadFor` 는 보관 안 한 채널의 모든 대화(닫힌 것 포함)를 싣고, 웹 `useChannelUnread` 는 사이드바 줄마다 `byConversation` 전체를 돈다. 세션이 수천을 넘으면 느려질 수 있다. 고칠 길: 채널별 합을 store 에 함께 들고 갱신 때 그 채널만 다시 세고, 닫혔고 다 읽은 대화를 스냅숏에서 뺄지 판단. 출처: t7 리뷰 낮음 4. 결정(2026-11-01): 그대로 — 규모가 커지면 다시 본다.
- **「새 메시지」 배너 경계** — 세션의 첫 안 읽은 글이 불러온 가장 옛 글 그 자체이고 그 앞 빈틈이 다른 세션 몫이면 배너만 뜨고 구분선이 없다(처음 쪽 50개가 정확히 안 읽은 글 50개일 때만, 누르면 바르게 간다). 고치려면 「그 세션에서 가장 옛 글 바로 앞 글의 seq」가 필요하다(쪽 응답에 싣거나 `afterSeq` 한 건 조회). 출처: t8 리뷰 L3. 결정(2026-11-01): 그대로 — 규모가 커지면 다시 본다. 같은 배너의 「페이지 경계가 우연히 맞으면」은 이월 정리(2026-11-01)가 닫았다 — 다른 경계다.
- **사이드바 채널 링크는 최근 활동 세션으로 간다** — 멘션 배지가 다른 세션에 있으면 세션 목록에서 찾아가야 한다(스펙 「웹」 장대로). 안 읽은·멘션 세션으로 보낼지는 판단 거리. 출처: t8 보고 3장, t7 보고 6장. 결정(2026-11-01): 미룬다 — 스펙대로다.
- **새 세션 창에 제목 칸이 없다** — 스펙 4.1 의 「제목 칸은 선택」과 달리 웹은 `newConversation: {}` 로 보내 자동 제목을 쓰고, 이름은 만든 뒤 머리에서 바꾼다(계약 `NewConversation.title` 은 있다). 출처: t9 문서 대조. 결정(2026-11-01): 미룬다.
- **결과 불명인 새 세션 첫 글을 「삭제」하면 표지도 지운다** — 그 글이 실제로 저장됐다면 다음 글이 둘째 세션을 만든다(사람이 지우기를 고른 경우만). 출처: t5 수정 보고 4장.
- **채널 안 에이전트의 읽기 범위는 채널 단위다** — 같은 채널의 다른 세션·다른 채널을 `read_messages`·`search_messages` 로 읽는다(스펙이 막는 것은 보내기뿐). DM 은 따로 막는다 — 채널 안 에이전트는 일반 채널 + 그 런의 DM 하나만 읽고, 시킨 사람 본인이 쓴 트리거 글이 링크한 DM 대화는 그 런에서 그 대화 하나만 더 읽는다(`auth/channel-access.ts readableChannelSqlFor`·`readableConversationSqlFor`, 아래 「에이전트 DM」, 2026-11-27 판정). 출처: t7 보고 「읽기 범위」. 결정(2026-11-01): 제품 판단으로 따로 — 세션 격리 결정이 필요하다.
- **실물로 못 본 것** — 실제 모델(진짜 claude 세션 전사·`--resume`)로 두 세션이 섞이지 않는지, 원격 Gateway 판에서 「이전 대화」가 같은 키로 이어지는지(`docs/superpowers/reports/2026-10-26-channel-sessions-live-smoke-report.md` 「26.5 사람이 볼 것」).

**에이전트 DM(2026-10-27)** — 스펙 `docs/superpowers/specs/2026-10-25-agent-dm-design.md` 「구현과 맞춘 것」 장.

- **러너 DM 틀을 모델이 따르는지 모른다** — DM 틀은 ADR 0007 채널 틀의 셋째 요소(「대화 상대가 쓴 글이 아니다」)를 「주인이 설정 화면에서 정해 둔 설정 — 채팅 글은 설정을 바꾸지 않는다」로 바꿨다(지시를 대화 상대인 주인이 쓴다). 모델이 그 지시를 주입으로 읽지 않고 따르는지는 모델 런으로 보지 않았다 — 실연(`docs/superpowers/reports/2026-10-27-agent-dm-live-smoke-report.md`)은 요청에 실리는 자리·글까지. 출처: t4 추가 보고 1장.
- **OpenClaw 는 주인이 아닌 사람의 DM·그룹 DM 을 그룹 채널로 모델에게 소개한다** — Gateway 주인의 1:1 DM 은 `direct` 로 넘기게 됐다(2026-11-27, 위 「다음 순서」 ② 완료 줄). 남은 것: Gateway 주인이 아닌 사람(「DM 허용」 「모두」로 연 member)의 DM 과 그룹 DM 은 지금처럼 `chat_type: "channel"`·「You are in a Dodok channel」·「Activation: trigger-only …」를 받는다 — 앞은 `direct` 면 에이전트의 `MEMORY.md` 가 실려 일부러 두었고, 그룹 DM 은 `group` 으로 바꿔도 trigger-only·「mostly lurk」가 그대로라 이득이 작아 미뤘다(스파이크 5.2). DM 이라는 사실은 dodok 헤더의 DM·그룹 DM 줄로 간다. 모델이 어느 꼴을 어떻게 읽는지는 모델 런으로 보지 않았다. 주인이 바뀐 DM(Gateway 를 다른 사람 것으로 옮김)은 다음 턴부터 kind 가 바뀌고, 플러그인이 다시 뜬 뒤 첫 인바운드 전 아웃바운드 경로의 chatType 은 `channel` 이다(세션 키는 같다). 출처: t7 실연, `docs/superpowers/reports/2026-11-27-dm-direct-live-smoke-report.md`.
- **이어 감으로 보았는데 Claude CLI 세션이 새로 열린 턴은 앞 글을 인용으로 못 본다** — 플러그인은 OpenClaw `sessionId`·`lifecycleRevision`·`compactionCount`·리셋 정책으로 「이어 감」을 가르지만, claude-cli 런타임은 같은 OpenClaw 세션에서도 CLI 세션을 새로 열 수 있다(`missing-transcript`·`orphaned-tool-use`·시스템 프롬프트 드리프트 — Gateway 로그 `cli session reset`). 그 턴의 최근 대화는 지난 턴 뒤 새 글뿐이고, 코어가 붙이는 틈 안내(`sessions_history` 로 읽으라)에 기댄다. 진짜 claude 는 전사를 남겨 `--resume` 으로 이으므로 드문 경우로 보고 미뤘다. 모델이 `(지난 턴 뒤)` 블록을 어떻게 읽는지, `/new`·컴팩션을 실물로 일으킨 것, 러너 resume 의 런 0회 하네스는 보지 않았다. CLI 세션 바인딩(`claudeCliSessionId`·`cliSessionBindings`)을 세대에 넣지 못한 까닭: 그 값은 런 결과를 정산할 때 쓰여(핀 SDK `dist/run-entry-cli-*.mjs` settleResult → `persistCliSessionBindingResult`) 런 시작 때는 앞 턴 값이다 — 고칠 길은 런이 끝난 뒤(정본 deliver 때) 바인딩을 다시 읽어 세대를 고쳐 적고, 다음 전달에서 바뀌었으면 전부 싣는 것(그래도 리셋이 일어난 그 턴 자체는 못 잡는다). 출처: `docs/superpowers/reports/2026-11-27-context-dedup-report.md` 6.
- **자기 글 거름이 이 세션 전사에 없는 자기 글도 뺀다** — 이어 가는 세션이면 shared `formatConversationBlock` 이 `author.type === "agent"` 이고 핸들이 자기인 글을 늘 뺀다. 핸들은 워크스페이스 안 유일이라 다른 에이전트 글은 남지만, OpenClaw `message` 툴로 **다른 대화에서** 이 대화로 보낸 자기 글은 이 세션 전사에 없을 수 있다(delivery-mirror 가 대상 세션 전사에 넣는지 확인 못 함). 드물고 그 글은 보낸 쪽 세션에는 있어 미뤘다. 고칠 길: 서버가 그 글을 낸 런의 세션 키를 함께 실어(또는 「이 세션 런이 낸 글」 표지) 받는 쪽이 같은 세션의 자기 글만 빼게 한다. 출처: `docs/superpowers/reports/2026-11-27-context-dedup-report.md` 8(리뷰 L2).
- **에이전트를 옮기는 순간 시작 전이던 런이 커서를 다시 올릴 수 있다(OpenClaw 만)** — 서버는 `delivered_up_to` 후보를 dispatch 때 런에 들고 있다가 시작 전이에서 적용한다(`apps/server/src/modules/runs/orchestrator.ts`). `moveAgentGateway` 가 DB 의 커서만 비우므로, 옮기기 전에 옛 Gateway 로 보낸 런이 그 뒤에 시작되면 커서가 다시 선다 — 예전에 머물던 Gateway 로 돌아간 다음 턴이 그 사이 글을 뺄 수 있다. 런이 플러그인을 기다리는 동안 옮겨야 일어나서 미뤘다. 고칠 길: 후보를 적용할 때 런의 `connection_id` 가 에이전트의 지금 연결과 다르면 버린다 + `moveAgentGateway` 로 재현하는 시험.
- **러너가 재시작하면 컴팩션 표지를 잊는다** — 러너는 `compact_boundary`·`/compact` 를 본 세션의 다음 턴을 「전부 싣기」로 보는데, 그 표지가 드라이버 메모리(`packages/claude-runner/src/drivers/claude/index.ts`)에만 있다. 컴팩션 직후 러너가 재시작하면 resume 한 세션이 「이어 감」으로 보여 요약만 남은 세션에 새 글만 간다. 재시작이 컴팩션 직후에 끼는 경우뿐이라 미뤘다. 고칠 길: resume 전에 전사 jsonl 의 마지막 사람 글 뒤에 `compact_boundary` 가 있는지 보거나, 표지를 러너 상태 디렉터리에 남긴다. 출처: `docs/superpowers/reports/2026-11-27-context-dedup-report.md` 8 M1.
- **`RUN_STARTED` 의 `providerRunId` 가 비는 런이 있다(판정 못 함)** — 실연에서 일반 채널의 첫 OpenClaw 런에는 런 id 와 같은 값이, 그 뒤 OpenClaw 런 다섯(모두 DM)에는 빈 값이 왔다(러너 런은 늘 찼다). 런은 모두 `done`·`finalSource=plugin` 이고 정본이 붙었다. DM 때문인지 「Gateway 의 둘째 런부터」인지 그 순서로는 가르지 못했다 — 같은 Gateway 에서 일반 채널 런을 둘 잇달아 돌려 견준다. 출처: t7 실연(`docs/superpowers/reports/2026-10-27-agent-dm-live-smoke-report.md` 「27.4 새로 찾은 것 (코드는 고치지 않았다)」).
- **`correlate` 의 `ours` 는 `connection_id` 가 null 인 옛 런(0012 이전)을 통과시킨다** — 그런 런이 열려 있으면 다른 Gateway 의 같은 id 가 붙을 수 있다(사실상 없음 — 열린 옛 런). 출처: t4 재리뷰 N1.
- **replyTo 갈래는 지금의 묶임을 본다** — 러너 에이전트를 다시 묶은 뒤 runId·세션 키 없이 replyTo 만 오는 정본은 붙지 않는다(플러그인·러너는 늘 runId 를 싣는다 — 실제 영향 없음). 출처: t4 재리뷰 N2.
- **⌘K 결과로 가기에서, 좁은 화면 스레드 시트 안의 다른 링크·단추로 옮긴 초점은 도착한 답글이 가져간다** — 결과로 가기 뒤 초점은 그 메시지 행으로 가고, 도착 전에 사람이 옮긴 초점은 뺏지 않는다(이월 정리 2026-11-01 — 「⌘K 결과로 가기 뒤 초점이 검색을 열기 전 자리로 간다」를 닫았다). 다만 좁은 화면에서는 스레드 패널이 시트(Radix Dialog)라 열리며 탭 머리 링크에 초점을 주므로, 「이 목록을 품은 시트 안이고 입력 칸이 아니면 가져와도 된다」로 넓혔다 — 그래서 around 를 받는 사이 시트 안의 다른 링크·단추로 옮긴 초점도 가져간다(입력 칸만 지킨다). 자리 `apps/web/src/features/messages/MessageList.tsx` 의 `focusIsFree`.
- **`search.test.tsx` 가 부하에서 흔들린다** — 혼자 돌려도 load 60~100 이면 `openWith` 의 `screen.findByTestId("app-shell")`(기본 1초 기다림)나 첫 시험 5초 타임아웃에서 실패하고, 다시 돌리면 통과한다. 「답글 결과」 사례의 `data-highlighted` 단언(강조 2초 — `HIGHLIGHT_MS`)도 load 94 에서 한 번 실패했다(혼자 두 번 다시 돌려 통과). 단언 순서는 채널 루트 강조 → 패널 답글 강조 → 초점으로 고쳐 두었다. 고칠 길: `openWith` 의 첫 렌더 기다림을 늘리거나 강조를 가짜 시계로 잰다.
- **390px 사이드바 시트의 DM 절이 실제로 스크롤되는지는 못 봤다** — DM 5줄이 390×500 안에 다 들어가 넘침을 못 만들었다. DM nav 가 채널 nav 와 같은 스크롤 상자 안인 것만 확인했다. 출처: t6 보고 3장.
- **실물로 못 본 것** — 실제 모델로 DM 의 헤더·DM 틀을 어떻게 읽는지(위 첫 두 줄), 원격 Gateway 판의 DM(`docs/superpowers/reports/2026-10-27-agent-dm-live-smoke-report.md` 「27.5 사람이 볼 것」).
- **세션 목록이 자정 갱신(`useToday`)을 쓰는지는 시험 밖이다** — 훅은 가짜 시계 시험이 잠갔지만 `ConversationList` 가 `useToday()` 값을 `groupByDate` 로 넘기는 줄을 빼도 초록이다. 고칠 길: 훅을 쓰지 않으면 실패하는 목록 시험 하나.

**러너 일반화(2026-10-30)** — 스펙 `docs/superpowers/specs/2026-10-25-runner-generalization-design.md` 「구현과 맞춘 것」·「열린 문제·후속」 장.

- **REST 로 넣은 러너 에이전트의 `disallowedTools` 는 화면 어디에도 보이지 않는다** — 만들기·고치기에 칸이 없다(서버 기본 `[]`). 출처: t5 보고 3장 6. 결정(2026-11-01): 미룬다 — REST 로만 넣는 값이다.
- **서버는 러너가 보낸 글을 다시 가리지 않는다** — `run.error.message`·도구 인자·루트 라벨·프로그램 사유의 호스트 경로 가림은 러너 sink 한 겹이다. 출처: t3 리뷰 L4. 결정(2026-11-01): 그대로 — 위 「사람이 채팅에 쓴 호스트 경로」와 같은 까닭(러너 sink 한 겹과 문서 경고로 둔다).
- **`serverSessionIds` 없는 프로그램의 런이 옮기는 순간 옛 러너에서 돌면** 늦은 `run.session` 이 옮기기가 비운 세션 칸을 다시 채운다 — 이번 드라이버는 해당 없음, 다음 드라이버 때. 출처: 태스크 4 리뷰.
- **JSON 도구 인자의 경로 키 값이 `<작업 디렉터리>/~/…` 이면** sink 의 두 번째 가림이 드라이버가 가린 `~/` 를 「밖」 표지로 바꾼다(활동 탭 표시만 — 경로는 새지 않는다). 출처: t2 재리뷰 N1.
- **옛 러너 에이전트의 핸들은 보관된 그 에이전트가 쥔다** — 0031 이 보관한 에이전트의 핸들(`coder` 등)로 새 러너 에이전트를 만들 수 없고 화면에 핸들 바꾸기가 없다(REST `PATCH /agents/:id { handle }` 는 된다). 출처: t7 문서 작업. 결정(2026-11-01): 미룬다 — REST 로 된다.
- **러너 상세의 로그인 상태는 로그인한 머신에서도 「로그인 모름」이다** — Claude Code 드라이버의 `detect` 가 자격 증명을 읽지 않고 로그인 디렉터리가 있으면 `unknown` 이다(없으면 「로그인 안 됨」). 출처: t7 실연(`docs/superpowers/reports/2026-10-30-runner-generalization-live-smoke-report.md` 「28.3 새로 찾은 것 (코드는 고치지 않았다)」).
- **실물로 못 본 것** — 실제 모델이 `<agent-instructions>` 틀을 따르는지, 실제 로그인 머신의 hello `auth`, 원격 서버에서의 러너 상세(그때는 「러너」 탭 — 실연은 로컬 서버 소스 실행).
- **러너 npm 배포(2026-11-01) — 패키지 이름이 `@dodok/runner` 다.** 0.1.0 은 로컬에서 올렸고 다음 판부터 `runner-v*` 태그의 trusted publisher 로 올린다(`docs/guides/runner-release.md`). `engines.node >=22` 는 번들 target 에 맞춘 값이고 Node 22 에서 돌려 본 적은 없다. 연결 페이지·`/llms.txt` 의 러너 설치는 npm 이 기본이다(2026-11-01 사용자 결정) — 연결 페이지 「설치」 1단계가 `npm i -g @dodok/runner` 이고 서버가 품은 tgz 는 접힌 「서버와 같은 빌드로 설치」 안의 대안, 토큰 줄의 다른 빌드는 경고가 아닌 안내다. `llms.txt` 「러너 머신」 절은 tgz 받기·sha256 대조를 빼고 npm 으로 깔며 서버에 러너 tgz 가 없어도 나온다. `/api/v1/setup/runner.tgz`·`runnerFile`·번들 sha 비교는 그 대안을 위해 남는다.
- **`files.test.ts` 의 대소문자 사례는 macOS 에서만 돈다** — `it.skipIf(!caseInsensitiveTmp)` 라 대소문자를 가리는 볼륨(Linux CI 등)에서는 건너뛰어, 그곳에서는 `files.ts` 의 `realpathSync.native` 회귀를 못 잡는다.

**러너 평소 claude 로그인(2026-11-02)** — 스펙 `docs/superpowers/specs/2026-11-02-runner-default-claude-login-design.md`.

- **러너 `main.ts` 의 `applyClaudeConfigDirEnv` 호출은 시험이 없다** — 함수와 `run.ts` 의 CLI env 는 시험이 있지만 `packages/claude-runner/src/main.ts` 를 불러오는 시험이 없어, 호출을 빼도 초록이다(프로세스 env 와 CLI env 의 `CLAUDE_CONFIG_DIR` 이 갈라진다). 실연이 같은 함수로 env 를 만들어 본 것이 유일한 실물 근거다. 고칠 길: `main.ts` 의 부팅 순서를 시험할 수 있게 함수로 빼거나 러너 프로세스를 띄우는 시험.
- **hello 의 `programs[].login` 이 `z.enum(["default", "dedicated"])` 라 미래 러너가 셋째 값을 실으면 그 서버에서 hello 가 거절된다** — `packages/shared/src/runner/index.ts` 의 `RunnerProgramLogin`. 옛 러너가 필드를 안 싣는 것은 선택 필드로 받지만, 새 값은 서버가 같이 올라가야 받는다. 고칠 길: 서버 쪽 파싱을 모르는 값은 버리는 `.catch(undefined)` 로 두기. 미룬 까닭: 값이 둘뿐이고 러너·서버를 같은 저장소에서 같이 올린다.

**플러그인 설치 한 줄(2026-11-02)** — 스펙 `docs/superpowers/specs/2026-11-02-openclaw-plugin-install-command-design.md`. 실연 `docs/superpowers/reports/2026-11-02-plugin-install-script-live-smoke-report.md` 「확인하지 못한 것」.

- **우분투 systemd(system 단위 유닛)에서 `service.loaded` 를 재지 못했다** — 실연은 macOS(launchd `not-loaded`)뿐이다. user 단위 서비스(`openclaw gateway install`)면 `loaded: true` 가 기대값이고, system 단위 유닛이면 `false` 로 읽혀 한 줄 명령이 늘 멈출 수 있다(안전한 쪽 실패 — 직접 내리고 `DODOK_GATEWAY_SERVICE=0`). 사람 몫: 원격 Gateway 에서 처음 돌릴 때 끝 코드와 `openclaw gateway status --json --no-probe` 의 `service` 를 함께 본다.
- **서비스로 깔린 Gateway 에서 stop → install → start 전체 흐름은 실물로 안 봤다** — 그 흐름과 실패 시 다시 올리기는 가짜 `openclaw` 시험만 잰다. 2026.9.5 이상의 Gateway 도 안 재 봤다.

**프로필·접속 상태(2026-11-02)** — 스펙 `docs/superpowers/specs/2026-11-02-profiles-presence-design.md`. 로드맵의 남은 것은 위 「다음 순서 — 실사용」 ② 와 상태 줄.

- **「오프라인으로 보이기」 중에도 입력 중 표시·읽음이 활동을 드러낼 수 있다** — 점은 오프라인 하나로 감추지만 wire `typing`·읽음은 그대로 간다. 스펙 범위 밖이라 결함으로 세지 않았다.
- **`PATCH /agents`·제어 `update_agent` 로 아바타 주소를 바꾸면 옛 업로드 파일은 부팅 청소가 치운다** — 바꾸는 그 자리에서 놓지(`releaseAvatar`) 않는다. 출처: 리뷰 낮음 4.
- **실기기 푸시 도착(방해 금지의 승인 예외 포함)과 좁은 화면 프로필 시트는 브라우저로 재지 않았다** — 푸시 거르기는 `apps/server/test/push.service.test.ts`·`dms.test.ts` 가 본다.

**연결 탭 통합(1단계, 2026-11-02)** — 스펙 `docs/superpowers/specs/2026-11-02-settings-connect-merge-design.md`.

- **지금 열린 상세의 트리 줄을 다시 누르면 초점 표지가 남는다** — `focusDetail` 표지가 서서 다음 상세의 제목이 초점을 받는다(`DetailHeader`).
- **프로젝트 보관·옮기기 뒤 같은 주소로 두 번 이동한다** — `ArchiveProjectButton` 이 `afterRemove` 를 두 번 불러 같은 주소로 두 번 navigate 한다(무해).
- **브라우저 확인은 독립 리뷰어의 헤드리스 Chromium 한 번이다** — 구현자는 시험까지, 리뷰어가 `dev:fake` 에서 owner·member·admin × 1280·390px 로 트리·상세·옛 주소 리다이렉트·없는 id·뒤로 가기 하나를 봤다(권한 토스트·401/403 0). BrowserOS neo·사람 눈으로는 보지 않았다.

**연결 탭 통합(2단계 — 연결의 주인, 2026-11-02)** — 스펙 `docs/superpowers/specs/2026-11-02-settings-connect-merge-design.md` 5장.

- **실물 Gateway 로는 보지 않았다** — 시험·구분력 실증과, 독립 리뷰어의 `dev:fake` 실제 요청·헤드리스 Chromium(owner·mia, 1280·390px — mia 가 Gateway 를 더해 「승인 대기」 → owner 「승인」, mia 가 주소를 바꿔 다시 승인 대기)까지다. 리뷰가 찾은 승인 경합(M1)·미승인 토큰의 첨부 HTTP(M2)는 고친 뒤 같은 요청으로 막힘(409·401)을 다시 쟀다. 실물 원격 Gateway 의 승인 → 접속은 사람이 첫 배포 때 본다.
- **화면 몇 곳이 아직 역할로만 가른다** — 사이드바 OpenClaw 배너의 「연결 설정 보기」(owner 만, `app/layout/Banners.tsx`), 프로필 패널의 에이전트 편집(admin 이상, `features/profile/AgentProfile.tsx`), DM 목록 응답의 러너 에이전트 정의(`modules/dms/service.ts` 의 `agentForRole` — 주인이어도 싣지 않는다). 서버 권한은 주인 규칙대로라 숨김 편의만 어긋난다.
- **방금 만든 연결의 상세가 잠깐 「찾을 수 없습니다」일 수 있다** — 연결 추가 뒤 상세가 낡은 연결 목록으로 한 번 그린 뒤 다시 받는다(member 만 — admin 이상은 목록을 기다리지 않는다). 상세가 `isFetching` 동안 「불러오는 중」을 보이면 닫힌다.
- **승인 대기 알림이 없다** — 스펙 5.4 의 「설정 배지·운영 사건」(있으면 좋음)을 넣지 않았다. admin 은 트리의 「승인 대기」 배지로만 안다.
- **`GET /setup/status` 의 머리 값은 member 에게도 간다** — 서버 판본·브리지 공개 주소·품은 파일 해시(`llms.txt` 에 이미 공개된 값). 스펙은 「연결 단위 읽기로 나눈다 — 꼴은 빌더 판단」이었고, 연결마다의 주소·토큰은 걸렀다. 스펙 5.3 은 owner 전용이었으나 member 이상 + 연결마다 거름으로 구현, 머리 값(서버 판본·브리지 공개 주소·파일 해시)은 member 에게도 간다 — 사람 확인(2026-11-03).

**사람 간 DM(2026-11-09)** — 스펙 `docs/superpowers/specs/2026-11-03-human-dm-design.md`(구현과 달라진 것은 13장).

- **사이드바에서 DM 을 닫을(숨길) 수 없다** — 에이전트 DM·사람 DM·그룹 DM 모두 글이 한 번 오가면 사이드바에 계속 남는다. 사람이 이번 범위에서 뺐다(스펙 결정 11). Slack 의 「대화 닫기」처럼 내 사이드바에서만 숨기고 새 글이 오면 다시 보이는 꼴이 후보다.
- **`listDirects` 가 DM 마다 참여자를 따로 읽는다(N+1)** — `apps/server/src/modules/directs/service.ts listDirects`. DM 이 수백 개가 되기 전에는 문제가 안 되지만 사이드바 목록을 받을 때마다 DM 수만큼 질의가 돈다. 참여자를 채널 id 목록으로 한 번에 읽어 묶으면 된다(태스크 3 리뷰).
- **러너 그룹 DM 틀에 「channel's administrator」 문장이 남는다** — `packages/shared/src/runner/prompt.ts` 의 채널 틀을 그룹 DM 도 받아 「The rules below were written by the channel's administrator in dodok's channel settings screen」 이 실린다. 그룹 DM 에는 관리자도 설정 화면도 없고 규칙 칸은 늘 비어 있다. 모델 프롬프트라 ADR `docs/adr/0007-claude-agent-sdk-spike.md` 의 판단(모델 런으로 재기)이 필요하다 — 실연(`docs/superpowers/reports/2026-11-09-human-dm-live-smoke-report.md` 「함께 본 것」)은 하네스로 문장이 실리는 것만 봤다. 같은 문장을 쓰는 「a group direct message in dodok」 자리 문구도 모델로 본 적이 없다.
- **부팅 직후 승인 알림이 몇 백 ms 빠질 수 있다** — 웹은 승인 요청의 채널이 어느 캐시(채널·DM·`direct` 목록)에도 없으면 알림을 그리지 않는다(기본이 닫힘). 셸이 목록을 늘 들고 있지만, 부팅 직후 목록 응답이 오기 전에 온 승인 요청은 알림 없이 지나간다(카드는 그 채널을 열면 보인다). 목록 응답 뒤 다시 판정하는 꼴이 후보다(태스크 5).
- **「@<핸들> 는 이 요청에 답하지 않았습니다」 의 조사가 고정이다** — 라우터 시스템 글(`apps/server/src/modules/router/service.ts`)과 웹 카드 토스트(`apps/web/src/features/components/useInteract.ts`)가 「는」 을 붙여 받침 있는 핸들(`@fin 는`)에서 어색하다. 두 자리를 함께 `util/josa.ts` 꼴로 맞춘다(다듬기 리뷰).
- **사람 상대도 없는 그룹은 이름 없이 「(그룹)」 만 보인다** — 보관된 에이전트를 빼면 아무도 안 남는 그룹(나 + 보관 에이전트)의 머리·사이드바 줄(낮음).
- **실제 모델로 본 적 없는 것** — OpenClaw 모델이 그룹 DM 줄과 OpenClaw 의 그룹 채널 소개(「Activation: trigger-only」)를 함께 받고 어떻게 구는지, 러너 모델이 그룹 DM 틀을 어떻게 읽는지. 다음 모델 런 실연 때(`docs/guides/live-smoke.md` 「모델 런으로만 재는 것」).

**메시지 수정·삭제(2026-12-17)** — 스펙 `docs/superpowers/specs/2026-12-16-message-edit-delete-design.md`(2.1·3장 「비목표」), 계획 `docs/superpowers/plans/2026-12-16-message-edit-delete.md`.

- **에이전트가 자기 글을 고치거나 지우는 길, 제어 MCP 의 수정·삭제 도구가 없다** — 스펙 2.1 에서 범위 밖으로 뺐다. 넣으면 에이전트 쪽 권한(자기 글만인가)과 5.4 알림이 자기 고침을 어떻게 싣는지를 정한다.
- **고친 이력을 남기지 않는다** — `(수정됨)` 표시뿐이다. 이력 보기·「고친 글로 다시 묻기」 단추·일괄 삭제·보존 정책도 비목표(스펙 3장).
- **플러그인 새 판을 올려야 OpenClaw 에이전트가 「고쳐지거나 지워진 글」 블록을 받는다** — 능력 `messageChanges` 는 이 브랜치의 플러그인 코드에만 있고 판은 올리지 않았다(`docs/guides/plugin-release.md`). 옛 판이면 턴은 그대로 돌고 블록만 없다. 러너는 서버 쪽 어댑터가 턴 사실을 만들어 판과 무관하다.
- **지운 에이전트 답의 런은 활동 기록 본문이 통째로 빈다** — 한 런이 글 여럿을 남겼어도 하나를 지우면 그 런의 텍스트 재생을 모두 거른다(스트리밍 줄과 저장된 글이 1:1 이 아니라서 — 배치 B 리뷰 m-1, 스펙에 적힌 대가). 남은 글은 채널 글로 그대로 보인다.
- **최근 글 20개 창 밖의 글도 「고쳐지거나 지워진 글」 에 실릴 수 있다** — 「이미 받았을 수 있는 글」을 전달 커서로만 가르므로 실제로 못 본 글이 섞인다(스펙 5.4).
- **이미 기기에 닿은 푸시 알림은 지워지지 않는다**(스펙 5.5).
- **재접속 때 보고 있는 세션의 위로 올려 본 옛 쪽은 다시 받지 않아, 끊긴 사이 지운 글이 그 쪽에서는 세션을 다시 열 때까지 옛 본문으로 보인다**(`refreshWatched` 의 한계 — 최신 한 쪽의 가진 글만 갈아 끼운다, 배치 C 리뷰 m-3).
- **실제 모델로 본 적 없는 것** — 모델이 「고쳐지거나 지워진 글」 블록을 어떻게 읽는지. 다음 모델 런 실연 때(`docs/guides/live-smoke.md` 「모델 런으로만 재는 것」).

**파일함(2026-11-09)** — 스펙 `docs/superpowers/specs/2026-11-09-files-hub-design.md` 9장 「하지 않는다」(구현과 달라진 것은 14장).

- **문서 패널 위로 곧장 들어온 파일은 앱이 막지 못한다** — 창 밖에서 문서(iframe) 위로 바로 끌고 들어와 놓으면 이벤트가 iframe 에만 간다. Chrome 은 그 파일을 새 탭에 열고, Safari 는 앱이 있던 탭을 그 파일로 바꾼다. 데스크톱 앱은 창 이동을 막아 아무 일도 없다. 대화나 사이드바를 거쳐 들어오면 막힌다(`[data-file-drag] iframe`). 마우스가 창을 나갈 때 iframe 을 미리 막으면 풀리지만, 뒤에 있는 창에서 문서를 스크롤하는 것이 끊길 수 있어 두었다.
- **사이드바의 채널이나 세션에 파일을 놓아 첨부하기는 하지 않는다** — 놓을 때 그 채널을 열지, 어느 세션에 붙일지부터 정해야 한다.
- **링크를 모아 보지 않는다** — 파일함은 첨부 행만 싣는다. 본문 URL 을 뽑아 색인하는 일이라 J(링크 미리보기 — 서버가 남의 URL 을 가져온다, SSRF 방어)와 함께 고른다(스펙 결정 3).
- **파일함에서 지울 수 없다** — 지우기는 메시지 삭제(A, 2026-12-17)를 따른다 — 지운 글의 첨부 행이 사라져 파일함에서도 빠진다(스펙 9장 「A 가 들어왔다」).
- **썸네일이 없다** — 격자가 원본을 `loading="lazy"` 로 받는다. 썸네일 생성은 네이티브 이미지 의존(sharp 류)을 Docker 이미지에 들이는 일이다(스펙 결정 7). 보관 기간·워크스페이스 용량 할당·큰 파일 정리 화면도 없다.
- **5 MB 넘는 사람 이미지는 거절한다** — 폰 원본 사진이 걸린다. 이미지 상한은 모델 입력 때문에 그대로 두었다. 「파일로 받기」나 서버 축소가 후보다.
- **바깥 MCP·제어 도구에 파일 목록이 없다** — `GET /api/v1/attachments` 는 세션 쿠키만 받는다. 날짜 거름·정렬 바꾸기·주소에 거름 싣기도 없다.
- **사람 업로드가 본문을 메모리에 다 받는다** — 사람 파일 상한이 20 MiB 라 업로드 레이트리밋(`uploadPerMin` 30 — 사용자당 분당)을 다 쓰면 한 사람이 1분에 ~600 MiB 를 서버 메모리에 실을 수 있다(동시 요청이면 그만큼 한꺼번에). 본문을 디스크 임시 파일로 스트리밍하며 sha256 을 재는 꼴이 후보다(태스크 1 리뷰).
- **전체 목록(`channelId` 없음)이 첨부 표를 다 훑는다** — 쿼리 계획이 `SCAN attachments` 뒤 임시 B-트리 정렬이라 커서가 일을 줄이지 못한다. 첨부 3만 행에서 쪽마다 ~45ms, `channelId` 를 주면 색인으로 ~3ms(태스크 2 리뷰 — `EXPLAIN QUERY PLAN` 으로 다시 잰다). 수십만 행이면 전체 화면이 수백 ms 다. `messages(created_at)` 순서로 먼저 거르거나 `attachments` 에 메시지 시각을 비정규화한다.
- **`attachments_json` 에 그 첨부가 없는 깨진 행이면 `pos` 가 NULL 이 되어 다음 쪽이 400 이다** — 그 행이 쪽 끝에 걸리면 `nextCursor` 가 `{"pos":null}` 로 나가 커서 파싱이 `VALIDATION` 으로 막는다(`list.ts`). 지금 쓰기 경로(`claimUserAttachments`·`claimBridgeAttachments`·`markBound`)로는 닿지 않는다. A 가 메시지의 `attachments_json` 만 바꾸는 길을 들이면 닿으니, 그때 `COALESCE` 로 막거나 json 과 행이 함께 바뀌는지 시험한다.
- **이미 저장된 이름의 양방향 제어 문자는 그대로다** — 새로 올리는 이름만 뺀다(백필 없음). 화면은 `displayAttachmentName` 으로 다듬어 그리지만 내려받기 이름(GET 의 `Content-Disposition`)은 저장된 이름 그대로다. 서버가 응답 때 같은 함수로 다듬거나 부팅 백필로 행을 고친다.
- **좁은 폭(패널 343px·390px 시트)의 파일 줄에서 두 단추가 메타 칸을 좁힌다** — 「내려받기」·「메시지로 가기」 가 옆에 서서 올린 사람·대화·날짜가 3~4줄로 접힌다(태스크 5 브라우저 검증). 좁은 폭에서 단추를 아래 줄로 내리거나 아이콘만 두는 꼴이 후보다.
- **브라우저로 못 본 것 둘** — `dev:fake` 대본에 이름을 정할 수 있는 https `file` 블록 카드가 없어 첨부로 풀리지 않는 `file` 블록의 이름 다듬기(`FileBlock.tsx`)는 단위 시험으로만 봤다. 20 MiB 넘는 파일의 413 은 웹이 먼저 막아 UI 로 낼 수 없어 서버·단위 시험으로만 봤다.
- **좁은 화면에서 스레드 답글 파일의 「메시지로 가기」 초점이 1.5초 늦다** — 답글이면 주소가 `…/t/<루트>` 라 패널 시트(스레드 탭)가 다시 열린 채라, `goToFile.ts` 의 「대화상자가 다 내려갈 때까지」가 서지 않고 상한 1.5초(`DIALOGS_GONE_MAX_MS`)에 걸린다. 그사이 사람이 옮긴 초점도 그 뒤 내려놓이고, 강조도 다시 시작한다. 그 지연 재요청은 그사이 ⌘K 로 고른 새 목표를 덮을 수도 있다(코드 추론 — 재현 안 함). 처음 클릭 때의 대화상자 요소가 빠지기를 기다리고, 재요청 전에 스토어 목표가 아직 첫 요청의 것인지 본다(태스크 5 리뷰).
- **「메시지로 가기」 가 넓은 화면에서도 파일 패널을 닫는다** — 세션 주소로 옮기는 ⌘K 와 같은 길이라 패널이 내려간다(스펙 5.2 는 좁은 화면만 적었다). 여러 파일의 메시지를 차례로 보려면 탭을 다시 열어야 한다. 패널을 남길지는 설계 판단이다.

**작성기 에이전트 칩·컨텍스트 세부(2026-11-18)** — 스펙 `docs/superpowers/specs/2026-11-17-composer-agent-chips-design.md`.

- **컨텍스트 게이지 팝오버는 터치로 열리지 않는다** — 툴팁이라 호버·키보드 초점에만 열린다(스펙은 그 둘만 요구). 폰에서 세부를 볼 길이 없다. 누르면 열리는 팝오버로 바꾸는 꼴이 후보다(`apps/web/src/features/composer/ContextGauge.tsx`).
- **모든 모델이 노력치를 안 받는 목록은 「모름」(다섯 단계)으로 읽힌다** — 러너는 목록의 어느 줄이든 effort 키를 실었을 때만 키 없는 줄을 「안 받음」으로 본다(`packages/claude-runner/src/drivers/claude/index.ts` `toModelOptions`). 그런 계정·판은 아직 보지 못했다.
- **시험이 못 잡는 것 셋** — 모델 목록 기억 키에서 설치본 경로를 빼도 러너 시험이 통과한다, 게이지 항목의 React key 를 이름으로 되돌려도 웹 시험이 통과한다(콘솔 경고만), 서버의 `contextPercentOf`·`contextOf` export 는 시험만 부른다.
- **러너를 0.6.0 으로 올리지 않은 머신은 세부·실제 모델 목록이 보이지 않는다** — 옛 러너는 고정 목록·퍼센트만이다(C4). 실제 CLI 로 첫 실행 3초 초과(목록 시간 초과 기억 10분)는 재지 않았다.

**러너 프로젝트 git 워크트리(2026-11-18)** — 스펙 `docs/superpowers/specs/2026-11-18-runner-worktrees-design.md`.

- **다른 탭·다른 사람이 러너 프로젝트 이름을 바꾸거나 러너 토큰을 폐기하면 에이전트 쪽 표시가 바로 바뀌지 않는다** — DM 머리의 프로젝트 이름, 연결 트리·에이전트 프로필의 「폐기됨」이다. 바꾼 탭은 곧바로 맞는다. 서버가 둘에 `agents.changed` 를 내지 않아, 다른 탭은 에이전트 목록을 받은 지 60초(`apps/web/src/api/queries.ts` `ROW_LIST_STALE_MS`)가 지난 뒤 화면을 옮기거나 새 글 줄이 설 때 맞는다 — 가만히 둔 화면은 그대로다. 고칠 길: 서버가 이름 바꾸기(`apps/server/src/modules/runners/projects.routes.ts`)·토큰 폐기(`apps/server/src/modules/runners/routes.ts`) 때 `agents.changed` 를 낸다. 웹이 `connections.changed` 에 에이전트 목록을 다시 받게 하는 길은 러너가 붙고 끊길 때마다 요청이 나가 고르지 않았다.
- **새 사유 문구 「정리하지 못했습니다. 브랜치에 없는 커밋이 있습니다.」(`unmerged_detached`)에 웹 시험이 없다.**
- **기존 프로젝트는 「확인」을 한 번 눌러야 「워크트리 만들기」가 열린다** — `is_git` 기본값이 거짓이고 만들 때·확인 때만 채운다.

**작성기 도구 줄·러너 에이전트 여럿(2026-11-18)** — 스펙 `docs/superpowers/specs/2026-11-18-composer-toolbar-design.md`, 계획 `docs/superpowers/plans/2026-11-18-composer-toolbar.md`.

- **2명 이상이면 알약에 노력치·권한이 보이지 않는다** — 알약은 모델과 컨텍스트만 싣고 노력치·권한은 패널을 열어야 보인다(T8 이 받아들인 대가). 기본값이 아닌 노력치·권한을 알약에 표시하는 보완은 쓰면서 필요하면 한다(T9, `apps/web/src/features/composer/AgentPills.tsx`).

**dodok 명령(2026-12-29)** — 스펙 `docs/superpowers/specs/2026-12-29-app-commands-design.md`.

- **실제 휴대폰에서 보지 않았다** — 화면 키보드가 올라온 채 목록을 고르기, 안드로이드 입력기의 빈칸으로 칩이 되는지(조합이 끝난 뒤의 변경에서 바뀐다)와 Backspace 로 풀기(`keydown` 이 오지 않는 자판에서는 칩이 통째로 지워진다).
- **앱 명령과 프로그램의 명령이 겹치는지는 Claude Code 만 본다** — Codex·OpenCode 의 명령을 넘기게 되면 `catalog.test.ts` 의 겹침 시험에 그 목록을 더한다.

**에이전트 명령(2026-11-21)** — 스펙 `docs/superpowers/specs/2026-11-21-agent-commands-design.md`.

- **PreToolUse 판정은 스펙 C15(조율자 판정 2026-11-21 로 고침)대로다** — 안전 도구 목록 밖만 default·acceptEdits 는 묻고 dontAsk 는 거절, plan 은 CLI 그대로. 그래서 default 모드에서 읽기 전용 Bash(`ls`·`git status`)도 승인 카드가 된다(fail-safe 의 대가).
- **답 글 없는 명령은 「완료」 줄까지 빈 버블이 약 10초 남는다** — 러너 빈 final·플러그인 drop 모두 finalizing 상한(`finalizingMs` 10초)이 지나야 닫힌다. 명령 런만 상한을 줄일지는 쓰면서 정한다.
- **명령 목록은 처음 `/` 를 칠 때 받는다** — 첫 글자에서는 목록이 비어 있다가 도착하면 그린다. 서버 캐시 10분 안에 더한 스킬은 자동완성에 늦게 보인다(목록에 없어도 넘긴다 — C5).
- **실물 dev Gateway 의 `/status`·`/help`·`/whoami` 는 admission `dispatch`(런 시작 없이 답 글)로 왔다** — `handled` drop 길(「`/이름` 완료」)은 가짜 Gateway 로만 봤다. `commands.ownerAllowFrom` 을 둔 Gateway(owner 전용 명령을 조용히 무시)는 보지 않았다.
- **러너 내장 명령은 허용 목록(`/compact`·`/context`·`/usage`(`/cost`))이다** — CLI 판이 바뀌면 이름이 바뀌거나 사라질 수 있다(2.1.283 에는 `/help` 가 없었다). 판을 올릴 때 이 셋이 남았는지 본다. 자동완성의 `usage` 줄에는 막히는 별칭 `stats` 도 실린다(고르면 `/usage` 가 들어가 해는 없다 — `packages/claude-runner/src/drivers/claude/index.ts` `toAgentCommands`).
- **재리뷰가 남긴 사소한 것 넷** — ① 「항상 허용」 파일 키가 심볼릭 링크·Bash `cd` 뒤 상대 경로를 풀지 않는다(둘 다 사람이 승인한 Bash 가 먼저 있어야 함, 미실측) ② 오케스트레이터의 명령 재검사가 세션 갱신 뒤에 있어 막힐 명령 런도 새 세션을 열 수 있다 ③ 러너 목록 묻기가 계속 실패하면 별칭 후보 글마다 다시 묻는다(뒤로 물림 없음) ④ 웹 명령 목록은 `listFailed` 를 빈 목록으로만 보인다.
- **명령 런 resume 직후 앞 프로세스의 빈 result(ADR 0007 4.3)를 명령의 끝으로 읽을 수 있다** — 명령 런은 `num_turns: 0` result 를 끝으로 보기 때문이다. 백그라운드 셸이 남은 세션에서만 생긴다.

**러너 봇 1부(2026-11-23)** — 스펙 `docs/superpowers/specs/2026-11-23-runner-bots-design.md`.

- **봇 만들기 진입점이 스펙 문구와 다르다** — 스펙 B2 의 「에이전트 가져오기 → 러너 → 새로 만들기」는 지금 화면에 없다(러너 에이전트는 「에이전트와 연결」 탭 통합 뒤 프로젝트 상세에서 만든다). 러너 상세의 「봇 만들기」와 프로젝트 상세 폼의 「자리」 라디오 둘로 넣었다.
- **제어 MCP 로 봇을 만들지 못한다**(B12 이월) — `register_agent` 는 OpenClaw 만, `update_agent` 는 정의를 받지 않는다. 2부의 「이 러너 설정 제어」를 켠 봇은 `create_runner_agent` 로 **자기 러너에** 봇·러너 에이전트를 만든다(도구·내장 도구·권한 모드 없이) — 바깥 `/mcp`·다른 에이전트의 길은 그대로 없다.
- **러너 첫 실행 마법사(`dodok-runner setup`)는 루트를 하나 이상 묻는다** — 봇만 쓰는 러너는 설정 파일에서 `roots` 를 비워야 한다. `botsDir` 도 마법사가 묻지 않는다(기본 `~/.dodok-runner/bots`).
- **루트가 없는 러너의 모델 목록 query 는 cwd 없이(러너 프로세스의 cwd) 연다** — 런 0회 하네스에서 모델 요청 0 을 확인했다.
- **실제 모델이 `<bot-definition>` 틀을 따르는지 모른다** — 틀 문장은 에이전트 지시 틀을 따랐을 뿐 모델로 보지 않았다.
- **보관한 봇의 폴더는 러너에 남는다(B6)** — 서버·앱에는 지우는 길이 없고, 러너 머신의 사람이 지운다.
- **리뷰가 남긴 사소한 것 넷** — ① 명령 목록 캐시 키 `bot:<id>` 에 러너 토큰이 없어 워크스페이스가 둘이고 봇 id 가 같으면 캐시를 나눠 쓸 수 있다(`apps/server/src/modules/agents/commands.ts`) ② `resolveBot` 검사와 CLI 실행 사이 폴더를 링크로 바꾸는 틈, 사람이 미리 만든 느슨한 권한의 `botsDir` 는 그대로다(러너 머신에 쓸 수 있어야 하는 공격) ③ 봇 만들기가 토큰의 워크스페이스를 보기 전에 러너 연결·능력을 물어 503·400 이 갈린다 ④ `botsDir` 가 허용 루트와 겹쳐도 경고하지 않는다.

**러너 봇 2부(2026-11-23)** — 스펙 `docs/superpowers/specs/2026-11-23-runner-bot-tools-design.md`.

- **러너 0.10.0 이 나오기 전에는 npm 판 러너로 봇 도구를 쓸 수 없다** — 능력 `botMcp`·`runnerControl` 은 이 브랜치의 러너 소스에만 있다(판본 0.9.0 그대로). 옛 러너에 도구가 있는 봇 런은 「러너를 업데이트하세요(봇 도구는 0.10.0 부터)」 카드다.
- **MCP 헤더·env 값이 러너 머신의 프로세스 인자에 보인다** — SDK 가 MCP 설정을 CLI 에 `--mcp-config <JSON>` 인자로 넘긴다(런 0회 하네스 실측). 그 런의 CLI 가 도는 동안 그 머신의 `ps` 에 원문이 보인다. 러너·서버 로그에는 없다.
- **MCP 비밀값은 DB·백업에 평문이다(T4)** — 서버에 비밀 암호화 층이 없다(`docs/guides/docker-deploy.md` 「백업」).
- **`"http"` 천장의 사설 주소 판정은 주소 글자뿐이다(T17)** — 이름 풀이 뒤의 주소(DNS 리바인딩)는 막지 못한다. 글자가 WHATWG 호스트와 갈리는 길(authority 의 `\`·전각 숫자·`。`·`ⓛ`)은 스키마가 거절하고 러너가 `new URL().hostname` 으로 한 번 더 본다.
- **러너 도구 상한(`allowedToolsCeiling`) 밖의 「묻지 않음」은 그 이름의 자동 허용만 막는다(T15)** — 서버는 붙고 그 도구는 권한 모드대로 묻는다. 웹 서버 줄에 「이 러너가 막음 — 도구 상한 밖: <이름>(자동 허용만 막힘)」. 「전부」(`mcp__<서버>`)는 상한에 그 이름이 그대로 있어야 받는다 — 상한에 `mcp__gh__a` 만 있으면 전부 허용은 막힌다.
- **봇이 만든 에이전트의 DM 허용·금지 도구는 기본값이다** — `create_runner_agent` 입력에 `dmAccess`·`disallowedTools` 를 두지 않았다(DM 범위를 넓히는 길을 확인 카드 하나로 열지 않게 — 스펙 T14 의 넷 밖이라 판단).
- **실제 모델이 러너 제어 도구를 고르게 쓰는지 모른다** — 도구 설명은 모델로 보지 않았다.

**러너 권한 auto·bypassPermissions(2026-11-24)** — 스펙 `docs/superpowers/specs/2026-11-24-channel-ui-and-permission-modes-design.md` 1장

- **`auto` 를 받지 않는 모델이면 CLI 가 말없이 `default` 로 돈다** — 런 0회 하네스(SDK 0.3.283 내장 CLI 2.1.283, `haiku` → `claude-haiku-4-5-20251001`, `supportsAutoMode` 없음): init 은 `auto` 인데 곧바로 `system/status` `permissionMode: "default"` 가 오고 쓰기 Bash 가 `canUseTool`(승인 카드)로 간다 — 더 묻는 쪽이라 안전하지만 칩은 `auto` 그대로다. 러너는 `system/status` 를 버려 채널에도 안 보인다. 설치본 2.1.330 은 `haiku` 가 `claude-haiku-5-5` 로 풀려 그대로 `auto`. 고치려면 러너가 그 상태 줄을 런 이벤트로 올리거나 모델 목록에 `supportsAutoMode` 를 실어 칩이 막는다.
- **러너 상세의 프로그램 줄은 상한 `auto`·`bypassPermissions` 를 경고 없이 보인다** — 「권한 상한 bypassPermissions」 글뿐이다(`apps/web/src/features/runners/RunnerParts.tsx` — 이 줄의 Files 밖이라 두었다).
- **`auto` 의 분류기 요청을 하네스에서 보지 못했다** — 가짜 Messages API 기록에 분류기 요청이 없었고 `touch` 가 묻지 않고 돌았다. 실제 모델에서 무엇을 묻는지는 모른다.

**원격 업데이트(2026-11-23)**

- **플러그인 원격 업데이트를 주인의 실제 Gateway 에서는 아직 보지 않았다** — 진짜 OpenClaw 서비스 위의 성공·설치 실패·내리기 실패·중간에 죽음은 GitHub 의 macOS(launchd)·Ubuntu(systemd) 러너에서 `.github/workflows/plugin-update-check.yml` 로 본다(2026-12-29). `openclaw gateway status` 의 5초 상한이 부하 높은 호스트에서 충분한지는 모른다(못 끝나면 서비스여도 「상태를 읽지 못했습니다」로 거절되고, 다시 누르면 된다).
- **서비스 관리자로 띄운 러너의 원격 업데이트** — 러너는 분리된 자식으로 스스로 다시 뜨고 끝난다(스펙 U3). systemd 가 주 프로세스 종료 때 같은 cgroup 의 자식을 거두거나, 다시 띄우는 설정이면 두 러너가 같은 토큰으로 잠깐 서로를 밀어낼 수 있다(`docs/guides/docker-deploy.md` 「러너 설치」 「업데이트」). 서비스 설치 절차가 생기면 그때 서비스 아래 다시 띄우기를 따로 정한다.
- **러너 새 판 검사가 실패해 되돌리기까지 하면 ack 가 상한을 넘을 수 있다** — 설치(상한 150초)·검사(20초)·되돌리기 설치(150초)가 모두 길면 ack 상한 170초·진행 상한 3분을 넘는다. 170초 안에 답이 오면 웹은 「응답이 없습니다」 뒤에 늦은 실패 사유를 받고, 170초(`RUNNER_UPDATE_ACK_TIMEOUT_MS`)를 넘으면 「응답이 없습니다」뿐이다(러너는 옛 판으로 붙어 있다 — 판 줄로 보인다).
- **원격 업데이트 진행은 서버 메모리에만 있다** — 서버를 재시작하면 「업데이트 중…」이 사라진다(머신 쪽 업데이트는 그대로 끝난다).

**UI 개선 시안 01~04·06(2026-11-25)** — 시안 아티팩트 `https://claude.ai/artifact/V58LQN2ti5dD46iN2mHDtr`. 출처: 워커 ui-mention·ui-layout 의 구현·리뷰·수정 회차 보고(Orca 오케스트레이션 run `run_882a1ce1012e`).

- **그룹 DM 머리에는 참여자 단추를 쓰지 않았다** — 브리프가 「가능하면」으로 둔 `DirectHeader` 적용을 범위 밖으로 남겼다. 그룹 DM 은 지금의 「참여자」 목록 그대로다.
- **좁은 화면 「더 보기」의 「에이전트 초대」·「세션에서 내보내기」 줄은 그대로다** — 넓은 화면은 참여자 팝오버로 옮겼고, 좁은 화면 참여자 시트로 옮길지는 정하지 않았다.
- **검색·파일함에서 스레드로 가면 기억한 보기(크게)와 무관하게 늘 패널로 연다** — 보기 기억은 스레드 칩·「스레드에서 답하기」 링크에서만 싣는다(뒤로 가기 결함을 고치며 라우트 리다이렉트를 걷은 결과).
- **시안의 「분할 보기」(가운데를 반으로)는 하지 않았다** — 패널을 720px 까지 넓히는 것으로 대신한다는 시안 06 의 판단.
- **참여자 행의 「DM」 동작이 없다** — 시안에는 있었다. 사람 프로필 패널의 「메시지 보내기」로 연다.
- **ui-layout 수정 회차는 재리뷰 없이 병합했다** — 리뷰어가 짚은 여섯 결함을 구현자가 고치고 되돌림 실증(다섯)·브라우저 뒤로 가기 확인까지 보고했다. 사람이 쓰면서 뒤로 가기·Esc 를 한 번 보면 좋다.

**스레드 글을 채널에도·메시지 링크(시안 05·07, 2026-11-25)** — 스펙 `docs/superpowers/specs/2026-11-25-thread-also-in-channel-design.md`·`docs/superpowers/specs/2026-11-25-message-link-context-design.md`. 출처: 워커 also-in-channel·message-link 의 구현·리뷰 보고(Orca run `run_882a1ce1012e`).

- **러너 판을 올려야 러너 에이전트가 링크한 메시지를 받는다** — 러너 프롬프트(`renderRunnerPrompt`)는 러너 머신에서 그린다. 지금 npm 의 러너 판에는 없다. 판 올리기·배포는 `docs/guides/runner-release.md` 절차로, 사람의 승인 뒤에. OpenClaw 에이전트는 서버 업데이트만으로 실린다(플러그인 헤더도 원격 업데이트로 나간다).
- **에이전트 헤더 「최근 대화」의 여러 줄 본문을 들여쓰지 않는다** — 사람이 쓴 본문 안의 `---`·`참여자:` 줄이 헤더의 줄 머리에 와 헤더 끝·사실처럼 보일 수 있다(권한 상승은 아님, 프롬프트 혼동 — 07 리뷰 판정 「중간 아래」). 링크한 메시지 블록은 두 칸 들여쓰기로 막았다. 같은 들여쓰기를 「최근 대화」·스레드 최근에도 적용할지 정한다(`packages/openclaw-plugin/src/context.ts`·`packages/shared/src/runner/prompt.ts`).
- **링크 찾기 정규식이 uuid 뒤의 `-` 를 받아들인다**(`M_PARAM`) — 링크 뒤에 `-` 가 붙은 글에서 id 를 못 찾거나 잘못 끊을 수 있다. 07 리뷰 사소.
- **자동화 트리거(사람 없음) 시험이 「빠짐」과 「null 주체」를 구분하지 못한다** — 동작은 맞으나 회귀를 못 잡는다. 07 리뷰 사소.
- **보낸 글의 인용 카드가 링크마다 따로 요청한다**(묶음 요청 없음) — 한 화면에 링크가 많으면 요청이 늘어난다. 07 리뷰 사소.
- **스레드를 연 적 없을 때 채널의 묶음 줄을 누르면 그 답이 아니라 스레드 끝에서 열린다** — 05 리뷰 사소(그대로 둬도 된다는 판정).

**한글 핸들(2026-11-27)** — 사람·에이전트 핸들과 별칭이 한글 완성형 음절(가~힣)을 받는다(shared `Handle`, NFC 로 맞춰 잰다). 출처: 워커 hangul-handle 구현 보고.

- **붙여 쓴 조사는 「워크스페이스가 아는 핸들 가운데 가장 긴 앞부분」으로 뗀다** — `resolveMentionRun`(`packages/shared/src/mention.ts`), 집합은 서버 `workspaceHandles`(`apps/server/src/modules/channels/service.ts` — 사람·에이전트, 보관·비활성·채널 밖, 모든 채널의 별칭). 가장 긴 핸들이 이 대화의 대상이 아니면 짧은 핸들로 내려가지 않고 글자로 남는다(리뷰 중요 지적으로 고침 — 채널 밖 「개발봇」을 부른 「@개발봇에게」가 채널의 「개발」을 부르던 것). 남는 것: 조사 목록이 아니라서 워크스페이스 **어디에도 없는** 낱말의 앞부분이 짧은 핸들이면 그 핸들이 불린다 — 「개발자」라는 핸들이 아무 데도 없으면 「@개발자에게」는 `@개발` 을 부른다(꼬리 「자에게」). 조사 목록으로 좁힐지는 쓰면서 오인 호출이 보이면 정한다.
- **작성기 IME 로 `@한글` 을 칠 때의 후보 목록은 단위 시험만 봤다** — Tiptap 기본 suggestion 이 `@` 뒤 공백 아닌 글자를 다 받고 `matchMentions` 가 NFC 로 견주는 것은 시험했지만, 실제 한글 IME 조합 중(글자가 조합되는 동안)의 목록 열림·좁혀짐은 브라우저에서 보지 않았다. 사람이 한 번 쳐 보면 좋다.
- **「@ 단추」 피커(`MentionPicker`)의 검색은 NFC 로 맞추지 않는다** — `@` 자동완성(`matchMentions`)만 맞췄다. 조합형으로 들어오는 검색어는 드물어 두었다.

**위임 모아 받기(2026-12-02)** — 스펙 `docs/superpowers/specs/2026-12-02-delegation-gather-design.md`, 계획 `docs/superpowers/plans/2026-12-02-delegation-gather.md`.

- **사람이 직접 부른 런이 같은 날 두 번째로 일일 런 한도에 막히면 카드가 없다** — `run_limit` 카드는 대화마다 하루 한 번(`apps/server/src/modules/ops/budget.ts`)이다. 위임 구성원·정리 런이 막힌 것은 위임 결과(「막힘 — 일일 런 한도」)와 위임 상태 줄에 늘 드러나 그대로 두었다. 사람 런의 두 번째 막힘을 보일지는 정하지 않았다.
- **실물 Gateway·러너·실제 모델로는 보지 않았다** — 서버 통합 시험과 `dev:fake` 「위임」 대본(가짜 Gateway·가짜 러너)뿐이다. 실제 OpenClaw 코어가 `system:dodok` 보낸 사람의 결과 본문을 모델 입력에 어떻게 싣는지, 실제 모델이 위임자를 멘션하지 않고 보고하는지는 모른다.

**러너 설정을 앱에서(2026-12-03)** — 스펙 `docs/superpowers/specs/2026-12-03-runner-settings-in-app-design.md`, 계획 `docs/superpowers/plans/2026-12-03-runner-settings-in-app.md`.

- **앱에서 바꾼 「둘러보기」는 러너가 다시 붙을 때까지 화면 판정에 늦게 반영된다** — 루트·프로그램 상한·대화 권한 상한·앱 MCP 는 러너 보고(`RunnerSettingsReport`)로 곧바로 반영되지만, 러너 요약의 `browse` 는 아직 hello 값이다(`apps/server/src/modules/runners/projects.routes.ts`). 실제 둘러보기는 러너가 판정하므로 보안 영향은 없다. 고칠 길: 보고에 실효 `browse` 칸을 더하고 루트·상한과 같은 함수로 얹는다.
- **러너가 붙을 때 알리지 않은 프로그램을 앱에서 새로 켜면 다시 붙어야 쓸 수 있다** — 설치·로그인 상태는 hello 의 detect 결과뿐이라서다(`docs/guides/docker-deploy.md` 「러너 설치」에 적었다).
- **천장은 있지만 천장 루트가 없는 러너가 앱 설정 행이 없는 서버에 붙으면 캐시의 앱 루트가 천장 모양 루트로 seed 된다** — 능력 `appSettingsCeiling` 러너의 seed 가 hello 루트를 쓰기 때문이다. 서버 DB 를 이 기능 전 백업으로 되돌린 경우에만 나고, 결과는 그 루트들이 「루트 없음」으로 좁아지는 것(넓어지지 않음)이다 — 앱에서 경로로 다시 더하면 된다.
- **실제 러너·실제 머신으로는 보지 않았다** — 러너 시험(가짜 fs)·서버 통합 시험·`dev:fake` 의 가짜 러너뿐이다. 이 맥처럼 옛 설정 파일을 쓰는 실제 러너가 새 서버에 처음 붙을 때 실효값이 그대로인지는 0.16.1 다음 판으로 한 번 확인한다.

**서브세션(2026-12-10)** — 스펙 `docs/superpowers/specs/2026-12-10-subsessions-design.md`, 계획 `docs/superpowers/plans/2026-12-10-subsessions.md`.

- **웹 — 서브세션 줄에 읽지 않음·멘션 표시가 없다** — 최상위 줄은 굵게·점·멘션 배지를 다는데 서브세션 줄은 상태 점뿐이고, 접힌 부모에도 자식의 멘션이 올라오지 않는다(`apps/web/src/features/conversations/ConversationList.tsx` `SubsessionRows`). 스펙이 요구하지는 않는다.
- **러너의 실제 모델로는 봤고, OpenClaw 로는 보지 않았다** — 2026-12-28 에 러너 기본 모델로 16번 돌렸다. 맡기고 모으기, 되묻고 답 받기, 사람이 연 서브세션, 끝낼 수 없는 일이 모두 끝까지 갔다. 일을 마치면 `close_subsession` 을 불렀고, 막히면 닫지 않고 물었다. 장면마다 한두 번씩만 봤다. OpenClaw 에이전트는 가짜 플러그인 시험뿐이다.
- **대상을 하나도 열지 못하면(전부 `open_failed`) 앵커 글이 자식 없이 남는다** — 에이전트가 열었으면 전부 막힌 위임이 곧바로 정리 런을 세워 도구 결과와 같은 사실을 두 번 받는다. 채널 보관·대화 닫힘은 이 경우가 아니다 — 만난 대상에서 멈추고 결과 대신 그 오류를 던진다(앵커 글과 앞서 연 서브세션은 남는다). 다듬으려면 앵커 글을 반복 뒤로 미루거나 지워야 한다(originMessageId 순서 설계). 출처: 2026-12-16 open_failed 리뷰.

**데스크톱 앱(2026-12-18)** — 스펙 `docs/superpowers/specs/2026-12-17-desktop-app-design.md` 「범위 밖·이월」 장, 계획 `docs/superpowers/plans/2026-12-17-desktop-app.md` 「이 계획이 정한 것」·「사람이 확인할 것」.

- **트레이에 「진행 중 런 수」가 없다** — 스펙 6.5 는 러너 상태와 함께 진행 중 런 수를 보이라고 했지만, 이 컴퓨터 러너의 런 수를 웹이 모아 둔 자리가 없다. 트레이는 러너 상태(연결됨·끊김·없음)만 보인다(계획 「이 계획이 정한 것」).
- **설치를 묻는 창의 기본 버튼이 「설치하고 다시 시작」 이다** — 나쁜 서버의 페이지가 사람이 Enter 를 누르는 때에 맞춰 그 창을 열면 설치로 받아들여질 수 있다(재지 않았다). 설치되는 것은 서명된 새 버전뿐이고 잃는 것은 쓰던 글이다. 버튼의 차례를 바꾸면 Esc 나 닫기가 설치가 되어 더 나쁘다. 「나중에」 뒤 1분은 열 수 없다.
- **Windows 는 다른 창에 가린 메인 창도 「보이는 창」 으로 친다** — 웹 화면이 포커스를 쥐면 창은 포커스가 없다고 답해서다(`src/page_update.rs`). macOS 와 Linux 는 포커스까지 본다.
- **이름 있는 OpenClaw 프로필(`OPENCLAW_PROFILE`)의 Gateway 에는 맞는 명령을 보이지 못한다** — 상태 폴더가 `~/.openclaw-<이름>` 인데 보이는 명령은 `~/.openclaw` 를 쓴다. 버튼 업데이트는 그 프로세스의 환경을 쓰므로 상관없다.
- **Gateway 의 다른 채널에서 도는 실행은 플러그인 업데이트가 끊을 수 있다** — 서버는 dodok 이 보낸 실행만 안다. 플러그인도 Gateway 전체의 실행을 묻지 않는다.
- **서버가 다시 뜬 뒤의 플러그인 업데이트 결과는 두 컴퓨터의 시계를 견줘 가른다** — 요청 때 본 `lastUpdate` 를 저장하지 않는다. Gateway 의 시계가 크게 틀리면 예전 실패를 이번 것으로 읽거나, 이번 실패를 놓치고 5분 뒤 「응답이 없습니다」 가 된다.
- **Windows 러너** — 러너에 Windows 서비스 방식이 없어 앱의 러너 연결은 macOS·Linux 만이다. Windows 는 「Windows 지원 예정」(앱 명령 `unsupported`). 러너의 Windows 지원이 먼저다(스펙 「범위 밖·이월」).
- **Windows 코드 서명** — 인증서가 없어 설치본을 처음 실행하면 SmartScreen 「알 수 없는 게시자」가 뜬다. 넘기는 법은 사용자 매뉴얼 「데스크톱 앱」 절. 업데이트 서명(Tauri)은 따로 한다.
- **데스크톱·브라우저·모바일 알림이 겹친다** — 앱은 서버가 그 사람의 wire 로 보낸 알림을 네이티브로 띄우고, 같은 알림이 웹 푸시·기기 푸시로도 간다. 줄이지 않기로 했다(스펙 6.5 [판단]).
- **첫 로드가 다른 출처로 리다이렉트되면(SSO 등) 10초 뒤 실패 화면이 뜬다** — 메인 창의 이동은 서버 출처에 묶여 있어, 다른 출처 로그인 페이지로 가는 서버는 첫 로드가 끝나지 않은 것으로 본다. 지금 dodok 로그인은 같은 출처라 영향이 없다.
- **러너 설정 경로의 디렉터리가 링크면 그 대상에 새 파일을 만들 수 있다** — 앱은 `config.json` 이 링크면(끊긴 링크 포함) 거절하고, 토큰 파일은 임시 파일 + `rename` 으로 써 링크를 따라가지 않는다. 그러나 그 위 디렉터리(`~/.dodok-runner*`)가 링크면 따라간다. 이미 있는 파일을 덮어쓰지는 못한다. 페이지가 고를 수 있는 경로는 홈 아래 `~/.dodok-runner*` 로 묶여 있다. 위험 낮음.
- **서비스 이름을 경로 해시로 바꾼 러너(0.19.0) 뒤 옛 러너 판으로 내리면 옛 이름 서비스가 하나 더 생긴다** — 옛 판은 해시 이름을 모르므로 `service install` 이 기본 이름으로 다시 등록한다. 내릴 때는 먼저 `dodok-runner service uninstall --config <경로>` 를 새 판으로 돌린다.
- **사람이 확인할 것(자동화로 재지 않았다)** — Finder(Windows 는 탐색기)의 파일을 대화와 스레드에 하나씩 끌어 놓아 첨부되는지 · 실제 https 서버를 앱으로 열어 로그인·wire·알림 한 바퀴 · 「알림 허용」 대화상자와 실제 알림, 알림 누르기로 그 대화 열기 · `/Applications` 설치본의 `dodok://` 링크 · Windows·Linux 빌드 산출물 실행 · 실제 launchd 서비스 등록 한 번 · Dock 배지 숫자·트레이 문구·전역 단축키·앱 설정 창 · 같은 서버 링크는 메인 창이 옮겨 가고 다른 출처 링크는 시스템 브라우저로 열리는지, 러너 tgz 내려받기, 딥 링크 화면의 「취소」 · 실제 Tauri 창 안의 러너 연결 흐름(트레이 「러너 연결…」 포함) · nvm·volta·asdf 로 깐 node 의 PATH 점검 실측.

**대화 화면 다듬기·첨부 사진 크게 보기(2026-12-20)** — 스펙 `docs/superpowers/specs/2026-12-20-chat-view-polish-design.md`, 계획 `docs/superpowers/plans/2026-12-20-chat-view-polish.md`.

- **목록 스크롤의 남은 문제 셋(이 작업 전부터)** — ① 1440px 에서 끝에 붙은 채 새 글 넷이 60ms 간격으로 오면 끝까지 64px 이 남는다. Firefox 는 80ms 간격 새 글 다섯 뒤에 340번 중 69번 64~342px 이 남고, 390px 에서는 새 글 둘만 잇달아 와도 거의 늘 64px 이 남는다. 390px 터치 흉내(Chromium)에서는 끝에서 긴 답이 스트리밍된 뒤 173~333px 이 남는 일이 10번 중 5번이고, 그 뒤로는 새 글도 따라가지 않는다 ② 390px 터치 흉내에서 맨 위에 닿으면 자리가 0 에 머문 채 과거 쪽을 잇달아 받는다(실제 폰은 보지 않았다). 390px 의 Chromium·WebKit 에서는 위로 이어 받을 때마다(8번 중 8번) 보던 글이 화면 밖으로 간다 ③ 긴 글 30개가 쉬지 않고 몰려오면 끝을 크게 놓친다 — 1440px 의 Chromium·WebKit 에서 각각 5번 중 4번 1,700~5,400px 이 남았다(Firefox 는 0번). 120ms 간격 25개에서도 세 엔진을 함께 돌려 머신이 바쁘면 Firefox 1440px 이 놓친다(창을 열고 10번 중 3번, 열지 않고 10번 중 1번. Firefox 만 돌리면 24번 중 0번).
- **터치 기기에서 이어 받는 도중 「최신 메시지로」를 누르면 끝에 못 선다** — 결과로 가기로 받은 떨어진 창이 남은 세션에 다시 들어가, 아래로 이어 받는 0.6~1초 사이에 누를 때다. 390px 터치 흉내(Chromium)에서 59번 중 10번 끝까지 22,000~27,000px 이 남았다(간 글을 붙들기 전 코드는 75번 중 22번). 원인: virtual-core 가 터치가 있는 Mac 을 iOS 로 보고 미뤄 둔 보정을, 목록을 최신 쪽으로 갈아 끼운 뒤에 더한다(`_flushIosDeferredIfReady`) — 옛 목록 기준의 값이라 끝에 섰던 목록이 맨 위로 튄다. 실제 iPhone 은 보지 않았다. 고칠 길: 끝으로 간 뒤 잠깐 끝을 다시 겨누거나(첫 붙임의 `pin` 처럼), 갈아 끼울 때 미룬 보정을 버린다(`scrollToOffset` 이 버린다).
- **스레드를 크게 보는 동안의 본 목록** — ① 숨은 동안 답이 스트리밍되면 올려 읽던 글이 움직인다(세 엔진 30번 중 10번, 300·2,500px 올린 사람. 끝으로 끌려가지는 않는다) ② 크게 연 링크로 들어와 5초 넘게 있다 「패널로 보기」를 누르면 원글에 서지 않는다 — 붙드는 시간(`useJump.ts` 의 `AIM_MS`)이 숨은 채 끝난다.
- **링크로 간 글을 붙드는 동안의 작은 것** — ① 도착한 바로 그 순간의 PageDown·PageUp 한 번이 씹힌다(40번 중 먹은 횟수: WebKit 2, Firefox 15. 60ms 뒤에는 25·39) ② 손을 댔다는 이벤트 없이 프레임마다 1px 이하로 옮기면 놓지 않고 되돌린다(스크립트 흉내. `useJump.ts` 의 `moved` 문턱이 1px) ③ 끝 80px(`STICK_PX`) 안의 글로 간 뒤 아래 글이 커지고 새 글이 오면 끝으로 가며 간 글이 밀려 나간다.
- **`@tanstack/react-virtual` 을 올릴 때 다시 볼 것** — `useJump.ts` 의 `useHoldAim` 이 virtual-core 의 비공개 `scrollState.lastTargetOffset` 을 고치고 `scrollOffset` 을 직접 적는다. `MessageList.tsx` 의 `observeElementOffset`·`measureElement`·`followOnAppend` 는 숨은 목록의 0 을 거른다. 이름이나 순서가 바뀌면 오류 없이 듣지 않는다. `jumpList.test.tsx` 「간 글을 붙든다」와 `MessageList.test.tsx` 「스레드를 크게 보는 동안 숨었다 다시 보인다」가 통과하는지 보고, 세 브라우저에서 먼 글의 링크로 가 본다.
- **승인이 정해질 때 읽던 자리를 잃는 경우가 남았다** — 카드가 글로 옮겨 갈 때 자리를 지키지만, 그 전에 결정 단추가 빠져 카드가 줄면서 끝 80px(`STICK_PX`) 안에 들면 끝으로 간다(1440px 에서 100·150px, 390px 에서 180px 올린 사람). 220px 올린 사람이 직접 Enter 로 허용해도 끝으로 간다 — 결과 글로 옮기는 `ApprovalCard.tsx` 의 `focus()` 탓으로 보이나 확인하지 않았다. 끝 가까운 글을 링크로 처음 열었을 때도 100px 남짓 끌려갈 수 있다(jsdom 흉내에서만 났고 브라우저 여덟 번에서는 나지 않았다).
- **승인 알림 줄과 카드의 작은 것** — 알림 줄의 「외 N」이나 첫 승인이 바뀌면 `role="status"` 글이 다시 읽힌다(스펙은 처음 뜰 때 한 번). 묶음 줄의 카드는 가운데, 버블·글의 카드는 왼쪽 정렬이다.
- **폰에서 하위 묶음 줄의 「승인 대기」가 잘린다** — 390px 에서 `@dev → @coder` 처럼 이름이 긴 줄은 63px 배지 가운데 36px 이 묶음 밖으로 나가 가려진다(1440px 은 0). 카드와 단추는 다 보인다. 이 작업 전 코드도 같은 줄의 이름·배지가 모두 `shrink-0` 이라 전부터로 보인다(재지는 않았다). 고칠 길: `ReplyBundle.tsx` 의 「@부른 쪽 → @핸들」 칸을 줄어들게(`min-w-0 truncate`) 한다.
- **1440px 에서 스레드를 열면 1명 칩이 스레드 작성기에 세로로 쌓인다** — 패널 작성기 351px 에 칩 셋이 세 줄로 놓여 높이가 176px 이고 글이 「모델 기…」로 잘린다. 이 자리의 코드는 이 작업에서 바뀌지 않았다. 고칠 길: 좁은 화면처럼 단추 하나로 모은다(`AgentSettingsBar.tsx` 의 `singleAgent`).
- **Mermaid — 화면을 멈추는 원문은 기기마다 한 번은 멈춘다** — 그리기가 앱과 같은 스레드라 도는 중에 끊지 못한다. 멈춘 원문은 해시로 기억하므로 원문을 조금 바꾸면 그때마다 한 번씩 멈춘다. 그리는 중에 앱이 강제로 꺼져도 멀쩡한 그림이 한 번 막힌다(「그래도 그리기」로 풀린다).
- **Mermaid — 그림을 「이미지를 새 탭에서 열기」로 열면 원문에 숨긴 바깥 주소로 요청이 나간다** — `blob:` SVG 가 문서로 열리면 앱의 CSP(`img-src https:`)를 물려받는다. 글을 보는 동안은 0 이고 스크립트는 돌지 않는다. 고칠 길: `mermaid.ts` 의 `mermaidImage` 가 SVG 에서 바깥을 가리키는 `src`·`href`·`url()` 을 걷는다.
- **Mermaid — 문구가 어긋나는 드문 경우** — 문법이 틀린 원문 가운데 일부(128개 중 `timeline` 하나)는 Mermaid 가 `TypeError` 를 내 「다시 시도」가 보인다(눌러도 같다). 400kbps 보다 느린 망에서는 조각이 큰 종류가 30초를 넘겨 「불러오지 못했습니다」가 될 수 있다(추정).
- **코드 블록 안의 멘션 토큰이 해시 링크 원문으로 보인다** — `[@mia](#mention-…)` 꼴이다. `mentionMarkdown.ts` 의 `mentionsToMarkdown` 이 코드 안을 가리지 않는다.
- **들여쓴(공백 4칸) 코드로 시작하는 이어진 글은 행의 동작 단추가 「코드 복사」와 조금 겹친다** — `MessageItem.tsx` 의 `STARTS_WITH_FENCE` 가 펜스만 본다. 단추 가운데는 눌린다.
- **도구 줄이 실제와 다르게 보일 수 있는 자리** — ① 러너가 여러 줄 가운데 일부만 가린 수정은 웹이 알 수 없어 줄 수가 실제보다 적게 나온다 ② 끝난 실행에서 안 닫힌 추론은 「생각 중…」(`InlineActivity.tsx` 의 `ReasoningLine`), 단계는 「진행 중」(`RunTimeline.tsx`)으로 남는다 ③ 접었다 다시 편 활동 카드는 기록을 다시 받기 전까지 잠깐 「결과 없음」일 수 있다 ④ 500줄을 넘는 수정은 펼칠 때 줄 수만큼 DOM 을 만든다.
- **초점이 `body` 로 가는 자리 둘** — ① 글 수정 칸을 Esc 로 닫을 때(이 작업 전 커밋에서 재현하지는 않았다) ② 첨부 사진을 크게 보는 중 그 세션이 닫힌 뒤 창을 닫을 때 — 작성기가 `hidden` 으로 가려져 돌려줄 단추가 보이지 않는다.
- **글 없는 목록만 둔 채 다른 세션으로 옮기면 그 빈 목록이 옮겨 간 작성기에 남는다** — 초안 처리가 `isEmpty` 로 판정해 편집기를 비우지 않는다(코드로만 봤다). 잃는 글은 없다.
- **사람 DM 을 여는 중에 같은 세션에서 스레드·프로필 패널을 열면 DM 으로 가지 않는다** — `usePersonDm.ts` 가 주소(pathname)가 바뀌면 떠난 것으로 본다.
- **사람이 확인할 것(실제 폰 — 자동화는 터치 흉내와 Playwright WebKit 으로만 봤다)** — ① 빈 작성기를 누른 다음 승인 단추를 한 번 눌러 바로 눌리는지, 화면 키보드가 내려가며 화면이 움직일 때도 그런지 ② iPhone 에서 위로 올려 읽는 중 승인이 정해질 때 읽던 자리가 그대로인지 ③ 첨부 칩에서 사진(크게 보기)과 X(24px)를 잘못 누르지 않는지.

**세션 고정과 그룹(2026-12-20)** — 스펙 `docs/superpowers/specs/2026-12-20-session-groups-design.md`, 계획 `docs/superpowers/plans/2026-12-20-session-groups.md`. 저장과 끌기는 사이드바 섹션과 같은 코드(`apps/web/src/features/grouping/`)라, 따로 적지 않은 것은 두 화면에 모두 해당한다.

- **탭을 숨긴 채 닫으면 줄 선 변경이 사라진다** — 저장은 배치마다 하나씩 나간다. 앞 저장이 끝나기 전에 또 바꾸고 탭을 숨기면 뒤 저장은 탭이 다시 보일 때까지 나가지 않는다(TanStack Query 가 보이는 탭에서만 잇는다). 돌아오면 나가고, 숨긴 채 닫으면 잃는다.
- **첫 저장이 응답하지 않으면 뒤 저장이 모두 기다린다** — PUT 에 시간 제한이 없다. 기다리는 동안 다른 탭의 배치도 그려지지 않는다. 고칠 길: `layoutSync.ts` 의 `mutationFn` 이 `api` 의 `signal` 에 시간 제한을 준다(재지 않았다).
- **내 저장의 wire 메아리가 응답보다 늦으면 화면이 잠깐 되돌아간다** — 바로 그때 또 바꾸면 앞 변경이 사라질 수 있다. 늦은 wire 를 흉내 낸 무작위 시험 600번에서 5번 났고, 늦추지 않으면 나지 않았다. 고칠 길: 배치에 차례 번호를 두어 옛 메아리를 버린다(재지 않았다).
- **세션 배치를 다시 받는 동안의 좁은 틈 셋(사이드바에서는 재지 않았다)** — ① 그사이 온 다른 탭의 배치를 늦게 닿은 옛 GET 응답이 덮는다 ② 그 채널을 떠났다 응답 전에 돌아오면 그사이 닫힌 세션을 모른다 ③ 줄을 들기 전에 나간 GET 이 끄는 도중에 도착하면 바로 그려진다(코드로만 봤다). ①②는 다음에 다시 받을 때 맞는다.
- **사이드바 — 폰에서 키보드로 줄을 든 채 시트를 닫으면 다른 탭의 배치가 막힌다** — 390px 에서 섹션의 줄을 스페이스로 들고 시트의 닫기 단추를 누른 뒤 다른 탭에서 섹션 이름을 바꾸면, 시트를 다시 열어도 옛 이름이다. 새로 고치면 낫는다. 세션 목록은 `SessionGroups.tsx` 가 사라질 때 미루기를 풀어 이렇지 않다. 고칠 길: 그 정리를 `grouping/dnd.tsx` 의 `GroupDndProvider` 로 옮겨 언마운트 때 `release.current?.()` 를 부른다.
- **폰 시트 안에서 키보드로 든 줄을 Esc 로 취소하면 시트도 닫힌다** — 세션 목록과 사이드바가 같다. 사이드바 쪽은 이 작업 전부터 있었다.
- **스크롤할 수 있는 세션 목록에서는 빈 「고정」 자리가 처음에 가려진다** — 줄을 들어도 화면 위쪽에 가려 있다. dnd-kit 이 자리가 생긴 만큼 스크롤해 든 줄을 손 밑에 붙잡기 때문이다. 위로 끌면 스크롤되어 나온다.
- **`layoutSync.ts` `useUpdate` 의 `useCallback` 의존성에서 `opts` 를 빼지 않는다** — oxlint 에 `exhaustive-deps` 를 켜면 빼라고 한다. 빼면 채널을 옮긴 뒤의 첫 저장이 앞 채널의 배치로 지금 채널을 덮는다.
- **사람이 확인할 것** — 실제 iOS·Android 에서 세션을 길게 눌러 끌기(짧게 밀면 스크롤되는지, 시트가 닫히지 않는지). 자동화는 Chrome 의 터치 흉내로만 봤다.

**아이콘 단추 툴팁(2026-12-20)** — 스펙 `docs/superpowers/specs/2026-12-20-icon-tooltips-design.md`, 계획 `docs/superpowers/plans/2026-12-20-icon-tooltips.md`. 앞의 셋이 툴팁의 것이고, 뒤의 넷은 그 작업과 이어진 목록 다시 받기 고침을 확인하다 찾은 문제다.

- **보통 코드 블록의 「코드 복사」는 브라우저 설명(`title`)으로 뜬다** — Streamdown 이 단추를 안에서 그려 감쌀 자리가 없다. 바꾸려면 `components.code` 를 통째로 갈아 색칠·스트리밍·Mermaid 연결을 다시 만들어야 한다. Mermaid 블록의 「코드 복사」는 우리가 그려 툴팁이 뜬다.
- **WebKit 에서는 마우스를 움직이지 않아도 새로 나타난 단추의 툴팁이 뜬다** — 스레드 메인 보기의 「채널로 돌아가기」에 마우스를 둔 채 Esc 로 나가면 그 자리에 생긴 「세션 목록」의 이름이 뜬다. 움직이면 사라진다. Chromium·Firefox 는 뜨지 않는다. 고치지 않는다.
- **올리자마자 누른 단추가 나중에 사라지면 다음 툴팁이 0.3초를 기다리지 않는다** — 0.3초가 되기 전에 누르고, 단추가 클릭을 `preventDefault` 하며(라우터 `Link` 등) 0.3초를 넘겨 남아 있다가 떼일 때다. Radix 의 기다림이 누름에 끊기지 않아 숨은 채 열린 것으로 남는다(jsdom 시험으로만 봤다). 그다음부터는 정상이다.
- **REST 상한에 걸리면 owner·admin 화면이 `/ops/status` 를 덩달아 다시 받아 그것도 429 가 된다** — 429 가 운영 사건(`ops.ratelimit`)이 되고, wire `ops.event` 가 상태 조회를 다시 받게 한다. 429 가 나는 동안만이고 그 밖에는 나지 않는다.
- **서브세션 목록을 받는 중에 서브세션을 여럿 열면 요청이 몰린다** — 이벤트마다 받던 것을 버리고 새로 받는다(`apps/web/src/api/queries.ts` `refetchLatest`). 목록 응답을 1.5초 늦추고 10개를 열면 31번이고, 늦추지 않으면 1번이다. 고칠 길: 이벤트마다가 아니라 묶어서 한 번 받는다.
- **첫 목록을 받는 사이의 변화 둘이 묻힌다** — 첫 `GET /agents` 사이에 온 `agents.changed`, 첫 자식 목록을 받는 사이의 서브세션 지우기(부모의 수만 바뀐다)다. 값이 없는 첫 받기에는 무효화가 듣지 않는다. 고칠 길: 두 자리(`realtime/handlers.ts` `agents.changed`, `features/conversations/cache.ts` `applyConversation` 의 자식 수 비교)도 `refetchLatest` 로 받는다.
- **서버가 알리지 않는 드문 변화가 화면에 남는다**(코드로만 봤다) — 멤버 비활성화에서 로그인 세션 지우기가 실패하면 500 이 나가며 `people.changed` 를 내지 않는다(`apps/server/src/modules/members/manage.routes.ts`). 고칠 길: 실패해도 `people.changed` 를 낸다.

**첨부 파일 보기(2026-12-20)** — 스펙 `docs/superpowers/specs/2026-12-20-file-viewer-design.md`, 계획 `docs/superpowers/plans/2026-12-20-file-viewer.md`.

- **PDF 의 글을 긁거나 찾을 수 없고 링크도 눌리지 않는다** — 쪽을 그림(canvas)으로만 그린다(스펙 2장이 뺐다). 화면 낭독기에는 「n쪽」만 읽힌다. 고칠 길: PDF.js 의 글자 층을 canvas 위에 얹는다.
- **마크다운 파일의 다이어그램에도 Mermaid 의 남은 문제가 그대로 있다** — 위 「대화 화면 다듬기」 의 「이미지를 새 탭에서 열기」와 화면을 멈추는 원문. 파일을 보는 동안의 바깥 요청은 0 이다(https 주소로 쟀다).
- **100 KiB 에 가까운 글은 느린 폰에서 열 때 잠깐 멈춘다** — CPU 를 4배 늦춘 390px 흉내에서 가장 긴 멈춤이 마크다운 1.0초(`- a` 6,600줄), 보통 코드 0.2~0.7초, 압축된 한 줄 `.js` 1.1~1.4초, 아랍 문자가 이어진 `.ts` 2.9초다. PC 는 가장 느린 것도 0.6초다. 코드는 워커가 칠하므로(`codeWorkerClient.ts`) 남은 것은 글과 칠한 칸을 한꺼번에 화면에 넣는 시간이다. 한도는 `readText.ts` 의 `RICH_MAX_BYTES`, `shikiEngine.ts` 의 `MAX_TOKENS`, `markdownGuard.ts` 의 상수들이다.
- **압축된 `.js` 와 아주 큰 `.css` 는 뒤쪽이 칠해지지 않는다** — 칸 상한(`MAX_TOKENS` 15,000)에 닿는다. 98 KB 에서 압축된 `.js` 는 글자의 19~78%, 보통 `.css` 는 13% 가 색 없이 남는다. 보통 `.ts`·`.tsx`·`.json` 은 끝까지 칠해진다. 상한을 올리면 위의 멈춤이 그만큼 길어진다.
- **`「` 나 `」` 만 수만 자 이어진 글은 화면을 멈춘다** — 1만 자 0.8초, 3만 3천 자(99 KB) 27초. 브라우저의 줄 배치가 쓰는 시간이라 글자 그대로 보여도 같다. 고칠 길: CSS `text-spacing-trim: space-all`(1만 5천 자가 3.0초 → 3ms). 전각 괄호의 모양이 달라지는지 먼저 본다.
- **무거운 메시지가 여럿인 채널은 열 때 그만큼 멈춘다** — 하나가 0.2초인 글(`- a` 6,600줄, 긴 링크·주소 글) 10개에 2.2~2.4초. 목록이 줄 높이를 어림해 처음에 여러 개를 한꺼번에 그린다.
- **스트리밍 중인 병든 글은 글자가 늘 때마다 멈춘다** — `http://a.b/` 뒤에 `!` 98,000개면 한 번에 4.4초, `*a ` 2,900자 문단 33개면 1.3초. `isRiskyToSplit` 이 문단마다 1,000개까지만 보고 주소 끝의 기호는 보지 않는다. 확정된 글은 0.05초다.
- **스트리밍 중 글자 그대로 보이는 글의 끝에 닫는 기호가 더 보인다** — 인용 150겹 뒤의 `**굵게 ` 끝에 `**` 가 붙는다. 확정되면 사라진다.
- **거둔 순간에 같은 코드가 다시 나타나면 색이 오지 않을 수 있다** — 맡긴 일이 버려지고 `codeHighlight.ts` 의 `paint` 가 이어 돌기 전의 아주 짧은 틈이다. 일부러 그 틈에 끼운 모의에서만 36,000번 가운데 3번 났고, 블록이 다시 나타나면 칠해진다. 고칠 길: 결과가 `undefined` 인데 기다리는 블록이 있으면 한 번만 다시 맡긴다.
- **한 메시지에 병든 코드 블록이 잇달아 있으면 뒤 블록의 색이 그만큼 늦다** — 서로 다른 병든 `.go` 10개 뒤의 보통 블록이 18초 남짓 뒤에 칠해진다. 글자와 화면은 그동안 멀쩡하다.
- **병든 코드가 워커를 끝낸 뒤 새 워커의 조각을 받지 못하면 새로고침할 때까지 코드에 색이 없다** — 경고도 남지 않는다. 보통은 HTTP 캐시에서 다시 뜬다.
- **띄어쓰기 없이 2,000자 넘게 이어진 이모지는 끊은 자리의 한 글자가 깨져 보일 수 있다** — `shikiEngine.ts` 가 긴 줄을 이모지 가운데에서 나눈다. 글자는 빠지지 않는다. 화면으로는 보지 않았다.
- **WebKit 에서 쪽 크기가 섞인 PDF 는 End·Home 한 번에 끝까지 가지 않는다** — 처음 보는 쪽의 크기를 알 때마다 읽던 자리를 맞추느라 스크롤 값을 쓰고, 그 쓰기가 부드러운 스크롤을 끊는다. 쪽 크기가 모두 같으면 쓰지 않아 한 번에 간다. 고칠 길: 스크롤이 멈춘 뒤에 자리를 맞춘다.
- **쪽이 아주 많은 PDF** — 쪽마다 요소를 만들어 10만 쪽이면 1.4초 멈춘다. Chromium 은 요소의 높이 한도 때문에 1440px 폭에서 2만 쪽, 300% 에서 약 5,800쪽부터 끝쪽에 닿지 못한다.
- **선이 아주 많은 PDF 쪽** — 선 200만 개짜리 한 쪽(4.6 MB)을 그리는 동안 20초 넘게 응답하지 않는다.
- **아랍 문자와 방향 제어 문자가 섞인 1 MiB 한 줄** — 여는 데 9초 멈춘다. 다른 글자의 1 MiB 한 줄은 0.12초 이하다.
- **사람이 확인할 것** — ① 실제 iPhone·안드로이드에서 쪽이 많은 PDF 를 끝까지 내리고 300% 로 키울 때 앱이 다시 뜨지 않는지 ② 데스크톱 앱(macOS·Windows·Linux 웹뷰)에서 PDF·마크다운이 그려지고 「내려받기」가 되는지 ③ 실제 iPhone 에서 쪽 크기가 섞인 PDF 를 손가락으로 튕겨 내릴 때 관성 스크롤이 중간에 끊기지 않는지.
- **새 글이 쌓인 뒤 창을 닫고 이어서 Tab 을 누르면 화면이 그 글로 올라간다** — 닫은 뒤 초점이 화면 밖의 연 단추에 있어서다. 끝에 있던 사람은 끝을 잃는다(사진 크게 보기로 쟀다 — 세 엔진 × 1440·390px). 초점이 이어지는 쪽을 골랐다 — 초점을 놓으면 Tab 이 화면 맨 앞부터 다시 돈다.

**서브에이전트 보기(2026-12-22)** — 스펙 `docs/superpowers/specs/2026-12-21-subagent-view-design.md`, 계획 `docs/superpowers/plans/2026-12-21-subagent-view.md`.

- ~~내장 CLI 에서 추가 응답을 잃는지 확인하지 않았다~~ → **해결**(2026-12-31): 2.1.291 까지는 빈 작업 목록이 끝 알림보다 먼저 와서 잃었다. 이제 목록이 비어도 끝 알림과 그 뒤의 턴을 기다린다. 본 답을 쓰는 사이에 작업이 끝나도 이어서 답한다(`session-process.ts`, 진짜 CLI 로 보는 시험 `claude-real.run.test.ts`).
- **러너가 다시 붙을 때마다 7일치 실행을 훑는다** — 열린 서브에이전트를 찾느라 이벤트 27만 개에서 약 170ms 가 걸린다(`runs/background.ts` 의 `closeLostSubagents`). 고칠 길: 커지면 `SUBAGENT_STARTED` 만 담는 부분 인덱스를 둔다.
- **추가 응답 승인이 오기 전에 시작한 최상위 서브에이전트의 활동은 서버가 버린다** — 러너의 CLI 가 스스로 연 턴에서 서버가 추가 응답 런을 받아 주기 전에 띄운 것이다. 고칠 길: 러너가 그 턴의 다른 이벤트처럼 런 id 를 받을 때까지 쥐었다가 보낸다.
- **도는 동안에는 서버 쪽 이벤트 상한이 없다** — 서브에이전트당 2,000개는 러너가 지키고, 서버는 실행이 끝난 뒤 온 것만 센다. 본 답의 도구 이벤트에도 상한이 없다. 고칠 길: 둘의 상한을 함께 정한다.
- **도구 인자가 1 MB 를 넘으면 러너 연결이 끊긴다** — 도구 인자에 길이 상한이 없고 Socket.IO 가 1 MB 를 넘는 메시지에 연결을 끊는다. 본 답도 같다. 고칠 길: 러너가 인자를 자르고, 웹이 잘린 인자를 도구 이름과 원문으로 보인다.
- **본 답의 재생이 사용자당 분당 300 인 REST 상한을 나눠 쓴다** — 채널에 들어올 때마다 도는 실행 수만큼 부른다. 429 면 소켓 재생으로 물러나 본 답은 지켜지지만, 같은 때 다른 화면의 요청이 429 를 받을 수 있다. 고칠 길: 도는 실행의 재생을 한 요청으로 묶는다.
- **막 시작한 백그라운드 중첩 서브에이전트가 1초쯤 알약에 따로 세어진다** — 첫 작업 목록이 시작 이벤트보다 먼저 와서 `subagentRunId` 와 부모가 없고, 러너가 다음 목록을 1초 묶는다. dev:fake 로 봤다. 고칠 길: 러너가 시작 알림이 오지 않은 서브에이전트를 목록에서 잠깐 뺀다(`packages/claude-runner/src/drivers/claude/tasks.ts`).
- **소켓이 막힌 동안 버블 글이 빠질 수 있다**(이 작업 전부터) — `apps/server/src/realtime/events.ts` 의 `fanoutRunEvent` 가 막힘마다 resync 를 한 번만 보내, 웹이 이어 받은 뒤에 버린 이벤트는 알리지 않는다. 만든 조건으로 섞은 시험 600번에서 12번 났고, 서버 쪽은 코드로만 봤다. 고칠 길: 막힘이 풀려 첫 이벤트를 보내기 전에, 그 사이 버린 것이 있으면 resync 를 한 번 더 보낸다.
- **놓친 이벤트가 있는데 활동 기록이 온전한 것으로 남을 수 있다**(이 작업 전부터) — 처음부터 본 실행이 끝 이벤트를 받으면 `runStore.ts` 의 `addActivity` 가 `complete` 로 둔다. 그 사이 끊겼거나 채널을 떠났으면 가운데가 비는데, 확정된 글은 REST 를 부르지 않고 그대로 그려 도구 줄과 「서브에이전트 시작됨」 줄이 빠진 채 남는다. 고칠 길: 구독 응답의 재생이 반영되기 전에 끝난 실행은 `fromStart` 를 거둔다.
- **`jumpList.test.tsx` 의 시험 하나가 전체 실행에서 한 번 흔들렸다** — `apps/web/src/features/messages/jumpList.test.tsx` 「끝 가까운 글로 간 뒤 아래 글이 늦게 커지면 끝을 따라가지 않고 그 글을 남긴다」가 기대 50, 실제 1500 으로 실패했고 혼자서는 통과했다. 원인은 재지 않았다.
- **실제 CLI·실제 서버·러너로 이은 흐름을 아직 보지 못했다** — 러너는 가짜 SDK 메시지로, 서버와 화면은 가짜 러너(`dev:fake`)로 봤다. 실연 때 볼 것: 전경·백그라운드·중첩의 이벤트 순서, 실행 뒤에 이어지는 활동, 「종료」, 러너를 다시 시작한 뒤 30초에 닫히는 것.

**홈과 찾기(2027-01-02)**

- **거의 모든 글에 있는 말을 찾으면 느리다** — 글 10만 개에서 글의 1%에 있는 말은 31ms, 10%면 205ms, 모두에 있으면 2초다. DB 의 통계가 아직 없는 서버(자료를 막 넣었을 때)에서는 시간 초과로 실패했다. 메시지 찾기는 그대로 두었지만 찾기 창이 전보다 자주 부른다.
- **「새 버전이 있습니다」 는 앱이나 탭을 새로 열 때 뜬다** — 며칠씩 열어 둔 창은 옛 화면으로 남을 수 있다. 한 탭에서 「새로고침」 을 누르면 다른 탭도 새로고침되어 거기서 쓰던 글이 사라진다.
- **실기기를 안 봤다** — iOS 와 안드로이드의 설치한 웹앱, Windows 와 Linux 의 데스크톱 앱.

**AG-UI 1.0 과 견줘 본 것(2026-12-21)** — 내부 `RunEvent` 가 따르는 AG-UI(위 「에이전트 이벤트 표준」)의 1.0 명세(`https://github.com/ag-ui-protocol/ag-ui` 의 `docs/spec/1.0/`)와 견줘, 가져올 만한데 아직 하지 않은 것. 서브에이전트 이벤트는 서브에이전트 보기 스펙(`docs/superpowers/specs/2026-12-21-subagent-view-design.md`)이 맞췄다.

- **구조화된 진행 위젯(`ACTIVITY_SNAPSHOT`·`ACTIVITY_DELTA`)이 없다** — AG-UI 는 대화 글이 아닌 진행 상황(체크리스트·검색 진행)을 메시지 흐름 속 자기 자리를 지키는 위젯으로 보내고, 바뀐 부분만 JSON Patch 로 고친다. 지금 Claude Code 의 할 일 목록(`TodoWrite`)은 활동의 도구 줄 날것으로만 보인다. 고칠 길: 러너가 `TodoWrite` 를 활동 위젯 이벤트로 바꾸고, 웹이 답 버블 안에 체크리스트로 그린다.
- **도구 결과의 이미지·문서가 `[image]` 글자로 바뀐다** — 러너 `toolResultText`(`packages/claude-runner/src/drivers/claude/stream-map.ts`)가 글이 아닌 조각을 `[<type>]` 로 쓴다. AG-UI 1.0 은 `TOOL_CALL_RESULT.content` 에 글 대신 이미지·문서 조각 목록을 담을 수 있다. 고칠 길: 결과 조각을 그대로 싣고 웹이 썸네일로 보인다 — 크기 상한·저장 방식(첨부로 올릴지)·경로 가림을 먼저 정한다.
- **토큰 사용량이 모델 하나·합계만이다** — `RunUsage`(`packages/shared/src/domain/index.ts`)는 모델 하나의 입력·출력 합계라, 서브에이전트가 다른 모델로 돌면 비용 표시가 어긋나고 캐시 읽기·쓰기·추론 토큰 세부를 버린다(캐시를 입력 합계에 넣는 규칙은 이미 AG-UI 와 같다). AG-UI 1.0 은 모델마다 한 항목(`TokenUsage`)이고 `cachedInputTokens`·`cacheWriteInputTokens`·`reasoningTokens` 를 합계의 일부로 따로 적는다. 고칠 길: 서브에이전트 보기와 함께 모델별 항목으로 넓힌다.
- **가져오지 않기로 한 것** — 중단과 재개(interrupt/resume — 승인이 필요하면 실행을 끝내고 다음 실행이 답을 싣는다. dodok 은 실행 안에서 승인 카드로 묻고 프로세스가 기다리는 쪽이 살아 있는 에이전트에 맞다), 청크 이벤트·protobuf·메시지 스냅숏·암호화된 추론값(쓸 곳이 없다). 중지는 `RUN_ABORTED` 가 AG-UI 의 cancelled 결과와 같은 뜻이다. 바깥 AG-UI 클라이언트에 창구를 열 때만 걸리는 것: dodok 의 `STATE_SNAPSHOT` 은 실행 상태인데 AG-UI 에서는 에이전트 공유 상태 문서다.

**실물 확인**

- **봇 도구를 실물로 본 것은 런 0회 하네스(이 브랜치로 빌드한 러너 tgz — 판 0.9.0 그대로 + 설치본 2.1.330 + 가짜 Messages API + 스크래치 가짜 HTTP MCP, `docs/guides/live-smoke.md` 합격 기준 17)다 — 모델 런 0회.** `appMcp: "all"` 에서 `mcp__hxmcp__hx_echo` 가 CLI 요청의 지연 도구 목록에, `"off"` 에서 「no longer available」, 러너·서버 로그에 헤더 값 0.
- **러너 봇을 실물로 본 것은 런 0회 하네스(이 브랜치로 빌드한 러너 tgz — 판 0.8.0 그대로 + 설치본 2.1.330 + 가짜 Messages API, `roots: []`·스크래치 `botsDir` — 봇 폴더 cwd·`SOUL.md`·`<bot-definition>` 한 벌·정의 수정 뒤 새 세션, `docs/guides/live-smoke.md` 합격 기준 16)다 — 모델 런 0회.**
- **에이전트 명령을 실물로 본 것은 런 0회 하네스(이 브랜치로 빌드한 러너 tgz — 판 0.7.0 그대로 + 설치본 2.1.330 + 가짜 Messages API — 목록·`/context`·`/compact`·`allowed-tools` 명령의 승인 카드·settings.json 표지 0)와 실물 dev Gateway 2026.9.5(`/status`·`/help`·`/whoami` 답 글, `/restart` 막힘)이다 — 모델 런 0회.**
- **러너 일반화를 실제 러너 설치본·번들 CLI 로 본 것은 실연(`docs/superpowers/reports/2026-10-30-runner-generalization-live-smoke-report.md` — 가짜 Messages API, 모델 런 0회)이다.** 앱에서 만든 프로젝트 디렉터리에서 CLI 가 도는 것(`cwd` 세 방법)·지시 틀·천장 카드 넷·옛 설정 거절·DB 와 서버 로그에 러너 머신 절대 경로 없음을 그 절이 본다.
- **에이전트 DM 을 실물 dev Gateway(2026.9.5)로 본 것은 실연(`docs/superpowers/reports/2026-10-27-agent-dm-live-smoke-report.md` — 가짜 claude CLI·Claude 러너 하네스, 모델 런 0회)이다.** OpenClaw·러너 에이전트가 받는 DM 줄·참여자·릴레이 줄·「이 DM 의 지시」의 자리, 러너의 DM 틀·턴 사실, DM 런의 대화 밖 전송 거절을 그 절이 본다. 원격 Gateway 판과 실제 모델로는 아직 안 봤다.
- **채널 세션을 실물 dev Gateway(2026.9.5)로 본 것은 실연(`docs/superpowers/reports/2026-10-26-channel-sessions-live-smoke-report.md` — 가짜 claude CLI·Claude 러너 하네스, 모델 런 0회)이다.** 대화 id 키의 두 세션이 따로 맥락을 갖는 것·message 툴 호출의 세션 키·대화 밖 전송 거절·마이그레이션 뒤 「이전 대화」 이어짐을 그 절이 본다. 원격 Gateway 판과 실제 모델로는 아직 안 봤다.
- **데스크톱 앱을 실물로 본 것은 에이전트가 띄운 디버그 번들 스모크(`docs/guides/live-smoke.md` 「데스크톱 앱 스모크」 절 — 임시 HOME·`dev:fake`·이 워크트리의 러너 tgz)다.** 서명·공증된 릴리스 빌드, 실제 서버, Windows·Linux 실행, 실제 launchd 등록, 알림 허용은 위 「데스크톱 앱」 의 「사람이 확인할 것」.
- 네이티브 푸시를 실제 APNs·FCM·기기로 본 적은 없다(위 이월). 서버 쪽 통로·자격 증명 읽기·기기 등록·운영 사건은 가짜 APNs·FCM 통합 테스트까지만 안다.

- **자동화는 실물 Gateway·러너로 보지 않았다** — 서버 통합 테스트(가짜 Gateway·플러그인 — 인바운드 보낸 사람 `system:automation`)와 `dev:fake` 브라우저 검증(가짜 Gateway 의 `dev:fake inbound reactions` 줄의 `sender`)뿐이다. 실제 OpenClaw 코어가 `system:automation` 보낸 사람과 이름(「자동화 <이름>」)을 모델 입력에 어떻게 싣는지, 실제 모델이 웹훅 블록 안의 지시를 따르지 않는지는 모른다 — 모델 런이 필요하다.
- **리액션을 실물 dev Gateway(2026.9.5)로 본 것은 실연(`docs/superpowers/reports/2026-10-07-reactions-live-smoke-report.md` — 가짜 claude CLI·Claude 러너 하네스, 모델 런 0회)이다.** 반응 블록이 실제 OpenClaw 의 모델 입력과 러너 턴 사실에 실리는 자리·글을 그 절이 본다. 실제 모델이 그 블록을 요청이 아니라 사실로 읽는지는 모른다.
- **멀티 Gateway 를 실물로 본 것은 실연(`docs/superpowers/reports/2026-10-05-multi-gateway-live-smoke-report.md` — 로컬 실물 dev Gateway 둘, 런 0회 하네스, 모델 런 0회)이다.** 같은 id 두 에이전트의 멘션·한쪽 끄기/지우기·hello 때 프롬프트 다시 보내기·다시 실행·옮기기 충돌을 그 절이 본다. 원격 Gateway 판에서는 아직 안 봤다(위 「플러그인·OpenClaw 버전」).
- **Claude 러너를 실제 번들 CLI 로 본 것은 런 0회 하네스(`docs/guides/live-smoke.md` 「Claude 러너 런 0회 하네스 — 번들 CLI + 가짜 Messages API」 절, 결과 `docs/superpowers/reports/2026-09-29-claude-runner-harness-live-smoke-report.md` — 모델 자리만 로컬 가짜 Messages API)와 실연(`docs/superpowers/reports/2026-09-29-claude-runner-live-smoke-report.md` — 모델 런 3회, OpenClaw 쪽은 `dev:fake` 가짜 Gateway)이다.** 실연은 멘션·도구·스트리밍·운영 비용과 규칙 변경 뒤 `resume`(위 이월 첫 줄)을 봤다. **승인 카드·`post` 카드·파일·`@dev` 릴레이는 모델로 보지 않았다** — 기계 경로는 하네스가 봤고, 모델이 `post` 의 `components` 를 스키마에 맞게 쓰는지는 모른다.
- **팀을 실물 dev Gateway(2026.9.5)로 본 것은 실연(`docs/superpowers/reports/2026-09-27-team-live-smoke-report.md` — 모델 런 0회)이다.** 사람 둘이 쓴 채널에서 에이전트 헤더 「참여자:」가 실제로 온 사람만 싣는지와 member 의 승인 거부를 그 절이 본다. 실연이 새로 찾은 것은 그 절에 있다. 원격 Gateway 판에서는 아직 안 봤다(위 「플러그인·OpenClaw 버전」).
- **스레드를 실물 dev Gateway(2026.9.5)로 본 것은 스파이크(ADR 0006 — 모델 런 0회)와 실연(`docs/superpowers/reports/2026-09-26-threads-live-smoke-report.md`)이다.** 실연이 새로 찾은 것은 그 절에 있다. 원격 Gateway 판에서는 아직 안 봤다(위 「플러그인·OpenClaw 버전」).
- **PWA·푸시를 실물 dev Gateway(2026.9.5)로 본 것은 실연(p4-t9 — 런 0회 하네스 7/7 + 모델 런 1회, `docs/superpowers/reports/2026-09-24-pwa-push-live-smoke-report.md`)이다.** Playwright 로 실제 FCM 을 받으려면 기본 인자 `--disable-background-networking` 을 빼야 한다(14.4.3-A). 자동화가 원리상 못 잰 것(실제 OS 알림 클릭·설치 끝까지·macOS 알림 모양·가려진 창)은 14.3 — 사람이 한 번 봐야 한다. 브라우저 검증이 알림 누르기를 잰 것은 서비스 워커 안 합성 클릭(신뢰된 클릭만 허용되는 `waitUntil`·`focus`·`openWindow` 를 대행)이라, OS 창이 실제로 앞으로 오는지는 모른다.
- 첨부를 실물 dev Gateway(2026.9.5)로 본 것은 스파이크(모델 런 2회), 실연(a3-t11 — 런 0회 하네스 합격 기준 9/9 + 모델 런 2회, `docs/superpowers/reports/2026-09-23-attachments-live-smoke-report.md`), 결함 A 고침 확인(a3-t13 — 런 0회, 같은 리포트 「13.7 결함 A 고침의 실물 확인」)이다. 9.4 런타임과 원격 Gateway 는 아직 안 봤다(위 이월). 자동화가 원리상 못 잰 것(실제 OS 클립보드 붙여넣기·끌어다 놓기·Safari 초점)은 `docs/guides/live-smoke.md` 「첨부(Phase 2 ③) — 사람이 볼 것」 — 사람이 한 번 봐야 한다.
- 승인을 실물 Gateway·실제 모델로 본 것은 스파이크 1회뿐이다. 웹 화면까지 실물로 도는 절차는 `docs/guides/live-smoke.md` 「승인(Phase 2 ①)을 실물에서 보기 — 절차」.
- 자동 검증이 원리상 못 재는 것들(실제 소리·OS 알림 클릭으로 탭이 앞에 오는가·권한 팝업 모양·잠금 화면·VoiceOver 가 조건부 `aria-live` 를 읽는가)은 **1차 검증도 재검증(p2-t13)도 못 쟀다** — 사람이 한 번 봐야 한다. 절차와 「재검증이 대신 어떻게 흉내 냈나」는 `docs/guides/live-smoke.md` 「사람이 눈·귀로 확인할 것」 절.
- 승인 재접속 복구의 「**서버 재기동 뒤** 미해결 승인이 돌아온다」는 `dev:fake` 로는 끝내 못 본다 — 서버를 재기동하면 가짜 Gateway 도 상태를 잃기 때문이다. 재검증은 서버를 살린 채 wire 소켓만 끊어 「앱이 구독 ack 로 미해결을 되살린다」까지만 확인했다(p2-t13 시나리오 5). 실물 Gateway 의 `approvalReplay` 경로는 다음 실연 몫이다(`docs/guides/live-smoke.md` 「승인(Phase 2 ①)을 실물에서 보기 — 절차」).

---

## 9. 리스크와 대응

| 리스크 | 영향 | 대응 |
| --- | --- | --- |
| OpenClaw 프로토콜/플러그인 SDK 변경 속도가 빠름 (월 단위 릴리스) | 연동 파손 | Gateway와 동일 버전 핀 + 동반 업그레이드, `protocol.schema.json` 기반 계약 테스트, 어댑터 레이어로 격리. CHANGELOG의 "Deferred to next wire version" 항목을 릴리스마다 확인 |
| 원격 Gateway ↔ 서버 브리지 네트워크(방화벽·TLS·터널·재연결) | 인바운드/아웃바운드 유실 | 플러그인 아웃바운드 접속(Gateway 쪽 포트 개방 불필요), 지수 백오프 재접속, 플러그인 측 아웃바운드 큐 + `runId` 중복 제거, 브리지 헬스 상태를 UI에 표시 |
| 채널 플러그인의 `components` 확장이 문서만큼 일반화되어 있지 않을 수 있음 | UI 요구사항(F-5) 지연 | Phase 0에서 검증. 실패 시 대안: 에이전트에게 우리 전용 `ui_render` 툴(`registerTool`) 제공 |
| 두 경로(플러그인·WS)로 같은 응답이 중복 수신 | 메시지 중복/순서 꼬임 | `runId` 기준 dedupe, 플러그인 경로를 "정본", WS 경로를 "미리보기"로 고정 |
| OpenClaw 채널 봇 루프 보호가 우리 릴레이를 차단 | 릴레이 불능 또는 이중 상한 | 확인 끝(ADR 0002 7절): 기본값은 막지 않는다 — 플러그인이 사실을 넘길 때만 동작(20회/60초). 조정은 사실 전달 여부 + 채널 설정, 결정은 ADR 0002 12절 3 |
| 에이전트 간 릴레이 무한 루프·비용 폭주 | 비용·소음 | 턴 상한, 쌍 허용 목록, 반복 해시 감지, 채널별 일일 런 상한 |
| claude-cli 재개 세션이 채널 프롬프트 변경을 무시(ADR 0003 3절) | 에이전트가 옛 규칙으로 답함 | 서버가 세션별 프롬프트 리비전을 추적해 불일치 시 `ChannelPromptContext` 동봉(10장 #1), 확실히 하려면 새 세션(새 키 — 채널 세션 스펙 결정 6), 업스트림 보고는 보류(#20) |
| 디바이스 페어링·토큰 관리가 셀프호스팅 사용자에게 어려움 | 온보딩 이탈 | 설정 마법사에서 `PAIRING_REQUIRED` 안내·요청 ID 표시·재시도. 디바이스 키·토큰은 서버 `data/`에만 저장 |
| `openclaw` 패키지 크기(unpacked 200MB급) | 플러그인 설치·CI 시간 | devDependency로만 사용, CI 캐시, 플러그인 번들은 SDK를 external로 두고 Gateway가 제공하는 것을 사용 |
| 노드 exec 이벤트 best-effort | 작업 로그 누락 | UI에 "일부 누락 가능" 표시, `approval.history`·`chat.history`로 보완 |
| Hermes 커스텀 어댑터 경로 불명확 | 후속 연동 지연 | 후속 단계 초입에 별도 조사 스파이크 |

---

## 10. 결정 사항

| # | 항목 | 결정 | 확정일 |
| --- | --- | --- | --- |
| 1 | 채널 프롬프트 주입 방식 | **(a) 채널별 `systemPrompt` 설정(플러그인 내부 쓰기 a-1)이 기준선.** claude-cli 기존 세션에는 설정 변경이 들어가지 않으므로(ADR 0003 3절) 서버가 세션별로 「세션 시작 시점의 채널 프롬프트 리비전」을 기억해 현재와 다르면 인바운드 `context.channelPrompt` 를 채우고 플러그인이 `ChannelPromptContext` 로 싣는다(ADR 0003 7.1). 새 세션(첫 턴·리셋 뒤)은 싣지 않는다. 에이전트별 `promptOverride` 도 헤더 줄 대신 `ChannelPromptContext`(전사 오염 방지, 같은 이유). 프롬프트 변경으로 리셋·회전하지 않는다 | 2026-09-14 (v0.4) · **2026-09-15 확정**(ADR 0003 10절 1 = ADR 0002 12절 5) |
| 2 | 에이전트 내부 위임(`sessions_send`) | **MVP 차단** — `tools.agentToAgent.enabled: false`, `tools.sessions.visibility: "tree"`. 서브에이전트 스폰은 허용. 상세 5.8 | 2026-09-14 |
| 3 | OpenClaw 세션 키 단위 | **대화(채널의 세션)마다 에이전트별 1세션** `agent:<agentId>:dodok:channel:<conversationId>`, 스레드는 스레드마다 하위 세션(#19). 상세 5.8 | 2026-09-14 · 대화 단위 2026-10-25 (채널 세션 스펙 결정 3) |
| 4 | 자동 응답 에이전트 | 채널당 1개 허용, 기본값은 꺼짐 | 2026-09-14 |
| 5 | PWA 푸시 알림 | MVP 포함 — 멘션·승인 요청·릴레이 한도 도달 시 발송 | 2026-09-14 |
| 6 | Gateway 호스팅 관계 | **본인 운영 원격 Gateway 연결이 기본**. 플러그인은 Gateway 호스트에 설치되어 우리 서버 브리지로 아웃바운드 WSS 접속. Compose 동반 기동 옵션은 뺐다(배포 패키징 스펙 결정 5, 2026-09-24) | 2026-09-14 (v0.4 변경) |
| 7 | 프로젝트·플러그인 이름 | **`dodok`** — 저장소 dodok.chat, npm 스코프 `@dodok/*`, 플러그인 id `dodok`, 설정 키 `channels.dodok.*`, 세션 키의 채널 세그먼트 `dodok` | 2026-09-14 (v0.4) |
| 8 | OpenClaw 버전 정책 | 세 패키지를 **배포 Gateway와 같은 버전으로 정확 핀**. 시작은 2026.9.4(Gateway 업그레이드 후), 2026-11-27 에 2026.11.10, 2026-12-03 에 2026.12.1 로 올렸다(플러그인 `pluginApi` 하한은 `>=2026.9.4` 그대로 — 8장 「이월」 「플러그인·OpenClaw 버전」). 프로토콜 v4. 업그레이드는 Gateway와 같은 PR에서 | 2026-09-14 (v0.4) |
| 9 | 실시간 전송 | **Socket.IO** (채널 = 룸, ack, 자동 재연결). `ws` 직접 구현은 채택하지 않음 | 2026-09-14 (v0.4) |
| 10 | 브리지 방향·인증 | 플러그인 → 서버 **아웃바운드 WSS**, 공유 토큰 인증, 브리지는 Socket.IO 네임스페이스 `/bridge`(프록시는 `/socket.io` 만 넘기면 된다). 플러그인 측 아웃바운드 큐로 단절 내성 | 2026-09-14 (v0.4) |
| 11 | 저장소 Node 버전 | **Node 24 로 전환** — `mise.toml` 에 node 24.21.0 · pnpm 11.16.0 핀, `engines >=24.16.0 <25`, `.npmrc engine-strict`. openclaw 2026.9.4 의 engines 와 일치하고 플러그인 `channel.ts` 를 SDK 테스트 유틸(`docs/plugins/sdk-testing.md`)로 단위 테스트할 수 있다. Docker 이미지도 node:24 | 2026-09-15 (ADR 0002 12절 1) |
| 12 | `components` 노출 방식 | **Phase 1 은 (a) `describeMessageTool` 스키마 조각**(동작 확인, SDK 방침과 충돌 리스크). (b) `presentation` capability → components v1 매핑을 병행 설계해 두고 코어 업그레이드 PR 마다 조각 노출을 회귀 확인. (c) `ui_render` 툴은 채택하지 않음 | 2026-09-15 (ADR 0002 12절 2) |
| 13 | 봇 루프 보호와 `relayPolicy` | **(2) 플러그인이 사실(발신자가 봇인지 등)을 넘기고 코어 예산은 우리 `maxRelayTurns` 보다 느슨하게** 두어 안전망으로만 쓴다. 릴레이 상한의 정본은 서버 `relayPolicy` | 2026-09-15 (ADR 0002 12절 3) |
| 14 | 브리지 계약 보강 | `InboundDeliverResult` 에 **`admission: "dispatch" \| "drop"` 과 `reason?`** 추가 — 서버가 「런 없이 끝남」을 릴레이 한도 메시지로 바꿀 수 있게. `providerRunId` 는 존치하되 값은 우리 `runId` 와 같다(ADR 0002 4.3) | 2026-09-15 (ADR 0002 12절 4) |
| 15 | 「새 대화」와 Gateway 스코프 | 서버의 Gateway 연결은 **`operator.admin` 을 포함해 요청**. 「새 대화」(`sessions.reset`)는 채널 세션이 걷었다(채널 세션 스펙 결정 6) — admin 을 계속 요청할지는 8장 「이월」 「채널 세션」 묶음. 원격 공유 토큰이 admin 을 주는지는 Phase 1 첫 작업에서 확인하고, 거부되면 키 세대 회전(`:g<N>`)으로 폴백 | 2026-09-15 (ADR 0003 10절 2) · **원격 실측(2026-09-15): 부여** — `grantedScopes` 에 `operator.admin` 포함, `sessions.reset` → `resetOutcome: ok`(`{"ok":true,"key":...,"entry":{...}}`) |
| 16 | 재접속 복구 | `sessions.list` → 선택 세션 `chat.history`(limit) **전체 치환**이 기본. `deltaCursor` 가 오면 저장해 다음 재접속에 `cursor` 로 먼저 시도하고 `kind:"reset"` 이면 전체 치환으로 — 최적화일 뿐(claude-cli 세션은 커서 없음). 메시지 정본은 서버 DB | 2026-09-15 (ADR 0003 10절 3) |
| 17 | `chat.send` 대체 경로 | **MVP 미사용.** 비상 경로가 필요하면 `deliver` 없이 `chat.send` 만 보내고 WS `chat` final 을 서버 메시지로 쓴다 | 2026-09-15 (ADR 0003 10절 4) |
| 18 | 플러그인 `inboundChannelPrompt` 설정 키 | **제거.** 인바운드 `context.channelPrompt` 가 있으면 플러그인은 항상 `ChannelPromptContext` 로 싣고, 채울지 판단(리비전 불일치)은 서버가 한다. `InboundContext` 에 리비전 필드는 두지 않는다 | 2026-09-15 (ADR 0003 10절 5) |
| 19 | 세션 키 규칙 | **세대 접미사 `:g<N>` 는 쓰지 않는다** — 플러그인 수용 코드 제거, 폴백이 필요해지면 되살린다. 대화 세션 `agent:<agentId>:dodok:channel:<conversationId>`, **스레드 하위 세션은 접미사 `:thread:<rootId 소문자>`** 하나만 붙는다. 서버가 만들고 플러그인은 모양과 `threadId` 대조만 한다. 키는 shared `dodokSessionKey`·`parseDodokSessionKey`(`packages/shared/src/session-key.ts`)로만 만들고 푼다 — 빌더가 conversationId·rootId 를 소문자로(코어가 dodok 키를 통째로 소문자로 접는다), agentId 는 OpenClaw 규칙 밖이면 던진다 | 2026-09-15 (ADR 0003 10절 7), 스레드 접미사 2026-09-25 (ADR 0006, 스레드·검색 스펙 결정 2) |
| 20 | 업스트림 이슈 보고 | **보류** — MVP 뒤 재검토. 재현 절차는 ADR 0003 3.1(P0→P1) | 2026-09-15 (ADR 0003 10절 6) |
| 21 | 로컬 첫 에이전트 id | dev 프로필(`openclaw --dev`)은 `main` 을 만들 수 없으므로 로컬 개발 문서는 **`dev`** 를 첫 에이전트로 쓴다. `doctor --fix` 절차는 적지 않는다 | 2026-09-15 (ADR 0002 12절 6) |
| 22 | 팀 역할과 권한 | **owner·admin·member 셋, 대화는 누구나·관리는 admin 이상.** owner 는 한 명(첫 설정에서 만든 계정 — 연결 페이지·admin 초대·역할 바꾸기·admin 비활성화는 owner 만), admin 은 에이전트 동작·비용 설정·도구 승인·에이전트 등록·멤버 관리(member)·운영 화면, member 는 채널 읽기·쓰기·만들기·이름·설명·에이전트 넣기·빼기·멘션·카드·첨부·검색·런 중지. **서버가 요청마다 membership 을 읽어 막는다**(REST 403 `FORBIDDEN`·wire ack, membership 이 없는 세션은 401) — 웹이 숨기는 것은 편의다. 본문 필드로 가르는 경로(`POST`·`PATCH /channels` 는 `name`·`topic` 만 member, 채널 멤버는 `aliases` 만 member)는 목록 밖 필드가 하나라도 있으면 admin — 새 필드의 기본은 admin. guest 는 쓰지 않는다. 표는 팀 스펙 「역할과 권한」 절 | 2026-09-26 (팀 스펙 결정 4) |
| 23 | 팀 가입·로그인 | **1회용 초대 링크 + 이메일·비밀번호, 메일 발송 없음.** owner·admin 이 링크(초대 7일·재설정 24시간, 원문은 발급 응답 한 번 — DB 는 sha256)를 만들어 메신저로 건넨다. 비밀번호 재설정도 관리자가 발급하는 링크다. 가입은 우리 경로(`modules/members`)가 Better Auth 내부 어댑터로 사용자를 만든다 — Better Auth 공개 가입·organization 플러그인은 쓰지 않는다(역할은 우리 `memberships` 한 테이블). owner 도 이름과 비밀번호로 로그인한다(0.22.0 부터). OIDC·패스키·메일은 다음 사이클 | 2026-09-26 (팀 스펙 결정 2·3·5) |
| 24 | 연결 탭 통합 | **설정의 에이전트·러너·연결을 「에이전트와 연결」 탭 하나(목록 + 상세, 누구나)로.** 연결 중심 — Gateway 아래 그 에이전트, 러너 아래 프로젝트와 그 에이전트. 문구는 한 줄 + 「?」, 위험 경고는 늘 보인다. 두 단계, 화면 먼저 — 1단계는 서버 권한 그대로(Gateway·토큰은 owner, 프로젝트·에이전트는 admin 이상), 2단계에서 연결마다 주인을 두어 member 가 자기 Gateway(admin 승인 뒤 켜짐)·러너를 붙이고 관리한다 | 2026-11-02 (스펙 `docs/superpowers/specs/2026-11-02-settings-connect-merge-design.md`) |
| 25 | 연결의 주인·Gateway 승인 | **연결(Gateway·러너)마다 주인 = 만든 사람, 프로젝트·에이전트는 연결의 주인을 따른다.** member 는 자기 연결을, admin 이상은 모든 연결을 관리한다. member 가 만든 Gateway 는 admin 승인 뒤에야 서버가 접속하고(SSRF), 승인된 Gateway 의 주소를 member 가 바꾸면 다시 승인 대기. 옮기기는 두 쪽이 다 자기 것일 때만(admin 이상은 늘). 주인은 바꾸지 않고, 주인이 비활성화돼도 연결은 돈다. 옛 연결의 주인은 워크스페이스 owner | 2026-11-02 (스펙 `docs/superpowers/specs/2026-11-02-settings-connect-merge-design.md` 5장) |
| 26 | 러너의 Claude 로그인 | **기본은 평소 로그인**(`~/.claude` — 러너를 띄운 셸에 `CLAUDE_CONFIG_DIR` 이 있으면 그 자리). 대가로 계정 이메일이 에이전트 문맥에 들어가고 대화 기록이 그 머신의 `claude --resume` 목록에도 남는다(감수 — 설치 안내와 러너 경고가 말한다). `programs.claude.configDir` 은 전용 로그인을 원할 때만 적는 선택이다(빈 문자열은 거절). 러너 프로세스와 CLI 의 `CLAUDE_CONFIG_DIR` 은 없거나 같은 값 | 2026-11-02 (스펙 `docs/superpowers/specs/2026-11-02-runner-default-claude-login-design.md`) |
| 27 | 러너가 실행하는 Claude Code | **머신에 설치된 `claude` 로 실행한다** — 러너 설정 `programs.claude.executable` 이 있으면 그 파일, 없으면 러너의 `PATH` 에서 찾은 `claude`, 둘 다 없으면 SDK 에 든 내장 CLI. 적은 경로가 없으면 내장으로 돌아가지 않고 그 프로그램을 「쓸 수 없음」으로 낸다. 판본은 고른 파일의 `--version` 을 hello 에 싣고 `cli: installed\|bundled` 로 출처를 알린다(화면 「설치본」·「내장」). Claude Agent SDK 자체는 계속 정확 핀이다 — ADR 0007 의 「SDK 와 번들 CLI 를 함께 고정」을 이 결정이 바꾼다. 대가: 사람 머신의 `claude` 자동 업데이트에 따라 러너 동작이 바뀌고, 고정한 SDK 와 새 CLI 사이 호환을 저장소가 미리 재지 않는다 | 2026-11-10 (사용자 결정 — 연결 화면의 판본이 설치본과 달라서) |
| 28 | 러너 권한 `auto`·`bypassPermissions` | **러너의 권한 상한으로만 연다 — 기본 상한(`default`)에는 들지 않는다.** 상한은 앱의 러너 「실행 설정」(올리는 저장은 확인 대화상자)이 정하고, 머신 천장이 있으면 그 안에서만이다(#32). 순서 `plan < dontAsk < default < acceptEdits < auto < bypassPermissions`. 두 모드는 승인 카드 없이 돌아 「쓰기 도구는 승인 카드」는 상한이 이 둘을 열지 않은 러너에서만 보장된다 — 상한을 연 사람의 책임. 고르는 권한은 `acceptEdits` 와 같다(러너 주인·admin). 옛 결정(러너 일반화 스펙 2장 「`bypassPermissions` 는 열지 않는다」)을 바꾼다 | 2026-11-24 (채널 UI·권한 모드 스펙 1장, 사용자) |
| 29 | 채널 세션에 스레드 소식 | **스레드 답글을 채널(대화) 세션에 알린다 — 세션은 그대로 따로 둔다(T1).** 매 턴 스냅샷이 아니라 **지난 턴 뒤 새 답글만**, 세션 행 커서(`agent_sessions.thread_replies_seen_at`, 반응 커서와 따로)로 한 번씩(T2). 헤더 「스레드 소식」 블록 — 스레드 5개·스레드마다 최근 3개·본문 300자, 작성자는 가리지 않고(이 에이전트 자신 포함) 수정은 다시 알리지 않는다. OpenClaw 는 플러그인 능력 `threadUpdates` 를 알린 연결에만, 러너는 서버가 만드는 턴 사실로 | 2026-11-24 (스펙 `docs/superpowers/specs/2026-11-24-channel-thread-updates-design.md`, 사용자) |
| 30 | 런 상한(응답 타임아웃) | **기본은 상한 없음, 에이전트별로 분 단위 상한을 준다.** 옛 서버 기본 `runMs` 600초(서버 코어 계획 Global Constraints 「run 600s」)를 걷었다 — 몇 시간 연속으로 도는 런이 있다. 에이전트의 `runTimeoutMinutes`(1~1440, 비우면 없음 — `agents.run_timeout_minutes`, 0047, 기존 에이전트도 없음)가 있으면 `streaming`·`tool` 과 제공자 대기열의 `queued` 를 그 분으로 재고, 없으면 시계를 걸지 않는다. REST `PATCH /agents/:id`·웹 에이전트 상세 「런 상한」 카드·제어 도구 `update_agent`(러너 에이전트도) 로 바꾸며 새로 거는 시계부터 적용된다. `queuedMs`(ack 전 120초)·`finalizingMs`·승인 만료 감시·사람 「중지」는 그대로. OpenClaw Gateway 쪽 에이전트 상한(`agents.defaults.timeoutSeconds`, 기본 172800초 = 48시간, 0 이면 없음)은 플러그인·서버가 건드리지 않는다 — 운영자 몫(`docs/guides/docker-deploy.md`) | 2026-11-27 |
| 31 | 위임하고 모아 받기 | **에이전트 글이 다른 에이전트를 부르면 서버가 결과를 모아 위임자를 한 번만 깨운다(자동, 끄는 설정 없음).** 위임받은 쪽이 위임자를 멘션해도 런을 만들지 않고, 구성원이 모두 끝나거나(중첩은 아래 정리 런까지) 채널 「모아 받기 시간」(`gatherTimeoutMinutes`, 1~1440, 기본 마감 없음(2026-12-10 서브세션 스펙 — 전에는 기본 60분))이 다 되면 정리 런(`triggerKind: "gather"`)을 넣는다. 결과는 기존 인바운드 `kind: "interaction"`(작성자 `system:dodok`, 「위임 결과」)에 싣고 대화 글로 저장하지 않는다 — 플러그인·러너 판을 새로 내지 않는다. 위임 한 번 = 릴레이 한 턴. 전부 막힌 위임의 정리 런이 다시 전부 막히면 더 깨우지 않는다(`wake_blocked`). 정리 글은 묶음 줄이 아니라 위임 글의 자리(메인이면 메인)에 서고, 위임 글 아래에 위임 상태 줄. 사람이 위임자 런을 중지하면 정리하지 않는다. 스펙 `docs/superpowers/specs/2026-12-02-delegation-gather-design.md` | 2026-12-02 |
| 32 | 러너 설정의 자리 | **러너의 실행 설정(루트·프로그램·권한 상한·허용·금지 도구·작업 디렉터리 밖 접근·동시 실행 수·둘러보기·앱 MCP)은 서버 DB 가 정본이고 앱(러너 상세 「실행 설정」, 그 러너의 주인·admin)에서 고친다. 기본은 제한 없음 — 보안 천장은 머신에서 원하는 사람만 설정 파일의 `ceiling` 으로 둔다.** 천장이 있으면 실효값은 앱 설정과 천장의 교집합이고 판정은 끝까지 러너가 한다(서버 값을 믿지 않는다). 설정 파일에 남는 것은 머신 값(`serverUrl`·`tokenFile`·`remoteUpdate`·`botsDir`·`programs.<p>.configDir`·`executable`)과 `ceiling` 뿐이다. 옛 모양 파일(`ceiling` 없이 최상위 `roots`)은 전부 천장으로 읽는다 — 보안 칸은 적지 않은 기본값까지. 「호스트 경로는 서버로 가지 않는다」는 천장에 루트를 둔 러너에서만 지킨다(천장 없는 러너는 앱이 정한 절대 경로를 서버가 저장한다). 러너 일반화 스펙의 「로컬 설정은 천장만」과 결정 3(경로)을 바꾼다. 스펙 `docs/superpowers/specs/2026-12-03-runner-settings-in-app-design.md` | 2026-12-03 (러너 설정 앱 스펙, 사용자) |
| 33 | 서브세션 | **긴 일은 위임자 에이전트가 골라서(또는 사람이) 본 세션의 자식 대화인 서브세션을 대상마다 열어 맡기고, 닫을 때의 결과만 본 세션으로 돌아온다.** ① 여는 쪽 — 위임자 에이전트가 `open_subsessions` 로 골라서 연다 + 사람도 연다(모든 위임을 자동으로 서브세션으로 만들지 않는다). ② 끝 — 명시적으로 닫을 때만(`close_subsession`·사람의 닫기). 닫히지 않은 채 런이 끝나면 「확인 필요」 + 알림. ③ 모아 받기 시간 초과의 기본값을 없앤다(모아 받기 전체 — #31 을 바꾼다, 채널이 원하면 켠다). ④ 서브세션 안에 위임자 에이전트도 있다 — 맡은 에이전트는 위임자에게 먼저 묻는다. ⑤ 서브세션 안의 릴레이 깊이는 0 부터 새로 세고, 중첩은 2단 상한으로 막는다. 세션 키는 그대로 `dodokSessionKey` — 둘째 값이 서브세션의 대화 id. 스펙 `docs/superpowers/specs/2026-12-10-subsessions-design.md` | 2026-12-10 (서브세션 스펙, 사용자) |
| 34 | 문서(웹 형식의 글) | **에이전트나 사람이 만든 HTML·마크다운을 주소 하나에 버전으로 쌓아 채팅 밖에서도 읽는다. 화면의 이름은 「문서」.** 스크립트는 돌지 않는다. 읽기는 그 대화를 읽을 수 있는 사람만이고, 로그인 없이 보는 것은 사람이 직접 공개한 문서만 1일·7일·30일 동안이다. 첨부한 HTML 을 코드로만 보이는 것은 그대로다. 현황판보다 먼저 만든다. 스펙 `docs/superpowers/specs/2026-12-27-documents-design.md` 4장 | 2026-12-27 |
| 35 | 현황판 | **채널마다 하나 있는 일의 목록. 항목은 결과물이나 결정 하나이고 세션보다 오래 남는다. 화면의 이름은 「현황」.** 상태는 서버가 실제 실행을 보고 정한다 — 맡은 에이전트가 물으면 「질문」, 결과와 함께 닫으면 「결과 확인」, 일이 사라지고 2분이면 「멈춤」. 사람 없이 깨어난 봇은 자기 현황판만 고친다(일 맡기기·설정·닫기·문서는 못 한다). 네 단계로 만든다 — 손으로 쓰는 현황판, 담당 봇과 질문, 프로젝트 파악, 여러 일과 여러 채널. 스펙 `docs/superpowers/specs/2026-12-28-board-design.md` | 주인 결정(2026-12-25, 화면은 2026-12-28) |

Phase 0 의 미확정 사항은 위 #1·#11~#21 로 전부 확정됐다. #24·#25 는 연결 탭 통합 스펙의, #26 은 러너 평소 로그인 스펙의 결정이다. #27 은 스펙 없이 사용자가 정했다. #28 은 채널 UI·권한 모드 스펙 1장의 사용자 결정이다. #31 은 위임 모아 받기 스펙 「사용자가 정한 것」 절의 결정이다. #32 는 러너 설정 앱 스펙 「사용자가 정한 것」 절의 결정이다. #33 은 서브세션 스펙 「사용자가 정한 것」 절의 결정이다. #22·#23 은 Phase 4 ② 팀 스펙(`docs/superpowers/specs/2026-09-26-team-members-design.md` 「결정」 절)의 결정이다. 구현 중에 재는 열린 질문은 ADR 0002 11절·ADR 0003 9절에 있다.

---

## 11. 참고 자료

- OpenClaw Gateway 아키텍처: https://docs.openclaw.ai/concepts/architecture
- Gateway 프로토콜 (v4): https://docs.openclaw.ai/gateway/protocol
  - 세션 제어 메서드: https://docs.openclaw.ai/gateway/protocol/rpc-session-control
  - 세션 부트스트랩·이벤트: https://docs.openclaw.ai/gateway/protocol/rpc-bootstrap-and-events
  - 디바이스·노드·승인: https://docs.openclaw.ai/gateway/protocol/rpc-devices-nodes-and-approvals
- Gateway 클라이언트 만들기: https://docs.openclaw.ai/gateway/clients
- npm 패키지: https://www.npmjs.com/package/@openclaw/gateway-client · https://www.npmjs.com/package/@openclaw/gateway-protocol (README·CHANGELOG에 와이어 버전 이력) · https://www.npmjs.com/package/openclaw (`plugin-sdk/*`)
- 플러그인 내부 구조: https://docs.openclaw.ai/plugins/architecture
- Discord 컴포넌트·승인: https://docs.openclaw.ai/channels/discord/rich-messages
- 멀티에이전트 라우팅: https://docs.openclaw.ai/concepts/multi-agent
- 세션 툴(sessions_send/spawn, agentToAgent, visibility): https://docs.openclaw.ai/concepts/session-tool
- 그룹 세션 키·groupScope·requireMention: https://docs.openclaw.ai/channels/groups
- announce step 관련 이슈: https://github.com/openclaw/openclaw/issues/7463 · https://github.com/openclaw/openclaw/issues/105503 · https://github.com/openclaw/openclaw/issues/55981
- 에이전트 설정: https://docs.openclaw.ai/gateway/config-agents
- Discord 채널 설정(systemPrompt·requireMention 등): https://docs.openclaw.ai/gateway/config-channels/community-chat#discord
- Codex app-server 프로토콜: https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md
- Open WebUI Channels: https://docs.openwebui.com/features/channels/ · 라이선스: https://docs.openwebui.com/license/
- OpenClaw ↔ Open WebUI Channels 플러그인: https://github.com/Skyzi000/openclaw-open-webui-channels
- Streamdown: https://github.com/vercel/streamdown · AI Elements: https://github.com/vercel/ai-elements
- AG-UI 프로토콜: https://github.com/ag-ui-protocol/ag-ui/
- Better Auth: https://github.com/better-auth/better-auth
- AI 채팅 UI 라이브러리 비교(2026): https://dev.to/alexander_lukashov/i-evaluated-every-ai-chat-ui-library-in-2026-heres-what-i-found-and-what-i-built-4p10
- A2A 플러그인 브리지 사례(확장점 참고): https://www.freecodecamp.org/news/openclaw-a2a-plugin-architecture-guide/
- Hermes Agent 메시징 게이트웨이: https://hermes-agent.nousresearch.com/docs/user-guide/messaging/
