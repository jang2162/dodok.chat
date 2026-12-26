/**
 * 0.3.0 으로 옮길 때 파일을 조직의 폴더로 잇는 것(src/sqlite-import/files.ts). 0.1.0 의 표본에는 첨부, 사진, Gateway 신원이 모두 있다
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config";
import { migratePg } from "../src/db/pg-migrate";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { copyS3Blobs, createS3BlobStore } from "../src/modules/attachments/s3-store";
import { attachmentsPrefixOf } from "../src/org-files";
import { createRelocator } from "../src/sqlite-import/files";
import { importState } from "../src/sqlite-import/import";
import { SqliteSource } from "../src/sqlite-import/source";
import { bootTestApp, login } from "./helpers/app";
import { adminUrlOf, newDatabaseUrl } from "./helpers/db";
import { testEnv } from "./helpers/env";
import { MEMORY_S3_CONFIG, memoryS3 } from "./helpers/memory-s3";
import { createTemplate, type TestDb } from "./helpers/pg";
import { openPg } from "../src/db/pg";

const link = vi.hoisted(() => ({ fail: undefined as string | undefined }));
vi.mock("node:fs", async (real) => {
  const actual = await real<typeof import("node:fs")>();
  return {
    ...actual,
    linkSync: (from: string, to: string) => {
      if (link.fail) throw Object.assign(new Error(link.fail), { code: link.fail });
      actual.linkSync(from, to);
    },
  };
});

const FIXTURE = resolve(import.meta.dirname, "fixtures/0.1.0/clean");
const ORG = `orgs/${DEFAULT_ORG_ID}`;
const dirs: string[] = [];
const dbs: TestDb[] = [];
let template: Awaited<ReturnType<typeof createTemplate>>;
beforeAll(async () => void (template = await createTemplate()));
afterAll(() => template.drop());
afterEach(async () => {
  link.fail = undefined;
  for (const db of dbs.splice(0)) await db.drop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), "dodok-files-test-"));
  dirs.push(dir);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}
const configOf = (dir: string, extra: Record<string, string | undefined> = {}) =>
  loadConfig({
    ...testEnv,
    DODOK_ATTACHMENTS_DIR: undefined,
    DODOK_DB_PATH: undefined,
    DODOK_DATA_DIR: dir,
    ...extra,
  });

/** 폴더 아래의 파일 — 상대 경로와 내용의 해시 */
function tree(dir: string, except = /^orgs\//): Record<string, string> {
  if (!fs.existsSync(dir)) return {};
  return Object.fromEntries(
    (fs.readdirSync(dir, { recursive: true }) as string[])
      .filter((p) => fs.statSync(join(dir, p)).isFile() && !except.test(p))
      .sort()
      .map((p) => [
        p,
        createHash("sha256")
          .update(fs.readFileSync(join(dir, p)))
          .digest("hex"),
      ]),
  );
}
const NONE = /^$/;

async function migrate(dir: string, extra?: Record<string, string>, free?: () => number) {
  const db = await template.clone();
  dbs.push(db);
  const config = configOf(dir, extra);
  const lines: string[] = [];
  const run = () =>
    migratePg(
      db.pg,
      { sqliteFile: config.dbPath, files: createRelocator(config, DEFAULT_ORG_ID, free) },
      (l) => lines.push(l),
    );
  return { db, config, lines, run };
}

