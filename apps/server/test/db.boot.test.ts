import { MigrationPendingError } from "@sillplate/db";
import { v7 as uuidv7 } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, AppDeps } from "../src/app";
import { one, sole } from "../src/db/client";
import { openPg } from "../src/db/pg";
import { ServerLockError } from "../src/db/server-lock";
import { opsEvents, workspaces } from "../src/db/schema";
import { bootTestApp, login, TEST_OWNER_PASSWORD } from "./helpers/app";
import { adminUrlOf, newDatabaseUrl, rawSql, watchQueries } from "./helpers/db";
import { seedOwner } from "./helpers/owner";
import { connectWire, waitFor } from "./helpers/wire";

const apps: App[] = [];
const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const app of apps.splice(0)) await app.close();
});
const boot = async (url: string, deps: AppDeps = {}) => {
  const app = await bootTestApp({ DATABASE_URL: url, DATABASE_POOL_MAX: "4" }, deps);
  apps.push(app);
  return app;
};

/** 소유자가 있는 새 DB */
const urlWithOwner = async (): Promise<string> => {
  const url = await newDatabaseUrl();
  await seedOwner(adminUrlOf(url)!, { password: TEST_OWNER_PASSWORD });
  return url;
};

/** 이 DB 의 서버 잠금을 쥔 연결들 */
const lockHolders = async (app: App): Promise<number[]> =>
  (
    await rawSql<{ pid: number }>(
      app.db,
      `SELECT l.pid FROM pg_locks l JOIN pg_database d ON d.oid = l.database
       WHERE l.locktype = 'advisory' AND l.granted AND d.datname = current_database()`,
    )
  ).map((r) => r.pid);

/** 서버가 쥔 잠금의 연결을 DB 가 끊는다 — DB 가 다시 뜬 것과 같다 */
const cutLock = (app: App) =>
  rawSql(
    app.db,
    `SELECT pg_terminate_backend(l.pid) FROM pg_locks l JOIN pg_database d ON d.oid = l.database
     WHERE l.locktype = 'advisory' AND l.granted AND d.datname = current_database()`,
  );

describe("부팅", () => {
  it("쓰기 전에 served_at 을 적는다 — 뒤집히면 새 글이 있는데도 비우고 다시 옮길 수 있다", async () => {
    const url = await newDatabaseUrl();
    const seen = watchQueries();
    closers.push(seen.restore);
    await boot(url);
    const at = (re: RegExp) => seen.texts.findIndex((t) => re.test(t));
    const served = at(/UPDATE public\.sqlite_import SET served_at/);
    const written = seen.texts.findIndex(
      (t) => /^\s*(insert into|update|delete from)/i.test(t) && !/public\.sqlite_import/.test(t),
    );
    expect(served).toBeGreaterThanOrEqual(0);
    expect(written).toBeGreaterThan(served);
  });

  it("옮기지 않은 DB 로는 뜨지 않고 할 일을 말한다", async () => {
    const url = await newDatabaseUrl();
    const app = await boot(url);
    await rawSql(app.db, "DELETE FROM drizzle.__drizzle_migrations");
    await app.close();
    await expect(boot(url)).rejects.toThrow(MigrationPendingError);
  });

  it("같은 DB 로 두 번째 서버는 뜨지 않는다. 앞의 것이 내려가면 뜬다", async () => {
    const url = await newDatabaseUrl();
    const first = await boot(url);
    await expect(boot(url, { serverLockWaitMs: 0 })).rejects.toThrow(ServerLockError);
    const waiting = boot(url, { serverLockWaitMs: 10_000 });
    await first.close();
    await waiting;
  });
});

