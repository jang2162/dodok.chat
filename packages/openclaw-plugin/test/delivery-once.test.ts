import { describe, expect, it, vi } from "vitest";
import { createDeliveryOnce } from "../src/delivery-once";

describe("createDeliveryOnce", () => {
  it("하는 중이나 끝난 뒤에 다시 온 전달은 같은 답을 받는다", async () => {
    const once = createDeliveryOnce<string>();
    let finish!: (v: string) => void;
    const run = vi.fn(() => new Promise<string>((r) => (finish = r)));
    const first = once("d1", run);
    const again = once("d1", run);
    finish("ok");
    expect(await Promise.all([first, again, once("d1", run)])).toEqual(["ok", "ok", "ok"]);
    expect(run).toHaveBeenCalledTimes(1);
    void once("d2", run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("실패는 기억하지 않는다", async () => {
    const once = createDeliveryOnce<string>();
    await expect(once("d1", () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(once("d1", () => Promise.resolve("ok"))).resolves.toBe("ok");
  });
});
