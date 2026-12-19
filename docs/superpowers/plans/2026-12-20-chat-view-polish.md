# 대화 화면 다듬기 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 워커(`scripts/orca-worker.sh`)가 구현·리뷰한다(AGENTS.md 「작업 방식」).

**Goal:** 승인 카드를 요청한 실행 안에 두고, 도구 수정 diff·폰 작성기·본문·글 복사·참여자 목록의 프로필과 DM 을 다듬는다.

**Architecture:** 제품 코드는 `apps/web` 만 바꾼다. 승인 자리는 순수 함수 `placeApprovals` 하나가 정하고 목록·묶음·버블이 그 결과를 읽는다. 도구 인자는 `parseToolView` 가 Zod 로 풀고, 풀지 못하면 지금 원문 표시로 남는다. Mermaid 는 Streamdown `plugins.renderers` 에 우리 컴포넌트를 물려 지연 로딩하고 SVG 를 `<img>` 로 보인다.

**Tech Stack:** React 19, TanStack Virtual·Query·Router, Zustand, Streamdown 2.6, Zod 4, Tailwind 4, Vitest·Testing Library. 새 의존성은 `mermaid` 하나(Task 8).

**Spec:** `docs/superpowers/specs/2026-12-20-chat-view-polish-design.md`

## Global Constraints

- 서버·wire·러너·플러그인 계약을 바꾸지 않는다. `apps/server` 에서 고치는 것은 `scripts/dev-fake.ts` 와 그 시험뿐이다.
- 승인 단추가 접힘이나 높이 상한 때문에 안 보이면 실패다. 카드 하나는 한 화면에 한 번만 그린다.
- diff 는 해석하지 못하면 원문을 보인다. 짐작한 내용을 보이지 않는다.
- CSP(`apps/server/src/http/web-static.ts`)를 바꾸지 않는다. Mermaid 는 첫 번들과 서비스 워커 사전 저장에 들지 않는다.
- 승인은 자기 대화·스레드 화면에만 카드가 선다(지금과 같다).
- 좁은 화면 판정은 `useIsNarrow`(767px 이하). 새로 두거나 바꾸는 폰 단추는 44px 이상, 390px 에서 가로 스크롤 없음.
- 결정 판정은 `canDecideApproval`, 에이전트 DM 판정은 `canOpenDm` 을 그대로 쓴다. 새 규칙을 만들지 않는다.
- 화면 글은 한국어, 이 계획의 「」 안 글자 그대로.
- 커밋 전에 `pnpm lint:fix`·`pnpm fmt` 를 돌리고 경로를 명시해 stage 한다. `pnpm test` 는 typecheck·build 와 동시에 돌리지 않는다.
- 시험 몇 개만 돌릴 때는 `pnpm -F <패키지> exec vitest run <이름>` 을 쓴다. `test -- <이름>` 은 필터가 먹지 않고 전체를 돌린다.

## Review Focus

- 접힌 묶음 줄에서 키보드로 「이번만 허용」을 누름 → 초점이 `body` 로 떨어지지 않고 결과 글에 남는다 (Task 3).
- 좁은 화면에서 작성기가 펼쳐진 채 보내기·첨부를 터치함 → 초점이 빠지며 작성기가 접혀 단추가 손가락 밑에서 달아나지 않는다 (Task 6).
- 외부 그림 주소를 숨긴 Mermaid 원문 → 어느 브라우저에서도 요청이 나가지 않는다 (Task 8).
- 실패하거나 거절된 `Edit` → 「수정 실패」이고 `+N −N` 이 없어 바뀐 것처럼 읽히지 않는다 (Task 5).
- 사람 DM 을 여는 중 다시 누르거나 열기가 실패함 → 요청은 한 번, 목록은 열린 채 사유가 뜬다 (Task 10).

## 나누기와 순서

| 묶음 | 태스크 | 함께 만지는 파일 | 기다리는 것 |
| --- | --- | --- | --- |
| 가 | 1 | `dev-fake.ts` | 없음. 먼저 병합한다 |
| 나 | 2 → 3 → 4 | `MessageList.tsx`·`ReplyBundle.tsx` | 1 |
| 다 | 5 | `features/activity/` | 1 |
| 라 | 6 | `features/composer/` | 1 |
| 마 | 7 → 8 | `MessageBody.tsx`·`styles.css` | 1 |
| 바 | 9 → 10 | `MessageItem.tsx`, `ParticipantsButton.tsx` | 1 |
| 사 | 11 | 문서·전체 확인 | 전부 |

나~바는 워크트리를 따로 두고 병렬로 돌릴 수 있다. 워크트리마다 개발 서버 포트를 따로 쓴다.

---

### Task 1: `dev:fake` 대본 — 수정 도구와 다이어그램

**Files:**
- Modify: `apps/server/scripts/dev-fake.ts`(`DEV_FAKE_KEYWORDS`, `fakeAgentScript`, `fakeRunnerScript` 와 그 주석의 키워드 목록)
- Test: `apps/server/test/dev-fake.test.ts`

**Interfaces — Produces:** 키워드 「고침」(러너 coder 만)과 「도표」(모든 가짜 에이전트). 뒤 태스크의 브라우저 확인이 쓴다.

