# 세션 고정과 그룹 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 워커(`scripts/orca-worker.sh`)가 구현·리뷰한다(AGENTS.md 「작업 방식」).

**Goal:** 세션 목록에서 세션을 맨 위에 고정하고 내가 만든 그룹에 넣는다. 메뉴와 끌어다 놓기 둘 다로, 나에게만 보이게.

**Architecture:** 사람·채널마다 배치 문서 한 벌을 서버에 저장하고 wire 로 다른 탭에 알린다. 사이드바 섹션의 저장 상태·끌어다 놓기·머리를 `features/grouping/` 으로 옮겨 두 화면이 함께 쓴다. 화면은 순수 함수 `arrangeSessions` 가 정한 「고정·그룹·나머지」를 그린다.

**Tech Stack:** Zod 4, Fastify, Drizzle(SQLite), React 19, TanStack Query·Router, `@dnd-kit`(지금 판), Vitest. 새 의존성 없음.

**Spec:** `docs/superpowers/specs/2026-12-20-session-groups-design.md`

## Global Constraints

- 사이드바 섹션의 동작·저장 형식·REST·wire 를 바꾸지 않는다. `sidebar.test.tsx`·`layout.test.ts`·`sidebar.routes.test.ts` 의 단언을 고치지 않고 통과한다.
- 열린 세션은 늘 목록 어딘가에 있다(받지 않은 쪽의 것은 「더 보기」 뒤에). 배치를 받지 못하면 묶지 않은 지금 목록이다.
- 배치는 자기 것만 읽고 쓴다. 외부 입력은 Zod 로 푼다. `packages/shared` 에 Node 전용 API 를 쓰지 않는다.
- 상한: 그룹 50, 이름 trim 뒤 1~40자, 고정과 그룹에 든 서로 다른 세션 500.
- 화면 글은 한국어, 이 계획의 「」 안 글자 그대로. 좁은 화면의 새 단추는 44px 이상, 390px 에서 가로 스크롤 없음.
- 시험 몇 개만 돌릴 때는 `pnpm -F <패키지> exec vitest run <이름>`. `pnpm test` 는 typecheck·build 와 동시에 돌리지 않는다.
- 커밋 전에 `pnpm lint:fix`·`pnpm fmt`, 경로를 명시해 stage.

## Review Focus

- 「더 보기」 요청이 실패함 → 저절로 더 받기가 되풀이되지 않고 「더 보기」가 남는다 (Task 4).
- 첫 쪽에 없는 오래된 세션을 고정했다가 풂 → 목록에서 사라지지 않고 「나머지」에 보인다 (Task 3·4).
- 끌기 시작에 빈 「고정」 자리가 나타나 줄들이 밀림 → 놓은 자리와 보인 자리가 같다 (Task 5).
- 두 채널을 빠르게 오가며 저장함 → A 채널의 저장 응답·실패가 B 채널의 배치를 바꾸지 않는다 (Task 2·3).
- 다른 탭이 세션을 넣은 직후 그 세션을 모르는 탭 → 빈 줄이나 오류 없이 다시 받아 그린다 (Task 3).

## 나누기와 순서

한 워크트리에서 1 → 6 차례로 한다. 「대화 화면 다듬기」의 묶음과 겹치는 코드 파일은 없다. Task 6(문서)만 그 계획의 Task 11 이 병합된 뒤에 한다.

---

### Task 1: 계약과 서버

**Files:**
- Create: `packages/shared/src/session-layout/index.ts`, `apps/server/src/modules/session-layout/store.ts`, `apps/server/src/modules/session-layout/routes.ts`
- Modify: `packages/shared/src/index.ts`, `packages/shared/src/wire/index.ts`, `apps/server/src/db/schema.sqlite.ts`, `apps/server/src/app.ts`, `apps/server/src/realtime/bus.ts`, `apps/server/src/realtime/events.ts`
- Generate: `apps/server/drizzle/0056_*.sql`·`meta/`(`pnpm -F @dodok/server db:generate` — 손으로 쓰지 않는다)
- Test: `packages/shared/test/session-layout.test.ts`(새), `packages/shared/test/wire.test-d.ts`, `apps/server/test/session-layout.routes.test.ts`(새), `apps/server/test/roles.matrix.test.ts`

