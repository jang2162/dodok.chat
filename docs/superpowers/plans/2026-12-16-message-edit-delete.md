# 메시지 수정·삭제 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 워커(`scripts/orca-worker.sh`)가 태스크마다 구현·리뷰한다(AGENTS.md 「작업 방식」).

**Goal:** 사람이 자기 글을 고치고(작성자만) 지우며(대화 종류별 권한), 에이전트는 다음 런 헤더에서 「고쳐짐/지워짐」을 받는다.

**Architecture:** `messages.deleted_at` 소프트 삭제 + 기존 `edited_at`. REST `PATCH`/`DELETE /api/v1/messages/:id` 가 바꾸고 기존 wire `message.updated` 로 퍼뜨린다. 에이전트 알림은 반응 사실과 같은 세션 커서(`agent_sessions.edits_seen_at`) + 새 `InboundContext.messageChanges` — 플러그인은 새 능력 `messageChanges` 를 알린 판에만, 러너는 서버가 만드는 턴 사실로.

**Tech Stack:** Fastify·drizzle(SQLite, FTS5 트리거)·Zod(shared)·React+TanStack Query·Vitest.

**Spec:** `docs/superpowers/specs/2026-12-16-message-edit-delete-design.md`

## Global Constraints

- 고치기는 작성자 본인(사람 글)만. 지우기 — `channel`: 작성자 + owner·admin / `dm`: 작성자 + 그 DM 주인(에이전트 글도) / `direct`: 작성자만 (스펙 결정 2).
- 컴포넌트 카드(`components` 가 있는 글)·시스템 글(`kind !== "normal"`)은 고치기·지우기 모두 VALIDATION (결정 6).
- 시간 제한 없음 (결정 4). 지운 글은 「삭제된 메시지입니다」 한 줄 — 작성자·시각만 (결정 3).
- 고치기는 런·알림·멘션 알림을 만들지 않는다. 고친 이력 없음, `(수정됨)` 만 (스펙 2.1).
- 보관한 채널·닫힌 대화·읽기 전용 DM 은 고치기·지우기 모두 보내기와 같은 거절(관리자도) (스펙 5.2).
- 지운 글의 옛 본문·첨부는 앱 어디에도(목록·검색·파일함·링크·재접속·에이전트 헤더) 나오지 않는다 (스펙 3 반목표).
- 세션 키·외부 입력·shared 규칙은 AGENTS.md 「불변 규칙」 그대로(Zod 경계 파싱, shared 에 Node API 금지).

## Review Focus

- 남이 REST 로 직접 `PATCH` — 웹 메뉴가 숨겨도 서버가 FORBIDDEN 이어야 한다 (Task 2).
- 지운 글에 다시 `PATCH`/`DELETE` — CONFLICT, 행이 바뀌지 않는다 (Task 2·3).
- 답글 있는 스레드 루트를 지움 — 답글은 남고 스레드가 열리며 루트 자리는 흔적 줄 (Task 3·6).
- 지운 글을 가리키는 메시지 링크·검색·파일함을 새로고침 뒤 조회 — 본문·첨부가 없다 (Task 3).
- 공백뿐인 본문으로 고치기 — 첨부가 없는 글이면 VALIDATION(보내기와 같은 규칙), 첨부가 있으면 빈 본문 허용 (Task 2).

---

### Task 1: shared 계약

**Files:**
- Modify: `packages/shared/src/domain/index.ts`(`Message` 545행 — `deletedAt`)
- Modify: `packages/shared/src/bridge/index.ts`(`BridgeCapability` 에 `"messageChanges"`, `InboundContext` 132행에 칸 둘)
- Create: `packages/shared/src/messages/changes.ts`(스키마·상한·블록 함수)
- Modify: `packages/shared/src/messages/` 의 index 재수출(있는 관례대로), `packages/shared/src/runner/prompt.ts`(`buildTurnFacts` 입력에 칸 둘, 블록 붙이기)
- Test: `packages/shared/test/messages.changes.test.ts`(새), `packages/shared/test/runner.prompt.test.ts`(있으면 그 파일, 없으면 `buildTurnFacts` 를 시험하는 기존 파일 — `grep -rln buildTurnFacts packages/shared/test`)

