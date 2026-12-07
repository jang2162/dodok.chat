# 비활성 항목 「목록에서 지우기」 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 비활성 항목 8종에 「지우기」·「모두 지우기」를 두어 목록에서 숨긴다(기록은 남김).

**Architecture:** 테이블마다 `hidden_at` → 자원별 hide 라우트(기존 정책 함수 재사용) + 목록 응답에서 거르기 → 웹 목록마다 버튼. 되살리기 경로는 `hidden_at` 을 비운다.

**Tech Stack:** drizzle(SQLite)·Fastify·Zod(shared)·React·Vitest.

**Spec:** `docs/superpowers/specs/2026-12-07-hide-inactive-design.md`

## Global Constraints

- 지우기는 비활성 행에만, 활성 행이면 409(스펙 4.2).
- 권한 = 그 항목을 보관 해제·다시 활성화·폐기할 수 있는 사람(그 자원의 기존 정책 함수, 스펙 4.3).
- 채널 외 자원은 목록 응답만 거른다 — 단건·링크·작성자 풀이는 거르지 않는다. **숨긴 채널은 채널 접근 판정에서 누구에게나 못 읽는 채널** — 링크·검색·파일함·wire·제어 도구 모두 NOT_FOUND/결과 제외(스펙 4.3, 사용자 결정).
- 되살리기(보관 해제·다시 활성화)는 `hidden_at` 을 비운다(스펙 4.2).
- 한 건은 확인 없음, 「모두 지우기」만 확인: 「비활성 N개를 목록에서 지웁니다. 기록은 남습니다」. 채널은 한 건도 확인: 「#<이름> 을 지우면 링크·검색으로도 열 수 없고 되살릴 수 없습니다」(스펙 4.4).
- 운영 사건 없음. 커밋은 경로 명시 stage, Conventional Commits. `pnpm test` 를 typecheck·build 와 동시에 돌리지 않고 실행 개수를 보고한다.

## Review Focus

1. 지운 멤버가 쓴 메시지 — 채널을 다시 열어도 작성자 이름·아바타가 그대로다(Task 2 서버 시험: 숨긴 멤버의 메시지 목록 응답에 작성자 풀이가 남는다).
2. 숨긴 채널 — 채널 GET·메시지 목록·첨부 내려받기·wire 구독이 NOT_FOUND, 검색과 파일함(전체)에 그 채널의 글·첨부가 없다, 보관 해제도 NOT_FOUND(Task 2). 다른 채널은 영향 없음.
3. 숨긴 비활성 멤버를 다시 활성화(또는 같은 이메일로 다시 초대해 되살아나는 경로) — 다시 「멤버」 표에 보인다(Task 2).
4. 「모두 지우기」 중 다른 탭에서 그 항목을 되살림 — 되살린 항목은 숨겨지지 않는다(hide-inactive 는 그 순간 비활성인 것만, 한 트랜잭션).
5. member 가 남의 Gateway 토큰·남의 러너 프로젝트를 지우려 함 — 403(roles.matrix).

---

### Task 1: 스키마 · shared

**Files:**
- Modify: `apps/server/src/db/schema.sqlite.ts` (8 테이블에 `hiddenAt: ts("hidden_at")`)
- Create: `apps/server/drizzle/00NN_hidden_at.sql` + meta(기존 마이그레이션 추가 방식대로 생성)
- Modify: 목록 응답 꼴을 정의한 shared 스키마에 필요하면 필드(숨긴 행은 목록에 없으므로 대개 불필요 — 넣지 않는 쪽 우선)
- Test: 마이그레이션 시험이 모인 기존 파일(`apps/server/test/db.test.ts`)

- [ ] 시험: 마이그레이션 뒤 8 테이블에 `hidden_at` 칸이 있고 기존 행은 NULL. 실패 확인 → 구현 → 통과 → 커밋 `feat(server): hidden_at on inactive-capable tables`.

### Task 2: 서버 라우트 · 거르기 · 되살리기

