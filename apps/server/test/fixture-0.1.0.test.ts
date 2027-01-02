import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { count, eq, isNotNull } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { one } from "../src/db/client";
import { openPg } from "../src/db/pg";
import { migratePg } from "../src/db/pg-migrate";
import { agents, attachments, channels, conversations, messages } from "../src/db/schema";
import { bootTestApp, TEST_OWNER_PASSWORD } from "./helpers/app";
import { adminUrlOf, newDatabaseUrl } from "./helpers/db";
import { ownerUses } from "./helpers/owner";
import { signInWeb } from "./helpers/session";
import { dropLogins } from "../scripts/drop-logins.mjs";

const FIXTURE = resolve(import.meta.dirname, "fixtures/0.1.0");

/** 0.1.0 이 남긴 데이터 폴더를 migrate 로 옮긴 뒤 지금 서버가 뜨고 자료가 그대로인가 — 표본은 사본으로만 연다 */
describe("0.1.0 의 표본", () => {
  let app: App | undefined;
  let dir: string | undefined;
  afterEach(async () => {
    await app?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    app = dir = undefined;
  });

  async function boot(kind: "clean" | "killed" | "old-schema"): Promise<App> {
    dir = mkdtempSync(join(tmpdir(), "dodok-fixture-test-"));
    cpSync(join(FIXTURE, kind), dir, { recursive: true });
    const file = join(dir, "dodok.sqlite");
    dropLogins(file);
    if (kind === "killed") expect(existsSync(`${file}-wal`)).toBe(true);
    // `dodok-server migrate` 가 하는 일 — 스키마는 본에 이미 있다
    const url = await newDatabaseUrl();
    const admin = openPg({ url: adminUrlOf(url), poolMax: 2 }, { limits: false });
    await migratePg(admin, { sqliteFile: file });
    await ownerUses(admin.pool, TEST_OWNER_PASSWORD);
    await admin.close();
    app = await bootTestApp(
      { DATABASE_URL: url, DATABASE_POOL_MAX: "4", DODOK_DB_PATH: file },
      {},
      { gateway: false },
    );
    return app;
  }

  it("정상 종료한 것 — 대화·첨부·보관·봇이 남아 있고 NFD 이름은 NFC 로 고쳐진다", async () => {
    const { db } = await boot("clean");
    expect((await one(db.select({ n: count() }).from(messages)))?.n).toBe(17);
    expect(
      (await one(db.select({ n: count() }).from(messages).where(isNotNull(messages.deletedAt))))?.n,
    ).toBe(1);
    expect(
      (await one(db.select({ n: count() }).from(channels).where(isNotNull(channels.archivedAt))))?.n,
    ).toBe(1);
    expect(
      (
        await one(
          db
            .select({ closedAt: conversations.closedAt })
            .from(conversations)
            .where(isNotNull(conversations.parentConversationId)),
        )
      )?.closedAt,
    ).toBeInstanceOf(Date);
    expect(
      (await one(db.select({ bot: agents.runnerBot }).from(agents).where(eq(agents.handle, "fixture-bot"))))
        ?.bot?.mcpServers,
    ).toHaveProperty("sample");
    const names = await db.select({ name: attachments.name }).from(attachments);
    expect(names.map((a) => a.name)).toContain("그림 한 장.png".normalize("NFC"));
    for (const { name } of names) expect(name).toBe(name.normalize("NFC"));
  });

  it("강제로 꺼진 것 — -wal 에만 있던 마지막 글이 보인다", async () => {
    expect(existsSync(join(FIXTURE, "killed/dodok.sqlite-wal"))).toBe(true);
    const { db } = await boot("killed");
    const bodies = await db.select({ body: messages.bodyMd }).from(messages);
    expect(bodies).toHaveLength(17);
    expect(bodies.some((m) => m.body.startsWith("마지막 글"))).toBe(true);
  });

  it("옛 스키마 — 끝까지 마이그레이션되고, 소유자가 복구 링크로 들어와 옛 글을 검색한다", async () => {
    const live = await boot("old-schema");
    const { key } = await live.auth.createRecoveryLink("owner");
    const password = "seventeen quiet otters";
    const used = await live.fastify.inject({
      method: "POST",
      url: "/api/auth/recover",
      payload: { key, password },
    });
    expect(used.statusCode, used.body).toBe(204);
    const headers = await signInWeb(live, "owner", password);
    const res = await live.fastify.inject({
      method: "GET",
      url: `/api/v1/search?q=${encodeURIComponent("옛 판에서")}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().hits).toHaveLength(1);
  });
});
