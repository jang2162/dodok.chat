/**
 * 참여자만 읽는 채널이 어느 주소로도 나가지 않는가. 주소는 서버에 등록된 것에서 뽑는다 — 표에 없는 주소가 하나라도 있으면 떨어진다.
 * 못 읽는 사람의 답은 없는 채널의 답과 상태와 글이 같아야 한다
 */
import { v7 as uuid } from "uuid";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONTROL_TOOLS, EXTERNAL_CONTROL_TOOLS } from "@dodok/shared";
import type { App } from "../src/app";
import { channels } from "../src/db/schema";
import { eq } from "drizzle-orm";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { newAgent, pat } from "./helpers/control";
import {
  bearer,
  blurred,
  ghostOf,
  leaks,
  makePrivate,
  removeSeat,
  type Room,
  seedRoom,
  type User,
} from "./helpers/private";
import { routesOf } from "./helpers/routes";
import { LIMITS } from "../src/modules/ops/limits";

const ORG = "/api/v1/orgs/:orgSlug";

type Of = (room: Room) => string;
type Case =
  /** 채널의 것을 id 로 짚는다. open 이면 참여자는 200 으로 읽는다 */
  | { at: Of; body?: (room: Room) => object; open?: true }
  /** 짚지 않고 받는다 — 못 읽는 것이 섞이면 안 된다. shows 면 참여자에게는 들어 있다 */
  | { list: string; shows?: true }
  /** 채널의 것을 싣지도 받지도 않는다 */
  | { none: string };

const channel =
  (tail = ""): Of =>
  (r) =>
    `/channels/${r.channelId}${tail}`;
const session =
  (tail = ""): Of =>
  (r) =>
    `/conversations/${r.conversationId}${tail}`;
const item =
  (tail = ""): Of =>
  (r) =>
    `/board-items/${r.itemId}${tail}`;
const board =
  (tail = ""): Of =>
  (r) =>
    `/boards/${r.boardId}${tail}`;
const doc =
  (tail = ""): Of =>
  (r) =>
    `/documents/${r.documentId}${tail}`;
const some = uuid();
const CONNECTION = "연결과 러너의 관리 — 채널의 것을 싣지 않는다";
const AGENT = "에이전트의 설정 — 채널의 것을 싣지 않는다";
const MINE = "자기 것만";

