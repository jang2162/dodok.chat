import { z } from "zod";
import type { Attachment } from "../domain";
import { resolveRef } from "../domain/attachments";
import {
  A2UI_VERSION,
  childrenOf,
  CHECKLIST_STATES,
  isButtonId,
  isSurfaceComponentName,
  parseComponent,
  readComponent,
  StoredSurfaceComponent,
  SURFACE_COMPONENT_NAMES,
  SURFACE_LIMITS,
  type SurfaceComponent,
  type SurfaceComponentOf,
} from "./catalog";
import { checkChart } from "./chart";
import { fail } from "./error";
import {
  type DataModel,
  isReservedKey,
  isSafeUrl,
  actionFits,
  fitsJson,
  resolveAction,
  type ResolvedAction,
  resolveText,
  resolveValue,
  sameJson,
  setPointer,
} from "./eval";
import { filledInputs, validateForm } from "./forms";
import { checkTable } from "./table";

export { SurfaceError } from "./error";

export const SURFACE_TOO_BIG_MESSAGE = `카드가 너무 큽니다(최대 ${SURFACE_LIMITS.bytes / 1024}KB)`;
export const BUTTON_ID_MESSAGE = "버튼은 소문자 변수에 할당하세요(영문 소문자로 시작, 40자까지. 예: pick_a)";

/** 합친 카드의 구조와 데이터 */
export type SurfaceState = {
  surfaceId: string;
  components: StoredSurfaceComponent[];
  dataModel: DataModel;
};

const version = z.literal(A2UI_VERSION);
const components = z.array(StoredSurfaceComponent).min(1);

/** 변환한 직후의 새 카드. 정책(`metadata`)은 뒤에 서버가 붙인다. `sendDataModel` 은 받지 않는다 */
export const CreateSurfaceMessage = z.strictObject({
  version,
  createSurface: z.strictObject({
    surfaceId: z.string(),
    catalogId: z.string(),
    components,
    dataModel: z.record(z.string(), z.unknown()).default({}),
  }),
});
export type CreateSurfaceMessage = z.infer<typeof CreateSurfaceMessage>;

export const SurfaceUpdateMessage = z.union([
  z.strictObject({ version, updateComponents: z.strictObject({ surfaceId: z.string(), components }) }),
  z.strictObject({
    version,
    updateDataModel: z.strictObject({
      surfaceId: z.string(),
      path: z.string().default("/"),
      value: z.unknown(),
    }),
  }),
  z.strictObject({ version, deleteSurface: z.strictObject({ surfaceId: z.string() }) }),
]);
export type SurfaceUpdateMessage = z.infer<typeof SurfaceUpdateMessage>;

/** `root` 에서 닿는 부품들 */
function reachableFrom(byId: ReadonlyMap<string, StoredSurfaceComponent>): Set<string> {
  const reachable = new Set<string>();
  const queue = ["root"];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    const c = byId.get(id);
    if (c === undefined || reachable.has(id)) continue;
    reachable.add(id);
    queue.push(...childrenOf(c));
  }
  return reachable;
}

/** 화면에 있는 버튼 — 없거나 `root` 에서 닿지 않으면 누를 수 없다 */
export function findButton(
  s: Pick<SurfaceState, "components">,
  id: string,
): SurfaceComponentOf<"Button"> | undefined {
  const byId = new Map(s.components.map((c) => [c.id, c]));
  const raw = byId.get(id);
  const c = raw && readComponent(raw);
  return c?.component === "Button" && reachableFrom(byId).has(id) ? c : undefined;
}

/** 버튼의 글(`child` 는 버튼 안의 부품) — 꾸밈 없이 글자로만 보인다. 비었으면 버튼의 id */
export const buttonText = (child: SurfaceComponent | undefined, data: DataModel, id: string): string =>
  (child?.component === "Text" && resolveText(child.text, data).trim()) || id;

function buttonTextOf(byId: ReadonlyMap<string, StoredSurfaceComponent>, data: DataModel, id: string) {
  const button = byId.get(id);
  const child = button && byId.get(childrenOf(button)[0] ?? "");
  return buttonText(child && readComponent(child), data, id);
}

