# 서브에이전트 보기 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소는 Orca 워커가 태스크마다 구현·리뷰한다(`docs/guides/worktree-workflow.md`).

**Goal:** 러너 에이전트의 서브에이전트가 안에서 하는 일을 대화 화면(작성기 위 알약 → 오른쪽 패널)과 활동 탭에서 실시간으로 보고, 끝난 뒤에도 다시 본다.

**Architecture:** 러너는 세션 프로세스 하나에 서브에이전트 매퍼 하나를 두어 SDK 의 서브에이전트 메시지(`parent_tool_use_id`)를 AG-UI 1.0 꼴 이벤트(기존 타입 + `subagentRunId`)로 바꾸고, 연결이 「그 실행의 `run.final` 을 보냈나」로 `run.event` 와 새 프레임 `subagent.events` 중 하나로 보낸다. 서버는 둘 다 원래 실행의 이벤트 기록에 저장하고, 소속 칸을 안다고 알린 웹 소켓에만 소속 붙은 이벤트를 보낸다. 웹은 소속 붙은 이벤트를 본 답·요약에서 빼고 서브에이전트 보기에서만 읽는다.

**Tech Stack:** TypeScript, zod(shared), Claude Agent SDK(러너, 정확 핀 그대로), Socket.IO, Fastify, drizzle/SQLite, React + TanStack Router/Query + zustand, vitest.

**Spec:** `docs/superpowers/specs/2026-12-21-subagent-view-design.md` — 결정 번호(S1~S18)는 그 문서의 「결정」 표다. 구현자는 이 계획과 스펙을 함께 읽는다.

## Global Constraints

- OpenClaw 경로는 바꾸지 않는다(스펙 「하지 않을 것」).
- 서브에이전트당 저장 이벤트 상한 기본 2,000개 — 러너와 서버가 같은 상수 `SUBAGENT_EVENTS_MAX = 2000`(shared)을 쓴다(S11).
- 도구 결과는 `TOOL_RESULT_MAX`(2000) 로 자른다. 서브에이전트 글·생각 블록 상한은 `SUBAGENT_BLOCK_MAX = 8000`(shared, 이 계획의 판단 — 실측으로 바꿀 수 있다).
- 러너 가림은 본 답과 같은 `PathMasker`. 러너 env 허용 목록·SDK 정확 핀은 그대로(AGENTS.md 불변 규칙).
- 새 서버가 hello 결과 `features` 에 `"subagentEvents"` 를 알릴 때만 러너가 소속 붙은 이벤트·`subagent.events` 를 보낸다(S13). 알리지 않으면 지금 동작 그대로 — 서브에이전트 안 메시지는 버린다.
- 웹이 wire 핸드셰이크 `auth.features` 에 `"subagentAttribution"` 을 실은 소켓에만 소속 붙은 이벤트가 간다(S17).
- `SUBAGENT_STARTED.name` 이 정본. 저장된 옛 기록·옛 러너의 `label` 은 받을 때·재생할 때 `name` 으로 읽고, 소속 칸을 모르는 클라이언트에게는 `label` 에 같은 값을 싣는다(S18).
- 러너 판은 `0.20.0` 으로 올린다(`packages/claude-runner/package.json` — 배포는 사람 몫, `docs/guides/runner-release.md`).
- 커밋은 경로를 명시해 stage, Conventional Commits + 패키지 스코프(`feat(shared): …`, `feat(runner): …`, `feat(server): …`, `feat(web): …`).
- `pnpm test` 는 typecheck·build 와 동시에 돌리지 않는다. 실행 수를 보고에 적는다.

## Review Focus

1. **서브에이전트 둘이 동시에 흘릴 때** — 이벤트가 서로의 것으로 붙지 않는다(Task 2 「동시 둘」 시험).
2. **옛 웹(소켓 표시 없음)** — 실시간·재생·REST 어느 길로도 소속 붙은 이벤트를 받지 않고, 서브에이전트 글이 버블에 섞이지 않는다(Task 5 시험 셋).
3. **답 메시지를 지운 실행** — 재생과 실시간 모두 서브에이전트 글·생각 본문이 걷힌다(Task 5 「지운 메시지」 시험).
4. **백그라운드 서브에이전트가 도는 중 러너가 끊김** — 끊긴 동안 쌓은 것을 다시 붙으면 보내고, 버퍼 상한을 넘으면 상한 표지로 닫는다(Task 3 시험).
5. **`run.final` 을 보낸 뒤 턴이 닫히기 전 도착한 서브에이전트 메시지** — `run.event` 가 아니라 `subagent.events` 로 간다(Task 3 「final 뒤」 시험).

---

### Task 1: shared 계약

