# 첨부 파일 보기(PDF·텍스트) 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 워커(`scripts/orca-worker.sh`)가 구현·리뷰한다(AGENTS.md 「작업 방식」).

**Goal:** PDF 와 텍스트 파일을 보내기 전·보낸 뒤 모두 앱 안의 창에서 읽는다.

**Architecture:** 창 하나(`FileViewer`)가 파일의 출처(로컬 `File` 또는 서버 주소)를 모른 채 `FileSource` 를 받아 PDF 화면이나 텍스트 화면을 그린다. 창과 PDF.js 는 열 때 동적 import 로 받는다. 네 여는 곳은 훅 `useFileViewer` 만 쓴다. 서버는 바꾸지 않는다.

**Tech Stack:** React 19, Radix Dialog(`ui/dialog`), Streamdown·shiki(지금 것), `pdfjs-dist` 6.5.438(새로, 정확 핀), Vite 8, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-20-file-viewer-design.md`

## Global Constraints

- 서버 코드, CSP(`apps/server/src/http/web-static.ts`), 첨부 응답 헤더를 바꾸지 않는다. 바꿔야만 되면 멈추고 묻는다.
- 파일의 HTML·SVG·자바스크립트를 실행하지 않는다. 파일을 여는 것만으로 바깥 주소에 요청이 나가지 않는다.
- 텍스트는 앞 1,048,576 바이트까지, 색칠·꾸미기는 102,400 바이트까지. PDF 확대는 100~300%.
- PDF 조각 이름은 `pdf-`, 글자표·글꼴·대체 파일은 `assets/pdfjs-<판>/`. 둘 다 첫 조각과 서비스 워커 사전 저장에 없다.
- 화면 글은 스펙의 「」 안 글자 그대로. 좁은 화면의 새 단추는 44px 이상, 390px 에서 가로 넘침 없음.
- 시험 몇 개만 돌릴 때는 `pnpm -F @dodok/web exec vitest run <이름>`. `pnpm test` 는 typecheck·build 와 동시에 돌리지 않는다.

## Review Focus

- 파일을 여는 동안(받는 중) 창을 닫거나 다른 파일을 엶 → 늦게 온 앞 파일의 내용이 보이지 않고 받기가 멈춘다 (Task 3).
- 1MB 경계가 한글 글자 가운데를 자름 → 글 전체가 깨지지 않는다 (Task 2).
- 확장자는 `.txt` 인데 내용이 zip·그림 → 깨진 글자 더미가 아니라 까닭 한 줄 (Task 2).
- 쪽마다 크기·방향이 다른 PDF → 쪽이 겹치거나 눌리지 않고 쪽 번호가 맞는다 (Task 3).
- 빠르게 확대를 여러 번 누름 → 마지막 배율만 그려지고 오류가 나지 않는다 (Task 3).

## 나누기와 순서

한 워크트리에서 1 → 5 차례로. Task 1 의 관문을 통과하지 못하면 거기서 멈추고 묻는다.

---

### Task 1: PDF 관문 — PDF.js 를 지금 CSP 로

**Files:**
- Create: `apps/web/src/features/attachments/viewer/pdf.ts`, `apps/web/build/pdfAssets.ts`(Vite 플러그인)
- Modify: `apps/web/package.json`, `pnpm-lock.yaml`, `apps/web/vite.config.ts`(플러그인, `chunkFileNames` 의 `pdf-`, `globIgnores` 에 `**/pdf-*.js`·`**/pdfjs-*/**`), `apps/web/tsconfig.json`(`include` 에 `build`)
- Test: `apps/web/src/features/attachments/viewer/pdf.test.ts`

**Interfaces — Produces:**

```ts
// pdf.ts — 앱은 이 모듈을 동적 import 로만 부른다
export class PdfLocked extends Error {}  // 암호
export class PdfBroken extends Error {}  // 읽지 못함
export type PdfPage = {
  /** 배율 1 의 크기(CSS px, 회전 반영) */
  width: number; height: number;
  /** 폭을 cssWidth 로 맞춰 그린다. signal 로 끊으면 AbortError 로 거절 */
  draw(canvas: HTMLCanvasElement, cssWidth: number, signal: AbortSignal): Promise<void>;
};
export type PdfDoc = { pageCount: number; page(n: number): Promise<PdfPage>; close(): void };
export function openPdf(data: ArrayBuffer, signal: AbortSignal): Promise<PdfDoc>;
```

- [ ] **Step 1: 실패 시험** — `pdf.test.ts`(`pdfjs-dist` 를 흉내): `getDocument` 에 `useWasm: false`, `enableXfa: false`, 같은 출처의 `cMapUrl`·`standardFontDataUrl`·`wasmUrl` 이 간다. `PasswordException` → `PdfLocked`, `InvalidPDFException` → `PdfBroken`. 여는 중 `signal` 을 끊으면 `loadingTask.destroy()` 가 불리고 거절된다. `close()` 는 두 번 불러도 한 번만 놓는다. `draw` 의 canvas 픽셀은 `cssWidth × min(devicePixelRatio, 2)` 이고 한 변이 4096 을 넘지 않는다.
- [ ] **Step 2:** `pnpm -F @dodok/web exec vitest run viewer/pdf` → FAIL
- [ ] **Step 3:** 구현. `pdfjs-dist/legacy/build/pdf.min.mjs` 와 워커 `…/pdf.worker.min.mjs?url`(`?worker` 는 쓰지 않는다 — 그 출력 이름은 다이어그램의 `mmd-` 몫이다). 플러그인은 패키지의 `cmaps/`·`standard_fonts/`·`wasm/*_nowasm_fallback.js` 와 그 라이선스 파일을 빌드 때 `assets/pdfjs-<판>/` 로 내고, 개발 서버에서는 같은 주소로 낸다.
- [ ] **Step 4:** 같은 명령 → PASS. `pnpm typecheck`
- [ ] **Step 5: 관문** — 빌드본을 실제 서버로 내고(`web-static.ts` 의 CSP) Chromium·WebKit·Firefox 로 스펙 6장의 PDF 들을 연다. 화면이 아직 없으므로 시험용 페이지 스크립트가 빌드된 조각을 import 한다. 원문 × 브라우저 표로 적는다: 그려졌나(그림을 눈으로), 바깥 요청 0, 앱과 워커의 CSP 위반 0. 첫 조각·사전 저장의 크기를 앞뒤로 잰다. **하나라도 CSP 를 풀어야 하면 멈추고 묻는다.**
- [ ] **Step 6:** 커밋 `feat(web): load pdf.js under the current content policy`

### Task 2: 열 수 있나 판정과 텍스트 화면

**Files:**
- Create: `apps/web/src/features/attachments/viewer/kind.ts`, `apps/web/src/features/attachments/viewer/readText.ts`, `apps/web/src/features/attachments/viewer/TextView.tsx`, `apps/web/src/features/messages/MarkdownView.tsx`
- Modify: `apps/web/src/features/messages/MessageBody.tsx`(그리는 부분을 `MarkdownView` 로 옮기고 멘션 변환만 남긴다)
- Test: `apps/web/src/features/attachments/viewer/{kind.test.ts,readText.test.ts,TextView.test.tsx}`. 메시지 본문 시험(`features/messages/render.test.tsx`·`codeHighlight.test.tsx`·`mermaid.test.tsx`)은 고치지 않고 통과한다.

**Interfaces — Produces:**

```ts
// kind.ts
export type ViewKind = "pdf" | "markdown" | "text";
export function viewKind(file: { name: string; mime?: string }): ViewKind | undefined; // 확장자는 대소문자 무시
// readText.ts
export const TEXT_MAX_BYTES = 1_048_576;
export const RICH_MAX_BYTES = 102_400;
export type TextContent = { text: string; truncated: boolean; rich: boolean }; // rich: RICH_MAX_BYTES 이하
export class NotText extends Error {}
export function decodeText(bytes: Uint8Array, truncated: boolean): TextContent; // 글자가 아니면 NotText
// TextView.tsx — raw 는 마크다운의 「원문」
export function TextView(props: { content: TextContent; name: string; kind: "markdown" | "text"; raw: boolean }): ReactElement;
// MarkdownView.tsx — MessageBody 의 Streamdown 설정 그대로, 멘션 변환 없음
export const MarkdownView: React.MemoExoticComponent<(props: { markdown: string; streaming?: boolean; caret?: boolean }) => ReactElement>;
```

- [ ] **Step 1: 실패 시험** — `kind.test.ts`: 스펙 5.1 의 확장자 전부와 확장자 없는 이름들, `REPORT.MD`, `a.pdf` + `application/octet-stream` → undefined, `a.bin` + `application/pdf` → pdf, `a.zip`·`a.docx`·`a.png`·확장자 없는 `data` → undefined, `data` + `text/plain` → text.
- [ ] **Step 2: 실패 시험** — `readText.test.ts`: UTF-8, BOM 셋(글에 BOM 이 남지 않음), EUC-KR 「한글 로그」, CP949 에만 있는 「똠」, 세 글자표로 다 못 읽는 바이트 → � 포함. `truncated` 로 한글 3바이트 가운데가 잘린 UTF-8 → EUC-KR 로 넘어가지 않고 앞 글이 온전. NUL 이 든 zip 머리 → `NotText`, UTF-16 글은 NUL 이 있어도 읽힌다. 102,400 바이트는 `rich`, 102,401 은 아니다.
- [ ] **Step 3: 실패 시험** — `TextView.test.tsx`: 마크다운은 제목이 heading 으로, `raw` 면 `# ` 가 보인다. `<script>`·`<img onerror>` 는 글자로만 있고 요소가 없다. `![](https://x.test/a.png)` 는 `<img>` 를 만들지 않는다. 멘션 토큰이 그대로 보인다. `./a.md` 링크는 앱 안의 주소로 가는 `<a href>` 가 아니다. 각주 링크는 이 창 안에서 찾는다(뒤의 메시지에 같은 id 가 있어도). `.ts` 는 코드 블록이고 안에 백틱 세 개가 있어도 끊기지 않는다. `rich: false` 면 `<pre>` 글자 하나. `.html`·`.svg` 는 코드. 빈 글은 「빈 파일입니다」.
- [ ] **Step 4:** `pnpm -F @dodok/web exec vitest run attachments/viewer` → FAIL
- [ ] **Step 5:** 구현. 코드는 글 안의 가장 긴 백틱 줄보다 긴 펜스로 감싸 `MarkdownView` 로 그린다(언어는 `resolveLanguage(확장자)`). 색칠할 줄 모르는 텍스트는 `<pre>`. `<pre>` 와 코드 모두 긴 줄을 접는다. 해시 링크의 범위(`MESSAGE_ROOT`)에 `[data-file-view]` 를 더한다.
- [ ] **Step 6:** `pnpm -F @dodok/web exec vitest run attachments/viewer features/messages` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 7:** 커밋 `feat(web): read text attachments as text, code or markdown`

### Task 3: 보기 창과 PDF 화면

**Files:**
- Create: `apps/web/src/features/attachments/viewer/source.ts`, `apps/web/src/features/attachments/viewer/FileViewer.tsx`, `apps/web/src/features/attachments/viewer/PdfView.tsx`, `apps/web/src/features/attachments/viewer/useFileViewer.tsx`
- Modify: `apps/web/src/features/attachments/ImageViewer.tsx`(닫을 때의 초점 판정만)
- Test: `apps/web/src/features/attachments/ImageViewer.test.tsx`, `apps/web/src/features/attachments/viewer/{source.test.ts,FileViewer.test.tsx,PdfView.test.tsx}`

**Interfaces — Consumes:** Task 1 `openPdf`·`PdfLocked`·`PdfBroken`, Task 2 전부. **Produces:**

```ts
// source.ts
export class FileMissing extends Error {} // 404
export type FileSource = {
  id: string; name: string; kind: ViewKind;
  /** maxBytes 를 넘으면 거기서 끊고 truncated */
  load(signal: AbortSignal, maxBytes?: number): Promise<{ bytes: Uint8Array; truncated: boolean }>;
  downloadHref?: string;
};
/** 열 수 없으면 undefined. name 을 주면 보일 이름만 바꾼다(카드의 파일 이름) — 종류는 첨부 이름으로 정한다 */
export function attachmentSource(a: Attachment, name?: string): FileSource | undefined;
export function localSource(id: string, file: File): FileSource | undefined;

