import type { ProgramDetection } from "../src/driver";
import { expect, it } from "vitest";
import { programModels, runnerFailureMessage } from "@dodok/shared";
import { at } from "../src/drivers/opencode/self-check";
import { createOpenCodeLab, describeOpenCode } from "./helpers/opencode-lab";

// 「기본」이 무엇이 되는지 — 새 세션은 마지막에 쓴 모델, 이어 가는 대화는 쓰던 모델. 알린 이름이 실제로 나간 요청과 같은지 본다

const cap = { capabilities: { tools: true, input: ["text"], output: ["text"] } };
const basicOf = (d: ProgramDetection) => programModels(d).find((m) => m.value === "default")?.resolvedLabel;

describeOpenCode("기본 모델 — %s", (bin) => {
  it("마지막에 쓴 모델을 따라가고, 이어 가는 대화는 쓰던 것을 유지한다", { timeout: 120_000 }, async () => {
    const lab = await createOpenCodeLab(bin, {
      models: { m2: { name: "Two", ...cap }, m3: { name: "Three", ...cap } },
    });
    // 시험 장치의 설정에 적힌 모델이 있으면 그것이 먼저라 아무것도 따라가지 않는다
    delete (lab.api.config as { model?: string }).model;
    lab.put(`${lab.home}/.config/opencode/opencode.json`, JSON.stringify(lab.api.config));
    try {
      const go = async (spec: { model?: string | null; keepModel?: string } = {}, session?: string) => {
        const before = lab.api.requests.length;
        const r = await lab.run({
          mode: "default",
          steps: [{ text: "답" }],
          spec: { model: null, ...spec },
          ...(session === undefined ? {} : { session }),
        });
        const sent = [...new Set(lab.api.requests.slice(before).map((q) => `fake/${q.model}`))];
        return { ...r, sent };
      };
      expect(basicOf(await lab.detect())).toBe("M1");
      const first = await go();
      expect([first.sent, first.model, first.basic]).toEqual([["fake/m1"], ["fake/m1", "M1"], "M1"]);

      // 직접 고른 실행이 「기본」을 바꾼다. 러너가 다시 확인하지 않아도 그 실행이 끝나며 안다
      const other = await go({ model: "fake/m2" });
      expect([other.sent, other.model, other.basic]).toEqual([["fake/m2"], ["fake/m2", "Two"], "Two"]);

      const kept = await go({ keepModel: "fake/m1" }, first.session);
      expect([kept.sent, kept.model, kept.session]).toEqual([["fake/m1"], ["fake/m1", "M1"], ""]);
      // 세션이 없어져 새로 열어도 같다
      expect((await go({ keepModel: "fake/m1" }, "ses_gone")).sent).toEqual(["fake/m1"]);

      // 터미널에서 다른 폴더의 세션을 만들기만 해도 새 세션의 기본은 바뀌고, 하던 대화는 그대로다
      const user = await lab.userServer();
      for (let i = 0; i < 40; i++) {
        const list = (await user.request("GET", `/api/model${at(lab.out)}`)) as { data?: unknown[] };
        if (list.data?.length) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await user.request("POST", "/api/session", {
        location: { directory: lab.out },
        model: { providerID: "fake", id: "m3" },
      });
      await user.close();
      expect(basicOf(await lab.detect())).toBe("Three");
      expect((await go({ keepModel: "fake/m1" }, first.session)).sent).toEqual(["fake/m1"]);

      // 쓰던 모델이 사라졌으면 다른 모델로 넘어가지 않는다. 요청도 나가지 않는다
      const gone = await go({ keepModel: "fake/none" }, first.session);
      expect(gone.sent).toEqual([]);
      expect(gone.model).toBeUndefined();
      expect(gone.error).toBe(`INTERNAL ${runnerFailureMessage("keptModel", "opencode")}`);
      expect(lab.api.outside).toEqual([]);
    } finally {
      await lab.close();
    }
  });
});
