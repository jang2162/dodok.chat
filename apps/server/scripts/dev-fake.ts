/**
 * 가짜 에이전트 개발 모드 — 가짜 Gateway·가짜 플러그인·대본을 묶어 서버를 띄운다. 모델 런·실제 Gateway 없이 웹 전체를 돌린다(웹 MVP 스펙 9.2).
 * 테스트와 같은 가짜(`test/fakes/*`)를 쓴다. 운영 코드(`src/`)는 그대로 — 실제 OpenClawAdapter 가 가짜 Gateway 를 붙는다.
 * 가짜 Gateway 는 둘이다(멀티 Gateway 스펙 「테스트·검증」 절, `DEV_FAKE_GATEWAYS`): 「사무실」(에이전트 dev·fin)·「집」(main·dev — dev 가 일부러 겹친다).
 * 시작 때 둘을 DB 에 넣고(연결 페이지 「Gateway 추가」와 같은 행, 고정 id — `--keep` 이면 주소·토큰만 이번 가짜로 바꾼다) Gateway 마다
 * 고정 브리지 토큰 행·가짜 플러그인·대본을 하나씩 둔다. OpenClaw 에이전트도 시작 때 등록한다 — 핸들 dev·fin(사무실)·main·dev-home(집),
 * 그 핸들이 이미 있거나 그 Gateway 에 같은 id 가 있으면 그대로 둔다. DB 에 넣지 않은 셋째 가짜 Gateway 를 하나 더 열어 그 주소·토큰을
 * 시작 로그(`spareGateway`)에 찍는다 — 화면의 「Gateway 추가」로 붙여 본다.
 *
 * .env 를 읽지 않는다: 토큰·비밀은 아래 개발 전용 고정값이고(로그에 찍어도 된다), loadConfig 에는 여기서 정한 값만 넘긴다.
 * 고정 member 계정(이메일 member@dodok.local·비밀번호 dev-fake-member-password·핸들 mia)도 owner 와 함께 보장한다 —
 * `--keep` 이면 이미 있을 때 그대로. 운영 `createApp` 에는 없다.
 * DB 는 시험용 PostgreSQL(`bash scripts/test-db.sh`)의 `dodok_dev_fake` — 시작마다 새로, `--keep` 이면 유지. 실행: `PORT=0 pnpm -F @dodok/server dev:fake [--keep]`.
 * VAPID 키 <dataDir>/vapid.json 은 지우지 않는다 — 새로 만들면 브라우저의 푸시 구독이 매번 무효가 된다.
 * 웹 오리진은 PUBLIC_URL(없으면 http://localhost:5173). 5173 이 차 있으면 5180 으로:
 * `PORT=3100 PUBLIC_URL=http://localhost:5180 pnpm -F @dodok/server dev:fake` + `DODOK_API_ORIGIN=http://127.0.0.1:3100 pnpm -F @dodok/web dev --port 5180`.
 * 개발 전용 훅(owner 세션, `content-type: application/json`, 경로 정확 일치 — 운영 `createApp` 에는 없다). Gateway 를 고르는 훅은
 * `gatewayId`(사무실·집의 고정 id)가 없거나 그 둘이 아니면 400:
 * - `POST /__devfake/plugin-token { gatewayId, token }` — 그 Gateway 가짜 플러그인의 브리지 토큰을 바꿔 다시 붙인다(다른 Gateway 의
 *   토큰이면 400 — 짝이 섞이지 않게. DB 에 없는 토큰은 받아 UNAUTHORIZED 를 돌려준다)
 * - `POST /__devfake/ops/event { kind, key, severity, detail? }` — 운영 사건을 `app.ops.record` 로 남긴다
 * - `POST /__devfake/gateway { gatewayId, state: "down" | "connected" }` — 그 가짜 Gateway 를 끊고 붙인다(어댑터 status 가 실제로 바뀐다)
 * - `POST /__devfake/disk { freeBytes, totalBytes } | { reset: true }` — 디스크 감시가 그 값을 보게 하고 곧바로 다시 잰다
 * - `POST /__devfake/plugin-capabilities { gatewayId, threads: boolean }` — false 면 그 Gateway 플러그인이 threads 없는 hello 로 다시
 *   붙는다(옛 플러그인 흉내), true 면 되돌린다
 * - `POST /__devfake/runner { connected: boolean, token?, runner?: "main" | "limited", maxPermissionMode?, roots? }` — 가짜 러너를
 *   끊고(false) 붙인다(true, token 을 주면 그 러너 토큰으로). runner 는 기본 main. roots(그 러너의 고정 루트 id 가운데 알릴 것)·
 *   maxPermissionMode(Claude Code 상한)를 주면 그 hello 로 다시 붙는다 — 머신 주인이 설정을 바꾼 것처럼(다음 바꿈까지 남는다)
 * 가짜 러너(`test/fakes/fake-runner.ts`) 둘도 붙는다(`DEV_FAKE_RUNNERS`). 「dev-fake」(고정 토큰 `dev-fake-runner-token`)는 루트
 * src·work, Claude Code(상한 acceptEdits)와 「설치되지 않음」 Codex 를 알리고 둘러보기에 고정 나무(`devFakeRunnerTree`)를 낸다 —
 * 그 러너의 프로젝트 `src/dodok` 와 러너 에이전트 `coder`(프로그램 claude)를 만들어 둔다. 「dev-fake 제한」(`dev-fake-runner-token-limited`)
 * 은 루트 sandbox·src(첫 러너와 같은 자리 dodok·notes — 옮기기), Claude Code 상한 plan·둘러보기 꺼짐이고 프로젝트 `sandbox/demo` 만 둔다. 두 러너 모두 실제 러너처럼 런마다 천장을
 * 본다(걸리면 RUNNER_CEILING 카드). 둘 다 앱의 러너 설정(능력 appSettings)을 받는다 — 「dev-fake」는 천장 없음(앱 설정을 경로 루트
 * `~/src`·`~/work` 로 심어 둔다), 「dev-fake 제한」은 그 hello 값이 머신 천장이다. settings.apply·path.check 는 실제 러너의
 * effectiveSettings·checkPath 를 가짜 홈(DEV_FAKE_RUNNER_HOME) 아래 둘러보기 나무로 돌려 답한다(devFakeFs). 토큰 행은 고정 id 로 찾는다 — 연결 페이지에서 「다시 발급」하면 그 자리에서는 새 원문을 훅 token
 * 으로 주어 붙이고, `--keep` 으로 다시 띄우면 고정 토큰으로 되돌아 붙는다(프로젝트·coder 는 그 러너에 남는다). 가짜 러너는 스스로 다시
 * 붙지 않는다 — 끊기 뒤에는 훅으로 붙인다. 폐기한 러너 토큰은 되살리지 않는다(그 러너의 런은 ADAPTER_UNAVAILABLE).
 * 끊김 사건 임계는 DODOK_DEVFAKE_DISCONNECT_MS(기본 운영과 같은 60초)로 줄인다. 종료 표지는 <dataDir>/dev-fake-run/ 에 둔다.
 * 보관하지 않은 채널이 하나도 없으면(새 DB) 씨앗 채널 `DEV_FAKE_CHANNEL_NAME`(에이전트 dev·coder)을 만들고 그 채널에만 세션 둘을 넣는다
 * (채널 세션 계획 태스크 8) — 마이그레이션이 만드는 꼴의 「이전 대화」(id = 채널 id)와 새 세션 하나(`DEV_FAKE_SESSION_TITLE`), owner 글 하나씩.
 * `--keep` 으로 이어받은 채널(씨앗·UI 로 만든 것·보관한 것)은 건드리지 않는다 — 실제 서버에서도 0025 뒤 만든 채널에는 「이전 대화」가 없다.
 * 사무실 에이전트 dev 는 처음 등록할 때 dmAccess `everyone`(member mia 도 DM 을 연다), 나머지는 기본(admins). 씨앗 채널을 만든 시작에서만
 * mia ↔ dev DM 에 세션 하나를 둔다 — mia 글 하나(`DEV_FAKE_DM_TEXT`)를 서버 저장·라우터 경로로 보내고 가짜 대본의 답이 올 때까지 기다린다.
 * 같은 시작에서 사람 DM 씨앗 둘 — owner ↔ mia 1:1(owner 글 `DEV_FAKE_DIRECT_TEXT`)과 owner·mia·사무실 dev 그룹 DM 의 세션 하나(owner 의
 * `DEV_FAKE_GROUP_TEXT` + 대본 답).
 * 씨앗 첨부(파일함 계획 태스크 5) — 씨앗 채널 새 세션의 owner 글에 PNG 둘과 PDF 하나(`DEV_FAKE_CHANNEL_FILES`), mia ↔ dev DM 의 mia 글에
 * PNG 하나(`DEV_FAKE_DM_FILE` — owner 의 파일함에 없어야 하는 것). 사람 업로드와 같은 `uploadAttachment` 로 올려 그 글에 묶는다.
 * 인바운드 로그 줄(`dev:fake inbound reactions`)은 스레드 소식 수(`threadUpdates` — 대화 세션 런만, 그 밖은 0)와 고쳐지거나 지워진 글 수
 * (`messageChanges` — 그 세션이 이미 받은 글을 고치거나 지운 뒤 다음 런에 1 이상, 그다음 런에는 0)와 DM 런이면 헤더의 DM 줄(`dm`)을, 그룹 DM 런이면 그룹 DM 줄(`groupDm`)을, 늘 세션 줄
 * (`session`)을 싣는다. DM 주인이 그 에이전트 Gateway 의 주인인 DM 런(owner ↔ 사무실·집 에이전트)이면 `chatType: "direct"` 도.
 */
import {
  type AdapterStatus,
  type AgentAdapter,
  type ApprovalDecision,
  BridgeHello,
  type DmAccess,
  formatCommandText,
  formatDmLine,
  formatGroupDmLine,
  formatSessionInviteLine,
  formatSessionLine,
  formatSubsessionLine,
  SUBSESSION_TARGETS_MAX,
  type BackgroundTask,
  type GatewayLinkState,
  type InboundDeliver,
  type OpenClawGatewayStatus,
  OpsEvent,
  OpsEventKind,
  OpsSeverity,
  plainMentionHandles,
  type PluginUpdate,
  type PluginUpdateResult,
  BRIDGE_PROTOCOL,
  type RunEventBody,
  type RunnerHello,
  type RunnerUpdateResult,
  SUBAGENT_EVENTS_MAX,
  SUBAGENT_TRUNCATED_EVENT,
  RunnerPermissionMode,
  type RunnerContextBreakdown,
  type RunnerModelOption,
  type RunnerProgramStatus,
  type ProjectPr,
  type RunnerProjectRef,
  type RunnerProjectStatusRead,
  type RunnerProjectStatusResult,
  type RunnerSettings,
  helloModels,
  RUNNER_NO_DRIVER_REASON,
  RunnerRootId,
  type TeamRole,
  type PluginNpmRelease,
} from "@dodok/shared";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { pluginDirCandidates, readPluginFile } from "../src/modules/setup/plugin-file";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { statfs as fsStatfs } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";
import { type App, type AppDeps, createApp, ensureWorkspace } from "../src/app";
import { loadConfig } from "../src/config";
import { createOrgDb, type DbOrTx, one } from "../src/db/client";
import { openPg } from "../src/db/pg";
import { migratePg } from "../src/db/pg-migrate";
import { useSecretKeys } from "../src/db/secrets";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { loose } from "./loose-db";
import pg from "pg";
import {
  agents,
  bridgeTokens,
  channels,
  conversations,
  gateways,
  messages,
  runnerSettings,
  runnerTokens,
  users,
} from "../src/db/schema";
import { uploadAttachment } from "../src/modules/attachments/service";
import { addItems, closeItem, createBoard, editItem } from "../src/modules/board/service";
import { startItem } from "../src/modules/board/start";
import { getItem } from "../src/modules/board/store";
import { addMember, createChannel } from "../src/modules/channels/service";
import { createConversation } from "../src/modules/conversations/store";
import { resolveSendConversation } from "../src/modules/conversations/service";
import { openDirect } from "../src/modules/directs/service";
import { findOrCreateDm } from "../src/modules/dms/service";
import { createUserMessage, sendUserMessage } from "../src/modules/messages/service";
import {
  agentNotArchived,
  createAgent,
  isAgentActive,
  providerAgentIdIs,
  updateAgent,
} from "../src/modules/agents/service";
import { hasGateways } from "../src/adapters/types";
import { getGatewayRow } from "../src/modules/gateways/service";
import { createLatestPluginRelease } from "../src/modules/setup/plugin-latest";
import { createProject, listProjects } from "../src/modules/runners/projects";
import { getRunnerSettings } from "../src/modules/runners/settings";
import {
  configFromCeiling,
  type FsLike,
  type RunnerCeiling,
} from "../../../packages/claude-runner/src/config";
import { checkPath, effectiveSettings } from "../../../packages/claude-runner/src/settings";
import { acceptInvite, normalizeEmail } from "../src/modules/members/accept";
import { issueInvite } from "../src/modules/members/invites";
import { DISCONNECT_EVENT_MS, startRunState } from "../src/modules/ops/health";
import { type FakeGateway, startFakeGateway } from "../test/fakes/fake-gateway";
import { FAKE_PLUGIN_HELLO, type FakePlugin, startFakePlugin } from "../test/fakes/fake-plugin";
import {
  FAKE_CLAUDE_PROGRAM,
  FAKE_RUNNER_ROOT,
  type FakeNode,
  type FakeRunner,
  type FakeRunner as FakeRunnerHandle,
  type FakeRunnerRun,
  type FakeTree,
  fakeRunnerHello,
  startFakeRunner,
} from "../test/fakes/fake-runner";
import {
  createScenario,
  type ScenarioAgent,
  type ScenarioApproval,
  type ScenarioScript,
} from "../test/fakes/scenario";
import { seedOwner } from "../test/helpers/owner";
import { makePng, PDF_BYTES } from "../test/helpers/png";

const DEFAULT_APP_ORIGIN = "http://localhost:5173";
/** 개발 전용 소유자의 비밀번호. 사용자 이름은 `owner` 다. 시크릿이 아니다 — 로그에 찍는다 */
export const DEV_FAKE_OWNER_PASSWORD = "dev-fake-owner-password";
const DEV_FAKE_SECRET = "dev-fake-better-auth-secret-00000000";
const DEV_FAKE_SECRET_KEYS = `dev:${Buffer.alloc(32, "dev-fake").toString("base64")}`;
/**
 * 개발 전용 고정 브리지 토큰(시크릿이 아니다) — Gateway 마다 하나. 시작 때 그 Gateway 에 묶인 토큰 행(라벨 dev-fake)으로 넣는다 —
 * 실제 토큰(`dbt_` + 43자)과 모양이 달라도 핸드셰이크는 해시만 본다
 */
export const DEV_FAKE_OFFICE_BRIDGE_TOKEN = "dev-fake-bridge-token-office";
export const DEV_FAKE_HOME_BRIDGE_TOKEN = "dev-fake-bridge-token-home";
/** 가짜 Gateway 둘의 DB 행 id(= 어댑터 연결 id) — `--keep` 으로 다시 띄워도 같은 행이다 */
export const DEV_FAKE_OFFICE_GATEWAY_ID = "00000000-0000-4000-8000-00000000def1";
export const DEV_FAKE_HOME_GATEWAY_ID = "00000000-0000-4000-8000-00000000def2";

export type DevFakeGatewaySpec = {
  id: string;
  name: string;
  bridgeToken: string;
  /** 가짜 Gateway `agents.list` 의 id 와 시작 때 등록할 핸들 — 이 id 마다 대본을 건다. dmAccess 는 처음 등록할 때만(없으면 기본) */
  agents: ReadonlyArray<{ id: string; handle: string; dmAccess?: DmAccess }>;
};

/** 「사무실」·「집」 — 같은 id dev 가 두 Gateway 에 있다(집 dev 의 핸들은 dev-home) */
export const DEV_FAKE_GATEWAYS: readonly DevFakeGatewaySpec[] = [
  {
    id: DEV_FAKE_OFFICE_GATEWAY_ID,
    name: "사무실",
    bridgeToken: DEV_FAKE_OFFICE_BRIDGE_TOKEN,
    agents: [
      { id: "dev", handle: "dev", dmAccess: "everyone" },
      { id: "fin", handle: "fin" },
    ],
  },
  {
    id: DEV_FAKE_HOME_GATEWAY_ID,
    name: "집",
    bridgeToken: DEV_FAKE_HOME_BRIDGE_TOKEN,
    agents: [
      { id: "main", handle: "main" },
      { id: "dev", handle: "dev-home" },
    ],
  },
];
/** 고정 member 계정(팀 스펙 태스크 7a) — 시크릿이 아닌 개발 전용 고정값이라 owner 비밀번호와 같이 로그에 찍는다 */
export const DEV_FAKE_MEMBER_EMAIL = "member@dodok.local";
export const DEV_FAKE_MEMBER_PASSWORD = "dev-fake-member-password";
export const DEV_FAKE_MEMBER_HANDLE = "mia";
export const DEV_FAKE_MEMBER_DISPLAY_NAME = "미아";
/** 새 DB 의 씨앗 채널 — 세션 둘을 들고 시작한다(`ensureDevFakeSessions`) */
export const DEV_FAKE_CHANNEL_NAME = "세션";
/** 씨앗 채널의 에이전트 — 「서브세션」 대본이 dev 에서 fin·coder 둘에게 여는 데 fin 도 세션에 있어야 한다 */
export const DEV_FAKE_CHANNEL_AGENTS = ["dev", "fin", "coder"] as const;
/** 마이그레이션(0025)이 기존 채널에 만든 대화와 같은 제목 */
export const DEV_FAKE_LEGACY_TITLE = "이전 대화";
export const DEV_FAKE_SESSION_TITLE = "dev:fake 새 세션";
/** 씨앗 채널 새 세션의 owner 글에 묶는 첨부 — 파일함의 「사진」·「파일」 칸이 둘 다 차게 */
export const DEV_FAKE_CHANNEL_FILES: readonly FakeFile[] = [
  { name: "씨앗 사진 1.png", mime: "image/png", bytes: makePng(320, 200, [40, 160, 90]) },
  { name: "씨앗 사진 2.png", mime: "image/png", bytes: makePng(200, 320, [200, 80, 60]) },
  { name: "씨앗 문서.pdf", mime: "application/pdf", bytes: PDF_BYTES },
];
/** 씨앗 DM(mia ↔ dev)의 mia 글에 묶는 사진 — mia 의 에이전트 DM 이라 owner 에게는 어디에도 보이지 않아야 한다 */
export const DEV_FAKE_DM_FILE: FakeFile = {
  name: "mia 의 DM 사진.png",
  mime: "image/png",
  bytes: makePng(240, 240, [150, 60, 200]),
};
/** 씨앗 DM(mia ↔ 사무실 dev)의 첫 글 — 키워드가 없어 대본은 기본 답(인용)을 낸다. 세션 제목은 이 글의 자동 제목 */
export const DEV_FAKE_DM_AGENT = "dev";
export const DEV_FAKE_DM_TEXT = "DM 은 처음이에요 — 이 세션은 나만 보죠?";
/** 씨앗 DM 의 답을 기다리는 상한 — 대본 답은 델타 넷(150ms 간격)이라 보통 1초 안이다 */
const DM_SEED_TIMEOUT_MS = 10_000;
/** 씨앗 사람 DM 의 글 — owner ↔ mia 1:1 의 첫 글, owner·mia·dev 그룹 DM 세션의 첫 글(키워드가 없어 대본은 기본 답을 낸다) */
export const DEV_FAKE_DIRECT_TEXT = "mia 님, 우리 둘만 보는 DM 입니다";
export const DEV_FAKE_GROUP_TEXT = "@dev 그룹 DM 에서도 답해 주세요";
/** 실제 클라이언트는 hello 의 tickIntervalMs(30s)×2 동안 프레임이 없으면 끊는다 */
const TICK_INTERVAL_MS = 15_000;
const DELTA_PARTS = 4;
/** 「오래」 — 답 길이와 무관하게 이만큼 동안 흐른다. 채널·스레드에 연달아 불러 두 버블을 동시에 볼 틈 */
const LONG_STREAM_MS = 15_000;
const LONG_DELTA_PARTS = 15;
const QUOTE_MAX = 40;
/** 승인 대본의 TTL — 실물 plugin 승인은 120초지만, 만료까지 눈으로 볼 수 있게 줄였다 */
const APPROVAL_TTL_MS = 20_000;
/** 「짧게」 카드의 TTL — 기본 30분 대신 만료를 눈으로 볼 수 있게 줄였다(승인 대본과 같은 까닭) */
const SHORT_COMPONENTS_TTL_MS = 20_000;
/**
 * 「카드」의 https 그림·파일 주소. 바깥 네트워크를 타지 않게 이 기계(localhost:443, 보통 아무것도 안 듣는다)를 가리킨다 —
 * 브라우저 검증이 오프라인이어도 요청은 곧바로 실패하고, img 요소·alt·링크로 물러난 모습은 그대로 확인할 수 있다.
 */
const LOCAL_HTTPS = "https://localhost/dodok-dev-fake";
/**
 * 개발 전용 — `POST { gatewayId, token }` 이면 그 Gateway 의 가짜 플러그인을 끊고 그 토큰으로 다시 붙인다(연결 페이지의 토큰 교체를
 * 브라우저로 잴 때).
 * dev:fake 에만 있다 — 운영 `createApp` 에는 없다. owner 세션(쿠키)이 있어야 한다
 */
export const DEV_FAKE_PLUGIN_TOKEN_PATH = "/__devfake/plugin-token";
/** 개발 전용 — 운영 사건 하나를 `app.ops.record` 로 남긴다(ops_events 를 직접 쓰지 않는다 — unacked 캐시·ops.event 팬아웃이 함께 돈다) */
export const DEV_FAKE_OPS_EVENT_PATH = "/__devfake/ops/event";
/** 개발 전용 — 고른 가짜 Gateway 를 끊고(down) 붙인다(connected). 어댑터가 실제로 끊겨 끊김 감시(watchConnections)가 돈다 */
export const DEV_FAKE_GATEWAY_PATH = "/__devfake/gateway";
/** 개발 전용 — 디스크 감시가 볼 여유·전체 바이트를 정하거나(reset 이면 실제 statfs 로) 곧바로 다시 잰다 */
export const DEV_FAKE_DISK_PATH = "/__devfake/disk";
/** 개발 전용 — 고른 Gateway 의 가짜 플러그인을 끊고 hello capabilities 의 threads 를 빼거나(false, 옛 플러그인) 되돌려(true) 다시 붙인다 */
export const DEV_FAKE_PLUGIN_CAPABILITIES_PATH = "/__devfake/plugin-capabilities";
/** 개발 전용 — 가짜 러너를 끊고(connected false) 붙인다(true — token 을 주면 그 러너 토큰으로 바꿔 붙는다) */
export const DEV_FAKE_RUNNER_PATH = "/__devfake/runner";
/**
 * 개발 전용 — 원격 업데이트(원격 업데이트 스펙) 흉내를 바꾼다. latest 는 알리는 npm latest(null 이면 모름), runner·plugin 은 가짜가
 * 업데이트에 답하는 법: ok(받고 다시 붙음 — 러너는 새 판, 플러그인은 서버와 같은 빌드·lastUpdate ok), busy(곧바로 거절), failed(러너는
 * 늦게 npm 실패, 플러그인은 다시 붙으며 lastUpdate 실패), silent(받기만 하고 다시 붙지 않음 — 상한 뒤 「응답이 없습니다」)
 */
export const DEV_FAKE_REMOTE_UPDATE_PATH = "/__devfake/remote-update";
/**
 * 개발 전용 고정 러너 토큰(시크릿이 아니다 — 로그에 찍는다). 실제 토큰(`drn_` + 43자)과 모양이 달라도 핸드셰이크는 해시만 본다 —
 * 연결 페이지 목록에는 앞 6자(`dev-fa`)가 보인다
 */
export const DEV_FAKE_RUNNER_TOKEN = "dev-fake-runner-token";
/** 고정 러너 토큰의 라벨 — 등록 목록 hint 가 `dev-fake · dodok · sonnet` */
export const DEV_FAKE_RUNNER_LABEL = "dev-fake";
/** 가짜 러너의 에이전트 — providerAgentId 는 서버가 짓는다(r-…). 씨앗 채널·로그는 핸들로 찾는다 */
export const DEV_FAKE_RUNNER_AGENT = { handle: "coder", name: "Coder", relPath: "dodok" } as const;
/**
 * 러너 토큰 행의 고정 id — 행은 해시가 아니라 이 id 로 찾는다. 연결 페이지에서 「다시 발급」한 뒤 `--keep` 으로 다시 띄워도 같은 행이
 * 고정 토큰으로 돌아와(해시·접두사만 되돌린다) 프로젝트·coder 가 그 러너에 남는다
 */
export const DEV_FAKE_RUNNER_ID = "00000000-0000-4000-8000-00000000fa01";
/**
 * 둘째 가짜 러너(「dev-fake 제한」) — Claude Code 상한 plan·허용 도구 상한 셋·둘러보기 꺼짐. 상한 아래 처음 값과 직접 입력을 본다.
 * 루트 src 에 첫 러너와 같은 자리(dodok·notes)가 있어 프로젝트 「옮기기」가 된다(coder 는 상한 plan 밖이라 dodok 은 400)
 */
export const DEV_FAKE_LIMITED_RUNNER_TOKEN = "dev-fake-runner-token-limited";
export const DEV_FAKE_LIMITED_RUNNER_LABEL = "dev-fake 제한";
export const DEV_FAKE_LIMITED_RUNNER_ID = "00000000-0000-4000-8000-00000000fa02";

/**
 * 가짜 러너 「dev-fake」가 hello 로 알리는 Claude Code 모델(작성기 칩 스펙 C3) — 작성기 위 모델 칩의 선택지. default 줄은 화면이
 * 「기본」에 합친다(C9), Sonnet 은 노력치 셋, Haiku 는 노력치 없음. 「dev-fake 제한」은 목록을 싣지 않는다(옛 러너 흉내 — C4)
 */
