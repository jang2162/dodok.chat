/**
 * 비공개 채널의 도구 승인 — 참여한 관리자와, 그 에이전트와 DM 할 수 있는 참여자가 결정한다. 판정은 누르는 순간의 값으로 하고, 푸시와 「답
 * 필요」 가 같은 사람을 고른다. 규칙의 표는 packages/shared/test/approvals.test.ts
 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import type { DmAccess } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { approvals, boardItems, boardQuestions } from "../src/db/schema";
import { getApproval } from "../src/modules/approvals/store";
import { LIMITS } from "../src/modules/ops/limits";
import { createTriggerLookups } from "../src/modules/push/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { newAgent } from "./helpers/control";
import { bearer, type Room, seedRoom, type User } from "./helpers/private";
import { connectWire, type WireClient } from "./helpers/wire";
import { browserOf } from "./helpers/session";

describe("비공개 채널의 도구 승인", () => {
  let app: App;
  const adapter = new FakeAdapter();
  let owner: User;
  let mia: User;
  let jun: User;
  let kai: User;
  let agentId: string;
  let room: Room;
  let sockets: WireClient[] = [];

  beforeAll(async () => {
    const wire = { perMin: 100_000, burst: 100_000 };
    app = await bootTestApp(
      {},
      {
        adapters: [adapter],
        privateChannels: true,
        limits: {
          ...LIMITS,
          restPerMin: 100_000,
          wire: { heavy: wire, replay: wire, approval: wire, chatter: wire },
        },
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = { id: app.ownerUserId, token: (await login(app)).token };
    mia = await userWithRole(app, "mia", "member");
    jun = await userWithRole(app, "jun", "member");
    kai = await userWithRole(app, "kai", "admin");
  }, 60_000);
  afterAll(async () => {
    for (const s of sockets) s.close();
    await app.close();
  });

  const call = async (as: User, method: string, path: string, payload?: object) => {
    const res = await app.fastify.inject({
      method: method as "GET",
      url: `/api/v1${path.startsWith("/members/") ? "" : "/orgs/default"}${path}`,
      headers: bearer(as),
      ...(payload === undefined ? {} : { payload }),
    });
    if (res.statusCode >= 300) throw new Error(`${method} ${path} ${res.statusCode} ${res.body}`);
    return res;
  };
  const at = (tail: string) => `/channels/${room.channelId}${tail}`;
  const access = async (dmAccess: DmAccess) => call(owner, "PATCH", `/agents/${agentId}`, { dmAccess });
  const invite = async (user: User) =>
    call(mia, "POST", at("/members"), { memberType: "user", memberId: user.id });
  const kick = async (as: User, user: User) => call(as, "DELETE", at(`/members/${user.id}`));
  const role = async (user: User, to: "admin" | "member") => {
    const res = await app.fastify.inject({
      method: "PATCH",
      url: `/api/v1/members/${user.id}`,
      headers: await browserOf(app, owner.token),
      payload: { role: to },
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  const pend = async (requestedBy: string | null, kind = "exec") => {
    await app.db
      .update(approvals)
      .set({
        kind,
        requestedBy,
        status: "pending",
        allowedDecisions: ["allow-once", "allow-always", "deny"],
      } as never)
      .where(eq(approvals.id, room.approvalId));
  };

  /** 미아가 만든 비공개 채널에 준이 참여하고, 미아가 시킨 실행이 승인을 묻는다 */
  beforeEach(async () => {
    for (const s of sockets) s.close();
    sockets = [];
    agentId = (await newAgent(app, `scribe${uuid().slice(-6)}`)).id;
    room = await seedRoom(app, {
      mark: `비밀${uuid().slice(-6)}`,
      creator: mia,
      people: [jun],
      agentId,
      admin: kai,
    });
    // 현황판의 질문이 「답 필요」 를 켜지 않게
    await app.db
      .update(boardQuestions)
      .set({ status: "answered" })
      .where(eq(boardQuestions.id, room.questionId));
    await app.db
      .update(boardItems)
      .set({ status: "in_progress", attentionReason: null })
      .where(eq(boardItems.id, room.itemId));
    const people = [mia.id, jun.id];
    await call(mia, "POST", at("/visibility"), { visibility: "private", participants: people });
    await pend(mia.id);
  });

  /** 누른다 — 어댑터까지 갔으면 판정을 지난 것이다(가짜 어댑터는 심어 둔 이 승인을 모른다) */
  async function press(user: User, decision = "allow-once"): Promise<string> {
    const socket = await connectWire(app, user.token);
    const before = adapter.calls.resolveApproval.length;
    try {
      const ack = (await socket.emitWithAck("approval.resolve", {
        approvalId: room.approvalId,
        decision,
      } as never)) as { ok: boolean; error?: { code: string } };
      if (adapter.calls.resolveApproval.length > before) return "ok";
      return ack.ok ? "?" : ack.error!.code;
    } finally {
      socket.close();
    }
  }
  /** 연결한 순간의 「답 필요」 */
  const needsReply = async (user: User): Promise<boolean> => (await listen(user)).now();
  async function listen(user: User) {
    const socket = await connectWire(app, user.token);
    sockets.push(socket);
    // 스냅숏은 비어 있어도 온다 — 그 전에 읽으면 「없다」 와 「아직 모른다」 를 가르지 못한다
    let value: boolean | undefined;
    socket.onAny((event: string, p: unknown) => {
      const {
        channels,
        channelId,
        needsReply: needs,
      } = p as {
        channels?: { channelId: string; needsReply: boolean }[];
        channelId?: string;
        needsReply?: boolean;
      };
      if (event === "channel.work.snapshot")
        value = channels!.some((c) => c.channelId === room.channelId && c.needsReply);
      if (event === "channel.work" && channelId === room.channelId) value = needs!;
    });
    await vi.waitFor(() => expect(value).toBeDefined(), 5_000);
    return {
      now: () => value!,
      /** 바뀐 값이 올 때까지 */
      becomes: async (wanted: boolean) => vi.waitFor(() => expect(value).toBe(wanted), 5_000),
    };
  }
  /** 누르기, 푸시, 「답 필요」 가 고르는 사람이 모두 이것인지 */
  async function expectDeciders(...expected: User[]) {
    const names = new Map([owner, mia, jun, kai].map((u, i) => [u.id, ["owner", "mia", "jun", "kai"][i]!]));
    const want = expected.map((u) => names.get(u.id)!).sort();
    const approval = (await getApproval(app.db, room.approvalId))!;
    const push = await createTriggerLookups(app.db, app.workspaceId).approvalDeciders(approval);
    expect(push.map((id) => names.get(id)).sort(), "푸시").toEqual(want);
    const [pressed, waiting]: string[][] = [[], []];
    for (const u of [owner, mia, jun, kai]) {
      if (await needsReply(u)) waiting!.push(names.get(u.id)!);
      if ((await press(u)) === "ok") pressed!.push(names.get(u.id)!);
    }
    expect(pressed!.sort(), "누르기").toEqual(want);
    expect(waiting!.sort(), "답 필요").toEqual(want);
  }

  it("DM 이 관리자에게만 열린 에이전트(기본값)는 참여한 관리자만 — 없으면 아무도", async () => {
    await expectDeciders();
    await invite(kai);
    await expectDeciders(kai);
  });

  it("DM 이 모두에게 열린 에이전트는 참여자 누구나 — 시킨 사람이 나갔어도 같다", async () => {
    await access("everyone");
    await expectDeciders(mia, jun);
    await kick(mia, mia);
    await expectDeciders(jun);
  });

  it("시킨 사람이 없는 실행은 채널 관리자와 참여한 관리자", async () => {
    await access("everyone");
    await invite(kai);
    await pend(null);
    await expectDeciders(mia, kai);
  });

  it("꺼진 에이전트면 참여한 관리자만", async () => {
    await access("everyone");
    await invite(kai);
    await app.db.section(async () => {
      const { agents } = await import("../src/db/schema");
      await app.db.update(agents).set({ enabled: false }).where(eq(agents.id, agentId));
    });
    await expectDeciders(kai);
  });

  it("확인 카드는 시킨 사람만이다", async () => {
    await access("everyone");
    await invite(kai);
    await pend(mia.id, "dodok_control");
    expect(await press(jun)).toBe("FORBIDDEN");
    expect(await press(kai)).toBe("FORBIDDEN");
    expect(await needsReply(mia)).toBe(true);
    expect(await needsReply(kai)).toBe(false);
  });

  describe("카드가 뜬 뒤 바뀌면 누르는 순간의 값으로 본다", () => {
    it("관리자에서 내려오면 결정하지 못한다", async () => {
      await invite(kai);
      expect(await press(kai)).toBe("ok");
      const seen = await listen(kai);
      expect(seen.now()).toBe(true);
      await role(kai, "member");
      try {
        expect(await press(kai)).toBe("FORBIDDEN");
        await seen.becomes(false);
      } finally {
        await role(kai, "admin");
      }
    });

    it("에이전트의 DM 허용을 좁히면 참여자는 결정하지 못한다 — 「항상 허용」 도 같은 문이다", async () => {
      await access("everyone");
      expect(await press(jun, "allow-always")).toBe("ok");
      const seen = await listen(jun);
      expect(seen.now()).toBe(true);
      await access("admins");
      expect(await press(jun, "allow-always")).toBe("FORBIDDEN");
      expect(await press(mia, "deny")).toBe("FORBIDDEN");
      await seen.becomes(false);
      await access("everyone");
      await seen.becomes(true);
    });

    it("내보내면 없는 승인과 같다 — 관리자여도", async () => {
      await access("everyone");
      await invite(kai);
      for (const user of [jun, kai]) {
        expect(await press(user)).toBe("ok");
        await kick(mia, user);
        expect(await press(user)).toBe("NOT_FOUND");
      }
    });

    it("채널 관리자가 바뀌면 이어받은 사람이 결정한다", async () => {
      await access("everyone");
      await pend(null);
      expect(await press(jun)).toBe("FORBIDDEN");
      const seen = await listen(jun);
      expect(seen.now()).toBe(false);
      await kick(mia, mia);
      expect(await press(jun)).toBe("ok");
      await seen.becomes(true);
    });

    it("채널 관리자가 비활성이 되어도 이어받은 사람에게 간다", async () => {
      await access("everyone");
      await pend(null);
      const seen = await listen(jun);
      await call(owner, "POST", `/members/${mia.id}/deactivate`);
      try {
        await seen.becomes(true);
        expect(await press(jun)).toBe("ok");
      } finally {
        // 세션이 지워졌다 — 뒤의 시험은 새 사람으로
        mia = await userWithRole(app, `m${uuid().slice(-6)}`, "member");
      }
    });
  });

  it("관리자를 초대하면 그 사람에게 바로 「답 필요」 가 간다", async () => {
    const seen = await listen(kai);
    expect(seen.now()).toBe(false);
    await invite(kai);
    await seen.becomes(true);
  });

  it("현황판의 질문은 물은 사람, 참여한 관리자, 채널 관리자가 답한다 — 에이전트의 DM 허용은 보지 않는다", async () => {
    const ask = async (askedTo: string[]) => {
      await app.db
        .update(boardQuestions)
        .set({ status: "open", askedTo } as never)
        .where(eq(boardQuestions.id, room.questionId));
      await app.db
        .update(boardItems)
        .set({ status: "needs_you", attentionReason: "question" })
        .where(eq(boardItems.id, room.itemId));
    };
    const answer = async (as: User) =>
      (
        await app.fastify.inject({
          method: "POST",
          url: `/api/v1/orgs/default/board-questions/${room.questionId}/answer`,
          headers: bearer(as),
          payload: { answers: [{ questionId: "q1", optionId: "a" }] },
        })
      ).statusCode;
    await ask([owner.id]);
    expect(await answer(jun)).toBe(403);
    expect(await answer(owner)).toBe(404);
    expect(await answer(mia)).toBeLessThan(300);
    await invite(kai);
    await ask([owner.id]);
    expect(await answer(kai)).toBeLessThan(300);
  });
});
