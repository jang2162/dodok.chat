# 러너 원격 다시 시작 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 연결 탭 러너 상세의 「다시 시작」으로 붙은 러너를 같은 판·같은 인자로 다시 띄워 로컬 설정 파일을 새로 읽게 한다.

**Architecture:** shared 에 wire `runner.restart`·능력 `remoteRestart` → 러너가 원격 업데이트의 다시 띄우기 길(검사·서비스 다시 시작·spawn)을 설치 없이 탄다 → 러너 어댑터 `runnerRestart` → 서버 라우트 → 웹 버튼.

**Tech Stack:** Socket.IO wire·Zod(shared), Node(claude-runner), Fastify(server), React(web).

**Spec:** `docs/superpowers/specs/2026-12-07-runner-restart-design.md`

## Global Constraints

- 다시 시작 전 지금 진입 파일 + 같은 인자 + `--check-config` 로 검사, 실패면 거절하고 붙은 채로 남는다(스펙 4.2).
- 런이 돌거나 기다리면 `busy` + `BUSY_MESSAGE`. 진행 중 다시 시작·업데이트가 있으면 `busy` + 「이미 다시 시작하는 중입니다」.
- `remoteUpdate: false` 는 다시 시작을 막지 않는다. `dev` 판(소스 실행)도 허용.
- 권한: 러너 주인 또는 admin 이상(`authorizeRunnerManage`) — 원격 업데이트 라우트와 같다.
- 확인 대화상자 없음. 운영 사건 없음.
- 결과 ack 꼴은 `RemoteUpdateAck` 와 같다. message 400자 상한·출력 가리기는 업데이트와 같은 함수.
- 커밋은 경로 명시 stage, Conventional Commits(패키지 스코프). `pnpm test` 를 typecheck·build 와 동시에 돌리지 않고, 실행 개수를 보고한다.

## Review Focus

1. 깨진 설정 파일(JSON 문법 오류·없는 루트) — 검사 실패로 거절, 러너는 같은 연결로 계속 붙어 있고 런을 받는다(Task 2).
2. 서비스 다시 시작 명령 실패(launchd 도메인 다름 등) — 지금 프로세스로 다시 붙고 `failed`(Task 2, 기존 업데이트 복구 길과 같은 시험).
3. 업데이트 진행 중 다시 시작(또는 그 반대) — 두 번째는 `busy`, 첫 번째는 영향 없음(Task 2).
4. 옛 러너(능력 없음)에 라우트를 부름 — 러너에 아무것도 보내지 않고 「옛 러너」 오류, 웹 버튼은 꺼짐과 안내(Task 3·4).
5. member 가 남의 러너를 다시 시작 — 403(또는 업데이트 라우트와 같은 코드)(Task 3).

---

### Task 1: shared wire

**Files:**
- Modify: `packages/shared/src/runner/index.ts` (능력 목록 `:38-54` 에 `remoteRestart`, `runner.restart` 이벤트 맵 `:250` 옆, `RunnerRestart`·`RunnerRestartResult`·`RUNNER_RESTART_ACK_TIMEOUT_MS`)
- Test: `packages/shared/test/` 의 runner 스키마 시험 파일(`grep -rln "RunnerUpdate" packages/shared/test` 로 찾는다)

**Interfaces:**
- Produces: `RunnerRestart = z.object({}).strict()`, `RunnerRestartResult = RemoteUpdateAck`, `RUNNER_RESTART_ACK_TIMEOUT_MS: number`(= 검사 상한 20 000 + 서비스 다시 시작 상한 + 10 000 여유 — 러너의 `SERVICE_RESTART_TIMEOUT_MS` 값을 보고 정한다), 능력 문자열 `"remoteRestart"`.

- [ ] 시험: `RunnerRestart.parse({})` 통과, 알 수 없는 키 거절; 능력 스키마가 `"remoteRestart"` 를 받는다. 실패 확인 → 구현 → `pnpm -F @dodok/shared test` 통과 → 커밋 `feat(shared): runner.restart wire and remoteRestart capability`.

### Task 2: 러너가 다시 시작을 받는다

**Files:**
- Modify: `packages/claude-runner/src/self-update.ts` (다시 띄우기 부분을 `relaunch` 로 떼고 `selfUpdate` 가 그것을 쓴다, `selfRestart` 추가)
- Modify: `packages/claude-runner/src/connection.ts` (`selfRestart` 옵션, hello 능력 `remoteRestart`, `socket.on("runner.restart")` — `runner.update` 처리기 `:822` 와 `updating` 플래그를 함께 쓴다)
- Modify: `packages/claude-runner/src/main.ts` (`selfRestart` 를 argv·env 로 감싸 넘김 — `selfUpdate` 를 넘기는 자리 옆)
- Test: `packages/claude-runner/test/self-update.test.ts`, `packages/claude-runner/test/connection.test.ts`, `packages/claude-runner/test/adapter-integration.test.ts`(hello 능력을 통째로 단언하면)

**Interfaces:**
- Consumes: Task 1 의 `RunnerRestart`·`RunnerRestartResult`.
- Produces: `export async function selfRestart(opts: Omit<SelfUpdateOptions, "version" | "currentVersion" | "enabled" | "npm" | "installedVersion" | "npmPath" | "realpath">): Promise<RunnerUpdateResult>`; 연결 옵션 `selfRestart?: (req: { busy: () => boolean; beforeRestart: () => Promise<void> }) => Promise<RunnerUpdateResult>`.