**Files:**
- Modify: `packages/shared/src/events/index.ts`
- Modify: `packages/shared/src/domain/index.ts`(`BackgroundTask`)
- Modify: `packages/shared/src/runner/index.ts`(능력·서버 기능·새 프레임)
- Modify: `packages/shared/src/common.ts`(wire 클라이언트 기능)
- Test: `packages/shared/test/events.test.ts`(없으면 같은 폴더의 기존 계약 시험 파일 옆에 만든다)

**Interfaces:**
- Produces:
  - `RunEvent` 의 `TEXT_MESSAGE_START/CONTENT/END`·`TOOL_CALL_START/ARGS/END/RESULT`·`REASONING_MESSAGE_START/CONTENT/END`·`STEP_STARTED/FINISHED`·`CUSTOM` 에 `subagentRunId: Id.optional()`.
  - `SUBAGENT_STARTED`: `subagentRunId: Id`, `name: z.string().max(200)`, `description?: string(max 200)`, `parentSubagentRunId?: Id`, `parentToolCallId?: string(max 200)`, `background?: boolean`(dodok 확장), `label?: string`(옛 꼴 — 읽기 호환), `providerRunId?` 그대로. 받을 때 `name` 이 없고 `label` 이 있으면 `name = label` 로 채우는 `z.preprocess`.
  - `SUBAGENT_ERROR`: `code?: string(max 64)` 추가.
  - `export const SUBAGENT_EVENTS_MAX = 2000; export const SUBAGENT_BLOCK_MAX = 8000;`
  - `export const SUBAGENT_TRUNCATED_EVENT = "dodok.subagent.truncated";`(소속 붙은 `CUSTOM` 의 name)
  - `export function subagentRunIdOf(e: RunEvent | RunEventBody): string | undefined`
  - `BackgroundTask.subagentRunId?: Id`
  - `RunnerCapability` 에 `"subagentEvents"`, `RUNNER_SERVER_FEATURES` 에 `"subagentEvents"`.
  - `RunnerSubagentEvents = z.object({ sessionKey: z.string(), originRunId: Id, events: z.array(RunEventBody 중 소속 붙은 것 + SUBAGENT_*).min(1).max(200) })`, `RunnerClientToServerEvents["subagent.events"]: (p) => void`.
  - `export const WIRE_CLIENT_FEATURES = ["subagentAttribution"] as const;`

- [ ] **Step 1: 실패하는 시험** — `RunEvent.parse` 가 `{type:"TOOL_CALL_START",…, subagentRunId}` 를 칸째 남긴다 · `{type:"SUBAGENT_STARTED", subagentRunId, label:"Explore"}` 를 파싱하면 `name === "Explore"` · `name` 도 `label` 도 없으면 실패 · `RunnerSubagentEvents` 가 이벤트 0개·201개를 거절 · `subagentRunIdOf` 가 칸 없는 이벤트에 `undefined`.
- [ ] **Step 2:** `pnpm -F @dodok/shared test` — 새 시험이 실패하는지 본다.
- [ ] **Step 3:** 위 Produces 를 구현한다.
- [ ] **Step 4:** `pnpm -F @dodok/shared test` 통과, `pnpm typecheck` 로 다른 패키지에서 `label` 을 읽던 자리(웹 `timeline.ts` 의 `SUBAGENT_STARTED` 처리)가 깨지지 않는지 본다 — 깨지면 그 자리는 `name` 을 읽게 한 줄만 고친다.
- [ ] **Step 5: Commit** `feat(shared): subagent attribution contract`

### Task 2: 러너 서브에이전트 매퍼(순수)

**Files:**
- Create: `packages/claude-runner/src/drivers/claude/subagents.ts`
- Modify: `packages/claude-runner/src/drivers/claude/stream-map.ts`(SUBAGENT_* 내기를 걷는다 — 매퍼가 하나의 원천)
- Test: `packages/claude-runner/test/subagents.test.ts`, `packages/claude-runner/test/stream-map.test.ts`(SUBAGENT_* 를 단언하던 시험을 고친다)

**Interfaces:**
- Consumes: Task 1 의 `RunEventBody` 소속 칸, `SUBAGENT_EVENTS_MAX`·`SUBAGENT_BLOCK_MAX`·`SUBAGENT_TRUNCATED_EVENT`.
- Produces:
  ```ts
  export type SubagentOut = { originRunId: string; events: RunEventBody[] };
  export type SubagentMapper = {
    /** 세션 프로세스의 모든 SDK 메시지 — 서브에이전트와 무관하면 [] */
    map(m: SdkMessage, currentRunId: string | undefined): SubagentOut[];
    /** BackgroundTask 에 실을 값 */
    subagentRunIdOfTask(taskId: string): string | undefined;
    reset(): void;
  };
  export function createSubagentMapper(o: { now: () => number; mask: PathMasker; newId?: () => string }): SubagentMapper;
  ```

