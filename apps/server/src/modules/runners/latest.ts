/**
 * npm `@dodok/runner` 의 latest(원격 업데이트 스펙 U2) — 러너 상세의 「최신 Y」와 원격 업데이트가 올릴 판. 서버가 1시간 쥐고, 레지스트리에
 * 닿지 않거나 답이 틀리면 null(「최신을 알 수 없음」 — 단추가 잠긴다). 실패도 잠깐 쥐어 목록을 열 때마다 레지스트리를 두드리지 않는다
 */
import { RemoteUpdateVersion } from "@dodok/shared";
import { z } from "zod";

export const RUNNER_LATEST_URL = "https://registry.npmjs.org/@dodok%2frunner/latest";
export const LATEST_TTL_MS = 60 * 60_000;
/** 실패를 쥐는 시간 — 레지스트리가 돌아오면 이만큼 뒤 다시 묻는다 */
export const LATEST_FAILURE_TTL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;

const LatestBody = z.object({ version: RemoteUpdateVersion });

/** 레지스트리에서 1시간 쥐는 값 하나 — 러너 latest·플러그인 판(setup/plugin-latest.ts)이 같은 꼴로 쓴다 */
export type HeldRegistryValue<T> = {
  /** 쥔 값이 살아 있으면 그것, 아니면 레지스트리에 묻는다(같은 때 두 번 묻지 않는다) */
  get(): Promise<T | null>;
  /**
   * 기다리지 않고 지금 쥔 값 — 한 번도 묻지 않았으면 value 가 undefined. fresh 가 false 면 부르는 쪽이 get() 을 뒤에서 부른다(러너 목록이
   * 레지스트리 응답을 기다리지 않게 — 리뷰 L2)
   */
  peek(): { value: T | null | undefined; fresh: boolean; failed?: boolean };
};

export type LatestRunnerVersion = HeldRegistryValue<string>;

/**
 * 쥐기 — ask 가 failed 면(닿지 않음·틀린 답) LATEST_FAILURE_TTL_MS, 아니면 값이 null 이어도(맞는 판이 없음) LATEST_TTL_MS 쥔다. fixed 가
 * 있으면 묻지 않는다(dev:fake·시험)
 */
export function createHeldRegistryValue<T>(opts: {
  ask: () => Promise<{ value: T | null; failed: boolean }>;
  now?: () => number;
  fixed?: T | null;
}): HeldRegistryValue<T> {
  if (opts.fixed !== undefined) {
    const fixed = opts.fixed;
    return { get: async () => fixed, peek: () => ({ value: fixed, fresh: true }) };
  }
  const now = opts.now ?? Date.now;
  let cached: { value: T | null; until: number; failed: boolean } | undefined;
  let inflight: Promise<T | null> | undefined;
  return {
    get() {
      if (cached && now() < cached.until) return Promise.resolve(cached.value);
      inflight ??= opts.ask().then(({ value, failed }) => {
        cached = { value, until: now() + (failed ? LATEST_FAILURE_TTL_MS : LATEST_TTL_MS), failed };
        inflight = undefined;
        return value;
      });
      return inflight;
    },
    peek() {
      return {
        value: cached?.value,
        fresh: cached !== undefined && now() < cached.until,
        // 실패로 쥔 값일 때만 — 「맞는 판 없음」 null 과 「레지스트리 실패」 null 을 가른다
        ...(cached?.failed ? { failed: true } : {}),
      };
    },
  };
}

/** GET 하나를 JSON 으로 — 닿지 않거나 2xx 가 아니거나 JSON 이 아니면 undefined */
export async function fetchRegistryJson(doFetch: typeof fetch, url: string): Promise<unknown> {
  try {
    const res = await doFetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    return (await res.json()) as unknown;
  } catch {
    return undefined;
  }
}

export function createLatestRunnerVersion(opts: {
  fetch?: typeof fetch;
  now?: () => number;
  url?: string;
  /** 고정 값 — dev:fake·시험. 있으면 레지스트리에 묻지 않는다 */
  fixed?: string | null;
}): LatestRunnerVersion {
  const doFetch = opts.fetch ?? fetch;
  const url = opts.url ?? RUNNER_LATEST_URL;
  return createHeldRegistryValue({
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.fixed !== undefined ? { fixed: opts.fixed } : {}),
    ask: async () => {
      const parsed = LatestBody.safeParse(await fetchRegistryJson(doFetch, url));
      return parsed.success ? { value: parsed.data.version, failed: false } : { value: null, failed: true };
    },
  });
}