const ROUTES: Record<string, Case> = {
  "GET /people": { list: "/people" },
  "PUT /profile/status": { none: MINE },
  "GET /local-token": { none: "소유자의 옛 로컬 토큰 — 채널의 것을 싣지 않는다" },
  "DELETE /local-token": { none: "소유자의 옛 로컬 토큰 — 채널의 것을 싣지 않는다" },
  "PUT /profile/avatar": { none: MINE },
  "DELETE /profile/avatar": { none: MINE },
  "GET /documents": { list: "/documents", shows: true },
  "POST /documents/from-message": {
    at: () => "/documents/from-message",
    body: (r) => ({ messageId: r.messageId }),
  },
  "POST /documents/from-attachment": {
    at: () => "/documents/from-attachment",
    body: (r) => ({ attachmentId: r.attachmentId }),
  },
  "GET /documents/:id": { at: doc(), open: true },
  "DELETE /documents/:id": { at: doc() },
  "GET /documents/:id/versions/:version/content": { at: doc("/versions/1/content"), open: true },
  "PUT /documents/:id/link": { at: doc("/link"), body: () => ({ version: 1, days: 7 }) },
  "DELETE /documents/:id/link": { at: doc("/link") },
  "POST /delegations/:id/gather-now": { at: (r) => `/delegations/${r.delegationId}/gather-now` },
  "GET /dms": { list: "/dms" },
  "POST /dms": { none: "에이전트를 짚는다" },
  "GET /directs": { list: "/directs" },
  "POST /directs": { none: "사람과 에이전트를 짚는다" },
  "GET /setup/status": { list: "/setup/status" },
  "GET /setup/runner-tokens": { list: "/setup/runner-tokens" },
  "POST /setup/runner-tokens": { none: CONNECTION },
  "POST /setup/runner-tokens/hide-inactive": { none: CONNECTION },
  "DELETE /setup/runner-tokens/:id": { none: CONNECTION },
  "POST /setup/runner-tokens/:id/hide": { none: CONNECTION },
  "POST /setup/runner-tokens/:id/reissue": { none: CONNECTION },
  "GET /search": { list: "/search?q=MARK", shows: true },
  "GET /search/titles": { list: "/search/titles?q=MARK", shows: true },
  "GET /home/approvals": { list: "/home/approvals", shows: true },
  "GET /home/conversations": { list: "/home/conversations", shows: true },
  "GET /sidebar": { list: "/sidebar" },
  "PUT /sidebar": {
    at: () => "/sidebar",
    body: (r) => ({ sections: [{ id: some, name: "묶음", collapsed: false, items: [r.channelId] }] }),
  },
  "GET /channels": { list: "/channels", shows: true },
  "POST /channels": { none: "새로 만든다" },
  "POST /channels/hide-inactive": { none: "아래 「모두 삭제」 시험이 따로 본다" },
  "GET /channels/:id": { at: channel(), open: true },
  "PATCH /channels/:id": { at: channel(), body: () => ({ name: "바꾼 이름" }) },
  "GET /channels/:id/visibility": { at: channel("/visibility"), open: true },
  "POST /channels/:id/visibility": {
    at: channel("/visibility"),
    body: () => ({ visibility: "public", name: "이름" }),
  },
  "GET /channels/marked": { list: "/channels/marked" },
  "GET /channels/abandoned": { list: "/channels/abandoned" },
  "DELETE /channels/abandoned/:id": { at: (r) => `/channels/abandoned/${r.channelId}` },
  "GET /channels/:id/session-layout": { at: channel("/session-layout"), open: true },
  "PUT /channels/:id/session-layout": {
    at: channel("/session-layout"),
    body: () => ({ pinned: [], groups: [] }),
  },
  "PUT /channels/:id/session-managers/:userId": { at: channel(`/session-managers/${some}`) },
  "DELETE /channels/:id/session-managers/:userId": { at: channel(`/session-managers/${some}`) },
  "GET /channels/:id/members": { at: channel("/members"), open: true },
  "POST /channels/:id/members": {
    at: channel("/members"),
    body: () => ({ memberType: "user", memberId: some }),
  },
  "PATCH /channels/:id/members/:memberId": { at: channel(`/members/${some}`), body: () => ({ aliases: [] }) },
  "DELETE /channels/:id/members/:memberId": { at: channel(`/members/${some}`) },
  "POST /channels/:id/archive": { at: channel("/archive") },
  "GET /channels/:id/agent-commands": { at: channel("/agent-commands"), open: true },
  "GET /channels/:id/agent-ceilings": { at: channel("/agent-ceilings"), open: true },
  "POST /channels/:id/unarchive": { at: channel("/unarchive") },
  "POST /channels/:id/hide": { at: channel("/hide") },
  "GET /channels/:id/conversations": { at: channel("/conversations"), open: true },
  "POST /channels/:id/conversations/hide-inactive": { at: channel("/conversations/hide-inactive") },
  "GET /channels/:id/board": { at: channel("/board"), open: true },
  "POST /channels/:id/board": { at: channel("/board") },
  "GET /channels/:id/runs": { at: channel("/runs"), open: true },
  "GET /conversations/:id": { at: session(), open: true },
  "PATCH /conversations/:id": { at: session(), body: () => ({ title: "바꾼 제목" }) },
  "GET /conversations/:id/agent-commands": { at: session("/agent-commands"), open: true },
  "GET /conversations/:id/agent-settings": { at: session("/agent-settings"), open: true },
  "PATCH /conversations/:id/agent-settings/:agentId": {
    at: session(`/agent-settings/${some}`),
    body: () => ({ model: null }),
  },
  "GET /conversations/:id/agents": { at: session("/agents"), open: true },
  "POST /conversations/:id/agents": { at: session("/agents"), body: () => ({ agentId: some }) },
  "DELETE /conversations/:id/agents/:agentId": { at: session(`/agents/${some}`) },
  "GET /conversations/:id/messages": { at: session("/messages"), open: true },
  "GET /conversations/:id/threads/:rootId/messages": {
    at: (r) => `/conversations/${r.conversationId}/threads/${r.messageId}/messages`,
    open: true,
  },
  "POST /conversations/:id/hide": { at: session("/hide") },
  "POST /conversations/:id/subsessions": {
    at: session("/subsessions"),
    body: () => ({ targets: [{ agentId: some, brief: "할 일" }] }),
  },
  "POST /conversations/:id/close-subsession": { at: session("/close-subsession"), body: () => ({}) },
  "GET /connections": { list: "/connections" },
  "GET /agents": { list: "/agents" },
  "POST /agents": { none: AGENT },
  "POST /agents/hide-inactive": { none: AGENT },
  "GET /agents/discover": { none: CONNECTION },
  "PATCH /agents/:id": { none: AGENT },
  "DELETE /agents/:id": { none: AGENT },
  "POST /agents/:id/restore": { none: AGENT },
  "POST /agents/:id/hide": { none: AGENT },
  "PUT /agents/:id/gateway": { none: AGENT },
  "POST /agents/:id/models/refresh": { none: AGENT },
  "PUT /agents/:id/avatar": { none: AGENT },
  "DELETE /agents/:id/avatar": { none: AGENT },
  "GET /adapter/status": { list: "/adapter/status" },
  "GET /automations": { list: "/automations", shows: true },
  "POST /automations": {
    at: () => "/automations",
    body: (r) => ({
      name: "새 자동화",
      channelId: r.channelId,
      kind: "schedule",
      bodyMd: "글",
      enabled: true,
      schedule: { repeat: "hourly", minute: 0 },
    }),
  },
  "PATCH /automations/:id": { at: (r) => `/automations/${r.automationId}`, body: () => ({ enabled: false }) },
  "DELETE /automations/:id": { at: (r) => `/automations/${r.automationId}` },
  "POST /automations/:id/token": { at: (r) => `/automations/${r.automationId}/token` },
  "POST /automations/:id/run": { at: (r) => `/automations/${r.automationId}/run` },
  "POST /attachments": { at: (r) => `/attachments?channelId=${r.channelId}` },
  "GET /attachments": { list: "/attachments", shows: true },
  "GET /attachments/:id": { at: (r) => `/attachments/${r.attachmentId}`, open: true },
  "GET /avatars/:file": { none: "아바타 파일" },
  "GET /messages/:id": { at: (r) => `/messages/${r.messageId}`, open: true },
  "PATCH /messages/:id": { at: (r) => `/messages/${r.messageId}`, body: () => ({ bodyMd: "고친 글" }) },
  "DELETE /messages/:id": { at: (r) => `/messages/${r.messageId}` },
  "DELETE /messages/:id/interactions/:interactionId": {
    at: (r) => `/messages/${r.cardMessageId}/interactions/${r.interactionId}`,
  },
  "PATCH /boards/:id": { at: board(), body: () => ({ selfAdd: "off" }) },
  "GET /boards/:id/settings": { at: board("/settings") },
  "POST /boards/:id/projects": {
    at: board("/projects"),
    body: () => ({ projectId: some, includePrs: false }),
  },
  "DELETE /boards/:id/projects/:linkId": { at: board(`/projects/${some}`) },
  "POST /boards/:id/refresh": { at: board("/refresh"), body: () => ({}) },
  "GET /boards/:id/items": { at: board("/items?group=planned"), open: true },
  "POST /boards/:id/items": { at: board("/items"), body: () => ({ title: "새 항목" }) },
  "GET /board-items/overview": { list: "/board-items/overview", shows: true },
  "GET /board-items/overview/:group": { list: "/board-items/overview/mine", shows: true },
  "GET /board-items/my-turn": { list: "/board-items/my-turn" },
  "GET /board-items/:id": { at: item(), open: true },
  "PATCH /board-items/:id": { at: item(), body: () => ({ contentVersion: 1, title: "바꾼 항목" }) },
  "GET /board-items/:id/brief": { at: item("/brief"), open: true },
  "POST /board-items/:id/start": { at: item("/start"), body: () => ({ agentId: some, contentVersion: 1 }) },
  "POST /board-items/:id/close": {
    at: item("/close"),
    body: () => ({ version: 1, status: "done", text: "끝" }),
  },
  "POST /board-items/:id/comments": { at: item("/comments"), body: () => ({ text: "댓글" }) },
  "POST /board-items/:id/tree/refresh": { at: item("/tree/refresh") },
  "POST /board-items/:id/tree/remove": { at: item("/tree/remove"), body: () => ({ ignoredKey: null }) },
  "POST /board-items/:id/reopen": { at: item("/reopen"), body: () => ({ version: 1 }) },
  "POST /board-items/:id/read": { at: item("/read"), body: () => ({ seq: 1 }) },
  "POST /board-items/:id/wait": { at: item("/wait"), body: () => ({ version: 1, waitingOn: "답" }) },
  "POST /board-items/:id/accept": { at: item("/accept"), body: () => ({ version: 1 }) },
  "POST /board-items/:id/links": { at: item("/links"), body: () => ({ url: "https://x.example/" }) },
  "DELETE /board-items/:id/links/:linkId": { at: item(`/links/${some}`) },
  "POST /board-questions/:id/answer": {
    at: (r) => `/board-questions/${r.questionId}/answer`,
    body: () => ({ answers: [{ questionId: "q1", optionId: "a" }] }),
  },
  "POST /board-questions/:id/resend": { at: (r) => `/board-questions/${r.questionId}/resend` },
  "GET /runners": { list: "/runners" },
  "POST /runners/:id/models/refresh": { none: CONNECTION },
  "POST /runners/:id/update": { none: CONNECTION },
  "DELETE /runners/:id/update-queue": { none: CONNECTION },
  "POST /runners/:id/restart": { none: CONNECTION },
  "GET /runners/:id/fs": { none: CONNECTION },
  "GET /runners/:id/projects": { none: CONNECTION },
  "POST /runners/:id/projects": { none: CONNECTION },
  "POST /runners/:id/projects/hide-inactive": { none: CONNECTION },
  "POST /runners/:id/path-check": { none: CONNECTION },
  "GET /runners/:id/settings": { none: CONNECTION },
  "PUT /runners/:id/settings": { none: CONNECTION },
  "PATCH /runner-projects/:id": { none: CONNECTION },
  "POST /runner-projects/:id/worktrees": { none: CONNECTION },
  "POST /runner-projects/:id/archive": { none: CONNECTION },
  "POST /runner-projects/:id/hide": { none: CONNECTION },
  "POST /runner-projects/:id/relocate": { none: CONNECTION },
  "POST /runner-projects/:id/check": { none: CONNECTION },
  "POST /runner-projects/:id/move": { none: CONNECTION },
  "GET /runs/:id": { at: (r) => `/runs/${r.runId}`, open: true },
  "GET /runs/:id/events": { at: (r) => `/runs/${r.runId}/events`, open: true },
  "GET /unread": { list: "/unread", shows: true },
  "GET /updates": { list: "/updates" },
  "POST /updates": { none: CONNECTION },
  "POST /updates/resume": { none: CONNECTION },
  "DELETE /updates/:kind/:id": { none: CONNECTION },
  "GET /gateways": { list: "/gateways" },
  "POST /gateways": { none: CONNECTION },
  "PATCH /gateways/:id": { none: CONNECTION },
  "DELETE /gateways/:id": { none: CONNECTION },
  "POST /gateways/:id/approve": { none: CONNECTION },
  "GET /gateways/:id/update": { none: CONNECTION },
  "POST /gateways/:id/update": { none: CONNECTION },
  "GET /gateways/:id/bridge-tokens": { none: CONNECTION },
  "POST /gateways/:id/bridge-tokens": { none: CONNECTION },
  "POST /gateways/:id/bridge-tokens/hide-inactive": { none: CONNECTION },
  "DELETE /gateways/:id/bridge-tokens/:tokenId": { none: CONNECTION },
  "POST /gateways/:id/bridge-tokens/:tokenId/hide": { none: CONNECTION },
  "GET /ops/status": { list: "/ops/status" },
  "PATCH /ops/settings": { none: "운영 설정" },
  "GET /ops/runs": { list: "/ops/runs?days=7" },
  "GET /ops/events": { list: "/ops/events" },
  "POST /ops/events/ack": { none: "운영 이벤트의 확인" },
};

