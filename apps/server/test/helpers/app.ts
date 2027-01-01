import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasGateways } from "../../src/adapters/types";
import { type App, type AppDeps, createApp } from "../../src/app";
import { createLatestRunnerVersion } from "../../src/modules/runners/latest";
import { createLatestPluginRelease } from "../../src/modules/setup/plugin-latest";
import { loadConfig, type ServerConfig } from "../../src/config";
import { DEFAULT_ORG_ID } from "../../src/default-org";
import { localBlobPath } from "../../src/modules/attachments/blob-store";
import { attachmentsDirOf as orgAttachmentsDir } from "../../src/org-files";
import { memberships, users } from "../../src/db/schema";
import { issueInvite } from "../../src/modules/members/invites";
import type { PushTransport, TransportKind } from "../../src/modules/push/transports/types";
import type { PushSend } from "../../src/modules/push/transports/webpush";
import { v7 as uuid } from "uuid";
import { adminUrlOf, databaseUrlFor, loose, newDatabaseUrl, rememberDatabase } from "./db";
import { testEnv } from "./env";
import { insertGateway } from "./gateways";
import { seedOwner } from "./owner";
import { cookieOf, openSession } from "./session";

/**
 * 테스트 앱의 기본 발송기 — 밖(FCM 등)으로 아무것도 보내지 않고 201 을 낸다. 구독을 만든 테스트에서 멘션이 나도
 * 실제 web-push 가 돌지 않게 bootTestApp·bootLiveApp 이 deps.pushSend 가 없을 때 넣는다
 */
export const noExternalPush: PushSend = async () => ({ statusCode: 201 });

/** 아무 데도 보내지 않고 ok 를 내는 통로 — 붙어 있기만 하면 능력이 켜지므로 네이티브 통로의 능력을 켜는 테스트가 쓴다 */
export function noExternalTransport(kind: TransportKind): PushTransport {
  return { kind, send: async () => "ok" };
}

/**
 * 테스트 앱의 기본 디스크 측정 — 여유 넉넉(ok). testEnv 의 DODOK_DATA_DIR 은 없는 경로라 실제 statfs 면 앱마다 「disk check failed」
 * warn 이 찍힌다. 디스크를 재는 테스트만 deps.statfs 를 준다
 */
export const plentyOfDisk: NonNullable<AppDeps["statfs"]> = async () => ({
  bavail: 1n << 20n,
  bsize: 4096n,
  blocks: 1n << 21n,
});

/** owner 비밀번호(= LOCAL_AUTH_TOKEN) 테스트 값 */
export const TEST_LOCAL_TOKEN = testEnv.LOCAL_AUTH_TOKEN as string;

const attachmentsDirs = new WeakMap<App, string>();
const avatarsDirs = new WeakMap<App, string>();

/** bootTestApp 으로 띄운 앱의 아바타 디렉터리 — 앱마다 임시 디렉터리다(부팅 청소가 다른 앱의 파일을 지우지 않게) */
export function avatarsDirOf(app: App): string | undefined {
  return avatarsDirs.get(app);
}

/** 기본 조직의 블롭 파일 자리 — `dir` 은 앱에 준 DODOK_ATTACHMENTS_DIR */
export const orgBlobPath = (dir: string, sha: string): string =>
  localBlobPath(orgAttachmentsDir({ DODOK_ATTACHMENTS_DIR: dir, DODOK_DATA_DIR: dir }, DEFAULT_ORG_ID), sha);

/** bootTestApp 으로 띄운 앱의 DODOK_ATTACHMENTS_DIR — 블롭 파일을 디스크에서 직접 볼 때(orgBlobPath(dir, sha)) 쓴다 */
export function attachmentsDirOf(app: App): string | undefined {
  return attachmentsDirs.get(app);
}

