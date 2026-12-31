/**
 * 앱의 러너 설정(러너 설정 앱 스펙) — 서버 저장(seed·다듬기·저장 충돌)과 REST(GET·PUT 권한·검증). 러너 소켓 배선은 아래 「배선」 절
 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  appMcpCeilingOf,
  DEFAULT_RUNNER_SETTINGS,
  type RunnerCeilingView,
  type RunnerHello,
  RUNNER_PROTOCOL,
  RunnerHelloResult,
  type RunnerPathCheck,
  type RunnerPathCheckResult,
  type RunnerProjectCheckResult,
  type RunnerSettings,
  type RunnerSettingsApply,
  type RunnerSettingsReport,
  type RunnerSettingsRootStatus,
  type RunnerSummary,
} from "@dodok/shared";
import { io, type Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import {
  getRunnerCeilingView,
  getRunnerSettings,
  reconcileRunnerSettings,
  saveRunnerSettings,
  seedRunnerSettings,
} from "../src/modules/runners/settings";
import { addMember, createChannel } from "../src/modules/channels/service";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { insertRunnerToken, seedConversation } from "./helpers/seed";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 20_000 });

/**
 * 사용자 맥 모양의 옛 설정 파일 러너 — 루트 둘, claude 상한 acceptEdits·도구 상한, 둘러보기 끔, 앱 MCP all. 옛 모양 파일은 전부
 * 천장이라 appSettingsCeiling 을 싣는다
 */
const LEGACY_HELLO: RunnerHello = {
  runnerProtocol: RUNNER_PROTOCOL,
  runnerVersion: "0.9.0",
  sdkVersion: "0.3.283",
  bundleSha256: null,
  capabilities: ["threads", "appSettings", "appSettingsCeiling"],
  roots: [
    { id: "src", label: "내 저장소들" },
    { id: "work", label: "회사" },
  ],
  browse: false,
  programs: [
    {
      program: "claude",
      available: true,
      auth: "ok",
      capabilities: [],
      ceiling: {
        maxPermissionMode: "acceptEdits",
        allowedToolsCeiling: ["Read", "Grep"],
        appMcp: "all",
        appMcpCommands: null,
        allowOutsideWorkdir: true,
      },
    },
  ],
};

const report = (over: Partial<RunnerSettingsReport> = {}): RunnerSettingsReport => ({
  version: 1,
  hasCeiling: true,
  roots: [],
  clipped: [],
  ceiling: null,
  ...over,
});

