import type { Message } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import { canDeleteMessage } from "../../auth/message-access";
import type { Db } from "../../db/client";
import { one } from "../../db/client";
import { componentInteractions, messageSurfaces, runs } from "../../db/schema";
import { apiError } from "../../http/errors";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import { getChannel } from "../channels/service";
import { getReadableMessage, hydrateForClient } from "../messages/service";
import { eraseSent } from "./store";

/**
 * 폼으로 보낸 내용을 거둔다(A2UI 스펙 5부 「보낸 값」). 카드가 있는 글은 지울 수 없어 따로 있다. 보낸 사람과, 그 글을 지울 수 있는 관리자만.
 *
 * 못 읽는 대화면 보낸 사람이라도 404 다 — 비공개 채널에서 내보낸 사람에게 그 채널이 아직 있는지, 자기 글이 남았는지 알리지 않는다.
 * 그 채널에 남은 관리자가 지울 수 있다. 보관한 채널과 닫힌 세션에서도 된다: 새로 쓰는 것이 아니라 잘못 보낸 것을 거두는 일이다.
 *
 * 아직 줄 선 실행은 닫는다(`deleteMessage` 와 같다). 이미 시작한 실행과 에이전트의 답은 되돌리지 못한다
 */
export function eraseInteraction(
  deps: {
    db: Db;
    bus: ServerBus;
    workspaceId: string;
    abortRun: (runId: string) => Promise<void>;
    logger: Pick<Logger, "error">;
  },
  input: { messageId: string; interactionId: string; userId: string },
): Promise<Message> {
  const { db, bus, workspaceId } = deps;
  return db.section(async () => {
    const notFound = () => apiError("NOT_FOUND", "message not found");
    const found = await getReadableMessage(db, input.messageId, workspaceId, input.userId);
    if (!found) throw notFound();
    const { message } = found;
    const queued = await db.tx(async (tx) => {
      const channel = await getChannel(tx, message.channelId, workspaceId);
      const row = await one(
        tx
          .select({ id: componentInteractions.id, userId: componentInteractions.userId })
          .from(componentInteractions)
          .innerJoin(messageSurfaces, eq(messageSurfaces.id, componentInteractions.componentId))
          .where(
            and(
              eq(componentInteractions.id, input.interactionId),
              eq(componentInteractions.messageId, message.id),
            ),
          ),
      );
      if (!channel || !row) throw notFound();
      if (row.userId !== input.userId && !(await canDeleteMessage(tx, message, channel, input.userId)))
        throw apiError("FORBIDDEN", "보낸 내용을 삭제할 수 없습니다");
      // 이미 비웠거나 칸이 없던 기록이면 바뀌는 것이 없다
      if ((await eraseSent(tx, eq(componentInteractions.id, row.id))) === 0) return undefined;
      return tx
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.triggerInteractionId, row.id), eq(runs.status, "queued")));
    });
    if (queued !== undefined) await bus.emit("message.updated", { message });
    for (const { id } of queued ?? [])
      await deps
        .abortRun(id)
        .catch((err: unknown) => deps.logger.error({ err, runId: id }, "줄 선 실행을 닫지 못했다"));
    return (await hydrateForClient(db, [message]))[0] ?? message;
  });
}
