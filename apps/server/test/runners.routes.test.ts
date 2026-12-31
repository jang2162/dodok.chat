import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import {
  AdapterError,
  type Agent,
  Attachment,
  BRIDGE_ATTACHMENT_HEADERS,
  BRIDGE_ATTACHMENTS_PATH,
  IssueRunnerTokenResult,
  RUNNER_ATTACHMENTS_PATH,
  RUNNER_NAMESPACE,
  RunnerTokenRecord,
  SetupStatus,
} from "@dodok/shared";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import pino from "pino";
import { io } from "socket.io-client";
import { v7 as uuid } from "uuid";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { opsEvents, runnerTokens } from "../src/db/schema";
import { BUSY_RETRY_MS } from "../src/modules/connections/update-queue";
import { markBound } from "../src/modules/attachments/service";
import { createUserMessage } from "../src/modules/messages/service";
import { createLatestRunnerVersion } from "../src/modules/runners/latest";
import type { RunnerLiveApi } from "../src/modules/runners/live";
import { RUNNER_BUNDLE_ENTRY } from "../src/modules/runners/runner-file";
import { RUNNER_TOKEN_FILE } from "../src/modules/runners/routes";
import { issueBridgeToken } from "../src/modules/setup/tokens";
import { bootTestApp, login, userWithRole } from "./helpers/app";
import { FAKE_GATEWAY_ID } from "./helpers/gateways";
import { type FakeRunner, startFakeRunner } from "./fakes/fake-runner";
import { makePng } from "./helpers/png";
import { channelConversation, createRunnerAgentForTest } from "./helpers/seed";

/** 그 앱의 가짜 Gateway(bootTestApp 이 넣는다)에 브리지 토큰 하나 — 원문 */
const bridgeTokenOf = async (app: App) =>
  (await issueBridgeToken(app.db, app.workspaceId, FAKE_GATEWAY_ID, "gw")).token;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function captureLogger() {
  const lines: string[] = [];
  const logger = pino({ level: "debug" }, { write: (line: string) => void lines.push(line) });
  return { logger, lines };
}

