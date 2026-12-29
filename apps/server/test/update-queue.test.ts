/**
 * 업데이트의 줄(modules/connections/update-queue.ts) — 하나씩, 하던 실행이 끝난 뒤에, 두 번 보내지 않고, 서버가 다시 떠도 남는다. 실제
 * 서버의 길은 updates.routes.test.ts·runners.routes.test.ts·gateways.test.ts
 */
import type { RemoteUpdateAck } from "@dodok/shared";
import { eq } from "drizzle-orm";
import { v7 as uuid } from "uuid";
import { describe, expect, it, vi } from "vitest";
import { one } from "../src/db/client";
import { gateways, memberships, runnerTokens } from "../src/db/schema";
import { apiError } from "../src/http/errors";
import { createRemoteUpdates } from "../src/modules/connections/remote-updates";
import {
  BUSY_RETRY_MS,
  createUpdateQueue,
  GAVE_UP_MESSAGE,
  GIVE_UP_MS,
  NO_LONGER_ALLOWED_MESSAGE,
  PATIENCE_MS,
  PAUSE_MS,
  updateKey,
  type UpdateRef,
} from "../src/modules/connections/update-queue";
import { breakDb, newTestDb } from "./helpers/db";
import { insertGateway } from "./helpers/gateways";
import { addTestUser, insertRunnerToken, seedChannelWithAgent } from "./helpers/seed";

const DEADLINE = 180_000;
const NEW = "2.0.0";

async function setup() {
  const db = await newTestDb();
  const seed = await seedChannelWithAgent(db, { gatewayId: null });
  const { workspaceId } = seed;
  const person = async (handle: string, role: "admin" | "member") => {
    const id = await addTestUser(db, handle);
    await db.insert(memberships).values({ id: uuid(), workspaceId, userId: id, role });
    return id;
  };
  const admin = await person("boss", "admin");
  const mia = await person("mia", "member");
  const runner = async (label: string, ownerUserId = admin): Promise<UpdateRef> => {
    const id = await insertRunnerToken(db, workspaceId, label);
    await db.update(runnerTokens).set({ ownerUserId }).where(eq(runnerTokens.id, id));
    return { kind: "runner", id };
  };
  const a = await runner("a");
  const b = await runner("b");
  const g: UpdateRef = { kind: "gateway", id: uuid() };
  await insertGateway(db, workspaceId, { id: g.id, name: "집", url: "ws://home" });
  await db.update(gateways).set({ approvedAt: new Date() }).where(eq(gateways.id, g.id));

  let clock = Date.parse("2026-12-29T00:00:00Z");
  /** 붙은 것 — 버전과 붙은 때 */
  const live = new Map<string, { version: string; at: number }>();
  for (const ref of [a, b, g]) live.set(ref.id, { version: "1.0.0", at: clock - 1000 });
  const busy = new Map<string, number>();
  const sent: UpdateRef[] = [];
  const refuse = new Map<string, unknown>();
  let ack: (ref: UpdateRef) => Promise<RemoteUpdateAck> = async () => ({ ok: true });
  let resumed = 0;
  let onResume: (() => Promise<void>) | undefined;
  let duringPrepare: (() => Promise<void>) | undefined;
  const make = () => {
    const deferred: Array<() => void> = [];
    const updates = createRemoteUpdates({ now: () => clock });
    const target = (kind: UpdateRef["kind"]) => ({
      connected: (id: string) => live.has(id),
      prepare: async (id: string) => {
        await duringPrepare?.();
        if (refuse.has(id)) throw refuse.get(id);
        return {
          targetVersion: NEW,
          deadlineMs: DEADLINE,
          send: () => {
            sent.push({ kind, id });
            return ack({ kind, id });
          },
        };
      },
      view: (id: string) => {
        const now = live.get(id);
        const hello = now && { runnerVersion: now.version, connectedAt: new Date(now.at).toISOString() };
        return kind === "runner"
          ? updates.runnerView(id, hello ?? null)
          : updates.gatewayView(
              id,
              hello
                ? { version: hello.runnerVersion, bundleSha256: null, connectedAt: hello.connectedAt }
                : null,
              null,
            );
      },
      deadlineMs: DEADLINE,
    });
    const queue = createUpdateQueue({
      db,
      workspaceId,
      logger: { info: () => {}, warn: () => {} },
      updates,
      targets: { runner: target("runner"), gateway: target("gateway") },
      runs: {
        sent: async (id) => busy.get(id) ?? 0,
        resume: async () => {
          await onResume?.();
          resumed += 1;
        },
      },
      onChanged: async () => {},
      now: () => clock,
      defer: (fn) => void deferred.push(fn),
    });
    return { queue, updates, deferred };
  };
  const first = make();
  return {
    db,
    admin,
    mia,
    a,
    b,
    g,
    runner,
    ...first,
    make,
    live,
    busy,
    sent,
    refuse,
    resumes: () => resumed,
    setResume: (fn: typeof onResume) => void (onResume = fn),
    setDuringPrepare: (fn: typeof duringPrepare) => void (duringPrepare = fn),
    hello: (ref: UpdateRef) => {
      const now = live.get(ref.id)!;
      return { runnerVersion: now.version, connectedAt: new Date(now.at).toISOString() };
    },
    setAck: (fn: typeof ack) => void (ack = fn),
    forward: (ms: number) => void (clock += ms),
    /** 새 버전으로(또는 그대로) 다시 붙었다 */
    back: (ref: UpdateRef, version = NEW) => void live.set(ref.id, { version, at: (clock += 1000) }),
    row: (ref: UpdateRef) => {
      const t = ref.kind === "runner" ? runnerTokens : gateways;
      return one(
        db.select({ queued: t.updateQueuedAt, sent: t.updateSentAt }).from(t).where(eq(t.id, ref.id)),
      );
    },
    failure: (ref: UpdateRef) => {
      const s = first.updates.stateOf(updateKey(ref));
      return s?.state;
    },
  };
}

