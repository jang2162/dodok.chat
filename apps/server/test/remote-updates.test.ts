import { describe, expect, it } from "vitest";
import { createRemoteUpdates } from "../src/modules/connections/remote-updates";

const MIN = 60_000;
const KEY = "gateway:g";

// 업데이트 스크립트는 서버의 상한(10분)보다 오래 걸릴 수 있다 — 늦게 붙은 결과가 「응답이 없습니다」를 바꿔야 한다
describe("상한이 지난 뒤에 다시 붙은 플러그인", () => {
  function setup() {
    let now = Date.parse("2026-12-30T00:00:00.000Z");
    const updates = createRemoteUpdates({ now: () => now });
    updates.begin(KEY, {
      targetVersion: "0.8.0",
      deadlineMs: 10 * MIN,
      prevLastUpdateAt: "2026-12-29T00:00:00.000Z",
      fromVersion: "0.7.0",
    });
    now += 11 * MIN;
    expect(updates.gatewayView("g", null, null)).toMatchObject({ state: "timeout" });
    expect(updates.fromVersion(KEY)).toBe("0.7.0");
    now += 7 * MIN;
    const plugin = (version: string, lastUpdate: { ok: boolean; message?: string; detail?: string }) => ({
      version,
      connectedAt: new Date(now).toISOString(),
      bundleSha256: null,
      lastUpdate: { ...lastUpdate, at: new Date(now - 1_000).toISOString() },
    });
    return { updates, plugin };
  }

  it("성공했으면 지워진다", () => {
    const { updates, plugin } = setup();
    expect(updates.gatewayView("g", plugin("0.8.0", { ok: true }), null)).toBeNull();
    expect(updates.gatewayView("g", null, null)).toBeNull();
    expect(updates.fromVersion(KEY)).toBeNull();
  });

  it("실패했으면 그 까닭과 기록으로 바뀐다", () => {
    const { updates, plugin } = setup();
    const back = plugin("0.7.0", { ok: false, message: "설치 실패", detail: "기록" });
    expect(updates.gatewayView("g", back, null)).toMatchObject({
      state: "failed",
      message: "설치 실패",
      detail: "기록",
    });
  });
});
