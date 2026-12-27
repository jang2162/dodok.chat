import { eq, isNotNull, sql } from "drizzle-orm";
import type { Logger } from "../logger";
import type { Db } from "./client";
import { agents, documentLinks, gateways } from "./schema";
import { mapBotSecrets, sealState, type SealState } from "./secrets";

/**
 * 부팅 때 한 번. 옛 키로 잠긴 값을 첫 키로 다시 잠근다 — 그 뒤에는 옛 키를 설정에서 빼도 된다. 풀 수 없는 값은 건드리지 않고 알린다: 키를
 * 되찾으면 그대로 쓸 수 있다
 */
export async function renewSecrets(db: Db, logger: Pick<Logger, "info" | "error">): Promise<void> {
  const tokens = await db
    .select({ id: gateways.id, token: gateways.token, stored: sql<string>`${gateways.token}` })
    .from(gateways);
  const bots = await db
    .select({ id: agents.id, bot: agents.runnerBot, stored: sql<unknown>`${agents.runnerBot}` })
    .from(agents)
    .where(isNotNull(agents.runnerBot));
  let renewed = 0;
  const lost = { gateways: 0, agents: 0 };
  for (const { id, token, stored } of tokens) {
    const state = sealState(stored, "gateways.token");
    if (state === "lost") lost.gateways++;
    if (state !== "old-key") continue;
    await db.update(gateways).set({ token }).where(eq(gateways.id, id));
    renewed++;
  }
  for (const { id, bot, stored } of bots) {
    const states: SealState[] = [];
    mapBotSecrets(stored, (value) => {
      states.push(sealState(value, "agents.runner_bot"));
      return value;
    });
    // 하나라도 못 풀면 다시 쓰지 않는다 — 빈 글자로 덮인다
    if (states.includes("lost")) lost.agents++;
    else if (states.includes("old-key")) {
      await db.update(agents).set({ runnerBot: bot }).where(eq(agents.id, id));
      renewed++;
    }
  }
  const links = await db
    .select({
      token: documentLinks.token,
      stored: sql<string>`${documentLinks.token}`,
      id: documentLinks.documentId,
    })
    .from(documentLinks);
  // 못 푸는 주소는 알리지 않는다 — 링크는 해시로 계속 열리고, 화면이 다시 공개하라고 안내한다
  for (const { id, token, stored } of links) {
    if (sealState(stored, "document_links.token") !== "old-key") continue;
    await db.update(documentLinks).set({ token }).where(eq(documentLinks.documentId, id));
    renewed++;
  }
  if (renewed > 0) logger.info({ renewed }, "secrets re-encrypted with the first key");
  if (lost.gateways + lost.agents > 0)
    logger.error(
      { lost },
      "stored secrets cannot be decrypted — restore the old key in SECRET_ENCRYPTION_KEYS, or enter the Gateway tokens and MCP secrets again",
    );
}
