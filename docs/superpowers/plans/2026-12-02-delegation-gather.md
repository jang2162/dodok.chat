# 위임하고 모아 받기 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 워커(`scripts/orca-worker.sh`)가 태스크를 맡는다 — `docs/guides/worktree-workflow.md`.

**Goal:** 에이전트가 다른 에이전트를 부르면 서버가 결과를 모아 위임자를 한 번만 깨우고, 그 정리 글과 진행 상태·한도 카드가 화면에 숨지 않게 한다.

**Architecture:** 서버에 `delegations` 모듈을 새로 둔다. 라우터가 에이전트 글의 릴레이를 만들 때 위임 기록을 만들고 위임자 되부름을 억제한다. 런 종료(`run.state`)마다 열린 위임을 다시 재고, 다 끝나거나 마감이 지나면 `triggerKind: "gather"` 런을 관문(`RunGate.enqueue`)으로 넣는다. 결과 본문은 위임 기록에 두고 인바운드에는 기존 `kind: "interaction"` 모양(작성자 `system`)으로 싣는다. 웹은 `gather` 런을 묶음 앵커에서 빼고, 메시지의 `delegation` 요약으로 상태 줄을 그린다.

**Tech Stack:** TypeScript, Zod(packages/shared), Fastify + drizzle(SQLite) + Socket.IO(apps/server), React + TanStack Query + zustand(apps/web), vitest.

**Spec:** `docs/superpowers/specs/2026-12-02-delegation-gather-design.md`

## Global Constraints

- 원격 Gateway 플러그인은 정확 핀이다 — `InboundDeliver.kind` 에 새 값을 더하지 않는다. 깨우기 인바운드는 `kind: "interaction"`, 작성자 `{ type: "system", handle: "dodok", displayName: "위임 결과" }`.
- 러너 npm 판도 따로 돈다 — 러너 패키지(`packages/claude-runner`)는 고치지 않는다.
- 세션 키는 `dodokSessionKey`·`parseDodokSessionKey` 로만(AGENTS.md 불변 규칙).
- 외부 입력은 경계에서 Zod 파싱. `packages/shared` 는 Node 전용 API 금지.
- 시간 초과 기본값 60분(스펙 「시간 초과」), 채널 릴레이 정책 칸 `gatherTimeoutMinutes`(1~1440).
- 깨우기 런 `relayDepth` = 그 위임 아래 런(구성원·중첩 정리 런)의 가장 깊은 값, 런이 하나도 없으면 위임자 런 + 1(스펙 「깨우기」).
- 결과 본문 상한: 구성원 하나 4,000자, 전체 24,000자(내 판단 — 스펙이 빌더에게 남김).
- 커밋은 경로 명시 stage, Conventional Commits(패키지 스코프). `pnpm test` 를 typecheck·build 와 동시에 돌리지 않는다.
- 마이그레이션 번호는 `apps/server/drizzle/` 의 다음 번호(지금 마지막 `0049`) — 그 폴더의 생성 절차(drizzle-kit)를 따른다.

## Review Focus

1. 위임이 열린 동안 구성원 답이 위임자를 멘션 → 위임자 런이 따로 생기지 않는다(Task 5 시험).
2. A→B→깨우기 A→B… 반복이 `maxRelayTurns` 에서 멈춘다(Task 5 시험 — 기본 4턴).
3. 모으는 중 서버 재시작 → 부팅 뒤 구성원은 `SERVER_RESTART` 실패로 닫히고 위임자는 한 번 깨어난다, 마감이 지났으면 시간 초과로(Task 3 시험).
4. 위임자 런이 아직 도는 중에 위임이 닫힘 → 깨우기 런은 같은 세션 큐에서 뒤에 서고 둘째 깨우기는 없다(Task 5 시험).
5. 사람이 위임자 런을 중지 → 깨우지 않고 상태 `stopped`, 구성원은 계속 돈다(Task 3 시험).

---

### Task 1: shared 계약

**Files:**
- Modify: `packages/shared/src/domain/index.ts` (`RunTriggerKind`, `RelayPolicy`, `MessageRunRoot`, `MessageRootRun`, `RunState`, `Message`)
- Test: `packages/shared/test/domain.test.ts`

