import { PreparedQuery } from "drizzle-orm/better-sqlite3";

const { setImmediate: realSetImmediate } = globalThis;
let slow = false;

/**
 * 질의의 답이 한 박자 늦게 오게 한다 — 서버 밖의 DB 처럼. better-sqlite3 는 그 자리에서 답해 `await` 사이에 다른 요청이 끼는 일이
 * 거의 없고, 그래서 겹침 시험이 틀린 코드도 통과시킨다. 켜져 있는 동안은 시험이 직접 하는 질의도 기다려야 한다
 */
const proto = PreparedQuery.prototype as unknown as Record<
  "run" | "all" | "get",
  (this: unknown, ...args: unknown[]) => unknown
>;
for (const name of ["run", "all", "get"] as const) {
  const real = proto[name];
  proto[name] = function (...args) {
    const answer = real.apply(this, args);
    return slow ? new Promise((resolve) => realSetImmediate(() => resolve(answer))) : answer;
  };
}

export function slowQueries(on: boolean): void {
  slow = on;
}
