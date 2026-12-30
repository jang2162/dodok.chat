import { programModels } from "@dodok/shared";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CODEX_BIN, createCodexLab } from "./helpers/codex-lab";

// 「기본」은 사람의 config.toml 이 먼저고, 이어 가는 대화는 Codex 가 스스로 쓰던 모델을 유지한다. 알린 이름이 나간 요청과 같은지 본다
describe.skipIf(!CODEX_BIN)("진짜 Codex 의 기본 모델", () => {
  it("config.toml 의 모델을 보이고, 바꿔도 하던 대화의 모델은 그대로다", { timeout: 90_000 }, async () => {
    const lab = await createCodexLab();
    const file = `${lab.codexHome}/config.toml`;
    const base = readFileSync(file, "utf8");
    try {
      const shown = async () =>
        programModels(await lab.detect()).find((m) => m.value === "default")?.resolvedLabel;
      const go = async (spec: { model?: string | null; keepModel?: string } = {}, session?: string) => {
        const r = await lab.run({
          mode: "plan",
          steps: [{ text: "답" }],
          spec: { model: null, ...spec },
          ...(session === undefined ? {} : { session }),
        });
        return { ...r, sent: lab.api.requests.at(-1)?.model };
      };
      const own = await shown();
      const first = await go();
      expect(first.model).toEqual([first.sent, own]);

      writeFileSync(file, `model = "gpt-6-luna"\n${base}`);
      const after = await go({}, first.session);
      expect([after.sent, after.model?.[0]]).toEqual([first.sent, first.sent]);
      // 다시 확인하지 않아도 실행하면서 안다
      expect(after.basic).not.toBe(own);
      expect(await shown()).toBe(after.basic);
      const fresh = await go();
      expect([fresh.sent, fresh.model]).toEqual(["gpt-6-luna", ["gpt-6-luna", after.basic]]);
      // 이어 갈 스레드가 없어져도 유지할 모델로 연다
      const lost = await go({ keepModel: first.sent! }, "0192f000-0000-7000-8000-00000000dead");
      expect(lost.sent).toBe(first.sent);
    } finally {
      await lab.close();
    }
  });
});