/**
 * testEnv + overrides 로 설정을 읽어 앱을 띄운다. 닫는 건 호출자 몫.
 * 어댑터를 주지 않으면 FakeAdapter — 실제 어댑터(Gateway 접속·디바이스 아이덴티티 파일)는 createApp 을 직접 부를 때만 생긴다.
 *
 * 첨부 디렉터리: overrides.DODOK_ATTACHMENTS_DIR 을 안 주면 앱마다 새 임시 디렉터리를 만들어 쓰고 app.close() 뒤(부팅이 실패하면
 * 바로) 지운다 — 같은 파일 안 여러 앱이 서로의 블롭을 정리로 지우지 않는다(testEnv 주석). 그 경로는 attachmentsDirOf(app).
 * 부팅 사이에 블롭을 남겨야 하는 테스트(재부팅)만 DODOK_ATTACHMENTS_DIR 을 직접 주고 스스로 지운다 — 그때 두 앱을 동시에 띄우지 않는다
 *
 * Gateway: 기본으로 FakeAdapter 의 기본 연결(FAKE_GATEWAY_ID) Gateway 를 DB 에 넣고 어댑터에도 넣는다 — 에이전트를 그 Gateway 에
 * 묶으면(createAgent 의 gatewayId) 런이 간다. Gateway 0개로 시작할 테스트는 opts.gateway=false
 */
export async function bootTestApp(
  overrides: Partial<Record<string, string>> = {},
  deps: AppDeps = {},
  opts: { gateway?: boolean } = {},
): Promise<App> {
  const own = overrides.DODOK_ATTACHMENTS_DIR === undefined;
  const dir = overrides.DODOK_ATTACHMENTS_DIR ?? mkdtempSync(join(tmpdir(), "dodok-test-attachments-"));
  const avatarsDir = deps.avatarsDir ?? mkdtempSync(join(tmpdir(), "dodok-test-avatars-"));
  const remove = () => {
    if (own) rmSync(dir, { recursive: true, force: true });
    if (deps.avatarsDir === undefined) rmSync(avatarsDir, { recursive: true, force: true });
  };
  let app: App;
  try {
    const env = await withDatabase({ ...testEnv, ...overrides, DODOK_ATTACHMENTS_DIR: dir });
    app = await createApp(loadConfig(env), {
      ...deps,
      avatarsDir,
      adapters: deps.adapters ?? [new FakeAdapter()],
      pushSend: deps.pushSend ?? noExternalPush,
      statfs: deps.statfs ?? plentyOfDisk,
      // npm 레지스트리에 묻지 않는다 — 원격 업데이트 시험이 판을 준다
      latestRunner: deps.latestRunner ?? createLatestRunnerVersion({ fixed: null }),
      latestPlugin: deps.latestPlugin ?? createLatestPluginRelease({ fixed: null }),
    });
  } catch (err) {
    remove();
    throw err;
  }
  openForTest(app);
  if (opts.gateway !== false) await seedAppGateway(app);
  attachmentsDirs.set(app, dir);
  avatarsDirs.set(app, avatarsDir);
  const close = app.close.bind(app);
  let closing: Promise<void> | undefined;
  app.close = () => (closing ??= close().finally(remove));
  return app;
}

/**
 * 앱마다 새 DB 를 준다. 재부팅을 재는 시험은 `DODOK_DB_PATH` 에 같은 이름을 준다 — 같은 이름이면 같은 PostgreSQL 이다(그 파일을 열지는
 * 않는다). `DATABASE_URL` 을 직접 주면 그대로 둔다
 */
export async function withDatabase(
  env: Record<string, string | undefined>,
): Promise<Record<string, string | undefined>> {
  if (env.DATABASE_URL !== testEnv.DATABASE_URL) return env;
  const name = env.DODOK_DB_PATH;
  const url = name === undefined || name === ":memory:" ? await newDatabaseUrl() : await databaseUrlFor(name);
  // 첫 설정을 마치기 전의 서버를 재는 시험은 LOCAL_AUTH_TOKEN 을 비운다
  const admin = adminUrlOf(url);
  if (admin && env.LOCAL_AUTH_TOKEN)
    await seedOwner(admin, {
      token: env.LOCAL_AUTH_TOKEN,
      ...(env.OWNER_HANDLE ? { handle: env.OWNER_HANDLE } : {}),
    });
  const { LOCAL_AUTH_TOKEN: _token, OWNER_HANDLE: _handle, ...rest } = env;
  return { ...rest, DATABASE_URL: url, DATABASE_POOL_MAX: "4", DODOK_DB_PATH: ":memory:" };
}