- [ ] **Step 1: 실패하는 시험** (`subagents.test.ts`, `newId` 를 고정 순번으로)
  - 「시작」: `system/task_started{task_type:"local_agent", task_id:"t1", tool_use_id:"tu1", subagent_type:"Explore", description:"찾기"}` + currentRunId `"r1"` → `[{originRunId:"r1", events:[{type:"SUBAGENT_STARTED", subagentRunId:"s1", name:"Explore", description:"찾기", parentToolCallId:"tu1"}]}]`.
  - 「안 메시지」: 그 뒤 `assistant{parent_tool_use_id:"tu1", message:{content:[{type:"tool_use", id:"x1", name:"Read", input:{file_path:"<workdir>/a.ts"}}]}}` → `TOOL_CALL_START{toolCallId:"x1", toolCallName:"Read", subagentRunId:"s1"}`, `TOOL_CALL_ARGS{delta: 가린 JSON, subagentRunId:"s1"}`, `TOOL_CALL_END{subagentRunId:"s1"}` · `user{parent_tool_use_id:"tu1", content:[{type:"tool_result", tool_use_id:"x1", content:"ok"}]}` → `TOOL_CALL_RESULT{content:"ok", ok:true, subagentRunId:"s1"}` · text 블록 → `TEXT_MESSAGE_START/CONTENT/END` 셋(같은 messageId, `subagentRunId`), thinking 블록 → `REASONING_MESSAGE_*` 셋.
  - 「동시 둘」: t1(tu1)·t2(tu2) 를 시작하고 안 메시지를 번갈아 넣으면 각 이벤트의 `subagentRunId` 가 자기 것이다.
  - 「중첩」: s1 안의 assistant 가 `tool_use{id:"tu9", name:"Agent"}` 를 낸 뒤 `task_started{task_id:"t9", tool_use_id:"tu9", spawn_depth:2}` → `SUBAGENT_STARTED{parentSubagentRunId:"s1", parentToolCallId:"tu9"}` 이고 originRunId 는 s1 의 것.
  - 「실행 뒤」: s1 시작 뒤 currentRunId 가 `undefined` 가 되어도 s1 안 메시지의 originRunId 는 `"r1"`.
  - 「끝」: `task_notification{task_id:"t1", status:"completed"}` → `SUBAGENT_FINISHED{subagentRunId:"s1"}`; `failed` → `SUBAGENT_ERROR{message: 가린 summary(300자 상한), code:"failed"}`.
  - 「상한」: s1 에 이벤트를 `SUBAGENT_EVENTS_MAX` 넘게 넣으면 정확히 한 번 `CUSTOM{name:SUBAGENT_TRUNCATED_EVENT, subagentRunId:"s1"}` 뒤 그 서브에이전트의 안 이벤트는 더 나오지 않고, `SUBAGENT_FINISHED` 는 나온다.
  - 「가림」: 글·도구 인자·결과의 작업 디렉터리 경로가 가려진다. 블록 글은 `SUBAGENT_BLOCK_MAX` 로 잘린다.
  - 「모르는 부모」: 시작을 못 본 `parent_tool_use_id` 메시지는 `[]`.
- [ ] **Step 2:** `pnpm -F @dodok/runner test -- subagents` 실패 확인.
- [ ] **Step 3:** 구현. 상태는 `tool_use_id → subagentRunId`, `subagentRunId → { originRunId, count, truncated }`, `task_id → subagentRunId`, 부모 서브에이전트 안에서 본 `tool_use` id → 그 부모. 메시지 id 는 `${subagentRunId}:${message.id ?? 순번}:${블록 인덱스}` 꼴로 본 답과 겹치지 않게.
- [ ] **Step 4:** `stream-map.ts` 의 `mapTask` 와 `subagents` 맵을 걷고 `system` 은 `[]` 로 둔다(맨 위 주석의 서브에이전트 두 줄도 「서브에이전트는 `subagents.ts`」로 고친다). `stream-map.test.ts` 의 SUBAGENT_* 단언을 「내지 않는다」로 바꾼다.
- [ ] **Step 5:** `pnpm -F @dodok/runner test` 통과(실행 수 기록).
- [ ] **Step 6: Commit** `feat(runner): map subagent messages to attributed events`

### Task 3: 러너 배선 — 세션 프로세스·연결

