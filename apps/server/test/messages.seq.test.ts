import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import { newTestDb } from "./helpers/db";
import { channels, messages, users, workspaces } from "../src/db/schema";
import { allocateSeq } from "../src/modules/messages/seq";
import { channelConversation, seedConversation } from "./helpers/seed";

async function seed() {
  const db = await newTestDb();
  const ws = db.orgId;
  const user = uuid();
  const ch = uuid();
  await db.insert(workspaces).values({ id: ws, name: "w", createdAt: new Date() });
  await db.insert(users).values({
    id: user,
    workspaceId: ws,
    handle: "jang",
    displayName: "장",
    authProvider: "local",
    createdAt: new Date(),
  });
  await db.insert(channels).values({
    id: ch,
    workspaceId: ws,
    name: "g",
    relayPolicy: { maxRelayTurns: 4, allowPairs: "all" },
    visibility: "public",
    createdBy: user,
    createdAt: new Date(),
  });
  await seedConversation(db, ch, { createdBy: user, createdAt: new Date() });
  return { db, ch };
}

describe("allocateSeq", () => {
  it("1부터 연속으로 발급하고 INSERT와 함께 쓰인다", async () => {
    const { db, ch } = await seed();
    const seqs: number[] = [];
    for (let i = 0; i < 100; i++) {
      await db.tx(async (tx) => {
        const seq = await allocateSeq(tx, ch);
        await tx.insert(messages).values({
          id: uuid(),
          channelId: ch,
          conversationId: await channelConversation(db, ch),
          seq,
          kind: "normal",
          authorType: "user",
          bodyMd: "m",
          mentions: { agents: [], users: [] },
          createdAt: new Date(),
        });
        seqs.push(seq);
      });
    }
    expect(seqs).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  });

  it("롤백된 트랜잭션은 seq를 소비하지 않는다", async () => {
    const { db, ch } = await seed();
    await expect(async () =>
      db.tx(async (tx) => {
        await allocateSeq(tx, ch);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await allocateSeq(db, ch)).toBe(1);
  });

  it("없는 채널이면 throw", async () => {
    const { db } = await seed();
    await expect(async () => allocateSeq(db, uuid())).rejects.toThrow(/channel not found/);
  });
});