**Interfaces — Produces:**
- `Message.deletedAt?: IsoDateTime`
- `EditMessageBody = z.object({ bodyMd: <보내기와 같은 본문 스키마> })`
- `INBOUND_MESSAGE_CHANGES_MAX = 20`, `INBOUND_MESSAGE_CHANGE_TEXT_MAX = 1000`
- `InboundMessageChange = z.object({ messageId: Id, kind: z.enum(["edited","deleted"]), author: { handle: string }, by: { handle: string }.optional(), ts: IsoDateTime, text: z.string().max(INBOUND_MESSAGE_CHANGE_TEXT_MAX).optional() })`
- `InboundContext.messageChanges?: InboundMessageChange[] (max INBOUND_MESSAGE_CHANGES_MAX)`, `messageChangesOmitted?: int>=1`
- `formatMessageChanges(changes: readonly InboundMessageChange[], omitted: number | undefined, hhmm: (iso: string) => string): string | null`

- [ ] **Step 1: 실패 시험** — `messages.changes.test.ts`:
  - `formatMessageChanges([], undefined, hhmm)` → `null`
  - 고침 하나 → 첫 줄 `고쳐지거나 지워진 글:` 다음 줄 `[09:05] @mia 글을 고침: 새 본문`
  - 지움(by 없음) → `[09:06] @mia 글을 지움`; 지움(by=owner, author=dev) → `[09:06] @dev 글을 @owner 이 지움`
  - omitted 3 → 끝 줄 `(그 밖에 3건)`
  - `InboundContext.parse` 가 `messageChanges` 21개를 거절, 20개 통과
  - `buildTurnFacts({ …, messageChanges:[고침 하나] })` 결과에 `@mia 글을 고침:` 포함
- [ ] **Step 2:** `pnpm -F @dodok/shared test -- messages.changes` → FAIL(모듈 없음)
- [ ] **Step 3:** 위 Interfaces 대로 구현. 블록 문구는 Step 1 의 문자열이 정본.
- [ ] **Step 4:** `pnpm -F @dodok/shared test` → PASS(실행 수 기록)
- [ ] **Step 5:** 커밋 `feat(shared): message edit/delete contract and message-changes block`

### Task 2: 서버 — 저장·고치기·권한

**Files:**
- Create: `apps/server/drizzle/0055_message_edit_delete.sql`(drizzle generate — `messages.deleted_at`·`messages.deleted_by`(지운 사람 user id), `agent_sessions.edits_seen_at`; FTS 트리거 `messages_fts_au` 는 `body_md`·`attachments_json` 갱신을 이미 따라가므로 손대지 않는다)
- Modify: `apps/server/src/db/schema.sqlite.ts`(405행 `messages`·285행 `agentSessions`)
- Modify: `apps/server/src/modules/messages/service.ts`(`rowToMessage` 254행에 `deletedAt`; `editMessage` 추가)
- Create: `apps/server/src/auth/message-access.ts`(권한 함수)
- Modify: `apps/server/src/modules/messages/routes.ts`(PATCH 라우트)
- Test: `apps/server/test/messages.edit.test.ts`(새), `apps/server/test/roles.matrix.test.ts`(PATCH/DELETE 행 추가)

**Interfaces — Produces:**
- `canEditMessage(msg: Message, userId: string): boolean`, `canDeleteMessage(db: DbOrTx, msg: Message, channel: ChannelAccessFacts, userId: string): boolean` — 읽기 판정(`assertChannelReadable`)은 부르는 쪽이 먼저
- `editMessage(db: Db, bus: ServerBus, input: { messageId: string; userId: string; bodyMd: string }): Message` — 거절 순서: NOT_FOUND(못 읽음) → VALIDATION(카드·시스템) → CONFLICT(지움) → FORBIDDEN(작성자 아님) → 보내기의 쓰기 판정(보관·닫힘·읽기 전용 DM). 성공이면 `body_md`·`mentions`(새 본문으로 다시 계산 — 알림·런 없음)·`edited_at` 갱신, `message.updated` emit, 클라이언트 모양(`hydrateForClient`)으로 반환
- `PATCH /api/v1/messages/:id` 본문 `EditMessageBody` → 200 `{ message }`