**Files:**
- Modify: `packages/claude-runner/src/drivers/claude/session-process.ts`(`onMessage` 가 매퍼를 부른다)
- Modify: `packages/claude-runner/src/drivers/claude/tasks.ts`(`list()` 가 `subagentRunId` 를 싣는다 — `createTaskTracker` 에 `subagentRunIdOf?: (taskId) => string | undefined` 를 받는다)
- Modify: `packages/claude-runner/src/drivers/claude/run.ts`(SDK 옵션 `forwardSubagentText: true` — 서버가 `subagentEvents` 를 알릴 때만. 판단은 연결이 쥔 값을 run 의 deps 로 받는다)
- Modify: `packages/claude-runner/src/driver.ts`(`BackgroundHooks.subagentEvents`, `subagentEventsEnabled()`)
- Modify: `packages/claude-runner/src/connection.ts`(라우팅·프레임·버퍼, hello 능력 `subagentEvents`)
- Modify: `packages/claude-runner/package.json`(`version` `0.20.0`)
- Test: `packages/claude-runner/test/session-process.test.ts`, `packages/claude-runner/test/connection.test.ts`, `packages/claude-runner/test/tasks.test.ts`, `packages/claude-runner/test/helpers/fake-query.ts`(서브에이전트 메시지 꼴 도우미), `packages/claude-runner/test/adapter-integration.test.ts`(hello 능력 목록을 통째로 단언하면)

**Interfaces:**
- Consumes: Task 2 `createSubagentMapper`, `SubagentOut`; Task 1 `RunnerSubagentEvents`.
- Produces:
  - `BackgroundHooks.subagentEvents(sessionKey: string, out: SubagentOut): void` — 드라이버는 늘 이것만 부른다.
  - `BackgroundHooks.subagentEventsEnabled(): boolean` — 서버가 hello 결과 `features` 에 `subagentEvents` 를 알렸나. 거짓이면 세션 프로세스는 매퍼를 부르지 않는다.
  - 연결의 라우팅: `out.originRunId` 의 실행이 아직 열려 있으면(그 실행의 `run.final`·`run.error` 를 아직 안 보냈다 — 연결이 실행별 emitter 를 쥔 그 자료) 그 실행의 emitter 로 `run.event` 를 하나씩, 아니면 세션마다 묶어(`tasksThrottleMs` 와 같은 주기) `subagent.events{ sessionKey, originRunId, events }`(한 프레임 200개까지 나눠). 끊겨 있으면 세션·실행마다 버퍼에 쥐고 다시 붙어 `ready` 가 되면 보낸다. 버퍼는 실행마다 `SUBAGENT_EVENTS_MAX` — 넘치면 서브에이전트마다 `CUSTOM SUBAGENT_TRUNCATED_EVENT` 하나로 바꾸고 `SUBAGENT_FINISHED`·`SUBAGENT_ERROR` 는 버리지 않는다.

- [ ] **Step 1: 실패하는 시험**
  - `session-process.test.ts` 「서브에이전트 활동을 훅으로」: 기능이 켜진 훅으로 턴 안에서 task_started + 안 메시지를 흘리면 `hooks.subagentEvents` 가 originRunId = 그 턴의 런으로 불린다 · 턴이 끝난 뒤(붙든 프로세스) 이어진 안 메시지도 같은 originRunId · 기능이 꺼진 훅이면 부르지 않는다.
  - `tasks.test.ts`: 서브에이전트 작업의 `list()` 항목에 `subagentRunId` 가 실린다.
  - `connection.test.ts` 「열린 실행이면 run.event」·「final 뒤면 subagent.events」(같은 실행에 `run.final` 을 보낸 직후 부른 것은 `subagent.events` 로 간다 — Review Focus 5)·「끊긴 동안 쥐었다 보낸다」·「버퍼 상한이면 상한 표지」(Review Focus 4)·「서버가 기능을 안 알리면 `subagentEventsEnabled()` 거짓」·hello 능력에 `subagentEvents`.
- [ ] **Step 2:** `pnpm -F @dodok/runner test` 로 새 시험 실패 확인.
- [ ] **Step 3:** 구현. 매퍼는 세션 프로세스마다 하나(`createTaskTracker` 와 같은 자리, 같은 `mask`), `onMessage` 첫머리에서 `tracker.apply` 다음에 부른다. `run.ts` 의 SDK 옵션에 기능이 켜졌을 때만 `forwardSubagentText: true`.
- [ ] **Step 4:** `pnpm -F @dodok/runner test` 통과, `pnpm -F @dodok/runner typecheck`.
- [ ] **Step 5: Commit** `feat(runner): send subagent activity to the server`

### Task 4: 러너 어댑터 + 서버 수신