/** package/dist/main.js 하나만 든 tgz(ustar 한 블록 — 체크섬은 읽는 쪽이 보지 않는다) */
function tinyRunnerTgz(bundle: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(RUNNER_BUNDLE_ENTRY, 0);
  header.write(`${bundle.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("0", 156);
  header.write("ustar\0", 257);
  const body = Buffer.alloc(Math.ceil(bundle.length / 512) * 512);
  bundle.copy(body);
  return gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]));
}

/** 핸드셰이크만 해 본다 — 붙으면 "connected", 거절되면 connect_error 메시지 */
function tryRunner(url: string, token: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = io(`${url}${RUNNER_NAMESPACE}`, {
      auth: { token },
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
    });
    socket.once("connect", () => {
      socket.close();
      resolve("connected");
    });
    socket.once("connect_error", (err) => {
      socket.close();
      resolve(err.message);
    });
  });
}

describe("연결 페이지 러너 API /api/v1/setup/runner-*", () => {
  let app: App;
  let owner: { authorization: string };
  let admin: { authorization: string };
  let member: { authorization: string };
  let runnerDir: string;
  let log: ReturnType<typeof captureLogger>;
  const runners: FakeRunner[] = [];
  const BUNDLE = Buffer.from("#!/usr/bin/env node\n");
  let tgz: Buffer;

  beforeAll(async () => {
    runnerDir = mkdtempSync(join(tmpdir(), "dodok-runner-dir-"));
    tgz = tinyRunnerTgz(BUNDLE);
    writeFileSync(join(runnerDir, "dodok-claude-runner-0.0.0.tgz"), tgz);
    log = captureLogger();
    app = await bootTestApp(
      { PUBLIC_URL: "https://chat.example.com" },
      { adapters: [new FakeAdapter()], runnerAdapter: true, runnerDirs: [runnerDir], logger: log.logger },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = (await login(app)).headers;
    admin = { authorization: `Bearer ${(await userWithRole(app, "ada", "admin")).token}` };
    member = { authorization: `Bearer ${(await userWithRole(app, "bee", "member")).token}` };
  });
  afterEach(() => {
    for (const runner of runners.splice(0)) runner.close();
  });
  afterAll(async () => {
    await app.close();
    rmSync(runnerDir, { recursive: true, force: true });
  });

  const call = (
    headers: Record<string, string> | undefined,
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    payload?: object,
  ) =>
    app.fastify.inject({
      method,
      url: `/api/v1/setup${url}`,
      ...(headers ? { headers } : {}),
      ...(payload === undefined ? {} : { payload }),
    });
  const issue = async (label: string) => {
    const res = await call(owner, "POST", "/runner-tokens", { label });
    expect(res.statusCode).toBe(201);
    return IssueRunnerTokenResult.parse(res.json());
  };
  const status = async () => SetupStatus.parse((await call(owner, "GET", "/status")).json());
  const connect = async (token: string) => {
    const runner = await startFakeRunner({ url: app.url, token });
    runners.push(runner);
    return runner;
  };

  it("세션이 없으면 다섯 경로 모두 401 — 설치 파일은 owner 세션(또는 러너 토큰) 몫이라 admin·member 는 403", async () => {
    const routes: Array<["GET" | "POST" | "PUT" | "DELETE", string, object?]> = [
      ["GET", "/runner-tokens"],
      ["POST", "/runner-tokens", { label: "x" }],
      ["DELETE", `/runner-tokens/${uuid()}`],
      ["POST", `/runner-tokens/${uuid()}/reissue`],
      ["GET", "/runner.tgz"],
    ];
    for (const [method, url, body] of routes)
      expect((await call(undefined, method, url, body)).statusCode, `${method} ${url}`).toBe(401);
    for (const who of [admin, member]) {
      const res = await call(who, "GET", "/runner.tgz");
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe("FORBIDDEN");
    }
  });

  it("러너 토큰은 멤버 누구나 발급하고(발급한 사람이 주인), 다시 발급·폐기는 그 주인·admin 이상 — 남의 것은 member 403(연결 탭 통합 스펙 5.2)", async () => {
    const mine = IssueRunnerTokenResult.parse(
      (await call(member, "POST", "/runner-tokens", { label: "m" })).json(),
    );
    const owners = IssueRunnerTokenResult.parse(
      (await call(owner, "POST", "/runner-tokens", { label: "o" })).json(),
    );
    expect(mine.record.ownerUserId).not.toBe(owners.record.ownerUserId);
    for (const [method, url] of [
      ["POST", `/runner-tokens/${owners.record.id}/reissue`],
      ["DELETE", `/runner-tokens/${owners.record.id}`],
    ] as const) {
      const res = await call(member, method, url);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json().code).toBe("FORBIDDEN");
    }
    // 없는 러너는 정책보다 먼저 404
    expect((await call(member, "DELETE", `/runner-tokens/${uuid()}`)).statusCode).toBe(404);
    expect((await call(member, "POST", `/runner-tokens/${mine.record.id}/reissue`)).statusCode).toBe(200);
    expect((await call(admin, "DELETE", `/runner-tokens/${mine.record.id}`)).statusCode).toBe(204);
    expect((await call(admin, "POST", `/runner-tokens/${owners.record.id}/reissue`)).statusCode).toBe(200);
  });

  it("owner 발급 201 — 원문 drn_ 는 이 응답에만 한 번(no-store), 목록에는 prefix 만, 설정 조각은 serverUrl·tokenFile", async () => {
    const res = await call(owner, "POST", "/runner-tokens", { label: " macbook " });
    expect(res.statusCode).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    const issued = IssueRunnerTokenResult.parse(res.json());
    expect(issued.record).toMatchObject({
      label: "macbook",
      prefix: issued.token.slice(4, 10),
      connected: false,
    });
    expect(issued.runnerConfig).toEqual({
      serverUrl: "https://chat.example.com",
      tokenFile: RUNNER_TOKEN_FILE,
    });

    const list = await call(owner, "GET", "/runner-tokens");
    expect(list.statusCode).toBe(200);
    const tokens = (list.json() as { tokens: unknown[] }).tokens.map((t) => RunnerTokenRecord.parse(t));
    expect(tokens.find((t) => t.id === issued.record.id)).toEqual(issued.record);
    expect(list.body).not.toContain(issued.token.slice(4));
    expect((await status()).runners.list).toEqual([]);
    expect(log.lines.join("\n")).not.toContain(issued.token.slice(4));
  });

  it("어댑터 상태 runners 는 붙은 수·폐기 안 된 토큰 수, 러너 어댑터가 붙어 있어도 러너 에이전트가 없으면 usage 를 믿는 제공자가 없다", async () => {
    type Status = { provider: string; runners?: { connected: number; tokens: number } };
    const claudeStatus = async () => {
      const res = await app.fastify.inject({ method: "GET", url: "/api/v1/adapter/status", headers: owner });
      return (res.json() as { statuses: Status[] }).statuses.find((s) => s.provider === "runner");
    };
    const before = await claudeStatus();
    await issue("counted");
    const after = await claudeStatus();
    expect(after).toMatchObject({ provider: "runner", runners: { connected: 0 } });
    expect(after?.runners?.tokens).toBe((before?.runners?.tokens ?? -1) + 1);

    const usage = async () =>
      (
        (
          await app.fastify.inject({ method: "GET", url: "/api/v1/ops/runs?days=1", headers: owner })
        ).json() as {
          usageTrustedPrograms: string[];
        }
      ).usageTrustedPrograms;
    // OpenClaw 만 쓰는 배포와 같다 — 웹은 「측정 불가」
    expect(await usage()).toEqual([]);
    await createRunnerAgentForTest(app.db, { workspaceId: app.workspaceId, handle: "usage-coder" });
    expect(await usage()).toEqual(["claude"]);
  });

  it("라벨이 비면 400", async () => {
    const res = await call(owner, "POST", "/runner-tokens", { label: "   " });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION");
  });

  it("붙은 러너는 목록 connected·SetupStatus.runners.list 에 보이고, 폐기하면 그 소켓이 곧바로 끊기고 빠진다", async () => {
    const issued = await issue("desk");
    const runner = await connect(issued.token);
    expect(runner.helloResult).toEqual({
      ok: true,
      serverVersion: expect.any(String),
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
    const listed = (await call(owner, "GET", "/runner-tokens")).json() as { tokens: RunnerTokenRecord[] };
    expect(listed.tokens.find((t) => t.id === issued.record.id)?.connected).toBe(true);
    expect((await status()).runners.list).toEqual([
      expect.objectContaining({
        tokenId: issued.record.id,
        label: "desk",
        claudeCodeVersion: "2.1.283",
      }),
    ]);

    const setupEvents: unknown[] = [];
    const off = app.bus.on("setup.status", (p) => setupEvents.push(p));
    const revoked = await call(owner, "DELETE", `/runner-tokens/${issued.record.id}`);
    off();
    expect(revoked.statusCode).toBe(204);
    await vi.waitFor(() => expect(runner.connected).toBe(false));
    expect(setupEvents.length).toBeGreaterThan(0);
    await vi.waitFor(async () => expect((await status()).runners.list).toEqual([]));
    const after = (await call(owner, "GET", "/runner-tokens")).json() as { tokens: RunnerTokenRecord[] };
    expect(after.tokens.find((t) => t.id === issued.record.id)).toMatchObject({ connected: false });
    expect(after.tokens.find((t) => t.id === issued.record.id)?.revokedAt).not.toBeNull();
    // 폐기된 토큰은 다시 못 붙는다
    expect(await tryRunner(app.url, issued.token)).toBe("UNAUTHORIZED");
  });

  describe("에이전트↔러너 토큰 묶임", () => {
    const listed = async (id: string) =>
      (
        (await app.fastify.inject({ method: "GET", url: "/api/v1/agents", headers: owner })).json() as {
          agents: Agent[];
        }
      ).agents.find((a) => a.id === id);

    it("러너 에이전트는 만들 때 프로젝트의 러너에 묶이고, 「이 러너로 묶기」 경로는 없다(404) [PR9]", async () => {
      const a = await issue("bind-a");
      const b = await issue("bind-b");
      const agent = (
        await createRunnerAgentForTest(app.db, {
          workspaceId: app.workspaceId,
          handle: "binder",
          runnerTokenId: a.record.id,
        })
      ).agent;
      expect(agent.runner).toEqual({
        tokenId: a.record.id,
        label: "bind-a",
        revoked: false,
        projectLabel: "binder",
      });
      const res = await call(owner, "PUT", `/runner-tokens/${b.record.id}/agents/${agent.providerAgentId}`);
      expect(res.statusCode).toBe(404);
      expect((await listed(agent.id))?.runner).toMatchObject({ tokenId: a.record.id });
    });

    it("폐기해도 묶임은 남는다 — 목록에 revoked", async () => {
      const a = await issue("gone");
      const keeper = (
        await createRunnerAgentForTest(app.db, {
          workspaceId: app.workspaceId,
          handle: "keeper",
          runnerTokenId: a.record.id,
        })
      ).agent;
      expect((await call(owner, "DELETE", `/runner-tokens/${a.record.id}`)).statusCode).toBe(204);
      expect((await listed(keeper.id))?.runner).toEqual({
        tokenId: a.record.id,
        label: "gone",
        revoked: true,
        projectLabel: "keeper",
      });
    });
  });

  it("없는 id 폐기는 404", async () => {
    const res = await call(owner, "DELETE", `/runner-tokens/${uuid()}`);
    expect(res.statusCode).toBe(404);
  });

  it("브리지 토큰으로는 /runner 에 못 붙는다", async () => {
    expect(await tryRunner(app.url, await bridgeTokenOf(app))).toBe("UNAUTHORIZED");
  });

  it("러너 거절 로그의 주소는 가린 값(ipPrefix)이다 — 원래 주소는 그 줄에 없다", async () => {
    expect(await tryRunner(app.url, "drn_not-a-token")).toBe("UNAUTHORIZED");
    // 거절 줄은 주소별 1분에 한 번 — 앞 테스트의 거절이 이미 남겼을 수 있어 파일 전체의 줄을 본다
    const rejected = log.lines.filter((l) => l.includes('"runner connection rejected"'));
    expect(rejected.length).toBeGreaterThan(0);
    for (const line of rejected) {
      expect((JSON.parse(line) as { address?: string }).address).toBe("127.0.0.0/24");
      expect(line).not.toContain("127.0.0.1");
    }
  });

  it("runner.tgz — 부팅 때 잰 파일을 내려 주고 status 에는 경로 없이 해시·크기", async () => {
    const res = await call(owner, "GET", "/runner.tgz");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/gzip");
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="dodok-claude-runner-${sha(tgz).slice(0, 12)}.tgz"`,
    );
    expect(res.rawPayload.equals(tgz)).toBe(true);
    const s = await status();
    expect(s.runners.runnerFile).toEqual({
      available: true,
      sha256: sha(tgz),
      bundleSha256: sha(BUNDLE),
      bytes: tgz.length,
    });
    expect(JSON.stringify(s)).not.toContain(runnerDir);
  });

  describe("러너 첨부 HTTP(RUNNER_ATTACHMENTS_PATH)", () => {
    let channelId: string;
    beforeAll(async () => {
      const res = await app.fastify.inject({
        method: "POST",
        url: "/api/v1/channels",
        headers: owner,
        payload: { name: "runner-files" },
      });
      channelId = res.json().channel.id;
    });
    const upload = async (token: string, path = RUNNER_ATTACHMENTS_PATH) =>
      app.fastify.inject({
        method: "POST",
        url: path,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "image/png",
          [BRIDGE_ATTACHMENT_HEADERS.conversationId]: await channelConversation(app.db, channelId),
          [BRIDGE_ATTACHMENT_HEADERS.fileName]: encodeURIComponent("shot.png"),
        },
        payload: Buffer.from(makePng(4, 4)),
      });
    const download = (token: string, id = uuid()) =>
      app.fastify.inject({
        method: "GET",
        url: `${RUNNER_ATTACHMENTS_PATH}/${id}`,
        headers: { authorization: `Bearer ${token}` },
      });

    it("러너 토큰이면 POST 200·GET 은 인증을 지난다(없는 id 404), 브리지 토큰·틀린 토큰·폐기된 토큰은 401", async () => {
      const issued = await issue("files");
      const posted = await upload(issued.token);
      expect(posted.statusCode).toBe(200);
      expect(Attachment.parse(posted.json())).toMatchObject({ kind: "image", name: "shot.png" });
      expect((await download(issued.token)).statusCode).toBe(404);

      for (const token of [await bridgeTokenOf(app), "wrong"]) {
        expect((await upload(token)).statusCode).toBe(401);
        expect((await download(token)).statusCode).toBe(401);
      }
      // 반대로 러너 토큰으로는 브리지 경로를 못 쓴다
      expect((await upload(issued.token, BRIDGE_ATTACHMENTS_PATH)).statusCode).toBe(401);

      await call(owner, "DELETE", `/runner-tokens/${issued.record.id}`);
      expect((await download(issued.token)).statusCode).toBe(401);
    });

    // 조율자 판정 R5 — 러너 토큰은 열린 런의 deliver 첨부와 자기가 올린 것만. 나머지는 없는 id 와 같은 404
    it("러너가 안 붙은 채널의 사람 첨부는 404 — 에이전트 없는 채널에 묶여 있어도(리뷰 I1 재현)", async () => {
      const issued = await issue("scope-human");
      const channel = await app.fastify.inject({
        method: "POST",
        url: "/api/v1/channels",
        headers: owner,
        payload: { name: "secret" },
      });
      const secretId = channel.json().channel.id as string;
      const human = await app.fastify.inject({
        method: "POST",
        url: `/api/v1/attachments?channelId=${secretId}`,
        headers: { ...owner, "content-type": "image/png" },
        payload: Buffer.from(makePng(3, 3)),
      });
      const attachment = Attachment.parse(human.json());
      const message = await createUserMessage(app.db, app.bus, {
        conversationId: await channelConversation(app.db, secretId),
        authorId: app.ownerUserId,
        bodyMd: "비밀",
        clientMsgId: "runner-scope-human",
      });
      await markBound(app.db, [attachment.id], message.id);
      // 같은 id 를 사람 세션은 받는다 — 404 는 없어서가 아니라 범위 밖이어서다
      const asOwner = await app.fastify.inject({
        method: "GET",
        url: `/api/v1/attachments/${attachment.id}`,
        headers: owner,
      });
      expect(asOwner.statusCode).toBe(200);
      const res = await download(issued.token, attachment.id);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ code: "NOT_FOUND", message: "attachment not found" });
    });

    it("그 토큰으로 올린 첨부는 묶이기 전후 모두 200, 다른 러너 토큰·브리지가 올린 것은 404", async () => {
      const [mine, other] = [await issue("scope-mine"), await issue("scope-other")];
      const own = Attachment.parse((await upload(mine.token)).json());
      const got = await download(mine.token, own.id);
      expect(got.statusCode).toBe(200);
      expect(Buffer.from(got.rawPayload)).toEqual(Buffer.from(makePng(4, 4)));
      expect((await download(other.token, own.id)).statusCode).toBe(404);

      const message = await createUserMessage(app.db, app.bus, {
        conversationId: await channelConversation(app.db, channelId),
        authorId: app.ownerUserId,
        bodyMd: "묶음",
        clientMsgId: "runner-scope-mine",
      });
      await markBound(app.db, [own.id], message.id);
      expect((await download(mine.token, own.id)).statusCode).toBe(200);
      expect((await download(other.token, own.id)).statusCode).toBe(404);

      const bridged = await app.fastify.inject({
        method: "POST",
        url: BRIDGE_ATTACHMENTS_PATH,
        headers: {
          authorization: `Bearer ${await bridgeTokenOf(app)}`,
          "content-type": "image/png",
          [BRIDGE_ATTACHMENT_HEADERS.conversationId]: await channelConversation(app.db, channelId),
        },
        payload: Buffer.from(makePng(5, 5)),
      });
      const fromBridge = Attachment.parse(bridged.json());
      await markBound(app.db, [fromBridge.id], message.id);
      expect((await download(mine.token, fromBridge.id)).statusCode).toBe(404);
    });
  });
});