**Interfaces — Produces:**

```ts
export const SESSION_LAYOUT_LIMITS = { groups: 50, nameMax: 40, sessions: 500 } as const;
export const SessionGroup: z.ZodType<{ id: string; name: string; collapsed: boolean; items: string[] }>;
export const SessionLayout: z.ZodType<{ pinned: string[]; groups: SessionGroup[] }>;
export const EMPTY_SESSION_LAYOUT: SessionLayout; // { pinned: [], groups: [] }
/** GET 응답 — 배치에 든 세션(열림·닫힘, 목록에서 지운 것은 빼고) */
export const SessionLayoutView: z.ZodType<{ layout: SessionLayout; conversations: Conversation[] }>;
// wire user 룸
"me.sessionLayout": (p: { channelId: Id; layout: SessionLayout }) => void;
// 서버
export function getSessionLayout(db: DbOrTx, userId: string, channelId: string): SessionLayoutView;
export function saveSessionLayout(db: DbOrTx, userId: string, channelId: string, layout: SessionLayout, now?: Date): SessionLayout;
```

표 `user_session_layouts`: `user_id`·`channel_id`(함께 PK, 둘 다 `onDelete: "cascade"`), `layout_json`, `updated_at`.

- [ ] **Step 1: 실패 시험** — `session-layout.test.ts`: 이름 trim, 공백만·41자 거절, 그룹 51개 거절, 그룹 id 겹침 거절, `pinned` 안 겹침 거절, 두 그룹에 같은 세션 거절, **`pinned` 와 한 그룹에 같은 세션은 통과**, 서로 다른 세션 500개 통과·501개 거절, 고정과 그룹에 함께 든 것은 하나로 세어 500이면 통과.
- [ ] **Step 2: 실패 시험** — `session-layout.routes.test.ts`
  - 처음 GET 은 `{ layout: { pinned: [], groups: [] }, conversations: [] }`. PUT 뒤 GET 은 같은 배치와 그 세션들.
  - PUT 이 걷는 것: 없는 id, 다른 채널의 세션, 서브세션, 목록에서 지운 세션. 응답에 그 id 가 없고 오류도 아니다.
  - 닫힌 세션 id 는 남고 GET 의 `conversations` 에 `closedAt` 과 함께 온다. 저장한 뒤 목록에서 지운 세션은 GET 의 배치와 `conversations` 양쪽에 없다.
  - 채널마다·사람마다 따로다. 남의 에이전트 DM 은 GET·PUT 모두 404 이고 행이 생기지 않는다. 보관한 채널은 둘 다 200.
  - PUT 뒤 같은 사람의 두 소켓이 `me.sessionLayout` `{ channelId, layout }` 을 받고 다른 사람은 받지 않는다.
  - 서브세션이 있는 세션은 `conversations` 에 `subsessionCount` 가 있다(`hydrateSubsessions`).
- [ ] **Step 3: 실패 시험** — `roles.matrix.test.ts` 에 `GET`·`PUT /channels/:id/session-layout`(`min: "member"`, `ok: 200`), `wire.test-d.ts` 에 이벤트 이름과 페이로드.
- [ ] **Step 4:** `pnpm -F @dodok/shared exec vitest run session-layout` · `pnpm -F @dodok/server exec vitest run session-layout roles.matrix` → FAIL
- [ ] **Step 5:** 구현. 경로는 `GET`·`PUT /api/v1/channels/:id/session-layout`, 접근은 `requireSession` 뒤 `loadReadableChannel`(세션 목록과 같은 404). 저장·걷기는 `modules/sidebar/store.ts` 와 같은 모양이다.
- [ ] **Step 6:** 같은 명령 → PASS. `pnpm -F @dodok/shared test` → `pnpm -F @dodok/server test` → `pnpm typecheck` 를 차례로(실행 수 기록).
- [ ] **Step 7:** 커밋 `feat(server): per-user session pins and groups`