**Interfaces:**
- Produces:
  - `RunTriggerKind` 에 `"gather"`.
  - `RelayPolicy.gatherTimeoutMinutes: z.int().min(1).max(1440).optional()`, `export const DEFAULT_GATHER_TIMEOUT_MINUTES = 60`.
  - `export const DelegationStatus = z.enum(["gathering", "summarizing", "done", "failed", "stopped", "no_delegator", "wake_blocked"])`.
  - `export const MessageDelegation = z.object({ status: DelegationStatus, total: z.int().min(0), finished: z.int().min(0), deadline: IsoDateTime, timedOut: z.literal(true).optional(), wakeRunId: Id.optional() })`, `Message.delegation: MessageDelegation.optional()`.
  - `MessageRunRoot.gather`, `MessageRootRun.gather`, `RunState.gather`: 모두 `z.literal(true).optional()`.

- [ ] **Step 1: 실패 시험** — `domain.test.ts` 에 `describe("delegation contracts")`: `RunTriggerKind.parse("gather")` 통과, `RelayPolicy.parse({})` 의 `gatherTimeoutMinutes` 가 `undefined`, `RelayPolicy.parse({ gatherTimeoutMinutes: 0 })` 실패·`1441` 실패, `Message.parse({...기존 픽스처, delegation: { status: "gathering", total: 7, finished: 2, deadline: "2026-12-02T02:00:00.000Z" } })` 통과, `status: "x"` 실패, `RunState.parse({...픽스처, gather: true})` 통과.
- [ ] **Step 2:** `pnpm -F @dodok/shared test -- domain` → 새 시험 FAIL.
- [ ] **Step 3:** 위 Produces 그대로 구현. `InboundDeliver.kind` 는 건드리지 않는다.
- [ ] **Step 4:** `pnpm -F @dodok/shared test` PASS(실행 개수 기록), `pnpm typecheck` — 새 enum 값으로 깨지는 `switch` 가 있으면 그 자리에서 `gather` 를 `relay` 와 같은 갈래로 둔다(서버 `runs/machine.ts` 등, 고친 파일을 보고에 적는다).
- [ ] **Step 5: Commit** `feat(shared): delegation gather contracts`

### Task 2: 위임 저장소

**Files:**
- Modify: `apps/server/src/db/schema.sqlite.ts` (새 테이블 둘)
- Create: `apps/server/drizzle/0050_delegations.sql` (+ `meta` 갱신, drizzle-kit 생성)
- Create: `apps/server/src/modules/delegations/store.ts`
- Test: `apps/server/test/delegations.store.test.ts`

**Interfaces:**
- Consumes: Task 1 `DelegationStatus`.
- Produces (`store.ts`):
  - 테이블 `delegations`: `id`(= 위임 글 M 의 id, PK), `channelId`, `conversationId`, `threadRootId`(null), `delegatorAgentId`, `delegatorRunId`, `status`(DelegationStatus), `deadlineAt`, `timedOut`(bool), `wakeRunId`(null), `resultText`(null), `createdAt`, `closedAt`(null). 인덱스 `(conversationId, status)`, `(delegatorRunId)`.
  - 테이블 `delegation_members`: `delegationId`, `position`, `agentId`, `runId`(null), `blockedReason`(null, text). PK `(delegationId, position)`, 인덱스 `(runId)`.
  - `type Delegation`, `type DelegationMember` (행 → 도메인 변환).
  - `insertDelegation(db, d: NewDelegation, members: NewMember[]): Delegation`
  - `getDelegation(db, id): Delegation | undefined`, `listMembers(db, id): DelegationMember[]`
  - `listOpenDelegations(db, filter?: { conversationId?: string }): Delegation[]` — status `gathering`·`summarizing`
  - `delegationsOfMemberRun(db, runId): Delegation[]`, `delegationsOpenedByRun(db, runId): Delegation[]`, `delegationByWakeRun(db, runId): Delegation | undefined`
  - `updateDelegation(db, id, patch: Partial<Pick<Delegation, "status" | "timedOut" | "wakeRunId" | "resultText" | "closedAt">>): Delegation`
  - `replaceMemberRun(db, delegationId, position, runId): void`

