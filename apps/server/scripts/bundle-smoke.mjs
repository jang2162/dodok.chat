// apps/server/scripts/bundle-smoke.mjs — 운영 번들을 실행 이미지와 같은 배치로 띄워 본다(스펙 8장). 사용: build 뒤 pnpm -F @dodok/server bundle:smoke
// 배치: `pnpm deploy --prod` 산출물을 scripts/prune-runtime-deps.mjs 로 dist/runtime-deps.json 의 닫힘만 남긴 node_modules 위에
// dist/·drizzle-pg/·drizzle/ 을 놓는다 — 루트 Dockerfile 의 runtime 이미지와 같은 명령·같은 배치다. 그래서 build.mjs 의 runtimeDeps 에
// 빠진 것이 있으면 여기서 부팅이 깨진다.
// 저장소 밖 임시 디렉터리에서 띄운다 — 저장소 안이면 워크스페이스 node_modules(devDependency 포함)가 모든 것을 해석해
// 빠진 prod 의존성이 가려진다(번들이 런타임에 찾는 ws 가 devDependency 였던 결함을 그렇게 놓쳤다).
// 단계 1: 정상 env 로 /healthz 200 · GET /socket.io/socket.io.js 400(serveClient: false) 뒤에도 살아 있음 · SIGTERM 이면 exit 0 과
//   DODOK_DATA_DIR/run-state.json clean:true(종료 표지 — 처리기가 번들 main 에 걸렸는지) · /mcp 를 개인 토큰으로 불러 initialize·tools/call 이
//   200 — MCP SDK 는 요청 경로에서야 적재되므로 부팅만으로는 번들·배치에서 풀리는지 모른다
// 단계 2: DODOK_MIGRATIONS_DIR 없이 띄우면 설정 오류로 죽는다 — 번들이 자기를 번들로 알아보는지(define·isBundled)를 이것으로 본다
// 단계 1 앞: 계정이 든 0.1.0 의 표본은 `migrate` 가 거절하는지 보고, 계정을 뺀 것을 옮기고(better-sqlite3 가 external 이라 프로드 설치 위에서 실제로 적재되는지는 이것으로만 안다)
//   `grant-app-login` 한 로그인으로 띄운다. 시험용 PostgreSQL 이 있어야 한다(scripts/test-db.sh)
// 단계 3: dist/backup.js 는 새 명령을 알리고 exit 1
// 단계 5: 카드 변환기(@a2ui/agent)가 번들에서 도는지
// deploy 는 --prefer-offline 이다 — legacy deploy 는 패키지 메타데이터 캐시를 찾는데 install·fetch 는 그 캐시를 채우지 않아,
// 캐시가 빈 머신(새 CI 러너)에서 --offline 이면 ERR_PNPM_NO_OFFLINE_META 로 실패한다. 판본은 lockfile 을 따른다(Dockerfile 도 같은 까닭으로 --offline 을 뺐다)
import pg from "pg";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { dropLogins } from "./drop-logins.mjs";

const serverDir = process.cwd(); // pnpm -F @dodok/server 이 apps/server 에서 부른다
const repoRoot = resolve(serverDir, "../..");

/** fetch 가 「bad port」 로 접속하지 않는 포트(WHATWG Fetch 의 막힌 포트 가운데 6000번대) */
const BLOCKED_PORTS = new Set([6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697]);

// 6000~6999 에서 비어 있는 포트 — 3000·5173 을 피하고, 이미 떠 있는 다른 앱의 /healthz 를 잘못 보지 않게
async function freePort() {
  for (let i = 0; i < 50; i++) {
    const port = 6000 + Math.floor(Math.random() * 1000);
    if (BLOCKED_PORTS.has(port)) continue;
    const free = await new Promise((r) => {
      const s = createServer().once("error", () => r(false));
      s.listen(port, "127.0.0.1", () => s.close(() => r(true)));
    });
    if (free) return port;
  }
  throw new Error("bundle smoke: 6000~6999 에 빈 포트가 없다");
}

const work = mkdtempSync(join(tmpdir(), "dodok-bundle-"));
const appDir = join(work, "app");
const dataDir = join(work, "data");
const failures = [];