### Task 2: 사이드바 섹션에서 공용 코드 꺼내기

동작은 그대로이고 자리만 옮긴다.

**Files:**
- Create: `apps/web/src/features/grouping/groups.ts`, `apps/web/src/features/grouping/layoutSync.ts`, `apps/web/src/features/grouping/dnd.tsx`, `apps/web/src/features/grouping/GroupHeader.tsx`
- Modify: `apps/web/src/features/sidebar/{layout.ts,queries.ts,dnd.tsx,SectionHeader.tsx,MoveToSectionMenu.tsx,SidebarSections.tsx}`, 그리고 `features/sidebar/dnd` 를 부르는 `apps/web/src/features/channels/ChannelList.tsx`·`apps/web/src/features/dms/DmSection.tsx`·`apps/web/src/app/layout/Sidebar.tsx`(import 만)
- Test: `apps/web/src/features/grouping/layoutSync.test.ts`(새). 사이드바 시험은 고치지 않는다.

**Interfaces — Produces:**

```ts
// groups.ts — 받은 배열을 고치지 않는다. 바뀐 것이 없으면 같은 배열을 돌려준다
export type Group = { id: string; name: string; collapsed: boolean; items: string[] };
export function moveItem(groups: Group[], itemId: string, to: { groupId: string; index: number } | null): Group[];
export function addGroup(groups: Group[], name: string, id: string): Group[];
export function patchGroup(groups: Group[], id: string, change: Partial<Pick<Group, "name" | "collapsed">>): Group[];
export function removeGroup(groups: Group[], id: string): Group[];
export function moveGroup(groups: Group[], id: string, index: number): Group[];
/** 놓은 줄의 자리. after 면 그 뒤. 없으면 undefined */
export function dropIndex(items: readonly string[], activeId: string, overId: string, after: boolean): number | undefined;

// layoutSync.ts — 낙관 저장·되돌리기·끌기 중 미루기
export type LayoutSync<L> = {
  hold(qc: QueryClient): () => void;
  receive(qc: QueryClient, layout: L): void;
  useUpdate(): (change: (layout: L) => L) => void;
};
export function createLayoutSync<L>(opts: {
  queryKey: QueryKey;
  path: string; // PUT
  parse(body: unknown): L;
  read(qc: QueryClient): L | undefined;
  write(qc: QueryClient, layout: L): void;
  failedText: string;
  toastId: string;
}): LayoutSync<L>;

// dnd.tsx — 지금 sidebar/dnd.tsx 에서 배치를 모르는 부분
export type DndData =
  | { kind: "item"; id: string; label: string; container: string | null }
  | { kind: "section"; id: string; label: string }
  | { kind: "zone"; sectionId: string | null; label: string };
export function GroupDndProvider(props: {
  hold: () => () => void;
  onDrop: (active: DndData, over: DndData, after: boolean) => void;
  onActiveChange?: (kind: DndData["kind"] | null) => void;
  remeasure?: boolean; // 끌기 중 자리가 새로 생기는 화면 — MeasuringStrategy.Always
  children: ReactNode;
}): ReactElement;
export { ItemsContext, SectionsContext, useItemDnd, useSectionDnd, useBaseZone };

// GroupHeader.tsx — 이름·접기·점·「⋯」. SectionHeader 는 이것에 사이드바의 저장 함수를 물린다
export function GroupHeader(props: {
  group: Group; index: number; count: number; unread: boolean; listId: string;
  noun: string; // 「섹션」·「그룹」 — 「<이름> 그룹 메뉴」·「그룹 이름 바꾸기」
  dnd: Pick<ReturnType<typeof useSectionDnd>, "headerRef" | "headerProps" | "handleRef" | "handleProps">;
  onCollapse(collapsed: boolean): void; onRename(name: string): void; onMove(index: number): void; onRemove(): void;
}): ReactElement;
export function GroupNameDialog(props: {
  open: boolean; onOpenChange(open: boolean): void; title: string; submitLabel: string; initial?: string; onSubmit(name: string): void;
}): ReactElement;
```

