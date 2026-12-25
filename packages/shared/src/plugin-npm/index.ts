import { z } from "zod";
import { REMOTE_UPDATE_VERSION_PATTERN, compareVersions } from "../setup/remote-update";

// OpenClaw 플러그인 npm 판(플러그인 npm 배포 스펙 D6~D8) — 서버가 레지스트리 메타에서 자기 브리지 프로토콜과 맞는 판을
// 고르고, 그 판의 무결성 값을 플러그인·설치 스크립트에 준다. 받는 곳은 registry.npmjs.org 하나(D8) — 이 주소는 서버가 바꾸지 못한다

export const PLUGIN_NPM_NAME = "@dodok/openclaw-plugin";
export const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";
export const PLUGIN_NPM_META_URL = `${NPM_REGISTRY_ORIGIN}/@dodok%2fopenclaw-plugin`;

/** 레지스트리 메타의 dist.integrity(SRI) — sha512 만 받는다 */
export const NpmIntegrity = z
  .string()
  .max(200)
  .regex(/^sha512-[A-Za-z0-9+/]+={0,2}$/);
export type NpmIntegrity = z.infer<typeof NpmIntegrity>;

/** 서버가 고른 npm 판 하나 — tarball 은 registry.npmjs.org 아래만 */
export type PluginNpmRelease = {
  version: string;
  integrity: string;
  tarball: string;
  minHostVersion?: string;
  pluginApi?: string;
};

/** tarball 주소가 레지스트리 아래인가 — 접두 비교만 하면 `registry.npmjs.org.evil` 이 지나가므로 끝에 `/` 를 붙인다 */
export function isRegistryTarball(url: unknown): url is string {
  return typeof url === "string" && url.startsWith(`${NPM_REGISTRY_ORIGIN}/`);
}

const ManifestShape = z.object({
  dodok: z.object({ bridgeProtocol: z.number() }),
  dist: z.object({ tarball: z.string(), integrity: NpmIntegrity }),
  openclaw: z
    .object({
      install: z
        .object({ minHostVersion: z.string().max(64).optional() })
        .optional()
        .catch(undefined),
      compat: z
        .object({ pluginApi: z.string().max(64).optional() })
        .optional()
        .catch(undefined),
    })
    .optional()
    .catch(undefined),
});

/**
 * 메타(`GET /@dodok%2fopenclaw-plugin`)에서 브리지 프로토콜이 protocol 과 같고 프리릴리스가 아닌 가장 높은 판(D6). `latest` 를 보지
 * 않는다 — latest 가 새 프로토콜이면 이 서버에 붙지 못하는 판이다. 꼴이 틀린 판·레지스트리 밖 tarball 은 건너뛰고, 없으면 null
 */
export function selectPluginRelease(meta: unknown, protocol: number): PluginNpmRelease | null {
  if (typeof meta !== "object" || meta === null) return null;
  const versions = (meta as { versions?: unknown }).versions;
  if (typeof versions !== "object" || versions === null) return null;
  let best: PluginNpmRelease | null = null;
  for (const [version, raw] of Object.entries(versions)) {
    if (!REMOTE_UPDATE_VERSION_PATTERN.test(version) || version.includes("-")) continue;
    const parsed = ManifestShape.safeParse(raw);
    if (!parsed.success) continue;
    const m = parsed.data;
    if (m.dodok.bridgeProtocol !== protocol || !isRegistryTarball(m.dist.tarball)) continue;
    if (best && compareVersions(version, best.version) <= 0) continue;
    best = { version, integrity: m.dist.integrity, tarball: m.dist.tarball };
    const min = m.openclaw?.install?.minHostVersion;
    const api = m.openclaw?.compat?.pluginApi;
    if (min !== undefined) best.minHostVersion = min;
    if (api !== undefined) best.pluginApi = api;
  }
  return best;
}

const NUMERIC_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;

/**
 * version 이 min 이상인가 — min 은 맨 판(`2026.9.4`)이나 `>=2026.9.4` 꼴(OpenClaw 의 minHostVersion·pluginApi). 그 밖의 범위·꼴은
 * false(모르면 열지 않는다). 프리릴리스 꼬리는 무시하고 세 수만 비교한다
 */
export function satisfiesMinimum(version: string, min: string): boolean {
  const range = /^\s*(?:>=\s*)?(\S+)\s*$/.exec(min);
  const a = NUMERIC_VERSION.exec(version.trim());
  const b = range ? NUMERIC_VERSION.exec(range[1] ?? "") : null;
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i += 1) {
    const d = Number(a[i]) - Number(b[i]);
    if (d !== 0) return d > 0;
  }
  return true;
}

/**
 * 그 판을 이 Gateway 판에 깔 수 있나(D6) — minHostVersion·pluginApi 를 다 본다. Gateway 판을 모르거나(옛 플러그인) 세 수 꼴로 읽지
 * 못하면 막지 않는다 — 설치 스크립트가 `openclaw --version` 으로 다시 대조한다
 */
export function releaseInstallableOn(
  release: { minHostVersion?: string; pluginApi?: string },
  gatewayVersion: string | null,
): boolean {
  if (gatewayVersion === null || !NUMERIC_VERSION.test(gatewayVersion.trim())) return true;
  for (const min of [release.minHostVersion, release.pluginApi])
    if (min !== undefined && !satisfiesMinimum(gatewayVersion, min)) return false;
  return true;
}

// 화면·서버 응답이 같은 문구를 쓴다(스펙 그대로)
export const PLUGIN_NPM_NONE_MESSAGE =
  "이 서버와 호환되는 npm 버전이 없습니다. 서버와 같은 빌드로 설치하세요.";
export const PLUGIN_NPM_UNKNOWN_MESSAGE =
  "npm 최신 버전을 확인할 수 없습니다. 잠시 뒤 다시 시도하거나 서버와 같은 빌드로 설치하세요.";
export const PLUGIN_NPM_BUILD_NOTE = "서버와 다른 빌드입니다. npm 버전이면 정상입니다.";
export const gatewayTooOldMessage = (gatewayVersion: string) =>
  `이 Gateway 버전(${gatewayVersion})에는 설치할 수 없습니다. Gateway를 업데이트하세요.`;
export const pluginProtocolMismatchMessage = (pluginVersion: string) =>
  `이 플러그인 버전(${pluginVersion})은 서버와 프로토콜이 다릅니다. 업데이트하거나 서버와 같은 빌드로 다시 설치하세요.`;
