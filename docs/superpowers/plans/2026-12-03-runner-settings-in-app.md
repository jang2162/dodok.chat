# 러너 설정을 앱에서 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 워커(`scripts/orca-worker.sh`)가 태스크를 맡는다.

**Goal:** 러너의 실행 설정을 서버가 정본으로 쥐고 앱에서 고치며, 러너는 받은 설정을 머신의 선택적 천장과 겹쳐 쓴다.

**Architecture:** shared 에 `RunnerSettings` 계약과 wire 메시지(`settings.apply`·`path.check`)를 둔다. 러너는 설정 파일을 「머신 값 + 선택 `ceiling`」으로 읽고(옛 모양은 전부 천장), 받은 설정과 천장을 `effectiveSettings` 로 합쳐 기존 `checkCeiling` 에 넣는다. 서버는 `runner_settings` 에 버전과 함께 저장하고, hello 결과와 변경 때 보낸다. 웹은 러너 상세에 설정 카드를 둔다.

**Tech Stack:** TypeScript, Zod(packages/shared), Socket.IO(/runner), Fastify + drizzle(SQLite), React + TanStack Query, vitest.

**Spec:** `docs/superpowers/specs/2026-12-03-runner-settings-in-app-design.md`

## Global Constraints

- 천장 판정은 러너가 한다. 서버 값은 믿지 않는다(런마다 `checkCeiling`).
- hello(`RunnerHello`)는 strict — 최상위에 키를 더하지 않는다. 새 기능은 능력 `appSettings`(러너)·서버 기능 `runnerSettings`(`RunnerHelloResult.features`)로 가른다.
- 옛 러너(능력 없음)·옛 서버(기능 없음) 조합에서 지금 동작 그대로.
- 기존 설정 파일(`ceiling` 키 없음)은 그 값 전체가 천장 — 보안 칸은 적지 않은 기본값까지(스펙 「빌더 검토로 정한 것」 2).
- 머신에 남는 값: `serverUrl`·`tokenFile`·`remoteUpdate`·`botsDir`·`programs.<p>.configDir`·`executable`.
- 새 러너의 앱 설정 첫 값: claude 켜짐, `maxPermissionMode: "default"`, `allowOutsideWorkdir: false`, `appMcp: "http"`, `maxConcurrentRuns: 3`, `browse: true`, 루트 없음(스펙 「빌더 검토로 정한 것」 1).
- 제어 MCP 도구로 러너 설정을 바꾸지 않는다.
- 러너 판본(`package.json` version)은 올리지 않는다.
- 커밋은 경로 명시 stage, Conventional Commits. `pnpm test` 를 typecheck·build 와 동시에 돌리지 않는다.

## Review Focus

1. 기존 설정 파일 + 옛 서버 → 지금과 같은 루트·천장으로 돈다(Task 3 시험).
2. 기존 설정 파일 + 새 서버 첫 연결 → 서버가 만든 첫 설정의 실효값이 지금 천장과 같다(아무것도 풀리지 않는다)(Task 5 시험).
3. 런이 도는 중 설정이 바뀜 → 그 런은 시작 때 값, 다음 런부터 새 값(Task 3 시험).
4. 천장 루트 안을 가리키는 링크가 밖으로 나가는 앱 루트 → `outside_ceiling`(realpath)(Task 3 시험).
5. 러너가 꺼진 채 저장 → 다시 붙으면 최신 버전을 받고, 늦게 온 옛 버전 응답은 버린다(Task 5 시험).

---

### Task 1: shared 계약

**Files:**
- Modify: `packages/shared/src/runner/index.ts`
- Test: `packages/shared/test/runner-v2.test.ts`

