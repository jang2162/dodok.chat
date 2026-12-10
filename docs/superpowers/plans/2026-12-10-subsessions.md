# 서브세션 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 워커(`scripts/orca-worker.sh`)가 태스크를 맡는다 — `docs/guides/worktree-workflow.md`.

**Goal:** 위임자 에이전트(또는 사람)가 본 세션에서 대상마다 자식 대화(서브세션)를 열어 따로 일하게 하고, 명시적으로 닫힐 때의 결과만 모아 받기로 본 세션에 돌려보낸다.

**Architecture:** `conversations` 에 부모·출발 글·브리프·결과·닫기 예약 칸을 더해 자식 대화로 쓰고, 서버에 `subsessions` 모듈(열기·닫기 예약·확정·연쇄 닫기·확인 필요)을 둔다. 위임 모듈은 구성원으로 서브세션을 받고(`delegation_members.subsession_id`), 마감 기본값을 없애고 「지금까지로 정리」를 더한다. 두 제어 도구(`open_subsessions`·`close_subsession`)는 새 접근 종류 `"agent"`(채널 안 에이전트 런만, 확인 카드 없음)로 `CONTROL_TOOLS` 에 들어가 플러그인·러너 새 판으로 나간다. 웹은 세션 목록 들여쓰기·서브세션 머리·앵커 글 카드·상태 줄 단추를 더한다.

**Tech Stack:** TypeScript, Zod(packages/shared), Fastify + drizzle(SQLite) + Socket.IO(apps/server), React + TanStack Query + zustand(apps/web), vitest.

**Spec:** `docs/superpowers/specs/2026-12-10-subsessions-design.md` (함께 읽을 것: `docs/superpowers/specs/2026-12-02-delegation-gather-design.md`, `docs/superpowers/plans/2026-12-02-delegation-gather.md`)

## Global Constraints

- 세션 키는 `dodokSessionKey`·`parseDodokSessionKey` 로만 — 서브세션도 키의 둘째 값은 그 서브세션의 대화 id(AGENTS.md 불변 규칙).
- `InboundDeliver.kind` 에 새 값을 더하지 않는다. 새 칸은 선택(optional) 칸만 — 옛 플러그인·러너가 그대로 파싱해야 한다.
- 서브세션 안 릴레이 깊이는 0 부터: 브리프로 선 런은 `relayDepth: 0`, `rootMessageId` = 브리프 글 id.
- 중첩 상한 `SUBSESSION_MAX_DEPTH = 2`(최상위 세션 = 0, 그 자식 = 1, 손자 = 2 까지. 3 단째 열기는 `VALIDATION` 거절).
- 상한(내 판단 — 스펙이 빌더에게 남김): 한 번에 대상 `SUBSESSION_TARGETS_MAX = 10`, 브리프 `SUBSESSION_BRIEF_MAX = 8_000` 자, 결과 `SUBSESSION_RESULT_MAX = 8_000` 자. 위임 결과 본문은 기존 `MEMBER_BODY_MAX`·`RESULT_TEXT_MAX` 로 자른다.
- `gatherTimeoutMinutes` 는 여전히 1~1440 선택 칸, **값이 없으면 마감 없음**. `DEFAULT_GATHER_TIMEOUT_MINUTES` 는 지운다.
- 외부 입력은 경계에서 Zod 파싱. `packages/shared` 는 Node 전용 API 금지.
- 마이그레이션은 `apps/server/drizzle/` 다음 번호(지금 마지막 `0053_hidden_at.sql` → `0054`), drizzle-kit 생성 절차. `messages` 는 재생성하지 않는다.
- 플러그인 도구 이름은 `dodok_` 접두, `packages/openclaw-plugin/openclaw.plugin.json` `contracts.tools` 에도 싣는다.
- 커밋은 경로 명시 stage, Conventional Commits(패키지 스코프). `pnpm test` 를 typecheck·build 와 동시에 돌리지 않는다. 시험 보고에는 실행 개수를 적는다.

## Review Focus

1. 서브세션 안에서 맡은 에이전트가 위임자를 멘션 → 위임자가 **그 서브세션의 세션 키**로 깨어나고 본 세션 쪽 런은 없다(Task 5 시험 `mention of delegator inside subsession wakes delegator there`).
2. `close_subsession` 을 부른 런이 같은 런에서 마지막 답을 씀 → 답이 저장되고, 런이 끝난 뒤에 닫힌다. 그 사이 사람 글은 받되 새 런은 서지 않는다(Task 4 시험 `close is reserved until the calling run ends`).
3. 서브세션 일곱 중 여섯이 닫히고 하나가 「확인 필요」 → 위임자는 깨어나지 않고, 상태 줄에 `6/7` 과 경과 시간, 「지금까지로 정리」를 누르면 한 번 깨어난다. 두 번 눌러도 깨우기는 하나(Task 3 시험 `gather now wakes once`).
4. 서브세션이 열린 채 부모 세션 닫기 → `cascade` 없이 부르면 `409 CONFLICT` + 열린 수, `cascade: true` 면 자손까지 닫히고 위임자는 깨어나지 않는다(Task 4 시험 `closing parent cascades`).
5. 서버 재시작 — 닫기 예약 중이던 서브세션은 부팅 때 예약한 런이 이미 끝났으면 닫히고, 그 위임이 모두 닫혔으면 위임자가 한 번 깨어난다(Task 4 시험 `recover reserved close on boot`).