describe("러너 설정 저장소", () => {
  let app: App;
  let editorId: string;
  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()] });
    editorId = (await userWithRole(app, "ed", "admin")).id;
  });
  afterAll(async () => {
    await app.close();
  });
  const runner = async () => insertRunnerToken(app.db, app.workspaceId);

  it("seed 가 hello 의 루트(천장 루트 그대로)·프로그램 상한·둘러보기·앱 MCP 를 옮기고, 있으면 그대로 둔다", async () => {
    const id = await runner();
    const seeded = await seedRunnerSettings(app.db, id, LEGACY_HELLO);
    expect(seeded).toEqual({
      version: 1,
      settings: {
        roots: [
          { id: "src", label: "내 저장소들", source: { kind: "ceiling", ceilingRootId: "src", relPath: "" } },
          { id: "work", label: "회사", source: { kind: "ceiling", ceilingRootId: "work", relPath: "" } },
        ],
        maxConcurrentRuns: 3,
        browse: false,
        appMcp: "all",
        appMcpCommands: null,
        programs: {
          claude: {
            enabled: true,
            maxPermissionMode: "acceptEdits",
            disallowedTools: [],
            allowedToolsCeiling: ["Read", "Grep"],
            allowOutsideWorkdir: true,
          },
        },
      },
    });
    // 두 번째 hello(루트가 달라도)는 seed 하지 않는다 — 천장 루트를 따라 넣는 것은 보고(reconcile)의 몫
    expect(await seedRunnerSettings(app.db, id, { ...LEGACY_HELLO, roots: [] })).toEqual(seeded);
  });

  it("seed without ceiling capability uses safe defaults", async () => {
    // 천장 없는 러너의 hello 루트·상한은 캐시(앱 설정)의 실효값 — 행이 없는 서버(예: 이 기능 전 백업 복원)가 천장으로 오인하면 루트가
    // 전부 「루트 없음」인 ceiling 모양이 되고 넓힌 상한이 첫 값이 된다
    const id = await runner();
    const hello: RunnerHello = { ...LEGACY_HELLO, capabilities: ["threads", "appSettings"] };
    expect(await seedRunnerSettings(app.db, id, hello)).toEqual({
      version: 1,
      settings: DEFAULT_RUNNER_SETTINGS,
    });
    expect(await getRunnerCeilingView(app.db, id)).toBeNull();
    // 본 천장 루트도 없다 — 나중에 천장이 생기면 그 루트를 처음 보는 것으로 따라 넣는다
    const next = await reconcileRunnerSettings(
      app.db,
      id,
      report({ ceiling: { roots: [{ id: "src", label: "s" }] } }),
    );
    expect(next?.settings.roots.map((r) => r.id)).toEqual(["src"]);
    expect(await getRunnerCeilingView(app.db, id)).toEqual({ roots: [{ id: "src", label: "s" }] });
  });

  it("보고마다 천장 보기를 적고, 천장이 사라지면 지운다", async () => {
    const id = await runner();
    await seedRunnerSettings(app.db, id, LEGACY_HELLO);
    expect(await getRunnerCeilingView(app.db, id)).toEqual({ roots: LEGACY_HELLO.roots });
    const view: RunnerCeilingView = { roots: LEGACY_HELLO.roots, browse: false };
    await reconcileRunnerSettings(app.db, id, report({ ceiling: view }));
    expect(await getRunnerCeilingView(app.db, id)).toEqual(view);
    expect(
      await reconcileRunnerSettings(app.db, id, report({ hasCeiling: false, ceiling: null })),
    ).toBeNull();
    expect(await getRunnerCeilingView(app.db, id)).toBeNull();
  });

  it("사람이 고치지 않은 첫 값은 첫 보고의 천장 보기로 맞춘다 — 금지 도구·동시 실행 수·켤 수 있는 프로그램까지", async () => {
    const id = await runner();
    await seedRunnerSettings(app.db, id, {
      ...LEGACY_HELLO,
      programs: [
        ...LEGACY_HELLO.programs,
        { ...LEGACY_HELLO.programs[0]!, program: "codex", available: false },
      ],
    });
    const ceiling: RunnerCeilingView = {
      roots: [
        { id: "src", label: "내 저장소들" },
        { id: "work", label: "회사" },
      ],
      maxConcurrentRuns: 5,
      browse: false,
      appMcp: "all",
      programs: {
        claude: {
          maxPermissionMode: "acceptEdits",
          disallowedTools: ["WebFetch"],
          allowedToolsCeiling: ["Read", "Grep"],
          allowOutsideWorkdir: true,
        },
      },
    };
    const next = await reconcileRunnerSettings(app.db, id, report({ ceiling }));
    expect(next?.version).toBe(2);
    expect(next?.settings.maxConcurrentRuns).toBe(5);
    expect(next?.settings.programs.claude?.disallowedTools).toEqual(["WebFetch"]);
    // 천장 programs 에 없는 프로그램은 끈다(켤 수 없다)
    expect(next?.settings.programs.codex?.enabled).toBe(false);
    // 같은 보고를 다시 받으면 바뀐 것이 없다
    expect(await reconcileRunnerSettings(app.db, id, report({ ceiling }))).toBeNull();
    // 천장이 없는 러너의 보고는 아무것도 바꾸지 않는다
    expect(await reconcileRunnerSettings(app.db, id, report({ hasCeiling: false }))).toBeNull();
  });

  it("사람이 저장한 설정은 보고가 와도 새 천장 루트만 더한다(지우지 않는다)", async () => {
    const id = await runner();
    await seedRunnerSettings(app.db, id, LEGACY_HELLO);
    const mine: RunnerSettings = {
      ...(await getRunnerSettings(app.db, id))!.settings,
      roots: [
        { id: "src", label: "내 저장소들", source: { kind: "ceiling", ceilingRootId: "src", relPath: "a" } },
      ],
      maxConcurrentRuns: 2,
    };
    expect((await saveRunnerSettings(app.db, id, mine, editorId, 1)).version).toBe(2);
    const next = await reconcileRunnerSettings(
      app.db,
      id,
      report({
        ceiling: {
          roots: [
            { id: "src", label: "내 저장소들" },
            { id: "new", label: "새 천장" },
          ],
          maxConcurrentRuns: 8,
        },
      }),
    );
    expect(next?.version).toBe(3);
    expect(next?.settings.maxConcurrentRuns).toBe(2);
    expect(next?.settings.roots).toEqual([
      mine.roots[0],
      { id: "new", label: "새 천장", source: { kind: "ceiling", ceilingRootId: "new", relPath: "" } },
    ]);
  });

  it("deleted ceiling root is not re-added", async () => {
    const id = await runner();
    await seedRunnerSettings(app.db, id, LEGACY_HELLO);
    const ceiling: RunnerCeilingView = {
      roots: [
        { id: "src", label: "내 저장소들" },
        { id: "work", label: "회사" },
      ],
    };
    // 사람이 천장 루트 work 를 지우고, src 는 다른 id 항목(relPath)으로 가리키게 저장했다
    const mine: RunnerSettings = {
      ...(await getRunnerSettings(app.db, id))!.settings,
      roots: [{ id: "x", label: "하위", source: { kind: "ceiling", ceilingRootId: "src", relPath: "a" } }],
    };
    const saved = await saveRunnerSettings(app.db, id, mine, editorId, 1);
    // PUT 의 push 답 보고 — 이미 본 천장 루트(src·work)는 다시 넣지 않는다
    expect(await reconcileRunnerSettings(app.db, id, report({ version: saved.version, ceiling }))).toBeNull();
    expect(await getRunnerSettings(app.db, id)).toEqual(saved);
  });

  it("newly added ceiling root on the machine is added once", async () => {
    const id = await runner();
    await seedRunnerSettings(app.db, id, LEGACY_HELLO);
    const mine: RunnerSettings = { ...(await getRunnerSettings(app.db, id))!.settings, roots: [] };
    expect((await saveRunnerSettings(app.db, id, mine, editorId, 1)).version).toBe(2);
    const ceiling: RunnerCeilingView = {
      roots: [
        { id: "src", label: "내 저장소들" },
        { id: "work", label: "회사" },
        { id: "new", label: "새 천장" },
      ],
    };
    const next = await reconcileRunnerSettings(app.db, id, report({ ceiling }));
    expect(next?.version).toBe(3);
    expect(next?.settings.roots).toEqual([
      { id: "new", label: "새 천장", source: { kind: "ceiling", ceilingRootId: "new", relPath: "" } },
    ]);
    // 사람이 그것도 지우면 다시 들어오지 않는다
    const cleared = await saveRunnerSettings(app.db, id, { ...next!.settings, roots: [] }, editorId, 3);
    expect(await reconcileRunnerSettings(app.db, id, report({ ceiling }))).toBeNull();
    expect(await getRunnerSettings(app.db, id)).toEqual(cleared);
  });
});

