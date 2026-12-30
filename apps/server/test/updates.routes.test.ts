/**
 * 업데이트 한꺼번에 `/updates`(작은 개선 셋 스펙 2장) — 관리하는 연결만 보고 고른다. 그리고 업데이트하는 동안 새 실행을 보내지 않고 줄에
 * 두었다가 다시 붙으면 보낸다(실제 서버와 가짜 러너)
 */
import { type Channel, IssueRunnerTokenResult, type UpdateRef, UpdatesResponse } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { gateways, runnerTokens, runs } from "../src/db/schema";
import { createUserMessage } from "../src/modules/messages/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { type FakeRunner, startFakeRunner } from "./fakes/fake-runner";
import { insertGateway } from "./helpers/gateways";
import { channelConversation, createRunnerAgentForTest } from "./helpers/seed";

const CAPS = ["threads", "interrupt", "approvals", "attachments", "remoteUpdate"];
const NEW = "0.9.0";

describe("업데이트 한꺼번에 /updates", () => {
  let app: App;
  type Who = "owner" | "admin" | "member" | "other";
  const headers = {} as Record<Who, { authorization: string }>;
  const ids = {} as Record<Who, string>;
  const fakes: FakeRunner[] = [];

  beforeAll(async () => {
    app = await bootTestApp(
      {},
      {
        adapters: [new FakeAdapter()],
        runnerAdapter: true,
        latestRunner: { get: async () => NEW, peek: () => ({ value: NEW, fresh: true }) },
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    headers.owner = (await login(app)).headers;
    ids.owner = app.ownerUserId;
    for (const who of ["admin", "member", "other"] as const) {
      const user = await userWithRole(app, `upd-${who}`, who === "admin" ? "admin" : "member");
      headers[who] = { authorization: `Bearer ${user.token}` };
      ids[who] = user.id;
    }
  });
  afterEach(async () => {
    for (const f of fakes.splice(0)) f.close();
    await app.db.update(runnerTokens).set({ revokedAt: new Date() });
  });
  afterAll(async () => {
    await app.close();
  });

  const runner = async (who: Who, hello: Record<string, unknown> = {}) => {
    const label = `${who}-${uuid().slice(-6)}`;
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/setup/runner-tokens",
      headers: headers[who],
      payload: { label },
    });
    const issued = IssueRunnerTokenResult.parse(res.json());
    const fake = await startFakeRunner({
      url: app.url,
      token: issued.token,
      hello: { runnerVersion: "0.8.0", capabilities: CAPS, ...hello },
    });
    fakes.push(fake);
    const ref: UpdateRef = { kind: "runner", id: issued.record.id };
    return { ref, fake, label };
  };
  const list = async (who: Who) => {
    const res = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/orgs/default/updates",
      headers: headers[who],
    });
    expect(res.statusCode, res.body).toBe(200);
    return UpdatesResponse.parse(res.json()).items;
  };
  const post = (who: Who, items: UpdateRef[], path = "") =>
    app.fastify.inject({
      method: "POST",
      url: `/api/v1/orgs/default/updates${path}`,
      headers: headers[who],
      payload: { items },
    });

  it("목록은 관리하는 연결만 — 멤버는 자기 것, 관리자와 소유자는 모두. 남의 것은 이름도 없다", async () => {
    const mine = await runner("member");
    const theirs = await runner("admin");
    const seen = async (who: Who) =>
      (await list(who))
        .filter((i) => i.kind === "runner")
        .map((i) => i.name)
        .sort();
    expect(await seen("member")).toEqual([mine.label]);
    expect(await seen("other")).toEqual([]);
    for (const who of ["owner", "admin"] as const)
      expect(await seen(who)).toEqual([mine.label, theirs.label].sort());
    const res = await app.fastify.inject({
      method: "GET",
      url: "/api/v1/orgs/default/updates",
      headers: headers.member,
    });
    expect(res.body).not.toContain(theirs.label);
  });

  it("남의 연결이 하나라도 섞이면 아무것도 하지 않는다 — 보내기, 계속, 취소", async () => {
    const mine = await runner("member");
    const theirs = await runner("admin");
    expect((await post("member", [mine.ref, theirs.ref])).statusCode).toBe(403);
    expect((await post("member", [theirs.ref], "/resume")).statusCode).toBe(403);
    expect((await post("member", [mine.ref, { kind: "runner", id: uuid() }])).statusCode).toBe(404);
    expect((await post("member", [])).statusCode).toBe(400);
    const del = (who: Who) =>
      app.fastify.inject({
        method: "DELETE",
        url: `/api/v1/orgs/default/updates/runner/${theirs.ref.id}`,
        headers: headers[who],
      });
    expect((await del("member")).statusCode).toBe(403);
    expect([...mine.fake.updateRequests, ...theirs.fake.updateRequests]).toEqual([]);
    expect((await post("member", [mine.ref])).statusCode).toBe(202);
    expect(mine.fake.updateRequests).toEqual([{ version: NEW }]);
  });

  it("관리자가 남의 것까지 고르면 하나씩 나가고, 할 수 없는 것은 까닭과 함께 돌아온다", async () => {
    const a = await runner("member");
    const b = await runner("admin");
    const off = await runner("owner", { capabilities: [...CAPS, "remoteUpdateOff"] });
    const res = await post("admin", [a.ref, off.ref, b.ref]);
    expect(res.json()).toEqual({
      refused: [{ ...off.ref, message: "이 머신에서 원격 업데이트를 껐습니다" }],
    });
    expect([a, b, off].map((r) => r.fake.updateRequests.length)).toEqual([1, 0, 0]);
    expect((await list("admin")).find((i) => i.id === b.ref.id)?.queued).toMatchObject({ waiting: "turn" });
    a.fake.disconnect();
    await a.fake.reconnect({ hello: { runnerVersion: NEW, capabilities: CAPS } });
    await vi.waitFor(() => expect(b.fake.updateRequests).toHaveLength(1));
  });

  it("갈래 — 할 수 있는 것, 옛 버전, 꺼 둔 것, 끊긴 것. 최신은 없다. 끊긴 채 진행 중이어도 줄이 남는다", async () => {
    const ok = await runner("owner");
    const old = await runner("owner", { capabilities: ["threads"] });
    const off = await runner("owner", { capabilities: [...CAPS, "remoteUpdateOff"] });
    const gone = await runner("owner");
    const current = await runner("owner", { runnerVersion: NEW });
    gone.fake.disconnect();
    await vi.waitFor(async () =>
      expect((await list("owner")).find((i) => i.id === gone.ref.id)?.state).toBe("offline"),
    );
    const items = await list("owner");
    const of = (r: { ref: UpdateRef }) => items.find((i) => i.id === r.ref.id);
    expect(of(ok)).toMatchObject({
      state: "ready",
      version: "0.8.0",
      latest: NEW,
      queued: null,
      update: null,
    });
    expect(of(old)).toMatchObject({ state: "manual", reason: "unsupported" });
    expect(of(off)).toMatchObject({ state: "manual", reason: "off" });
    expect(of(gone)).toMatchObject({ version: null });
    expect(of(current)).toBeUndefined();
    await post("owner", [ok.ref]);
    ok.fake.disconnect();
    await vi.waitFor(async () =>
      expect((await list("owner")).find((i) => i.id === ok.ref.id)).toMatchObject({
        state: "offline",
        // 끊긴 동안에도 시작할 때의 버전을 보인다
        version: "0.8.0",
        update: { state: "updating" },
      }),
    );
  });

  it("실패한 뒤 손으로 올려 최신이 되면 목록에서 빠진다", async () => {
    const r = await runner("owner");
    await post("owner", [r.ref]);
    r.fake.disconnect();
    await r.fake.reconnect();
    const at = async () => (await list("owner")).find((i) => i.id === r.ref.id);
    await vi.waitFor(async () => expect((await at())?.update).toMatchObject({ state: "failed" }));
    r.fake.disconnect();
    await r.fake.reconnect({ hello: { runnerVersion: NEW, capabilities: CAPS } });
    await vi.waitFor(async () => expect(await at()).toBeUndefined());
  });

  it("꺼 두었거나 승인 전인 Gateway 는 없고, 플러그인이 끊긴 Gateway 는 끊긴 것으로 보인다", async () => {
    const id = uuid();
    await insertGateway(app.db, app.workspaceId, { id, name: `gw-${id.slice(-6)}`, url: "ws://127.0.0.1:9" });
    const at = async () => (await list("owner")).find((i) => i.id === id)?.state;
    await app.db.update(gateways).set({ approvedAt: null }).where(eq(gateways.id, id));
    expect(await at()).toBeUndefined();
    await app.db.update(gateways).set({ approvedAt: new Date() }).where(eq(gateways.id, id));
    expect(await at()).toBe("offline");
    await app.db.update(gateways).set({ enabled: false }).where(eq(gateways.id, id));
    expect(await at()).toBeUndefined();
  });

  /** 그 러너의 에이전트를 채널에 두고 부른다 */
  const mention = async (r: { ref: UpdateRef }, program: "claude" | "codex") => {
    const handle = `held-${uuid().slice(-6)}`;
    const { agent } = await createRunnerAgentForTest(app.db, {
      workspaceId: app.workspaceId,
      handle,
      name: handle,
      runnerTokenId: r.ref.id,
      relPath: handle,
      program,
    });
    const call = async (url: string, payload: object) =>
      app.fastify.inject({ method: "POST", url: `/api/v1${url}`, headers: headers.owner, payload });
    const { channel } = (await call("/channels", { name: handle })).json() as { channel: Channel };
    await call(`/channels/${channel.id}/members`, { memberType: "agent", memberId: agent.id });
    const message = await createUserMessage(app.db, app.bus, {
      conversationId: await channelConversation(app.db, channel.id),
      authorId: ids.owner,
      bodyMd: `@${handle} 봐 줘`,
      clientMsgId: uuid(),
    });
    await app.services.router.routeMessage(message);
    return async () =>
      (await app.db.select({ s: runs.status }).from(runs).where(eq(runs.agentId, agent.id))).map((x) => x.s);
  };

  describe.each(["claude", "codex"] as const)("%s 의 실행", (program) => {
    it("업데이트하는 동안 부르면 실패하지 않고 줄에 섰다가, 새 버전으로 다시 붙으면 나간다", async () => {
      const r = await runner("owner");
      await post("owner", [r.ref]);
      expect(r.fake.updateRequests).toHaveLength(1);
      const statuses = await mention(r, program);
      expect(await statuses()).toEqual(["queued"]);
      r.fake.disconnect();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await statuses()).toEqual(["queued"]);
      expect(r.fake.runStarts).toEqual([]);
      await r.fake.reconnect({ hello: { runnerVersion: NEW, capabilities: CAPS } });
      await vi.waitFor(() => expect(r.fake.runStarts.map((s) => s.agent.program)).toEqual([program]));
      await vi.waitFor(async () => expect(await statuses()).toEqual(["done"]));
    });

    it("도는 동안에는 업데이트를 보내지 않고, 끝나면 보낸다", async () => {
      const r = await runner("owner");
      let end = () => {};
      r.fake.script = (run) =>
        new Promise((resolve) => {
          end = () => {
            run.final("끝");
            resolve();
          };
        });
      const statuses = await mention(r, program);
      await vi.waitFor(() => expect(r.fake.runStarts.map((s) => s.agent.program)).toEqual([program]));
      await post("owner", [r.ref]);
      expect(r.fake.updateRequests).toEqual([]);
      expect((await list("owner")).find((i) => i.id === r.ref.id)?.queued).toMatchObject({ waiting: "runs" });
      end();
      await vi.waitFor(async () => expect(await statuses()).toEqual(["done"]));
      await vi.waitFor(() => expect(r.fake.updateRequests).toHaveLength(1));
    });
  });
});