/**
 * 버튼을 누르는 사람이 동의하는 글: 버튼의 글과, 그 사람의 말로 남는 `userMessage`. 값이 `context` 에 없어도 「5만 원 결제」 로 바뀐
 * 버튼을 「3만 원 결제」 로 보고 누르지 못하게 웹과 서버가 견준다. 구조가 바뀐 것은 `componentsRevision` 이 본다
 */
export const seenTexts = (
  s: Pick<SurfaceState, "components" | "dataModel">,
  id: string,
  action: ResolvedAction,
): string[] => [
  buttonTextOf(new Map(s.components.map((c) => [c.id, c])), s.dataModel, id),
  ...(action.kind === "event" && action.userMessage !== undefined ? [action.userMessage] : []),
];

function checkData(value: unknown, depth = 0): void {
  if (typeof value !== "object" || value === null) return;
  if (depth >= SURFACE_LIMITS.nesting) fail(`데이터가 너무 깊습니다(최대 ${SURFACE_LIMITS.nesting}단계)`);
  for (const [key, v] of Object.entries(value)) {
    if (isReservedKey(key)) fail(`데이터에 \`${key}\` 라는 이름은 쓸 수 없습니다`);
    checkData(v, depth + 1);
  }
}

const isScalar = (v: unknown): boolean =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/** 데이터까지 푼 값의 검사 — 경로에 아직 값이 없는 것은 괜찮다 */
function checkValues(id: string, byId: ReadonlyMap<string, StoredSurfaceComponent>, data: DataModel): void {
  const raw = byId.get(id);
  if (raw === undefined) return;
  const c = readComponent(raw);
  if (c?.component === "Progress") {
    for (const key of ["value", "max"] as const) {
      const v = resolveValue(c[key], data) ?? 0;
      if (typeof v !== "number") fail(`\`${id}\` 의 ${key} 는 숫자여야 합니다`);
    }
  }
  if (c?.component === "Button" && "functionCall" in c.action) {
    const url = resolveValue(c.action.functionCall.args.url, data);
    if (url !== undefined && !isSafeUrl(url))
      fail(`\`${id}\` 의 주소는 https:// 나 artifact:// 로 시작해야 합니다`);
  }
  if (
    c?.component === "Button" &&
    (!actionFits(resolveAction(c.action, data)) ||
      buttonTextOf(byId, data, id).length > SURFACE_LIMITS.actionBytes)
  )
    fail(`\`${id}\` 가 보내는 값이 너무 큽니다(최대 ${SURFACE_LIMITS.actionBytes / 1024}KB)`);
  if (c?.component === "Table") return checkTable(c, data);
  if (c?.component === "Chart") return checkChart(c, data);
  if (c?.component === "Image" || c?.component === "File") {
    const url = resolveValue(c.url, data);
    // 첨부의 이름에는 빈칸이 있을 수 있어 주소의 규칙으로 보지 않는다. 있는 이름인지는 서버가 본다
    const own = typeof url === "string" && url.startsWith("artifact://");
    if (url !== undefined && !own)
      if (c.component === "File")
        fail(`\`${id}\` 의 주소는 artifact:// 로 시작해야 합니다. 바깥 주소는 openUrl 버튼으로 거세요`);
      else if (!isSafeUrl(url)) fail(`\`${id}\` 의 주소는 https:// 나 artifact:// 로 시작해야 합니다`);
    if (c.component === "Image" && resolveValue(c.description, data) !== undefined)
      if (resolveText(c.description, data).trim() === "") fail(`\`${id}\` 의 description 이 비었습니다`);
    return;
  }
  if (c?.component !== "Checklist" && c?.component !== "KeyValue") return;
  const items = resolveValue(c.items, data) ?? [];
  if (!Array.isArray(items)) return fail(`\`${id}\` 의 items 는 배열이어야 합니다`);
  if (items.length > SURFACE_LIMITS.items) fail(`\`${id}\` 의 items 는 ${SURFACE_LIMITS.items}개까지입니다`);
  items.forEach((item: unknown, i) => {
    const at = `\`${id}\` 의 items ${i + 1}번째`;
    if (typeof item !== "object" || item === null || Array.isArray(item))
      return fail(`${at}는 ${c.component === "Checklist" ? "{label, state}" : "{label, value}"} 여야 합니다`);
    const { label, state, value } = item as Record<string, unknown>;
    if (!isScalar(label)) fail(`${at}에 label 이 없습니다`);
    if (c.component === "KeyValue") {
      if (value !== undefined && value !== null && !isScalar(value))
        fail(`${at}의 value 는 글이나 숫자여야 합니다`);
    } else if (!CHECKLIST_STATES.some((s) => s === state))
      fail(`${at}의 state 는 ${CHECKLIST_STATES.join(", ")} 가운데 하나여야 합니다`);
  });
}

