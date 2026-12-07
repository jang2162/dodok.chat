# 운영 사건 정리 · 권한 안내 제거 · 서버 판 표시 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 러너 끊김을 운영 사건에서 빼고, 권한 칩의 「승인 카드 없이」 안내를 걷고, 서버 판을 `0.1.0 (<해시7>)` 로 보여 준다.

**Architecture:** 셋은 서로 독립이다 — 서버 ops(감시·마이그레이션), 웹 컴포저/에이전트 폼 문구, 서버 판 문자열 + Dockerfile 빌드 해시.

**Tech Stack:** Fastify·drizzle(SQLite)·Vitest·React·Docker.

**Spec:** `docs/superpowers/specs/2026-12-07-ops-noise-version-design.md`

## Global Constraints

- Gateway·플러그인 끊김과 Gateway 판 사건(`gateway_down`·`plugin_down`·판 바뀜·검증 안 된 버전)은 그대로 둔다.
- 러너 「실행 설정」 상한 올림 확인 대화상자(`apps/web/src/features/runners/RunnerSettingsCard.tsx`)는 남긴다.
- 서버 판 표시 꼴: `0.1.0 (a1b2c3d)` — 해시 7자. 해시가 없으면 `0.1.0 (dev)`.
- 커밋은 경로를 명시해 stage, Conventional Commits(패키지 스코프).
- `pnpm test` 를 typecheck·build 와 동시에 돌리지 않는다. 통과 보고에 실행 개수를 적는다.

## Review Focus

1. 옛 DB 에 확인 안 한 `runner_down` 줄이 있던 운영 탭 — 마이그레이션 뒤 경고 배지 수(unacked)가 그만큼 준다. 마이그레이션 시험이 줄 삭제와 다른 kind 줄 보존을 함께 단언한다(Task 1).
2. 러너가 끊겨도 운영 상태 「러너 n대 붙음」과 연결 탭 접속 점은 계속 바뀐다 — `watchRunners` 를 걷을 때 상태 카드가 그 감시에 기대지 않는지 확인한다(Task 1).
3. 러너 토큰 폐기 — `runner_down` resolve 를 걷은 뒤에도 폐기 라우트가 200 이고 다른 사건을 건드리지 않는다(Task 1, 기존 시험 유지).
4. `auto`·`bypassPermissions` 를 고른 칩이 다른 값과 같은 모양·같은 접근 이름 꼴(`@coder 권한: auto`)이다(Task 2).
5. Docker 밖(`pnpm -F @dodok/server dev`, dev:fake)에서도 판 문자열이 `0.1.0 (dev)` 로 나오고 부팅이 실패하지 않는다(Task 3).

---

### Task 1: 러너 끊김 사건 걷기

**Files:**
- Modify: `apps/server/src/modules/ops/health.ts` (`watchRunners` 삭제)
- Modify: `apps/server/src/app.ts` (`watchRunners` import·호출 ~1085 삭제)
- Modify: `apps/server/src/modules/runners/routes.ts:47,114-116` (폐기 때 resolve 삭제, ctx 의 `ops` 가 이것만 쓰면 그 필드도)
- Modify: `apps/server/src/modules/runners/tokens.ts:159` (`isActiveToken` 류가 watchRunners 전용이면 삭제)
- Modify: `apps/server/src/modules/ops/service.ts:31`, `apps/server/src/modules/ops/store.ts:139` (resolve kind 유니온에서 `runner_down` 제거)
- Modify: `packages/shared/src/ops/index.ts:12` (kind 목록에서 `runner_down` 제거)
- Modify: `apps/web/src/features/ops/copy.ts:4,49`, `apps/web/src/features/ops/StatusCard.tsx:107` (주석)
- Create: `apps/server/drizzle/0052_drop_runner_down_events.sql` (+ drizzle meta journal 항목 — 기존 마이그레이션 추가 방식을 따른다)
- Test: `apps/server/test/ops.health.test.ts`, `apps/server/test/integration/runner.scenarios.test.ts`, `packages/shared/test/ops.test.ts`, `apps/web/src/features/ops/copy.test.ts`, 마이그레이션 시험이 모인 기존 파일(`grep -rln "0051_runner_settings\|migrat" apps/server/test` 로 찾는다)

**Interfaces:**
- Produces: `OpsService.resolve(kind: "gateway_down" | "plugin_down", key, at?)`. `OpsEventKind` 에 `runner_down` 없음.

- [ ] **Step 1: 시험 고치기** — `ops.health.test.ts` 의 `watchRunners` 시험 블록 삭제, `runner.scenarios.test.ts` 에서 `runner_down` 을 단언하는 자리는 「러너가 끊겨도 ops 사건이 생기지 않는다」로 바꾼다(끊김 임계를 넘긴 뒤 `ops_events` 에 kind 가 runner 인 줄 0개). shared·web copy 시험의 `runner_down` 기대 제거.
- [ ] **Step 2: 마이그레이션 시험** — `runner_down` 2줄(확인·미확인)과 `gateway_down` 1줄을 넣은 DB 에 마이그레이션을 적용하면 `runner_down` 0줄, `gateway_down` 1줄.
- [ ] **Step 3: 실패 확인** — `pnpm -F @dodok/server test -- ops.health runner.scenarios` 와 마이그레이션 시험이 FAIL.
- [ ] **Step 4: 구현** — 위 Files 대로 삭제·수정. 마이그레이션 본문: `DELETE FROM ops_events WHERE kind = 'runner_down';`
- [ ] **Step 5: 통과 확인** — `pnpm -F @dodok/shared test`, `pnpm -F @dodok/server test`, `pnpm -F @dodok/web test -- ops`, 그다음 따로 `pnpm typecheck`. 실행 개수 기록.
- [ ] **Step 6: 커밋** — `fix(server): stop recording runner disconnects as ops events`