export const DEV_FAKE_MODELS: RunnerModelOption[] = [
  {
    value: "default",
    displayName: "Default (recommended)",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    // 「기본 · Opus 5.5」 — 실제 러너가 default 줄의 resolvedModel 로 채우는 값(채널 UI·권한 모드 스펙 2장)
    resolvedLabel: "Opus 5.5",
  },
  { value: "opus", displayName: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { value: "sonnet", displayName: "Sonnet 5.5", efforts: ["low", "medium", "high"] },
  { value: "haiku", displayName: "Haiku 5.5", efforts: [] },
];

/** 「설치되지 않음」 Codex 줄 — 에이전트 추가에서 흐리게 보인다 */
/** 쓸 수 있는 Codex — 모델은 0.180.0 의 `model/list` 에서 옮겼다. 다섯 밖의 추론 강도(none)를 하나 섞어 넓은 목록(modelCatalog)으로 보낸다 */
const DEV_FAKE_CODEX: RunnerProgramStatus = {
  program: "codex",
  available: true,
  version: "0.180.0",
  auth: "ok",
  login: "default",
  cli: "installed",
  capabilities: ["approvals", "images", "interrupt", "mcpTools"],
  ceiling: { maxPermissionMode: "auto", allowedToolsCeiling: null },
  ...helloModels([
    {
      value: "default",
      displayName: "Default",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      resolvedLabel: "GPT-6.3-Astra",
    },
    {
      value: "gpt-6.3-astra",
      displayName: "GPT-6.3-Astra",
      efforts: ["low", "medium", "high", "xhigh", "max"],
    },
    { value: "gpt-5.5", displayName: "GPT-5.5", efforts: ["none", "low", "medium", "high", "xhigh"] },
  ]),
};
const DEV_FAKE_CODEX_MISSING: RunnerProgramStatus = {
  program: "codex",
  available: false,
  auth: "unknown",
  reason: "설치되지 않음",
  capabilities: [],
  ceiling: { maxPermissionMode: "default", allowedToolsCeiling: null },
};
/** 드라이버가 없는 프로그램 — 실제 러너가 hello 에 싣는 꼴 그대로. 러너 카드의 「지원 예정」(설치 안내 없음)을 손으로 본다 */
const DEV_FAKE_OPENCODE_NO_DRIVER: RunnerProgramStatus = {
  program: "opencode",
  available: false,
  auth: "unknown",
  reason: RUNNER_NO_DRIVER_REASON,
  capabilities: [],
  ceiling: { maxPermissionMode: "default", allowedToolsCeiling: null },
};

/** 이름에 `&`·`#`·`%`·공백·`\` 가 든 디렉터리 — 둘러보기 주소 인코딩을 본다. `\` 는 relPath 규칙 밖이라 고르면 거절된다 */
export const DEV_FAKE_SPECIAL_DIRS = ["a&b", "#x", "50%", "a b", "a\\b"] as const;
/** 둘러보기 상한(500)을 넘는 디렉터리의 하위 수 — truncated 안내를 본다 */
const DEV_FAKE_MANY_DIRS = 600;

/**
 * 가짜 러너 「dev-fake」의 디렉터리 나무 — git 저장소(dodok·website·client-a)·일반 디렉터리(notes)·하위가 500 넘는 many·특수 문자
 * 이름·숨김(.config — 둘러보기에 없고 경로를 적으면 된다)·루트 밖 링크(escape — 둘러보기에 없고 확인은 outside_root)·파일(README.md)
 */
export function devFakeRunnerTree(): FakeTree {
  const many: Record<string, FakeNode> = {};
  for (let i = 1; i <= DEV_FAKE_MANY_DIRS; i++) many[`dir-${String(i).padStart(3, "0")}`] = {};
  const special: Record<string, FakeNode> = {};
  for (const name of DEV_FAKE_SPECIAL_DIRS) special[name] = { children: { inner: {} } };
  return {
    src: {
      children: {
        dodok: { git: true, children: { apps: {}, packages: {}, docs: {}, ".github": {} } },
        website: { git: true },
        notes: { children: { "2026": {}, ideas: {} } },
        many: { children: many },
        ...special,
        ".config": { children: { dodok: {} } },
        escape: "outside",
        "README.md": "file",
      },
    },
    work: {
      children: {
        "client-a": { git: true, children: { api: {}, web: {} } },
        "client-b": {},
        archive: {},
      },
    },
  };
}

/** 가짜 러너 하나 — 훅 `runner` 로 고른다 */
export type DevFakeRunnerSpec = {
  key: "main" | "limited";
  id: string;
  token: string;
  label: string;
  hello: Partial<RunnerHello>;
  tree: () => FakeTree;
  /** 행을 처음 만들 때 함께 만드는 프로젝트(에이전트 없음) — coder 의 프로젝트는 `ensureDevFakeRunner` 가 따로 */
  seedProject?: RunnerProjectRef;
  /**
   * 머신 천장(설정 파일 ceiling) — 있으면 settings.apply 를 실제 러너의 effectiveSettings 로 이 천장과 겹쳐 답한다. 루트는 지금 hello
   * 의 루트(훅 roots 로 바뀐다)를 가짜 홈 아래 같은 이름 디렉터리로, Claude Code 칸은 지금 hello 의 상한으로 쓴다. 없으면 천장 없음
   */
  ceiling?: RunnerCeiling;
  /**
   * 앱 설정이 아직 없으면 시작할 때 심는 값(사람이 저장한 것처럼) — 천장 없는 러너의 루트를 경로 모양으로 둔다. 없으면 실제 서버처럼
   * 처음 붙을 때 hello 로 만든다(천장 루트 그대로)
   */
  settings?: RunnerSettings;
};

/** 가짜 러너 머신의 홈 — 둘러보기 나무의 루트 id 가 이 아래 같은 이름의 디렉터리다(`~/src`, `~/work`, `~/sandbox`) */
export const DEV_FAKE_RUNNER_HOME = "/home/dev-fake";
/** 나무의 「outside」(루트 밖을 가리키는 링크)가 풀리는 자리 — 있는 디렉터리다 */
const DEV_FAKE_OUTSIDE = "/srv/outside";

/**
 * 가짜 나무를 실제 러너의 파일 시스템 자리(FsLike)로 — 홈과 그 조상은 디렉터리, 홈 아래 첫 이름은 나무의 루트 id. 실제 러너의
 * checkPath·effectiveSettings 가 이것으로 경로를 판정한다(있음·없음·디렉터리 아님·링크를 푼 자리). shown 을 주면 그 루트 id 의
 * 디렉터리만 있다 — 훅 roots 로 뺀 루트는 앱 설정의 보고에서도 「루트 없음」이 된다
 */
export function devFakeFs(tree: FakeTree, shown?: () => ReadonlySet<string>): FsLike {
  const home = DEV_FAKE_RUNNER_HOME.split("/").filter(Boolean);
  /** 링크를 푼 자리와 그 노드 — 없으면 undefined */
  const walk = (path: string): { real: string; node: FakeNode } | undefined => {
    const full = posix.resolve(path);
    if (full === DEV_FAKE_OUTSIDE || full.startsWith(`${DEV_FAKE_OUTSIDE}/`)) return { real: full, node: {} };
    const parts = full.split("/").filter(Boolean);
    if (parts.length <= home.length)
      return parts.every((p, i) => p === home[i]) ? { real: full, node: {} } : undefined;
    if (!home.every((p, i) => parts[i] === p)) return undefined;
    const top = parts[home.length] ?? "";
    if (shown && !shown().has(top)) return undefined;
    let node: FakeNode | undefined = tree[top];
    const rest = parts.slice(home.length + 1);
    for (const [i, part] of rest.entries()) {
      if (node === "outside") return { real: posix.join(DEV_FAKE_OUTSIDE, ...rest.slice(i)), node: {} };
      if (node === undefined || node === "file") return undefined;
      node = node.children?.[part];
    }
    if (node === undefined) return undefined;
    if (node === "outside") return { real: DEV_FAKE_OUTSIDE, node: {} };
    return { real: full, node };
  };
  return {
    readFile: () => {
      throw new Error("dev:fake fs has no files to read");
    },
    stat: (path) => {
      const found = walk(path);
      return found && { isDirectory: () => found.node !== "file", mode: 0o755 };
    },
    realpath: (path) => {
      const found = walk(path);
      if (!found) throw new Error("ENOENT");
      return found.real;
    },
  };
}

/** 지금 hello 로 그 러너의 머신 천장을 — 루트는 가짜 홈 아래, Claude Code 칸은 hello 상한(훅이 바꾼 값) */
function devFakeCeiling(spec: DevFakeRunnerSpec, hello: RunnerHello): RunnerCeiling | null {
  if (!spec.ceiling) return null;
  const claude = hello.programs.find((p) => p.program === "claude")?.ceiling;
  return {
    ...spec.ceiling,
    roots: hello.roots.map((r) => ({
      id: r.id,
      label: r.label,
      path: posix.join(DEV_FAKE_RUNNER_HOME, r.id),
    })),
    ...(claude && spec.ceiling.programs?.claude
      ? {
          programs: {
            ...spec.ceiling.programs,
            claude: {
              ...spec.ceiling.programs.claude,
              maxPermissionMode: claude.maxPermissionMode,
              allowedToolsCeiling: claude.allowedToolsCeiling,
              allowOutsideWorkdir: claude.allowOutsideWorkdir ?? false,
            },
          },
        }
      : {}),
  };
}

export const DEV_FAKE_RUNNERS: readonly DevFakeRunnerSpec[] = [
  {
    key: "main",
    id: DEV_FAKE_RUNNER_ID,
    token: DEV_FAKE_RUNNER_TOKEN,
    label: DEV_FAKE_RUNNER_LABEL,
    hello: {
      // 워크트리 능력(워크트리 스펙 5.2) — 이름에 「dirty」가 든 브랜치의 워크트리는 보관(정리)이 dirty 로 409. 제한 러너는 옛 러너처럼
      // 능력이 없다(워크트리 만들기 단추가 「러너를 업데이트하세요」로 잠긴다)
      // 명령(에이전트 명령 C8) — 제한 러너는 옛 러너처럼 모른다(`@에이전트 /…` 가 「업데이트하세요」 줄)
      // 봇(러너 봇 스펙 B7) — 제한 러너는 옛 러너처럼 모른다(「봇」 선택지가 「러너를 업데이트하세요(봇은 0.9.0 부터)」로 잠긴다)
      // 원격 업데이트(원격 업데이트 스펙 U8) — 제한 러너는 그 머신에서 끈 흉내(remoteUpdateOff)
      // 봇 도구(러너 봇 2부 스펙 T5·T7) — dev-fake 는 appMcp "http"(stdio 서버는 「이 러너는 stdio 서버를 받지 않음」), 제한 러너는
      // 능력도 천장도 "off"(봇이 없어 MCP 표시는 「앱 MCP 꺼짐」을 세 번째 Gateway 없이는 보지 않는다)
      // 헤더 시간대·OUT_OF_SCOPE — 제한 러너는 옛 러너처럼 모른다(본문·턴 사실이 UTC, 시킨 사람의 다른 DM 은 NOT_FOUND)
      capabilities: [
        ...fakeRunnerHello().capabilities,
        "worktrees",
        "commands",
        "bots",
        "botMcp",
        "runnerControl",
        "remoteUpdate",
        "backgroundTasks",
        // 서브에이전트 활동 — 제한 러너는 옛 러너처럼 시작 줄(label)과 요약만 보낸다
        "subagentEvents",
        "headerTimeZone",
        "outOfScope",
        // 현황에 스스로 추가 — 제한 러너의 에이전트는 현황판 설정에 「업데이트하세요」 로 나온다
        "boardSelfAdd",
        // 프로젝트의 브랜치·커밋·PR — 답은 devFakeProjectStatus
        "projectStatus",
        // 앱의 러너 설정(러너 설정 앱 스펙) — 천장 없는 러너. 제한 러너는 천장 있는 러너(옛 설정 파일 꼴)
        "appSettings",
        // 원격 다시 시작(러너 다시 시작 스펙 4.5) — 받으면 끊고 곧 같은 hello 로 다시 붙는다. 제한 러너는 옛 러너처럼 모른다(꺼진 단추)
        "remoteRestart",
      ],
      roots: [{ ...FAKE_RUNNER_ROOT }, { id: "work", label: "회사" }],
      browse: true,
      // 평소 로그인·설치본 claude — 러너 카드의 「(평소 로그인)」·「(설치본)」을 손으로 본다. 제한 러너는 전용·내장
      programs: [
        {
          ...FAKE_CLAUDE_PROGRAM,
          version: "2.1.322",
          login: "default",
          cli: "installed",
          models: DEV_FAKE_MODELS,
          // 작업 디렉터리 밖 허용 상한을 연다 — 에이전트 상세의 토글을 켤 수 있다. 제한 러너는 막는다(토글이 잠긴다)
          ceiling: {
            ...FAKE_CLAUDE_PROGRAM.ceiling,
            appMcp: "http",
            appMcpCommands: null,
            allowOutsideWorkdir: true,
          },
        },
        DEV_FAKE_CODEX,
        DEV_FAKE_OPENCODE_NO_DRIVER,
      ],
    },
    tree: devFakeRunnerTree,
    // 천장 없는 러너의 앱 설정 — 루트는 경로 모양(같은 id 라 프로젝트 src/dodok·coder 가 그대로 가리킨다), Claude Code 는 hello 와 같은 상한
    settings: {
      roots: [
        { id: FAKE_RUNNER_ROOT.id, label: FAKE_RUNNER_ROOT.label, source: { kind: "path", path: "~/src" } },
        { id: "work", label: "회사", source: { kind: "path", path: "~/work" } },
      ],
      maxConcurrentRuns: 3,
      browse: true,
      appMcp: "http",
      appMcpCommands: null,
      programs: {
        claude: {
          enabled: true,
          maxPermissionMode: "acceptEdits",
          disallowedTools: [],
          allowedToolsCeiling: null,
          allowOutsideWorkdir: true,
        },
        codex: {
          enabled: true,
          maxPermissionMode: "auto",
          disallowedTools: [],
          allowedToolsCeiling: null,
          allowOutsideWorkdir: false,
        },
      },
    },
  },
  {
    key: "limited",
    id: DEV_FAKE_LIMITED_RUNNER_ID,
    token: DEV_FAKE_LIMITED_RUNNER_TOKEN,
    label: DEV_FAKE_LIMITED_RUNNER_LABEL,
    hello: {
      // 머신 천장이 있는 러너 — hello 의 루트·상한이 천장 값(appSettingsCeiling)
      capabilities: [
        ...fakeRunnerHello().capabilities,
        "remoteUpdate",
        "remoteUpdateOff",
        "appSettings",
        "appSettingsCeiling",
      ],
      roots: [
        { id: "sandbox", label: "샌드박스" },
        { id: "src", label: "내 저장소들" },
      ],
      browse: false,
      programs: [
        {
          ...FAKE_CLAUDE_PROGRAM,
          login: "dedicated",
          cli: "bundled",
          ceiling: {
            maxPermissionMode: "plan",
            allowedToolsCeiling: ["Read", "Grep", "Glob"],
            appMcp: "off",
            appMcpCommands: null,
            allowOutsideWorkdir: false,
          },
        },
        DEV_FAKE_CODEX_MISSING,
      ],
    },
    tree: () => ({
      sandbox: { children: { demo: { git: true }, scratch: {} } },
      src: { children: { dodok: { git: true }, notes: {} } },
    }),
    seedProject: { rootId: "sandbox", relPath: "demo" },
    // 옛 설정 파일 꼴의 천장 — 보안 칸은 적지 않은 기본값까지. 루트·Claude Code 칸은 지금 hello 에서(devFakeCeiling)
    ceiling: {
      browse: false,
      appMcp: "off",
      appMcpCommands: null,
      programs: {
        claude: {
          maxPermissionMode: "plan",
          disallowedTools: [],
          allowedToolsCeiling: ["Read", "Grep", "Glob"],
          allowOutsideWorkdir: false,
        },
      },
    },
  },
];
/** runner 훅이 어댑터의 붙은 러너 수가 바뀌기를 기다리는 상한 */
const RUNNER_HOOK_TIMEOUT_MS = 5_000;
/**
 * 스레드를 모르는 옛 플러그인의 hello — 스레드 멘션은 PLUGIN_OUTDATED 로 끝나고 스레드 소식도 받지 않는다. 그보다 뒤의 outOfScope·
 * messageChanges(고쳐지거나 지워진 글)도 모른다
 */
const OLD_PLUGIN_HELLO: BridgeHello = BridgeHello.parse({
  ...FAKE_PLUGIN_HELLO,
  capabilities: FAKE_PLUGIN_HELLO.capabilities.filter(
    (cap) => cap !== "threads" && cap !== "threadUpdates" && cap !== "outOfScope" && cap !== "messageChanges",
  ),
});
/**
 * dev:fake 의 가짜 플러그인 hello — 명령(에이전트 명령 C7)을 안다. 옛 플러그인 흉내(OLD_PLUGIN_HELLO)는 명령도 모른다. npm 갈래(플러그인
 * npm 배포 D3)를 아는 새 플러그인이라 Gateway 상세가 「플러그인 0.0.0-fake · 최신 0.1.0」과 「업데이트」를 보인다
 */
export const DEV_FAKE_PLUGIN_HELLO: BridgeHello = BridgeHello.parse({
  ...FAKE_PLUGIN_HELLO,
  capabilities: [
    ...new Set([...FAKE_PLUGIN_HELLO.capabilities, "commands", "remoteUpdate", "npmUpdate", "control"]),
  ],
  protocol: BRIDGE_PROTOCOL,
  remoteUpdate: true,
});
/** 집 Gateway 의 플러그인 hello — 그 Gateway 에서 원격 업데이트를 끈 흉내(channels.dodok.remoteUpdate: false) */
export const DEV_FAKE_HOME_PLUGIN_HELLO: BridgeHello = BridgeHello.parse({
  ...DEV_FAKE_PLUGIN_HELLO,
  remoteUpdate: false,
});
/** dev:fake 가 알리는 npm @dodok/runner latest — 훅 remote-update 의 latest 로 바꾼다(null 이면 「최신을 알 수 없음」) */
export const DEV_FAKE_RUNNER_LATEST = "0.9.0";
/** 플러그인 npm 판 흉내(플러그인 npm 배포 D6) — 이 서버와 프로토콜이 맞는 판. 무결성은 흉내 값(설치 스크립트가 실제로 받지 않는다) */
export const DEV_FAKE_PLUGIN_RELEASE: PluginNpmRelease = {
  version: "0.1.0",
  integrity: `sha512-${"A".repeat(86)}==`,
  tarball: "https://registry.npmjs.org/@dodok/openclaw-plugin/-/openclaw-plugin-0.1.0.tgz",
  minHostVersion: "2026.9.4",
  pluginApi: ">=2026.9.4",
};
/** 가짜 러너·플러그인이 업데이트를 받아들인 뒤 다시 붙기까지 */
const DEV_FAKE_UPDATE_RESTART_MS = 1_500;
const DEV_FAKE_BODY_MAX = 16 * 1024;
/** 새 접속이 hello 까지 됐으면 ok, 핸드셰이크·hello 가 거절되면 그 사유(`UNAUTHORIZED` 등) */
export type PluginTokenResult = { ok: true } | { ok: false; reason: string };
/** 끊김 훅 뒤 곧바로 붙게 줄인 재접속 백오프 — 운영 기본(상한 30초)이면 오래 끊긴 뒤 connected 가 30초까지 늦는다 */
export const DEV_FAKE_GATEWAY_BACKOFF = { initialMs: 250, maxMs: 1_000 };
/** 400 응답 문구에 싣는 고를 수 있는 gatewayId */
const GATEWAY_IDS_USAGE = DEV_FAKE_GATEWAYS.map((g) => `"${g.id}"`).join(" | ");
/** 시작 때 고정 짝이 붙기를 기다리는 상한 */
const FAKE_PAIRS_TIMEOUT_MS = 5_000;
/** gateway 훅이 어댑터 status 가 바뀌기를 기다리는 상한 */
const GATEWAY_HOOK_TIMEOUT_MS = 10_000;
/** 종료 표지 자리 — 같은 data/ 를 쓰는 운영 서버(`pnpm -F @dodok/server dev`)의 run-state.json 과 섞이지 않게 따로 둔다 */
const RUN_STATE_DIR = "dev-fake-run";

export type DevFakeOptions = {
  /** 기본 3000. 0 이면 빈 포트 */
  port?: number;
  /** 기본 cwd 의 `data` */
  dataDir?: string;
  /** 스키마까지 올린 DB 의 주소. 없으면 시험용 PostgreSQL 에 `dodok_dev_fake` 를 만든다 */
  databaseUrl?: string;
  /** true 면 그 DB 를 지우지 않는다 */
  keep?: boolean;
  logLevel?: DevFakeLogLevel;
  /** 웹 오리진(wire 핸드셰이크 Origin 검사). 기본 http://localhost:5173 */
  appOrigin?: string;
  /** 리슨 주소. 기본 127.0.0.1 — 컨테이너 안에서 띄워 바깥에서 닿게 하려면 0.0.0.0 */
  host?: string;
  /** 웹 푸시 발송기. 기본은 실제 web-push(dev:fake 로 브라우저 푸시를 본다) — 테스트는 가짜를 줘 밖으로 보내지 않는다 */
  pushSend?: AppDeps["pushSend"];
  /** 끊김 사건 임계(기본 운영과 같은 DISCONNECT_EVENT_MS) — 브라우저 검증이 60초를 기다리지 않게 줄인다 */
  disconnectEventMs?: number;
  /**
   * 첨부 저장소 설정(STORAGE_DRIVER·S3_* — 운영 이름 그대로 loadConfig 에 넘긴다). 없으면 기본 local(data/attachments).
   * 임시 S3 호환 저장소로 S3 모드를 손으로 볼 때 쓴다
   */
  attachmentsEnv?: Record<string, string>;
  /** 요청 한도 — 화면을 한꺼번에 찍는 스크립트가 올린다. 기본은 운영과 같다 */
  limits?: AppDeps["limits"];
};

/** 셸 env 에서 dev:fake 가 운영 설정으로 넘기는 첨부 저장소 이름들 — 나머지 운영 env 는 읽지 않는다(머리 주석) */
const DEV_FAKE_ATTACHMENT_ENV =
  /^(STORAGE_DRIVER|S3_(ENDPOINT|REGION|BUCKET|PREFIX|ACCESS_KEY_ID|SECRET_ACCESS_KEY|FORCE_PATH_STYLE))$/;

const DEV_FAKE_LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace"] as const;
type DevFakeLogLevel = (typeof DEV_FAKE_LOG_LEVELS)[number];

/** LOG_LEVEL — 없거나 비었으면 info, 모르는 이름이면 시작하지 않는다(운영 설정 config.ts 와 같은 이름들) */
function logLevelFromEnv(raw: string | undefined): DevFakeLogLevel {
  if (!raw) return "info";
  const level = DEV_FAKE_LOG_LEVELS.find((l) => l === raw);
  if (level === undefined)
    throw new Error(`LOG_LEVEL must be one of ${DEV_FAKE_LOG_LEVELS.join("|")}: ${raw}`);
  return level;
}

/** DODOK_DEVFAKE_DISCONNECT_MS — 없거나 비었으면 운영 기본, 양의 정수가 아니면 시작하지 않는다 */
function disconnectMsFromEnv(raw: string | undefined): number {
  if (!raw) return DISCONNECT_EVENT_MS;
  if (!/^[1-9]\d*$/.test(raw))
    throw new Error(`DODOK_DEVFAKE_DISCONNECT_MS must be a positive integer (ms): ${raw}`);
  return Number(raw);
}

/**
 * 진입점이 startDevFake 에 넘길 옵션 — 포트는 PORT(기본 3000), 웹 오리진은 PUBLIC_URL(없거나 비었으면 http://localhost:5173),
 * 리슨 주소는 DEV_FAKE_HOST(없거나 비었으면 127.0.0.1), 데이터는 저장소 루트 data/, `--keep` 이면 DB 유지,
 * 끊김 사건 임계는 DODOK_DEVFAKE_DISCONNECT_MS(없으면 60초), 로그 레벨은 LOG_LEVEL(없거나 비었으면 info — debug 로 푸시 건너뜀 줄을 본다).
 * 리슨 주소가 HOST 가 아닌 까닭: HOST 는 운영 서버 설정 이름이라, 셸에 남은 값이 개발 서버를 모든 주소에 여는 일이 없게 따로 둔다
 */
export function devFakeCliOptions(
  env: Record<string, string | undefined>,
  argv: readonly string[],
): DevFakeOptions & { appOrigin: string } {
  return {
    port: Number(env.PORT || 3000),
    host: env.DEV_FAKE_HOST || "127.0.0.1",
    appOrigin: env.PUBLIC_URL || DEFAULT_APP_ORIGIN,
    dataDir: resolve(import.meta.dirname, "../../../data"),
    keep: argv.includes("--keep"),
    disconnectEventMs: disconnectMsFromEnv(env.DODOK_DEVFAKE_DISCONNECT_MS),
    logLevel: logLevelFromEnv(env.LOG_LEVEL),
    attachmentsEnv: Object.fromEntries(
      Object.entries(env).filter(
        (e): e is [string, string] =>
          DEV_FAKE_ATTACHMENT_ENV.test(e[0]) && typeof e[1] === "string" && e[1] !== "",
      ),
    ),
  };
}
export type DevFake = {
  app: App;
  url: string;
  /** DB 에 넣지 않은 셋째 가짜 Gateway — 연결 페이지 「Gateway 추가」에 넣을 주소·공유 토큰 */
  spareGateway: { url: string; token: string };
  close(): Promise<void>;
};

/** 코드 포인트 단위로 대략 같은 길이 parts 개로 나눈다(서로게이트 쌍을 가르지 않는다) */
function splitDeltas(text: string, parts: number): string[] {
  const chars = [...text];
  const size = Math.max(1, Math.ceil(chars.length / parts));
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(""));
  return out;
}

/** dev:fake 승인 카드 하나 — 실물 claude-cli 승인과 같은 제목·툴 모양 */
function devApproval(
  toolName: string,
  ttlMs: number,
  allowedDecisions: ApprovalDecision[] = ["allow-once", "deny"],
): ScenarioApproval {
  return { title: `claude-cli native tool: ${toolName}`, toolName, allowedDecisions, ttlMs };
}