const adminUrl = process.env.TEST_DATABASE_URL ?? "postgres://postgres:dodok-test@127.0.0.1:55417/postgres";
const dbName = `bundle_smoke_${randomBytes(5).toString("hex")}`;
const appLogin = `${dbName}_app`;
const appPassword = randomBytes(16).toString("hex");
const admin = (...statements) => query(adminUrl, ...statements);
async function query(connectionString, ...statements) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    for (const sql of statements) await client.query(sql);
  } finally {
    await client.end();
  }
}
const dbUrl = (user) => {
  const url = new URL(adminUrl);
  url.pathname = `/${dbName}`;
  if (user) {
    url.username = user;
    url.password = "";
  }
  return url.href;
};
const dropDb = () =>
  admin(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`, `DROP ROLE IF EXISTS ${appLogin}`).catch(() => {});
// 루트 Dockerfile 의 deploy 줄과 같은 명령이다(그쪽은 --prefer-offline 도 없이 네트워크를 쓴다) — 바꾸면 거기도 함께
const deployArgs = ["--filter", "@dodok/server", "deploy", "--prod", "--legacy", "--prefer-offline"];

// 중단(Ctrl-C·SIGTERM·터미널 닫힘 SIGHUP)에도 자식을 멈추고 work(deploy 산출물 약 260 MB)를 지운다. 처리기가 없으면 신호 기본 동작으로
// 즉사해 finally 가 돌지 않는다. 자식을 먼저 멈추는 것은 pnpm 이 쓰고 있는 디렉터리를 지우다 경합하지 않게
const children = new Set();
let interrupted = false;
function track(child) {
  if (interrupted) {
    child.kill("SIGKILL");
    throw new Error("중단됨");
  }
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}
async function abort(signal) {
  interrupted = true;
  await Promise.all(
    [...children].map(
      (c) =>
        new Promise((r) => {
          c.once("exit", r);
          c.kill("SIGTERM");
          setTimeout(() => c.kill("SIGKILL"), 5_000).unref();
        }),
    ),
  );
  rmSync(work, { recursive: true, force: true });
  await dropDb();
  console.log(`bundle smoke: ${signal} 로 중단 — 임시 디렉터리를 지웠다`);
  process.exit(signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    if (!interrupted) void abort(signal);
  });

function runChild(cmd, args, opts) {
  const child = track(spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] }));
  let output = "";
  child.stdout.on("data", (b) => (output += b));
  child.stderr.on("data", (b) => (output += b));
  return new Promise((r) => child.once("close", (code, signal) => r({ code, signal, output })));
}

// deploy 는 실행한 워크스페이스의 node_modules/.pnpm-workspace-state-v1.json 을 dev:false 로 덮어쓴다 — 원본이면 다음
// `pnpm run` 이 의존성 확인에서 `pnpm install --production` 을 시도하고, CI=true 셸에서는 확인 없이 devDependency 를 전부 지운다.
// 저장·되돌림은 신호가 쓰기와 되돌림 사이에 떨어지면 못 되돌리므로, 매니페스트만 복사한 사본에서 deploy 해 원본을 아예 안 만진다.
// 사본에 필요한 것: 루트 package.json(packageManager 핀)·pnpm-workspace.yaml(allowBuilds)·pnpm-lock.yaml·.npmrc 와 워크스페이스
// 패키지마다 package.json — 번들이 @dodok/* 를 품으므로 deploy 가 옮기는 @dodok/* 는 package.json 뿐인 껍데기여도 된다.
// 루트 package.json 은 scripts 를 뺀 채 쓴다 — legacy deploy 는 사본 워크스페이스를 설치하며 루트의 수명주기(prepare: guideline apply)를
// 돌리는데, 사본에는 .guideline/ 이 없어 「아직 받지 않음」으로 deploy 가 실패한다. 루트 스크립트는 deploy 산출물과 무관하고
// 의존성의 빌드 스크립트(better-sqlite3 등)는 그대로 돈다. 이미지(Dockerfile)는 컨텍스트에 .guideline/ 이 있어 그대로 둔다
function copyManifests(dest) {
  for (const f of ["pnpm-workspace.yaml", "pnpm-lock.yaml", ".npmrc"])
    if (existsSync(join(repoRoot, f))) cpSync(join(repoRoot, f), join(dest, f));
  const { scripts: _rootScripts, ...rootManifest } = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  );
  writeFileSync(join(dest, "package.json"), `${JSON.stringify(rootManifest, null, 2)}\n`);
  // pnpm-workspace.yaml 의 packages 글롭(apps/*·packages/*)과 맞춘다
  for (const group of ["apps", "packages"])
    for (const name of readdirSync(join(repoRoot, group))) {
      const manifest = join(repoRoot, group, name, "package.json");
      if (!existsSync(manifest)) continue;
      mkdirSync(join(dest, group, name), { recursive: true });
      cpSync(manifest, join(dest, group, name, "package.json"));
    }
}

async function prepareApp() {
  if (!existsSync(join(serverDir, "dist/main.js")))
    throw new Error("dist/main.js 가 없다 — 먼저 pnpm -F @dodok/server build");
  const src = join(work, "src");
  copyManifests(src);
  // pnpm 11 은 inject-workspace-packages 가 없는 워크스페이스에서 --legacy 없이는 deploy 를 거부한다(ERR_PNPM_DEPLOY_NONINJECTED_WORKSPACE)
  const r = await runChild("pnpm", [...deployArgs, join(work, "deploy")], { cwd: src });
  if (r.code !== 0) {
    process.stderr.write(r.output);
    throw new Error(`pnpm deploy 가 exit ${r.code ?? r.signal}`);
  }
  // 이미지 배치(/app/node_modules·/app/dist·/app/drizzle)와 같게 — deploy 가 복사한 나머지는 쓰지 않는다
  mkdirSync(appDir);
  const pruned = await runChild(
    process.execPath,
    [
      "scripts/prune-runtime-deps.mjs",
      join(work, "deploy"),
      join(appDir, "node_modules"),
      "dist/runtime-deps.json",
    ],
    { cwd: serverDir },
  );
  if (pruned.code !== 0) {
    process.stderr.write(pruned.output);
    throw new Error(`prune-runtime-deps 가 exit ${pruned.code ?? pruned.signal}`);
  }
  cpSync(join(work, "deploy/package.json"), join(appDir, "package.json"));
  rmSync(join(work, "deploy"), { recursive: true, force: true });
  rmSync(src, { recursive: true, force: true });
  cpSync(join(serverDir, "dist"), join(appDir, "dist"), { recursive: true });
  for (const dir of ["drizzle", "drizzle-pg"])
    cpSync(join(serverDir, dir), join(appDir, dir), { recursive: true });
  // 조상 디렉터리에 node_modules 가 있으면 Node 가 거기까지 올라가 해석하므로 격리가 깨진다
  for (let d = dirname(appDir); ; d = dirname(d)) {
    if (existsSync(join(d, "node_modules"))) throw new Error(`격리 불가: ${d}/node_modules 가 있다`);
    if (dirname(d) === d) break;
  }
}

const secretKeys = `smoke:${randomBytes(32).toString("base64")}`;
function bundleEnv(port, extraEnv) {
  const secret = () => randomBytes(24).toString("hex");
  return {
    PATH: process.env.PATH,
    HOST: "127.0.0.1",
    PORT: String(port),
    DODOK_DATA_DIR: dataDir,
    PUBLIC_URL: `http://localhost:${port}`,
    AUTH_SECRET: secret(),
    // OpenClaw Gateway·브리지 토큰 변수는 없다 — Gateway 0개로 뜬다(멀티 Gateway 스펙 「.env」 절)
    DODOK_VAPID_SUBJECT: "mailto:smoke@example.com",
    LOG_LEVEL: "warn",
    SECRET_ENCRYPTION_KEYS: secretKeys,
    DATABASE_URL: dbUrl(appLogin),
    PGPASSWORD: appPassword,
    ...extraEnv,
  };
}
const migrations = {
  DODOK_MIGRATIONS_DIR: join(appDir, "drizzle-pg"),
  DODOK_SQLITE_MIGRATIONS_DIR: join(appDir, "drizzle"),
};