- [ ] **Step 1: 실패 시험** — `dev-fake.test.ts`
  - `@coder 고침` 이면 `Read` 뒤에 순서대로:
    - `Edit` `{ file_path: "/home/dev-fake/src/dodok/auth/session.ts", old_string, new_string }`(4줄 중 2줄이 바뀐다), 성공
    - `Edit` 같은 파일, `replace_all: true`, 성공
    - `Write` `{ file_path: ".../auth/session.test.ts", content }`(12줄), 성공
  - `@dev 도표` 의 답에 ```` ```mermaid ```` flowchart 하나, 언어 없는 코드 블록 하나, 한 줄이 120자를 넘는 `ts` 코드 블록 하나, 열 6개 표 하나가 있다.
  - `DEV_FAKE_KEYWORDS` 가 「고침」·「도표」를 담고, 이미 있는 「대본이 내는 글은 키워드를 담지 않는다」 전수 검사가 통과한다.
- [ ] **Step 2:** `pnpm -F @dodok/server exec vitest run dev-fake` → FAIL
- [ ] **Step 3:** 구현. 답 본문의 글에는 키워드를 넣지 않는다.
- [ ] **Step 4:** 같은 명령 → PASS(실행 수 기록)
- [ ] **Step 5:** 커밋 `test(server): dev-fake scripts for edits and diagrams`

### Task 2: 승인 자리 — 버블과 글

**Files:**
- Create: `apps/web/src/features/approvals/placeApprovals.ts`
- Create: `apps/web/src/features/runs/BubbleOrigin.tsx`
- Modify: `apps/web/src/features/messages/groupRows.ts`(`Row`, `groupRows`)
- Modify: `apps/web/src/features/messages/MessageList.tsx`(`RowView`, `sameRow`, `bubbles` 부르는 자리)
- Modify: `apps/web/src/features/runs/StreamingBubble.tsx`
- Modify: `apps/web/src/features/messages/ChannelPage.tsx`, `apps/web/src/features/threads/ThreadPanel.tsx`(`bubbles` 콜백)
- Test: `apps/web/src/features/approvals/placeApprovals.test.ts`(새), `apps/web/src/features/messages/groupRows.test.ts`, `apps/web/src/features/messages/MessageList.test.tsx`, `apps/web/src/features/runs/StreamingBubble.test.tsx`

**Interfaces — Produces:**

```ts
export type ApprovalPlaces = {
  /** 묶음 줄의 런 id → 승인. 따라온 런의 승인은 그 줄의 런 id 아래 */
  byLane: ReadonlyMap<string, readonly Approval[]>;
  /** 보이는 버블의 런 id → 승인 */
  byBubble: ReadonlyMap<string, readonly Approval[]>;
  /** 메시지 id → 확정된 승인 */
  byMessage: ReadonlyMap<string, readonly Approval[]>;
  /** 목록 행으로 남는 승인 */
  list: readonly Approval[];
};
export function placeApprovals(input: {
  approvals: readonly Approval[];
  messages: readonly Message[];
  bubbleRunIds: readonly string[];
  bundles?: ReadonlyMap<string, Bundle>;
}): ApprovalPlaces;