/**
 * 「승인」 계열 키워드 → 승인 대본. 결정 뒤 이어갈 모양은 결정에 맡긴다 —
 * 허용이면 툴이 성공하고, 거절·만료면 툴 오류 뒤에도 답이 이어진다(승인 스파이크 4.2·4.3).
 */
function approvalScript(text: string): ScenarioApproval | ScenarioApproval[] {
  // 「승인 둘」 — 만료 시각이 다른 승인 둘이 한 런에 겹친다(앞엣것만 먼저 만료된다)
  if (text.includes("승인 둘")) {
    return [devApproval("Write", APPROVAL_TTL_MS), devApproval("Read", 3 * APPROVAL_TTL_MS)];
  }
  // 「승인 항상」 — 버튼 셋(이번만 허용·항상 허용·거절)
  if (text.includes("승인 항상")) {
    return devApproval("Write", APPROVAL_TTL_MS, ["allow-once", "allow-always", "deny"]);
  }
  return devApproval("Write", APPROVAL_TTL_MS);
}

type FakeComponents = NonNullable<ScenarioScript["components"]>;

/** 「폼」 — 모달 필드 5개(text·textarea·number·date·select). 모달 필드는 5개까지라 나머지 둘은 「폼 둘」이 낸다 */
const FORM_CARD: FakeComponents = {
  blocks: [{ type: "section", text: "**회의 잡기** — 아래 버튼으로 양식을 열어 주세요." }],
  modal: {
    id: "meeting",
    title: "회의 잡기",
    triggerLabel: "양식 열기",
    fields: [
      {
        type: "text",
        id: "topic",
        label: "주제",
        required: true,
        placeholder: "무엇을 이야기하나요",
        minLength: 2,
        maxLength: 40,
      },
      { type: "textarea", id: "agenda", label: "안건", placeholder: "한 줄에 하나씩", maxLength: 500 },
      {
        type: "number",
        id: "minutes",
        label: "길이(분)",
        required: true,
        min: 15,
        max: 120,
        step: 15,
        default: 30,
      },
      { type: "date", id: "day", label: "날짜", default: "2026-10-01" },
      {
        type: "select",
        id: "rooms",
        label: "회의실",
        multi: true,
        options: [
          { value: "a", label: "A실", description: "6인" },
          { value: "b", label: "B실", description: "10인" },
          { value: "online", label: "온라인" },
        ],
        default: ["online"],
      },
    ],
  },
};

/** 「폼 둘」 — 「폼」에 없는 checkbox·radio + 필수 text */
const FORM_TWO_CARD: FakeComponents = {
  blocks: [{ type: "section", text: "**만족도 설문** — 아래 버튼으로 답해 주세요." }],
  modal: {
    id: "survey",
    title: "만족도 설문",
    triggerLabel: "설문 열기",
    fields: [
      { type: "text", id: "name", label: "이름", required: true },
      { type: "checkbox", id: "share", label: "결과 공유에 동의", default: true },
      {
        type: "radio",
        id: "score",
        label: "만족도",
        required: true,
        options: [
          { value: "good", label: "좋음" },
          { value: "ok", label: "보통" },
          { value: "bad", label: "아쉬움" },
        ],
        default: "ok",
      },
    ],
  },
};

/**
 * 「고르기」 — 셀렉트 단일 1개 + 다중 1개. 액션 로우 하나에 셀렉트는 하나뿐이라 로우가 둘이다.
 * 다중은 옵션이 12개다 — 6개를 넘으면 스크롤 상자(`OptionList`, 최대 224px)가 되는데, 한 줄이 25px 꼴(브라우저 검증 c2-t9
 * 실측: 8개 = 200px)이라 12개면 약 300px 로 상자를 실제로 넘친다. 8개로는 상자만 생기고 스크롤은 안 생겼다
 */
const PICK_CARD: FakeComponents = {
  blocks: [
    {
      type: "actions",
      items: [
        {
          type: "select",
          id: "lunch",
          placeholder: "점심 메뉴",
          options: [
            { value: "kimchi", label: "김치찌개", emoji: "🍲" },
            { value: "ramen", label: "라멘", description: "돈코츠" },
            { value: "salad", label: "샐러드" },
          ],
        },
      ],
    },
    {
      type: "actions",
      items: [
        {
          type: "select",
          id: "team",
          placeholder: "함께 갈 사람(2~3명)",
          multi: true,
          minValues: 2,
          maxValues: 3,
          options: [
            { value: "mina", label: "미나" },
            { value: "jun", label: "준" },
            { value: "sora", label: "소라" },
            { value: "hoon", label: "훈" },
            { value: "yuna", label: "유나" },
            { value: "jiho", label: "지호" },
            { value: "seoyeon", label: "서연" },
            { value: "doyun", label: "도윤" },
            { value: "haeun", label: "하은" },
            { value: "minjae", label: "민재" },
            { value: "yerin", label: "예린" },
            { value: "taeo", label: "태오" },
          ],
        },
      ],
    },
  ],
};

/**
 * 「카드」 — 블록 5종이 다 든 카드. media·file 은 https 하나 + artifact 하나(artifact 는 Phase 2 ③ 까지 자리표시).
 * 링크 버튼도 artifact 하나를 둔다 — `artifact://` 가 링크 버튼·media·file **셋에서 같은 문구**인지 한 카드에서 본다
 */
const BLOCKS_CARD: FakeComponents = {
  blocks: [
    { type: "section", text: "**배포 요약** — `v1.2.0` 을 올렸어요.\n\n- 새 기능 셋\n- 고친 것 둘" },
    { type: "separator" },
    {
      type: "actions",
      id: "review",
      items: [
        { type: "button", id: "like", label: "좋아요", style: "primary", emoji: "👍" },
        { type: "button", id: "later", label: "나중에" },
        { type: "button", id: "rollback", label: "되돌리기", style: "danger" },
        { type: "button", id: "open_screen", label: "스크린숏 열기", url: "artifact://dev-fake/screen.png" },
      ],
    },
    {
      type: "media",
      items: [
        { url: `${LOCAL_HTTPS}/error-rate.png`, alt: "배포 뒤 오류율 그래프" },
        { url: "artifact://dev-fake/screen.png", alt: "새 화면 스크린숏" },
      ],
    },
    { type: "file", url: `${LOCAL_HTTPS}/release-notes.pdf`, name: "release-notes.pdf", size: 48_213 },
    { type: "file", url: "artifact://dev-fake/build.log", name: "build.log" },
  ],
};

/**
 * 「재사용」 — 몇 번이든 누를 수 있는 버튼 + 모달 카드(결과 줄이 누를 때마다 는다).
 * 모달이 함께 있어야 결과 줄 상한(「최근 20건」)과 모달 제출 뒤 초점(결과 줄로)을 한 카드에서 본다
 */
const REUSABLE_CARD: FakeComponents = {
  reusable: true,
  blocks: [
    { type: "section", text: "몇 번이든 누를 수 있어요." },
    {
      type: "actions",
      items: [
        { type: "button", id: "plus_one", label: "+1", style: "success" },
        { type: "button", id: "ping", label: "다시 알려 주세요" },
      ],
    },
  ],
  modal: {
    id: "note",
    title: "한마디 남기기",
    triggerLabel: "한마디 쓰기",
    fields: [{ type: "text", id: "note_text", label: "한마디", required: true, maxLength: 100 }],
  },
};

/** 「짧게」 — 버튼·셀렉트·모달이 한 카드에 있어, 만료되면 셋이 함께 잠기는 것을 본다 */
const SHORT_CARD: FakeComponents = {
  blocks: [
    { type: "section", text: "20초 뒤에 만료돼요." },
    {
      type: "actions",
      items: [
        { type: "button", id: "ok", label: "확인", style: "primary" },
        { type: "button", id: "skip", label: "건너뛰기" },
      ],
    },
    {
      type: "actions",
      items: [
        {
          type: "select",
          id: "when",
          placeholder: "언제 할까요",
          options: [
            { value: "now", label: "지금" },
            { value: "tomorrow", label: "내일" },
          ],
        },
      ],
    },
  ],
  modal: {
    id: "memo",
    title: "메모 남기기",
    triggerLabel: "메모 쓰기",
    fields: [{ type: "textarea", id: "memo_text", label: "메모" }],
  },
};

/**
 * 「카드에 이미지」 — 같은 메시지 첨부를 `artifact://<파일 이름>` 으로 가리키는 카드(첨부 스펙 6.3).
 * media 는 찾는 이름 하나 + 없는 이름 하나(「첨부를 찾을 수 없습니다」), file·링크 버튼은 공백·한국어 이름.
 * 공백은 SafeUrl(`\S+`)을 못 지나 `%20` 으로 적는다 — 웹이 디코드한 이름으로도 찾는다
 */
const ARTIFACT_CARD: FakeComponents = {
  blocks: [
    { type: "section", text: "**월간 추이** — 그래프와 원본 파일이에요." },
    {
      type: "media",
      items: [
        { url: "artifact://chart.png", alt: "월간 추이 그래프" },
        { url: "artifact://없음.png", alt: "빠진 그림" },
      ],
    },
    { type: "file", url: "artifact://월간%20보고서.pdf", name: "월간 보고서" },
    {
      type: "actions",
      items: [{ type: "button", id: "open_pdf", label: "원본 열기", url: "artifact://월간%20보고서.pdf" }],
    },
  ],
};

/**
 * components 키워드 → 카드, 앞에 있을수록 먼저 고른다(「폼 둘」이 「폼」보다, 「카드에 이미지」가 「카드」보다 앞). 라벨·옵션·제목에는 키워드를 쓰지 않는다 —
 * 누른 상호작용 글이 다음 런의 받은 글이 되므로, 거기에 키워드가 있으면 카드가 또 나온다.
 */
const COMPONENT_CARDS: ReadonlyArray<readonly [keyword: string, card: FakeComponents]> = [
  ["폼 둘", FORM_TWO_CARD],
  ["폼", FORM_CARD],
  ["고르기", PICK_CARD],
  ["카드에 이미지", ARTIFACT_CARD],
  ["카드", BLOCKS_CARD],
  ["재사용", REUSABLE_CARD],
  ["짧게", SHORT_CARD],
];

/** 받은 글의 components 키워드 → 카드. 「짧게」가 다른 키워드와 함께 오면 그 카드의 TTL 만 줄인다 */
function componentsScript(text: string): FakeComponents | undefined {
  const card = COMPONENT_CARDS.find(([keyword]) => text.includes(keyword))?.[1];
  if (card === undefined) return undefined;
  return text.includes("짧게") ? { ...card, ttlMs: SHORT_COMPONENTS_TTL_MS } : card;
}

/** 대본 「진행률」 — A2UI 카드(`show_ui`)를 보내고 같은 자리에서 고친다. 뒤에 붙는 말이 갈래다 */
const LIVE_CARD = "진행률";
const LIVE_STEPS = [
  "빌드",
  "시험",
  "이미지 만들기",
  "올리기",
  "마이그레이션",
  "서버 바꾸기",
  "헬스 체크",
  "알리기",
];
const liveSteps = (done: number) =>
  `$/steps = [${LIVE_STEPS.map((label, i) => `{label: "${label}", state: "${i < done ? "done" : i === done ? "running" : "pending"}"}`).join(", ")}]`;
const liveUpdate = (done: number) => `$/done = ${done}\n${liveSteps(done)}`;
const LIVE_CARD_UI = `$/version = "1.4.2"
${liveUpdate(3)}
root = Column([info, bar, steps, actions])
info = KeyValue([{label: "버전", value: $/version}, {label: "서버", value: "dodok-1"}])
bar = Progress(label="배포", value=$/done, max=${LIVE_STEPS.length})
steps = Checklist($/steps)
actions = Row([stop, log])
stop = Button(Text("중지"), variant="danger", action=Event("stop_deploy", {version: $/version}, userMessage="배포 중지"))
log = Button(Text("기록 열기"), action=openUrl("https://dodok.chat"))`;
/** 값을 `context` 에 넣지 않은 결제 카드 — 보는 사이 금액이 바뀌면 누를 수 없어야 한다 */
const PAY_CARD_UI = `$/pay = "3만 원 결제"
root = Column([Text("서버 비용을 결제할까요?"), pay])
pay = Button(Text($/pay), variant="primary", action=Event("pay"))`;

/** 대본 「폼」 — 입력 칸 넷 종류가 모두 든 예약 폼 */
const BOOKING = "예약 폼";
const FORM_ROOMS =
  '[{label: "A룸 (4명)", value: "a"}, {label: "B룸 (8명)", value: "b"}, {label: "C룸 (12명)", value: "c"}]';
const FORM_INPUTS = `title = TextField("제목", $/f/title, checks=[?required(), ?length(_, 50)])
when = DateTimeInput("시작", $/f/when, enableDate=true, enableTime=true, checks=[?required()])
room = ChoicePicker("회의실", ${FORM_ROOMS}, $/f/room, checks=[?required()])
gear = ChoicePicker("장비", ["빔 프로젝터", "마이크", "화이트보드"], $/f/gear, variant="multipleSelection")
branch = ChoicePicker("지점", ["강남", "광화문", "분당", "성수", "여의도", "용산", "잠실"], $/f/branch)
people = TextField("인원", $/f/people, variant="number", checks=[?required(), ?numeric(1, 12)])
memo = TextField("메모", $/f/memo, variant="longText")
remind = CheckBox("10분 전에 알림", $/f/remind)`;
const FORM_IDS = "title, when, room, gear, branch, people, memo, remind";
const BOOKING_UI = `$/f = {title: "", when: "", room: [], gear: [], branch: [], people: "", memo: "", remind: true}
root = Column([${FORM_IDS}, buttons])
${FORM_INPUTS}
buttons = Row([send, cancel])
send = Button(Text("예약"), variant="primary", action=Event("book_room", {form: $/f}))
cancel = Button(Text("취소"), action=Event("cancel"))`;
const SECRET_CARD_UI = `root = Column([host, token, go])
host = TextField("서버 주소", $/host)
token = TextField("배포 토큰", $/token)
go = Button(Text("배포"), variant="primary", action=Event("deploy", {host: $/host, token: $/token}))`;

/** 「예약 폼」 의 갈래: 바뀜(5초 뒤 B룸이 없어지고 인원의 처음 값이 바뀐다)·값(8초 뒤 제목·시작·인원에 값을 넣는다)·다시(20초 뒤 새 버튼으로 다시 묻는다)·잠깐(20초 뒤 만료)·없앰(15초 뒤 카드를 없앤다)·토큰(비밀을 묻는 칸) */
function formCard(text: string): NonNullable<ScenarioScript["card"]> {
  const card = { text: "회의실을 예약하겠습니다. 아래 내용을 채워 주세요.", ui: BOOKING_UI };
  if (text.includes(`${BOOKING} 바뀜`))
    return {
      ...card,
      updates: [
        {
          afterMs: 5_000,
          ui: `room = ChoicePicker("회의실", [{label: "A룸 (4명)", value: "a"}, {label: "C룸 (12명)", value: "c"}], $/f/room, checks=[?required()])\n$/f/people = "4"`,
        },
      ],
    };
  if (text.includes(`${BOOKING} 값`))
    return {
      ...card,
      updates: [
        {
          afterMs: 8_000,
          ui: '$/f/title = "1월 기획 회의"\n$/f/when = "2027-01-04T10:00"\n$/f/people = "6"',
        },
      ],
    };
  if (text.includes(`${BOOKING} 다시`))
    return {
      ...card,
      updates: [
        {
          afterMs: 20_000,
          ui: (id) => `surface("${id}", update=true)
root = Column([why, ${FORM_IDS}, again])
why = Text("B룸은 그 시각에 이미 예약되어 있습니다.")
again = Button(Text("다시 예약"), variant="primary", action=Event("book_room", {form: $/f}))`,
        },
      ],
    };
  if (text.includes(`${BOOKING} 잠깐`)) return { ...card, ttlMs: 20_000 };
  if (text.includes(`${BOOKING} 없앰`))
    return { ...card, updates: [{ afterMs: 15_000, ui: (id) => `deleteSurface("${id}")` }] };
  if (text.includes(`${BOOKING} 토큰`))
    return { text: "배포하려면 아래 정보가 필요합니다.", ui: SECRET_CARD_UI };
  return card;
}

/** 「진행률」 의 갈래: 그대로(고치지 않는다)·잠깐(10초 뒤 만료)·여러 번(다시 누를 수 있다)·없앰(3초 뒤 카드를 없앤다)·금액(10초 뒤 금액이 바뀐다) */
function liveCard(text: string): NonNullable<ScenarioScript["card"]> {
  const sent = "배포를 시작했습니다.";
  if (text.includes(`${LIVE_CARD} 금액`))
    return {
      text: "결제를 기다립니다.",
      ui: PAY_CARD_UI,
      updates: [{ afterMs: 10_000, ui: '$/pay = "5만 원 결제"' }],
    };
  if (text.includes(`${LIVE_CARD} 없앰`))
    return {
      text: sent,
      ui: LIVE_CARD_UI,
      updates: [{ afterMs: 3_000, ui: (id) => `deleteSurface("${id}")` }],
    };
  if (text.includes(`${LIVE_CARD} 잠깐`)) return { text: sent, ui: LIVE_CARD_UI, ttlMs: 10_000 };
  if (text.includes(`${LIVE_CARD} 여러 번`)) return { text: sent, ui: LIVE_CARD_UI, reusable: true };
  if (text.includes(`${LIVE_CARD} 그대로`)) return { text: sent, ui: LIVE_CARD_UI };
  return {
    text: sent,
    ui: LIVE_CARD_UI,
    updates: [4, 5, 6, 7, 8].map((done) => ({ afterMs: 1_200, ui: liveUpdate(done) })),
  };
}

type FakeFile = NonNullable<ScenarioScript["attachments"]>[number];

/** 대본 그림 — 480×320, 파랑 바탕에 밝은 대각선 줄무늬(단색이면 브라우저 검증에서 그려졌는지 가리기 어렵다) */
const CHART_PNG: FakeFile = {
  name: "chart.png",
  mime: "image/png",
  bytes: makePng(480, 320, [30, 120, 200], { rgb: [240, 200, 60], every: 24 }),
};
const pdfFile = (name: string): FakeFile => ({ name, mime: "application/pdf", bytes: PDF_BYTES });
/** 문서로 만들 본보기 — 꾸미지 않고 문서의 기본 스타일에만 기댄다 */
const documentFile = (file: string, name: string, mime: string): FakeFile => ({
  name,
  mime,
  bytes: readFileSync(new URL(`./dev-fake-documents/${file}`, import.meta.url)),
});

/** 대본 「비용 정리」 — 표, 이미지, 파일이 든 카드. 뒤에 붙는 말이 갈래다 */
const REPORT_CARD = "비용 정리";
const USAGE_UI = (() => {
  const agents = ["맥북매니저", "배포봇", "리뷰어", "고객 문의를 요약해 매일 아침 알려 주는 봇"];
  const rows = Array.from({ length: 100 }, (_, i) => {
    const runs = 3 + ((i * 7) % 58);
    const input = runs * 9_137;
    const cost = Math.round((input * 0.9 + runs * 6_000) / 10_000) / 100;
    return [
      `12월 ${31 - Math.floor(i / 4)}일`,
      agents[i % 4],
      i % 3 ? "claude-sonnet-5-6" : "claude-opus-5-6",
      runs,
      input,
      runs * 612,
      60 + ((i * 13) % 35) / 2,
      cost,
    ];
  });
  return `$/rows = ${JSON.stringify(rows)}
root = Table("12월 에이전트 사용량", ["날짜", "에이전트", "모델", "실행", "입력 토큰", "출력 토큰", "캐시(%)", "비용($)"], $/rows, total=["합계", "", "", {sum: true}, {sum: true}, {sum: true}, "", {sum: true}])`;
})();
const HOSTS = [
  "서울 1",
  "서울 2",
  "도쿄 1",
  "도쿄 2",
  "싱가포르",
  "시드니",
  "뭄바이",
  "런던",
  "파리",
  "버지니아",
  "오리건",
  "상파울루",
];
const hostRow = (name: string, i: number, state: string) =>
  JSON.stringify([
    name,
    { state, ...(state === "failed" ? { text: "시간 초과" } : {}) },
    state === "done" ? 38.5 + i : "",
    { text: `#${812 + i}`, url: `https://ci.example.com/runs/${812 + i}` },
  ]);
const HOSTS_UI = `$/rows = []
root = Column([hosts, stop])
hosts = Table("배포 결과", ["서버", "상태", "시간(초)", "기록"], $/rows, total=["합계", "", {sum: true}, ""])
stop = Button(Text("중지"), variant="danger", action=Event("stop_deploy"))`;

const day = (i: number) => new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10);
/** 차트의 세 종류와 눕힌 막대, 음수, 빈 값 */
const CHARTS_UI = (() => {
  const wave = (i: number, k: number) => 1 + ((i * (k + 3)) % 7) / 5;
  const daily = Array.from({ length: 31 }, (_, i) =>
    [4, 2.2, 1.1, 0.5].map((base, k) => Math.round(base * wave(i, k) * (i > 21 ? 2 : 1) * 100) / 100),
  ).map((values, i) => [day(i), ...values]);
  const deploys = [0, 1, 4, 5, 7, 11, 12, 14, 18, 19, 21, 25, 29].map((d) => [
    day(d),
    38 + ((d * 3) % 9),
    d === 14 ? "" : (d > 10 ? 88 : 46) + ((d * 5) % 13),
  ]);
  return `$/daily = ${JSON.stringify(daily)}
$/deploys = ${JSON.stringify(deploys)}
root = Column([cost, deploy, tokens, diff, disk])
cost = Chart("날짜별 비용($)", "bar", ["날짜", "맥북매니저", "배포봇", "리뷰어", "문서봇"], $/daily, target={label: "하루 예산", value: 15})
deploy = Chart("배포 시간(초)", "line", ["날짜", "서울", "도쿄"], $/deploys)
tokens = Chart("에이전트별 토큰", "bar", ["에이전트", "입력", "출력"], [["맥북매니저", 31204412, 2210331], ["배포봇", 12830112, 804120], ["고객 문의를 요약해 매일 아침 알려 주는 봇", 2204120, 120331], ["문서봇", 41200, 3100]])
diff = Chart("지난달과의 차이($)", "bar", ["에이전트", "차이"], [["맥북매니저", 42.5], ["배포봇", -18.2], ["문서봇", 0]])
disk = Chart("저장 공간(GB)", "share", ["종류", "크기"], [["첨부 파일", 21.4], ["데이터베이스", 9.8], ["백업", 5.2], ["로그", 1.9], ["검색 색인", 0.7], ["임시 파일", 0.3]])`;
})();

/** 「비용 정리」 의 갈래: 표(100행 8열)·배포(1.2초마다 한 줄씩 늘어 12행이 된다)·차트(다섯 개)·부하(점이 하나씩 느는 선)·바깥(다른 사이트의 이미지). 없으면 이미지와 파일 */
function reportCard(text: string): NonNullable<ScenarioScript["card"]> {
  if (text.includes(`${REPORT_CARD} 표`))
    return { text: "맥북매니저가 가장 많이 썼습니다. 날짜별 내역은 표에 있습니다.", ui: USAGE_UI };
  if (text.includes(`${REPORT_CARD} 배포`))
    return {
      text: "서버 열두 대에 배포하고 있습니다.",
      ui: HOSTS_UI,
      updates: HOSTS.map((name, i) => ({
        afterMs: 1_200,
        ui: [
          ...(i > 0
            ? [`$/rows/${i - 1} = ${hostRow(HOSTS[i - 1]!, i - 1, i === 3 ? "failed" : "done")}`]
            : []),
          `$/rows/${i} = ${hostRow(name, i, "running")}`,
        ].join("\n"),
      })),
    };
  if (text.includes(`${REPORT_CARD} 차트`)) return { text: "12월 비용과 배포 시간입니다.", ui: CHARTS_UI };
  if (text.includes(`${REPORT_CARD} 부하`))
    return {
      text: "부하 시험을 시작했습니다. 결과가 나오는 대로 차트에 더합니다.",
      ui: `$/rows = []\nroot = Chart("초당 처리 수", "line", ["시각", "처리"], $/rows)`,
      updates: Array.from({ length: 14 }, (_, i) => ({
        afterMs: 1_100,
        ui: `$/rows/${i} = ["10:${String(i).padStart(2, "0")}", ${800 + i * 140 - (i % 4) * 90}]`,
      })),
    };
  if (text.includes(`${REPORT_CARD} 바깥`))
    return {
      text: "가격 화면입니다.",
      ui: `root = Image("${LOCAL_HTTPS}/pricing.png", "가격 화면")`,
    };
  return {
    text: "12월 비용을 정리했습니다. 23일부터 늘었습니다.",
    ui: `root = Column([chart, report, raw, send])
chart = Image("artifact://비용 그래프.png", "날짜별 비용. 23일부터 늘었습니다")
report = File("artifact://12월 비용 보고서.pdf")
raw = File("artifact://실행 기록.csv")
send = Button(Text("팀에 보내기"), variant="primary", action=Event("send_report"))`,
    files: [
      { ...CHART_PNG, name: "비용 그래프.png" },
      pdfFile("12월 비용 보고서.pdf"),
      {
        name: "실행 기록.csv",
        mime: "text/csv",
        bytes: new TextEncoder().encode("날짜,비용\n12월 31일,6.21\n"),
      },
    ],
  };
}

/**
 * 첨부 키워드 → 정본 글·첨부(첨부 스펙 8.4). 앞에 있을수록 먼저 고른다. 대본 글은 받은 글을 되받지 않는 고정 문구다 —
 * 어떤 키워드(`DEV_FAKE_KEYWORDS`)도 담지 않아, 채널의 다른 에이전트가 받아도 대본이 또 나오지 않는다.
 * 「카드에 이미지」의 카드는 `COMPONENT_CARDS` 가 고른다(「카드」보다 앞).
 */