- [ ] **시험(self-update):** 검사 실패 → `{ ok:false, reason:"failed" }` 이고 message 가 「설정 파일 검사에 실패했습니다」로 시작, spawn·서비스 명령 안 부름; busy → `busy`; 성공(서비스 없음) → 검사 인자가 `[...execArgv, ...argv.slice(1), "--check-config"]`, `beforeRestart` 다음 spawn·exit(0); `DODOK_RUNNER_SERVICE=launchd` → `launchctl kickstart -k gui/<uid>/…`; `argv[1]` 없음 → `unsupported`. 기존 `selfUpdate` 시험은 그대로 통과해야 한다.
- [ ] **시험(connection):** hello 능력에 `remoteRestart`(옵션이 있을 때만); `runner.restart` 성공 시 ack `{ok:true}` 뒤 끊김; 업데이트 중 `runner.restart` → `busy`「이미 다시 시작하는 중입니다」; `selfRestart` 가 던지면 다시 붙고 `failed`; 옵션 없으면 `unsupported`.
- [ ] 실패 확인 → 구현 → `pnpm -F @dodok/runner test` 통과 → 구분력 실증 → 커밋 `feat(runner): restart on runner.restart after a config check`.

### Task 3: 어댑터·서버 라우트

**Files:**
- Modify: `packages/runner-adapter/src/runner-adapter.ts:230` (`runnerRestart(tokenId): Promise<RunnerUpdateResult>`)
- Modify: `apps/server/src/modules/runners/live.ts:28` (노출 메서드에 `runnerRestart`)
- Modify: `apps/server/src/modules/runners/projects.routes.ts:335-348` 근처 (`POST /api/v1/runners/:id/restart` — 업데이트 라우트와 같은 권한·`askRunner`·오류 코드)
- Modify: `apps/server/src/modules/connections/remote-updates.ts:161-164` (러너 뷰에 `restart: "on" | "unsupported"` — 능력 `remoteRestart` 로) 와 그 뷰를 싣는 shared 타입(`packages/shared/src/setup/index.ts` 의 러너 연결 꼴)
- Modify: `apps/server/test/fakes/fake-runner.ts` (`onRestart` 훅, 능력 옵션)
- Test: `apps/server/test/runners.routes.test.ts`, `apps/server/test/roles.matrix.test.ts`(새 라우트 권한 행), `packages/runner-adapter/test/` 의 어댑터 시험(`grep -rln "runnerUpdate" packages/runner-adapter/test`)

**Interfaces:**
- Consumes: Task 1.
- Produces: `POST /api/v1/runners/:id/restart` → 200 `{ ok: true }` / 200 `{ ok:false, reason, message }`(러너가 거절 — 업데이트 라우트가 거절을 어떻게 내는지 따른다) / 409 안 붙음 / 옛 러너 코드 / 403. 러너 뷰 필드 `restart`.

- [ ] 시험: 붙은 러너 → 가짜 러너가 `runner.restart` 를 받고 200 ok; 능력 없는 러너 → 가짜 러너가 아무것도 안 받고 옛 러너 오류; 안 붙음 → 409; member 가 남의 러너 → 403, 자기 러너 → 200; 러너 거절(busy) 이 응답에 그대로; 러너 뷰 `restart` 가 능력대로.
- [ ] 실패 확인 → 구현 → `pnpm -F @dodok/runner-adapter test`, `pnpm -F @dodok/server test` → 구분력 → 커밋 `feat(server): runner restart route`.

### Task 4: 웹 버튼 · dev:fake · 문서

**Files:**
- Modify: `apps/web/src/features/connections/RunnerDetail.tsx`, `apps/web/src/features/connections/RemoteUpdate.tsx`(버튼을 업데이트 칸 옆에 둘 경우) — 새 컴포넌트가 낫다면 `apps/web/src/features/connections/RunnerRestart.tsx` 생성
- Modify: `apps/server/scripts/dev-fake.ts` (「dev-fake」 성공 = 끊고 곧 다시 붙음, 「dev-fake 제한」 능력 없음)
- Modify: `packages/claude-runner/README.md`, `docs/manual/user-guide.md`, `docs/guides/plan.md` 8장, `AGENTS.md` 의 소스인 `.ruler/*.md` 에서 dev:fake 러너 설명 줄(가짜 러너 두 대의 다시 시작 동작 한 구절) — 고친 뒤 `pnpm exec guideline apply`
- Test: `apps/web/src/features/connections/runnerDetail.test.tsx`

- [ ] 시험: `restart:"on"` 이고 붙은 러너 → 「다시 시작」 버튼, 누르면 POST `/api/v1/runners/<id>/restart` 한 번, 기다리는 동안 「다시 시작하는 중…」·비활성, 성공이면 「다시 시작했습니다 — 곧 다시 붙습니다」, 실패면 받은 message 를 보인다; `restart:"unsupported"` → 꺼진 버튼 + 「러너를 업데이트하면 쓸 수 있어요」; 끊긴 러너 → 꺼진 버튼.
- [ ] 실패 확인 → 구현 → `pnpm -F @dodok/web test` → `pnpm typecheck`·`pnpm lint`·`pnpm fmt:check`(따로) → 커밋 `feat(web): restart a runner from its detail`.
- [ ] dev:fake 손 확인: `pnpm -F @dodok/server dev:fake` + `pnpm -F @dodok/web dev` 를 워크트리 전용 포트로 띄워, 「dev-fake」 상세에서 다시 시작 → 끊김 → 다시 붙음, 「dev-fake 제한」 은 꺼진 버튼. 끝나면 띄운 서버를 끈다.
- [ ] 문서 커밋 `docs: runner restart from the app`.
