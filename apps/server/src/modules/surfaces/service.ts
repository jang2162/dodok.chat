import { isChannelLike } from "../../auth/channel-access";
import {
  applySurfaceMessages,
  hasInputs,
  type OutboundMessageSurface,
  type OutboundSurfaceResult,
  REUSABLE_FORM_MESSAGE,
  SURFACE_LIMITS,
  SurfaceError,
  SurfacePolicy,
  type SurfaceState,
  type SurfaceUpdateMessage,
} from "@dodok/shared";
import { AdapterError } from "../../adapters/types";
import type { Db } from "../../db/client";
import type { ServerBus } from "../../realtime/bus";
import { getAgent } from "../agents/service";
import { assertChannelWritable } from "../channels/service";
import { sessionAgentIds } from "../conversations/invited-agents";
import { assertConversationWritable } from "../conversations/store";
import { assertDmWritable } from "../dms/service";
import { getMessage } from "../messages/service";
import { compileCreate } from "./express";
import {
  appliedRevision,
  assertAttachments,
  getSurface,
  newSurfaceId,
  type NewSurface,
  saveUpdate,
  stateOf,
} from "./store";

/** 에이전트가 고칠 수 있는 거절 — 어댑터가 문구를 그대로 도구의 결과로 돌려준다(A2UI 스펙 5.9) */
export function asValidation<T>(work: () => T): T {
  try {
    return work();
  } catch (err) {
    if (err instanceof SurfaceError) throw new AdapterError("VALIDATION", err.message, { cause: err });
    throw err;
  }
}

/** 여러 번 보내는 폼은 뜻이 정해지지 않았다 — 하나를 보내면 카드가 잠기는 것이 폼의 규칙이다 */
function assertPolicy({ components }: Pick<SurfaceState, "components">, policy: SurfacePolicy): void {
  if (policy.reusable && hasInputs(components)) throw new SurfaceError(REUSABLE_FORM_MESSAGE);
}

/** 보내기에 실린 카드를 변환한다. DB 를 쓰지 않는다 — 구역 밖에서 부른다 */
export function newSurface(sent: OutboundMessageSurface): NewSurface {
  const policy = SurfacePolicy.parse(sent);
  return asValidation(() => {
    const card = compileCreate(sent.code, newSurfaceId());
    assertPolicy(card, policy);
    return { card, policy };
  });
}

/** 없는 카드, 없앤 카드, 남의 카드가 모두 같은 답이다 — 카드 id 로 다른 대화를 더듬지 못하게 */
export const surfaceNotFound = () => new AdapterError("NOT_FOUND", "카드가 없습니다");

export type SurfaceUpdate = {
  surfaceId: string;
  outboundId: string;
  /** 보낸 에이전트와 그 세션의 대화 — 부르는 쪽(orchestrator.onSurface)이 연결과 런으로 확인한 값이다 */
  agentId: string;
  conversationId: string;
  /** 구역 밖에서 변환한 것 */
  messages: readonly SurfaceUpdateMessage[];
};

/**
 * 보낸 카드를 고친다(A2UI 스펙 5.3). 변환은 저장된 카드를 보지 않으므로 밖에서 끝내 두고, 여기서는 읽기부터 저장까지가 한 구역이다 —
 * 겹친 수정이 줄을 서므로 번호를 견주어 다시 할 일이 없다. 하나라도 틀리면 아무것도 바뀌지 않는다. 만료된 카드의 표시도 고친다.
 * `message.updated` 만 낸다 — 푸시와 읽지 않음은 새 글에만 있다
 */
export function updateSurface(
  deps: { db: Db; bus: ServerBus; now?: (() => Date) | undefined },
  input: SurfaceUpdate,
): Promise<OutboundSurfaceResult> {
  const { db, bus } = deps;
  const { surfaceId, outboundId } = input;
  return db.section(async () => {
    const row = await getSurface(db, surfaceId);
    const message = row && (await getMessage(db, row.messageId));
    if (!row || !message || row.agentId !== input.agentId || message.conversationId !== input.conversationId)
      throw surfaceNotFound();
    // 없앤 뒤에 다시 온 같은 수정도 그때의 답을 받게, 지운 표시보다 먼저 본다
    const applied = await appliedRevision(db, surfaceId, outboundId);
    if (applied !== undefined) return { surfaceId, revision: applied };
    if (row.deletedAt !== null) throw surfaceNotFound();

    const channel = await assertChannelWritable(db, message.channelId);
    await assertDmWritable(db, channel);
    await assertConversationWritable(db, message.conversationId);
    if ((await getAgent(db, row.agentId))?.archivedAt != null)
      throw new AdapterError("AGENT_ARCHIVED", "보관된 에이전트입니다");
    // 채널이나 세션에서 내보낸 에이전트 — 늦은 정본을 조용히 저장하는 것과 달리, 사람이 보고 있는 카드를 바꾸는 일이라 받지 않는다
    if (isChannelLike(channel) && !(await sessionAgentIds(db, message)).includes(row.agentId))
      throw new AdapterError("FORBIDDEN", "이 세션에 없는 에이전트입니다");

    const now = deps.now?.() ?? new Date();
    // 보낸 직후의 첫 수정은 바로 받는다
    if (row.revision > 1 && now.getTime() - row.updatedAt.getTime() < SURFACE_LIMITS.updateIntervalMs)
      throw new AdapterError(
        "RATE_LIMITED",
        "카드는 1초에 한 번만 고칠 수 있습니다. 의미 있는 변화만 보내세요",
      );

    const { surface: state, ...change } = asValidation(() => {
      const applied = applySurfaceMessages(stateOf(row), input.messages);
      if (applied.surface) assertPolicy(applied.surface, row.policy);
      return applied;
    });
    if (state) assertAttachments(state, message.attachments);
    const revision = await db.tx((tx) => saveUpdate(tx, row, { outboundId, state, ...change, now }));
    await bus.emit("message.updated", { message });
    return { surfaceId, revision };
  });
}
