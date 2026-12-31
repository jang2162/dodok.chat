import { z } from "zod";
import { isReservedItemId } from "../components";

/** 카드마다 저장된다 — 바꾸면 저장된 카드를 못 그린다(설계 5.1) */
export const CATALOG_ID = "dodok.chat:chat/v1";
export const A2UI_VERSION = "1.0";

/** 설계 5.1 의 상한. 쓰는 자리에서만 건다 — 읽을 때 걸면 상한을 줄인 날 저장된 카드가 사라진다 */
export const SURFACE_LIMITS = {
  components: 100,
  depth: 10,
  /** 부품과 데이터를 합친 JSON 의 UTF-8 바이트 */
  bytes: 32 * 1024,
  /** 버튼이 보내는 값(`context` 와 `userMessage`)을 푼 JSON 의 UTF-8 바이트 — DB 와 에이전트에게 가는 글에 그대로 실린다 */
  actionBytes: 8 * 1024,
  /** `Checklist`·`KeyValue` 의 항목 */
  items: 50,
  /** `Table` */
  tableColumns: 8,
  tableRows: 100,
  cellText: 500,
  /** `Chart` — 줄의 수는 `tableRows` 와 같다 */
  chartSeries: 4,
  /** 도구가 받는 Express 글의 UTF-8 바이트. 변환 전에 잰다 */
  expressBytes: 16 * 1024,
  /** 한 번에 보내는 수정 메시지 */
  updates: 20,
  /** 카드 하나의 수정 간격 */
  updateIntervalMs: 1000,
  componentIdLength: 200,
  /** 데이터와 Express 글의 중첩 — 이보다 깊으면 재귀로 읽는 쪽이 멈춘다 */
  nesting: 50,
  /** 입력 칸 */
  inputs: 20,
  shortText: 200,
  longText: 2000,
  options: 25,
  checks: 5,
  /** 한 사람이 폼 하나를 보내는 횟수 — 에이전트가 새 버튼을 거듭 내도 실행이 끝없이 이어지지 않게 */
  sendsPerMin: 5,
} as const;

/** 버튼의 id — 상호작용 기록(`component_interactions.item_id`)이 받는 모양보다 좁다 */
const BUTTON_ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
export const isButtonId = (id: string): boolean => BUTTON_ID_RE.test(id) && !isReservedItemId(id);

/** 규격의 ComponentId(UAX #31) */
const COMPONENT_ID_RE = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;
export const ComponentId = z.string().max(SURFACE_LIMITS.componentIdLength).regex(COMPONENT_ID_RE);

export const DataBinding = z.strictObject({ "@path": z.string() });
export type DataBinding = z.infer<typeof DataBinding>;

/** 글자나 데이터 경로. 1단계의 함수는 값이 없는 `openUrl` 뿐이라 함수 호출은 받지 않는다 */
export const DynamicString = z.union([z.string(), DataBinding]);
export type DynamicString = z.infer<typeof DynamicString>;
export const DynamicNumber = z.union([z.number(), DataBinding]);
export type DynamicNumber = z.infer<typeof DynamicNumber>;
export const DynamicValue = z.unknown();

/** 입력 칸의 값은 데이터 경로에만 둔다 — 글자 그대로면 사람이 쓴 것을 실을 자리가 없다 */
const boundTo = () => z.strictObject({ "@path": z.string() }, "`$/경로` 여야 합니다");
const BoundString = boundTo();
const BoundBoolean = boundTo();
const BoundStringList = boundTo();

const checkArgs = <T extends z.ZodRawShape>(shape: T) => z.strictObject({ value: DataBinding, ...shape });
/** 상한과 하한이 모두 없으면 늘 통과하는 검사다. 변환기는 문구를 앞에 쓰면 뒤의 숫자를 오류 없이 버린다 */
const bounded = (n: z.ZodNumber, example: string) =>
  checkArgs({ min: n.optional(), max: n.optional() }).refine(
    (a) => a.min !== undefined || a.max !== undefined,
    `하한이나 상한이 없습니다. 숫자를 먼저 쓰세요: ${example}`,
  );