describe("옮길 때의 파일", () => {
  it("첨부와 사진은 같은 파일로 잇고 Gateway 폴더는 복사한다. 옛것은 그대로다", async () => {
    const dir = dataDir();
    const before = tree(dir);
    await (await migrate(dir)).run();
    const after = tree(dir);
    delete after["sqlite-import.json"];
    expect(after).toEqual(before);
    const moved = tree(join(dir, ORG), NONE);
    const kept = Object.entries(before).filter(([p]) => /^(attachments|avatars|gateways)\//.test(p));
    expect(kept.length).toBeGreaterThan(5);
    expect(moved).toEqual(Object.fromEntries(kept));
    for (const [p] of kept) {
      const same = fs.statSync(join(dir, p)).ino === fs.statSync(join(dir, ORG, p)).ino;
      expect(same, p).toBe(!p.startsWith("gateways/"));
    }
    const device = Object.keys(moved).find((p) => p.startsWith("gateways/")) as string;
    expect(fs.statSync(join(dir, ORG, device)).mode & 0o777).toBe(0o600);
  });

  it.each(["EXDEV", "EPERM"])("링크를 걸 수 없으면(%s) 복사한다", async (code) => {
    const dir = dataDir();
    link.fail = code;
    await (await migrate(dir)).run();
    const moved = tree(join(dir, ORG), NONE);
    expect(Object.keys(moved).some((p) => p.endsWith(".tmp"))).toBe(false);
    for (const [p, hash] of Object.entries(tree(dir)))
      if (/^(attachments|avatars)\//.test(p)) expect(moved[p]).toBe(hash);
  });

  it("복사할 자리가 모자라면 DB 까지 되돌리고 얼마가 필요한지 말한다", async () => {
    const dir = dataDir();
    link.fail = "EXDEV";
    const { db, config, run } = await migrate(dir, {}, () => 1024);
    await expect(run()).rejects.toThrow(
      /첨부를 복사할 디스크 공간이 부족합니다[\s\S]*이전 버전의 데이터는 그대로/,
    );
    expect(await importState(db.pg, config.dbPath)).toBe("pending");
    expect((await db.pg.pool.query("SELECT count(*)::int AS n FROM public.messages")).rows[0].n).toBe(0);
  });

  it("SQLite 사본을 만들 자리가 모자라면 열기 전에 멈춘다", async () => {
    const dir = dataDir();
    const before = tree(dir);
    await expect(SqliteSource.open(join(dir, "dodok.sqlite"), () => 1024)).rejects.toThrow(
      /디스크 공간이 부족합니다/,
    );
    expect(tree(dir)).toEqual(before);
  });

  it("원본에도 없던 파일은 알리고 이어 간다", async () => {
    const dir = dataDir();
    const gone = Object.keys(tree(join(dir, "attachments"), NONE))[0] as string;
    fs.rmSync(join(dir, "attachments", gone));
    const { lines, run } = await migrate(dir);
    await run();
    expect(lines.find((l) => l.startsWith("주의"))).toContain(gone.slice(3));
  });

  it("다시 옮길 때는 옛 서버가 그사이 갱신한 Gateway 토큰을 다시 가져온다", async () => {
    const dir = dataDir();
    const { run } = await migrate(dir);
    await run();
    const device = Object.keys(tree(join(dir, "gateways"), NONE))[0] as string;
    fs.writeFileSync(join(dir, "gateways", device), "갱신한 것");
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(join(dir, "dodok.sqlite"));
    db.exec("UPDATE channels SET topic = '더 쓴 것'");
    db.close();
    await run();
    expect(fs.readFileSync(join(dir, ORG, "gateways", device), "utf8")).toBe("갱신한 것");
  });

  it("첨부 폴더를 따로 둔 서버 — 그 폴더의 조직 아래로 잇는다", async () => {
    const dir = dataDir();
    const blobs = join(dir, "blobs");
    fs.renameSync(join(dir, "attachments"), blobs);
    const before = tree(blobs, NONE);
    await (await migrate(dir, { DODOK_ATTACHMENTS_DIR: blobs })).run();
    expect(tree(join(blobs, ORG, "attachments"), NONE)).toEqual(before);
    expect(tree(blobs)).toEqual(before);
  });

  it("옮긴 서버가 첨부와 사진을 내려 주고, 부팅 청소가 아무것도 지우지 않는다", async () => {
    const dir = dataDir();
    const url = await newDatabaseUrl();
    const admin = openPg({ url: adminUrlOf(url), poolMax: 2 }, { limits: false });
    const config = configOf(dir);
    await migratePg(admin, { sqliteFile: config.dbPath, files: createRelocator(config, DEFAULT_ORG_ID) });
    const rows = await admin.pool.query<{ id: string; sha256: string }>(
      "SELECT DISTINCT a.id, sha256 FROM public.attachments a JOIN public.channels c ON c.id = a.channel_id WHERE message_id IS NOT NULL AND c.kind = 'channel'",
    );
    const avatar = await admin.pool.query<{ u: string }>(
      "SELECT avatar_url AS u FROM public.users WHERE avatar_url IS NOT NULL",
    );
    await admin.close();
    const before = tree(dir, NONE);
    const app = await bootTestApp(
      {
        DATABASE_URL: url,
        DATABASE_POOL_MAX: "4",
        DODOK_DATA_DIR: dir,
        DODOK_DB_PATH: config.dbPath,
        DODOK_ATTACHMENTS_DIR: dir,
      },
      { avatarsDir: join(dir, ORG, "avatars"), attachmentSweepIntervalMs: 10 },
      { gateway: false },
    );
    const { headers } = await login(app);
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const { id, sha256 } of rows.rows) {
      const res = await app.fastify.inject({ method: "GET", url: `/api/v1/attachments/${id}`, headers });
      expect(res.statusCode).toBe(200);
      expect(createHash("sha256").update(res.rawPayload).digest("hex")).toBe(sha256);
    }
    const photo = await app.fastify.inject({ method: "GET", url: avatar.rows[0]?.u as string, headers });
    expect(photo.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    await app.close();
    expect(tree(dir, NONE)).toEqual(before);
  });
});

describe("S3 의 첨부", () => {
  const cfg = { ...MEMORY_S3_CONFIG, prefix: "내 봇/" };
  const sha = (n: number) => createHash("sha256").update(String(n)).digest("hex");
  const key = (s: string) => `${s.slice(0, 2)}/${s}`;

  it("새 키로 복사하고 옛 객체를 남긴다. 다시 부르면 더 복사하지 않는다", async () => {
    const s3 = memoryS3();
    const shas = Array.from({ length: 30 }, (_, i) => sha(i));
    for (const s of shas)
      s3.objects.set(`내 봇/${key(s)}`, { bytes: Buffer.from(s), lastModified: new Date(0) });
    const to = attachmentsPrefixOf(cfg.prefix, DEFAULT_ORG_ID);
    expect(await copyS3Blobs(cfg, to, [...shas, sha(99)], s3.client)).toEqual({
      copied: 30,
      missing: [sha(99)],
    });
    expect(s3.objects.size).toBe(60);
    for (const s of shas) expect(s3.objects.get(to + key(s))?.bytes).toEqual(Buffer.from(s));
    expect((await copyS3Blobs(cfg, to, shas, s3.client)).copied).toBe(0);
  });

  it("되돌린 0.2.0 의 정리는 새 키를 보지 않고, 새 서버의 정리는 옛 키를 보지 않는다", async () => {
    const s3 = memoryS3();
    const to = attachmentsPrefixOf(cfg.prefix, DEFAULT_ORG_ID);
    s3.objects.set(`내 봇/${key(sha(1))}`, { bytes: Buffer.from("옛"), lastModified: new Date(0) });
    s3.objects.set(to + key(sha(2)), { bytes: Buffer.from("새"), lastModified: new Date(0) });
    const seen = async (prefix: string) => {
      const out: string[] = [];
      for await (const e of createS3BlobStore({ ...cfg, prefix }, s3.client).list()) out.push(e.sha);
      return out;
    };
    expect(await seen(cfg.prefix)).toEqual([sha(1)]);
    expect(await seen(to)).toEqual([sha(2)]);
  });
});
