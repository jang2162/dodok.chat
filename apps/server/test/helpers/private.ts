import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { and, eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import type { App } from "../../src/app";
import {
  approvals,
  attachments,
  automations,
  boardItems,
  boardQuestions,
  boards,
  channelMembers,
  channels,
  componentInteractions,
  delegations,
  messages,
} from "../../src/db/schema";
import { addMember, createChannel } from "../../src/modules/channels/service";
import { createAgentMessage, createUserMessage } from "../../src/modules/messages/service";
import { insertRun, updateRun } from "../../src/modules/runs/store";
import { insertSurface, newSurfaceId } from "../../src/modules/surfaces/store";
import { newSurface } from "../../src/modules/surfaces/service";
import { attachmentsDirOf, orgBlobPath } from "./app";
import { FAKE_GATEWAY_ID } from "./gateways";
import { seedConversation } from "./seed";
import { DEPLOY } from "./surfaces";

export type User = { id: string; cookie: string };
/** 그 사람의 쿠키를 싣는다 */
export const signedIn = (user: { cookie: string }) => ({ cookie: user.cookie });

/** 행을 직접 바꾼다 — 바꾸는 길(channels/seats.ts)과 상관없이 판정만 보는 시험이 쓴다. 만든 사람이 채널 관리자다 */
export async function makePrivate(app: App, channelId: string): Promise<void> {
  const [row] = await app.db
    .update(channels)
    .set({ kind: "private" })
    .where(eq(channels.id, channelId))
    .returning({ createdBy: channels.createdBy });
  await app.db
    .update(channelMembers)
    .set({ channelAdmin: true })
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberId, row!.createdBy)));
}

export const removeSeat = (app: App, channelId: string, memberId: string) =>
  app.db
    .delete(channelMembers)
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberId, memberId)));

export type Room = Awaited<ReturnType<typeof seedRoom>>;