/** 조직 주소가 아닌 것 */
const OUTSIDE: Record<string, string> = {
  "GET /p/:token": "링크로 공개한 문서 — 주소를 가진 누구나",
  "GET /p/:token/print": "위와 같다",
  "GET /p/:token/content": "위와 같다",
  "GET /mcp": "405",
  "DELETE /mcp": "405",
  "POST /mcp": "도구마다 아래 표가 본다",
  "POST /bridge/attachments": "플러그인의 토큰 — 열린 실행의 것만",
  "GET /bridge/attachments/:id": "위와 같다",
  "POST /runner/attachments": "러너의 토큰 — 열린 실행의 것만",
  "GET /runner/attachments/:id": "위와 같다",
  "POST /hooks/:token": "자동화의 웹훅 — 넣기만 한다",
  "GET /api/config": "서버의 기능",
  "GET /llms.txt": "설치 안내",
  "GET /ready": "상태",
  "GET /health": "상태",
  "GET /healthz": "상태",
  // 없는 조직 주소의 404(http/org-scope.ts) — 등록 목록이 앞의 주소를 떼고 보여 준다
  ...Object.fromEntries(
    ["GET", "POST", "PUT", "PATCH", "DELETE", "QUERY", "TRACE"].map((m) => [`${m} *`, "없는 주소"]),
  ),
  // 로그인 패키지의 주소. 하나씩 적는다 — 패키지를 올렸는데 주소가 늘었으면 무엇을 여는지 보고 더한다
  ...Object.fromEntries(
    [
      "GET session",
      "GET security",
      "POST setup",
      "POST setup/check",
      "POST sign-in",
      "POST sign-in/second-factor",
      "POST sign-out",
      "POST change-password",
      "POST confirm",
      "POST recover",
      "POST recover/check",
      "POST recovery-codes",
      "POST totp",
      "POST totp/setup",
      "POST totp/remove",
      "POST passkeys",
      "POST passkeys/options",
      "POST passkeys/remove",
      "POST passkeys/sign-in",
      "POST passkeys/sign-in/options",
      "POST app-sign-in/start",
      "POST app-sign-in/options",
      "POST app-sign-in/approve",
      "POST app-sign-in/finish",
    ].map((r) => [r.replace(" ", " /api/auth/"), "사람의 로그인 — 채널의 것을 싣지 않는다"]),
  ),
};
/** 조직이 없는 `/api/v1` 주소 — 로그인한 사람 자신과 설치의 것 */
const ACCOUNT = /^\w+ \/api\/v1\/(auth|me|invites|members|push|setup|workspace|ops)(\/|$)/;

