/**
 * 암호문으로 저장하는 비밀값(src/db/secrets.ts) — Gateway 토큰과 봇의 MCP 헤더·환경 변수. DB 를 통째로 떠도 원문이 없고, 코드에는 늘 푼
 * 값이 보이고, 키를 바꾸거나 잃어도 서버가 뜬다
 */
import type { RunnerBotDefinition } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { one } from "../src/db/client";
import { renewSecrets } from "../src/db/renew-secrets";
import { agents, gateways } from "../src/db/schema";
import { mapBotSecrets, seal, sealState, unseal, useSecretKeys } from "../src/db/secrets";
import { bootTestApp } from "./helpers/app";
import { newTestDb, rawSql } from "./helpers/db";
import { testEnv } from "./helpers/env";
import { insertGateway } from "./helpers/gateways";
import { seedWorkspace } from "./helpers/seed";

const OLD = testEnv.SECRET_ENCRYPTION_KEYS as string;
const NEW = `next:${Buffer.alloc(32, 9).toString("base64")}`;
const TOKEN = "gateway-token-plain-원문";
const BOT: RunnerBotDefinition = {
  purpose: "시험",
  watches: "",
  does: "",
  reports: "",
  mcpServers: {
    remote: {
      type: "http",
      url: "https://mcp.example.com",
      headers: { Authorization: "Bearer header-plain" },
    },
    local: { type: "stdio", command: "tool", args: ["--x"], env: { API_KEY: "env-plain" } },
  },
};
const PLAIN = [TOKEN, "header-plain", "env-plain"];

afterEach(() => useSecretKeys(OLD));

async function seeded() {
  const db = await newTestDb();
  const { workspaceId } = await seedWorkspace(db);
  const gatewayId = uuid();
  await insertGateway(db, workspaceId, { id: gatewayId, token: TOKEN });
  const agentId = uuid();
  await db.insert(agents).values({
    id: agentId,
    workspaceId,
    provider: "runner",
    providerAgentId: "bot",
    handle: "bot",
    name: "봇",
    createdAt: new Date(),
    runnerBot: BOT,
  });
  const read = async () => ({
    token: (await one(db.select().from(gateways).where(eq(gateways.id, gatewayId))))?.token,
    bot: (await one(db.select().from(agents).where(eq(agents.id, agentId))))?.runnerBot,
  });
  const stored = async () =>
    (
      await rawSql<{ x: string }>(
        db,
        "SELECT concat_ws(' ', (SELECT token FROM gateways), (SELECT runner_bot::text FROM agents)) AS x",
      )
    )[0]?.x as string;
  return { db, gatewayId, read, stored };
}
const logger = () => ({ info: vi.fn(), error: vi.fn() });

describe("비밀값", () => {
  it("DB 에는 암호문만 있고 코드에는 푼 값이 보인다. 비밀이 아닌 것은 그대로 읽힌다", async () => {
    const { read, stored } = await seeded();
    const text = await stored();
    for (const plain of PLAIN) expect(text).not.toContain(plain);
    expect(text).toContain("https://mcp.example.com");
    expect(text.match(/sb1:test:/g)).toHaveLength(3);
    expect(await read()).toEqual({ token: TOKEN, bot: BOT });
  });

  it("다른 열의 암호문을 옮겨 붙이면 풀리지 않는다", () => {
    const sealed = seal("x", "gateways.token");
    expect(unseal(sealed, "gateways.token")).toBe("x");
    expect(unseal(sealed, "agents.runner_bot")).toBe("");
  });

  it("새 키를 앞에 더하면 부팅 때 다시 잠그고, 그 뒤에는 옛 키 없이 읽힌다", async () => {
    const { db, read, stored } = await seeded();
    useSecretKeys(`${NEW},${OLD}`);
    const log = logger();
    await db.section(() => renewSecrets(db, log));
    expect(log.info).toHaveBeenCalledWith({ renewed: 2 }, expect.any(String));
    expect((await stored()).match(/sb1:next:/g)).toHaveLength(3);
    useSecretKeys(NEW);
    expect(await read()).toEqual({ token: TOKEN, bot: BOT });
    await db.section(() => renewSecrets(db, log));
    expect(log.info).toHaveBeenCalledOnce();
    expect(log.error).not.toHaveBeenCalled();
  });

  it("키를 잃으면 빈 값으로 읽고 알린다. 저장된 것은 그대로라 키를 되찾으면 풀린다", async () => {
    const { db, gatewayId, read, stored } = await seeded();
    const before = await stored();
    useSecretKeys(NEW);
    const log = logger();
    await db.section(() => renewSecrets(db, log));
    expect(log.error).toHaveBeenCalledWith({ lost: { gateways: 1, agents: 1 } }, expect.any(String));
    expect((await read()).token).toBe("");
    expect((await read()).bot).toEqual(mapBotSecrets(BOT, () => ""));
    expect(await stored()).toBe(before);
    // 다시 넣으면 쓸 수 있다
    await db.update(gateways).set({ token: "다시 넣은 것" }).where(eq(gateways.id, gatewayId));
    expect((await read()).token).toBe("다시 넣은 것");
    useSecretKeys(OLD);
    expect((await read()).bot).toEqual(BOT);
  });

  it("키를 잃어도 서버가 뜬다", async () => {
    const DODOK_DB_PATH = `secrets-${uuid()}`;
    const first = await bootTestApp({ DODOK_DB_PATH });
    await insertGateway(first.db, first.workspaceId, { id: uuid(), name: "둘째", token: TOKEN });
    await first.close();
    const second = await bootTestApp({ DODOK_DB_PATH, SECRET_ENCRYPTION_KEYS: NEW });
    const rows = await second.db.select().from(gateways);
    expect(rows.map((r) => r.token)).toContain("");
    await second.close();
  });

  it("상태 — 지금 키, 옛 키, 모르는 키와 암호문이 아닌 것", () => {
    const sealed = seal("x", "gateways.token");
    expect(sealState(sealed, "gateways.token")).toBe("current");
    useSecretKeys(`${NEW},${OLD}`);
    expect(sealState(sealed, "gateways.token")).toBe("old-key");
    useSecretKeys(NEW);
    expect(sealState(sealed, "gateways.token")).toBe("lost");
    expect(sealState("그냥 글자", "gateways.token")).toBe("lost");
  });
});