**Files:**
- Modify: `packages/runner-adapter/src/runner-adapter.ts`(`FRAME_BUCKET["subagent.events"] = "events"`, 새 프레임 처리 → `opts.onSubagentEvents`, `RunnerAdapterOptions.onSubagentEvents?`)
- Modify: `apps/server/src/modules/runs/orchestrator.ts`(소속 붙은 이벤트는 `filterText`·`coalesce`·`coalesceReasoning` 을 지나지 않고 곧바로 `writeEvents` — 런 하나의 미디어 줄 필터·버퍼·추론 상한은 본 답 몫이다. 새 함수 `appendLateSubagentEvents(run: Run, bodies: RunEventBody[]): void` — 끝난 실행 검사(`TERMINAL_STATUSES`)를 지나지 않는 길)
- Modify: `apps/server/src/modules/runs/background.ts`(`onSubagentEvents(connectionId, p: RunnerSubagentEvents)`; 러너 재시작으로 작업을 잃은 자리(`BACKGROUND_LOST_TEXT` 를 남기는 곳)에서 그 실행의 열린 서브에이전트에 `SUBAGENT_ERROR{ message:"러너가 다시 시작됐습니다", code:"runner_restarted" }`)
- Modify: `apps/server/src/modules/runs/store.ts`(`openSubagents(db, runId): Set<string>`, `countSubagentEvents(db, runId, subagentRunId): number` — `json_extract(payload,'$.subagentRunId')`)
- Modify: `apps/server/src/app.ts`(`onSubagentEvents` 배선), `RUNNER_SERVER_FEATURES` 를 hello 결과에 싣는 자리는 shared 상수를 그대로 쓰므로 확인만
- Test: `packages/runner-adapter/test/runner-adapter.test.ts`, `apps/server/test/runs.orchestrator.test.ts`, `apps/server/test/runs.background.test.ts`(없으면 백그라운드 작업을 시험하는 기존 파일 — `grep -rln onFollowup apps/server/test`), `apps/server/test/runs.store.test.ts`

**Interfaces:**
- Consumes: Task 1 계약.
- Produces: `RunnerAdapterOptions.onSubagentEvents?: (connectionId: string, p: RunnerSubagentEvents) => void`; `orchestrator.appendLateSubagentEvents`; `store.openSubagents`, `store.countSubagentEvents`.
- 수신 규칙(S14·스펙 5.3): ① `store.getRunConnectionId(db, run.id) === connectionId` 이고 세션 키가 같다(`onFollowup` 과 같은 검사) ② 어댑터가 그 실행을 더 쫓지 않는다 — 어댑터가 아직 쫓는 실행이면 버린다(어댑터가 `onSubagentEvents` 를 부르기 전에 자기 `runs` 맵으로 거른다) ③ 이벤트의 `subagentRunId` 가 `openSubagents` 에 있다. 실행 뒤 `SUBAGENT_STARTED` 는 `parentSubagentRunId` 가 열려 있으면 받는다. ④ `countSubagentEvents` 가 `SUBAGENT_EVENTS_MAX` 이상이면 그 서브에이전트의 안 이벤트를 버린다(`SUBAGENT_FINISHED`·`SUBAGENT_ERROR` 는 받는다). 실패는 그 이벤트만 버리고 `logger.warn`.

- [ ] **Step 1: 실패하는 시험**
  - 어댑터: 끝난 실행의 `subagent.events` 는 `onSubagentEvents` 로 가고, 쫓는 중인 실행의 것은 버린다 · 프레임이 `events` 버킷을 쓴다.
  - 오케스트레이터 「소속 붙은 글은 본 답 필터를 지나지 않는다」: 도는 실행에 `TEXT_MESSAGE_CONTENT{subagentRunId}` 가 `MEDIA:` 로 시작해도 그대로 저장되고 `subagentRunId` 가 남는다 · 소속 붙은 추론이 실행의 `REASONING_MAX_CHARS` 를 쓰지 않는다 · `label` 만 실린 `SUBAGENT_STARTED` 가 `name` 으로 저장된다.
  - 백그라운드 「끝난 실행에 이어 붙인다」: 열린 서브에이전트의 이벤트가 seq 를 이어 저장되고 채널 버스로 나간다 · 남의 러너·다른 세션 키·모르는 서브에이전트는 버린다 · 상한을 넘은 안 이벤트는 버리고 `SUBAGENT_FINISHED` 는 받는다 · 러너 재시작 판정 뒤 열린 서브에이전트가 `SUBAGENT_ERROR code runner_restarted` 로 닫힌다.
  - store: `openSubagents`·`countSubagentEvents`.
- [ ] **Step 2:** `pnpm -F @dodok/runner-adapter test` · `pnpm -F @dodok/server test -- runs` 실패 확인.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** 위 두 명령 통과, `apps/server/test/roles.matrix.test.ts` 포함 `pnpm -F @dodok/server test` 통과(실행 수 기록).
- [ ] **Step 5: Commit** `feat(server): store subagent activity, including after the run ends`

