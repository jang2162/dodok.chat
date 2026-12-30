/**
 * 업데이트의 줄 — 러너와 Gateway 플러그인의 업데이트는 하나를 누르든 여럿을 고르든 봇이 부탁하든 모두 여기를 지난다.
 *
 * - **하나씩** 보낸다. 앞의 것이 끝나거나 실패한 뒤에 다음을 보낸다. 실행이 있는 것은 건너뛰어 뒤의 것을 먼저 한다.
 * - **하던 실행을 끊지 않는다.** 보낸 실행이 모두 끝난 연결만 업데이트한다. 새 실행이 이어져 틈이 없으면(PATIENCE_MS) 새 실행을 한 번만,
 *   길어도 PAUSE_MS 동안 줄에 붙들어 틈을 만든다. 그래도 끝나지 않으면(몇 시간 도는 실행) 풀어 주고 틈을 기다린다. 업데이트하는 동안에도
 *   새 실행을 붙든다 — 곧 꺼질 프로그램에 보내면 끊긴다. GIVE_UP_MS 가 지나면 그만두고 까닭을 남긴다.
 * - **응답이 없으면 멈춘다.** 상한까지 다시 붙지 않은 연결은 사람이 가야 하는 상태다. 같은 버전을 더 보내면 모두 그렇게 될 수 있어, 그전에
 *   줄에 든 같은 종류는 사람이 「계속」 을 누를 때까지(resume) 보내지 않는다.
 * - 대기와 보낸 시각은 연결의 행에 있어 서버가 다시 떠도 남는다. 보내기 전에 대기를 비우므로 두 번 보내지 않는다.
 * - 시킨 사람이 보낼 때도 그 연결을 관리할 수 있어야 한다.
 */
import type { RemoteUpdateAck, RemoteUpdateProgress } from "@dodok/shared";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { authorizeConnectionManage } from "../../auth/policies";
import { roleOf } from "../../auth/roles";
import { type Db, one } from "../../db/client";
import { gateways, runnerTokens } from "../../db/schema";
import { apiError, HttpError } from "../../http/errors";
import type { Logger } from "../../logger";
import { isOwner } from "./owner";
import { ALREADY_UPDATING_MESSAGE, type RemoteUpdates, sendUpdate } from "./remote-updates";

/** 새 실행이 이어질 때 이만큼은 그냥 틈을 기다린다 */
export const PATIENCE_MS = 10 * 60_000;
/** 그다음 새 실행을 줄에 붙들어 두는 상한 — 한 번만 */
export const PAUSE_MS = 5 * 60_000;
/** 줄에 둔 뒤 이만큼 지나도 보내지 못하면 그만둔다 */
export const GIVE_UP_MS = 24 * 60 * 60_000;
/** 그 컴퓨터가 바쁘다고 거절한 것을 다시 보내기까지 */
export const BUSY_RETRY_MS = 60_000;
/** 할 일이 남아 있는 동안 다시 보는 간격 — 상한이 지난 것은 아무도 알려 주지 않는다 */
const POLL_MS = 15_000;

export const GAVE_UP_MESSAGE = "24시간 안에 시작하지 못해 취소되었습니다";
export const NO_LONGER_ALLOWED_MESSAGE =
  "업데이트를 요청한 사람이 이 연결을 더 이상 관리할 수 없어 취소되었습니다";

export type UpdateRef = { kind: "runner" | "gateway"; id: string };
export const updateKey = ({ kind, id }: UpdateRef): string => `${kind}:${id}`;
const tableOf = (kind: UpdateRef["kind"]) => (kind === "runner" ? runnerTokens : gateways);

/** 보낼 준비 — 지금 업데이트할 수 없으면 만들 때 그 까닭을 던진다 */
export type PreparedUpdate = {
  targetVersion: string | null;
  deadlineMs: number;
  prevLastUpdateAt?: string | null;
  /** 지금 버전 */
  fromVersion?: string;
  send(): Promise<RemoteUpdateAck>;
};
export type UpdateTarget = {
  connected(id: string): boolean;
  prepare(id: string): Promise<PreparedUpdate>;
  /** 다시 붙었는지까지 본 지금의 진행 */
  view(id: string): RemoteUpdateProgress | null;
  deadlineMs: number;
};

/** 줄에 선 까닭 — turn(앞의 것을 기다린다)·runs(실행이 끝나기를)·offline(연결되기를)·halted(앞의 것이 응답하지 않아 멈췄다) */
export type UpdateWaiting = "turn" | "runs" | "offline" | "halted";
export type QueuedUpdate = {
  requestedAt: string;
  waiting: UpdateWaiting;
  /** 새 실행을 붙들고 있다 */
  pausing: boolean;
};