- [ ] **Step 1: 실패 시험** `messages.edit.test.ts`: 작성자가 고치면 본문·`editedAt`·wire `message.updated` 한 번 / 남(owner 포함) FORBIDDEN / 에이전트 글·시스템 글·카드 VALIDATION / 보관 채널 CHANNEL_ARCHIVED / 새 `@dev` 를 넣어 고쳐도 런 0·알림 0 / 검색(FTS)이 새 본문으로 찾고 옛 본문으로 못 찾음 / 공백 본문: 첨부 없으면 VALIDATION, 첨부 있으면 200.
- [ ] **Step 2:** `pnpm -F @dodok/server test -- messages.edit` → FAIL
- [ ] **Step 3:** 마이그레이션 생성(`pnpm -F @dodok/server exec drizzle-kit generate` 관례는 기존 `0054_subsessions.sql` 처럼), 권한 함수, `editMessage`, 라우트. 쓰기 판정은 `sendUserMessage`(608행)가 쓰는 함수를 그대로 부른다.
- [ ] **Step 4:** `roles.matrix.test.ts` 에 PATCH 행(owner·admin·member × 작성자/남). `pnpm -F @dodok/server test` → PASS(실행 수)
- [ ] **Step 5:** 커밋 `feat(server): edit own messages`

### Task 3: 서버 — 지우기와 주변

**Files:**
- Modify: `apps/server/src/modules/messages/service.ts`(`deleteMessage`, 목록·스레드 요약 `summarizeThreads` 의 답글 수에서 지운 답글 빼기)
- Modify: `apps/server/src/modules/messages/routes.ts`(DELETE)
- Modify: `apps/server/src/modules/reads/store.ts`(`unreadFor` 75행 — `deleted_at IS NULL`)
- Modify: 메시지 링크 풀이(`packages/shared/src/messages/links.ts` 를 채우는 서버 쪽 — `grep -rn linkedMessages apps/server/src`)에서 지운 글 빼기
- Modify: `apps/server/src/modules/runs/orchestrator.ts`(트리거 글이 지워진 queued 런 abort — `abort`(1696행) 재사용)
- Test: `apps/server/test/messages.delete.test.ts`(새), `apps/server/test/roles.matrix.test.ts`

**Interfaces — Consumes:** Task 2 의 `canDeleteMessage`. **Produces:** `deleteMessage(db: Db, bus: ServerBus, deps: { abortRun(runId: string): Promise<void> }, input: { messageId: string; userId: string }): Promise<Message>`, `DELETE /api/v1/messages/:id` → 200 `{ message }`(흔적 모양).

- [ ] **Step 1: 실패 시험** `messages.delete.test.ts`:
  - 권한 표: channel(작성자·owner·admin 200, 남 member FORBIDDEN, admin 이 에이전트 글 200) / dm(주인이 에이전트 글 200) / direct(남 FORBIDDEN — owner 여도)
  - 지운 뒤 행: `deletedAt` 있음, `bodyMd ''`, 첨부·반응 행 0, `message.updated` 한 번, 응답·목록·`GET /messages/:id`·검색·`GET /attachments`(파일함)에 옛 본문·첨부 없음
  - 다시 DELETE·PATCH → CONFLICT
  - 답글 둘 달린 루트 삭제 → 답글 그대로, 스레드 요약 답글 수 2; 답글 하나 삭제 → 수 1
  - 읽지 않음: 안 읽은 글이 지워지면 수가 준다
  - 트리거 글을 지우면 queued 런 `aborted`, running 런은 그대로
  - 링크한 글이 지워지면 `linkedMessages` 에서 빠짐
- [ ] **Step 2:** `pnpm -F @dodok/server test -- messages.delete` → FAIL
- [ ] **Step 3:** 구현 — 한 트랜잭션에서 `deleted_at`·`deleted_by`·빈 본문·`attachments_json '[]'`·첨부/반응 행 삭제(블롭은 기존 정리 작업이 치운다), 트랜잭션 뒤 emit·queued 런 abort.
- [ ] **Step 4:** `roles.matrix.test.ts` DELETE 행. `pnpm -F @dodok/server test` → PASS(실행 수)
- [ ] **Step 5:** 커밋 `feat(server): delete messages with tombstones`

### Task 4: 서버 — 에이전트에게 알리기

