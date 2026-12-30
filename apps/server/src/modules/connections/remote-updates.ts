/**
 * 원격 업데이트 진행(원격 업데이트 스펙 U9) — 서버 메모리에 쥔다. 보낸 시각은 연결의 행에도 남아, 서버가 다시 뜨면 대기열(update-queue.ts)이
 * restore 로 되살린다. 연결 하나(러너 토큰·Gateway)에 하나. 진행 중이면
 * 두 번째 요청은 409(Review Focus 4). 끝은 다시 붙은 연결의 hello 로 가른다 — 러너는 새 판으로 붙으면 끝, 플러그인은 hello 의
 * lastUpdate(요청 때 본 것과 다른 결과)나 같은 빌드로 붙으면 끝(Gateway 가 내려가지 않은 실패는 붙은 채로 온다). 상한(러너 3분·플러그인 5분) 안에 다시 붙지 않으면 timeout
 */
import { released } from "../../db/section";
import type {
  RemoteUpdateAck,
  RemoteUpdateOutcome,
  RemoteUpdateProgress,
  RemoteUpdateSupport,
  RunnerCapability,
} from "@dodok/shared";
import { apiError } from "../../http/errors";

type Updating = {
  state: "updating";
  targetVersion: string | null;
  startedAt: number;
  deadline: number;
  /** 요청 때 그 플러그인 hello 의 lastUpdate.at — 다시 붙은 hello 의 결과가 이번 것인지 가른다(두 머신의 시계를 견주지 않는다) */
  prevLastUpdateAt: string | null;
  /** 시작할 때의 버전 — 끊긴 동안 보인다. 서버가 다시 떴으면 모른다 */
  fromVersion?: string;
  /** 서버가 다시 떠서 되살린 것 — 요청 때의 lastUpdate 를 모른다 */
  restored?: true;
  /**
   * 그 컴퓨터가 「설치했다」고 답했다(러너는 설치를 마친 뒤 답하고 다시 뜬다). 답하기 전에 옛 버전으로 다시 붙은 것은 연결만 잠깐 끊긴
   * 것이라 실패로 치지 않고 상한까지 본다 — 아직 설치하는 중이다
   */
  accepted?: true;
};
type Entry =
  | Updating
  | { state: "failed"; message: string; detail?: string; at: number }
  | { state: "timeout"; at: number; sent: Updating };

export const ALREADY_UPDATING_MESSAGE = "이미 업데이트하는 중입니다";

export type RemoteUpdates = ReturnType<typeof createRemoteUpdates>;

