/**
 * DM 의 푸시는 주인에게만(에이전트 DM 계획 판정 PD7) — 승인 알림은 지금 「owner·admin 전원」 갈래를 DM 에서 주인 하나로 바꾸고,
 * 어느 트리거 갈래든 DM 을 겨눈 알림은 발송 직전 거름(attachPushTriggers)이 주인 말고는 걷는다. 본문의 자리는 내부용 이름 대신 「DM」.
 * direct 의 보통 글은 작성자를 뺀 사람 참여자 전원에게 가고(사람 간 DM 스펙 7.1), 같은 거름이 사람 참여자 말고 모두 걷는다.
 */
import type { Approval, Message } from "@dodok/shared";
import pino from "pino";
import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { memberships, users } from "../src/db/schema.sqlite";
import { attachPushTriggers, createTriggerLookups } from "../src/modules/push/service";
import { type PushTarget, targetsForApproval, targetsForMessage } from "../src/modules/push/triggers";
import { ServerBus } from "../src/realtime/bus";
import { newTestDb } from "./helpers/db";
import {
  createDirectChannelForTest,
  createDmChannelForTest,
  seedChannelWithAgent,
  seedConversation,
} from "./helpers/seed";

async function setup() {
  const db = newTestDb();
  const s = await seedChannelWithAgent(db, { agentHandle: "dev", channelName: "프로젝트" });
  const person = (handle: string, role: string) => {
    const id = uuid();
    db.insert(users)
      .values({
        id,
        workspaceId: s.workspaceId,
        handle,
        displayName: handle,
        authProvider: "local",
        createdAt: new Date(),
      })
      .run();
    db.insert(memberships).values({ id: uuid(), workspaceId: s.workspaceId, userId: id, role }).run();
    return id;
  };
  await db
    .insert(memberships)
    .values({ id: uuid(), workspaceId: s.workspaceId, userId: s.userId, role: "owner" })
    .run();
  const admin = person("adm", "admin");
  const mia = person("mia", "member");
  const dm = await createDmChannelForTest(db, {
    workspaceId: s.workspaceId,
    ownerId: mia,
    agentId: s.agentId,
  });
  const dmConversation = await seedConversation(db, dm.id, { createdBy: mia });
  const lookups = createTriggerLookups(db, s.workspaceId);
  const bus = new ServerBus();
  const got: PushTarget[][] = [];
  attachPushTriggers(bus, { dispatch: async (x) => void got.push(x) }, lookups, pino({ level: "silent" }));
  return { ...s, db, admin, mia, dm, dmConversation, lookups, bus, got };
}

const approvalOf = (over: Partial<Approval>): Approval =>
  ({
    id: uuid(),
    runId: uuid(),
    kind: "tool",
    status: "pending",
    title: "도구",
    ...over,
  }) as Approval;

const agentMessage = (over: Partial<Message>): Message =>
  ({
    id: uuid(),
    seq: 1,
    kind: "normal",
    authorType: "agent",
    bodyMd: "x",
    mentions: { users: [], agents: [] },
    reactions: [],
    ...over,
  }) as Message;