// 이미지의 migrate·grant 와 같은 순서
async function prepareDb() {
  await admin(`CREATE DATABASE ${dbName}`);
  cpSync(join(serverDir, "test/fixtures/0.1.0/clean"), dataDir, { recursive: true });
  const migrate = () =>
    runChild(process.execPath, ["dist/main.js", "migrate"], {
      cwd: appDir,
      env: { ...bundleEnv(3000, migrations), DATABASE_URL: dbUrl(), PGPASSWORD: "" },
    });
  const refused = await migrate();
  if (refused.code !== 1 || !refused.output.includes("0.22.0으로 먼저 올려"))
    throw new Error(`계정이 든 SQLite 에 migrate 가 exit ${refused.code} — ${refused.output.slice(-600)}`);
  dropLogins(join(dataDir, "dodok.sqlite"));
  const migrated = await migrate();
  if (migrated.code !== 0 || !migrated.output.includes("SQLite 데이터를 모두 가져왔습니다"))
    throw new Error(`migrate 가 exit ${migrated.code ?? migrated.signal} — ${migrated.output.slice(-600)}`);
  // 표본의 소유자는 계정을 뺀 채 남아 있다. 첫 설정이 만들 소유자와 이메일의 자리가 겹친다
  await query(dbUrl(), "UPDATE users SET email = NULL");
  await admin(`CREATE ROLE ${appLogin} LOGIN PASSWORD '${appPassword}'`);
  const granted = await runChild(process.execPath, ["dist/main.js", "grant-app-login", appLogin], {
    cwd: appDir,
    env: { ...bundleEnv(3000, migrations), DATABASE_URL: dbUrl(), PGPASSWORD: "" },
  });
  if (granted.code !== 0) throw new Error(`grant-app-login 이 실패했다 — ${granted.output.slice(-600)}`);
}