**Files:**
- Modify: 자원별 라우트·서비스 — 멤버(팀 모듈), 채널(`apps/server/src/modules/channels/routes.ts`), 에이전트(보관 라우트가 있는 모듈), 러너 프로젝트(`apps/server/src/modules/runners/projects.routes.ts`), 세션(대화 모듈), 브리지 토큰·러너 토큰(`apps/server/src/modules/runners/routes.ts`·Gateway 토큰 라우트), 개인 토큰 — 각 목록 쿼리에 `hidden_at IS NULL`, `POST …/:id/hide`, `POST …/hide-inactive`, 되살리기에서 `hidden_at = NULL`. 정확한 파일은 codegraph 로 찾아 보고에 적는다.
- Modify: `apps/server/src/auth/channel-access.ts` (숨긴 채널 = 못 읽음), 검색·파일함(전체) 쿼리가 접근 판정을 지나지 않으면 그 쿼리에 같은 거르기
- Modify: `apps/server/src/auth/policies.ts` (새 경로가 기존 정책 함수를 쓰게 — 새 함수가 필요하면 기존 것을 감싸기만)
- Test: `apps/server/test/roles.matrix.test.ts` 와 자원별 기존 라우트 시험 파일(각 자원의 archive/revoke/deactivate 를 시험하는 파일 — `grep -rln "archive\|revoke\|deactivate" apps/server/test` 로 찾아 목록에 적는다)

**Interfaces:**
- Produces: 자원마다 `POST /api/v1/<자원>/:id/hide` → 200 `{ ok: true }` / 409 활성 / 404 / 403; `POST /api/v1/<자원>/hide-inactive`(범위 인자는 그 목록의 부모 id) → 200 `{ hidden: number }`. 웹 Task 3 이 이 경로를 쓴다 — 실제 경로 목록을 커밋 메시지 본문과 보고에 적는다.

- [ ] 시험(자원마다): 비활성 → hide 200, 목록에서 빠짐; 활성 → 409; 권한 없는 역할 → 403; hide-inactive 는 비활성만 세어 숨기고 활성은 그대로; 되살리기 뒤 목록에 다시 나옴. 추가로 Review Focus 1·2·3 의 시험.
- [ ] 실패 확인 → 구현 → `pnpm -F @dodok/server test` → 구분력 실증 → 자원 묶음마다 커밋 `feat(server): hide inactive <자원> from lists`.

### Task 3: 웹

**Files:**
- Modify: `apps/web/src/features/members/MembersPage.tsx`, `apps/web/src/features/settings-shell/ChannelsPage.tsx`, `apps/web/src/features/agents/ArchivedAgents.tsx`, `apps/web/src/features/runners/ProjectList.tsx`, `apps/web/src/features/setup/TokenList.tsx`, `apps/web/src/features/setup/RunnerTokenList.tsx`, 세션 목록·개인 토큰 목록 컴포넌트(찾아서 적는다), 연결 탭 러너 목록(폐기한 러너가 보이는 자리)
- Create(선택): 공용 `apps/web/src/components/HideButton.tsx`·「모두 지우기」 확인 — 둘 이상의 목록이 쓰면
- Test: 각 컴포넌트의 기존 시험 파일(같은 폴더의 `*.test.tsx`, 찾아서 이름으로 적는다)

- [ ] 시험(목록마다): 비활성 줄에 「<이름> 목록에서 지우기」 버튼, 누르면 hide POST 한 번·줄이 빠지고 초점이 옆 줄 지우기 또는 묶음 머리로; 활성 줄에는 버튼 없음; 「모두 지우기」는 확인 문구를 띄우고 확인해야 POST; 묶음이 비면 묶음째 사라짐.
- [ ] 실패 확인 → 구현 → `pnpm -F @dodok/web test` → `pnpm typecheck`·`pnpm lint`·`pnpm fmt:check`(따로) → 커밋 `feat(web): hide inactive items from lists`.
- [ ] dev:fake 손 확인(워크트리 전용 포트, neo 백그라운드 탭, 연 탭은 닫는다): 채널을 보관 → 설정 → 채널에서 지우기(확인 문구) → 링크로 열면 「찾을 수 없음」, ⌘K 검색에 그 채널 글 없음; mia 비활성화 → 지우기 → 채널에서 mia 글 작성자 그대로.

### Task 4: 문서

- [ ] `docs/manual/user-guide.md`(각 목록의 「지우기」·「모두 지우기」, 기록은 남음), `docs/guides/plan.md` 8장 완료 항목. 커밋 `docs: hide inactive items from lists`.