describe("러너 경로 인증 실패는 브리지와 같은 가드에 쌓인다(러너 스펙 5장)", () => {
  let app: App;
  beforeEach(async () => {
    app = await bootTestApp(
      {},
      {
        adapters: [new FakeAdapter()],
        runnerAdapter: true,
        runnerDirs: [],
        limits: { bridgeFail: { maxFailures: 4, windowMs: 60_000, blockMs: 60_000, maxAddresses: 1024 } },
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    bridgeToken = await bridgeTokenOf(app);
  });
  afterEach(async () => {
    await app.close();
  });

  let bridgeToken: string;
  const bridgeDownload = () =>
    fetch(`${app.url}${BRIDGE_ATTACHMENTS_PATH}/${uuid()}`, {
      headers: { authorization: `Bearer ${bridgeToken}` },
    });
  const runnerDownload = async () =>
    (
      await fetch(`${app.url}${RUNNER_ATTACHMENTS_PATH}/${uuid()}`, {
        headers: { authorization: "Bearer wrong" },
      })
    ).status;
  const blockedDetails = async () =>
    (await app.db.select().from(opsEvents))
      .filter((r) => r.kind === "bridge_auth_blocked")
      .map((r) => r.detail);

  it("러너 핸드셰이크 2번 + 러너 첨부 2번 실패 → 정상 브리지 토큰도 /bridge/attachments 429, 막히게 한 러너 첨부가 사건 detail.path runner", async () => {
    expect((await bridgeDownload()).status).toBe(404);
    for (let i = 0; i < 2; i++) expect(await tryRunner(app.url, "wrong")).toBe("UNAUTHORIZED");
    for (let i = 0; i < 2; i++) expect(await runnerDownload()).toBe(401);
    expect((await bridgeDownload()).status).toBe(429);
    expect(await tryRunner(app.url, "wrong")).toBe("RATE_LIMITED");
    await vi.waitFor(async () =>
      expect(await blockedDetails()).toEqual([{ ipPrefix: "127.0.0.0/24", path: "runner" }]),
    );
  });

  it("러너 첨부 2번 + 러너 핸드셰이크 2번 실패 → 막히게 한 러너 핸드셰이크도 detail.path runner", async () => {
    for (let i = 0; i < 2; i++) expect(await runnerDownload()).toBe(401);
    for (let i = 0; i < 2; i++) expect(await tryRunner(app.url, "wrong")).toBe("UNAUTHORIZED");
    expect((await bridgeDownload()).status).toBe(429);
    await vi.waitFor(async () =>
      expect(await blockedDetails()).toEqual([{ ipPrefix: "127.0.0.0/24", path: "runner" }]),
    );
  });
});

describe("러너 파일이 없으면", () => {
  it("runner.tgz 404 RUNNER_FILE_MISSING, runnerFile.available false", async () => {
    const app = await bootTestApp({}, { adapters: [new FakeAdapter()], runnerAdapter: true, runnerDirs: [] });
    try {
      const { headers } = await login(app);
      const res = await app.fastify.inject({ method: "GET", url: "/api/v1/setup/runner.tgz", headers });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ code: "NOT_FOUND", message: "RUNNER_FILE_MISSING" });
      const s = SetupStatus.parse(
        (await app.fastify.inject({ method: "GET", url: "/api/v1/setup/status", headers })).json(),
      );
      expect(s.runners).toEqual({ list: [], runnerFile: { available: false } });
    } finally {
      await app.close();
    }
  });
});