describe("업데이트의 줄", () => {
  it("하나씩 보낸다 — 앞의 것이 새 버전으로 다시 붙어야 다음이 나가고, 러너와 Gateway 가 한 줄이다", async () => {
    const h = await setup();
    expect((await h.queue.request([h.a, h.g, h.b], h.admin)).size).toBe(0);
    expect(h.sent).toEqual([h.a]);
    await h.queue.check();
    expect(h.sent).toHaveLength(1);
    expect((await h.queue.views()).get(updateKey(h.g))).toMatchObject({ waiting: "turn", pausing: false });
    h.back(h.a);
    await h.queue.check();
    expect(h.sent).toEqual([h.a, h.g]);
    h.back(h.g);
    await h.queue.check();
    expect(h.sent).toEqual([h.a, h.g, h.b]);
    h.back(h.b);
    await h.queue.check();
    expect(await h.row(h.b)).toEqual({ queued: null, sent: null });
    expect(h.sent).toHaveLength(3);
  });

  it("실행이 있는 것은 끊지 않고 기다린다 — 뒤의 것을 먼저 하고, 끝나면 보낸다. 업데이트하는 동안 새 실행을 붙든다", async () => {
    const h = await setup();
    h.busy.set(h.g.id, 1);
    await h.queue.request([h.g, h.a], h.admin);
    expect(h.sent).toEqual([h.a]);
    expect((await h.queue.views()).get(updateKey(h.g))?.waiting).toBe("runs");
    expect([h.queue.held(h.a.id), h.queue.held(h.g.id)]).toEqual([true, false]);
    h.back(h.a);
    await h.queue.check();
    expect(h.queue.held(h.a.id)).toBe(false);
    expect(h.resumes()).toBe(1);
    expect(h.sent).toHaveLength(1);
    h.busy.delete(h.g.id);
    await h.queue.check();
    expect(h.sent).toEqual([h.a, h.g]);
  });

  it("새 실행이 이어지면 한 번만, 정한 시간만 붙든다 — 그래도 안 끝나면 풀고 기다린다. 끊지는 않는다", async () => {
    const h = await setup();
    h.busy.set(h.a.id, 1);
    await h.queue.request([h.a], h.admin);
    h.forward(PATIENCE_MS - 1);
    await h.queue.check();
    expect(h.queue.held(h.a.id)).toBe(false);
    h.forward(1);
    await h.queue.check();
    expect(h.queue.held(h.a.id)).toBe(true);
    expect((await h.queue.views()).get(updateKey(h.a))).toMatchObject({ waiting: "runs", pausing: true });
    h.forward(PAUSE_MS);
    expect(h.queue.held(h.a.id)).toBe(false);
    await h.queue.check();
    expect(h.resumes()).toBe(1);
    h.forward(PATIENCE_MS * 3);
    await h.queue.check();
    expect(h.queue.held(h.a.id)).toBe(false);
    expect(h.sent).toEqual([]);
    h.busy.delete(h.a.id);
    await h.queue.check();
    expect(h.sent).toEqual([h.a]);
  });

  it("붙드는 것은 한 번에 한 연결이다", async () => {
    const h = await setup();
    h.busy.set(h.a.id, 1).set(h.b.id, 1);
    await h.queue.request([h.a, h.b], h.admin);
    h.forward(PATIENCE_MS);
    await h.queue.check();
    await h.queue.check();
    expect([h.queue.held(h.a.id), h.queue.held(h.b.id)].filter(Boolean)).toHaveLength(1);
  });

  it("하루가 지나도 못 보내면 그만두고 까닭을 남긴다", async () => {
    const h = await setup();
    h.live.delete(h.a.id);
    await h.queue.enqueue(h.a, h.admin);
    h.forward(GIVE_UP_MS + 1);
    await h.queue.check();
    expect(await h.row(h.a)).toEqual({ queued: null, sent: null });
    expect(h.updates.runnerView(h.a.id, null)).toMatchObject({ state: "failed", message: GAVE_UP_MESSAGE });
  });

  it("실패는 이어 가고, 응답이 없으면 같은 종류의 나머지를 멈춘다 — 다른 종류는 간다. 「계속」 이면 이어 간다", async () => {
    const h = await setup();
    const c = await h.runner("c");
    h.live.set(c.id, { version: "1.0.0", at: 0 });
    await h.queue.request([h.a, h.b, c, h.g], h.admin);
    // 옛 버전으로 돌아왔다 — 실패지만 살아 있다
    h.back(h.a, "1.0.0");
    await h.queue.check();
    expect(h.sent).toEqual([h.a, h.b]);
    h.live.delete(h.b.id);
    h.forward(DEADLINE + 1);
    await h.queue.check();
    expect(h.sent).toEqual([h.a, h.b, h.g]);
    expect((await h.queue.views()).get(updateKey(c))?.waiting).toBe("halted");
    h.back(h.g);
    await h.queue.check();
    expect(h.sent).toHaveLength(3);
    // 서버가 다시 떠도 멈춘 채다
    const rebooted = h.make();
    await rebooted.queue.boot();
    await rebooted.queue.check();
    expect(h.sent).toHaveLength(3);
    expect((await rebooted.queue.views()).get(updateKey(c))?.waiting).toBe("halted");
    h.forward(1);
    await rebooted.queue.resume([c]);
    await rebooted.queue.check();
    expect(h.sent.at(-1)).toEqual(c);
  });

  it("응답이 없던 것이 늦게 새 버전으로 붙으면 멈춤이 풀린다", async () => {
    const h = await setup();
    await h.queue.request([h.a, h.b], h.admin);
    h.live.delete(h.a.id);
    h.forward(DEADLINE + 1);
    await h.queue.check();
    expect(h.sent).toHaveLength(1);
    h.back(h.a);
    await h.queue.check();
    expect(h.sent).toEqual([h.a, h.b]);
  });

  it("서버가 다시 떠도 줄이 남고, 앞의 서버가 보낸 것은 다시 보내지 않고 그 끝을 기다린다", async () => {
    const h = await setup();
    await h.queue.request([h.a, h.b], h.admin);
    h.queue.close();
    const next = h.make();
    await next.queue.boot();
    // 서버가 꺼졌으니 설치하던 러너도 옛 버전으로 다시 붙는다 — 끝난 것이 아니다
    h.back(h.a, "1.0.0");
    await next.queue.check();
    expect(h.sent).toEqual([h.a]);
    expect(next.queue.held(h.a.id)).toBe(true);
    const before = h.resumes();
    h.back(h.a);
    await next.queue.check();
    expect(h.sent).toEqual([h.a, h.b]);
    // 그사이 줄에 선 실행을 푼다
    expect(h.resumes()).toBe(before + 1);
  });

  it("붙드는 중에 보낼 수 없게 되면 곧바로 푼다 — 줄이 비어도", async () => {
    const h = await setup();
    h.busy.set(h.a.id, 1);
    await h.queue.request([h.a], h.admin);
    h.forward(PATIENCE_MS);
    await h.queue.check();
    expect(h.queue.held(h.a.id)).toBe(true);
    h.busy.clear();
    h.refuse.set(h.a.id, apiError("ADAPTER_UNAVAILABLE", "npm 레지스트리에 연결할 수 없습니다"));
    await h.queue.check();
    expect(h.queue.held(h.a.id)).toBe(false);
    expect(h.resumes()).toBe(1);
    expect(h.failure(h.a)).toBe("failed");
  });

  it("기다리는 사이 이미 최신이 됐으면 실패로 남기지 않는다", async () => {
    const h = await setup();
    h.busy.set(h.a.id, 1);
    await h.queue.request([h.a], h.admin);
    h.busy.clear();
    h.refuse.set(h.a.id, apiError("CONFLICT", "이미 최신 버전입니다", { reason: "invalid_version" }));
    await h.queue.check();
    expect(h.failure(h.a)).toBeUndefined();
    expect(await h.row(h.a)).toEqual({ queued: null, sent: null });
  });

  it("푸는 것이 던져도 다시 보고, 다음에 다시 푼다", async () => {
    const h = await setup();
    await h.queue.request([h.a], h.admin);
    h.back(h.a);
    h.setResume(async () => {
      throw new Error("DB");
    });
    h.deferred.length = 0;
    await expect(h.queue.check()).rejects.toThrow("DB");
    expect(h.resumes()).toBe(0);
    h.setResume(undefined);
    await h.queue.check();
    expect(h.resumes()).toBe(1);
  });

  it("준비하는 사이 실행이 시작됐거나 취소했으면 보내지 않는다", async () => {
    for (const cut of ["run", "cancel"] as const) {
      const h = await setup();
      h.busy.set(h.a.id, 1);
      await h.queue.request([h.a], h.admin);
      h.busy.clear();
      h.setDuringPrepare(async () => {
        if (cut === "run") h.busy.set(h.a.id, 1);
        else await h.queue.cancel(h.a);
      });
      await h.queue.check();
      expect(h.sent).toEqual([]);
      expect((await h.row(h.a))?.queued === null).toBe(cut === "cancel");
    }
  });

  it("설치하는 동안 연결만 잠깐 끊긴 것은 실패가 아니다 — 받아들였다는 답이 오기 전에 옛 버전으로 붙었다", async () => {
    const h = await setup();
    let answer: (a: RemoteUpdateAck) => void = () => {};
    h.setAck(() => new Promise((resolve) => (answer = resolve)));
    const asked = h.queue.request([h.a, h.b], h.admin);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.back(h.a, "1.0.0");
    expect(h.updates.runnerView(h.a.id, h.hello(h.a))).toMatchObject({ state: "updating" });
    expect(h.queue.held(h.a.id)).toBe(true);
    answer({ ok: true });
    await asked;
    h.back(h.a, "1.0.0");
    expect(h.updates.runnerView(h.a.id, h.hello(h.a))).toMatchObject({ state: "failed" });
  });

  it("보내기 전에 줄을 비운다 — 보내다가 서버가 죽어도 두 번 보내지 않는다", async () => {
    const h = await setup();
    let atSend: unknown;
    h.setAck(async (ref) => {
      atSend = await h.db.section(async () => h.row(ref));
      return { ok: true };
    });
    await h.queue.request([h.a], h.admin);
    expect(atSend).toEqual({ queued: null, sent: expect.any(Date) });
  });

  it("시킨 사람이 그사이 권한을 잃으면 보내지 않는다 — 내려간 관리자, 넘긴 연결, 비활성 멤버", async () => {
    const h = await setup();
    const mine = await h.runner("mine", h.mia);
    const gone = await h.runner("gone", h.mia);
    for (const ref of [mine, gone]) h.live.set(ref.id, { version: "1.0.0", at: 0 });
    for (const ref of [h.a, h.g, mine, gone]) h.busy.set(ref.id, 1);
    await h.queue.request([h.a, h.g], h.admin);
    await h.queue.request([mine, gone], h.mia);
    await h.db.update(memberships).set({ role: "member" }).where(eq(memberships.userId, h.admin));
    // 자기 것이던 a 는 관리자가 아니어도 된다. 남의 것이던 g 는 안 된다
    await h.db.update(runnerTokens).set({ ownerUserId: h.admin }).where(eq(runnerTokens.id, gone.id));
    h.busy.clear();
    await h.queue.check();
    expect(h.sent).toEqual([h.a]);
    await h.db.update(memberships).set({ deactivatedAt: new Date() }).where(eq(memberships.userId, h.mia));
    h.back(h.a);
    await h.queue.check();
    expect(h.sent).toEqual([h.a]);
    for (const ref of [h.g, gone, mine]) {
      expect(await h.row(ref)).toEqual({ queued: null, sent: null });
      expect(h.failure(ref)).toBe("failed");
    }
    expect(h.updates.runnerView(gone.id, null)).toMatchObject({ message: NO_LONGER_ALLOWED_MESSAGE });
  });

  it("그 컴퓨터가 바쁘다고 하면 줄에 남기고 조금 뒤 다시 — 다른 거절은 까닭을 남기고 다음으로", async () => {
    const h = await setup();
    const no = (reason: "busy" | "disabled") => ({ ok: false as const, reason, message: `못 함 ${reason}` });
    h.setAck(async (ref) =>
      ref.id === h.a.id ? no("busy") : ref.id === h.b.id ? no("disabled") : { ok: true },
    );
    const errors = await h.queue.request([h.a, h.b, h.g], h.admin);
    expect([...errors.keys()]).toEqual([updateKey(h.b)]);
    expect(h.sent).toEqual([h.a, h.b, h.g]);
    expect((await h.row(h.a))?.queued).toEqual(expect.any(Date));
    expect(h.failure(h.b)).toBe("failed");
    h.back(h.g);
    await h.queue.check();
    expect(h.sent).toHaveLength(3);
    h.setAck(async () => ({ ok: true }));
    h.forward(BUSY_RETRY_MS);
    await h.queue.check();
    expect(h.sent.at(-1)).toEqual(h.a);
  });

  it("지금 할 수 없는 것은 줄에 두지 않고 까닭을 돌려준다", async () => {
    const h = await setup();
    h.refuse.set(h.a.id, apiError("CONFLICT", "원격 업데이트를 껐습니다", { reason: "disabled" }));
    await expect(h.queue.requestOne(h.a, h.admin)).rejects.toThrow("원격 업데이트를 껐습니다");
    expect(await h.row(h.a)).toEqual({ queued: null, sent: null });
    expect(await h.queue.requestOne(h.b, h.admin)).toMatchObject({ state: "updating" });
    await expect(h.queue.requestOne(h.b, h.admin)).rejects.toThrow("이미 업데이트하는 중입니다");
    expect(await h.queue.requestOne(h.g, h.admin)).toBeNull();
  });

  it("취소하면 나가지 않고, 없는 것의 취소는 false. 폐기한 러너와 꺼 둔 Gateway 도 줄에서 빠진다", async () => {
    const h = await setup();
    for (const ref of [h.a, h.b, h.g]) h.busy.set(ref.id, 1);
    await h.queue.request([h.a, h.b, h.g], h.admin);
    expect(await h.queue.cancel(h.a)).toBe(true);
    expect(await h.queue.cancel(h.a)).toBe(false);
    await h.db.update(runnerTokens).set({ revokedAt: new Date() }).where(eq(runnerTokens.id, h.b.id));
    await h.db.update(gateways).set({ enabled: false }).where(eq(gateways.id, h.g.id));
    h.busy.clear();
    await h.queue.check();
    expect(h.sent).toEqual([]);
    expect((await h.queue.views()).size).toBe(0);
  });

  it("다시 눌러도 처음 시각을 둔다", async () => {
    const h = await setup();
    h.busy.set(h.a.id, 1);
    await h.queue.request([h.a], h.admin);
    const at = await h.queue.view(h.a);
    h.forward(5000);
    await h.queue.request([h.a], h.admin);
    expect(await h.queue.view(h.a)).toEqual(at);
  });

  it("닫은 뒤에는 미룬 판정이 DB 를 읽지 않는다", async () => {
    const h = await setup();
    await h.queue.enqueue(h.a, h.admin);
    h.queue.close();
    breakDb(h.db);
    for (const fn of h.deferred.splice(0)) fn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.sent).toEqual([]);
  });
});