### Task 5: 서버 — 보내는 쪽 거름(S17)

**Files:**
- Modify: `apps/server/src/realtime/socket.ts`(핸드셰이크 `auth.features` 를 읽어 `socket.data.features: Set<string>`; `run.events.replay` 가 그 소켓의 기능을 넘긴다)
- Modify: `apps/server/src/realtime/events.ts`(`fanoutRunEvent` — 소속 붙은 이벤트는 `subagentAttribution` 이 없는 소켓을 `except` 로 뺀다. 소속 없는 `SUBAGENT_STARTED` 는 그 소켓들에 `label` 을 채운 사본으로)
- Modify: `apps/server/src/modules/runs/store.ts`(`listRunEvents(db, runId, afterSeq, opts?: { attributed?: boolean })` — 기본 거짓: 소속 붙은 이벤트를 빼고 `SUBAGENT_STARTED` 에 `label` 을 채운다)
- Modify: `apps/server/src/modules/runs/routes.ts`(`GET /api/v1/runs/:id/events?subagents=1` 이면 `attributed: true`)
- Modify: `run.events.replay` 를 처리하는 `replay(runId, afterSeq, userId)` (socket.ts 가 부르는 runs 서비스 — codegraph 로 찾는다)에 `attributed` 인자
- Test: `apps/server/test/realtime.fanout.test.ts`(run.event 팬아웃을 시험하는 기존 파일 — `grep -rln fanoutRunEvent\|attachWireFanout apps/server/test`), `apps/server/test/runs.store.test.ts`, `apps/server/test/integration/runs.events.test.ts`(REST 를 시험하는 기존 파일이 있으면 그것)

**Interfaces:**
- Consumes: Task 1 `WIRE_CLIENT_FEATURES`, `subagentRunIdOf`; Task 4 저장.
- Produces: `listRunEvents` 의 `opts.attributed`; REST 쿼리 `subagents=1`; 핸드셰이크 `auth.features`.

- [ ] **Step 1: 실패하는 시험** (Review Focus 2·3)
  - 팬아웃: 같은 채널 룸의 두 소켓(하나만 `subagentAttribution`)에 소속 붙은 `run.event` 를 내면 표시 있는 쪽만 받는다 · 표시 없는 쪽이 받은 `SUBAGENT_STARTED` 에 `label === name`.
  - store: `attributed` 없이 부르면 소속 붙은 이벤트가 없고 seq 는 남은 것만 오름차순 · `attributed: true` 면 모두.
  - REST: `?subagents=1` 유무로 위와 같다.
  - 지운 메시지: 그 실행의 답 메시지를 지운 뒤 `attributed: true` 재생에서 소속 붙은 `TEXT_MESSAGE_CONTENT`·`REASONING_MESSAGE_CONTENT` 가 빠진다(`withoutBody` 가 이미 타입으로 거르는지 단언으로 못 박는다). 그 뒤 `appendLateSubagentEvents`(Task 4)로 이어 붙은 소속 붙은 글·생각 조각은 저장은 하되 팬아웃하지 않는다(스펙 5.3 — 방송할 때도 본문을 걷는다).
- [ ] **Step 2:** `pnpm -F @dodok/server test` 실패 확인.
- [ ] **Step 3:** 구현.
- [ ] **Step 4:** `pnpm -F @dodok/server test` 통과(실행 수 기록).
- [ ] **Step 5: Commit** `feat(server): send subagent attribution only to clients that know it`

### Task 6: 웹 데이터 — 섞지 않기와 서브에이전트 행

**Files:**
- Modify: `apps/web/src/realtime/wire.ts`(`auth: { protocol, features: [...WIRE_CLIENT_FEATURES] }`)
- Modify: `apps/web/src/api/queries.ts`(`useRunEvents` 가 `?subagents=1`)
- Modify: `apps/web/src/features/runs/runStore.ts`(`reduceEvent` — 소속 붙은 `TEXT_MESSAGE_CONTENT`·`TEXT_MESSAGE_REPLACE` 는 버블 글에 더하지 않고 seq 만 올린다)
- Modify: `apps/web/src/features/activity/timeline.ts`(`toActivityRows`·`summarizeActivity` 는 소속 붙은 이벤트와 중첩 서브에이전트(`parentSubagentRunId` 가 있는 `SUBAGENT_STARTED`)를 건너뛴다. `SubagentRow` 에 `name`·`description`·`parentToolCallId`·`background` — `label` 대신 `name`)
- Create: `apps/web/src/features/activity/subagents.ts`
- Test: `apps/web/src/features/activity/timeline.test.ts`, `apps/web/src/features/activity/subagents.test.ts`, `apps/web/src/features/runs/runStore.test.ts`(없으면 `StreamingBubble.test.tsx` 에 버블 시험), `apps/web/src/realtime/handlers.test.ts`(핸드셰이크 auth 를 단언하는 시험이 있으면)