type ToolArgs = (room: Room) => object;
/** 바깥 도구 — `null` 은 채널을 짚지 않는 것 */
const TOOLS: Record<string, ToolArgs | null> = {
  list_channels: () => ({}),
  get_channel: (r) => ({ channelId: r.channelId }),
  list_agents: null,
  list_people: null,
  search_messages: (r) => ({ q: r.mark }),
  list_conversations: (r) => ({ channelId: r.channelId }),
  read_messages: (r) => ({ conversationId: r.conversationId }),
  get_run: (r) => ({ runId: r.runId }),
  ops_status: null,
  create_channel: null,
  update_channel: (r) => ({ channelId: r.channelId, name: "바꾼 이름" }),
  set_channel_prompt: (r) => ({ channelId: r.channelId, prompt: "바꾼 지시" }),
  add_channel_agent: (r) => ({ channelId: r.channelId, agentId: some }),
  remove_channel_agent: (r) => ({ channelId: r.channelId, agentId: some }),
  update_channel_agent: (r) => ({ channelId: r.channelId, agentId: some, aliases: [] }),
  set_relay_policy: (r) => ({ channelId: r.channelId, relayPolicy: { maxRelayTurns: 1, allowPairs: "all" } }),
  set_channel_run_limit: (r) => ({ channelId: r.channelId, dailyRunLimit: 1 }),
  archive_channel: (r) => ({ channelId: r.channelId }),
  unarchive_channel: (r) => ({ channelId: r.channelId }),
  discover_agents: null,
  register_agent: null,
  update_agent: null,
  set_agent_enabled: null,
  archive_agent: null,
  // 채널 안 에이전트만 — 바깥에서는 없는 도구다
  open_subsessions: null,
  close_subsession: null,
  publish_document: (r) => ({
    conversationId: r.conversationId,
    title: "문서",
    format: "markdown",
    content: "글",
  }),
  read_document: (r) => ({ documentId: r.documentId }),
  list_board_items: (r) => ({ channelId: r.channelId }),
  get_board_item: (r) => ({ itemId: r.itemId }),
  create_board_items: (r) => ({ channelId: r.channelId, items: [{ title: "항목" }] }),
  update_board_item: (r) => ({ itemId: r.itemId, action: "comment", text: "글" }),
};