// useFileViewer.tsx — 창은 열 때 동적 import. sources 에서 보던 id 가 빠지면 닫고 상태를 지운다
export function useFileViewer(sources: readonly FileSource[], opts?: { onTriggerGone?: () => void }): {
  open(id: string, trigger: HTMLElement): void;
  viewer: ReactNode;
};
// FileViewer.tsx
export function FileViewer(props: {
  source: FileSource; onClose(): void; trigger: HTMLElement | null; onTriggerGone?: () => void;
}): ReactElement;
// PdfView.tsx — 배율과 지금 쪽은 머리에 보여야 해서 창이 쥔다
export function PdfView(props: {
  doc: PdfDoc; zoom: number; onPageChange(page: number): void; // zoom 1~3
}): ReactElement;
```

- [ ] **Step 1: 실패 시험** — `source.test.ts`: 서버 파일은 `/api/v1/attachments/<id>` 를 부르고 `maxBytes` 를 넘으면 스트림을 `cancel` 하고 그만큼만 준다. 딱 맞으면 `truncated` 가 아니다. 404 → `FileMissing`. 로컬은 `File.slice` 로 같은 결과이고 `downloadHref` 가 없다. `kind: "image"` 첨부와 `https://` 첨부는 undefined.
- [ ] **Step 2: 실패 시험** — `FileViewer.test.tsx`
  - 받는 중 「불러오는 중…」(`role="status"`), 실패 「파일을 불러오지 못했습니다」와 「다시 시도」(누르면 다시 받는다), `FileMissing` 「파일을 찾을 수 없습니다」, `NotText`·암호·깨짐은 스펙 문구. 까닭이 있을 때 보낸 파일이면 「내려받기」가 있다.
  - 잘린 글의 안내는 보낸 파일과 보내기 전이 다르다. 「원문」↔「꾸며 보기」는 마크다운이고 `rich` 일 때만.
  - 받는 중 닫으면 `signal` 이 끊긴다. A 를 받는 중 B 로 바뀌면 늦은 A 가 보이지 않는다.
  - 열면 내용에 초점, Esc 로 닫으면 연 단추로. 단추가 없고 초점이 body 이거나 바깥 대화상자의 컨테이너 자신(폰의 스레드 시트)이면 `onTriggerGone`. 다른 조작 요소가 가져간 초점은 뺏지 않는다. 사진 창(`ImageViewer`)은 body 만 봐서 폰 스레드에서 첨부 단추로 가지 못한다 — 같은 판정을 함께 쓰게 고치고 `ImageViewer.test.tsx` 에 대화상자 안의 시험을 더한다.
  - 보던 id 가 `sources` 에서 빠지면 닫히고, 그 id 가 돌아와도 열리지 않는다.