export const InputCheck = z.strictObject({
  condition: z.discriminatedUnion("@call", [
    z.strictObject({ "@call": z.literal("required"), args: checkArgs({}) }),
    z.strictObject({ "@call": z.literal("length"), args: bounded(z.int().min(0), '?length(2, 5, "문구")') }),
    z.strictObject({ "@call": z.literal("numeric"), args: bounded(z.number(), '?numeric(1, 12, "문구")') }),
  ]),
  message: z.string().max(200).optional(),
});
export type InputCheck = z.infer<typeof InputCheck>;
export const CHECK_NAMES = ["required", "length", "numeric"] as const;
const checks = { "@checks": z.array(InputCheck).max(SURFACE_LIMITS.checks).optional() };
const ChoiceOption = z.strictObject({ label: DynamicString, value: z.string().min(1).max(200) });

const Child = z.string();
const ChildList = z.array(Child);

export const CHECKLIST_STATES = ["pending", "running", "done", "failed"] as const;
export type ChecklistState = (typeof CHECKLIST_STATES)[number];

export const OpenUrlCall = z.strictObject({
  "@call": z.literal("openUrl"),
  args: z.strictObject({ url: DynamicString }),
});
export const SurfaceButtonAction = z.union([
  z.strictObject({
    event: z.strictObject({
      name: z.string().min(1).max(100),
      userMessage: DynamicString.optional(),
      context: z.record(z.string(), DynamicValue).optional(),
    }),
  }),
  z.strictObject({ functionCall: OpenUrlCall }),
]);
export type SurfaceButtonAction = z.infer<typeof SurfaceButtonAction>;

const JUSTIFY = ["start", "center", "end", "spaceBetween", "spaceAround", "spaceEvenly", "stretch"] as const;
const ALIGN = ["start", "center", "end", "stretch"] as const;

/**
 * 부품의 속성(설계 5.1). 순서가 곧 Express 의 위치 인자 순서라 가운데에 끼워 넣지 않는다.
 * `items` 는 규격의 DynamicValue 라 여기서 모양을 보지 않는다 — 데이터까지 푼 값을 `validateSurface` 가 본다
 */
const PROPS = {
  Text: { text: DynamicString, variant: z.enum(["caption", "body"]).optional() },
  Column: { children: ChildList, justify: z.enum(JUSTIFY).optional(), align: z.enum(ALIGN).optional() },
  Row: { children: ChildList, justify: z.enum(JUSTIFY).optional(), align: z.enum(ALIGN).optional() },
  Card: { child: Child },
  Divider: { axis: z.enum(["horizontal", "vertical"]).optional() },
  Button: {
    child: Child,
    variant: z.enum(["default", "primary", "borderless", "danger"]).optional(),
    action: SurfaceButtonAction,
  },
  Progress: { label: DynamicString, value: DynamicNumber, max: DynamicNumber },
  Checklist: { items: DynamicValue },
  KeyValue: { items: DynamicValue },
  // 줄은 배열이다 — 한글 100행 8열을 객체로 쓰면 19.0KB 라 Express 글의 상한에 걸린다(배열은 14.5KB)
  Table: {
    label: DynamicString,
    columns: z.array(DynamicString).min(1).max(SURFACE_LIMITS.tableColumns),
    rows: DynamicValue,
    total: DynamicValue.optional(),
  },
  Image: { url: DynamicString, description: DynamicString },
  // 이름과 크기는 첨부의 것을 쓴다 — 에이전트가 적으면 실제와 다른 이름을 보일 수 있다
  File: { url: DynamicString },
  Chart: {
    label: DynamicString,
    type: z.enum(["bar", "line", "share"]),
    columns: z.array(DynamicString).min(1).max(SURFACE_LIMITS.tableColumns),
    rows: DynamicValue,
    target: DynamicValue.optional(),
  },
  TextField: {
    label: DynamicString,
    value: BoundString,
    placeholder: DynamicString.optional(),
    variant: z.enum(["shortText", "longText", "number"]).optional(),
    ...checks,
  },
  CheckBox: { label: DynamicString, value: BoundBoolean, ...checks },
  ChoicePicker: {
    label: DynamicString,
    options: z.array(ChoiceOption).min(1).max(SURFACE_LIMITS.options),
    value: BoundStringList,
    variant: z.enum(["mutuallyExclusive", "multipleSelection"]).optional(),
    ...checks,
  },
  DateTimeInput: {
    label: DynamicString,
    value: BoundString,
    enableDate: z.boolean().optional(),
    enableTime: z.boolean().optional(),
    min: DynamicString.optional(),
    max: DynamicString.optional(),
    ...checks,
  },
} as const;