describe("REST /api/v1/runners/:id/settings", () => {
  let app: App;
  let owner: { authorization: string };
  let admin: { authorization: string };
  let member: { authorization: string; id: string };
  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], runnerAdapter: true });
    owner = (await login(app)).headers;
    admin = { authorization: `Bearer ${(await userWithRole(app, "ada", "admin")).token}` };
    const mo = await userWithRole(app, "mo", "member");
    member = { authorization: `Bearer ${mo.token}`, id: mo.id };
  });
  afterAll(async () => {
    await app.close();
  });
  const get = (headers: object, id: string) =>
    app.fastify.inject({ method: "GET", url: `/api/v1/runners/${id}/settings`, headers: { ...headers } });
  const put = (headers: object, id: string, payload: object) =>
    app.fastify.inject({
      method: "PUT",
      url: `/api/v1/runners/${id}/settings`,
      headers: { ...headers },
      payload,
    });

  it("설정이 없으면 version 0 과 새 러너의 첫 값 — 꺼진 러너라 report 는 null, supported 는 false", async () => {
    const id = await insertRunnerToken(app.db, app.workspaceId);
    const res = await get(owner, id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      version: 0,
      settings: DEFAULT_RUNNER_SETTINGS,
      report: null,
      ceiling: null,
      supported: false,
      connected: false,
    });
  });

  it("PUT — 저장하면 version+1, 새 루트는 서버가 id 를 짓고 기존 id 는 그대로, 본 버전이 다르면 409", async () => {
    const id = await insertRunnerToken(app.db, app.workspaceId);
    const first = await put(admin, id, {
      baseVersion: 0,
      settings: {
        ...DEFAULT_RUNNER_SETTINGS,
        roots: [{ id: "new-1", label: "홈", source: { kind: "path", path: "~/code" } }],
      },
    });
    expect(first.statusCode, first.body).toBe(200);
    const saved = first.json() as { version: number; settings: RunnerSettings; supported: boolean };
    expect(saved.version).toBe(1);
    expect(saved.supported).toBe(true);
    const rootId = saved.settings.roots[0]!.id;
    expect(rootId).toMatch(/^r-[0-9a-f]{8}$/);

    const second = await put(admin, id, {
      baseVersion: 1,
      settings: {
        ...saved.settings,
        roots: [
          { ...saved.settings.roots[0]!, label: "홈 코드" },
          { id: "new-2", label: "다른", source: { kind: "path", path: "/srv/x" } },
        ],
      },
    });
    expect(second.statusCode, second.body).toBe(200);
    const roots = (second.json() as { settings: RunnerSettings }).settings.roots;
    expect(roots[0]).toEqual({ id: rootId, label: "홈 코드", source: { kind: "path", path: "~/code" } });
    expect(roots[1]!.id).not.toBe("new-2");
    expect(roots[1]!.id).not.toBe(rootId);

    const stale = await put(admin, id, { baseVersion: 1, settings: DEFAULT_RUNNER_SETTINGS });
    expect(stale.statusCode, stale.body).toBe(409);
    expect((stale.json() as { code: string }).code).toBe("CONFLICT");
    expect((await getRunnerSettings(app.db, id))?.version).toBe(2);
  });

  it("offline runner with ceiling roots rejects path-shaped roots", async () => {
    // 천장 루트를 둔 러너가 꺼져 있다 — report 는 없지만 마지막으로 알린 천장 보기가 남아 화면이 천장 루트 고르기를 띄우고, 서버도
    // 새 경로 모양 루트(호스트 절대 경로)를 받지 않는다
    const id = await insertRunnerToken(app.db, app.workspaceId);
    await seedRunnerSettings(app.db, id, LEGACY_HELLO);
    const before = (await get(owner, id)).json() as {
      version: number;
      settings: RunnerSettings;
      report: unknown;
      ceiling: RunnerCeilingView | null;
      connected: boolean;
    };
    expect(before).toMatchObject({ report: null, connected: false, ceiling: { roots: LEGACY_HELLO.roots } });
    const pathRoot = { id: "new-1", label: "홈", source: { kind: "path", path: "/Users/me/code" } };
    const rejected = await put(owner, id, {
      baseVersion: before.version,
      settings: { ...before.settings, roots: [...before.settings.roots, pathRoot] },
    });
    expect(rejected.statusCode, rejected.body).toBe(400);
    expect(rejected.json()).toMatchObject({ code: "VALIDATION", details: { reason: "ceiling_roots" } });
    expect((await getRunnerSettings(app.db, id))?.settings.roots.map((r) => r.source.kind)).toEqual([
      "ceiling",
      "ceiling",
    ]);
    // 천장 루트 안의 하위 디렉터리는 받는다
    const sub = {
      id: "new-2",
      label: "앱",
      source: { kind: "ceiling", ceilingRootId: "src", relPath: "app" },
    };
    const ok = await put(owner, id, {
      baseVersion: before.version,
      settings: { ...before.settings, roots: [...before.settings.roots, sub] },
    });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it("천장 루트가 생기기 전에 저장한 경로 루트는 그대로 두고 저장할 수 있다", async () => {
    const id = await insertRunnerToken(app.db, app.workspaceId);
    const first = await put(owner, id, {
      baseVersion: 0,
      settings: {
        ...DEFAULT_RUNNER_SETTINGS,
        roots: [{ id: "x", label: "홈", source: { kind: "path", path: "~/code" } }],
      },
    });
    expect(first.statusCode, first.body).toBe(200);
    await reconcileRunnerSettings(app.db, id, report({ ceiling: { roots: [{ id: "src", label: "s" }] } }));
    const cur = (await getRunnerSettings(app.db, id))!;
    const keep = await put(owner, id, {
      baseVersion: cur.version,
      settings: { ...cur.settings, maxConcurrentRuns: 2 },
    });
    expect(keep.statusCode, keep.body).toBe(200);
    // 같은 id 의 경로를 바꾸는 것도 새 경로라 거절
    const moved = await put(owner, id, {
      baseVersion: cur.version + 1,
      settings: {
        ...cur.settings,
        roots: cur.settings.roots.map((r) =>
          r.source.kind === "path" ? { ...r, source: { kind: "path", path: "/etc" } } : r,
        ),
      },
    });
    expect(moved.statusCode, moved.body).toBe(400);
  });

  it("member 는 남의 러너를 보지도 고치지도 못하고(403), 없는 러너는 404", async () => {
    const id = await insertRunnerToken(app.db, app.workspaceId);
    expect((await get(member, id)).statusCode).toBe(403);
    expect((await put(member, id, { baseVersion: 0, settings: DEFAULT_RUNNER_SETTINGS })).statusCode).toBe(
      403,
    );
    expect((await get(owner, "0192f000-0000-7000-8000-00000000ffff")).statusCode).toBe(404);
  });

  it("잘못된 설정은 400 VALIDATION — 동시 실행 수 범위·루트 모양", async () => {
    const id = await insertRunnerToken(app.db, app.workspaceId);
    for (const settings of [
      { ...DEFAULT_RUNNER_SETTINGS, maxConcurrentRuns: 17 },
      { ...DEFAULT_RUNNER_SETTINGS, roots: [{ id: "x", label: "x", source: { kind: "path", path: "" } }] },
    ]) {
      const res = await put(owner, id, { baseVersion: 0, settings });
      expect(res.statusCode, res.body).toBe(400);
    }
    expect((await put(owner, id, { settings: DEFAULT_RUNNER_SETTINGS })).statusCode).toBe(400);
    expect(await getRunnerSettings(app.db, id)).toBeUndefined();
  });
});