---

### Task 1: shared 계약

**Files:**
- Modify: `packages/shared/src/domain/index.ts` (`Conversation`, `RelayPolicy`·`DEFAULT_GATHER_TIMEOUT_MINUTES`, `MessageDelegation`, `DelegationStatus`)
- Modify: `packages/shared/src/control/tools.ts` (`ControlAccess`, `CONTROL_TOOLS`)
- Modify: `packages/shared/src/bridge/index.ts` (`InboundDeliver`, 헤더 줄 함수)
- Create: `packages/shared/src/domain/subsessions.ts` (상수·REST 본문), `index.ts` 로 내보내기
- Test: `packages/shared/test/domain.test.ts`, `packages/shared/test/control.test.ts`, `packages/shared/test/bridge.test.ts`

**Interfaces:**
- Produces:
  - `Conversation.createdBy.type` 에 `"agent"`. `Conversation.subsession?: { parentConversationId: Id; originMessageId: Id; depth: z.int().min(1).max(2); brief: string; state: SubsessionState; resultText?: string; agentIds: Id[] }`.
  - `export const SubsessionState = z.enum(["open", "needs_attention", "closing", "closed"])`.
  - `SUBSESSION_MAX_DEPTH = 2`, `SUBSESSION_TARGETS_MAX = 10`, `SUBSESSION_BRIEF_MAX = 8_000`, `SUBSESSION_RESULT_MAX = 8_000`.
  - `SubsessionTarget = z.object({ agentId: Id.optional(), handle: z.string().optional(), brief: z.string().min(1).max(SUBSESSION_BRIEF_MAX), title: ConversationTitle.optional() }).refine(정확히 하나: agentId·handle)`.
  - REST 본문: `OpenSubsessionsBody = z.object({ originMessageId: Id.optional(), targets: z.array(SubsessionTarget).min(1).max(SUBSESSION_TARGETS_MAX) })`, `CloseSubsessionBody = z.object({ result: z.string().max(SUBSESSION_RESULT_MAX).optional() })`. `ConversationPatch` 에 `cascade: z.boolean().optional()`.
  - `RelayPolicy.gatherTimeoutMinutes` 그대로, `DEFAULT_GATHER_TIMEOUT_MINUTES` 제거. `MessageDelegation.deadline` → `.optional()`, `MessageDelegation.subsessions?: true`, `MessageDelegation.gatheredByPerson?: true`.
  - `ControlAccess = "read" | "write" | "agent"` — `agent` 는 「채널 안 에이전트 런에서만, 확인 카드 없음, `/mcp` 목록에 없음」(주석으로).
  - `CONTROL_TOOLS` 에 `open_subsessions`(access `agent`, input `{ targets }` = `OpenSubsessionsBody.pick({ targets })`)와 `close_subsession`(access `agent`, input `{ result: z.string().min(1).max(SUBSESSION_RESULT_MAX) }`). 설명은 영어, 「닫아야 끝난다 — 묻고 런을 끝내면 사람 확인 필요가 된다」를 넣는다.
  - `InboundDeliver.subsession?: { parentTitle: string; delegatorHandle?: string; depth: number }`, `export function formatSubsessionLine(s): string` — `서브세션: 본 세션 「<parentTitle 한 줄로>」 · 맡긴 에이전트 @<handle> · 끝나면 close_subsession 으로 결과를 보고한다`(위임자가 없으면 `· 맡긴 에이전트` 부분 뺌). `formatSessionLine` 과 같은 한 줄 접기.

- [ ] **Step 1: 실패 시험** — `domain.test.ts` `describe("subsession contracts")`: `Conversation.parse` 가 `createdBy.type: "agent"`·`subsession` 이 있는 픽스처 통과, `depth: 3` 실패; `SubsessionTarget` 이 `agentId`·`handle` 둘 다/둘 다 없음 실패; `OpenSubsessionsBody` targets 11 개 실패; `RelayPolicy.parse({}).gatherTimeoutMinutes === undefined`; `MessageDelegation.parse({ status: "gathering", total: 3, finished: 1 })` 통과(deadline 없음). `control.test.ts`: `findControlTool("open_subsessions")?.access === "agent"`, 입력에 모르는 키 실패(strict). `bridge.test.ts`: `InboundDeliver` 가 `subsession` 없는 옛 픽스처와 있는 픽스처 모두 통과, `formatSubsessionLine({ parentTitle: "a\nb", delegatorHandle: "guideline", depth: 1 })` 이 줄바꿈 없는 한 줄.
- [ ] **Step 2:** `pnpm -F @dodok/shared test` → 새 시험 FAIL.
- [ ] **Step 3:** Produces 그대로 구현.
- [ ] **Step 4:** `pnpm -F @dodok/shared test` PASS(개수 기록). `pnpm typecheck` — `DEFAULT_GATHER_TIMEOUT_MINUTES` 를 쓰던 서버 자리(`delegations/service.ts`)와 `ControlAccess` 를 `switch` 하던 자리는 이 태스크에서 컴파일만 되게 둔다: 서버 위임은 `?? undefined`(마감 없음 — Task 3 이 시험으로 고정), 접근 `"agent"` 는 `"write"` 와 같은 갈래(Task 6 이 바꾼다). 고친 파일을 보고에 적는다.
- [ ] **Step 5: Commit** `feat(shared): subsession contracts`