- [ ] **Step 1:** 바꾸기 전 `pnpm -F @dodok/web exec vitest run sidebar layout` 의 실행 수를 적는다.
- [ ] **Step 2: 실패 시험** — `layoutSync.test.ts`: 두 sync(A·B)를 같은 `QueryClient` 에 두고 A 저장이 나가 있는 동안 B 를 저장 → A 의 실패는 A 만 되돌리고 B 의 배치·미룬 값은 그대로. A 를 `hold` 한 동안 B 의 `receive` 는 곧바로 그린다. 앞 저장의 늦은 응답이 뒤 저장의 화면을 덮지 않는다.
- [ ] **Step 3:** `pnpm -F @dodok/web exec vitest run layoutSync` → FAIL
- [ ] **Step 4:** 구현. 저장 상태는 sync 마다 따로 둔다(지금 `queries.ts` 의 `states` 는 QueryClient 하나에 하나다). `sidebar/` 의 내보내는 이름과 글(「섹션을 저장하지 못했습니다」 등)은 그대로 둔다.
- [ ] **Step 5:** `pnpm -F @dodok/web test` → PASS. 사이드바 시험의 실행 수가 Step 1 과 같고 `git diff --stat` 에 사이드바 시험 파일이 없다. `pnpm typecheck`.
- [ ] **Step 6:** 커밋 `refactor(web): share grouping code between sidebar and lists`

### Task 3: 세션 배치 — 함수·받기·실시간

**Files:**
- Create: `apps/web/src/features/conversations/sessionLayout.ts`, `apps/web/src/features/conversations/sessionLayoutQueries.ts`
- Modify: `apps/web/src/features/conversations/cache.ts`(`applyConversation`, `noteConversationActivity`), `apps/web/src/features/conversations/ConversationList.tsx`(지우기의 `apply` 가 이 캐시에서도 뺀다), `apps/web/src/realtime/handlers.ts`, `apps/web/src/api/queries.ts`(`qk.sessionLayout(channelId)`, `qk.sessionLayoutAll`)
- Test: `apps/web/src/features/conversations/sessionLayout.test.ts`(새), `apps/web/src/features/conversations/sessionLayoutQueries.test.tsx`(새), `apps/web/src/realtime/handlers.test.ts`

**Interfaces — Consumes:** Task 1 의 계약, Task 2 의 `groups.ts`·`createLayoutSync`. **Produces:**

```ts
// sessionLayout.ts (순수)
export const PINNED = "pinned"; // 끌어다 놓기의 container·zone 이름
export function pinSession(l: SessionLayout, id: string, index?: number): SessionLayout; // 그룹은 그대로
export function unpinSession(l: SessionLayout, id: string): SessionLayout;
export function moveToGroup(l: SessionLayout, id: string, groupId: string, index?: number): SessionLayout; // 고정을 푼다
export function removeFromGroup(l: SessionLayout, id: string): SessionLayout; // 고정은 그대로
export function toRest(l: SessionLayout, id: string): SessionLayout; // 고정도 그룹도 뺀다
export function groupOf(l: SessionLayout, id: string): string | undefined;
export function canPlace(l: SessionLayout, id: string): boolean; // 이미 들었거나 500개 미만
export function dropSession(active: DndData, over: DndData, after: boolean): (l: SessionLayout) => SessionLayout;
export function arrangeSessions(input: {
  layout: SessionLayout;
  known: readonly Conversation[];  // 배치와 함께 받은 것
  listed: readonly Conversation[]; // 열림 목록의 받은 쪽(useConversationList 의 conversations)
}): {
  pinned: Conversation[];
  groups: { group: SessionGroup; conversations: Conversation[] }[];
  rest: Conversation[];
};

// sessionLayoutQueries.ts
export function useSessionLayout(channelId: string): UseQueryResult<SessionLayoutView>;
/** conversation 을 주면 저장 전에 known 에 더한다 — 옮긴 줄이 곧바로 그려지게 */
export function useUpdateSessionLayout(channelId: string): (
  change: (l: SessionLayout) => SessionLayout, conversation?: Conversation) => void;
export function holdSessionLayout(qc: QueryClient, channelId: string): () => void;
export function receiveSessionLayout(qc: QueryClient, channelId: string, layout: SessionLayout): void;
```