**Interfaces:**
- Consumes: Task 1 계약, Task 5 쿼리 값.
- Produces (`subagents.ts`):
  ```ts
  export type SubagentInfo = { subagentRunId: string; runId: string; name: string; description?: string;
    parentSubagentRunId?: string; parentToolCallId?: string; background: boolean;
    state: "running" | "finished" | "error"; message?: string; truncated: boolean };
  /** 한 실행의 서브에이전트들 — 시작 순서 */
  export function subagentsOf(events: readonly RunEvent[]): SubagentInfo[];
  /** 서브에이전트 하나의 행 — 행 모양은 toActivityRows 와 같은 ActivityRow, 중첩 시작은 kind "subagent" 행 */
  export function toSubagentRows(events: readonly RunEvent[], subagentRunId: string): ActivityRow[];
  ```

- [ ] **Step 1: 실패하는 시험** — 소속 붙은 도구·글·생각이 `toActivityRows` 에도 `summarizeActivity` 의 도구 수에도 없다 · 중첩 `SUBAGENT_STARTED` 는 본 행에 없다 · `reduceEvent` 가 소속 붙은 글 델타를 버블 `text` 에 더하지 않는다 · `subagentsOf` 가 시작·끝·오류·상한 표지를 반영한다 · `toSubagentRows(events,"s1")` 가 s1 의 도구 줄(결과 포함)·생각·글·중첩 시작 행만 시간 순으로 · `label` 만 있는 옛 이벤트도 `name` 으로.
- [ ] **Step 2:** `pnpm -F @dodok/web test -- timeline subagents runStore` 실패 확인.
- [ ] **Step 3:** 구현. 서브에이전트 글은 행 종류를 하나 더한다(`kind: "text"` — `ActivityRow` 유니온에 더하고 `RunTimeline`·`InlineActivity` 의 `switch` 는 Task 7 이 그린다. 이 태스크에서는 컴파일이 되게 빈 처리).
- [ ] **Step 4:** 통과, `pnpm -F @dodok/web typecheck`.
- [ ] **Step 5: Commit** `feat(web): keep subagent activity out of the reply`

### Task 7: 웹 화면 — 패널·활동 탭·버블·알약

**Files:**
- Create: `apps/web/src/features/activity/SubagentPanel.tsx`
- Create: `apps/web/src/features/activity/SubagentPill.tsx`
- Modify: `apps/web/src/app/router.tsx`(`channelSubagentRoute`, 경로 `sa/$runId/$subagentRunId`, `conversationRoute` 아래 — 다른 패널 라우트와 같은 꼴)
- Modify: `apps/web/src/features/activity/RunTimeline.tsx`(`Agent` 도구 줄과 `parentToolCallId` 가 같은 서브에이전트를 한 줄로 합치고, 누르면 아래에 `toSubagentRows` 를 들여 그린다. 「패널로 열기」 링크. 글 행을 그린다)
- Modify: `apps/web/src/features/activity/InlineActivity.tsx`(「서브에이전트 시작됨 · <name>」 줄 — 누르면 패널)
- Modify: `apps/web/src/features/messages/ChannelPage.tsx`(작성기 위에 `<SubagentPill>`)
- Modify: `apps/web/src/features/activity/BackgroundTasks.tsx`(필요하면 `TaskRow` 를 알약 목록이 함께 쓰도록 내보낸다)
- Test: `apps/web/src/features/activity/SubagentPanel.test.tsx`, `apps/web/src/features/activity/SubagentPill.test.tsx`, `apps/web/src/features/activity/activity.test.tsx`(타임라인 합친 줄), `apps/web/src/features/activity/InlineActivity.test.tsx`(없으면 `activity.test.tsx` 안)