### Task 2: 저장소 — 마이그레이션과 `subsessions/store.ts`

**Files:**
- Modify: `apps/server/src/db/schema.sqlite.ts` (`conversations` 칸, 새 표 `subsessionAgents`, `delegationMembers.subsessionId`, `delegations.deadlineAt` null 허용)
- Create: `apps/server/drizzle/0054_subsessions.sql` (+ `meta`, drizzle-kit)
- Create: `apps/server/src/modules/subsessions/store.ts`
- Modify: `apps/server/src/modules/conversations/store.ts` (`rowToConversation` 이 `subsession` 을 채운다)
- Modify: `apps/server/src/modules/delegations/store.ts` (`Delegation.deadlineAt: Date | null`, `DelegationMember.subsessionId: string | null`)
- Test: `apps/server/test/subsessions.store.test.ts`(새), `apps/server/test/delegations.store.test.ts`, `apps/server/test/conversations.store.test.ts`

**Interfaces:**
- Consumes: Task 1 의 `SubsessionState`·`Conversation.subsession`.
- Produces:
  - `conversations` 칸: `parent_conversation_id`(FK conversations, null), `origin_message_id`(null), `depth`(int, 기본 0), `brief`(null), `result_text`(null), `close_pending_run_id`(null), `attention_notified_at`(null). 인덱스 `(parent_conversation_id)`.
  - 표 `subsession_agents(conversation_id FK cascade, agent_id, role "delegatee" | "delegator", PK(conversation_id, agent_id))`.
  - `delegation_members.subsession_id`(null), `delegations.gathered_by`(text null — 「지금까지로 정리」를 누른 사람). 구성원은 `runId`·`subsessionId`·`blockedReason` 가운데 정확히 하나(store 가 insert 때 검사).
  - `store.ts`: `insertSubsession(tx, input: { id; channelId; parentConversationId; originMessageId; depth; brief; title; createdBy: { type; id }; agents: { agentId; role }[]; createdAt }): Conversation`, `subsessionAgentIds(db, conversationId): string[]`, `delegatorOf(db, conversationId): string | undefined`, `childrenOf(db, conversationId, { openOnly? }): Conversation[]`, `descendantsOf(db, conversationId): Conversation[]`(깊이 우선, 상한 `SUBSESSION_MAX_DEPTH`), `reserveClose(db, conversationId, { runId; resultText })`, `finalizeClose(db, conversationId, { byUserId?: string; resultText?: string }): boolean`(이미 닫혔으면 false), `pendingCloses(db): { conversationId; runId }[]`, `subsessionStateOf(db, c): SubsessionState`(closed → `closed`, `close_pending_run_id` → `closing`, 대기·실행 중 런 있음 → `open`, 없음 → `needs_attention`).
- [ ] **Step 1: 실패 시험** — `subsessions.store.test.ts`: 부모 아래 둘 insert → `childrenOf` 둘·`descendantsOf` 가 손자까지; `subsessionStateOf` 가 런 없음 `needs_attention`·queued 런 `open`·예약 `closing`·닫힘 `closed`; `finalizeClose` 두 번째는 false; 구성원 insert 에 `runId`·`subsessionId` 둘 다 주면 throw. `delegations.store.test.ts`: `deadlineAt: null` 왕복.
- [ ] **Step 2:** `pnpm -F @dodok/server test -- subsessions.store delegations.store conversations.store` FAIL.
- [ ] **Step 3:** 스키마·마이그레이션(`pnpm -F @dodok/server exec drizzle-kit generate` — `delegations` 는 SQLite 재생성 SQL 이 나온다, 데이터 복사 줄이 있는지 눈으로 본다)·store 구현.
- [ ] **Step 4:** 같은 명령 PASS + `pnpm -F @dodok/server test -- db.` (마이그레이션 시험) PASS.
- [ ] **Step 5: Commit** `feat(server): subsession storage`

### Task 3: 위임 — 서브세션 구성원·마감 없음·「지금까지로 정리」

**Files:**
- Modify: `apps/server/src/modules/delegations/service.ts` (`onRouted` 마감, `evaluateGathering`, `resultOf`, `arm`, 새 메서드)
- Modify: `apps/server/src/modules/delegations/summary.ts` (`memberSettled`, `summaryOf`)
- Modify: `apps/server/src/modules/delegations/result.ts` (`ResultMember.state` 에 `"closed"`, `subsessionTitle?`)
- Create: `apps/server/src/modules/delegations/routes.ts` (`POST /api/v1/delegations/:id/gather-now`)
- Test: `apps/server/test/delegations.service.test.ts`, `apps/server/test/delegations.routes.test.ts`(새), `apps/server/test/roles.matrix.test.ts`