- [ ] **Step 1: 실패 시험** — 넣고 읽기, 열린 것만 고르기, 구성원 런으로 찾기, 깨우기 런으로 찾기, `replaceMemberRun` 뒤 `listMembers` 의 runId 가 바뀜.
- [ ] **Step 2:** `pnpm -F @dodok/server test -- delegations.store` FAIL.
- [ ] **Step 3:** 스키마·마이그레이션·store 구현(기존 `runs/store.ts` 의 행 변환 방식을 따른다).
- [ ] **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(server): delegations store`

### Task 3: 위임 서비스 — 판정·결과·마감·복구

**Files:**
- Create: `apps/server/src/modules/delegations/service.ts`, `apps/server/src/modules/delegations/result.ts`
- Test: `apps/server/test/delegations.service.test.ts`

**Interfaces:**
- Consumes: Task 2 store, `runs/store.ts` (`getRun`, `listOpenRuns`), `ops/budget.ts` 의 `RunGate["enqueue"]`.
- Produces:
  ```ts
  export type DelegationService = {
    /** 라우터가 에이전트 글 M 의 릴레이를 만든 뒤. 구성원(런 또는 막힘)이 하나 이상일 때만 만든다 */
    onRouted(input: { message: Message; sourceRun: Run; runs: Run[]; blocked: { agentId: string; reason: string }[] }): void;
    /** 이 글(sourceRun 의 글)이 targetAgentId 를 부른 것을 억제할까 — sourceRun 이 target 이 연 열린 위임의 아래에 있으면 true */
    suppressesRelay(sourceRun: Run, targetAgentId: string): boolean;
    /** run.state 구독자 — 종료면 그 대화의 열린 위임을 다시 잰다. queued 이고 parentRunId 가 구성원이면 칸을 갈아 끼운다 */
    onRunState(run: RunState): void;
    recoverOnBoot(): Promise<void>;
    stop(): void;
  };
  export function createDelegationService(deps: {
    db: Db; bus: ServerBus; enqueue: RunGate["enqueue"]; logger: OrchestratorLogger;
    now?: () => Date; setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout;
  }): DelegationService;
  // result.ts
  export function buildResultText(input: { delegationMessage: Message; members: ResultMember[] }): string;
  export type ResultMember = { handle: string; state: "done" | "error" | "aborted" | "blocked" | "timed_out"; body?: string; reason?: string };
  ```
- 판정 규칙(스펙 「끝났다의 판정」): `runSettled(runId)` = 런 종료 && `backgroundOriginRunId = runId` 인 열린 런 없음 && 그 런이 연 위임이 모두 닫힘(`done`·`failed`·`stopped`·`no_delegator`·`wake_blocked`) && 각 위임의 `wakeRunId` 가 있으면 그 런도 `runSettled`. 막힌 칸은 처음부터 끝남.
- 「아래에 있다」(억제): 런에서 위로 오른다 — 구성원이면 그 위임 → 위임자 런, 깨우기 런이면 그 위임 → 위임자 런, `backgroundOriginRunId`·`parentRunId` 면 그 런. 오르는 길에 `delegatorAgentId === target` 이고 열린 위임이 있으면 true. 깊이 상한 32.
- 닫기: 모두 끝남 → `summarizing` + 깨우기, 마감 → `timedOut: true` + 깨우기, 위임자 런 `aborted` → 그 런이 연 열린 위임 전부 `stopped`(깨우지 않음), 위임자 보관·비활성·채널 보관 → `no_delegator`. 깨우기 런이 끝나면 `done`(done) 또는 `failed`(error·aborted). `enqueue` 가 `null` → `wake_blocked`.
- 결과 본문 모양(`buildResultText`, 상한은 Global Constraints):
  ```
  [위임 결과] 맡긴 글: <M 본문 첫 줄 120자>
  - @fin · 끝남
  <그 구성원의 마지막 에이전트 글 — 중첩이면 그 정리 런의 마지막 글>
  - @dev-home · 실패 — <error.message>
  - @coder · 막힘 — 릴레이 한도
  - @x · 시간 초과 — 아직 실행 중
  ```
- 상태가 바뀔 때마다 M 을 `hydrateForClient` 로 읽어 `bus.emit("message.updated", { message })`(Task 6 이 `delegation` 을 싣는다).

- [ ] **Step 1: 실패 시험**(서비스 단위, 테스트 DB 헬퍼와 가짜 `enqueue` 로):
  - `"wakes the delegator once when all members finish"` — 구성원 둘 종료 → `enqueue` 1회, plan `{ agentId: A, triggerKind: "gather", relayDepth: RA.relayDepth + 1 }`, 위임 `summarizing`.
  - `"does not wake while a member is still running"`.
  - `"nested: waits for the member's own gather run"` — B 가 C 에게 위임, C 끝 → B 깨움, B 정리 런 끝 → 그제야 A 깨움, A 의 relayDepth = C 의 깊이.
  - `"times out at the deadline with partial results"` — 가짜 타이머 60분 → `timedOut: true`, 결과에 `시간 초과 — 아직 실행 중`.
  - `"stops without waking when the delegator run is aborted"` — 상태 `stopped`, `enqueue` 0회.
  - `"all blocked closes immediately"` — 막힘만 → 즉시 깨움, relayDepth = RA + 1.
  - `"wake blocked by the gate"` — `enqueue` 가 null → `wake_blocked`.
  - `"recoverOnBoot re-arms deadlines and evaluates"` — 서비스를 새로 만들고 `recoverOnBoot` → 이미 끝난 구성원이면 깨움, 마감 지났으면 시간 초과로 깨움.
  - `"suppressesRelay"` — 구성원 런·그 아래 중첩 런의 글이 A 를 부르면 true, 위임이 닫힌 뒤면 false, A 가 아닌 대상이면 false.
  - `"retry replaces the member slot"` — `parentRunId` 가 구성원인 queued 런 → 칸 갈아 끼움, 위임이 닫혔으면 그대로.
  - `buildResultText` — 구성원 하나 4,000자·전체 24,000자 자름.
- [ ] **Step 2:** FAIL 확인.
- [ ] **Step 3:** 구현. 재평가는 「종료된 런의 대화의 열린 위임 전부」를 다시 잰다(대화당 열린 위임은 적다).
- [ ] **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(server): delegation gather service`

