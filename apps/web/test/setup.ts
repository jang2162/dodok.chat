import "@testing-library/jest-dom/vitest";
import { act, cleanup, configure } from "@testing-library/react";
import { toast as uiToast } from "@develma/ui";
import type { Root } from "react-dom/client";
import { afterAll, afterEach, vi } from "vitest";
import { resetNowTick } from "@/hooks/useNowTick";
import { createdSockets } from "./fakeSocket";

// findBy*·waitFor 의 기본 예산은 1초다. 루트 `pnpm test` 는 패키지 다섯을 한꺼번에 돌리고 vitest 는 저마다
// 코어−1 개의 워커를 띄우므로 코어 수의 몇 배가 동시에 돈다 — 앱 셸을 통째로 띄우는 테스트의 첫 렌더가
// 그 1초를 넘겨(웹 단독이면 수십 ms) 실행마다 다른 조합이 「Unable to find …」로 무너졌다.
// `defaultIgnore` — 화면 읽기용 알림 영역(`ui/announce`)은 화면의 글이 아니다. 기다리는 조건은 그대로 두고 예산만 늘린다 — 단언은 그대로이고, 없는 것은 여전히 없다고 실패한다
configure({ asyncUtilTimeout: 5000, defaultIgnore: "script, style, [data-live-announcer]" });

// jsdom 에는 matchMedia 가 없다 — Toaster(theme="system")와 prefers-* 확인이 부른다. 늘 불일치(라이트·모션 허용)로 답한다
if (typeof window.matchMedia !== "function") {
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
}

// jsdom 의 창은 1024px 이라 오른쪽 패널을 열면 세션 목록과 머리의 버튼이 접힌다(`fitTalk`). 넓은 화면의 시험은 넓은 창에서 본다 — 좁은 창을 보는
// 시험은 `vi.stubGlobal("innerWidth", …)` 로 바꾼다
window.innerWidth = 1440;

// jsdom 의 scrollTo 는 「Not implemented」만 찍는다 — 라우터의 스크롤 복원이 이동마다 부른다.
// 요소의 scrollTo 는 아예 없다 — 라우터가 이동마다 페이지 스크롤 상자(AppShell `PAGE_SCROLL_ID`)에 부르고, 테스트가 그 호출을 엿본다
window.scrollTo = () => {};
Element.prototype.scrollTo = () => {};

// 초점이 없던 문서에서 초점이 옮겨 오면 브라우저는 `relatedTarget` 으로 null 을 주는데 jsdom 은 document 를 준다. ui 의 토스트가 닫히며
// 그 자리로 초점을 돌려주려다 멈춘다
if (!("focus" in document)) Object.defineProperty(document, "focus", { value: () => {} });

// jsdom 에는 ResizeObserver 가 없다 — ui 부품이 부른다. 관찰만 받고 아무것도 알리지 않는다.
// 테스트가 vi.stubGlobal 로 바꿨다가 vi.unstubAllGlobals() 하면 이 값으로 돌아온다
if (typeof globalThis.ResizeObserver !== "function") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// 앱 코드가 RTL 밖에서 만든 React 루트 — `cleanup` 이 모른다(MarkdownView 는 불러올 때 화면 밖에 코드 블록을 한 번 그린다)
const appRoots = vi.hoisted(() => new Set<Root>());
vi.mock("react-dom/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom/client")>();
  const createRoot: typeof actual.createRoot = (...args) => {
    const root = actual.createRoot(...args);
    appRoots.add(root);
    return root;
  };
  return { ...actual, createRoot };
});
// 가짜 시계를 되돌리지 않은 시험 뒤에도 진짜를 쓴다
const realSetImmediate = globalThis.setImmediate;
// 파일이 끝나면 jsdom 이 치워진다. 그 뒤에 도는 그리기는 「window is not defined」 로 실행 전체를 실패로 만든다 — 시험은 모두
// 통과한 채다. 루트를 내려 미뤄 둔 그리기(Suspense 는 0.3초까지 미룬다)를 취소하고, 이미 예약된 것은 지금 돌린다
afterAll(async () => {
  act(() => {
    for (const root of appRoots) root.unmount();
  });
  appRoots.clear();
  await new Promise<void>((resolve) => realSetImmediate(resolve));
});

afterEach(() => {
  cleanup();
  // 토스트 큐는 모듈 전역이다 — 실패 알림은 저절로 닫히지 않아 다음 시험의 화면에 남는다
  uiToast.clear();
  // 공용 시계는 모듈 전역이다 — 언마운트가 못 거둔 구독자(RTL 밖 렌더)까지 비워 다음 테스트가 새 시계로 시작하게
  resetNowTick();
});

// 테스트는 실제 소켓을 열지 않는다(네트워크 없음) — createWireSocket 은 가짜 소켓을 만들어 createdSockets 에 남긴다.
// createWireSocket 자체를 재는 wire.test.ts 는 vi.unmock 으로 원래 모듈을 쓴다
vi.mock("@/realtime/wire", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/realtime/wire")>();
  const { createFakeSocket, createdSockets } = await import("./fakeSocket");
  return {
    ...actual,
    createWireSocket: () => {
      const fake = createFakeSocket();
      createdSockets.push(fake);
      return fake.wire;
    },
  };
});
afterEach(() => {
  createdSockets.length = 0;
});
