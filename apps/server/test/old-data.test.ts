/**
 * 0.3.0 앞의 데이터를 지우는 것(src/old-data.ts)과 `dodok-server old-data`. 되돌릴 수 없으므로 어디서 꺼져도 서버가 뜨고, 다시 부르면 남은
 * 것을 마저 지우고, 지우면 안 되는 상태에서는 아무것도 건드리지 않는지 본다
 */
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { OpsStatus } from "@dodok/shared";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { loadConfig, type ServerConfig } from "../src/config";
import { runDbCommand } from "../src/db-cli";
import { createOrgDb } from "../src/db/client";
import { openPg } from "../src/db/pg";
import { migratePg } from "../src/db/pg-migrate";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { assertRemovable, partsOf, removeOldData, scanOldData, watchOldData } from "../src/old-data";
import { createRelocator } from "../src/sqlite-import/files";
import { markServed } from "../src/sqlite-import/import";
import { bootTestApp, login, TEST_OWNER_PASSWORD } from "./helpers/app";
import { adminUrlOf, newDatabaseUrl } from "./helpers/db";
import { ownerUses } from "./helpers/owner";
import { testEnv } from "./helpers/env";
import { dropLogins } from "../scripts/drop-logins.mjs";

const FIXTURES = resolve(import.meta.dirname, "fixtures/0.1.0");
const ORG = `orgs/${DEFAULT_ORG_ID}`;