/** 앱 설정을 받는 러너 흉내 — settings.apply 마다 report(apply) 로 답하고 path.check 는 pathCheck 로 */
type SettingsRunner = {
  socket: Socket;
  helloResult: RunnerHelloResult;
  applies: RunnerSettingsApply[];
  report: (apply: RunnerSettingsApply) => RunnerSettingsReport;
  pathCheck: (req: RunnerPathCheck) => RunnerPathCheckResult;
  close(): void;
};

async function settingsRunner(
  url: string,
  token: string,
  hello: RunnerHello,
  report: SettingsRunner["report"] = (apply) => ({
    version: apply.version,
    hasCeiling: false,
    roots: [],
    clipped: [],
    ceiling: null,
  }),
): Promise<SettingsRunner> {
  const socket = io(`${url}/runner`, {
    auth: { token },
    transports: ["websocket"],
    reconnection: false,
    forceNew: true,
  });
  const runner: Omit<SettingsRunner, "helloResult"> = {
    socket,
    applies: [],
    report,
    pathCheck: () => ({ ok: true }),
    close: () => void socket.disconnect(),
  };
  socket.on("settings.apply", (p: RunnerSettingsApply, ack: (r: RunnerSettingsReport) => void) => {
    runner.applies.push(p);
    ack(runner.report(p));
  });
  socket.on("path.check", (p: RunnerPathCheck, ack: (r: RunnerPathCheckResult) => void) =>
    ack(runner.pathCheck(p)),
  );
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("connect_error", reject);
  });
  const helloResult = RunnerHelloResult.parse(await socket.emitWithAck("hello", hello));
  return Object.assign(runner, { helloResult });
}

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`기다린 조건이 오지 않았다: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("배선 — hello 결과 settings·settings.apply·path.check(실제 러너 어댑터)", () => {
  let app: App;
  let owner: { authorization: string };
  const runners: SettingsRunner[] = [];
  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], runnerAdapter: true });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = (await login(app)).headers;
  });
  afterEach(() => {
    for (const r of runners.splice(0)) r.close();
  });
  afterAll(async () => {
    await app.close();
  });
  const issue = async () => {
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/setup/runner-tokens",
      headers: owner,
      payload: { label: `r${runners.length}-${Math.random().toString(36).slice(2, 8)}` },
    });
    expect(res.statusCode, res.body).toBe(201);
    const { token, record } = res.json() as { token: string; record: { id: string } };
    return { token, id: record.id };
  };
  const connect = async (token: string, hello: RunnerHello, report?: SettingsRunner["report"]) => {
    const r = await settingsRunner(app.url, token, hello, report);
    runners.push(r);
    return r;
  };
  const view = async (id: string) => {
    const res = await app.fastify.inject({
      method: "GET",
      url: `/api/v1/runners/${id}/settings`,
      headers: owner,
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as {
      version: number;
      settings: RunnerSettings;
      report: RunnerSettingsReport | null;
      supported: boolean;
      connected: boolean;
    };
  };

  const untilGone = async (id: string) => {
    const deadline = Date.now() + 3000;
    while ((await view(id)).connected) {
      if (Date.now() > deadline) throw new Error("runner did not disconnect");
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it("처음 붙으면 hello 값으로 만들어 hello 결과에 싣고, 첫 보고의 천장으로 다듬어 다시 보낸다", async () => {
    const { token, id } = await issue();
    const ceiling: RunnerCeilingView = {
      roots: LEGACY_HELLO.roots,
      maxConcurrentRuns: 5,
      programs: { claude: { maxPermissionMode: "acceptEdits", disallowedTools: ["WebFetch"] } },
    };
    const r = await connect(token, LEGACY_HELLO, (apply) => ({
      version: apply.version,
      hasCeiling: true,
      roots: apply.settings.roots.map((root) => ({ id: root.id, status: "ok" as const })),
      clipped: [],
      ceiling,
    }));
    expect(r.helloResult).toMatchObject({
      ok: true,
      features: [
        "programsUpdate",
        "runModel",
        "backgroundTasks",
        "runnerSettings",
        "subagentEvents",
        "documents",
        "attachmentRead",
        "board",
        "boardSelfAdd",
        "a2ui",
        "a2uiForms",
        "a2uiMedia",
        "a2uiCharts",
      ],
    });
    const first = (r.helloResult as { settings?: RunnerSettingsApply }).settings;
    expect(first?.version).toBe(1);
    expect(first?.settings.roots.map((root) => root.id)).toEqual(["src", "work"]);
    // 같은 버전으로 보고를 받고 → 다듬은 v2 를 보내고 → v2 의 보고는 바뀐 것이 없어 멈춘다
    await until(() => r.applies.length === 2, "v2 pushed");
    expect(r.applies.map((a) => a.version)).toEqual([1, 2]);
    expect(r.applies[1]?.settings.maxConcurrentRuns).toBe(5);
    expect(r.applies[1]?.settings.programs.claude?.disallowedTools).toEqual(["WebFetch"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.applies).toHaveLength(2);
    const v = await view(id);
    expect(v).toMatchObject({ version: 2, supported: true, connected: true });
    expect(v.report?.version).toBe(2);
  });

  it("save while offline then reconnect gets latest version", async () => {
    const { token, id } = await issue();
    const r = await connect(token, LEGACY_HELLO);
    await until(() => r.applies.length === 1, "first report");
    r.close();
    await untilGone(id);
    const offline = await view(id);
    expect(offline).toMatchObject({ version: 1, supported: true, connected: false, report: null });
    const res = await app.fastify.inject({
      method: "PUT",
      url: `/api/v1/runners/${id}/settings`,
      headers: owner,
      payload: { baseVersion: 1, settings: { ...offline.settings, maxConcurrentRuns: 7 } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ version: 2, report: null, connected: false });

    // 다시 붙으면(캐시의 옛 루트를 알려도) hello 결과에 최신 v2
    const again = await connect(token, LEGACY_HELLO);
    const latest = (again.helloResult as { settings?: RunnerSettingsApply }).settings;
    expect(latest?.version).toBe(2);
    expect(latest?.settings.maxConcurrentRuns).toBe(7);
  });

  it("PUT 은 붙은 러너에 바로 보내고 그 보고를 돌려준다", async () => {
    const { token, id } = await issue();
    const r = await connect(token, LEGACY_HELLO);
    await until(() => r.applies.length === 1, "first report");
    const current = await view(id);
    const res = await app.fastify.inject({
      method: "PUT",
      url: `/api/v1/runners/${id}/settings`,
      headers: owner,
      payload: { baseVersion: current.version, settings: { ...current.settings, browse: true } },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(r.applies.at(-1)).toMatchObject({ version: current.version + 1, settings: { browse: true } });
    expect((res.json() as { report: RunnerSettingsReport }).report.version).toBe(current.version + 1);
  });

  it("옛 러너(능력 appSettings 없음)에는 설정을 싣지 않고 만들지도 않는다 — 화면은 supported false", async () => {
    const { token, id } = await issue();
    const r = await connect(token, { ...LEGACY_HELLO, capabilities: ["threads"] });
    expect((r.helloResult as { settings?: unknown }).settings).toBeUndefined();
    expect(await getRunnerSettings(app.db, id)).toBeUndefined();
    expect(await view(id)).toMatchObject({ version: 0, supported: false, connected: true, report: null });
    const check = await app.fastify.inject({
      method: "POST",
      url: `/api/v1/runners/${id}/path-check`,
      headers: owner,
      payload: { path: "~/code" },
    });
    expect(check.json()).toEqual({ ok: null });
  });

  it("path-check — 붙은 러너에 묻고, 꺼진 러너는 { ok: null }", async () => {
    const { token, id } = await issue();
    const r = await connect(token, LEGACY_HELLO);
    r.pathCheck = (req) => (req.path === "~/code" ? { ok: true } : { ok: false, reason: "missing" });
    const check = (path: string) =>
      app.fastify.inject({
        method: "POST",
        url: `/api/v1/runners/${id}/path-check`,
        headers: owner,
        payload: { path },
      });
    expect((await check("~/code")).json()).toEqual({ ok: true });
    expect((await check("~/nope")).json()).toEqual({ ok: false, reason: "missing" });
    expect((await check("")).statusCode).toBe(400);
    r.close();
    await untilGone(id);
    expect((await check("~/code")).json()).toEqual({ ok: null });
  });

  /** 천장 없는 새 러너 — hello 루트가 없고, 보고는 앱 루트마다 status(기본 ok) */
  const noCeilingRunner = async (status: (rootId: string) => RunnerSettingsRootStatus = () => "ok") => {
    const { token, id } = await issue();
    const r = await connect(token, { ...LEGACY_HELLO, roots: [] }, (apply) => ({
      version: apply.version,
      hasCeiling: false,
      roots: apply.settings.roots.map((root) => ({ id: root.id, status: status(root.id) })),
      clipped: [],
      ceiling: null,
    }));
    r.socket.on("project.check", (_p: unknown, ack: (res: RunnerProjectCheckResult) => void) =>
      ack({ ok: true, isGitRepo: false }),
    );
    await until(() => r.applies.length === 1, "first report");
    return { r, id };
  };
  const saveRoot = async (id: string) => {
    const current = await view(id);
    const res = await app.fastify.inject({
      method: "PUT",
      url: `/api/v1/runners/${id}/settings`,
      headers: owner,
      payload: {
        baseVersion: current.version,
        settings: {
          ...current.settings,
          roots: [{ id: "new", label: "코드", source: { kind: "path", path: "~/code" } }],
        },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    const rootId = (res.json() as { settings: RunnerSettings }).settings.roots[0]?.id;
    if (!rootId) throw new Error("saved root has no id");
    return rootId;
  };
  const summaryRoots = async (id: string) => {
    const res = await app.fastify.inject({ method: "GET", url: "/api/v1/runners", headers: owner });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { runners: RunnerSummary[] }).runners.find((x) => x.id === id)?.roots;
  };
  const addProject = (id: string, rootId: string) =>
    app.fastify.inject({
      method: "POST",
      url: `/api/v1/runners/${id}/projects`,
      headers: owner,
      payload: { rootId, relPath: "app" },
    });

  it("root saved in app settings is listed for project add without reconnect", async () => {
    const { r, id } = await noCeilingRunner();
    expect(await summaryRoots(id)).toEqual([]);
    const rootId = await saveRoot(id);
    expect(await summaryRoots(id)).toEqual([{ id: rootId, label: "코드", status: "ok" }]);
    const added = await addProject(id, rootId);
    expect(added.statusCode, added.body).toBe(201);
    expect(added.json()).toMatchObject({ project: { rootId, rootLabel: "코드" } });
    // 꺼져도 저장된 루트는 「확인 전」으로 남고, 프로젝트의 루트 라벨도 그대로
    r.close();
    await untilGone(id);
    expect(await summaryRoots(id)).toEqual([{ id: rootId, label: "코드", status: "unchecked" }]);
    const projects = await app.fastify.inject({
      method: "GET",
      url: `/api/v1/runners/${id}/projects`,
      headers: owner,
    });
    expect(projects.json()).toMatchObject({ projects: [{ rootId, rootLabel: "코드" }] });
  });

  /** 실효 프로그램 상한을 보고하는 새 러너 — 천장이 없으니 앱 설정 그대로가 실효값(러너가 합치는 것을 흉내) */
  const programsRunner = async (helloMode: "acceptEdits" | "auto") => {
    const { token, id } = await issue();
    const hello: RunnerHello = {
      ...LEGACY_HELLO,
      roots: [],
      programs: LEGACY_HELLO.programs.map((p) => ({
        ...p,
        ceiling: { ...p.ceiling, maxPermissionMode: helloMode, allowedToolsCeiling: null },
      })),
    };
    const r = await connect(token, hello, (apply) => ({
      version: apply.version,
      hasCeiling: false,
      roots: apply.settings.roots.map((root) => ({ id: root.id, status: "ok" as const })),
      clipped: [],
      ceiling: null,
      programs: Object.fromEntries(
        Object.entries(apply.settings.programs).map(([program, c]) => [
          program,
          {
            enabled: c.enabled,
            maxPermissionMode: c.maxPermissionMode,
            allowedToolsCeiling: c.allowedToolsCeiling,
            allowOutsideWorkdir: c.allowOutsideWorkdir,
          },
        ]),
      ),
      appMcp: apply.settings.appMcp,
      appMcpCommands: apply.settings.appMcpCommands,
    }));
    r.socket.on("project.check", (_p: unknown, ack: (res: RunnerProjectCheckResult) => void) =>
      ack({ ok: true, isGitRepo: false }),
    );
    await until(() => r.applies.length === 1, "first report");
    const rootId = await saveRoot(id);
    const added = await addProject(id, rootId);
    expect(added.statusCode, added.body).toBe(201);
    const projectId = (added.json() as { project: { id: string } }).project.id;
    return { r, id, projectId };
  };
  const saveClaude = async (
    id: string,
    claude: Partial<NonNullable<RunnerSettings["programs"]["claude"]>>,
  ) => {
    const current = await view(id);
    const res = await app.fastify.inject({
      method: "PUT",
      url: `/api/v1/runners/${id}/settings`,
      headers: owner,
      payload: {
        baseVersion: current.version,
        settings: {
          ...current.settings,
          programs: { claude: { ...current.settings.programs.claude!, ...claude } },
        },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
  };
  const createAgent = (projectId: string) =>
    app.fastify.inject({
      method: "POST",
      url: "/api/v1/agents",
      headers: owner,
      payload: {
        provider: "runner",
        program: "claude",
        runnerProjectId: projectId,
        handle: `c${Math.random().toString(36).slice(2, 8)}`,
        name: "코더",
      },
    });
  const patchAgent = (agentId: string, payload: object) =>
    app.fastify.inject({ method: "PATCH", url: `/api/v1/agents/${agentId}`, headers: owner, payload });
  const summaryCeiling = async (id: string) => {
    const res = await app.fastify.inject({ method: "GET", url: "/api/v1/runners", headers: owner });
    const runner = (res.json() as { runners: RunnerSummary[] }).runners.find((x) => x.id === id);
    return runner?.programs.find((p) => p.program === "claude");
  };

  it("raised permission ceiling is usable without reconnect", async () => {
    const { id, projectId, r } = await programsRunner("acceptEdits");
    const created = await createAgent(projectId);
    expect(created.statusCode, created.body).toBe(201);
    const agentId = (created.json() as { agent: { id: string } }).agent.id;
    const before = await patchAgent(agentId, { sessionDefaults: { permissionMode: "auto" } });
    expect(before.statusCode, before.body).toBe(400);
    await saveClaude(id, { maxPermissionMode: "auto", allowOutsideWorkdir: true });
    const helloCount = r.applies.length;
    // 같은 연결 — hello 는 다시 오지 않았는데 보고의 상한으로 판정한다
    const after = await patchAgent(agentId, {
      sessionDefaults: { permissionMode: "auto" },
      allowOutsideWorkdir: true,
    });
    expect(after.statusCode, after.body).toBe(200);
    expect(r.applies.length).toBe(helloCount);
    // 화면으로 가는 요약도 같은 상한
    expect((await summaryCeiling(id))?.ceiling).toMatchObject({
      maxPermissionMode: "auto",
      allowOutsideWorkdir: true,
    });
  });

  it("lowered ceiling is enforced without reconnect", async () => {
    const { id, projectId } = await programsRunner("auto");
    const created = await createAgent(projectId);
    expect(created.statusCode, created.body).toBe(201);
    const agentId = (created.json() as { agent: { id: string } }).agent.id;
    await saveClaude(id, { maxPermissionMode: "plan" });
    const patched = await patchAgent(agentId, { sessionDefaults: { permissionMode: "acceptEdits" } });
    expect(patched.statusCode, patched.body).toBe(400);
    expect(patched.json()).toMatchObject({ code: "VALIDATION", details: { field: "permissionMode" } });
    expect((await summaryCeiling(id))?.ceiling.maxPermissionMode).toBe("plan");
    // 앱이 프로그램을 끄면 새 에이전트를 만들 수 없다
    await saveClaude(id, { enabled: false });
    const off = await createAgent(projectId);
    expect(off.statusCode, off.body).toBe(400);
    expect(off.json()).toMatchObject({ code: "VALIDATION", details: { field: "program" } });
    expect((await summaryCeiling(id))?.available).toBe(false);
  });

  it("session permission ceiling follows app settings without reconnect", async () => {
    const { id, projectId, r } = await programsRunner("acceptEdits");
    const created = await createAgent(projectId);
    expect(created.statusCode, created.body).toBe(201);
    const agentId = (created.json() as { agent: { id: string } }).agent.id;
    const channel = await createChannel(app.db, {
      workspaceId: app.workspaceId,
      createdBy: app.ownerUserId,
      name: `ceil-${agentId.slice(0, 6)}`,
    });
    await addMember(app.db, channel.id, { memberType: "agent", memberId: agentId }, app.logger);
    const conversationId = await seedConversation(app.db, channel.id);
    const chipCeiling = async () => {
      const res = await app.fastify.inject({
        method: "GET",
        url: `/api/v1/channels/${channel.id}/agent-ceilings`,
        headers: owner,
      });
      expect(res.statusCode, res.body).toBe(200);
      return (res.json() as { ceilings: Array<{ agentId: string; ceiling: string | null }> }).ceilings.find(
        (c) => c.agentId === agentId,
      )?.ceiling;
    };
    const patchSession = (permissionMode: string) =>
      app.fastify.inject({
        method: "PATCH",
        url: `/api/v1/conversations/${conversationId}/agent-settings/${agentId}`,
        headers: owner,
        payload: { permissionMode },
      });
    expect(await chipCeiling()).toBe("acceptEdits");
    expect((await patchSession("auto")).statusCode).toBe(400);
    const helloCount = r.applies.length;
    await saveClaude(id, { maxPermissionMode: "auto" });
    // 같은 연결 — 칩의 상한과 저장 검사 모두 보고의 상한
    expect(await chipCeiling()).toBe("auto");
    const raised = await patchSession("auto");
    expect(raised.statusCode, raised.body).toBe(200);
    expect(raised.json()).toMatchObject({ permissionMode: "auto", ceiling: "auto" });
    await saveClaude(id, { maxPermissionMode: "plan" });
    expect(await chipCeiling()).toBe("plan");
    const lowered = await patchSession("default");
    expect(lowered.statusCode).toBe(400);
    expect(lowered.json()).toMatchObject({ code: "VALIDATION", details: { field: "permissionMode" } });
    expect(r.applies.length).toBe(helloCount + 2);
  });

  it("app MCP narrowed in app settings applies without reconnect", async () => {
    const { id, r } = await programsRunner("acceptEdits");
    // hello 는 all(LEGACY_HELLO)
    expect(appMcpCeilingOf(await summaryCeiling(id))).toMatchObject({ appMcp: "all", appMcpCommands: null });
    const current = await view(id);
    const helloCount = r.applies.length;
    const res = await app.fastify.inject({
      method: "PUT",
      url: `/api/v1/runners/${id}/settings`,
      headers: owner,
      payload: {
        baseVersion: current.version,
        settings: { ...current.settings, appMcp: "http", appMcpCommands: ["npx"] },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    // 같은 연결 — 웹의 봇 MCP 판정(appMcpCeilingOf)이 읽는 요약이 보고의 천장
    expect(r.applies.length).toBe(helloCount + 1);
    expect(appMcpCeilingOf(await summaryCeiling(id))).toMatchObject({
      appMcp: "http",
      appMcpCommands: ["npx"],
    });
  });

  it("root reported missing is not selectable", async () => {
    const { id } = await noCeilingRunner(() => "missing");
    const rootId = await saveRoot(id);
    expect(await summaryRoots(id)).toEqual([{ id: rootId, label: "코드", status: "missing" }]);
    const added = await addProject(id, rootId);
    expect(added.statusCode, added.body).toBe(400);
    expect(added.json()).toMatchObject({ code: "VALIDATION", details: { reason: "missing" } });
    const browse = await app.fastify.inject({
      method: "GET",
      url: `/api/v1/runners/${id}/fs?rootId=${rootId}`,
      headers: owner,
    });
    expect(browse.statusCode, browse.body).toBe(400);
  });
});

describe("path-check 레이트리밋 — 둘러보기와 같은 사용자당 한도(runnerBrowsePerMin)", () => {
  let app: App;
  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], limits: { runnerBrowsePerMin: 2 } });
  });
  afterAll(async () => {
    await app.close();
  });

  it("path-check is rate limited per user", async () => {
    const owner = (await login(app)).headers;
    const admin = { authorization: `Bearer ${(await userWithRole(app, "lim", "admin")).token}` };
    const id = await insertRunnerToken(app.db, app.workspaceId);
    const check = (headers: object) =>
      app.fastify.inject({
        method: "POST",
        url: `/api/v1/runners/${id}/path-check`,
        headers: { ...headers },
        payload: { path: "~/code" },
      });
    expect((await check(owner)).statusCode).toBe(200);
    expect((await check(owner)).statusCode).toBe(200);
    const limited = await check(owner);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ code: "RATE_LIMITED" });
    // 다른 사람의 몫은 따로다
    expect((await check(admin)).statusCode).toBe(200);
  });
});