**Interfaces:**
- Consumes: Task 2 의 `DelegationMember.subsessionId`, `getConversation`, `subsessionStateOf`.
- Produces:
  - `DelegationService.openSubsessionDelegation(input: { anchor: Message; sourceRun: Run; subsessionIds: { agentId; conversationId }[]; blocked: { agentId; reason }[] }): void` — 위임 id = 앵커 글 id, 구성원은 서브세션 칸(+막힘 칸).
  - `DelegationService.onSubsessionClosed(conversationId: string): void` — 그 서브세션을 구성원으로 둔 위임의 대화를 다시 잰다. 위임이 이미 닫혔으면 `false` 를 돌려 Task 4 가 결과 시스템 글을 쓰게 한다 → 시그니처 `onSubsessionClosed(conversationId): { delegationOpen: boolean }`.
  - `DelegationService.gatherNow(delegationId: string, byUserId: string): void` — gathering 이 아니면 아무것도 안 한다. 시간 초과와 같은 `wake` 경로, 위임 행의 `gathered_by` 에 누른 사람 기록.
  - `DelegationService.closeWithoutWake(delegationId: string): void` — 열린 위임을 `stopped` 로 닫고 큐의 깨우기 런을 멈춘다(부모 세션 연쇄 닫기용, Task 4).
  - `memberSettled`: 서브세션 칸은 그 대화가 `closed` 일 때 끝남.
  - 결과 덩이: 서브세션 칸 → `@핸들 · 닫힘 · 「제목」` + `resultText`, 닫히지 않은 칸(정리 때) → `state: "timed_out"`, reason `확인 필요` 또는 `진행 중`.
  - 마감: `gatherTimeoutMinutes` 가 없으면 `deadlineAt: null`, `arm` 은 타이머를 걸지 않는다. 요약 `deadline` 은 있을 때만.
  - 권한: `gather-now` 는 그 위임 대화에 쓸 수 있는 사람(`assertChannelWritable` + 대화 읽기 판정, 닫힌 대화면 `CONVERSATION_CLOSED`).
- [ ] **Step 1: 실패 시험** — `delegations.service.test.ts` 새 `describe("subsession members")`: (a) 서브세션 셋 위임 → 둘 닫힘이면 깨우기 없음, 셋째 닫힘(`onSubsessionClosed`) → 깨우기 런 하나, 결과 본문에 세 `resultText`; (b) 마감 없는 정책 → 가짜 타이머 25 시간 흘려도 깨우기 없음(`deadlineAt === null`); (c) `gather now wakes once` — 둘 중 하나 닫힘에서 `gatherNow` 두 번 → 깨우기 하나, 결과에 `확인 필요`, 요약 `gatheredByPerson: true`; (d) 기존 멘션 위임 시험 중 60 분 기본 마감을 전제한 것은 정책에 `gatherTimeoutMinutes: 60` 을 넣도록 고친다(고친 시험 이름을 보고에 적는다); (e) 위임자 A 의 런이 바깥 위임 구성원일 때 A 가 연 서브세션 위임이 열려 있으면 바깥 구성원 칸은 끝나지 않음(`runSettled`). `delegations.routes.test.ts`: 쓸 수 있는 사람 200, 그룹 DM 비참여자 404, 닫힌 대화 409.
- [ ] **Step 2:** `pnpm -F @dodok/server test -- delegations` FAIL.
- [ ] **Step 3:** 구현. 라우트는 서버 앱 조립(`apps/server/src/app.ts` 의 라우트 등록 자리)에 넣고 `roles.matrix.test.ts` 표에 `POST /delegations/:id/gather-now` 를 member 이상 허용으로 더한다.
- [ ] **Step 4:** `pnpm -F @dodok/server test -- delegations roles.matrix` PASS(개수).
- [ ] **Step 5: Commit** `feat(server): subsession members and no default gather deadline`

### Task 4: `subsessions` 서비스 — 열기·닫기 예약·확정·연쇄·확인 필요

**Files:**
- Create: `apps/server/src/modules/subsessions/service.ts`
- Modify: `apps/server/src/modules/conversations/service.ts` (`setConversationClosed` 가 자식 있으면 `cascade` 요구, 닫힘을 서브세션 서비스에 알림)
- Modify: `apps/server/src/modules/runs/orchestrator.ts` 또는 서버 조립 — `run.state` 구독으로 `onRunState` 연결(위임 서비스가 구독하는 자리와 같은 곳)
- Modify: `apps/server/src/modules/push/triggers.ts` (확인 필요 푸시 대상 함수)
- Test: `apps/server/test/subsessions.service.test.ts`(새), `apps/server/test/conversations.close-runs.test.ts`, `apps/server/test/conversations.service.test.ts`