**Interfaces — Produces:**
- `RunnerSettingsRoot = z.object({ id: RunnerRootId, label: z.string().min(1).max(64), source: z.discriminatedUnion("kind", [z.object({ kind: z.literal("path"), path: z.string().min(1).max(1024) }), z.object({ kind: z.literal("ceiling"), ceilingRootId: RunnerRootId, relPath: RunnerRelPath })]) })`
- `RunnerSettingsProgram = z.object({ enabled: z.boolean(), maxPermissionMode: RunnerPermissionMode, disallowedTools: RunnerToolNames, allowedToolsCeiling: RunnerToolNames.nullable(), allowOutsideWorkdir: z.boolean() })`
- `RunnerSettings = z.object({ roots: z.array(RunnerSettingsRoot).max(16), maxConcurrentRuns: z.int().min(1).max(16), browse: z.boolean(), appMcp: AppMcpMode, appMcpCommands: z.array(...).max(64).nullable(), programs: z.partialRecord(RunnerProgram, RunnerSettingsProgram) })`, `DEFAULT_RUNNER_SETTINGS: RunnerSettings`(Global Constraints 값).
- `RunnerSettingsApply = z.object({ version: z.int().min(1), settings: RunnerSettings })`
- `RunnerSettingsReport = z.object({ version: z.int(), hasCeiling: z.boolean(), roots: z.array(z.object({ id: RunnerRootId, status: z.enum(["ok", "outside_ceiling", "missing", "not_directory"]) })), clipped: z.array(z.string().max(64)).max(64), ceiling: RunnerCeilingView.nullable() })` — `clipped` 는 천장으로 깎인 칸 이름(예 `"programs.claude.maxPermissionMode"`), `RunnerCeilingView` 는 천장 값(루트는 id·라벨만, 경로 없음).
- `RunnerPathCheck = z.object({ path: z.string().min(1).max(1024) })`, `RunnerPathCheckResult = z.union([z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), reason: z.enum(["missing", "not_directory", "outside_ceiling"]) })])`
- `RunnerCapability` 에 `"appSettings"`, `RUNNER_SERVER_FEATURES` 에 `"runnerSettings"`, `RunnerHelloResult` ok 갈래에 `settings: RunnerSettingsApply.optional()`.
- wire 이벤트: 서버→러너 `settings.apply`(ack `RunnerSettingsReport`), `path.check`(ack `RunnerPathCheckResult`) — 기존 `fs.list` 처럼 이벤트 맵에 추가.

- [ ] Step 1: 실패 시험 — `RunnerSettings.parse(DEFAULT_RUNNER_SETTINGS)` 통과, 루트 두 모양 파싱, `maxConcurrentRuns: 17` 거절, hello 결과에 `settings` 없어도 통과(옛 서버), 옛 `RunnerHello`(능력 없음) 통과.
- [ ] Step 2: `pnpm -F @dodok/shared test -- runner-v2` FAIL → Step 3: 구현 → Step 4: PASS(실행 개수) → Step 5: `feat(shared): runner settings contracts`

### Task 2: 러너 설정 파일 — 머신 값과 천장

**Files:**
- Modify: `packages/claude-runner/src/config.ts`, `packages/claude-runner/src/setup.ts`
- Test: `packages/claude-runner/test/config.test.ts`, `packages/claude-runner/test/setup.test.ts`

**Interfaces — Produces:**
- `RunnerCeiling = { roots?: ResolvedRoot[]; maxConcurrentRuns?: number; browse?: boolean; appMcp?: AppMcpMode; appMcpCommands?: string[] | null; programs?: Partial<Record<RunnerProgram, { maxPermissionMode?: RunnerPermissionMode; disallowedTools?: string[]; allowedToolsCeiling?: string[] | null; allowOutsideWorkdir?: boolean }>> }`
- `loadRunnerConfig(...)` 반환에 `ceiling: RunnerCeiling | null`, `legacy: boolean`. `config` 는 머신 값(`serverUrl`·`tokenFile`·`remoteUpdate`·`botsDir`·`programs.<p>.configDir/executable`).
- 새 모양: 최상위 `ceiling` 키(위 모양, 루트는 `{ id, path, label? }`). 옛 모양(`ceiling` 없음 + `roots`·`programs` 등): 전부 천장 — 보안 칸 기본값 포함(`allowOutsideWorkdir` 없음 → false, `appMcp` 없음 → `"http"`, `maxPermissionMode` 없음 → `"default"`, 적지 않은 프로그램 → `programs` 에 없음 = 금지, `roots` 목록 그대로·빈 목록이면 `[]` = 루트 금지), `maxConcurrentRuns`·`browse` 는 적었을 때만.
- 두 모양 동시(`ceiling` 과 옛 최상위 `roots`)는 거절.
- 마법사: 서버 주소·토큰을 물은 뒤 「보안 천장을 둘까요? (y/N)」 — N 이면 `ceiling` 없이, y 면 지금 마법사가 묻는 루트·권한 상한을 `ceiling` 에.

