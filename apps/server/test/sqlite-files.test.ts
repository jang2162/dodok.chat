/**
 * 0.3.0 으로 옮길 때 파일을 조직의 폴더로 잇는 것(src/sqlite-import/files.ts). 0.1.0 의 표본에는 첨부, 사진, Gateway 신원이 모두 있다
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { loadConfig } from "../src/config";
import { migratePg } from "../src/db/pg-migrate";
import { attachments } from "../src/db/schema";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { createLocalBlobStore } from "../src/modules/attachments/blob-store";
import { createS3BlobStore } from "../src/modules/attachments/s3-store";
import { attachmentsPrefixOf } from "../src/org-files";
import { createRelocator } from "../src/sqlite-import/files";
import { startAdoptingBlobs } from "../src/sqlite-import/adopt-blobs";
import { importState } from "../src/sqlite-import/import";
import { SqliteSource } from "../src/sqlite-import/source";
import { bootTestApp, login, TEST_OWNER_PASSWORD } from "./helpers/app";
import { adminUrlOf, newDatabaseUrl } from "./helpers/db";
import { ownerUses } from "./helpers/owner";
import { testEnv } from "./helpers/env";
import { MEMORY_S3_CONFIG, memoryS3 } from "./helpers/memory-s3";
import { createTemplate, type TestDb } from "./helpers/pg";
import { dropLogins } from "../scripts/drop-logins.mjs";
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
  dropLogins(join(dir, "dodok.sqlite"));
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

/** 폴더 아래의 파일 — 상대 경로와 내용 */
const files = (dir: string): Record<string, Buffer> =>
  Object.fromEntries(
    (fs.readdirSync(dir, { recursive: true }) as string[])
      .filter((p) => fs.statSync(join(dir, p)).isFile())
      .map((p) => [p, fs.readFileSync(join(dir, p))]),
  );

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
    await ownerUses(admin.pool, TEST_OWNER_PASSWORD);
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
    const store = createS3BlobStore({ ...cfg, prefix: to, oldPrefix: cfg.prefix }, s3.client);
    const signal = new AbortController().signal;
    expect(await store.adopt?.([...shas, sha(99)], signal)).toEqual({
      copied: 30,
      missing: [sha(99)],
    });
    expect(s3.objects.size).toBe(60);
    for (const s of shas) expect(s3.objects.get(to + key(s))?.bytes).toEqual(Buffer.from(s));
    expect((await store.adopt?.(shas, signal))?.copied).toBe(0);
  });

  it("복사하기 전에도 옛 자리에서 읽고, 새로 쓰는 것과 지우는 것은 새 자리만 건드린다", async () => {
    const s3 = memoryS3();
    const to = attachmentsPrefixOf(cfg.prefix, DEFAULT_ORG_ID);
    s3.objects.set(`내 봇/${key(sha(1))}`, { bytes: Buffer.from("옛"), lastModified: new Date(0) });
    const store = createS3BlobStore({ ...cfg, prefix: to, oldPrefix: cfg.prefix }, s3.client);
    expect((await store.open(sha(1)))?.size).toBe(Buffer.byteLength("옛"));
    expect(await store.open(sha(2))).toBeUndefined();
    await store.put(sha(3), Buffer.from("새"));
    await store.remove(sha(1));
    expect([...s3.objects.keys()].sort()).toEqual([to + key(sha(3)), `내 봇/${key(sha(1))}`].sort());
  });

  it("migrate 는 S3 에 닿지 못해도 끝나고, 서버가 뜬 뒤에 복사하고, 실패하면 다시 하고, 다 하면 더 부르지 않는다", async () => {
    const dir = dataDir();
    const url = await newDatabaseUrl();
    const s3Env = {
      STORAGE_DRIVER: "s3",
      // 닿지 않는 주소 — migrate 가 부르면 실패한다
      S3_ENDPOINT: "http://127.0.0.1:1",
      S3_REGION: "us-east-1",
      S3_BUCKET: MEMORY_S3_CONFIG.bucket,
      S3_ACCESS_KEY_ID: "id",
      S3_SECRET_ACCESS_KEY: "secret",
      DODOK_S3_PREFIX: "내 봇/",
    };
    const config = configOf(dir, s3Env);
    const admin = openPg({ url: adminUrlOf(url), poolMax: 2 }, { limits: false });
    const lines: string[] = [];
    await migratePg(
      admin,
      { sqliteFile: config.dbPath, files: createRelocator(config, DEFAULT_ORG_ID) },
      (line) => lines.push(line),
    );
    await ownerUses(admin.pool, TEST_OWNER_PASSWORD);
    const { rows } = await admin.pool.query<{ id: string; sha256: string }>(
      "SELECT a.id, sha256 FROM public.attachments a JOIN public.channels c ON c.id = a.channel_id WHERE message_id IS NOT NULL AND c.kind = 'channel'",
    );
    const all = await admin.pool.query<{ n: number }>(
      "SELECT count(DISTINCT sha256)::int AS n FROM public.attachments",
    );
    await admin.close();
    expect(lines.join("\n")).toContain("서버가 시작된 뒤 새 위치로 복사합니다");

    const s3 = memoryS3();
    for (const [path, bytes] of Object.entries(files(join(FIXTURE, "attachments"))))
      s3.objects.set(`내 봇/${path}`, { bytes, lastModified: new Date(0) });
    const old = s3.objects.size;
    const to = attachmentsPrefixOf("내 봇/", DEFAULT_ORG_ID);
    const store = createS3BlobStore({ ...cfg, prefix: to, oldPrefix: "내 봇/" }, s3.client);
    s3.fail.set("CopyObject", Object.assign(new Error("x"), { name: "SlowDown" }));
    const env = {
      ...s3Env,
      DATABASE_URL: url,
      DATABASE_POOL_MAX: "4",
      DODOK_DATA_DIR: dir,
      DODOK_DB_PATH: config.dbPath,
    };
    const app = await bootTestApp(env, { blobStore: store }, { gateway: false });
    const { headers } = await login(app);
    for (const { id, sha256 } of rows) {
      const res = await app.fastify.inject({ method: "GET", url: `/api/v1/attachments/${id}`, headers });
      expect(createHash("sha256").update(res.rawPayload).digest("hex")).toBe(sha256);
    }
    const adopting = startAdoptingBlobs({
      db: app.db,
      store,
      sqliteFile: config.dbPath,
      logger: app.logger,
      retryMs: 20,
    });
    await vi.waitFor(() => expect(s3.count("CopyObject")).toBeGreaterThan(8));
    const marker = () => fs.readFileSync(join(dir, "sqlite-import.json"), "utf8");
    expect(marker()).not.toContain("blobsCopiedAt");
    s3.fail.delete("CopyObject");
    await vi.waitFor(() => expect(marker()).toContain("blobsCopiedAt"));
    expect(marker()).toContain("importedAt");
    expect([...s3.objects.keys()].filter((k) => k.startsWith(to))).toHaveLength(all.rows[0]?.n ?? -1);
    expect(s3.objects.size).toBe(old + (all.rows[0]?.n ?? 0));
    await adopting.close();
    await app.close();

    const calls = s3.calls.length;
    const again = await bootTestApp(env, { blobStore: store }, { gateway: false });
    await again.close();
    expect(s3.calls.slice(calls)).not.toContain("HeadObject");
  });

  it("종료하면 복사를 끊고, 끊긴 복사가 끝난 뒤에 DB 를 닫는다", async () => {
    const dir = dataDir();
    const url = await newDatabaseUrl();
    const config = configOf(dir, {});
    const admin = openPg({ url: adminUrlOf(url), poolMax: 2 }, { limits: false });
    await migratePg(admin, { sqliteFile: config.dbPath, files: createRelocator(config, DEFAULT_ORG_ID) });
    await admin.close();
    const steps: string[] = [];
    let app: App | undefined;
    const store = {
      ...createLocalBlobStore(dir),
      // 끊으라는 말을 들은 뒤에도 잠시 더 걸리고, 그때 DB 를 한 번 더 읽는 복사
      adopt: (_shas: readonly string[], signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          steps.push("시작");
          signal.addEventListener("abort", () => {
            steps.push("끊음");
            setTimeout(() => {
              app!.db
                .section(() => app!.db.select({ id: attachments.id }).from(attachments).limit(1))
                .then(
                  () => steps.push("DB 가 열려 있다"),
                  (err: unknown) => steps.push(`DB 오류 ${String(err)}`),
                )
                .finally(() => reject(new Error("끊김")));
            }, 100);
          });
        }),
    };
    app = await bootTestApp(
      { DATABASE_URL: url, DATABASE_POOL_MAX: "4", DODOK_DATA_DIR: dir, DODOK_DB_PATH: config.dbPath },
      { blobStore: store },
      { gateway: false },
    );
    await vi.waitFor(() => expect(steps).toEqual(["시작"]));
    await app.close();
    expect(steps).toEqual(["시작", "끊음", "DB 가 열려 있다"]);
    // 다 하지 못했으니 다음에 뜬 서버가 다시 한다
    expect(fs.readFileSync(join(dir, "sqlite-import.json"), "utf8")).not.toContain("blobsCopiedAt");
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
