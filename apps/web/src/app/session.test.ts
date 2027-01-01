import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { qk } from "@/api/queries";
import { draftsOf } from "@/features/composer/drafts";
import { readDraft, writeDraft } from "@/features/surfaces/drafts";
import {
  awaitReturn,
  joinTabs,
  keepWorkOf,
  notifyUnauthorized,
  registerSessionReset,
  registerUnauthorized,
  resetClientState,
  returnWork,
  tellTabs,
  WORK_HOLD_MS,
} from "./session";

it("resetClientState 는 등록된 정리를 부르고 Query 캐시를 비운다 — 해제한 정리는 부르지 않는다", () => {
  const qc = new QueryClient();
  qc.setQueryData(["channels"], []);
  const kept = vi.fn();
  const removed = vi.fn();
  const unregisterKept = registerSessionReset(kept);
  const unregisterRemoved = registerSessionReset(removed);
  unregisterRemoved();

  resetClientState(qc);

  expect(kept).toHaveBeenCalledTimes(1);
  expect(removed).not.toHaveBeenCalled();
  expect(qc.getQueryData(["channels"])).toBeUndefined();
  unregisterKept();
});

it("notifyUnauthorized 는 등록된 401 처리를 부른다 — 해제한 것은 부르지 않는다", () => {
  const kept = vi.fn();
  const removed = vi.fn();
  const unregisterKept = registerUnauthorized(kept);
  registerUnauthorized(removed)();

  notifyUnauthorized();

  expect(kept).toHaveBeenCalledTimes(1);
  expect(removed).not.toHaveBeenCalled();
  unregisterKept();
});

describe("세션이 끝난 뒤 쓰던 글", () => {
  const [A, B] = ["user-a", "user-b"];
  const form = (userId: string) => ({ workspaceId: "w", userId, surfaceId: "srf" });
  const writeForm = (userId: string) =>
    writeDraft(form(userId), {
      channelId: "c",
      messageId: "m",
      expiresAt: Date.now() + 7 * 24 * 3600_000,
      touched: { title: { value: `${userId} 의 글` } },
      shape: 1,
      page: "p",
    });
  const signedIn = (userId: string) => {
    const qc = new QueryClient();
    qc.setQueryData(qk.me, { user: { id: userId } });
    returnWork(qc, userId);
    return qc;
  };
  /** A 가 글과 양식을 쓰다 만료됐다. 작성기가 쥔 Map 을 돌려준다 */
  const expired = () => {
    const qc = signedIn(A);
    const drafts = draftsOf(qc);
    writeForm(A);
    resetClientState(qc, "expired");
    // 작성기는 비운 뒤에 내려가면서 적는다
    drafts.set("자리", { doc: { type: "doc" } });
    return drafts;
  };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    resetClientState(new QueryClient());
    vi.useRealTimers();
    sessionStorage.clear();
  });

  it("같은 사람이 30분 안에 다시 로그인하면 둘 다 있다", () => {
    expired();
    vi.advanceTimersByTime(WORK_HOLD_MS - 1000);
    const qc = signedIn(A);
    expect([...draftsOf(qc).keys()]).toEqual(["자리"]);
    expect(readDraft(form(A))).toBeDefined();
    // 돌려준 뒤에는 시간이 지나도 지우지 않는다
    vi.advanceTimersByTime(2 * WORK_HOLD_MS);
    expect(draftsOf(qc).size).toBe(1);
    expect(readDraft(form(A))).toBeDefined();
  });

  it("다른 사람이 로그인하면 메모리와 저장소에서 지운다 — 그 사람이 이 탭에 쓰던 것은 둔다", () => {
    const drafts = expired();
    writeForm(B);
    const qc = signedIn(B);
    expect(draftsOf(qc).size).toBe(0);
    expect(drafts.size).toBe(0);
    expect(Object.keys(sessionStorage)).toEqual([expect.stringContaining(B)]);
  });

  it("30분이 지나면 아무도 꺼내지 않아도 지운다", () => {
    const drafts = expired();
    vi.advanceTimersByTime(WORK_HOLD_MS - 60_000);
    expect(drafts.size).toBe(1);
    vi.advanceTimersByTime(60_000);
    expect(drafts.size).toBe(0);
    expect(sessionStorage).toHaveLength(0);
  });

  it("기기가 잠들어 타이머가 밀려도 깨어난 지 1분 안에 지우고, 그 사이 로그인해도 돌려주지 않는다", () => {
    const first = expired();
    vi.setSystemTime(Date.now() + 8 * 3600_000);
    vi.advanceTimersByTime(60_000);
    expect(first.size).toBe(0);

    const second = expired();
    vi.setSystemTime(Date.now() + 8 * 3600_000);
    expect(draftsOf(signedIn(A)).size).toBe(0);
    expect(second.size).toBe(0);
  });

  it("만료를 여러 번 알아도 시간을 늘리지 않는다", () => {
    const drafts = expired();
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(5 * 60_000);
      awaitReturn();
      resetClientState(new QueryClient(), "expired");
    }
    expect(drafts.size).toBe(0);
  });

  it("만료된 채로 연 탭의 양식도 30분 뒤에 지운다", () => {
    writeForm(A);
    awaitReturn();
    vi.advanceTimersByTime(WORK_HOLD_MS);
    expect(sessionStorage).toHaveLength(0);
  });

  it("로그아웃은 곧바로 모두 지운다", () => {
    const qc = signedIn(A);
    draftsOf(qc).set("자리", { doc: {} });
    writeForm(A);
    resetClientState(qc, "left");
    expect(draftsOf(signedIn(A)).size).toBe(0);
    expect(sessionStorage).toHaveLength(0);
  });

  it("다른 탭에서 로그아웃하거나 다른 사람이 로그인하면 쥐고 있던 것을 지우고, 같은 사람이면 둔다", () => {
    for (const userId of [null, B]) {
      const drafts = expired();
      keepWorkOf(userId);
      expect(drafts.size).toBe(0);
      expect(sessionStorage).toHaveLength(0);
    }
    const drafts = expired();
    keepWorkOf(A);
    expect(drafts.size).toBe(1);
    expect(sessionStorage).toHaveLength(1);
  });
});

it("joinTabs — 다른 탭에만 알린다. 해제하면 듣지도 알리지도 않는다", async () => {
  const other = new BroadcastChannel("dodok.session");
  const heardThere = vi.fn();
  other.onmessage = (e) => heardThere(e.data);
  const heardHere = vi.fn();
  const leave = joinTabs(heardHere);
  tellTabs("u");
  tellTabs(null);
  await vi.waitFor(() => expect(heardThere.mock.calls).toEqual([["u"], [null]]));
  expect(heardHere).not.toHaveBeenCalled();
  other.postMessage("v");
  await vi.waitFor(() => expect(heardHere.mock.calls).toEqual([["v"]]));
  leave();
  tellTabs("w");
  other.postMessage("x");
  await new Promise((r) => setTimeout(r, 30));
  expect(heardThere).toHaveBeenCalledTimes(2);
  expect(heardHere).toHaveBeenCalledTimes(1);
  other.close();
});