- [ ] **Step 3: 실패 시험** — `PdfView.test.tsx`(`PdfDoc` 과 `IntersectionObserver` 를 흉내): 300쪽에서 보이는 근처만 `draw`, 멀어진 쪽의 canvas 는 사라지고 자리 높이는 남는다. 크기가 다른 쪽은 자기 비율의 자리. 확대 두 번을 잇달아 하면 앞 `draw` 의 `signal` 이 끊기고 마지막 폭으로 그린다. 확대해도 보던 쪽이 그대로다. 한 쪽의 `draw` 실패는 그 자리에 「이 쪽을 그리지 못했습니다」. 떠날 때 `close()`.
- [ ] **Step 4:** `pnpm -F @dodok/web exec vitest run attachments/viewer` → FAIL
- [ ] **Step 5:** 구현. 창 크기는 `ImageViewer` 와 같은 클래스, 바탕은 앱 바탕. 「－」「＋」의 접근 이름은 「축소」·「확대」, 걸음은 100·125·150·200·250·300%, 끝에서는 `aria-disabled`. 쪽 자리의 처음 크기는 1쪽 비율로 잡고 그 쪽을 알게 되면 고친다(읽던 자리가 튀지 않게). canvas 마다 `role="img"` 와 「n쪽」.
- [ ] **Step 6:** 같은 명령 → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 7:** 커밋 `feat(web): file viewer window for pdf and text`