/** 저장할 수 있는 카드인가. 아니면 `SurfaceError` */
export function validateSurface(s: Omit<SurfaceState, "surfaceId">): void {
  if (s.components.length > SURFACE_LIMITS.components)
    fail(`부품은 ${SURFACE_LIMITS.components}개까지입니다`);
  checkData(s.dataModel);
  checkData(s.components);
  if (!fitsJson([s.components, s.dataModel], SURFACE_LIMITS.bytes)) fail(SURFACE_TOO_BIG_MESSAGE);

  const byId = new Map<string, StoredSurfaceComponent>();
  for (const c of s.components) {
    const { id, component: name } = c;
    if (!isSurfaceComponentName(name))
      return fail(`\`${name}\` 은 없는 부품입니다. 쓸 수 있는 부품: ${SURFACE_COMPONENT_NAMES.join(", ")}`);
    if (byId.has(id)) fail(`\`${id}\` 가 두 번 나옵니다`);
    byId.set(id, c);
    if ((name === "Column" || name === "Row") && !Array.isArray(c.children))
      fail(`\`${id}\` 의 children 은 배열이어야 합니다. 목록 템플릿은 쓸 수 없습니다`);
    if ((name === "Checklist" || name === "KeyValue") && c.items === undefined)
      fail(`\`${id}\` 에 items 가 없습니다`);
    if ((name === "Table" || name === "Chart") && c.rows === undefined) fail(`\`${id}\` 에 rows 가 없습니다`);
    const parsed = parseComponent({ ...c, component: name });
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      fail(
        `\`${id}\`(${name}) 의 ${issue?.path.join(".") || "속성"} 이 올바르지 않습니다: ${issue?.message}`,
      );
    }
    if (name === "Button" && !isButtonId(id)) fail(BUTTON_ID_MESSAGE);
  }
  if (!byId.has("root")) fail("`root` 가 없습니다");

  const seen = new Set<string>();
  const walk = (id: string, parents: readonly string[]): void => {
    if (parents.includes(id)) fail(`\`${id}\` 가 자기 자신을 담고 있습니다`);
    // 한 부품을 여러 자리에 두면 그릴 때 거듭제곱으로 불어난다
    if (seen.has(id)) fail(`\`${id}\` 를 두 자리에 넣었습니다. 한 부품은 한 자리에만 넣으세요`);
    const c = byId.get(id);
    if (c === undefined) return fail(`\`${parents.at(-1)}\` 가 가리키는 \`${id}\` 가 없습니다`);
    if (parents.length >= SURFACE_LIMITS.depth)
      fail(`부품은 ${SURFACE_LIMITS.depth}단계까지 겹칠 수 있습니다`);
    seen.add(id);
    const children = childrenOf(c);
    if (c.component === "Button") {
      const child = byId.get(children[0] ?? "");
      if (child !== undefined && child.component !== "Text") fail(`\`${id}\` 의 child 는 Text 여야 합니다`);
    }
    for (const child of children) walk(child, [...parents, id]);
  };
  walk("root", []);
  for (const id of byId.keys()) if (!seen.has(id)) fail(`\`${id}\` 를 \`root\` 안에 넣지 않았습니다`);
  // 같은 데이터를 여러 번 가리키면 푼 카드가 부풀어, 그리는 웹이 멈춘다
  if (!fitsJson(resolveValue(s.components, s.dataModel), SURFACE_LIMITS.bytes))
    fail(`같은 데이터를 너무 여러 번 가리킵니다. 펼친 카드는 ${SURFACE_LIMITS.bytes / 1024}KB까지입니다`);
  for (const id of byId.keys()) checkValues(id, byId, s.dataModel);
  validateForm(s);
}

