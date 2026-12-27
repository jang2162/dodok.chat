import { DrizzleQueryError } from "drizzle-orm";

type DbFailure = Error & {
  code: string;
  severity: string;
  table?: string;
  column?: string;
  constraint?: string;
};

/** 오류에 붙은 것 가운데 이름이나 번호. DB 의 나머지(`detail`, `where`, `internalQuery` 등)에는 행의 값이 들어 있다 */
const DB_NAMES = ["severity", "code", "schema", "table", "column", "constraint", "routine"];

/** PostgreSQL 이 낸 오류인가. 다섯 글자 코드만 보면 `EPERM` 같은 파일 오류가 섞인다 */
export const isDbFailure = (err: unknown): err is DbFailure => {
  const e = err as Partial<DbFailure> | undefined;
  return err instanceof Error && typeof e?.severity === "string" && /^[0-9A-Z]{5}$/.test(e.code ?? "");
};

const names = (err: DbFailure, sep: string): string =>
  [err.code, err.table, err.column, err.constraint].filter(Boolean).join(sep);

/** 문구에 값이 섞이는 오류인가 — 값이 틀림(22), 제약 위반(23), 질의를 감싼 Drizzle 의 오류, 본문 조각을 싣는 `JSON.parse` 의 오류 */
const spills = (err: Error): boolean =>
  err instanceof DrizzleQueryError ||
  err instanceof SyntaxError ||
  (isDbFailure(err) && /^2[23]/.test(err.code));

/** 연결하지 못한 오류인가. 문구와 속성에 호스트와 포트가 있다. 이름 하나가 주소 여럿이면 묶어서 온다 */
const unreached = (err: unknown): err is Error & { code?: string } =>
  err instanceof AggregateError
    ? err.errors.some(unreached)
    : err instanceof Error &&
      ["connect", "getaddrinfo"].includes((err as NodeJS.ErrnoException).syscall ?? "");

/** 이미 값을 뺀 것. 다시 부르면 그대로 돌려준다 */
const safe = new WeakSet<Error>();

/** 이 오류와 그 안의 오류들. 감싼 것(cause), 묶은 것(AggregateError), 다른 이름으로 붙인 것을 모두 본다 */
function chain(err: Error, found = new Set<Error>()): Set<Error> {
  if (found.has(err) || safe.has(err)) return found;
  found.add(err);
  const inner = [err.cause, ...Object.values(err), ...(err instanceof AggregateError ? err.errors : [])];
  for (const e of inner) if (e instanceof Error) chain(e, found);
  return found;
}

/**
 * 로그에 남길 오류. DB 의 오류는 넣던 값(글 본문, 토큰 해시, 이메일)을 문구와 속성에 싣는다. 코드, 이름, 문장, 스택만 남기고 뺀다. 받은
 * 오류는 고치지 않는다. 뺄 것이 없으면 받은 그대로다. 로거와 콘솔에 오류를 글자로 풀어 넘기기 전에 부른다
 */
export function withoutValues(err: Error): Error {
  const all = [...chain(err)];
  if (!all.some((e) => spills(e) || isDbFailure(e))) return err;
  // 감싼 쪽의 문구가 안쪽의 것을 옮겨 적는 일이 있다. 긴 것부터 지워야 짧은 것이 긴 것의 일부만 지우지 않는다
  const hidden = all
    .flatMap((e) => [spills(e) ? e.message : undefined, (e as { detail?: unknown }).detail])
    .filter((t): t is string => typeof t === "string" && t !== "")
    .toSorted((a, b) => b.length - a.length);
  const done = new Map<Error, Error>();

  const messageOf = (e: Error): string => {
    if (e instanceof DrizzleQueryError) {
      const why = isDbFailure(e.cause)
        ? names(e.cause, " ")
        : e.cause && messageOf(withoutDbAddress(e.cause));
      return `query failed (${why ?? "unknown"}): ${e.query}`;
    }
    if (e instanceof SyntaxError) return "syntax error";
    if (isDbFailure(e) && spills(e)) return `DB error ${names(e, " ")}`;
    return hidden.reduce((text, h) => text.replaceAll(h, "…"), e.message);
  };
  const clean = (e: Error): Error => {
    const before = safe.has(e) ? e : done.get(e);
    if (before) return before;
    const message = messageOf(e);
    const out = Object.setPrototypeOf(new Error(message), Object.getPrototypeOf(e)) as Error;
    done.set(e, out);
    safe.add(out);
    // 문구가 여러 줄일 수 있어 그 뒤부터 스택의 줄만 고른다
    const stack = e.stack ?? "";
    const at = stack.indexOf(e.message);
    const frames = (at < 0 ? stack : stack.slice(at + e.message.length)).split("\n");
    out.stack = [`${e.name}: ${message}`, ...frames.filter((l) => /^\s+at /.test(l))].join("\n");
    if (e instanceof DrizzleQueryError) return out; // 까닭은 문구에 있다
    for (const [key, value] of Object.entries(e))
      if (!isDbFailure(e) || DB_NAMES.includes(key))
        Object.assign(out, { [key]: value instanceof Error ? clean(value) : value });
    if (e.cause instanceof Error)
      Object.defineProperty(out, "cause", { value: clean(e.cause), configurable: true });
    if (e instanceof AggregateError)
      Object.defineProperty(out, "errors", {
        value: e.errors.map((x: unknown) => (x instanceof Error ? clean(x) : x)),
      });
    return out;
  };
  return clean(err);
}

/** DB 만 다루는 자리의 오류. 연결하지 못했으면 DB 의 주소까지 뺀다. 다른 자리(Gateway, S3)에서는 주소가 까닭이라 두고 {@link withoutValues} 를 쓴다 */
export const withoutDbAddress = (err: Error): Error =>
  unreached(err)
    ? new Error(`DB에 연결하지 못했습니다(${err.code ?? "알 수 없는 오류"})`)
    : withoutValues(err);

/** 명령줄에 내는 한 줄. DB 의 오류는 코드와 이름만 */
export function briefOf(err: unknown): string {
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  if (isDbFailure(cause))
    return `DB 오류 ${[cause.code, cause.table, cause.constraint].filter(Boolean).join(" · ")}`;
  return cause instanceof Error ? withoutDbAddress(cause).message : String(cause);
}