### Task 4: 깨우기 런의 전달

**Files:**
- Modify: `apps/server/src/modules/runs/orchestrator.ts` (`EnqueueTrigger`, `enqueueRun` 의 `triggerMessageId`)
- Modify: `apps/server/src/modules/runs/context.ts` (`InboundTrigger`, `buildInboundDeliver` 의 gather 갈래)
- Modify: `apps/server/src/modules/runs/store.ts` (`toRunState` 의 `gather`)
- Modify: `apps/server/src/modules/components/service.ts` (다시 실행 — 원래 런이 `gather` 면 같은 결과 본문으로)
- Test: `apps/server/test/runs.context.test.ts`, `apps/server/test/runs.orchestrator.test.ts`, `apps/server/test/components.retry.test.ts`(없으면 다시 실행 시험이 있는 기존 파일 — 고른 이름을 보고에 적는다)

**Interfaces:**
- Produces: `EnqueueTrigger.gather?: { delegationId: string; messageId: string; text: string }`, `InboundTrigger.gather?: { messageId: string; text: string }`. `enqueueRun` 은 `triggerMessageId: trigger.message?.id ?? trigger.gather?.messageId`.
- `buildInboundDeliver` gather 갈래: `kind: "interaction"`, `message = { id: gather.messageId, author: { type: "system", handle: "dodok", displayName: "위임 결과" }, text: gather.text, attachments: [], ts: now }`, 최근 대화는 그 대화(스레드면 그 스레드)의 **지금까지** 글(포함) — 구성원 답이 맥락에 들어가게.
- 다시 실행: 원래 런 `triggerKind === "gather"` 면 `getDelegation(db, run.triggerMessageId)` 의 `resultText` 로 `trigger.gather` 를 다시 만든다(위임 id = M 의 id).