const dirs: string[] = [];
let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const list = (dir: string): string[] =>
  (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((p) => fs.statSync(join(dir, p)).isFile())
    .toSorted();
const tree = (dir: string): Record<string, string> =>
  Object.fromEntries(
    list(dir).map((p) => [
      p,
      createHash("sha256")
        .update(fs.readFileSync(join(dir, p)))
        .digest("hex"),
    ]),
  );

type Old = { dir: string; url: string; env: Record<string, string | undefined>; config: ServerConfig };

/** 0.3.0 앞의 자료를 옮기고 새 서버가 한 번 뜬 폴더. 백업도 하나씩 있다 */
async function moved(
  kind: "clean" | "killed" = "clean",
  opts: { attachmentsDir?: string; served?: boolean; backup?: boolean } = {},
): Promise<Old> {
  const dir = fs.mkdtempSync(join(tmpdir(), "dodok-old-data-"));
  dirs.push(dir);
  fs.cpSync(join(FIXTURES, kind), dir, { recursive: true });
  dropLogins(join(dir, "dodok.sqlite"));
  // killed 에는 DB 만 있다. 같은 자료라 첨부와 사진은 clean 의 것이 맞는다
  for (const files of ["attachments", "avatars", "gateways"])
    fs.cpSync(join(FIXTURES, "clean", files), join(dir, files), { recursive: true });
  const attachmentsDir = opts.attachmentsDir && join(dir, opts.attachmentsDir);
  if (attachmentsDir) fs.renameSync(join(dir, "attachments"), attachmentsDir);
  const url = await newDatabaseUrl();
  const env = {
    ...testEnv,
    DATABASE_URL: url,
    DATABASE_POOL_MAX: "4",
    DODOK_DATA_DIR: dir,
    DODOK_DB_PATH: undefined,
    DODOK_ATTACHMENTS_DIR: attachmentsDir,
  };
  const config = loadConfig(env);
  const admin = openPg({ url: adminUrlOf(url), poolMax: 2 }, { limits: false });
  await migratePg(admin, { sqliteFile: config.dbPath, files: createRelocator(config, DEFAULT_ORG_ID) });
  await ownerUses(admin.pool, TEST_OWNER_PASSWORD);
  if (opts.served !== false) await markServed(admin);
  await admin.close();
  const backups = join(dir, "backups");
  fs.mkdirSync(join(backups, "2026-01-01T00-00-00-000Z/gateways/g1"), { recursive: true });
  fs.writeFileSync(join(backups, "2026-01-01T00-00-00-000Z/dodok.sqlite"), "옛 백업");
  fs.writeFileSync(join(backups, "2026-01-01T00-00-00-000Z/gateways/g1/device.json"), "{}");
  if (opts.backup !== false) {
    fs.mkdirSync(join(backups, "오늘"), { recursive: true });
    fs.writeFileSync(join(backups, "오늘/dodok.dump"), "PGDMP 뒤의 내용");
  }
  return { dir, url, env, config };
}

const command = async (old: Old, ...args: string[]) => {
  const out: string[] = [];
  const code = await runDbCommand(["old-data", ...args], old.env, {
    out: (l) => out.push(l),
    err: (l) => out.push(l),
  });
  return { code, text: out.join("\n") };
};

/** 서버를 띄워 로그인하고 첨부와 사진이 열리는지 본 뒤 끈다 */
async function serves(old: Old, see: (status: OpsStatus) => void = () => {}): Promise<void> {
  app = await bootTestApp(
    {
      DATABASE_URL: old.url,
      DATABASE_POOL_MAX: "4",
      DODOK_DATA_DIR: old.dir,
      DODOK_DB_PATH: old.config.dbPath,
      DODOK_ATTACHMENTS_DIR: old.config.DODOK_ATTACHMENTS_DIR ?? old.dir,
    },
    { avatarsDir: join(old.dir, ORG, "avatars") },
    { gateway: false },
  );
  const { headers } = await login(app);
  const files = await app.fastify.inject({ url: "/api/v1/orgs/default/attachments", headers });
  const ids = (files.json().items as { attachment: { id: string } }[]).map((f) => f.attachment.id);
  expect(ids.length).toBeGreaterThan(0);
  for (const id of ids) {
    const res = await app.fastify.inject({ url: `/api/v1/orgs/default/attachments/${id}`, headers });
    expect(res.statusCode).toBe(200);
  }
  await vi.waitFor(async () => {
    const res = await app?.fastify.inject({ url: "/api/v1/orgs/default/ops/status", headers });
    see(OpsStatus.parse(res?.json()));
  });
  await app.close();
  app = undefined;
}

describe("지우지 않는다", () => {
  const unchanged = async (old: Old, say: string | RegExp, ...flags: string[]) => {
    const before = tree(old.dir);
    for (const args of [["check"], ["remove", "--yes", ...flags]]) {
      const { code, text } = await command(old, ...args);
      expect(code, text).toBe(1);
      expect(text).toMatch(say);
      expect(tree(old.dir)).toEqual(before);
    }
  };

  it("--yes 가 없으면 지울 것과 크기만 보인다. 모르는 깃발은 명령으로 치지 않는다", async () => {
    const old = await moved();
    const before = tree(old.dir);
    for (const flags of [[], ["--with-backups"]]) {
      const { code, text } = await command(old, "remove", ...flags);
      expect(code).toBe(1);
      expect(text).toContain("아무것도 삭제하지 않았습니다");
      expect(text).toContain("dodok.sqlite");
    }
    const check = await command(old, "check");
    expect(check).toMatchObject({ code: 0, text: expect.stringContaining("삭제할 수 있습니다") });
    for (const bad of [["--yse"], ["--yes", "--all"], ["yes"]])
      expect((await command(old, "remove", ...bad)).code).toBeUndefined();
    expect(tree(old.dir)).toEqual(before);
  });

  it("24시간 안의 백업이 없거나, 있어도 덤프가 아니면", async () => {
    const old = await moved("clean", { backup: false });
    await unchanged(old, /24시간 안에 만든 백업이 없습니다/);
    const dump = join(old.dir, "backups/오늘/dodok.dump");
    fs.mkdirSync(join(dump, ".."));
    fs.writeFileSync(dump, "");
    await unchanged(old, /백업이 없습니다/);
    fs.writeFileSync(dump, "PGDMP");
    fs.utimesSync(dump, new Date(Date.now() - 25 * 3600_000), new Date(Date.now() - 25 * 3600_000));
    await unchanged(old, /백업이 없습니다/);
  });

  it("옮긴 뒤 새 서버가 뜬 적이 없으면", async () => {
    await unchanged(await moved("clean", { served: false }), /새 버전의 서버를 시작한 적이 없습니다/);
  });

  it("옮긴 뒤에 SQLite 가 바뀌었으면", async () => {
    const old = await moved();
    const sqlite = new Database(old.config.dbPath);
    sqlite.prepare("UPDATE messages SET body_md = '되돌린 서버의 글' WHERE seq = 1").run();
    sqlite.close();
    await unchanged(old, /모두 변경됐습니다/);
  });

  it("다른 DB 를 가리키면 — 가져온 기록이 없다", async () => {
    const old = await moved();
    const other = { ...old, env: { ...old.env, DATABASE_URL: await newDatabaseUrl() } };
    await unchanged(other, /가져온 기록이 없습니다/);
  });

  it("DB 가 가리키는 첨부, 사진, 기기 정보가 새 자리에 없으면", async () => {
    const old = await moved();
    for (const [what, where] of [
      ["첨부", "attachments"],
      ["사진", "avatars"],
      ["Gateway의 기기 정보", "gateways"],
    ] as const) {
      const at = join(old.dir, ORG, where);
      fs.renameSync(at, `${at}.away`);
      await unchanged(old, new RegExp(`새 위치에 없는 ${what} \\d+개`));
      fs.renameSync(`${at}.away`, at);
    }
    // 있어도 크기가 다르면 온전하지 않다
    const blob = list(join(old.dir, ORG, "attachments"))[0]!;
    const path = join(old.dir, ORG, "attachments", blob);
    const bytes = fs.readFileSync(path);
    fs.rmSync(path);
    fs.writeFileSync(path, bytes.subarray(1));
    await unchanged(old, /새 위치에 없는 첨부 1개/);
  });

  it("지우다 멈춘 뒤 SQLite 가 새로 생겼으면", async () => {
    const old = await moved();
    fs.copyFileSync(old.config.dbPath, `${old.config.dbPath}.removing`);
    await unchanged(old, /삭제하다 멈춘 뒤 SQLite 파일이 새로 생겼습니다/);
  });
});

describe("지운다", () => {
  it("옛것만 지우고 새 자리와 표지와 0.2.x 백업은 남긴다. 서버는 그대로 뜬다", async () => {
    const old = await moved();
    const before = tree(old.dir);
    const { code, text } = await command(old, "remove", "--yes");
    expect(code, text).toBe(0);
    expect(text).toContain("남은 것:\n0.2.x의 백업");
    const kept = Object.entries(before).filter(([p]) => /^(orgs|backups)\/|^sqlite-import\.json$/.test(p));
    expect(tree(old.dir)).toEqual(Object.fromEntries(kept));
    for (const gone of ["attachments", "avatars", "gateways"])
      expect(fs.existsSync(join(old.dir, gone))).toBe(false);
    await serves(old);
    // 백업까지 — 이번에는 그것만 남아 있다
    expect(await command(old, "remove", "--yes", "--with-backups")).toMatchObject({
      code: 0,
      text: expect.stringContaining("모두 삭제했습니다"),
    });
    expect(fs.readdirSync(join(old.dir, "backups"))).toEqual(["오늘"]);
    expect(await command(old, "check")).toEqual({ code: 0, text: "이전 버전의 데이터가 없습니다." });
  });

  it("첨부 폴더를 따로 둔 서버 — 그 아래의 새 첨부와 모르는 파일은 건드리지 않는다", async () => {
    const old = await moved("clean", { attachmentsDir: "blobs" });
    const fresh = tree(join(old.dir, "blobs", ORG));
    expect(Object.keys(fresh).length).toBeGreaterThan(0);
    const shard = fs.readdirSync(join(old.dir, "blobs")).find((n) => n !== "orgs")!;
    fs.writeFileSync(join(old.dir, "blobs", shard, "메모.txt"), "사람이 둔 것");
    fs.mkdirSync(join(old.dir, "blobs/사진첩"));
    fs.writeFileSync(join(old.dir, "blobs/사진첩/a.png"), "사람이 둔 것");
    expect((await command(old, "remove", "--yes")).code).toBe(0);
    expect(tree(join(old.dir, "blobs", ORG))).toEqual(fresh);
    expect(list(join(old.dir, "blobs")).filter((p) => !p.startsWith("orgs/"))).toEqual(
      [`${shard}/메모.txt`, "사진첩/a.png"].toSorted(),
    );
    await serves(old);
  });

  it("S3 를 쓰는 서버에 남은 로컬 첨부는 지울 것에 넣지 않는다", async () => {
    const old = await moved();
    const s3 = { ...old.config, attachmentsStorage: "s3" as const };
    expect((await scanOldData(s3)).attachments.paths).toEqual([]);
    expect((await scanOldData(old.config)).attachments.paths.length).toBeGreaterThan(0);
  });

  const STEPS = ["rename", "extras", "gateways", "attachments", "avatars", "backup", "done"] as const;
  for (const kind of ["clean", "killed"] as const)
    it.each(STEPS)(`${kind} — 「%s」 뒤에 꺼져도 서버가 뜨고, 다시 부르면 마저 지운다`, async (at) => {
      const old = await moved(kind);
      const scan = await scanOldData(old.config);
      expect(() =>
        removeOldData(old.config, scan, {
          backups: true,
          step: (done) => {
            if (done === at) throw new Error("꺼짐");
          },
        }),
      ).toThrow("꺼짐");
      await serves(old);
      const left = await command(old, "check");
      expect(left.code, left.text).toBe(0);
      // 끝나기 전에는 남은 것이 있다고 알린다
      expect(left.text.includes("데이터가 없습니다")).toBe(at === "done");
      expect((await command(old, "remove", "--yes", "--with-backups")).code).toBe(0);
      expect(partsOf(await scanOldData(old.config))).toEqual([]);
      expect(list(old.dir).some((p) => p.includes("dodok.sqlite"))).toBe(false);
      await serves(old);
    });

  it("곁의 파일부터 지우다 꺼진 폴더에서는 서버가 뜨지 않는다 — 그래서 본파일의 이름을 먼저 바꾼다", async () => {
    const old = await moved("killed");
    fs.rmSync(`${old.config.dbPath}-wal`);
    await expect(serves(old)).rejects.toThrow(/변경됐습니다/);
  });
});

describe("알리기", () => {
  it("운영 상태에 크기를 싣고, 다 지우면 싣지 않는다", async () => {
    const old = await moved();
    const warned: unknown[][] = [];
    const watch = watchOldData({
      config: old.config,
      logger: { warn: (...args: unknown[]) => void warned.push(args) },
      intervalMs: 20,
    });
    await watch.ready;
    const scan = await scanOldData(old.config);
    expect(watch.current()).toEqual({ bytes: partsOf(scan).reduce((n, p) => n + p.bytes, 0) });
    removeOldData(old.config, scan, { backups: true });
    await vi.waitFor(() => expect(watch.current()).toBeUndefined());
    watch.close();
    // 재는 것은 여러 번이어도 로그는 뜰 때 한 줄이다
    expect(warned).toHaveLength(1);

    await serves(old, (status) => expect(status.oldData).toBeUndefined());
  });

  it("남은 것이 있는 서버의 GET /ops/status", async () => {
    const old = await moved();
    await serves(old, (status) => expect(status.oldData?.bytes).toBeGreaterThan(0));
  });
});

describe("크기", () => {
  let pg: ReturnType<typeof openPg>;
  let old: Old;
  beforeAll(async () => {
    old = await moved();
    dirs.length = 0;
    pg = openPg(old.config.database);
  });
  afterAll(async () => {
    await pg.close();
    fs.rmSync(old.dir, { recursive: true, force: true });
  });
  it("새 자리와 같은 파일인 첨부는 세지 않는다", async () => {
    const scan = await scanOldData(old.config);
    expect(scan.attachments).toMatchObject({ bytes: 0 });
    expect(scan.sqlite.bytes).toBe(fs.statSync(old.config.dbPath).size);
    await assertRemovable({ pg, db: createOrgDb(pg, DEFAULT_ORG_ID), config: old.config }, scan);
  });
});