**Interfaces:**
- Consumes: Task 2 store, Task 3 `openSubsessionDelegation`·`onSubsessionClosed`, `RunGate["enqueue"]`, `createAgentMessage`·`createUserMessage`·`createSystemMessage`(`messages/service.ts`), `setConversationClosed`.
- Produces: `createSubsessionService(deps: { db; bus; enqueue: RunGate["enqueue"]; delegations: DelegationService; runs: { abortConversation(id): Promise<void> }; push?: PushSender; logger; now? }): SubsessionService`
  - `openByAgent(input: { run: Run; targets: SubsessionTarget[] }): Promise<{ anchorMessageId: string; subsessions: { agentId: string; conversationId: string }[]; blocked: { agentId: string; reason: string }[] }>`
    1. 부모 = `run.conversationId`. 부모 깊이 + 1 > `SUBSESSION_MAX_DEPTH` 면 `VALIDATION`. 시킨 사람(`run.requestedBy`)이 없으면 `FORBIDDEN`, 그 사람이 그 채널에서 세션을 만들 수 없으면(세션 정책 판정 함수 — `auth/policies.ts` 의 기존 것) `FORBIDDEN`.
    2. 대상을 그 세션의 에이전트(`sessionAgentIds`)·활성·보관 아님으로 풀고, 아닌 것은 `blocked`(`disabled`·`not_member`). 자기 자신이 대상이면 `VALIDATION`.
    3. 앵커 글: 위임자 이름의 에이전트 글(`runId` = run.id, 멘션 토큰 없음, 본문 `서브세션 n개로 맡김` + 대상 줄). 라우터를 거치지 않는다. 스레드 런이면 그 스레드에.
    4. 대상마다 `insertSubsession`(제목: 대상 `title` 또는 `@핸들 · 브리프 앞 40자`, agents = delegatee + delegator), 첫 글 = 브리프(위임자 이름, 대상 멘션 토큰, `runId` 없음 — 라우터를 거치지 않는다), 그 글을 트리거로 `enqueue({ agentId, triggerKind: "mention", relayDepth: 0, rootMessageId: brief.id, channelId, conversationId: child.id }, { message: brief, requestedBy: run.requestedBy })` — `RunPlan` 의 칸 이름은 `router/decide.ts` 의 것을 따른다. 관문이 null 이면 그 대상은 `blocked: run_limit`.
    5. `delegations.openSubsessionDelegation(...)`.
  - `openByPerson(input: { userId; parentConversationId; originMessageId?; targets }): Promise<같은 반환>` — 앵커 글은 시스템 글(kind `info`, 본문 같음), 위임 없음.
  - `reserveCloseByRun(input: { run: Run; result: string }): void` — `run.conversationId` 가 서브세션이 아니면 `VALIDATION`, 이미 닫힘·예약이면 `CONFLICT`. 예약 뒤 그 대화의 새 런 디스패치는 막는다(관문 쪽 검사: `close_pending_run_id` 가 있는 대화의 enqueue 는 null + 시스템 글 「닫는 중이라 답하지 않습니다」).
  - `closeByPerson(input: { userId; conversationId; result?: string; cascade?: boolean }): Promise<Conversation>` — 결과 없으면 `(결과 없음 — 사람이 닫음)`.
  - `onRunState(run: RunState): void` — 종료 런이 어떤 서브세션의 `close_pending_run_id` 면 `finalizeClose` + `afterClosed`. 종료 런의 대화가 서브세션이고 다른 대기·실행 런이 없으면 `needs_attention` 진입: `attention_notified_at` 이 비었으면 푸시(대상: 위임자 런의 시킨 사람 + 그 서브세션에 글을 쓴 사람, 사람이 연 것이면 연 사람) 후 시각 기록. 새 런이 서면 `attention_notified_at` 을 비운다. 상태가 바뀌면 `conversation.updated`.
  - `afterClosed(conversationId)`: `delegations.onSubsessionClosed` → `delegationOpen === false` 이고 앵커가 있으면 부모 대화의 앵커 스레드 자리에 결과 시스템 글(`서브세션 「제목」 결과` + resultText). 앵커 글 `message.updated`.
  - 연쇄: `setConversationClosed` 는 열린 자손이 있고 `cascade !== true` 면 `apiError("CONFLICT", …, { openSubsessions: n })`. `cascade` 면 자손을 깊은 것부터 `finalizeClose(resultText: "(부모 세션이 닫힘)")` 하고, 닫히는 대화들(부모 포함)이 연 열린 위임은 `delegations.closeWithoutWake` 로 닫는다. 부모 다시 열기는 자식을 건드리지 않는다.
  - `recoverOnBoot(): void` — `pendingCloses` 중 런이 끝난 것을 확정한다.
- [ ] **Step 1: 실패 시험** — `subsessions.service.test.ts`: `openByAgent` 대상 셋(하나 보관) → 서브세션 둘·blocked 하나·앵커 글 하나·브리프 런 둘(`relayDepth === 0`, 세션 키 둘째 값 = 자식 id); 깊이 2 서브세션 안에서 열기 → VALIDATION; 시킨 사람 없음 → FORBIDDEN; `close is reserved until the calling run ends`; 예약 중 사람 글 → 런 없음 + 시스템 글; `needs_attention` 진입 시 푸시 한 번(두 번째 종료 런에서 다시 안 감, 새 런 뒤 다시 들어서면 다시 감); `closing parent cascades`; 위임이 이미 닫힌 뒤 다시 열고 닫기 → 부모에 결과 시스템 글, 깨우기 런 없음; `recover reserved close on boot`. `conversations.close-runs.test.ts`: 서브세션 없는 세션 닫기는 지금 그대로(회귀).
- [ ] **Step 2:** `pnpm -F @dodok/server test -- subsessions conversations` FAIL.
- [ ] **Step 3:** 구현과 서버 조립(위임 서비스를 만드는 자리에서 함께 만들고 `recoverOnBoot` 를 위임 복구 **앞**에 부른다 — 확정이 위임을 풀 수 있다).
- [ ] **Step 4:** 같은 명령 PASS(개수).
- [ ] **Step 5: Commit** `feat(server): subsession service`