**Files:**
- Create: `apps/server/src/modules/messages/changes.ts`
- Modify: `apps/server/src/modules/runs/orchestrator.ts`(반응 사실 자리 1072~1166행 옆 — 고르기·싣기·커서)
- Modify: `packages/runner-adapter/src/runner-adapter.ts`(`supports` 1464행: `messageChanges` 도 늘 true, `buildTurnFacts` 1543행에 칸 둘)
- Modify: `packages/openclaw-adapter/src/connection/gateway-connection.ts`·`fake-adapter.ts`·`packages/shared/src/adapter/index.ts` 의 capability 유니온에 `"messageChanges"`
- Test: `apps/server/test/messages.changes.test.ts`(새), `packages/runner-adapter/test/runner-adapter.test.ts`

**Interfaces — Consumes:** Task 1 스키마·상한, Task 2·3 의 `edited_at`/`deleted_at`. **Produces:**
- `pendingMessageChangesFor(db: DbOrTx, q: { sessionRowId: string; conversationId: string; threadRootId: string | null; since: Date | null; deliveredUpTo: Date | null; sessionCreatedAt: Date; excludeMessageId?: string }): { changes: InboundMessageChange[]; omitted?: number; latestAt?: Date }`
- `advanceMessageChangesCursor(db: DbOrTx, sessionRowId: string, to: Date): void`
- 범위(스펙 5.4): 세션 생성 뒤 ~ `deliveredUpTo` 이하에 만들어진, 대화 세션이면 그 대화 최상위 / 스레드 세션이면 그 스레드 글 중 `edited_at` 또는 `deleted_at` > since. `since === null` 이면 싣지 않고 커서를 지금으로. 트리거 글은 뺀다. 고침 `text` 는 `renderForAgent` 로 풀어 1000자에서 자른다. 지움의 `by` 는 지운 사람이 작성자가 아닐 때만(Task 3 이 채우는 `messages.deleted_by`).
- 싣기·커서는 `adapter.supports(…, "messageChanges")` 일 때만(스레드 소식 1242행과 같은 판정). 커서는 런이 받아들여질 때 옮긴다(반응과 같다).

- [ ] **Step 1: 실패 시험** `messages.changes.test.ts`(서버): 런 1 이후 사람이 그 글을 고침 → 런 2 의 `context.messageChanges` 에 edited 하나, 런 3 에는 없음 / 관리자가 에이전트 글 지움 → deleted + `by` / 세션 생성 전 글의 변경은 안 실림 / 스레드 세션은 그 스레드 글만 / 능력 없는 가짜 플러그인이면 안 실리고 커서 그대로(능력 붙인 뒤 첫 런에 실림) / 21건 → 20 + omitted 1. `runner-adapter.test.ts`: `turnFacts` 에 `글을 고침:` 포함.
- [ ] **Step 2:** `pnpm -F @dodok/server test -- messages.changes` → FAIL
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** `pnpm -F @dodok/server test` + `pnpm -F @dodok/runner-adapter test` → PASS(실행 수)
- [ ] **Step 5:** 커밋 `feat(server): tell agents about edited and deleted messages`

### Task 5: 플러그인 — 그리기와 능력

**Files:**
- Modify: `packages/openclaw-plugin/src/channel.ts`(능력 목록 104행에 `"messageChanges"`)
- Modify: `packages/openclaw-plugin/src/context.ts`(`formatInboundContext` — 반응 사실 앞에 `formatMessageChanges`)
- Modify: `apps/server/src/dev-fake/` 의 가짜 플러그인 능력·로그(`dev:fake inbound` 로그 줄에 `messageChanges` 수) — 위치는 `grep -rn threadUpdates apps/server/src/dev-fake`
- Test: `packages/openclaw-plugin/test/context.test.ts`

- [ ] **Step 1: 실패 시험** `context.test.ts`: `messageChanges` 가 있으면 헤더에 `고쳐지거나 지워진 글:` 블록이 반응 블록 앞·`---` 앞에 있다 / 없으면 블록 없음.
- [ ] **Step 2:** `pnpm -F @dodok/openclaw-plugin test -- context` → FAIL
- [ ] **Step 3:** 구현. 플러그인 판 올리기(`package.json` version)는 하지 않는다 — 배포는 사람 몫(`docs/guides/plugin-release.md`).
- [ ] **Step 4:** `pnpm -F @dodok/openclaw-plugin test` → PASS(실행 수)
- [ ] **Step 5:** 커밋 `feat(plugin): render edited and deleted messages in the header`