const ATTACHMENT_REPLIES: ReadonlyArray<readonly [keyword: string, reply: string, files: FakeFile[]]> = [
  [
    "문서 보고서",
    "배송이 늦어진 이유를 정리했습니다.",
    [documentFile("report.md", "배송-지연-조사.md", "text/markdown")],
  ],
  [
    "문서 현황",
    "12월 판매를 분야별로 정리했습니다.",
    [documentFile("numbers.html", "12월-판매.html", "text/html")],
  ],
  [
    "문서 시안",
    "선물하기 화면을 네 개로 그렸습니다.",
    [documentFile("mockup.html", "선물하기-화면.html", "text/html")],
  ],
  ["카드에 이미지", "첨부를 가리킨 안내입니다", [CHART_PNG, pdfFile("월간 보고서.pdf")]],
  ["이미지 보여줘", "그래프입니다", [CHART_PNG]],
  ["보고서 줘", "보고서입니다", [pdfFile("report.pdf")]],
  ["미디어만", "", [CHART_PNG]],
];

/**
 * 「도표」의 고정 답 본문 — Mermaid·언어 없는 코드·가로로 긴 코드 줄·넓은 표가 화면에서 어떻게 보이는지 확인한다.
 * 첨부 대본처럼 받은 글을 되받지 않고 키워드를 담지 않는다
 */
const DIAGRAM_REPLY = `로그인 흐름을 정리했어요.

\`\`\`mermaid
flowchart TD
  A[로그인 요청] --> B{세션이 있나}
  B -->|있음| C[세션 갱신]
  B -->|없음| D[비밀번호 확인]
  D -->|맞음| E[세션 만들기]
  D -->|틀림| F[401 응답]
  C --> G[채널 열기]
  E --> G
\`\`\`

\`\`\`
POST /api/v1/auth/login
200 OK
\`\`\`

\`\`\`ts
export const isSessionUsable = (session: Session, now: number) => session.revokedAt === null && session.expiresAt > now && session.userId !== "";
\`\`\`

| 단계 | 요청 | 성공 | 거절 | 기한 | 기록 |
| --- | --- | --- | --- | --- | --- |
| 로그인 | POST /auth/login | 200 | 401 | 10초 | 남김 |
| 세션 갱신 | POST /auth/refresh | 200 | 401 | 5초 | 안 남김 |
| 로그아웃 | POST /auth/logout | 204 | 401 | 5초 | 남김 |`;

/**
 * 「나 불러」 — 부른 사람을 평문 `@핸들` 로 부르는 고정 답(인용·릴레이 꼬리 없음). 서버가 채널 참여자로 토큰화해
 * `mentions.users` 에 넣으므로 푸시 「멘션」 트리거가 선다. 에이전트가 보냈으면 채널의 첫 사람을 부른다
 */
const CALL_ME = "나 불러";

function callMeReply(d: InboundDeliver): string {
  const { author } = d.message;
  const human =
    author.type === "user" ? author.handle : d.context.participants.find((p) => p.type === "user")?.handle;
  return `@${human ?? "owner"} 확인해 주세요`;
}

/**
 * 「위임」 — 사람이 부르면 답 끝에서 세션의 다른 에이전트를 전부 불러 위임을 연다(위임 모아 받기 스펙). 서버가 결과를 모아 위임 결과
 * (작성자 system)로 다시 깨우면 꼬리 없이 정리 한 줄만 낸다 — 구성원이 되부른 것은 서버가 막으니 화면에서 그 억제를 본다
 */
const DELEGATE = "위임";

/**
 * 「위임」으로 연 위임의 결과인가 — 결과 첫 줄(`[위임 결과] 맡긴 글: …`)의 맡긴 글에 키워드가 있다. 다른 위임(`@dev @fin` 처럼 서로 부르는
 * 릴레이)의 깨우기는 기본 대본대로 결과 줄의 구성원을 되불러 릴레이 한도까지 간다
 */
function isDelegateResult(text: string): boolean {
  return (text.split("\n")[0] ?? "").replace("[위임 결과]", "").includes(DELEGATE);
}

/**
 * 「서브세션」 — 사람이 부르면 세션의 다른 에이전트마다 `open_subsessions` 로 서브세션을 연다(서브세션 스펙). 위임자의 브리프를 받은
 * 맡은 에이전트는 OpenClaw 가짜 에이전트면 곧바로 `close_subsession` 으로 결과를 보고하고(닫기는 런이 끝난 뒤라 답도 남는다), 가짜 러너면
 * 닫지 않고 위임자를 불러 물은 채 런을 끝낸다 — 그 서브세션은 「확인 필요」로 남는다. 브리프·결과·질문에는 키워드를 담지 않는다
 */
const SUBSESSION = "서브세션";
export const DEV_FAKE_SUBSESSION_BRIEF = "맡은 몫을 살펴보고 결과를 알려 주세요.";
export const DEV_FAKE_SUBSESSION_RESULT = "맡은 몫을 살펴봤고 막힌 것은 없습니다.";
/** 가짜 러너가 브리프에 되묻는 글 — 앞에 위임자 멘션을 붙인다 */
export const DEV_FAKE_SUBSESSION_QUESTION = "확인할 것이 있어요 — 어느 쪽으로 진행할까요?";

/**
 * 위임자가 쓴 dev:fake 브리프인가 — 에이전트가 연 서브세션(헤더의 맡긴 에이전트가 자기 아님)에서 그 위임자가 쓴 글이고 고정 브리프를 담는다.
 * 위임자 자신의 런(맡은 에이전트의 질문으로 깨어남)·사람이 연 서브세션의 글은 아니다
 */
function isSubsessionBrief(self: string, d: InboundDeliver): boolean {
  const delegator = d.subsession?.delegatorHandle;
  const { author, text } = d.message;
  return (
    delegator !== undefined &&
    delegator !== self &&
    author.type === "agent" &&
    author.handle === delegator &&
    text.includes(DEV_FAKE_SUBSESSION_BRIEF)
  );
}

/** 사람이 부른 「서브세션」 — 세션의 다른 에이전트마다 고정 브리프로 연다. 답은 아무도 부르지 않는다(멘션 위임이 겹치지 않게) */
function openSubsessionsScript(self: string, d: InboundDeliver): ScenarioScript {
  const targets = d.context.participants
    .filter((p) => p.type === "agent" && !p.isSelf)
    .slice(0, SUBSESSION_TARGETS_MAX)
    .map((p) => ({ handle: p.handle, brief: DEV_FAKE_SUBSESSION_BRIEF }));
  const reply =
    targets.length > 0 ? `**${self}**: 맡길 일을 나눠 보냈어요.` : `**${self}**: 맡길 에이전트가 없어요.`;
  return {
    reply,
    deltas: splitDeltas(reply, DELTA_PARTS),
    deltaDelayMs: 150,
    ...(targets.length > 0 ? { control: [{ tool: "open_subsessions", args: { targets } }] } : {}),
  };
}

/** 브리프를 받은 OpenClaw 가짜 에이전트 — 결과를 보고하고 닫는다 */
function closeSubsessionScript(self: string): ScenarioScript {
  const reply = `**${self}**: 맡은 몫을 마치고 결과를 남겼어요.`;
  return {
    reply,
    deltas: splitDeltas(reply, DELTA_PARTS),
    deltaDelayMs: 150,
    control: [{ tool: "close_subsession", args: { result: DEV_FAKE_SUBSESSION_RESULT } }],
  };
}

/**
 * 현황판에서 맡긴 글(shared boardBrief) — 곧바로 결과를 남기고 닫아 항목이 「결과 확인」이 된다. 글에 「질문」이 있으면 질문 묶음을 올리고,
 * 「되묻기」면 도구 없이 글로만 묻고 닫지 않는다. 답을 받으면 결과를 남기고 닫는다. 오래·실패·승인·느리게는 보통 대본을 따른다 — 「진행 중」·「멈춤」·「승인 대기」를 본다
 */
const BOARD_BRIEF = /\(현황판 (\d+)번\)/;
export const DEV_FAKE_BOARD_RESULT =
  "맡은 일을 마쳤습니다.\n\n- 완료 조건을 하나씩 확인했습니다.\n- 남은 일은 없습니다.";
export const DEV_FAKE_BOARD_QUESTION = "두 가지 방법이 있습니다. 어느 쪽으로 할까요?";
export const DEV_FAKE_BOARD_ASK = {
  intro: "진행하기 전에 두 가지를 정해야 합니다. 지금은 상품마다 따로 적혀 있습니다.",
  questions: [
    {
      prompt: "포장비를 어떻게 받을까요?",
      options: [
        { label: "주문마다 2,000원", detail: "여러 권을 사도 한 번만 받습니다.", recommended: true },
        { label: "책마다 1,000원", detail: "지금 상품에 적힌 방식입니다." },
        { label: "무료" },
      ],
    },
    {
      prompt: "메시지 카드도 넣을까요?",
      options: [{ label: "넣기", detail: "화면 하나가 늘어납니다.", recommended: true }, { label: "포장만" }],
    },
  ],
};
type FakeItem = { id: string; number: number | null; version: number };
const isBoardAnswer = (d: InboundDeliver) =>
  d.message.author.type === "user" && d.message.text.includes("의 질문에 답했습니다.");
/** 사람 없이 깨어난 담당 봇(board/prompts.ts wakeText) — 확인했다는 댓글만 남긴다. 기다리던 것에 「질문」이 있으면 묻는다 */
const WAKE_ITEM = /^itemId: (\S+)$/m;
function wakeScript(self: string, itemId: string, asks: boolean): ScenarioScript {
  const reply = `**${self}**: ${asks ? "정할 것이 있어 물었습니다." : "확인한 것을 댓글로 남겼습니다."}`;
  return {
    reply,
    deltas: splitDeltas(reply, DELTA_PARTS),
    deltaDelayMs: 150,
    control: asks
      ? [
          { tool: "get_board_item", args: { itemId } },
          {
            tool: "ask_board_questions",
            args: (last) => ({ itemId, version: (last as FakeItem).version, ...DEV_FAKE_BOARD_ASK }),
          },
        ]
      : [
          {
            tool: "update_board_item",
            args: { itemId, action: "comment", text: "완료 조건과 비교했습니다. 빠진 것은 없습니다." },
          },
        ],
  };
}
/** 요청하지 않은 일을 스스로 올린다 — 서버가 그래도 된다고 알린 채널에서만(InboundContext.boardSelfAdd) */
const LEFTOVER = "남은 일";
/** 요청받은 것을 현황에 추가한다 — 현황판이 없는 채널이면 확인 카드가 뜬다 */
const LIST_UP = "현황에 정리";
const DEV_FAKE_LEFTOVERS = [
  {
    title: "검색 결과가 비면 비슷한 책 보이기",
    description:
      "‘해리 포터’처럼 띄어 쓴 검색은 고쳤지만, 결과가 하나도 없을 때의 화면은 이번 일에 없어 그대로 두었습니다.",
    doneMeans: "결과가 없을 때 비슷한 책을 다섯 권까지 보인다",
  },
  {
    title: "검색 기록을 며칠 보관할지 정하기",
    description: "지금은 기한 없이 쌓입니다. 개인정보 안내 문구와 함께 정해야 합니다.",
  },
];
const DEV_FAKE_LIST = [
  "강연자에게 시간 확인받기",
  "행사 안내문 쓰기",
  "의자 30개 빌리기",
  "신청 양식 만들기",
];
/** 둘러보기로 깨어난 담당 봇(board/prompts.ts scanText) — 볼 것을 제안 둘로 올린다 */
const SCAN_WAKE = "둘러보다가";
const DEV_FAKE_SCAN_FOUND = [
  {
    title: "실패한 검사 고치기",
    description:
      "PR 31 ‘선물 포장 옵션’의 검사가 실패했습니다.\n\n둘러보기에서 찾았습니다. https://github.com/acme/bookshop/pull/31",
    doneMeans: "PR 31의 검사가 통과한다",
  },
  {
    title: "push하지 않은 커밋 2개 올리기",
    description: "gift-wrap 브랜치의 커밋 2개가 이틀 넘게 이 컴퓨터에만 있습니다.",
  },
];
function scanScript(): ScenarioScript {
  const reply = "볼 것 두 가지를 제안으로 올렸습니다.";
  return {
    reply,
    deltas: splitDeltas(reply, DELTA_PARTS),
    deltaDelayMs: 150,
    control: [
      { tool: "list_board_items", args: { limit: 50 } },
      { tool: "create_board_items", args: { items: DEV_FAKE_SCAN_FOUND } },
    ],
  };
}
/** 가짜 러너가 읽은 저장소 — 검사가 실패한 PR 과 이틀 넘게 push 하지 않은 커밋이 있어 둘러보기가 볼 것을 찾는다. `website` 는 볼 것이 없다 */
export function devFakeProjectStatus(req: RunnerProjectStatusRead): RunnerProjectStatusResult {
  const ago = (hours: number) => new Date(Date.now() - hours * 60 * 60_000).toISOString();
  if (req.relPath === "notes") return { ok: false, reason: "not_git" };
  const quiet = req.relPath !== "dodok";
  const pr = (number: number, title: string, checks: ProjectPr["checks"]): ProjectPr => ({
    number,
    title,
    url: `https://github.com/acme/bookshop/pull/${number}`,
    state: "open",
    draft: false,
    checks,
    updatedAt: ago(20),
  });
  return {
    ok: true,
    status: {
      branch: quiet ? "main" : "gift-wrap",
      changed: quiet ? 0 : 5,
      unpushed: quiet
        ? { count: 0, commits: [] }
        : {
            count: 2,
            commits: [
              { title: "포장비 계산", at: ago(50) },
              { title: "포장 문구 칸 추가", at: ago(52) },
            ],
          },
      fetchedAt: ago(27),
    },
    ...(req.prs
      ? {
          prs: {
            ok: true as const,
            items: quiet ? [] : [pr(31, "선물 포장 옵션", "fail"), pr(28, "검색에서 띄어쓰기 무시", "pass")],
          },
        }
      : {}),
  };
}
function addScript(asked: boolean): ScenarioScript {
  const reply = asked
    ? "행사 준비를 넷으로 나눠 현황에 올렸습니다."
    : "고쳤습니다. 이제 ‘해리 포터’와 ‘해리포터’가 같은 결과를 냅니다. 시험 14개가 모두 통과합니다.\n\n이번 일에 넣지 않은 것이 둘 있습니다. 결과가 하나도 없을 때의 화면은 그대로이고, 검색 기록은 기한 없이 쌓입니다.";
  return {
    reply,
    deltas: splitDeltas(reply, DELTA_PARTS),
    deltaDelayMs: 150,
    control: [
      {
        tool: "create_board_items",
        args: asked
          ? { items: DEV_FAKE_LIST.map((title) => ({ title })) }
          : { onOwnInitiative: true, items: DEV_FAKE_LEFTOVERS },
      },
    ],
  };
}
function boardScript(self: string, text: string): ScenarioScript {
  const number = Number(BOARD_BRIEF.exec(text)?.[1]);
  if (text.includes("질문")) {
    const reply = "정할 것이 있어 현황에 질문을 올렸습니다.";
    return {
      reply,
      deltas: splitDeltas(reply, DELTA_PARTS),
      deltaDelayMs: 150,
      control: [
        { tool: "list_board_items", args: { limit: 50 } },
        {
          tool: "ask_board_questions",
          args: (last) => {
            const item = (last as { data: FakeItem[] }).data.find((i) => i.number === number);
            return { itemId: item?.id, version: item?.version, ...DEV_FAKE_BOARD_ASK };
          },
        },
      ],
    };
  }
  const asks = text.includes("되묻기");
  const reply = asks ? DEV_FAKE_BOARD_QUESTION : `**${self}**: 맡은 일을 마치고 결과를 남겼어요.`;
  return {
    reply,
    deltas: splitDeltas(reply, DELTA_PARTS),
    deltaDelayMs: 150,
    ...(asks ? {} : { control: [{ tool: "close_subsession", args: { result: DEV_FAKE_BOARD_RESULT } }] }),
  };
}

/**
 * 대본이 정리 한 줄로 받는 위임 결과인가 — 「위임」·「서브세션」으로 연 위임의 결과(맡긴 글에 키워드 — 서브세션 위임의 맡긴 글은 서버가 쓴
 * 앵커 「서브세션 n개로 맡김」), 또는 서브세션 안의 위임 결과(맡은 에이전트가 위임자에게 물은 멘션 위임 — 되부르면 그 안에서 릴레이가 돈다)
 */
function isScriptedGather(d: InboundDeliver): boolean {
  const first = d.message.text.split("\n")[0] ?? "";
  const task = first.replace("[위임 결과]", "");
  return (
    isDelegateResult(d.message.text) ||
    task.includes(SUBSESSION) ||
    (d.subsession !== undefined && first.startsWith("[위임 결과]"))
  );
}

/** 위임 결과 본문에서 구성원 줄(`- @핸들 · 상태`) 수를 세어 정리 한 줄 — 키워드를 담지 않는다 */
function gatherScript(self: string, d: InboundDeliver): ScenarioScript {
  const n = d.message.text.split("\n").filter((line) => line.startsWith("- @")).length;
  const reply = `**${self}**: 결과 ${n}건을 정리했어요.`;
  return { reply, deltas: splitDeltas(reply, DELTA_PARTS), deltaDelayMs: 150 };
}

/** 러너 대본 「서브에이전트」 — 「서브에이전트 많이」·「서브에이전트 옛」은 갈래다 */
const SUBAGENT = "서브에이전트";

/** 대본을 바꾸는 키워드 전부 — 대본이 내는 글·라벨·파일 이름에는 이 중 무엇도 넣지 않는다(「승인 둘」·「승인 항상」은 「승인」이 덮는다) */
export const DEV_FAKE_KEYWORDS: readonly string[] = [
  "드롭",
  "실패",
  "느리게",
  "오래",
  "도구",
  "승인",
  "게시",
  "제어",
  "구독",
  "천장",
  "백그라운드",
  SUBAGENT,
  "고침",
  "도표",
  DELEGATE,
  SUBSESSION,
  CALL_ME,
  LIVE_CARD,
  BOOKING,
  REPORT_CARD,
  ...COMPONENT_CARDS.map(([keyword]) => keyword),
  ...ATTACHMENT_REPLIES.map(([keyword]) => keyword),
];

/** 사람이 첨부를 붙여 불렀으면 대본 앞에 붙이는 한 줄 — 받은 첨부 수와 첫 이미지 크기(인바운드 `message.attachments`) */
function receivedLine(d: InboundDeliver): string | undefined {
  const { attachments, author } = d.message;
  if (author.type !== "user" || attachments.length === 0) return undefined;
  const image = attachments.find((a) => a.kind === "image");
  const size = image ? `${image.width ?? "?"}×${image.height ?? "?"}` : "없음";
  return `받은 첨부 ${attachments.length}개, 첫 이미지 ${size}`;
}

/**
 * 받은 글로 대본을 고른다 — 키워드: 드롭·실패·느리게·오래·도구·승인(승인 둘·승인 항상)·위임·나 불러·도표·폼(폼 둘)·고르기·카드·재사용·짧게,
 * 첨부 키워드 이미지 보여줘·보고서 줘·카드에 이미지·미디어만. 사람 첨부가 있으면 답 앞에 받은 첨부 줄을 붙인다.
 * 받은 글을 `@` 없이 인용해(멘션을 새로 만들지 않는다) 되받고,
 * 글이 부른 채널의 다른 에이전트와 보낸 에이전트를 끝의 「@핸들 이어서 부탁해요」로만 불러 릴레이를 만든다.
 * 핸들은 채널 참여자(`context.participants`)에서 읽는다 — 등록한 핸들이 providerAgentId 와 달라도 된다.
 */
/**
 * 가짜 Gateway 의 명령(에이전트 명령 스펙 5.4) — `/help` 는 실물 Gateway 처럼 런 없이 처리(admission handled — 서버가 「`/help` 완료」로
 * 닫는다), 그 밖은 명령 이름을 담은 답 한 줄. 받은 글이 아니라 명령으로 고른다
 */
function fakeCommandScript(self: string, command: NonNullable<InboundDeliver["command"]>): ScenarioScript {
  if (command.name === "help") return { drop: "handled", reply: "" };
  const reply = `**${self}** 가 \`${formatCommandText(command)}\` 를 처리했습니다(가짜 Gateway).`;
  return { reply, deltas: [reply], deltaDelayMs: 50 };
}

/**
 * 대본 추론 조각 — OpenClaw 가짜 에이전트는 「도구」 키워드 런에서 도구 앞에, 가짜 러너는 런마다 Read 앞에 낸다(응답 안의 활동 화면 확인용).
 * 키워드를 담지 않는다
 */
export const FAKE_REASONING: readonly string[] = [
  "먼저 README 를 열어 ",
  "프로젝트 구성을 확인하고, ",
  "그 내용을 바탕으로 답을 정리하자.",
];

export function fakeAgentScript(self: string, d: InboundDeliver): ScenarioScript {
  if (d.command !== undefined) return fakeCommandScript(self, d.command);
  const { text, author } = d.message;
  if (author.type === "system" && isScriptedGather(d)) return gatherScript(self, d);
  if (isSubsessionBrief(self, d)) return closeSubsessionScript(self);
  if (text.includes("드롭")) return { drop: "bot-loop-protection", reply: "" };
  const woken =
    author.type === "system" && text.startsWith("[현황판]") ? WAKE_ITEM.exec(text)?.[1] : undefined;
  if (woken) return wakeScript(self, woken, /^> .*질문/m.test(text));
  if (author.type === "system" && text.startsWith("[현황판]") && text.includes(SCAN_WAKE))
    return scanScript();
  if (isBoardAnswer(d))
    return d.subsession === undefined
      ? { reply: `**${self}**: 답을 확인했습니다. 그대로 하겠습니다.` }
      : {
          ...closeSubsessionScript(self),
          control: [{ tool: "close_subsession", args: { result: DEV_FAKE_BOARD_RESULT } }],
        };
  const board = author.type === "user" && d.subsession !== undefined && BOARD_BRIEF.test(text);
  if (board && !["오래", "실패", "승인", "느리게"].some((k) => text.includes(k)))
    return boardScript(self, text);
  if (!board && author.type === "user" && text.includes(LIST_UP)) return addScript(true);
  if (!board && author.type === "user" && text.includes(LEFTOVER) && d.context.boardSelfAdd)
    return addScript(false);
  if (!board && author.type === "user" && text.includes(SUBSESSION)) return openSubsessionsScript(self, d);
  const others = new Set(
    d.context.participants.filter((p) => p.type === "agent" && !p.isSelf).map((p) => p.handle),
  );
  const calls = new Set(plainMentionHandles(text, (h) => others.has(h)).filter((h) => others.has(h)));
  if (author.type === "agent" && others.has(author.handle)) calls.add(author.handle);
  if (author.type === "user" && text.includes(DELEGATE)) for (const h of others) calls.add(h);
  const quote = [...text.replaceAll("@", "").replace(/\s+/g, " ").trim()].slice(0, QUOTE_MAX).join("");
  const tail = calls.size > 0 ? ` ${[...calls].map((h) => `@${h}`).join(" ")} 이어서 부탁해요.` : "";
  const media = ATTACHMENT_REPLIES.find(([keyword]) => text.includes(keyword));
  const body = media
    ? media[1]
    : text.includes(CALL_ME)
      ? callMeReply(d)
      : text.includes("도표")
        ? `**${self}**: ${DIAGRAM_REPLY}`
        : `**${self}**: 「${quote}」 잘 받았어요.${tail}`;
  const received = receivedLine(d);
  const reply = [received, body].filter(Boolean).join("\n\n");
  const components = componentsScript(text);
  const long = text.includes("오래");
  const deltas = splitDeltas(reply, long ? LONG_DELTA_PARTS : DELTA_PARTS);
  return {
    reply,
    deltas,
    deltaDelayMs: long
      ? Math.round(LONG_STREAM_MS / Math.max(1, deltas.length))
      : text.includes("느리게")
        ? 1_500
        : 150,
    ...(text.includes("실패") ? { fail: "fake failure" } : {}),
    ...(text.includes("도구")
      ? { thinking: [...FAKE_REASONING], tool: { name: "Read", args: { path: "README.md" }, result: "ok" } }
      : {}),
    ...(text.includes("승인") ? { approval: approvalScript(text) } : {}),
    ...(components ? { components } : {}),
    ...(author.type === "user" && text.includes(LIVE_CARD) ? { card: liveCard(text) } : {}),
    ...(author.type === "user" && text.includes(BOOKING) ? { card: formCard(text) } : {}),
    ...(author.type === "user" && text.includes(REPORT_CARD) ? { card: reportCard(text) } : {}),
    ...(media ? { attachments: media[2] } : {}),
  };
}

/** 러너 대본 「승인」의 요약 — 실제 러너처럼 작업 디렉터리 상대 경로만 싣고, 승인 카드가 코드 글꼴로 줄바꿈해 전부 보이는지 볼 만큼 길다 */
export const RUNNER_APPROVAL_COMMAND =
  "pnpm -F @dodok/server test -- --run test/integration/runner.scenarios.test.ts && git status --porcelain";
