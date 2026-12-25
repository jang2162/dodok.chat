# 프로젝트 구성 가이드 (Claude Code 인계용)

작성일: 2026-09-14 · 계획서 v0.17 기준(2026-09-25 갱신: Phase 3 ④ 문서화) · 이 문서는 "어떻게 구성할지"만 다룬다. 배경·결정 근거는 `docs/guides/plan.md` 참고.

---

## 1. 저장소 구조 (pnpm workspaces + Turborepo)

```
dodok.chat/
├─ apps/
│  ├─ web/                    # @dodok/web — React 19 + Vite PWA(서비스 워커 src/sw.ts — Phase 2 ④)
│  ├─ server/                 # @dodok/server — Node 24 + Fastify + Socket.IO (+ 플러그인 브리지 엔드포인트)
│  └─ desktop/                # @dodok/desktop — Tauri 2 데스크톱 앱(Rust 껍데기 + 서버 주소 화면). 서버의 웹을 연다 (2.6)
├─ packages/
│  ├─ shared/                 # @dodok/shared — 도메인 타입·Zod 스키마·components v1 규약·RunEvent(AG-UI 매핑)·wire 계약
│  ├─ openclaw-plugin/        # @dodok/openclaw-plugin — OpenClaw 채널 플러그인 (원격 Gateway 안에서 실행)
│  ├─ openclaw-adapter/       # @dodok/openclaw-adapter — 서버 측 OpenClaw 어댑터 (브리지 서버 + Gateway WS 클라이언트)
│  ├─ runner-adapter/         # @dodok/runner-adapter — 서버 측 러너 어댑터 (/runner 네임스페이스·러너 hello 메모리·둘러보기·승인 기한·AgentAdapter 구현)
│  └─ claude-runner/          # @dodok/runner — 사람의 머신에서 도는 러너 CLI dodok-runner (천장 설정·둘러보기·재접속·프로그램 드라이버 — 지금 Claude Code·post 도구·승인·첨부)
├─ Dockerfile                # 배포 이미지(앱 컨테이너 하나) — 단계 source(pnpm fetch·소스) → build(서버 번들) → deploy(런타임 의존성 닫힘) ·
│                            # plugin(pack:plugin — 플러그인 tgz, openclaw devDependency 는 이 단계에만) · runner(pack:runner) · web(웹 빌드, ARG VITE_BUILD_ID —
│                            # 비면 웹 빌드 입력의 내용 해시, 끝에 precompress-web 으로 .br·.gz) → runtime(node:24.21.0-bookworm-slim, 비루트 —
│                            # 번들·닫힘·마이그레이션·/app/plugin/*.tgz·/app/runner/*.tgz·/app/web). 각 단계의 까닭은 그 파일 주석
├─ compose.yaml              # 배포: 서비스 app 하나(포트 127.0.0.1:${DODOK_HTTP_PORT:-3000}), 볼륨 dodok-data, env_file ${DODOK_ENV_FILE:-.env},
│                            # HOST·PORT·DODOK_DATA_DIR·DODOK_MIGRATIONS_DIR·DODOK_PLUGIN_DIR·DODOK_RUNNER_DIR·DODOK_WEB_DIR 고정, pull_policy: build.
│                            # 절차 docs/guides/docker-deploy.md. 서버마다 다른 것(프록시 네트워크·포트·TRUST_PROXY)은 서버의 compose.override.yaml(git 제외 —
│                            # 내용은 그 문서 「컨테이너 프록시」)
├─ docs/
│  ├─ guides/                 # 계속 사는 정본 — plan.md(계획서), project-structure.md(이 문서), worktree-workflow.md, browser-verification.md,
│  │                          #   live-smoke.md(실연 절차·런 0회 하네스), docker-deploy.md — 배포·프록시·백업·복원·업데이트(부록 Komodo Git Repo Stack 설정),
│  │                          #   agent-guide.md — 에이전트가 채널에서 받는 것·릴레이·components·파일·승인과 AGENTS.md·채널 프롬프트에 붙여 넣을 블록
│  │                          #   dev-fake.md — 가짜 서버로 웹 손 확인, web-behavior.md — 화면 동작의 자세한 정본,
│  │                          #   runner-release.md·plugin-release.md·desktop-release.md — 릴리스 절차
│  ├─ manual/                 # 사용자 매뉴얼 — README.md(목차), en/(원본)·ko/(번역본), glossary.md(용어), images/
│  ├─ guideline/              # 지침 서버에서 받은 참조 지침 사본 — guideline CLI 만 쓴다 (7장)
│  ├─ superpowers/            # 스펙·구현계획·리포트 (specs/, plans/, reports/ — 실연 결과·단계 이력) — 발행 시점 기록
│  └─ adr/                    # 결정 기록 (스파이크 결과마다 한 장; 0001 = Gateway 클라이언트 스파이크)
├─ .github/workflows/         # ci.yml(main 푸시·PR — 검사·시험·데스크톱 Rust), runner-publish.yml·plugin-publish.yml(npm 배포 태그),
│                            # desktop-release.yml(desktop-v* 태그 — 데스크톱 앱 서명·공증·릴리스, docs/guides/desktop-release.md)
├─ scripts/
│  ├─ orca-worker.sh          # Orca 워커 수명주기 (spawn/attach/wait/status/reap/stop/keep/sync-config)
│  ├─ check-deploy.sh         # 배포 검사(curl) — `app <origin> [컨테이너]`(정적·폴백·캐시·보안 헤더·백엔드 경로·로그 토큰 가림) ·
│  │                          # `proxy`(임시 네트워크·Caddy·덮어쓰기로 프록시 꼴 — Secure 쿠키·WebSocket·20 MiB 첨부·XFF 위조, 만든 것은 이름으로 지운다)
│  ├─ npm-release-check.sh    # npm 게시 워크플로가 올리기 전에 부르는 검사 — `unpublished`(그 판이 npm 에 이미 있나)·`tarball`(이름·판·workspace:)
│  └─ test/                   # 위 스크립트의 테스트 하네스 + Orca CLI 스텁
├─ .claude/
│  ├─ settings.json           # SessionStart·UserPromptSubmit 훅 등록
│  ├─ hooks/node-env.sh       # SessionStart: mise 가 핀한 Node·pnpm 을 Bash 도구 PATH 앞에 (비대화형 셸은 mise activate 훅이 안 돈다)
│  └─ hooks/orca-worker-check.sh   # 미정리 워커·워크트리 현황을 세션에 알림
├─ orca.yaml                 # Orca 워크트리 셋업(mise·pnpm install·guideline apply·.env 복사·codegraph init, wait-for-setup) — 커밋된 것만 돈다
├─ .worktrees/dodok.chat/     # Orca 워크트리 자리 — git 제외 (docs/guides/worktree-workflow.md)
├─ data/                      # 런타임 데이터 (SQLite, 첨부 블롭 attachments/, 디바이스 아이덴티티, VAPID 키 vapid.json) — git 제외
├─ README.md                  # 저장소 첫 화면 — 영어 원본(번역본 README.ko.md) — 소개·기능·설치·빠른 시작·문서 링크
├─ .ruler/                    # 에이전트 지침 소스 — AGENTS.md(이 프로젝트 고유)·ruler.project.toml 만 커밋, <스택>/·skills/·ruler.toml 은 guideline apply 생성물 (7장)
├─ AGENTS.md                  # ruler 생성물 — git 제외 (pnpm exec guideline apply)
├─ guideline.json / guideline-lock.json  # 지침 서버에서 고른 항목과 받은 리비전 (guideline CLI 가 쓴다)
├─ .mcp.json                  # ruler 생성물 — git 제외. playwright-neo·codegraph·context7 은 작업자의 개인 선택(guideline pick --local)이라 저장소에 소스가 없다 — 프로젝트 MCP 는 .ruler/ruler.project.toml
├─ .oxlintrc.json / .oxfmtrc.json
├─ .dockerignore             # 이미지 빌드 컨텍스트에서 빼는 것 — .env*·data·node_modules·dist·.worktrees·.superpowers·.codegraph·compose.override.yaml (패턴이 루트 기준이라 **/ 로 하위까지)
├─ mise.toml / .npmrc         # Node 24.21.0 · pnpm 11.16.0 핀(openclaw engines >=24.16 <25) · engine-strict
├─ package.json / pnpm-workspace.yaml / turbo.json
└─ .env.example
```

패키지 의존 방향: `web → shared`, `server → shared, openclaw-adapter, runner-adapter`, `openclaw-adapter → shared`, `runner-adapter → shared`, `openclaw-plugin → shared`, `claude-runner → shared`(번들에 넣는다 — devDependency) + `@anthropic-ai/claude-agent-sdk`(정확 핀, 번들에 넣지 않는다). `shared`는 아무것도 의존하지 않는다(브라우저·Node·Gateway 세 곳에서 다 로드되므로 Node 전용 API 금지). `apps/desktop` 은 워크스페이스 패키지를 의존하지 않는다 — 서버가 내는 웹을 원격으로 열고, 웹과는 앱 명령 계약(`apps/web/src/desktop/commands.ts` ↔ `src-tauri/src/commands/types.rs`)으로만 맞춘다.

OpenClaw 패키지 버전은 세 곳(`openclaw-adapter`의 `@openclaw/gateway-client`·`@openclaw/gateway-protocol`, `openclaw-plugin`의 `openclaw` devDependency) 모두 **배포 Gateway와 같은 버전으로 정확 핀**한다. 시작 버전 2026.9.4, 지금 2026.12.1(2026-12-03). 같은 값이 `packages/openclaw-adapter/src/version.ts` 의 `OPENCLAW_PINNED_VERSION`(시험이 대조한다)과 플러그인 `openclaw.build.openclawVersion` 에도 있다. 플러그인 `openclaw.compat.pluginApi` 는 핀이 아니라 설치 하한이라 따로 정한다(지금 `>=2026.9.4` — `docs/guides/plan.md` 8장 「이월」 「플러그인·OpenClaw 버전」).

---

## 2. 패키지별 책임과 핵심 파일

### 2.1 `packages/shared`

```
src/
├─ common.ts      Id(UUIDv7)·IsoDateTime·ErrorCode·ApiError·Result/Ack·WIRE_PROTOCOL/BRIDGE_PROTOCOL — 아래 전부가 쓰는 바닥
├─ domain/        workspace, user, agent, channel(archivedAt — 보관한 시각, null 이면 살아 있음), message, run, approval 타입 + Zod.
│                 `Message.interactions`(그 메시지 components 의 상호작용 기록, `MessageInteraction[]`, 최신 `INTERACTIONS_MAX`=20건,
│                 `.default([])` — 경계를 넘는 Message 에 늘 있다).
│                 Phase 4 ① 스레드: `Message.threadRootId?`(답글이면 그 루트 — 루트만 가리킨다)·루트의 `threadSummary?`(`ThreadSummary` { count, lastAt, agentIds ≤10 } — 답글이 있을 때만),
│                 `Run.threadRootId?`·`RunState` 의 `threadRootId`(스레드 런이면 그 루트 — queued 동안에도 소속을 안다, 채널 런은 없다).
│                 리액션: `REACTION_EMOJIS`(고정 8종 — 목록은 여기 하나)·`ReactionEmoji`·`MessageReaction`{ emoji, count, userIds }·`Message.reactions`(REACTION_EMOJIS 순서,
│                 `.default([])` — interactions 와 같은 까닭: 없는 채로 message.updated 가 오면 웹 캐시가 칩을 지운다).
│                 자동화: `Message.authorType` 에 `"automation"`(authorId 는 자동화 id — FK 가 아니라 자동화를 지워도 메시지는 남는다).
│                 채널 세션: `Conversation`(id·channelId·title `ConversationTitle` 1~80·titleSource user|auto·createdBy{type user|automation, id}·lastMessageAt?·lastSeq·closedAt?·closedBy?)·
│                 `NewConversation`{ title? }·`ConversationPatch`{ title?, closed? }·`ConversationList`{ conversations, nextCursor? }·`Channel.sessionPolicy`(`SessionPolicy`{ create members|managers },
│                 기본 members)·`ChannelMember.role`(사람 행 member|manager), 그리고 `Message`·`Run`·`RunState`·`Approval` 의 `conversationId`.
│                 ErrorCode `CONVERSATION_CLOSED`(409)는 `common.ts` 에
├─ components/    components v1 스키마 (blocks/actions/button/select/modal/media/file) + 제약 검증 — Phase 2 ② 는 이 파일을 안 바꿨다
├─ events/        RunEvent 유니온 (AG-UI 이벤트명 채택: TEXT_MESSAGE_START/CONTENT/END,
│                 TOOL_CALL_START/ARGS/END, RUN_STARTED/FINISHED/ERROR, STATE_SNAPSHOT, CUSTOM)
├─ wire/          클라이언트↔서버 Socket.IO 이벤트 계약 (server→client, client→server 타입 맵).
│                 승인: client→server `approval.resolve`, server→client `approval.requested`·`approval.resolved`,
│                 구독 ack 의 `pendingApprovals`(그 채널의 **미해결**만). 스레드: `MessageSend.threadRootId?`, 구독 ack 의 `threadRoots?`
│                 (lastSeq 재동기화 때만 — 페이지의 답글이 가리키는데 페이지에 없는 옛 루트, 최신 요약). 리액션: client→server `reaction.set`(`ReactionSet` { messageId, emoji, on } —
│                 토글이 아니라 켜기/끄기, ack null). 채널 세션: `MessageSend` 는 `conversationId`·`newConversation` 가운데 **정확히 하나**(refine), ack 의 `conversation?` 는
│                 `newConversation` 보내기에만(재전송 포함), `ChannelSubscribeResult.latestSeq`(처음 구독 `messages: []` 에서 웹 빈틈 커서가 시작하는 값 — 재동기화에도),
│                 server→client `conversation.created`·`conversation.updated`(채널 룸 — 제목·닫기·다시 열기만), `conversation.read`(양방향 — reads/), `Typing`·`PresenceUpdate` 의 `conversationId`
├─ bridge/        플러그인↔서버 브리지 메시지 계약 (인바운드 전달, 아웃바운드 수신, 컴포넌트 결과, 설정 변경, 헬스).
│                 `BridgeHello.bundleSha256`(선택, sha256 hex) — 플러그인이 자기 번들 파일을 해시해 싣는다(없으면 서버는 「빌드를 알 수 없습니다」).
│                 `BridgeHello.capabilities` 는 아는 값만 남기고 모르는 값은 버린다(닫힌 enum 이면 옛 서버가 새 플러그인 hello 를 통째로 거절한다).
│                 스레드: `BridgeCapability "threads"`, `InboundDeliver.threadId?`·`context.thread?`({ root, recentMessages }), `OutboundMessage.threadId?`,
│                 `threadMatchesSessionKey`(threadId 와 세션 키의 스레드 접미사 대조 — 우리 모양이 아닌 키면 false).
│                 리액션: `InboundReaction`{ messageId, excerpt ≤60, emoji, by(핸들), at }·`InboundContext.reactions?`(≤20)·`reactionsOmitted?` — 옛 플러그인은 모르는 키라 버린다.
│                 채널 세션: `InboundDeliver.conversationId`(OpenClaw 피어 id `channel:<id>`·세션 키의 대화)·`conversationTitle`(필수)·`channelId`(플러그인의 채널 설정 조회),
│                 `OutboundMessage.conversationId`(채널은 서버가 대화에서 찾는다), 첨부 헤더 `x-dodok-conversation-id`. `formatSessionLine(title)` — 헤더 `세션:` 줄을 만드는 **유일한** 자리
│                 (플러그인 헤더·러너 턴 사실 — `\p{Cf}` 를 지우고 공백·제어 문자·줄/문단 구분자를 공백 하나로 접는다, 비면 「새 세션」)
├─ control/       제어 MCP. tools.ts(CONTROL_TOOLS — 도구 이름·설명·입력 Zod(모두 strict — 모르는 키를 버리면 처리기가 ok 를 돌려줘 모델이 「바꿨다」고 믿는다)·access read|write 의 유일한 목록,
│                 controlToolJsonSchema = z.toJSONSchema, 채널 글·세션 제목을 돌려주는 읽기 셋(search_messages·list_conversations·read_messages)의 설명에 CONTROL_UNTRUSTED_CONTENT_NOTICE, read_messages 는 conversationId 필수) · rest-bodies.ts(REST 본문 스키마를 도구 입력이 재사용 — 세션 목록 쿼리 `ListConversationsQuery` 도 여기서 REST 라우트와 같이 쓴다) ·
│                 index.ts(ControlCall·RunnerControlCall{runId}·BridgeControlCall{sessionKey, runId — 플러그인 상관관계의 마지막 인바운드 런}·ControlResult,
│                 CONTROL_CONFIRM_TTL_MS(10분)·CONTROL_CALL_TIMEOUT_MS(+60초 — 러너·플러그인 emitWithAck 상한), controlResultText·CONTROL_RESULT_UNKNOWN_MESSAGE —
│                 러너·플러그인·/mcp 가 같은 결과 글을 만든다). PAT 계약(PersonalTokenCreate·Summary·Issued·PERSONAL_TOKENS_MAX)은 members/, `ApprovalKind "dodok_control"`·
│                 `Approval.requestedBy` 는 domain/, 프레임 `control.call` 은 runner/·bridge/, `BridgeCapability "control"` 은 bridge/
├─ setup/         Phase 3 ②. 설정 마법사 계약 — Sha256Hex·SetupStatus(server·bridge{publicUrl}·pluginFile·gateways: GatewaySetup[]·runners)·
│                 GatewaySetup(id·name·url·enabled·gateway{state(+disabled),host,version,pinned,drift,pairing}·bridge{state,plugin}·pluginMatches — 공유 토큰 없음)·
│                 BridgeTokenRecord(원문·해시 없음, prefix 6자, connected)·IssueBridgeTokenInput(라벨 trim 1~60)·
│                 IssueBridgeTokenResult(token `dbt_` + 43자 — 원문은 여기에만, record, pluginConfig). wire server→client `setup.status`({ status })는 `wire/` 에
├─ gateways/      멀티 Gateway. Gateway API 계약 — CreateGatewayBody(name trim 1~32·url `ws://`·`wss://` 만·token)·UpdateGatewayBody(모두 선택, 빈 token 은 「바꾸지 않음」)·
│                 GatewaySummary(공유 토큰 대신 `tokenSet: true`, ownerUserId — v1 은 null)·DeleteGatewayResult{unboundAgents,deletedTokens}
├─ ops/           Phase 3 ③. 운영 계약 — OpsEventKind(18종 — 팀의 invite_accept_failed·멤버 비활성화의 member_deactivate_failed·자동화의 automation_skipped·automation_failed·푸시의 push_credentials_invalid·제어 MCP 의 control_change 포함. 러너 끊김은 사건이 아니다 — 옛 runner_down 줄은 마이그레이션 0052 가 지운다)·OpsSeverity(info·warn·error)·OpsEvent(detail 은 평평한 원시값만 — id·코드·수치, key 1~200자)·OpsUnacked{warn,error}·
│                 OpsEventsPage·OpsSettings{dailyRunLimit(1~10000 또는 null), timeZone}·OpsSettingsPatch(두 키 모두 선택, 하나는 있어야 한다 — PATCH 응답은 OpsSettings 전체)·
│                 `OPS_DEFAULT_DAILY_RUN_LIMIT`=300·`OPS_DEFAULT_TIME_ZONE`="Asia/Seoul"(시간대는 모양 1~64자만 — 있는 이름인지는 서버 Intl 이 본다)·OpsAckResult·OpsStatus(서버·DB·디스크·Gateway{pinned,drift}·
│                 플러그인·adapter·오늘 런 수·상한·blockedToday·unacked·workspaceId·timeZone(정규형 — 웹이 시간대 선택기·예약의 다음 실행 표기에 읽는 유일한 GET))·OpsRunsRow·OpsRunsSummary(usageTrusted 가 false 면 행에 tokens·costUsd 가 없다).
│                 wire server→client `ops.event`({ event, unacked } — owner·admin 만)는 `wire/` 에, SystemKind `run_limit`·SystemMeta.limit{scope,limit} 은 `domain/` 에,
│                 ErrorCode `RATE_LIMITED`·`RUN_LIMIT`·`INSUFFICIENT_STORAGE` 는 `common.ts` 에
├─ push/          Phase 2 ④. PushSubscriptionInput(https endpoint ≤2048·base64url 키)·PushUnsubscribeInput·PushPayload
│                 ({ kind: mention|approval|relay_limit, channelId, title ≤80, body ≤200, url(`/c/<채널>/s/<세션>`·`…/activity`·`…/t/<루트>`), tag ≤80 } — 서비스 워커가 경계에서 파싱한다).
│                 네이티브: PushDeviceInput(platform 으로 가르는 합집합 — iOS 토큰은 64자 hex 를 소문자로 모으고 `environment` 필수, Android 토큰 1~4096자, appId `/^[A-Za-z0-9][A-Za-z0-9._-]*$/` 200자)·PushDeviceRemove·PushCapabilities.
│                 ErrorCode `PUSH_UNAVAILABLE`(common.ts)·운영 사건 종류 `OpsEventKind` 의 `push_credentials_invalid` 도 shared 에 있다.
│                 wire 쪽 `presence.update`(`PresenceUpdate` { visible, channelId? }, ack 없음)는 `wire/` 의 Typing 옆에 있다.
│                 wire server→client `me.notify`({ notification: PushPayload } — user 룸, 푸시 거름을 지난 알림의 사본)도 `wire/` 에
├─ files/         파일함. `GET /api/v1/attachments` 계약 — FILE_PAGE_SIZE 50·FILE_PAGE_MAX 100·FileListQuery(channelId?·kind image|file·q trim 1~100·authorType·authorId·cursor·limit)·
│                 FileListItem(attachment·messageId·channelId·conversationId·conversationTitle·seq·threadRootId?·작성자·createdAt·channelArchived — 겹치는 이름은 SearchHit 과 같다)·FileList(items·nextCursor).
│                 첨부 이름의 양방향 제어 문자 정규식은 `domain/` 의 BIDI_CONTROLS_RE 한 벌 — sanitizeAttachmentName(저장)·displayAttachmentName(표시)이 같이 쓴다
├─ search/        Phase 4 ①. `GET /api/v1/search` 계약 — SearchQuery(q 2~200 코드 포인트·채널·`conversationId?`·작성자·기간·커서)·SearchHit(messageId·channelId·conversationId·conversationTitle·**seq**(결과로 가기가
│                 `?around=` 로 받는다)·threadRootId?·작성자(authorType user·agent·automation — 거르개 SearchQuery.authorType 은 user·agent 뿐)·createdAt·snippet ≤400·channelArchived — 보관한 채널의 결과)·SearchResult(hits·nextCursor?·limited — 2글자 경로)·
│                 스니펫 표시 문자 `SEARCH_SNIPPET_OPEN`/`CLOSE`(STX·ETX — 서버는 HTML 을 만들지 않는다)
├─ members/       Phase 4 ② 팀. TeamRole(owner·admin·member — guest 는 없다)·roleAtLeast(owner > admin > member, 모르는 값은 false)·Password(12~256자)·DisplayName(trim 1~64)·
│                 InviteKind(invite·reset)·Invite(원문·해시 없음, prefix)·IssueInviteBody·IssuedInvite({ invite, token, url } — 원문은 여기에만)·TokenBody·InviteLookup·
│                 AcceptInviteBody·ResetPasswordBody·LocalLoginBody(`{ token }` 또는 `{ email, password }`)·Person(사람 목록 한 줄 — deactivatedAt(비활성 멤버면 시각, 아니면 null), membership 이 없으면 role 없음)·
│                 MemberRow(+ email·role)·UpdateMemberRoleBody(admin·member)·UpdateMeBody·ChangePasswordBody. wire server→client `people.changed`({ people })는 `wire/` 에,
│                 ErrorCode `MEMBER_DEACTIVATED`(로그인 403·초대 수락 409, details `{ userId }`)·`CHANNEL_ARCHIVED`(409)는 `common.ts` 에
├─ reads/         읽지 않음 — 단위는 대화(세션). ConversationUnread(conversationId·channelId·lastReadSeq·latestSeq(그 대화의 last_seq — 재연결 때 스냅숏에 이미 든 activity 를 거른다)·unread·mentions 0~99)·
│                 UnreadSnapshot({ conversations, channels } — channels 는 보관하지 않은 채널 id 전부, 대화가 없는 빈 채널도)·ConversationRead({ conversationId, seq } — 클라이언트 → 서버)·
│                 ConversationReadUpdate({ conversationId, channelId, lastReadSeq } — 서버 → 그 사용자의 user 룸)·
│                 ChannelActivity({ channelId, conversationId, seq, threadRootId?, authorType user|agent|automation(자동화면 authorId 는 자동화 id), authorId, mentionedUserIds } — 본문 없음, workspace 룸). 이벤트 이름은 `wire/` 에.
│                 공용 `Channel` 에는 읽음 값을 넣지 않는다 — `channel.updated` 는 워크스페이스 전원(DM 이면 주인)에게 가서 사람마다 다른 값을 실을 수 없다
├─ sidebar/       사이드바 개인 섹션 — SidebarSection(id 클라이언트 UUID·name trim 1~40·collapsed·items 채널 id ≤1000)·SidebarLayout({ sections ≤50 } — 섹션 id·항목 id 는
│                 섹션 사이에서도 겹치면 거절)·EMPTY_SIDEBAR_LAYOUT·SIDEBAR_LIMITS. wire server→client `me.sidebar`({ layout } — user 룸)는 `wire/` 에
├─ session-layout/ 세션 고정과 그룹 — SessionGroup(id 클라이언트 UUID·name trim 1~40·collapsed·items 최상위 세션 id)·SessionLayout({ pinned, groups ≤50 } — 그룹 id, `pinned` 안, 그룹 사이에서 겹치면
│                 거절. `pinned` 와 그룹에 함께 든 것은 된다 — 고정을 풀면 그 그룹으로. 서로 다른 세션 ≤500)·SessionLayoutView({ layout, conversations } — GET 응답)·EMPTY_SESSION_LAYOUT·SESSION_LAYOUT_LIMITS.
│                 wire server→client `me.sessionLayout`({ channelId, layout } — user 룸)는 `wire/` 에
├─ reactions/     리액션. `formatReactionFacts(reactions, omitted?)` — 에이전트가 받는 「반응(지난 턴 뒤 네 메시지에 달린 것):」 블록을 만드는 **유일한** 자리
│                 (플러그인 헤더와 러너 턴 사실이 같이 쓴다 — 두 어댑터 문구가 갈라지지 않게, 비면 "", 줄은 at 오름차순·끝에 「(외 n개)」)
├─ automations/   자동화. AutomationSchedule(repeat daily·weekdays·weekly(weekday 0 = 일요일)·hourly(minute), time `HH:MM`)·AutomationKind(schedule·webhook)·AutomationStatus(ok·skipped·error)·
│                 AutomationName(trim 1~40)·AutomationBodyMd(1~4000, 공백만이면 거절)·CreateAutomationBody(kind 로 가른다)·UpdateAutomationBody·AutomationWarning
│                 (agent_not_in_channel·agent_disabled·unknown_handle·channel_archived, handle 은 문구에 쓴 그대로)·AutomationSummary(토큰 원문 없음 — tokenPrefix 6자)·
│                 AutomationCreated({ automation, webhookUrl? } — 원문은 만들기·재발급 응답에만)·AutomationPosted({ messageId } — 「지금 실행」·웹훅 202)
├─ orgs/          조직 주소와 오류의 짝 — orgPath(옛 뒷부분 → 조직 주소)·legacyPath·problemOf(ErrorCode → code·reason)·apiErrorOfProblem(그 반대). 서버와 웹이 같은 표를 쓴다
├─ session-key.ts Phase 4 ①. 세션 키를 만들고 푸는 **유일한** 자리(서버·어댑터·플러그인이 따로 조립·정규식을 두지 않는다 — 두면 모양이 조용히 갈라진다).
│                 `dodokSessionKey(agentId, conversationId, rootId?)` → `agent:<agentId>:dodok:channel:<conversationId>[:thread:<rootId>]`(두 번째 값은 채널이 아니라 대화 id, conversationId·rootId 소문자 —
│                 코어가 dodok 키를 통째로 소문자로 접는다, agentId 가 규칙 밖이거나 rootId 가 빈 문자열이면 던진다) · `parseDodokSessionKey`(우리 모양이 아니면 undefined) ·
│                 `isOpenClawAgentId`(OpenClaw 규칙 `[a-z0-9][a-z0-9_-]{0,63}`, 대소문자 무시 — 빌더가 쓰는 규칙) ·
│                 `isRegistrableAgentId`(그 규칙 ∧ 소문자 — 에이전트 등록 경계. 이미 저장된 대문자 행은 빌더가 그대로 받는다) ·
│                 `CONVERSATION_ONLY_REASON`(「이 대화에만 보낼 수 있습니다」 — 대화 밖 전송을 거절하는 서버·플러그인이 같은 문구를 import 한다)
└─ mention.ts     @멘션 파싱 (사람/에이전트 별칭 → id), 릴레이 감지에 공용. neutralizeMentionTokens(토큰 꼴 `<@a:…>`·`<@u:…>` 마다 `<` 뒤에 U+2060 — 보이는 글자는
                 그대로, 어느 파서도 토큰으로 읽지 않는다. 웹훅 원문 몫에 게시가 쓴다 — 소스에는 이스케이프로 적는다)·plainMentionHandles(코드 밖 평문 `@핸들` — tokenize 가
                 풀어 보려는 것과 같은 규칙, 자동화 목록 경고가 쓴다)
test/agent-guide-examples.test.ts   docs/guides/agent-guide.md 의 `json dodok-components`·`-invalid`·`json dodok-message` 코드 블록을 뽑아 ComponentsV1 로 파싱
                 (유효는 통과·틀린 예는 실패·종류마다 최소 개수). shared 에 Node 타입이 없어 문서는 Vite `?raw` 동적 import 로 읽는다
```

규칙: 여기의 Zod 스키마가 단일 진실. 서버 입력 검증·클라이언트 폼·플러그인 아웃바운드 검증·브리지 양단 검증이 전부 같은 스키마를 import한다. 브리지 계약이 `shared`에 있는 이유는 플러그인과 서버가 서로 다른 프로세스·호스트에서 같은 메시지를 파싱하기 때문이다.

- `src/adapter/` — 어댑터 계약 `AgentAdapter`·`AdapterEvent`·`AdapterError`·`AdapterStatus`(provider 판별 유니온)·`ProviderApproval`, 인증 실패 가드 `BridgeAuthGuard`(`guard.ts` — 브리지·러너 핸드셰이크와 두 첨부 HTTP 가 한 카운터). 두 어댑터 패키지와 서버가 여기서 가져간다.
- `src/runner/` — `/runner` 프레임 Zod(`index.ts` — `RunnerHello`·`RunnerRunStart`·`RunnerRunFinal`·`RunnerOutboundPost`·승인 프레임, `RUNNER_PROTOCOL`·`RUNNER_ATTACHMENTS_PATH`)와 러너 프롬프트 문장(`prompt.ts` — 채널 규칙 틀 `buildChannelRulesAppend`, 턴 사실 `buildTurnFacts` — 반응이 있으면 끝에 `formatReactionFacts` 블록, 사용자 메시지 `renderRunnerPrompt`).

### 2.2 `apps/server`

Phase 1 ① 서버 코어 실물(스펙 `docs/superpowers/specs/2026-09-15-server-core-design.md`, 계획 `docs/superpowers/plans/2026-09-15-server-core.md`)에
Phase 2 ① 승인(스펙 `docs/superpowers/specs/2026-09-20-activity-approvals-design.md`)과 Phase 2 ② 상호작용 기록 하이드레이션
(스펙 `docs/superpowers/specs/2026-09-21-components-v1-design.md` 4장), Phase 2 ③ 첨부(스펙 `docs/superpowers/specs/2026-09-23-attachments-design.md`, 구현과 달라진 것은 11장),
Phase 2 ④ 웹 푸시(스펙 `docs/superpowers/specs/2026-09-23-pwa-push-design.md`, 구현과 달라진 것은 11장)가 얹혔고,
Phase 3 ① 배포 패키징(스펙 `docs/superpowers/specs/2026-09-24-deploy-packaging-design.md`, 구현과 달라진 것은 12장)이 운영 번들·백업을,
Phase 3 ② 설정 마법사(스펙 `docs/superpowers/specs/2026-09-24-setup-wizard-design.md`, 구현과 달라진 것은 스펙 「구현과 맞춘 것」 장)가 연결 점검·브리지 토큰(DB)·플러그인 파일 내려받기를,
Phase 3 ③ 운영 보강(스펙 `docs/superpowers/specs/2026-09-25-ops-hardening-design.md`, 구현과 달라진 것은 스펙 「구현과 맞춘 것」 장)이 런 수 상한·레이트리밋·운영 사건·운영 API 를,
Phase 4 ① 스레드·검색(스펙 `docs/superpowers/specs/2026-09-25-threads-search-design.md`, 구현과 달라진 것은 스펙 「구현과 맞춘 것」 장)이 스레드 하위 세션·스코프 조회·around·전문 검색을 더했다.
한 프로세스 안에 REST·wire·브리지·어댑터가 같이 뜬다. 첨부 바이트는 브리지와 같은 오리진의 HTTP(`/bridge/attachments`)로 오간다.

```
src/
├─ main.ts                프로세스 진입점: 소스 실행이면 cwd 를 저장소 루트로 옮기고 루트 .env 로드(이미 있는 env 는 덮지 않음 — 운영 번들은 둘 다 안 한다) →
│                         DODOK_DATA_DIR 쓰기 검사(못 쓰면 한 줄 설정 오류로 exit 1) → createApp → 종료 표지 startRunState(`<DODOK_DATA_DIR>/run-state.json`) → app.setPreviousClean →
│                         installProcessHandlers → listen
├─ process-handlers.ts    installProcessHandlers: SIGINT/SIGTERM → close → 표지 clean → exit 0(close 가 PROCESS_EXIT_TIMEOUT_MS 10s 를 넘으면 exit 1, 두 번째 신호는 다시 안 닫음) ·
│                         unhandledRejection → error 로그 + 사건 crash_rejection, 계속 돈다 · uncaughtException → 사건 crash_exception 을 close **전에** 동기로 → close → exit 1(표지는 clean:false 그대로).
│                         listen 실패(포트 충돌)도 Node 24 ESM 에서는 uncaughtException 으로 와 같은 길이다
├─ runtime.ts             실행 모드: isBundled(esbuild define __DODOK_BUNDLED__)·migrationsFolder(DODOK_MIGRATIONS_DIR, 없으면 apps/server/drizzle)·
│                         unwritableDataPath·dataDirErrorMessage(비루트 컨테이너 + 다른 UID 볼륨 → chown 명령이 든 한 줄)
├─ backup.ts              runBackup: 온라인 백업을 한 번에 전부 복사(읽기 트랜잭션 스냅숏) → <DODOK_DATA_DIR>/backups/.partial-* 에서 만들고 rename,
│                         vapid.json 사본(0600)·`gateways/` 디렉터리 통째(Gateway 마다 디바이스 아이덴티티·디바이스 토큰 — 파일 0600·디렉터리 0700), 보관 개수(기본 7, 백업 이름 형식만 센다), 1시간 넘은 .partial-* 정리
├─ backup-main.ts         백업 CLI(번들 dist/backup.js — `docker compose exec app node dist/backup.js [--keep N]`), 한 줄 출력·실패 exit 1, SIGINT·SIGTERM 에 자기 .partial-* 삭제(복사 도중의 신호는 복사가 끝난 뒤 완료·exit 0)
├─ app.ts                 createApp: 부팅 순서(DB → 워크스페이스 → 인증·owner → Fastify → Socket.IO → 어댑터 → 서비스 → 라우트 → wire → 부팅 정리 → adapter.connect),
│                         종료 순서(새 wire 거부 → 푸시 트리거 떼기 → 오케스트레이터 stop → adapter.close → io.close → Fastify → 진행 중 푸시 발송 최대 2s(PUSH_DRAIN_TIMEOUT_MS) → DB, 10s 상한),
│                         /healthz(`{ok, db}` 뿐 — 워크스페이스 id·어댑터 상세는 ops/status), `@sillplate/http` 의 /health·/ready·/api/config(자기 플러그인 안 — 새 오류 형식이 옛 주소에 번지지 않게), Gateway 마다 재접속 60s 알림(Gateway 이름을 넣은 system.notice).
│                         운영(Phase 3 ③): ops 서비스·부팅 sweep + 24시간마다(OPS_SWEEP_INTERVAL_MS), 레이트리밋(`AppDeps.limits`·`limitClock` — 기본 LIMITS·단조 시계)과 REST 상한 데코레이션
│                         `restLimits`, 브리지 실패 카운터 BridgeAuthGuard 하나(브리지·러너 핸드셰이크·`/bridge/attachments`·`/runner/attachments` — 사건 bridge_auth_blocked 의 detail.path 로 가른다), 감시 넷(watchConnections·watchGatewayVersion·watchRunFailures·
│                         createDiskMonitor — `await disk.ready` 로 부팅이 끝나면 첫 측정이 있다, `App.disk()`·`checkDisk()`)는 종료 때 `"ops"` 단계 **전에** 닫는다.
│                         자동화: 관리 API·웹훅 라우트 등록(웹훅 URL 오리진은 러너 serverUrl 과 같은 브리지 공개 주소 — 계획 판정 PA2, 웹훅 실패 카운터는 같은 숫자 bridgeFail 의
│                         **웹훅 전용** BridgeAuthGuard 인스턴스 — 위 하나와 나누지 않는다, 막힘 사건 detail.path webhook), 예약 틱(AUTOMATION_TICK_INTERVAL_MS 60s·`AppDeps.automationTickMs` —
│                         첨부 정리와 같은 startAttachmentSweeper 라 겹쳐 돌지 않고, 첫 틱은 부팅 정리 recoverOnBoot·adapter.connect **뒤** — 앞이면 첫 틱이 만든 멘션 런을
│                         recoverOnBoot 가 지난 부팅 것으로 닫는다, 종료 단계 "automations" 가 진행 중 틱을 기다린다). Fastify 에 `logController: new RedactingLogController()`.
│                         테스트·dev:fake 입력: `AppDeps.statfs`·`disconnectEventMs`·`gatewayBackoff`. VAPID 키를 읽고(주체가 로컬 자리값이면 warn 한 줄) 푸시 통로를 배선한다 — 웹 푸시는 늘 켜지고(`AppDeps.pushSend` 는 그 발송기만 덮는 호환 입구, 없으면 webPushSender), APNs·FCM 은 자격 증명이 있을 때만 켜서 통로마다 부팅 로그 한 줄(`push transport apns: on|off(<사유>)`·`fcm`)을 남기고, 테스트·dev:fake 는 `AppDeps.pushTransports`(통로 객체) 로 통로를 통째로 덮는다.
│                         브리지 검증 함수(verifyBridgeTokenDb — 토큰 id 와 그 토큰의 Gateway, 어댑터 핸드셰이크와 `/bridge/attachments` 가 같이 쓴다),
│                         부팅 때 DB 의 Gateway 를 모두 어댑터에 넣음(bootGateways — 꺼진 것도 `enabled: false`, 0개여도 뜬다), 부팅 때 한 번 readPluginFile,
│                         setup 상태 조립(Gateway 행 + 어댑터 gatewaySetupDetails)·`setup.status` 발행
├─ config.ts              env 를 `@sillplate/config` 스키마로 검증한 ServerConfig 와 `config check`. 설정 문서(docs/guides/configuration.md)를 이것에서 만든다. OpenClaw Gateway 는 env 가 아니라 DB(`modules/gateways/`)
├─ config-names.ts        0.2.0 이 바꾼 env 이름 — 옛 이름에 값이 있으면 새 이름을 알리고 멈춘다
├─ logger.ts              pino, 토큰·비밀 키 redact(DODOK_VAPID_PRIVATE_KEY·privateKey 포함, 깊이 0~3 의 token·`set-cookie` — 새 토큰 헤더를 만들면 이름을 이 파일에 적는다:
│                         redact 는 헤더 이름 와일드카드를 받지 못한다). 사건 줄은 `event: "ops.<kind>"`(modules/ops/service.ts).
│                         requestLogSerializer — Fastify 요청 로그의 req(원격 주소만 ipPrefix 로 가림, app.ts 가 Fastify 에 준 자식 로거의 serializers.req — Fastify 기본을 이긴다).
│                         브리지·러너 거절 로그도 app.ts 가 어댑터 옵션 logAddress 로 ipPrefix 를 준다(가드·스로틀 키는 전체 주소).
│                         redactUrl — 요청 로그 url 의 `/hooks/` 다음 조각(대소문자·퍼센트 인코딩 무관)은 앞 10자(`whk_` + 6자) + `…`, 그 밖 어디든 `whk_` 토큰 꼴도 `whk_` + 6자 + `…` ·
│                         RedactingLogController — Fastify 기본 404 줄(`Route <method>:<url> not found`)은 직렬화기를 거치지 않아 같은 가림을 따로 건다.
│                         토큰을 URL 경로에 싣는 라우트를 새로 만들면 redactUrl 과 docs/guides/docker-deploy.md 「프록시 접근 로그」의 Caddy 필터 조각에 그 경로를 더한다 ·
│                         err 직렬화기(serializeErr — pino 기본 뒤 Buffer 값 속성을 지운다: redact 와일드카드가 Buffer 를 걷다 던져 `LOG_LEVEL=trace` 에서 잘못된 HTTP 요청의
│                         `client error` 줄 하나로 서버가 죽던 자리. err 밖의 키에는 Buffer 를 싣지 않는다 — 머리 주석)
├─ wiring.ts              createServices(라우터 ⇄ 오케스트레이터 상호 참조, RunsFacade), sessionRecoverTargets(재접속 복구 대상 — 연결 id 별 Map, OpenClaw 에이전트 세션만)
├─ db/
│  ├─ schema.sqlite.ts    Drizzle 스키마 (계획서 6장 테이블 + agent_sessions + approvals + attachments + bridge_tokens + ops_events + invites + runner_tokens + gateways + message_reactions + automations + push_devices + personal_tokens + conversations + conversation_reads — 마이그레이션 0000~0032,
│  │                      FK ON DELETE 는 push_subscriptions.session_id·bridge_tokens.gateway_id·conversation_reads.user_id·conversation_reads.conversation_id·message_reactions.message_id·message_reactions.user_id·push_devices.session_id(cascade)와 agents.gateway_id·attachments.gateway_id(set null)뿐).
│  │                      ⚠ drizzle-kit 은 기존 표에 FK 열을 더하는 `ALTER TABLE … ADD … REFERENCES` 에서 스냅숏의 ON DELETE 를 빠뜨린다 — SQLite 가 받아도 조용히 다르게 동작하므로,
│  │                      FK 열을 더하면 생성 SQL 의 ON DELETE 를 스냅숏과 대조하고 다르면 그 줄만 손으로 고친 뒤(SQLite 가 ALTER 를 받지 않으면 표를 다시 만든다) 머리 주석에
│  │                      까닭을 적는다. 스냅숏은 생성기 출력 그대로 두고 다음 generate 가 「No schema changes」인지 본다(0010·0012·0014).
│  │                      ⚠ 열을 NOT NULL 로 바꾸면 drizzle-kit 은 표를 다시 만들며 옛 행을 그대로 복사한다 — null 행이 남아 있으면 마이그레이션이 실패해 서버가 뜨지 않으므로,
│  │                      그 행을 버릴지 채울지 정해 복사 SQL 에만 손을 대고 머리 주석에 까닭을 적는다(0013 — Gateway 에 묶이지 않은 bridge_tokens 행을 버린다).
│  │                      ⚠ 기존 표에 NOT NULL FK 열을 **더하면** drizzle-kit 은 표 다시 만들기가 아니라 `ALTER TABLE … ADD … NOT NULL REFERENCES …` 를 낸다 — SQLite 가 받지 않으니
│  │                      SQL 본문을 손으로 쓴다(0010·0025). 스냅숏은 생성기 출력 그대로.
│  │                      ⚠ 마이그레이터는 트랜잭션 안에서 돌고 서버는 `foreign_keys = ON` 으로 연다 — 생성 SQL 의 `PRAGMA foreign_keys=OFF` 는 아무 일도 하지 않는다. 자식 행이 있는 표를
│  │                      다시 만들면(DROP) ON DELETE no action 자식은 `FOREIGN KEY constraint failed` 로 마이그레이션이 죽고(서버가 뜨지 않는다) cascade 자식(`message_reactions`)은 **조용히 지워진다**.
│  │                      자식 행을 TEMP 표로 옮겨 두고 비운 뒤 다시 만들고 되돌린다(0025 — `defer_foreign_keys`·`legacy_alter_table` 은 실측에서 커밋이 실패했다). 테스트는 FK 를 켠 채
│  │                      직전 마이그레이션 DB 에 얹고 자식 행이 남는지 본다(`test/db.test.ts` 「conversations 마이그레이션」).
│  │                      ⚠ 표 하나를 지우고 하나를 만드는 변경은 생성기가 rename 인지 대화형으로 묻는다 — TTY 가 없는 셸에서는 `script -q /dev/null pnpm exec drizzle-kit generate --name <이름>`
│  │                      으로 띄워 첫 선택지(create table)를 Enter 로 고른다. 지우는 표의 데이터를 옮기는 SQL 은 생성된 `DROP TABLE` 앞에 넣는다(끝에 덧붙이면 표가 이미 없다 — 0028).
│  │                      스레드(0006): messages.thread_root_id(인덱스 messages_channel_thread_seq (channel_id, thread_root_id, seq))·agent_sessions.thread_root_id·runs.thread_root_id —
│  │                      세 열 모두 FK 없음(저장 경로 검증이 지킨다).
│  │                      채널 세션(0025~0028): conversations — id·channel_id·title(1~80)·title_source(user·auto)·created_by_type(user·automation)·created_by_id·created_at·last_message_at
│  │                      (시스템 메시지는 올리지 않는다)·last_seq(올린다 — 읽음 깎기)·closed_at·closed_by, 인덱스 conversations_channel_open_recent (channel_id, closed_at, last_message_at).
│  │                      messages·runs·agent_sessions·approvals 의 conversation_id(NOT NULL FK, cascade 없음 — 0025 가 네 표를 다시 만들었다, 위 ⚠ 둘). 0025 는 채널마다 「이전 대화」
│  │                      (**id = 그 채널 id** — 저장된 세션 키·OpenClaw 쪽 이력이 그대로 맞는다)를 만들어 그 채널의 행을 모두 옮겼다. 인덱스 messages_conversation_thread_seq
│  │                      (conversation_id, thread_root_id, seq)·runs_conversation_created — 채널 인덱스 messages_channel_thread_seq·runs_channel_created 는 남는다(재동기화·채널 일일 한도).
│  │                      agent_sessions 의 유일 제약은 **부분 유일 인덱스 둘** — 스레드 행 agent_sessions_conversation_agent_thread (conversation_id, agent_id, thread_root_id),
│  │                      대화 행 agent_sessions_conversation_session (conversation_id, agent_id) WHERE thread_root_id IS NULL(coalesce 표현식 인덱스는 drizzle-kit 이 SQL 을 깨뜨려 생성한다).
│  │                      그래서 대화 세션 upsert 는 `targetWhere: thread_root_id IS NULL` 이 있어야 그 인덱스를 고른다. channel_id 는 질의용으로 남는다.
│  │                      0026: channel_members.role(사람 행 member·manager — 기본값 없는 nullable, 에이전트 행은 null, 사람 행의 null 은 member 로 읽는다)·channels.session_policy_json.
│  │                      0027: automations.conversation_id(자동화의 자기 세션, nullable). 0028: conversation_reads(아래 「읽지 않음」).
│  │                      검색(0007, 커스텀): FTS5 `messages_fts(body, attachment_names)` contentless(`contentless_delete=1`), `trigram case_sensitive 0`, rowid = messages 의 암묵 rowid,
│  │                      kind normal 만 — 트리거 셋(`_ai`·`_ad`·`_au` — 수정은 `UPDATE OF body_md, attachments_json, kind`)과 백필.
│  │                      ⚠ **`messages` 를 다시 만드는 마이그레이션(drizzle 의 `__new_messages` 복사 → DROP → RENAME)을 내면 트리거가 사라지고 rowid 가 새로 매겨진다** —
│  │                      오류 없이 검색만 낡는다(지운 말로 다른 메시지가 찾힌다). 그 뒤에 `0007_search_fts.sql` 의 트리거 셋과 백필을 다시 넣는다(같은 파일 끝이나 새 커스텀 마이그레이션 —
│  │                      다시 넣은 것: 0025 의 파일 끝).
│  │                      가드: `test/search.service.test.ts` 의 백필 테스트(모든 마이그레이션 뒤 트리거 셋 존재·남은 행마다 제 id 로만 찾힘)가 빨갛게 된다.
│  │                      `VACUUM` 도 text PK 테이블의 rowid 를 바꿀 수 있다(SQLite 문서 — 번들 SQLite 에서는 보존됐다) — 운영자가 돌렸다면 `0007_search_fts.sql` 의 백필(`DELETE FROM messages_fts` 뒤 `INSERT … SELECT`)을 다시 한다.
│  │                      bridge_tokens: id·workspace_id·label·hash(sha256 hex, 유일)·prefix·created_at·last_used_at·revoked_at·gateway_id — 원문 없음.
│  │                      멀티 Gateway(0012): gateways — id(= 어댑터 계약의 연결 id)·workspace_id·name(유일 gateways_ws_name)·url·token(Gateway 공유 토큰 평문 — API·로그·wire 에 싣지 않는다)·
│  │                      enabled·owner_user_id·last_version·created_at·updated_at. agents.gateway_id(OpenClaw 에이전트의 Gateway, null 이면 연결이 빈 에이전트)·
│  │                      runs.connection_id·approvals.connection_id(그 런·승인의 연결 — 공유 Run·Approval 에 싣지 않고 store 의 getRunConnectionId·getApprovalConnectionId 로 읽는다).
│  │                      에이전트 보관(0015): agents.archived_at(보관한 시각, null 이면 살아 있음 — FK·인덱스 없음). 보관해도 행·핸들·채널 참여·세션 행은 남는다.
│  │                      에이전트 DM(0029 — 생성기 출력 그대로): channels.kind(`channel`·`dm`, NOT NULL 기본 `channel`)·dm_owner_id(users)·dm_agent_id(agents — 둘 다 nullable FK, cascade 없음 —
│  │                      「DM 이면 둘 다 있다」는 modules/dms/service.ts findOrCreateDm 이 지킨다), 유일 channels_dm_pair (dm_owner_id, dm_agent_id) WHERE kind = 'dm', agents.dm_access(`off`·`admins`·
│  │                      `everyone`, 기본 `admins`). DM 행은 name `dm`·visibility private·session_policy { create: members }, channel_members 는 주인 사람 행 + 에이전트 행(autoRespond) 둘뿐.
│  │                      사람 간 DM(0035 — 생성기 출력 그대로): channels.direct_key(text, nullable — 참여자 `u:<id>`·`a:<id>` 를 사전순으로 `,` 로 이은 꼴, modules/directs/service.ts directKey 하나가 만든다)·
│  │                      유일 channels_direct_key (workspace_id, direct_key) WHERE kind = 'direct'. direct 행은 name `direct`·visibility private·dm_owner_id·dm_agent_id null, channel_members 는
│  │                      참여자마다 한 행(사람 role member, 에이전트 autoRespond false) — 만든 뒤 더하거나 빼지 않는다. 한 줄기(에이전트 참여자 없음)인지는 저장하지 않는다(directHasAgents).
│  │                      파일함(0036): 색인 attachments_channel_message (channel_id, message_id) — 채널 하나를 고른 파일 목록이 이 색인으로 찾는다(새 표는 없다).
│  │                      멤버 비활성화(0016): memberships.deactivated_at(비활성화한 시각, null 이면 활성)·users.left_handle 삭제. 채널 보관(0017): channels.archived_at(보관한 시각, null 이면 살아 있음).
│  │                      두 열 모두 FK·인덱스 없음 — 행·핸들·이메일·채널 참여·메시지는 남고 읽는 자리가 거른다(채널 멤버는 channels/service.ts memberNotDeactivated, 쓰기는 assertChannelWritable).
│  │                      읽지 않음(0028): conversation_reads — user_id·conversation_id(기본 키 (user_id, conversation_id), 둘 다 FK ON DELETE CASCADE)·last_read_seq(커지기만 한다 —
│  │                      modules/reads/store.ts markRead)·updated_at. 0028 이 옛 channel_reads(0018)를 지우며 옛 채널 읽음은 「이전 대화」로 옮기고, 그 밖의 대화는 membership(비활성 포함) ×
│  │                      대화를 last_seq 까지 읽음으로 채웠다(DROP 앞에 손으로 넣은 SQL). 비활성화·보관은 행을 건드리지 않는다(다시 활성화·보관 해제하면 읽음 위치가 그대로 돌아온다).
│  │                      리액션(0019): message_reactions — message_id·user_id(둘 다 FK ON DELETE CASCADE)·emoji(REACTION_EMOJIS 하나)·created_at(세션 커서 비교에 쓴다 — 다시 켜도 처음 시각),
│  │                      기본 키 (message_id, user_id, emoji), 인덱스 message_reactions_message·message_reactions_created. agent_sessions.reactions_seen_at(nullable — 그 세션에 알린 반응의 기준 시각,
│  │                      null 이면 싣지 않는다). 마이그레이션 끝에 손으로 붙인 UPDATE 가 기존 세션 행을 마이그레이션 시각으로 채운다(옛 반응은 없다) — 다시 generate 해 「No schema changes」.
│  │                      자동화(0020 — 새 표만, 생성기 출력 그대로): automations — id·workspace_id·name(유일 automations_ws_name (workspace_id, name), 대소문자는 가린다)·channel_id·
│  │                      kind(schedule·webhook)·body_md(평문 `@핸들` — 게시할 때 토큰화, 계획 판정 PA1)·enabled·schedule_json·next_run_at(켜진 예약만, 아니면 null)·
│  │                      token_hash(sha256 hex, 유일 automations_token_hash)·token_prefix(`whk_` 뒤 6자)·last_run_at·last_status(ok·skipped·error)·created_by·created_at·updated_at,
│  │                      인덱스 automations_due (enabled, kind, next_run_at). FK 는 workspace_id·channel_id·created_by(cascade 없음 — 채널은 보관만 된다). messages.author_id 는 FK 가 아니라
│  │                      자동화를 지워도 그 글이 남는다(「⚙ 지운 자동화」).
│  │                      러너 일반화(0030·0031 — 데이터 옮기기는 생성 SQL 에 손으로 덧붙였다): 0030 은 제공자를 연결 방식으로 — agents.provider `claude` → `runner`,
│  │                      agents.program(러너면 `claude`·`codex`·`opencode` 중 하나 — 서비스가 지킨다, OpenClaw 면 null), 부분 유일 색인 agents_runner_ws_agent.
│  │                      0031: runner_projects — id·workspace_id·runner_token_id(러너 = 토큰 행)·root_id·rel_path(루트 안 상대 경로 — 호스트 절대 경로는 저장하지 않는다)·label·created_by·
│  │                      created_at·archived_at, 유일 runner_projects_runner_root_path (runner_token_id, root_id, rel_path) WHERE archived_at IS NULL. agents 에 runner_project_id(nullable FK —
│  │                      「보관하지 않은 러너 에이전트는 프로젝트가 있다」는 서비스 불변)·model·permission_mode(기본 `default`)·allowed_tools_json(null = 러너 상한 안에서 SDK 기본)·
│  │                      disallowed_tools_json(`[]`)·instructions_revision(base_prompt 가 바뀔 때만 +1), agent_sessions.instructions_revision_at_start. 0031 은 프로젝트 없는 러너 에이전트를
│  │                      모두 보관한다(옛 러너 설정의 작업 디렉터리를 서버가 모른다 — 되살리기는 VALIDATION).
│  │                      유일: OpenClaw 에이전트 agents_openclaw_gateway_agent (gateway_id, provider_agent_id) · 러너 에이전트 agents_runner_ws_agent (workspace_id, provider, provider_agent_id) WHERE provider = 'runner' ·
│  │                      runs_connection_provider_run (connection_id, provider_run_id) · approvals_connection_provider (connection_id, provider_approval_id) — 제공자 id 는 연결 안에서만 유일하다.
│  │                      attachments.gateway_id(0014 — 플러그인이 올린 첨부의 Gateway. 그 Gateway 만 읽고 정본에 묶는다, Gateway 를 지우면 비어 아무도 묶지 못한다 — 러너 정본은 uploader_id 가 자기 러너 토큰인 것만 묶는다).
│  │                      `drizzle/0012_multi_gateway.sql`·`0014_attachment_gateway.sql` 의 `ADD gateway_id … REFERENCES` 줄은 ON DELETE 를 손으로 붙였다(생성기가 빠뜨린다 — 그 파일 머리 주석).
│  │                      팀(0008): invites — id·workspace_id·kind(invite·reset)·role(invite 만)·target_user_id(reset 만)·token_hash(sha256 hex, 유일 invites_token_hash)·prefix·
│  │                      created_by·created_at·expires_at·used_at·used_by(FK 없음)·revoked_at — 원문 없음, 유효 = used_at·revoked_at 이 비고 만료 전.
│  │                      유일 인덱스 users_ws_email (workspace_id, email)(NULL 여럿 허용 — 이메일은 넣기 전에 소문자로).
│  │                      직전 마이그레이션까지 적용된 DB 를 만드는 테스트는 행을 **SQL 로** 넣는다 — drizzle 스키마 객체는 뒤 마이그레이션의 열(`deactivated_at`·`archived_at` 등)까지 INSERT 에 싣는다.
│  │                      ops_events(0005): id·workspace_id·kind·severity·key·detail_json·count·first_at·last_at·resolved_at(끊김 사건)·acked_at, 인덱스 ops_events_ws_last(workspace_id, last_at)·
│  │                      ops_events_open(workspace_id, kind, key, acked_at). workspaces.ops_json(0005, text 기본 `'{}'`) — { dailyRunLimit?: number | null, timeZone?: string }(Gateway 버전 기억은 gateways.last_version),
│  │                      키가 없으면 상한 300, null 이면 무제한(json 모드가 아닌 까닭: 망가진 값을 {} 로 읽고 warn 하려고)
│  │                      push_subscriptions(0010): session_id(구독을 등록한 Better Auth 세션, NOT NULL, FK ON DELETE CASCADE, 인덱스 push_subscriptions_session) —
│  │                      세션 행을 지우는 모든 자리(로그아웃·비밀번호 변경·재설정·비활성화·owner 토큰 교체·만료 청소)가 구독도 지운다. 0010 은 표를 다시 만들고 옛 행(세션 모름)을 버린다 —
│  │                      웹이 앱을 열 때 다시 등록한다(`drizzle/0010_push_session.sql` 은 손으로 쓴 SQL — 생성기의 ALTER 는 SQLite 가 받지 않는다. 까닭은 그 파일 머리 주석).
│  │                      push_devices(0021): id·user_id·session_id(FK ON DELETE CASCADE, 인덱스 push_devices_session)·platform(`ios`|`android`)·token(유일 push_devices_token — APNs 기기 토큰은 소문자 hex 로 모아 저장)·app_id(iOS 번들 id = apns-topic, Android 패키지명)·environment(iOS 만 `sandbox`|`production`, 아니면 null)·created_at·last_seen_at, 인덱스 push_devices_user.
│  │                      세션당 한 행(등록이 같은 세션의 다른 토큰 행을 지운다)이고, 세션을 지우는 모든 자리와 멤버 비활성화가 기기 행도 지운다.
│  │                      새 열을 더하는 마이그레이션을 내면 `test/db.test.ts` 의 부분 마이그레이션 테스트를 돌려, 행을 스키마 객체로 INSERT 하는 자리가 남았는지 본다 —
│  │                      남았으면 위 「행을 SQL 로 넣는다」 규칙대로 바꾼다(스키마 객체 INSERT 는 아직 없는 새 열까지 실어 그 테스트가 깨진다).
│  ├─ auth-schema.ts      Better Auth 테이블
│  ├─ client.ts           createDb: better-sqlite3 연결(WAL) → assertTrigramSupport → 마이그레이션(runtime.migrationsFolder — 운영 번들은 DODOK_MIGRATIONS_DIR 가 없으면 설정 오류)
│  └─ fts.ts              assertTrigramSupport(sqlite) — temp 탐침 테이블로 FTS5 trigram 을 확인, 없으면 한 줄 오류(cause 보존). 마이그레이션 **전**이어야 한다 —
│                         뒤면 0007 이 여러 줄 drizzle 오류로 먼저 죽는다
├─ auth/
│  ├─ channel-access.ts   에이전트 DM. 채널 접근 판정의 유일한 자리 — canReadChannel(행 하나: DM 이면 주인만)·readableChannelSql(목록 WHERE 에 and — 결과를 뽑은 뒤 거르면
│  │                      페이지·커서·개수가 남의 DM 을 센다)·assertChannelReadable(못 읽으면 없는 채널과 같은 404)·readableChannelSqlFor(제어 도구 주체 — 바깥 MCP 는 사람과 같은 범위,
│  │                      채널 안 에이전트는 일반 채널 + 그 런의 DM 하나)·ChannelReader(사람 id 또는 이미 좁힌 SQL — 저장소·검색 함수가 받는다)·readerSql. **역할 판정(403)보다 먼저** 부른다 —
│  │                      역할 정책이 requirePolicy preHandler 에 있는 경로는 preHandler 를 requireSession 으로 바꾸고 핸들러에서 접근 다음에 정책을 부른다. 대화·런 id 로 닿는 자리는
│  │                      조회 WHERE 에 readableChannelSql 를 붙인 도우미(conversations/store.ts getReadableConversation·runs/store.ts getRunInWorkspace 의 readerId)로 같은 404
│  │                      ⚠ 채널을 내보내거나 바꾸는 경로를 새로 만들면 이 판정을 지나게 하고 `test/roles.matrix.test.ts` 의 DM_CASES 에 더한다 — 시험은 등록된 경로만 보므로 빠뜨리면 남의 DM 이 그 경로로 오류 없이 샌다.
│  ├─ index.ts            Better Auth(이메일 로그인·가입·비밀번호 변경·세션 폐기·로그아웃 HTTP 경로 비활성 — disabledPaths, routes.ts 허용 목록 밑의 겹 방어), 세션 토큰 검증(userId·sessionId)
│  ├─ owner.ts            부팅 때 owner 보장 — LOCAL_AUTH_TOKEN 이 owner 비밀번호, 바뀌면 기존 세션을 끊는다
│  ├─ roles.ts            Phase 4 ② 팀. 역할 검사의 유일한 자리(매트릭스의 정본은 팀 스펙 「역할과 권한」 절 표) — requireSession(세션 + 활성 membership, 없거나 비활성이거나 모르는 역할이면 401,
│  │                      `request.user` = { id, workspaceId, role, sessionId })·requireRole(ctx, min — 요청마다 membership 을 읽는다, 모자라면 403 FORBIDDEN)·assertRole(핸들러 안에서 다시 읽기)·
│  │                      roleOf(비활성 membership 이면 undefined — 비활성은 이 한 함수에서 막힌다: REST·wire 핸드셰이크·connection·재설정 링크·채널에 사람 넣기)·
│  │                      membershipOf(비활성까지 내는 원시 조회 — 로그인 403·멤버 관리·초대 수락만)·sessionUser·sessionTokenOf · 본문 필드로 가르는 목록 둘 MEMBER_EDITABLE_CHANNEL_FIELDS(name·topic — `POST`·`PATCH /channels`)·
│  │                      MEMBER_EDITABLE_AGENT_MEMBER_FIELDS(memberType·memberId·aliases — 채널 멤버 `POST`·`PATCH`)과 hasFieldOutside(원문 본문 키 — 목록 밖이 하나라도 있으면 admin, 새 필드의 기본은 admin).
│  │                      requireSession 이 여기 있는 까닭: routes.ts 와 나누면 서로를 import 한다
│  ├─ policies.ts         제어 MCP. REST 경로와 제어 도구가 같이 부르는 역할 판정 authorize<Action>(role, body?) — authorizeRead·authorizeOpsRead·authorizeChannelCreate·Patch·MemberAdd·
│  │                      AgentPatch·MemberRemove·Archive·Unarchive·authorizeAgentDiscover·Register·Patch·Archive, 채널 세션 쪽 authorizeConversationCreate(정책 managers 면 그 채널의 세션 관리자와 admin 이상)·
│  │                      authorizeConversationManage(만든 사람·세션 관리자·admin 이상)·authorizeSessionManagers(세션 관리자 지정·해제 — admin 이상). 본문을 보는 것은 **원래 본문**을 받는다(파싱이 채운 기본값을 세지 않게).
│  │                      MEMBER_EDITABLE_* 목록·hasFieldOutside·requireAtLeast 도 여기, preHandler 꼴은 roles.ts requirePolicy. 도구 정책을 새로 만들지 않고 이 함수를 부른다
│  └─ routes.ts           POST /api/v1/auth/local(`{ token }` = owner, `{ email, password }` = 멤버 — 이메일은 소문자로, `OWNER_EMAIL` 이메일 로그인·membership 없는 사용자는 같은 401 한 문구, 비밀번호가 맞은 비활성 멤버는 방금 만든 세션을 지우고 403 `MEMBER_DEACTIVATED`, IP 당 분당 LIMITS.localLoginPerMin)·GET me(role 포함)·POST logout(세션 행을 지우고 disconnectSessions 로 그 세션 소켓을 끊는다),
│                         `/api/auth/*`(Better Auth, LIMITS.betterAuthPerMin) — 넘으면 429 + 사건 ratelimit, 허용 목록 BETTER_AUTH_HTTP_PATHS(`/ok`)만 통과하고 나머지는 404,
│                         requireOwner(= roles.ts 의 requireRole(ctx, "owner")) · requireSession·sessionUser 는 roles.ts 에서 다시 내보낸다(Bearer 또는 dodok.session 쿠키 — 사용자를 확인한 뒤 REST 상한 `request.server.restLimits` 를 센다),
│                         createIpLimit — 로그인(`/auth/local`·`me/password`)·초대 경로(lookup·accept·reset)가 하나씩
├─ http/
│  ├─ errors.ts           HttpError·apiError — ApiError { code, message, details? } ↔ HTTP 상태
│  ├─ origins.ts          allowedOrigins(config)·isAllowedOrigin(config, origin) — 출처 비교의 유일한 자리(지금은 `PUBLIC_URL` 의 오리진 하나). wire 쿠키 인증(realtime/cookie-auth.ts)·Better Auth `trustedOrigins`(auth/index.ts)·Socket.IO CORS(app.ts)가 쓴다 — REST CORS 는 없다(서버는 `@fastify/cors` 를 쓰지 않고 웹이 REST 를 같은 출처로 부른다). 초대·재설정 링크의 대표 출처는 `PUBLIC_URL` 그대로라 이 함수를 쓰지 않는다. 불투명 출처(`new URL("capacitor://…").origin === "null"`)는 목록에서 걸러진다 — 앱 출처를 더할 때 `Origin: null`(샌드박스 iframe·file 페이지)이 쿠키를 읽지 않게
│  ├─ agent-token.ts      requireAgentToken — 브리지·러너 토큰의 HTTP onRequest(`Authorization: Bearer`) 한 함수. 첨부 HTTP(`/bridge/attachments`·`/runner/attachments`)와
│  │                      토큰으로 받는 설치 파일이 같은 BridgeAuthGuard(브리지 실패 카운터 — 막힌 주소 429)를 지난다. 틀린 토큰은 세고, `accept` 가 거절한 것(꺼진 Gateway)은 세지 않는다
│  ├─ client-address.ts   parseTrustProxy(TRUST_PROXY — 비었거나 false 면 아무도 안 믿음, IP·CIDR 목록, true·이름 붙은 범위·/0 은 설정 오류)·
│  │                      fastifyTrustProxy(Fastify trustProxy 값)·clientAddressOf(소켓 핸드셰이크 주소) — REST request.ip 와 소켓이 같은 @fastify/proxy-addr 판정
│  │                      (믿는 주소에서 온 연결의 X-Forwarded-For 를 오른쪽부터 믿는 주소를 건너뛰어 읽는다, IPv4-mapped 도 같은 IPv4)
│  │                      레이트리밋·요청 로그·wire·러너 소켓·Better Auth 세션 IP 가 모두 이 판정 하나를 쓴다 — Better Auth 에는 auth/routes.ts betterAuthHeaders 가 들어온 같은 이름을 버리고
│  │                      내부 헤더 `x-dodok-client-ip`(auth/index.ts CLIENT_IP_HEADER)에 request.ip 만 실어 넘긴다. 클라이언트 IP 를 읽는 자리를 새로 만들면 request.ip·clientAddressOf 를 쓴다 — 헤더를 직접 읽으면 꾸민 X-Forwarded-For 가 통한다.
│  ├─ org-scope.ts        조직 주소(`/api/v1/orgs/:orgSlug/…`)의 문 — 조직 확인(로그인 전 401, `default` 가 아니면 404), 새 오류 모양(application/problem+json, 표는 shared `orgs/`),
│  │                      같은 처리기를 옛 주소(`/api/v1/…`)에도 거는 훅(`Deprecation`·`Link`, 1.0.0 에서 지운다). 새 라우트는 `config: { orgOnly: true }` 로 조직 주소에만 연다.
│  │                      이 문서의 `/api/v1/channels` 같은 조직 리소스 주소는 옛 주소로 적혀 있다 — 새 주소는 shared `orgPath` 가 정한다
│  ├─ web-static.ts       registerWebStatic — DODOK_WEB_DIR 이 있으면 빌드된 웹을 낸다: GET "/*" 하나(Fastify 가 HEAD 도 연다), BACKEND_PREFIXES 는
│  │                      callNotFound(지금의 JSON 404), /assets/* 는 있는 파일만 immutable·없으면 404, 나머지는 파일 아니면 index.html(no-cache),
│  │                      미리 압축한 .br·.gz(Accept-Encoding·Vary)·ETag 304, 디코드한 경로의 ..·백슬래시·NUL·밖을 가리키는 링크는 없는 파일.
│  │                      SECURITY_HEADERS(nosniff·Referrer-Policy·CSP)를 onSend 로 모든 응답에, HSTS 는 PUBLIC_URL 이 https 일 때만. index.html 이 없으면 error 한 줄 뒤 끈다
│  └─ validate.ts         경계 Zod 파싱(body·query·params·wire payload·저장값)
├─ modules/
│  ├─ attachments/        Phase 2 ③. 첨부의 정본 — 블롭(`BlobStore`(blob-store.ts) — 로컬 `<DODOK_ATTACHMENTS_DIR>/<sha 앞 2자>/<sha256>` 또는 S3 `<DODOK_S3_PREFIX><sha 앞 2자>/<sha256>`(s3-store.ts), 같은 내용은 한 번) + attachments 행, 경계를 넘는 꼴은 `artifact://<id>`.
│  │                      sniff.ts(순수: 매직 바이트 → kind·mime, 이미지면 image-size 로 가로·세로 — EXIF 회전 5~8 은 바꿔서, 못 읽으면 file. SVG 는 늘 file) ·
│  │                      store.ts(sha256·블롭 쓰기(임시 파일 → rename)·지우기, sha 별 잠금 BlobLocks — 업로드와 정리가 같은 잠금을 지난다) ·
│  │                      service.ts(올리기(사람은 판별이 image 면 5 MB·그 밖 20 MiB, 브리지 파일 20 MiB)·잡기 claimUser/claimBridge·묶기·읽기 권한 findReadable·정리 sweepAttachments —
│  │                      24시간 넘은 미묶음 행, 행 없는 블롭, 1시간 넘은 .tmp) ·
│  │                      list.ts(파일함 목록 listFiles — attachments ⋈ messages, 읽기 거름은 readableChannelSql 을 SQL 단계에, 최신순 + 한 메시지 안은 attachments_json 자리 pos, 커서 { createdAt, messageId, pos } base64url) ·
│  │                      routes.ts(`POST`·`GET /api/v1/attachments`(세션 — 목록 `GET /api/v1/attachments`(channelId 를 주면 loadReadableChannel 로 먼저 404)·하나 `GET /api/v1/attachments/:id`), `POST`·`GET /bridge/attachments`(브리지 토큰) — 원시 바이트 본문, 인증은 onRequest,
│  │                      GET 은 블롭을 먼저 열어 없으면 404, nosniff·CSP sandbox·immutable, Content-Disposition 은 RFC 5987).
│  │                      브리지 범위(멀티 Gateway 스펙 6.4): 브리지 토큰의 Gateway 가 올린 것과 그 Gateway 에서 열린 런(runs.connection_id)의 트리거 첨부만 읽고(범위 밖은 404),
│  │                      정본에 묶는 것(claimBridgeAttachments)도 그 Gateway 가 올린 것만 — 러너 정본은 자기 러너 토큰이 올린 것만 묶는다.
│  │                      꺼진 Gateway 의 브리지 토큰은 핸드셰이크와 같게 401(acceptBridgeGateway — 실패 카운터에 세지 않는다)
│  │                      정리 타이머 startAttachmentSweeper 는 app.ts 에 있다(부팅 때 한 번, 그 뒤 1시간마다, 닫을 때 진행 중인 정리를 기다린다)
│  ├─ approvals/          store.ts(approvals 테이블 — (연결, providerApprovalId) 유일 upsert, 중복은 병합 후 재발행, 채널 미해결 목록),
│  │                      service.ts(상관 — 승인이 온 연결의 에이전트·findOpenRunBySession(연결, 세션 키) → 저장 → APPROVAL_REQUESTED/RESOLVED 런 이벤트 → 버스,
│  │                      resolve 는 승인 설계 4.4 의 문지기 검사 뒤 승인이 온 연결로 어댑터 RPC).
│  │                      REST 라우트는 없다 — 요구·확정은 wire 로만 오간다
│  ├─ channels/           CRUD·멤버(에이전트 promptOverride·autoRespond·aliases, 사람은 활성 membership 이 있는 사람만 — 없거나 비활성이면 404)·프롬프트 리비전(역할: 만들기·`PATCH` 는 name·topic 밖 필드면 admin, 채널 멤버는 aliases 밖 필드면 admin — auth/roles.ts),
│  │                      사람의 자동 참여 joinChannelIfAbsent·사람 메시지의 멘션 후보 userMessageParticipants(채널 밖의 워크스페이스 사람 + 채널 참가자)·에이전트 헤더의 channelParticipants,
│  │                      채널 프롬프트 동기화 prompt-sync.ts(OpenClaw config.set — 바꿀 때 그 채널 에이전트의 켜진 Gateway 마다, 에이전트를 넣거나 옮겨 Gateway 가 채널에 처음 들어올 때 그 Gateway 에,
│  │                      플러그인 hello 때 그 Gateway 의 채널들을 다시 — watchPluginHellos, app.ts 가 건다). 에이전트 세션을 리셋하는 경로는 없다 — 새로 시작하는 길은 새 세션(아래 conversations/)이다.
│  │                      세션 정책 `PATCH /channels/:id { sessionPolicy }`(admin 이상 — MEMBER_EDITABLE_CHANNEL_FIELDS 밖)·세션 관리자 `PUT`·`DELETE /channels/:id/session-managers/:userId`
│  │                      (admin 이상 — 지정하면 채널에 참여시키고 channel_members.role 을 manager 로, 해제는 member 로).
│  │                      보관(admin 이상): `POST /channels/:id/archive`(archiveChannel — archived_at 을 쓰고 열린 런을 대기 런부터 orchestrator.abort 로 닫는다, 멱등)·`/unarchive`(unarchiveChannel),
│  │                      `GET /channels` 는 살아 있는 채널만·`?archived=1` 은 보관한 것만(누구나). 채널 갱신(보관·해제 포함)의 `channel.updated` 는 workspace 룸으로 간다.
│  │                      쓰기 검사는 assertChannelWritable 한 함수(없으면 404, 보관이면 409 CHANNEL_ARCHIVED — PATCH·멤버 넣기·빼기·설정·세션 만들기·이름·닫기·wire message.send·카드 checkInteraction·사람 첨부 올리기 — 그다음 세션 쪽은 conversations/ 의 assertConversationWritable),
│  │                      던지지 않는 판정은 isChannelArchived(런 관문·늦은 정본·푸시). 사람 멤버의 비활성 거름은 SQL 조건 memberNotDeactivated 한 곳 — listMembers·channelParticipants
│  │                      (includeInactive 면 옛 글의 멘션 풀기용으로 비활성 멤버·보관한 에이전트도 싣는다)·userMessageParticipants 가 쓴다
│  ├─ directs/            사람 1:1·그룹 DM(`kind = 'direct'`). service.ts(directKey·findOrCreateDirect(유일 인덱스 + onConflictDoNothing 뒤 다시 읽기, 한 줄기면 대화 하나를 같은 트랜잭션에)·
│  │                      openDirect(꼴 VALIDATION → 이미 있는 묶음은 허용 검사 없이 → 새로 만들 때만 404·403 details.agentId)·directRunBlock(시킨 사람 관문 — no_requester·dm_not_allowed,
│  │                      사유 문구 DIRECT_RUN_BLOCK_REASON)·directHasAgents·directMentions(참여자가 아닌 토큰 중화)·directReadOnlyReason(1:1 상대 비활성이면 peer_deactivated)·listDirects(최근 활동순)),
│  │                      routes.ts(`GET`·`POST /api/v1/directs` — 사람 버킷). 읽기 판정은 auth/channel-access.ts(membersOnly·canReadChannel — 사람 참여자 행), 실시간 대상은
│  │                      realtime/events.ts channelAudience(사람 참여자 각자의 user 룸), 그 밖의 갈래(라우터 관문·승인 결정자 requested_by·푸시·읽지 않음)는 각 모듈 자리에 있다
│  ├─ dms/                에이전트 DM. service.ts(findOrCreateDm — 유일 인덱스 + onConflictDoNothing 뒤 다시 읽기, 대화는 만들지 않는다·openDm(이미 있는 DM 은 허용 검사 없이,
│  │                      새로 만들 때만 403)·canStartDm·dmAccessAllows(off 아무도·admins admin 이상·everyone 모든 활성 멤버)·dmReadOnlyReason(agent_archived·agent_disabled·dm_not_allowed)·
│  │                      assertDmWritable(409 DM_READ_ONLY)·assertNotDm(채널 관리 경로의 VALIDATION)·assertDmPatchBody(DM 의 PATCH 는 prompt 만)·listDms(최근 활동순, 글 없는 DM 도)·isDmChannel),
│  │                      routes.ts(`GET`·`POST /api/v1/dms` — 사람 버킷). DM 의 런·알림 갈래는 각 모듈 자리에 있다 — 멘션 중화 messages/service.ts plainInDm, 줄 선 런 닫기
│  │                      runs/orchestrator.ts dmClosedTarget, 헤더 runs/context.ts(dm·DM_RELAY_RULES·참여자 주인 + 나), 푸시 push/triggers.ts(tag dm:<대화>)
│  ├─ conversations/      채널 세션. store.ts(행 읽기 rowToConversation·getConversation(워크스페이스 거름 선택)·latestOpenConversation(최근 활동한 열린 대화 — 대화가 정해지지 않은
│  │                      시스템 메시지의 자리, 없으면 undefined = 남기지 않는다)·touchConversation(메시지를 저장할 때 last_seq·last_message_at — 시스템 메시지는 last_seq 만)·createConversation·
│  │                      isConversationClosed·assertConversationWritable(닫혔으면 409 CONVERSATION_CLOSED — assertChannelWritable 다음, messages/service.ts 가 부르므로 순환을 피해 store 에 둔다)) ·
│  │                      service.ts(resolveSendConversation — message.send 의 conversationId(이 채널 것이어야 한다)·newConversation(권한 authorizeConversationCreate 뒤 대화 행과 첫 메시지를 한 트랜잭션에,
│  │                      재전송은 (authorId, clientMsgId) 가 먼저라 둘째 대화를 만들지 않는다) · autoTitle(첫 메시지 읽는 글 앞 40 코드 포인트 — 만들 때 한 번) · renameConversation·
│  │                      setConversationClosed(닫기: 그 대화의 열린 런을 orchestrator.abortConversation 으로, 승인 cancelled, 시스템 메시지 — 다시 열기는 그 반대 메시지) · listConversations
│  │                      (최근 활동순 CONVERSATION_PAGE 20, status open|closed|all, q 는 LIKE — `%`·`_`·`\` 는 글자, cursor `<활동 ms>_<id>`)) ·
│  │                      routes.ts(`GET /channels/:id/conversations`·`GET`·`PATCH /conversations/:id { title?, closed? }` — 만들기 REST 는 없다(빈 세션을 만들지 않는다), 정책은 auth/policies.ts).
│  │                      wire `conversation.created`·`conversation.updated`(제목·닫기·다시 열기만)는 realtime/events.ts 가 채널 룸으로
│  │                      러너 에이전트의 세션 설정(세션 설정 스펙 docs/superpowers/specs/2026-11-11-runner-session-settings-design.md): agent-settings.ts(conversation_agent_settings 행 —
│  │                      getEffectiveSettings(행이 없으면 에이전트의 새 세션 시작값)·upsertSettings(보낸 칸만)·settingsAgentsOf(상태 줄의 에이전트 = 채널의 러너 에이전트 멤버)·
│  │                      contextPercentOf(그 세션·스레드의 마지막 실행 runs.usage 의 contextTokens/contextWindow)·assertSettingsWritable(정책 auth/policies.ts authorizeSessionSettings)) ·
│  │                      agent-settings.routes.ts(`GET /conversations/:id/agent-settings[?threadRootId]`·`PATCH …/:agentId` → wire `conversation.agent_settings` 채널 룸). 새 세션 첫 글의
│  │                      agentSettings 는 realtime/socket.ts 의 message.send 가 대화를 만드는 같은 트랜잭션에서 저장한다(어기면 글·대화·행이 함께 없다).
│  │                      세션에 에이전트 초대(세션 에이전트 초대 스펙 docs/superpowers/specs/2026-11-13-session-agent-invite-design.md): invited-agents.ts(conversation_agents 행 — listInvited·
│  │                      invitedAgentIds(보관 제외)·insertInvite·deleteInvite·deleteInvitesForChannelAgent(채널 멤버로 넣을 때 — I12), 「이 세션에서 부를 수 있는 에이전트」 sessionAgentIds = 채널
│  │                      에이전트 멤버 ∪ 그 대화의 초대 — 라우터·실행 문맥·카드 대상·늦은 정본 관문·상태 줄이 쓴다, 멘션 풀기 참가자 sessionParticipants·userSessionParticipants) ·
│  │                      invited-agents.routes.ts(`GET`·`POST /conversations/:id/agents`·`DELETE …/:agentId` — 일반 채널의 세션만, 내보내면 orchestrator.abortConversationAgent, 시스템 메시지,
│  │                      wire `conversation.agents` 채널 룸, 초대로 새 Gateway 가 들어오면 채널 프롬프트 동기화 — channels/service.ts channelGatewayIds 가 초대한 에이전트의 Gateway 도 센다)
│  ├─ agents/             에이전트 등록·수정(admin 이상, 핸들은 members/handles.ts 의 assertHandleFree), GET /agents/discover(Gateway agents.list, admin 이상 — OpenClaw 만, provider=runner 는 400).
│  │                      러너 에이전트는 가져오지 않고 만든다: `POST /agents { provider: "runner", runnerProjectId, program, … }`(프로젝트의 러너가 붙어 있고 프로그램이 available —
│  │                      아니면 400 field program, 끊김 503 — 옛 클라이언트의 model·permissionMode·allowedTools 는 본문 스키마가 버린다), providerAgentId 는 서버가 `r-` + hex 10 으로 짓는다. PATCH 의
│  │                      sessionDefaults(새 세션 시작값 — 보낸 칸만)는 권한 모드만 붙은 러너 천장과 대조(끊겼으면 건너뛰고 런에서 러너가 거절), program·runnerProjectId 는 400(프로젝트는 runners 의 옮기기로만). 응답의 Agent.sessionDefaults 는 모두에게, Agent.runnerAgent(프로젝트·금지 도구)는 admin 이상에게만. 등록은 providerAgentId 를 shared `isRegistrableAgentId`(소문자)로 400 VALIDATION,
│  │                      OpenClaw 는 등록·찾기 모두 gatewayId 필수(워크스페이스의 Gateway 가 아니면 400, 찾기는 꺼진 Gateway 면 ADAPTER_UNAVAILABLE), 같은 Gateway 에 같은 id 면 409.
│  │                      `PUT /agents/:id/gateway`(owner) — 다른 Gateway 로 옮기기(대상에 같은 id 409, 러너 에이전트 400). 응답 Agent 에 OpenClaw 면 gateway({id,name} 또는 null),
│  │                      조회는 `providerAgentIdIs`(lower() 비교 — 승인 findAgentId·런 없는 정본 agentIdFor 가 같이 쓴다: 코어가 세션 키를 소문자로 접는다).
│  │                      보관(삭제)·되살리기(admin 이상): `DELETE /agents/:id`(archived_at 을 쓰고 열린 런을 사람 「중지」와 같은 orchestrator.abort 로 닫은 뒤 응답, 멱등)·
│  │                      `POST /agents/:id/restore`(되살린 쪽의 자동 응답이 같은 채널의 살아 있는 다른 자동 응답과 겹치면 되살린 쪽을 끄고 그 채널에 `channel.member.changed`).
│  │                      「활성」 판정은 isAgentActive(enabled && 보관 안 됨) 한 함수 — router/decide.ts·components assertDeliverable·런 관문(ops/budget.ts)이 쓴다. SQL 조건 agentNotArchived 는
│  │                      채널 멤버 조회·되살리기 겹침 검사(clearContestedAutoRespond)가 쓴다. 목록 `GET /agents` 는 보관한 것도 archivedAt 과 함께 준다(기록의 작성자·멘션 칩).
│  │                      discover 는 같은 자리의 보관한 에이전트에 archivedAgentId, 같은 자리 등록·보관한 에이전트를 채널에 넣기는 409 AGENT_ARCHIVED(「삭제된 에이전트입니다」).
│  │                      등록·수정·옮기기·보관·되살리기·러너 프로젝트 옮기기·에이전트가 묶인 Gateway 삭제 뒤 wire `agents.changed`(본문 없음)
│  ├─ messages/           seq 발급(seq.ts)·사람/에이전트/시스템 메시지 저장·bus 통지·히스토리 페이징. 저장과 같은 트랜잭션에서 첨부를 묶는다
│  │                      (사람 메시지는 같은 트랜잭션에서 쓴 사람·멘션된 사람을 채널에 참여시키고 커밋 뒤 `channel.member.changed` 한 번 — 에이전트 메시지는 아무도 참여시키지 않는다)
│  │                      자동화 글 createAutomationMessage — 작성자 automation·최상위·kind normal, 문구만 사람 메시지와 같은 참가자(userMessageParticipants)로 토큰화하고
│  │                      (멘션된 사람은 사람 메시지처럼 채널에 참여, 자동화 자신은 멤버가 되지 않는다) 웹훅 원문(extraMd)은 neutralizeMentionTokens 로 무력화해 빈 줄 하나 뒤에 붙인다 —
│  │                      mentions 는 저장 본문 전체의 parseMentions 라 원문이 멘션을 만들 길이 없다. 보관 검사(assertChannelWritable)는 저장 트랜잭션 안
│  │                      (사람: 틀린 id 가 하나라도 있으면 VALIDATION, clientMsgId 재전송은 잡기보다 먼저 확인 / 에이전트: 틀린 id 만 빼고 경고).
│  │                      withInteractions(db, msgs): components 가 있는 메시지에만 component_interactions 를 한 번에 읽어
│  │                      `interactions`(createdAt·id 오름차순, 최신 20건)를 싣는다 — 그런 메시지가 없으면 질의하지 않는다.
│  │                      클라이언트가 볼 Message 만 거친다: listMessages(REST `GET /conversations/:id/messages`·구독 ack 의 재동기화)와 wire 팬아웃(realtime/events.ts).
│  │                      내부 getMessage·bus 페이로드는 거치지 않는다(components v1 스펙 11장 Ruling 1).
│  │                      채널 세션: 메시지는 늘 대화 하나에 저장된다(storeMessage 는 requireConversation 의 { id, channelId } 를 받는다), 답글의 대화는 루트의 대화와 같아야 한다(VALIDATION).
│  │                      스레드(Phase 4 ①): 저장 때 threadRootId 는 같은 대화의 루트만(답글·다른 대화·없음이면 VALIDATION — 답글을 루트로 바꾸지 않는다), 시스템 메시지도 가진다.
│  │                      답글이 저장되면 루트를 요약과 함께 `message.updated`. hydrateForClient = withThreadSummaries(withReactions(withInteractions(…)))(요약·반응은 한 번에 — 메시지마다 질의하지 않는다).
│  │                      listMessages 의 `MessageScope` — 대화 경로는 그 대화의 루트만(`roots`), 스레드 경로 `GET /conversations/:id/threads/:rootId/messages` 는 루트+답글
│  │                      ({ root, messages, hasMore[, hasMoreAfter] } — root 는 늘, 다른 워크스페이스·없는 id·답글·다른 대화 루트면 404). 채널 경로 목록 REST 는 없다. 두 경로 모두 `beforeSeq`·`afterSeq`·`limit` 과
│  │                      `?around=<seq>`(그 seq 이하에서 절반 올림·초과에서 나머지, hasMoreAfter — beforeSeq·afterSeq 와 함께면 400). 대화 경로의 around 가 답글 seq 면 그 루트를 가운데로.
│  │                      threadRootsOf — lastSeq 재동기화 때 페이지 밖 옛 루트를 질의 한 번으로(구독 ack `threadRoots`)
│  ├─ search/             Phase 4 ①. service.ts(searchMessages — 3글자 이상은 `messages_fts MATCH` 에 사용자 입력을 따옴표 구절 하나로, bm25 다음 최신순, 페이지 20·커서.
│  │                      2글자(코드 포인트)는 `body_md LIKE … ESCAPE '\'` 최근 90일·최대 50개, 커서 없이 `limited: true`. NUL 이 든 검색어는 400.
│  │                      읽을 수 있는 채널만(`auth/channel-access.ts` — 사람이면 일반 채널 + 내 DM, 제어 도구면 주체의 범위. `readableChannels` 와 별칭 표 `mentionDirectory` 가 같은 `ChannelReader` 로 SQL 단계에서 거른다 — 결과를 뽑은 뒤 거르면 페이지·커서가 남의 DM 을 센다. `channels.visibility` 는 보지 않는다), kind normal 만.
│  │                      검색어 안 `@핸들`(shared PLAIN_MENTION_RE)은 아는 에이전트·사람(나갔으면 옛 핸들)·범위 채널 별칭이면 멘션 토큰으로 바꾼 대체 검색어로도 찾는다 —
│  │                      색인은 원문 그대로, 원래 검색어(글자로 남은 `@핸들`)와 대체 검색어를 OR(합쳐 최대 8, 원래 검색어 몫은 늘 남긴다). 스니펫은 readable.ts 의 읽는 글(멘션 → @핸들,
│  │                      모르면 「@알 수 없음」, 마크다운 표시 걷음, 글자마다 원문 범위)에서 앞뒤 64 글자 — 일치는 원문에서 찾고 강조는 그 범위를 낳은 글자에, 보이지 않는 자리(링크 주소 등)의
│  │                      일치는 건너뛰어 강조를 그릴 수 있는 첫 일치를, 강조가 길면 문맥을 줄여 400 안. 변환은 일치 주변 창만(readableWindow — 앞뒤 2048, 강조·링크 짝 찾기가 한 줄 안에서
│  │                      길이의 제곱이라). 본문에 없으면 첨부 이름, 그래도 없으면 본문 머리 128자, 본문의 STX·ETX 는 먼저 걷는다) ·
│  │                      routes.ts(`GET /api/v1/search` — requireSession 뒤 REST 상한 위에 검색 전용 사용자당 분당 LIMITS.searchPerMin(60), 넘으면 429 + 사건 ratelimit)
│  ├─ reads/              읽지 않음 — 읽음 위치는 사용자 × 대화(`conversation_reads`, 0028). store.ts(markRead — seq 를 그 대화의 last_seq 로 깎아 upsert, last_read_seq = max(옛 값, 새 값)을 한 문장
│  │                      (ON CONFLICT … RETURNING)으로, 대화가 없거나 다른 워크스페이스면 NOT_FOUND, 보관한 채널·닫힌 대화도 받는다(읽기는 막지 않는다) · unreadFor — 질의 하나가 보관하지 않은 채널의
│  │                      대화(닫힌 것 포함)마다 한 줄: 굵게 = R 뒤 남이 쓴 최상위 normal 메시지가 있는가, 배지 = R 뒤 나를 멘션한 남의 normal 메시지 수(스레드 답글 포함, 안쪽 LIMIT 99),
│  │                      행이 없으면 R = 0, 결과 순서는 정하지 않는다 — 웹은 conversationId 로 찾는다, 스냅숏에 보관하지 않은 채널 id 목록도. 쓰는 인덱스와 다시 재는 법은 그 함수 머리 주석) ·
│  │                      routes.ts(`GET /api/v1/me/unread` — requireSession, 사용자 id 는 세션에서만).
│  │                      wire 는 realtime/ 이 맡는다 — `conversation.read` 처리기와 작성자 읽음은 socket.ts, `channel.activity`·`conversation.read` 팬아웃은 events.ts
│  ├─ sidebar/            사이드바 개인 섹션(0038 user_sidebar_layouts — user_id 기본 키·FK ON DELETE CASCADE, layout_json, updated_at). store.ts(getSidebarLayout — 행이 없으면 빈 배치 ·
│  │                      saveSidebarLayout — 통째로 upsert, DB 에 없는 채널 id 만 걷는다: 보관·읽을 수 없게 된 채널 id 는 남겨 되살아나면 그 자리로) · routes.ts(`GET`·`PUT /api/v1/me/sidebar` —
│  │                      requireSession, 본인 것만, PUT 뒤 버스 `me.sidebar` → events.ts 가 그 사람의 user 룸으로)
│  ├─ session-layout/     세션 고정과 그룹(0056 user_session_layouts — (user_id, channel_id) 기본 키·둘 다 FK ON DELETE CASCADE, layout_json, updated_at). store.ts(getSessionLayout — 배치와 거기 든 세션, 행이
│  │                      없으면 빈 배치 · saveSessionLayout — 통째로 upsert. 둘 다 다른 채널의 세션·서브세션·목록에서 지운 세션 id 를 말없이 걷고, 닫힌 세션 id 는 남겨 다시 열면 그 자리로) ·
│  │                      routes.ts(`GET`·`PUT /api/v1/channels/:id/session-layout` — 그 채널을 읽을 수 있는 사람만(아니면 404), 본인 것만, 보관한 채널도. PUT 뒤 버스 `me.sessionLayout` → 그 사람의 user 룸으로)
│  ├─ reactions/          리액션. service.ts(setReaction — normal 메시지만(아니면 VALIDATION), 없는 메시지·다른 워크스페이스는 NOT_FOUND, 보관한 채널은 assertChannelWritable 로 409,
│  │                      켜기는 ON CONFLICT DO NOTHING·끄기는 그 한 행 DELETE, 바뀐 행이 있을 때만 버스 message.updated(하이드레이션 전 — 반응은 wire 팬아웃이 붙인다) ·
│  │                      withReactions — 메시지 id IN 질의 한 번, REACTION_EMOJIS 순서·userIds 는 단 순서(동률 rowid) · pendingReactionsFor — 그 에이전트가 쓴 그 세션 범위(대화 조건 conversation_id 에 더해 채널 세션은
│  │                      thread_root_id IS NULL — 루트 포함, 스레드는 루트 + 그 답글) 메시지에 since 뒤 달린 것 최근 20개를 at 오름차순으로 + COUNT 로 omitted·latestAt, since null 이면 빈 결과,
│  │                      by 는 users.handle(비활성 멤버도), excerpt 는 search/readable.ts 의 읽는 글을 UTF-16 60 안에서 글자 단위로 자른 것(EXCERPT_MAX 주석) ·
│  │                      advanceReactionCursor — reactions_seen_at = max(옛 값, to), null 이면 to).
│  │                      wire 처리기는 realtime/socket.ts, 런에 싣기·커서 올리기는 runs/orchestrator.ts
│  ├─ router/             decide.ts(순수: 멘션·릴레이 판정, maxRelayTurns·allowPairs·반복 해시 — 일일 상한은 ops 관문, isPairAllowed 는 다시 실행도 쓴다.
│  │                      스레드 답글(사람): 멘션된 에이전트마다 스레드 런, 멘션이 없으면 루트를 쓴 에이전트(활성·멤버) → 채널 자동 응답. 스레드 답글(에이전트)의 멘션은 같은 스레드 릴레이.
│  │                      자동화 글: 활성 멘션마다 mention 런만(사람 분기와 mentionRuns 공유) — 자동 응답·스레드 응답자·blocked 알림으로 넘어가지 않는다) +
│  │                      service.ts(관문 `RunGate.enqueue` 로 런, relay_limit·relay_denied 시스템 메시지와 continue_relay 버튼 — 스레드면 그 스레드에, RETRY_RUN_ITEM = "retry_run")
│  ├─ runs/               orchestrator.ts(세션 직렬화·타이머·신호 → 상태 전이·run_events·정본 상관·부팅 정리. run_error 시스템 메시지(TIMEOUT·ADAPTER_UNAVAILABLE·ADAPTER_PROTOCOL·
│  │                      DROPPED:*·ADAPTER_ERROR:*)에 트리거 메시지가 있으면 1회용 「다시 실행」 버튼(retry_run, 24시간) — bot-loop-protection 으로 떨어진 런은 빼고), machine.ts(순수 상태머신),
│  │                      세션 큐·열린 런 찾기·정본의 에이전트 찾기는 「연결 id + 세션 키」 단위(두 Gateway 의 같은 id 에이전트는 서로 기다리지 않는다), runs.connection_id 는 만들 때
│  │                      에이전트의 연결 → send 결과의 connectionId 로 덮는다. 어댑터 이벤트·정본이 다른 연결의 런 id 를 실으면 그 런에 반영하지 않는다(warn).
│  │                      스레드 런(Phase 4 ①): 세션 큐는 (연결, 세션 키) 단위라 채널과 병렬·같은 스레드는 직렬. 붙은 플러그인이 있고 그 hello 에 threads 가 없으면 곧바로 error PLUGIN_OUTDATED
│  │                      (붙은 플러그인이 없으면 채널 런처럼 기다린다), 저장된 providerAgentId 가 규칙 밖이면 INVALID_AGENT_ID(다시 실행 버튼 없음). 정본은 세션 키의 스레드·threadId·런의 스레드가
│  │                      같아야 저장하고(다르면 VALIDATION — 어댑터가 ack 에 INTERNAL 로 싣는다), 에이전트·스냅샷·run_error 메시지의 threadRootId 는 런에서 온다.
│  │                      대화 밖 전송: assertCanonicalConversation 이 런이 있든 없든 runId dedupe 바로 뒤, 저장 전에 정본의 conversationId 와 세션 키에서 푼 대화를 견준다 — 다르거나 키를 풀 수 없으면
│  │                      AdapterError FORBIDDEN CONVERSATION_ONLY_REASON(브리지 ack·러너 post ack 까지 그 코드). 런 없는 정본은 agent_sessions 에 lower(session_key) 가 같고 agent_id 가 그 에이전트인
│  │                      행(서버가 디스패치 때 만든 세션)이 있을 때만 받는다(isOwnSession). abortConversation(대화의 열린 런 — 세션 닫기).
│  │                      보관·닫힘: archivedTarget(run)(에이전트 보관·채널 보관·대화 닫힘)을 디스패치 가드와 런 있는 늦은 정본(저장만 — 릴레이·푸시 없음)이 함께 본다. 런 없는 정본도 그 세션이
│  │                      보관 채널·닫힌 대화면 저장만.
│  │                      리액션: buildInboundDeliver 와 renewSessionOnPromptChange 판정 **뒤에** 세션 행을 다시 읽어(getSessionRow) pendingReactionsFor → withReactionFacts(반응이 없으면 키를 만들지 않는다),
│  │                      send 가 받아들여진 경로(drop·ack 전 종료·종료 중이 아닐 때 — 러너 queued 포함)에서만 advanceReactionCursor(실은 것 가운데 가장 늦은 시각, 커서가 null 이었으면 지금)
│  │                      store.ts(runs·run_events — runs.thread_root_id ↔ Run.threadRootId), context.ts(인바운드 InboundDeliver 조립 — 자동화 작성자는 트리거·문맥 모두
│  │                      { type: "system", handle: "automation", displayName: "자동화 <이름>" }(지운 자동화면 "자동화" — 플러그인 senderId system:automation, 봇 루프 보호 없음). 트리거 첨부를 싣고, 이전 메시지 줄의 첨부는 `[이미지 N장]`·`[파일: 이름]` 자리표시로만.
│  │                      채널 런 recentMessages 는 그 대화의 thread_root_id IS NULL 만(상호작용 트리거 메시지 조회도 대화 단위), 헤더용 conversationTitle, 스레드 런은 recentMessages 가 비고 context.thread = 루트(THREAD_ROOT_TEXT_MAX 4000자)·그 스레드 normal 답글 최근 20(트리거 앞 — 상호작용이면 카드까지)),
│  │                      media-lines.ts(순수: Gateway 폴백 스냅샷의 단독 `MEDIA:` 줄 걷기 — 줄이 있으면 finalizing 을 줄당 30s, 최대 120s 늘린다), timers.ts, routes.ts(런 목록·상세·이벤트 REST)
│  ├─ sessions/           agent_sessions — 대화×에이전트(스레드면 ×루트) 세션 키 보장(키는 어댑터 sessionKeyFor → shared dodokSessionKey(providerAgentId, conversationId, rootId?)), 서버가 정하는 러너 세션 id(ensureProviderSessionId — 채널 규칙 리비전이 바뀌면 renewSessionOnPromptChange 가 비우고 오케스트레이터가 info 한 번).
│  │                      리액션 커서 reactions_seen_at 은 새 세션 행(ensureSession)·러너 세션 새로 열기(renewSessionOnPromptChange)가 지금으로 둔다. getSessionRow(id 로 한 행)
│  │                      세션 시작 리비전은 행마다(스레드 세션 행도 따로). providerAgentId 가 규칙 밖이면 키를 만들기 전에 VALIDATION(INVALID_AGENT_ID_REASON — run_error 카드와 같은 문장)
│  ├─ components/         interact.ts(순수: 검사 순서·값 스키마·인바운드 텍스트) + service.ts(저장·소비·continue/interaction/retry 런.
│  │                      상호작용마다 message.updated — reusable 카드도 결과 줄이 실시간으로 는다. 소비(consumed)는 1회용만.
│  │                      검사(트랜잭션 밖) → 관문 check(막히면 RUN_LIMIT, 소비 안 함) → 트랜잭션 안 재검사·저장·소비 → 관문 enqueue.
│  │                      retry_run: 원래 런이 error 이고 트리거 메시지가 있을 때만, 같은 트리거·rootMessageId·relayDepth 로 parentRunId 를 단 새 런 — relay 런이면 쌍(트리거를 쓴 에이전트 → 대상)을
│  │                      지금 allowPairs 로 다시 본다(턴 상한·반복은 안 본다))
│  ├─ push/               Phase 2 ④. vapid.ts(키: DODOK_VAPID_PUBLIC_KEY·DODOK_VAPID_PRIVATE_KEY 둘 다 있으면 그것, 아니면 `<DODOK_DATA_DIR>/vapid.json`(없으면 만들고 0600,
│  │                      망가졌으면 덮어쓰지 않고 던진다)) · presence.ts(소켓별 「보이는가·보는 채널·세션」, 메모리뿐 — isWatching 은 세션 단위: 같은 채널의 다른 세션을 보고 있으면 보낸다) ·
│  │                      triggers.ts(순수: message.created·approval.requested → 받을 사람·알림 내용 — 멘션(자기 멘션은 작성자가 사람일 때만 뺀다)·승인 요청(워크스페이스의 활성 owner·admin 전원 — `TriggerLookups.admins`, DM 이면 그 DM 의 주인만)·relay_limit·DM(에이전트의 최상위 보통 정본과 run_error → 주인, 제목 `@<핸들><이/가> 답했습니다`·본문 「DM」·tag `dm:<conversationId>` — 발송 직전 거름 `attachPushTriggers` 도 DM 을 겨눈 알림을 주인 말고 걷는다),
│  │                      제목 늘 `dodok`, 본문은 누가·어디·무엇만. url 은 세션 `/c/<채널>/s/<세션>`(승인은 `…/activity`), 받는 사람마다의 PushTarget.conversationId 는 거르기에만(페이로드에 없다). 멘션 tag `mention:<conversationId>`, 릴레이 한도 tag `relay:<conversationId>`. 스레드 멘션은 「@dev가 #채널 스레드에서 불렀습니다」·url `/c/<채널>/s/<세션>/t/<rootId>`·tag `mention:t:<rootId>`
│  │                      (`mention:<id>:<rootId>` 는 81자로 상한 80 을 넘는다), 스레드 안 relay_limit 은 tag 는 세션 그대로·문구와 링크만 스레드.
│  │                      자동화 글의 멘션은 보낸 이 「자동화 <이름>이/가」(그 워크스페이스의 자동화에서 찾는다 — `TriggerLookups.automationName`, 지웠으면 「자동화가」)) ·
│  │                      service.ts(구독 upsert(endpoint 유일 — 다른 사용자·세션 것이면 지금 사용자·세션으로 옮긴다)·해지·목록(등록한 세션이 만료 전인 것만), createTriggerLookups(DB 조회), attachPushTriggers(버스 배선 — 보관한 채널을 겨눈 알림은 여기 한곳에서 거른다(TriggerLookups.channelArchived),
│  │                      같은 승인 id 는 한 번만, 최근 1000개), createPushDispatcher(보고 있으면·방해 금지면 거름 → 거름을 지난 알림마다 onDeliver → 버스 `me.notify` → events.ts 가 그 사람의 user 룸으로(구독·기기가 없어도, 데스크톱 스펙 6.5) → 구독마다 병렬 발송, TTL 3600·approval 만 urgency high·topic=tag 의 sha256 앞 32자,
│  │                      404·410 삭제 / 400·403·413 error / 그 밖 warn, 로그에 keys·endpoint·본문 없음, drain), webPushSender(web-push, 요청 timeout 10s)) ·
│  │                      routes.ts(`GET /api/v1/push/vapid-public-key` · `POST`·`DELETE /api/v1/push/subscriptions` — 세션, user-agent 512자 ·
│  │                      네이티브: `GET /api/v1/push/capabilities` `{ webpush, ios, android }` · `POST /api/v1/push/devices`(PushDeviceInput — 그 플랫폼 통로가 꺼져 있으면 503 `PUSH_UNAVAILABLE`, 성공은 200 `{ id }`) · `DELETE /api/v1/push/devices`(자기 행만, 없으면 204) — 모두 로그인한 누구나·사용자 REST 상한)
│  │                      devices.ts(기기 저장 — upsertDevice: 한 트랜잭션에서 같은 세션의 다른 토큰 행을 지우고 token 으로 upsert(다른 사용자·세션 것이면 지금 쪽으로 옮긴다) · removeDevice · listDevices(세션이 만료 전인 것만) · deleteDeviceById) ·
│  │                      credentials.ts(loadApnsCredentials — 환경 변수가 `data/apns/` 파일보다 먼저, 못 쓰면 `{ off: <고정 사유> }`, ES256(P-256) 키만) · fcm-credentials.ts(loadFcmCredentials — 서비스 계정 JSON, RSA 키만) ·
│  │                      transports/(types.ts 의 PushTransport·TransportResult(ok·gone·rejected·credentials·retry)·WebTarget·DeviceTarget · webpush.ts(webPushSender 를 감싼다) ·
│  │                      apns.ts(Node `http2` — 호스트마다 연결 하나를 재사용, ES256 JWT 50분 캐시, 403 은 모두 credentials·토픽 문제는 400, GOAWAY·REFUSED_STREAM 으로 **처리되지 않은** 요청만 한 번 다시, 응답 없이 끝난 스트림은 retry) ·
│  │                      fcm.ts(내장 `fetch` — 서비스 계정 RS256 JWT → OAuth 토큰 55분 캐시·진행 중 교환 공유·실패는 캐시하지 않음·교환 제한 시간))
│  │                      디스패처는 대상(웹 구독 + 기기)마다 통로를 골라 결과만 본다: gone 은 행 삭제 · rejected 는 error · credentials 는 행 유지 + 운영 사건 `push_credentials_invalid`(key `push:<통로>`) · retry·던짐은 warn(재시도 없음). 디스패처 로그는 `transport`·`result` 만, 거절 사유(`statusCode`·고정 `reason`)는 각 통로가 warn 으로 남긴다. 토큰·endpoint·키·본문은 로그에 없다
│  ├─ gateways/           멀티 Gateway. OpenClaw Gateway 저장소·API — 전부 owner 세션(`requireOwner`, 아니면 403). 공유 토큰은 DB 평문, 응답·로그에 없다.
│  │                      service.ts(listGatewayRows(더한 차례) · createGateway·updateGateway(이름은 워크스페이스 안 유일 — CONFLICT details.field name,
│  │                      빈 토큰은 그대로, 바뀐 것이 없으면 쓰지 않음) · deleteGateway(한 트랜잭션 — 에이전트 gateway_id 비움, 행 삭제, 브리지 토큰은 FK cascade) ·
│  │                      gatewayConfig(어댑터에 넘기는 설정 — 공유 토큰이 나가는 유일한 자리) · bootGateways) ·
│  │                      routes.ts(`GET`·`POST /api/v1/gateways` · `PATCH`·`DELETE /api/v1/gateways/:id` — 저장 뒤 어댑터 upsertGateway·removeGateway ·
│  │                      `GET`·`POST /api/v1/gateways/:id/bridge-tokens`(발급 201, `Cache-Control: no-store` — 원문은 이 응답에만) ·
│  │                      `DELETE /api/v1/gateways/:id/bridge-tokens/:tokenId`(204, 폐기 뒤 revokeTokenSessions — 끊기 실패는 warn))
│  ├─ setup/              Phase 3 ②. 설정 마법사 — owner 세션(`requireOwner`, 아니면 403). 예외는 둘: `GET /llms.txt`(로그인 없음)와 설치 파일(owner 세션 또는 발급한 토큰).
│  │                      tokens.ts(bridge_tokens 저장소 — 토큰은 Gateway 하나에 묶인다: 원문 `dbt_` + randomBytes(32) base64url, DB 는 sha256 hex·prefix(원문 `dbt_` 뒤 6자)만 ·
│  │                      issueBridgeToken(그 Gateway 에, 라벨 trim 1~60) · verifyBridgeTokenDb(해시로 활성 행 → timingSafeEqual → { tokenId, gatewayId }, lastUsedAt 1분에 한 번) ·
│  │                      listBridgeTokens(그 Gateway 의 것, 폐기 포함, 새것부터) · revokeBridgeToken(그 Gateway 의 행만)) ·
│  │                      status.ts(순수: bridgePublicUrl(DODOK_BRIDGE_URL, 없으면 PUBLIC_URL 의 wss:/ws: + /bridge)·buildSetupStatus — Gateway 행(목록·차례·켜짐의 정본) +
│  │                      어댑터 Gateway 별 상세(id 로 짝 — 모르는 행은 down, 꺼졌으면 disabled) + 품은 파일 + 서버 버전,
│  │                      pluginMatches 는 Gateway 마다 접속 플러그인의 bundleSha256 과 품은 tgz **안의 번들** sha256 비교, 모르면 null) ·
│  │                      plugin-file.ts(pluginDirCandidates — DODOK_PLUGIN_DIR(이미지 /app/plugin), 소스 실행이면 저장소 packages/openclaw-plugin/dist ·
│  │                      readPluginFile — 가장 최근 tgz 의 sha256·크기·`package/dist/index.js` sha256, tar 는 의존성 없이 읽는다) ·
│  │                      routes.ts(`GET /api/v1/setup/status` · `GET /api/v1/setup/plugin.tgz`
│  │                      (`dodok-openclaw-plugin-<sha 앞 12자>.tgz`, 없으면 404 `PLUGIN_FILE_MISSING`, 부팅 뒤 파일이 바뀌었으면 409 `PLUGIN_FILE_CHANGED`) ·
│  │                      `GET /llms.txt`(`text/plain; charset=utf-8`·nosniff, IP 버킷 LIMITS.llmsTxtPerMin — Vite 프록시·SW denylist·web-static 의 BACKEND_PREFIXES 에도 이 경로) ·
│  │                      `GET /api/v1/setup/plugin-install.sh`(shared PLUGIN_INSTALL_SCRIPT_PATH — 로그인 없음, llms.txt 와 같은 머리·같은 IP 버킷, 품은 tgz 가 없으면 404 `PLUGIN_FILE_MISSING`)) ·
│  │                      plugin-install-script.ts(renderPluginInstallScript — Gateway 호스트가 `curl … | DODOK_BRIDGE_TOKEN='…' bash` 로 돌리는 설치 스크립트, 부팅 때 한 번 렌더.
│  │                      받기(`curl -K -`)·파일 sha·서비스 확인(`gateway status`)·`gateway stop`·설치·로드·번들 sha·`config patch --stdin`·`gateway start`, 내린 뒤 실패하면 다시 올린다. 본문 전체가 함수 하나 —
│  │                      `test/setup.plugin-install-script.test.ts` 가 가짜 openclaw·curl 위에서 bash 로 돌린다) ·
│  │                      llms.ts(`llms.txt` 의 본문 틀 한곳 — 노드 설치 두 절과 바깥 AI 의 `/mcp` 절. 루트 `/` 도 글을 먼저 원하는 요청에 이 본문을 준다 — renderLlmsTxt 의 인자는 공개 오리진·웹 오리진·bridgeUrl·플러그인 파일의 해시뿐(러너 절은 npm 설치라 해시가 없다)이라 토큰·Gateway·사람이 실릴 길이 없다.
│  │                      부팅 때 한 번 렌더. Gateway 절은 설치 스크립트를 받아 토큰 환경 변수로 돌린다. 명령·RunnerConfig 는 `test/setup.llms.test.ts` 가 코드와 대조한다 — 토큰은 명령 인자에 싣지 않는다, 머리 주석) ·
│  │                      installer-auth.ts(requireOwnerOrToken — 살아 있는 세션이면 owner 규칙 그대로(아니면 403), 세션이 없을 때만 Bearer 를 http/agent-token.ts 에 넘긴다.
│  │                      Bearer 가 없으면 세지 않는 401. plugin.tgz 는 브리지 토큰(꺼진 Gateway 면 세지 않는 401), runner.tgz 는 러너 토큰 — 다른 종류는 센 401)
│  ├─ runners/            러너(runner_tokens 행 하나 = 러너 하나) — 「연결」 탭의 러너 상세(토큰·설치 안내는 owner, 프로젝트는 admin 이상).
│  │                      tokens.ts(runner_tokens 저장소 — bridge_tokens 와 같은 규칙, 원문 `drn_`, `.env` 이어받기 없음 · verifyRunnerTokenDb 는 id·라벨 ·
│  │                      activeRunnerTokenCount(어댑터 상태 runners.tokens) · 다시 발급은 같은 행의 해시·접두사만) ·
│  │                      runner-file.ts(runnerDirCandidates — DODOK_RUNNER_DIR(이미지 /app/runner), 소스 실행이면 packages/claude-runner/dist ·
│  │                      readRunnerFile — tgz 안 `package/dist/main.js` sha256, 몸통은 plugin-file.ts readBundledTgz) ·
│  │                      routes.ts(owner — `GET`·`POST /api/v1/setup/runner-tokens`(201 no-store, runnerConfig{serverUrl — 브리지 공개 주소의 오리진을 http(s) 로, tokenFile}) ·
│  │                      `POST /api/v1/setup/runner-tokens/:id/reissue`(같은 응답 꼴 ReissueRunnerTokenResult, 그 토큰의 소켓을 폐기와 같은 길로 끊는다, 폐기한 토큰 409) ·
│  │                      `DELETE /api/v1/setup/runner-tokens/:id`(폐기 → 러너 어댑터 revokeTokenSessions — 프로젝트·에이전트는 남는다) · `GET /api/v1/setup/runner.tgz`(owner 세션 또는 러너 토큰 — setup/installer-auth.ts, 없으면 404 `RUNNER_FILE_MISSING`) ·
│  │                      `GET /api/v1/setup/runner-tokens/self`(러너 토큰 Bearer 만 — 세션 불가, 200 no-store `{ id, label }`(RunnerTokenSelf), lastUsedAt 을 건드리지 않는다(verifyRunnerTokenDb `touch: false`),
│  │                      Bearer 가 없으면 세지 않고 401, 틀린 토큰은 핸드셰이크·첨부와 같은 실패 카운터 — 데스크톱 앱의 러너 점검, 스펙 6.4.3)) ·
│  │                      projects.ts(runner_projects — createProject·listProjects·getProject·renameProject·archiveProject, label 기본은 relPath 마지막 성분(빈 relPath 면 루트 라벨)) ·
│  │                      projects.routes.ts(admin 이상, authorizeRunnerManage — `GET /api/v1/runners`(RunnerSummary — 끊김이면 runnerVersion·browse null, roots·programs [])·
│  │                      `GET /api/v1/runners/:id/fs`(LIMITS.runnerBrowsePerMin 사용자당 60 + 운영 로그 한 줄 — relPath 원문 없음, 요청 로그의 relPath 쿼리는 logger.ts redactUrl 이 가린다)·
│  │                      `GET`·`POST /api/v1/runners/:id/projects`(더하기 전에 러너 project.check — 실패 400 details.reason, 같은 자리 409)·`PATCH /api/v1/runner-projects/:id`·`POST …/archive`·`…/check`·
│  │                      `…/move { runnerId }`(대상 러너가 붙어 있고 check 가 ok·천장 밖 에이전트 없음(400 details.agentIds)일 때만, 프로젝트·에이전트 runner_token_id 를 한 트랜잭션에서, 그 에이전트들의
│  │                      agent_sessions.provider_session_id 를 비운다)) · live.ts(askRunner·liveRunner·assertWithinCeiling — 어댑터 AdapterError 코드를 그대로 API 코드로) ·
│  │                      definition.ts(runnerAgentDefinition — run.start.agent 를 에이전트 행·프로젝트 행과 그 대화의 세션 설정(모델·effort·권한 모드 — 권한 「기본」 null 은 어댑터가 min(default, 러너 상한)으로), 프로젝트 토큰이 에이전트 토큰과 다르면 null — 어댑터 옵션 agentDefinition).
│  │                      러너 어댑터(@dodok/runner-adapter)는 app.ts 가 만든다(deps.adapters 를 안 주면 늘 — 테스트는 runnerAdapter: true). 러너 첨부 HTTP
│  │                      (`/runner/attachments`)는 attachments/routes.ts 가 브리지와 같은 가드·같은 제한으로 연다(업로더는 bridge — 에이전트 쪽)
│  ├─ ops/                Phase 3 ③. 운영 사건·런 수 상한·레이트리밋·안정성 — API 는 전부 admin 이상(`requireRole(ctx, "admin")`, 아니면 403).
│  │                      store.ts(ops_events: 묶기 — 같은 kind·key·미확인·last_at 1시간 안이면 count+1, severity 는 높은 쪽 · 끊김 사건은 resolved_at 전까지 한 줄 ·
│  │                      resolveEvent(downMs = 닫은 때 − first_at + detail.thresholdMs) · ack(upTo 까지) · 목록(커서 `<last_at ms>:<id>`, 50) · sumCountsSince · 30일 sweep ·
│  │                      저장 전 모양 검사 OpsShapeError) ·
│  │                      service.ts(createOpsService — 다른 모듈의 유일한 입구 record·resolve·ack·list·countsSince·unacked·sweep·close. 실패는 logger.error 뒤 null(원래 동작을 막지 않는다),
│  │                      ops_events 는 이 서비스로만 쓴다(unacked 메모리 캐시). 기록마다 로그 `event: "ops.<kind>"` 와 owner·admin 소켓 `ops.event` — 같은 줄은 OPS_EMIT_COALESCE_MS(1s) 창으로 모은다) ·
│  │                      settings.ts(workspaces.ops_json 읽기·패치 — 모르는 키는 보존. timeZone 은 automations/schedule.ts assertTimeZone 이 Intl 정규형으로 바꿔 저장하고
│  │                      (고정 오프셋 `+09:00` 은 VALIDATION), 저장된 이름을 이 서버의 Intl 이 모르면 읽기·패치 응답 모두 기본값 + warn — withKnownTimeZone, 저장값은 남긴다) · ip.ts(ipPrefix — IPv4 /24·IPv6 /48) ·
│  │                      budget.ts(createRunGate — 런을 만드는 모든 경로가 지나는 관문 check·enqueue: 워크스페이스 상한 먼저, 그다음 채널 dailyRunLimit. enqueue 는 그 앞에 에이전트가 활성인지(isAgentActive)·채널이 보관이 아닌지(isChannelArchived) 본다 — 런 행 INSERT 까지 await 가 없어 보관 쓰기 뒤의 계획은 런을 만들지 못한다. 막히면 그 대화에 오늘 같은 scope 의
│  │                      run_limit 시스템 메시지가 없을 때만 하나 + 사건 run_limit. 스레드 런이면 그 알림을 스레드에 — 「오늘 이미 남겼나」(announcedToday)는 대화 단위. check(conversationId) 는 대화가 없으면 NOT_FOUND) ·
│  │                      limits.ts(LIMITS — 레이트리밋 숫자의 유일한 자리. `llms.txt` 의 IP 버킷 llmsTxtPerMin·웹훅 토큰마다의 webhookPerMin 도 —
│  │                      숫자를 더하면 `test/ops.ratelimit.test.ts` 「스펙 값 그대로다」(LIMITS 전체를 toEqual)도 고친다) · ratelimit.ts(TokenBucket·KeyedLimiter, 기본 시계 monotonicNow) ·
│  │                      http-limits.ts(createRestLimits — REST·업로드 상한, recordRateLimit — 사건 key 는 라우트 패턴) ·
│  │                      health.ts(watchConnections — 켜진 Gateway 마다 Gateway·브리지가 DISCONNECT_EVENT_MS(60s) 넘게 끊기면 gateway_down·plugin_down(key gateway:<id>)을 열고 붙거나 끄거나 지우면 닫는다 ·
│  │                      gatewayPin·observeGatewayVersion·watchGatewayVersion — 기억은 Gateway 마다 gateways.last_version, 핀과 다르면 gateway_version_untested(key gateway:<id>:<버전>, detail.version), 기억한 값과 다르면 gateway_version_changed(key gateway:<id>) — detail 에 Gateway 이름 ·
│  │                      diskLevel·createDiskMonitor — 부팅 때와 10분마다 statfs, error 면 첨부 업로드 507, check() 로 곧바로 다시 잰다 ·
│  │                      startRunState — run-state.json 종료 표지, 직전이 clean:false 면 unclean_shutdown · watchRunFailures — error 로 끝난 런마다 run_failed agent:<id>) ·
│  │                      summary.ts(runsSummary — 오늘·7일 채널별·에이전트별 런·실패·중지·차단, 토큰·금액은 붙은 어댑터 가운데 USAGE_TRUSTED_PROVIDERS 의 런만 — 없으면 키가 없고 화면은 「측정 불가」, ADR 0005) ·
│  │                      routes.ts(`GET /api/v1/ops/status` · `GET /api/v1/ops/runs?days=1|7` · `GET /api/v1/ops/events?cursor&severity` · `POST /api/v1/ops/events/ack` ·
│  │                      `PATCH /api/v1/ops/settings` {dailyRunLimit?, timeZone?}(하나 이상, 한 트랜잭션 — 정규형 시간대가 실제로 바뀌면 켜진 예약을 rescheduleAll, 응답 OpsSettings 전체) —
│  │                      응답은 전부 shared 스키마로 한 번 더 파싱. status 는 timeZone 도 싣는다)
│  ├─ automations/        자동화(예약·웹훅 → 채널 게시). 정본 설계 `docs/superpowers/specs/2026-10-05-automations-design.md`(구현과 달라진 것은 「구현과 맞춘 것」 장).
│  │                      schedule.ts(nextRunAt — after 보다 엄격히 뒤인 첫 회차, Intl.DateTimeFormat 하나로 벽시계를 읽고 하루씩(매시간은 한 시간씩) 넘긴다. 서머타임 봄에 없는 시각은
│  │                      그 뒤 첫 유효 순간(매시간은 건너뜀), 가을 겹침은 첫 번째 · assertTimeZone — Intl 정규형을 돌려주고 모르는 이름·고정 오프셋은 VALIDATION) ·
│  │                      store.ts(listAutomations·getAutomation·insert/updateAutomation(이름 겹침 CONFLICT details.field name)·deleteAutomation·dueSchedules(워크스페이스를 가리지 않는다)·
│  │                      claimRun(PA3 — `next_run_at = seen` 조건부 UPDATE, 바뀐 행이 1 일 때만 게시. next 가 null 이면 그 예약을 멈춘다)) ·
│  │                      tokens.ts(issueWebhookToken — `whk_` + randomBytes(32) base64url, DB 는 sha256 hex·prefix 6자 · findWebhookByToken — 해시로 찾고 timingSafeEqual, 꺼짐·종류는 보지 않는다) ·
│  │                      post.ts(postAutomationMessage — 예약·웹훅·「지금 실행」이 모두 지나는 게시: 자기 세션 automations.conversation_id 를 게시 트랜잭션 안에서 다시 읽어, 닫혔거나 다른 채널의 것이면
│  │                      「⚙ <이름>」(UTF-16 80 안) 세션을 새로 만들어 바꿔 달고 `conversation.created`, createAutomationMessage 뒤 라우터 routeMessage — 런 관문이 막아도 글은 남는다) ·
│  │                      scheduler.ts(tick — 기한 된 행마다 claimRun → 늦음이 MISSED_GRACE_MS(10분, 저장된 next_run_at 기준)를 넘으면 skipped·사건 automation_skipped{automationId, lateMs},
│  │                      아니면 게시 → ok, 게시·다음 시각 실패는 error·automation_failed{automationId, code?}(markFailed — 웹훅도 쓴다), 자동화 하나의 실패는 틱을 멈추지 않는다 ·
│  │                      rescheduleOne(만들기·켜기·예약 변경 — 지금 뒤 첫 회차, 끄거나 웹훅이면 null)·rescheduleAll(시간대 변경 — null 로 멈춘 켜진 예약도 다시 센다)) ·
│  │                      body.ts(webhookBlock — JSON 타입(`application/json`·`+json`)이면 2칸 다시 쓰기(깊이 64·값 10,000·다시 쓴 길이 256 Ki 자 안에서만, 넘으면 원문 —
│  │                      REINDENT_LIMITS), 아니면 원문 블록, 8,000 코드 포인트(WEBHOOK_BLOCK_MAX) + `…(잘림)`, 펜스는 가장 긴 백틱 줄 + 1, 빈·공백 본문은 undefined. `<@` 는 바꾸지 않는다) ·
│  │                      summary.ts(toAutomationSummary·automationWarnings — 읽을 때마다 지금 상태로: 보관 채널, 문구의 코드 밖 평문 `@핸들`(shared plainMentionHandles)을 게시와 같은
│  │                      참가자로 풀어 꺼진·보관 에이전트 agent_disabled, 채널 밖 agent_not_in_channel, 아무도 아니면 unknown_handle — 사람(비활성 포함)이면 경고 없음) ·
│  │                      routes.ts(registerAutomationRoutes — 전부 admin 이상: `GET /api/v1/automations`(배열)·`POST`(201 no-store, 웹훅이면 webhookUrl)·`PATCH /:id`(켜짐·예약이 실제로 바뀔 때만
│  │                      다시 센다, 웹훅에 schedule 400, 보관 채널로 옮기기 409)·`DELETE /:id`(204)·`POST /:id/token`(재발급 200 no-store, 예약 종류 400)·`POST /:id/run`(202 AutomationPosted —
│  │                      요청 하나에 게시 하나, next_run_at 그대로, 성공만 last_run_at·ok)) ·
│  │                      webhook.ts(registerWebhookRoute — `POST /hooks/:token`, 캡슐 플러그인 안에서만 파서 교체(`parseAs: "buffer"` + TextDecoder — 틀린 바이트 U+FFFD·BOM 뗌)·bodyLimit 64 KiB(PA5).
│  │                      검사는 모두 onRequest — 켜진 웹훅의 토큰이 아니면 막힌 주소 429 / 모르는 토큰은 실패로 세고 404 / 꺼짐·예약 404(같은 본문), 켜진 웹훅 토큰은 막힌 주소도 통과해
│  │                      토큰 해시 버킷(webhookPerMin) 429. 본문을 다 받으면 게시 직전에 다시 읽어 꺼짐·재발급·삭제면 404, 게시 중 지워지면 결과 쓰기를 건너뛴다. 202 { messageId }, 보관 409)
│  ├─ control/            제어 MCP. 정본 설계 `docs/superpowers/specs/2026-10-06-control-mcp-design.md`(구현과 달라진 것은 「구현과 맞춘 것」 장).
│  │                      service.ts(createControlService — call(principal, tool, args): 레이트(키 via·userId·agentId, controlPerMin·controlWritePerMin) → Zod → 정책 → 상태 확인 →
│  │                      (에이전트·쓰기) 확인 카드 → 정책·상태 다시 → 실행 → 사건 control_change(key `control:<도구>:<userId>`, 값 없음)·채널 시스템 메시지. 던지지 않고 ControlResult ·
│  │                      onRunEnded(그 런의 카드를 cancelled — 오케스트레이터 terminal 전이 전) · onApprovalSettled) · handlers.ts(도구별 정책 함수·check·run — REST 와 같은 액션 함수
│  │                      channels/actions.ts·agents/actions.ts·ops/status.ts) · principal.ts(principalForRunner(러너 토큰, runId)·principalForBridge(Gateway, sessionKey, runId) —
│  │                      열린 런 + 연결 + (세션 키) 가 맞을 때만, requested_by 가 주체) · confirm.ts(확인 카드 — approvals 에 dodok_control 행, 기다림·10분 타이머·출처 줄 detail) ·
│  │                      mcp.ts(registerMcpRoute — `POST /mcp` 요청마다 SDK Server + WebStandardStreamableHTTPServerTransport(상태 없음·JSON 응답), GET·DELETE 405,
│  │                      인증 requireAgentToken path "mcp" + `/mcp` 전용 BridgeAuthGuard, 비활성 membership 401). 앱이 만들고 `App.control` 로 내보낸다(통로 셋이 같은 call)
│  ├─ tokens/             제어 MCP 개인 토큰. service.ts(issuePersonalToken — `dpt_` + 43자, sha256·앞 6자만, 살아 있는 10개면 CONFLICT · listPersonalTokens(살아 있는 것만) ·
│  │                      revokePersonalToken(남의 것 NOT_FOUND, 두 번째는 처음 시각) · revokeAllPersonalTokens(멤버 비활성화 트랜잭션) · verifyPersonalToken(last_used_at 1분에 한 번)) ·
│  │                      routes.ts(`GET/POST /api/v1/me/tokens`·`DELETE /api/v1/me/tokens/:id` — 누구나 자기 것만)
│  ├─ members/            Phase 4 ② 팀. 초대·재설정 링크·가입·멤버 관리·「내 계정」·사람 목록 — 원문 토큰은 발급 응답 한 번뿐(`Cache-Control: no-store`), 로그·사건·목록·wire 에 없다.
│  │                      tokens.ts(원문 `dit_`(초대)·`drt_`(재설정) + randomBytes(32) base64url, DB 는 sha256 hex·prefix 만 · sameHash — 해시로 찾은 행을 상수 시간으로 한 번 더 대조) ·
│  │                      invites.ts(invites 저장소: issueInvite(7일)·issueResetLink(24시간 — 대상의 앞선 재설정 링크를 같은 트랜잭션에서 폐기)·canIssueResetLink(발급 규칙 — 발급·조회·수락이 같이 쓴다)·
│  │                      resetLinkUsable(조회·수락 때 발급자·대상의 지금 역할로 canIssueResetLink)·listPendingInvites(kind invite 만)·getPendingInvite·
│  │                      revokeInvite·findValidInvite(무효 까닭은 가르지 않는다)·claimInvite(`used_at IS NULL AND revoked_at IS NULL AND expires_at > now` 원자적 잡기)·unclaimInvite(`used_at` 만 되돌린다)) ·
│  │                      accept.ts(acceptInvite — 초대 확인 → 같은 이메일의 수락이 이 프로세스에서 진행 중이면 409(DB 연결별 표시, 첫 await 전) → Better Auth 쪽 이메일(그 이메일이 비활성 멤버의 것이면 먼저 409 MEMBER_DEACTIVATED details { userId } — 초대 미소비 · 우리 users 행이 없고 owner 이메일이 아닌 고아 Better Auth 사용자는 세션·계정과 함께 지우고 warn — 수락이 Better Auth 생성 뒤·우리 행 앞에서 죽은 자리)·비밀번호 해시(await) → await 없이 핸들·이메일 검사와 claim → Better Auth 내부 어댑터로 사용자·credential →
│  │                      users·memberships 한 트랜잭션 → 세션 발급 { userId, sessionToken }. 실패하면 Better Auth 사용자 삭제·claim 되돌림, 되돌리기도 실패하면 운영 사건 invite_accept_failed ·
│  │                      resetPassword — resetLinkUsable 을 못 지나면 404(링크 미소비), 비밀번호 교체 → 대상 세션 삭제 → 곧바로 disconnectUser → 새 세션 · normalizeEmail(소문자 — 이메일을 넣거나 찾는 경로는 모두 지난다)) ·
│  │                      account.ts(updateDisplayName · changePassword — 현재 비밀번호 확인(틀리면 400 VALIDATION field current), 이 세션을 뺀 세션 삭제 → 지운 세션만 disconnectSessions) ·
│  │                      handles.ts(assertHandleFree — 핸들 검사의 유일한 자리: 사람(users — 비활성 멤버 포함)·에이전트(agents) 어느 쪽과 겹쳐도 409 field handle.
│  │                      가입·에이전트 등록·수정이 부른다) ·
│  │                      service.ts(listMembers · changeRole(owner — admin → member 면 그 사람이 발급한 쓰이지 않은(`used_by IS NULL`) 링크 폐기) ·
│  │                      deactivateMember — 한 트랜잭션(권한 재검사·deactivated_at·푸시 구독 삭제·그 사람이 발급했거나 겨눈 쓰이지 않은 링크 폐기) → 같은 동기 구간에서 disconnectUser →
│  │                      Better Auth 세션 삭제(사용자·계정은 남긴다. 실패하면 운영 사건 member_deactivate_failed 뒤 500 — 이미 비활성이면 끊기·세션 삭제만 다시 해 이어진다) ·
│  │                      reactivateMember — 남은 세션 삭제 → 트랜잭션 재검사·deactivated_at = null(역할·채널 참여 그대로, 폐기된 링크는 폐기된 채). 둘 다 그 사람이 참여한 채널마다 channel.member.changed) ·
│  │                      people.ts(listPeople — 비활성 멤버 포함(deactivatedAt), membership 이 없으면 role 없음, 이메일은 싣지 않는다 · broadcastPeople — 버스 `people.changed` → 워크스페이스 방) ·
│  │                      routes.ts(registerMemberRoutes — `POST`·`GET /api/v1/invites`·`DELETE /api/v1/invites/:id`(admin 이상, admin 초대의 발급·폐기는 owner)·
│  │                      `POST /api/v1/members/:userId/reset-link`(admin 은 member 에게만, owner 는 owner 를 뺀 모두 — 발급 둘은 사용자당 LIMITS.inviteIssuePerMin) ·
│  │                      `POST /api/v1/invites/lookup`·`accept`·`reset`(로그인 없이, 토큰은 본문으로, 셋이 초대 경로 IP 버킷 LIMITS.invitePublicPerMin — 수락·재설정은 200 { sessionToken, user } + 쿠키) ·
│  │                      `PATCH /api/v1/me` · `POST /api/v1/me/password`(로그인 IP 버킷, owner 는 403)) ·
│  │                      manage.routes.ts(registerMemberManageRoutes — `GET /api/v1/people`(세션) · `GET /api/v1/members`(admin 이상) · `PATCH /api/v1/members/:userId`(owner) ·
│  │                      `POST /api/v1/members/:userId/deactivate`·`/reactivate`(admin 은 member 만, owner 는 owner 를 뺀 모두, 200 { member } — 비활성 대상의 역할 바꾸기·재설정 링크는 404)).
│  │                      가입·역할·표시 이름·비활성화·다시 활성화 뒤 broadcastPeople
│  └─ adapter/            GET /api/v1/adapter/status
├─ adapters/
│  ├─ connection.ts       connectionIdOf(에이전트 → 연결 id — OpenClaw 는 gateway_id, 러너는 runner_token_id) · agentConnectionId · agentOnConnection(어댑터 이벤트의 연결로
│  │                      에이전트를 찾는 SQL 조건). 서버는 런·세션·승인을 「연결 id + 세션 키」로 찾는다 — 두 Gateway 의 같은 id 에이전트는 세션 키가 같다
│  ├─ registry.ts         AdapterRegistry(제공자당 어댑터 하나 — all·forProvider·forAgent·onEvent)
│  └─ types.ts            AgentAdapter 계열 타입 재수출(계약은 packages/shared/src/adapter)
├─ util/
│  └─ josa.ts             받침에 따른 조사(시스템 메시지 병기형). 웹 `lib/josa.ts` 와 두 벌 — 한쪽만 고치면 어긋난다
└─ realtime/
   ├─ bus.ts              ServerBus — 모듈 → realtime 타입드 이벤트
   ├─ socket.ts           wire 인증(세션 토큰·프로토콜)·사용자당 동시 소켓 상한(LIMITS.socketsPerUser)·룸(channel:<id> — 그 채널의 모든 세션 이벤트, user:<id>, workspace:<id>, session:<Better Auth session id> — 토큰 원문은 소켓에 두지 않는다)·connection 에서 membership·세션(행과 만료 시각 — sessionAlive)을 다시 본다·
   │                      disconnectUser(비활성화·재설정 수락)·disconnectSessions(me/password — 지운 세션만, 로그아웃 — 이 세션. 빈 목록이면 아무것도 안 한다: `io.in([])` 는 모든 소켓이다)·
   │                      sweepExpiredSessions(만료된 세션 행을 지우고 그 세션 소켓을 끊는다 — app.ts 가 부팅 때 한 번, 그 뒤 SESSION_SWEEP_INTERVAL_MS(1분)마다. 소켓은 핸드셰이크·connection 에서만 세션을 보므로 REST 없이 wire 만 쓰는 탭은 이것이 끊는다)·
   │                      ⚠ 세션을 지우는 자리를 새로 만들면 세션 행을 먼저 지우고 그 세션 소켓을 끊는다 — 거꾸로 하면 끊긴 클라이언트가 아직 살아 있는 세션으로 곧바로 다시 붙는다(핸드셰이크 틈)·
   │                      소켓마다 토큰 버킷 넷(WIRE_BUCKET — heavy·replay·approval·chatter, 넘으면 ack RATE_LIMITED·ack 없는 이벤트는 버림·사건 ratelimit `wire:<이벤트>`)·
   │                      클라이언트 → 서버 핸들러(subscribe 는 lastSeq 가 없으면 `messages: []`(첫 페이지는 대화 REST), 있으면 lastSeq 이후 그 채널 모든 세션의 루트·답글 ≤200 + 옛 루트 요약 threadRoots,
   │                      둘 다 latestSeq · message.send 는 conversationId 또는 newConversation(resolveSendConversation)·threadRootId 를 넘긴다,
   │                      ack 에 그 채널의 **미해결** 승인 pendingApprovals · approval.resolve 는 승인 서비스로 넘긴다 ·
   │                      presence.update 는 PresenceUpdate 로 파싱해 push presence 에 — 실패는 버린다, 끊기면 지운다 ·
   │                      conversation.read(버킷 chatter — 넘으면 ack RATE_LIMITED)는 ConversationRead 로 파싱해 markRead → 버스 conversation.read → ack { lastReadSeq } ·
   │                      reaction.set(버킷 chatter — 넘으면 ack RATE_LIMITED)은 ReactionSet 으로 파싱해 setReaction → ack null(역할을 다시 읽지 않는다 — membership 은 핸드셰이크가 본다) ·
   │                      message.send 가 새 최상위 메시지를 저장하면 ack 뒤에 작성자 읽음을 그 seq 로 올린다 — 스레드 답글·같은 clientMsgId 재전송은 올리지 않고, 실패는 warn 만)
   ├─ cookie-auth.ts      wire 핸드셰이크의 dodok.session 쿠키 파싱(웹은 토큰을 다루지 않는다) — Origin 이 `isAllowedOrigin`(http/origins.ts)일 때만 쿠키를 읽는다
   ├─ events.ts           bus → 룸 팬아웃(`setup.status` 는 owner, `ops.event` 는 owner·admin 사용자 룸에만 — roleRooms 가 보낼 때마다 membership 을 다시 읽어 역할 변경을 따르고 비활성 membership 은 거른다, `people.changed`·`agents.changed` 는 워크스페이스 룸, 채널 사실(`channel.created`·`channel.updated`·`channel.activity`·`approval.requested`·`approval.resolved`)은 `channelAudience`(일반 채널은 워크스페이스 룸, DM 은 주인의 user 룸 — 페이로드에 채널 행이 없으면 채널을 읽어 고르고 없는 채널이면 보내지 않는다), `system.notice` 는 `userId` 가 있으면 그 사람의 user 룸), 소켓별 미전송 500 초과 시 run.event 버림 + run.state { resync }.
   │                      읽지 않음: message.created 가 kind normal 이고 작성자가 user·agent·automation 이면 본문 없는 `channel.activity` 를 `channelAudience` 로(DM 에이전트의 보통 메시지면 `mentionedUserIds` 가 `[dmOwnerId]`, silent — 늦게 온 정본 — 도 낸다,
   │                      버스 message.created 에 채널 룸 팬아웃과 **따로 등록한** 처리기다 — 하이드레이션 질의가 던져도 읽지 않음 신호는 나간다, 등록 순서가 호출 순서,
   │                      허용 목록이라 새 authorType 은 넣을 때까지 막힌다 — conversationId 를 싣는다), 버스 `conversation.read`(userId 를 더 싣는다)는 그 사용자의 user 룸으로 `{ conversationId, channelId, lastReadSeq }` 만.
   │                      conversation.created·conversation.updated 는 채널 룸으로.
   │                      message.created 는 withReactions(withInteractions(…)), message.updated 는 hydrateForClient(+ 루트 스레드 요약)로 하이드레이션한다 — 그 두 버스 이벤트의 유일한 소비자라
   │                      emit 자리가 늘어도 저절로 덮인다(components v1 스펙 11장 Ruling 1).
   │                      approval.requested·resolved 는 channel.created 와 함께 **워크스페이스 룸**으로 — 지금 구독 중이 아닌 채널의 승인도 닿아야 한다(설계 5.4·Ruling 7)
   └─ types.ts            WireServer·RunsFacade 타입
```

업로드는 `modules/attachments/`, 웹·네이티브(APNs·FCM) 푸시는 `modules/push/` 가 맡는다.

테스트(`apps/server/test/`): 모듈 단위(인메모리 SQLite), `fakes/`(가짜 Gateway·가짜 플러그인·시나리오 대본 — 대본의 `components` 는 실물 플러그인
`buildOutboundMessage` 를 지나 스키마를 어기면 거절된다), `integration/`(시나리오 1~8 `relay`·`prompt`·`recovery`, 시나리오 9a~9g `approvals`(9c′ 포함 8건),
시나리오 10a~10g `components`(셀렉트·모달 → 다음 런, 결과 줄 세 경로, reusable, 상한 20, 동시 두 번, 스키마 위반 거절), 시나리오 11a~11i `attachments`(올리기·권한·판별·에이전트 첨부·미디어만·폴백 `MEDIA:`·정리·문맥 자리표시),
시나리오 12a~12h `push`(멘션·보고 있으면 거름·승인·릴레이 한도·410 정리·자기 멘션·페이로드에 본문 없음·소켓 둘 + 종료 drain),
`push-native`·`push-native-android`(네이티브 푸시 — 로컬 가짜 APNs(`http2.createSecureServer`, 자체 서명)·가짜 FCM 으로 iOS·Android·웹 구독 셋에 멘션이 가고, 보고 있으면 셋 다 건너뜀, 410 이면 기기 삭제, 401 이면 사건 하나·기기 유지, 통로가 꺼지면 등록 `PUSH_UNAVAILABLE`. 파일을 둘로 나눈 것은 병렬 실행 충돌을 피하려는 것 — 가짜 APNs 인증서를 만드는 테스트 도우미는 `openssl` CLI(LibreSSL 도 된다)를 부르므로 없으면 크게 실패한다),
`ops-events`·`ops-limits`·`ops-ratelimit`·`ops-health`(운영 보강 — `ops.event` 는 owner·admin 소켓에만, 워크스페이스·채널 한도와 하루 한 번 메시지·다시 실행, REST·wire·브리지 실패 카운터·XFF,
끊김 사건 열고 닫기·버전·디스크 507·run_failed — 60초는 가짜 타이머 단위 테스트가 재고 통합은 줄인 임계 `disconnectEventMs`),
`setup`(설정 마법사 — 토큰 겹침 교체·폐기 뒤 핸드셰이크·첨부 HTTP 거절·접속 중 폐기의 즉시 끊김, `setup.status` 는 owner 소켓에만(admin 소켓은 못 받는다), 원문이 로그·목록·wire 에 없음,
Gateway 0개 부팅, 검증 함수가 던지면 거절, 거절 로그 주소(TRUST_PROXY)), `gateways`(Gateway API — 0개 부팅·추가·수정·삭제·Gateway 아래 브리지 토큰·부팅 때 넣기),
`late-canonical`(연결을 닫으며 끝낸 런의 늦은 정본 — 저장만, 릴레이·푸시 없음, 「다시 실행」 카드 소비, 재시작 뒤도),
`threads`(스레드 10건 — 스레드 키·문맥(채널 대화 없음)·정본·루트 요약·activeRuns 의 threadRootId, 멘션 없는 답글, 채널·스레드 병렬과 같은 스레드 직렬, 스레드 릴레이·relay_limit,
한도, PLUGIN_OUTDATED → 재설치 → 다시 실행, threadId 불일치 거절, 카드 버튼, 스레드 멘션 푸시),
`reactions`(리액션 — 두 소켓의 message.updated·같은 요청 다시면 이벤트 없음, 다음 멘션 런에 실리고 그다음엔 없음, ack 전 중지·플러그인 끊김 뒤 다시 실림, 스레드 루트·답글 범위와
세션마다 따로 오르는 커서, 25개 → 20개 + reactionsOmitted 5, 러너 RunnerRunStart, VALIDATION·RATE_LIMITED·보관 409), 실제 어댑터 + 가짜 둘),
`conversations`(채널 세션 11건 — 닫기 → 런 중지·늦은 정본 저장만·보내기 409, 한 채널 두 세션의 키·맥락·병렬·스레드 하위 키·헤더 제목, 릴레이는 세션 안에서만·답 메시지의 세션,
리액션 사실은 그 세션 몫, [Review Focus 4] 대화 밖 정본(런 있음·없음)·런 없는 정본은 그 에이전트의 세션 키로만, 완료 기준 1~4 — 세션마다 메시지·맥락, 닫힘·다시 열기·목록 거름·제목 검색,
정책 「세션 관리자만」·세션 관리자, 읽지 않음·검색·푸시 링크가 세션을 가리킨다), 세션 단위(`conversations.store`·`conversations.service`·`conversations.close-runs`·`roles.matrix` 의 세션 경로),
리액션 서비스·마이그레이션은 단위(`reactions.service`·`db` — 끄기는 한 행만·omitted 를 같은 조건으로·발췌의 서로게이트·비활성 멤버의 by·채우기 UPDATE),
`automations`(자동화 — 예약 틱 → 멘션 런·보낸 사람 system:automation, 웹훅 202 → 런, 원문 속 멘션은 런·푸시·참여 0, 한도에 막혀도 게시, 멘션 없는 문구 + 자동 응답 → 런 없음,
꺼짐은 상한보다 먼저 404), 자동화 단위(`automations.schedule`(서머타임 두 경계·월말·윤년·프로세스 TZ 를 음수 오프셋으로 고정)·`automations.store`·`automations.scheduler`(PA3 겹침 —
앞 틱의 route 를 멈춘 사이 뒤 틱·10분 경계·보관 채널·실제 라우터와 런 관문)·`automations.routes`·`automations.webhook`(404 통일·실패 카운터·게시 직전 다시 확인·로그에 토큰 원문 0)·
`automations.body`(펜스·자르기·다시 쓰기 상한)·`logger`(redactUrl·err 의 Buffer)·`roles.matrix` 의 자동화 여섯 경로),
검색은 단위(`search.service`·`search.routes`·`db.fts` — 트리거 셋·rowid 재사용·백필 가드·주입·2글자·NUL·레이트리밋),
팀은 단위(`roles.matrix` — 팀 스펙 「역할과 권한」 표의 경로 × 역할 허용·거부 전부·필드별·`approval.resolve`·승인 푸시 수신자·membership 없는 세션 · `members.invites`·`members.accept`·`members.manage`·`people`·`auth.login`·`auth` —
두 번 제출·핸들 충돌 양쪽·재가입·링크 폐기·세션 소켓 끊기와 지우기 → 끊기 순서·핸드셰이크 틈·버킷 분리·Better Auth 폐기 경로 404),
`helpers/`(`bootLiveApp`·wire 클라이언트·시나리오 단계·`png.ts`(테스트 PNG 생성기 `makePng`·`PDF_BYTES`) — `bootTestApp` 은 앱마다 임시 `DODOK_ATTACHMENTS_DIR` 을 만들고 닫으면 지운다.
`bootLiveApp` 의 `extraGateways`(이름·`agents`)는 가짜 Gateway·플러그인 짝을 더 붙인다 — `live.gateways` 가 더한 차례의 짝 목록이고(첫 줄이 `live.gateway`·`live.plugin`), 가짜 Gateway `agents.list` 는 `agents` 옵션(기본 `dev`·`fin`)이다. 멀티 Gateway 통합은 `test/multi-gateway.integration.test.ts`.
`bootTestApp`·`bootLiveApp` 은 `deps.pushSend` 가 없으면 가짜 발송기 `noExternalPush` 를 넣고(APNs·FCM 은 테스트 `DODOK_DATA_DIR` 에 자격 증명이 없으니 꺼져 실제 Apple·Google 로는 나가지 않는다), `env.ts` 의 `testEnv` 는 프로세스마다 만든 VAPID 키를 환경변수로 준다 — 테스트가 밖으로 푸시를 보내거나 `data/vapid.json` 을 만들지 않는다).
가짜 플러그인은 브리지 HTTP 로 첨부를 받고 올리며(`uploadAttachment`·`downloadAttachment`), 대본 `ScenarioScript` 에 `attachments`·`attachmentIds`·`withholdCanonical` 이 있다.
가짜 플러그인 hello(`FAKE_PLUGIN_HELLO`)는 `threads` 를 싣고, `hello` 옵션·`reconnect({ hello })` 로 옛 플러그인·재설치를 흉내 낸다. 대본은 정본에 `delivery.threadId` 를 싣는다.
손으로 두드리는 실연 도구는 루트 `scripts/wire-cli.ts`(`pnpm wire-cli`, `docs/guides/live-smoke.md`). 이미 공개한 러너·플러그인·데스크톱 앱과의 약속은 `scripts/compat-loop.mts`(`pnpm compat-loop`, 같은 문서)가 본다. 옛 판이 남긴 데이터 폴더의 표본은 `apps/server/test/fixtures/<판>/` 이고 `apps/server/scripts/make-fixture.ts` 가 만든다(`test/fixture-0.1.0.test.ts` 가 사본으로 띄운다).

개발 모드 `apps/server/scripts/dev-fake.ts`(`pnpm -F @dodok/server dev:fake`, 웹 MVP 스펙 9.2): 위 `test/fakes/` 를 그대로 가져다 가짜 Gateway·가짜 플러그인·대본과 함께 서버를 띄운다 —
실제 `OpenClawAdapter` 가 가짜 Gateway 에 붙으므로 모델 런·실제 Gateway 없이 웹 전체를 돌릴 수 있다.
가짜 Gateway 는 둘이다(`DEV_FAKE_GATEWAYS`) — 「사무실」(고정 id `DEV_FAKE_OFFICE_GATEWAY_ID`, 에이전트 `dev`·`fin`, 고정 브리지 토큰 `dev-fake-bridge-token-office`)·
「집」(`DEV_FAKE_HOME_GATEWAY_ID`, `main`·`dev`, `dev-fake-bridge-token-home`). `dev` 가 두 Gateway 에 일부러 겹친다. 시작 때 둘을 DB 에 넣고(`--keep` 이면 주소·토큰만 이번 가짜로 — 지운 고정 Gateway 는 다시 만들되 그 이름을 사람이 다른 Gateway 에 썼으면 「<이름> (dev:fake)」)
Gateway 마다 토큰 행·가짜 플러그인·대본을 하나씩 둔다. 시작은 가짜 플러그인이 붙은 고정 짝만 기다린다 — 사람이 더한 Gateway 는 닿지 않아도 되고, 사람이 끈 고정 Gateway·폐기한 고정 토큰이면 그 짝의 플러그인은 warn 만 남기고 붙지 않는다. 그 밖의 원인(사람 손이 닿지 않은 새 DB 등)으로 고정 짝이 못 붙으면 시작이 실패한다. OpenClaw 에이전트도 시작 때 등록한다 — 핸들 `dev`·`fin`(사무실)·`main`·`dev-home`(집), 그 핸들이나 그 Gateway 의 같은 id 가 이미 있으면 그대로 둔다.
대본의 이름표는 핸들이라(`**dev-home**: …`) 답만 보고 어느 Gateway 가 답했는지 안다. 그 Gateway 에 없는 id(다른 Gateway 에서 옮겨 온 에이전트)도 같은 기본 대본으로 답한다 — 「Gateway 삭제 → 옮기기 → 다시 실행 → 답」을 끝까지 본다. DB 에 넣지 않은 셋째 가짜 Gateway 도 하나 연다 — 시작 로그 `spareGateway` 의 주소·토큰(가짜는 토큰을 검사하지 않는다)을 설정 → 연결 「Gateway 추가」에 넣어 붙여 본다(플러그인 없이 Gateway 줄만 붙는다). `.env` 를 읽지 않고 개발 전용 고정값을 쓴다(로그인 토큰 `dev-fake-local-token` — 시크릿이 아니라 로그에 찍는다),
DB 는 `data/dev-fake.sqlite`(시작마다 새로, `--keep` 이면 유지), 기본 포트 3000(Vite 프록시 대상). 운영 코드(`src/`)는 건드리지 않는다.
보관하지 않은 채널이 하나도 없으면(새 DB, 또는 `--keep` DB 의 채널이 모두 보관됨) 씨앗 채널 「세션」(`DEV_FAKE_CHANNEL_NAME`, 에이전트 `dev`·`coder`)을 만들고 그 채널에만 「이전 대화」(`DEV_FAKE_LEGACY_TITLE`, id = 채널 id — 0025 가 만드는 꼴)와 「dev:fake 새 세션」(`DEV_FAKE_SESSION_TITLE`)을 owner 글 하나씩과 함께 넣는다(`ensureDevFakeSessions`). 살아 있는 채널이 하나라도 있으면 아무것도 더하지 않는다 — `--keep` 으로 이어받은 채널(씨앗·UI 로 만든 것·보관한 것)은 그대로다(실제 서버처럼 세션 기능 뒤 만든 채널에는 「이전 대화」가 없다). 새 DB(`--keep` 없이)에서는 사무실 `dev` 를 처음 등록할 때 `dmAccess: everyone` 으로 두고(나머지는 기본 `admins` — mia 는 dev 와만 DM 을 연다), mia ↔ dev DM 에 세션 하나(mia 글 + 대본 답)를 만든다(`ensureDevFakeDm` — `--keep`·사무실 플러그인이 못 붙음·dev 보관·꺼짐이면 경고만 남기고 건너뛴다, 씨앗 채널 조건은 DM 을 세지 않고 씨앗 채널은 보관한 에이전트를 빼고 만든다). 인바운드 로그 줄 `dev:fake inbound reactions` 은 DM 런이면 `dm`(헤더 DM 줄)과 `session`·`participants` 를 싣는다. 가짜 Gateway·플러그인·러너 대본은 서버가 실은 `delivery.sessionKey`·`conversationId` 를 그대로 쓴다.
부팅 때 고정 member 계정(이메일 `member@dodok.local`, 비밀번호 `dev-fake-member-password`, 핸들 `mia`, 표시 이름 「미아」)도 owner 와 같은 자리에서 보장한다 —
사람을 만드는 서버 경로(`members/accept.ts` 의 `acceptInvite`)를 그대로 써 초대를 내부에서 하나 내 곧바로 수락한다, `--keep` 이면 이미 있을 때 그대로, 운영 `createApp` 에는 없다.
받은 글의 키워드로 대본을 고른다 — 드롭·실패·느리게·오래(답 길이와 무관하게 약 15초 스트리밍 — 채널과 스레드에 연달아 부르면 두 버블이 함께 흐른다)·도구·승인(승인 둘·승인 항상), components 는 「폼」(모달 필드 5종)·「폼 둘」(checkbox·radio + 필수 text — 둘이 합쳐 필드 7종)·
「고르기」(단일 셀렉트 + 옵션 12개 다중 셀렉트 — 스크롤 상자가 실제로 넘친다)·「카드」(블록 5종, media·file·링크 버튼에 `artifact://` 하나씩)·「재사용」(reusable 버튼 + 모달)·
「짧게」(TTL 20초, 다른 키워드와 오면 그 카드의 TTL 만 줄인다), 첨부(Phase 2 ③)는 「이미지 보여줘」(chart.png 480×320)·「보고서 줘」(report.pdf)·「카드에 이미지」(media·file·링크 버튼이 `artifact://<이름>` 으로 첨부를 가리키고 하나는 없는 이름)·「미디어만」(글 없는 응답).
푸시(Phase 2 ④)는 「나 불러」(답 `@<부른 사람> 확인해 주세요` — 멘션 푸시, 「느리게」와 함께면 채널을 옮길 시간이 난다). 사람이 첨부를 붙여 부르면 답 앞에 `받은 첨부 N개, 첫 이미지 W×H` 줄을 붙인다. 대본이 내는 글·라벨·파일 이름에 키워드가 없음을 `DEV_FAKE_KEYWORDS` 전수 테스트가 본다.
스레드(Phase 4 ①)는 따로 키워드가 없다 — 스레드에서 멘션하면 대본이 그 스레드로 답하고(정본에 `threadId`, 델타 포함), 스레드 안 답의 「@핸들 이어서 부탁해요」는 같은 스레드에서 릴레이한다. 가짜 플러그인 hello 는 `threads` 를 싣는다.
리액션도 키워드가 없다 — 가짜 Gateway·가짜 러너가 받은 인바운드마다 `dev:fake inbound reactions` 한 줄(`connection`·`agentId`·`runId`·`threadId`·`sender`(보낸 사람 `<type>:<handle>` — 자동화 글이면 `system:automation`)·`senderName`·`reactions`(「@핸들 이모지 메시지 id "발췌"」)·`reactionsOmitted`, 반응이 없어도 빈 배열)을 남긴다 — 「에이전트 답에 단 반응이 다음 런에 실리고 그다음 런에는 없다」를 이 줄로 본다.
웹을 다른 포트로 띄우면 `PORT=3100 PUBLIC_URL=http://localhost:5180 pnpm -F @dodok/server dev:fake` + `DODOK_API_ORIGIN=http://127.0.0.1:3100 pnpm -F @dodok/web dev --port 5180`(`PUBLIC_URL` 기본은 `http://localhost:5173`).
가짜 플러그인은 `.env` 가 아니라 그 Gateway 의 고정 브리지 토큰(라벨 `dev-fake`)으로 붙는다 — 설정 → 연결의 각 Gateway 상세 토큰 목록에 그 줄이 있다.
Gateway 를 고르는 훅(`plugin-token`·`plugin-capabilities`·`gateway`)은 본문에 `gatewayId`(사무실·집의 고정 id)가 있어야 한다 — 없거나 그 둘이 아니면 400 `VALIDATION`(문구에 고를 수 있는 id 가 실린다).
**개발 전용 훅 `POST /__devfake/plugin-token { "gatewayId": "<id>", "token": "<원문>" }`**(`DEV_FAKE_PLUGIN_TOKEN_PATH`): 그 Gateway 의 가짜 플러그인을 끊고 그 토큰으로 다시 붙인다 — 설정 → 연결의 토큰 교체(발급 → 「지금 접속 중」 이동 → 옛 토큰 폐기 → 옛 토큰 재접속 거절)를 브라우저로 잴 때. 다른 Gateway 의 플러그인은 그대로다. 다른 Gateway 에 묶인 토큰이면 400 `VALIDATION`(받으면 이 플러그인이 그 Gateway 자리를 차지해 그 Gateway 의 런에 이 짝의 대본이 답한다). DB 에 없는 토큰은 받아 `{ ok: false, reason: "UNAUTHORIZED" }` 를 돌려준다.
응답은 200 `{ ok: true }` 또는 `{ ok: false, reason }`(예 `UNAUTHORIZED` — 모르는 토큰을 주면 가짜 플러그인이 끊긴 채 남아 임계 뒤 `plugin_down` 이 열린다).
**개발 전용 훅 `POST /__devfake/plugin-capabilities { "gatewayId": "<id>", "threads": boolean }`**(`DEV_FAKE_PLUGIN_CAPABILITIES_PATH`): 옛 플러그인 흉내 — false 면 그 Gateway 의 가짜 플러그인을 끊고 hello capabilities 에서 `threads` 를 뺀 채 다시 붙는다(스레드 멘션은 곧바로 `PLUGIN_OUTDATED` run_error 카드, 채널 멘션은 그대로), true 면 되돌린다(재설치 — 그 카드의 「다시 실행」이 스레드에서 답한다). 토큰은 그대로. 응답은 200 `{ ok: true, capabilities }` 또는 `{ ok: false, reason }`. 값은 메모리에만 있어 다시 띄우면 `threads` 가 있다.
**운영 훅**(Phase 3 ③) — 운영 화면의 배지·끊김·디스크를 브라우저로 잴 때:
- `POST /__devfake/ops/event { kind, key, severity, detail? }`(`DEV_FAKE_OPS_EVENT_PATH`) — `app.ops.record` 만 부른다(ops_events 를 직접 쓰지 않아 unacked 캐시·`ops.event`·로그가 함께 돈다). 200 `{ ok: true, event }`.
- `POST /__devfake/gateway { gatewayId, state: "down" | "connected" }`(`DEV_FAKE_GATEWAY_PATH`) — down 이면 그 가짜 Gateway 가 연결을 끊고 그 뒤 `connect` 를 `UNAVAILABLE` 로 거절한다(끊기만 하면 `@openclaw/gateway-client` 가 자기 백오프로 속에서 재시도해 어댑터가 모른다). dev:fake 만 어댑터 재접속 백오프 상한을 1초로 준다(`AppDeps.gatewayBackoff`). 플러그인(브리지)과 다른 Gateway 는 그대로. 200 `{ ok: true, status }`(`status` 는 그 Gateway 한 줄), 10초 안에 안 바뀌면 `{ ok: false, reason: "timeout", status }`.
- `POST /__devfake/disk { freeBytes, totalBytes } | { reset: true }`(`DEV_FAKE_DISK_PATH`) — 디스크 감시의 statfs 를 그 값으로 바꾸고 곧바로 다시 잰다(error 면 응답 전에 `disk_low`·첨부 507 이 반영된다). reset 이면 실제 statfs. 값은 메모리에만 있어 다시 띄우면 실제로 돌아간다.
- `POST /__devfake/runner { connected: boolean, token?: string, runner?: "main" | "limited", maxPermissionMode?, roots? }`(`DEV_FAKE_RUNNER_PATH`) — false 면 그 가짜 러너(`runner` 기본 `main`)를 끊고 어댑터의 붙은 러너 수가 줄 때까지(5초) 기다린다, true 면 다시 붙는다(`token` 을 주면 그 러너 토큰으로 — 설정 → 연결에서 발급·다시 발급한 토큰). `roots`(그 러너의 고정 루트 id 가운데 알릴 것 — 밖이면 400)·`maxPermissionMode`(Claude Code 상한)는 `connected: true` 와만(아니면 400) — 그 hello 로 다시 붙고 다음 바꿈까지 남는다(머신 주인이 설정을 바꾼 흉내 — 루트를 빼면 그 프로젝트가 「루트 없음」). 가짜 러너는 스스로 다시 붙지 않는다(토큰 폐기 뒤 포함). 200 `{ ok: true, status }` 또는 `{ ok: false, reason }`.
  가짜 러너는 둘(`DEV_FAKE_RUNNERS`, 고정 토큰 행 id 로 찾는다 — 「다시 발급」으로 해시가 바뀐 행은 시작 때 고정 토큰으로 되돌리고 warn, 폐기한 행은 되살리지 않는다): 「dev-fake」(`dev-fake-runner-token`, 루트 `src` 「내 저장소들」·`work` 「회사」, 둘러보기 켬, Claude Code 설치본 2.1.322(`cli: "installed"`)·상한 `acceptEdits`·`available: false` 인 Codex 「설치되지 않음」, 고정 나무 `devFakeRunnerTree()` — git 저장소·하위 600개 `src/many`·특수 문자 이름·숨김·루트 밖 링크·파일)와 「dev-fake 제한」(`dev-fake-runner-token-limited`, 루트 `sandbox`·`src`, 둘러보기 끔, Claude Code 내장(`cli: "bundled"`)·상한 `plan`·허용 도구 상한 `Read`·`Grep`·`Glob`, 처음 만들 때 프로젝트 `sandbox/demo`). 둘 다 실제 러너처럼 런마다 천장을 본다(`test/fakes/fake-runner.ts` 의 `tree` 옵션). 에이전트 `coder`(provider runner·program claude)는 새 DB 에서 「dev-fake」의 프로젝트 `src/dodok` 로 만든다. 대본 키워드 「천장」은 `RUNNER_CEILING(permissionMode)` 카드.

여섯 훅 공통: owner 세션(쿠키 또는 Bearer) — 판정은 같은 헤더로 앱의 `GET /api/v1/setup/status` 를 inject 해 그 401·403 을 그대로 돌려준다, 본문은 판정 뒤에 읽는다, `content-type` 이 `application/json` 이 아니면 415(단순 요청으로 못 부르게), 경로는 쿼리 앞까지 정확히 일치(아니면 원래 리스너 → 앱 404), 본문 16 KB 상한, 모양이 틀리면 400 `VALIDATION`.
서버 오리진으로 직접 부른다 — 웹 페이지 안 `fetch` 는 CORS 와 415 에 걸린다. Playwright 면 `context.cookies()` 의 `dodok.session` 을 `request.post(…, { headers: { cookie }, data })` 로 싣는다.
⚠ 쿠키는 **웹 오리진**(PUBLIC_URL, 예 `http://localhost:5180`) 기준으로 읽는다 — Vite 가 `/api` 를 프록시해 브라우저는 API 오리진(`127.0.0.1:3100`)에 직접 요청하지 않으므로 세션 쿠키는 웹 오리진에 저장된다.
API 오리진으로 `context.cookies(…)` 를 거르면 공유 프로필에 이전 dev:fake 실행에서 남은 낡은 `dodok.session`(같은 127.0.0.1:포트 조합을 다시 쓴 적이 있으면)을 집어 훅 호출이 조용히 401 `UNAUTHORIZED` 로 실패한다.
```bash
O=http://127.0.0.1:3100; J=<스크래치>/jar     # dev:fake 를 PORT=3100 으로 띄웠을 때
curl -s -c $J -o /dev/null -X POST $O/api/v1/auth/local -H 'content-type: application/json' -d '{"token":"dev-fake-local-token"}'
curl -s -b $J -X POST $O/__devfake/ops/event -H 'content-type: application/json' -d '{"kind":"ratelimit","key":"wire:message.send","severity":"warn"}'
curl -s -b $J -X POST $O/__devfake/gateway   -H 'content-type: application/json' -d '{"gatewayId":"00000000-0000-4000-8000-00000000def2","state":"down"}'
curl -s -b $J -X POST $O/__devfake/disk      -H 'content-type: application/json' -d '{"freeBytes":104857600,"totalBytes":10737418240}'
curl -s -b $J -X POST $O/__devfake/plugin-capabilities -H 'content-type: application/json' -d '{"gatewayId":"00000000-0000-4000-8000-00000000def1","threads":false}'
curl -s -b $J -X POST $O/__devfake/runner -H 'content-type: application/json' -d '{"connected":false}'
curl -s -b $J -X POST $O/__devfake/runner -H 'content-type: application/json' -d '{"connected":true,"runner":"limited","maxPermissionMode":"dontAsk"}'
```
`createApp` 은 ready 뒤라 경로를 더할 수 없어 HTTP 서버의 request 리스너를 감싼다(이 경로들만 받고 나머지는 engine.io → Fastify). 운영 `createApp`·번들에는 이 경로가 없다(404).
**`DODOK_DEVFAKE_DISCONNECT_MS`**(dev:fake 전용, 양의 정수 ms — 없거나 비면 운영과 같은 60000, 그 밖이면 시작하지 않는다) — 끊김 사건 임계(`AppDeps.disconnectEventMs`). 사건 `detail.thresholdMs` 에 실린다.
종료 표지는 `<dataDir>/dev-fake-run/run-state.json` — `pnpm -F @dodok/server dev` 의 표지와 섞이지 않는다. 처음 띄우면 운영 화면 「직전 종료」가 알 수 없음, Ctrl-C·SIGTERM 뒤면 깨끗, `kill -9` 뒤면 비정상 + `unclean_shutdown`.
run_error 「다시 실행」 카드는 대본 「실패」 키워드(코드 `unknown` — 알리지 않는 코드)나 Gateway down(런이 기다렸다 돈다)으로는 생기지 않는다 — `plugin-token {"gatewayId":"<id>","token":"nope"}` 로 그 Gateway 의 가짜 플러그인을 끊고 그 Gateway 의 에이전트를 멘션하면 120초(`queuedMs`) 뒤 `ADAPTER_UNAVAILABLE` 로 생긴다. 스레드 안이면 `plugin-capabilities {"gatewayId":"<id>","threads":false}` 뒤 스레드 멘션으로 곧바로(`PLUGIN_OUTDATED`) 생긴다. 되붙이기는 `{"gatewayId":"<id>","token":"dev-fake-bridge-token-office"}`(집이면 `…-home`, 그 행을 폐기하지 않았다면). 같은 채널·에이전트에 여럿 걸면 세션 큐 때문에 120초씩 이어지니 채널을 나눈다.
⚠ `dev:fake` 는 **실제 `web-push` 발송기**를 쓴다 — 브라우저에서 푸시를 켜고 트리거를 일으키면 실제 푸시 서비스(FCM 등)로 나간다(`startDevFake` 의 `pushSend` 옵션으로만 바꾼다). `<dataDir>/vapid.json` 은 시작마다 지우지 않는다 — 새 키면 브라우저 구독이 매번 무효가 된다.

### 2.3 `packages/openclaw-adapter` (서버 프로세스 안에서 실행)

```
src/
├─ index.ts               배럴: adapter-types · createOpenClawAdapter(+ GatewayConnectionConfig·GatewayStatusEntry·GatewaySetupEntry) · FakeAdapter · ProviderApproval·parseSessionKey(서버 승인 상관이 쓴다) · BridgeAuthGuard · OPENCLAW_PINNED_VERSION
├─ version.ts             OPENCLAW_PINNED_VERSION — 저장소가 검증한 OpenClaw 버전. package.json 의 OpenClaw 패키지 정확 핀과 같아야 한다(test/version.test.ts).
│                         서버가 접속한 Gateway 버전과 비교해 gateway_version_untested·운영 화면·설정 → 연결의 드리프트 문구를 낸다
├─ adapter-types.ts       AgentAdapter 인터페이스(스펙 6.1), AdapterEvent(+ kind:"approval")·RunEventBody, AdapterCapabilities(sessionReset·agentsList·configSet),
│                         resolveApproval(providerApprovalId, kind, decision), AdapterError
├─ openclaw-adapter.ts    createOpenClawAdapter: 브리지 + Gateway 연결 목록(connection/manager) 조립 — 어댑터 하나가 Gateway 연결 여럿을 품는다(멀티 Gateway 스펙 5장).
│                         upsertGateway({ id, name, url, token, enabled })·removeGateway(id) 로 연결을 넣고 빼고(서버가 부른다 — 재시작 없음), 메서드는 연결 id 로
│                         그 연결에 보낸다(null·모르는 id·꺼진 연결이면 ADAPTER_UNAVAILABLE). 정본 outbound.message → onCanonical(message, 연결 id).
│                         gatewayStatuses()·gatewaySetupDetails() 가 Gateway 별 상태·상세(더한 차례, 상세에 공유 토큰 없음). 계약의 status()·setupDetail() 은
│                         단수 모양 — status 는 켜진 Gateway 가운데 가장 나쁜 gateway(down > reconnecting > connected)와 「켜진 Gateway 모두에 플러그인」이면 connected 인
│                         bridge(켜진 Gateway 가 없으면 down/down), setupDetail 은 첫 켜진 Gateway 의 것(없으면 host 가 빈 down/null). setup 이벤트는 Gateway 별
│                         상세 목록이 바뀔 때(같으면 안 냄). 능력(sessionReset·agentsList)은 어댑터에 하나 — 어느 Gateway 든 FORBIDDEN 이면 내린다.
│                         revokeTokenSessions(tokenId) — 그 토큰으로 붙은 세션만 끊고 수를 돌려준다
├─ connection/
│  ├─ manager.ts          Gateway 연결 목록 — 만들기·바꾸기·지우기·연결 id 로 찾기. 연결 id 는 디렉터리 이름이 되므로 영숫자로 시작하고 영숫자·`.`·`_`·`-` 만.
│                         같은 id 를 지우는 중에 온 upsert 는 지우기(디렉터리 삭제까지)가 끝난 뒤에 적용한다
│  └─ gateway-connection.ts  Gateway 연결 하나: WS 루프(gateway/connection-manager)·디바이스 디렉터리 `<DODOK_DATA_DIR>/gateways/<id>/`(device.json·device-tokens.json)·
│                         이벤트 매퍼·승인 병합(기억은 연결마다 — 두 Gateway 가 같은 승인 id 를 내도 따로)·프레임 덤프(`<path>.<id>`)·브리지 자리.
│                         send = 런 id 등록 → 세션 구독 → inbound.deliver(플러그인 미접속 120s 대기, ack 타임아웃 10s + 트리거 이미지 첨부당 30s·재시도 1s·4s·16s) → admission.
│                         abort(chat.abort)·listAgents(그 Gateway 의 agents.list — FORBIDDEN 이면 capability 내림)·syncChannelConfig·forgetRun. 세션 리셋(sessions.reset)은 부르지 않는다.
│                         이름만 바뀌면 다시 붙지 않는다. 끄기·주소/토큰 바꾸기·삭제는 그 연결의 열린 런만 닫는다 — ack 를 기다리던 send 는 ADAPTER_UNAVAILABLE 로
│                         던지고(브리지 ack 대기도 끝냄), 디스패치된 런은 러너가 끊길 때와 같은 RUN_ERROR + gateway_error(ADAPTER_UNAVAILABLE,
│                         connectionClosed: true)(서버가 「다시 실행」 카드를 단다). 신호 전에 옛 링크가 붙어 있으면 두 쪽 런 모두에 chat.abort 를 보내고(런마다 2s 상한,
│                         실패는 warn) 그 뒤 옛 링크를 멈춘다 — 새 링크는 기다리지 않고 곧바로 만든다. 디바이스 파일을 못 지우면 warn 만 남기고 이어 간다.
│                         끄면 그 Gateway 의 플러그인 소켓도 끊고, 주소가 바뀌면 device-tokens.json 을 지워 다시 페어링하고(디바이스 키는 그대로), 지우면 디렉터리를 지운다.
│                         Gateway WS 가 끊기기만 한 것(재접속 루프)은 런을 닫지 않는다 — 정본은 플러그인 경로다.
│                         스레드: supports("threads") — 그 연결에 **지금 붙은** 플러그인 hello 의 capabilities(붙은 플러그인이 없으면 false). send 전 구독은 키를 가리지 않아
│                         스레드 키도 인바운드보다 먼저 sessions.messages.subscribe 된다. 재접속 복구 대상은 서버가 연결 id 별로 준다(sessionRecoverTargets — 스레드 행 포함)
├─ fake-adapter.ts        FakeAdapter — 서버 단위 테스트용(`@dodok/openclaw-adapter/fake` 서브패스), calls 기록(upsertGateway·removeGateway 포함 — 기록만)·이벤트 주입,
│                         setPluginCapabilities(옛 플러그인 흉내 — 기본은 threads 있음)
├─ config-sync.ts         채널 설정 → 그 Gateway 의 브리지 config.set(10s). 플러그인이 없으면 기다리지 않고 ADAPTER_UNAVAILABLE
├─ gateway/
│  ├─ approvals.ts        Gateway 승인 프레임 → ProviderApproval 정규화(순수). 정본 전역 plugin|exec|openclaw.approval.requested/resolved(request 블록·toolCallId 있음)와
│  │                      보조 session.approval(presentation 블록·toolCallId 없음)·재접속 approvalReplay 를 한 모양으로 모으고, 만료의 비대칭
│  │                      (plugin 은 deny+resolvedBy:null, session 은 expired)도 여기서 흡수한다. **우리 세션만** 거른다(전역 프레임이라 다른 채널·TUI 승인도 온다).
│  │                      계약 상한 초과는 승인을 버리지 않는다(fail-open) — 승인을 버리면 카드도 못 보고 TTL 만료만 보게 된다.
│  │                      보여 주는 값(title·description·detail·toolName·pluginId·urlPath)은 잘라서 끝에 … 를 붙이고,
│  │                      상관 키 toolCallId 는 자르지 않고 통째로 버린다(자른 id 는 어느 툴 호출과도 안 맞는다 — 채널 수준 승인이 된다)
│  ├─ client.ts           @openclaw/gateway-client 래퍼: connect.challenge → connect(디바이스 서명·공유 토큰, scopes 에 operator.admin 포함,
│  │                      caps DEFAULT_GATEWAY_CAPS) → hello-ok. 실패(PAIRING_REQUIRED 포함)는 그대로 올리고 재시도는 연결 관리자 몫
│  ├─ connection-manager.ts  접속 루프·지수 백오프·상태(down/reconnecting/connected)·요청 타임아웃, 페어링 대기(requestId·since — 다음 성공 접속에서 지움, 재시도 5s), 접속마다 복구(sessions.subscribe →
│  │                      대상 세션별 sessions.messages.subscribe → chat.history, 커서 reset 이면 꼬리 페이지 다시).
│  │                      subscribeSession: 접속 뒤 새로 생긴 세션은 send 전에 연결당 한 번 구독 — 실물 Gateway 는 구독한 세션의 이벤트만 보낸다(실연에서 발견 — `docs/superpowers/reports/2026-09-15-server-core-live-smoke-report.md` 「5.4 틀린 것·고칠 것」).
│  │                      세션 구독에 includeApprovals: true — 켜야 session.approval 과 응답의 approvalReplay(재접속 되감기)가 온다
│  ├─ device-identity.ts  Ed25519 아이덴티티 생성·저장(0600)·서명 (스파이크 1에서 확정)
│  ├─ events.ts           chat(delta/final/error/aborted)·agent(lifecycle·stream:"tool")·session.message(usage) → RunEvent + RunSignal.
│  │                      우리 런(runId = 우리 런 uuid, ADR 0002 4.3)만. deltaText → TEXT_MESSAGE_CONTENT(replace 면 TEXT_MESSAGE_REPLACE), final 스냅샷은 정본 대체용
│  ├─ frame-dump.ts       DODOK_OPENCLAW_FRAME_DUMP_PATH — 받은 chat·agent·session.message·session.approval·plugin|exec.approval.requested/resolved 프레임 JSONL append(연결마다 `<path>.<id>`)
│  │                      (스트림, 쓰기 오류면 warn 뒤 끔, close 에서 닫음)
│  └─ sessions.ts         sessionKeyFor(providerAgentId, conversationId, threadRootId?) = shared dodokSessionKey(`agent:<agentId>:dodok:channel:<conversationId>[:thread:<rootId>]` —
│                         세대 접미사 없음: 계획서 10장 #19), parseSessionKey = shared parseDodokSessionKey(승인 상관 — 스레드 키면
│                         ProviderApproval.threadRootId), chat.history 응답 파싱
├─ bridge/
│  ├─ guard.ts            BridgeAuthGuard(Phase 3 ③) — 브리지 인증 **실패만** 세는 주소별 카운터(isBlocked·fail). 창 안에 maxFailures 번 틀리면 blockMs 동안 막고,
│  │                      성공은 카운터를 건드리지 않는다(그런 메서드가 없다 — 막힌 주소의 정상 토큰도 막힌 동안 거절되고 저절로 풀린다), 주소 maxAddresses 개까지.
│  │                      서버가 인스턴스 하나를 만들어 핸드셰이크(옵션 `bridge.authGuard`·`onBlocked`)와 `/bridge/attachments` 에 같이 준다. 숫자는 서버 LIMITS.bridgeFail
│  ├─ server.ts           attachBridge: Socket.IO 네임스페이스 /bridge 하나(HTTP 경로는 /socket.io/). 막힌 주소(authGuard)는 토큰을 보지 않고 거절(`blocked after repeated failures`) →
│  │                      verifyToken 인증(통과면 { tokenId, gatewayId } — 던지면 거절, 실패 카운터에는 세지 않는다) → acceptGateway(켜진 Gateway 인가 — 아니면 같은
│  │                      `token mismatch` 로 거절하되 실패로 세지 않는다: 꺼진 Gateway 의 플러그인은 백오프로 계속 다시 붙는다) → 세션이 tokenId·gatewayId 를 기억 → hello →
│  │                      inbound.deliver·config.set·agents.list 요청, outbound.message·status 수신, close 때 system.notice { reason: "shutdown" }.
│  │                      outbound.message 거절 ack(outboundError)는 던진 `Error` 의 `.code` 가 shared ErrorCode 면 그 코드·message(예: CHANNEL_ARCHIVED), 아니면 INTERNAL.
│  │                      Gateway 마다 자리(forGateway(id) — 같은 id 에 같은 객체): 활성 플러그인 하나(새 hello 는 같은 Gateway 의 앞 연결만 replaced)·ready 대기·outboundId 중복 흡수.
│  │                      disconnectGateway(id, { forget? }) 는 그 Gateway 의 소켓만 끊고 ready 대기를 끝낸다(끄기·삭제).
│  │                      거절 로그 `token mismatch from <주소>` 는 주소별 1분에 한 줄(넘친 수는 `(N more suppressed)`), revokeSessions(tokenId) 는 사유 revoked 로 그 토큰의 소켓만 끊는다
│  └─ session.ts          RejectLogThrottle·클라이언트 이벤트 Zod 파싱·연결 단계(tokenId·gatewayId 포함)·outboundId 중복 제거, verifyBridgeToken(상수 시간 비교 — 스파이크 러너용)
└─ spike/                 Phase 0 스파이크 러너(gateway-spike·bridge-spike·prompt-spike·admin-scope-probe·bridge-serve) — 서버는 쓰지 않는다
```

테스트(`test/`): 모듈별 단위 + `fixtures/gateway-events.ts`(ADR 0001·0002 관찰에서 뽑은 Gateway 이벤트 팩토리). `./testing` 서브패스는 없다 — 서버 통합 하네스
(`apps/server/test/fakes/`)가 픽스처·`connectGateway`·`attachBridge`·`createGatewayEventMapper` 를 상대 경로로 가져간다(어댑터 파일을 옮기면 서버 typecheck 가 잡는다).

### 2.4 `packages/openclaw-plugin` (원격 OpenClaw Gateway 프로세스 안에서 실행)

```
src/
├─ index.ts               defineChannelPluginEntry({ plugin, setRuntime }) — id "dodok". 매니페스트 channels·channelConfigs, package.json openclaw.channel,
│                         런타임 dependencies 없는 단일 번들(esbuild) (ADR 0002 3.1·3.2)
├─ channel.ts             채널 정의: 인바운드 ingress, 아웃바운드 액션 어댑터(describeMessageTool),
│                         채널별 설정 스키마(requireMention, systemPrompt, botLoopProtection, inboundChannelPrompt 는 제거[계획서 10장 #18]). 코어 봇 루프 보호는
│                         플러그인이 에이전트 작성 인바운드에 사실을 넘길 때만 동작한다 (ADR 0002 7절). 봇 루프 예산의 conversationId 는 스레드에서도 대화 id. OpenClaw 피어 id(`channel:<id>`)는 대화 id 다.
│                         스레드(Phase 4 ①, ADR 0006): resolveOutboundSessionRoute 는 SDK buildThreadAwareOutboundSessionRoute(precedence threadId → currentSession — 없으면
│                         delivery-mirror 가 새다), 채널 세션은 threadId 인자를 쓰지 않는다(outboundRouteThreadId). handleAction 은 세션 키에서 스레드를 풀어 OutboundMessage.threadId —
│                         세션 키의 대화가 아닌 `to`(같은 채널의 다른 세션·채널 id·다른 채널)나 dodok 모양이 아닌 세션 키면 shared CONVERSATION_ONLY_REASON, 스레드 세션에서 그 스레드가 아닌 threadId 면 THREAD_ONLY_REASON(outbound.ts)으로 ToolInputError. 세션 키가 없으면 `to` 의 대화로 키를 만든다(서버의 세션 행 규칙이 받는다). 결과 글 `sent to dodok channel <id>`·`details.channelId` 의 값은 대화 id 다. sendText 는 ctx.threadId 로 스레드에, 최종 답(deliver)도 threadId 를 싣는다.
│                         hello capabilities = DODOK_BRIDGE_CAPABILITIES(`run_id_in_outbound`·`config.set`·`threads`). SDK 를 그대로 불러 `test/channel.test.ts` 가 시험한다
├─ bundle-hash.ts         Phase 3 ②. computeBundleSha256(import.meta.url) — 자기 번들 파일의 sha256(읽기 실패·file: 아님이면 undefined → hello 에서 필드를 뺀다).
│                         channel.ts 가 모듈 스코프에서 한 번 재서 hello 의 bundleSha256 에 싣는다. 세대마다 다른 임시 경로에서 평가돼도 내용이 같아 값이 같다(ADR 0004).
│                         `scripts/build.mjs` 가 산출물 글자로 두 자리(`computeBundleSha256(import.meta.url)`·`bundleSha256: BUNDLE_SHA256`)를 확인하고 없으면 빌드를 멈춘다
├─ inbound.ts             toInboundFacts(순수): 브리지 inbound.deliver → 디스패치 사실(피어 `channel:<conversationId>`). 세션 키가 dodokSessionKey(agentId, conversationId, threadId) 와 같고 threadMatchesSessionKey 여야 받는다.
│                         스레드면 conversation.threadId·reply.messageThreadId, route.parentSessionKey 는 비운다(포크 없음 — 스레드·검색 스펙 결정 5)
├─ components-schema.ts   message 툴에 끼울 components 스키마 조각 (shared/components를 그대로 노출). url 설명에 `artifact://<파일 이름>` 관례
├─ config.ts              계정 설정 스키마 — bridgeUrl·token, 첨부 상한 mediaMaxMb(선택, 1~20 → min(값 MiB, 20 MiB))
├─ media-http.ts          Phase 2 ③. 브리지 URL → HTTP 오리진(wss→https, 경로 제거), 첨부 받기·올리기(fetch 주입, 30s, 네트워크 오류만 1회 재시도). 상태 없음
├─ inbound-media.ts       Phase 2 ③(순수). 인바운드 이미지 첨부를 병렬로 받아 saveMediaBuffer(maxBytes 20 MiB) → media fact(url 없음).
│                         이미지가 아닌 첨부는 본문 끝 `[첨부 파일: 이름]`, 실패는 `[이미지를 불러오지 못했습니다: 이름]` — 런은 막지 않는다
├─ outbound-media.ts      Phase 2 ③(순수). 원천 모으기(툴 media/mediaUrls·deliver mediaUrls)·이름 정리·겹치면 ` (2)`·loadWebMediaRaw 옵션·올리기,
│                         실패 사유는 오류 코드별 고정 문구(원문은 가려서 로그에만 — 스펙 11장 Ruling 3), 미디어만 있는 final 도 보낸다(shouldDeliverFinal)
├─ control-tools.ts       제어 도구 팩토리(createControlToolFactory — index.ts 의 registerFull 에서 api.registerTool). dodok 세션 키가 아니면 null, 이름 `dodok_<tool>`(Gateway 는 플러그인·코어
│                         도구를 한 이름 공간에 두고 겹치면 나중 것을 뺀다 — 이름은 매니페스트 openclaw.plugin.json `contracts.tools` 에 선언해야 등록된다). 실행은 상관관계 runId 로
│                         control.call, prepareBeforeToolCallParams 의 hookContext.runId 가 상관관계 providerRunId 와 다르면 보내지 않고 EXPIRED(제어 MCP 스펙 「구현과 맞춘 것」 장)
├─ bridge-client.ts       서버 브리지 WSS 아웃바운드 접속(BRIDGE_URL·토큰)·지수 백오프 재연결·아웃바운드 큐(sendControl 은 큐에 넣지 않는다 — ready 가 아니면 ADAPTER_UNAVAILABLE, 보낸 뒤 끊김·CONTROL_CALL_TIMEOUT_MS 초과는 「결과를 모른다」)
├─ bridge-registry.ts     계정별 브리지·세션별 상관관계를 globalThis Symbol.for 키에 둔다 — 9.5 는 번들을 두 번 평가해 모델 런의 message 툴이
│                         startAccount 를 돌지 않은 인스턴스로 간다. 삭제는 같은 객체일 때만(releaseBridge) (ADR 0004)
├─ outbound.ts            buildOutboundMessage·coerceComponents — components 의 `artifact://` 값 안 공백류를 검증 전에 퍼센트 인코딩(Ruling 4).
│                         messageToolSendToOutbound — 세션 키의 대화와 `to` 를 대조하고(다르면 CONVERSATION_ONLY_REASON) threadId 를 대조한다(우리 키면 threadMatchesSessionKey, 우리 키가 아닌데 threadId 가 있으면 거절 — 조용히 채널로 가지 않고 오류). THREAD_ONLY_REASON
│                         = 「dodok: 이 대화는 스레드라 이 스레드에만 보낼 수 있습니다」
├─ config-writer.ts       브리지에서 받은 채널 설정 변경을 runtime.config.mutateConfigFile 로 Gateway 설정에 반영(channel-config-writes 는 권한 판정).
│                         반영은 설정 스냅샷 기준 live. claude-cli 기존 세션은 리셋·새 키에서만 반영, 드리프트·재시작으로는 미반영 (ADR 0003 3절)
└─ context.ts             인바운드에 동봉할 헤더 — `[dodok context]` 줄 다음 `세션: <제목>`(shared formatSessionLine) + 그 세션의 최근 메시지 N개 + 참여자 목록 + 릴레이 규칙 요약 + 채널 프롬프트 배치(헤더 줄 또는 ChannelPromptContext, ADR 0003).
                          스레드면 첫 줄에 `thread=<rootId>`, 「최근 대화」 대신 `스레드 루트:`·`스레드 최근:`(서버가 채널 대화를 보내도 싣지 않는다).
                          반응이 있으면 `---` 바로 앞에 shared `formatReactionFacts` 블록(없거나 빈 배열이면 줄 없음 — 옛 서버의 인바운드도 그대로)
```

SDK import 경로: `openclaw/plugin-sdk/plugin-entry`, `openclaw/plugin-sdk/channel-message`, `openclaw/plugin-sdk/channel-config-schema` 등 서브패스만 사용한다. `openclaw`는 devDependency이며 번들 시 external로 두어 Gateway가 제공하는 런타임을 쓴다.

배포: Gateway 호스트에서 `openclaw plugins install <tarball> --force --accept-capabilities`(초기; tarball 은 `pnpm pack` — 배포 서버 이미지가 같은 커밋의 tgz 를 `/app/plugin/` 에 품고 웹 설정 → 연결이 내려준다(`docs/guides/docker-deploy.md` 「[웹 → B] 플러그인 설치·브리지 토큰」 절), `openclaw plugins pack` 은 채널 플러그인 거부, RPC `plugins.install` 은 clawhub/official 만 — ADR 0002 9절), 안정화 후 npm `@dodok/openclaw-plugin` 퍼블리시. Gateway 설정에 우리 채널 계정(브리지 URL·토큰 — 토큰은 설정 → 연결에서 발급한 `dbt_…`, 발급 대화상자가 설정 조각을 준다)을 넣는다. 플러그인이 **아웃바운드**로 접속하므로 Gateway 호스트에 인바운드 포트를 열 필요는 없다.

### 2.4a `packages/runner-adapter` (서버 프로세스 안에서 실행)

서버 측 러너 어댑터 — `AgentAdapter` 의 `provider: "runner"` 구현(러너 안에서 돌리는 프로그램은 `agents.program`). 설계는 `docs/superpowers/specs/2026-09-27-claude-runner-design.md`·`docs/superpowers/specs/2026-10-25-runner-generalization-design.md`(구현과 달라진 것은 각 스펙의 「구현과 맞춘 것」 장).
- `src/runner-adapter.ts` — `/runner` 네임스페이스(러너 토큰 핸드셰이크·hello — 판본(`RUNNER_PROTOCOL` 2)부터 보고 옛 러너는 `PROTOCOL_MISMATCH`, 같은 토큰 교체는 옛 자리를 잇는다), `fsList`·`projectCheck`(ack 10초, 끊겼으면 `ADAPTER_UNAVAILABLE`)·`runnerInfo`·`capabilitiesFor`(그 러너·그 프로그램의 hello 능력), `send`→`run.start`(에이전트 정의는 옵션 `agentDefinition` — 서버 runners/definition.ts, 에이전트 지시(`agents.base_prompt`)는 채널 규칙 틀 앞의 `<agent-instructions>` 틀로 `buildChannelRulesAppend` 에, 채널 규칙 틀·턴 사실은 여기서 만든다 — 인바운드의 `conversationTitle`(턴 사실 둘째 줄 `세션:`)·`reactions`·`reactionsOmitted` 를 `buildTurnFacts` 에 넘긴다), `run.event` 허용 목록·runId 대조, `run.final`→정본·usage(`dodok.usage`), 중지(`run.final aborted` → 메시지 없는 `RUN_ABORTED`, 러너 종료 `run.final runner_shutdown` → `ADAPTER_UNAVAILABLE`), `outbound.post` 를 열린 런에 묶기(그 런의 대화·에이전트·세션 키·스레드가 다르면 거절 — `post` 에는 대상 인자가 없다), `mayReadAttachment`(러너 토큰 첨부 읽기 범위 — 열린 런의 트리거 첨부만), `supports`(러너가 없으면 true), 서버 종료·hello 타임아웃은 전송만 닫고 교체·폐기만 `disconnect(true)`.
- `src/connections.ts` — 붙은 러너가 hello 로 알린 것(루트 `{ id, label }`·`browse`·프로그램 — 메모리에만, 끊기면 없어진다). 러너 에이전트는 만들 때부터 그 프로젝트의 러너 토큰에 묶이고(`agents.runner_token_id`), 런은 그 토큰의 러너로만 간다.
- 러너 프레임 속도 제한 — 소켓마다 버킷 둘(`run.event` 와 나머지, 숫자는 서버 `LIMITS.runner`, 옵션 `frameLimit` 로 받는다). 넘친 프레임은 버리고 warn·`onLimited`(운영 사건)는 주소별 1분에 한 번. 열린 런·기다리는 승인을 가리키는 종결·승인 프레임 가운데 처리기가 받아들일 것은 버킷을 거치지 않는다(승인 요청은 런마다 누계 32개까지 — `namesOpenWork`, 까닭과 상한은 그 머리 주석).
- `src/approvals.ts` — 러너 승인 정규화(서버 쪽 id `runner:<토큰 id>:<러너 id>`)와 10분 기한 타이머(지나면 러너에 `deny`, `expired`).
- `control.call`(제어 MCP) — `runner.control` 버킷을 세고, 이 러너의 열린 런(aborted 아님)이 아니면 콜백 없이 `NOT_FOUND`, 아니면 옵션 `onControlCall(러너 토큰 id, call)` 의 결과로 ack 를 미룬다(카드 대기 — 상한 없음).

### 2.4b `packages/claude-runner` (사람의 머신에서 실행 — CLI `dodok-runner`)

사람의 머신에서 앱이 만든 에이전트를 돌려 서버 `/runner` 에 붙는 러너. 실행 설정(루트·프로그램·권한 상한 등)은 서버가 정본이고(hello 답·`settings.apply` 로 받아 `settings-cache.json` 에 둔다), 로컬 설정 파일은 머신 값과 선택 천장(`ceiling`)만 쥔다 — 받은 설정을 천장과 겹친 실효값(`settings.ts` `effectiveSettings`)으로, 서버가 `run.start` 에 실은 에이전트 정의를 런마다 견준 뒤 프로그램 드라이버에 넘긴다. 지금 드라이버는 Claude Code(Claude Agent SDK) 하나다 — 머신에 설치된 `claude`(설정 `executable`, 없으면 러너 `PATH`)를 SDK `pathToClaudeCodeExecutable` 로 띄우고, 없을 때만 SDK 번들 CLI 로 돈다. 서버 이미지가 같은 커밋의 tgz 를 품고(`/app/runner`, `pack:runner`) 설정 → 연결이 내려준다 — SDK 는 번들에 넣지 않고 설치 때 npm 에서 받는다. 설치·운영은 `docs/guides/docker-deploy.md` 「러너 설치」 절.
- `src/main.ts` — 인자(`setup`·`token` 하위 명령)·설정 읽기·SIGINT/SIGTERM(도는 런을 멈추고 최대 5초). `src/setup.ts` — 첫 실행 마법사(`planCli` — main 의 배선: 설정 파일이 없고 stdin·stdout 이 TTY 면, 또는 `setup` 이면 마법사, `token` 은 TTY 에서만, 깨진 설정은 덮지 않는다(시험 `test/main.test.ts`) · `runSetupWizard` — 서버 주소·숨김 토큰(설정 파일 옆 `token` 0600 — `tokenFileFor`)·루트·권한 상한을 묻고 저장 뒤 `loadRunnerConfig` 로 다시 읽는다, `setup` 은 덮기 전에 묻고 `.bak`·지금 값이 기본값·남긴 루트 `id` 유지·묻지 않는 키 보존 · `runTokenCommand` — 그 설정의 `tokenFile` 에 토큰만 · `createTerminalPrompter` — `node:readline` 줄 큐·숨김 입력(질문을 기다리지 않는 동안도 되찍기를 막는다 — 붙여 넣은 토큰)·Ctrl-C/EOF 는 `SetupAborted`). `src/config.ts` — 설정 파일 `RunnerConfig`(strict — `roots`·`browse`·`programs`(`configDir`·`executable` 은 `~` 를 푼다), 옛 `agents` 키는 `LEGACY_AGENTS_MESSAGE` 로 거절, 루트는 realpath)·토큰 파일 0600 경고. `src/connection.ts` — 연결·hello(루트는 `{ id, label }` 뿐 — 경로 원문 없음)·`fs.list`·`project.check` 응답·`run.start` 마다 천장 검사(걸리면 ack `dispatch` 뒤 `run.error RUNNER_CEILING <항목>`)·재접속 백오프(1~30초)·서버가 끊으면 종료 2·연결 세대. `src/scheduler.ts` — 동시 상한·대기.
- `src/ceiling.ts` — `checkCeiling`(root → path → program → permissionMode → allowedTools, realpath 로 루트 안 디렉터리인지). `src/fs-browse.ts` — 둘러보기(디렉터리만·숨김 제외·루트 밖 링크 제외·코드 포인트 순 500 + truncated, `browse: false` 면 FORBIDDEN)·프로젝트 확인(네 사유).
- `src/driver.ts` — 드라이버 계약 `ProgramDriver`·`RunSpec`(작업 디렉터리는 러너 안에서만 쓰는 풀린 경로). `src/sink.ts` — `RunSink`(서버로 내보내는 한 자리 — 호스트 경로 가림을 맡는다, `src/mask.ts` 의 가림 규칙·못 알아보는 모양은 그 머리 주석).
- `src/drivers/claude/` — Claude Code 드라이버: `index.ts`(detect — 연결마다 실행 파일을 고르고 판을 읽어 hello `cli`·`version` 에, 모델 목록 `supportedModels()` 를 받아 hello `models` 에(상한 `MODELS_TIMEOUT_MS` 3초 — 판 읽기 5초와 더해 서버 hello 상한 10초 안, 성공·시간 초과는 CLI·판·로그인 자리로 기억, 던짐은 다음 연결에 다시), 런은 그 고른 실행 파일로·능력·세션 id UUID 검사), `context-usage.ts`(런 끝 `getContextUsage` 세부 — 상한 2초·던지지 않음, 경로·이름 목록은 버린다), `executable.ts`(`resolveClaudeExecutable` — 설정 `executable` → `PATH` 의 `claude` → 번들, 설정 경로가 없으면 번들로 가지 않고 못 씀 · `readClaudeVersion` — `--version` 5초·env 허용 목록), `run.ts`(런 하나 = `query()` 하나, `buildQueryOptions` — preset·`append`·`snapshot: false`·훅·`strictMcpConfig`·`settingSources: []`·env 허용 목록·늘 막는 도구 `RUNNER_DISALLOWED_TOOLS`, 「이미 있는 세션」이면 `resume` 재시도, 런 비용 차이), `stream-map.ts`(SDK 스트림 → `RunEvent`), `sdk.ts`(SDK 를 import 하는 유일한 파일 — `SdkPort`), `approvals.ts`(`canUseTool` → 승인 프레임·요약 이스케이프).
- `src/post-tool.ts`·`src/files.ts` — `mcp__dodok__post`(카드·파일, 작업 디렉터리 경계, macOS `O_NOFOLLOW_ANY`·Linux `/proc/self/fd`). `src/images.ts`·`src/attachments-http.ts` — 트리거 이미지 받기·파일 올리기(헤더 `x-dodok-conversation-id`). 나가는 글 `RunnerOutboundPost` 는 `conversationId` 를 싣는다.
- `src/control-tools.ts` — 제어 도구 24개를 `mcp__dodok__<tool>` 로(런마다 그 런의 runId 에 묶는다, `allowedTools` 에 늘 — 러너 도구 승인과 확인 카드로 두 번 묻지 않게). 실행은 `connection.ts` 의 `RunBridge.control` — 그 런을 시작한 연결 세대가 끊겼으면 `ADAPTER_UNAVAILABLE`, 아니면 `emitWithAck("control.call")` 을 `CONTROL_CALL_TIMEOUT_MS` 까지(끊김·초과는 「결과를 모른다」).
- `scripts/build.mjs` — esbuild 단일 번들 `dist/main.js`(SDK external, 정확 핀 확인). `scripts/fake-messages-api.ts` — 런 0회 하네스의 로컬 가짜 Messages API(`docs/guides/live-smoke.md` 「Claude 러너 런 0회 하네스」 절).

### 2.5 `apps/web`

Phase 1 ② 웹 MVP 실물(스펙 `docs/superpowers/specs/2026-09-19-web-mvp-design.md`, 계획 `docs/superpowers/plans/2026-09-19-web-mvp.md`)
위에 Phase 2 ① 활동 패널·승인(스펙 `docs/superpowers/specs/2026-09-20-activity-approvals-design.md`)과
Phase 2 ② components v1 렌더러(스펙 `docs/superpowers/specs/2026-09-21-components-v1-design.md`, 계획 `docs/superpowers/plans/2026-09-21-components-v1.md`)와
Phase 2 ③ 첨부·이미지(스펙 `docs/superpowers/specs/2026-09-23-attachments-design.md`, 계획 `docs/superpowers/plans/2026-09-23-attachments.md`)와
Phase 2 ④ PWA·푸시(스펙 `docs/superpowers/specs/2026-09-23-pwa-push-design.md`, 계획 `docs/superpowers/plans/2026-09-23-pwa-push.md`, 구현과 달라진 것은 스펙 11장)와
Phase 3 ② 설정 마법사의 설정 → 연결(스펙 `docs/superpowers/specs/2026-09-24-setup-wizard-design.md`, 계획 `docs/superpowers/plans/2026-09-24-setup-wizard.md`, 구현과 달라진 것은 스펙 「구현과 맞춘 것」 장)와
Phase 3 ③ 운영 화면(스펙 `docs/superpowers/specs/2026-09-25-ops-hardening-design.md`, 계획 `docs/superpowers/plans/2026-09-25-ops-hardening.md`, 구현과 달라진 것은 스펙 「구현과 맞춘 것」 장)과
Phase 4 ① 스레드·검색(스펙 `docs/superpowers/specs/2026-09-25-threads-search-design.md`, 계획 `docs/superpowers/plans/2026-09-25-threads-search.md`, 구현과 달라진 것은 스펙 「구현과 맞춘 것」 장)이 얹혔다.
React 19 + Vite 8 + TanStack(Query·Router·Virtual) + Tiptap 작성기 + Streamdown 렌더 + Tailwind 4·`@develma/ui`(규칙은 `docs/guideline/develma-ui/`). 의존성은 전부 정확 핀이고 웹 MVP 태스크 2 에서 한 번에 넣었다(Phase 2 ③ 은 0).
Phase 2 ④ 가 PWA·오프라인 사본 몫으로 더했다 — `vite-plugin-pwa`(dev)·`workbox-precaching`·`workbox-routing`·`workbox-window`·`@tanstack/query-persist-client-core`·`@tanstack/query-async-storage-persister`·`idb-keyval`.
코드 하이라이트는 `shiki` — Web Worker(`features/messages/codeWorker.ts`) 안에서만 돈다. 문법의 정규식은 50자짜리 코드에서도 끝나지 않을 수 있고, 도는 정규식은 워커를 끝내야 멈춘다. 화면 쪽에서 shiki 를 부르지 않는다. 워커와 문법 조각, 워커를 부르는 조각은 `hl-` 이름을 달고 서비스 워커 사전 저장에서 빠진다(`vite.config.ts` 의 `chunkFileNames`·`worker`·`globIgnores`). `?worker&url` 을 더하면 그 이름도 `worker` 에서 정한다 — 정하지 않으면 다이어그램의 `mmd-` 가 붙는다.
다이어그램은 `mermaid` — 확정된 본문의 ` ```mermaid ` 펜스가 처음 그려질 때 숨긴 `srcdoc` iframe 을 만들고 그 안에서만 불러 그린다(`features/messages/mermaidFrame.ts` 의 CSP, 틀 안은 `mermaidDraw.ts`). 원문은 거르지 않는다 — 막는 것은 틀의 CSP 다. 그린 SVG 는 문서에 넣지 않고 `<img>` 로 보인다. 조각은 앱과 따로 묶여(`vite.config.ts` 의 `worker`) `mmd-` 이름을 달고 사전 저장에서 빠진다. Mermaid 판을 올리면 `mermaidStuck.ts` 의 `MERMAID_VERSION` 을 함께 올리고, 빌드본에서 바깥 주소를 가리키는 원문을 열어 바깥 요청이 0 인지 Chromium·WebKit·Firefox 로 다시 잰다(`docs/guides/browser-verification.md` 「이 저장소에서 달라지는 것」).
PDF 는 `pdfjs-dist`(정확 핀, `legacy` 빌드) — 파일 보기 창에서 PDF 를 열 때만 받는다(`features/attachments/viewer/pdf.ts`). CSP 에 `wasm-unsafe-eval` 이 없어 wasm 을 끄고 JS 대체 파일로 푼다. 글자표·표준 글꼴·대체 파일은 `build/pdfAssets.ts`(Vite 플러그인)가 패키지에서 꺼내 `assets/pdfjs-<판>/` 로 낸다. 조각(`pdf-`)과 그 폴더(`pdfjs-`)는 사전 저장에서 빠진다. PDF.js 판을 올리면 빌드본을 실제 서버 CSP 로 내고 Chromium·WebKit·Firefox 에서 다시 연다 — 글꼴을 실은·싣지 않은 한글, 표준 글꼴, JPEG2000·JBIG2 그림, 암호, 깨진 것, 300쪽, 자바스크립트·바깥 주소가 든 것. 모두 그려지고(암호·깨진 것은 문구) 바깥 요청과 CSP 위반이 0 이어야 한다.
`zod` 는 CSP 때문에 웹이 직접 의존한다 — 앱(`main.tsx`)과 서비스 워커(`sw.ts`)의 첫 import 인 `lib/zodJitless.ts` 가 `config({ jitless: true })` 로 스키마를 만들기 전에 문자열 코드 실행(`Function`)을 끈다. 빌드에서는 zod 와 그 설정을 `zod` 조각 하나에 묶는다(`codeSplitting` 그룹) — 따로 두면 zod 가 든 공용 조각이 설정보다 먼저 평가돼 CSP 위반 보고가 난다(앱은 돈다). 조각 배치를 바꿨으면 `docs/guides/docker-deploy.md` 「보안」의 CSP 확인을 다시 한다.
서버 상태의 진실은 Query 캐시이고 wire 이벤트가 그것을 패치한다. 스트리밍 중인 런만 Zustand 스토어에 둔다(스펙 4장, 데이터 흐름 A).
캐시 모양: 채널 `["timeline", ch]` 은 **루트만**(답글은 seq 만 기록 — 채널 `lastSeq` 는 루트·답글 모두의 최대 seq 라 답글 뒤의 루트가 거짓 빈틈이 되지 않는다),
스레드 `["thread", ch, root]` 는 루트+답글 seq 순 한 목록(REST 로 처음 받고 그 뒤는 wire 가 고친다, 캐시가 없는 스레드의 답글은 버린다 — 칩은 루트 `message.updated` 가 맞춘다).
**같은 Query 키의 관찰자는 모두 같은 `queryFn` 을 준다** — TanStack Query 는 마지막으로 다시 그려진 관찰자의 옵션을 쿼리 옵션으로 쓰고, `invalidateQueries` 뒤 다시 받기는 그 `queryFn` 으로 돈다
(읽기만 하는 관찰자가 `skipToken` 을 주면 다시 받기가 `Missing queryFn` 으로 실패한다). 읽기만 할 때도 그 키의 쿼리 옵션(`timelineQuery`·`threadQuery`)을 펼쳐 `select` 만 더한다.
**REST 로 받는 동안 온 wire 변경은 `withThreadEdits`·`withTimelineEdits`(`realtime/timelineCache.ts`)가 모아 받은 페이지에 다시 적용한다** — 그래서 `updateThread`·`updateTimeline` 에 넘기는 함수는
새 페이지에 다시 적용돼도 맞아야 한다(upsert·멱등, 과거 페이지 붙이기는 「가장 옛 항목이 같을 때만」).

```
index.html                 lang="ko", color-scheme light dark, /favicon.svg, theme-color 둘(라이트 #f7f6f5·다크 #1b1917), apple-touch-icon
vite.config.ts             별칭 @ → src, dev 프록시(/api·/socket.io → DODOK_API_ORIGIN, 기본 http://127.0.0.1:3000 — 브라우저에게 같은 출처),
                           빌드 청크(editor·markdown), Vitest(jsdom, test/setup.ts).
                           VitePWA(injectManifest, src/sw.ts, registerType prompt, injectRegister false, 매니페스트 — includeManifestIcons false).
                           개발 모드 SW 는 셸 환경 VITE_PWA_DEV=1 일 때만(기본 끔 — 스펙 11장 R4). define `__BUILD_ID__` = VITE_BUILD_ID ?? 빌드 시각(오프라인 사본 buster)
tsconfig.sw.json           서비스 워커 타입 검사 — lib ES2023·WebWorker, include src/sw.ts·src/pwa/sw-logic.ts. 앱 tsconfig 는 sw.ts 를 뺀다(sw-logic.ts 는 둘 다).
                           typecheck·build 가 두 설정을 모두 돈다
public/                    favicon.svg + PWA 아이콘 PNG(pwa-192·512, maskable-icon-512, apple-touch-icon-180, 알림 배지 badge-96) — `pnpm icons` 생성물(2.6 절 「아이콘」)
src/
├─ main.tsx                진입점 — bootApp(createApp(), …) 뒤 virtual:pwa-register 동적 import → startPwa(렌더를 막지 않는다)
├─ sw.ts                   서비스 워커(Phase 2 ④) — 미리 저장(주입 자리 self.__WB_MANIFEST 는 한 번만 읽는다)·탐색 폴백(목록에 index.html 이 있을 때, `pwa/sw-logic.ts` 의 NAVIGATION_DENYLIST — /api/·/socket.io/·/llms.txt(쿼리가 붙어도) 제외)·
│                          SKIP_WAITING · push → 알림 · notificationclick → 같은 출처 창에 focusAndNavigate(focus 가 거절·던져도 postMessage({ type: "navigate" }) 는 보낸다), 없으면 openWindow ·
│                          pushsubscriptionchange → 다시 구독·등록
├─ styles.css              Tailwind 진입(@import) + theme/tokens.css, Streamdown 클래스 @source, 한국어 줄바꿈(word-break: keep-all)
├─ app/
│  ├─ App.tsx              Provider 조립(Query·Router·Wire·Tooltip·Toaster) + Query 밖 401 등록
│  ├─ createApp.ts         앱 하나의 QueryClient·Router·onUnauthorized(`/login?next=` 로 replace, `ignoreBlocker` — 원문 대화상자의 이동 막기를 건너뛴다. 로그인 없이 여는 화면(isPublicPath — `/join/`·`/reset/`)이면 상태만 비우고 머문다) (테스트는 메모리 히스토리를 넘긴다). notify(승인 알림의 화면 사정 + 채널 이동 알림 onLocationChange —
│  │                       router.subscribe("onResolved")), 서비스 워커의 navigate 메시지 → safeNotificationUrl → router.navigate, captureInstallPrompt
│  ├─ boot.tsx             bootApp — onlineManager.setOnline(navigator.onLine) → 오프라인 사본 복원(최대 1초) → registerSessionReset(사본 지우기) → 렌더. main 과 테스트가 같은 것을 부른다
│  ├─ router.tsx           라우트(/login·/join/$token·/reset/$token(둘은 가드 밖)·가드 레이아웃·/·/c/$channelId(채널 주소 자체는 `toLatestSession` 이 최근 열린 세션 또는 `/s/new` 로 넘기고 그 사정 화면은 `features/messages/ChannelRedirect.tsx` — 로딩·없음·오프라인은 `ChannelStatus.tsx`)·/c/$channelId/s/$conversationId(+/settings·/activity·/t/$rootId — `new` 는 아직 대화가 없는 새 세션 창, 주소의 채널과 세션의 채널이 다르면 세션의 채널 주소로 replace)·세션 전의 옛 주소 `/c/$channelId/settings`·`/activity`·`/t/$rootId`(최근 세션의 같은 탭으로, 스레드는 대화 id = 채널 id 로 replace)·/settings 레이아웃 라우트(자식 /·account·notifications·agents·channels·automations·members·connection·operations — features/settings-shell)·옛 /agents·/settings/agents·/settings/runners → /settings/connection(beforeLoad redirect replace), scrollToTopSelectors 에 `#settings-scroll`), safeNext, isPublicPath(가드 밖 두 라우트 판정 — `/join/`·`/reset/`), 라우트 코드 분할
│  ├─ queryClient.ts       Query 기본값 — 전역 오류 토스트(`meta.silent` 로 끔, 폼 오류 VALIDATION·CONFLICT 제외), 재시도는 네트워크·5xx 만, 401 → 로그인.
│  │                       403 FORBIDDEN 은 「권한이 없습니다」(토스트 id `forbidden` 하나) + `silent` 와 무관하게 me 를 다시 받아 관리 화면을 잠근다(역할이 내려간 직후 남은 버튼).
│  │                       409 CHANNEL_ARCHIVED 는 「보관된 채널입니다」(토스트 id `channel-archived` 하나) + 채널 상세·사이드바 목록을 다시 받는다(보관을 놓친 탭이 읽기 전용으로).
│  │                       me 는 토스트하지 않고, 값이 없는 me 의 401(첫 가드)은 가드에 맡기며, 값을 가진 me 의 401(사본으로 뜬 뒤 세션 만료)은 onUnauthorized
│  ├─ session.ts           로그아웃·401 정리(resetClientState — 등록된 정리 훅: 오프라인 사본 지우기·dropLocalPush)와 Query 밖 REST 401 통지
│  ├─ fileDrop.ts          앱 수준 파일 드롭 막기(브라우저가 파일을 열어 앱을 떠나지 않게) + 「파일은 입력 칸에 놓아 주세요」 한 문구·한 토스트 id. 작성기가 받은 드롭은 건드리지 않는다
│  ├─ NotFound.tsx         없는 경로(defaultNotFoundComponent)
│  ├─ RouteError.tsx       라우트 오류 화면(연결 문제 ↔ 코드 오류를 가른다)
│  └─ layout/
│     ├─ AppShell.tsx      사이드바 + 배너 + 페이지. 페이지는 셸 안 스크롤 상자(`PAGE_SCROLL_ID` — 화면이 바뀌면 라우터 `scrollToTopSelectors` 가 맨 위로)에서만
│     │                    스크롤해 사이드바·배너는 제자리에 있다(채널 화면은 그 높이에 맞추고 목록이 스스로 스크롤). 768px 미만은 사이드바를 왼쪽 시트로, 닫히면 초점 복귀. 검색 대화상자(`⌘K`/`Ctrl+K` — 다른 대화상자가 열려 있으면 무시,
│     │                    `preventDefault`)와 그것을 여는 컨텍스트 `OpenSearchContext`. DM 목록(`features/dms` 의 useDms)을 늘 들고 있다 — 좁은 화면은 사이드바를 시트를 열 때만 그리는데
│     │                    실시간 처리기가 그 캐시로 DM 의 승인 알림·읽지 않음 항목을 정한다
│     ├─ Sidebar.tsx       워크스페이스 이름·검색 칸(누르면 검색 대화상자, `⌘K` 표시)·「파일」(`/files` 전체 화면)·채널 목록·「채널 만들기」·하단 연결 상태와 「설정」(lucide 톱니 + 글자 — `/settings`).
│     │                    admin 이상이면 「설정」에 확인 안 한 운영 사건 배지(features/settings-shell OpsBadge — ops/status 의 unacked warn + error, 0 이면 없음, 100 이상 「99+」,
│     │                    sr-only 「(확인 안 한 사건 n건)」, `ops.event` 로 실시간, 주기 재조회는 없다). 에이전트·멤버·연결·운영·알림·내 계정·로그아웃은 설정 탭에 있다
│     ├─ ChannelHeader.tsx 채널 이름(보관한 채널이면 「보관됨」)·주제, 에이전트 아바타 묶음(+N), 설정 패널 여닫기, 좁은 화면 메뉴 버튼
│     ├─ Banners.tsx       wire 끊김·`rejected`·`protocol_mismatch` 배너 + OpenClaw 미연결 배너(켜진 Gateway 가운데 끊긴 것 — 하나면 「「<이름>」」, 둘 이상이면 「<N>개」. 둘은 함께 보일 수 있다,
│     │                    owner 에게는 「연결 설정 보기」 링크) + 오프라인 배너
│     │                    「오프라인 — 저장된 내용을 보여 줍니다」(useOffline — 그때는 「서버에 다시 연결하는 중…」을 내지 않는다)
│     ├─ ConnectionDots.tsx 연결 상태 단추 하나 — Gateway·플러그인을 각각 켜진 Gateway 로 모은 뒤(모두 연결 초록 · 일부 끊김 노랑 · 붙은 것이 없어도 다시 붙는 중이면 노랑 「Gateway 다시 연결 중」 ·
│     │                    모두 끊김 빨강 · 켜진 Gateway 없음 회색 「Gateway 없음」) connectionSummary 가 한 줄로(「연결됨」, Gateway 문제가 먼저 — 하나면 「<이름> 끊김」·「<이름> 다시 연결 중」·「<이름> 플러그인 끊김」,
│     │                    여럿이면 모은 라벨, 노랑·빨강은 경고 삼각형, 초록·회색은 점, 글은 말줄임). 접근 이름은 보이는 글로 시작 「<보이는 글> — Gateway: <라벨>, 플러그인: <라벨>」, 툴팁 하나에 둘을 위아래로(Gateway 마다 한 줄).
│     │                    wire 가 끊기면 마지막 값을 믿지 않고 회색 「상태 모름」
│     ├─ PanelTabs.tsx     오른쪽 패널의 탭 셸(「설정」·「활동」·「파일」, 스레드를 연 동안만 「스레드」 — 대화 종류별로 그리는 탭은 ChannelPage 의 `only`, 세 머리(채널·DM·direct)가 쓰는 「파일」 단추 FilesTabLink, `data-testid="page-channel-panel"`). 넓은 화면은 360px `<aside>`, 좁은 화면은 전체 시트.
│     │                    내용은 포털 하나로 옮겨 다녀 탭을 바꿔도 안쪽이 리마운트되지 않는다.
│     │                    초점: 좁은 화면 시트는 열면 지금 탭 링크(`data-tab-id`), Esc·닫기면 헤더 「채널 설정」 링크. 넓은 화면은 「설정 닫기」·「활동 닫기」
│     │                    링크를 누르면 패널이 내려가기 전에 같은 헤더 링크로 옮긴다(헤더에 활동을 여는 자리가 없어 두 탭 모두 그 자리).
│     │                    스레드 탭은 칩·「스레드에서 답하기」로 열었고 그 요소가 아직 붙어 있으면 닫을 때 그리로(`features/threads/threadOpener.ts` — 넓은 화면 닫기 링크·좁은 화면 시트 모두),
│     │                    주소·검색·푸시로 열었거나 다른 스레드로 옮겼으면 헤더 「채널 설정」
│     └─ sidebarSheet.tsx  좁은 화면 시트 열기 컨텍스트 + 지금 화면의 메뉴 버튼(초점 복귀 대상). admin 이상이고 확인 안 한 warn·error 가 있으면 메뉴 버튼에 빨간 점과
│                          「채널 목록 열기 (확인 안 한 운영 사건 N)」(member 이거나 넓은 화면이면 ops API 를 부르지 않는다)
├─ api/
│  ├─ http.ts              같은 출처 REST(짧은 경로 → `apiUrl` 이 조직 주소로) — 인증은 httpOnly 쿠키, 토큰을 다루지 않는다. ApiRequestError(서버 봉투의 `details` 까지 — 폼은 formErrors.ts `detailField` 로 칸을 가른다)·NetworkError
│  ├─ queries.ts           쿼리 키 `qk` 와 공용 훅(me·channels·channel·members·agents·adapter, 보관한 채널 archivedChannels(`GET /channels?archived=1` — 키를 `channels` 밖에 둬 사이드바 목록 무효화에 끌려가지 않고 오프라인 사본에도 없다)). 운영 키 opsStatus·opsRuns(days)·opsEvents(severity)·opsEventsAll,
│  │                       스레드 키 thread(ch, root)·threads(ch — 무효화 앞머리)·threadsAll·recentThreads(채널 → 마지막으로 연 루트) 도 여기. useCachedMe — me 캐시를 관찰자 없이 캐시 구독으로 읽는다(useIsOwner 는 그 `role === "owner"`, useRole·useCanManage(admin 이상 — 관리 동작을 보일지), 가입 폼의 「지금 로그인한 계정」 줄).
│  │                       팀: usePeople(`GET /people` — 작성자·@ 후보, 비활성 멤버도 deactivatedAt 과 함께, 키 people), 멤버 표·대기 초대는 키 앞머리 `team`(teamMembers·invites).
│  │                       자동화 목록 키 automations(admin 이상만 받는다 — 오프라인 사본 허용 목록 밖). useMembers(channelId, { enabled })
│  │                       (useSyncExternalStore — useMe 관찰자를 두면 401 정리 뒤 me 를 다시 불러 로그인 이동을 되돌린다). role 이 없는 옛 me 는 owner 가 아니다
│  └─ formErrors.ts        VALIDATION·CONFLICT 를 폼 칸·문구로 잇는 도우미 · CHANNEL_ARCHIVED_TEXT(「보관된 채널입니다」 — 카드 사유·토스트·보내기·업로드가 같은 말)
├─ realtime/
│  ├─ wire.ts              Socket.IO 클라이언트(토큰 없음 — 쿠키 인증, `transports: ["websocket"]` 만: polling 첫 GET 에는 Origin 이 없다), WireStatus, WireAckError.
│  │                       소켓은 `io()` 가 아니라 `WireManager`(Manager 하위 클래스)가 연다 — socket.io-client 의 Manager 는 여는 동안 engine `error` 만 들어, WebSocket 이 핸드셰이크 전에
│  │                       오류 없이 close 로만 닫히면 그 시도를 실패로 몰라 연결 제한시간(20초)까지 다음 시도를 잡지 않는다. WireManager 가 그 close 를 engine `error`
│  │                       (`"<reason> before handshake"`)로 알려 백오프 → 다음 시도로 보낸다. protected `emitReserved` 등 내부 가정에 기대므로 socket.io-client 는 정확 핀이고,
│  │                       판을 올리면 `wire.test.ts`(실제 Manager + 가짜 전송)가 가정이 깨졌는지 잡는다
│  ├─ WireProvider.tsx     로그인(me 캐시)이 확인되면 소켓을 만들어 붙인다 + `useChannelSubscription`. presence.update(연결마다 강제, visibilitychange·채널 이동 때 값이 바뀌면,
│  │                       끊겨 있으면 안 보냄, 채널 id 는 uuid 일 때만) · 로그인 확인 때 syncPushSubscription · 세션 정리 훅과 「값 없는 me 의 401」에서 dropLocalPush ·
│  │                       소켓마다 읽음 전송기(`features/reads/readSender.ts` createReadSender — `ReadSenderContext` 로 내린다, 소켓을 버리면 dispose)·세션 정리 때 읽지 않음 현황 reset
│  ├─ handlers.ts          서버 이벤트 → Query 캐시·런 스토어·작성 중 저장소·연결 상태(`conversation.agent_settings` → features/conversations/agentSettings.ts, `conversation.agents` → features/conversations/invitedAgents.ts, 끝난 run.state 는 그 대화의 상태 줄을 다시 받게). `system.notice` 토스트 지속시간.
│  │                       메시지 분배: 루트 → 그 대화의 타임라인 캐시(`message.conversationId` — 캐시가 있을 때만, + 연 스레드의 루트), 답글 → 채널 seq 커서만(noteSeq)·캐시가 있는 스레드에 upsert.
│  │                       `conversation.created`·`conversation.updated` → 세션 하나·세션 목록 캐시(`features/conversations/cache.ts`).
│  │                       `ops.event` → 상태 캐시의 unacked 를 곧바로 덮고(상태를 아직 안 받았으면 만들지 않는다) opsStatus·사건 목록 무효화.
│  │                       `people.changed` → 사람 목록을 통째로 바꾸고 `team`(멤버 표·대기 초대) 무효화, 목록의 내 역할이 me 와 다르면 me 를 곧바로 다시 받는다(정본은 `/auth/me`).
│  │                       `agents.changed` → `qk.agents`(exact — 가져오기의 찾기 목록은 그대로)·채널 멤버(`qk.membersAll`) 무효화 — 보관은 `channel.member.changed` 를 내지 않는다.
│  │                       `channel.updated` → applyChannel(상세·사이드바 목록·보관 목록 캐시 셋 — workspace 룸이라 구독하지 않은 채널의 것도 온다).
│  │                       탭 안 승인 알림은 결정할 수 있는 사람에게만 — admin 이상, DM 이면 그 DM 의 주인(`canDecideApproval` — DM 목록 캐시로 가른다, `notifyApproval` 을 부르기 전에 여기서 거른다)
│  │                       첫 연결이 아닌 재연결이면 adapter·opsStatus·opsEventsAll 과 세션 하나·세션 목록(`qk.conversationAll`·`qk.conversationListAll` 앞머리 — 떠 있는 것만 다시 받는다), 사이드바 배치·세션 배치(`sidebarKey`·`qk.sessionLayoutAll`)를 무효화한다 — 끊긴 사이의 변화는 팬아웃으로 다시 오지 않는다.
│  │                       읽지 않음: 붙을 때마다 `GET /me/unread` 스냅숏(401 이면 앱의 401 처리, 그 밖의 실패는 토스트 없이 끈다), 끊기면 끄고 나가 있던 응답을 버린다.
│  │                       `channel.activity`·`conversation.read` → useUnread(내 id·보는 세션·끝 보임·사이드바 목록에 있는가를 함께 넘긴다),
│  │                       `channel.updated` 가 보관 상태와 현황을 어긋나게 하면(needsResync) 스냅숏을 다시 받는다
│  ├─ subscriptions.ts     한 채널 구독(채널 룸 하나로 모든 세션의 이벤트)·빈틈 이어 받기. 빈틈 커서는 채널 단위 `qk.channelSeq`(본 가장 큰 seq — 처음 구독 ack 의 latestSeq 에서 시작,
│  │                       다른 세션의 글로도 오른다), 처음 구독은 `messages: []` 라 세션 첫 페이지는 커서가 선 뒤 대화 REST 로 받는다(`useTimeline`). 재접속은 lastSeq 로 그 채널 전체 ≤200 을 받아
│  │                       conversationId 로 나눠 루트는 그 대화 타임라인, 답글은 연 스레드 캐시에만, `threadRoots` 는 가진 루트만 갈아 끼운다. 200 을 넘으면(`hasMore`) 그 채널의 대화 타임라인·스레드 캐시를
│  │                       모두 버리고(`qk.channelTimelines`·`qk.channelThreads` 앞머리) 지금 보는 세션만 다시 받는다 — 다른 세션은 열 때 받는다. 과거 페이지는 대화 REST
│  ├─ timelineCache.ts     `qk.timeline(channelId, conversationId)`·`qk.thread(channelId, conversationId, rootId)` 읽기·쓰기(updateTimeline·updateThread — 키 앞에 채널을 두는 까닭은 위 hasMore) + withTimelineEdits·withThreadEdits(받는 동안 온 변경을 기록해 결과에 다시 적용)
│  ├─ runReplay.ts         `run.events.replay` 와 실시간 `run.event` 의 경합(ack 전 이벤트는 버퍼)
│  └─ typing.ts            받은 `typing` 저장(5초 TTL)과 작성 중 행위자 목록
├─ features/
│  ├─ activity/            ActivityPanel.tsx(`/c/$channelId/activity` — 맨 위 미해결 승인 카드 1장 + 런 목록 + 타임라인. REST 목록과 런 스토어를 합치고,
│  │                       종료를 한 번 본 런은 재조회가 늦어도 목록에 붙들어 둔다 — REST 「위」.
│  │                       끊긴 사이 끝난 런은 마지막으로 본 상태를 자리값으로 REST 「밑에」 깔고 목록을 다시 받는다 — 서버 사실이 오면 물러난다.
│  │                       더는 진행 중이 아닌 줄 아는 자리값에는 `frozenAt` 을 달아 소요를 멈춘다) · RunList.tsx(`max-h-[40%]`, 진행 중 소요는 `useNowTick`) ·
│  │                       RunTimeline.tsx · ToolCallRow.tsx(인자·결과 접힘 기본, `[+N chars hidden]` 이면 「잘렸습니다」) · toolView.ts(순수: Claude Code 도구의 인자 → 읽는 말·결말(`toolOutcome` — 줄의 글과 상태 원이 함께 쓴다). 풀지 못하면 원문) ·
│  │                       ToolDiff.tsx·lineDiff.ts(수정·쓰기의 펼친 자리 — 줄 비교, 한쪽이 500줄을 넘으면 덩이로) · Notice.tsx(패널 안 상태 문구·「다시 시도」) ·
│  │                       timeline.ts(순수: 런 이벤트 → 행. 텍스트 델타는 행이 되지 않는다. mergeRuns·mergeRunEvents 로 REST 바탕 + 실시간) ·
│  │                       useLiveRunEvents.ts(고른 런의 `run.event` 를 소켓에서 직접 — 런 스토어는 텍스트와 마지막 seq 만 들고 있어 행을 못 만든다)
│  ├─ approvals/           approvalStore.ts(Zustand, 채널별. 승인이 들어오는 길 둘: 구독 ack 의 `pendingApprovals`(syncPending)·wire `approval.requested/resolved`(apply) — 활동 탭은 읽기만 한다.
│  │                       확정 뒤에 온 `pending` 은 늦은 프레임이라 무시) · ApprovalCard.tsx(제목·severity 색·툴 인자·카운트다운·`allowedDecisions` 버튼만,
│  │                       누르면 잠그고 ack 대기, 확정되면 결과 한 줄로 남는다. member 에게는 버튼 대신 「관리자가 결정합니다」, ack FORBIDDEN 이면 me 를 다시 받는다. 결정 뒤 초점은 그 결과 줄로 — 「이 카드에서 누른 승인 id」일 때만 옮긴다) · countdown.ts(남은 시간 문구 — 공용 틱 `useNowTick` 을 본다) ·
│  │                       placeApprovals.ts(순수: 승인마다 자리 하나 — 묶음 줄 → 버블 → 확정된 것은 그 런의 첫 글 → 목록. groupRows·ReplyBundle·버블은 이 결과만 읽는다) ·
│  │                       ApprovalBar.tsx·approvalInView.ts(작성기 위 알림 줄 — 내가 결정할 수 있고 화면 밖인 대기 승인. MessageList 가 그린다) ·
│  │                       notify.ts(브라우저 알림 — 권한·지원 여부를 한 자리에서 가르고, 중복은 모듈 `Set` 으로 막는다(확정되면 `forgetApproval` 로 지운다 — 한 탭 안에서만 산다).
│  │                       이 기기에 푸시가 켜져 있으면(`pushOnThisDevice`) 쉰다 — 푸시가 대신 울린다(PWA 스펙 결정 8).
│  │                       이미 답한 승인은 `handlers.ts` 가 `apply` **뒤** 들어온 페이로드의 `status` 로 거른다. `tag` 는 `approval:<id>`)
│  │                       decider.ts(canDecideApproval — 카드 버튼과 탭 안 알림(realtime/handlers)이 같이 본다: dodok_control 은 requestedBy 가 있고 나와 같을 때만(역할 무관), 다른 종류는 admin 이상).
│  │                       확인 카드(dodok_control)는 ApprovalCard 안의 갈래 — 버튼 「허용」「거절」, 남에게 「@<핸들> 의 확인을 기다립니다」, 결정자 줄 「선택: 허용 · @mia」는 이 종류에만
│  ├─ attachments/         Phase 2 ③. 메시지 첨부와 작성기 올리기. url.ts(`artifact://<id>` → `/api/v1/attachments/<id>[?download=1]`) ·
│  │                       resolve.ts(순수: 카드의 `artifact://<ref>` → **그 메시지의** 첨부. 이름 후보를 우선순위로 — 그대로 → 디코드 → 관대한 디코드 → 저장 규칙으로 다듬은 것,
│  │                       마지막에 id. `https://` 는 그대로, 그 밖은 blocked — 스펙 11장 Ruling 5) · format.ts(크기 문구) ·
│  │                       AttachmentGrid.tsx(1장은 360×320 안에 비율대로, 2장 이상 2열, 자리는 저장된 가로·세로로 미리, 못 불러오면 파일 카드로 물러남) ·
│  │                       FileCard.tsx(아이콘·이름·크기·종류·「보기」·「내려받기」 — `download` 속성 없이 서버 Content-Disposition 에 맡긴다. 좁으면 단추가 이름 아랫줄로) ·
│  │                       ImageViewer.tsx(크게 보기 — ui/dialog 위, ←/→·`n / 전체`·「원본 내려받기」·Esc, 닫으면 연 이미지로 초점. `useImageViewer` 를 메시지 격자와 media 블록이 같이 쓴다. `returnFocus` 는 파일 보기 창도 쓴다) ·
│  │                       viewer/ — 파일 보기 창(PDF·텍스트). kind.ts(이름·MIME → 열 수 있나) · source.ts(`FileSource` — 서버 첨부와 이 기기의 파일을 같은 꼴로, 1 MiB 에서 끊는다) ·
│  │                       useFileViewer.tsx(여는 곳 다섯이 쓰는 훅 — MessageAttachments·FileBlock·MediaBlock·FilesView·PendingAttachments) · FileViewer.tsx(창·머리·까닭 문구, 그리는 화면은 열 때 동적 import) ·
│  │                       readText.ts(글자표 — BOM → UTF-8 → EUC-KR, 글자가 아니면 NotText) · TextView.tsx(마크다운·코드·글) · pdf.ts(PDF.js 를 감싼 것, 워커를 직접 띄운다) · PdfView.tsx(화면 근처의 쪽만 canvas) ·
│  │                       MessageAttachments.tsx(본문 아래 이미지 격자 + 파일 카드, 카드가 가리킨 첨부는 뺀다) ·
│  │                       upload.ts(XHR 업로드·진행·취소, 크기 검사와 문구 — 빈 파일 「빈 파일은 보낼 수 없습니다」, 이미지 MIME 이면 「5 MB 를 넘습니다」, 그 밖 「20 MB 를 넘습니다」(형식은 막지 않는다, 413 은 늘 20 MB 문구), 507 이면 본문과 무관하게 「서버 디스크 여유가 부족해 올리지 못했습니다」, 409 CHANNEL_ARCHIVED 면 「보관된 채널입니다」) · useComposerAttachments.ts(작성기 칩 상태 — 넣는 즉시 올리고, 빼면 끊고, 채널이 바뀌면 모두 비운다. 10개 상한 「첨부는 한 번에 10개까지 보낼 수 있습니다」). 이름은 displayAttachmentName + `<bdi>` 로 그린다(FileCard·ImageViewer·AttachmentImage·칩)
│  ├─ auth/                AuthCard(로그인·가입·재설정의 카드 하나 — 마크·「dodok」·한 줄 소개 위에 제목과 폼) · LoginPage(이메일·비밀번호가 기본, 접힌 「owner 로컬 토큰으로 로그인」, 403 MEMBER_DEACTIVATED 는 서버 문구가 아니라 코드로 「비활성화된 계정입니다. 관리자에게 문의하세요.」) · JoinPage(`/join/<token>`)·ResetPage(`/reset/<token>`) — invite.tsx 의 InviteGate 가
│  │                       `POST /invites/lookup` 을 본문 토큰으로 부른 뒤 폼(무효·다른 종류 링크는 한 문구, 초대 경로 IP 버킷이라 `retry: false`, 쿼리 키에 토큰 원문 대신 `useId` — 토큰이 바뀌면 `key={token}` 으로 다시 마운트), 409 는 `details.field` 칸 아래, 수락 404 는 무효 화면.
│  │                       성공하면 `useFinishInvite` 가 클라이언트 상태를 비우고 `/` 로 replace(주소창의 토큰을 걷는다). 로그인된 채 열면 폼 위에 「지금 @<핸들> 로 로그인돼 있습니다 — 가입하면 이 브라우저는 새 계정으로 바뀝니다」 ·
│  │                       fields.tsx(AuthField·비밀번호 규칙·로그인 전 경로 공통 문구 authErrorText — 429 는 버킷을 따른다: 로그인 「(1분 5회)」, 초대 경로는 숫자 없이 ·
│  │                       fieldErrorText — 알려진 칸 오류(핸들·이메일 409, 비활성 멤버의 이메일 409 MEMBER_DEACTIVATED — 이메일 칸 「비활성 멤버의 이메일입니다 — 관리자에게 다시 활성화를 요청하세요」, 핸들 400, 현재 비밀번호 400)는 서버 문구 대신 고정 문구(합쇼체), 칸 오류가 나면 그 칸으로 초점) ·
│  │                       mutations(useLogin(`{ token }`·`{ email, password }`)·useAcceptInvite·useResetPassword·useLogout — 응답 `sessionToken` 은 쓰지 않는다, gcTime 0. 로그아웃은 disablePush 를 최대 3초 기다린 뒤 POST /auth/logout)
│  ├─ account/             mutations(표시 이름 `PATCH /me`(me 캐시의 user 를 고친다), 비밀번호 바꾸기 `POST /me/password`(틀린 현재 비밀번호는 400 `field: "current"` → 그 칸 아래)) —
│  │                       화면은 settings-shell 의 AccountPage
│  │                       McpTokensSection.tsx(「MCP 토큰」 절 — 목록·발급 대화상자(원문은 대화상자 상태에만 — useIssueToken·useLeaveGuard, 「복사했습니다」로만 닫힌다)·폐기 확인. 목록 키 `["personalTokens"]`) ·
│  │                       tokens.ts(`mcpAddCommand` — 페이지 오리진 + `/mcp`, 끝 슬래시 뗌)
│  ├─ members/             Phase 4 ② 팀. 멤버 화면 `/settings/members` — admin 이상(member 는 API 를 부르지 않고 「권한이 없습니다」).
│  │                       MembersPage.tsx(멤버 표 — 핸들·이름·이메일·역할(「소유자」·「관리자」·「멤버」)·가입일, 390px 에서는 제 상자(`relative overflow-x-auto`) 안에서 가로 스크롤 — 표는 활성 멤버만,
│  │                       비활성 멤버는 아래 접힌 「비활성 멤버 N」(줄마다 「다시 활성화」 — 비활성화와 같은 권한, 역할 바꾸기·재설정 링크 없음. 초점은 비활성화 뒤 묶음 단추, 다시 활성화 뒤 묶음이 남으면 그 단추·아니면 그 줄 「비활성화」) ·
│  │                       대기 중인 초대 — 역할·만료·「폐기」, admin 에게는 admin 초대의 폐기 버튼이 없다) · MemberRowActions.tsx(역할 셀렉트 — owner 만·owner 줄 제외·바꾸는 즉시 적용,
│  │                       「재설정 링크」(확인 → 링크 한 번)·「비활성화」(확인 대화상자 「멤버 비활성화」)) · InviteDialog.tsx(owner 는 역할 라디오, admin 은 member 고정 문구 → 링크 한 번) ·
│  │                       IssuedLink.tsx(원문 링크 — CopyBlock wrap, 「이 링크는 다시 볼 수 없습니다」, 「복사했습니다」로만 닫힘, useLeaveGuard. `noun` 「링크」(기본)·「주소」 — 자동화 웹훅 주소가 같이 쓴다) · queries · mutations(useSetMemberActive — 비활성화·다시 활성화 하나, 같은 틱 두 번은 한 요청. 역할 바꾸기·비활성화 뒤 대기 초대를 다시 받는다 —
│  │                       서버가 그 사람이 발급한 링크를 폐기한다). 날짜는 로컬 시간대(`Intl.DateTimeFormat("ko-KR")`) ·
│  │                       deactivated.ts(isDeactivated — `Boolean(deactivatedAt)`, 열 이전 오프라인 사본에는 키가 없다. 비활성 판정 한곳: 작성자·멘션 칩·멘션 후보·멤버 표) ·
│  │                       DeactivatedTag.tsx(멘션 칩의 「비활성」 — 보이는 글자는 aria-hidden, 스크린 리더에는 「 (비활성)」. agents 의 ArchivedTag 와 글자만 다른 같은 꼴)
│  ├─ components/          components v1 카드 렌더러(Phase 2 ②). 사람·에이전트 메시지(MessageItem)와 시스템 카드(SystemCard 의 「이어가기」)가 함께 쓴다.
│  │                       Components.tsx(카드 전체: 블록을 배열 순서대로 → 모달 트리거 → 결과 줄 `@핸들 — 라벨: 값`(오래된 것부터, 20건이면 「최근 20건」).
│  │                       결정 뒤 초점은 ack 이 돌려준 **내** 상호작용 id 의 결과 줄로만) ·
│  │                       state.ts(순수: 비활성 규칙 한 곳 — 보관(채널 화면의 ChannelArchivedContext, 사유 「보관된 채널입니다」) → 연결 → 만료 → 소비 → 권한(`allowedUsers` 가 비어 있지 않을 때만) → 전송 중, 사유 문구) ·
│  │                       useInteract.ts(`component.interact` 래퍼 — `send` 는 거부하지 않고 `SendResult` 로 성공·실패를 돌려준다. 버튼·셀렉트는 토스트(RUN_LIMIT·RATE_LIMITED 는 한국어 문구 — run_error 「다시 실행」도 이 길),
│  │                       모달은 `toast: false`. 소켓·`components.id` 가 없으면 보내지 않고 `DISCONNECTED`) ·
│  │                       DisabledHint.tsx(비활성 사유를 **보이는 글**로 — `aria-hidden` 인 12px 글을 컨트롤이 `aria-describedby` 로 가리킨다, `title` 은 안 쓴다) ·
│  │                       OptionList.tsx(옵션 목록 한 렌더러 — 단일=라디오·다중=체크박스, fieldset+legend, 6개 넘으면 스크롤 상자. 셀렉트와 모달 select·radio 가 함께) ·
│  │                       interactions.ts(순수: 결과 줄 문구 `summarize`·순서 `oldestFirst` — 라벨 해석은 서버 `formatInteractionText` 의 사람 쪽과 같다) ·
│  │                       blocks/(ActionsBlock — 버튼 줄 + 셀렉트, 링크 버튼은 `https://` 와 풀린 첨부만 새 탭 · SelectItem — 고르기 + 「보내기」 확정 ·
│  │                       SectionBlock — MessageBody 로 마크다운 · SeparatorBlock · MediaBlock — https 이미지(`no-referrer`·`lazy`, 실패하면 링크로)와 풀린 첨부 이미지·파일 카드, 누르면 크게 보기 ·
│  │                       FileBlock — 첨부면 FileCard, https 면 이름·크기 + 「열기」 · artifact.tsx — 못 푼 값의 문구 둘 「첨부를 찾을 수 없습니다」·「열 수 없는 링크입니다」, 셋이 `resolveRef` 와 같이 쓴다) ·
│  │                       modal/(ComponentModal — `triggerLabel` 버튼 + Dialog + 제출, ack 오류는 대화상자 안 · fields.tsx — 필드 7종 → 위젯, 못 읽는 입력은
│  │                       제출 때 `validity.badInput` · validate.ts — 순수 화면 검사(서버 `fieldSchema` 와 같은 경계, 코드 포인트로 센다), 칸 id 로 찾는 객체는 프로토타입 없이)
│  ├─ channels/            ChannelList(보관한 채널은 없다. 읽지 않음 — 굵게는 이름 span 의 `font-semibold` + 숨긴 글 「(안 읽음)」, 멘션 배지는 보이는 수 `aria-hidden` + 숨긴 글
│  │                       「(멘션 N개)」·「(멘션 99개 이상)」(보이는 「99+」), 보고 있는 채널(`aria-current` 와 같은 앞머리 일치)은 굵게 하지 않고 배지는 남긴다, 현황이 `ready` 가 아니면 둘 다 없다) · CreateChannelDialog(만들면 설정으로) · HomeRedirect(`/` → 첫 채널, 들어올 때 받은 목록으로만 판단) ·
│  │                       mutations(useArchiveChannel·useUnarchiveChannel — 둘째 클릭은 버리고 실패만 푼다) · archived.ts(isChannelArchived(`Boolean(archivedAt)`) · applyChannel(상세·사이드바 목록·보관 목록
│  │                       캐시 셋을 한곳에서 — wire channel.updated 와 보관·해제 응답) · refreshArchivedChannel(409 CHANNEL_ARCHIVED 뒤 다시 받기) · ChannelArchivedContext — 채널 화면이 아래(메시지 목록·카드·
│  │                       오른쪽 패널)에 보관 여부를 내려 준다) · ArchivedNotice.tsx(보관한 채널의 작성기 자리 「보관된 채널입니다.」 + admin 이상 「보관 해제」 — 「보관 해제」 단추는 이 자리 하나)
│  ├─ reads/               읽지 않음 — 현황은 대화(세션)마다(`byConversation`), 사이드바 한 줄은 useChannelUnread 가 그 채널 세션을 합치고(굵게 = 하나라도, 배지 = 합을 99 에서), 세션 목록 줄은
│  │                       useConversationUnread(그 세션 값만 고른다 — 다시 그리기가 그 줄에 갇힌다), 접힌 세션 그룹의 점은 useAnyConversationUnread(멘션만 남은 세션도 센다). useUnread.ts(Zustand — 스냅숏을 통째로 갈아 끼우고 그 뒤는 activity·서버 read 로 더해 간다. 스냅숏 요청이 나가 있는 동안 온 activity·read 는
│  │                       받은 때의 문맥과 함께 버퍼에 모았다가 스냅숏 위에 다시 얹는다(seq ≤ latestSeq 는 버림). 항목을 새로 만드는 것은 사이드바 목록(보관 아님)의 채널만 — 보관한 채널에
│  │                       0 항목이 생기면 보관 해제 뒤 구분선이 채널 맨 앞에 그어진다. 내 글·같은 seq 두 번·「보고 있는 채널 + 끝 보임」은 더하지 않는다, 스레드 답글은 굵게 하지 않고 멘션만 센다,
│  │                       배지는 MENTIONS_MAX(99)에서 멈춘다, 서버 read 는 lastReadSeq 를 올리고 굵게·배지를 지운다. useChannelUnread(`ready` 가 아니면 null)·setViewingAtEnd·isViewingAtEnd·
│  │                       needsResync — 보관 상태가 현황과 어긋나거나 요청이 나가 있으면 다시 받는다) ·
│  │                       readSender.ts(createReadSender — 세션마다 첫 요청부터 1초 모아 가장 큰 seq 하나로 `conversation.read`, 서버가 저장했다고 답한 위치 이하는 보내지 않는다, 실패는 버리고
│  │                       다음 요청이 다시 보낸다 — `docs/guides/docker-deploy.md` 「운영 화면」 레이트리밋 표의 conversation.read 줄이 같은 규칙을 가르친다 · useReadAtEnd — 끝이 보이고 탭이 보이고 연결돼
│  │                       있으면 타임라인 lastSeq 를 요청, 끝 보임을 activity 처리에 알린다) · entryRead.ts(captureEntryRead — 세션에 들어갈 때의 읽음 위치, 현황이 `ready` 가 아니거나 그 세션 항목이
│  │                       없으면 undefined(구분선 없음))
│  ├─ grouping/            이름 붙인 묶음의 공용 코드 — 사이드바 개인 섹션(sidebar/)과 세션 고정·그룹(conversations/)이 함께 쓴다. groups.ts(순수 — moveItem·addGroup·patchGroup·removeGroup·moveGroup·dropIndex) ·
│  │                       layoutSync.ts(createLayoutSync — 배치 하나의 저장. 지금 배치에 바꿈을 적용해 낙관적으로 그리고 PUT, 한 배치의 저장은 하나씩 나간다, 실패면 서버가 아는 마지막 배치로 되돌리고 토스트,
│  │                       저장·끌기 중 온 다른 탭의 배치는 끝난 뒤 그린다, 세션이 끝나면 상태를 비운다. 같은 배치를 만지는 자리는 한 sync 를 함께 쓴다) · dnd.tsx(@dnd-kit — GroupDndProvider, 마우스 6px·터치 300ms·
│  │                       키보드 스페이스, 한국어 안내, 손을 따라가는 DragOverlay. 손잡이는 자기 안에서 난 이벤트만 듣는다 — 메뉴·대화상자에서 끌기가 시작되지 않게) ·
│  │                       GroupHeader.tsx(접기·「⋯」·이름 대화상자 GroupNameDialog — `roomy` 면 터치 화면에서 44px)
│  ├─ sidebar/             사이드바 개인 섹션. 저장·끌기·머리는 grouping/ 을 쓴다. layout.ts(순수 — moveItem·addSection·renameSection·removeSection·moveSection·setCollapsed·sectionedIds·sectionOf) · queries.ts(GET·PUT
│  │                       `/me/sidebar`, useUpdateSidebar·holdSidebar, wire `me.sidebar` 는 receiveSidebar) · SidebarSections.tsx(섹션들 — 줄은 ChannelList 의 ChannelLink·
│  │                       DmSection 의 DmLink·DirectRow 를 그대로, 지금 목록에 없는 id(보관 등)는 그리지 않는다, 접힌 섹션의 안 읽음 점, 「섹션 만들기」) · SectionHeader.tsx(공용 머리에 사이드바의 저장을 물린다) ·
│  │                       MoveToSectionMenu.tsx(줄의 「⋯」 「섹션으로 옮기기」 · SidebarRow — 기본 두 절과 섹션이 함께 쓰는 줄 틀) · dnd.tsx(SidebarDndProvider,
│  │                       놓을 자리 계산 dropChange). 기본 두 절(ChannelList·DmSection)은 섹션에 든 id 를 빼고 그린다
│  ├─ reactions/           리액션. ReactionPicker.tsx(「반응 추가」 버튼 + 메뉴의 8개 한 줄 — ↑·↓·Home·End·Enter·Esc·초점 복귀는 ui, ←·→ 는 moveAcross, 끝에서 멈춤.
│  │                       메시지 행 동작 줄에 「스레드에서 답하기」와 같은 보임 규칙(`group-hover`·`group-focus-within`, `(hover: none)` 이면 늘), 열린 동안 `data-[state=open]` 으로 붙든다) ·
│  │                       ReactionChips.tsx(`👍 3` — 내 것은 `aria-pressed`, 툴팁은 사람 목록으로 「@mia, @owner」·비활성은 「@핸들 (비활성)」, 보관한 채널은 `aria-disabled` + 누름 무시 —
│  │                       `disabled` 면 초점을 못 받아 키보드로 툴팁을 못 본다) · useSetReaction.ts(낙관적 갱신 → wire `reaction.set`. 나가 있는 요청은 (메시지, 이모지)마다 QueryClient 별 모듈 상태 —
│  │                       같은 메시지를 그리는 행이 둘이거나 다시 마운트돼도 한 줄로 센다. 마지막 요청만 실패를 되돌리고, 되돌리는 값은 「반대로」가 아니라 이 탭이 서버에게서 마지막으로 들은 내 표
│  │                       (첫 요청 직전 캐시 → 성공한 ack → 그동안 받은 message.updated). 채널 캐시는 있을 때만, 루트면 스레드 캐시도 고친다. CHANNEL_ARCHIVED 면 보관 토스트·채널 다시 받기,
│  │                       그 밖은 「반응을 저장하지 못했습니다」). 테스트의 메뉴 열기는 키보드로 — 까닭은 reactions.test.tsx 의 openPicker 주석
│  ├─ directs/             사람 1:1·그룹 DM. usePersonDm.ts(사람 프로필·참여자 목록이 함께 쓰는 1:1 열기와 그 조건)·queries.ts(useDirects — `GET /directs`, 에이전트 DM 목록과 같은 무효화·DIRECT_PICK_MAX)·NewMessageDialog.tsx(사이드바 「+」 「새 메시지」 —
│  │                       사람·에이전트를 여럿, 에이전트 하나만이면 `/dm/<id>`, 그 밖은 `POST /directs` 뒤 `/c/<id>`)·DirectRow.tsx(사이드바 줄 — 1:1·그룹 꼴)·DirectHeader.tsx(머리 — 참여자 대화상자).
│  │                       채널 화면이 `channel.kind === "direct"` 면 DM 꼴(한 줄기면 세션 목록 없이 그 대화, `DirectSummary.sessions` 로 가른다)
│  ├─ dms/                 에이전트 DM. queries.ts(useDms — `GET /dms`, `staleTime: Infinity` + 이벤트 무효화 invalidateDms·bumpDm, useDm·canOpenDm(서버 판정 흉내 — 숨기기는 편의)·
│  │                       DM_READ_ONLY_TEXT(사유 셋의 문구))·DmSection.tsx(사이드바 「다이렉트 메시지」 절 — 에이전트 DM·사람 DM 을 합친 한 목록(directs/queries.ts mergeDmEntries), 글 있는 것 + 지금 연 것, 「+」 는 directs 의 「새 메시지」)·DmRedirect.tsx(`/dm/<에이전트 id>`
│  │                       → `POST /dms` → 그 채널 주소로, 403·404 안내)·DmHeader.tsx(에이전트 이름·제공자·러너 라벨, 세션 제목·닫기, 「이 DM 의 지시」 대화상자, 「새 세션」, 「활동」)·
│  │                       DmNotices.tsx(작성기 자리의 읽기 전용 사유 줄 — 초점 규칙은 ClosedNotice 와 같다)·context.ts. 채널 화면이 `channel.kind === "dm"` 이면 DM 꼴(세션 목록 날짜 묶음
│  │                       `conversations/dateGroups.ts` — 브라우저 시간대, 스레드·설정 패널·@ 후보 없음)
│  ├─ conversations/       채널 세션. ConversationList.tsx(세션 목록 칸·좁은 화면 시트 — 「열림」·「닫힘」, 제목 검색은 서버 q, 「더 보기」, 줄마다 읽지 않음 점·멘션 배지)·
│  │                       세션 고정과 그룹: sessionLayout.ts(순수 — pinSession·moveToGroup·toRest·dropSession, 화면 묶음 arrangeSessions — 열린 세션은 고정·그룹·나머지 가운데 어딘가에 꼭 있다)·sessionLayoutQueries.ts(GET·PUT
│  │                       `/channels/:id/session-layout`, 저장 상태는 채널마다 따로, wire 는 receiveSessionLayout, 목록 칸이 채널을 떠나면 낡게 두는 useSessionLayoutLease)·SessionGroups.tsx(묶음 그리기와 끌기, 「＋ 그룹」)·
│  │                       SessionRowMenu.tsx(줄의 「⋯」)·useFillRest.ts(「나머지」가 10개보다 적으면 다음 쪽을 저절로, 다섯 쪽까지) · ConversationTitle.tsx
│  │                       (머리의 세션 제목 — 권한이 있으면 「세션 이름 바꾸기」 대화상자, 「세션 닫기」 확인)·ClosedNotice.tsx(작성기 자리 「닫힌 세션입니다」·「다시 열기」, 「세션 관리자만」 정책의
│  │                       새 세션 창 안내 CannotCreateNotice)·closed.ts(지금 세션이 닫혔는가 — 목록·카드·스레드 패널에 내린다)·permissions.ts(서버 auth/policies.ts 의 세션 쪽 판정을 흉내 — 숨기기는 편의)·agentSettings.ts(상태 줄의 쿼리·PATCH·wire 갈아 끼우기 — 키는 대화·스레드마다, 스레드 키는 값만 바꾸고 컨텍스트 % 는 둔다)·
│  │                       invitedAgents.ts(세션에 초대한 에이전트 — 쿼리·초대·내보내기·wire `conversation.agents` 갈아 끼우기, 키는 대화마다라 다른 세션에는 없다. 머리 app/layout/ChannelHeader.tsx 의 「초대됨」·
│  │                       「세션에서 내보내기」, 작성기 @ 후보, 상태 줄이 쓴다)·InviteAgentDialog.tsx(머리의 「에이전트 초대」 — 그 채널에 없고 보관되지 않은 에이전트)·
│  │                       cache.ts(`qk.conversation`·`qk.conversationList` 캐시, noteConversationActivity — 목록 순서는 message.created 로 올린다, 시스템 메시지는 아니다)·queries.ts·mutations.ts
│  ├─ messages/            채널 화면은 `/c/<ch>/s/<conv>` 아래(설정·활동·`t/<root>`), `/c/<ch>` 는 ChannelRedirect.tsx 가 최근 열린 세션 또는 `/s/new` 로 넘긴다(목록을 받을 수 없으면 오프라인 사본의 최근 세션 —
│  │                       4xx 는 사본으로 가리지 않는다, 로딩·없음·오프라인 화면은 ChannelStatus.tsx). ChannelPage.tsx — 머리·세션 목록·그 세션의 MessageList·작성기(닫힌 세션·만들 수 없는 새 세션 창은 숨긴다 — 언마운트하지 않아 세션마다의 초안이 남는다).
│  │                       timeline.ts(입장·과거·upsert·낙관적 교체·빈틈 · 떨어진 창 `hasNewer` — around 로 갈아 끼운 창에는 창 안(가장 새 항목의 seq 이하)과 가진 것만 넣고
│  │                       `lastSeq` 만 올린다, lastSeq 는 내려가지 않는다)·groupRows.ts(날짜 구분선·묶음·「새 메시지」 구분선 행 — entryReadSeq 뒤 첫 남의 최상위 normal 메시지 앞(날짜 구분선 뒤)에 한 번,
│  │                       자리가 불러온 목록 안에서 정해졌을 때만(`!hasOlder` 이거나 맨 앞이 entryReadSeq + 1 이하 — 아니면 배너가 맡는다. 맨 위 구분선은 과거 페이지를 붙일 때 스크롤 기준 행이 되어 화면이 튄다))·useTimeline(timelineQuery — 세션 첫 페이지는 채널 구독 커서가 선 뒤 대화 REST, 새 세션 창은 빈 타임라인·스레드 threadQuery)·useOlderPages·useAuthors(작성자·사람 멘션은 사람 목록으로 — 비활성 멤버는 이름 그대로 + 「비활성」 배지, 멘션 칩은 `@핸들` + DeactivatedTag. 자동화 작성자는 캐시만 읽어
│  │                       admin 이상 「⚙ 자동화 · <이름>」·목록에 없으면 「⚙ 지운 자동화」·member 와 목록 전 「⚙ 자동화」 — 받기는 features/automations useLoadAutomationAuthors 가 MessageItem·SearchResults 에서),
│  │                       결과로 가기 jump.ts(jumpToSeq — around 로 갈아 끼우기·loadNewer 아래로 이어 받기·loadLatest 최신으로·jumpToFirstRootAfter — 읽음 위치 뒤 첫 루트를 `afterSeq` `limit 1` 로 찾아
│  │                       그 seq 를 around 로, 루트가 없으면 최신으로. 읽음 위치 + 1 을 바로 around 로 주지 않는 까닭은 그 함수 머리 주석)·jumpTarget.ts(목표 zustand 스토어 — URL 에 두지 않는다, 강조 2초)·
│  │                       useJump(구독 응답 뒤(`lastSeq > 0`)에만 around, 목표 행으로 스크롤·강조)·useNewerPages(떨어진 창의 아래 끝에서 다음 쪽),
│  │                       MessageList.tsx(TanStack Virtual, 빈 보관 채널은 「메시지가 없습니다.」(멘션 권유 없음), 「안 읽은 메시지가 더 있어요」 배너는 옛 쪽이 남았을 때(`hasOlder`)만 — seq 를 세션들이 같이 써 다 불러온 세션도 가장 옛 seq 앞에 빈틈이 있다, 끝 붙기·「새 메시지」 칩 — 기준은 가진 마지막 메시지의 seq(구분선에서 열면 entryReadSeq), 떨어진 창이면 「최신 메시지로」·`followOnAppend` 끔·보내는 중 항목이 생기면 먼저 최신으로(loadLatest), `threadRootId` 면 영역 이름
│  │                       「스레드 메시지」에 칩·메뉴 없음. 채널 목록은 끝이 보이면 읽음을 보낸다 — 끝 보임 = `stuck && !hasNewer && !jump.pending && !entryHold`(stuck 의 처음 값은 스크롤 전 값이라 떨어진 창·결과로 가기 목표를 빼고,
│  │                       안 읽은 채널은 처음 위치를 정하기 전·낡은 캐시를 이어 받는 동안 읽음을 붙잡는다)
│  │                       그리고 좁은 화면 패널 시트가 덮지 않음(`covered`). 처음 위치 — entryReadSeq 가 0 보다 크고 「새 메시지」 행이 받은 행 안이면
│  │                       그 행이 위에서 `UNREAD_CONTEXT_PX` 아래에 오게 처음 한 번 연다(끝에 붙지 않았으므로 읽음은 끝까지 내리거나 칩을 눌러야 간다 —
│  │                       구분선과 끝이 한 화면이면 곧바로), 행 밖이면 끝 + 배너, 행이 없거나 entryReadSeq 가 0(새 멤버)이면 끝. 마운트 때 캐시가 있고
│  │                       서버가 아는 최신 seq(스냅숏 seenSeq)가 가진 lastSeq 보다 크면 이어 받기가 거기 닿을 때까지 읽음을 붙잡고 끝 따라가기를 끄며,
│  │                       행이 생기면 내려앉고 다 받으면 다시 겨눠 끝 보임을 잰다(그 사이 손을 대면 겨누지 않고 그 자리에서, 칩·보내기로 끝에 갔으면 다 받은 뒤 끝으로, 5초가 지나면 가진 것으로).
│  │                       「새 메시지」 구분선(`role="separator"`, 이름 「새 메시지」)과 페이지 밖 배너 「안 읽은 메시지가 더 있어요 · 처음 안 읽은 곳으로」 —
│  │                       entryReadSeq + 1 이 불러온 가장 옛 seq 보다 앞이고 구독 응답 뒤(`lastSeq > 0`)일 때, 누르면 jumpToFirstRootAfter 뒤 구분선 행으로 한 번 이동(받은 창에 없으면 이동을 거둔다),
│  │                       루트가 없으면 끝으로, 실패면 reportPageError 이고 배너는 남는다. 한 번 누르면 그 채널을 떠날 때까지 다시 뜨지 않는다), MessageItem(루트 아래 ThreadChip·「스레드에서 답하기」, normal 메시지면 반응 칩과 「반응 추가」 — 보관한 채널은 「반응 추가」 없음)·MessageBody(Streamdown, 원시 HTML 끔,
│  │                       단일 개행 → br, 마크다운 이미지는 링크로, 확정 본문만 코드 하이라이트 — codeHighlight.ts(Streamdown 플러그인·언어 목록과 별칭·칠한 결과의 캐시, 실패는 페이지 수명 동안 칠하지 않음)·codeWorkerClient.ts(워커에 하나씩 맡기고 시간이 넘으면 새로 띄움)·codeWorker.ts(워커)·inlineCodeWorker.ts(시험용 — jsdom 에 Worker 가 없다)·
│  │                       shikiEngine.ts(워커 안의 shiki 엔진 — 밝음·어두움 github 테마, 바탕은 앱 토큰)·MermaidBlock.tsx(그림·코드 바꿔 보기·실패 문구)·mermaid.ts(한 줄로 세워 그리기·제한 시간)·mermaidFrame.ts·mermaidDraw.ts(가둔 틀)·
│  │                       mermaidStuck.ts(화면을 멈춘 원문의 표시 — localStorage, 원문 대신 해시))·copyText.tsx(「글 복사」·클립보드가 막히면 뜨는 선택된 칸)·MentionChip·mentionMarkdown·SystemCard(MessageItem 과 SystemCard 의 components 는 `features/components` 의 `<Components>` 가 그린다)·
│  │                       PendingItem(보내는 중 첨부는 서버 경로로, 크게 보기 없음, 사유 rate_limited 면 rateLimited.ts 의 「너무 빠르게 보내고 있습니다 — 잠시 뒤 다시」, channel_archived 면 「보관된 채널입니다」·「다시 보내기」 없이 「삭제」만)·pendingActions·MessageErrorBoundary,
│  │                       SystemCard 의 run_limit 은 admin 이상에게만 링크 — scope workspace 면 「운영에서 한도 바꾸기」, channel 이면 「채널 설정에서 한도 바꾸기」, 모르는 kind 는 정보 모양, ChannelPage.tsx(채널 확인 뒤에만 안을 그린다, 확인되면 touchRecentChannel. 보관한 채널이면 작성기 대신 ArchivedNotice, 아래에 ChannelArchivedContext.
│  │                       채널 id 가 바뀔 때마다 captureEntryRead 로 entryReadSeq 를 한 번 잡는다 — 채널을 옮겨도 이 페이지는 다시 마운트되지 않아 렌더 중에 다시 잡는다.
│  │                       좁은 화면에서 오른쪽 패널(스레드·활동·설정)이 열려 있으면 `covered` — 시트가 타임라인을 덮으므로 채널 읽음을 보내지 않는다).
│  │                       MessageItem 은 본문이 비면 본문을 그리지 않고, 본문 아래 `MessageAttachments` → components 카드 → 반응 칩 순으로 그린다
│  ├─ automations/         자동화 `/settings/automations` — admin 이상(아니면 자동화 API 를 부르지 않고 「권한이 없습니다 — 자동화는 관리자만 볼 수 있습니다.」).
│  │                       AutomationsPage.tsx(목록 — 이름·종류·꺼짐·#채널(보관 채널은 보관 목록에서)·반복 + 「다음 실행」(워크스페이스 시간대 — useOpsStatus 의 timeZone)·웹훅 `…/hooks/whk_<앞 6자>…`·
│  │                       마지막 실행 + 결과·경고 줄·켜기 스위치·「지금 실행」·수정·삭제. 삭제 확인은 공용 ConfirmDialog 하나 — 취소·Esc 는 누른 「삭제」로, 삭제 뒤는 다음 줄 → 앞 줄 「삭제」 → 「만들기」) ·
│  │                       AutomationDialog.tsx(만들기·수정 — 종류는 만들 때만, 예약 칸은 반복·요일·시각, 매시간이면 분. 웹훅이면 만든 직후와 「주소 다시 만들기」 뒤 URL 을 한 번 — 원문은 이 컴포넌트
│  │                       상태에만, 보내는 중·URL 이 보이는 동안 닫지 않는다. 수정 PATCH 는 칸을 다 보내고 보관된 지금 채널은 「#<이름> (보관됨)」 선택지로 남긴다. 이름 409 는 이름 칸) ·
│  │                       MentionTextarea.tsx(문구 칸 — textarea + 작성기의 mentionCandidates·MentionList, 평문 `@핸들` 을 넣는다(PA1 — Tiptap 이면 저장 마크다운이 이스케이프로 바뀐다), Esc 는 후보만) ·
│  │                       WebhookUrlOnce.tsx(IssuedLink noun 「주소」) · queries.ts(automationsQuery silent·useAutomations·useCachedAutomations·useLoadAutomationAuthors — 자동화 글이 보일 때만·admin 이상만,
│  │                       받아 둔 목록이 그 글보다 먼저면 한 번 다시 받는다) · mutations.ts(만들기·재발급은 원문을 onIssued 로만(뮤테이션 결과는 원문 없는 줄, gcTime 0)·수정·삭제·
│  │                       「지금 실행」 — 행마다 훅, 요청 중 그 자동화 버튼만 잠그고 같은 틱 두 번째 클릭은 ref 로 거른다, 성공 토스트 「「<이름>」을 게시했습니다」) · copy.ts(반복 설명·경고 줄 조사·결과 이름·formatAt)
│  ├─ ops/                 Phase 3 ③. 운영 화면 `/settings/operations` — admin 이상(member·role 없는 옛 me 는 ops API 를 부르지 않고 「권한이 없습니다」).
│  │                       OpsPage.tsx(섹션 넷 — 상태를 30초마다 다시 받는 것은 이 화면만(OPS_STATUS_POLL_MS, 탭이 가려지면 쉰다)) ·
│  │                       StatusCard.tsx(켜진 Gateway 마다 Gateway·플러그인·Gateway 버전 세 줄(줄 이름에 Gateway 이름, 꺼진 Gateway 는 줄 없음, drift 면 「저장소가 검증한 버전(<핀>)과 다릅니다」)·디스크·직전 종료·서버·DB, 문제가 있는 줄만 `data-problem` 강조 + sr-only 「문제:」.
│  │                       연결 줄은 wire 가 connected 이고 어댑터 캐시가 있으면 `useAdapterStatus`(배너·사이드바 연결 상태와 같은 캐시), 아니면 ops/status 값) ·
│  │                       RunsTable.tsx(「오늘 / 7일」, 채널별·에이전트별 런·실패·중지·차단, 채널 이름은 채널 링크. usageTrusted 가 false 면 「토큰·금액은 측정 불가 — … (ADR 0005)」 한 줄,
│  │                       768px 미만은 표 대신 카드 목록) ·
│  │                       LimitForm.tsx(워크스페이스 일일 상한 — 빈칸 null(무제한), 1~10000 정수 아니면 보내지 않음, 오늘 사용량 막대 또는 「오늘 n회 · 무제한」, 「오늘 워크스페이스 상한으로 막힌 런 n회」,
│  │                       채널별 한도는 각 채널 설정 「릴레이 정책」이라는 안내 문장) ·
│  │                       EventList.tsx(심각도 필터·「모두 확인」·「더 보기」(useInfiniteQuery), 확인 안 한 줄 굵게·확인한 줄 흐리게, 모르는 severity 는 정보 아이콘·원문 라벨) ·
│  │                       copy.ts(kind → 고정 문구 — 모르는 kind 는 「알 수 없는 사건 (kind)」, 런 한도는 「(워크스페이스)」·「(#채널 이름)」·「(채널)」, 끊김은 「(지금도)」 또는 detail.downMs 로
│  │                       「(n분 동안)」, 「×n」, 시각은 끊김이면 끊긴 때(firstAt − detail.thresholdMs) 아니면 lastAt) ·
│  │                       TimeZoneForm.tsx(「시간대」 섹션 — 선택지 timeZoneOptions = UTC + 브라우저 `Intl.supportedValuesOf("timeZone")`(그 목록에 UTC·Etc/GMT-9 가 없다) + 지금 값(목록에 없어도 맨 앞),
│  │                       오프셋 꼴은 만들지 않는다. 저장은 시간대만 보내고 응답의 정규형을 opsStatus 캐시에, 자동화 목록 무효화) · 자동화 사건 문구 「자동화 예약을 놓쳐 건너뜀」·「자동화 실행 실패 (CODE)」는 copy.ts ·
│  │                       queries.ts(useOpsStatus({ poll, enabled })·useOpsRuns·useOpsEvents) · mutations.ts(useAckEvents — 성공하면 status·목록을 다시 받는다(0 으로 덮지 않는다), useSaveRunLimit·useSaveTimeZone — PATCH 응답은 OpsSettings 전체).
│  │                       ops 쿼리는 오프라인 사본(`pwa/persist.ts`)에서 먼저 뺀다
│  ├─ runs/                runStore.ts(Zustand, seq 중복 제거·재생. 런의 스레드 소속 = run.state.threadRootId 1순위, 없으면 RUN_STARTED.sessionKey 를 parseDodokSessionKey 로 —
│  │                       런 id → 루트는 remove 뒤에도 남겨 확정 승인 카드가 채널로 새지 않게, selectScopeRuns(ch, root?) 로 버블·`/stop` 을 가른다)·bubblePhase.ts(상태 → 버블 모양)·
│  │                       StreamingBubble.tsx·BubbleOrigin.tsx(버블 머리 아래 부른 글 한 줄)·useChannelBubbles(범위별 — 끝난 런은 그 범위를 볼 때만 지운다)·abortError
│  ├─ connections/         「연결」 탭 `/settings/connection`(연결 탭 통합 스펙 2026-11-02) — 누구나. ConnectionsLayout.tsx(넓은 화면 트리 칸 | 상세 `Outlet`(`#connection-detail-scroll`), 좁은 화면 한 칸씩 —
│  │                       상세의 「← 연결」은 설정 셸 머리 BackLink 가 단다) · tree.ts(buildConnectionTree — 순수 함수, 역할마다 모르는 칸은 null) · useConnectionTree.ts(역할마다 부를 수 있는 API 만 —
│  │                       member: 에이전트 + wire Gateway, admin: + `GET /runners`·러너마다 프로젝트, owner: + `GET /setup/status`) · ConnectionTreeList.tsx(줄 = 링크, 「연결 없음」·접힌 「삭제된 에이전트 N」) ·
│  │                       GatewayDetail·RunnerDetail·ProjectDetail(admin 이상)·AgentDetail·NewConnection(owner) — 상세 주소마다, 없는 id 는 NotFoundDetail 「이 연결을 찾을 수 없습니다」 ·
│  │                       DetailHeader(h1 — 트리 줄을 눌러 오면 초점) · context.ts(트리 머리 라이브 영역·초점 돌려주기)
│  ├─ composer/            AgentSettingsBar.tsx(작성기 위 러너 에이전트 상태 줄 — 에이전트마다 칩 셋·컨텍스트 게이지, 넷 이상이면 접힘, 새 세션 창이면 시작값 + 화면에서 바꾼 값(Composer 가 쥐고 첫 글의
│  │                       agentSettings 로 — useSendMessage `composerAgentSettings` 표가 「다시 보내기」에 같은 값을 싣는다)) · useComposerFold.ts(좁은 화면의 빈 작성기를 한 줄로 접을지 — 누르고 있는 동안은 접기를 미룬다) · AgentSettingChips.tsx(모델·노력치·권한 칩 — 고르면 바로 저장, 모델은 러너가 알린 목록(없으면 고정 목록)·「직접 입력」, 노력치는 그 모델의 단계(빈 목록이면 「기본」만, 범위 밖 값은 ⚠),
│  │                       권한은 주인·admin 이 아니면 acceptEdits 막힘·러너 상한 위 막힘. 노력치 화면 이름은 features/conversations/agentSettings.ts `EFFORT_LABEL`) · ContextGauge.tsx(원·퍼센트, 호버·초점에 `사용/창`·항목별 창 비율 — 옛 러너 런은 `사용/창` 한 줄) ·
│  │                       Composer.tsx(Tiptap — `/stop` 은 그 세션(스레드 작성기면 그 스레드)의 런만, `/new` 는 명령이 아니다. 새 세션 창에서 첫 ack 뒤 그 세션으로 넘어가면 초안·첨부를 들고 간다 —
│  │                       `useSendMessage` 의 settleNew 가 남기는 표 `["composerSettled"]`, 메인 작성기가 `new` 를 떠날 때 지운다) · mentions·MentionList(@ 후보 = 채널 에이전트 + 사람 전원(membership 없는 사람·비활성 멤버 제외)) · serialize.ts(→ `<@a:id>` 토큰 bodyMd, 줄 머리 이스케이프) ·
│  │                       submitKeys(Enter 전송·IME) · brokenHangul·hangul(웹 프로세스가 늦어 풀린 첫 음절을 다시 모은다 — MessageEditor 도 쓴다) · slash.ts(`/stop`) · useSendMessage(channelId, conversationId, threadRootId? — conversationId 가 NEW_CONVERSATION("new")이면 newConversation 으로 보내고 ack 의 세션 주소로 바꿔 간다, 같은 틱의 둘째 글은 그 세션으로(「만드는 중」 표지 `composerCreating` — 결과 불명(TIMEOUT)인 첫 글은 그 항목이 `/s/new` 창에 있을 때만 같은 clientMsgId 로 다시 보낸다), ack·10s 타임아웃 → failed, ack RATE_LIMITED 면 사유 rate_limited, CHANNEL_ARCHIVED 면 사유 channel_archived(토스트 없이)·채널 다시 받기, CONVERSATION_CLOSED 면 사유 conversation_closed(「다시 보내기」 없음)·세션 다시 받기, FORBIDDEN 이면 「다시 보내기」 없음, 첨부 id 를 싣고 재시도도 같은 clientMsgId·id.
│  │                       `threadRootId` 면 루트를 싣고 보내는 중·확정은 스레드 캐시에) · useTyping·TypingIndicator(스레드 작성기는 typing 을 보내지 않는다 — wire Typing 이 세션 단위) ·
│  │                       PendingAttachments.tsx(「첨부할 파일」 칩 — 사진은 미리보기(서버가 file 로 판별하거나 못 그리면 파일 칩), 그 밖은 아이콘·크기, 칩에서 여는 창 둘은 `usePendingViews`, 진행 막대·사유·「<이름> 빼기」, 빼면 초점을 옆 칩·「파일 첨부」로). Composer 는 「파일 첨부」 버튼(accept 없음)·붙여넣기·
│  │                       작성기 상자 전체의 끌어다 놓기로 칩을 넣고, 올리기가 끝나야 보낸다(사유: 끊김 → 「파일을 올리는 중입니다」 → 「올리지 못한 파일을 빼 주세요」). 놓은 폴더는 거르고 「폴더는 보낼 수 없습니다」. 글 없이 첨부만 보낼 수 있다
│  ├─ agents/              에이전트 부품 — 「연결」 탭의 에이전트 상세(features/connections AgentDetail)가 쓴다. AgentRow(`as="div"` 로 상세 본문 — 사용 토글·기본 프롬프트 — member 에게는 값만 · 러너면 RunnerLine 「<프로그램> · 러너 <라벨>」(폐기됐으면 그 러너 상세 링크와 옮기라는 안내), 주인·admin 이상이면 RunnerSessionDefaults(새 세션 시작값 요약 + 「시작값 고치기」 → RunnerAgentForm.tsx SessionDefaultsForm — 모델·effort·권한 모드(상한까지), 프로그램·프로젝트는 읽기만)) · RunnerAgentForm(프로젝트 상세의 「에이전트 만들기」 — 러너·프로젝트 고정(runnerId·projectId) → 프로그램 → 핸들·이름·지시·DM 허용(모델·권한·도구는 묻지 않는다), 폼을 연 뒤 러너가 끊기거나 폐기되거나 프로젝트가 보관되면 잠김) · DiscoverDialog(Gateway 상세의 「에이전트 가져오기」 — 그 Gateway 하나로 고정(gatewayId), 같은 Gateway·같은 id 만 숨김,
│  │                       핸들 겹침은 「이미 쓰이는 핸들입니다 — 다른 핸들을 입력하세요」) · MoveGatewayDialog(「Gateway 옮기기」 — owner, OpenClaw 줄마다) ·
│  │                       gatewaySuffix(「 · <Gateway 이름>」 — 에이전트 줄·멘션 후보·채널 설정이 같이 쓴다) · AgentRow 의 연결이 빈 줄 안내(owner 「…다른 Gateway 로 옮기세요」,
│  │                       admin·member 「…owner 가 다른 Gateway 로 옮길 때까지 답하지 못합니다」) · ManualAgentForm·handleFrom ·
│  │                       mutations(등록·수정·옮기기, useArchiveAgent·useRestoreAgent — 같은 틱 두 번은 한 요청).
│  │                       보관(삭제)·되살리기 — 「연결」 트리의 접힌 「삭제된 에이전트 N」, 그 에이전트 상세의 「되살리기」(admin 이상), 상세의 「삭제」는 ConfirmDialog
│  │                       (「에이전트 삭제」). 고르는 자리의 거름은 archived.ts isArchived(`Boolean(archivedAt)` — 보관 열 이전 오프라인 사본에는 키가 없다) 한곳 —
│  │                       멘션 후보·채널 멤버 줄·「에이전트 추가」 셀렉트·채널 머리 아바타가 쓴다. 가져오기의 archivedAgentId 항목은 「삭제됨 — 되살리기」, 직접 입력·409 AGENT_ARCHIVED 는
│  │                       id 칸 「삭제된 에이전트입니다」+「되살리기」. ArchivedTag(멘션 칩·운영 표 이름 뒤 「삭제됨」 — 보이는 글자는 aria-hidden, 스크린 리더에는 「 (삭제됨)」)
│  ├─ runners/             러너·프로젝트 부품 — 「연결」 탭의 러너 상세·프로젝트 상세(features/connections)가 쓴다(admin 이상 — 러너 API). RunnerParts.tsx(RunnerFacts — 판본·루트·프로그램 줄 ProgramLine「(평소 로그인)/(전용 로그인)」)·
│  │                       ProjectList.tsx(프로젝트 줄 — 라벨은 프로젝트 상세 링크, 확인·이름 바꾸기·옮기기·보관 — ProjectRow 를 프로젝트 상세도 쓴다, 붙은 러너가 그 루트를 안 알리면 「루트 없음」, 줄을 빼는 mutation 뒤 초점은 `.then` 에서)·
│  │                       AddProjectDialog.tsx(루트 → 둘러보기(빵 부스러기·git·truncated, 열린 동안 다시 받지 않는다)/직접 입력 → 「확인하고 추가」)·MoveProjectDialog.tsx·copy.ts(확인 실패 사유 넷 등 문구)·
│  │                       queries.ts·mutations.ts(키는 `src/api/queries.ts` 의 `qk.runners()`·`qk.runnerProjects(id)`·`qk.runnerFs(id, root, rel)`, 무효화 앞머리 `runnersAll`(wire `adapter.status` runner)·`runnerProjectsAll`(agents.changed)·`runnerFsOf`).
│  ├─ files/               파일함. FilesPanel.tsx(패널 「파일」 탭 — `/c/<채널>/s/<세션>/files`, FilesView 의 key 가 채널 id 라 옮기면 거름이 초기화) · FilesPage.tsx(사이드바 「파일」 → `/files` 전체 화면, 「대화」 고르기·줄의 「#채널 · 세션 제목」·「DM · …」) ·
│  │                       FilesView.tsx(둘이 같이 쓰는 몸 — 「전체」·「사진」·「파일」, 「이름으로 찾기」, 「올린 사람」, 사진 격자 3열(전체 화면 넓으면 6열)·파일 줄 FileCard, 「더 보기」, 빈 상태·「거름 지우기」) ·
│  │                       queries.ts(useFiles — useInfiniteQuery, 키 `[...qk.files(channelId), filters]`·전체 화면 `qk.filesAll`, 이름 입력 300ms 디바운스 — 무효화는 realtime `channel.activity` 의 그 채널 키, 다시 붙으면 `["files"]`) ·
│  │                       goToFile.ts(useGoToFile — requestJump(focus) 뒤 그 세션(답글이면 `…/t/<루트>`)으로, 패널이 닫힌다. 열린 대화상자(시트·크게 보기)가 내려간 뒤 초점 목표를 다시 건다)
│  ├─ search/              Phase 4 ①. SearchDialog.tsx(`⌘K` 대화상자 — 390px 전체 시트, 필터 채널·사람/에이전트·기간, 결과를 누르면 requestJump 뒤 그 세션(지금 세션이 아니어도)·스레드로, 닫으면 연 자리로 초점 —
│  │                       Trigger 없이 여는 대화상자라 `onOpenAutoFocus` 에서 기억한 요소로 돌려준다) · SearchResults.tsx(결과 줄에 세션 제목, 보관한 채널 결과는 「보관됨」 — 채널 이름은 그런 결과가 있을 때만 받는 보관 목록에서 · 2글자면 「2글자는 최근 90일에서 50개까지만 찾습니다」·「더 보기」 없음,
│  │                       429·오류는 대화상자 안 한 줄, 다음 쪽 실패는 받은 결과를 두고 목록 아래 한 줄, 입력이 2글자 미만이면 옛 결과를 곧바로 숨긴다) ·
│  │                       useSearch.ts(useInfiniteQuery, 디바운스 300ms, 재시도·전역 토스트 없음) · highlight.tsx(STX·ETX 스니펫 → 강조 조각) ·
│  │                       openSearch.ts(isSearchShortcut — `e.code === "KeyK"` 도 받는다(한글 입력기), otherModalOpen — 검색 표지가 없는 열린 대화상자가 있으면 ⌘K 무시) ·
│  │                       conversationNames.ts(useConversationNames — 채널 id → `#이름`·`DM · <에이전트>`·`DM · <참여자>`(+「 (그룹)」), 검색 결과와 파일함이 같이 쓴다)
│  ├─ setup/               Phase 3 ②. 연결 설정 부품(owner — setup API) — 「연결」 탭의 Gateway 상세·러너 상세·연결 추가(features/connections)가 쓴다.
│  │                       RunnerSection.tsx(InstallSteps — 러너 상세 「설치 안내」: 설치·실행·실행하면 묻는 값 · RunnerQuickStart — 러너 토큰 발급·다시 발급 대화상자의 설치·실행·서버 주소(다시 발급이면 `dodok-runner token` 하나)) · runnerConfig.ts(runnerConfigExample — 웹은 그리지 않고 서버 `setup.llms.test.ts` 가 대조에 쓴다) · RunnerTokenList.tsx(러너 상세가 그 러너의 토큰 한 줄로) ·
│  │                       GatewayCard.tsx(Gateway 상세의 섹션 — GatewayMeta 한 줄·PairingNotice·PluginStatus(설치 상자 PluginInstall — 플러그인이 없으면 펼침)·BridgeTokens(「브리지 주소」 한 줄과 복사 + 발급·목록) · 상태 배지(gatewayStateLabel: 연결됨·재연결 중·페어링 대기·꺼짐·연결 안 됨)·버튼 셋 「수정」·「끄기」/「켜기」·「삭제」
│  │                       (접근 이름 「<이름> 수정」 등 — 드롭다운 메뉴가 아니다)·주소·호스트·버전(drift 문구)·페어링 대기면 `openclaw devices approve <requestId>`,
│  │                       requestId 가 빈 문자열이면 `openclaw devices list`, 5분 넘으면 강조 · 플러그인(같은 빌드 문구 넷) · 이 Gateway 의 브리지 토큰(TokenList·IssueTokenDialog),
│  │                       활성 토큰 0 이면 「쓸 수 있는 토큰이 없습니다 — 발급하세요」) ·
│  │                       GatewayForm.tsx(추가·수정 대화상자 — 이름·주소·토큰(수정이면 「바꾸려면 입력」), 서버 400·409 를 칸 오류로, 문구는 고정(스키마 문구를 보이지 않는다)) ·
│  │                       DeleteGatewayConfirm.tsx(상세 안 한 번 더 확인 — 에이전트 수·토큰 수를 다 받기 전에는 지울 수 없다) ·
│  │                       sections.tsx(Section · CopyBlock — 기본은 줄 구조를 지키고 제 상자 안에서 가로 스크롤, `wrap` 이면 아무 글자에서나 줄바꿈(토큰), 래퍼 min-w-0 ·
│  │                       PluginInstall — 「새 토큰 발급」의 설치 명령을 가리키는 안내 한 줄, 파일이 없으면 PACK_COMMAND ·
│  │                       pluginInstallCommand — 발급 대화상자의 한 줄(맨 앞 공백 · `(set -o pipefail; curl -fsS <오리진>/api/v1/setup/plugin-install.sh | DODOK_BRIDGE_TOKEN='…' bash)` — 받기 실패면 0 이 아닌 끝 코드),
│  │                       `connection.test.tsx` 가 `docs/guides/docker-deploy.md` 의 예시 줄과 대조한다) ·
│  │                       IssueTokenDialog.tsx(라벨 → 발급 → 원문·설치 명령 한 줄 한 번(서버에 파일이 없으면 PACK_COMMAND). 원문은 컴포넌트 상태에만 — 「복사했습니다」로만 닫히고, 그동안 라우트 이동은 useBlocker 로 한 번 더 묻고
│  │                       탭 닫기·새로고침은 beforeunload. 막힌 채 언마운트되면 이동을 이어 보낸다. 원문 바로 아래 「AI 에게 맡기기」 한 줄과 「복사」 — 원문과 같은 규칙) ·
│  │                       llms.ts(llmsHandoffLine — 「<오리진>/llms.txt 문서를 읽고 ‘<절 제목>’ 절에 따라 …」 한 줄, 절 제목은 서버 llms.ts 와 `setup.llms.test.ts` 가 대조 ·
│  │                       publicOriginOf — 브리지 공개 주소 → 공개 오리진) ·
│  │                       TokenList.tsx(라벨·`dbt_` + 앞 6자·만든 때·마지막 사용·「지금 접속 중」·폐기됨·「이제 폐기해도 됩니다」, 폐기는
│  │                       ConfirmDialog — 접속 중이면 경고, 마지막 활성 토큰이면 `escalated` 두 번째 확인(600ms 무장), 폐기 뒤 초점은 아래 줄 「폐기」 또는 「새 토큰 발급」) ·
│  │                       queries.ts(setupStatus·bridgeTokens(Gateway 마다) — `setup.status` wire 가 상태를 덮는다) · mutations.ts(Gateway 추가·수정·삭제, 발급은 결과를 뮤테이션 캐시에 두지 않고 콜백으로만(gcTime 0),
│  │                       폐기, 러너 tgz 받기는 fetch → blob — 404·409 를 문구로. 플러그인 tgz 는 웹이 받지 않는다). setup 쿼리는 오프라인 사본(`pwa/persist.ts`)에서 먼저 뺀다
│  ├─ threads/             Phase 4 ①. ThreadPanel.tsx(`/c/$channelId/s/$conversationId/t/$rootId` — 오른쪽 패널의 스레드 탭·좁은 화면 시트, MessageList 를 `threadRootId` 로 재사용(버블·카드·첨부·승인 행 그대로),
│  │                       스레드 작성기(보관한 채널·닫힌 세션이면 없다 — 닫힌 세션은 안내), 404·VALIDATION 이면 「스레드를 찾을 수 없습니다」, 답글 결과면 첫 페이지 뒤 around 로 갈아 끼운다) ·
│  │                       ThreadChip.tsx(루트 아래 「답글 N · 마지막 시각 · 에이전트 아바타」와 「스레드에서 답하기」 — 둘 다 라우터 Link) ·
│  │                       queries.ts(스레드 REST·threadQuery(`withThreadEdits` 안에서 받는다)·touchRecentThread·threadRootOf(답글이면 그 루트)·isThreadMissing) ·
│  │                       threadOpener.ts(스레드를 연 자리 — 칩·「스레드에서 답하기」가 누른 요소를 적고 PanelTabs 가 닫을 때 돌려준다)
│  ├─ settings-shell/      `/settings` 레이아웃 라우트(SettingsLayout — 넓은 화면은 왼쪽 탭 목록 고정 + 내용 칸 `#settings-scroll` 만 스크롤, 좁은 화면은 `/settings` 가 탭 목록 페이지
│  │                       (SettingsIndex — 넓은 화면이면 「내 계정」으로 replace)이고 탭 페이지는 위에 붙는 머리에 메뉴 단추 + 「← 설정」 — 탭 페이지는 메뉴 단추를 그리지 않는다) ·
│  │                       tabs.ts(SETTINGS_TABS — 경로·이름·아이콘·역할별 보임: 내 계정·알림·연결·채널 누구나, 자동화·멤버·운영 admin 이상. 숨은 탭은 직접 주소로 가도 목록에 없다 —
│  │                       내용 자리가 「권한이 없습니다」) · SettingsNav.tsx(`nav aria-label="설정"`, 지금 탭 `aria-current="page"`, 운영 탭 배지) · OpsBadge.tsx(사이드바 「설정」과 운영 탭이 같이 쓴다) ·
│  │                       focus.ts(설정 안의 이동 — 탭 목록·「← 설정」 — 뒤에만 초점을 내용 h1 로. 판정은 라우터 matches 의 그려진 화면, 제목이 늦게 붙으면 기다린다) ·
│  │                       AccountPage.tsx(표시 이름·비밀번호 바꾸기 — owner 는 비밀번호 칸 대신 `.env` 의 LOCAL_AUTH_TOKEN 안내·「로그아웃」) ·
│  │                       ChannelsPage.tsx(「설정 → 채널」 `/settings/channels` — 보관한 채널 목록(최근 보관 순, `#이름` 링크·보관한 날), 없으면 「보관된 채널이 없습니다」, admin 이상은 줄마다 「보관 해제」) ·
│  │                       NotificationsPage.tsx(이 기기의 푸시 상태 다섯(미지원·설치 필요(iOS)·거절됨·꺼짐·켜짐)·「푸시 알림 켜기」·「끄기」·실패 이유(role=alert)·「앱 설치」.
│  │                       푸시가 없는 브라우저(iOS 아님)에서 권한이 default 면 「탭이 열려 있을 때만 알림 켜기」)
│  └─ settings/            ChannelSettingsPanel(패널 셸은 `app/layout/PanelTabs` 가 맡고 여기는 안쪽만) ·
│                          BasicSection·PromptSection·SessionSection(「세션」 — 정책 「누구나」·「세션 관리자만」(고르는 즉시 저장), 세션 관리자 목록·「세션 관리자 지정」(활성 멤버 후보) — admin 이상만 바꾼다)·MembersSection·AgentMemberRow·RelayPolicySection(+relayPolicyForm)·autoRespond(채널당 하나 보장)·
│                          Section·ConfirmDialog·mutations(응답은 보낸 필드만 캐시 병합 — 늦은 응답이 wire 값을 덮지 않게).
│                          ArchiveSection(맨 아래 「채널 보관」 — admin 이상, 확인 대화상자 뒤 보관). 보관한 채널이면 패널은 편집 섹션 대신 「보관된 채널입니다.」
│                          (ArchivedSettings — 이 패널에서 보관해 초점이 body 로 떨어졌을 때만 안내로 옮긴다).
│                          member 에게는 채널 프롬프트·릴레이 정책(일일 한도 포함)·에이전트 줄의 자동 응답·오버라이드가 값만 보이고 잠긴다(「관리자만 바꿀 수 있습니다」 — 잠기면 저장 안 된 초안이 아니라 서버 값),
│                          이름·주제·에이전트 넣기·빼기는 열려 있다. 「에이전트 등록」 안내 링크는 admin 이상에게만
├─ pwa/                    Phase 2 ④. register.ts(startPwa — 등록, 대기 워커가 있으면 showUpdateToast 「새 버전이 있습니다」+「새로고침」, 무기한 — 누를 때만 SKIP_WAITING) ·
│                          sw-logic.ts(순수, SW·앱 공용: safeNotificationUrl(`/c/<uuid>/s/<uuid>`(+ `/activity`·`/t/<uuid>`)와 세션 전 옛 꼴 셋 `/c/<uuid>`·`/c/<uuid>/activity`·`/c/<uuid>/t/<uuid>` 만, 그 밖 `/`) · focusAndNavigate(focus 를 try/catch 로 감싸고 이동은 늘 보낸다) · notificationFromPush(PushPayload 파싱,
│                          실패하면 「dodok — 새 알림」, 승인만 renotify, 빈 tag 면 tag·renotify 없음) · pickClient(같은 출처: 보임+포커스 → 보임 → 포커스 → 첫 창) · urlBase64ToUint8Array) ·
│                          push.ts(상태 다섯 판정, enablePush(userId) — 권한 → SW ready(10초) → 공개키 → 구독(userVisibleOnly) → 등록, 실패하면 기기 해지 · disablePush(서버 해지 → 기기 해지) ·
│                          dropLocalPush(세션 없을 때 기기만) · syncPushSubscription(userId — 앱을 열 때, 켠 사람이 아니면 해지, 키가 바뀌면 다시 구독) ·
│                          pushOnThisDevice — 플래그 localStorage `dodok.push` = 켠 사용자 id) ·
│                          install.ts(isStandalone·isIos(iPadOS 포함)·captureInstallPrompt·useInstallPrompt) ·
│                          persist.ts(오프라인 사본 — IndexedDB(idb-keyval) 키 `dodok.query` 하나. me·channels·agents·people(사람 목록 — 멤버 표·대기 초대 `team` 은 이메일이 들어 뺀다)·recentChannels·recentConversations(채널마다 마지막으로 본 세션) + 최근 5채널의 channel·members·그 마지막 세션의 timeline(50개 — 새 세션 창은 담지 않는다,
│                          pending 없이, lastSeq 0 — 복원 채널은 fresh 구독), 7일·buster, me 없는 캐시는 지움, 저장마다 세대(epoch) — 지운 뒤 옛 저장이 되살아나지 않게,
│                          gc 된 최근 채널 항목은 이전 사본에서 이어 붙임(carryOver). 스레드는 recentThreads 로 최근 채널마다 그 세션에서 마지막으로 연 하나 — 루트 + 마지막 답글 50, 복원 뒤 낡은 것으로) ·
│                          offline.ts(useOffline — navigator.onLine·onlineManager, 또는 값을 가진 me 의 NetworkError)
├─ hooks/
│  ├─ useIsNarrow.ts       768px 미만(사이드바 시트·패널 전체 화면)
│  ├─ useLeaveGuard.ts     원문을 한 번만 보이는 대화상자의 떠나기 막기(라우트 이동 useBlocker·탭 닫기 beforeunload, 막힌 채 언마운트되면 이동을 이어 보낸다) — 브리지 토큰·초대·재설정 링크가 같이 쓴다
│  └─ useNowTick.ts        「지금」을 1초마다 새로 읽는 앱 공용 시계 **하나** — 구독자가 몇이든 타이머 하나·같은 틱에 같은 값(런 소요·승인 카운트다운).
│                          흐르는 값이 없으면 구독하지 않고, 마지막 구독자가 떠나면 거둔다. 테스트는 `resetNowTick` 을 `test/setup.ts` afterEach 에서 부른다
├─ lib/                    josa.ts(받침에 따른 조사) · utils.ts(cn)
├─ theme/                  agentColor.ts(핸들 → 8색 색인) · brand.css(ui 의 색, 생성물) · tokens.css(에이전트 8색·사람 아바타·강조 표시) · tokens.test.ts(대비, 그리고 토큰 값을 옮겨 적은 곳 — 데스크톱 앱 화면·theme-color — 이 같은지)
└─ ui/                     `@develma/ui` 부품에 앱의 규칙만 얹은 얇은 겉 — 부품 자체는 화면이 `@develma/ui` 에서 바로 가져온다. app-dialog(진행 중에는 닫히지 않기·
                           초점 되돌리기)·app-menu(고른 뒤 초점)·sheet(좁은 화면의 서랍)·viewer-dialog·field(라벨·오류)·link-button(라우터 링크)·toast·
                           icon-tooltip(ui 단추가 아닌 단추·링크의 이름 툴팁 — ui 의 `IconButton` 은 스스로 띄운다)·AppUI(UIProvider)·selected.ts(고른 줄의 모양)·
                           identity-avatar·countBadge·announce·closed·useAfterClose·parkFocus·
                           focusBack(창을 닫으며 연 단추로 초점 — 메시지 목록 안이면 스크롤하지 않는다).
                           색은 `--ui-*`(`bg-ui-card`·`text-ui-muted` …)를 쓴다. 값은 `theme/brand.css`(`develma-ui theme` 의 생성물)
```

사람이 이미지가 아닌 파일을 올리는 것은 범위 밖이다(첨부 스펙 결정 1).

테스트: 소스 옆 `*.test.ts(x)`(순수 로직 + jsdom 렌더·라우팅·wire 핸들러) + `apps/web/test/`(`setup.ts`, 공용 도우미 `shellApi`·`messages`·`composerHarness`·`fakeSocket`·`fakeXhr`(가짜 XHR 업로드·object URL 스텁)·`fixtures`·`scrollLayout`·`settingsServer`·`agentsPage`·`domStubs`·`media`·`memoryStorage`(오프라인 사본 저장소 주입)·`pushStubs`(가짜 serviceWorker·PushManager·구독), `ui.test.tsx`). E2E 파일은 두지 않는다 — 브라우저 검증은 워커가 `dev:fake` 위에서 한 번 돌고 보고서로 남긴다(스펙 10.2).

---

운영 번들 스크립트(`apps/server/scripts/`, Phase 3 ① — 정본은 각 파일 머리 주석):
- `build.mjs`(`pnpm -F @dodok/server build`) — esbuild 로 `src/main.ts` → `dist/main.js`, `src/backup-main.ts` → `dist/backup.js`(ESM, 소스맵). external 은 `better-sqlite3` 하나, 번들 밖에서 런타임에 찾는 것의 목록 `runtimeDeps`(`better-sqlite3`·`ws`)를 `dist/runtime-deps.json` 으로 쓴다. 배너가 CommonJS 의존성용 `require`·`__filename`·`__dirname` 을 만든다.
- `prune-runtime-deps.mjs` — `pnpm deploy --prod` 산출물에서 `runtime-deps.json` 이름들의 닫힘(dependencies·optional·peer)만 평평한 `node_modules` 로 옮긴다. 루트 `Dockerfile` 의 `deploy` 단계와 `bundle-smoke` 가 같은 명령으로 쓴다.
- `bundle-smoke.mjs`(`pnpm -F @dodok/server bundle:smoke`, build 뒤) — 저장소 밖 임시 디렉터리에 매니페스트 사본으로 `pnpm deploy --prod --legacy --offline` → 가지치기 → 번들을 띄워 ① `/healthz` 200·`/socket.io/socket.io.js` 400 뒤 생존 ② `DODOK_MIGRATIONS_DIR` 없으면 설정 오류 ③ `dist/backup.js` 성공·실패 한 줄을 본다. 원본 워크스페이스 상태는 바꾸지 않고, 중단에도 임시 디렉터리를 지운다.
- `precompress-web.mjs <dir>` — 빌드된 웹의 텍스트 파일(1 KiB 이상, `.js .mjs .css .html .svg .json .webmanifest .txt .map`) 옆에 `.br`·`.gz` 를 쓴다(원본보다 작을 때만). 루트 `Dockerfile` 의 web 단계가 부르고, 서버(`http/web-static.ts`)는 요청마다 압축하지 않고 이 형제 파일을 고른다.
- dev:fake 는 `DEV_FAKE_HOST`(기본 `127.0.0.1`)로 리슨 주소를 받는다 — 로컬 검증의 `devfake` 컨테이너가 `0.0.0.0` 을 준다.

### 2.6 `apps/desktop` (사람의 컴퓨터에서 실행 — 데스크톱 앱)

사람이 입력한 dodok 서버의 웹을 여는 Tauri 2 앱(macOS·Windows·Linux). 앱은 서버 주소를 품지 않아 모든 서버가 같은 빌드를 쓴다. 웹은 앱 안이면 고정 앱 명령(알림·배지·트레이·러너 점검·연결)을 부른다 — 웹 쪽 다리와 계약의 TS 정본은 `apps/web/src/desktop/`. 설계는 `docs/superpowers/specs/2026-12-17-desktop-app-design.md`, 기술 제약의 근거는 `docs/adr/0008-desktop-native-bridge-spike.md`, 릴리스는 `docs/guides/desktop-release.md`.
- `package.json` — `@dodok/desktop`(`dev`·`build`·`build:debug`·`tauri` — `@tauri-apps/cli` 정확 핀). `local/` — 앱에 든 정적 화면(서버 주소 입력·연결 실패·앱 설정 — 프레임워크 없음).
- `src-tauri/tauri.conf.json` — 번들 id `com.develma.dodok`(바꾸지 않는다 — 로그인·WebKit 저장소가 묶인다), macOS 최소 14.0·hardened runtime, `plugins.updater`(`desktop-latest` 릴리스의 `latest.json`·공개 키·`requireSignedVersion`), 딥 링크 스킴 `dodok`. `Cargo.toml` — `tauri`·`tauri-build` 정확 핀, 플러그인은 `2` 계열. Rust 판은 루트 `mise.toml`.
- 아이콘 — 원본은 루트 `assets/logo/*.svg`, 만드는 것은 `scripts/build-icons.ts`(`pnpm icons`). `src-tauri/icons/`·`apps/web/public/` 의 아이콘·`docs/manual/images/logo.png` 는 그 생성물이라 손으로 고치지 않는다. 32px 이하는 `favicon.svg`, PWA maskable 은 원형으로 깎여도 마크가 남는 `app-icon-maskable.svg`, `.icns` 는 둘레를 비운 `app-icon-macos.svg`(1x 16·32 칸은 두지 않는다 — 까닭은 스크립트 주석), macOS 메뉴 막대는 템플릿 이미지 `tray-template.png` 다.
- `src-tauri/capabilities/local.json` — 앱에 든 화면의 권한만(정적). 서버 출처의 권한은 실행 중에 그 출처 하나로 만든다(`src/commands/mod.rs` `grant_remote` — 와일드카드 없음, 업데이트·대화상자 권한은 주지 않는다). `build.rs` 가 앱 명령마다 `allow-*` 권한을 만든다(이름 목록 `src/commands/names.rs`).
- `src/server.rs`(주소 정규화·출처 비교·저장·딥 링크) · `src/window.rs`(메인 창 — 서버 출처와 앱 화면 밖 링크는 시스템 브라우저, 닫기는 숨기기, 첫 로드 실패 화면) · `src/commands/`(앱 명령과 계약 타입 `types.rs`, 위험 명령은 페이지 출처를 다시 비교) · `src/menu.rs`(macOS 메뉴 막대의 한국어 — macOS 가 넣는 항목의 언어는 `Info.plist` 의 `CFBundleLocalizations`) · `src/notify.rs`(네이티브 알림 — 누르면 `desktop://navigate`) · `src/tray.rs`(트레이·배지·「업데이트 확인…」 — 업데이트 확인·받기·설치는 Rust 만 한다) · `src/shortcut.rs`(앱 설정 `settings.json` — 전역 단축키·로그인 때 자동 실행).
- `src/runner/` — 이 컴퓨터를 러너로 붙이기(macOS·Linux — Windows 는 `unsupported`): `path.rs`(로그인 셸의 PATH, 5초 넘으면 다음 방법), `probe.rs`(Node 22+·npm 전역 자리·claude 점검), `config.rs`(기존 러너 설정 분류·토큰 id 조회), `connect.rs`(설치 → 토큰 파일 → `setup --non-interactive` → `service install`), `service.rs`(설치된 러너의 `service` 명령). 실행하는 프로그램은 고정 목록, env 는 허용 목록(`ANTHROPIC_*` 를 넘기지 않는다).
- 명령: `pnpm -F @dodok/desktop dev` · `pnpm -F @dodok/desktop build:debug`(디버그 번들) — 둘 다 `src-tauri/tauri.dev.conf.json` 을 얹어 식별자가 `com.develma.dodok.dev` 다 · Rust 검사는 `apps/desktop/src-tauri` 에서 `cargo fmt --check`·`cargo clippy --all-targets -- -D warnings`·`cargo test`(CI 의 `desktop` 잡과 같다). 스모크는 `docs/guides/live-smoke.md` 「데스크톱 앱 스모크」 절.

## 3. 런타임 토폴로지

```
[브라우저/PWA] ⇄ Socket.IO/HTTP ⇄ [리버스 프록시(HTTPS)] ⇄ [apps/server (+openclaw-adapter) — 웹도 낸다]   ← 본인 서버 A (Compose)
                                                   ├─ Socket.IO 네임스페이스 /bridge (토큰)  ⇐ 아웃바운드 접속 ⇐ [openclaw-plugin @ Gateway]
                                                   └─ operator 클라이언트 ⇒ wss:// ⇒ [OpenClaw Gateway]   ← 본인 서버 B (원격)
```

- 기본값: 본인이 운영하는 원격 Gateway에 연결(설정 → 연결에서 Gateway 주소 `wss://...`·공유 토큰을 추가 — 여럿 붙일 수 있다). 플러그인은 그 Gateway에 설치되어 `DODOK_BRIDGE_URL`로 우리 서버에 접속하고, 서버는 브리지 토큰으로 어느 Gateway 의 플러그인인지 가른다.
- 배포: 루트 `compose.yaml` 로 서버 A 에 앱 컨테이너 `app` 하나를 띄운다(`docs/guides/docker-deploy.md`). 서버가 웹 화면·`/api`·`/socket.io`(wire·브리지·러너 WebSocket)·`/bridge/*`·`/runner/*`(첨부 HTTP)·`/hooks/*`·`/mcp`·`/healthz`·`/llms.txt` 를 한 포트로 내고, HTTPS 는 서버 A 의 리버스 프록시가 끝내 모든 경로를 그 포트로 넘긴다(`TRUST_PROXY` 는 그 프록시 주소). Gateway 는 Compose 밖이다(동반 기동 프로필은 뺐다 — 배포 패키징 스펙 결정 5).
- 로컬 개발: Gateway 는 원격에 붙거나 로컬 dev Gateway 를 설정 → 연결의 「＋ 연결 추가」(OpenClaw Gateway)로 붙인다(`docs/guides/live-smoke.md` 「전제」 — 상태 디렉터리를 갈라 여럿 띄울 수 있다). 원격 Gateway의 플러그인을 개발 PC의 브리지에 붙이려면 터널(cloudflared/tailscale 등)로 `DODOK_BRIDGE_URL`을 만든다.
- 응답 정본은 플러그인 경로, WS 경로는 미리보기(델타)·툴 이벤트·승인. `runId`로 dedupe.

---

## 4. 환경 변수 (`.env.example`)

정본은 `apps/server/src/config.ts`(`@sillplate/config`)이고 전체 표는 거기서 만든 `docs/guides/configuration.md` 다. 소스 실행의 서버는 저장소 루트를 작업 디렉터리로 삼고 루트 `.env` 를 읽는다(운영 번들은 `.env` 파일을 읽지 않고 compose 의 `env_file` 로 받는다 — 배포 값은 `docs/guides/docker-deploy.md` 「설정 — `.env`」) — **이미 설정된 환경 변수는 `.env` 가 덮지 않는다**(`process.loadEnvFile`, 실연에서 확인). 빈 값(`KEY=`)은 설정하지 않은 것으로 보고 기본값을 쓴다.
OpenClaw Gateway 주소·공유 토큰과 브리지 토큰은 env 가 아니라 DB 다(설정 → 연결 — `modules/gateways/`). 서버는 Gateway 가 0개여도 뜨고, 옛 `.env` 에 남은 `OPENCLAW_*`·`BRIDGE_TOKEN` 은 읽지 않는다.

| 변수 | 기본값 | 뜻 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 리슨 주소 |
| `PORT` | `3000` | 리슨 포트. REST `/api/v1`·wire(기본 네임스페이스)·브리지 `/bridge` 가 모두 여기 |
| `PUBLIC_URL` | (필수) | 웹 앱 오리진 — Socket.IO CORS·wire 쿠키 인증·Better Auth `trustedOrigins`(셋 다 `http/origins.ts` 의 `allowedOrigins`)·Better Auth `baseURL`·세션 쿠키 Secure(https 일 때)·초대·재설정 링크(`<PUBLIC_URL>/join/<token>`·`/reset/<token>`). 로컬 `http://localhost:5173` |
| `TRUST_PROXY` | `false` | 믿는 리버스 프록시 주소 — IP·CIDR 쉼표 목록(프록시 하나면 `/32`). 그 주소에서 온 연결만 X-Forwarded-For 를 오른쪽부터 읽어 레이트리밋·브리지 실패 카운터·브리지 거절 로그의 주소로 쓴다(`http/client-address.ts`). 비우거나 `false` 면 아무도 안 믿는다, `true`·이름 붙은 범위·`/0` 은 설정 오류. compose 는 고정하지 않는다(`.env`·서버 덮어쓰기 파일) |
| `TZ` | 프로세스 기본(컨테이너는 UTC) | 「하루」의 경계 — 일일 런 상한이 이 시간대의 자정에 풀리고 운영 화면 「오늘」·「7일」 집계도 그 자정을 따른다(`docs/guides/docker-deploy.md` 「설정 — `.env`」). `.env.example` 에는 없다 — Node 가 읽는 표준 변수라 config.ts 가 검증하지 않는다 |
| `DODOK_DATA_DIR` | `./data` | 런타임 데이터(DB·첨부 블롭·VAPID 키 `vapid.json`·Gateway 마다 Ed25519 디바이스 아이덴티티와 디바이스 토큰 `gateways/<Gateway id>/`(`device.json`·`device-tokens.json`)) |
| `DODOK_DB_PATH` | `<DODOK_DATA_DIR>/dodok.sqlite` | SQLite 파일 |
| `DODOK_ATTACHMENTS_DIR` | `<DODOK_DATA_DIR>/attachments` | 첨부 블롭 디렉터리(`<sha 앞 2자>/<sha256>`). `fs` 모드에서만 쓰고 부팅 때 만든다. 한 서버 프로세스만 쓴다 — sha 잠금이 프로세스 안에서만 맞다 |
| `STORAGE_DRIVER` | `fs` | 첨부 블롭 저장소 `fs`\|`s3`(`modules/attachments/blob-store.ts`·`s3-store.ts`). 바꿔도 이미 있는 블롭은 옮기지 않는다. 배포 절차는 `docs/guides/docker-deploy.md` 「S3 저장소」 |
| `S3_REGION` · `S3_BUCKET` · `S3_ACCESS_KEY_ID` · `S3_SECRET_ACCESS_KEY` | — (`s3` 모드 필수) | 리전·버킷·접근 키. 하나라도 없으면 그 이름만 든 설정 오류(값은 싣지 않는다). 부팅 때 `HeadBucket` 으로 닿는지 보고, 안 닿으면 부팅 실패(`BlobStoreCheckError` — main 이 한 줄로 끝낸다) |
| `S3_ENDPOINT` · `DODOK_S3_PREFIX` · `S3_FORCE_PATH_STYLE` | AWS 기본 · `""` · `false` | S3 호환 엔드포인트·키 접두사(객체 키 `<DODOK_S3_PREFIX><sha 앞 2자>/<sha>`)·경로 방식 주소. `dev:fake` 도 셸의 `STORAGE_DRIVER`·`S3_*` 만은 넘겨받는다(손 확인용) |
| `LOG_LEVEL` | `info` | `fatal`~`trace` (pino, 토큰 키는 redact) |
| `DODOK_WORKSPACE_NAME` | `dodok` | 부팅 때 워크스페이스가 없으면 이 이름으로 만든다 |
| `OWNER_HANDLE` | `owner` | owner 핸들 |
| `LOCAL_AUTH_TOKEN` | (필수, ≥16자) | 로컬 로그인 토큰 = owner 비밀번호. 바꾸면 기존 세션이 끊긴다 |
| `AUTH_SECRET` | (필수, ≥32자) | Better Auth 서명 비밀 |
| `DODOK_OPENCLAW_FRAME_DUMP_PATH` | — | 진단용 — 어댑터가 받은 Gateway `chat`·`agent`·`session.message` 프레임을 Gateway 마다 `<이 경로>.<Gateway id>` 파일에 JSONL(`{ receivedAt, frame }`)로 append. 본문이 들어가므로 `data/` 아래에. usage 출처 확인용(`docs/adr/0005-usage-values.md`) |
| `DODOK_BRIDGE_URL` | `PUBLIC_URL` 의 `https:`→`wss:`(`http:`→`ws:`) + `/bridge` | 플러그인 계정 설정 `bridgeUrl` 에 적을 공개 주소 — 설정 → 연결이 보여 주고 발급 결과의 설정 조각에 들어간다(서버는 이 값으로 리슨하지 않는다). 예 `wss://dodok.example.com/bridge` |
| `DODOK_VAPID_PUBLIC_KEY` · `DODOK_VAPID_PRIVATE_KEY` | — | 웹 푸시 VAPID 키 쌍 — **둘 다** 있어야 쓴다. 없으면 `<DODOK_DATA_DIR>/vapid.json` 을 만들어(0600) 쓴다. 키가 바뀌면 모든 기기의 푸시 구독이 무효가 된다. 비밀 키는 로그에서 가린다 |
| `DODOK_APNS_KEY_PATH` · `DODOK_APNS_KEY_ID` · `DODOK_APNS_TEAM_ID` | — | iOS 앱 푸시(APNs) 인증 키(.p8) 경로·키 id·팀 id. 없으면 `<DODOK_DATA_DIR>/apns/key.p8`·`config.json`(`{ keyId, teamId }`)을 읽고, 둘 다 없으면 통로가 꺼진다(부팅은 막지 않는다). 키는 ES256(P-256)만. 발급·배치는 `docs/guides/docker-deploy.md` 「네이티브 푸시 자격 증명」 |
| `DODOK_FCM_SERVICE_ACCOUNT_PATH` | — | Android 앱 푸시(FCM) 서비스 계정 JSON 경로. 없으면 `<DODOK_DATA_DIR>/fcm/service-account.json`, 둘 다 없으면 통로가 꺼진다 |
| `DODOK_APNS_HOST` · `DODOK_APNS_CA_PATH` · `DODOK_FCM_HOST` · `DODOK_FCM_TOKEN_URI` | — | **테스트·개발 전용** — 통합 테스트가 로컬 가짜 APNs·FCM 으로 보낼 때 호스트·인증서·토큰 엔드포인트를 덮는다. 운영 문서에는 싣지 않는다 |
| `DODOK_VAPID_SUBJECT` | `mailto:dodok@localhost` | 푸시 서비스가 연락할 주체 — `mailto:…` 또는 `https://…`. 호스트가 `localhost`·`127.0.0.1`·`*.local` 이면 시작 때 warn(Apple Push 는 `403 BadJwtToken`) — 배포는 실제 연락처로(`docs/guides/live-smoke.md` 「원격 배포에서 VAPID 키 옮기기」) |
| `DODOK_MIGRATIONS_DIR` | 소스 `apps/server/drizzle` | drizzle 마이그레이션 폴더. 운영 번들은 **필수**(없으면 설정 오류) — 이미지·compose 가 `/app/drizzle` 로 준다 |
| `DODOK_PLUGIN_DIR` | — | 설정 → 연결이 내려줄 플러그인 tgz 를 찾을 디렉터리(가장 최근 tgz). 소스 실행이면 그 뒤에 `packages/openclaw-plugin/dist` 도 본다. 배포에서는 이미지·compose 가 `/app/plugin` 으로 고정한다(그때 `.env` 의 값은 무시된다) |
| `DODOK_RUNNER_DIR` | — | 설정 → 연결이 내려줄 러너 tgz 를 찾을 디렉터리(가장 최근 tgz). 소스 실행이면 그 뒤에 `packages/claude-runner/dist` 도 본다. 배포에서는 이미지·compose 가 `/app/runner` 로 고정한다(그때 `.env` 의 값은 무시된다) |
| `DODOK_WEB_DIR` | — | 빌드된 웹 디렉터리 — 있으면 서버가 웹을 낸다(`http/web-static.ts`), 없으면 개발처럼 Vite 가 낸다. 가리키는 곳에 `index.html` 이 없으면 부팅 로그 error 한 줄 뒤 끈다. 배포에서는 이미지·compose 가 `/app/web` 으로 고정한다 |
| `DODOK_HTTP_PORT` · `DODOK_PROXY_NETWORK` · `DODOK_ENV_FILE` | — | **배포 전용**(서버는 읽지 않음, compose 변수 치환) — 호스트 루프백 포트(기본 3000)·서버 덮어쓰기 파일이 붙을 프록시 네트워크 이름·`compose.yaml` 이 `.env` 대신 읽을 env 파일(로컬 검사 전용 — 운영은 `.env`) |
| `BRIDGE_URL` | — | **스파이크 러너 전용**(서버는 읽지 않음) — 러너가 브리지를 리슨할 오리진(`/bridge` 없음) |

플러그인은 env 가 아니라 Gateway 계정 설정 `channels.dodok.accounts.<id>.bridgeUrl`(오리진 + `/bridge`)로 접속한다(ADR 0002 10절). 서버 쪽 공개 주소는 `DODOK_BRIDGE_URL` 하나다. `BRIDGE_URL` 은 스파이크 러너만 읽는다.
웹(`apps/web`)은 `.env` 를 읽지 않는다 — 브라우저에 들어가는 설정이 없다. `vite.config.ts` 가 셸 환경으로 받는 것은 셋이다 — dev 서버의 프록시 대상 `DODOK_API_ORIGIN`(기본 `http://127.0.0.1:3000`), 개발 모드 서비스 워커 `VITE_PWA_DEV=1`(기본 끔), 빌드 식별자 `VITE_BUILD_ID`(없거나 비면 빌드 시각 — 오프라인 사본을 버리는 기준. 배포 이미지는 루트 `Dockerfile` 의 web 단계가 웹 빌드 입력의 내용 해시를 넣고, compose 의 `DODOK_WEB_BUILD_ID` 를 넘기면 그 값이 이긴다 — `docs/guides/docker-deploy.md` 「기동」). 서버 포트를 바꾸면 `PUBLIC_URL`(서버)·`DODOK_API_ORIGIN`(Vite)·브라우저 주소를 함께 맞춘다 — wire 는 핸드셰이크 `Origin` 이 `PUBLIC_URL` 과 같을 때만 쿠키를 받는다.

Postgres 전환 시 `DODOK_DB_PATH` 대신 연결 문자열.

우리가 관리하는 OpenClaw 설정 조각(사용자가 Gateway 호스트에 적용 — 설정 → 연결의 토큰 발급이 `accounts.default` 의 `bridgeUrl`·`token` 조각을 만들어 주고, 나머지는 손으로):

```json5
{
  // 첨부(Phase 2 ③)의 attachments.ttlHours·tools.fs.workspaceOnly 는 운영자가 호스트에 맞춰 정한다 — docs/guides/live-smoke.md 「원격 Gateway 에서 같은 절차를 돌릴 때 다른 점」 절
  tools: { agentToAgent: { enabled: false }, sessions: { visibility: "tree" } },   // 루트 sessions 키는 거부된다 (ADR 0002)
  channels: {
    dodok: {
      accounts: { default: { bridgeUrl: "wss://dodok.example.com/bridge", token: "dbt_…" /* 설정 → 연결 발급 */ /* , mediaMaxMb: 20 (선택) */ } },
      channels: { "<channelId>": { requireMention: true, systemPrompt: "..." } }
    }
  }
}
```

---

## 5. 개발 순서 (Phase 0 → 1 착수 순서)

0. ~~원격 Gateway를 2026.9.4로 업그레이드~~(스파이크 1 시점에 이미 2026.9.4), 세 패키지를 같은 버전으로 핀(**3종 모두 완료** — adapter 는 스파이크 1, plugin 의 `openclaw` devDependency 는 스파이크 2). `agentToAgent`·`visibility` 설정 적용은 사용자 몫 — 미확인.
1. 모노레포 스캐폴드, `shared` 타입·스키마부터 (계획서 5.4 components v1, 6장 테이블, wire·bridge 계약).
2. ~~`openclaw-adapter/gateway/client.ts` — wss 접속·페어링·`hello-ok.features` 덤프·`chat.send`·`chat` 델타·`session.tool` 콘솔 출력까지 (스파이크 1)~~ **완료** → `docs/adr/0001-gateway-client-spike.md`. 페어링은 공유 토큰이면 자동 승인, 툴 진행은 `session.tool` 이 아니라 `agent` `stream:"tool"`, `features` 는 참고 목록.
3. ~~`openclaw-plugin` 스켈레톤 — 원격 Gateway에 tarball 설치, 터널로 브리지 접속, 인바운드 수신·`message` 툴 아웃바운드·components 스키마 노출 확인, 봇 루프 보호 상호작용 확인 (스파이크 2)~~ **완료** → `docs/adr/0002-channel-plugin-spike.md` (로컬 dev Gateway 로 실측; 원격 호스트 설치는 9절 사람 절차). `ui_render` 대안은 불필요했으나 components 조각의 SDK 방침 충돌은 결정 필요(ADR 12절).
4. ~~채널 프롬프트 설정 갱신을 플러그인 내부 쓰기로 반영·확인 (스파이크 3)~~ **완료** → `docs/adr/0003-channel-prompt-spike.md`: 설정 쓰기는 live 이나 claude-cli 기존 세션은 리셋·새 키에서만 반영, 인바운드 경로(프리픽스·ChannelPromptContext)는 매 턴 반영. Gateway 설정 메서드(a-2)는 같은 문제를 풀지 못한다.
5. 스파이크 통과 후 `server` 모듈 → `web` 순으로 MVP 코어(Phase 1).

각 스파이크 결과는 `docs/adr/`에 한 장씩 남긴다.

---

## 6. 컨벤션

- TypeScript strict, ESM only, `pnpm`, oxlint(린트)+oxfmt(포맷), Vitest, Playwright. 커밋 전 `pnpm lint`·`pnpm fmt:check` 통과. oxfmt 는 `*.md`·`pnpm-lock.yaml`·`drizzle/meta`·`*.sql` 을 제외한다(`.oxfmtrc.json`).
- Turbo: `test`·`typecheck` 는 `cache: false`. 검증 태스크는 캐시 재생으로 「통과」가 찍히면 안 된다 — 새 검증 태스크도 같은 설정.
- 코드 변경은 워크트리에서. 워커에게 맡길지는 일의 크기로 정하고, 맡기면 Orca 워커 — `docs/guides/worktree-workflow.md`. 화면 확인은 `docs/guides/browser-verification.md`.
- 커밋할 파일은 경로를 명시해 stage. `git add -A`·`git commit -a` 금지(최상위 체크아웃은 공유 자원).
- 모든 외부 입력(HTTP, Socket.IO, 브리지, Gateway 이벤트)은 경계에서 Zod 파싱 후 내부로.
- **URL 을 받아 링크·이미지로 그리는 렌더러의 테스트는 나쁜 값에 우회 모양 셋을 넣는다** — 부분 문자열(`http://evil.example/?next=https://ok.example`)·
  앞 공백(` https://…`)·상대 주소(`//evil.example/…` 와 `/api/me`). 그리고 그 값이 계약(`ComponentsV1.parse`)에 먼저 걸러지지 않게 **파싱을 건너뛰고** 넣는다 —
  계약이 앞에서 막으면 렌더러의 허용목록이 안 잠긴다. Phase 2 ② 에서 `media`·`file` 과 링크 버튼이 **각각 세 번씩** 리뷰에 걸렸다 — 허용목록이
  계약 뒤에 가려 안 잠김(링크 버튼은 스킴 검사 자체가 없었다) → `startsWith` 를 `includes` 로 바꾸는 돌연변이가 초록 → `|| startsWith("/")` 를 더하는 돌연변이가 초록.
  두 번째·세 번째는 운영 코드가 이미 `startsWith("https://")` 인데 테스트의 나쁜 값 목록이 얇아 돌연변이가 산 것이다. 본보기: `apps/web/src/features/components/blocks/blocks.test.tsx`
  「media·file — 계약 밖 주소」, `components.test.tsx` 의 링크 버튼 테스트.
- 커밋: Conventional Commits. 패키지 스코프 사용(`feat(plugin): …`).
- OpenClaw 패키지 버전은 정확히 핀(`--save-exact`), Gateway와 같은 버전. 업그레이드는 Gateway와 같은 PR에서, 업그레이드 전 `@openclaw/gateway-protocol` CHANGELOG의 보류 항목 확인.
- 시크릿·디바이스 아이덴티티·브리지 토큰은 `data/`와 `.env`에만, 커밋 금지.
- 마이그레이션은 Drizzle Kit, SQLite/Postgres 양쪽에서 통과해야 머지.

---

## 7. 에이전트 지침 (`.ruler/`)

에이전트 지침의 소스는 `.ruler/` 이고, 루트 `AGENTS.md` 는 `pnpm exec guideline apply` 가 받은 사본(`.guideline/`)과 프로젝트 소스를 조합해 ruler 로 이어붙여 만드는 생성물(git 제외)이다.
이 프로젝트 고유의 지침은 `.ruler/AGENTS.md` 에 쓰고, 같은 내용을 두 곳에 두지 않는다 —
가르치는 자리가 둘이면 둘 다 맞아야 하므로 한 곳만 남긴다. 작업 방식(워크트리·Orca 워커·커밋 규칙)은
`docs/guides/worktree-workflow.md` 가 정본이고 `.ruler/AGENTS.md` 는 그 요약이다.

공용 지침은 지침 서버(https://guideline.develma.com)에서 `guideline` CLI 로 받는다 — 받은 사본은 `.guideline/`(커밋, 직접 고치지 않음)에
두고, `guideline apply` 가 그것으로 상시 지침 `.ruler/<스택>/`, 참조 지침 `docs/guideline/<스택>/`, 스킬 `.ruler/skills/`, `.ruler/ruler.toml` 을
만든다(모두 gitignore 생성물). ruler 설정은 `.ruler/ruler.project.toml` 에 쓴다. 이 프로젝트만 다르게 할 것은
`.guideline/overrides/<스택 경로>/override.md`, 공용으로 고칠 것은 `guideline propose` 로 서버에 올린다.
pull 직후·새 클론에서는 `pnpm install`(`prepare` = `guideline apply`) 또는 `pnpm exec guideline apply` 를 돌린다 — `ruler apply` 단독은 소스가 없어 안 된다.
새 워크트리에는 루트 `AGENTS.md` 가 없으므로 `scripts/orca-worker.sh` 의 spawn·sync-config 가 `guideline apply` 를 돌린다.
