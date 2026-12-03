/**
 * 앱의 러너 설정(러너 설정 앱 스펙) — 서버 저장(seed·다듬기·저장 충돌)과 REST(GET·PUT 권한·검증). 러너 소켓 배선은 아래 「배선」 절
 */
import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  DEFAULT_RUNNER_SETTINGS,
  type RunnerCeilingView,
  type RunnerHello,
  RUNNER_PROTOCOL,
  type RunnerSettings,
  type RunnerSettingsReport,
} from "@dodok/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import {
  getRunnerSettings,
  reconcileRunnerSettings,
  saveRunnerSettings,
  seedRunnerSettings,
} from "../src/modules/runners/settings";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { insertRunnerToken } from "./helpers/seed";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 20_000 });

/** 사용자 맥 모양의 옛 설정 파일 러너 — 루트 둘, claude 상한 acceptEdits·도구 상한, 둘러보기 끔, 앱 MCP all */
const LEGACY_HELLO: RunnerHello = {
  runnerProtocol: RUNNER_PROTOCOL,
  runnerVersion: "0.9.0",
  sdkVersion: "0.3.283",
  bundleSha256: null,
  capabilities: ["threads", "appSettings"],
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
  const runner = () => insertRunnerToken(app.db, app.workspaceId);

  it("seed 가 hello 의 루트(천장 루트 그대로)·프로그램 상한·둘러보기·앱 MCP 를 옮기고, 있으면 그대로 둔다", () => {
    const id = runner();
    const seeded = seedRunnerSettings(app.db, id, LEGACY_HELLO);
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
    expect(seedRunnerSettings(app.db, id, { ...LEGACY_HELLO, roots: [] })).toEqual(seeded);
  });

  it("사람이 고치지 않은 첫 값은 첫 보고의 천장 보기로 맞춘다 — 금지 도구·동시 실행 수·켤 수 있는 프로그램까지", () => {
    const id = runner();
    seedRunnerSettings(app.db, id, {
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
    const next = reconcileRunnerSettings(app.db, id, report({ ceiling }));
    expect(next?.version).toBe(2);
    expect(next?.settings.maxConcurrentRuns).toBe(5);
    expect(next?.settings.programs.claude?.disallowedTools).toEqual(["WebFetch"]);
    // 천장 programs 에 없는 프로그램은 끈다(켤 수 없다)
    expect(next?.settings.programs.codex?.enabled).toBe(false);
    // 같은 보고를 다시 받으면 바뀐 것이 없다
    expect(reconcileRunnerSettings(app.db, id, report({ ceiling }))).toBeNull();
    // 천장이 없는 러너의 보고는 아무것도 바꾸지 않는다
    expect(reconcileRunnerSettings(app.db, id, report({ hasCeiling: false }))).toBeNull();
  });

  it("사람이 저장한 설정은 보고가 와도 새 천장 루트만 더한다(지우지 않는다)", () => {
    const id = runner();
    seedRunnerSettings(app.db, id, LEGACY_HELLO);
    const mine: RunnerSettings = {
      ...getRunnerSettings(app.db, id)!.settings,
      roots: [
        { id: "src", label: "내 저장소들", source: { kind: "ceiling", ceilingRootId: "src", relPath: "a" } },
      ],
      maxConcurrentRuns: 2,
    };
    expect(saveRunnerSettings(app.db, id, mine, editorId, 1).version).toBe(2);
    const next = reconcileRunnerSettings(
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
    const id = insertRunnerToken(app.db, app.workspaceId);
    const res = await get(owner, id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({
      version: 0,
      settings: DEFAULT_RUNNER_SETTINGS,
      report: null,
      supported: false,
      connected: false,
    });
  });

  it("PUT — 저장하면 version+1, 새 루트는 서버가 id 를 짓고 기존 id 는 그대로, 본 버전이 다르면 409", async () => {
    const id = insertRunnerToken(app.db, app.workspaceId);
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
    expect(getRunnerSettings(app.db, id)?.version).toBe(2);
  });

  it("member 는 남의 러너를 보지도 고치지도 못하고(403), 없는 러너는 404", async () => {
    const id = insertRunnerToken(app.db, app.workspaceId);
    expect((await get(member, id)).statusCode).toBe(403);
    expect((await put(member, id, { baseVersion: 0, settings: DEFAULT_RUNNER_SETTINGS })).statusCode).toBe(
      403,
    );
    expect((await get(owner, "0192f000-0000-7000-8000-00000000ffff")).statusCode).toBe(404);
  });

  it("잘못된 설정은 400 VALIDATION — 동시 실행 수 범위·루트 모양", async () => {
    const id = insertRunnerToken(app.db, app.workspaceId);
    for (const settings of [
      { ...DEFAULT_RUNNER_SETTINGS, maxConcurrentRuns: 17 },
      { ...DEFAULT_RUNNER_SETTINGS, roots: [{ id: "x", label: "x", source: { kind: "path", path: "" } }] },
    ]) {
      const res = await put(owner, id, { baseVersion: 0, settings });
      expect(res.statusCode, res.body).toBe(400);
    }
    expect((await put(owner, id, { settings: DEFAULT_RUNNER_SETTINGS })).statusCode).toBe(400);
    expect(getRunnerSettings(app.db, id)).toBeUndefined();
  });
});
