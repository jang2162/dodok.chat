import type { RunnerModelEntry } from "@dodok/shared";
import { EFFORT_LEVELS } from "../../effort-levels";

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

export type CodexModels = { models: RunnerModelEntry[]; basic?: string };

/** `model/list` 의 한 쪽 — 모르는 모양의 줄은 뺀다. basic 은 Codex 가 정한 기본의 이름 */
export function readModelList(answer: unknown): CodexModels {
  const data = record(answer).data;
  const rows = (Array.isArray(data) ? data : []).map(record).filter((m) => m.hidden !== true);
  const models = rows.flatMap((m): RunnerModelEntry[] => {
    const value = m.model ?? m.id;
    if (typeof value !== "string" || value === "" || value.length > 128) return [];
    const efforts = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
    return [
      {
        value,
        displayName: (typeof m.displayName === "string" && m.displayName ? m.displayName : value).slice(
          0,
          80,
        ),
        efforts: efforts
          .map((e) => record(e).reasoningEffort)
          .filter((e): e is string => typeof e === "string" && EFFORT_LEVELS.has(e)),
      },
    ];
  });
  const first = rows.find((m) => m.isDefault === true);
  const basic = first?.model ?? first?.id;
  return { models, ...(typeof basic === "string" ? { basic } : {}) };
}

/** 「기본」이 무엇인지 — 화면은 default 줄의 resolvedLabel 로 보인다. 목록에 없는 모델도 Codex 는 그대로 실행한다 */
export function defaultEntry(
  models: readonly RunnerModelEntry[],
  value: string | undefined,
): RunnerModelEntry | undefined {
  if (value === undefined) return undefined;
  const found = models.find((m) => m.value === value);
  return {
    value: "default",
    displayName: "Default",
    efforts: found?.efforts ?? [],
    resolvedLabel: found?.displayName ?? value.slice(0, 80),
  };
}

/** 사람이 config.toml 에 적은 모델 — 있으면 새 스레드는 Codex 의 기본 대신 이것을 쓴다 */
export const configuredModel = (configRead: unknown): string | undefined => {
  const { model } = record(record(configRead).config);
  return typeof model === "string" && model !== "" && model.length <= 128 ? model : undefined;
};