export type SurfaceChange = {
  /** 카드를 없앴으면 null */
  surface: SurfaceState | null;
  /** 부품이 바뀌었는가 — `componentsRevision` 을 올릴지 정한다. 데이터만 바뀌면 false */
  componentsChanged: boolean;
  /** 이번에 에이전트가 값을 넣은 칸들의 id */
  filled: string[];
};

/**
 * 수정 메시지를 순서대로 적용하고 결과 전체를 다시 검사한다(설계 5.3). 하나라도 틀리면 `SurfaceError` 이고 받은 카드는 그대로다.
 * 이번에 `root` 에서 빠진 옛 부품은 버린다 — 남기면 보이지 않는 부품이 상한을 채운다
 */
export function applySurfaceMessages(
  current: SurfaceState,
  messages: readonly SurfaceUpdateMessage[],
): SurfaceChange {
  if (messages.length === 0) fail("고칠 것이 없습니다");
  if (messages.length > SURFACE_LIMITS.updates)
    fail(`한 번에 ${SURFACE_LIMITS.updates}개까지 고칠 수 있습니다`);
  const byId = new Map(current.components.map((c) => [c.id, c]));
  const written = new Set<string>();
  const paths: string[] = [];
  let dataModel = JSON.parse(JSON.stringify(current.dataModel)) as DataModel;
  for (const [i, m] of messages.entries()) {
    const target =
      "updateComponents" in m
        ? m.updateComponents
        : "updateDataModel" in m
          ? m.updateDataModel
          : m.deleteSurface;
    if (target.surfaceId !== current.surfaceId) fail(`\`${target.surfaceId}\` 는 고치려는 카드가 아닙니다`);
    if ("deleteSurface" in m) {
      if (i !== messages.length - 1) fail("deleteSurface 뒤에는 아무것도 쓸 수 없습니다");
      return { surface: null, componentsChanged: true, filled: [] };
    }
    if ("updateDataModel" in m) {
      // 받은 메시지의 객체를 카드에 그대로 걸지 않는다 — 뒤 메시지가 그 안을 고친다
      const value: unknown = JSON.parse(JSON.stringify(m.updateDataModel.value ?? null));
      dataModel = setPointer(dataModel, m.updateDataModel.path, value);
      paths.push(m.updateDataModel.path);
      continue;
    }
    for (const c of m.updateComponents.components) {
      byId.set(c.id, c);
      written.add(c.id);
    }
  }

  const reachable = reachableFrom(byId);
  const components = [...byId.values()].filter((c) => reachable.has(c.id) || written.has(c.id));
  const surface = { surfaceId: current.surfaceId, components, dataModel };
  validateSurface(surface);
  const before = new Map(current.components.map((c) => [c.id, c]));
  const componentsChanged =
    components.length !== current.components.length || components.some((c) => !sameJson(c, before.get(c.id)));
  return { surface, componentsChanged, filled: filledInputs(current, surface, paths) };
}

/** 카드가 `Image`·`File` 로 보이는 첨부의 id 와, 첨부에 없는 주소. 아직 값이 없는 것은 어느 쪽도 아니다 */
export function surfaceAttachments(
  s: Pick<SurfaceState, "components" | "dataModel">,
  attachments: readonly Attachment[],
): { used: Set<string>; missing: string[] } {
  const used = new Set<string>();
  const missing: string[] = [];
  const shown = reachableFrom(new Map(s.components.map((c) => [c.id, c])));
  for (const raw of s.components) {
    const c = shown.has(raw.id) ? readComponent(raw) : undefined;
    if (c?.component !== "Image" && c?.component !== "File") continue;
    const url = resolveValue(c.url, s.dataModel);
    const at = typeof url === "string" ? resolveRef(url, attachments) : undefined;
    if (at?.kind === "attachment") used.add(at.attachment.id);
    else if (at?.kind === "missing") missing.push(url as string);
  }
  return { used, missing };
}