/** 러너 대본 「게시」 — `post` 로 올리는 글과 카드. 누른 상호작용 글이 coder 의 다음 런이 되므로 라벨에 키워드를 쓰지 않는다 */
export const RUNNER_POST_TEXT = "작업 요약을 채널에 올립니다.";
const RUNNER_POST_CARD: FakeComponents = {
  blocks: [
    { type: "section", text: "**작업 요약** — 테스트 12개 통과, 바뀐 파일 3개." },
    {
      type: "actions",
      items: [
        { type: "button", id: "looks_good", label: "좋아요", style: "primary" },
        { type: "button", id: "explain", label: "더 설명해 주세요" },
      ],
    },
  ],
};
/** 러너 대본 「고침」이 부르는 도구 — 네 줄 중 두 줄 수정, 같은 파일 모두 바꾸기, 열두 줄 새 파일. 실제 Claude Code 의 인자 칸 이름 그대로 */
const RUNNER_EDIT_FILE = `${DEV_FAKE_RUNNER_HOME}/src/dodok/auth/session.ts`;
const RUNNER_EDIT_TEST_FILE = `${DEV_FAKE_RUNNER_HOME}/src/dodok/auth/session.test.ts`;
const RUNNER_EDIT_CALLS: ReadonlyArray<readonly [name: string, args: unknown, result: string]> = [
  [
    "Edit",
    {
      file_path: RUNNER_EDIT_FILE,
      old_string: `export function isExpired(session: Session, now = Date.now()) {
  if (session.revokedAt) return true;
  return session.expiresAt < now;
}`,
      new_string: `export function isExpired(session: Session, now = Date.now()) {
  if (session.revokedAt !== null) return true;
  return session.expiresAt <= now;
}`,
    },
    `The file ${RUNNER_EDIT_FILE} has been updated successfully.`,
  ],
  [
    "Edit",
    { file_path: RUNNER_EDIT_FILE, old_string: "expiresAt", new_string: "expiresAtMs", replace_all: true },
    `The file ${RUNNER_EDIT_FILE} has been updated. All occurrences were successfully replaced.`,
  ],
  [
    "Write",
    {
      file_path: RUNNER_EDIT_TEST_FILE,
      content: `import { expect, it } from "vitest";
import { isExpired } from "./session";

const session = { id: "s1", revokedAt: null, expiresAtMs: 1_000 };

it("keeps a session before its deadline", () => {
  expect(isExpired(session, 999)).toBe(false);
});

it("expires a session at its deadline", () => {
  expect(isExpired(session, 1_000)).toBe(true);
});
`,
    },
    `File created successfully at: ${RUNNER_EDIT_TEST_FILE}`,
  ],
];
/** 러너 대본 「제어」가 바꾸는 채널 주제·「제어 프롬프트」가 넣는 채널 프롬프트 — 키워드를 담지 않는다(채널 설정에 남아 다음 런에 실린다) */
export const RUNNER_CONTROL_TOPIC = "dev:fake 에이전트가 바꾼 주제";
export const RUNNER_CONTROL_PROMPT = "dev:fake 에이전트가 넣은 채널 프롬프트";
/** 러너 대본의 사용량 — 운영 화면이 Claude 런의 토큰·비용을 더한다(「구독」이면 공시 단가 환산값) */
const RUNNER_USAGE = { inputTokens: 1_200, outputTokens: 80 };
/** 가짜 러너의 컨텍스트 창 — 상태 줄의 컨텍스트 % 를 화면에서 보려고(세션 설정 스펙 5.1) */
export const DEV_FAKE_CONTEXT_WINDOW = 200_000;
const contextRuns = new Map<string, number>();
/**
 * 가짜 컨텍스트 사용량 — 같은 러너 세션의 n 번째 런이면 6% + 6%·(n-1)(창 넘지 않게). 세션마다 따로 세서 스레드·다른 세션의 % 가
 * 갈리는 것을 화면에서 볼 수 있다
 */
export function fakeContextUsage(sessionKey: string): { contextTokens: number; contextWindow: number } {
  const n = (contextRuns.get(sessionKey) ?? 0) + 1;
  contextRuns.set(sessionKey, n);
  return {
    contextTokens: Math.min(DEV_FAKE_CONTEXT_WINDOW, 12_000 * n),
    contextWindow: DEV_FAKE_CONTEXT_WINDOW,
  };
}
/** 가짜 세부의 고정 줄 — 실제 응답처럼 창 밖(deferred) 줄도 하나 */
const FAKE_SYSTEM_PROMPT_TOKENS = 3_000;
const FAKE_SYSTEM_TOOLS_TOKENS = 7_000;
const FAKE_AUTOCOMPACT_TOKENS = 33_000;
const FAKE_DEFERRED_MCP_TOKENS = 21_900;

/**
 * 가짜 컨텍스트 세부(작성기 칩 스펙 C2) — 그 세션의 마지막 fakeContextUsage 와 같은 수(그 뒤에 부른다). 사용 = System prompt +
 * System tools + Messages = contextTokens, percentage 는 contextTokens/창 — 게이지 % 가 옛 계산과 같다. 여섯 줄
 */
export function fakeContextBreakdown(sessionKey: string): RunnerContextBreakdown {
  const n = Math.max(1, contextRuns.get(sessionKey) ?? 1);
  const used = Math.min(DEV_FAKE_CONTEXT_WINDOW, 12_000 * n);
  const messages = Math.max(0, used - FAKE_SYSTEM_PROMPT_TOKENS - FAKE_SYSTEM_TOOLS_TOKENS);
  const buffer = Math.min(FAKE_AUTOCOMPACT_TOKENS, DEV_FAKE_CONTEXT_WINDOW - used);
  return {
    model: "claude-opus-5-5",
    totalTokens: used,
    maxTokens: DEV_FAKE_CONTEXT_WINDOW,
    percentage: (used / DEV_FAKE_CONTEXT_WINDOW) * 100,
    categories: [
      { name: "Messages", tokens: messages, kind: "used" },
      { name: "System prompt", tokens: FAKE_SYSTEM_PROMPT_TOKENS, kind: "used" },
      { name: "System tools", tokens: FAKE_SYSTEM_TOOLS_TOKENS, kind: "used" },
      { name: "Free space", tokens: DEV_FAKE_CONTEXT_WINDOW - used - buffer, kind: "free" },
      { name: "Autocompact buffer", tokens: buffer, kind: "buffer" },
      { name: "MCP tools (deferred)", tokens: FAKE_DEFERRED_MCP_TOKENS, kind: "deferred" },
    ],
  };
}
const RUNNER_COST_USD = 0.02;

/** 대본 「백그라운드」가 띄우는 셸 둘 — 하나는 이 시간 뒤 끝나 추가 응답을 열고, 하나는 「종료」로만 끝난다 */
export const BACKGROUND_SHELL_MS = 5_000;
export const BACKGROUND_SHELL_TIMED_COMMAND = "sleep 5 && echo done";
export const BACKGROUND_SHELL_ENDLESS_COMMAND = "tail -f /dev/null";
const BACKGROUND_FOLLOWUP_TEXT = "띄워 둔 셸이 끝났습니다(exit 0).";

/**
 * 가짜 러너의 백그라운드 작업 — 실제 러너가 붙든 세션 프로세스를 흉내 낸다. 작업은 세션 키마다 쥐고(tasks.update 는 그 세션의 전체 값),
 * 끝나는 셸은 `run.followup` 으로 추가 응답 런을 청해 그 런으로 답한다. 끈 셸(task.stop)은 추가 응답을 열지 않는다.
 * 서버가 hello 결과 features 에 backgroundTasks 를 싣지 않았으면 실제 러너처럼 붙들지 않는다(셸이 첫 result 에 죽는다) — 작업을 내지 않는다
 */
export type FakeBackground = {
  /** 이 대본 런이 셸 둘을 띄운다. 붙들 수 없으면 false(아무것도 내지 않았다) */
  launch(run: FakeRunnerRun): boolean;
  /**
   * 대본 「서브에이전트」의 백그라운드 몫 — 서브에이전트 하나(도중에 중첩 하나를 띄우고 먼저 끝난다)와 셸 하나. `toolCallId` 는 띄운 도구
   * 호출. 붙들 수 없으면 false
   */
  launchSubagent(run: FakeRunnerRun, toolCallId: string): boolean;
  /** 대본 「서브에이전트 옛」 — 안의 활동을 모르는 러너의 백그라운드 서브에이전트. 목록에 subagentRunId 가 없고 끝 이벤트도 없다 */
  launchLegacySubagent(run: FakeRunnerRun): boolean;
  /** 서버의 task.stop — 그 작업을 쥐고 있으면 끄고 ok */
  stopTask(req: { sessionKey: string; taskId: string }): { ok: boolean };
};

/** 작업 목록을 묶는 시간 — 실제 러너의 TASKS_THROTTLE_MS */
const TASKS_THROTTLE_MS = 1_000;

export function createFakeBackground(
  runner: () => FakeRunnerHandle | undefined,
  opts: { shellMs?: number } = {},
): FakeBackground {
  const shellMs = opts.shellMs ?? BACKGROUND_SHELL_MS;
  const sessions = new Map<string, BackgroundTask[]>();
  /** 작업마다 — 타이머와, 「종료」로 껐을 때 할 일 */
  const running = new Map<string, { timer?: ReturnType<typeof setTimeout>; onStop?: () => void }>();
  const sends = new Map<string, { last: number; timer?: ReturnType<typeof setTimeout> }>();
  // 실제 러너처럼 세션마다 1초에 한 번 — 첫 것은 곧바로, 묶는 동안 바뀐 것은 마지막 값만
  const publish = (sessionKey: string) => {
    const st = sends.get(sessionKey) ?? { last: 0 };
    sends.set(sessionKey, st);
    if (st.timer) return;
    const send = () => {
      st.timer = undefined;
      st.last = Date.now();
      runner()?.tasks(sessionKey, sessions.get(sessionKey) ?? []);
    };
    const wait = st.last + TASKS_THROTTLE_MS - Date.now();
    if (wait <= 0) return send();
    st.timer = setTimeout(send, wait);
    st.timer.unref();
  };
  const drop = (sessionKey: string, taskId: string): boolean => {
    const list = sessions.get(sessionKey) ?? [];
    if (!list.some((t) => t.taskId === taskId)) return false;
    sessions.set(
      sessionKey,
      list.filter((t) => t.taskId !== taskId),
    );
    clearTimeout(running.get(taskId)?.timer);
    running.delete(taskId);
    publish(sessionKey);
    return true;
  };
  const add = (run: FakeRunnerRun, task: Pick<BackgroundTask, "kind" | "description">): BackgroundTask => {
    const { sessionKey } = run.start.deliver;
    const added: BackgroundTask = {
      taskId: `${task.kind === "shell" ? "bash" : "agent"}_${randomUUID().slice(0, 8)}`,
      startedAt: new Date().toISOString(),
      originRunId: run.runId,
      ...task,
    };
    sessions.set(sessionKey, [...(sessions.get(sessionKey) ?? []), added]);
    running.set(added.taskId, {});
    return added;
  };
  /** 목록의 그 작업을 고쳐 다시 알린다 */
  const patch = (sessionKey: string, taskId: string, over: Partial<BackgroundTask>) => {
    const list = sessions.get(sessionKey) ?? [];
    sessions.set(
      sessionKey,
      list.map((t) => (t.taskId === taskId ? { ...t, ...over } : t)),
    );
    publish(sessionKey);
  };
  /** 그 작업이 아직 살아 있으면 ms 뒤에 */
  const later = (taskId: string, ms: number, act: () => void) => {
    const entry = running.get(taskId);
    if (!entry) return;
    entry.timer = setTimeout(act, ms);
    entry.timer.unref();
  };
  /** 작업의 끝에 CLI 가 연 턴을 추가 응답 런으로 청한다(서버가 거절하면 그 턴은 없다) */
  const followup = (run: FakeRunnerRun, taskId: string, text: string) => {
    void runner()
      ?.followup(
        { sessionKey: run.start.deliver.sessionKey, originRunId: run.runId, taskIds: [taskId] },
        (next) => {
          next.text(text);
          next.final(text);
        },
      )
      .catch(() => {});
  };
  const shell = (run: FakeRunnerRun, command: string, ms?: number) => {
    const { taskId } = add(run, { kind: "shell", description: command });
    if (ms === undefined) return;
    later(taskId, ms, () => {
      if (drop(run.start.deliver.sessionKey, taskId)) followup(run, taskId, BACKGROUND_FOLLOWUP_TEXT);
    });
  };
  // 실제 러너의 규칙 — 자기 능력이 있고(hello) 서버가 이번 연결에서 지원을 알렸을 때(hello 결과 features)만
  const supports = (feature: "backgroundTasks" | "subagentEvents"): boolean => {
    const handle = runner();
    return (
      handle?.hello.capabilities.includes(feature) === true &&
      handle.helloResult?.ok === true &&
      handle.helloResult.features?.includes(feature) === true
    );
  };

  /**
   * 백그라운드 서브에이전트 하나를 작업 목록과 함께 돌린다. 순서는 실제 러너와 같다 — 목록이 시작 이벤트보다 먼저 와서 처음에는 id 도
   * 종류도 없고, 끝날 때는 목록에서 먼저 빠지고 끝 이벤트는 묶여 1초 뒤에 온다
   */
  const subagent = (
    run: FakeRunnerRun,
    of: Omit<SubagentStart, "background">,
    steps: readonly SubagentStep[],
    done?: (taskId: string) => void,
  ) => {
    const { sessionKey } = run.start.deliver;
    const { taskId } = add(run, { kind: "subagent", description: of.description });
    publish(sessionKey);
    const agent = fakeSubagent(run, { ...of, background: true });
    patch(sessionKey, taskId, {
      subagentType: of.name,
      subagentRunId: agent.subagentRunId,
      ...(of.parentSubagentRunId === undefined ? {} : { parentSubagentRunId: of.parentSubagentRunId }),
    });
    running.set(taskId, {
      onStop: () => {
        agent.error("stopped", "stopped");
        done?.(taskId);
      },
    });
    const play = (at: number) => {
      const step = steps[at];
      if (!step) {
        drop(sessionKey, taskId);
        agent.finish();
        done?.(taskId);
        return;
      }
      later(taskId, step.afterMs, () => {
        step.act(agent);
        if (step.toolName !== undefined) patch(sessionKey, taskId, { lastToolName: step.toolName });
        play(at + 1);
      });
    };
    play(0);
  };

  return {
    launch(run) {
      if (!supports("backgroundTasks")) return false;
      shell(run, BACKGROUND_SHELL_TIMED_COMMAND, shellMs);
      shell(run, BACKGROUND_SHELL_ENDLESS_COMMAND);
      publish(run.start.deliver.sessionKey);
      return true;
    },
    launchSubagent(run, toolCallId) {
      if (!supports("backgroundTasks") || !supports("subagentEvents")) return false;
      const nested = (parent: FakeSubagent, nestedCallId: string) =>
        subagent(
          run,
          { ...SUBAGENT_NESTED, parentToolCallId: nestedCallId, parentSubagentRunId: parent.subagentRunId },
          SUBAGENT_NESTED_STEPS,
        );
      subagent(
        run,
        { ...SUBAGENT_BACKGROUND, parentToolCallId: toolCallId },
        backgroundSteps(nested),
        (taskId) => followup(run, taskId, SUBAGENT_FOLLOWUP_TEXT),
      );
      shell(run, SUBAGENT_SHELL_COMMAND, SUBAGENT_SHELL_MS);
      publish(run.start.deliver.sessionKey);
      return true;
    },
    launchLegacySubagent(run) {
      if (!supports("backgroundTasks")) return false;
      const { sessionKey } = run.start.deliver;
      const { taskId } = add(run, { kind: "subagent", description: SUBAGENT_BACKGROUND.description });
      run.events([legacySubagentStarted(run.runId, randomUUID(), SUBAGENT_BACKGROUND.name)]);
      patch(sessionKey, taskId, {
        subagentType: SUBAGENT_BACKGROUND.name,
        summary: "문서 폴더를 훑는 중",
        lastToolName: "Read",
      });
      later(taskId, SUBAGENT_LEGACY_MS, () => {
        if (drop(sessionKey, taskId)) followup(run, taskId, SUBAGENT_FOLLOWUP_TEXT);
      });
      return true;
    },
    stopTask({ sessionKey, taskId }) {
      const onStop = running.get(taskId)?.onStop;
      const ok = drop(sessionKey, taskId);
      if (ok) onStop?.();
      return { ok };
    },
  };
}

type SubagentStart = {
  name: string;
  description: string;
  parentToolCallId: string;
  parentSubagentRunId?: string;
  background?: boolean;
};

/** 서브에이전트 하나 — 실제 러너(claude-runner `subagents.ts`)와 같은 이벤트 묶음을 낸다. 만들면 시작 이벤트가 나간다 */
export type FakeSubagent = {
  readonly subagentRunId: string;
  think(text: string): void;
  say(text: string): void;
  /** 도구를 부른다 — 결과는 돌려준 함수를 부를 때 */
  call(name: string, args: unknown): { toolCallId: string; result(content: string, ok?: boolean): void };
  truncated(): void;
  finish(): void;
  error(message: string, code: string): void;
};

function fakeSubagent(run: FakeRunnerRun, start: SubagentStart): FakeSubagent {
  const subagentRunId = randomUUID();
  const head = { runId: run.runId, subagentRunId };
  let blocks = 0;
  const block = () => ({ ...head, messageId: `${subagentRunId}:msg:${blocks++}` });
  run.events([{ type: "SUBAGENT_STARTED", ...head, ...start }]);
  return {
    subagentRunId,
    think(delta) {
      const id = block();
      run.events([
        { type: "REASONING_MESSAGE_START", ...id },
        { type: "REASONING_MESSAGE_CONTENT", ...id, delta },
        { type: "REASONING_MESSAGE_END", ...id },
      ]);
    },
    say(delta) {
      const id = block();
      run.events([
        { type: "TEXT_MESSAGE_START", ...id, role: "assistant" },
        { type: "TEXT_MESSAGE_CONTENT", ...id, delta },
        { type: "TEXT_MESSAGE_END", ...id },
      ]);
    },
    call: (name, args) => fakeToolCall(run, name, args, subagentRunId),
    truncated: () => run.events([{ type: "CUSTOM", ...head, name: SUBAGENT_TRUNCATED_EVENT }]),
    finish: () => run.events([{ type: "SUBAGENT_FINISHED", ...head }]),
    error: (message, code) => run.events([{ type: "SUBAGENT_ERROR", ...head, message, code }]),
  };
}

/** 결과를 나중에 주는 도구 호출 — `subagentRunId` 가 없으면 본 답의 것 */
function fakeToolCall(run: FakeRunnerRun, name: string, args: unknown, subagentRunId?: string) {
  const toolCallId = `toolu_${randomUUID()}`;
  const id = { runId: run.runId, toolCallId, ...(subagentRunId === undefined ? {} : { subagentRunId }) };
  const startedAt = Date.now();
  run.events([
    { type: "TOOL_CALL_START", ...id, toolCallName: name },
    { type: "TOOL_CALL_ARGS", ...id, delta: JSON.stringify(args) },
    { type: "TOOL_CALL_END", ...id },
  ]);
  return {
    toolCallId,
    result: (content: string, ok = true) =>
      run.events([
        { type: "TOOL_CALL_RESULT", ...id, content, ok, durationMs: Math.max(0, Date.now() - startedAt) },
      ]),
  };
}

/** 옛 러너의 시작 이벤트 — `name` 이 없고 `label` 만 있다. 서버가 name 으로 옮겨 읽는다 */
const legacySubagentStarted = (runId: string, subagentRunId: string, label: string): RunEventBody =>
  ({ type: "SUBAGENT_STARTED", runId, subagentRunId, label }) as unknown as RunEventBody;

type SubagentStep = { afterMs: number; toolName?: string; act: (agent: FakeSubagent) => void };

/** 도구 하나를 두 단계로 — 부르고, runMs 뒤에 결과 */
function toolSteps(
  afterMs: number,
  runMs: number,
  name: string,
  args: unknown,
  result: string,
): SubagentStep[] {
  let done: ((content: string) => void) | undefined;
  return [
    { afterMs, toolName: name, act: (a) => void (done = a.call(name, args).result) },
    { afterMs: runMs, act: () => done?.(result) },
  ];
}

// 대본 「서브에이전트」가 내는 것 — 글에 키워드를 담지 않는다
const SUBAGENT_FOREGROUND = { name: "Explore", description: "로그인 코드가 있는 자리 찾기" };
export const SUBAGENT_BACKGROUND = { name: "general-purpose", description: "문서와 코드가 어긋난 곳 조사" };
export const SUBAGENT_NESTED = { name: "code-reviewer", description: "찾은 자리를 하나씩 다시 보기" };
const SUBAGENT_FAILING = { name: "test-runner", description: "브라우저 시험 돌리기" };
const SUBAGENT_BUSY = { name: "bulk-reader", description: "모든 파일을 하나씩 읽기" };
const SUBAGENT_FAIL_MESSAGE = "시험 서버에 붙지 못했습니다(ECONNREFUSED 127.0.0.1:4173)";
export const SUBAGENT_SHELL_COMMAND = "pnpm test --watch=false";
const SUBAGENT_SHELL_MS = 18_000;
const SUBAGENT_LEGACY_MS = 10_000;
const SUBAGENT_FOLLOWUP_TEXT = "맡겨 둔 조사가 끝났습니다.";

const foregroundSteps = (): SubagentStep[] => [
  { afterMs: 400, act: (a) => a.think("로그인과 세션이 어디에 있는지부터 찾자.") },
  ...toolSteps(400, 700, "Grep", { pattern: "createSession", path: "src" }, "src/auth/session.ts:12"),
  ...toolSteps(300, 700, "Read", { file_path: "src/auth/session.ts" }, "export function createSession() {}"),
  ...toolSteps(300, 900, "Bash", { command: "git log --oneline -3 -- src/auth" }, "a1b2c3d 세션 만료 추가"),
  {
    afterMs: 400,
    act: (a) => a.say("세션은 src/auth/session.ts 한 곳에서 만듭니다.\n만료 판정도 그 안에 있습니다."),
  },
];

/** 띄운 실행이 끝난 뒤에도 10초쯤 이어진다. 도중에 중첩을 띄우고 그것보다 먼저 끝난다 */
const backgroundSteps = (nested: (parent: FakeSubagent, toolCallId: string) => void): SubagentStep[] => [
  { afterMs: 600, act: (a) => a.think("문서 목록을 먼저 만들고 하나씩 코드와 맞춰 본다.") },
  ...toolSteps(600, 1_000, "Glob", { pattern: "docs/**/*.md" }, "docs/a.md\ndocs/b.md"),
  ...toolSteps(800, 1_200, "Read", { file_path: "docs/a.md" }, "# A"),
  ...toolSteps(800, 1_200, "Read", { file_path: "docs/b.md" }, "# B"),
  { afterMs: 800, act: (a) => a.say("두 문서에서 어긋난 곳을 하나씩 찾았습니다. 다시 볼 사람을 붙입니다.") },
  {
    afterMs: 600,
    toolName: "Agent",
    act: (a) => {
      const call = a.call("Agent", {
        subagent_type: SUBAGENT_NESTED.name,
        prompt: SUBAGENT_NESTED.description,
      });
      nested(a, call.toolCallId);
      call.result("Async agent launched");
    },
  },
  ...toolSteps(1_000, 1_500, "Bash", { command: "git diff --stat" }, " 2 files changed"),
  { afterMs: 1_500, act: (a) => a.say("조사를 마쳤습니다. 고칠 자리는 둘입니다.") },
  { afterMs: 800, act: () => {} },
];

const SUBAGENT_NESTED_STEPS: readonly SubagentStep[] = [
  { afterMs: 1_000, act: (a) => a.think("받은 두 자리를 차례로 연다.") },
  { afterMs: 1_500, toolName: "Read", act: (a) => a.call("Read", { file_path: "docs/a.md" }).result("# A") },
  { afterMs: 3_000, toolName: "Read", act: (a) => a.call("Read", { file_path: "docs/b.md" }).result("# B") },
  { afterMs: 3_000, act: (a) => a.say("두 자리 모두 맞습니다.") },
  { afterMs: 1_500, act: () => {} },
];

/** 「서브에이전트 많이」가 한 번에 내는 도구 수와 사이 — 상한까지 10초쯤 걸린다 */
const SUBAGENT_BUSY_BATCH = 10;
const SUBAGENT_BUSY_GAP_MS = 200;

/** 전경 서브에이전트를 `Agent` 도구로 띄우고 끝날 때까지 기다린다. 중지되면 false(가짜 러너가 stopped 로 닫는다) */
async function runForeground(
  run: FakeRunnerRun,
  of: { name: string; description: string },
  play: (agent: FakeSubagent) => Promise<{ ok: boolean; content: string }>,
): Promise<boolean> {
  const call = fakeToolCall(run, "Agent", { subagent_type: of.name, prompt: of.description });
  const agent = fakeSubagent(run, { ...of, parentToolCallId: call.toolCallId });
  const { ok, content } = await play(agent);
  if (run.isAborted) return false;
  if (ok) agent.finish();
  else agent.error(content, "failed");
  call.result(content, ok);
  return true;
}

const playSteps =
  (run: FakeRunnerRun, steps: readonly SubagentStep[], end: { ok: boolean; content: string }) =>
  async (agent: FakeSubagent) => {
    for (const step of steps) {
      await pauseOrAbort(run, step.afterMs);
      if (run.isAborted) break;
      step.act(agent);
    }
    return end;
  };

/** 상한(SUBAGENT_EVENTS_MAX)까지 도구를 부르고, 표지를 낸 뒤 3초 더 돌다 끝난다 — 시작과 표지도 상한에 든다 */
const playBusy = (run: FakeRunnerRun) => async (agent: FakeSubagent) => {
  const end = { ok: true, content: "모두 읽었습니다." };
  const calls = Math.floor((SUBAGENT_EVENTS_MAX - 2) / 4);
  for (let n = 1; n <= calls; n++) {
    agent.call("Read", { file_path: `src/many/file-${n}.ts` }).result(`export const n = ${n};`);
    if (n % SUBAGENT_BUSY_BATCH > 0) continue;
    await pauseOrAbort(run, SUBAGENT_BUSY_GAP_MS);
    if (run.isAborted) return end;
  }
  agent.truncated();
  await pauseOrAbort(run, 3_000);
  return end;
};

/** 대본 「서브에이전트」와 두 갈래. 돌려주는 것은 답 앞에 붙일 줄, 중지됐으면 undefined */
async function subagentScript(
  run: FakeRunnerRun,
  text: string,
  background: FakeBackground | undefined,
  subagentEvents: boolean,
): Promise<string[] | undefined> {
  if (!subagentEvents || text.includes(`${SUBAGENT} 옛`)) {
    // 옛 러너 — 시작 줄과 끝뿐이다. 어느 도구가 띄웠는지도 모른다
    const subagentRunId = randomUUID();
    run.events([legacySubagentStarted(run.runId, subagentRunId, SUBAGENT_FOREGROUND.name)]);
    await pauseOrAbort(run, 3_000);
    if (run.isAborted) return undefined;
    run.events([{ type: "SUBAGENT_FINISHED", runId: run.runId, subagentRunId }]);
    background?.launchLegacySubagent(run);
    return ["옛 러너처럼 시작과 끝만 알렸습니다."];
  }
  if (text.includes(`${SUBAGENT} 많이`))
    return (await runForeground(run, SUBAGENT_BUSY, playBusy(run))) ? ["파일을 모두 읽었습니다."] : undefined;

  const found = await runForeground(
    run,
    SUBAGENT_FOREGROUND,
    playSteps(run, foregroundSteps(), { ok: true, content: "src/auth/session.ts" }),
  );
  if (!found) return undefined;
  const call = fakeToolCall(run, "Agent", {
    subagent_type: SUBAGENT_BACKGROUND.name,
    prompt: SUBAGENT_BACKGROUND.description,
    run_in_background: true,
  });
  const launched = background?.launchSubagent(run, call.toolCallId) ?? false;
  call.result(launched ? "Async agent launched" : "이 서버는 남겨 두지 않습니다.", launched);
  const failed = await runForeground(
    run,
    SUBAGENT_FAILING,
    playSteps(
      run,
      [
        { afterMs: 500, act: (a) => a.think("시험 서버부터 띄워 본다.") },
        ...toolSteps(500, 1_200, "Bash", { command: "pnpm e2e" }, "connect ECONNREFUSED"),
        { afterMs: 500, act: () => {} },
      ],
      { ok: false, content: SUBAGENT_FAIL_MESSAGE },
    ),
  );
  if (!failed) return undefined;
  return [
    launched
      ? "조사 하나와 셸 하나는 답이 끝난 뒤에도 이어집니다."
      : "이 서버는 일을 남겨 두지 않아 띄우지 않았습니다.",
  ];
}