- [ ] **Step 1: 실패 시험** — `sessionLayout.test.ts`
  - 그룹에 든 세션을 고정 → 그룹 `items` 에 남고, 화면 묶음에서는 `pinned` 에만. 고정을 풀면 그 그룹의 원래 자리.
  - 고정된 세션을 `moveToGroup` → `pinned` 에서 빠진다. 기본 자리는 맨 아래.
  - `arrangeSessions`: 닫힌 세션은 어디에도 없고 배치에는 남는다. 그룹 안 순서는 배치 순서(활동 시각과 무관), `rest` 는 `byActivity`. `known` 에만 있고 배치에서 빠진 세션은 `rest` 에 있다. 같은 세션이 `known`·`listed` 에 다 있으면 한 번, `listed` 의 값. 배치에 있으나 양쪽 다 모르는 id 는 건너뛴다.
  - `dropSession`: 고정 줄 위·아래, 그룹 줄, 그룹 머리(맨 아래), 빈 고정 자리, 나머지 줄·머리(→ `toRest`), 그룹 순서. 자기 자리에 놓으면 같은 객체. 501번째는 같은 객체.
- [ ] **Step 2: 실패 시험** — `sessionLayoutQueries.test.tsx`
  - `conversation.updated`(제목·닫힘·다시 열기)와 새 글이 `known` 의 그 줄에 반영된다. 시스템 글은 시각을 올리지 않는다.
  - `known` 에 있는 세션의 새 글로는 세션 목록을 다시 받지 않는다.
  - `me.sessionLayout` 이 모르는 세션 id 를 실어 오면 그 채널의 배치를 한 번 다시 받고, 아는 것뿐이면 받지 않는다. 배치를 받은 적 없는 채널의 이벤트는 무시한다.
  - 저장 실패 → 되돌리고 토스트 「세션 그룹을 저장하지 못했습니다」. 다시 붙으면 떠 있는 배치를 다시 받는다.
  - 채널 A 의 저장이 나가 있는 동안 채널 B 로 바꿔 저장해도 서로 건드리지 않는다.
- [ ] **Step 3:** `pnpm -F @dodok/web exec vitest run sessionLayout` → FAIL
- [ ] **Step 4:** 구현. 캐시 값은 `SessionLayoutView`, sync 는 채널마다 하나(`Map`). 조회는 `staleTime: Infinity`, `meta: { silent: true }`. PUT 은 배치만 보내고 `known` 은 줄이지 않는다.
- [ ] **Step 5:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 6:** 커밋 `feat(web): session layout state and realtime`

### Task 4: 목록 화면과 메뉴

**Files:**
- Create: `apps/web/src/features/conversations/SessionGroups.tsx`(고정·그룹·나머지 그리기), `apps/web/src/features/conversations/SessionRowMenu.tsx`, `apps/web/src/features/conversations/useFillRest.ts`
- Modify: `apps/web/src/features/conversations/ConversationList.tsx`, `apps/web/src/features/reads/useUnread.ts`(`useAnyConversationUnread`)
- Test: `apps/web/src/features/conversations/sessionGroups.test.tsx`(새), `apps/web/src/features/conversations/conversations.test.tsx`·`subsessions.test.tsx`(새 요청 때문에 어긋나는 호출 수만)