**Interfaces:**
- Consumes: Task 6 `subagentsOf`·`toSubagentRows`·`SubagentInfo`; 기존 `useRunEvents`·`useLiveRunEvents`·`mergeRunEvents`·`useBackgroundTaskStore`·`useRunStore`.
- Produces: `SubagentPanel()`(라우트 컴포넌트), `SubagentPill({ channelId, conversationId })`.
- 화면 규칙(스펙 5.1 그대로):
  - 알약: 그 대화(스레드 포함)의 도는 실행의 최상위 서브에이전트(시작했고 안 끝남) + 그 대화의 백그라운드 작업(`useBackgroundTaskStore`, 종류별)을 센다. 같은 `subagentRunId` 는 하나로. 문구 `서브에이전트 N · 셸 N · 작업 N`(0 인 칸은 뺀다), 0 이면 그리지 않는다. 펼치면 줄(종류 배지·설명·걸린 시간·백그라운드면 「종료」). 서브에이전트 줄 → 패널, 셸 줄 → 활동 탭 그 실행 카드. 러너 끊김이면 흐리고 「러너 연결 끊김」. 스레드 패널 작성기에는 두지 않는다.
  - 패널 머리: name, 「서브에이전트」, 걸린 시간 또는 「완료」·「실패 — <message>」, 백그라운드면 「종료」, 띄운 실행 카드로 가는 링크. 몸: `toSubagentRows` — 타임라인과 같은 끝 따라가기(`STICK_PX`). 상한이면 끝에 「이후 활동은 생략됨」. 없는 실행·서브에이전트·볼 수 없음은 「찾을 수 없습니다」. 열 활동이 없는 백그라운드 서브에이전트(옛 러너)는 요약 한 줄 + 「이 러너 판은 서브에이전트 활동을 보내지 않습니다」.
- [ ] **Step 1: 실패하는 시험** — 알약 문구·사라짐·같은 서브에이전트 하나로 세기·서브에이전트 줄 누르면 패널 주소 · 패널이 REST + 실시간 이벤트로 행을 쌓고 끝난 실행에 이어 붙은 이벤트도 나타난다 · 「찾을 수 없습니다」 · 타임라인에서 `Agent` 줄과 서브에이전트 줄이 한 줄 · 버블 요약 펼침에 「서브에이전트 시작됨 · Explore」.
- [ ] **Step 2:** `pnpm -F @dodok/web test -- SubagentPanel SubagentPill activity` 실패 확인.
- [ ] **Step 3:** 구현. 아이콘 단추는 기존 툴팁 규칙(`docs/guides/web-behavior.md` 「화면 구성」)을 따른다.
- [ ] **Step 4:** `pnpm -F @dodok/web test` 통과(실행 수 기록), `pnpm lint`·`pnpm fmt`.
- [ ] **Step 5: Commit** `feat(web): subagent pill, panel and nested timeline`

### Task 8: dev:fake 대본·문서·화면 확인

**Files:**
- Modify: `apps/server/scripts/dev-fake.ts`(가짜 러너 대본: 키워드 하나로 전경 서브에이전트(도구 셋·글), 백그라운드 서브에이전트(실행이 끝난 뒤 10초 동안 `subagent.events` 로 활동이 이어지다 끝남), 중첩 하나. 가짜 러너 hello 에 능력 `subagentEvents`)
- Modify: `docs/guides/dev-fake.md`(대본 키워드)
- Modify: `docs/guides/web-behavior.md`(「응답 안의 활동」·「활동 탭 — 실행과 도구 기록」 절과 대화 화면 절에 알약·패널·합친 줄)
- Modify: `docs/manual/en/` 와 `docs/manual/ko/` 의 같은 자리(활동을 설명하는 문서 — `grep -rln "Activity\|활동" docs/manual`)에 한 절씩, 영·한 같은 커밋
- Modify: `docs/guides/plan.md` 8장 「다음 순서 — 실사용」 ② 에 이 기능 줄(구현 완료 표시는 병합 때 메인 세션이)
- Test: 브라우저 확인(워커 — `docs/guides/browser-verification.md`)

- [ ] **Step 1:** 대본을 더하고 `pnpm -F @dodok/server dev:fake` + `pnpm -F @dodok/web dev` 로 띄운다(워크트리 전용 포트 — `docs/guideline/base/08-shared-resources.md`).
- [ ] **Step 2:** 브라우저(`http://localhost:<웹 포트>`)에서 확인하고 스크린샷을 보고에 붙인다: 알약이 뜨고 수가 맞다 → 서브에이전트 줄 → 패널이 실시간으로 쌓인다 → 실행이 끝난 뒤에도 백그라운드 서브에이전트 활동이 이어진다 → 새로고침 뒤 다시 보인다 → 활동 탭의 합친 줄 펼치기 → 버블의 「서브에이전트 시작됨」. 390px 폭에서도 알약·패널. 연 탭은 닫는다.
- [ ] **Step 3:** 문서를 고친다(`---` 앞 빈 줄·표 줄은 눈으로).
- [ ] **Step 4:** `pnpm exec turbo run test --continue` 를 혼자 돌려 전체 통과·패키지별 실행 수 기록, `pnpm typecheck`·`pnpm lint`·`pnpm fmt:check`.
- [ ] **Step 5: Commit** `feat(server): dev-fake subagent scenario` · `docs: subagent view`
