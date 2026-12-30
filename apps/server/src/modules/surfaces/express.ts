import {
  A2uiCompilationError,
  CatalogConfig,
  ExpressCompiler,
  ExpressCompilerError,
  ExpressMissingRequiredPropertyError,
  ExpressSyntaxError,
  ExpressUndefinedRootError,
  ExpressUnknownComponentError,
  ExpressUnknownFunctionError,
  ExpressUnknownPropertyError,
  InMemoryCatalogProvider,
} from "@a2ui/agent";
import {
  BUTTON_ID_MESSAGE,
  CHECK_NAMES,
  CreateSurfaceMessage,
  EXPRESS_LITERALS,
  isInputName,
  isSurfaceComponentName,
  SURFACE_COMPONENT_NAMES,
  SURFACE_LIMITS,
  SURFACE_TOO_BIG_MESSAGE,
  surfaceCatalogJson,
  SurfaceError,
  SurfaceUpdateMessage,
  utf8Bytes,
  validateSurface,
} from "@dodok/shared";

/**
 * A2UI Express 글 → A2UI JSON. `@a2ui/agent` 는 이 파일에서만 부른다(A2UI 스펙 5.8). 결과는 믿지 않고 shared 의 스키마로 다시 검사한다.
 *
 * 공식 처리기(`A2uiGenerator`)가 아니라 그 안의 `ExpressCompiler` 를 바로 쓴다. 처리기는 읽지 못한 줄을 오류 없이 버려(나머지만 적용된다)
 * 「하나라도 틀리면 모두 버린다」 를 지킬 수 없고, `root` 에서 부품을 빼는 수정도 거절한다. 그래서 변환기의 상태도 두지 않는다 — 저장된
 * 카드와 맞는지는 `applySurfaceMessages` 가 본다
 */
const compiler = new ExpressCompiler(
  new CatalogConfig(new InMemoryCatalogProvider(surfaceCatalogJson()).load()).catalog,
);

type Statement = ReturnType<ExpressCompiler["parseStatements"]>[number];
/** 변환기의 AST 값 — 글자, 숫자, 배열이거나 `kind` 가 있는 마디 */
type Ast = unknown;
type AstNode = {
  kind: string;
  name?: string;
  path?: string;
  args?: Ast[];
  kwargs?: object;
  entries?: object;
};
const isNode = (v: Ast): v is AstNode => typeof v === "object" && v !== null && "kind" in v;

function fail(message: string): never {
  throw new SurfaceError(message);
}