describe("DB 가 끊겼을 때", () => {
  it("연결이 모두 끊겨도 다시 붙어 이어 돌고, 잠금도 다시 잡는다", async () => {
    const url = await urlWithOwner();
    const lost = vi.fn();
    const app = await boot(url, { onServerLockLost: lost });
    const { headers } = await login(app);
    const [before] = await lockHolders(app);
    expect(before).toBeDefined();
    await rawSql(
      app.db,
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
    );
    await vi.waitFor(
      async () =>
        expect(
          (await app.fastify.inject({ method: "GET", url: "/api/v1/auth/me", headers })).statusCode,
        ).toBe(200),
      { timeout: 5_000 },
    );
    // 요청은 잠금보다 먼저 돌아온다. 옛 연결이 치워지고 이 서버가 다시 묻기 전에 다른 서버를 띄우면 그 서버가 잠금을 가져간다
    await vi.waitFor(
      async () => {
        const holders = await lockHolders(app);
        expect(holders).toHaveLength(1);
        expect(holders[0]).not.toBe(before);
      },
      { timeout: 5_000 },
    );
    // 한 번만 띄운다. 떠 버리면 여기서 실패하고, 그 앱은 afterEach 가 닫는다
    await expect(boot(url, { serverLockWaitMs: 0 })).rejects.toThrow(ServerLockError);
    expect(lost).not.toHaveBeenCalled();
  });

  it("끊긴 사이 다른 서버가 잡았으면 스스로 내려간다", async () => {
    const url = await newDatabaseUrl();
    const lost = vi.fn();
    const app = await boot(url, { onServerLockLost: lost });
    const other = openPg({ url, poolMax: 1 });
    closers.push(() => other.close());
    // 다른 서버가 줄 서 있다가 끊기는 순간 잡는다
    const client = await other.pool.connect();
    closers.unshift(() => client.release());
    const taken = client.query("SELECT pg_advisory_lock(hashtextextended('dodok-server:serve', 0))");
    await cutLock(app);
    await taken;
    await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce(), { timeout: 5_000 });
  });
});

describe("저장과 알림", () => {
  it("저장하지 못한 일은 알리지 않고, 답도 500 이다", async () => {
    const app = await boot(await urlWithOwner());
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    const { cookie: token, headers } = await login(app);
    const socket = await connectWire(app, token);
    closers.push(() => socket.close());
    // 커밋할 때에야 거절한다
    await rawSql(
      app.db,
      `CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`,
    );
    await rawSql(
      app.db,
      "CREATE CONSTRAINT TRIGGER boom AFTER INSERT ON channels DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.name = 'bad') EXECUTE FUNCTION boom()",
    );
    const seen: string[] = [];
    socket.on("channel.created", (p) => void seen.push(p.channel.name));
    const create = (name: string) =>
      app.fastify.inject({ method: "POST", url: "/api/v1/channels", headers, payload: { name } });
    expect((await create("bad")).statusCode).toBe(500);
    const good = waitFor(socket, "channel.created");
    expect((await create("good")).statusCode).toBe(201);
    await good;
    expect(seen).toEqual(["good"]);
  });
});

describe("PostgreSQL 이 다르게 다루는 값", () => {
  it("모양이 틀린 ID 는 500 이 아니라 없는 것이다", async () => {
    const app = await boot(await urlWithOwner());
    const { headers } = await login(app);
    for (const id of ["nope", "'", uuidv7().toUpperCase()])
      for (const path of ["channels", "conversations", "runs", "files"])
        expect(
          (
            await app.fastify.inject({
              method: "GET",
              url: `/api/v1/${path}/${encodeURIComponent(id)}`,
              headers,
            })
          ).statusCode,
          `${path}/${id}`,
        ).toBeLessThan(500);
  });

  it("글자와 JSON 의 NUL 과 짝 없는 서로게이트는 바꿔서 저장한다", async () => {
    const app = await boot(await newDatabaseUrl());
    await app.db.update(workspaces).set({ name: "앞\0뒤\ud83d" });
    expect((await one(app.db.select().from(workspaces)))?.name).toBe("앞\uFFFD뒤\uFFFD");
    const row = {
      id: uuidv7(),
      kind: "run_failed",
      key: "k",
      severity: "warn",
      detail: { text: "가\0나", 글자그대로: "\\u0000" },
      firstAt: new Date(),
      lastAt: new Date(),
    } as const;
    const saved = await sole(app.db.insert(opsEvents).values(row).returning());
    expect(saved.detail).toEqual({ text: "가\uFFFD나", 글자그대로: "\\u0000" });
  });
});