- [ ] **Step 1: 실패 시험** — context: gather 트리거의 인바운드가 `InboundDeliver.parse` 를 통과하고 `kind === "interaction"`, 작성자 system, 최근 대화에 M 뒤의 구성원 글이 들어 있음. orchestrator: gather 런의 `triggerMessageId === M`, `run.state` 에 `gather: true`. 다시 실행: gather 런을 다시 실행하면 새 런의 인바운드 본문이 같은 결과 본문.
- [ ] **Step 2:** FAIL. **Step 3:** 구현. **Step 4:** PASS.
- [ ] **Step 5: Commit** `feat(server): deliver gather wake runs`

### Task 5: 라우터·배선

**Files:**
- Modify: `apps/server/src/modules/router/service.ts` (`routeMessage`)
- Modify: `apps/server/src/wiring.ts`, `apps/server/src/app.ts` (서비스 생성, `run.state` 구독, `recoverOnBoot` 순서 — 오케스트레이터 다음)
- Test: `apps/server/test/router.service.test.ts`, `apps/server/test/app.wiring.test.ts`, `apps/server/test/roles.matrix.test.ts`(릴레이 경로 공통 검사가 깨지면)

**Interfaces:**
- Consumes: Task 3 `DelegationService`.
- `routeMessage`: `sourceRun` 이 있으면 `decision.runs` 에서 `delegations.suppressesRelay(sourceRun, plan.agentId)` 인 것을 뺀다(억제는 시스템 카드를 남기지 않는다). 남은 계획을 넣은 결과(런 또는 관문 `null` → 막힘 `run_limit`, 그룹 DM 관문 → 막힘 `dm_access`)와 `decision.blocked` 를 모아 `delegations.onRouted` 를 부른다.

- [ ] **Step 1: 실패 시험**(라우터 + 실제 서비스 + 가짜 어댑터, 기존 router.service 시험 헬퍼):
  - `"agent reply mentioning its delegator does not start a relay run while gathering"`.
  - `"delegator is woken once after both members reply"` — 구성원 둘이 모두 A 를 멘션해도 A 런은 gather 하나.
  - `"ping-pong stops at maxRelayTurns"` — A 가 정리 런마다 B 를 다시 부르는 가짜 대본, `maxRelayTurns: 4` → 깊이 4 를 넘는 위임에서 `relay_limit`, 그 뒤 A 를 한 번 깨우고 끝(무한 반복 없음).
  - `"wake queues behind a still-running delegator run"` — RA 가 아직 `streaming` 인 채 구성원 종료 → gather 런 `queued`, RA 끝난 뒤 시작, gather 런 하나.
  - wiring: 부팅 시 `delegations.recoverOnBoot` 가 `orchestrator.recoverOnBoot` 뒤에 불린다.
- [ ] **Step 2:** FAIL. **Step 3:** 구현. **Step 4:** `pnpm -F @dodok/server test`(혼자, 실행 개수) PASS.
- [ ] **Step 5: Commit** `feat(server): route agent delegations through gather`

### Task 6: 메시지에 위임 요약·gather 표지 싣기

**Files:**
- Modify: `apps/server/src/modules/messages/service.ts` (`hydrateForClient` 에 `withDelegations`, `withRunRoots`·`withRootRuns` 에 `gather`)
- Test: `apps/server/test/messages.service.test.ts`

**Interfaces:**
- Produces: `withDelegations(db, msgs: Message[]): Message[]` — 위임 행이 있는 글에 `delegation: { status, total, finished, deadline, timedOut?, wakeRunId? }`(`finished` 는 Task 3 의 `runSettled` 기준 — 서비스와 같은 함수를 `delegations/service.ts` 에서 내보내 쓴다: `export function delegationSummary(db, id): MessageDelegation`). 대상이 없으면 질의하지 않는다(N+1 없음).

- [ ] **Step 1: 실패 시험** — 위임 글을 REST 로 읽으면 `delegation` 이 실림, 깨우기 런의 답 `runRoot.gather === true`, M 의 `rootRuns` 의 gather 런 `gather: true`, 위임 없는 페이지는 추가 질의 0(기존 질의 수 시험 방식).
- [ ] **Step 2–4:** FAIL → 구현 → PASS.
- [ ] **Step 5: Commit** `feat(server): hydrate delegation summaries`

