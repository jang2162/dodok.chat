import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  RUNNER_MODEL_CATALOG_MAX,
  type RunnerModelEntry,
  RunnerModelOption,
  runnerModelLabel,
} from "../src/domain";
import { helloModels, programModels, RunnerProgramStatus } from "../src/runner";

/** 0.8.0 까지의 서버가 hello 의 `models` 를 읽는 스키마 — 여기 맞지 않으면 그 서버는 hello 전체를 거절한다. 고치지 않는다 */
const OLD_MODELS = z
  .array(
    z.object({
      value: z.string().min(1).max(128),
      displayName: z.string().max(80),
      efforts: z.array(z.enum(["low", "medium", "high", "xhigh", "max"])),
      resolvedLabel: z.string().max(80).optional(),
    }),
  )
  .max(32)
  .optional();

const model = (value: string, extra: Partial<RunnerModelEntry> = {}): RunnerModelEntry => ({
  value,
  displayName: value,
  efforts: ["low", "high"],
  ...extra,
});
const status = (models: ReturnType<typeof helloModels>) =>
  RunnerProgramStatus.parse({
    program: "codex",
    available: true,
    auth: "ok",
    capabilities: [],
    ceiling: { maxPermissionMode: "default", allowedToolsCeiling: null },
    ...models,
  });

describe("hello 의 모델 목록 — 옛 서버와 새 서버", () => {
  it("지금의 스키마는 모르는 추론 강도 하나로 목록을 거절한다", () => {
    expect(OLD_MODELS.safeParse([model("gpt", { efforts: ["low", "ultra"] })]).success).toBe(false);
    expect(RunnerModelOption.safeParse(model("gpt", { efforts: ["ultra"] })).success).toBe(false);
  });

  it("넓은 것이 있으면 옛 서버는 좁힌 목록을, 새 서버는 전체를 받는다", () => {
    const all = [
      model("a", { efforts: ["low", "ultra"], group: "Anthropic" }),
      ...Array.from({ length: 40 }, (_, i) => model(`m${i}`)),
    ];
    const sent = helloModels(all);
    expect(OLD_MODELS.parse(sent.models)).toHaveLength(32);
    expect(sent.models?.[0]).toEqual({ value: "a", displayName: "a", efforts: ["low"] });
    expect(programModels(status(sent))).toEqual(all);
  });

  it("옛 모양에 다 담기면 넓은 목록을 싣지 않는다 — Claude Code 의 hello 가 그대로다", () => {
    const all = [model("default", { resolvedLabel: "Opus 5.6" }), model("opus")];
    expect(helloModels(all)).toEqual({ models: all });
    expect(programModels(status({ models: helloModels(all).models }))).toEqual(all);
  });

  it("상한을 넘는 목록은 자른다", () => {
    const all = Array.from({ length: RUNNER_MODEL_CATALOG_MAX + 5 }, (_, i) => model(`m${i}`));
    expect(programModels(status(helloModels(all)))).toHaveLength(RUNNER_MODEL_CATALOG_MAX);
  });
});

describe("runnerModelLabel", () => {
  const list = [model("default", { displayName: "Default", resolvedLabel: "Opus 5.6" }), model("sonnet")];
  it("고른 모델은 그 이름, 「기본」 은 가리키는 모델, 모르면 null", () => {
    expect(runnerModelLabel(list, "sonnet")).toBe("sonnet");
    expect(runnerModelLabel(list, null)).toBe("Opus 5.6");
    expect(runnerModelLabel(list, "gone")).toBeNull();
    expect(runnerModelLabel([], null)).toBeNull();
    expect(runnerModelLabel([model("default")], null)).toBeNull();
  });
});