### Task 5: 라우터 — 서브세션 안 자동 응답 격리

**Files:**
- Modify: `apps/server/src/modules/router/service.ts` (`routeMessage` 의 `members` 를 서브세션이면 참여자로 거른다)
- Test: `apps/server/test/router.service.test.ts`

**Interfaces:**
- Consumes: Task 2 `subsessionAgentIds`, `getConversation`.
- Produces: 서브세션 대화에서 `decideRuns` 에 넘기는 `members` 는 에이전트 행 중 `subsessionAgentIds` 에 든 것만 `autoRespond` 를 유지한다(나머지는 `autoRespond: false` 로 복사). 멘션으로 부른 비참여 에이전트는 그대로 런이 서되 참여자로 더하지 않는다(스펙이 「단순한 쪽을 골라도 된다」고 남김 — 내 판단).
- [ ] **Step 1: 실패 시험** — `router.service.test.ts` `describe("subsession")`: (a) 채널 자동 응답 에이전트 X, 서브세션 참여자 B·A → 사람 글(멘션 없음)에 X 런 없음, B 가 자동 응답이면 B; (b) `mention of delegator inside subsession wakes delegator there` — B 의 런 글이 `@A` → A 런 하나, 그 런 세션 키 = `dodokSessionKey` 의 서브세션 대화 id, 위임 억제에 걸리지 않음; (c) 서브세션 안 B → C 멘션은 서브세션 안 보통 위임(`onRouted` 의 위임 대화 = 서브세션).
- [ ] **Step 2:** `pnpm -F @dodok/server test -- router.service` FAIL((a) 만 실패해도 된다 — (b)(c)는 회귀 고정).
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** PASS(개수).
- [ ] **Step 5: Commit** `feat(server): isolate auto-respond in subsessions`

### Task 6: 제어 도구 처리기 — `agent` 접근·두 도구

**Files:**
- Modify: `apps/server/src/modules/control/service.ts` (`run` — `access === "agent"` 는 `p.via === "agent"` 와 `p.runId` 필수, 확인 카드 없음, 쓰기 레이트 버킷은 쓰기와 같이)
- Modify: `apps/server/src/modules/control/handlers.ts` (`HANDLERS.open_subsessions`·`close_subsession`, `HandlerContext.subsessions`)
- Modify: `apps/server/src/modules/control/mcp.ts` (`tools/list` 에서 `access === "agent"` 뺌, 불러도 `NOT_FOUND`)
- Test: `apps/server/test/control.service.test.ts`, `apps/server/test/control.mcp.test.ts`

**Interfaces:**
- Consumes: Task 4 `openByAgent`·`reserveCloseByRun`.
- Produces: `open_subsessions` 결과 `{ anchorMessageId, subsessions: [{ handle, conversationId, title }], blocked: [{ handle, reason }] }`, `close_subsession` 결과 `{ closing: true, conversationId }`. 역할 판정은 `authorizeRead` 로 두고(세션 정책 판정은 서비스가 한다) 처리기의 `access` 는 그 런의 대화를 읽을 수 있는지(`readableConversation` 과 같은 것).
- [ ] **Step 1: 실패 시험** — `control.service.test.ts`: 에이전트 주체로 `open_subsessions` → 확인 카드 요청 없음(`confirmations.request` 가짜가 불리지 않음), 결과 꼴; 주체 `via: "pat"` 이면 `NOT_FOUND`; `close_subsession` 을 서브세션 밖 런에서 → `VALIDATION`. `control.mcp.test.ts`: `tools/list` 에 두 이름이 없다.
- [ ] **Step 2:** `pnpm -F @dodok/server test -- control` FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** PASS(개수).
- [ ] **Step 5: Commit** `feat(server): subsession control tools`

### Task 7: REST·목록·인바운드 헤더 (서버)

**Files:**
- Create: `apps/server/src/modules/subsessions/routes.ts` — `POST /api/v1/conversations/:id/subsessions`(사람 열기, 본문 `OpenSubsessionsBody`), `POST /api/v1/conversations/:id/close-subsession`(본문 `CloseSubsessionBody`, 쿼리 없이 `cascade` 는 `PATCH` 쪽만)
- Modify: `apps/server/src/modules/conversations/routes.ts` (`PATCH` 가 `cascade` 를 넘김, `CONFLICT` 세부 실음)
- Modify: `apps/server/src/modules/conversations/service.ts` (`listConversations` 는 최상위만 — `parent_conversation_id IS NULL`, 쿼리 `parentId` 를 받으면 그 자식만)
- Modify: `apps/server/src/modules/runs/context.ts` (인바운드에 `subsession` 칸)
- Modify: `apps/server/src/auth/channel-access.ts` (서브세션 읽기 = 루트 조상 대화 읽기 판정)
- Test: `apps/server/test/subsessions.routes.test.ts`(새), `apps/server/test/conversations.routes.test.ts`, `apps/server/test/roles.matrix.test.ts`, 인바운드 문맥 시험(`apps/server/test/runs.context.test.ts` — 없으면 `grep -rln "conversationTitle" apps/server/test` 로 찾은 파일, 이름을 보고에 적는다)

