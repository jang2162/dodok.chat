import { mkdtempSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { createOrgDb } from "../src/db/client";
import { openPg } from "../src/db/pg";
import { session } from "../src/db/schema";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { createLogger } from "../src/logger";
import { briefOf, withoutValues } from "../src/safe-error";
import { newDatabaseUrl } from "./helpers/db";
import { testEnv } from "./helpers/env";

const SECRET = "고객의 글 원문";
const failed = async (work: () => PromiseLike<unknown>): Promise<Error> => {
  try {
    await work();
  } catch (err) {
    return err as Error;
  }
  throw new Error("실패해야 하는 질의가 성공했다");
};
const everything = (err: Error): string =>
  JSON.stringify([err.message, (err as { detail?: string }).detail, String(err.cause)]);

describe("DB 의 오류에서 행의 값을 뺀다", () => {
  /** 22P02 는 문구에, 23514 는 detail 에 값이 있다. 하나만 보면 다른 자리로 새는 것을 놓친다 */
  const errors: Record<string, Error> = {};
  beforeAll(async () => {
    const pg = openPg({ url: await newDatabaseUrl(), poolMax: 2 });
    const client = await pg.pool.connect();
    try {
      await client.query(`CREATE TEMP TABLE t (v text CONSTRAINT t_v CHECK (v NOT LIKE '고객%'))`);
      const d = drizzle(client);
      errors["22P02"] = await failed(() => client.query(`SELECT $1::int`, [`${SECRET}\n    at 둘째 줄`]));
      errors["23514"] = await failed(() => client.query("INSERT INTO t VALUES ($1)", [SECRET]));
      errors["22P02 drizzle"] = await failed(() => d.execute(sql`SELECT ${SECRET}::int`));
      errors["23514 drizzle"] = await failed(() => d.execute(sql`INSERT INTO t VALUES (${SECRET})`));
    } finally {
      client.release();
      await pg.close();
    }
    for (const err of Object.values(errors)) expect(everything(err)).toContain(SECRET);
  });

  const cases = ["22P02", "23514", "22P02 drizzle", "23514 drizzle"];
  it.each(cases)("%s — 어떻게 실어도 로그에 값이 없고 코드와 스택은 남는다", (name) => {
    const err = errors[name]!;
    const lines: string[] = [];
    const log = createLogger("trace", { write: (line: string) => void lines.push(line) });
    log.error({ err }, "그대로");
    log.error(err);
    log.error({ err: new Error("감쌈", { cause: err }), cause: err }, "원인으로");
    log.error({ err: new Error(`옮겨 적음: ${err.message}`, { cause: err }) }, "문구로");
    log.error({ err: new AggregateError([err], "묶음") }, "묶어서");
    log.error({ err: Object.assign(new Error("붙임"), { original: err }) }, "속성으로");
    log.child({ mod: "x" }).error({ err }, "딸린 로거로");
    log.error({ err });
    log.error({ recordError: err, err }, "다른 이름으로");
    expect(lines).toHaveLength(9);
    for (const line of lines) {
      expect(line).not.toContain("고객");
      expect(line).not.toContain("둘째 줄");
      expect(line).toContain(name.slice(0, 5));
      expect(line).toMatch(/\\n\s+at /);
    }
    if (name === "23514")
      expect(JSON.parse(lines[0]!).err).toMatchObject({ code: "23514", constraint: "t_v", table: "t" });
  });

  it.each(cases)("%s — 콘솔에 내는 것에도 없다", (name) => {
    const err = errors[name]!;
    expect(briefOf(err)).toMatch(new RegExp(`^DB 오류 ${name.slice(0, 5)}`));
    const plain = withoutValues(new Error("시작 실패", { cause: err }));
    expect(everything(plain) + String((plain.cause as Error).stack)).not.toContain("고객");
  });

  it("받은 오류는 고치지 않고, 뺄 것이 없으면 그대로 돌려준다", () => {
    const err = errors["23514"]!;
    withoutValues(err);
    expect(everything(err)).toContain(SECRET);
    const file = Object.assign(new Error("EPERM: operation not permitted, open '/data/x'"), {
      code: "EPERM",
    });
    expect(withoutValues(file)).toBe(file);
    expect(briefOf(file)).toBe(file.message);
  });
});

it("DB 에 연결하지 못한 까닭에 주소가 없다 — 묶인 것도, Drizzle 이 감싼 것도", () => {
  const one = Object.assign(new Error("connect ECONNREFUSED 10.9.8.7:5432"), {
    code: "ECONNREFUSED",
    syscall: "connect",
    address: "10.9.8.7",
    port: 5432,
  });
  const many = Object.assign(new AggregateError([one], ""), { code: "ECONNREFUSED" });
  for (const err of [one, many]) {
    expect(briefOf(err)).toBe("DB에 연결하지 못했습니다(ECONNREFUSED)");
    const wrapped = withoutValues(new DrizzleQueryError("select 1", [], err));
    expect(wrapped.message).toBe("query failed (DB에 연결하지 못했습니다(ECONNREFUSED)): select 1");
  }
  // Gateway 나 S3 에 연결하지 못한 것은 주소가 까닭이다
  expect(withoutValues(one)).toBe(one);
});

it("저장한 JSON 이 깨졌을 때 그 조각을 남기지 않는다", async () => {
  const err = await failed(async () => JSON.parse(`${SECRET} 뒷부분`));
  expect(err.message).toContain("고객");
  expect(withoutValues(err).message).toBe("syntax error");
});

it("구역의 질의가 거절당해도, 저장할 때 거절당해도 값이 없다", async () => {
  const pg = openPg({ url: await newDatabaseUrl(), poolMax: 2 });
  try {
    const db = createOrgDb(pg, DEFAULT_ORG_ID);
    const query = await failed(() => db.section(async () => await db.execute(sql`SELECT ${SECRET}::int`)));
    // 커밋은 Drizzle 을 지나지 않아 DB 의 오류가 그대로 온다
    const commit = await failed(() =>
      db.section(async () => {
        await db.execute(
          sql`CREATE TEMP TABLE t (v text UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP`,
        );
        await db.execute(sql`INSERT INTO t VALUES (${SECRET}), (${SECRET})`);
      }),
    );
    expect(commit).toMatchObject({ code: "23505" });
    for (const err of [query, commit]) {
      expect(everything(err)).toContain(SECRET);
      expect(everything(withoutValues(err))).not.toContain("고객");
    }
  } finally {
    await pg.close();
  }
});

it("Better Auth 가 문구로 넘긴 질의 오류에 세션 토큰이 없다", async () => {
  const pg = openPg({ url: await newDatabaseUrl(), poolMax: 2 });
  const lines: string[] = [];
  try {
    const log = createLogger("trace", { write: (line: string) => void lines.push(line) });
    const db = createOrgDb(pg, DEFAULT_ORG_ID);
    const auth = createAuth(db, { AUTH_SECRET: "x".repeat(32), PUBLIC_URL: "http://127.0.0.1:3000" }, log);
    const err = await failed(() =>
      db.login
        .select()
        .from(session)
        .where(sql`token = ${SECRET}::int`),
    );
    (await auth.$context).logger.error(err.message);
  } finally {
    await pg.close();
  }
  expect(lines.join("")).toContain("better-auth: Failed query:");
  expect(lines.join("")).not.toContain("고객");
});

describe("DB 에 붙지 못한 서버", () => {
  const serve = (databaseUrl: string, command: string[]) =>
    new Promise<{ code: number | null; output: string }>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", ...command], {
        cwd: join(import.meta.dirname, ".."),
        env: {
          PATH: process.env.PATH,
          ...testEnv,
          DODOK_DATA_DIR: mkdtempSync(join(tmpdir(), "dodok-log-")),
          DATABASE_URL: databaseUrl,
        },
      });
      let output = "";
      child.stdout.on("data", (d) => (output += d));
      child.stderr.on("data", (d) => (output += d));
      child.on("close", (code) => resolve({ code, output }));
    });

  it("까닭은 말하고 비밀번호와 DB 주소는 내지 않는다", async () => {
    const wrong = new URL(await newDatabaseUrl());
    wrong.password = "p4ss-not-logged";
    const urls = [
      wrong.href,
      "postgres://dodok_app:p4ss-not-logged@127.0.0.1:1/dodok",
      "postgres://dodok_app:p4ss-not-logged@127.0.0.1:port/dodok",
      "postgres://dodok_app:p4ss-not-logged@host-not-logged.invalid/dodok",
      "postgres://dodok_app:p4ss-not-logged@localhost:1/dodok?host=/not-logged",
    ];
    const cases = urls.flatMap((url, i) =>
      [[], ["migrate"], ["grant-app-login", "x"]].map((command) => ({
        url,
        command,
        name: `${i} ${command.join(" ")}`,
      })),
    );
    const runs: { code: number | null; output: string; name: string }[] = [];
    // 프로세스마다 소스를 다시 옮겨 CPU 를 쓴다 — 한꺼번에 띄우면 코어가 적은 CI 에서 서로 늦춘다
    for (let i = 0; i < cases.length; i += 4)
      runs.push(
        ...(await Promise.all(
          cases.slice(i, i + 4).map(async (c) => ({ ...(await serve(c.url, c.command)), name: c.name })),
        )),
      );
    expect(runs).toHaveLength(15);
    for (const { code, output, name } of runs) {
      expect(code, name).toBe(1);
      expect(output.length, name).toBeGreaterThan(0);
      expect(output, name).not.toContain("not-logged");
      expect(output, name).not.toContain("postgres://");
      expect(output, name).not.toContain("127.0.0.1");
      for (const secret of [testEnv.LOCAL_AUTH_TOKEN, testEnv.AUTH_SECRET])
        expect(output, name).not.toContain(secret);
    }
  }, 120_000);
});
