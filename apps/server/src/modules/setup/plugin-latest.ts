/**
 * npm `@dodok/openclaw-plugin` 중 이 서버와 브리지 프로토콜이 맞는 가장 새 안정 판(플러그인 npm 배포 D6·D7) — Gateway 상세의 「최신 Y」,
 * 원격 업데이트의 npm 갈래, 설치 스크립트가 깔 판과 그 무결성. `latest` 태그를 보지 않는다 — latest 가 새 프로토콜이면 이 서버에 붙지
 * 못한다. 러너 latest 와 같이 1시간 쥐고 실패는 5분(runners/latest.ts). 맞는 판이 없으면 null 을 1시간 쥔다(실패가 아니다)
 */
import {
  BRIDGE_PROTOCOL,
  PLUGIN_NPM_META_URL,
  selectPluginRelease,
  type PluginNpmRelease,
} from "@dodok/shared";
import { createHeldRegistryValue, fetchRegistryJson, type HeldRegistryValue } from "../runners/latest";

export type LatestPluginRelease = HeldRegistryValue<PluginNpmRelease>;

export function createLatestPluginRelease(opts: {
  fetch?: typeof fetch;
  now?: () => number;
  url?: string;
  /** 고정 값 — dev:fake·시험. 있으면 레지스트리에 묻지 않는다 */
  fixed?: PluginNpmRelease | null;
}): LatestPluginRelease {
  const doFetch = opts.fetch ?? fetch;
  const url = opts.url ?? PLUGIN_NPM_META_URL;
  return createHeldRegistryValue<PluginNpmRelease>({
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.fixed !== undefined ? { fixed: opts.fixed } : {}),
    ask: async () => {
      const meta = await fetchRegistryJson(doFetch, url);
      const versions = (meta as { versions?: unknown } | undefined)?.versions;
      if (typeof versions !== "object" || versions === null) return { value: null, failed: true };
      return { value: selectPluginRelease(meta, BRIDGE_PROTOCOL), failed: false };
    },
  });
}
