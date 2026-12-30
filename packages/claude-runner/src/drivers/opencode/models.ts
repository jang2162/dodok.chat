import { RUNNER_MODEL_CATALOG_MAX, type RunnerModelEntry } from "@dodok/shared";
import { EFFORT_LEVELS } from "../../effort-levels";
import { at } from "./self-check";
import type { OpenCodeServer } from "./server";

// 로그인한 공급자의 모델 — 이름은 `공급자/모델` 이다. 사람의 opencode.json 에만 적은 것은 없다(config.ts 가 읽지 않는다)

const record = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
const rows = (v: unknown): Record<string, unknown>[] => {
  const { data } = record(v);
  return Array.isArray(data) ? data.map(record) : [];
};
/** 폴더를 연 뒤 목록이 차기까지 — 재니 0.4초였다. 넘으면 로그인한 공급자가 없는 것으로 본다 */
const LOAD_TIMEOUT_MS = 3_000;

export type OpenCodeModel = { ref: { providerID: string; id: string }; name: string; provider: string } & {
  efforts: string[];
  contextWindow?: number;
};
export type OpenCodeModels = { models: OpenCodeModel[]; basic?: OpenCodeModel };

const usable = (m: Record<string, unknown>): boolean =>
  typeof m.id === "string" &&
  typeof m.providerID === "string" &&
  m.enabled !== false &&
  (m.type === undefined || m.type === "chat") &&
  m.status !== "deprecated" &&
  record(m.capabilities).tools === true;

export async function readModels(
  server: Pick<OpenCodeServer, "request">,
  workdir: string,
  timeoutMs = LOAD_TIMEOUT_MS,
): Promise<OpenCodeModels> {
  const where = at(workdir);
  let found: Record<string, unknown>[] = [];
  for (const until = Date.now() + timeoutMs; ;) {
    found = rows(await server.request("GET", `/api/model${where}`)).filter(usable);
    if (found.length > 0 || Date.now() >= until) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (found.length === 0) return { models: [] };
  const names = new Map(
    rows(await server.request("GET", `/api/provider${where}`)).map((p) => [p.id, p.name]),
  );
  const models = found.map((m): OpenCodeModel => {
    const [id, providerID] = [String(m.id), String(m.providerID)];
    const window = record(m.limit).context;
    const provider = names.get(providerID);
    return {
      ref: { providerID, id },
      name: typeof m.name === "string" && m.name !== "" ? m.name : id,
      provider: typeof provider === "string" && provider !== "" ? provider : providerID,
      efforts: (Array.isArray(m.variants) ? m.variants : [])
        .map((v) => record(v).id)
        .filter((v): v is string => typeof v === "string" && EFFORT_LEVELS.has(v)),
      ...(typeof window === "number" && Number.isInteger(window) && window > 0
        ? { contextWindow: window }
        : {}),
    };
  });
  const basic = await readDefault(server, workdir, models);
  return { models, ...(basic ? { basic } : {}) };
}

/** 모델을 정하지 않은 새 세션이 쓸 모델 — OpenCode 는 가장 최근에 갱신된 세션의 것을 고른다(폴더와 상관없다) */
export async function readDefault(
  server: Pick<OpenCodeServer, "request">,
  workdir: string,
  models: readonly OpenCodeModel[],
): Promise<OpenCodeModel | undefined> {
  const first = record(
    record(await server.request("GET", `/api/model/default${at(workdir)}`, undefined, 2_000)).data,
  );
  return models.find((m) => m.ref.id === first.id && m.ref.providerID === first.providerID);
}

export const defaultEntry = (basic: OpenCodeModel | undefined): RunnerModelEntry | undefined =>
  basic && {
    value: "default",
    displayName: "Default",
    efforts: basic.efforts,
    resolvedLabel: basic.name.slice(0, 80),
  };

export const modelValue = ({ ref }: Pick<OpenCodeModel, "ref">): string => `${ref.providerID}/${ref.id}`;

/** 화면의 목록 — 공급자끼리 모으고, 「기본」 의 공급자를 앞에 둔다 */
export function toModelEntries({ models, basic }: OpenCodeModels): RunnerModelEntry[] {
  const order = [
    ...new Set([...(basic ? [basic.ref.providerID] : []), ...models.map((m) => m.ref.providerID)]),
  ];
  const entries = order.flatMap((id) =>
    models
      .filter((m) => m.ref.providerID === id && modelValue(m).length <= 128)
      .map((m): RunnerModelEntry => ({
        value: modelValue(m),
        displayName: m.name.slice(0, 80),
        group: m.provider.slice(0, 80),
        efforts: m.efforts,
      })),
  );
  const head = defaultEntry(basic);
  return [...(head ? [head] : []), ...entries].slice(0, RUNNER_MODEL_CATALOG_MAX);
}