describe("러너 원격 업데이트 POST /runners/:id/update(원격 업데이트 스펙 U2·U3·U7·U9)", () => {
  let app: App;
  let owner: { authorization: string };
  let latest: string | null = "0.9.0";
  let clockOffset = 0;
  const fakes: FakeRunner[] = [];
  const UPDATE_CAPS = ["threads", "interrupt", "approvals", "attachments", "remoteUpdate"];

  beforeAll(async () => {
    app = await bootTestApp(
      {},
      {
        adapters: [new FakeAdapter()],
        runnerAdapter: true,
        latestRunner: { get: async () => latest, peek: () => ({ value: latest, fresh: true }) },
        remoteUpdateClock: () => Date.now() + clockOffset,
      },
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = (await login(app)).headers;
  });
  afterEach(async () => {
    for (const f of fakes.splice(0)) f.close();
    // 업데이트는 하나씩 나간다 — 앞 시험이 끝내지 않은 것이 다음 시험을 막지 않게
    await app.db.update(runnerTokens).set({ revokedAt: new Date() });
    latest = "0.9.0";
    clockOffset = 0;
  });
  afterAll(async () => {
    await app.close();
  });

  const connected = async (hello: Record<string, unknown> = {}) => {
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/setup/runner-tokens",
      headers: owner,
      payload: { label: `upd-${uuid().slice(0, 8)}` },
    });
    const issued = res.json() as { token: string; record: { id: string } };
    const runner = await startFakeRunner({
      url: app.url,
      token: issued.token,
      hello: { runnerVersion: "0.8.0", capabilities: UPDATE_CAPS, ...hello },
    });
    fakes.push(runner);
    return { id: issued.record.id, runner };
  };
  const update = (id: string, headers = owner) =>
    app.fastify.inject({ method: "POST", url: `/api/v1/runners/${id}/update`, headers });
  const summary = async (id: string) => {
    const res = await app.fastify.inject({ method: "GET", url: "/api/v1/runners", headers: owner });
    return (res.json() as { runners: Array<Record<string, unknown>> }).runners.find((r) => r.id === id)!;
  };

  it("받아들여지면 202 updating — 러너에 npm latest 정확한 판을 보내고, 목록에 최신·켜짐·진행이 보인다", async () => {
    const { id, runner } = await connected();
    expect(await summary(id)).toMatchObject({ latestVersion: "0.9.0", remoteUpdate: "on", update: null });
    const res = await update(id);
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toMatchObject({ update: { state: "updating", targetVersion: "0.9.0" } });
    expect(runner.updateRequests).toEqual([{ version: "0.9.0" }]);
    expect(await summary(id)).toMatchObject({ update: { state: "updating" } });
  });

  // Review Focus 4
  it("진행 중에 다시 누르면 409 — 러너에는 한 번만 간다", async () => {
    const { id, runner } = await connected();
    expect((await update(id)).statusCode).toBe(202);
    const again = await update(id);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: "CONFLICT", message: "이미 업데이트하는 중입니다" });
    expect(runner.updateRequests).toHaveLength(1);
  });

  it("새 판으로 다시 붙으면 진행이 사라지고, 옛 판 그대로 붙으면 실패 한 줄", async () => {
    const ok = await connected();
    expect((await update(ok.id)).statusCode).toBe(202);
    ok.runner.disconnect();
    await ok.runner.reconnect({ hello: { runnerVersion: "0.9.0", capabilities: UPDATE_CAPS } });
    expect(await summary(ok.id)).toMatchObject({ runnerVersion: "0.9.0", update: null });

    const same = await connected();
    expect((await update(same.id)).statusCode).toBe(202);
    same.runner.disconnect();
    await same.runner.reconnect();
    expect(await summary(same.id)).toMatchObject({
      update: { state: "failed", message: "다시 연결되었지만 버전이 그대로입니다(0.8.0)" },
    });
  });

  it("상한(3분) 안에 다시 붙지 않으면 timeout", async () => {
    const { id, runner } = await connected();
    expect((await update(id)).statusCode).toBe(202);
    runner.disconnect();
    clockOffset = 3 * 60_000 + 1000;
    expect(await summary(id)).toMatchObject({ connected: false, update: { state: "timeout" } });
  });

  it("러너가 바쁘다고 하면(서버가 모르는 실행) 줄에 두고 조금 뒤 다시 보낸다", async () => {
    const { id, runner } = await connected();
    runner.onRunnerUpdate = () => ({ ok: false, reason: "busy", message: "런이 끝난 뒤 다시 시도하세요" });
    const res = await update(id);
    expect([res.statusCode, res.json()]).toEqual([202, { update: null }]);
    expect(await summary(id)).toMatchObject({
      update: null,
      updateQueued: { requestedAt: expect.any(String) },
    });
    runner.onRunnerUpdate = () => ({ ok: true });
    expect((await update(id)).json()).toEqual({ update: null });
    expect(runner.updateRequests).toHaveLength(1);
    clockOffset = BUSY_RETRY_MS + 1000;
    expect((await update(id)).json()).toMatchObject({ update: { state: "updating" } });
    expect(runner.updateRequests).toHaveLength(2);
  });

  it("러너가 다른 까닭으로 곧바로 거절하면 409 — 줄에도 진행에도 남지 않아 다시 누를 수 있다", async () => {
    const { id, runner } = await connected();
    runner.onRunnerUpdate = () => ({ ok: false, reason: "failed", message: "npm 을 찾지 못했습니다" });
    const res = await update(id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ message: "npm 을 찾지 못했습니다", details: { reason: "failed" } });
    expect(await summary(id)).toMatchObject({ update: null, updateQueued: null });
    runner.onRunnerUpdate = () => ({ ok: true });
    expect((await update(id)).json()).toMatchObject({ update: { state: "updating" } });
  });

  it("늦게 온 거절은 진행을 실패로 바꾼다(npm 설치 실패) — 답이 없으면 상한까지 updating", async () => {
    const { id, runner } = await connected();
    runner.onRunnerUpdate = () =>
      new Promise((resolve) =>
        setTimeout(
          () => resolve({ ok: false, reason: "failed", message: "npm 설치에 실패했습니다(E404)" }),
          3_500,
        ),
      );
    const res = await update(id);
    expect(res.statusCode).toBe(202);
    expect(await summary(id)).toMatchObject({ update: { state: "updating" } });
    await new Promise((r) => setTimeout(r, 800));
    expect(await summary(id)).toMatchObject({
      update: { state: "failed", message: "npm 설치에 실패했습니다(E404)" },
    });
  });

  // Review Focus 5
  it("npm 레지스트리에 닿지 않으면 최신을 모르고(null) 503 — 러너에 보내지 않는다", async () => {
    latest = null;
    const { id, runner } = await connected();
    expect(await summary(id)).toMatchObject({ latestVersion: null });
    const res = await update(id);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ message: expect.stringContaining("최신 버전을 알 수 없습니다") });
    expect(runner.updateRequests).toEqual([]);
  });

  it("끈 머신(remoteUpdateOff)·옛 판(능력 없음)·이미 최신은 409 — 러너에 보내지 않는다", async () => {
    const off = await connected({ capabilities: [...UPDATE_CAPS, "remoteUpdateOff"] });
    expect(await summary(off.id)).toMatchObject({ remoteUpdate: "off" });
    expect((await update(off.id)).json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "disabled" },
    });
    const old = await connected({ capabilities: ["threads"] });
    expect(await summary(old.id)).toMatchObject({ remoteUpdate: "unsupported" });
    const oldRes = await update(old.id);
    expect(oldRes.statusCode).toBe(409);
    expect(oldRes.json()).toMatchObject({
      message: expect.stringContaining("npm i -g @dodok/runner@latest"),
    });
    const current = await connected({ runnerVersion: "0.9.0" });
    expect((await update(current.id)).json()).toMatchObject({ message: "이미 최신 버전입니다" });
    for (const r of [off, old, current]) expect(r.runner.updateRequests).toEqual([]);
  });

  it("끊긴 러너는 503", async () => {
    const { id, runner } = await connected();
    runner.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    expect((await update(id)).statusCode).toBe(503);
  });
});

