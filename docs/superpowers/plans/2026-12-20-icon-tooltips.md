# 아이콘 단추 툴팁 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 워커(`scripts/orca-worker.sh`)가 구현·리뷰한다(AGENTS.md 「작업 방식」).

**Goal:** 보이는 글이 없는 단추와 링크에 마우스를 올리거나 키보드로 옮겨 가면 이름이 뜬다.

**Architecture:** `IconTooltip` 하나가 글·지연·초점·접근성을 정한다. 공용 `Button` 이 아이콘 크기일 때 스스로 이것으로 감싸고, `Button` 을 쓰지 않는 낱개 단추는 손으로 감싼다.

**Tech Stack:** React 19, `radix-ui` 1.6.7 의 Tooltip(지금 판), Tailwind 4, Vitest·Testing Library. 새 의존성 없음.

**Spec:** `docs/superpowers/specs/2026-12-20-icon-tooltips-design.md`

## Global Constraints

- 「대화 화면 다듬기」(`docs/superpowers/plans/2026-12-20-chat-view-polish.md`)가 모두 병합된 `main` 에서 시작한다.
- 글은 `tooltip` prop → `title` → `aria-label` 순. `asChild` 면 안쪽 요소의 것. `tooltip={false}` 면 없음. 단추의 접근 이름은 하나도 바꾸지 않는다.
- 0.3초 뒤에 뜬다. 하나가 떠 있다가 옆으로 옮기면 곧바로.
- 터치에서는 뜨지 않는다. 글이 있는 단추, 잘린 글을 보이는 `title`, `disabled` 단추는 대상이 아니다.
- 반응 칩·컨텍스트 게이지·연결 상태의 툴팁은 건드리지 않는다.
- 시험 몇 개만 돌릴 때는 `pnpm -F @dodok/web exec vitest run <이름>`. 커밋 전에 `pnpm lint:fix`·`pnpm fmt`, 경로를 명시해 stage.

## Review Focus

- 툴팁이 뜬 채 단추가 `disabled` 로 바뀜(작성기 「보내기」) → 툴팁이 사라진다. 비활성 단추는 `pointerleave` 를 내지 않아 그냥 두면 남는다 (Task 1).
- 툴팁이 뜬 단추가 있는 대화상자에서 Esc → 한 번에 닫힌다 (Task 1).
- 팝오버·메뉴 여는 단추 → 툴팁을 감싸도 `data-state="open"`·`aria-expanded` 가 그대로라 열린 모양과 초점 되돌리기가 산다 (Task 1).
- 이름이 바뀌는 단추(「크게 보기」와 「패널로 보기」) → 다시 뜰 때 새 이름이다 (Task 2).
- 긴 대화에서 스크롤 → 메시지마다 있는 단추 때문에 느려지지 않는다 (Task 2).

---

### Task 1: `IconTooltip` 과 공용 단추

**Files:**
- Create: `apps/web/src/ui/icon-tooltip.tsx`, `apps/web/src/ui/lastInput.ts`
- Modify: `apps/web/src/ui/button.tsx`, `apps/web/src/ui/tooltip.tsx`(`TooltipProvider` 가 있음을 알리는 컨텍스트)
- Test: `apps/web/src/ui/icon-tooltip.test.tsx`(새)

**Interfaces — Produces:**

```ts
/** 자식 하나를 툴팁으로 감싼다. label 이 없거나 disabled 면 자식 그대로 */
export function IconTooltip(props: {
  label: string | undefined;
  disabled?: boolean;
  children: ReactElement;
}): ReactElement;
export const ICON_TOOLTIP_DELAY_MS = 300;

/** 마지막 입력이 초점을 옮기는 키(Tab·화살표·Home·End)였는가. 다른 키와 포인터는 거짓으로 되돌린다 */
export function focusMovedByKeyboard(): boolean;

// Button 에 더하는 prop
tooltip?: string | false;
```

- [ ] **Step 1: 실패 시험** — `icon-tooltip.test.tsx`. 시간은 가짜 타이머로 잰다.
  - `size="icon-sm"`·`aria-label="채널 설정"` 에 올림 → 299ms 에 없고 300ms 에 `role="tooltip"` 「채널 설정」. 떠난 뒤 없다. `size` 가 `icon`·`icon-xs`·`icon-sm`·`icon-lg` 모두 같다.
  - 하나가 떠 있다가 옆 단추로 → 지연 없이 바뀌고 동시에 둘이 뜨지 않는다.
  - `<Button asChild size="icon-sm"><a aria-label="새 세션" title="새 세션">` → 뜨고, DOM 의 `a` 에 `title` 이 없다.
  - `aria-label="@dev 설정"`·`title="이 세션 설정"` → 글은 「이 세션 설정」, 접근 이름은 「@dev 설정」, 떠 있는 동안 `aria-describedby` 가 툴팁을 가리킨다. 글과 이름이 같으면 `aria-describedby` 가 없다.
  - `tooltip="닫기"`(이름이 `sr-only` 글뿐인 단추) → 「닫기」. `tooltip={false}` 와 `size="sm"` → 없다.
  - Tab 으로 초점 → 뜬다. 클릭으로 초점 → 없다. 대화상자를 Enter 로 열어 첫 단추에 초점 → 없다. 메뉴를 항목 선택이나 Esc 로 닫아 초점이 돌아옴 → 없다.
  - 누르면 사라지고, 그대로 있으면 다시 뜨지 않는다. 떠 있는 채 `disabled` 가 됨 → 사라진다.
  - 대화상자 안 단추의 툴팁이 떠 있을 때 Esc 한 번 → 대화상자가 닫힌다.
  - `DropdownMenuTrigger asChild` 와 `PopoverTrigger asChild` 안의 아이콘 `Button` → 열면 `data-state="open"`·`aria-expanded="true"`.
  - `pointerType: "touch"` → 없다.
  - `TooltipProvider` 없이 그려도 예외가 없고 뜬다.