describe("DM 푸시 — 주인에게만", () => {
  it("DM 의 도구 승인은 owner·admin 이 아니라 주인 mia(member)에게만, 본문은 「DM」", async () => {
    const t = await setup();
    const dm = await targetsForApproval(
      approvalOf({ channelId: t.dm.id, conversationId: t.dmConversation }),
      t.lookups,
    );
    expect(dm.map((x) => x.userId)).toEqual([t.mia]);
    expect(dm[0]?.payload.body).toBe("DM에 승인 요청이 있습니다");
    // 일반 채널은 지금 규칙 그대로 — owner·admin 전원, #이름
    const plain = await targetsForApproval(
      approvalOf({ channelId: t.channelId, conversationId: t.conversationId }),
      t.lookups,
    );
    expect(plain.map((x) => x.userId).sort()).toEqual([t.userId, t.admin].sort());
    expect(plain[0]?.payload.body).toBe("#프로젝트에 승인 요청이 있습니다");
  });

  it("DM 의 확인 카드도 주인에게만 — 발송까지 버스로", async () => {
    const t = await setup();
    await t.bus.emit("approval.requested", {
      approval: approvalOf({
        channelId: t.dm.id,
        conversationId: t.dmConversation,
        kind: "dodok_control",
        requestedBy: t.mia,
      }),
    });
    await t.bus.emit("approval.requested", {
      approval: approvalOf({ channelId: t.dm.id, conversationId: t.dmConversation }),
    });
    expect(t.got.map((batch) => batch.map((x) => x.userId))).toEqual([[t.mia], [t.mia]]);
  });

  it("DM 의 에이전트 글은 멘션과 무관하게 주인에게만 「답했습니다」 알림 — 일반 채널 멘션은 그대로 모두에게", async () => {
    const t = await setup();
    await t.bus.emit("message.created", {
      message: agentMessage({
        channelId: t.dm.id,
        conversationId: t.dmConversation,
        authorId: t.agentId,
        mentions: { users: [t.userId, t.admin, t.mia], agents: [] },
      }),
    });
    expect(t.got).toHaveLength(1);
    expect(t.got[0]?.map((x) => x.userId)).toEqual([t.mia]);
    expect(t.got[0]?.[0]?.payload).toMatchObject({ title: "@dev가 답했습니다", body: "DM" });
    await t.bus.emit("message.created", {
      message: agentMessage({
        channelId: t.channelId,
        conversationId: t.conversationId,
        authorId: t.agentId,
        mentions: { users: [t.userId, t.admin], agents: [] },
      }),
    });
    expect(t.got[1]?.map((x) => x.userId).sort()).toEqual([t.userId, t.admin].sort());
  });

  it("발송 직전 거름 — 트리거가 DM 을 일반 채널로 잘못 보고 owner 를 골라도 주인 말고는 가지 않는다", async () => {
    const db = await setup();
    // 트리거 계산 동안에는 DM 이 아니라고 속이고, 거름(보관 확인 → DM 주인 확인 순)에서만 참을 준다 — 어느 갈래가 받을 사람을
    // 잘못 골라도 남에게 DM 이 드러나지 않는다는 방어선만 본다
    let filtering = false;
    const lying = {
      ...db.lookups,
      channelArchived: async (id: string) => {
        filtering = true;
        return db.lookups.channelArchived(id);
      },
      dmOwner: async (id: string) => (filtering ? await db.lookups.dmOwner(id) : null),
    };
    const bus = new ServerBus();
    const got: PushTarget[][] = [];
    attachPushTriggers(
      bus,
      {
        dispatch: async (x) => {
          filtering = false;
          got.push(x);
        },
      },
      lying,
      pino({ level: "silent" }),
    );
    await bus.emit("message.created", {
      message: agentMessage({
        channelId: db.dm.id,
        conversationId: db.dmConversation,
        authorId: db.agentId,
        mentions: { users: [db.userId, db.admin, db.mia], agents: [] },
      }),
    });
    expect(got.map((batch) => batch.map((x) => x.userId))).toEqual([[db.mia]]);
  });

  it("dmOwner·dmAgent 풀기 — DM 이면 주인·에이전트, 일반 채널·없는 채널이면 null", async () => {
    const t = await setup();
    expect(await t.lookups.dmOwner(t.dm.id)).toBe(t.mia);
    expect(await t.lookups.dmOwner(t.channelId)).toBeNull();
    expect(await t.lookups.dmOwner(uuid())).toBeNull();
    expect(await t.lookups.dmAgent(t.dm.id)).toBe(t.agentId);
    expect(await t.lookups.dmAgent(t.channelId)).toBeNull();
  });

  it("발송 직전 거름 — 트리거가 direct 를 일반 채널로 잘못 보고 owner·admin 을 골라도 사람 참여자 말고는 가지 않는다(사람 간 DM 스펙 7.1)", async () => {
    const db = await setup();
    // mia 와 adm(참여한 admin)의 그룹 direct — owner(db.userId)는 참여하지 않았다
    const direct = await createDirectChannelForTest(db.db, {
      workspaceId: db.workspaceId,
      createdBy: db.mia,
      userIds: [db.admin],
      agentIds: [db.agentId],
    });
    const conversationId = await seedConversation(db.db, direct.id, { createdBy: db.mia });
    // 멘션에 owner 를 넣는다 — 트리거가 direct 를 일반 채널의 멘션 갈래로 읽으면 owner 를 고른다
    await db.bus.emit("message.created", {
      message: agentMessage({
        channelId: direct.id,
        conversationId,
        authorId: db.agentId,
        mentions: { users: [db.userId, db.admin, db.mia], agents: [] },
      }),
    });
    // 승인은 그 런을 시킨 사람에게 간다 — 시킨 사람 자리에 참여하지 않은 owner 가 잘못 실려 와도 걷히고, 참여한 admin 이면 남는다
    await db.bus.emit("approval.requested", {
      approval: approvalOf({ channelId: direct.id, conversationId, requestedBy: db.userId }),
    });
    await db.bus.emit("approval.requested", {
      approval: approvalOf({ id: uuid(), channelId: direct.id, conversationId, requestedBy: db.admin }),
    });
    const receivers = db.got.map((batch) => batch.map((x) => x.userId).sort());
    expect(receivers.flat()).not.toContain(db.userId);
    expect(receivers).toEqual([[db.admin, db.mia].sort(), [], [db.admin]]);
  });

  it("direct 의 보통 글은 멘션과 무관하게 작성자 뺀 사람 참여자 전원에게 — 승인 본문의 자리도 「DM」", async () => {
    const t = await setup();
    const direct = await createDirectChannelForTest(t.db, {
      workspaceId: t.workspaceId,
      createdBy: t.mia,
      userIds: [t.admin],
      agentIds: [t.agentId],
    });
    const conversationId = await seedConversation(t.db, direct.id, { createdBy: t.mia });
    const human = await targetsForMessage(
      agentMessage({ channelId: direct.id, conversationId, authorType: "user", authorId: t.mia }),
      t.lookups,
    );
    expect(human.map((x) => x.userId)).toEqual([t.admin]);
    expect(human[0]?.payload).toEqual({
      kind: "mention",
      channelId: direct.id,
      title: "mia 님의 메시지",
      body: "DM",
      url: `/c/${direct.id}/s/${conversationId}`,
      tag: `direct:${conversationId}`,
    });
    const agent = await targetsForMessage(
      agentMessage({ channelId: direct.id, conversationId, authorId: t.agentId }),
      t.lookups,
    );
    expect(agent.map((x) => x.userId).sort()).toEqual([t.admin, t.mia].sort());
    expect(agent[0]?.payload.title).toBe("@dev가 답했습니다");
    // 승인 요청은 그 런을 시킨 사람에게만 — 시킨 사람이 비었으면 아무에게도(사람 간 DM 스펙 7.1)
    const approval = await targetsForApproval(
      approvalOf({ channelId: direct.id, conversationId, requestedBy: t.mia }),
      t.lookups,
    );
    expect(approval.map((x) => x.userId)).toEqual([t.mia]);
    expect(approval[0]?.payload.body).toBe("DM에 승인 요청이 있습니다");
    expect(await targetsForApproval(approvalOf({ channelId: direct.id, conversationId }), t.lookups)).toEqual(
      [],
    );
  });

  it("발송 직전 거름 — 비활성화된 참여자에게도, 모르는 kind 의 채널을 겨눈 알림은 누구에게도 가지 않는다", async () => {
    const db = await setup();
    const direct = await createDirectChannelForTest(db.db, {
      workspaceId: db.workspaceId,
      createdBy: db.mia,
      userIds: [db.admin],
      agentIds: [db.agentId],
    });
    const conversationId = await seedConversation(db.db, direct.id, { createdBy: db.mia });
    await db.db
      .update(memberships)
      .set({ deactivatedAt: new Date() })
      .where(eq(memberships.userId, db.admin))
      .run();
    await db.bus.emit("message.created", {
      message: agentMessage({
        channelId: direct.id,
        conversationId,
        authorId: db.agentId,
        mentions: { users: [db.admin, db.mia], agents: [] },
      }),
    });
    expect(db.got.map((batch) => batch.map((x) => x.userId))).toEqual([[db.mia]]);
    expect(await db.lookups.directParticipants(direct.id)).toEqual([db.mia]);
    expect(await db.lookups.directParticipants(db.channelId)).toBeNull();
    expect(await db.lookups.directParticipants(db.dm.id)).toBeNull();
    expect(await db.lookups.directParticipants(uuid())).toBeNull();
    await db.db.run(sql`UPDATE channels SET kind = 'zzz' WHERE id = ${db.channelId}`);
    expect(await db.lookups.directParticipants(db.channelId)).toEqual([]);
  });
});