/** ms 만큼 쉰다 — 런이 중지되면 곧바로 풀린다 */
const pauseOrAbort = (run: FakeRunnerRun, ms: number) =>
  Promise.race([new Promise<void>((resolve) => setTimeout(resolve, ms)), run.aborted]);

/**
 * 가짜 러너(에이전트 coder)의 대본. 답 글·델타·간격·릴레이 꼬리는 `fakeAgentScript` 와 같다(「오래」·「느리게」도 그대로) —
 * 늘 추론 한 덩이(FAKE_REASONING)와 도구 하나(Read)를 먼저 부르고, 러너 키워드: 천장(도구 없이 run.error RUNNER_CEILING permissionMode — 천장 카드)·
 * 고침(Edit 둘·Write 하나 — `RUNNER_EDIT_CALLS`)·승인(도구 승인 카드 — 허용이면 Bash 도구가 돈다)·게시(post 로 글 + 카드)·
 * 제어(제어 도구 update_channel 로 채널 주제를 바꾼다 — 시킨 사람에게 확인 카드, 「제어 프롬프트」면 admin 이상만 되는 set_channel_prompt)·
 * 구독(비용을 subscription_estimate 로)·백그라운드(셸 둘 — `FakeBackground`)·서브에이전트(`subagentScript`)·실패(run.error). 그 밖의 키워드(카드·첨부·드롭 등)는 OpenClaw 가짜 에이전트 몫이다.
 * 중지되면 더 보내지 않는다 — 가짜 러너가 `stopReason: "aborted"` 로 끝낸다. breakdown false 면 런 끝 세부를 싣지 않는다(옛 러너)
 */
export async function fakeRunnerScript(
  run: FakeRunnerRun,
  opts: { breakdown?: boolean; background?: FakeBackground; subagentEvents?: boolean } = {},
): Promise<void> {
  const d = run.start.deliver;
  const { text } = d.message;
  // 명령 런(에이전트 명령 스펙 5.3) — 실제 Claude Code 꼴: `/compact` 는 빈 result(서버가 「`/compact` 완료」로 닫는다), `/context` 는
  // 표 글, 그 밖(사용자 명령·스킬)은 모델 답 한 줄. 도구를 부르지 않는다
  if (d.command !== undefined) {
    const name = d.command.name;
    if (name === "compact") return void run.final("");
    const reply =
      name === "context"
        ? "## Context Usage\n\n**Tokens:** 2.9k / 1m (0%)\n\n| Category | Tokens |\n| --- | --- |\n| Messages | 1.2k |"
        : `\`${formatCommandText(d.command)}\` 를 실행했습니다(가짜 러너).`;
    run.text(reply);
    run.final(reply);
    return;
  }
  const self = DEV_FAKE_RUNNER_AGENT.handle;
  // 서브세션 브리프 — 닫지 않고 위임자를 불러 묻는다(OpenClaw 가짜 에이전트는 곧바로 닫는다). 닫지 않았으니 런이 끝나면 「확인 필요」
  const question = isSubsessionBrief(self, d)
    ? `@${d.subsession?.delegatorHandle ?? ""} ${DEV_FAKE_SUBSESSION_QUESTION}`
    : undefined;
  const script: ScenarioScript =
    question === undefined
      ? fakeAgentScript(self, d)
      : { reply: question, deltas: [question], deltaDelayMs: 150 };
  // 실제 러너는 천장에 걸리면 아무것도 돌리지 않고 항목 이름만 보낸다 — 도구보다 먼저
  if (text.includes("천장")) {
    run.error("RUNNER_CEILING", "permissionMode");
    return;
  }
  run.reasoning([...FAKE_REASONING]);
  run.tool("Read", { file_path: "README.md" }, "# dodok");
  if (text.includes("실패")) {
    run.error("INTERNAL", "fake runner failure");
    return;
  }
  const lines: string[] = [];
  if (text.includes("고침"))
    for (const [name, args, result] of RUNNER_EDIT_CALLS) run.tool(name, args, result);
  if (text.includes("승인")) {
    const resolved = await run.approval({ toolName: "Bash", summary: `Bash: ${RUNNER_APPROVAL_COMMAND}` });
    if (resolved === null) return;
    if (resolved.decision === "deny") {
      lines.push(
        resolved.reason === "expired" ? "기한이 지나 실행하지 않았습니다." : "거절받아 실행하지 않았습니다.",
      );
    } else {
      run.tool("Bash", { command: RUNNER_APPROVAL_COMMAND }, "exit 0");
      lines.push("허용받아 실행했습니다.");
    }
  }
  if (text.includes("백그라운드")) {
    lines.push(
      opts.background?.launch(run)
        ? `셸 둘을 띄웠습니다. 하나는 ${BACKGROUND_SHELL_MS / 1000}초 뒤 끝나고, 하나는 활동 탭의 「종료」로만 끝납니다.`
        : "이 서버는 셸을 남겨 두지 않아 띄우지 않았습니다.",
    );
  }
  if (text.includes(SUBAGENT)) {
    const told = await subagentScript(run, text, opts.background, opts.subagentEvents !== false);
    if (told === undefined) return;
    lines.push(...told);
  }
  if (text.includes("게시")) {
    const ack = await run.post({ text: RUNNER_POST_TEXT, components: RUNNER_POST_CARD });
    lines.push(ack.ok ? "요약을 채널에 올렸습니다." : `요약을 올리지 못했습니다(${ack.code}).`);
  }
  if (text.includes("제어")) {
    // 쓰기 도구 하나 — 서버가 시킨 사람에게 확인 카드를 띄우고 결정까지 ack 를 미룬다. 서버 문구는 키워드를 담을 수 있어 인용으로 싣는다
    const prompt = text.includes("프롬프트");
    const result = prompt
      ? await run.control("set_channel_prompt", { channelId: d.channelId, prompt: RUNNER_CONTROL_PROMPT })
      : await run.control("update_channel", { channelId: d.channelId, topic: RUNNER_CONTROL_TOPIC });
    if (run.isAborted) return;
    const what = prompt ? "채널 프롬프트" : "채널 주제";
    lines.push(
      result.ok
        ? `${what}를 바꿨습니다.`
        : `${what}를 바꾸지 못했습니다(${result.error.code}) — 「${result.error.message}」`,
    );
  }
  // 대본의 제어 도구(「서브세션」의 open_subsessions) — 거절이면 코드와 서버 문구를 답 앞에
  let last: unknown;
  for (const call of script.control ?? []) {
    const args = typeof call.args === "function" ? call.args(last) : call.args;
    const result = await run.control(call.tool, args);
    if (result.ok) last = result.data;
    if (run.isAborted) return;
    if (!result.ok)
      lines.push(`${call.tool} 호출이 거절됐습니다(${result.error.code}) — 「${result.error.message}」`);
  }
  const deltas = [...lines.map((line) => `${line}\n\n`), ...(script.deltas ?? [script.reply])];
  for (const delta of deltas) {
    if (run.isAborted) return;
    run.text(delta);
    await pauseOrAbort(run, script.deltaDelayMs ?? 150);
  }
  if (run.isAborted) return;
  run.final(deltas.join(""), {
    usage: {
      ...RUNNER_USAGE,
      ...fakeContextUsage(d.sessionKey),
      // 새 러너는 세부를 런 끝에 싣는다 — 옛 러너 흉내(제한 러너)는 싣지 않는다(작성기 칩 스펙 C4)
      ...(opts.breakdown === false ? {} : { contextBreakdown: fakeContextBreakdown(d.sessionKey) }),
    },
    costUsd: RUNNER_COST_USD,
    costKind: text.includes("구독") ? "subscription_estimate" : "api",
  });
}

/**
 * 가짜 Gateway·러너가 받은 인바운드의 반응을 한 줄로 — 「에이전트 답에 단 반응이 다음 런에 실리고 그다음 런에는 없다」를
 * 브라우저 검증이 이 줄로 본다. 반응이 없어도 찍는다(빈 배열이 「그다음 런에는 없음」의 증거다).
 * 보낸 사람(`sender` = 플러그인의 senderId 꼴 `<type>:<handle>`)도 싣는다 — 자동화 글이 `system:automation` 으로 가는지 본다
 */
function logInboundReactions(app: App, connection: string, d: InboundDeliver): void {
  const place = d.dm ? "dm" : d.groupDm ? "groupDm" : "channel";
  app.logger.info(
    {
      connection,
      agentId: d.agentId,
      runId: d.runId,
      threadId: d.threadId,
      sender: `${d.message.author.type}:${d.message.author.handle}`,
      senderName: d.message.author.displayName,
      reactions: (d.context.reactions ?? []).map((r) => `@${r.by} ${r.emoji} ${r.messageId} "${r.excerpt}"`),
      reactionsOmitted: d.context.reactionsOmitted,
      // 스레드 소식(대화 세션 런만) — 실린 스레드 수. 0 이 「그다음 런에는 없음」의 증거다. 스레드마다 `<루트 id> +<새 답글 수>`
      threadUpdates: (d.context.threadUpdates ?? []).length,
      threadUpdateRoots: (d.context.threadUpdates ?? []).map((u) => `${u.rootId} +${u.newReplies}`),
      threadUpdatesOmitted: d.context.threadUpdatesOmitted,
      // 고쳐지거나 지워진 글(메시지 수정·삭제 스펙 5.4) — 실린 수. 0 이 「그다음 런에는 없음」의 증거다. 하나마다 `<kind> @<작성자> <글 id>`
      messageChanges: (d.context.messageChanges ?? []).length,
      messageChangeItems: (d.context.messageChanges ?? []).map(
        (c) => `${c.kind} @${c.author.handle} ${c.messageId}`,
      ),
      messageChangesOmitted: d.context.messageChangesOmitted,
      // 헤더에 실릴 줄 — 가짜 플러그인·러너는 헤더를 만들지 않으므로 같은 shared 함수로 그 줄을 찍는다(DM 런만 dm, 그룹 DM 런만 groupDm)
      ...(d.dm ? { dm: formatDmLine(d.dm.ownerHandle, d.context.participants) } : {}),
      ...(d.groupDm ? { groupDm: formatGroupDmLine() } : {}),
      // Gateway 주인의 1:1 DM 만 — 실제 플러그인은 이 런을 OpenClaw 에 `direct` 로 넘긴다(그 밖은 channel)
      ...(d.dm?.direct ? { chatType: "direct" } : {}),
      session: formatSessionLine(d.conversationTitle),
      // 서브세션 런만 — 헤더 `서브세션:` 줄
      ...(d.subsession ? { subsession: formatSubsessionLine(d.subsession) } : {}),
      participants: d.context.participants.map((p) => p.handle),
      // 그 세션에만 초대한 에이전트(세션 에이전트 초대 스펙 5.2) — 초대한 세션의 런에만 있다. 받는 쪽이 초대받았으면 세션 초대 줄도
      ...(d.context.participants.some((p) => p.invited)
        ? { invited: d.context.participants.filter((p) => p.invited).map((p) => p.handle) }
        : {}),
      ...(formatSessionInviteLine(d.context.participants, place) === null
        ? {}
        : { sessionInvite: formatSessionInviteLine(d.context.participants, place) }),
    },
    "dev:fake inbound reactions",
  );
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= DEV_FAKE_BODY_MAX) chunks.push(chunk);
    });
    req.on("end", () =>
      resolve(size <= DEV_FAKE_BODY_MAX ? Buffer.concat(chunks).toString("utf8") : undefined),
    );
    req.on("error", reject);
  });
}

/** 본문이 JSON 이 아니거나 모양이 틀렸다 — 400 */
const invalid = Symbol("invalid");
/** 모양은 맞지만 받을 수 없는 값 — 400 과 그 까닭 */
class Rejected {
  constructor(readonly message: string) {}
}

/** 훅 하나 — 본문을 input 으로 파싱해 run 에 넘기고, 돌려준 값을 200 JSON 으로 낸다. usage 는 400 응답 문구 */
type DevFakeRoute = { usage: string; handle(body: unknown): Promise<unknown> };

function route<T>(input: z.ZodType<T>, usage: string, run: (value: T) => Promise<unknown>): DevFakeRoute {
  return {
    usage,
    async handle(body) {
      const parsed = input.safeParse(body);
      return parsed.success ? run(parsed.data) : invalid;
    },
  };
}

const GatewayIdInput = z.string().min(1);
const PluginTokenInput = z.object({ gatewayId: GatewayIdInput, token: z.string().min(1) });
const PluginCapabilitiesInput = z.strictObject({ gatewayId: GatewayIdInput, threads: z.boolean() });
/** key·detail 모양은 shared OpsEvent 그대로(key 는 비지 않게) — record 가 거절할 것을 여기서 400 으로 먼저 돌려준다 */
const OpsEventInput = z.strictObject({
  kind: OpsEventKind,
  key: OpsEvent.shape.key.min(1),
  severity: OpsSeverity,
  detail: OpsEvent.shape.detail.optional(),
});
const GatewayInput = z.strictObject({ gatewayId: GatewayIdInput, state: z.enum(["down", "connected"]) });
const RunnerInput = z.strictObject({
  connected: z.boolean(),
  token: z.string().min(1).optional(),
  runner: z.enum(["main", "limited"]).optional(),
  maxPermissionMode: RunnerPermissionMode.optional(),
  roots: z.array(RunnerRootId).optional(),
});
type RunnerInput = z.infer<typeof RunnerInput>;
const Bytes = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const UpdateMode = z.enum(["ok", "busy", "failed", "silent"]);
type UpdateMode = z.infer<typeof UpdateMode>;
const RemoteUpdateInput = z.strictObject({
  latest: z
    .string()
    .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/)
    .nullable()
    .optional(),
  runner: UpdateMode.optional(),
  plugin: UpdateMode.optional(),
});
const DiskInput = z.union([
  z.strictObject({ reset: z.literal(true) }),
  z
    .strictObject({ freeBytes: Bytes, totalBytes: Bytes.min(1) })
    .refine((d) => d.freeBytes <= d.totalBytes, "freeBytes must not exceed totalBytes"),
]);

/** content-type 의 미디어 타입(매개변수 앞)이 application/json 인가 — 아니면 415(앱 REST 와 같은 선: 단순 요청으로 못 부르게) */
function isJson(req: IncomingMessage): boolean {
  return req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/**
 * 훅 하나를 받는다. 세션은 앱의 `/api/v1/auth/me` 에 같은 헤더로 물어 판정한다 — 401 이면 그 응답을 그대로, owner 가 아니면
 * 앱의 requireOwner 와 같은 403 을 돌려준다(`/setup/status` 는 멤버 누구나 걸러 받게 되어 가드로 쓸 수 없다 — 연결 탭 통합 스펙
 * 5.3). 본문은 판정 뒤에 읽는다
 */
async function handleDevFakeRoute(
  app: App,
  req: IncomingMessage,
  res: ServerResponse,
  hook: DevFakeRoute,
): Promise<void> {
  const { cookie, authorization } = req.headers;
  const guard = await app.fastify.inject({
    method: "GET",
    url: "/api/v1/auth/me",
    headers: { ...(cookie ? { cookie } : {}), ...(authorization ? { authorization } : {}) },
  });
  if (guard.statusCode !== 200) {
    res
      .writeHead(guard.statusCode, { "content-type": String(guard.headers["content-type"]) })
      .end(guard.body);
    return;
  }
  if ((guard.json() as { role?: unknown }).role !== "owner") {
    req.resume();
    sendJson(res, 403, { code: "FORBIDDEN", message: "owner 만 쓸 수 있다" });
    return;
  }
  if (!isJson(req)) {
    req.resume(); // 본문을 버린다 — 연결이 다음 요청에 쓰이게
    sendJson(res, 415, { code: "VALIDATION", message: "content-type must be application/json" });
    return;
  }
  const raw = await readBody(req);
  let body: unknown = invalid;
  try {
    if (raw !== undefined) body = JSON.parse(raw);
  } catch {
    body = invalid;
  }
  const result = body === invalid ? invalid : await hook.handle(body);
  if (result === invalid) {
    sendJson(res, 400, { code: "VALIDATION", message: `body must be ${hook.usage}` });
    return;
  }
  if (result instanceof Rejected) {
    sendJson(res, 400, { code: "VALIDATION", message: result.message });
    return;
  }
  sendJson(res, 200, result);
}

/**
 * `createApp` 이 fastify.ready() 까지 마쳐 경로를 더할 수 없다(FST_ERR_INSTANCE_ALREADY_LISTENING) — HTTP 서버의 request 리스너를
 * 감싼다. engine.io 가 `/socket.io/` 를 가로채는 것과 같은 방식: POST 로 온 이 경로(쿼리 앞까지 정확히 일치)만 받고
 * 나머지는 원래 리스너(engine.io → Fastify)에 넘긴다
 */
function interceptDevFakeRoutes(app: App, routes: ReadonlyMap<string, DevFakeRoute>): void {
  const server: Server = app.fastify.server;
  const listeners = server.listeners("request") as Array<(req: IncomingMessage, res: ServerResponse) => void>;
  server.removeAllListeners("request");
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url?.split("?")[0] ?? "";
    const hook = req.method === "POST" ? routes.get(path) : undefined;
    if (hook) {
      handleDevFakeRoute(app, req, res, hook).catch((err: unknown) => {
        app.logger.error({ err, path }, "dev:fake hook failed");
        if (!res.headersSent) sendJson(res, 500, { code: "INTERNAL", message: "dev:fake hook failed" });
      });
      return;
    }
    for (const listener of listeners) listener.call(server, req, res);
  });
}

/** dev:fake 는 실제 OpenClaw 어댑터 하나로 뜬다 */
function openclawOf(app: App): AgentAdapter {
  const adapter = app.registry.forProvider("openclaw");
  if (!adapter) throw new Error("dev:fake app has no OpenClaw adapter");
  return adapter;
}

/** 그 토큰 원문의 브리지 토큰 행이 묶인 Gateway id(폐기된 행 포함) — 행이 없으면 undefined */
async function bridgeTokenGatewayId(app: App, token: string): Promise<string | undefined> {
  const hash = createHash("sha256").update(token).digest("hex");
  return (
    await one(
      app.db
        .select({ gatewayId: bridgeTokens.gatewayId })
        .from(bridgeTokens)
        .where(eq(bridgeTokens.hash, hash)),
    )
  )?.gatewayId;
}

/** 그 Gateway 에 붙은 가짜 플러그인이 통과한 브리지 토큰 id — 로그용 */
function pluginTokenId(app: App, gatewayId: string): string | null | undefined {
  const adapter = openclawOf(app);
  if (!hasGateways(adapter)) return undefined;
  return adapter.gatewaySetupDetails().find((g) => g.id === gatewayId)?.bridge.plugin?.tokenId;
}

/** 어댑터 상태에서 그 Gateway 의 줄 — 목록에 없으면 undefined */
function fakeGatewayLine(status: AdapterStatus, gatewayId: string): OpenClawGatewayStatus | undefined {
  return status.provider === "openclaw" ? status.gateways.find((g) => g.id === gatewayId) : undefined;
}

/** 그 Gateway 의 상태 — 목록에 없으면 undefined */
function fakeGatewayState(status: AdapterStatus, gatewayId: string): GatewayLinkState | undefined {
  return fakeGatewayLine(status, gatewayId)?.gateway;
}

/** 그 Gateway 의 상태가 want 를 만족할 때까지 기다린다 — timeoutMs 가 지나면 false */
function waitForGateway(
  app: App,
  gatewayId: string,
  want: (state: GatewayLinkState | undefined) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  if (want(fakeGatewayState(openclawOf(app).status(), gatewayId))) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve(false);
    }, timeoutMs);
    const off = openclawOf(app).onEvent((e) => {
      if (e.kind !== "status" || !want(fakeGatewayState(e.status, gatewayId))) return;
      clearTimeout(timer);
      off();
      resolve(true);
    });
  });
}

/**
 * 가짜 플러그인이 붙은 고정 짝(사무실·집)이 gateway·bridge 모두 connected 가 될 때까지 기다린다. 사람이 더한 Gateway 는 보지
 * 않는다 — `--keep` 으로 이어받은 그 행은 지난 시작의 셋째 가짜 주소처럼 이제 닿지 않거나 플러그인이 없어, 기다리면 시작이 죽는다.
 * 플러그인이 못 붙은 짝(사람이 끈 고정 Gateway·폐기한 고정 토큰)도 부르는 쪽이 뺀다
 */
function waitForFakePairs(
  app: App,
  ids: readonly string[],
  timeoutMs = FAKE_PAIRS_TIMEOUT_MS,
): Promise<void> {
  const up = (status: AdapterStatus) =>
    ids.every((id) => {
      const line = fakeGatewayLine(status, id);
      return line?.gateway === "connected" && line.bridge === "connected";
    });
  if (up(openclawOf(app).status())) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const off = openclawOf(app).onEvent((e) => {
      if (e.kind !== "status" || !up(e.status)) return;
      clearTimeout(timer);
      off();
      resolve();
    });
    const timer = setTimeout(() => {
      off();
      reject(
        new Error(
          `fake Gateways not connected within ${timeoutMs}ms: ${JSON.stringify(openclawOf(app).status())}`,
        ),
      );
    }, timeoutMs);
  });
}

/** dev:fake 는 실제 러너 어댑터 하나로도 뜬다(`createApp` 이 만든다) */
function claudeOf(app: App): AgentAdapter {
  const adapter = app.registry.forProvider("runner");
  if (!adapter) throw new Error("dev:fake app has no runner adapter");
  return adapter;
}

/** 러너 어댑터에 붙은 러너 수 */
function runnersConnected(app: App): number {
  const status = claudeOf(app).status();
  return status.provider === "runner" ? status.runners.connected : 0;
}

/** 붙은 러너 수가 want 를 만족할 때까지 기다린다 — timeoutMs 가 지나면 false */
function waitForRunners(app: App, want: (connected: number) => boolean, timeoutMs: number): Promise<boolean> {
  if (want(runnersConnected(app))) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve(false);
    }, timeoutMs);
    const off = claudeOf(app).onEvent((e) => {
      if (e.kind !== "status" || e.status.provider !== "runner" || !want(e.status.runners.connected)) return;
      clearTimeout(timer);
      off();
      resolve(true);
    });
  });
}

/**
 * 가짜 러너 하나의 토큰 행을 보장하고 그 id 를 돌려준다(폐기된 행이면 null — 가짜 러너는 못 붙고 씨앗도 만들지 않는다).
 * 행은 고정 id 로 찾고, 없으면 해시로 찾는다(고정 id 전에 만든 `--keep` DB). 「다시 발급」으로 해시가 바뀐 행은 고정 토큰으로 되돌린다 —
 * 프로젝트·에이전트가 그 러너에 남은 채 가짜 러너가 다시 붙는다(실제 러너에서 새 토큰을 넣고 다시 띄우는 것과 같은 결과)
 */
async function ensureDevFakeRunnerRow(app: App, spec: DevFakeRunnerSpec): Promise<string | null> {
  const { db, workspaceId } = app;
  const hash = createHash("sha256").update(spec.token).digest("hex");
  const prefix = spec.token.slice(0, 6);
  const columns = { id: runnerTokens.id, hash: runnerTokens.hash, revokedAt: runnerTokens.revokedAt };
  const row =
    (await one(db.select(columns).from(runnerTokens).where(eq(runnerTokens.id, spec.id)))) ??
    (await one(db.select(columns).from(runnerTokens).where(eq(runnerTokens.hash, hash))));
  if (!row) {
    await db.insert(runnerTokens).values({
      id: spec.id,
      workspaceId,
      label: spec.label,
      hash,
      prefix,
      ownerUserId: app.ownerUserId,
      createdAt: new Date(),
      lastUsedAt: null,
      revokedAt: null,
    });
    if (spec.seedProject)
      await createProject(db, { workspaceId, runnerTokenId: spec.id, ...spec.seedProject });
    return spec.id;
  }
  if (row.revokedAt !== null) return null;
  if (row.hash !== hash) {
    await db.update(runnerTokens).set({ hash, prefix }).where(eq(runnerTokens.id, row.id));
    app.logger.warn(
      { runnerTokenId: row.id, label: spec.label },
      "dev:fake runner token was reissued — restored the fixed token so the fake runner reconnects",
    );
  }
  return row.id;
}

/**
 * 가짜 러너들의 토큰 행과, 첫 러너의 프로젝트 `src/dodok`·에이전트 coder 를 보장한다. 핸들 coder 인 에이전트가 이미 있으면(사람이
 * 바꿨거나, 0031 이 보관한 옛 러너 에이전트) 건드리지 않는다
 */