- [ ] Step 1: 실패 시험 — `"legacy file is read as a full ceiling"`(사용자 맥 모양: 최상위 `roots`·`programs.claude.{maxPermissionMode:"auto", allowOutsideWorkdir:true}` → ceiling 그대로, `legacy: true`), `"legacy omitted security fields are ceilings"`, `"new file without ceiling has no ceiling"`, `"ceiling.roots [] forbids roots"`, `"mixed shapes rejected"`, setup `"wizard default writes no ceiling"`.
- [ ] Step 2–4: FAIL → 구현 → `pnpm -F @dodok/runner test` PASS. 기존 호출자(`main.ts`·`service.ts`·`setup.ts`) 타입 맞춤.
- [ ] Step 5: `feat(runner): machine config with optional ceiling`

### Task 3: 러너 — 합치기·캐시·wire 처리

**Files:**
- Create: `packages/claude-runner/src/settings.ts`
- Modify: `packages/claude-runner/src/connection.ts`, `packages/claude-runner/src/scheduler.ts`(상한 바꾸기), `packages/claude-runner/src/ceiling.ts`(필요하면 시그니처)
- Test: `packages/claude-runner/test/settings.test.ts`(새), `packages/claude-runner/test/connection.test.ts`, `packages/claude-runner/test/ceiling.test.ts`

**Interfaces:**
- Consumes: Task 1 계약, Task 2 `RunnerCeiling`.
- Produces:
  - `effectiveSettings(settings: RunnerSettings | null, ceiling: RunnerCeiling | null, version: number, fs: FsLike): { effective: EffectiveRunnerSettings; report: RunnerSettingsReport }` — `EffectiveRunnerSettings` 는 `checkCeiling` 이 받는 `Pick<ResolvedRunnerConfig, "roots" | "programs" | "botsDir">` 과 `maxConcurrentRuns`·`browse`·`appMcp`·`appMcpCommands` 를 채운다. `settings === null` 이면 천장 값을 그대로 쓴다(천장도 null 이면 루트 없음 + `DEFAULT_RUNNER_SETTINGS`).
  - 합치기 규칙(스펙 「합치기」): 루트 `path` 모양은 realpath 가 천장 루트 안이어야(천장 루트 없으면 통과), `ceiling` 모양은 그 천장 루트 + relPath; 권한 상한 min, 금지 도구 합집합, 허용 상한 교집합(null 은 상한 없음), 밖 접근·켜기·둘러보기 AND, 동시 실행 min, appMcp 좁은 쪽·명령 교집합. 깎인 칸은 `report.clipped`.
  - 캐시: `<설정 파일 디렉터리>/settings-cache.json`(0600) — `{ version, settings }`. 시작 때 읽고, 받을 때 쓴다.
  - connection: hello 능력에 `appSettings`. hello 결과 `settings` 가 있으면 적용. `settings.apply` 받으면 버전이 지금보다 클 때만 적용·캐시·ack(report), 작거나 같으면 지금 report 로 ack. 적용은 **다음 런부터**(도는 런은 시작 때 잡은 effective 를 쥔다). 스케줄러 상한을 새 `maxConcurrentRuns` 로. `path.check` → `~` 풀고 realpath·디렉터리·천장 루트 안 판정. 서버가 `runnerSettings` 기능을 알리지 않으면 캐시 → 없으면 천장 → 둘 다 없으면 루트 없음 + 로그 한 줄. 레거시 파일이면 시작 때 「이 설정 파일은 보안 천장으로 읽습니다 — 앱에서 설정을 고치려면 dodok-runner setup 으로 새 모양을 만들거나 ceiling 아래로 옮기세요」 한 줄.
- [ ] Step 1: 실패 시험(settings.test.ts) — 합치기 표 칸마다 하나, `"symlink escaping ceiling root is outside_ceiling"`(Review Focus 4), `"null settings fall back to ceiling"`(Review Focus 1). connection.test.ts — `"settings applied on hello result"`, `"older version apply is ignored"`, `"running run keeps start-time settings"`(Review Focus 3), `"old server without feature uses cache then ceiling"`, `"path.check reports missing/not_directory/outside_ceiling"`.
- [ ] Step 2–4: FAIL → 구현 → PASS. 구분력: 루트 천장 판정·버전 비교를 되돌려 실패 확인 후 복구.
- [ ] Step 5: `feat(runner): apply app settings within the machine ceiling`