- [ ] **Step 2:** `pnpm -F @dodok/web exec vitest run icon-tooltip` → FAIL
- [ ] **Step 3:** 구현
  - Radix `Tooltip` 을 스스로 여닫는 상태로 쓴다(`open`·`onOpenChange`, `disabled` 면 닫음). `delayDuration` 300, `disableHoverableContent`, 내용은 `pointer-events-none`.
  - `TooltipTrigger` 의 `onFocus` 는 `focusMovedByKeyboard()` 가 거짓이면 `preventDefault` 로 여는 것을 막는다(Radix 가 그것을 본다).
  - 안쪽 요소의 `data-state`·`data-slot`·`aria-describedby` 가 툴팁 것을 이긴다.
  - Esc: Radix 는 맨 위 층 하나만 Esc 를 받으므로 툴팁이 먼저 먹는다. 툴팁 층이 Esc 를 먹지 않고 아래 층까지 닫히게 한다.
  - 공급자가 없으면 스스로 하나를 둔다.
- [ ] **Step 4:** 같은 명령 → PASS. `pnpm -F @dodok/web test` → PASS(실행 수 기록). 다른 시험이 툴팁 글 때문에 같은 글 둘을 찾으면 그 시험을 역할로 찾게 고치고 파일을 보고에 적는다.
- [ ] **Step 5:** `pnpm typecheck`, 커밋 `feat(web): icon buttons show their name in a tooltip`

### Task 2: 낱개 단추와 전수 확인

**Files:**
- Modify: 공용 `Button` 을 쓰지 않는 아이콘 단추 — `ui/dialog.tsx`·`ui/sheet.tsx`(닫기), `features/composer/Composer.tsx`(초대 빼기), `features/connections/ConnectionTreeList.tsx`(접기), `features/conversations/ConversationList.tsx`(서브세션 접기), `features/conversations/OpenSubsessionDialog.tsx`, `features/conversations/SessionInvites.tsx`, `features/messages/LinkedMessageCard.tsx`, `features/messages/MessageItem.tsx`(더보기), `features/reactions/ReactionPicker.tsx`, `features/threads/ThreadChip.tsx`, `app/layout/ParticipantsButton.tsx`(참여자 단추) — 모두 `apps/web/src/` 아래
- Modify: 이름이 `sr-only` 글뿐인 아이콘 `Button` — `features/attachments/ImageViewer.tsx`(닫기에 `tooltip="닫기"`)
- Modify: Step 1 이 찾은 나머지
- Test: 고친 자리의 기존 시험 파일에 한 줄씩, `apps/web/src/app/layout/layout.test.tsx`(머리 단추)

**Interfaces — Consumes:** Task 1 의 `IconTooltip`, `Button` 의 `tooltip`.

- [ ] **Step 1: 전수 목록** — 병합된 `main` 에서 `apps/web/src` 의 `<button>`·`<Button>`·`<Link>`·`<a>`·Radix Trigger·Close 가운데 보이는 글이 없는 것을 다시 센다. 줄마다 파일·이름·「뜬다 / 뜨지 않는다(까닭)」를 보고에 표로 적는다. 위 목록은 2026-12-20 의 것이라 달라졌으면 Step 1 을 따른다.
- [ ] **Step 2: 실패 시험**
  - `layout.test.tsx`: 채널 머리의 「세션 목록」·「새 세션」·「세션 닫기」·「파일」·「채널 설정」에 올리면 그 이름이 뜬다.
  - 「크게 보기」를 눌러 「패널로 보기」로 바뀐 뒤 다시 올리면 「패널로 보기」.
  - 메시지 「더보기」·「반응 추가」·「스레드에서 답하기」, 대화상자 「닫기」.
- [ ] **Step 3:** `pnpm -F @dodok/web exec vitest run layout` → FAIL
- [ ] **Step 4:** 구현. 감싼 낱개 단추의 `title` 은 지운다. 잘린 글을 보이는 `title` 은 남긴다.
- [ ] **Step 5:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 6: 목록 속도** — 글 200개인 대화, 빌드본, 1440px. 다른 작업을 멈춘 채 맨 위까지 같은 스크립트로 스크롤하며 50ms 넘는 긴 작업의 합과 최댓값을 앞뒤 각 5번 재서 가운데 값을 적는다. 합이 20% 넘게 늘었으면 메시지 동작 줄은 마우스가 올라가거나 초점이 든 줄에만 툴팁을 달고 다시 잰다.
- [ ] **Step 7: 브라우저** — `dev:fake`, 1440px, 라이트·다크. 채널·DM·그룹 DM 머리, 패널 탭, 작성기, 메시지 동작 줄, 사이드바, 설정, 이미지 보기. 오른쪽 위 설정 단추에서 잘리지 않는지, 시트·대화상자 위에 보이는지, 화면 읽기 트리에 이름이 한 번인지. 390px `hasTouch` 에서 뜨지 않는다.
- [ ] **Step 8:** `docs/guides/project-structure.md` 의 `ui/` 설명에 한 줄(아이콘 단추는 `Button` 의 아이콘 크기를 쓰면 툴팁이 붙는다, 아니면 `IconTooltip`). `docs/guides/plan.md` 8장에 완료 항목. 전체 검사 `pnpm lint`·`pnpm fmt:check`·`pnpm -F @dodok/web build`.
- [ ] **Step 9:** 커밋 `feat(web): tooltips on remaining icon-only controls`
