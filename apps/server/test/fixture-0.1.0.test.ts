import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { count, eq, isNotNull } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../src/app";
import { agents, attachments, channels, conversations, messages } from "../src/db/schema.sqlite";
import { bootTestApp, login } from "./helpers/app";

const FIXTURE = resolve(import.meta.dirname, "fixtures/0.1.0");

/** 0.1.0 이 남긴 데이터 폴더(scripts/make-fixture.ts)로 지금 서버가 뜨고 자료가 그대로인가 — 표본은 사본으로만 연다 */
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
    app = await bootTestApp({ DODOK_DB_PATH: join(dir, "dodok.sqlite") }, {}, { gateway: false });
    return app;
  }

  it("정상 종료한 것 — 대화·첨부·보관·봇이 남아 있고 NFD 이름은 NFC 로 고쳐진다", async () => {
    const { db } = await boot("clean");
    expect(db.select({ n: count() }).from(messages).get()?.n).toBe(17);
    expect(db.select({ n: count() }).from(messages).where(isNotNull(messages.deletedAt)).get()?.n).toBe(1);
    expect(db.select({ n: count() }).from(channels).where(isNotNull(channels.archivedAt)).get()?.n).toBe(1);
    expect(
      db
        .select({ closedAt: conversations.closedAt })
        .from(conversations)
        .where(isNotNull(conversations.parentConversationId))
        .get()?.closedAt,
    ).toBeInstanceOf(Date);
    expect(
      db.select({ bot: agents.runnerBot }).from(agents).where(eq(agents.handle, "fixture-bot")).get()?.bot
        ?.mcpServers,
    ).toHaveProperty("sample");
    const names = db.select({ name: attachments.name }).from(attachments).all();
    expect(names.map((a) => a.name)).toContain("그림 한 장.png".normalize("NFC"));
    for (const { name } of names) expect(name).toBe(name.normalize("NFC"));
  });

  it("강제로 꺼진 것 — -wal 에만 있던 마지막 글이 보인다", async () => {
    expect(existsSync(join(FIXTURE, "killed/dodok.sqlite-wal"))).toBe(true);
    const { db } = await boot("killed");
    const bodies = db.select({ body: messages.bodyMd }).from(messages).all();
    expect(bodies).toHaveLength(17);
    expect(bodies.some((m) => m.body.startsWith("마지막 글"))).toBe(true);
  });

  it("옛 스키마 — 끝까지 마이그레이션되고 로그인해 옛 글을 검색한다", async () => {
    const live = await boot("old-schema");
    const { headers } = await login(live);
    const res = await live.fastify.inject({
      method: "GET",
      url: `/api/v1/search?q=${encodeURIComponent("옛 판에서")}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().hits).toHaveLength(1);
  });
});