export function createRemoteUpdates(opts: { now?: () => number } = {}) {
  const now = opts.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const iso = (ms: number) => new Date(ms).toISOString();

  function toView(entry: Entry): RemoteUpdateProgress {
    if (entry.state === "updating")
      return {
        state: "updating",
        targetVersion: entry.targetVersion,
        startedAt: iso(entry.startedAt),
        deadline: iso(entry.deadline),
      };
    if (entry.state === "failed")
      return {
        state: "failed",
        message: entry.message,
        ...(entry.detail ? { detail: entry.detail } : {}),
        at: iso(entry.at),
      };
    return { state: "timeout", at: iso(entry.at) };
  }

  /** 상한이 지났으면 timeout 으로 바꾼다 */
  function current(key: string): Entry | undefined {
    const entry = entries.get(key);
    if (entry?.state === "updating" && now() > entry.deadline) {
      const timedOut: Entry = { state: "timeout", at: entry.deadline, sent: entry };
      entries.set(key, timedOut);
      return timedOut;
    }
    return entry;
  }

  const sentOf = (entry: Entry): Updating | null =>
    entry.state === "updating" ? entry : entry.state === "timeout" ? entry.sent : null;
  function sameVersion(key: string, version: string | null): Entry {
    const failed: Entry = {
      state: "failed",
      message: `다시 연결되었지만 버전이 그대로입니다${version === null ? "" : `(${version})`}`,
      at: now(),
    };
    entries.set(key, failed);
    return failed;
  }

  return {
    /** 진행 시작 — 이미 진행 중이면 409 CONFLICT. 돌려준 startedAt 은 fail 의 짝 */
    begin(
      key: string,
      input: {
        targetVersion: string | null;
        deadlineMs: number;
        prevLastUpdateAt?: string | null;
        fromVersion?: string;
      },
    ): { view: RemoteUpdateProgress; startedAt: number } {
      if (current(key)?.state === "updating") throw apiError("CONFLICT", ALREADY_UPDATING_MESSAGE);
      const startedAt = now();
      const entry: Updating = {
        state: "updating",
        targetVersion: input.targetVersion,
        startedAt,
        deadline: startedAt + input.deadlineMs,
        prevLastUpdateAt: input.prevLastUpdateAt ?? null,
        ...(input.fromVersion ? { fromVersion: input.fromVersion } : {}),
      };
      entries.set(key, entry);
      return { view: toView(entry), startedAt };
    },
    /** 서버가 다시 뜬 뒤 — 앞의 서버가 보낸 것을 되살린다. 상한이 지났으면 곧바로 timeout 이다 */
    restore(
      key: string,
      sent: { targetVersion: string | null; startedAt: number; deadlineMs: number },
    ): void {
      entries.set(key, {
        state: "updating",
        targetVersion: sent.targetVersion,
        startedAt: sent.startedAt,
        deadline: sent.startedAt + sent.deadlineMs,
        prevLastUpdateAt: null,
        restored: true,
      });
    },
    /** 지금 상태. timeout 이면 상한이 지난 시각도 */
    stateOf(key: string): { state: Entry["state"]; at: number } | null {
      const entry = current(key);
      return entry
        ? { state: entry.state, at: entry.state === "updating" ? entry.startedAt : entry.at }
        : null;
    },
    /** 진행 중이거나 응답이 없는 업데이트를 시작할 때의 버전 */
    fromVersion(key: string): string | null {
      const entry = current(key);
      return (entry && sentOf(entry)?.fromVersion) ?? null;
    },
    /** 보내지 못한 까닭을 남긴다 — 사람이 보고 있지 않을 때 대기열이 보내려던 것 */
    failed(key: string, message: string): void {
      entries.set(key, { state: "failed", message: message.slice(0, 400), at: now() });
    },
    /** 연결이 없어졌다 */
    forget(key: string): void {
      entries.delete(key);
    },
    /** 그 시작을 그 컴퓨터가 받아들였다 */
    accept(key: string, startedAt: number): void {
      const entry = entries.get(key);
      if (entry?.state === "updating" && entry.startedAt === startedAt)
        entries.set(key, { ...entry, accepted: true });
    },
    /** 그 시작의 진행을 실패로 — 그 사이 새로 시작했으면 건드리지 않는다 */
    fail(key: string, startedAt: number, message: string): void {
      const entry = entries.get(key);
      if (entry?.state === "updating" && entry.startedAt === startedAt)
        entries.set(key, { state: "failed", message, at: now() });
    },
    /** 그 시작을 없던 것으로(곧바로 거절된 요청) */
    cancel(key: string, startedAt: number): void {
      const entry = entries.get(key);
      if (entry?.state === "updating" && entry.startedAt === startedAt) entries.delete(key);
    },
    /** 러너 — 진행 중에 새 연결(시작 뒤 붙음)이 목표 판이면 끝, 다른 판이면 실패 */
    runnerView(
      tokenId: string,
      live: { runnerVersion: string; connectedAt: string } | null,
    ): RemoteUpdateProgress | null {
      const key = `runner:${tokenId}`;
      const entry = current(key);
      if (!entry) return null;
      const sent = sentOf(entry);
      if (sent && live && Date.parse(live.connectedAt) > sent.startedAt) {
        if (live.runnerVersion === sent.targetVersion) {
          entries.delete(key);
          return null;
        }
        if (!sent.accepted && entry.state === "updating") return toView(entry);
        return toView(sameVersion(key, live.runnerVersion));
      }
      return toView(entry);
    },
    /** 플러그인 — 진행 중에 이번 실패가 지금의 연결로 오거나, 새 연결이 이번 결과(lastUpdate)를 실었으면 그것으로, 결과 없이 서버와 같은 빌드면 끝 */
    gatewayView(
      gatewayId: string,
      plugin: {
        version?: string;
        connectedAt: string;
        bundleSha256: string | null;
        lastUpdate?: RemoteUpdateOutcome | null;
      } | null,
      serverBundleSha256: string | null,
    ): RemoteUpdateProgress | null {
      const key = `gateway:${gatewayId}`;
      const entry = current(key);
      if (!entry) return null;
      const sent = sentOf(entry);
      if (!sent || !plugin) return toView(entry);
      const result = plugin.lastUpdate;
      const reconnected = Date.parse(plugin.connectedAt) > sent.startedAt;
      const mine =
        result &&
        (sent.restored ? Date.parse(result.at) > sent.startedAt : result.at !== sent.prevLastUpdateAt);
      // npm 갈래는 목표 판으로 붙으면 끝(npm 판은 서버 번들과 sha 가 다르다 — 플러그인 npm 배포 D4)
      const arrived =
        reconnected &&
        ((sent.targetVersion !== null && plugin.version === sent.targetVersion) ||
          (serverBundleSha256 !== null && plugin.bundleSha256 === serverBundleSha256));
      // 실패는 다시 붙지 않아도 온다 — Gateway 가 내려가지 않은 채 끝나면 플러그인이 지금의 연결로 알린다(plugin.update.result)
      if (mine && !result.ok) {
        const failed: Entry = {
          state: "failed",
          message: result.message ?? "업데이트에 실패했습니다",
          ...(result.detail ? { detail: result.detail } : {}),
          at: now(),
        };
        entries.set(key, failed);
        return toView(failed);
      }
      if (arrived || (mine && reconnected)) {
        entries.delete(key);
        return null;
      }
      // 상한이 지난 뒤 옛 버전으로 다시 붙었다 — 더는 「응답이 없습니다」 가 아니다
      if (entry.state === "timeout" && reconnected) return toView(sameVersion(key, plugin.version ?? null));
      return toView(entry);
    },
  };
}