describe("참여자만 읽는 채널 — 주소와 도구", () => {
  let app: App;
  let secret: Room;
  let ghost: Room;
  let outsiders: Record<string, User>;
  let insiders: Record<string, User>;

  beforeAll(async () => {
    const many = 100_000;
    app = await bootTestApp(
      {},
      { limits: { ...LIMITS, restPerMin: many, controlPerMin: many, controlWritePerMin: many } },
    );
    const owner = { id: app.ownerUserId, token: (await login(app)).token };
    const mia = await userWithRole(app, "mia", "member");
    const kai = await userWithRole(app, "kai", "admin");
    const rem = await userWithRole(app, "rem", "admin");
    outsiders = {
      소유자: owner,
      "참여하지 않은 관리자": await userWithRole(app, "ada", "admin"),
      "참여하지 않은 멤버": await userWithRole(app, "jun", "member"),
      "내보낸 관리자": rem,
    };
    insiders = { 만든사람: mia, "참여한 관리자": kai };
    const agent = await newAgent(app, "scribe");
    secret = await seedRoom(app, {
      mark: "비밀표시가나다",
      creator: mia,
      people: [kai, rem],
      agentId: agent.id,
      admin: kai,
    });
    ghost = ghostOf(secret);
    await removeSeat(app, secret.channelId, rem.id);
    await makePrivate(app, secret.channelId);
  }, 60_000);
  afterAll(async () => app.close());

  const send = async (
    as: User,
    method: string,
    path: string,
    body?: object,
    prefix = "/api/v1/orgs/default",
  ) =>
    app.fastify.inject({
      method: method as "GET",
      url: `${prefix}${path.replace("MARK", encodeURIComponent(secret.mark))}`,
      headers: bearer(as),
      ...(body === undefined ? {} : { payload: body }),
    });

  it("등록된 주소가 모두 표에 있다", () => {
    const all = routesOf(app.fastify);
    const org = all.filter((r) => r.includes(`${ORG}/`)).map((r) => r.replace(ORG, ""));
    expect(org.length).toBeGreaterThan(140);
    expect(org.filter((r) => !r.endsWith("/*")).sort()).toEqual(Object.keys(ROUTES).sort());
    // 옛 주소는 같은 처리기다. 남는 것은 로그인한 사람 자신의 것이거나 바깥의 것이다
    const legacy = new Set(org.map((r) => r.replace(" ", " /api/v1")));
    const rest = all.filter((r) => !r.includes(ORG) && !legacy.has(r) && !ACCOUNT.test(r));
    expect(rest.sort()).toEqual(Object.keys(OUTSIDE).sort());
  });

  for (const [route, spec] of Object.entries(ROUTES)) {
    const [method] = route.split(" ") as [string];
    if ("at" in spec)
      it(`${route} — 못 읽는 사람에게는 없는 것과 같다`, async () => {
        const seen: number[] = [];
        for (const [who, user] of Object.entries(outsiders)) {
          const real = await send(user, method, spec.at(secret), spec.body?.(secret));
          const none = await send(user, method, spec.at(ghost), spec.body?.(ghost));
          expect(real.statusCode, `${who} ${real.body}`).toBe(none.statusCode);
          expect(blurred(real.body, secret), who).toBe(blurred(none.body, ghost));
          expect(leaks(real.body, { ...secret, ...onlyMark(secret) }), who).toEqual([]);
          seen.push(real.statusCode);
        }
        // 400 이나 403 만으로는 판정까지 갔는지 모른다
        if (route !== "PUT /sidebar") expect(seen).toContain(404);
        if (spec.open)
          for (const [who, user] of Object.entries(insiders))
            expect((await send(user, method, spec.at(secret))).statusCode, who).toBe(200);
      });
    if ("list" in spec)
      it(`${route} — 못 읽는 채널의 것이 섞이지 않는다`, async () => {
        for (const [who, user] of Object.entries(outsiders)) {
          const { body } = await send(user, method, spec.list);
          expect(leaks(spec.list.includes("MARK") ? withoutQuery(body, secret) : body, secret), who).toEqual(
            [],
          );
        }
        if (spec.shows) {
          const user = route === "GET /automations" ? insiders["참여한 관리자"]! : insiders["만든사람"]!;
          const { statusCode, body } = await send(user, method, spec.list);
          expect(statusCode, body).toBe(200);
          expect(leaks(body, secret).length, body).toBeGreaterThan(0);
        }
      });
  }

  it("옛 주소도 같다", async () => {
    for (const [route, spec] of Object.entries(ROUTES)) {
      if (!route.startsWith("GET ") || !("at" in spec)) continue;
      const real = await send(outsiders["소유자"]!, "GET", spec.at(secret), undefined, "/api/v1");
      expect([404], route).toContain(real.statusCode);
    }
  });

  it("보관한 채널도 같다 — 목록과 「모두 삭제」 에 섞이지 않는다", async () => {
    await app.db.update(channels).set({ archivedAt: new Date() }).where(eq(channels.id, secret.channelId));
    try {
      const owner = outsiders["소유자"]!;
      expect(leaks((await send(owner, "GET", "/channels?archived=1")).body, secret)).toEqual([]);
      expect((await send(owner, "GET", `/channels/${secret.channelId}`)).statusCode).toBe(404);
      expect((await send(owner, "POST", "/channels/hide-inactive")).json()).toEqual({ hidden: 0 });
      const mine = await send(insiders["만든사람"]!, "GET", "/channels?archived=1");
      expect(leaks(mine.body, secret)).toContain("channelId");
    } finally {
      await app.db
        .update(channels)
        .set({ archivedAt: null, hiddenAt: null })
        .where(eq(channels.id, secret.channelId));
    }
  });

  it("참여자에게는 옛 화면도 아는 모양으로 나간다", async () => {
    const mia = insiders["만든사람"]!;
    const { channel: got } = (await send(mia, "GET", `/channels/${secret.channelId}`)).json();
    expect(got).toMatchObject({ kind: "channel", visibility: "private" });
    const { channels: list } = (await send(mia, "GET", "/channels")).json();
    expect(list.find((c: { id: string }) => c.id === secret.channelId)).toMatchObject({
      kind: "channel",
      visibility: "private",
    });
    expect((await send(mia, "GET", `/messages/${secret.messageId}`)).json()).toMatchObject({
      channelKind: "channel",
    });
  });

  it("공개 범위를 고쳐 열 수 없다", async () => {
    const res = await send(insiders["참여한 관리자"]!, "PATCH", `/channels/${secret.channelId}`, {
      visibility: "public",
    });
    expect(res.statusCode).toBe(400);
    expect((await send(outsiders["소유자"]!, "GET", `/channels/${secret.channelId}`)).statusCode).toBe(404);
  });

  it("바깥 도구가 모두 표에 있다", () => {
    const names = [...CONTROL_TOOLS, ...EXTERNAL_CONTROL_TOOLS].map((t) => t.name);
    expect(names.sort()).toEqual(Object.keys(TOOLS).sort());
  });

  for (const [tool, args] of Object.entries(TOOLS)) {
    if (args === null) continue;
    it(`도구 ${tool} — 못 읽는 사람의 토큰에는 없는 것과 같다`, async () => {
      for (const [who, user] of Object.entries(outsiders)) {
        const real = JSON.stringify(await app.control.call(pat(user.id), tool, args(secret)));
        const none = JSON.stringify(await app.control.call(pat(user.id), tool, args(ghost)));
        expect(blurred(real, secret), who).toBe(blurred(none, ghost));
        if (!["list_channels", "search_messages"].includes(tool))
          expect(real, who).toMatch(/NOT_FOUND|FORBIDDEN/);
      }
      const owner = await app.control.call(pat(outsiders["소유자"]!.id), tool, args(secret));
      if (!["list_channels", "search_messages"].includes(tool))
        expect(owner).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    });
  }
});

/** 자기가 보낸 id 가 돌아오는 것은 새는 것이 아니다 — 글만 본다 */
const onlyMark = (room: Room): Room =>
  Object.fromEntries(Object.keys(room).map((k) => [k, k === "mark" ? room.mark : "\0"])) as Room;
const withoutQuery = (body: string, room: Room): string => body.replaceAll(`"q":"${room.mark}"`, "");
