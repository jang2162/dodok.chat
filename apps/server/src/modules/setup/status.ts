/** 설정 마법사의 연결 상태 조립(스펙 3장 SetupStatus) — Gateway 행·어댑터 상세·플러그인 파일·서버 버전을 모은다. 입출력 없음 */
import {
  gatewayCommands,
  gatewayTooOldMessage,
  PLUGIN_NPM_NONE_MESSAGE,
  PLUGIN_NPM_UNKNOWN_MESSAGE,
  releaseInstallableOn,
  type GatewaySetup,
  type PluginNpmRelease,
  type RunnerConnection,
  type SetupStatus,
  type RemoteUpdateOutcome,
} from "@dodok/shared";
import type { GatewaySetupEntry } from "../../adapters/types";
import type { RemoteUpdates } from "../connections/remote-updates";
import { gatewayPin } from "../ops/health";
import type { PluginFile } from "./plugin-file";

/** 플러그인 계정 설정의 bridgeUrl — DODOK_BRIDGE_URL, 없으면 PUBLIC_URL 의 https:→wss:·http:→ws: + /bridge */
export function bridgePublicUrl(config: {
  DODOK_BRIDGE_URL?: string | undefined;
  PUBLIC_URL: string;
}): string {
  if (config.DODOK_BRIDGE_URL) return config.DODOK_BRIDGE_URL;
  const origin = new URL(config.PUBLIC_URL);
  const protocol = origin.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${origin.host}/bridge`;
}

/**
 * Gateway 목록은 DB 행이 정본(id·이름·주소·켜짐, 더한 차례)이고 연결 상태는 어댑터의 Gateway 별 상세에서 id 로 짝짓는다
 * (계획 판정 PG7). 어댑터가 아직 모르는 행(넣기 전·넣다 실패)은 켜졌으면 down, 꺼졌으면 disabled 로 보인다
 */
export function buildSetupStatus(input: {
  gateways: Array<{ id: string; name: string; url: string; enabled: boolean; approvedAt: Date | null }>;
  /** OpenClaw 어댑터의 gatewaySetupDetails() */
  details: GatewaySetupEntry[];
  pluginFile: PluginFile | null;
  /** 러너 블록 — 러너 어댑터가 붙인 러너들(setupDetail 의 runner 변형)과 품은 러너 tgz. 러너 어댑터가 없으면 빈 목록 */
  runners: RunnerConnection[];
  runnerFile: PluginFile | null;
  serverVersion: string;
  publicUrl: string;
  /** 서버의 공개 오리진 — 설치 스크립트를 받는 주소 */
  serverUrl: string;
  /** 원격 업데이트 진행(원격 업데이트 스펙 U9) — 없으면 Gateway 마다 null */
  remoteUpdates?: RemoteUpdates;
  /**
   * 서버가 쥔 npm 판(플러그인 npm 배포 D6, setup/plugin-latest.ts 의 peek) — value undefined 는 아직 모름, null+failed 는 레지스트리 실패,
   * null 은 맞는 판이 없음. 주지 않으면 pluginRelease·pluginNpm 칸을 싣지 않는다
   */
  pluginRelease?: { value: PluginNpmRelease | null | undefined; failed?: boolean };
}): SetupStatus {
  const { pluginFile } = input;
  const release = input.pluginRelease;
  const releaseView: SetupStatus["pluginRelease"] =
    release === undefined
      ? undefined
      : release.value
        ? {
            state: "available",
            version: release.value.version,
            minHostVersion: release.value.minHostVersion ?? null,
          }
        : release.value === null && !release.failed
          ? { state: "none" }
          : { state: "unknown" };
  const details = new Map(input.details.map((entry) => [entry.id, entry]));
  return {
    server: { version: input.serverVersion },
    bridge: { publicUrl: input.publicUrl },
    pluginFile: packedFile(pluginFile),
    ...(releaseView ? { pluginRelease: releaseView } : {}),
    gateways: input.gateways.map((row): GatewaySetup => {
      const detail = details.get(row.id);
      // 승인 전 Gateway 는 어댑터에 꺼진 채로 넣는다(gatewayConfig) — 꺼 둔 것과 같이 보인다
      const live = row.enabled && row.approvedAt !== null;
      const plugin = live ? (detail?.bridge.plugin ?? null) : null;
      const version = detail?.gateway.version ?? null;
      return {
        id: row.id,
        name: row.name,
        url: row.url,
        enabled: row.enabled,
        approved: row.approvedAt !== null,
        gateway: {
          state: !live ? "disabled" : (detail?.gateway.state ?? "down"),
          host: detail?.gateway.host ?? hostOf(row.url),
          version,
          ...gatewayPin(version),
          pairing: live ? (detail?.gateway.pairing ?? null) : null,
        },
        bridge: {
          state: plugin ? "connected" : "down",
          // 실패의 기록(detail)은 update 로만 나간다
          plugin: plugin ? { ...plugin, ...lastUpdateOf(plugin) } : null,
          ...(live && detail?.bridge.install ? { install: detail.bridge.install } : {}),
          ...(live && detail?.bridge.rejected ? { rejected: detail.bridge.rejected } : {}),
        },
        commands: gatewayCommands({
          install: live ? detail?.bridge.install : undefined,
          version: release?.value?.version ?? null,
          origin: input.serverUrl,
        }),
        // 같은 빌드인가는 tgz 안의 번들 sha256 끼리 — 한쪽이라도 모르면 null(옛 플러그인은 bundleSha256 을 보내지 않는다)
        pluginMatches:
          pluginFile && plugin?.bundleSha256 ? plugin.bundleSha256 === pluginFile.bundleSha256 : null,
        ...(input.remoteUpdates
          ? { update: input.remoteUpdates.gatewayView(row.id, plugin, pluginFile?.bundleSha256 ?? null) }
          : {}),
        ...(releaseView
          ? { pluginNpm: plugin ? npmGate(release?.value, plugin.gatewayVersion, release?.failed) : null }
          : {}),
      };
    }),
    runners: { list: input.runners, runnerFile: packedFile(input.runnerFile) },
  };
}

/**
 * 서버가 고른 npm 판을 그 Gateway 에 깔 수 있나 — 맞는 판이 없거나 모르면 깔 수 없고, Gateway 판이 낮으면 그 문구(D6).
 * failed 는 레지스트리 실패(null 이어도 「맞는 판 없음」이 아니라 「모름」) — 상태 응답과 원격 업데이트 409 가 같은 문구를 쓴다
 */
export function npmGate(
  release: PluginNpmRelease | null | undefined,
  gatewayVersion: string | null,
  failed?: boolean,
): { installable: boolean; reason: string | null } {
  if (release === null && !failed) return { installable: false, reason: PLUGIN_NPM_NONE_MESSAGE };
  if (!release) return { installable: false, reason: PLUGIN_NPM_UNKNOWN_MESSAGE };
  if (!releaseInstallableOn(release, gatewayVersion))
    return { installable: false, reason: gatewayTooOldMessage(gatewayVersion ?? "") };
  return { installable: true, reason: null };
}

function lastUpdateOf(plugin: { lastUpdate?: RemoteUpdateOutcome | null }) {
  if (!plugin.lastUpdate) return {};
  const { detail: _detail, ...lastUpdate } = plugin.lastUpdate;
  return { lastUpdate };
}

/** 주소의 호스트(포트 포함)만 — 자격 증명·경로·쿼리는 싣지 않는다 */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** 서버 안 파일 경로는 싣지 않는다 */
function packedFile(file: PluginFile | null): SetupStatus["pluginFile"] {
  return file
    ? { available: true, sha256: file.sha256, bundleSha256: file.bundleSha256, bytes: file.bytes }
    : { available: false };
}

/**
 * 보는 사람에게 맞춘 설정 상태(연결 탭 통합 스펙 5.3) — 주소·플러그인·러너 연결 정보는 그 연결의 주인·admin 이상만 본다. 머리 값(브리지
 * 공개 주소·품은 파일)은 누구나 — 주인이 미리 설치를 준비하는 데 쓰고, 연결마다의 비밀이 아니다
 */
export function setupStatusFor(
  status: SetupStatus,
  readable: { gateway(id: string): boolean; runner(tokenId: string): boolean },
): SetupStatus {
  return {
    ...status,
    gateways: status.gateways.filter((gateway) => readable.gateway(gateway.id)),
    runners: {
      ...status.runners,
      list: status.runners.list.filter((runner) => readable.runner(runner.tokenId)),
    },
  };
}