describe("러너 원격 다시 시작 POST /runners/:id/restart(러너 다시 시작 스펙 4.3)", () => {
  let app: App;
  let owner: { authorization: string };
  let member: { authorization: string };
  const fakes: FakeRunner[] = [];
  const CAPS = ["threads", "interrupt", "approvals", "attachments", "remoteRestart"];

  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], runnerAdapter: true });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = (await login(app)).headers;
    member = { authorization: `Bearer ${(await userWithRole(app, "rst", "member")).token}` };
  });
  afterEach(() => {
    for (const f of fakes.splice(0)) f.close();
  });
  afterAll(async () => {
    await app.close();
  });

  const connected = async (hello: Record<string, unknown> = {}, as = owner) => {
    const res = await app.fastify.inject({
      method: "POST",
      url: "/api/v1/setup/runner-tokens",
      headers: as,
      payload: { label: `rst-${uuid().slice(0, 8)}` },
    });
    const issued = res.json() as { token: string; record: { id: string } };
    const runner = await startFakeRunner({
      url: app.url,
      token: issued.token,
      hello: { runnerVersion: "0.8.0", capabilities: CAPS, ...hello },
    });
    fakes.push(runner);
    return { id: issued.record.id, runner };
  };
  const restart = (id: string, headers = owner) =>
    app.fastify.inject({ method: "POST", url: `/api/v1/runners/${id}/restart`, headers });
  const summary = async (id: string) => {
    const res = await app.fastify.inject({ method: "GET", url: "/api/v1/runners", headers: owner });
    return (res.json() as { runners: Array<Record<string, unknown>> }).runners.find((r) => r.id === id)!;
  };

  it("붙은 러너 — runner.restart 를 한 번 보내고 200 ok, 목록의 restart 는 on(원격 업데이트를 꺼도)", async () => {
    const { id, runner } = await connected({ capabilities: [...CAPS, "remoteUpdate", "remoteUpdateOff"] });
    expect(await summary(id)).toMatchObject({ restart: "on", remoteUpdate: "off" });
    const before = runner.hello.bootId;
    const res = await restart(id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(runner.restartRequests).toEqual([{}]);
    // 200 은 새 프로세스(다른 bootId)가 hello 한 뒤다 — 가짜는 hello 답을 받은 뒤에 센다
    await vi.waitFor(() => expect(runner.helloCount).toBe(2));
    expect(runner.hello.bootId).not.toBe(before);
  });

  it("200 은 새 bootId 의 hello 를 기다린 뒤에 온다 — 다시 붙기가 늦어도", async () => {
    const { id, runner } = await connected();
    let helloSentAt: number | null = null;
    runner.onRunnerRestart = () => {
      setTimeout(() => {
        helloSentAt = Date.now();
        void runner.reconnect({ hello: { ...runner.hello, bootId: uuid() } }).catch(() => {});
      }, 400);
      return { ok: true };
    };
    const res = await restart(id);
    const answeredAt = Date.now();
    expect(res.statusCode, res.body).toBe(200);
    expect(helloSentAt).not.toBeNull();
    expect(answeredAt).toBeGreaterThanOrEqual(helloSentAt!);
    await vi.waitFor(() => expect(runner.helloCount).toBe(2));
  });

  it("러너가 다시 시작 요청에 답하지 않으면(ack 시간 초과) 504 와 한국어 글", async () => {
    const { id, runner } = await connected();
    runner.onRunnerRestart = () => undefined;
    // ack 상한(RUNNER_RESTART_ACK_TIMEOUT_MS 90초)을 이 시험만 줄인다 — 어댑터가 낼 시간 초과를 그대로 흉내 낸다
    const adapter = app.registry.forProvider("runner") as unknown as RunnerLiveApi;
    const runnerRestart = adapter.runnerRestart;
    adapter.runnerRestart = (tokenId) => {
      void runnerRestart(tokenId).catch(() => {});
      return new Promise((_, reject) =>
        setTimeout(
          () => reject(new AdapterError("TIMEOUT", "runner did not ack runner.restart in time")),
          200,
        ),
      );
    };
    try {
      const res = await restart(id);
      expect(res.statusCode, res.body).toBe(504);
      expect(res.json()).toMatchObject({
        code: "TIMEOUT",
        message: "러너가 다시 시작 요청에 답하지 않았습니다",
      });
      expect(runner.restartRequests).toEqual([{}]);
    } finally {
      adapter.runnerRestart = runnerRestart;
    }
  });

  it("ok 뒤 같은 bootId 로 다시 붙으면(서비스 다시 시작 실패) 409 failed", async () => {
    const { id, runner } = await connected();
    runner.onRunnerRestart = () => {
      setTimeout(() => void runner.reconnect().catch(() => {}), 20);
      return { ok: true };
    };
    const res = await restart(id);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({
      code: "CONFLICT",
      message: "다시 시작하지 못해 현재 러너로 다시 연결했습니다. 그 컴퓨터의 러너 로그를 확인하세요",
      details: { reason: "failed" },
    });
    await vi.waitFor(() => expect(runner.helloCount).toBe(2));
  });

  it("ok 뒤 상한 안에 다시 붙지 않으면 504", async () => {
    const { id, runner } = await connected();
    runner.onRunnerRestart = () => {
      setTimeout(() => runner.disconnect(), 20);
      return { ok: true };
    };
    // 상한(RUNNER_RESTART_RECONNECT_TIMEOUT_MS 70초)을 이 시험만 줄인다 — 라우트는 같은 어댑터 객체를 부른다
    const adapter = app.registry.forProvider("runner") as unknown as RunnerLiveApi;
    const nextHello = adapter.nextHello;
    adapter.nextHello = (tokenId) => nextHello(tokenId, 200);
    try {
      const res = await restart(id);
      expect(res.statusCode, res.body).toBe(504);
      expect(res.json()).toMatchObject({
        code: "TIMEOUT",
        message: "다시 시작을 요청했지만 아직 다시 연결되지 않았습니다",
      });
    } finally {
      adapter.nextHello = nextHello;
    }
  });

  it("러너의 거절(busy·검사 실패)은 409 와 그 사유·글 그대로", async () => {
    const { id, runner } = await connected();
    runner.onRunnerRestart = () => ({ ok: false, reason: "busy", message: "런이 끝난 뒤 다시 시도하세요" });
    const res = await restart(id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      code: "CONFLICT",
      message: "런이 끝난 뒤 다시 시도하세요",
      details: { reason: "busy" },
    });
  });

  it("옛 러너(능력 없음)는 409 unsupported — 러너에 보내지 않고, 목록의 restart 는 unsupported", async () => {
    const { id, runner } = await connected({ capabilities: ["threads"] });
    expect(await summary(id)).toMatchObject({ restart: "unsupported" });
    const res = await restart(id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "CONFLICT", details: { reason: "unsupported" } });
    expect(runner.restartRequests).toEqual([]);
  });

  it("끊긴 러너는 503, 목록의 restart 는 null", async () => {
    const { id, runner } = await connected();
    runner.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    expect(await summary(id)).toMatchObject({ restart: null });
    expect((await restart(id)).statusCode).toBe(503);
    expect(runner.restartRequests).toEqual([]);
  });

  it("member 는 자기 러너만 — 남의 러너는 403 이고 러너에 보내지 않는다", async () => {
    const others = await connected();
    expect((await restart(others.id, member)).statusCode).toBe(403);
    expect(others.runner.restartRequests).toEqual([]);
    const mine = await connected({}, member);
    expect((await restart(mine.id, member)).statusCode).toBe(200);
    expect(mine.runner.restartRequests).toEqual([{}]);
  });
});