### Task 4: 네 곳에서 열기

**Files:**
- Modify: `apps/web/src/features/attachments/FileCard.tsx`(`onView?: (trigger: HTMLElement) => void`), `apps/web/src/features/attachments/MessageAttachments.tsx`, `apps/web/src/features/components/blocks/FileBlock.tsx`, `apps/web/src/features/files/FilesView.tsx`, `apps/web/src/features/attachments/useComposerAttachments.ts`(`ComposerAttachment` 에 `file: File`), `apps/web/src/features/composer/PendingAttachments.tsx`, `apps/web/src/features/composer/Composer.tsx`
- Test: `apps/web/src/features/attachments/attachments.test.tsx`, `apps/web/src/features/attachments/useComposerAttachments.test.ts`, `apps/web/src/features/components/blocks/blocks.test.tsx`, `apps/web/src/features/files/files.test.tsx`, `apps/web/src/features/composer/Composer.attachments.test.tsx`

**Interfaces — Consumes:** Task 3 의 `attachmentSource`·`localSource`·`useFileViewer`.

- [ ] **Step 1: 실패 시험**
  - 메시지: PDF·`.md` 카드에 「<이름> 보기」와 「<이름> 내려받기」, `.zip` 에는 내려받기만. 누르면 창이 열린다.
  - 카드의 파일: 보일 이름은 블록 이름, 종류는 첨부 이름으로 정한다(`보고서` + `report.pdf` → 열린다). `https://` 파일은 지금 그대로 「열기」.
  - 파일함: 「보기」가 있고 「메시지로 가기」도 그대로.
  - 작성기: PDF·텍스트 칩의 아이콘과 이름이 한 단추 「<이름> 보기」. 올리는 중·실패한 것도 로컬 파일로 열린다(요청 0번). 열 수 없는 파일은 단추가 아니다. 크기 글·진행 막대·오류는 단추 이름에 섞이지 않는다. 빼기·채널 옮기기에 닫히고 초점은 스펙대로. 창 안의 놓기·붙여넣기가 첨부를 더하지 않는다.
