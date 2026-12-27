import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { createCleaner } from "../src/modules/documents/cleaner";

/** 답 대신 그 코드를 돌리는 워커 */
const running = (code: string) => () =>
  new Worker(code, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 24 } });
const ANSWER = `require("node:worker_threads").parentPort.postMessage({ ok: true, result: { clean: { body: "a" }, removed: {} } })`;

describe("정리 워커", () => {
  it("실제 워커가 정리한다", async () => {
    const { clean, removed, title } = await createCleaner()("# 가\n\n<script>a</script>", "markdown");
    expect([clean.body.trim(), removed, title]).toEqual(["<h1>가</h1>", { script: 1 }, "가"]);
  });
  it("고칠 수 있는 까닭을 그대로 알린다", async () => {
    await expect(createCleaner()("<div>".repeat(9_999), "html")).rejects.toMatchObject({
      body: { code: "VALIDATION", message: expect.stringContaining("깊게") },
    });
  });
  it("끝나지 않는 정리를 시간으로 끊고, 그동안 서버는 멈추지 않는다", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const cleaner = createCleaner({ timeoutMs: 300, start: running("for(;;);") });
    await expect(cleaner("a", "html")).rejects.toMatchObject({ body: { code: "VALIDATION" } });
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(10);
  });
  it("메모리를 넘긴 것도 거절로 끝난다", async () => {
    const cleaner = createCleaner({ start: running("const a=[];for(;;)a.push(new Array(1e5).fill({}));") });
    await expect(cleaner("a", "html")).rejects.toMatchObject({ body: { code: "VALIDATION" } });
  });
  it("답 없이 끝나면 던진다", async () => {
    await expect(createCleaner({ start: running("process.exit(0)") })("a", "html")).rejects.toThrow(
      "답 없이",
    );
  });
  it("한 번에 둘만 돌고, 기다리는 것이 넘치면 받지 않는다", async () => {
    let now = 0;
    let most = 0;
    const cleaner = createCleaner({
      start: () => {
        most = Math.max(most, ++now);
        const w = running(`setTimeout(() => { ${ANSWER} }, 20)`)();
        w.once("exit", () => now--);
        return w;
      },
    });
    const all = await Promise.allSettled(Array.from({ length: 25 }, () => cleaner("a", "html")));
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(18);
    expect(all.filter((r) => r.status === "rejected")).toHaveLength(7);
    expect(most).toBe(2);
    await expect(cleaner("a", "html")).resolves.toBeTruthy();
  });
});