/** `createApp` 을 직접 부르는 시험의 설정 — 새 DB 를 준다. 뜬 앱은 `openForTest` 로 연다 */
export const testConfig = async (env: Record<string, string | undefined>): Promise<ServerConfig> =>
  loadConfig(await withDatabase(env));

/** 시험이 `app.db` 로 구역 밖에서 질의할 수 있게 한다. 서버 안의 것은 그대로다 */
export function openForTest(app: App): App {
  rememberDatabase(app.db, app.databaseUrl);
  app.db = loose(app.db);
  return app;
}

/** FakeAdapter 기본 연결의 Gateway 를 그 앱의 DB 와 OpenClaw 어댑터에 넣는다 — 부팅 뒤 Gateway 를 넣은 것과 같다 */
export async function seedAppGateway(app: App): Promise<void> {
  const gateway = await insertGateway(app.db, app.workspaceId);
  const openclaw = app.registry.forProvider("openclaw");
  if (openclaw && hasGateways(openclaw)) openclaw.upsertGateway(gateway);
}

/** 로컬 토큰으로 로그인한다. `/auth/local` 은 5회/분 레이트리밋이라 한 앱에서 여러 번 부르지 않는다. */
export async function login(app: App): Promise<{ token: string; headers: { authorization: string } }> {
  const res = await app.fastify.inject({
    method: "POST",
    url: "/api/v1/auth/local",
    payload: { token: TEST_LOCAL_TOKEN },
  });
  if (res.statusCode !== 200) throw new Error(`login 실패: ${res.statusCode} ${res.body}`);
  const { sessionToken } = res.json() as { sessionToken: string };
  return { token: sessionToken, headers: { authorization: `Bearer ${sessionToken}` } };
}

/** membership role 을 준 두 번째 사용자를 만들고 세션 토큰을 바로 낸다(owner 전용 표면의 member 거절을 볼 때) */
export async function userWithRole(
  app: App,
  handle: string,
  role: string,
): Promise<{ id: string; token: string }> {
  const id = uuid();
  const { pool } = app.auth.old;
  // 비밀번호가 없는 계정이라 로그인 화면으로는 못 들어온다. 로그인을 재는 시험은 초대로 가입시킨다
  for (const text of [
    `INSERT INTO public."user" (id, name, email, email_verified, created_at, updated_at) VALUES ($1, $2, $1 || '@dodok.local', true, now(), now())`,
    `INSERT INTO core."user" (id, name, username, email) VALUES ($1, $2, 't-' || right(replace($1, '-', ''), 20), $1 || '@dodok.local')`,
  ])
    await pool.query(text.replaceAll("$1", "$1::text").replace("VALUES ($1::text", "VALUES ($1::uuid"), [
      id,
      handle,
    ]);
  await app.db.insert(users).values({
    id,
    workspaceId: app.workspaceId,
    handle,
    displayName: handle,
    authProvider: "local",
    createdAt: new Date(),
  });
  await app.db.insert(memberships).values({ id: uuid(), workspaceId: app.workspaceId, userId: id, role });
  return { id, token: (await openSession(app, id)).token };
}

export const JOIN_PASSWORD = "correct-horse-battery";

/** 소유자가 초대하고 그 사람이 가입한다. 로그인하는 사람이 필요한 시험이 쓴다 */
export async function joinMember(
  app: App,
  over: { handle?: string; email?: string; password?: string; role?: "admin" | "member" } = {},
): Promise<{ id: string; email: string; password: string; cookie: string }> {
  const { handle = "bee", role = "member", password = JOIN_PASSWORD } = over;
  const email = over.email ?? `${handle}@example.com`;
  const { token } = await issueInvite(app.db, {
    workspaceId: app.workspaceId,
    role,
    createdBy: app.ownerUserId,
    now: new Date(),
  });
  const res = await app.fastify.inject({
    method: "POST",
    url: "/api/v1/invites/accept",
    payload: { token, handle, displayName: handle, email, password },
  });
  if (res.statusCode !== 200) throw new Error(`가입 실패: ${res.statusCode} ${res.body}`);
  return { id: res.json().user.id, email, password, cookie: cookieOf(res.headers) };
}