### Task 6: 웹

**Files:**
- Modify: `apps/web/src/features/messages/MessageItem.tsx`(동작 줄에 「더보기」 단추 하나 — 그 메뉴에 수정·삭제; `touchGutter`·`ACTION_SLOT` 이 다섯째 자리를 받게 `right-39`·`pr-42` 추가; 지운 글 렌더)
- Create: `apps/web/src/features/messages/MessageEditor.tsx`(그 자리 편집 — Enter 저장·Shift+Enter 줄바꿈·Esc 취소, 작성기의 멘션 입력 재사용)
- Create: `apps/web/src/features/messages/useMessageMutations.ts`(`editMessage`·`deleteMessage` — 성공 시 `patchTimeline`, 실패 문구는 기존 `CHANNEL_ARCHIVED_TEXT`·`CONVERSATION_CLOSED_TEXT`·`DM_READ_ONLY_TEXT`)
- Modify: `apps/web/src/realtime/handlers.ts`(`message.updated` 에 `deletedAt` 이 있으면 파일 탭 무효화 — 509행 관례)
- Modify: `docs/manual/user-guide.md`(메시지 절에 수정·삭제·권한·「에이전트는 다음에 불릴 때 안다」)
- Test: `apps/web/src/features/messages/messageEdit.test.tsx`(새), `apps/web/src/realtime/handlers.test.ts`

**Interfaces — Consumes:** Task 2·3 REST, Task 1 `Message.deletedAt`. 권한 표시는 서버 규칙을 웹에서 같은 표로 판정하는 `canDeleteInWeb(message, channel, me)` 를 `useMessageMutations.ts` 에 둔다(서버가 정본 — 틀려도 서버가 거절).

- [ ] **Step 1: 실패 시험** `messageEdit.test.tsx`: 내 글 메뉴에 수정·삭제, 남의 글(member)에 없음, admin 은 일반 채널 남의 글에 삭제만, direct 에서 owner 도 남의 글 삭제 없음 / 카드·시스템 글에 메뉴 없음 / 수정 → Enter → PATCH 본문 확인·`(수정됨)` / Esc 취소 / 삭제 → 확인 대화상자 → DELETE → 「삭제된 메시지입니다」(반응·답글 단추 없음, 답글 있으면 스레드 열기는 있음). `handlers.test.ts`: 지움 `message.updated` 가 파일 쿼리를 무효화.
- [ ] **Step 2:** `pnpm -F @dodok/web test -- messageEdit` → FAIL
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** `pnpm -F @dodok/web test` → PASS(실행 수, 다른 검사와 동시에 돌리지 않는다)
- [ ] **Step 5:** 커밋 `feat(web): edit and delete messages`

### Task 7: 문서·마무리

**Files:**
- Modify: `docs/guides/agent-guide.md`(헤더 블록 「고쳐지거나 지워진 글」 — 반응 사실 절 옆, 플러그인 능력 `messageChanges`, 러너는 턴 사실)
- Modify: `docs/guides/plan.md`(8장 「다음 순서 — 실사용」 2번에 완료 줄, 「이월」 「A 메시지 수정·삭제(보류)」 묶음 지우고 남은 것 — 에이전트 자기 글 수정·제어 MCP 수정 도구·고친 이력·플러그인 새 판 배포 — 을 새 묶음으로)
- Modify: `docs/superpowers/specs/2026-11-02-messenger-basics-roadmap.md`(A 행 스펙 칸)
- Modify: `docs/superpowers/specs/2026-11-09-files-hub-design.md` 9장(「A 가 들어올 때」 → 들어왔다: 첨부 행 삭제·무효화)

- [ ] **Step 1:** 문서 고치기. `---` 앞 빈 줄·표 줄을 눈으로 본다(oxfmt 는 md 를 보지 않는다).
- [ ] **Step 2:** `pnpm lint && pnpm fmt:check && pnpm typecheck` → 0, 그다음 `pnpm exec turbo run test --continue` → 전부 PASS(패키지별 실행 수)
- [ ] **Step 3:** dev:fake 손 확인(워커): 수정·삭제 화면(1280·390px), `@dev` 런 뒤 글을 고치고 다시 `@dev` → 서버 로그 `dev:fake inbound` 에 messageChanges 1
- [ ] **Step 4:** 커밋 `docs: message edit and delete`