### Task 7: 웹 묶음 — 정리 글 자리·한도 카드·줄 상태

**Files:**
- Modify: `apps/web/src/features/messages/bundles.ts` (`BundleRun.gather`, `BundleLane.waitingBelow`, `computeBundles`)
- Modify: `apps/web/src/features/runs/runStore.ts` (`RunRoot.gather` ← `RunState.gather`)
- Modify: `apps/web/src/features/messages/MessageList.tsx` (BundleRun 만들 때 gather 넘김)
- Modify: `apps/web/src/features/messages/ReplyBundle.tsx` (`waitingBelow` 표시 「아래 일 기다리는 중」, 대기 `queued` 문구)
- Test: `apps/web/src/features/messages/bundles.test.ts`, `apps/web/src/features/messages/ReplyBundle.test.tsx`

**Interfaces:**
- `computeBundles` 규칙:
  - gather 런(저장소 `gather` 또는 글의 `runRoot.gather`·`rootRuns[].gather`)은 `byAnchor` 에 넣지 않는다 — 묶음 루트 판정에 세지 않는다.
  - gather 런의 자리 = `placeOfMessage(M)`(M 이 든 줄, M 이 메인이면 메인 — M 의 묶음 줄이 아니다). 메인이면 그 글은 메인 행으로 남는다.
  - `relay_limit`·`relay_denied`: 막힌 글이 줄 안이면 그 줄이 아니라 **가장 바깥 묶음의 `tailSystemIds`** 로.
  - `BundleLane.waitingBelow: boolean` — 줄의 런이 끝났고 줄 안 글 중 `delegation.status` 가 `gathering`·`summarizing` 인 것이 있으면 true.

- [ ] **Step 1: 실패 시험**(bundles.test.ts):
  - `"gather reply of a main delegation stays in main"` — M(메인, 에이전트 둘 부름) + 두 줄 + A 의 gather 답 → 묶음은 줄 둘, gather 답은 어떤 줄에도 없음(`bundleIndex.byMessage` 에 없음).
  - `"gather reply of a nested delegation sits in the delegation message's lane"`.
  - `"seq 125 case"` — 운영 재현: 사람 글 → A 가 일곱 부름 → 일곱째 답이 A 를 부른 옛 relay 런(gather 아님)은 지금처럼 그 줄에, gather 런은 메인.
  - `"relay_limit inside a lane lifts to the outermost bundle tail"`.
  - `"waitingBelow when a lane message is still gathering"`.
  - ReplyBundle.test.tsx: `waitingBelow` 줄 머리에 「아래 일 기다리는 중」, `queued` 줄에 「대기」.
- [ ] **Step 2–4:** FAIL → 구현 → `pnpm -F @dodok/web test`(혼자) PASS.
- [ ] **Step 5: Commit** `feat(web): place gather replies in main and lift limit cards`

### Task 8: 웹 위임 상태 줄·릴레이 정책 칸

**Files:**
- Create: `apps/web/src/features/messages/DelegationStatus.tsx`
- Modify: `apps/web/src/features/messages/MessageItem.tsx` (본문 아래 `message.delegation` 이 있으면 렌더)
- Modify: `apps/web/src/features/settings/relayPolicyForm.ts` 와 그 폼 컴포넌트(`gatherTimeoutMinutes`, 빈칸 = 기본 60)
- Test: `apps/web/src/features/messages/DelegationStatus.test.tsx`, 릴레이 정책 폼 시험(기존 파일 — 이름을 보고에 적는다)

**Interfaces:**
- `DelegationStatus({ delegation, delegatorHandle }: { delegation: MessageDelegation; delegatorHandle: string })`. 문구(고정):
  - gathering: `모으는 중 {finished}/{total} · {n}분 남음` (1분 미만 `곧 마감`, 분은 1분마다 다시 그린다)
  - summarizing: `모두 끝남 · @{handle} 정리 중`, timedOut 이면 `시간 초과 · @{handle} 정리 중`
  - done: `정리 완료` · failed: `정리 실패` · stopped: `중지됨 — 정리하지 않음` · no_delegator: `정리할 에이전트가 없어 끝남` · wake_blocked: `한도에 막혀 정리하지 못함`
  - `role="status"`, 작은 회색 줄(기존 시스템 줄 스타일).