**Interfaces:**
- Consumes: Task 4 서비스, Task 1 `InboundDeliver.subsession`.
- Produces: `ListConversationsQuery` 에 `parentId?: Id`(shared `control/rest-bodies.ts` — `list_conversations` 도구도 같이 받는다). 목록 행의 `Conversation.subsession` 은 `rowToConversation` 이 채운다. 인바운드 `subsession = { parentTitle: 부모 제목, delegatorHandle?: delegatorOf 의 핸들, depth }` — 서브세션 대화의 런에만.
- [ ] **Step 1: 실패 시험** — routes: 사람 열기 201·세션 정책 `managers` 인 채널의 member 403·그룹 DM 비참여자 404; 사람 닫기 결과 저장; `PATCH closed:true` 자식 열림 → 409 + `openSubsessions`; 목록 최상위만·`parentId` 자식만. 문맥: 서브세션 런 인바운드에 `subsession.parentTitle`, 본 세션 런엔 없음, 브리프 런의 최근 대화 창에 부모 글이 없다. `roles.matrix.test.ts` 에 두 POST.
- [ ] **Step 2:** `pnpm -F @dodok/server test -- subsessions.routes conversations.routes roles.matrix <문맥 시험>` FAIL.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** PASS(개수). 이어서 `pnpm -F @dodok/server test` 전체 혼자 PASS(개수).
- [ ] **Step 5: Commit** `feat(server): subsession routes and inbound header`

### Task 8: 플러그인·러너 — 새 도구와 헤더 줄

**Files:**
- Modify: `packages/openclaw-plugin/openclaw.plugin.json` (`contracts.tools` 에 `dodok_open_subsessions`·`dodok_close_subsession`)
- Modify: `packages/openclaw-plugin/src/context.ts` (헤더 `세션:` 줄 다음에 `formatSubsessionLine`)
- Modify: `packages/shared/src/runner/prompt.ts` (턴 사실의 세션 줄 다음에 같은 줄 — `subsession` 입력 칸 선택)
- Modify: `packages/claude-runner/src/` 의 프롬프트 입력 조립 자리(`conversationTitle` 을 넘기는 곳 — `grep -rn conversationTitle packages/claude-runner/src`)
- Test: `packages/openclaw-plugin/test/manifest.test.ts`(또는 `contracts.tools` 를 대조하는 기존 시험), `packages/openclaw-plugin/test/context.test.ts`, `packages/shared/test/runner-prompt.test.ts`(`runner/prompt.ts` 를 시험하는 기존 파일 — 이름이 다르면 보고), `packages/claude-runner/test/control-tools.test.ts`
- [ ] **Step 1: 실패 시험** — 매니페스트 = `CONTROL_PLUGIN_TOOL_NAMES`(새 둘 포함); 헤더에 `subsession` 있으면 `서브세션:` 줄, 없으면 없음; 러너 `createControlTools` 이름 목록에 둘.
- [ ] **Step 2:** `pnpm -F @dodok/openclaw-plugin test && pnpm -F @dodok/shared test && pnpm -F @dodok/runner test` FAIL.
- [ ] **Step 3:** 구현. 판 올리기·배포는 이 계획 밖(`docs/guides/plugin-release.md`·`runner-release.md` — 병합 뒤 사람 몫으로 보고에 적는다).
- [ ] **Step 4:** PASS(개수).
- [ ] **Step 5: Commit** `feat(plugin,runner): subsession tools and header line`

### Task 9: 웹 — 세션 목록·서브세션 머리·닫기

**Files:**
- Modify: `apps/web/src/features/conversations/ConversationList.tsx` (부모 아래 들여쓴 자식 줄, 접기, 상태 점 `open`·`needs_attention`·`closing`·`closed`)
- Modify: `apps/web/src/features/conversations/queries.ts` (자식 목록 `parentId` 쿼리), `mutations.ts`(사람 열기·닫기·`cascade`), `cache.ts`(`conversation.updated` 가 자식 줄을 갈아 끼움)
- Create: `apps/web/src/features/conversations/SubsessionHeader.tsx` (제목 · 「↖ 본 세션 『제목』」 링크 · 브리프 펼치기 · 「닫기」)
- Create: `apps/web/src/features/conversations/CloseSubsessionDialog.tsx` (결과 입력, 마지막 에이전트 글 미리 채움)
- Create: `apps/web/src/features/conversations/OpenSubsessionDialog.tsx` (에이전트 여럿·대상마다 브리프·제목)
- Modify: 세션 닫기 확인 자리(`ClosedNotice.tsx` 또는 닫기 버튼이 있는 컴포넌트) — `CONFLICT` + `openSubsessions` 면 「열린 서브세션 n개도 함께 닫습니다」 확인 후 `cascade: true`
- Modify: 메시지 메뉴(`apps/web/src/features/messages/MessageItem.tsx` 의 메뉴 항목) — 「서브세션 열기」
- Test: `apps/web/src/features/conversations/conversations.test.tsx`, `apps/web/src/features/conversations/subsessions.test.tsx`(새)
- [ ] **Step 1: 실패 시험** — 목록: 자식이 부모 아래 들여쓰고 `needs_attention` 점; 머리: 본 세션 링크가 부모 URL; 닫기 대화상자 미리 채움·제출 본문; 부모 닫기 409 → 확인 → 두 번째 요청에 `cascade: true`; 열기 대화상자: 대상 둘 → 본문 targets 둘.
- [ ] **Step 2:** `pnpm -F @dodok/web test -- conversations subsessions` FAIL.
- [ ] **Step 3:** 구현(기존 컴포넌트·스타일 재사용).
- [ ] **Step 4:** PASS(개수).
- [ ] **Step 5: Commit** `feat(web): subsession list, header and dialogs`