export type BubbleSlots = { origin?: ReactNode; approvals?: ReactNode };
// MessageList·ReplyBundle 의 prop
bubbles?: (runId: string, slots?: BubbleSlots) => ReactNode;
// StreamingBubble({ runId, slots }: { runId: string; slots?: BubbleSlots })
```

- `Row` 의 `message` 와 `bubble` 에 `approvalIds: readonly string[]` 를 더한다. `sameRow` 가 이 배열을 내용으로 비교한다.
- `GroupOpts` 에 `places?: ApprovalPlaces`. 있으면 `groupRows` 는 `approvals` 인자 대신 `places.list` 로 승인 행을 만든다.
- **이 태스크에서 `byLane` 의 승인은 `list` 에도 남긴다**(묶음 줄이 아직 그리지 못한다). Task 3 이 뺀다.

- [ ] **Step 1: 실패 시험** — `placeApprovals.test.ts`
  - 런 A·B 가 버블이고 둘 다 대기 → `byBubble` 에 각각 하나, `list` 는 빈다.
  - 런 A 의 버블과 런 A 의 도중 글이 함께 있음 → `byBubble` 이 이긴다.
  - 확정 + 버블 없음 + 런 A 의 글 둘 → `seq` 가 작은 글의 `byMessage`.
  - 대기 + 버블 없음 + 글 있음 → `list`.
  - `runId` 없음, 또는 런의 글을 받지 않음 → `list`.
  - 묶음 줄의 런과 그 줄의 `followRunIds` 런 → 둘 다 그 줄의 `byLane`.
  - 하위 묶음 줄의 런 → 바깥 줄이 아니라 하위 줄의 `byLane`.
  - 한 자리의 순서는 `createdAt`, 같으면 id.
- [ ] **Step 2: 실패 시험** — 화면
  - `MessageList.test.tsx`: 버블 A·B 가 있고 둘 다 대기 → 카드 A 는 `[data-run-id=A]` 안, B 는 `[data-run-id=B]` 안에 있고 카드는 모두 둘이다. A 가 허용되면 「허용됨」이 A 의 버블 안에 남는다. A 의 글이 오고 버블이 내려가면 카드는 그 글의 행 안에 있다.
  - `StreamingBubble.test.tsx`: 부른 글 줄. 버블 하나 + 부른 글이 마지막 글이면 없다. 버블이 둘이거나 뒤에 다른 글이 있으면 「↳ @owner: 로그인 버그 고쳐줘」. 지운 글이면 「↳ @owner: 삭제된 메시지입니다」. 부른 글이 목록에 없거나 `triggerMessageId` 가 없으면 없다.
- [ ] **Step 3:** `pnpm -F @dodok/web exec vitest run placeApprovals groupRows MessageList StreamingBubble` → 새 시험 FAIL
- [ ] **Step 4:** 구현
  - 버블 안 순서: 머리 → 부른 글 → 활동 → 글 → 카드. 카드는 `MessageErrorBoundary` **밖**, `data-run-id` 요소 안에 둔다. 본문이 예외로 죽어도 승인할 수 있어야 한다.
  - `BubbleOrigin({ message, onJump }: { message: Message; onJump(id: string): void })` 는 단추다. 발췌는 `previewOf`, 접근 이름은 「부른 글로 가기」. 이동은 목록이 이미 가진 결과로 가기(`useJump`·`rowHolds`)를 쓴다.
  - 글 행의 확정 카드는 `MessageItem` 아래에 둔다.
- [ ] **Step 5:** 「미해결은 맨 아래」를 단언하던 기존 시험은 런 id 가 없거나 버블이 없는 경우로 좁혀 남긴다.
- [ ] **Step 6:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 7:** 커밋 `feat(web): place approval cards inside the run that asked`

### Task 3: 승인 자리 — 묶음 줄

**Files:**
- Modify: `apps/web/src/features/messages/ReplyBundle.tsx`(`Lane`, `LaneBody`, `ReplyBundleProps`)
- Modify: `apps/web/src/features/messages/MessageList.tsx`(`BundleView`)
- Modify: `apps/web/src/features/approvals/placeApprovals.ts`(`byLane` 을 `list` 에서 뺀다)
- Test: `apps/web/src/features/messages/ReplyBundle.test.tsx`, `apps/web/src/features/approvals/placeApprovals.test.ts`, `apps/web/src/features/messages/MessageList.test.tsx`

**Interfaces — Consumes:** Task 2 의 `ApprovalPlaces`. **Produces:** `ReplyBundleProps.approvalsByLane?: ReadonlyMap<string, readonly Approval[]>`, `ReplyBundleProps.channelId: string`. `onApproval` 은 없앤다.

- [ ] **Step 1: 실패 시험** — `ReplyBundle.test.tsx`
  - 접힌 줄의 런이 대기 → 줄 머리 아래에 카드와 「이번만 허용」이 보인다. 카드는 `LaneBody` 의 자손이 아니다.
  - 바깥 줄이 접힘 + 하위 줄의 런이 대기 → 바깥 줄 아래에 카드 하나. 바깥 줄을 펼치면 하위 줄 아래로 옮겨 가고 여전히 하나다.
  - 바깥 줄이 펼침 + 하위 줄에 대기 → 바깥 `LaneBody` 에 `max-h-96` 이 없다. 대기가 없으면 있다.
  - 확정된 승인: 접힌 줄에는 없고 펼치면 있다.
  - 접힌 줄에서 허용을 누르고 확정이 옴 → 카드가 남고 `document.activeElement` 가 `[data-slot="approval-outcome"]` 이다. 줄을 펼쳤다 접으면 사라진다.
  - 줄 머리의 「승인 대기」는 단추가 아니고, 줄 단추의 접근 이름에 「승인 대기」가 들어간다.
  - 메인에 그려진 스레드 묶음(`bundle.threadRootId`)의 런이 대기 → 「승인 대기」 글은 있고 카드는 없다.
- [ ] **Step 2:** `pnpm -F @dodok/web exec vitest run ReplyBundle placeApprovals` → FAIL
- [ ] **Step 3:** 구현
  - 줄이 그릴 카드 = 자기 `byLane` + (접혔으면) `lanesUnder` 줄들의 `byLane`. 대기이거나, 줄이 펼쳐졌고 자기 것이거나, 이 줄이 접힌 채 대기로 그린 적이 있는 것만.
  - 마지막 조건은 `Lane` 의 ref 에 id 를 모으고 펼침이 바뀌면 비운다.
  - `LaneBody` 에 `uncapped: boolean`.
- [ ] **Step 4:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 5:** 커밋 `feat(web): show approval cards on reply-bundle lanes`

### Task 4: 작성기 위 승인 알림 줄

**Files:**
- Create: `apps/web/src/features/approvals/ApprovalBar.tsx`, `apps/web/src/features/approvals/approvalInView.ts`
- Modify: `apps/web/src/features/messages/MessageList.tsx`(화면 밖 재기, 카드로 가기, 스크롤 영역 아래에 줄)
- Modify: `apps/web/src/features/approvals/ApprovalCard.tsx`(바깥 `role="group"` 에 `tabIndex={-1}`)
- Test: `apps/web/src/features/approvals/ApprovalBar.test.tsx`(새), `apps/web/src/features/approvals/approvalInView.test.ts`(새), `apps/web/src/features/messages/MessageList.test.tsx`

**Interfaces — Produces:**

```ts
/** 결정 단추가 카드 아래쪽에 있으므로 아래 끝이 보이는지로 판정한다 */
export function approvalInView(
  card: { top: number; bottom: number },
  view: { top: number; bottom: number },
): boolean; // card.bottom > view.top + 1 && card.bottom <= view.bottom + 1
export function ApprovalBar(props: {
  approvals: readonly Approval[]; // 화면 밖이고 내가 결정할 수 있는 대기 승인
  onGo: (approvalId: string) => void;
}): ReactElement | null;
```

- [ ] **Step 1: 실패 시험**
  - `approvalInView`: 안에 다 있음 참, 아래로 잘림 거짓, 위로 지나감 거짓, 화면보다 긴 카드의 아래 끝이 보임 참.
  - `ApprovalBar`: 하나면 「@dev 승인 대기」·「4분 12초 남음」·단추 「보기」. 둘이면 `expiresAt` 이 이른 것과 「외 1」. 빈 배열이면 아무것도 없다. 남은 시간은 `role="status"` 밖이다. 시계로 만료된 승인은 빼고 센다.
  - `MessageList`: 카드가 그려지지 않은 행에 있음 → 줄이 뜬다. 「보기」 → 그 카드로 스크롤하고 카드에 초점. member 가 보는 일반 채널의 도구 승인 → 줄이 없다. 묶음 줄 안의 카드로도 간다. 스레드 화면은 그 스레드의 승인만 센다.
- [ ] **Step 2:** `pnpm -F @dodok/web exec vitest run ApprovalBar approvalInView MessageList` → FAIL
- [ ] **Step 3:** 구현
  - 목록이 `[data-approval-id]` 의 자리를 스크롤, 크기 변화, 행이 바뀔 때 잰다. 문서에 없으면 화면 밖이다. 한 프레임에 한 번만 잰다.
  - 카드로 가기는 행 찾기(승인 행·버블·묶음·글) → `arrive(index)` → 그려진 뒤 카드 `scrollIntoView({ block: "nearest" })` → `focus({ preventScroll: true })`.
  - 줄은 스크롤 영역 아래, 흐름 안에 둔다. 「최신 메시지로」 단추와 겹치지 않는다.
- [ ] **Step 4:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 5: 브라우저** — `dev:fake`, 1440·390px. `@dev 승인` 과 `@coder 승인` 을 따로 보내 카드가 각자의 버블에 있는지, `@dev @coder 승인` 으로 접힌 줄에 카드가 보이는지, 위로 스크롤해 줄이 뜨고 「보기」가 카드로 가는지 본다. 줄이 떴다 사라졌다 되풀이하지 않아야 한다.
- [ ] **Step 6:** 커밋 `feat(web): bar above the composer for off-screen approvals`

### Task 5: 도구 줄 요약과 diff

**Files:**
- Create: `apps/web/src/features/activity/toolView.ts`, `apps/web/src/features/activity/lineDiff.ts`, `apps/web/src/features/activity/ToolDiff.tsx`
- Modify: `apps/web/src/features/activity/ToolCallRow.tsx`
- Test: `apps/web/src/features/activity/toolView.test.ts`(새), `apps/web/src/features/activity/lineDiff.test.ts`(새), `apps/web/src/features/activity/InlineActivity.test.tsx`, `apps/web/src/features/activity/activity.test.tsx`, `apps/web/src/features/messages/MessageList.test.tsx`(접근 이름이 바뀐 자리만)

**Interfaces — Produces:**

```ts
export type ToolView =
  | { kind: "edit"; path: string; edits: { before: string; after: string; all: boolean }[] }
  | { kind: "write"; path: string; content: string }
  | { kind: "read"; path: string }
  | { kind: "command"; command: string }
  | { kind: "search"; pattern: string };
