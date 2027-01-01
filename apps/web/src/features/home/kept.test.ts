import { describe, expect, it } from "vitest";
import { approval, iso } from "../../../test/fixtures";
import { type HomeApproval, keepShown } from "./kept";

const NOW = Date.parse("2027-01-15T08:00:00.000Z");
const entry = (n: number, over: Parameters<typeof approval>[0] = {}): HomeApproval => ({
  approval: approval({
    id: `01a00000-0000-7000-8000-00000000000${n}`,
    expiresAt: iso(NOW + n * 60_000),
    ...over,
  }),
  conversationTitle: `세션 ${n}`,
});
const ids = (list: readonly HomeApproval[]) => list.map((e) => e.conversationTitle);
const never = () => false;

/** 줄이 사라지거나 위에 끼면 누르려던 자리에 다른 명령의 「허용」 이 온다 */
describe("keepShown", () => {
  it("처음에는 온 차례대로, 나중에 온 것은 먼저 만료돼도 아래에 붙인다", () => {
    const first = keepShown([], [entry(2), entry(3)], never, NOW);
    expect(ids(first)).toEqual(["세션 2", "세션 3"]);
    expect(ids(keepShown(first, [entry(1), entry(2), entry(3)], never, NOW))).toEqual([
      "세션 2",
      "세션 3",
      "세션 1",
    ]);
  });

  it("끝난 것은 목록에서 빠져도 그 자리에 둔다 — 확정됐거나 시간이 지났다", () => {
    const shown = [entry(1), entry(2), entry(3)];
    const settled = (id: string) => id === entry(1).approval.id;
    expect(ids(keepShown(shown, [entry(3)], settled, NOW + 2 * 60_000))).toEqual([
      "세션 1",
      "세션 2",
      "세션 3",
    ]);
  });

  it("아직 기다리는데 목록에서 빠진 것은 지운다 — 답할 수 없게 됐거나 그 대화를 볼 수 없다", () => {
    expect(ids(keepShown([entry(1), entry(2)], [entry(2)], never, NOW))).toEqual(["세션 2"]);
  });

  it("바뀐 것이 없으면 같은 배열이다", () => {
    const shown = [entry(1), entry(2)];
    expect(keepShown(shown, [shown[1]!, shown[0]!], never, NOW)).toBe(shown);
  });

  it("값이 늦게 찬 승인은 새것으로 바꾼다", () => {
    const shown = [entry(1)];
    const fuller = entry(1, { detail: "전체" });
    expect(keepShown(shown, [fuller], never, NOW)).toEqual([fuller]);
  });
});