function startBundle(port, extraEnv) {
  mkdirSync(dataDir, { recursive: true });
  const env = bundleEnv(port, extraEnv);
  const child = track(
    spawn(process.execPath, ["dist/main.js"], { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] }),
  );
  // stdout(pino 로그)은 모아만 둔다 — 단계 1 이 /healthz 를 못 받았을 때만 끝 부분을 진단으로 낸다(bootDiagnosis)
  const run = {
    child,
    startedAt: Date.now(),
    secrets: [env.AUTH_SECRET, env.SECRET_ENCRYPTION_KEYS, env.PGPASSWORD],
    exited: false,
    code: null,
    signal: null,
    stdout: "",
    stderr: "",
  };
  child.stdout.on("data", (b) => (run.stdout += b));
  child.stderr.on("data", (b) => {
    run.stderr += b;
    process.stderr.write(b);
  });
  run.done = new Promise((r) =>
    child.once("exit", (code, signal) => {
      run.exited = true;
      run.code = code;
      run.signal = signal;
      r();
    }),
  );
  return run;
}

// 실패 문구에 싣는 부팅 진단 — 서버가 살아 있었는지·경과·로그 끝 부분. CI 에서 단계 1 이 출력 없이 /healthz 를 못 받은 적이 있다
// (재실행은 통과) — 다음에 같은 일이 나면 어디서 멈췄는지를 이것으로 본다. 시크릿(이 스크립트가 준 값·Bearer·세션 쿠키 꼴)은 가린다
function bootDiagnosis(run) {
  const elapsed = Date.now() - run.startedAt;
  const state = run.exited
    ? `서버가 exit ${run.code ?? run.signal} 로 끝났다`
    : `서버는 ${elapsed}ms 째 살아 있다(listen 전에 멈춤)`;
  const redact = (text) =>
    run.secrets
      .reduce((t, s) => t.split(s).join("<가림>"), text)
      .replace(/(bearer\s+)[^\s"',]+/gi, "$1<가림>")
      .replace(/(dodok\.session[^=\s]*=)[^;\s"',]+/gi, "$1<가림>");
  const lines = redact(`${run.stdout}${run.stderr}`).trim().split("\n").filter(Boolean).slice(-20);
  return `${state} — 서버 출력 끝 ${lines.length}줄:\n${lines.length ? lines.join("\n") : "(없음)"}`;
}

async function stop(run) {
  if (!run.exited) {
    run.child.kill("SIGTERM");
    await run.done;
  }
}

async function stage1() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const run = startBundle(port, {
    ...migrations,
    // 부팅 이정표(Gateway·푸시·플러그인·러너 파일·listening)가 info 에 시각과 함께 찍힌다 — 실패 때만 bootDiagnosis 가 낸다
    LOG_LEVEL: "info",
  });
  const healthz = () =>
    fetch(`${base}/healthz`).then(
      (r) => r.ok,
      () => false,
    );
  let ok = false;
  for (let i = 0; i < 60 && !ok && !run.exited; i++) {
    await new Promise((r) => setTimeout(r, 250));
    ok = await healthz();
  }
  if (!ok) failures.push(`단계 1: /healthz 가 200 이 되지 않았다 — ${bootDiagnosis(run)}`);
  if (ok) {
    // serveClient: false 면 engine.io 가 400 Transport unknown 으로 답한다. 켜져 있으면 번들에는 client-dist 가 없어 머리만 보내고 끊긴다
    const status = await fetch(`${base}/socket.io/socket.io.js`).then(
      async (r) => (await r.arrayBuffer(), r.status),
      (e) => `요청 실패(${e.cause?.code ?? e.message})`,
    );
    if (status !== 400) failures.push(`단계 1: GET /socket.io/socket.io.js 가 400 이 아니라 ${status}`);
    await new Promise((r) => setTimeout(r, 300));
    if (run.exited || !(await healthz()))
      failures.push("단계 1: GET /socket.io/socket.io.js 뒤 서버가 죽었다");
    await mcpLive(base);
  }
  await stop(run);
  if (ok) {
    if (run.code !== 0) failures.push(`단계 1: SIGTERM 뒤 exit ${run.code}(0 이어야 한다)`);
    const marker = join(dataDir, "run-state.json");
    const clean = existsSync(marker) ? JSON.parse(readFileSync(marker, "utf8")).clean : "파일 없음";
    if (clean !== true) failures.push(`단계 1: SIGTERM 뒤 run-state.json clean 이 true 가 아니라 ${clean}`);
  }
}

// 단계 1 의 /mcp — 명령으로 낸 키로 첫 설정을 마치고 로그인 → 개인 토큰 발급 → 토큰 없이 401 · initialize 200(serverInfo dodok) · tools/call list_channels 성공
async function mcpLive(base) {
  const json = async (path, init) => {
    const r = await fetch(`${base}${path}`, init).catch((e) => ({
      status: `요청 실패(${e.cause?.code ?? e.message})`,
    }));
    return {
      status: r.status,
      body: typeof r.json === "function" ? await r.json().catch(() => null) : null,
      cookie: (r.headers?.getSetCookie() ?? []).map((c) => c.split(";")[0]).join("; "),
    };
  };
  const send = (path, body, headers = {}) =>
    json(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const link = await runChild(process.execPath, ["dist/main.js", "setup", "key"], {
    cwd: appDir,
    env: { ...bundleEnv(Number(new URL(base).port), migrations) },
  });
  const key = /\/setup#(\S+)/.exec(link.output)?.[1];
  if (link.code !== 0 || !key) return failures.push(`단계 1: setup key 가 exit ${link.code} — 링크가 없다`);
  const password = randomBytes(24).toString("hex");
  // 표본의 소유자가 핸들 owner 를 쓰고 있다
  const setup = { key, username: "smoke", password, organizationName: "smoke", signInPolicy: "password" };
  const done = await send("/api/auth/setup", setup);
  if (done.status !== 200)
    return failures.push(`단계 1: 첫 설정이 ${done.status} ${JSON.stringify(done.body)}`);
  const login = await send("/api/auth/sign-in", { login: "smoke", password });
  if (login.status !== 200) return failures.push(`단계 1: 로그인이 ${login.status}`);
  const session = { cookie: login.cookie };
  const issued = await send("/api/v1/me/tokens", { label: "bundle-smoke" }, session);
  if (issued.status !== 201) return failures.push(`단계 1: /mcp 준비 — 개인 토큰 발급이 ${issued.status}`);
  const mcp = (body, token) =>
    send("/mcp", body, {
      accept: "application/json, text/event-stream",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    });
  const anonymous = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  if (anonymous.status !== 401)
    failures.push(`단계 1: 토큰 없는 POST /mcp 가 401 이 아니라 ${anonymous.status}`);
  const init = await mcp(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "bundle-smoke", version: "0" },
      },
    },
    issued.body.raw,
  );
  if (init.status !== 200 || init.body?.result?.serverInfo?.name !== "dodok")
    failures.push(`단계 1: /mcp initialize 가 ${init.status} ${JSON.stringify(init.body)}`);
  const call = await mcp(
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_channels", arguments: {} } },
    issued.body.raw,
  );
  if (
    call.status !== 200 ||
    call.body?.result?.isError === true ||
    !Array.isArray(call.body?.result?.content)
  )
    failures.push(`단계 1: /mcp tools/call list_channels 가 ${call.status} ${JSON.stringify(call.body)}`);
  await documentLive({ base, mcp, session, raw: issued.body.raw });
}

// 문서 하나를 올려 읽는다 — 정리는 따로 묶은 워커(dist/documents-worker.js)가 해서, 부팅만으로는 그 파일이 있고 도는지 모른다
async function documentLive({ base, mcp, session, raw }) {
  const tool = async (name, args) => {
    const r = await mcp(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } },
      raw,
    );
    const result = r.body?.result;
    if (r.status !== 200 || !result || result.isError === true)
      throw new Error(`${name} 이 ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    return JSON.parse(result.content[0].text);
  };
  try {
    const channels = Object.values(await tool("list_channels", {})).find(Array.isArray) ?? [];
    const lists = await Promise.all(
      channels.map((c) => tool("list_conversations", { channelId: c.id }).catch(() => ({}))),
    );
    const conversation = lists.flatMap((l) => Object.values(l).find(Array.isArray) ?? [])[0];
    if (!conversation) throw new Error("표본에 대화가 없다");
    const made = await tool("publish_document", {
      conversationId: conversation.id,
      title: "smoke",
      format: "markdown",
      content: "# smoke\n\n<script>1</script>",
    });
    const address = `${base}/api/v1/orgs/default/documents/${made.documentId}/versions/1/content`;
    const page = await fetch(address, { headers: session });
    const html = await page.text();
    if (page.status !== 200 || !html.includes("<h1>smoke</h1>") || html.includes("<script"))
      throw new Error(`내용이 ${page.status} ${html.slice(-200)}`);
    if (!page.headers.get("content-security-policy")?.includes("sandbox")) throw new Error("CSP 가 없다");
  } catch (e) {
    failures.push(`단계 1: 문서 — ${e.message}`);
  }
}

// 단계 3: 옛 백업 명령은 새 명령을 말하고 실패한다 — 조용히 옛 SQLite 를 복사하지 않는다. 진짜 백업은 scripts/test/backup.test.sh
async function stage3() {
  const r = await runChild(process.execPath, ["dist/backup.js"], {
    cwd: appDir,
    env: { PATH: process.env.PATH },
  });
  if (r.code !== 1 || !r.output.includes("docker compose run --rm backup now"))
    failures.push(`단계 3: 옛 백업 명령이 exit ${r.code ?? r.signal} — ${JSON.stringify(r.output)}`);
}

// 단계 4: `config check` 가 비밀을 가려 보이고 exit 0, 옛 이름이 남으면 새 이름을 알리고 exit 1 이며 데이터 폴더를 건드리지 않는다
async function stage4() {
  const untouched = join(work, "untouched-data");
  const env = {
    PATH: process.env.PATH,
    DODOK_DATA_DIR: untouched,
    PUBLIC_URL: "https://dodok.example.com",
    AUTH_SECRET: randomBytes(32).toString("hex"),
    SECRET_ENCRYPTION_KEYS: secretKeys,
    DATABASE_URL: "postgres://u:url-password@127.0.0.1:1/x",
  };
  const ok = await runChild(process.execPath, ["dist/main.js", "config", "check"], { cwd: appDir, env });
  if (ok.code !== 0 || !ok.output.includes("PUBLIC_URL=https://dodok.example.com"))
    failures.push(`단계 4: config check 가 exit ${ok.code ?? ok.signal}`);
  if ([env.AUTH_SECRET, secretKeys, "url-password"].some((s) => ok.output.includes(s)))
    failures.push("단계 4: config check 의 출력에 비밀이 있다");
  const { AUTH_SECRET, ...rest } = env;
  const old = await runChild(process.execPath, ["dist/main.js"], {
    cwd: appDir,
    env: { ...rest, BETTER_AUTH_SECRET: AUTH_SECRET },
  });
  if (old.code !== 1 || !old.output.includes("BETTER_AUTH_SECRET: 새 이름은 AUTH_SECRET"))
    failures.push(`단계 4: 옛 이름에서 exit ${old.code ?? old.signal}, 새 이름을 알리지 않는다`);
  if (existsSync(untouched)) failures.push("단계 4: 설정 오류인데 데이터 폴더를 만들었다");
}

// 단계 5: 카드 변환기를 운영 번들과 같은 설정으로 묶어 node_modules 가 없는 자리에서 한 번 부른다 — 부팅은 변환기를 부르지 않는다
async function stage5() {
  const built = await runChild(
    process.execPath,
    ["scripts/build.mjs", "src/modules/surfaces/express.ts", join(appDir, "dist")],
    { cwd: serverDir },
  );
  if (built.code !== 0) return failures.push(`단계 5: 변환기를 묶지 못했다 — ${built.output.slice(-600)}`);
  const code = 'root = Column([go])\ngo = Button(Text("a"), action=Event("go"))';
  const script = `const { compileCreate } = await import("./dist/probe.js");
    console.log(JSON.stringify(compileCreate(${JSON.stringify(code)}, "srf_smoke")))`;
  const r = await runChild(process.execPath, ["--input-type=module", "-e", script], {
    cwd: appDir,
    env: { PATH: process.env.PATH },
  });
  if (r.code !== 0 || !r.output.includes('"action":{"event":{"name":"go"}}'))
    failures.push(`단계 5: 번들의 카드 변환이 exit ${r.code ?? r.signal} — ${r.output.slice(-600)}`);
}

async function stage2() {
  const run = startBundle(await freePort(), {});
  const timeout = setTimeout(() => run.child.kill("SIGKILL"), 15_000);
  await run.done;
  clearTimeout(timeout);
  if (run.code === 0 || run.code === null)
    failures.push(`단계 2: DODOK_MIGRATIONS_DIR 없이 exit ${run.code}(0 이 아니어야 한다)`);
  if (!run.stderr.includes("설정 오류: 운영 번들에는 DODOK_MIGRATIONS_DIR"))
    failures.push("단계 2: stderr 에 「설정 오류: 운영 번들에는 DODOK_MIGRATIONS_DIR」 가 없다");
}

try {
  await prepareApp();
  await prepareDb();
  await stage1();
  rmSync(dataDir, { recursive: true, force: true });
  await stage2();
  await stage3();
  await stage4();
  await stage5();
} catch (e) {
  failures.push(e instanceof Error ? e.message : String(e));
} finally {
  rmSync(work, { recursive: true, force: true });
  await dropDb();
}
// 중단됐으면 판정과 종료 코드는 abort 가 낸다 — 자식이 죽어 생긴 실패를 결과로 보고하지 않게
if (!interrupted) {
  console.log(
    failures.length === 0
      ? "bundle smoke: 0) 0.1.0 의 표본을 옮긴다  1) /healthz 200 · /socket.io/socket.io.js 400 · /mcp 401·initialize·tools/call · SIGTERM exit 0·clean 표지  2) DODOK_MIGRATIONS_DIR 없으면 설정 오류로 종료  3) 옛 백업 명령은 exit 1  4) config check · 옛 이름이면 exit 1  5) 카드 변환"
      : `bundle smoke: FAILED — ${failures.join(", ")}`,
  );
  process.exit(failures.length === 0 ? 0 : 1);
}