- [ ] **Step 2:** `pnpm -F @dodok/web exec vitest run features/attachments features/components features/files features/composer` → FAIL
- [ ] **Step 3:** 구현. 작성기의 창은 사진 창과 같이 작성기 상자 밖에 그린다. 좁은 카드에서는 단추들이 이름 아래 줄로 내려간다.
- [ ] **Step 4:** `pnpm -F @dodok/web test` → PASS(실행 수 기록), `pnpm typecheck`
- [ ] **Step 5: 브라우저** — 빌드본(실제 CSP)과 `dev:fake`, 1440·390px(터치 흉내), 라이트·다크: 네 여는 곳 × PDF·마크다운·코드·EUC-KR·1MB 넘는 로그. 300쪽 PDF 를 끝까지 내렸을 때 canvas 수와 메모리. 1MB 로그를 여는 동안 멈춘 시간. 390px 에서 파일 카드 이름 칸 120px 이상, `scrollWidth` 390. 바깥 요청 0, CSP 위반 0.
- [ ] **Step 6:** 커밋 `feat(web): open pdf and text files before and after sending`

### Task 5: 문서와 전체 확인

**Files:**
- Modify: `docs/guides/web-behavior.md`(「파일 첨부」·파일 카드·파일함), `docs/manual/en/how-to/work-with-agents.md` 와 같은 커밋의 `docs/manual/ko/how-to/work-with-agents.md`, `docs/guides/project-structure.md`(`attachments/viewer/`, PDF.js 판을 올릴 때 관문을 다시 잰다), `docs/guides/plan.md`(8장)

- [ ] **Step 1:** 지금 참인 것만 적는다. `plan.md` 8장에 완료 항목과 남은 것(실기기·데스크톱 앱, PDF 글 긁기·검색).
- [ ] **Step 2:** 하나씩 차례로 `pnpm lint`, `pnpm fmt:check`, `pnpm typecheck`, `pnpm exec turbo run test --continue --concurrency=1`(패키지마다 실행 수), `pnpm -F @dodok/web build`, `pnpm -F @dodok/server build && pnpm -F @dodok/server bundle:smoke`.
- [ ] **Step 3:** 커밋 `docs: viewing pdf and text attachments`