/** 자료를 갖춘 채널 하나 — 나가면 안 되는 글에는 모두 `mark` 가 들어 있다. 아직 누구나 읽는 채널이다 */
export async function seedRoom(
  app: App,
  input: { mark: string; creator: User; people: User[]; agentId: string; admin: User },
) {
  const { mark, creator, agentId } = input;
  const now = new Date();
  const channel = await createChannel(app.db, {
    workspaceId: app.workspaceId,
    createdBy: creator.id,
    name: `${mark}-방`,
    topic: `${mark} 주제`,
    prompt: `${mark} 지시`,
  });
  const channelId = channel.id;
  for (const p of input.people)
    await addMember(app.db, channelId, { memberType: "user", memberId: p.id }, app.logger);
  await addMember(
    app.db,
    channelId,
    { memberType: "agent", memberId: agentId, aliases: [`${mark.toLowerCase()}별칭`] },
    app.logger,
  );
  const conversationId = await seedConversation(app.db, channelId, {
    createdBy: creator.id,
    title: `${mark} 세션`,
  });
  const say = async (bodyMd: string, threadRootId?: string) =>
    createUserMessage(app.db, app.bus, {
      conversationId,
      authorId: creator.id,
      bodyMd,
      clientMsgId: uuid(),
      ...(threadRootId === undefined ? {} : { threadRootId }),
    });
  const message = await say(`${mark} 본문`);
  await say(`${mark} 답글`, message.id);
  const run = await insertRun(app.db, {
    channelId,
    conversationId,
    agentId,
    triggerKind: "mention",
    triggerMessageId: message.id,
    rootMessageId: message.id,
    relayDepth: 0,
    sessionKey: `agent:x:dodok:channel:${conversationId}`,
    connectionId: FAKE_GATEWAY_ID,
    requestedBy: creator.id,
    createdAt: now,
  });
  await updateRun(app.db, run.id, { status: "tool", startedAt: now });
  const card = newSurface({ code: DEPLOY } as never);
  const surfaceId = card.card.surfaceId ?? newSurfaceId();
  const cardMessage = await createAgentMessage(app.db, app.bus, {
    conversationId,
    agentId,
    externalId: uuid(),
    bodyMd: `${mark} 카드`,
    runId: run.id,
  });
  await insertSurface(app.db, { messageId: cardMessage.id, agentId, now }, card);
  const interactionId = uuid();
  await app.db.insert(componentInteractions).values({
    id: interactionId,
    messageId: cardMessage.id,
    componentId: surfaceId,
    userId: creator.id,
    itemId: "send",
    values: {
      name: "book",
      context: { memo: `${mark} 보낸 값` },
      fields: [{ id: "memo", label: "메모", text: `${mark} 보낸 값` }],
    },
    createdAt: now,
  });

  // 첨부 — 파일도 있다. 없으면 참여자도 404 라 판정을 재지 못한다
  const bytes = Buffer.from(`# ${mark} 파일`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const blob = orgBlobPath(attachmentsDirOf(app)!, sha256);
  await mkdir(dirname(blob), { recursive: true });
  await writeFile(blob, bytes);
  const attachmentId = uuid();
  const name = `${mark}.md`;
  await app.db.insert(attachments).values({
    id: attachmentId,
    channelId,
    messageId: message.id,
    uploaderType: "user",
    uploaderId: creator.id,
    kind: "file",
    name,
    mime: "text/markdown",
    size: bytes.length,
    sha256,
    createdAt: now,
  });
  await app.db
    .update(messages)
    .set({
      attachments: [
        {
          id: attachmentId,
          kind: "file",
          url: `artifact://${attachmentId}`,
          name,
          mime: "text/markdown",
          size: bytes.length,
        },
      ],
    })
    .where(eq(messages.id, message.id));

  const approvalId = uuid();
  await app.db.insert(approvals).values({
    id: approvalId,
    providerApprovalId: approvalId,
    connectionId: FAKE_GATEWAY_ID,
    kind: "dodok_control",
    channelId,
    conversationId,
    agentId,
    runId: run.id,
    toolName: "create_channel",
    severity: "warning",
    title: `${mark} 승인`,
    allowedDecisions: ["allow-once", "deny"],
    status: "pending",
    requestedBy: creator.id,
    createdAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
  });
  const delegationId = uuid();
  await app.db.insert(delegations).values({
    id: delegationId,
    channelId,
    conversationId,
    delegatorAgentId: agentId,
    delegatorRunId: run.id,
    status: "gathering",
    createdAt: now,
  });
  const automationId = uuid();
  await app.db.insert(automations).values({
    id: automationId,
    workspaceId: app.workspaceId,
    name: `${mark} 자동화`,
    channelId,
    kind: "schedule",
    bodyMd: `${mark} 문구`,
    enabled: true,
    scheduleJson: { repeat: "hourly", minute: 0 },
    nextRunAt: new Date(now.getTime() + 3_600_000),
    createdBy: creator.id,
    createdAt: now,
    updatedAt: now,
  });

  const post = async (as: User, url: string, payload?: object) => {
    const res = await app.fastify.inject({
      method: "POST",
      url: `/api/v1/orgs/default${url}`,
      headers: signedIn(as),
      ...(payload === undefined ? {} : { payload }),
    });
    if (res.statusCode >= 300) throw new Error(`${url} ${res.statusCode} ${res.body}`);
    return res.json() as unknown;
  };
  const { documentId } = (await post(creator, "/documents/from-message", { messageId: message.id })) as {
    documentId: string;
  };
  await post(input.admin, `/channels/${channelId}/board`);
  const boardId = (
    await app.db.select({ id: boards.id }).from(boards).where(eq(boards.channelId, channelId))
  )[0]!.id;
  const { id: itemId } = (await post(creator, `/boards/${boardId}/items`, {
    title: `${mark} 항목`,
    description: `${mark} 설명`,
  })) as { id: string };
  await post(creator, `/board-items/${itemId}/links`, {
    url: `https://x.example/${mark}`,
    title: `${mark} 링크`,
  });
  await post(creator, `/board-items/${itemId}/comments`, { text: `${mark} 댓글` });
  const questionId = uuid();
  await app.db.insert(boardQuestions).values({
    id: questionId,
    itemId,
    questions: [
      {
        id: "q1",
        prompt: `${mark} 질문`,
        options: [
          { id: "a", label: "가" },
          { id: "b", label: "나" },
        ],
      },
    ] as never,
    askedTo: [creator.id],
    agentId,
    runId: run.id,
    status: "open",
    createdAt: now,
  });
  // 질문이 온 항목 — 여러 채널의 현황에서 「내 차례」 다
  await app.db
    .update(boardItems)
    .set({ status: "needs_you", attentionReason: "question" })
    .where(eq(boardItems.id, itemId));
  return {
    mark,
    channelId,
    conversationId,
    messageId: message.id,
    cardMessageId: cardMessage.id,
    surfaceId,
    interactionId,
    runId: run.id,
    attachmentId,
    approvalId,
    delegationId,
    automationId,
    documentId,
    boardId,
    itemId,
    questionId,
  };
}

export type RoomIds = Omit<Room, "mark">;
/** 있지 않은 채널의 id 들 — 못 읽는 채널의 답은 이것의 답과 같아야 한다 */
export const ghostOf = (room: Room): Room =>
  ({
    ...Object.fromEntries(Object.keys(room).map((k) => [k, k === "surfaceId" ? newSurfaceId() : uuid()])),
    mark: "없는표시",
  }) as Room;

/** 그 채널의 것이 들어 있는가 — 글과 모든 id */
export const leaks = (text: string, room: Room): string[] =>
  Object.entries(room).flatMap(([k, v]) => (text.includes(v) ? [k] : []));

/** 넣은 id 와 요청마다 다른 값을 지워 견줄 수 있게 한다 */
export const blurred = (text: string, room: Room): string => {
  let out = text.replace(/"requestId":"[^"]*"/, '"requestId":""');
  for (const [k, v] of Object.entries(room)) out = out.replaceAll(v, `<${k}>`);
  return out;
};