// 리뷰 L2 — 러너 목록은 npm 레지스트리를 기다리지 않는다
describe("GET /api/v1/runners 와 npm latest", () => {
  it("레지스트리가 답하기 전에는 latestVersion 없이 곧바로 답하고, 답이 오면 connections.changed 뒤 목록에 실린다 — 부팅 때 미리 한 번 묻는다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const asked: string[] = [];
    const fetch = (async (url: string) => {
      asked.push(String(url));
      await gate;
      return new Response(JSON.stringify({ version: "0.9.0" }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const app = await bootTestApp(
      {},
      {
        adapters: [new FakeAdapter()],
        runnerAdapter: true,
        latestRunner: createLatestRunnerVersion({ fetch }),
      },
    );
    try {
      // 부팅 때 미리 묻는다
      expect(asked).toHaveLength(1);
      const owner = (await login(app)).headers;
      await app.fastify.inject({
        method: "POST",
        url: "/api/v1/setup/runner-tokens",
        headers: owner,
        payload: { label: "latest" },
      });
      let changed = 0;
      const off = app.bus.on("connections.changed", () => void changed++);
      const first = await app.fastify.inject({ method: "GET", url: "/api/v1/runners", headers: owner });
      expect(first.statusCode).toBe(200);
      const [runner] = (first.json() as { runners: Array<Record<string, unknown>> }).runners;
      expect(runner).toBeDefined();
      expect(runner).not.toHaveProperty("latestVersion");
      release();
      await vi.waitFor(() => expect(changed).toBeGreaterThan(0));
      off();
      const second = await app.fastify.inject({ method: "GET", url: "/api/v1/runners", headers: owner });
      expect((second.json() as { runners: Array<Record<string, unknown>> }).runners[0]).toMatchObject({
        latestVersion: "0.9.0",
      });
      // 같은 질문은 한 번 — 부팅 때의 것을 목록이 함께 기다렸다
      expect(asked).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});