### Task 2: 권한 칩의 「승인 카드 없이」 안내 걷기

**Files:**
- Modify: `apps/web/src/features/composer/AgentSettingChips.tsx:156,279,298-299` (꼬리·⚠ 아이콘·경고색 제거)
- Modify: `apps/web/src/features/agents/RunnerAgentForm.tsx:25-26,803,902` (안내 문단 제거)
- Modify: `apps/web/src/features/runners/copy.ts:69-71` (`NO_APPROVAL_HINT` 가 더 안 쓰이면 삭제, `isNoApprovalMode` 는 `RunnerSettingsCard.tsx` 가 쓰면 유지)
- Test: `apps/web/src/features/composer/AgentSettingsBar.test.tsx:731-768,894-895`, `apps/web/src/features/agents/agentsRunner.test.tsx:187`

**Interfaces:** 없음(웹 내부).

- [ ] **Step 1: 시험 고치기** — 목록 항목 기대를 `["auto", true]`·`["bypassPermissions", true]` 로, 칩 시험(759-768)을 「auto·bypassPermissions 칩의 접근 이름은 `@coder 권한: auto` 이고 경고색 클래스(`text-destructive`)·⚠ 아이콘이 없다」로, `agentsRunner.test.tsx:187` 은 「안내가 칸에 붙지 않는다」로 바꾼다.
- [ ] **Step 2: 실패 확인** — `pnpm -F @dodok/web test -- AgentSettingsBar agentsRunner` FAIL.
- [ ] **Step 3: 구현** — Files 대로.
- [ ] **Step 4: 통과 확인** — 같은 명령 PASS, 그다음 `pnpm -F @dodok/web test` 전체와 `pnpm typecheck`·`pnpm lint`. 실행 개수 기록.
- [ ] **Step 5: 커밋** — `fix(web): drop the no-approval hint and warning from permission chips`

### Task 3: 서버 판 `0.1.0 (<해시>)`

**Files:**
- Modify: `apps/server/package.json` (`"version": "0.1.0"`)
- Create: `apps/server/src/version.ts`
- Modify: `apps/server/src/app.ts:381,416,796,946,991` (`packageJson.version` → `serverVersionLabel()` 값)
- Modify: `Dockerfile` (빌드 해시 단계 + runtime 에 `/app/build-id` 복사)
- Modify: `docs/guides/docker-deploy.md` (업데이트 절에 「서버 판은 `apps/server/package.json` version — 기능 묶음을 배포할 때 올린다, 괄호 안 해시는 빌드가 붙인다」 한 줄), `scripts/check-deploy.sh` 가 버전 문자열을 단언하면 그 자리
- Test: `apps/server/test/version.test.ts`(새 파일), 판 문자열을 단언하는 기존 시험(`grep -rn "0\.0\.0" apps/server/test apps/web/src` 로 찾아 목록에 더한다)

**Interfaces:**
- Produces: `export function serverVersionLabel(opts?: { env?: NodeJS.ProcessEnv; buildIdFile?: string }): string` — `DODOK_BUILD_ID` env 가 있으면 그것, 없으면 `buildIdFile`(기본 `process.cwd()/build-id`)의 내용(trim), 둘 다 없거나 비면 `dev`. 결과 `${packageJson.version} (${id.slice(0, 7)})`. 부팅 때 한 번 계산해 app 이 재사용한다.

- [ ] **Step 1: 시험** — `version.test.ts`: env `DODOK_BUILD_ID=a1b2c3d4e5f6` → `0.1.0 (a1b2c3d)`; env 없고 파일에 `"0123456789ab\n"` → `0.1.0 (0123456)`; 둘 다 없음 → `0.1.0 (dev)`; 빈 파일 → `0.1.0 (dev)`.
- [ ] **Step 2: 실패 확인** — `pnpm -F @dodok/server test -- version` FAIL.
- [ ] **Step 3: 구현** — `version.ts`, app.ts 다섯 자리, package.json.
- [ ] **Step 4: Dockerfile** — `source` 에서 갈라진 단계에서 웹 빌드 ID 와 같은 해시 식(정렬 → 파일별 sha256 → sha256 → `cut -c1-12`)으로 `/server-build-id` 를 만든다. 입력: `apps/server packages pnpm-lock.yaml tsconfig.base.json package.json pnpm-workspace.yaml .npmrc Dockerfile` (+ 웹 입력 `apps/web` — 이미지 전체의 빌드라 웹만 바뀐 배포도 해시가 바뀌게). 빠진 경로면 빌드 실패. runtime 에 `COPY --from=<그 단계> /server-build-id ./build-id`.
- [ ] **Step 5: 통과 확인** — `pnpm -F @dodok/server test` 전체, `pnpm typecheck`, `pnpm -F @dodok/server build && pnpm -F @dodok/server bundle:smoke`. Docker 를 쓸 수 있으면 `docker build --target runtime -t dodok-version-check .` 후 `docker run --rm dodok-version-check cat build-id` 로 12자 확인하고 그 이미지는 이름으로 지운다(`docker rmi dodok-version-check` — prune 금지).
- [ ] **Step 6: 커밋** — `feat(server): show server version with build hash`

### 마무리

- [ ] `docs/guides/plan.md` 에서 `runner_down` 사건을 적은 자리를 고치고(러너 끊김은 사건이 아니라 접속 점으로만), `docs/guides/project-structure.md` 의 같은 언급도 맞춘다. 커밋 `docs: drop runner_down from the ops event list`.
- [ ] `pnpm lint`·`pnpm fmt:check` 통과.
