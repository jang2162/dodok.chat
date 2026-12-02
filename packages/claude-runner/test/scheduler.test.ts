import { describe, expect, it } from "vitest";
import { createScheduler } from "../src/scheduler";

/** 끝을 테스트가 쥐는 일 — 받은 signal 도 남긴다 */
function deferredJob() {
  let finish!: () => void;
  const done = new Promise<void>((r) => (finish = r));
  const job = {
    started: false,
    signal: undefined as AbortSignal | undefined,
    run: (signal: AbortSignal) => {
      job.started = true;
      job.signal = signal;
      return done;
    },
    finish: () => finish(),
  };
  return job;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("createScheduler", () => {
  it("상한 3 — 넷째는 queuedPosition 1, 하나가 끝나면 시작한다", async () => {
    const s = createScheduler(3);
    const jobs = [0, 1, 2, 3, 4].map(() => deferredJob());
    expect(s.submit("r0", "s0", jobs[0]!.run)).toEqual({});
    expect(s.submit("r1", "s1", jobs[1]!.run)).toEqual({});
    expect(s.submit("r2", "s2", jobs[2]!.run)).toEqual({});
    expect(s.submit("r3", "s3", jobs[3]!.run)).toEqual({ queuedPosition: 1 });
    expect(s.submit("r4", "s4", jobs[4]!.run)).toEqual({ queuedPosition: 2 });
    expect(jobs[3]!.started).toBe(false);
    jobs[1]!.finish();
    await tick();
    expect(jobs[3]!.started).toBe(true);
    expect(jobs[4]!.started).toBe(false);
  });

  it("일이 던져도 자리를 돌려준다", async () => {
    const s = createScheduler(1);
    const next = deferredJob();
    s.submit("r0", "s0", () => Promise.reject(new Error("boom")));
    expect(s.submit("r1", "s1", next.run)).toEqual({ queuedPosition: 1 });
    await tick();
    expect(next.started).toBe(true);
  });

  it("같은 세션이 돌고 있으면 기다렸다가 앞 일이 끝난 뒤 시작한다 — 서버는 앞 런의 final 을 받자마자 다음 런을 보낸다", async () => {
    const s = createScheduler(3);
    const a = deferredJob();
    const b = deferredJob();
    s.submit("r0", "s0", a.run);
    expect(s.submit("r1", "s0", b.run)).toEqual({ queuedPosition: 1 });
    // 자리가 남아도 같은 세션의 두 일은 함께 돌지 않는다(같은 전사 파일 — ADR 0007 4.3)
    expect(b.started).toBe(false);
    // 다른 세션은 그 사이 곧바로 돈다
    const c = deferredJob();
    expect(s.submit("r2", "s2", c.run)).toEqual({});
    expect(c.started).toBe(true);
    a.finish();
    await tick();
    expect(b.started).toBe(true);
  });

  it("같은 세션의 일이 이미 기다리고 있으면 busy", () => {
    const s = createScheduler(1);
    s.submit("r0", "s0", deferredJob().run);
    expect(s.submit("r1", "s0", deferredJob().run)).toEqual({ queuedPosition: 1 });
    expect(s.submit("r2", "s0", deferredJob().run)).toEqual({ busy: true });
    s.submit("r3", "s3", deferredJob().run);
    expect(s.submit("r4", "s3", deferredJob().run)).toEqual({ busy: true });
  });

  it("세션을 기다리는 일이 대기열 맨 앞이어도 자리가 나면 다른 세션의 일이 먼저 돈다", async () => {
    const s = createScheduler(2);
    const a = deferredJob();
    const other = deferredJob();
    const same = deferredJob();
    const next = deferredJob();
    s.submit("r0", "s0", a.run);
    s.submit("r1", "s1", other.run);
    expect(s.submit("r2", "s0", same.run)).toEqual({ queuedPosition: 1 });
    expect(s.submit("r3", "s3", next.run)).toEqual({ queuedPosition: 2 });
    other.finish();
    await tick();
    // s0 은 아직 돈다 — 맨 앞(r2)이 막혀도 r3 이 자리를 쓴다
    expect(same.started).toBe(false);
    expect(next.started).toBe(true);
    a.finish();
    await tick();
    expect(same.started).toBe(true);
  });

  it("같은 세션이라도 앞 런이 끝났으면 받는다", async () => {
    const s = createScheduler(2);
    const a = deferredJob();
    s.submit("r0", "s0", a.run);
    a.finish();
    await tick();
    expect(s.submit("r1", "s0", deferredJob().run)).toEqual({});
  });

  it("abort — 도는 런은 signal 을 끊고, 기다리는 런은 시작하지 않고 뺀다", async () => {
    const s = createScheduler(1);
    const a = deferredJob();
    const b = deferredJob();
    const c = deferredJob();
    s.submit("r0", "s0", a.run);
    s.submit("r1", "s1", b.run);
    s.submit("r2", "s2", c.run);
    s.abort("r1");
    s.abort("r0");
    expect(a.signal?.aborted).toBe(true);
    a.finish();
    await tick();
    expect(b.started).toBe(false);
    expect(c.started).toBe(true);
    s.abort("모르는 런"); // 조용히 무시
  });

  it("abortAll — 도는 것은 모두 끊고 대기열은 비운다(뒤에 자리가 나도 시작하지 않는다)", async () => {
    const s = createScheduler(2);
    const jobs = [0, 1, 2, 3].map(() => deferredJob());
    jobs.forEach((j, i) => s.submit(`r${i}`, `s${i}`, j.run));
    s.abortAll();
    expect(jobs[0]!.signal?.aborted).toBe(true);
    expect(jobs[1]!.signal?.aborted).toBe(true);
    jobs[0]!.finish();
    jobs[1]!.finish();
    await tick();
    expect(jobs[2]!.started).toBe(false);
    expect(jobs[3]!.started).toBe(false);
    // 비운 뒤에는 새 일을 곧바로 받는다
    expect(s.submit("r9", "s0", deferredJob().run)).toEqual({});
  });

  it("대기열에서 빠진 런은 onDropped 로 알린다 — 시작하지 않은 런도 닫혀야 한다(판정 R1)", async () => {
    const s = createScheduler(1);
    const dropped: string[] = [];
    const a = deferredJob();
    s.submit("r0", "s0", a.run, () => dropped.push("r0"));
    s.submit("r1", "s1", deferredJob().run, () => dropped.push("r1"));
    s.submit("r2", "s2", deferredJob().run, () => dropped.push("r2"));
    s.submit("r3", "s3", deferredJob().run, () => dropped.push("r3"));
    s.abort("r1");
    expect(dropped).toEqual(["r1"]);
    s.abortAll();
    // 도는 런(r0)은 onDropped 가 아니라 제 일이 signal 을 보고 닫는다
    expect(dropped).toEqual(["r1", "r2", "r3"]);
    a.finish();
    await tick();
  });

  it("idle — 도는 런이 모두 끝나면 풀린다", async () => {
    const s = createScheduler(2);
    await s.idle();
    const a = deferredJob();
    const b = deferredJob();
    s.submit("r0", "s0", a.run);
    s.submit("r1", "s1", b.run);
    let idle = false;
    void s.idle().then(() => (idle = true));
    a.finish();
    await tick();
    expect(idle).toBe(false);
    b.finish();
    await tick();
    expect(idle).toBe(true);
  });

  describe("붙든 프로세스의 자리(백그라운드 작업 스펙 5.2·D7)", () => {
    it("a held session uses a slot", async () => {
      const s = createScheduler(2);
      s.hold("k0");
      const a = deferredJob();
      const b = deferredJob();
      expect(s.submit("r1", "s1", a.run)).toEqual({});
      expect(s.submit("r2", "s2", b.run)).toEqual({ queuedPosition: 1, heldSlots: 1 });
      expect(s.heldCount()).toBe(1);
      s.unhold("k0");
      await tick();
      expect(b.started).toBe(true);
      expect(s.heldCount()).toBe(0);
    });

    it("submit into a held session does not take another slot", async () => {
      const s = createScheduler(1);
      s.hold("k0");
      const held = deferredJob();
      const other = deferredJob();
      expect(s.submit("r1", "s0", held.run, undefined, "k0")).toEqual({});
      expect(held.started).toBe(true);
      expect(s.submit("r2", "s2", other.run)).toEqual({ queuedPosition: 1, heldSlots: 1 });
      held.finish();
      await tick();
      // 붙든 프로세스가 아직 자리를 쥐고 있다
      expect(other.started).toBe(false);
      s.unhold("k0");
      await tick();
      expect(other.started).toBe(true);
    });

    it("a run that starts holding keeps one slot, not two, after it ends", async () => {
      const s = createScheduler(2);
      const first = deferredJob();
      s.submit("r1", "s0", first.run, undefined, "k0");
      s.hold("k0"); // 런의 끝에서 붙든다
      first.finish();
      await tick();
      const a = deferredJob();
      expect(s.submit("r2", "s2", a.run)).toEqual({});
      const b = deferredJob();
      expect(s.submit("r3", "s3", b.run)).toEqual({ queuedPosition: 1, heldSlots: 1 });
    });

    it("queued ack carries heldSlots", () => {
      const s = createScheduler(1);
      s.submit("r0", "s0", deferredJob().run);
      expect(s.submit("r1", "s1", deferredJob().run)).toEqual({ queuedPosition: 1 });
      s.hold("k9");
      s.hold("k8");
      expect(s.submit("r2", "s2", deferredJob().run)).toEqual({ queuedPosition: 2, heldSlots: 2 });
    });

    it("a run waiting behind the same session's earlier run does not carry heldSlots", () => {
      const s = createScheduler(3);
      s.hold("k9");
      s.submit("r0", "s0", deferredJob().run);
      // 자리는 남는다 — 기다리는 까닭은 같은 세션의 앞 일이지 붙든 프로세스가 아니다
      expect(s.submit("r1", "s0", deferredJob().run)).toEqual({ queuedPosition: 1 });
    });

    it("size excludes held sessions", () => {
      const s = createScheduler(3);
      s.hold("k0");
      s.hold("k1");
      expect(s.size()).toBe(0);
      s.submit("r0", "s0", deferredJob().run);
      expect(s.size()).toBe(1);
    });
  });
});