/** 사람이 채우는 부품 — 폼을 받는다고 알린 서버에만 보낸다 */
export const INPUT_COMPONENT_NAMES = ["TextField", "CheckBox", "ChoicePicker", "DateTimeInput"] as const;
export type InputComponentName = (typeof INPUT_COMPONENT_NAMES)[number];
export const isInputName = (name: string): name is InputComponentName =>
  INPUT_COMPONENT_NAMES.some((n) => n === name);

/** 표, 첨부, 차트 — 받는다고 알린 서버에만 보낸다 */
export const MEDIA_COMPONENT_NAMES = ["Table", "Image", "File", "Chart"] as const;
const isMediaName = (name: string) => MEDIA_COMPONENT_NAMES.some((n) => n === name);

export type SurfaceComponentName = keyof typeof PROPS;
export const SURFACE_COMPONENT_NAMES = Object.keys(PROPS) as SurfaceComponentName[];
export const isSurfaceComponentName = (name: string): name is SurfaceComponentName =>
  Object.hasOwn(PROPS, name);

type PropsOf<K extends SurfaceComponentName> = z.infer<z.ZodObject<(typeof PROPS)[K]>>;
export type SurfaceComponentOf<K extends SurfaceComponentName> = { id: string; component: K } & PropsOf<K>;
/** 카탈로그에 있는 부품 하나 */
export type SurfaceComponent = { [K in SurfaceComponentName]: SurfaceComponentOf<K> }[SurfaceComponentName];

/** 저장된 부품 — 이름을 모르거나 속성이 틀려도 읽는다. 그리는 쪽이 `readComponent` 로 가른다 */
export const StoredSurfaceComponent = z.looseObject({ id: z.string(), component: z.string() });
export type StoredSurfaceComponent = z.infer<typeof StoredSurfaceComponent>;

const writeSchemas = Object.fromEntries(
  SURFACE_COMPONENT_NAMES.map((name) => [
    name,
    z.strictObject({ id: ComponentId, component: z.literal(name), ...PROPS[name] }),
  ]),
) as unknown as Record<SurfaceComponentName, z.ZodType<SurfaceComponent>>;

/** 읽기 — 모르는 속성은 버리고, 뒤에 생긴 `variant` 같은 값은 기본 모양으로 그린다 */
const readSchemas = Object.fromEntries(
  SURFACE_COMPONENT_NAMES.map((name) => [
    name,
    z.object({
      id: z.string(),
      component: z.literal(name),
      ...Object.fromEntries(
        Object.entries(PROPS[name]).map(([key, schema]) => [
          key,
          schema instanceof z.ZodOptional ? schema.catch(undefined) : schema,
        ]),
      ),
    }),
  ]),
) as unknown as Record<SurfaceComponentName, z.ZodType<SurfaceComponent>>;

/** 쓰는 자리의 검사 — 모르는 속성도 거절한다 */
export function parseComponent(c: StoredSurfaceComponent & { component: SurfaceComponentName }) {
  return writeSchemas[c.component].safeParse(c);
}

/** 저장된 부품을 그릴 모양으로. 모르는 부품이나 못 그릴 값이면 undefined */
export function readComponent(c: StoredSurfaceComponent): SurfaceComponent | undefined {
  if (!isSurfaceComponentName(c.component)) return undefined;
  const r = readSchemas[c.component].safeParse(c);
  return r.success ? r.data : undefined;
}

/** 부품이 가리키는 자식들. 못 읽는 부품은 자식이 없다 */
export function childrenOf(c: StoredSurfaceComponent): readonly string[] {
  const known = readComponent(c);
  switch (known?.component) {
    case "Column":
    case "Row":
      return known.children;
    case "Card":
    case "Button":
      return [known.child];
    default:
      return [];
  }
}

/** 규격의 공용 타입과 이름이 같은 것 — 카탈로그 JSON 은 모양을 풀어 쓰지 않고 `$ref` 로 가리킨다 */
const COMMON_REFS = new Map<z.core.$ZodType, string>([
  [DynamicString, "DynamicString"],
  [DynamicNumber, "DynamicNumber"],
  [DynamicValue, "DynamicValue"],
  [BoundString, "DynamicString"],
  [BoundBoolean, "DynamicBoolean"],
  [BoundStringList, "DynamicStringList"],
  [Child, "Child"],
  [ChildList, "ChildList"],
  [SurfaceButtonAction, "Action"],
]);
const commonRef = (name: string) => ({ $ref: `common_types.json#/$defs/${name}` });