**Interfaces — Consumes:** Task 3 의 함수와 훅, Task 2 의 `GroupHeader`·`GroupNameDialog`. **Produces:**

```ts
export function useAnyConversationUnread(conversationIds: readonly string[]): boolean;
/** 「나머지」가 10줄보다 적고 다음 쪽이 있으면 받는다. 잇달아 5쪽까지, 실패하면 멈춘다 */
export function useFillRest(input: {
  channelId: string; enabled: boolean; restCount: number;
  hasNextPage: boolean; isFetchingNextPage: boolean; isError: boolean; fetchNextPage: () => void;
}): void;
export function SessionRowMenu(props: { channelId: string; conversation: Conversation }): ReactElement | null;
```

- [ ] **Step 1: 실패 시험** — `sessionGroups.test.tsx`(가짜 서버는 쪽·커서와 `session-layout` GET·PUT 을 흉내 낸다)
  - 고정도 그룹도 없음 → 「고정」·「나머지」 머리가 없고 줄이 지금과 같다. 「＋ 그룹」은 있다.
  - 둘째 쪽에만 있는 세션이 고정됨 → 화면을 처음 그릴 때 「고정」에 보인다.
  - 줄 「⋯」(접근 이름 「<제목> 메뉴」) → 「상단에 고정」 → PUT 한 번, 줄이 「고정」으로. 「고정 풀기」 → 들어 있던 그룹으로. 그룹이 없고 첫 쪽에 없던 세션이면 「나머지」에 보인다.
  - 「그룹으로 옮기기」 아래 그룹들(지금 그룹은 빼고)·「새 그룹…」 → 만들면서 넣기는 PUT 한 번. 그룹에 들었을 때만 「그룹에서 빼기」.
  - 「＋ 그룹」 → 대화상자 「새 그룹」·「만들기」. 50개면 잠긴다. 500개가 찼으면 안 든 세션의 고정·옮기기 항목이 잠긴다.
  - 그룹 머리: 접기 저장, 이름 바꾸기, 위로·아래로, 지우기 → 안의 줄이 「나머지」에.
  - 접힌 그룹: 안 읽은 세션이 있으면 점. 지금 세션의 줄은 보이고, 지금 세션이 서브세션이면 그 부모 줄이 보인다. 보이는 줄만 안 읽었으면 점이 없다.
  - 닫기 → 그룹에서 사라짐, 다시 열기 → 같은 자리. 「닫힘」과 제목 검색 중에는 머리가 없다. 검색 결과 줄에는 「⋯」가 있고 「닫힘」 줄에는 없다.
  - 에이전트 DM: 「나머지」 안에 「오늘」 같은 날짜 머리가 남는다.
  - `useFillRest`: 첫 쪽 20개가 모두 그룹에 듦 → 둘째 쪽을 저절로 받는다. 여섯째 쪽은 저절로 받지 않는다. 둘째 쪽이 500 → 요청이 한 번에서 멈추고 「더 보기」가 보인다.
  - 배치 GET 실패 → 지금 목록 그대로이고 「＋ 그룹」·「⋯」가 없으며 PUT 이 나가지 않는다.
- [ ] **Step 2:** `pnpm -F @dodok/web exec vitest run sessionGroups` → FAIL
- [ ] **Step 3:** 구현
  - 순서는 고정 → 그룹 → 나머지. 절마다 `role="group"` 과 이름. 「나머지」 머리는 고정·그룹이 하나라도 있을 때만.
  - 「⋯」는 링크 밖 형제다. `pointer: fine` 에서는 줄에 마우스나 초점이 있을 때 날짜 자리를 덮고(`relative` 줄 안 `absolute`), `pointer: coarse` 에서는 날짜 옆에 늘 44px 로 보인다. 멘션 배지와 안 읽은 점은 가리지 않는다.
  - 서브세션 줄·접기 단추·지우기 단추는 지금 코드를 그대로 쓴다.