async function ensureDevFakeRunner(app: App): Promise<void> {
  const { db, workspaceId } = app;
  const [main, ...rest] = DEV_FAKE_RUNNERS;
  for (const spec of rest) await ensureDevFakeRunnerRow(app, spec);
  if (!main) return;
  const tokenId = await ensureDevFakeRunnerRow(app, main);
  if (tokenId === null) return;
  // 앱 설정이 없으면(새 DB·이 기능 전의 --keep DB) 심는다 — 사람이 저장한 설정은 건드리지 않는다. saveRunnerSettings 는 처음 보는 루트에
  // 새 id 를 지으므로 행을 직접 넣는다(프로젝트가 가리키는 src·work id 를 지킨다)
  if (main.settings && (await getRunnerSettings(db, tokenId)) === undefined)
    await db.insert(runnerSettings).values({
      runnerTokenId: tokenId,
      version: 1,
      settingsJson: JSON.stringify(main.settings),
      updatedAt: new Date(),
      updatedBy: app.ownerUserId,
      seenCeilingRootIdsJson: "[]",
    });
  const token = { id: tokenId };
  const taken = await one(
    db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.handle, DEV_FAKE_RUNNER_AGENT.handle))),
  );
  if (taken) return;
  const project =
    (await listProjects(db, token.id)).find(
      (p) =>
        p.archivedAt === null &&
        p.rootId === FAKE_RUNNER_ROOT.id &&
        p.relPath === DEV_FAKE_RUNNER_AGENT.relPath,
    ) ??
    (await createProject(db, {
      workspaceId,
      runnerTokenId: token.id,
      rootId: FAKE_RUNNER_ROOT.id,
      relPath: DEV_FAKE_RUNNER_AGENT.relPath,
      // 가짜 나무의 src/dodok 은 git 저장소 맨 위 — 앱에서 더하면 project.check 의 isGitTop 이 채우는 값(W14)
      isGit: true,
    }));
  await createAgent(db, {
    workspaceId,
    provider: "runner",
    runnerProjectId: project.id,
    program: "claude",
    handle: DEV_FAKE_RUNNER_AGENT.handle,
    name: DEV_FAKE_RUNNER_AGENT.name,
    createdBy: app.ownerUserId,
  });
}

/**
 * 되살리는 고정 Gateway 의 이름 — 사람이 그 Gateway 를 지우고 같은 이름으로 다른 Gateway 를 만들었으면(`--keep`) 이름이 워크스페이스
 * 안에서 겹쳐 넣기가 UNIQUE 로 죽는다. 그때는 「<이름> (dev:fake)」(그것도 있으면 뒤에 번호)로 넣는다 — 건너뛰면 그 짝의 가짜
 * 플러그인이 붙을 Gateway 가 없다
 */
async function freeGatewayName(db: DbOrTx, workspaceId: string, name: string): Promise<string> {
  const taken = new Set(
    (
      await db.select({ name: gateways.name }).from(gateways).where(eq(gateways.workspaceId, workspaceId))
    ).map((g) => g.name),
  );
  if (!taken.has(name)) return name;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? `${name} (dev:fake)` : `${name} (dev:fake ${n})`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * 가짜 Gateway 행과 그 Gateway 에 묶인 고정 브리지 토큰 행을 보장한다 — createApp 전에 Gateway 마다 부른다(부팅이 DB 의 Gateway 를
 * 어댑터에 넣으므로 첫 부팅이 「Gateway 없음」으로 시작하지 않는다). 가짜 Gateway 는 시작마다 포트가 바뀌므로 `--keep` 으로 이어받은
 * 행은 주소·토큰만 이번 것으로 바꾼다(이름·켜짐은 사람이 연결 페이지에서 바꾼 대로 둔다). 지운 Gateway 는 다시 만든다(이름이 겹치면
 * `freeGatewayName`). 고정 토큰 행이
 * 이미 있으면(폐기됐어도) 그대로 둔다 — 고정 러너 토큰과 같은 규칙
 */
async function seedDevFakeGateway(
  db: DbOrTx,
  workspaceId: string,
  spec: DevFakeGatewaySpec,
  gateway: FakeGateway,
): Promise<void> {
  const now = new Date();
  if (await getGatewayRow(db, workspaceId, spec.id)) {
    await db
      .update(gateways)
      .set({ url: gateway.url, token: gateway.token, updatedAt: now })
      .where(eq(gateways.id, spec.id));
  } else {
    await db.insert(gateways).values({
      id: spec.id,
      workspaceId,
      name: await freeGatewayName(db, workspaceId, spec.name),
      url: gateway.url,
      token: gateway.token,
      enabled: true,
      // 주인은 부팅 뒤 owner 로 채운다(claimDevFakeGateways — owner 사용자는 createApp 이 만든다). owner 가 만든 것이라 승인된 채
      ownerUserId: null,
      approvedAt: now,
      approvedBy: null,
      lastVersion: null,
      createdAt: now,
      updatedAt: now,
    });
  }
  const hash = createHash("sha256").update(spec.bridgeToken).digest("hex");
  if (
    !(await one(db.select({ id: bridgeTokens.id }).from(bridgeTokens).where(eq(bridgeTokens.hash, hash))))
  ) {
    await db.insert(bridgeTokens).values({
      id: uuidv7(),
      workspaceId,
      label: "dev-fake",
      hash,
      prefix: spec.bridgeToken.slice(0, 6),
      createdAt: now,
      lastUsedAt: null,
      revokedAt: null,
      gatewayId: spec.id,
    });
  }
}

/**
 * 고정 짝의 가짜 플러그인이 못 붙을 만한, 사람이 바꾼 것 — 고정 Gateway 를 껐거나 고정 토큰을 폐기했으면(`--keep` 으로 이어받은 것)
 * 다시 붙이는 안내를, 아니면 undefined 를 돌려준다. 시드가 시작마다 행을 되살리므로 새 DB 는 늘 undefined 다.
 * 시작 때 못 붙은 짝은 가짜 플러그인이 없어 plugin-token 훅이 「fake plugin not started」로 거절한다 — 그래서 안내는 다시 띄우기다
 * (켠 Gateway 는 `--keep` 으로 이어받아도 붙고, 폐기한 고정 토큰은 `--keep` 으로는 그대로라 새 DB 로만 붙는다)
 */
async function changedByHand(
  db: DbOrTx,
  workspaceId: string,
  spec: DevFakeGatewaySpec,
): Promise<string | undefined> {
  if ((await getGatewayRow(db, workspaceId, spec.id))?.enabled === false)
    return "enable the Gateway on the connection page, then restart dev:fake (--keep keeps the DB)";
  const hash = createHash("sha256").update(spec.bridgeToken).digest("hex");
  const token = await one(
    db.select({ revokedAt: bridgeTokens.revokedAt }).from(bridgeTokens).where(eq(bridgeTokens.hash, hash)),
  );
  if (token?.revokedAt != null)
    return "the fixed bridge token is revoked — restart dev:fake without --keep (new DB); POST /__devfake/plugin-token cannot start a fake plugin";
  return undefined;
}

/** 주인 없는 가짜 Gateway 행(seedDevFakeGateway 가 owner 사용자보다 먼저 만든다)의 주인을 owner 로 — 사람이 바꾼 것은 건드리지 않는다 */
async function claimDevFakeGateways(app: App): Promise<void> {
  await app.db
    .update(gateways)
    .set({ ownerUserId: app.ownerUserId })
    .where(
      and(
        eq(gateways.workspaceId, app.workspaceId),
        inArray(
          gateways.id,
          DEV_FAKE_GATEWAYS.map((g) => g.id),
        ),
        isNull(gateways.ownerUserId),
      ),
    );
}

/**
 * 가짜 Gateway 둘의 OpenClaw 에이전트를 등록해 둔다(핸들은 `DEV_FAKE_GATEWAYS`). 그 핸들이 이미 쓰이거나 그 Gateway 에 같은 id 가
 * 이미 있으면(`--keep`, 사람이 바꾼 것) 건드리지 않는다 — 지운 에이전트는 다음 시작에 다시 생긴다(coder 와 같다)
 */
async function ensureDevFakeAgents(app: App): Promise<void> {
  const { db, workspaceId } = app;
  for (const spec of DEV_FAKE_GATEWAYS) {
    for (const agent of spec.agents) {
      const taken = await one(
        db
          .select({ id: agents.id })
          .from(agents)
          .where(
            and(
              eq(agents.workspaceId, workspaceId),
              or(
                eq(agents.handle, agent.handle),
                and(eq(agents.gatewayId, spec.id), providerAgentIdIs(agent.id)),
              ),
            ),
          ),
      );
      if (taken) continue;
      try {
        const created = await createAgent(db, {
          workspaceId,
          provider: "openclaw",
          providerAgentId: agent.id,
          handle: agent.handle,
          name: agent.handle,
          gatewayId: spec.id,
          createdBy: app.ownerUserId,
        });
        // createAgent 는 dmAccess 를 받지 않는다(REST 등록과 같다 — 바꾸는 길은 PATCH 하나)
        if (agent.dmAccess) await updateAgent(db, created.id, { dmAccess: agent.dmAccess });
      } catch (err) {
        // 사람 핸들과 겹치는 등 — 서버는 그대로 뜬다
        app.logger.warn({ err, handle: agent.handle }, "dev:fake agent not registered");
      }
    }
  }
}

/**
 * 보관하지 않은 채널이 없을 때만 씨앗 채널을 만들고, 그 채널에 「이전 대화」(id = 채널 id, 0025 가 만드는 꼴 — 옛 세션 키·옛 푸시 링크
 * `/c/<ch>/t/<root>` 가 그대로 맞는 자리)와 다른 세션 하나를 넣는다. 두 세션에 owner 글을 하나씩 남긴다(서버 저장 경로 그대로 — 멘션이
 * 없어 런은 없다). 살아 있는 채널이 있으면(`--keep`) 아무것도 더하지 않는다 — 이어받은 채널의 세션·안 읽음을 바꾸지 않게.
 * DM 은 「살아 있는 채널」로 치지 않는다 — 보관할 길이 없어, 치면 채널을 모두 보관해도 씨앗이 다시 생기지 않는다.
 * 씨앗을 만들었으면 true — 같은 시작이 DM 씨앗도 둔다(`ensureDevFakeDm`)
 */
async function ensureDevFakeSessions(app: App): Promise<boolean> {
  const { db, workspaceId, ownerUserId } = app;
  const live = await one(
    db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(eq(channels.workspaceId, workspaceId), eq(channels.kind, "channel"), isNull(channels.archivedAt)),
      ),
  );
  if (live) return false;
  const channel = await createChannel(db, {
    workspaceId,
    createdBy: ownerUserId,
    name: DEV_FAKE_CHANNEL_NAME,
  });
  for (const handle of DEV_FAKE_CHANNEL_AGENTS) {
    // 보관한 에이전트는 채널에 넣을 수 없다(addMember 가 던진다) — `--keep` 으로 이어받은 DB 에서 사람이 보관했으면 빼고 뜬다
    const agent = await one(
      db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), eq(agents.handle, handle), agentNotArchived)),
    );
    if (agent) await addMember(db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
  }
  const seed = async (conversationId: string, bodyMd: string, attachments?: string[]) =>
    createUserMessage(db, app.bus, {
      conversationId,
      authorId: ownerUserId,
      bodyMd,
      clientMsgId: uuidv7(),
      ...(attachments ? { attachments } : {}),
    });
  await db.insert(conversations).values({
    id: channel.id,
    channelId: channel.id,
    title: DEV_FAKE_LEGACY_TITLE,
    titleSource: "user",
    createdByType: "user",
    createdById: ownerUserId,
    createdAt: new Date(channel.createdAt),
  });
  await seed(channel.id, "세션 기능 전에 이 채널에서 나눈 대화가 여기에 남습니다.");
  const created = await createConversation(db, {
    channelId: channel.id,
    title: DEV_FAKE_SESSION_TITLE,
    titleSource: "user",
    createdBy: { type: "user", id: ownerUserId },
    createdAt: new Date(),
  });
  const files = await uploadSeedFiles(app, channel.id, ownerUserId, DEV_FAKE_CHANNEL_FILES);
  await seed(created.id, "새 주제는 새 세션에서 — 이 세션의 에이전트는 「이전 대화」를 모릅니다.", files);
  return true;
}

/** 씨앗 첨부를 사람 업로드 경로(`uploadAttachment`)로 올리고 id 를 그 순서로 돌려준다 — 묶기는 메시지 저장이 한다 */
async function uploadSeedFiles(
  app: App,
  channelId: string,
  userId: string,
  files: readonly FakeFile[],
): Promise<string[]> {
  const ids: string[] = [];
  for (const f of files) {
    const a = await uploadAttachment(
      { db: app.db, store: app.blobStore, locks: app.blobLocks },
      { channelId, uploader: { type: "user", userId }, bytes: f.bytes, nameHint: f.name, mimeHint: f.mime },
    );
    ids.push(a.id);
  }
  return ids;
}

/**
 * mia ↔ 사무실 dev DM 에 세션 하나 — 웹이 지나는 길 그대로(`POST /dms` 의 findOrCreateDm → message.send newConversation 의
 * sendUserMessage + resolveSendConversation → 라우터)로 mia 글을 보내고 가짜 대본의 답이 저장될 때까지 기다린다. 플러그인이 붙은 뒤에
 * 부른다(앞이면 런이 ADAPTER_UNAVAILABLE 로 끝난다). 이미 세션이 있는 DM 은 건드리지 않는다.
 * 같은 조건에서 사람 DM 씨앗 둘도 둔다(`seedDevFakeDirects`).
 * `--keep`(채널을 모두 보관한 DB 도 씨앗 조건에 든다)·사무실 플러그인이 못 붙음·dev 가 보관·꺼짐이면 경고만 남기고 건너뛴다 — 사람 손이
 * 닿은 DB 는 그대로 뜬다(플러그인 갈래와 같다). 새 DB 에서 답이 안 오면 던진다 — DM 런이 안 도는 것은 회귀라 브라우저 검증이 앱 결함으로
 * 오인하지 않게
 */
async function ensureDevFakeDm(app: App, opts: { keep: boolean; officeConnected: boolean }): Promise<void> {
  const { db, workspaceId } = app;
  if (opts.keep) {
    app.logger.warn("dev:fake dm seed skipped — --keep keeps the inherited DB as it is");
    return;
  }
  if (!opts.officeConnected) {
    app.logger.warn("dev:fake dm seed skipped — the office plugin is not connected");
    return;
  }
  const mia = await one(
    db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.workspaceId, workspaceId), eq(users.handle, DEV_FAKE_MEMBER_HANDLE))),
  );
  const agent = await one(
    db
      .select({ id: agents.id, enabled: agents.enabled, archivedAt: agents.archivedAt })
      .from(agents)
      .where(
        and(
          eq(agents.workspaceId, workspaceId),
          eq(agents.handle, DEV_FAKE_DM_AGENT),
          eq(agents.gatewayId, DEV_FAKE_OFFICE_GATEWAY_ID),
        ),
      ),
  );
  if (!mia || !agent) {
    app.logger.warn(
      { mia: !!mia, agent: !!agent },
      "dev:fake dm seed skipped — mia or office dev is missing",
    );
    return;
  }
  if (!isAgentActive({ enabled: agent.enabled, archivedAt: agent.archivedAt?.toISOString() ?? null })) {
    app.logger.warn("dev:fake dm seed skipped — office dev is archived or disabled");
    return;
  }
  const { channel } = await findOrCreateDm(db, { workspaceId, ownerId: mia.id, agentId: agent.id });
  if (!(await hasConversation(app, channel.id)))
    await sendAndAwaitReply(app, {
      channelId: channel.id,
      userId: mia.id,
      role: "member",
      bodyMd: DEV_FAKE_DM_TEXT,
      attachments: await uploadSeedFiles(app, channel.id, mia.id, [DEV_FAKE_DM_FILE]),
    });
  await seedDevFakeDirects(app, { miaId: mia.id, agentId: agent.id });
}

/** 현황판을 보는 채널 — 씨앗 채널의 세션 수를 바꾸지 않게 따로 둔다 */
export const DEV_FAKE_BOARD_CHANNEL = "현황판 예시";
/**
 * 상태마다 하나씩 든 현황판. 맡긴 것 하나는 대본이 곧 결과를 남겨 「결과 확인」이 된다 — 그때까지 기다린다(띄운 뒤에 첫 알림이 끼지 않게).
 * 사무실 dev 가 없거나 붙지 못했으면 건너뛴다
 */
async function seedDevFakeBoard(app: App): Promise<void> {
  const { deps } = app.services.board;
  const agent = await one(
    app.db.select({ id: agents.id }).from(agents).where(eq(agents.handle, DEV_FAKE_DM_AGENT)),
  );
  if (!agent) return;
  const channel = await createChannel(app.db, {
    workspaceId: app.workspaceId,
    name: DEV_FAKE_BOARD_CHANNEL,
    createdBy: app.ownerUserId,
  });
  await addMember(app.db, channel.id, { memberType: "agent", memberId: agent.id }, app.logger);
  const caller = {
    reader: app.ownerUserId,
    by: { type: "user" as const, id: app.ownerUserId },
    userId: app.ownerUserId,
  };
  const board = await createBoard(deps, channel.id, app.ownerUserId);
  const [planned, mine, done, given] = await addItems(deps, caller, board.id, [
    { title: "설치 안내서 고치기", description: "처음 여는 사람이 막히는 곳을 고친다.", doneMeans: "" },
    { title: "이름 정하기", description: "", doneMeans: "이름과 까닭을 적는다" },
    { title: "로고 고르기", description: "", doneMeans: "" },
    {
      title: "검색 결과가 비는 문제",
      description: "띄어쓰기가 있으면 찾지 못한다.",
      doneMeans: "시험이 통과한다",
    },
  ]);
  if (!planned || !mine || !done || !given) return;
  await editItem(deps, caller, mine.id, { contentVersion: 1, status: "in_progress" });
  await closeItem(deps, caller, done.id, {
    version: 1,
    status: "done",
    text: "둘째 안으로 정했습니다",
    force: false,
  });
  await startItem(deps, caller, given.id, { agentId: agent.id, contentVersion: 1 });
  for (const until = Date.now() + 15_000; (await getItem(app.db, given.id))?.status !== "needs_you";) {
    if (Date.now() > until) throw new Error("dev:fake board seed — the assigned item never came back");
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function hasConversation(app: App, channelId: string): Promise<boolean> {
  return (
    (await one(
      app.db
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.channelId, channelId)),
    )) !== undefined
  );
}

/**
 * 사람 DM 씨앗 둘 — owner ↔ mia 1:1(한 줄기 — 채널을 만들 때 생긴 대화에 owner 글 하나, 멘션이 없어 런은 없다)과 owner·mia·사무실 dev
 * 그룹 DM(세션 하나 — owner 의 `@dev` 글과 대본 답). 여는 길은 `POST /directs` 의 openDirect 그대로라 dev 의 dmAccess(`everyone`)를 참여자
 * 전원으로 본다. 그룹에 글이 이미 있으면(같은 DB 의 두 번째 부름) 더하지 않는다
 */
async function seedDevFakeDirects(app: App, ids: { miaId: string; agentId: string }): Promise<void> {
  const { db, workspaceId, ownerUserId } = app;
  const open = async (agentIds: string[]) => {
    const result = await openDirect(db, { workspaceId, userId: ownerUserId, userIds: [ids.miaId], agentIds });
    if (result.created) await app.bus.emit("channel.created", { channel: result.channel });
    return result.channel;
  };
  const line = await open([]);
  const lineConversation = await one(
    db.select({ id: conversations.id }).from(conversations).where(eq(conversations.channelId, line.id)),
  );
  const lineHasMessage =
    (await one(db.select({ id: messages.id }).from(messages).where(eq(messages.channelId, line.id)))) !==
    undefined;
  if (lineConversation && !lineHasMessage)
    await createUserMessage(db, app.bus, {
      conversationId: lineConversation.id,
      authorId: ownerUserId,
      bodyMd: DEV_FAKE_DIRECT_TEXT,
      clientMsgId: uuidv7(),
    });
  const group = await open([ids.agentId]);
  if (!(await hasConversation(app, group.id)))
    await sendAndAwaitReply(app, {
      channelId: group.id,
      userId: ownerUserId,
      role: "owner",
      bodyMd: DEV_FAKE_GROUP_TEXT,
    });
}

/**
 * 새 세션으로 사람 글 하나를 보내고(웹의 message.send newConversation 과 같은 sendUserMessage + resolveSendConversation → 라우터) 그
 * 채널에 에이전트 답이 저장될 때까지 기다린다. `DM_SEED_TIMEOUT_MS` 안에 답이 없으면 던진다
 */
async function sendAndAwaitReply(
  app: App,
  input: { channelId: string; userId: string; role: TeamRole; bodyMd: string; attachments?: string[] },
): Promise<void> {
  const { db } = app;
  let off: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const replied = new Promise<void>((resolve, reject) => {
      off = app.bus.on("message.created", ({ message }) => {
        if (message.channelId === input.channelId && message.authorType === "agent") resolve();
      });
      timer = setTimeout(
        () =>
          reject(
            new Error(`dev:fake dm seed: no reply from @${DEV_FAKE_DM_AGENT} within ${DM_SEED_TIMEOUT_MS}ms`),
          ),
        DM_SEED_TIMEOUT_MS,
      );
    });
    // 라우터를 기다리는 사이 시간이 다 되면 아직 받는 쪽이 없다 — 처리 안 된 거절로 프로세스가 죽지 않게(아래 await 가 다시 던진다)
    replied.catch(() => undefined);
    const now = new Date();
    const sent = (
      await sendUserMessage(db, app.bus, {
        conversationId: async (tx) =>
          resolveSendConversation(
            tx,
            {
              channelId: input.channelId,
              userId: input.userId,
              role: input.role,
              bodyMd: input.bodyMd,
              newConversation: {},
            },
            now,
          ),
        authorId: input.userId,
        bodyMd: input.bodyMd,
        clientMsgId: uuidv7(),
        ...(input.attachments ? { attachments: input.attachments } : {}),
      })
    ).message;
    await app.services.router.routeMessage(sent);
    await replied;
  } finally {
    off?.();
    clearTimeout(timer);
  }
}

/**
 * 고정 member 계정을 보장한다(팀 스펙 태스크 7a) — 사람을 만드는 서버 경로(members/accept.ts 의 `acceptInvite`)를 그대로 쓴다:
 * 초대를 하나 내부에서 내 곧바로 그 초대로 수락한다(따로 흉내 내지 않는다). 이미 있으면(`--keep` 으로 이어받은 DB) 그대로 둔다
 */
async function ensureDevFakeMember(app: App): Promise<void> {
  const { db, workspaceId } = app;
  const email = normalizeEmail(DEV_FAKE_MEMBER_EMAIL);
  const exists = await one(
    db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.workspaceId, workspaceId), eq(users.email, email))),
  );
  if (exists) return;
  const now = new Date();
  const { token } = await issueInvite(db, { workspaceId, role: "member", createdBy: app.ownerUserId, now });
  await acceptInvite(
    { db, auth: app.auth, workspaceId, logger: app.logger, now: () => now },
    {
      token,
      handle: DEV_FAKE_MEMBER_HANDLE,
      displayName: DEV_FAKE_MEMBER_DISPLAY_NAME,
      email: DEV_FAKE_MEMBER_EMAIL,
      password: DEV_FAKE_MEMBER_PASSWORD,
    },
  );
}

const DEV_FAKE_SERVER = "postgres://postgres:dodok-test@127.0.0.1:55417/postgres";
const DEV_FAKE_DATABASE = "dodok_dev_fake";

/** 이 이름의 DB 만 만들고 지운다 — 서버의 주소(TEST_DATABASE_URL)를 잘못 줘도 다른 DB 는 건드리지 않는다 */
async function prepareDevFakeDatabase(keep: boolean): Promise<string> {
  const server = process.env.TEST_DATABASE_URL ?? DEV_FAKE_SERVER;
  const client = new pg.Client({ connectionString: server, connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
  } catch (err) {
    throw new Error("PostgreSQL 에 붙지 못했다 — 저장소 루트에서 bash scripts/test-db.sh 를 먼저 돌린다", {
      cause: err,
    });
  }
  try {
    if (!keep) await client.query(`DROP DATABASE IF EXISTS ${DEV_FAKE_DATABASE} WITH (FORCE)`);
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [
      DEV_FAKE_DATABASE,
    ]);
    if (!rowCount) await client.query(`CREATE DATABASE ${DEV_FAKE_DATABASE}`);
  } finally {
    await client.end();
  }
  const url = new URL(server);
  url.pathname = `/${DEV_FAKE_DATABASE}`;
  const handle = openPg({ url: url.href, poolMax: 2 }, { limits: false });
  try {
    await migratePg(handle, { sqliteFile: ":memory:" });
    // 첫 설정을 마친 서버로 띄운다 — 소유자의 이름은 owner, 비밀번호는 이 값이다
    await seedOwner(url.href, { password: DEV_FAKE_OWNER_PASSWORD });
  } finally {
    await handle.close();
  }
  return url.href;
}

/**
 * 가짜 Gateway 둘(+ 셋째) → createApp(실제 OpenClawAdapter) → listen → Gateway 마다 가짜 플러그인·대본 → 어댑터의 두 Gateway 가
 * gateway·bridge connected. 실패하면 만든 것을 닫고 던진다
 */