### Task 10: 웹 — 앵커 글 카드·위임 상태 줄

**Files:**
- Create: `apps/web/src/features/messages/SubsessionAnchor.tsx` (대상 줄: 핸들 · 제목 · 상태 · 링크. 데이터는 앵커 글의 `delegation` 요약 + 자식 목록 쿼리)
- Modify: `apps/web/src/features/messages/MessageItem.tsx` (앵커 글이면 카드), `DelegationStatus.tsx` (마감 없으면 경과 시간 `n분째`, `gatheredByPerson` 이면 「사람이 정리함」, gathering 중 「지금까지로 정리」 단추 → `POST /delegations/:id/gather-now`)
- Test: `apps/web/src/features/messages/DelegationStatus.test.tsx`(기존이면 그 파일, 없으면 새로), `apps/web/src/features/messages/SubsessionAnchor.test.tsx`(새)
- [ ] **Step 1: 실패 시험** — 마감 없는 요약 → `12분째`; 단추 누름 → 요청 하나, 요약 갱신 뒤 단추 사라짐; 앵커 카드 대상 셋 상태 표시·링크.
- [ ] **Step 2:** `pnpm -F @dodok/web test -- DelegationStatus SubsessionAnchor` FAIL.
- [ ] **Step 3:** 구현. 앵커 글을 알아보는 표지는 메시지 요약 `delegation.subsessions === true`(Task 1).
- [ ] **Step 4:** PASS(개수). `pnpm -F @dodok/web test` 전체 혼자 PASS(개수).
- [ ] **Step 5: Commit** `feat(web): subsession anchor card and gather-now`

### Task 11: dev:fake 「서브세션」 대본

**Files:**
- Modify: `apps/server/scripts/dev-fake.ts` (대본 키워드 `서브세션`: 사무실 `@dev` 가 `open_subsessions` 로 `fin`·`coder` 에게 맡김 → `fin` 은 곧바로 `close_subsession`, `coder` 는 `@dev` 에게 질문하고 런을 끝내 「확인 필요」)
- Test: dev:fake 대본 시험(위임 대본을 시험하는 기존 파일 — `grep -rln "위임" apps/server/test` 로 찾아 같은 파일에, 이름 보고)
- [ ] **Step 1~5:** 실패 시험(대본 실행 뒤 서브세션 둘·하나 닫힘·하나 `needs_attention`·위임 `1/2`) → 구현 → PASS → Commit `feat(server): dev:fake subsession script`. AGENTS.md 소스(`.ruler/AGENTS.md`)의 `웹 손 확인` 대본 키워드 목록에 「서브세션」 한 구절을 더하고 `pnpm exec guideline apply`.

### Task 12: 문서

**Files:**
- Modify: `docs/guides/agent-guide.md`(서브세션 헤더 줄·두 도구·「닫아야 끝난다」·브리프만 받는다), `docs/manual/user-guide.md`(열기·들어가기·닫기·확인 필요·지금까지로 정리·부모 닫기), `docs/guides/plan.md`(10장 새 결정 행 #33 — 사용자가 정한 것 다섯 줄, #31 의 「기본 60분」 → 「기본 마감 없음(2026-12-10 서브세션 스펙)」, 8장 완료 줄), `docs/superpowers/specs/2026-10-25-channel-sessions-design.md`(1장 「하지 않는다」의 해당 줄 끝에 「→ 서브세션 스펙이 연다」), `docs/superpowers/specs/2026-12-02-delegation-gather-design.md`(머리에 「시간 초과 기본값은 2026-12-10 서브세션 스펙이 없앴다」), `.ruler/AGENTS.md`(세션 키 불변 규칙에 「서브세션도 그 대화 id」) + `pnpm exec guideline apply`, 스펙 상태 「승인(2026-12-10)」.
- [ ] **Step 1:** 고친 뒤 `---` 앞 빈 줄·표 줄을 눈으로 본다(oxfmt 는 md 를 보지 않는다). `git status` 에 생성물이 추적 변경으로 뜨지 않는지.
- [ ] **Step 2: Commit** `docs: subsessions`

### 마지막: 손 확인 (워커, 브라우저)

`pnpm -F @dodok/server dev:fake` + `pnpm -F @dodok/web dev`, http://localhost:5173. 씨앗 채널에서 `@dev 서브세션` → 세션 목록에 자식 둘, 앵커 카드 `1/2`, `coder` 서브세션 「확인 필요」 점, 들어가서 사람 글 → 런, 「닫기」 대화상자 미리 채움 → 닫으면 본 세션에 정리 글 하나. 부모 세션 닫기 → 확인 대화상자. 네가 연 탭은 네가 닫아라. 실기기 푸시는 사람 몫으로 보고.