- [ ] **Step 4:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 5: 브라우저** — `dev:fake`(`--keep` 없이), 1440·390px, 라이트·다크. 긴 제목에서 「⋯」와 배지가 겹치지 않고 `document.documentElement.scrollWidth` 가 390. 새로 고침 뒤 유지, 두 탭이 함께 바뀜.
- [ ] **Step 6:** 커밋 `feat(web): pin and group sessions from the list`

### Task 5: 끌어다 놓기

**Files:**
- Modify: `apps/web/src/features/conversations/SessionGroups.tsx`, `apps/web/src/features/conversations/ConversationList.tsx`
- Test: `apps/web/src/features/conversations/sessionGroups.test.tsx`(「끌어다 놓기(키보드 센서)」 묶음)

**Interfaces — Consumes:** Task 2 의 `GroupDndProvider`·`useItemDnd`·`useSectionDnd`·`useBaseZone`, Task 3 의 `dropSession`·`holdSessionLayout`.

- [ ] **Step 1: 실패 시험** — `sidebar.test.tsx` 의 키보드 끌기와 같은 방법(`data-dnd-node` 자리 흉내)
  - 나머지 → 그룹 줄 앞, 그룹 안 순서, 그룹 → 다른 그룹 머리(맨 아래), 그룹 → 나머지, 그룹 → 고정(배치의 그룹에는 남는다), 고정 → 그룹(고정이 풀린다), 그룹 순서.
  - 고정이 비었을 때: 평소에는 「고정」이 없고, 줄을 드는 동안 놓을 자리가 생기며, 놓으면 고정된다. 그룹을 드는 동안에는 생기지 않는다.
  - Esc 는 PUT 없음. 끌기 중 온 `me.sessionLayout` 은 놓은 뒤 그려지고 놓은 자리는 새 배치 위에서 정한다.
  - 500개가 찬 채 새 세션을 놓음 → PUT 없음, 토스트 「세션은 500개까지 묶을 수 있습니다」.
  - 「닫힘」과 검색 중에는 줄에 「끌 수 있는 항목」 안내가 없다.
- [ ] **Step 2:** `pnpm -F @dodok/web exec vitest run sessionGroups` → FAIL
- [ ] **Step 3:** 구현. 빈 「고정」이 끌기 중에 생기므로 `remeasure` 를 켠다. 서브세션 줄은 끄는 줄에 넣지 않는다.
- [ ] **Step 4:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 5: 브라우저** — 1440px 마우스: 빈 「고정」에 놓기, 목록이 스크롤된 채 놓기, 놓은 뒤 그 세션으로 가 버리지 않음. 390px 터치 흉내(시트 안): 짧게 밀면 스크롤, 길게 눌러야 끌기, 끄는 동안 시트가 닫히지 않음.
- [ ] **Step 6:** 커밋 `feat(web): drag sessions between groups`

### Task 6: 문서와 전체 확인

**Files:**
- Modify: `docs/guides/web-behavior.md`(「세션」 절), `docs/manual/en/how-to/organize-sessions.md` 와 같은 커밋의 `docs/manual/ko/how-to/organize-sessions.md`, `docs/guides/plan.md`(8장), `docs/guides/project-structure.md`(새 모듈과 `features/grouping/`)

- [ ] **Step 1:** 설명서에 고정·그룹·끌어다 놓기·나에게만 보임·닫으면 빠지고 다시 열면 돌아옴·검색과 「닫힘」에서는 묶지 않음을 지금 참인 것만 적는다. `plan.md` 8장에 완료 항목과 남은 것(실기기 길게 눌러 끌기).
- [ ] **Step 2:** 하나씩 차례로 `pnpm lint`, `pnpm fmt:check`, `pnpm typecheck`, `pnpm exec turbo run test --continue --concurrency=1`(패키지마다 실행 수), `pnpm -F @dodok/web build`, `pnpm -F @dodok/server build && pnpm -F @dodok/server bundle:smoke`.
- [ ] **Step 3:** 커밋 `docs: session pins and groups`