export async function startDevFake(opts: DevFakeOptions = {}): Promise<DevFake> {
  const dataDir = opts.dataDir ?? "data";
  const port = opts.port ?? 3000;
  const host = opts.host ?? "127.0.0.1";
  mkdirSync(dataDir, { recursive: true });
  const databaseUrl = opts.databaseUrl ?? (await prepareDevFakeDatabase(opts.keep ?? false));
  const runStateDir = join(dataDir, RUN_STATE_DIR);
  mkdirSync(runStateDir, { recursive: true });
  // 디스크 훅이 값을 정하면 그 값을, 아니면 실제 statfs 를 본다
  let fakeDisk: { freeBytes: number; totalBytes: number } | undefined;
  const statfs: NonNullable<AppDeps["statfs"]> = (path) =>
    fakeDisk
      ? Promise.resolve({ bavail: fakeDisk.freeBytes, bsize: 1, blocks: fakeDisk.totalBytes })
      : fsStatfs(path, { bigint: true });

  /** Gateway 하나와 그 짝 — 플러그인은 listen 뒤에 붙는다. 다시 붙이기(토큰·hello 바꾸기)는 짝마다 한 번에 하나씩 */
  type Pair = {
    spec: DevFakeGatewaySpec;
    gateway: FakeGateway;
    plugin?: FakePlugin;
    swapping: Promise<unknown>;
  };
  const pairs: Pair[] = [];
  const fakeGateways: FakeGateway[] = [];
  let app: App | undefined;
  /** 가짜 러너마다 — 지금 알리는 hello 바꿈(훅 roots·maxPermissionMode)과 다시 붙이기 줄 */
  type RunnerSlot = {
    spec: DevFakeRunnerSpec;
    runner?: FakeRunner;
    hello: Partial<RunnerHello>;
    swapping: Promise<unknown>;
  };
  /** 원격 업데이트 흉내(훅 remote-update) */
  const remoteUpdate: { latest: string | null; runner: UpdateMode; plugin: UpdateMode } = {
    latest: DEV_FAKE_RUNNER_LATEST,
    runner: "ok",
    plugin: "ok",
  };
  const runnerSlots: RunnerSlot[] = DEV_FAKE_RUNNERS.map((spec) => ({
    spec,
    hello: spec.hello,
    swapping: Promise.resolve(),
  }));
  let runState: ReturnType<typeof startRunState> | undefined;
  let closing: Promise<void> | undefined;
  // 앱이 먼저 닫혀야 플러그인이 shutdown notice 를 받고, 어댑터가 Gateway 연결을 스스로 끊는다
  const close = () => {
    closing ??= (async () => {
      await app?.close();
      runState?.markClean(); // main.ts 처럼 닫힌 뒤에 — 강제 종료(kill -9)면 다음 시작이 unclean_shutdown 을 남긴다
      for (const pair of pairs) pair.plugin?.close();
      for (const slot of runnerSlots) slot.runner?.close();
      await Promise.all(fakeGateways.map((gateway) => gateway.close()));
    })();
    return closing;
  };
  try {
    for (const spec of DEV_FAKE_GATEWAYS) {
      const gateway = await startFakeGateway({
        tickIntervalMs: TICK_INTERVAL_MS,
        agents: spec.agents.map((a) => ({ id: a.id, name: a.id })),
      });
      fakeGateways.push(gateway);
      pairs.push({ spec, gateway, swapping: Promise.resolve() });
    }
    // 셋째 — DB 에 넣지 않는다. 사람이 연결 페이지에서 붙여 본다(플러그인 없이 Gateway 줄만 connected)
    const spare = await startFakeGateway({ tickIntervalMs: TICK_INTERVAL_MS });
    fakeGateways.push(spare);
    const config = loadConfig({
      HOST: host,
      PUBLIC_URL: opts.appOrigin ?? DEFAULT_APP_ORIGIN,
      DODOK_DATA_DIR: dataDir,
      DATABASE_URL: databaseUrl,
      // 실수로 같은 폴더의 옛 SQLite 를 옮기지 않게
      DODOK_DB_PATH: ":memory:",
      LOG_LEVEL: opts.logLevel ?? "info",
      AUTH_SECRET: DEV_FAKE_SECRET,
      SECRET_ENCRYPTION_KEYS: DEV_FAKE_SECRET_KEYS,
      ...opts.attachmentsEnv,
    });
    // 앱을 만들기 전에 Gateway 행(암호문 토큰)을 넣는다
    useSecretKeys(DEV_FAKE_SECRET_KEYS);
    const seedPg = openPg(config.database);
    const seedDb = loose(createOrgDb(seedPg, DEFAULT_ORG_ID));
    try {
      await ensureWorkspace(seedDb);
      const workspaceId = seedDb.orgId;
      for (const { spec, gateway } of pairs) await seedDevFakeGateway(seedDb, workspaceId, spec, gateway);
    } finally {
      await seedPg.close();
    }
    app = await createApp(config, {
      ...(opts.pushSend ? { pushSend: opts.pushSend } : {}),
      ...(opts.limits ? { limits: opts.limits } : {}),
      statfs,
      disconnectEventMs: opts.disconnectEventMs ?? DISCONNECT_EVENT_MS,
      // 비공개 채널의 화면을 볼 수 있게
      privateChannels: true,
      gatewayBackoff: DEV_FAKE_GATEWAY_BACKOFF,
      // npm 레지스트리에 묻지 않는다 — 훅 remote-update 가 바꾼다
      latestRunner: {
        get: async () => remoteUpdate.latest,
        peek: () => ({ value: remoteUpdate.latest, fresh: true }),
      },
      // 플러그인 npm 판도 레지스트리에 묻지 않는다 — 이 서버와 프로토콜이 맞는 판 하나(플러그인 npm 배포 D6)
      latestPlugin: createLatestPluginRelease({ fixed: DEV_FAKE_PLUGIN_RELEASE }),
    });
    app.db = loose(app.db);
    // main.ts 와 같다 — 운영 화면 「직전 종료」가 null 로만 보이지 않게
    runState = startRunState(runStateDir, app.ops, app.logger);
    app.setPreviousClean(runState.previousClean);
    await ensureDevFakeMember(app);
    await claimDevFakeGateways(app);
    await ensureDevFakeRunner(app);
    await ensureDevFakeAgents(app);
    const seeded = await ensureDevFakeSessions(app);
    const live: App = app;
    /** 훅의 gatewayId 로 짝을 고른다 — 사무실·집이 아니면 undefined(400) */
    const pairOf = (gatewayId: string) => pairs.find((p) => p.spec.id === gatewayId);
    // 다시 붙이기(토큰·hello 바꾸기)는 짝마다 한 번에 하나씩 — 겹치면 소켓 하나를 두 핸드셰이크가 다툰다
    const reconnectPlugin = (
      pair: Pair,
      over: { token: string } | { hello: BridgeHello },
      what: string,
    ): Promise<PluginTokenResult> => {
      const gatewayId = pair.spec.id;
      const run = pair.swapping.then(async (): Promise<PluginTokenResult> => {
        if (!pair.plugin) return { ok: false, reason: "fake plugin not started" };
        try {
          await pair.plugin.reconnect(over);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          live.logger.warn({ reason, gatewayId }, `dev:fake plugin ${what} rejected`);
          return { ok: false, reason };
        }
        live.logger.info(
          { tokenId: pluginTokenId(live, gatewayId), gatewayId },
          `dev:fake plugin reconnected with ${what}`,
        );
        return { ok: true };
      });
      pair.swapping = run;
      return run;
    };
    /**
     * 가짜 러너의 runner.update — 받으면 실제 러너처럼 끊고 새 판의 hello 로 다시 붙는다(그 러너의 다시 붙이기 줄에 선다). 그 판은 이
     * 시작 동안의 러너 hello 에 남는다(--keep 재시작은 고정 판으로 되돌린다)
     */
    const answerRunnerUpdate = (
      slot: RunnerSlot,
      version: string,
    ): RunnerUpdateResult | Promise<RunnerUpdateResult> => {
      live.logger.info(
        { runner: slot.spec.key, version, mode: remoteUpdate.runner },
        "dev:fake runner update",
      );
      if (remoteUpdate.runner === "busy")
        return { ok: false, reason: "busy", message: "런이 끝난 뒤 다시 시도하세요" };
      if (remoteUpdate.runner === "failed")
        return new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                ok: false,
                reason: "failed",
                message: `npm 설치에 실패했습니다(E404) — 그 머신에서 npm i -g @dodok/runner@${version} 을 돌려 보세요`,
              }),
            4_000,
          ),
        );
      const silent = remoteUpdate.runner === "silent";
      setTimeout(() => {
        slot.swapping = slot.swapping.then(async () => {
          if (!slot.runner) return;
          slot.runner.disconnect();
          if (silent) return;
          slot.hello = { ...slot.hello, runnerVersion: version };
          await slot.runner.reconnect({ hello: slot.hello }).catch((error: unknown) => {
            live.logger.warn(
              { error: String(error), runner: slot.spec.key },
              "dev:fake runner update reconnect failed",
            );
          });
        });
      }, DEV_FAKE_UPDATE_RESTART_MS);
      return { ok: true };
    };
    /**
     * 가짜 러너의 runner.restart — 실제 러너처럼 ok 를 답하고 끊은 뒤 새 프로세스(새 bootId)로 같은 hello 를 싣고 다시 붙는다(설정 검사는
     * 늘 통과). 서버는 다른 bootId 로 붙어야 성공으로 본다
     */
    const answerRunnerRestart = (slot: RunnerSlot): RunnerUpdateResult => {
      live.logger.info({ runner: slot.spec.key }, "dev:fake runner restart");
      setTimeout(() => {
        slot.swapping = slot.swapping.then(async () => {
          if (!slot.runner) return;
          slot.runner.disconnect();
          await slot.runner
            .reconnect({ hello: { ...slot.hello, bootId: randomUUID() } })
            .catch((error: unknown) => {
              live.logger.warn(
                { error: String(error), runner: slot.spec.key },
                "dev:fake runner restart reconnect failed",
              );
            });
        });
      }, DEV_FAKE_UPDATE_RESTART_MS);
      return { ok: true };
    };
    const connectRunner = (spec: DevFakeRunnerSpec, hello: Partial<RunnerHello>, token: string) => {
      // 백그라운드 작업은 러너 연결마다 — 능력이 없는 러너(제한)는 hello 에 싣지 않아 서버가 부르지 않는다
      let handle: FakeRunnerHandle | undefined;
      const background = createFakeBackground(() => handle);
      // 앱의 러너 설정 — 실제 러너의 판정(effectiveSettings·checkPath)을 이 나무의 가짜 파일 시스템으로 돌린다. 천장은 지금 hello 에서
      const tree = spec.tree();
      const fs = devFakeFs(
        tree,
        () => new Set((handle?.hello ?? fakeRunnerHello(hello)).roots.map((r) => r.id)),
      );
      const ceilingNow = () => devFakeCeiling(spec, handle?.hello ?? fakeRunnerHello(hello));
      return startFakeRunner({
        url: live.url,
        token,
        hello,
        tree,
        onSettingsApply: (apply) => {
          const ceiling = ceilingNow();
          const base = configFromCeiling(
            {
              serverUrl: live.url,
              botsDir: posix.join(DEV_FAKE_RUNNER_HOME, ".dodok-runner/bots"),
              remoteUpdate: true,
              programs: {},
            },
            ceiling,
          );
          const { report } = effectiveSettings({
            settings: apply.settings,
            ceiling,
            version: apply.version,
            base,
            home: DEV_FAKE_RUNNER_HOME,
            fs,
          });
          live.logger.info(
            { runner: spec.key, version: report.version, clipped: report.clipped },
            "dev:fake runner settings.apply",
          );
          return report;
        },
        onPathCheck: (req) => checkPath(req.path, ceilingNow(), DEV_FAKE_RUNNER_HOME, fs),
        script: (run) => {
          logInboundReactions(live, "runner", run.start.deliver);
          // 세션 설정이 실행에 실렸는지(세션 설정 스펙 5.2) — 모델·effort·권한 모드(「기본」은 어댑터가 계산한 값)
          const { model, effort, permissionMode } = run.start.agent;
          live.logger.info(
            { runId: run.start.deliver.runId, model, effort: effort ?? null, permissionMode },
            "dev:fake runner settings",
          );
          return fakeRunnerScript(run, {
            breakdown: spec.key !== "limited",
            background,
            subagentEvents: spec.key !== "limited",
          });
        },
      }).then((runner) => {
        handle = runner;
        runner.onTaskStop = background.stopTask;
        runner.onProjectStatus = devFakeProjectStatus;
        const slot = runnerSlots.find((s) => s.spec.key === spec.key);
        if (slot) runner.onRunnerUpdate = ({ version }) => answerRunnerUpdate(slot, version);
        if (slot) runner.onRunnerRestart = () => answerRunnerRestart(slot);
        return runner;
      });
    };
    /** 훅의 roots·maxPermissionMode 를 그 러너의 기본 hello 위에 — 루트는 고정 목록 안의 id 만, 상한은 Claude Code 줄에 */
    const helloFor = (slot: RunnerSlot, input: RunnerInput): Partial<RunnerHello> | Rejected => {
      const roots = slot.spec.hello.roots ?? [];
      const unknown = input.roots?.filter((id) => !roots.some((r) => r.id === id)) ?? [];
      if (unknown.length > 0)
        return new Rejected(
          `unknown root ids for ${slot.spec.key}: ${unknown.join(", ")} (fixed: ${roots.map((r) => r.id).join(", ")})`,
        );
      const current = slot.hello;
      return {
        ...current,
        ...(input.roots === undefined ? {} : { roots: roots.filter((r) => input.roots?.includes(r.id)) }),
        ...(input.maxPermissionMode === undefined
          ? {}
          : {
              programs: (current.programs ?? []).map((p) =>
                p.program === "claude"
                  ? {
                      ...p,
                      ceiling: {
                        ...p.ceiling,
                        maxPermissionMode: input.maxPermissionMode ?? p.ceiling.maxPermissionMode,
                      },
                    }
                  : p,
              ),
            }),
      };
    };
    // 러너 끊기·붙이기는 러너마다 한 번에 하나씩
    const setRunner = (input: RunnerInput): Promise<unknown> => {
      const slot = runnerSlots.find((s) => s.spec.key === (input.runner ?? "main"));
      if (!slot) return Promise.resolve(invalid);
      const changesHello = input.roots !== undefined || input.maxPermissionMode !== undefined;
      if (!input.connected && changesHello)
        return Promise.resolve(new Rejected("roots·maxPermissionMode go with connected: true"));
      const run = slot.swapping.then(async () => {
        if (!input.connected) {
          if (!slot.runner?.connected) return { ok: true, status: claudeOf(live).status() };
          const before = runnersConnected(live);
          slot.runner.disconnect();
          const reached = await waitForRunners(live, (n) => n < before, RUNNER_HOOK_TIMEOUT_MS);
          live.logger.info({ reached, runner: slot.spec.key }, "dev:fake runner disconnected");
          return reached
            ? { ok: true, status: claudeOf(live).status() }
            : { ok: false, reason: "timeout", status: claudeOf(live).status() };
        }
        const hello = helloFor(slot, input);
        if (hello instanceof Rejected) return hello;
        if (slot.runner?.connected && input.token === undefined && !changesHello)
          return { ok: true, status: claudeOf(live).status() };
        try {
          if (slot.runner)
            await slot.runner.reconnect({
              hello,
              ...(input.token === undefined ? {} : { token: input.token }),
            });
          else slot.runner = await connectRunner(slot.spec, hello, input.token ?? slot.spec.token);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          live.logger.warn({ reason, runner: slot.spec.key }, "dev:fake runner connect rejected");
          return { ok: false, reason };
        } finally {
          // 붙지 못해도 다음 붙이기는 이 hello 로 — 가짜 러너도 reconnect 에서 이미 바꿔 쥐었다
          slot.hello = hello;
        }
        live.logger.info({ runner: slot.spec.key }, "dev:fake runner connected");
        return { ok: true, status: claudeOf(live).status() };
      });
      slot.swapping = run;
      return run;
    };
    /** 서버가 품은 플러그인 빌드 — 가짜 플러그인이 「업데이트한 뒤」 알리는 bundleSha256 */
    const servedPlugin = readPluginFile(pluginDirCandidates(config));
    /**
     * 가짜 플러그인의 plugin.update — 실제 플러그인처럼 곧바로 답하고, 조금 뒤 끊었다가 결과(lastUpdate)를 실은 hello 로 다시 붙는다. ok 면
     * 서버 tgz 갈래는 서버와 같은 빌드(bundleSha256)로, npm 갈래는 그 판(version)으로 붙는다
     */
    const answerPluginUpdate = (pair: Pair, req: PluginUpdate): PluginUpdateResult => {
      const mode = remoteUpdate.plugin;
      live.logger.info({ gatewayId: pair.spec.id, mode }, "dev:fake plugin update");
      if (mode === "busy") return { ok: false, reason: "busy", message: "이미 업데이트하는 중입니다" };
      setTimeout(() => {
        const plugin = pair.plugin;
        if (!plugin) return;
        if (mode === "silent") {
          plugin.disconnect();
          return;
        }
        const base =
          pair.spec.id === DEV_FAKE_HOME_GATEWAY_ID ? DEV_FAKE_HOME_PLUGIN_HELLO : DEV_FAKE_PLUGIN_HELLO;
        const at = new Date().toISOString();
        const hello: BridgeHello =
          mode === "ok"
            ? {
                ...base,
                ...("npm" in req
                  ? { version: req.npm.version }
                  : servedPlugin
                    ? { bundleSha256: servedPlugin.bundleSha256 }
                    : {}),
                lastUpdate: { ok: true, at },
              }
            : {
                ...base,
                lastUpdate: {
                  ok: false,
                  message:
                    "플러그인을 설치하지 못했습니다(openclaw plugins install). 이전 플러그인으로 Gateway를 다시 시작했습니다",
                  at,
                },
              };
        void reconnectPlugin(pair, { hello }, `update ${mode} hello`);
      }, DEV_FAKE_UPDATE_RESTART_MS);
      return { ok: true };
    };
    interceptDevFakeRoutes(
      live,
      new Map([
        [
          DEV_FAKE_PLUGIN_TOKEN_PATH,
          route(
            PluginTokenInput,
            `{ gatewayId: ${GATEWAY_IDS_USAGE}, token: string }`,
            async ({ gatewayId, token }) => {
              const pair = pairOf(gatewayId);
              if (!pair) return invalid;
              // 다른 Gateway 의 토큰이면 서버는 이 플러그인을 그 Gateway 로 받아 원래 플러그인을 밀어낸다 — 그 Gateway 의 런에 이
              // 짝의 대본이 답한다. 모르는 토큰은 그대로 보내 UNAUTHORIZED 를 잴 수 있게 둔다
              const owner = await bridgeTokenGatewayId(live, token);
              if (owner !== undefined && owner !== gatewayId)
                return new Rejected(
                  `token belongs to another Gateway (${owner}) — use that Gateway's gatewayId`,
                );
              return reconnectPlugin(pair, { token }, "swapped token");
            },
          ),
        ],
        [
          DEV_FAKE_PLUGIN_CAPABILITIES_PATH,
          route(
            PluginCapabilitiesInput,
            `{ gatewayId: ${GATEWAY_IDS_USAGE}, threads: boolean }`,
            async ({ gatewayId, threads }) => {
              const pair = pairOf(gatewayId);
              if (!pair) return invalid;
              const hello = threads ? DEV_FAKE_PLUGIN_HELLO : OLD_PLUGIN_HELLO;
              const result = await reconnectPlugin(pair, { hello }, threads ? "threads hello" : "old hello");
              return result.ok ? { ok: true, capabilities: hello.capabilities } : result;
            },
          ),
        ],
        [
          DEV_FAKE_OPS_EVENT_PATH,
          route(OpsEventInput, "{ kind, key, severity, detail? }", async (input) => {
            const event = await live.ops.record(input);
            if (!event) throw new Error("app.ops.record returned null — see the ops record log line");
            return { ok: true, event };
          }),
        ],
        [
          DEV_FAKE_GATEWAY_PATH,
          route(
            GatewayInput,
            `{ gatewayId: ${GATEWAY_IDS_USAGE}, state: "down" | "connected" }`,
            async ({ gatewayId, state }) => {
              const pair = pairOf(gatewayId);
              if (!pair) return invalid;
              pair.gateway.setAccepting(state === "connected");
              const reached = await waitForGateway(
                live,
                gatewayId,
                (g) => (state === "connected" ? g === "connected" : g !== "connected"),
                GATEWAY_HOOK_TIMEOUT_MS,
              );
              live.logger.info({ gatewayId, state, reached }, "dev:fake gateway hook");
              // status 는 그 Gateway 한 줄(어댑터 status().gateways 의 그 Gateway)
              const status = fakeGatewayLine(openclawOf(live).status(), gatewayId);
              return reached ? { ok: true, status } : { ok: false, reason: "timeout", status };
            },
          ),
        ],
        [
          DEV_FAKE_RUNNER_PATH,
          route(
            RunnerInput,
            '{ connected: boolean, token?: string, runner?: "main" | "limited", maxPermissionMode?, roots?: string[] }',
            setRunner,
          ),
        ],
        [
          DEV_FAKE_REMOTE_UPDATE_PATH,
          route(
            RemoteUpdateInput,
            '{ latest?: string | null, runner?: "ok"|"busy"|"failed"|"silent", plugin?: "ok"|"busy"|"failed"|"silent" }',
            async (input) => {
              if (input.latest !== undefined) remoteUpdate.latest = input.latest;
              if (input.runner) remoteUpdate.runner = input.runner;
              if (input.plugin) remoteUpdate.plugin = input.plugin;
              live.logger.info(remoteUpdate, "dev:fake remote update");
              return { ok: true, remoteUpdate: { ...remoteUpdate } };
            },
          ),
        ],
        [
          DEV_FAKE_DISK_PATH,
          route(DiskInput, "{ freeBytes, totalBytes } | { reset: true }", async (input) => {
            fakeDisk = "reset" in input ? undefined : input;
            return { ok: true, disk: await live.checkDisk() };
          }),
        ],
      ]),
    );
    await app.fastify.listen({ host, port });
    // app.url 은 리슨 주소와 무관하게 127.0.0.1 — 0.0.0.0 으로 들어도 가짜 플러그인은 루프백으로 붙는다
    for (const pair of pairs) {
      const { spec } = pair;
      let plugin: FakePlugin;
      try {
        plugin = await startFakePlugin({
          bridgeUrl: app.url,
          token: spec.bridgeToken,
          hello: spec.id === DEV_FAKE_HOME_GATEWAY_ID ? DEV_FAKE_HOME_PLUGIN_HELLO : DEV_FAKE_PLUGIN_HELLO,
          agents: spec.agents.map((a) => ({ agentId: a.id })),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const changed = await changedByHand(app.db, app.workspaceId, spec);
        // 사람 손이 닿지 않았는데 못 붙었으면 시딩·브리지 회귀다 — 띄우면 브라우저 검증이 그것을 앱 결함으로 오인한다
        if (!changed)
          throw new Error(`dev:fake plugin for fixed Gateway ${spec.name} could not connect: ${reason}`, {
            cause: error,
          });
        // --keep 으로 사람이 끈 고정 Gateway·폐기한 고정 토큰을 이어받았으면 서버는 그대로 뜬다(러너와 같다)
        app.logger.warn({ reason, gatewayId: spec.id }, `dev:fake plugin could not connect — ${changed}`);
        continue;
      }
      pair.plugin = plugin;
      plugin.onPluginUpdate = (req) => answerPluginUpdate(pair, req);
      // 대본의 이름표는 시작 때 등록한 핸들(집 dev 는 dev-home) — 답만 보고 어느 Gateway 가 답했는지 안다
      const scenarioAgents: Record<string, ScenarioAgent> = {};
      for (const { id, handle } of spec.agents)
        scenarioAgents[id] = ({ delivery }) => {
          logInboundReactions(live, spec.name, delivery);
          return fakeAgentScript(handle, delivery);
        };
      // 그 Gateway 에 없는 id(다른 Gateway 에서 옮겨 온 에이전트)도 답한다 — 「삭제 → 옮기기 → 다시 실행 → 답」을 끝까지 보게.
      // 이름표는 채널 참여자 가운데 자기 핸들
      createScenario({
        gateway: pair.gateway,
        plugin,
        agents: scenarioAgents,
        fallback: ({ delivery }) => {
          logInboundReactions(live, spec.name, delivery);
          return fakeAgentScript(
            delivery.context.participants.find((p) => p.isSelf)?.handle ?? delivery.agentId,
            delivery,
          );
        },
        // 대본의 제어 도구 거절·정본 거절은 재생을 끊지 않는다 — 서브세션이 안 열려도 손 확인에서 까닭이 보이게 찍는다
        onError: (err) => {
          live.logger.warn({ err, gatewayId: spec.id }, "dev:fake scenario error");
        },
      });
    }
    for (const slot of runnerSlots) {
      try {
        slot.runner = await connectRunner(slot.spec, slot.hello, slot.spec.token);
      } catch (error) {
        // --keep 으로 폐기된 고정 토큰을 이어받았으면 여기 — 서버는 그대로 뜬다
        const reason = error instanceof Error ? error.message : String(error);
        app.logger.warn(
          { reason, runner: slot.spec.key },
          "dev:fake runner could not connect — POST /__devfake/runner { connected: true, token }",
        );
      }
    }
    // adapter.connect() 는 기다리지 않는다 — 돌려주자마자 discover·전송이 되게
    await waitForFakePairs(
      app,
      pairs.filter((p) => p.plugin).map((p) => p.spec.id),
    );
    if (seeded)
      await ensureDevFakeDm(app, {
        keep: opts.keep === true,
        officeConnected: pairs.some((p) => p.spec.id === DEV_FAKE_OFFICE_GATEWAY_ID && p.plugin),
      });
    if (
      seeded &&
      opts.keep !== true &&
      pairs.some((p) => p.spec.id === DEV_FAKE_OFFICE_GATEWAY_ID && p.plugin)
    )
      await seedDevFakeBoard(app);
    return { app, url: app.url, spareGateway: { url: spare.url, token: spare.token }, close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const opts = devFakeCliOptions(process.env, process.argv);
  const dev = await startDevFake(opts);
  dev.app.logger.info(
    {
      url: dev.url,
      web: opts.appOrigin,
      owner: { login: "owner", password: DEV_FAKE_OWNER_PASSWORD },
      memberEmail: DEV_FAKE_MEMBER_EMAIL,
      memberPassword: DEV_FAKE_MEMBER_PASSWORD,
      runnerToken: DEV_FAKE_RUNNER_TOKEN,
      limitedRunnerToken: DEV_FAKE_LIMITED_RUNNER_TOKEN,
      gateways: DEV_FAKE_GATEWAYS.map((g) => ({
        id: g.id,
        name: g.name,
        bridgeToken: g.bridgeToken,
        agents: g.agents.map((a) => a.handle),
      })),
      // 키 token 은 로거가 가린다 — 가짜 Gateway 는 토큰을 검사하지 않는 고정값이라 이름을 바꿔 그대로 찍는다
      spareGateway: { url: dev.spareGateway.url, gatewayToken: dev.spareGateway.token },
      runnerAgent: DEV_FAKE_RUNNER_AGENT.handle,
      web5180:
        "PORT=3100 PUBLIC_URL=http://localhost:5180 pnpm -F @dodok/server dev:fake + DODOK_API_ORIGIN=http://127.0.0.1:3100 pnpm -F @dodok/web dev --port 5180",
    },
    "dev:fake 서버 — 웹은 pnpm -F @dodok/web dev(5173 이 차 있으면 web5180 처럼), 로그인 토큰·고정 member 계정(mia)은 개발 전용 고정값",
  );
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1); // 두 번째 신호는 기다리지 않는다
    stopping = true;
    void dev.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