/** 붙은 러너의 원격 다시 시작(러너 다시 시작 스펙 4.1) — 능력 remoteRestart 가 없으면 옛 판. remoteUpdateOff 와 무관하다 */
export function runnerRestartSupport(has: (capability: RunnerCapability) => boolean): "on" | "unsupported" {
  return has("remoteRestart") ? "on" : "unsupported";
}

/** 붙은 러너의 원격 업데이트 — 능력 remoteUpdate 가 없으면 옛 판, remoteUpdateOff 면 그 머신이 껐다(shared RunnerCapability 주석) */
export function runnerSupport(has: (capability: RunnerCapability) => boolean): RemoteUpdateSupport {
  if (!has("remoteUpdate")) return "unsupported";
  return has("remoteUpdateOff") ? "off" : "on";
}

/** 받아들여지지 않은 요청의 답이 곧바로 왔는지 기다리는 시간 — 거절(꺼짐·런 중·판)은 즉시 온다. 넘으면 202 로 답하고 상한이 가른다 */
export const QUICK_ACK_MS = 3_000;

/** 곧바로 거절된 업데이트 — 409, details.reason 은 그 머신의 사유 */
export function rejectedUpdate(result: Extract<RemoteUpdateAck, { ok: false }>) {
  return apiError("CONFLICT", result.message ?? `업데이트하지 않았습니다(${result.reason})`, {
    reason: result.reason,
  });
}

/**
 * 업데이트 요청을 보내고 QUICK_ACK_MS 만큼 답을 기다린다. 그 안에 거절이 오면 진행을 지우고 409, 보내기 자체가 실패하면 그 오류를 던진다.
 * 답이 늦으면 그 뒤 온 거절은 진행을 실패로 바꾸고 onLate 를 부른다(웹이 다시 받게)
 */
export async function sendUpdate(input: {
  updates: RemoteUpdates;
  key: string;
  startedAt: number;
  send: () => Promise<RemoteUpdateAck>;
  onLate: () => Promise<void>;
  quickMs?: number;
}): Promise<void> {
  return released(() => sendOutside(input));
}

async function sendOutside(input: Parameters<typeof sendUpdate>[0]): Promise<void> {
  const sent = input.send();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([
    sent.then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    ),
    new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), input.quickMs ?? QUICK_ACK_MS))),
  ]);
  clearTimeout(timer);
  if (early && "error" in early) {
    input.updates.cancel(input.key, input.startedAt);
    throw early.error;
  }
  if (early) {
    if (!early.result.ok) {
      input.updates.cancel(input.key, input.startedAt);
      throw rejectedUpdate(early.result);
    }
    input.updates.accept(input.key, input.startedAt);
    return;
  }
  void sent.then(
    async (result) => {
      if (result.ok) return input.updates.accept(input.key, input.startedAt);
      input.updates.fail(
        input.key,
        input.startedAt,
        result.message ?? `업데이트하지 않았습니다(${result.reason})`,
      );
      await input.onLate();
    },
    // 늦은 끊김·시간 초과 — 러너가 ok 를 답하기 전에 끊고 다시 떴을 수 있다. 상한(deadline)이 가른다
    () => {},
  );
}