### Task 4: 서버 저장·라우트

**Files:**
- Modify: `apps/server/src/db/schema.sqlite.ts`, Create: `apps/server/drizzle/0051_runner_settings.sql`(+meta)
- Create: `apps/server/src/modules/runners/settings.ts`, `apps/server/src/modules/runners/settings.routes.ts`
- Modify: `apps/server/src/modules/runners/routes.ts`(등록), `apps/server/src/app.ts`(필요하면)
- Test: `apps/server/test/runners.settings.test.ts`(새), `apps/server/test/db.test.ts`(테이블 수), `apps/server/test/roles.matrix.test.ts`(새 라우트 권한)

**Interfaces — Produces:**
- 테이블 `runner_settings`: `runnerTokenId`(PK, FK runner_tokens), `version` int, `settingsJson`, `updatedAt`, `updatedBy`(null).
- `getRunnerSettings(db, tokenId): { version: number; settings: RunnerSettings } | undefined`, `saveRunnerSettings(db, tokenId, settings, userId): { version; settings }`(version+1), `seedRunnerSettings(db, tokenId, hello: RunnerHello): { version; settings }`(없을 때만 — hello 루트는 `ceiling` 모양 루트 `{ id, label, source: { kind: "ceiling", ceilingRootId: id, relPath: "" } }`, 프로그램은 `status.ceiling` 값으로, `browse` hello 값), `syncCeilingRoots(db, tokenId, hello)`(앱 설정에 없는 hello 루트를 `ceiling` 모양으로 더하고 version+1, 지우지 않음).
- 라우트: `GET /api/v1/runners/:id/settings` → `{ version, settings, report: RunnerSettingsReport | null, supported: boolean }`, `PUT /api/v1/runners/:id/settings`(body `{ settings, baseVersion }` — baseVersion 이 다르면 409 CONFLICT), `POST /api/v1/runners/:id/path-check`(body `RunnerPathCheck`, 러너가 없으면 `{ ok: null }` 으로 「확인 못 함」). 권한: 그 러너의 주인·admin 이상(기존 「작업 디렉터리 밖 접근 허용」 스위치와 같은 검사 함수를 재사용 — 이름을 보고에 적는다). 루트 id 는 서버가 새로 짓고(`RunnerRootId` 규칙), 기존 루트 id 는 바꾸지 않는다.
- [ ] Step 1: 실패 시험 — seed 가 hello 루트·천장을 그대로 옮김, sync 가 새 루트만 더함, PUT 의 baseVersion 충돌 409, member(주인 아님) 403, 잘못된 settings 400.
- [ ] Step 2–4: FAIL → 구현 → PASS. Step 5: `feat(server): runner settings storage and routes`

### Task 5: 서버 ↔ 러너 배선

**Files:**
- Modify: `packages/runner-adapter/src/runner-adapter.ts`(옵션 `settingsFor`, 메서드 `pushSettings`·`pathCheck`·`settingsReport`), `apps/server/src/wiring.ts`, `apps/server/src/modules/runners/settings.routes.ts`(PUT 뒤 push)
- Test: `packages/runner-adapter/test/runner-adapter.test.ts`, `apps/server/test/runners.settings.test.ts`, `packages/claude-runner/test/adapter-integration.test.ts`

**Interfaces:**
- `RunnerAdapterOptions.settingsFor?: (tokenId: string, hello: RunnerHello) => RunnerSettingsApply | null` — 능력 `appSettings` 인 러너의 hello 에서 부르고(서버가 seed·sync 후 최신을 돌려준다) hello 결과에 싣는다.
- `RunnerAdapter.pushSettings(tokenId: string, apply: RunnerSettingsApply): Promise<RunnerSettingsReport | null>`(붙어 있지 않으면 null), `pathCheck(tokenId, req: RunnerPathCheck): Promise<RunnerPathCheckResult>`(오류는 `fsList` 와 같다), `settingsReport(tokenId): RunnerSettingsReport | null`(마지막 ack — 연결 동안만).
- [ ] Step 1: 실패 시험 — `"legacy config first connect: effective equals previous ceiling"`(adapter-integration, Review Focus 2 — 사용자 맥 모양 설정으로 붙어 seed 뒤 report.clipped 가 비고 루트·권한이 그대로), `"save while offline then reconnect gets latest version"`(Review Focus 5), `"late ack of older version is ignored"`, 옛 러너(능력 없음)에는 hello 결과에 settings 가 없음.
- [ ] Step 2–4: FAIL → 구현 → PASS(server·runner-adapter·runner 각각 혼자, 실행 개수). Step 5: `feat(server): push runner settings over the runner socket`