const NUMBERS = /(?<![\w$/])[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/g;

/** 태그와 코드 펜스를 벗긴다 — 모델이 둘러 쓰기 쉽다 */
const unwrap = (code: string): string =>
  code
    .trim()
    .replace(/^```\w*\n([\s\S]*)\n```$/, "$1")
    .trim()
    .replace(/^<a2ui>([\s\S]*)<\/a2ui>$/, "$1");

/**
 * 변환기가 오류 없이 줄을 버리게 하는 것들을 먼저 거절한다: 스택이 넘칠 만큼 깊은 중첩, 범위를 넘는 숫자, 글 가운데의 태그.
 * 글자와 주석 안은 보지 않는다. 줄 번호를 쓸 수 있게 줄바꿈은 남긴다
 */
function mask(source: string): string {
  const masked = source.replace(EXPRESS_LITERALS, (s) => s.replace(/[^\n]/g, " "));
  if (/<\/?a2ui/i.test(masked)) fail("`<a2ui>` 는 글의 처음과 끝에만 쓸 수 있습니다");
  let depth = 0;
  for (const ch of masked) {
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    if (depth > SURFACE_LIMITS.nesting) fail(`괄호가 너무 깊습니다(최대 ${SURFACE_LIMITS.nesting}단계)`);
  }
  for (const [n] of masked.matchAll(NUMBERS))
    if (!Number.isFinite(Number(n))) fail(`숫자가 너무 큽니다: ${n.slice(0, 40)}`);
  return masked;
}

/**
 * 변수를 펼친 뒤의 크기(아래로 어림한 글자 수). 변환기는 변수를 쓸 때마다 복사하므로 `a = [b, b]` 를 겹치면 300자 남짓한 글이 1GB 를
 * 넘긴다 — 16KB 상한으로는 막지 못한다. 부품을 담은 변수는 복사하지 않고 id 로 가리킨다
 */
function expandedSize(statements: readonly Statement[]): number {
  const assigned = new Map<string, Ast[]>();
  for (const [type, target, value] of statements) {
    if (type !== "ASSIGN") continue;
    const name = String(target);
    assigned.set(name, [...(assigned.get(name) ?? []), value]);
  }
  const memo = new Map<string, number>();
  const sum = (values: Iterable<Ast>): number => {
    let n = 0;
    for (const v of values) n += size(v);
    return n;
  };
  const sizeOf = (name: string): number => {
    const known = memo.get(name);
    if (known !== undefined) return known;
    memo.set(name, 0); // 자기를 가리키면 변환기가 거절한다
    // 같은 이름에 두 번 할당하면 어느 것이 쓰일지는 변환기가 정한다 — 큰 쪽으로 본다
    const n = Math.max(1, ...(assigned.get(name) ?? []).map((v) => (isComponent(v) ? 1 : size(v))));
    memo.set(name, n);
    return n;
  };
  const isComponent = (v: Ast) => isNode(v) && v.kind === "call" && isSurfaceComponentName(v.name ?? "");
  const size = (v: Ast): number => {
    if (typeof v === "string") return v.length + 1;
    if (Array.isArray(v)) return 1 + sum(v);
    if (!isNode(v)) return 1;
    if (v.kind === "variable") return sizeOf(v.name ?? "");
    return 1 + sum(v.args ?? []) + sum(Object.values(v.kwargs ?? {})) + sum(Object.values(v.entries ?? {}));
  };
  let total = 0;
  for (const [name, values] of assigned) {
    const isPath = name.startsWith("$");
    if (isPath || values.some(isComponent)) total += sum(values);
    // `$/a/9999 = 1` 은 앞의 빈 칸을 모두 채운다
    if (isPath) for (const s of name.split("/")) total += /^\d+$/.test(s) ? Number(s) : 0;
  }
  return total;
}

const INPUT_ID_MESSAGE = "입력 칸은 변수에 할당하세요(예: people = TextField(...))";
/** 변환기는 `?` 가 없으면 오류 없이 검사가 아닌 속성을 만든다 */
const CHECK_MARK_MESSAGE = "검사는 `?` 를 붙여 쓰세요: ?required(), ?length(2, 5), ?numeric(1, 12)";
/** 이름을 붙인 인자는 검사에서만 문법 오류다 */
const NAMED_CHECK_ARG = /\?(?:required|length|numeric)\s*\([^()]*=/;

const EXPECTED = "한 줄은 `이름 = 부품(...)` 이나 `$/경로 = 값` 이어야 합니다";

/** 모델이 고칠 수 있는 글로 바꾼다 — 틀린 이름과 줄 번호를 담는다 */
function describe(err: unknown, masked: string): string {
  const lineOf = (name: string): string => {
    const at = masked.search(new RegExp(`(?<![\\w])${name.replace(/\W/g, "\\$&")}\\s*\\(`));
    return at < 0 ? "" : `${masked.slice(0, at).split("\n").length}번째 줄: `;
  };
  if (err instanceof RangeError) return "변수가 너무 깊게 이어집니다";
  if (!(err instanceof ExpressCompilerError || err instanceof A2uiCompilationError)) throw err;
  const syntax = err instanceof ExpressSyntaxError ? err : err.cause;
  if (syntax instanceof RangeError) return "괄호가 너무 깊습니다";
  if (syntax instanceof ExpressSyntaxError && NAMED_CHECK_ARG.test(masked))
    return `${syntax.line}번째 줄: 검사의 인자는 이름 없이 순서로 쓰세요: ?length(2, 5), ?numeric(1, 12). 하나를 비우려면 _`;
  if (syntax instanceof ExpressSyntaxError)
    return `${syntax.line}번째 줄의 문법이 틀렸습니다: ${syntax.message.replace(/^Syntax error at line \d+:\d+: /, "")}`;
  const unknown =
    err instanceof ExpressUnknownComponentError
      ? err.compName
      : err instanceof ExpressUnknownFunctionError
        ? err.fnName
        : undefined;
  if (unknown !== undefined)
    return `${lineOf(unknown)}\`${unknown}\` 은 없는 부품입니다. 쓸 수 있는 부품: ${SURFACE_COMPONENT_NAMES.join(", ")}. 함수: openUrl, ${CHECK_NAMES.map((n) => `?${n}`).join(", ")}`;
  if (err instanceof ExpressUnknownPropertyError)
    return `${lineOf(err.compName)}\`${err.compName}\` 에 없는 속성입니다: ${err.propName}. 쓸 수 있는 속성: ${err.validProps.join(", ")}`;
  if (err instanceof ExpressMissingRequiredPropertyError)
    return `${lineOf(err.compName)}\`${err.compName}\` 에 빠진 속성이 있습니다: ${err.propName}`;
  if (err instanceof ExpressUndefinedRootError) return `\`root\` 가 없습니다. ${EXPECTED}`;
  return `카드 글을 읽을 수 없습니다: ${err.message}`;
}

type Message = Record<string, unknown> & { createSurface?: Record<string, unknown> };

function compile(code: string, surfaceId: string): Message[] {
  if (utf8Bytes(code) > SURFACE_LIMITS.expressBytes)
    fail(`카드 글은 ${SURFACE_LIMITS.expressBytes / 1024}KB까지입니다`);
  const source = unwrap(code);
  const masked = mask(source);
  let messages: Message[];
  const names = new Set<string>();
  try {
    const statements = compiler.parseStatements(source, true);
    for (const [type, value] of statements) {
      if (type === "ASSIGN") names.add(String(value));
      // 변환기는 할당이 아닌 값을 오류 없이 지나친다
      else if (
        !isNode(value) ||
        value.kind !== "call" ||
        !/^(?:surface|deleteSurface)$/.test(value.name ?? "")
      )
        fail(`할당이 아닌 글이 있습니다. ${EXPECTED}`);
    }
    if (expandedSize(statements) > SURFACE_LIMITS.bytes) fail(SURFACE_TOO_BIG_MESSAGE);
    messages = JSON.parse(JSON.stringify(compiler.compile(source, surfaceId))) as Message[];
  } catch (err) {
    if (err instanceof SurfaceError) throw err;
    return fail(describe(err, masked));
  }
  for (const m of messages) {
    const body = (m.createSurface ?? m.updateComponents) as { components?: unknown } | undefined;
    for (const c of Array.isArray(body?.components) ? (body.components as Record<string, unknown>[]) : []) {
      // 부품 안에 바로 쓴 버튼은 자리로 이름이 붙어, 앞에 부품을 하나 더하면 다른 버튼이 된다
      if (c.component === "Button" && !names.has(String(c.id))) fail(BUTTON_ID_MESSAGE);
      if (!isInputName(String(c.component))) continue;
      if (!names.has(String(c.id))) fail(INPUT_ID_MESSAGE);
      if ("checks" in c) fail(`\`${String(c.id)}\`: ${CHECK_MARK_MESSAGE}`);
    }
  }
  return messages;
}

/** 새 카드. 정책(`metadata`)은 저장하는 쪽이 붙인다. 카드로 받을 수 없으면 `SurfaceError` 이고 문구는 모델이 읽는다 */
export function compileCreate(code: string, surfaceId: string): CreateSurfaceMessage["createSurface"] {
  const messages = compile(code, surfaceId);
  const created = messages.filter((m) => m.createSurface !== undefined);
  const [message] = created;
  if (message?.createSurface === undefined) return fail(`\`root\` 가 없습니다. ${EXPECTED}`);
  if (messages.length > 1) fail("메시지 하나에 카드 하나만 보낼 수 있습니다");
  if (message.createSurface.surfaceId !== surfaceId)
    fail("카드 ID 는 서버가 정합니다. `surface()` 줄을 빼세요");
  if ("sendDataModel" in message.createSurface)
    fail("`sendDataModel` 은 쓸 수 없습니다. 필요한 값을 Event 의 context 에 적으세요");
  const { createSurface } = parse(CreateSurfaceMessage, message);
  validateSurface(createSurface);
  return createSurface;
}

/** 보낸 카드를 고치는 메시지들. 저장된 카드에 맞는지는 `applySurfaceMessages` 가 본다 */
export function compileUpdate(code: string, surfaceId: string): SurfaceUpdateMessage[] {
  return compile(code, surfaceId).map((m) => {
    if (m.createSurface !== undefined)
      fail(
        `이미 보낸 카드입니다. \`root\` 를 바꾸려면 첫 줄에 surface("${surfaceId}", update=true) 를 쓰세요`,
      );
    return parse(SurfaceUpdateMessage, m);
  });
}

function parse<T>(
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const r = schema.safeParse(value);
  return r.success ? r.data : fail("카드에 쓸 수 없는 내용이 있습니다");
}