export function parseToolView(name: string, args: string | undefined): ToolView | undefined;
export function shortPath(path: string): string; // 마지막 두 조각, `\` 도 구분자
export function toolLabel(view: ToolView, row: Pick<ToolRow, "state" | "ok">): string;

export type DiffLine = { type: "same" | "del" | "add"; text: string };
export const DIFF_MAX_LINES = 500;
export function lineDiff(before: string, after: string): DiffLine[];
export function diffCounts(lines: readonly DiffLine[]): { added: number; removed: number };
```

- [ ] **Step 1: 실패 시험** — `toolView.test.ts`
  - 도구 이름과 칸: `Edit`(`file_path`·`old_string`·`new_string`·`replace_all?`), `MultiEdit`(`file_path`·`edits[]`), `Write`(`file_path`·`content`), `Read`(`file_path`), `Bash`(`command`), `Grep`·`Glob`(`pattern`).
  - `undefined` 인 경우: 깨진 JSON, 칸 없음, 칸이 글이 아님, `isTruncated(args)`, 모르는 도구, 이름만 같고 칸이 다른 도구(`Read` 의 `{ path }`).
  - `toolLabel`:

| 입력 | 글 |
| --- | --- |
| `Edit` 끝남 | `auth/session.ts 수정 +2 −2` |
| `Edit` 도는 중 / `ok: false` | `auth/session.ts 수정 중` / `auth/session.ts 수정 실패` |
| `replace_all` 끝남 | `auth/session.ts 수정 · 모두 바꿈` |
| `Write` 끝남(48줄) / 도는 중 / 실패 | `auth/session.ts 쓰기 · 48줄` / `… 쓰기 중` / `… 쓰기 실패` |
| `Read` 끝남 / 도는 중 / 실패 | `auth/session.ts 읽기` / `… 읽기 중` / `… 읽기 실패` |
| `Bash` | 명령을 공백 접어 한 줄로 |
| `Grep`·`Glob` | `"패턴" 찾기` |

  빼기 글자는 `−`(U+2212). `Write` 의 줄 수는 끝 줄바꿈을 빼고 센다. `MultiEdit` 의 줄 수는 더한 값이다.
- [ ] **Step 2: 실패 시험** — `lineDiff.test.ts`: 가운데 한 줄 바뀜(앞뒤 `same`), 빈 `before`(전부 `add`), 빈 `after`(전부 `del`), 같은 글(전부 `same`), 양쪽 다 줄바꿈으로 끝나면 빈 마지막 줄이 없음, 한쪽이 501줄이면 `same` 없이 `del` 전부 뒤에 `add` 전부.
- [ ] **Step 3: 실패 시험** — `InlineActivity.test.tsx`: `Edit` 줄의 단추 이름이 「auth/session.ts 수정 +2 −2 자세히」. 펼치면 지운 줄에 `−`, 더한 줄에 `+`, 전체 경로, 단추 「원문 보기」. 원문을 열면 인자 JSON. `replace_all` 이면 「같은 곳 모두 바꿈」. `Write` 는 내용과 「이전 내용은 알 수 없음」. 깨진 인자는 지금처럼 `<pre>` 원문.
- [ ] **Step 4:** `pnpm -F @dodok/web exec vitest run toolView lineDiff InlineActivity` → FAIL
- [ ] **Step 5:** 구현
  - 인자는 Zod `safeParse`. 줄 비교는 LCS(상한이 있으므로 O(n·m) 으로 충분하다), 새 의존성 없음.
  - 아는 도구는 도구 이름과 인자 요약 대신 `toolLabel` 을 보인다. 명령만 고정폭이다. `title` 에 전체 경로나 명령을 둔다.
  - diff 는 고정폭 `white-space: pre`, 자기 안에서 가로 스크롤, 높이 상한은 지금 `<pre>` 와 같은 `max-h-60`. 화면 읽기에는 줄마다 「지움」·「더함」을 숨은 글로 둔다.
- [ ] **Step 6:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 7: 브라우저** — `@coder 고침`, 1440·390px, 라이트·다크. 활동 탭도 본다.
- [ ] **Step 8:** 커밋 `feat(web): readable tool rows with edit diffs`

### Task 6: 폰 작성기

**Files:**
- Create: `apps/web/src/features/composer/useComposerFold.ts`
- Modify: `apps/web/src/features/composer/Composer.tsx`, `apps/web/src/features/composer/AgentSettingsBar.tsx`, `apps/web/src/features/composer/AgentPills.tsx`
- Test: `apps/web/src/features/composer/Composer.test.tsx`, `apps/web/src/features/composer/AgentSettingsBar.test.tsx`

**Interfaces — Produces:**

```ts
/** 좁은 화면의 빈 작성기를 한 줄로 접을지. `busy` 는 글·첨부·링크 카드·함께 초대·「채널에도 보내기」 중 하나라도 있음 */
export function useComposerFold(input: { narrow: boolean; busy: boolean }): {
  folded: boolean;
  onEditorFocus: () => void;
  boxProps: Pick<HTMLAttributes<HTMLElement>, "onBlurCapture" | "onPointerDownCapture">;
};
// AgentSettingsBar 에 folded?: boolean, AgentPills 에 folded?: boolean
```

- [ ] **Step 1: 실패 시험** — `Composer.test.tsx`(좁은 화면은 다른 시험의 `matchMedia` 목을 따른다)
  - 좁고 비어 있음 → 작성기 상자에 `data-folded`. 「파일 첨부」·입력·설정·「보내기」만 보이고 「@」 부르기와 「채널에도 보내기」는 없다.
  - 입력에 초점 → 펼침. 초점이 상자 밖으로 나감 → 접힘. 글이 있으면 펼친 채.
  - 접힌 채 설정 단추를 누름 → 시트가 열리고 `data-folded` 는 그대로.
  - 펼친 채 첨부 단추에 `pointerdown` → 입력 `blur`(`relatedTarget` 없음) → `pointerup`·`click` 이 끝날 때까지 펼친 채이고 파일 고르기가 불린다.
  - 접힘이 바뀌어도 입력과 설정 단추는 같은 DOM 요소다.
  - 넓은 화면에는 `data-folded` 가 없다.
- [ ] **Step 2: 실패 시험** — `AgentSettingsBar.test.tsx`: 좁고 러너 1명 → 칩 셋이 없고 단추 하나 「@coder 설정」(보이는 글 「@coder」·퍼센트), 누르면 시트에 모델·노력·권한. `openAgentSettings` 로도 시트가 열린다. 넓은 화면 1명은 지금처럼 칩 셋.
- [ ] **Step 3:** `pnpm -F @dodok/web exec vitest run Composer AgentSettingsBar` → FAIL
- [ ] **Step 4:** 구현
  - 접힘과 펼침은 같은 DOM 에 클래스만 바꾼다(`flex-wrap`·`order`). 다시 마운트하면 초안과 초점을 잃는다.
  - 펼침은 **입력의 초점**에만 반응한다. 단추의 초점으로는 펼치지 않는다.
  - 접힌 줄의 안내 글은 한 줄로 자른다. 좁은 화면의 아래 여백은 `pb-2`, 단추는 44px.
- [ ] **Step 5:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 6: 브라우저** — 390px. 작성기 바깥 요소의 `getBoundingClientRect().height` 가 접힌 상태에서 72 이하, `document.documentElement.scrollWidth` 가 390. 러너 0·1·여럿, 스레드, 새 세션 창. 터치 흉내(`hasTouch`)로 펼친 채 보내기를 한 번 눌러 글이 한 번 간다.
- [ ] **Step 7:** 커밋 `feat(web): fold the empty composer on phones`

### Task 7: 본문 폭과 폰 코드 복사

**Files:**
- Modify: `apps/web/src/features/messages/MessageBody.tsx`(바깥에 `data-slot="message-body"`), `apps/web/src/styles.css`
- Test: `apps/web/src/features/messages/render.test.tsx`

- [ ] **Step 1: 재현** — `@dev 도표`, 390px + `hover: none` 에뮬레이션, 2200px. 코드 블록 셋(언어 있음·없음·긴 줄)에서 복사 단추와 코드 글자의 사각형이 겹치는 조건을 재서 적는다. Streamdown 은 단추를 `sticky top-2 -mt-10` 줄에 둔다.
- [ ] **Step 2: 실패 시험** — `render.test.tsx`: 본문에 `data-slot="message-body"`, 언어 없는 코드 블록에도 `[data-streamdown="code-block-header"]` 와 「코드 복사」가 있다. 폭과 겹침은 jsdom 이 재지 못하므로 Step 4 가 맡는다.
- [ ] **Step 3:** 구현 — `styles.css` 의 레이어 밖 규칙
  - 글(문단·목록·인용·제목)은 `max-width: 48rem`, `code-block`·`table-wrapper` 는 `64rem`.
  - 복사 단추는 모든 기기에서 코드 위 머리 줄에 고정한다(`sticky` 해제 — 가상 목록의 행이 `transform` 으로 놓여 sticky 가 어긋난다). `@media (hover: none)` 에서는 누르는 자리 44px.
- [ ] **Step 4: 브라우저에서 잰다**
  - 2200px: 글 ≤ 768px, 코드·표 ≤ 1024px. 1440px 은 세션 목록을 열면 본문 자리가 860px 라 글만 768px 로 줄고 코드·표는 앞과 같다. 스레드 패널은 앞과 같다.
  - 390px `hover: none`: 세 블록 모두 단추와 코드 글자의 겹친 넓이 0, 코드를 가로로 끝까지 밀어도 0.
- [ ] **Step 5:** `pnpm -F @dodok/web test` → PASS(실행 수 기록)
- [ ] **Step 6:** 커밋 `fix(web): cap message width and keep the copy button off the code`

### Task 8: Mermaid

> **바뀐 것(리뷰 뒤).** 원문을 거르는 `isUnsafeMermaid` 목록은 우회 8개가 빌드본에서 요청을 내어 버렸다. 스펙 4.4 대로 meta CSP 를 건 iframe 안에서 그린다. 아래 Interfaces·Step 2·Step 4·Step 6 가운데 거르는 목록에 관한 부분은 **Step 9** 가 대신한다.

**Files:**
- Create: `apps/web/src/features/messages/mermaid.ts`, `apps/web/src/features/messages/MermaidBlock.tsx`
- Modify: `apps/web/src/features/messages/MessageBody.tsx`(`PLUGINS_WITH_CODE` 에 `renderers`), `apps/web/vite.config.ts`(조각 이름·`globIgnores`), `apps/web/src/styles.css`(64rem 규칙에 추가), `apps/web/package.json`·`pnpm-lock.yaml`(`mermaid` `11.17.2` 정확 핀)
- Test: `apps/web/src/features/messages/mermaid.test.tsx`(새)

**Interfaces — Produces:**

```ts
export const MERMAID_MAX_CHARS = 20_000;
/** 그리면 안 되는 원문인가 — 외부 자원이나 설정을 실을 수 있거나 너무 길다 */
export function isUnsafeMermaid(source: string): boolean;
export type MermaidRenderer = (source: string, dark: boolean) => Promise<string>; // SVG 글
export function createMermaidRenderer(load: () => Promise<typeof import("mermaid").default>): MermaidRenderer;
export function MermaidBlock(props: CustomRendererProps & { render?: MermaidRenderer }): ReactElement;
```

- [ ] **Step 1: 관문 — 빌드본에서 그려지는지 먼저 본다.** 최소 구현으로 `pnpm -F @dodok/web build` 한 것을 **서버가 내는 화면**(CSP 가 붙는다)으로 열어 flowchart 와 sequence 를 그린다. 콘솔에 CSP 위반이 없고 둘 다 보이면 계속한다. `unsafe-eval` 이나 CSP 변경이 필요하면 **여기서 멈추고** 코드를 되돌린 뒤 위반 문구를 보고한다. 그때 조율자가 `plan.md` 「이월」에 적는다.
- [ ] **Step 2: 실패 시험** — `mermaid.test.tsx`
  - `isUnsafeMermaid` 참: `A@{ img: "https://x.test/a.png" }`, `style A fill:url(https://x.test)`, `@import`, `A["<img src=x>"]`, `%%{init: {…}}%%`, `---` 로 시작하는 머리 설정, 20,001자. 대소문자와 사이 공백을 바꿔도 참. 거짓: 보통 flowchart·sequence, 라벨에 `https://…` 글만 있는 것.
  - 렌더러: `load` 는 두 번 그려도 한 번. `initialize` 에 `startOnLoad: false`, `securityLevel: "strict"`, `htmlLabels: false`, `flowchart: { htmlLabels: false }`, `suppressErrorRendering: true`. 동시에 둘을 그려도 차례대로 돈다.
  - 블록: 성공하면 `img` 의 `src` 가 `blob:` 이고 `alt` 는 「다이어그램」, 문서에 `svg` 그림이 직접 들어가지 않는다. 언마운트하면 `URL.revokeObjectURL`. 단추 「코드」·「그림」으로 바뀌고 「코드 복사」는 원문을 복사한다.
  - 위험한 원문: `load` 가 불리지 않고 코드와 「다이어그램을 그리지 못했습니다」. 렌더 예외와 불러오기 실패도 같다.
  - `streaming` 본문에서는 코드로만 보인다.
- [ ] **Step 3:** `pnpm -F @dodok/web exec vitest run mermaid` → FAIL
- [ ] **Step 4:** 구현
  - `mermaid` 는 `import()` 로만 부른다. SVG 의 `viewBox` 로 `img` 의 폭과 높이를 정하고 넘치면 블록 안에서 줄인다.
  - 다크는 `prefers-color-scheme` 을 따르고 바뀌면 다시 그린다.
  - Mermaid 와 그 의존성만 든 조각은 이름 앞에 `mmd-` 를 붙여 `globIgnores` 로 뺀다.
- [ ] **Step 5: 빌드 확인** — 빌드 뒤 `index.html` 이 부르는 첫 조각들과 서비스 워커 사전 저장 목록에 `mmd-` 가 없다. 첫 조각의 합계 크기를 앞뒤로 적는다(늘어난 것은 5KB 미만).
- [ ] **Step 6: 브라우저** — 빌드본, 라이트·다크, 390px. Playwright 요청 기록으로 위 위험한 원문 넷을 열어도 `x.test` 로 나가는 요청이 0, CSP 위반 0.
- [ ] **Step 7:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 8:** 커밋 `feat(web): render mermaid diagrams as isolated images`
- [ ] **Step 9: 그리는 자리를 가둔다**
  - 관문: 거르는 목록 없이, 실제 CSP 가 붙은 빌드본에서 리뷰의 우회 원문 8개와 목록이 막던 원문 전부를 열어 바깥 요청 0·같은 출처 요청은 Mermaid 조각뿐. Chromium·WebKit·Firefox 모두. 한 브라우저라도 새면 Mermaid 를 이번 범위에서 뺀다.
  - 그릴 수 있는가는 길이만 본다: 8,000자, mindmap 은 빈 줄을 뺀 100줄. 머리 설정과 `%%{init}%%` 가 있는 보통 다이어그램은 그려진다.
  - 30초 안에 끝나지 않거나 틀이 깨지면 틀을 버리고, 다음 그림은 새 틀에서 그린다.

### Task 9: 글 복사

**Files:**
- Create: `apps/web/src/features/messages/copyText.tsx`
- Modify: `apps/web/src/features/messages/MessageItem.tsx`(`MessageMenu`, `touchGutter`, `ACTION_SLOT`, 동작 줄), `apps/web/src/features/messages/messageLink.tsx`(`CopyLinkButton` 을 없앤다)
- Test: `apps/web/src/features/messages/copyText.test.tsx`(새), `apps/web/src/features/messages/messageLink.test.tsx`, `apps/web/src/features/messages/messageEdit.test.tsx`, `apps/web/src/features/reactions/reactions.test.tsx`

**Interfaces — Produces:**

```ts
export function messageText(
  bodyMd: string,
  mention: (kind: "a" | "u", id: string) => string | undefined,
): string; // 마크다운 그대로, 멘션 토큰만 `@핸들`(모르면 `@?` — previewOf 와 같다)
export function copyMessageText(text: string): Promise<void>;
```

- [ ] **Step 1: 실패 시험**
  - `messageText`: 제목·코드 펜스·줄바꿈이 그대로, 토큰 둘이 `@dev`·`@mia`, 모르는 id 는 `@?`.
  - 「더보기」 메뉴 순서: 내 글 「글 복사」·「링크 복사」·「수정」·「삭제」. 권한 없는 에이전트 글은 앞의 둘만. 본문 없는 첨부 글은 「링크 복사」만(권한 항목은 따로). 지운 글과 시스템 글에는 「더보기」가 없다. 보관한 채널에도 복사 둘은 있다.
  - 「글 복사」 → 클립보드에 원문, 토스트 「글을 복사했습니다」. 막히면 「글을 복사하지 못했습니다 — 아래 글을 복사하세요」와 선택된 읽기 전용 칸(접근 이름 「메시지 글」).
  - 동작 줄에 「링크 복사」 단추가 없다. 머리 없는 내 글은 단추 셋이라 `pr-24`, 스레드 패널의 내 글은 둘이라 `pr-16`.
- [ ] **Step 2:** `pnpm -F @dodok/web exec vitest run copyText messageLink messageEdit reactions` → FAIL
- [ ] **Step 3:** 구현. 단추는 많아야 넷이므로 `touchGutter` 와 `ACTION_SLOT` 의 다섯째 칸을 지운다.
- [ ] **Step 4:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 5:** 커밋 `feat(web): copy message text from the more menu`

### Task 10: 참여자 목록의 프로필과 DM

**Files:**
- Create: `apps/web/src/features/directs/usePersonDm.ts`
- Modify: `apps/web/src/app/layout/ParticipantsButton.tsx`, `apps/web/src/features/profile/PersonProfile.tsx`(같은 훅을 쓰게)
- Test: `apps/web/src/app/layout/layout.test.tsx`(「참여자 단추」 묶음), `apps/web/src/features/profile/profile.test.tsx`

**Interfaces — Produces:**

```ts
/** 이 사람에게 1:1 을 열 수 있는가 — 내가 아니고, 비활성이 아니고, 역할이 있다 */
export function canMessagePerson(person: Person, meId: string | undefined): boolean;
export function usePersonDm(): {
  open: (personId: string, opts?: { onOpened?: () => void; onError?: (message: string) => void }) => void;
  pending: boolean;
  error: string | undefined;
};
```

`Person` 은 `usePeople` 이 주는 항목의 타입을 쓴다. `open` 은 `pending` 이면 아무 일도 하지 않고, 성공하면 `/c/$channelId` 로 간다.

- [ ] **Step 1: 실패 시험** — `layout.test.tsx`
  - 「mia 프로필」을 누름 → 목록이 닫히고 주소가 `/c/<채널>/s/<세션>/p/u/<mia>`. 에이전트는 `/p/a/<id>`. 내 줄도 열린다.
  - 새 세션 창 → 이름은 글자이고 프로필 단추가 없다.
  - 에이전트 DM 단추: `dmAccess` 가 `off` 면 없음, `admins` 면 admin 만, `everyone` 이면 member 도. 꺼진 에이전트는 없음. 누르면 `/dm/<에이전트>`.
  - 사람 DM 단추: 나와 비활성은 없음. 누르면 `POST /directs` 한 번(빠르게 두 번 눌러도), 성공하면 `/c/<채널>`.
  - `POST /directs` 실패 → 목록은 열린 채, 토스트에 서버 사유.
  - 「@mia 멘션」·「@coder 설정」·「@mia DM 보내기」가 아이콘 단추이고 `title` 이 있다. 쓸 수 없는 단추 자리는 비어 열이 맞는다(`data-slot` 자리 셋).
  - 좁은 화면 시트에서 단추 셋에 `size-11`.
- [ ] **Step 2:** `pnpm -F @dodok/web exec vitest run layout profile` → FAIL
- [ ] **Step 3:** 구현. 프로필과 에이전트 DM 은 지금의 `later`(닫힌 뒤 실행)를 쓴다. 사람 DM 은 성공한 뒤에 닫는다. 파일 머리 주석의 줄 설명을 새 모양으로 고친다.
- [ ] **Step 4:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 5: 브라우저** — 1440·390px. owner 와 mia 로 각각, 이름이 긴 에이전트가 있는 채널에서 이름이 줄임표로 잘리고 단추가 겹치지 않는지 본다.
- [ ] **Step 6:** 커밋 `feat(web): open profiles and DMs from the participants list`

### Task 11: 문서와 전체 확인

**Files:**
- Modify: `docs/guides/web-behavior.md`, 사용법이 달라진 `docs/manual/en/how-to/*.md` 와 같은 커밋의 `docs/manual/ko/how-to/*.md`, `docs/guides/plan.md`(8장), `docs/guides/project-structure.md`(새 파일)

- [ ] **Step 1: 설명서** — 지금 참인 것만 적는다. 화면 동작의 자세한 정본은 `web-behavior.md` 이고 아래 절 이름도 그 문서의 것이다. 매뉴얼은 영어를 먼저 고치고 한국어 번역과 첫 줄의 `source` 날짜를 맞춘다.
  - 「도구 승인 카드」 절과 답 묶음의 승인 문장: 새 자리, 알림 줄.
  - 응답 안의 활동과 활동 탭의 도구 줄: 읽는 말과 diff, 「원문 보기」.
  - 「메시지 쓰기」: 폰의 한 줄 작성기와 1명일 때 시트.
  - 받은 메시지: Mermaid, 폭. 「링크 복사」 절과 「더보기」: 글 복사와 새 자리.
  - 참여자 목록, 「프로필 열기」, DM 「열기」의 여는 길 목록.
- [ ] **Step 2:** `grep -rn "승인 카드로\|CopyLinkButton\|목록 맨 아래" apps/web/src docs/manual docs/guides` 로 옛 설명이 남은 주석과 문서를 찾아 고친다.
- [ ] **Step 3: 전체 검사** — 하나씩 차례로 `pnpm lint`, `pnpm fmt:check`, `pnpm typecheck`, `pnpm exec turbo run test --continue --concurrency=1`(패키지마다 실행 수 기록), `pnpm -F @dodok/web build`.
- [ ] **Step 4: 전체 화면** — 합친 결과로 스펙 5장 「브라우저」 목록을 1440·2200·390px, 라이트·다크에서 다시 본다.
- [ ] **Step 5:** 커밋 `docs: chat view polish`