- [ ] **Step 1: 실패 시험** — 상태별 문구 7개, 가짜 시계로 남은 분 갱신, 폼: 빈칸이면 `gatherTimeoutMinutes` 없음, `0`·`1441` 은 저장 전 오류.
- [ ] **Step 2–4:** FAIL → 구현 → PASS.
- [ ] **Step 5: Commit** `feat(web): delegation status line and gather timeout setting`

### Task 9: dev:fake 「위임」 대본

**Files:**
- Modify: `apps/server/scripts/dev-fake.ts` (`DEV_FAKE_KEYWORDS`, `fakeAgentScript`)
- Test: `apps/server/test/dev-fake.test.ts`

**Interfaces:**
- 키워드 `위임`: 받은 글에 `위임` 이 있고 작성자가 사람이면, 답 끝 tail 을 세션의 **다른 에이전트 전부**(`context.participants` 의 isSelf 아닌 agent)로 만든다. 작성자가 system(`위임 결과`)이면 tail 없이 `**{self}**: 위임 결과 {n}건을 정리했어요.`(n = 본문의 `- @` 줄 수).
- 기존 「에이전트가 부르면 그 에이전트를 되부른다」는 그대로 둔다 — 서버 억제가 그 되부름을 막는 것을 손으로 볼 수 있다.

- [ ] **Step 1: 실패 시험** — `fakeAgentScript` 단위: 사람 글 `@dev 위임` → tail 에 다른 에이전트 전부, system 작성자 → 정리 문구. dev-fake 통합(기존 시험 방식): 씨앗 채널 「세션」에서 `@dev 위임` → dev 답 → 구성원 답 → dev 의 gather 런 하나 → 정리 글이 마지막, dev 런 수 = 2.
- [ ] **Step 2–4:** FAIL → 구현 → PASS.
- [ ] **Step 5: Commit** `feat(server): dev:fake delegation script`

### Task 10: 문서

**Files:**
- Modify: `docs/guides/agent-guide.md` (깨우기 런 — 작성자 `위임 결과`, 멘션 없이도 돌아온다, 위임자를 멘션할 필요 없음)
- Modify: `docs/manual/user-guide.md` (묶음 단락: 위임 상태 줄·정리 글 자리·한도 카드 자리, 릴레이 정책의 「모으기 시간」)
- Modify: `docs/guides/plan.md` 10장(결정 한 줄 — 스펙 경로), 8장 「이월」(사람이 직접 부른 런이 같은 날 두 번째로 막힐 때 카드 없음)
- Modify: `docs/superpowers/specs/2026-11-26-multi-call-bundle-anchor-design.md`·`2026-11-24-multi-agent-reply-bundle-design.md` 머리에 이 스펙을 가리키는 한 줄
- Modify: `.ruler/` 의 프로젝트 지침 소스 가운데 dev:fake 대본 키워드를 적은 줄(「대본 키워드 승인·게시·…」)에 `위임` 추가 → `pnpm exec guideline apply`
- 읽고 따른다: `docs/guideline/base/04-citation.md`, `docs/guideline/public-docs/04-style.md`

- [ ] **Step 1:** 위 문서 고침. 사실은 Task 1~9 의 실제 이름·문구와 대조한다.
- [ ] **Step 2:** `pnpm exec guideline apply` 후 `git status` — 추적 파일 변경은 소스뿐.
- [ ] **Step 3:** `---` 앞 빈 줄·표 줄 눈으로 확인(oxfmt 가 md 를 안 본다).
- [ ] **Step 4: Commit** `docs: delegation gather`

### 마지막: 손 확인 (워커, 브라우저)

`pnpm -F @dodok/server dev:fake` + `pnpm -F @dodok/web dev` 에서 `@dev 위임` → 묶음·상태 줄 `모으는 중 n/m` → `정리 완료`, 정리 글이 메인 행, 구성원의 되부름 런이 없음(활동 탭). `relay_limit` 이 묶음 맨 아래. 절차는 `docs/guides/browser-verification.md`.