### Task 6: 웹 — 러너 상세의 설정 카드

**Files:**
- Create: `apps/web/src/features/runners/RunnerSettingsCard.tsx`, `apps/web/src/features/runners/RunnerSettingsCard.test.tsx`
- Modify: `apps/web/src/features/connections/RunnerDetail.tsx`, `apps/web/src/features/runners/queries.ts`, `apps/web/src/features/runners/mutations.ts`

**Interfaces:** Task 4 라우트.
- 카드: 루트 목록(라벨·경로 또는 「천장 루트 그대로」·상태 `outside_ceiling` → 「천장 밖」, `missing` → 「루트 없음」), 루트 더하기(경로 입력 → `path-check` → ok 면 저장, `ok: null` 이면 「러너가 꺼져 있어 확인하지 못했습니다 — 저장하면 다시 붙을 때 확인합니다」), 동시 실행 수, 둘러보기, 앱 MCP(`all` 선택 시 경고 「앱의 러너 주인·admin 을 이 머신에서 코드를 돌려도 되는 사람으로 믿는다는 뜻입니다」), 프로그램별 켜기·권한 상한·금지 도구·허용 상한·밖 접근.
- 천장 있으면 카드 머리에 「이 러너는 머신의 보안 천장 안에서만 바뀝니다」와 천장 값(읽기 전용), `report.clipped` 칸 옆 「천장으로 제한됨」.
- 넓히는 저장(루트 추가, 권한 상한을 `auto`·`bypassPermissions` 로, 밖 접근 켜기, appMcp `all`)은 확인 대화상자 — 무엇이 열리는지 한 줄씩.
- `supported: false`(옛 러너) → 읽기 전용 값 + 「이 러너 판본은 앱 설정을 받지 않습니다 — 러너를 업데이트하세요」.
- 편집 권한 없는 사람은 읽기 전용.
- [ ] Step 1: 실패 시험 — 위 각 표시·확인 대화상자 띄움 조건·409 충돌 시 다시 불러오기 안내.
- [ ] Step 2–4: FAIL → 구현 → `pnpm -F @dodok/web test`(혼자) PASS. Step 5: `feat(web): runner settings card`

### Task 7: 문서·dev:fake

**Files:**
- `docs/guides/docker-deploy.md` 「러너 설치」(설정은 앱, 천장은 선택·새 모양 예시·옛 파일은 천장), `packages/claude-runner/README.md`, `docs/manual/user-guide.md`(러너 상세 설정 카드), `docs/guides/plan.md` 10장 결정 한 줄, `apps/server/src/modules/setup/llms.ts` 러너 절, `.ruler/AGENTS.md`(러너 설명 「로컬 설정은 천장만」 → 새 문장, dev:fake 러너 설명) → `pnpm exec guideline apply`.
- `apps/server/scripts/dev-fake.ts`: 가짜 러너 「dev-fake」는 천장 없음 + 능력 `appSettings`, 「dev-fake 제한」은 천장 있음(지금 값) — 손 확인용. `apps/server/test/dev-fake.test.ts`.
- [ ] Step 1–4: 문서·dev:fake 고침, dev-fake 시험 PASS, guideline apply 뒤 `git status` 추적 변경은 소스뿐. Step 5: `docs: runner settings in app`

### 마지막: 손 확인 (워커, 브라우저)

dev:fake 에서 「dev-fake」 러너 상세 → 루트 더하기(경로 확인), 권한 상한 `auto` 저장 시 확인 대화상자, 「dev-fake 제한」은 천장 표시·「천장으로 제한됨」. 절차 `docs/guides/browser-verification.md`.