export type UpdateQueue = ReturnType<typeof createUpdateQueue>;

export function createUpdateQueue(deps: {
  db: Db;
  workspaceId: string;
  logger: Pick<Logger, "info" | "warn">;
  updates: RemoteUpdates;
  targets: Record<UpdateRef["kind"], UpdateTarget>;
  runs: {
    /** 그 연결에 보낸, 끝나지 않은 실행의 수 */
    sent(connectionId: string): Promise<number>;
    /** 붙들던 연결이 풀렸다 */
    resume(): Promise<void>;
  };
  /** 대기나 진행이 바뀌었다 — 열린 「연결」 화면이 다시 받게 */
  onChanged(): Promise<void>;
  now?: () => number;
  /** 판정을 미루는 시계 — 시험이 주입한다. 기본은 setTimeout */
  defer?: (fn: () => void, ms: number) => void;
}) {
  const { db, workspaceId, updates, targets } = deps;
  const now = deps.now ?? Date.now;
  let closed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const defer =
    deps.defer ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timer.unref?.();
      timers.add(timer);
    });

  /** 줄에 있거나 보낸 것이 있을 수 있다 — 없으면 실행이 끝날 때마다 DB 를 읽지 않는다 */
  let active = true;
  let running = false;
  let again = false;
  let polling = false;
  /** 틈을 기다리기 시작한 때와, 새 실행을 붙드는 상한. 메모리에만 — 서버가 다시 뜨면 처음부터 기다린다 */
  const patience = new Map<string, { since: number; pausedUntil?: number }>();
  const retryAt = new Map<string, number>();
  /** 지금까지 붙든다고 답한 연결 — 풀리면 줄에 선 실행을 보내야 한다 */
  const holding = new Map<string, UpdateRef>();

  const pausing = (key: string): boolean => {
    const until = patience.get(key)?.pausedUntil;
    return until !== undefined && now() < until;
  };
  const isHeld = (ref: UpdateRef): boolean =>
    updates.stateOf(updateKey(ref))?.state === "updating" || pausing(updateKey(ref));

  const columns = (kind: UpdateRef["kind"]) => {
    const t = tableOf(kind);
    return {
      id: t.id,
      owner: t.ownerUserId,
      queuedAt: t.updateQueuedAt,
      queuedBy: t.updateQueuedBy,
      sentAt: t.updateSentAt,
      target: t.updateTarget,
    };
  };
  /** 줄에 있거나 보낸 것. 폐기한 러너와 꺼 두었거나 승인 전인 Gateway 는 `alive` 가 거짓이다 */
  async function rows() {
    const runnerRows = await db
      .select({ ...columns("runner"), revokedAt: runnerTokens.revokedAt })
      .from(runnerTokens)
      .where(
        and(
          eq(runnerTokens.workspaceId, workspaceId),
          or(isNotNull(runnerTokens.updateQueuedAt), isNotNull(runnerTokens.updateSentAt)),
        ),
      );
    const gatewayRows = await db
      .select({ ...columns("gateway"), enabled: gateways.enabled, approvedAt: gateways.approvedAt })
      .from(gateways)
      .where(
        and(
          eq(gateways.workspaceId, workspaceId),
          or(isNotNull(gateways.updateQueuedAt), isNotNull(gateways.updateSentAt)),
        ),
      );
    return [
      ...runnerRows.map((r) => ({ ...r, kind: "runner" as const, alive: r.revokedAt === null })),
      ...gatewayRows.map((r) => ({
        ...r,
        kind: "gateway" as const,
        alive: r.enabled && r.approvedAt !== null,
      })),
    ].sort((a, b) => (a.queuedAt?.getTime() ?? 0) - (b.queuedAt?.getTime() ?? 0));
  }
  type Row = Awaited<ReturnType<typeof rows>>[number];

  const CLEAR_QUEUE = { updateQueuedAt: null, updateQueuedBy: null };
  const CLEAR_SENT = { updateSentAt: null, updateTarget: null };
  const whereOf = ({ kind, id }: UpdateRef) =>
    and(eq(tableOf(kind).id, id), eq(tableOf(kind).workspaceId, workspaceId));
  /** 줄에서 뺀다 — 없었으면 false */
  async function unqueue(ref: UpdateRef): Promise<boolean> {
    const t = tableOf(ref.kind);
    const cleared = await db
      .update(t)
      .set(CLEAR_QUEUE)
      .where(and(whereOf(ref), isNotNull(t.updateQueuedAt)))
      .returning({ id: t.id });
    patience.delete(updateKey(ref));
    retryAt.delete(updateKey(ref));
    return cleared.length > 0;
  }

  async function allowed(row: Row): Promise<boolean> {
    if (row.queuedBy === null) return false;
    try {
      authorizeConnectionManage({
        role: await roleOf(db, workspaceId, row.queuedBy),
        ownsConnection: isOwner(row.owner, row.queuedBy),
      });
      return true;
    } catch {
      return false;
    }
  }

  /** 응답이 없는 것보다 먼저 줄에 든 같은 종류인가 */
  function halted(row: Row, all: readonly Row[]): boolean {
    return all.some((other) => {
      if (other.kind !== row.kind || other.sentAt === null) return false;
      const state = updates.stateOf(updateKey(other));
      return state?.state === "timeout" && state.at >= (row.queuedAt?.getTime() ?? 0);
    });
  }

  /** 하나를 보낸다 — 보냈으면 true. 보내지 못한 까닭은 던진다 */
  async function send(row: Row): Promise<boolean> {
    const key = updateKey(row);
    const prepared = await targets[row.kind].prepare(row.id);
    // 준비하며 최신 버전을 묻는 사이 자리를 비웠다 — 취소했거나 새 실행이 시작됐을 수 있다
    const t = tableOf(row.kind);
    const still = await one(db.select({ at: t.updateQueuedAt }).from(t).where(whereOf(row)));
    if (!still?.at || (await deps.runs.sent(row.id)) > 0) return false;
    const { startedAt } = updates.begin(key, prepared);
    holding.set(key, row);
    try {
      await db
        .update(t)
        .set({
          ...CLEAR_QUEUE,
          updateSentAt: new Date(startedAt),
          updateTarget: prepared.targetVersion,
        })
        .where(whereOf(row));
      patience.delete(key);
      retryAt.delete(key);
      await deps.onChanged();
      deps.logger.info(
        { kind: row.kind, connectionId: row.id, userId: row.queuedBy, to: prepared.targetVersion },
        "remote update sending",
      );
      await sendUpdate({
        updates,
        key,
        startedAt,
        send: prepared.send,
        onLate: async () => {
          await db.section(deps.onChanged);
          later();
        },
      });
      return true;
    } catch (err) {
      updates.cancel(key, startedAt);
      throw err;
    }
  }

  /** 한 바퀴 — 끝난 것을 치우고, 진행 중인 것이 없으면 다음을 보낸다 */
  async function pass(errors: Map<string, unknown>): Promise<void> {
    let changed = false;
    for (const row of await rows()) {
      if (row.sentAt === null) continue;
      const key = updateKey(row);
      if (!row.alive) updates.forget(key);
      const view = row.alive ? targets[row.kind].view(row.id) : null;
      if (view?.state === "updating" || view?.state === "timeout") continue;
      await db.update(tableOf(row.kind)).set(CLEAR_SENT).where(whereOf(row));
      changed = true;
    }
    for (;;) {
      const all = await rows();
      active = all.length > 0;
      const queued = all.filter((row) => row.queuedAt !== null);
      // 하나가 진행 중이면 기다린다
      if (all.some((row) => updates.stateOf(updateKey(row))?.state === "updating")) break;
      let sent = false;
      let dropped = false;
      let busy: Row | undefined;
      for (const row of queued) {
        const key = updateKey(row);
        const drop = async (message: string | null) => {
          await unqueue(row);
          if (message !== null) updates.failed(key, message);
          deps.logger.warn({ kind: row.kind, connectionId: row.id, message }, "queued update dropped");
          dropped = true;
        };
        if (!row.alive) {
          await drop(null);
          continue;
        }
        if (!(await allowed(row))) {
          await drop(NO_LONGER_ALLOWED_MESSAGE);
          continue;
        }
        if (now() - (row.queuedAt?.getTime() ?? 0) > GIVE_UP_MS) {
          await drop(GAVE_UP_MESSAGE);
          continue;
        }
        if (halted(row, all) || !targets[row.kind].connected(row.id)) continue;
        if ((retryAt.get(key) ?? 0) > now()) continue;
        if ((await deps.runs.sent(row.id)) > 0) {
          if (!patience.has(key)) patience.set(key, { since: now() });
          busy ??= pausable(key) ? row : undefined;
          continue;
        }
        try {
          sent = await send(row);
        } catch (err) {
          // 이 컴퓨터만 아는 실행이 있다(붙든 세션의 추가 응답 등) — 하던 일이 끝나면 된다
          if (reasonOf(err) === "busy") {
            const t = tableOf(row.kind);
            await db
              .update(t)
              .set({ updateQueuedAt: row.queuedAt, updateQueuedBy: row.queuedBy, ...CLEAR_SENT })
              .where(whereOf(row));
            retryAt.set(key, now() + BUSY_RETRY_MS);
          } else {
            await db
              .update(tableOf(row.kind))
              .set({ ...CLEAR_QUEUE, ...CLEAR_SENT })
              .where(whereOf(row));
            patience.delete(key);
            retryAt.delete(key);
            const message = err instanceof HttpError ? err.body.message : "업데이트를 시작하지 못했습니다";
            // 기다리는 사이 이미 최신이 됐다 — 실패가 아니다
            if (reasonOf(err) !== "invalid_version") updates.failed(key, message);
            errors.set(key, err);
            deps.logger.warn({ kind: row.kind, connectionId: row.id, err }, "remote update not sent");
          }
          dropped = true;
        }
        if (sent || closed) break;
      }
      changed ||= sent || dropped;
      if (closed || sent) break;
      if (dropped) continue;
      // 한 번에 한 연결만 붙든다
      if (busy && ![...patience.keys()].some(pausing)) {
        const entry = patience.get(updateKey(busy));
        if (entry) entry.pausedUntil = now() + PAUSE_MS;
        holding.set(updateKey(busy), busy);
        changed = true;
      }
      break;
    }
    if (changed && !closed) await deps.onChanged();
  }
  const pausable = (key: string): boolean => {
    const entry = patience.get(key);
    return entry !== undefined && entry.pausedUntil === undefined && now() - entry.since >= PATIENCE_MS;
  };

  /** 지금 판정한다 — 보내지 못한 것은 까닭을 돌려준다 */
  async function check(): Promise<Map<string, unknown>> {
    const errors = new Map<string, unknown>();
    if (closed || !(active || holding.size > 0)) return errors;
    if (running) {
      again = true;
      return errors;
    }
    running = true;
    try {
      await db.section(async () => {
        do {
          again = false;
          await pass(errors);
        } while (again && !closed);
        const freed = [...holding].filter(([, ref]) => !isHeld(ref)).map(([key]) => key);
        if (freed.length > 0 && !closed) {
          await deps.runs.resume();
          // 던지면 남겨 다음에 다시 푼다
          for (const key of freed) holding.delete(key);
          await deps.onChanged();
        }
      });
    } finally {
      running = false;
      // 판정이 던져도 다시 본다 — 상한이 지난 것과 붙들기의 끝은 아무도 알려 주지 않는다
      if (active || holding.size > 0) poll();
    }
    return errors;
  }

  function later(ms = 0): void {
    defer(() => {
      if (closed) return;
      // 타이머는 자기를 건 구역의 문맥을 물려받는다 — 끊지 않으면 아직 열린 그 구역에 끼어든다
      db.detached(check).catch((err: unknown) => deps.logger.warn({ err }, "update queue check failed"));
    }, ms);
  }
  function poll(): void {
    if (polling || closed) return;
    polling = true;
    defer(() => {
      polling = false;
      later();
    }, POLL_MS);
  }

  /** `nth`: 한꺼번에 고른 것이 고른 차례대로 서게 */
  async function enqueue(ref: UpdateRef, userId: string, nth = 0): Promise<void> {
    const t = tableOf(ref.kind);
    // 이미 있으면 처음 시각을 둔다
    await db
      .update(t)
      .set({ updateQueuedAt: new Date(now() + nth), updateQueuedBy: userId })
      .where(and(whereOf(ref), isNull(t.updateQueuedAt)));
    active = true;
  }

  const request = async (refs: readonly UpdateRef[], userId: string): Promise<Map<string, unknown>> =>
    db.section(async () => {
      const errors = new Map<string, unknown>();
      for (const [nth, ref] of refs.entries()) {
        try {
          if (updates.stateOf(updateKey(ref))?.state === "updating")
            throw apiError("CONFLICT", ALREADY_UPDATING_MESSAGE);
          await targets[ref.kind].prepare(ref.id);
          await enqueue(ref, userId, nth);
        } catch (err) {
          errors.set(updateKey(ref), err);
        }
      }
      if (errors.size < refs.length) {
        await deps.onChanged();
        for (const [key, err] of await check()) errors.set(key, err);
      }
      return errors;
    });

  return {
    /** 앞의 서버가 보낸 것을 되살리고 줄을 본다. 어댑터를 켜기 전에 한 번 부른다 */
    async boot(): Promise<void> {
      await db.section(async () => {
        for (const row of await rows())
          if (row.sentAt !== null) {
            // 그사이 부른 실행이 줄에 선다 — 끝나면 풀어야 한다
            holding.set(updateKey(row), row);
            updates.restore(updateKey(row), {
              targetVersion: row.target,
              startedAt: row.sentAt.getTime(),
              deadlineMs: targets[row.kind].deadlineMs,
            });
          }
      });
      later();
    },
    /**
     * 사람이 눌렀다 — 지금 할 수 없는 것(꺼 둠·옛 버전·이미 최신·끊김·진행 중)은 줄에 두지 않고 그 까닭을 돌려준다. 나머지는 줄에 두고
     * 바로 판정한다: 차례이고 실행이 없으면 돌아왔을 때 이미 보냈다. 권한은 부르는 쪽이 먼저 본다
     */
    request,
    /** 하나만 — 지금 보내지 못한 까닭을 던진다. 줄에서 기다리면 null */
    async requestOne(ref: UpdateRef, userId: string): Promise<RemoteUpdateProgress | null> {
      const key = updateKey(ref);
      const error = (await request([ref], userId)).get(key);
      if (error !== undefined) {
        // 부른 사람이 지금 보고 있다 — 화면에 실패로 남기지 않는다
        if (updates.stateOf(key)?.state === "failed") updates.forget(key);
        throw error;
      }
      const view = targets[ref.kind].view(ref.id);
      return view?.state === "updating" ? view : null;
    },
    /** 봇이 부탁했다 — 답을 기다리는 실행이 아직 돈다. 끝나면 판정한다 */
    async enqueue(ref: UpdateRef, userId: string): Promise<void> {
      await enqueue(ref, userId);
      await deps.onChanged();
      later();
    },
    /** 줄에서 뺀다 — 없었으면 false. 보낸 것은 거둘 수 없다 */
    async cancel(ref: UpdateRef): Promise<boolean> {
      const done = await unqueue(ref);
      if (done) {
        await deps.onChanged();
        later();
      }
      return done;
    },
    /** 「계속」 — 응답이 없어 멈춘 것을 이어 간다. 고른 것(부르는 사람이 관리하는 것)만 */
    async resume(refs: readonly UpdateRef[]): Promise<void> {
      for (const ref of refs) {
        const t = tableOf(ref.kind);
        await db
          .update(t)
          .set({ updateQueuedAt: new Date(now()) })
          .where(and(whereOf(ref), isNotNull(t.updateQueuedAt)));
      }
      await deps.onChanged();
      later();
    },
    async view(ref: UpdateRef): Promise<{ requestedAt: string } | null> {
      const t = tableOf(ref.kind);
      const at = (await one(db.select({ at: t.updateQueuedAt }).from(t).where(whereOf(ref))))?.at;
      return at ? { requestedAt: at.toISOString() } : null;
    },
    /** 줄 전체 — 키마다 왜 기다리는지 */
    async views(): Promise<Map<string, QueuedUpdate>> {
      const all = active ? await rows() : [];
      const out = new Map<string, QueuedUpdate>();
      for (const row of all) {
        if (row.queuedAt === null) continue;
        const key = updateKey(row);
        const waiting: UpdateWaiting = halted(row, all)
          ? "halted"
          : !targets[row.kind].connected(row.id)
            ? "offline"
            : (await deps.runs.sent(row.id)) > 0 || (retryAt.get(key) ?? 0) > now()
              ? "runs"
              : "turn";
        out.set(key, { requestedAt: row.queuedAt.toISOString(), waiting, pausing: pausing(key) });
      }
      return out;
    },
    /** 새 실행을 보내지 않는 연결인가 — 오케스트레이터가 보낼 때마다 묻는다 */
    held: (connectionId: string): boolean =>
      isHeld({ kind: "runner", id: connectionId }) || isHeld({ kind: "gateway", id: connectionId }),
    /** 업데이트를 보냈고 아직 끝나지 않았다 — 줄에 세울 수 없는 실행(추가 응답)은 열지 않는다. 곧 다시 시작한다 */
    updating: (connectionId: string): boolean =>
      updates.stateOf(updateKey({ kind: "runner", id: connectionId }))?.state === "updating",
    /** 실행 하나가 끝났다 — 종료 쓰기는 이 뒤에 있으니 미룬다 */
    onRunEnded(): void {
      if (active && !closed) later();
    },
    /** 연결이 붙거나 끊겼거나 업데이트의 결과가 왔다 */
    onConnectionsChanged(): void {
      if (active && !closed) later();
    },
    /** 앱 종료 — DB 를 닫기 전에 부른다 */
    close(): void {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
    check,
  };
}

function reasonOf(err: unknown): unknown {
  return err instanceof HttpError
    ? (err.body.details as { reason?: unknown } | undefined)?.reason
    : undefined;
}