function propertySchema(schema: z.core.$ZodType): Record<string, unknown> {
  const inner = schema instanceof z.ZodOptional ? schema.unwrap() : schema;
  const ref = COMMON_REFS.get(inner);
  if (ref !== undefined) return commonRef(ref);
  // 변환기는 `{label, value}` 의 배열인 것을 보고 글만 적은 선택지(`["A", "B"]`)를 풀어 준다
  if (inner instanceof z.ZodArray && inner.element === ChoiceOption)
    return {
      type: "array",
      items: {
        type: "object",
        properties: { label: commonRef("DynamicString"), value: { type: "string" } },
        required: ["label", "value"],
      },
    };
  const { $schema: _, ...json } = z.toJSONSchema(inner) as Record<string, unknown>;
  return json;
}

/** 부품의 속성들. 검사(`@checks`)는 이름이 아니라 `?required()` 꼴로 쓰므로 속성으로 알리지 않는다 */
const propsOf = (name: SurfaceComponentName) =>
  (Object.entries(PROPS[name]) as [string, z.core.$ZodType][]).filter(([key]) => key !== "@checks");

/** 모델에게 주는 부품 목록 — `Text(text, variant?: caption|body)`. 카탈로그에서 만들어 설명과 변환기가 어긋나지 않게 한다 */
export function surfaceSignatures(kind: "display" | "input" = "display"): string {
  // 표와 첨부, 차트는 예시가 인자의 순서를 보여 준다
  const kindOf = (name: string) => (isInputName(name) ? "input" : isMediaName(name) ? "media" : "display");
  return SURFACE_COMPONENT_NAMES.filter((name) => kindOf(name) === kind)
    .map((name) => {
      const args = propsOf(name).map(([key, schema]) => {
        if (!(schema instanceof z.ZodOptional)) return key;
        const inner = schema.unwrap();
        // 배치의 값은 많고 틀려도 오류가 알려 준다 — 매 실행에 싣지 않는다
        const values = inner instanceof z.ZodEnum && key !== "justify" ? `: ${inner.options.join("|")}` : "";
        return `${key}?${values}`;
      });
      return `${name}(${args.join(", ")})`;
    })
    .join(", ");
}

/** 위 스키마로 만든 A2UI 카탈로그 JSON. 변환기가 읽는다 */
export function surfaceCatalogJson(): Record<string, unknown> {
  const components = Object.fromEntries(
    SURFACE_COMPONENT_NAMES.map((name) => {
      const props = propsOf(name);
      return [
        name,
        {
          type: "object",
          allOf: [
            commonRef("ComponentCommon"),
            ...(isInputName(name) ? [commonRef("Checkable")] : []),
            {
              type: "object",
              properties: {
                component: { const: name },
                ...Object.fromEntries(props.map(([key, schema]) => [key, propertySchema(schema)])),
              },
              required: [
                "component",
                ...props.filter(([, schema]) => !(schema instanceof z.ZodOptional)).map(([key]) => key),
              ],
            },
          ],
          unevaluatedProperties: false,
        },
      ];
    }),
  );
  const functions = {
    openUrl: {
      type: "object",
      properties: {
        "@call": { const: "openUrl" },
        args: {
          type: "object",
          properties: { url: commonRef("DynamicString") },
          required: ["url"],
          additionalProperties: false,
        },
      },
      required: ["@call", "args"],
      returnType: "void",
      requiresUserActivation: true,
    },
    ...Object.fromEntries(
      CHECK_NAMES.map((name) => {
        const type = name === "length" ? "integer" : "number";
        const bounds = name === "required" ? {} : { min: { type }, max: { type } };
        return [
          name,
          {
            type: "object",
            properties: {
              "@call": { const: name },
              args: {
                type: "object",
                properties: { value: commonRef("DynamicValue"), ...bounds },
                required: ["value"],
                additionalProperties: false,
              },
            },
            required: ["@call", "args"],
            returnType: "boolean",
          },
        ];
      }),
    ),
  };
  const refs = (kind: string, of: object) => ({
    oneOf: Object.keys(of).map((name) => ({ $ref: `#/${kind}/${name}` })),
  });
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: "https://dodok.chat/catalogs/chat/v1/catalog.json",
    protocolVersion: A2UI_VERSION,
    catalogId: CATALOG_ID,
    components,
    functions,
    $defs: { anyComponent: refs("components", components), anyFunction: refs("functions", functions) },
  };
}
