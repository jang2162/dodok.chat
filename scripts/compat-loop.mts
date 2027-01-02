/**
 * compat-loop — 이미 공개한 러너·플러그인·데스크톱 앱이 떠 있는 서버에 그대로 붙는지 끝까지 돌려 본다.
 *
 *   DODOK_LOCAL_TOKEN=<로컬 로그인 토큰> pnpm compat-loop <서버 오리진> [--runner 0.19.0] [--plugin 0.2.0] [--only runner|plugin|surface] [--no-cards] [--no-forms] [--no-media] [--no-files]
 *
 * 버전 대신 `.tgz` 의 경로를 주면 아직 공개하지 않은 것을 설치한다. `--no-cards` 는 카드 도구(a2ui)를, `--no-forms` 는 카드의 입력 칸(a2uiForms)을
 * 모르는 서버에, `--no-media` 는 카드의 표와 첨부와 차트(a2uiMedia·a2uiCharts)를 모르는 서버에, `--no-files` 는 앞선 메시지의 첨부를 읽는 도구(attachmentRead)를 모르는 서버에 붙일 때 준다.
 * 서버가 컨테이너면 `--gateway-host` 로 컨테이너에서 이 컴퓨터를 부르는 이름을 준다(Lima 는 host.lima.internal).
 *
 * - 러너: npm 의 `@dodok/runner` 를 설치해 붙이고 글·파일·이미지·승인 런을 돌린다. CLI 는 그 설치본의 번들 claude 이고 모델 자리는
 *   packages/claude-runner/scripts/fake-messages-api.ts 다.
 * - 플러그인: npm 의 `@dodok/openclaw-plugin` 을 진짜 OpenClaw Gateway(저장소가 핀한 판)에 설치한다. claude 자리에는 정한 글만 답하는
 *   가짜를 둔다.
 * - surface: 데스크톱 앱·바깥 서비스가 기대는 주소와 답의 모양. 앱을 띄우지는 않는다.
 *
 * 모델을 부르지 않는다 — 진짜 로그인·API 키가 닿지 않게 HOME 도 환경도 새로 만든다. 만든 것은 모두 mktemp 폴더 안이고 끝나면 그 폴더만
 * 지운다. 서버에는 채널·에이전트·연결이 남으므로 버릴 DODOK_DATA_DIR 로 띄운 서버에만 쓴다. 줄마다 PASS/FAIL, 하나라도 FAIL 이면 exit 1.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { io, type Socket } from "socket.io-client";
import { canSignIn, givenFrom, headersOf, signIn, wireAuth } from "./sign-in.mjs";

type Json = Record<string, any>;

const root = resolve(import.meta.dirname, "..");
const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runner: { type: "string", default: "0.19.0" },
    plugin: { type: "string", default: "0.2.0" },
    only: { type: "string" },
    "no-cards": { type: "boolean", default: false },
    "no-forms": { type: "boolean", default: false },
    "no-media": { type: "boolean", default: false },
    "no-files": { type: "boolean", default: false },
    "gateway-host": { type: "string", default: "127.0.0.1" },
  },
});
/** npm 의 판이나 묶음 파일의 경로 */
const packageSpec = (name: string, given: string): string =>
  given.endsWith(".tgz") ? resolve(given) : `${name}@${given}`;
const isVersion = (given: string, actual: unknown): boolean => given.endsWith(".tgz") || actual === given;
const origin = (positionals[0] ?? "").replace(/\/+$/, "");
const given = givenFrom(process.env);
if (!origin || !canSignIn(given)) {
  console.error(
    "사용: DODOK_LOGIN=… DODOK_PASSWORD=… pnpm compat-loop <서버 오리진> [--runner 판] [--plugin 판] [--only runner|plugin|surface]",
  );
  process.exit(2);
}

const work = realpathSync(mkdtempSync(join(tmpdir(), "dodok-compat-")));
const home = join(work, "home");
mkdirSync(home, { recursive: true });
/** 자식에게 주는 환경 — 사람의 토큰·API 키·claude 로그인이 새지 않게 처음부터 만든다 */
const cleanEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
  HOME: home,
  TMPDIR: work,
  LANG: "en_US.UTF-8",
  SHELL: "/bin/bash",
  USER: "dodok-compat",
  ...extra,
});

/** 같은 서버에 여러 번 돌려도 이름이 겹치지 않게 */
const tag = randomBytes(3).toString("hex");
const run = promisify(execFile);
const children: { name: string; child: ChildProcess; output: () => string }[] = [];
const secrets: string[] = Object.values(given).filter((v) => v !== undefined);
let failures = 0;
let passes = 0;

const redact = (text: string) => secrets.reduce((t, s) => t.split(s).join("<가림>"), text);
function check(what: string, pass: boolean, detail = ""): void {
  if (pass) passes++;
  else failures++;
  console.log(`${pass ? "PASS" : "FAIL"}  ${what}${pass || !detail ? "" : ` — ${redact(detail)}`}`);
}

function start(
  name: string,
  cmd: string,
  args: string[],
  env: Record<string, string>,
  cwd = work,
): ChildProcess {
  const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let text = "";
  const keep = (b: Buffer) => (text = (text + b.toString()).slice(-200_000));
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  children.push({ name, child, output: () => text });
  return child;
}
const outputOf = (name: string) =>
  children
    .filter((c) => c.name === name)
    .at(-1)
    ?.output() ?? "";

async function stopAll(): Promise<void> {
  await Promise.all(
    children.map(
      ({ child }) =>
        new Promise<void>((done) => {
          if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return done();
          const group = -child.pid;
          const force = setTimeout(() => killGroup(group, "SIGKILL"), 8_000);
          child.once("exit", () => {
            clearTimeout(force);
            done();
          });
          killGroup(group, "SIGTERM");
        }),
    ),
  );
}
function killGroup(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(group, signal);
  } catch {
    // 이미 끝났다
  }
}

async function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
}

async function until<T>(what: string, ms: number, look: () => Promise<T | undefined | false>): Promise<T> {
  let last: unknown;
  for (const end = Date.now() + ms; Date.now() < end;) {
    try {
      const found = await look();
      if (found) return found;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${ms / 1000}초 안에 오지 않았다: ${what}${last ? ` (${String(last)})` : ""}`);
}

// ── REST·wire ──

/** `signIn` 이 준 머리말 한 줄 */
let session = "";
async function http(
  method: string,
  path: string,
  init: { body?: unknown; headers?: Record<string, string>; auth?: string } = {},
) {
  const raw = init.body instanceof Uint8Array;
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(init.auth === undefined
        ? headersOf(session)
        : init.auth
          ? { authorization: `Bearer ${init.auth}` }
          : {}),
      ...(init.body === undefined || raw ? {} : { "content-type": "application/json" }),
      ...init.headers,
    },
    ...(init.body === undefined
      ? {}
      : { body: raw ? (init.body as Uint8Array<ArrayBuffer>) : JSON.stringify(init.body) }),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let body: any = null;
  try {
    body = JSON.parse(bytes.toString());
  } catch {
    // JSON 이 아니다
  }
  return { status: res.status, headers: res.headers, bytes, body };
}
async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await http(method, `/api/v1${path}`, body === undefined ? {} : { body });
  if (res.status >= 300)
    throw new Error(`${method} ${path} → ${res.status} ${res.bytes.toString().slice(0, 300)}`);
  return res.body;
}

let wire: Socket;
async function openWire(): Promise<void> {
  wire = io(origin, {
    ...wireAuth(session, 1),
    transports: ["websocket"],
    reconnection: false,
    forceNew: true,
  });
  await new Promise<void>((done, reject) => {
    wire.once("connect", () => done());
    wire.once("connect_error", reject);
  });
}
async function emit(event: string, payload: unknown): Promise<any> {
  const res = (await wire.timeout(15_000).emitWithAck(event, payload)) as Json;
  if (!res.ok) throw new Error(`${event} → ${JSON.stringify(res.error)}`);
  return res.data;
}

type Talk = { run: Json; answers: Json[]; events: string[]; messageId: string };
/** 새 세션에서 에이전트를 부르고 그 런이 끝날 때까지 본다 */
async function talk(channelId: string, agentId: string, text: string, more: Json = {}): Promise<Talk> {
  const messages: Json[] = [];
  const events: string[] = [];
  const onMessage = ({ message }: Json) => void messages.push(message);
  const onEvent = ({ event }: Json) => void events.push(event.type);
  const onApproval = ({ approval }: Json) => {
    events.push("approval.requested");
    void emit("approval.resolve", { approvalId: approval.id, decision: "allow-once" }).catch((e) =>
      events.push(`approval 실패 ${String(e)}`),
    );
  };
  wire.on("message.created", onMessage);
  wire.on("run.event", onEvent);
  wire.on("approval.requested", onApproval);
  try {
    await emit("channel.subscribe", { channelId });
    const clientMsgId = randomUUID();
    // 부분이 늘어 한 사람의 글 속도 제한에 닿는다. 앱처럼 기다렸다 같은 글을 다시 보낸다
    const sent = await until("글 보내기", 70_000, () =>
      emit("message.send", {
        channelId,
        clientMsgId,
        bodyMd: `<@a:${agentId}> ${text}`,
        newConversation: {},
        ...more,
      }).catch(async (e: Error) => {
        if (!e.message.includes("RATE_LIMITED")) return { failed: e };
        await new Promise((next) => setTimeout(next, 3_000));
        return undefined;
      }),
    );
    if (sent.failed) throw sent.failed;
    const conversationId = sent.message.conversationId as string;
    const done = await until(`「${text}」 런의 끝`, 90_000, async () => {
      const { runs } = await api("GET", `/channels/${channelId}/runs`);
      return (runs as Json[]).find(
        (r) => r.conversationId === conversationId && ["done", "error", "aborted"].includes(r.status),
      );
    });
    const answers = () =>
      messages.filter((m) => m.conversationId === conversationId && m.authorType === "agent");
    // 정본이 런 종료보다 조금 늦게 올 수 있다. 카드나 파일은 도구가 도중에 보낸 글이라, 그것이 왔다고 답이 온 것은 아니다
    await until("에이전트의 답", 5_000, async () =>
      answers().some((m) => !m.surface && !m.attachments?.length),
    ).catch(() => undefined);
    return {
      run: done,
      answers: answers(),
      events,
      messageId: sent.message.id,
    };
  } finally {
    wire.off("message.created", onMessage);
    wire.off("run.event", onEvent);
    wire.off("approval.requested", onApproval);
  }
}
const talked = (t: Talk) =>
  `${t.run.status} ${JSON.stringify(t.run.error ?? null)} 답=${JSON.stringify(t.answers.map((a) => a.bodyMd)).slice(0, 300)}`;

/** 1×1 PNG */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
async function upload(
  channelId: string,
  file: { name: string; type: string; body: Uint8Array } = {
    name: "점 하나.png",
    type: "image/png",
    body: PNG,
  },
): Promise<Json> {
  const res = await http("POST", `/api/v1/attachments?channelId=${channelId}`, {
    body: file.body,
    headers: { "content-type": file.type, "x-dodok-file-name": encodeURIComponent(file.name) },
  });
  if (res.status >= 300) throw new Error(`첨부 올리기 → ${res.status} ${res.bytes.toString()}`);
  return res.body.attachment ?? res.body;
}

// ── 러너 ──

async function runnerPart(): Promise<void> {
  console.log(`\n== 러너 @dodok/runner@${opts.runner}`);
  const prefix = join(work, "runner");
  await run(
    "npm",
    ["install", "--prefix", prefix, "--no-audit", "--no-fund", packageSpec("@dodok/runner", opts.runner)],
    {
      env: cleanEnv(),
      maxBuffer: 1 << 24,
    },
  );
  const issued = await api("POST", "/setup/runner-tokens", { label: "compat-runner" });
  secrets.push(issued.token);
  const tokenFile = join(home, ".dodok-runner/token");
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, issued.token, { mode: 0o600 });
  const runnerId = issued.record.id as string;

  const project = join(work, "roots/proj");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "hx-out.txt"), "러너가 올리는 파일\n");
  writeFileSync(join(project, "hx-doc.md"), "# 결론\n\n![그림](hx-doc.png)\n");
  writeFileSync(join(project, "hx-doc.png"), PNG);
  const fakePort = await freePort();
  start(
    "fake-api",
    process.execPath,
    [
      join(root, "packages/claude-runner/scripts/fake-messages-api.ts"),
      "--port",
      String(fakePort),
      "--out",
      join(work, "api"),
    ],
    cleanEnv(),
  );
  const claude = join(
    prefix,
    `node_modules/@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`,
  );
  if (!existsSync(claude)) throw new Error(`번들 claude 가 없다: ${claude}`);
  const wrapper = join(work, "bin/claude");
  mkdirSync(dirname(wrapper), { recursive: true });
  // 러너는 ANTHROPIC_* 를 CLI 로 넘기지 않는다 — 가짜 API 주소는 감싸개가 얹는다
  writeFileSync(
    wrapper,
    `#!/bin/sh
exec /usr/bin/env ANTHROPIC_BASE_URL=http://127.0.0.1:${fakePort} ANTHROPIC_API_KEY=sk-ant-fake-harness-0000 \\
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1 "${claude}" "$@"
`,
  );
  chmodSync(wrapper, 0o755);
  const config = join(work, "runner.json");
  writeFileSync(
    config,
    JSON.stringify({
      serverUrl: origin,
      tokenFile,
      maxConcurrentRuns: 1,
      roots: [{ id: "src", path: join(work, "roots"), label: "compat" }],
      browse: true,
      programs: {
        claude: {
          configDir: join(work, "claude-config"),
          executable: wrapper,
          maxPermissionMode: "acceptEdits",
        },
      },
    }),
  );
  start(
    "runner",
    process.execPath,
    [join(prefix, "node_modules/@dodok/runner/dist/main.js"), "--config", config],
    cleanEnv(),
  );
  const line = await until("러너의 접속", 40_000, async () =>
    ((await api("GET", "/runners")).runners as Json[]).find((r) => r.id === runnerId && r.connected),
  );
  check(
    `러너가 붙는다 — 판 ${line.runnerVersion}`,
    isVersion(opts.runner, line.runnerVersion),
    JSON.stringify(line),
  );

  const self = await http("GET", "/api/v1/setup/runner-tokens/self", { auth: issued.token });
  check(
    "러너 토큰 자기 확인(데스크톱 앱이 부른다)",
    self.status === 200 && self.body?.id === runnerId && typeof self.body?.label === "string",
    `${self.status} ${self.bytes}`,
  );
  const listed = await http("GET", `/api/v1/runners/${runnerId}/fs?rootId=src`);
  check(
    "폴더 둘러보기",
    listed.status === 200 && listed.body.entries.some((e: Json) => e.name === "proj"),
    `${listed.bytes}`,
  );

  const created = await api("POST", `/runners/${runnerId}/projects`, { rootId: "src", relPath: "proj" });
  const projectId = (created.project ?? created).id as string;
  const { agent } = await api("POST", "/agents", {
    provider: "runner",
    runnerProjectId: projectId,
    program: "claude",
    handle: `compat-runner-${tag}`,
    name: `compat-runner-${tag}`,
  });
  const { channel } = await api("POST", "/channels", { name: `compat-runner-${tag}` });
  await api("POST", `/channels/${channel.id}/members`, { memberType: "agent", memberId: agent.id });

  const text = await talk(channel.id, agent.id, "HX-TEXT");
  check("글로 답한다", text.run.status === "done" && text.answers.length === 1, talked(text));
  check("스트리밍 이벤트가 온다", text.events.includes("TEXT_MESSAGE_CONTENT"), text.events.join(","));

  const post = await talk(channel.id, agent.id, "HX-POST-IN");
  const file = post.answers.flatMap((a) => a.attachments as Json[]).find((a) => a.name === "hx-out.txt");
  check(
    "러너가 파일을 올린다(/runner/attachments)",
    post.run.status === "done" && file !== undefined,
    talked(post),
  );
  if (file) {
    const got = await http("GET", `/api/v1/attachments/${file.id}?download=1`);
    check(
      "첨부를 옛 주소로 내려받는다",
      got.status === 200 &&
        got.bytes.toString() === "러너가 올리는 파일\n" &&
        /attachment/.test(got.headers.get("content-disposition") ?? ""),
      `${got.status} ${got.headers.get("content-disposition")}`,
    );
  }

  const image = await upload(channel.id);
  const seen = await talk(channel.id, agent.id, "HX-TEXT 그림", { attachments: [image.id] });
  const sentImage = readFileSync(join(work, "api/requests.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Json).length;
  check(
    "이미지가 달린 글에 답한다",
    seen.run.status === "done" && seen.answers.length === 1 && sentImage > 0,
    talked(seen),
  );

  const bash = await talk(channel.id, agent.id, "HX-BASH");
  check(
    "승인 카드를 허용하면 도구가 돈다",
    bash.run.status === "done" &&
      bash.events.includes("approval.requested") &&
      existsSync(join(project, "hx-note.txt")),
    `${talked(bash)} ${bash.events.join(",")}`,
  );
  const bundle = join(prefix, "node_modules/@dodok/runner/dist");
  const refuses = bundleHas(bundle, LONG_COMMAND_MARK);
  const long = await talk(channel.id, agent.id, "HX-LONG-BASH");
  check(
    refuses ? "다 보일 수 없는 명령은 묻지 않고 거부한다" : "옛 러너면 끝이 잘린 명령도 묻는다",
    long.run.status === "done" &&
      long.events.includes("approval.requested") === !refuses &&
      existsSync(join(project, "hx-long.txt")) === !refuses,
    `${talked(long)} ${long.events.join(",")}`,
  );
  await documentPart("HX-DOC", channel.id, agent.id, (line.capabilities as string[]).includes("documents"));
  await cardPart("HX-CARD", channel.id, agent.id, (line.capabilities as string[]).includes("a2ui"));
  await formPart(channel.id, agent.id, bundleHas(bundle, FORMS_MARK));
  await mediaPart(channel.id, agent.id, bundleHas(bundle, MEDIA_MARK));
  await filePart(channel.id, agent.id, bundleHas(bundle, FILES_MARK), (mark) =>
    readdirSync(join(work, "api")).some(
      (f) => f.endsWith(".json") && readFileSync(join(work, "api", f), "utf8").includes(mark),
    ),
  );
}

const bundleHas = (dir: string, mark: string): boolean =>
  readdirSync(dir).some((f) => f.endsWith(".js") && readFileSync(join(dir, f), "utf8").includes(mark));

/** 다 보일 수 없는 명령을 거부하는 러너에만 있는 글(claude-runner `approval-text.ts`) */
const LONG_COMMAND_MARK = "no one was asked and it did not run";
/** 붙인 파일의 내용을 전하는 러너와 플러그인에만 있는 글(shared `control/attachment-tool.ts`). 번들은 한글을 이스케이프하므로 영문으로 찾는다 */
const FILES_MARK = "Read a file attached to an earlier message";
/**
 * 사람이 붙인 파일. 부른 글의 파일은 러너(플러그인)만 새것이면 내용이 간다. 앞선 메시지의 파일을 읽는 도구는 서버까지 알아야 있다.
 * `saw` 는 모델 자리가 그 글을 받았는가
 */
async function filePart(
  channelId: string,
  agentId: string,
  knows: boolean,
  saw: (mark: string, said: Talk) => boolean,
): Promise<void> {
  const mark = `COMPATMARK-${randomBytes(6).toString("hex")}`;
  const file = await upload(channelId, {
    name: "인수인계 메모.md",
    type: "text/markdown",
    body: Buffer.from(`# 메모\n\n${mark}\n`),
  });
  const given = await talk(channelId, agentId, "HX-TEXT 파일", { attachments: [file.id] });
  check(
    knows ? "부른 글에 붙인 파일의 내용이 모델에 간다" : "옛것이면 파일의 내용은 가지 않고 실행은 끝난다",
    given.run.status === "done" && saw(mark, given) === knows,
    talked(given),
  );
  const read = await talk(channelId, agentId, `HX-READ-ATT ${given.messageId} ${file.id}`);
  const able = knows && !opts["no-files"];
  check(
    able ? "앞선 메시지의 파일을 도구로 읽는다" : "한쪽이 옛것이면 앞선 메시지의 파일을 읽는 도구가 없다",
    read.run.status === "done" &&
      (able ? read.answers.some((m) => m.bodyMd.includes(mark)) : /is_error=true|NO_TOOL/.test(talked(read))),
    talked(read),
  );
}

/**
 * 에이전트가 문서를 만든다(문서 스펙 6.2). 서버와 러너(플러그인)가 모두 알 때만 도구가 있다 — 한쪽이 옛것이면 그 도구가 없을 뿐 실행은
 * 끝까지 돌고 문서는 생기지 않는다
 */
async function documentPart(
  prompt: string,
  channelId: string,
  agentId: string,
  able: boolean,
): Promise<void> {
  const list = async () => await api("GET", `/orgs/default/documents?channelId=${channelId}`);
  const before = await list();
  // 비었을 때 이 칸을 주는 서버가 문서 도구를 받는 서버다
  const serves = "agentsPublish" in before;
  if (serves)
    check("서버가 이 에이전트의 문서 도구를 안다", before.agentsPublish === able, JSON.stringify(before));
  const said = await talk(channelId, agentId, prompt);
  const docs = (await list()).data as Json[];
  if (!serves || !able) {
    check(
      `문서 도구가 없다(${serves ? "러너나 플러그인이" : "서버가"} 옛것) — 실행은 끝난다`,
      said.run.status === "done" && docs.length === 0 && /is_error=true|NO_TOOL/.test(talked(said)),
      talked(said),
    );
    return;
  }
  check(
    "에이전트가 파일로 문서를 만든다",
    said.run.status === "done" && docs.length === 1 && docs[0]!.author.type === "agent",
    talked(said),
  );
  if (!docs[0]) return;
  const content = await http("GET", `/api/v1/orgs/default/documents/${docs[0].id}/versions/1/content`);
  check(
    "그림이 문서 안에 들어 있다",
    content.status === 200 && content.bytes.toString().includes('src="data:image/png;base64,'),
    `${content.status}`,
  );
}

/**
 * 에이전트가 카드를 보내고 고치고, 사람이 누른다(A2UI 스펙 5.7). 문서와 같이 한쪽이 옛것이면 그 도구가 없을 뿐 실행은 끝까지 돈다.
 * 옛 서버는 모르는 능력을 버리므로 러너의 `able` 은 서버까지 안다는 뜻이다. 플러그인은 `--no-cards` 로 서버가 모른다고 알려 준다
 */
async function cardPart(prompt: string, channelId: string, agentId: string, able: boolean): Promise<void> {
  const said = await talk(channelId, agentId, prompt);
  const stored = async (id: string) =>
    ((await emit("channel.subscribe", { channelId, lastSeq: 0 })).messages as Json[]).find(
      (m) => m.id === id,
    );
  if (!able) {
    check(
      "카드 도구가 없다(한쪽이 옛것) — 실행은 끝난다",
      said.run.status === "done" &&
        said.answers.every((m) => m.surface === undefined) &&
        /is_error=true|NO_TOOL/.test(talked(said)),
      talked(said),
    );
    return;
  }
  const sent = said.answers.find((m) => m.surface);
  const card = sent && (await stored(sent.id));
  const surface = card?.surface?.message.createSurface as Json | undefined;
  check(
    "에이전트가 카드를 보내고 같은 자리에서 고친다",
    said.run.status === "done" && surface?.dataModel.done === 8 && card?.surface.revision === 2,
    `${talked(said)} ${JSON.stringify(card?.surface)}`,
  );
  if (!card || !surface) return;
  const press = (done: number) =>
    emit("surface.action", {
      messageId: card.id,
      surfaceId: surface.surfaceId,
      sourceComponentId: "stop",
      componentsRevision: 1,
      inputs: {},
      seenContext: { done },
      seenTexts: ["중지"],
    });
  const stale = await press(3).catch((e: Error) => e.message);
  check("고치기 전 값을 보고 누른 것은 거절한다", /CONFLICT/.test(String(stale)), JSON.stringify(stale));
  await press(8);
  const done = await until("누른 뒤의 실행", 60_000, async () =>
    ((await api("GET", `/channels/${channelId}/runs`)).runs as Json[]).find(
      (r) => r.triggerKind === "interaction" && r.status === "done",
    ),
  );
  check("누른 것이 에이전트의 다음 실행이 된다", done.agentId === agentId, JSON.stringify(done));
}

/** 폼을 아는 러너와 플러그인의 `show_ui` 설명에만 있는 글(shared `surfaces/tools.ts`) */
const FORMS_MARK = "Forms: use one when";
/**
 * 입력 칸이 있는 카드(A2UI 스펙 5부 「호환」). `knows` 는 이 러너(플러그인)가 폼을 아는가 — 서버까지 알 때만 도구의 설명에 폼이 있어야
 * 한다. 서버가 알면 옛 러너가 보낸 폼도 받는다. `ui` 는 글 하나라 가르는 것은 서버다
 */
async function formPart(channelId: string, agentId: string, knows: boolean): Promise<void> {
  const serverKnows = !opts["no-cards"] && !opts["no-forms"];
  const said = await talk(channelId, agentId, "HX-FORM");
  const described = talked(said).includes("forms=true");
  check(
    knows && serverKnows ? "도구의 설명에 폼이 있다" : "한쪽이 폼을 모르면 도구의 설명에 폼이 없다",
    said.run.status === "done" && described === (knows && serverKnows),
    talked(said),
  );
  const card = said.answers.find((m) => m.surface);
  if (!serverKnows || !card) {
    check("폼이 가지 않아도 실행은 끝난다", said.run.status === "done" && !card, talked(said));
    return;
  }
  const send = (room: string[]) =>
    emit("surface.action", {
      messageId: card.id,
      surfaceId: card.surface.message.createSurface.surfaceId,
      sourceComponentId: "send",
      componentsRevision: 1,
      inputs: { title: "하네스 회의", room },
      seenContext: { form: { title: "하네스 회의", room } },
      seenTexts: ["예약"],
    });
  const refused = await send(["없는 방"]).catch((e: Error) => e.message);
  check("선택지에 없는 값은 거절한다", /VALIDATION/.test(String(refused)), JSON.stringify(refused));
  await send(["B룸"]);
  const saved = ((await emit("channel.subscribe", { channelId, lastSeq: 0 })).messages as Json[]).find(
    (m) => m.id === card.id,
  );
  check(
    "보낸 값이 기록에 남는다",
    JSON.stringify(saved?.interactions).includes("하네스 회의"),
    JSON.stringify(saved?.interactions),
  );
}

/** 표와 첨부와 차트를 아는 러너와 플러그인의 `show_ui` 설명의 마지막 문장. 이것이 모델에 닿으면 긴 설명이 잘리지 않은 것이다 */
const MEDIA_MARK = "share one unit; write it in label.";
/** 표, 차트, 이미지, 파일이 든 카드(A2UI 스펙 6부·7부). 한쪽이 모르면 설명이 없고, 그래도 보낸 카드는 거절되며 실행은 끝난다 */
async function mediaPart(channelId: string, agentId: string, knows: boolean): Promise<void> {
  const able = knows && !opts["no-cards"] && !opts["no-media"];
  const said = await talk(channelId, agentId, "HX-TABLE");
  check(
    able ? "표와 차트의 설명이 끝까지 실린다" : "한쪽이 표와 차트를 모르면 그 설명이 없다",
    said.run.status === "done" && talked(said).includes("media=true") === able,
    talked(said),
  );
  const card = said.answers.find((m) => m.surface);
  if (!able) {
    check("표가 가지 않아도 실행은 끝난다", said.run.status === "done" && !card, talked(said));
    return;
  }
  const names = ((card?.attachments ?? []) as Json[]).map((a) => a.name);
  check(
    "작업 폴더의 파일을 실은 카드가 간다",
    names.join() === "hx-doc.png,hx-doc.md" &&
      JSON.stringify(card?.surface).includes("artifact://hx-doc.png"),
    `${talked(said)} ${names.join()}`,
  );
}

// ── 플러그인 ──

async function pluginPart(): Promise<void> {
  console.log(`\n== 플러그인 @dodok/openclaw-plugin@${opts.plugin}`);
  const { stdout } = await run(
    "npm",
    ["pack", "--silent", "--pack-destination", work, packageSpec("@dodok/openclaw-plugin", opts.plugin)],
    {
      env: cleanEnv(),
      cwd: work,
    },
  );
  const tgz = join(work, stdout.trim().split("\n").at(-1) as string);
  const cliDir = realpathSync(join(root, "packages/openclaw-plugin/node_modules/openclaw"));
  const manifest = JSON.parse(readFileSync(join(cliDir, "package.json"), "utf8")) as {
    version: string;
    bin: Json;
  };
  const cli = join(cliDir, manifest.bin.openclaw as string);

  const fakeBin = join(work, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  const fakeClaude = join(fakeBin, "claude");
  writeFileSync(
    fakeClaude,
    FAKE_CLAUDE.replace("__LOG__", join(work, "fake-claude.log")).replace("__NODE__", process.execPath),
  );
  chmodSync(fakeClaude, 0o755);

  const gatewayToken = randomBytes(24).toString("hex");
  secrets.push(gatewayToken);
  const port = await freePort();
  const base = cleanEnv();
  const env = {
    ...base,
    // CLI 가 머신에 깔린 더 새 Node 로 스스로 다시 뜨지 않게 — 판이 섞이면 상태 DB 를 여는 데 실패했다
    OPENCLAW_NODE_UPDATE_RESPAWNED: "1",
    PATH: `${fakeBin}:${base.PATH}`,
    OPENCLAW_HOME: join(work, "openclaw"),
    OPENCLAW_GATEWAY_TOKEN: gatewayToken,
  };
  mkdirSync(env.OPENCLAW_HOME, { recursive: true });
  const openclaw = async (...args: string[]) => {
    try {
      return await run(process.execPath, [cli, ...args], {
        env,
        cwd: work,
        maxBuffer: 1 << 24,
        timeout: 120_000,
      });
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string };
      throw new Error(
        `openclaw ${args.slice(0, 2).join(" ")}: ${redact(`${err.stdout ?? ""}${err.stderr ?? ""}`).slice(-800)}`,
      );
    }
  };
  const patch = async (name: string, value: unknown) => {
    const file = join(work, `${name}.json`);
    writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    await openclaw("config", "patch", "--file", file);
  };
  // live-smoke 「새 상태의 Gateway 설정」 — cron 을 끄지 않으면 내장 주간 작업이 모델을 부르려 한다
  await patch("base", {
    gateway: { mode: "local" },
    agents: {
      defaults: {
        model: "anthropic/claude-opus-5",
        models: { "anthropic/claude-opus-5": { agentRuntime: { id: "claude-cli" } } },
      },
    },
    tools: { agentToAgent: { enabled: false }, sessions: { visibility: "tree" } },
    plugins: { entries: { bonjour: { enabled: false } } },
    cron: { enabled: false },
  });
  await openclaw("plugins", "install", tgz, "--force", "--accept-capabilities");

  const gateway = await api("POST", "/gateways", {
    name: `compat-${tag}`,
    url: `ws://${opts["gateway-host"]}:${port}`,
    token: gatewayToken,
  });
  const gatewayId = (gateway.gateway ?? gateway).id as string;
  const issued = await api("POST", `/gateways/${gatewayId}/bridge-tokens`, { label: "compat" });
  secrets.push(issued.token);
  const account = issued.pluginConfig as Json;
  // 발급 조각의 주소는 공개 주소다 — 여기서는 서버에 바로 붙인다
  account.channels.dodok.accounts.default.bridgeUrl = `${origin.replace(/^http/, "ws")}/bridge`;
  await patch("bridge", account);
  start(
    "gateway",
    process.execPath,
    [cli, "gateway", "run", "--auth", "token", "--port", String(port), "--bind", "loopback"],
    env,
  );
  const line = await until("플러그인의 접속", 45_000, async () => {
    const status = await api("GET", "/setup/status");
    return (status.gateways as Json[]).find(
      (g) => g.id === gatewayId && g.gateway?.state === "connected" && g.bridge.state === "connected",
    );
  });
  check(
    `플러그인이 붙는다 — 판 ${line.bridge.plugin?.version}, OpenClaw ${manifest.version}`,
    isVersion(opts.plugin, line.bridge.plugin?.version),
    JSON.stringify(line.bridge),
  );

  const { agent } = await api("POST", "/agents", {
    providerAgentId: "main",
    handle: `compat-main-${tag}`,
    name: `compat-main-${tag}`,
    gatewayId,
  });
  const { channel } = await api("POST", "/channels", { name: `compat-plugin-${tag}` });
  await api("POST", `/channels/${channel.id}/members`, { memberType: "agent", memberId: agent.id });
  const command = await talk(channel.id, agent.id, "/status");
  check(
    "Gateway 가 명령에 답한다(/status)",
    command.run.status === "done" && command.answers.length > 0,
    talked(command),
  );
  const plain = await talk(channel.id, agent.id, "안녕하세요");
  check(
    "에이전트의 답이 정본으로 저장된다",
    plain.run.status === "done" && plain.answers.some((a) => a.bodyMd.includes("FAKE_CLI_DONE")),
    talked(plain),
  );

  const workspace = join(env.OPENCLAW_HOME, ".openclaw/workspace");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "hx-doc.md"), "# 결론\n\n![그림](hx-doc.png)\n");
  writeFileSync(join(workspace, "hx-doc.png"), PNG);
  const pluginManifest = readFileSync(
    join(work, "openclaw/.openclaw/extensions/dodok/openclaw.plugin.json"),
    "utf8",
  );
  await documentPart("HX-DOC", channel.id, agent.id, pluginManifest.includes("dodok_publish_document"));
  await cardPart(
    "HX-CARD",
    channel.id,
    agent.id,
    !opts["no-cards"] && pluginManifest.includes("dodok_show_ui"),
  );
  const pluginDist = join(work, "openclaw/.openclaw/extensions/dodok/dist");
  await formPart(channel.id, agent.id, bundleHas(pluginDist, FORMS_MARK));
  await mediaPart(channel.id, agent.id, bundleHas(pluginDist, MEDIA_MARK));
  await filePart(channel.id, agent.id, bundleHas(pluginDist, FILES_MARK), (mark, said) =>
    said.answers.some((m) => m.bodyMd.includes(`seen=${mark}`)),
  );

  const uploaded = await http("POST", "/bridge/attachments", {
    auth: issued.token,
    body: PNG,
    headers: {
      "content-type": "image/png",
      "x-dodok-file-name": "a.png",
      "x-dodok-conversation-id": plain.run.conversationId as string,
    },
  });
  check(
    "플러그인 토큰으로 첨부를 올린다(/bridge/attachments)",
    uploaded.status < 300,
    `${uploaded.status} ${uploaded.bytes}`,
  );
  const packed = await http("GET", "/api/v1/setup/plugin.tgz", { auth: issued.token });
  // 서버가 플러그인 파일을 품지 않았으면(소스 실행) 404 — 토큰이 거절되지 않는 것만 본다
  check(
    "플러그인이 자기 업데이트 파일의 주소를 부른다",
    packed.status === 200 || packed.status === 404,
    `${packed.status}`,
  );
}

const FORM_UI = `$/f = {title: "", room: []}
root = Column([title, room, send])
title = TextField("제목", $/f/title, checks=[?required()])
room = ChoicePicker("회의실", ["A룸", "B룸"], $/f/room, checks=[?required()])
send = Button(Text("예약"), action=Event("book", {form: $/f}))`;
const TABLE_UI = `$/rows = [["12월 30일", 12.5], ["12월 31일", 14]]
root = Column([t, c, i, f])
t = Table("비용", ["날짜", "비용($)"], $/rows, total=["합계", {sum: true}])
c = Chart("비용($)", "bar", ["날짜", "비용"], $/rows)
i = Image("artifact://hx-doc.png", "그림")
f = File("artifact://hx-doc.md")`;
const CARD_UI = `$/done = 3
root = Column([bar, stop])
bar = Progress(label="하네스", value=$/done, max=8)
stop = Button(Text("중지"), action=Event("stop", {done: $/done}))`;

/** Gateway 가 띄우는 claude 자리 — 제어 요청에는 빈 답을, 사용자 턴에는 정한 글을 준다 */
const FAKE_CLAUDE = `#!__NODE__
const fs = require("node:fs");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const argv = process.argv.slice(2);
fs.appendFileSync("__LOG__", JSON.stringify(argv.map((a) => a.slice(0, 80))) + "\\n");
if (argv.includes("--version")) { console.log("2.1.330 (Claude Code)"); process.exit(0); }
if (argv[0] === "auth") { out({ loggedIn: true }); process.exit(0); }
if (!argv.includes("-p") && !argv.includes("--print")) process.exit(1);
const at = argv.indexOf("--session-id");
const session_id = at >= 0 ? argv[at + 1] : "00000000-0000-4000-8000-00000000c0de";
let buf = "";
// 진짜 CLI 처럼 입력이 닫힐 때까지 살아 다음 말에도 답한다 — 답하고 곧 꺼지면 OpenClaw 가 꺼지는 프로세스에 다음 말을 보내 실패한다
let turns = 0;
let ended = false;
const quit = () => { if (ended && turns === 0) process.exit(0); };
process.stdin.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\\n")) >= 0; ) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.type === "control_request")
      out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
    if (m.type === "user") { turns += 1; turn(JSON.stringify(m)); }
  }
});
process.stdin.on("end", () => { ended = true; quit(); });
// Gateway 의 루프백 MCP 로 dodok_* 도구를 부른다. 도구가 없으면 NO_TOOL
async function useTool(name, args, then) {
  const cfg = JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers.openclaw;
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const [k, v] of Object.entries(cfg.headers || {})) headers[k] = String(v).replace(/\\$\\{([A-Z0-9_]+)\\}/g, (_, n) => process.env[n] || "");
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(cfg.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await res.text();
    return JSON.parse(text.startsWith("{") ? text : text.split("\\n").find((l) => l.startsWith("data:")).slice(5));
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } });
  const listed = (await rpc("tools/list", {})).result.tools;
  const tools = listed.map((t) => t.name);
  if (!tools.includes(name)) return "NO_TOOL";
  let called = await rpc("tools/call", { name, arguments: args });
  if (then) called = await rpc("tools/call", then(called.result.content[0].text));
  const forms = JSON.stringify(args).includes("TextField") ? "forms=" + JSON.stringify(listed).includes("Forms: use one when") + " " : "";
  const media = JSON.stringify(args).includes("Chart(") ? "media=" + (JSON.stringify(listed).includes("share one unit; write it in label.") && Number(process.env.CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH) > listed.find((t) => t.name === name).description.length) + " " : "";
  const all = JSON.stringify(called.result || called.error);
  return forms + media + seen(all) + all.slice(0, 400);
}
const seen = (text) => { const m = /COMPATMARK-[0-9a-f]+/.exec(text); return m ? "seen=" + m[0] + " " : ""; };
function turn(asked) {
  const usage = { input_tokens: 0, output_tokens: 0 };
  out({ type: "system", subtype: "init", session_id, model: "fake", tools: [] });
  setTimeout(async () => {
    const used = asked.includes("HX-DOC") ? useTool("dodok_publish_document", { title: "하네스 문서", path: "hx-doc.md" })
      : asked.includes("HX-CARD") && !asked.includes("a2ui action") ? useTool("dodok_show_ui", { text: "하네스가 카드를 보냅니다.", ui: ${JSON.stringify(CARD_UI)} },
          (sent) => ({ name: "dodok_update_ui", arguments: { surfaceId: JSON.parse(sent).surfaceId, ui: "$/done = 8" } }))
      : asked.includes("HX-FORM") && !asked.includes("a2ui action") ? useTool("dodok_show_ui", { text: "하네스가 폼을 보냅니다.", ui: ${JSON.stringify(FORM_UI)} })
      : asked.includes("HX-TABLE") ? useTool("dodok_show_ui", { text: "하네스가 표를 보냅니다.", files: ["hx-doc.png", "hx-doc.md"], ui: ${JSON.stringify(TABLE_UI)} })
      : asked.includes("HX-READ-ATT") ? useTool("dodok_read_attachment", ((m) => ({ messageId: m[1], attachmentId: m[2] }))(/HX-READ-ATT ([0-9a-f-]+) ([0-9a-f-]+)/.exec(asked)))
      : undefined;
    const text = "FAKE_CLI_DONE " + seen(asked) + (used ? " " + (await used.catch((e) => "MCP 실패 " + e.message)) : "");
    out({ type: "assistant", session_id, message: { id: "msg_fake", type: "message", role: "assistant", model: "fake", content: [{ type: "text", text }], stop_reason: "end_turn", usage } });
    out({ type: "result", subtype: "success", is_error: false, result: text, session_id, total_cost_usd: 0, usage });
    turns -= 1;
    quit();
  }, 300);
}
setTimeout(() => process.exit(0), 300000);
`;

// ── 데스크톱 앱·바깥 서비스 ──

async function surfacePart(): Promise<void> {
  console.log("\n== 데스크톱 앱과 바깥에서 부르는 주소");
  // 앱(server.rs looks_like_dodok)은 401 의 JSON 에 글자 code 가 있거나 200 의 JSON 객체면 dodok 서버로 본다
  const anonymous = await fetch(`${origin}/api/v1/auth/me`, { headers: { accept: "application/json" } });
  const envelope = (await anonymous.json().catch(() => null)) as Json | null;
  check(
    "로그인 전 auth/me 가 401 과 { code, message }",
    anonymous.status === 401 && envelope?.code === "UNAUTHORIZED" && typeof envelope?.message === "string",
    `${anonymous.status} ${JSON.stringify(envelope)}`,
  );
  const missing = await http("GET", "/api/v1/no-such-route");
  check(
    "없는 API 주소가 404 JSON",
    missing.status === 404 && missing.body?.statusCode === 404 && missing.body?.error === "Not Found",
    `${missing.bytes}`,
  );
  const invalid = await http("POST", "/api/v1/channels", { body: { name: "" } });
  check(
    "틀린 본문이 400 { code: VALIDATION }",
    invalid.status === 400 && invalid.body?.code === "VALIDATION",
    `${invalid.bytes}`,
  );
  const health = await http("GET", "/healthz");
  check(
    "/healthz 가 { ok: true, db: ok }",
    health.status === 200 && health.body?.ok === true && health.body?.db === "ok",
    `${health.bytes}`,
  );
  // 앱은 새 창 링크가 이 앞부분일 때만 내려받는다(desktop-v0.1.0 window.rs ATTACHMENTS_PATH)
  const url = readFileSync(join(root, "apps/web/src/features/attachments/url.ts"), "utf8");
  check("웹의 첨부 링크가 /api/v1/attachments/ 로 시작한다", url.includes("`/api/v1/attachments/${id}"));

  const { channel } = await api("POST", "/channels", { name: `compat-hook-${tag}` });
  const hook = await api("POST", "/automations", {
    kind: "webhook",
    name: `compat ${tag}`,
    channelId: channel.id,
    bodyMd: "웹훅이 왔습니다",
  });
  const hookToken = new URL(hook.webhookUrl).pathname.split("/").at(-1) as string;
  secrets.push(hookToken);
  const posted = await fetch(`${origin}/hooks/${hookToken}`, {
    method: "POST",
    body: "{}",
    headers: { "content-type": "application/json" },
  });
  check("웹훅을 받는다(/hooks/:token)", posted.status === 202, `${posted.status}`);

  const pat = await api("POST", "/me/tokens", { label: "compat" });
  secrets.push(pat.raw);
  const mcp = await http("POST", "/mcp", {
    auth: pat.raw,
    headers: { accept: "application/json, text/event-stream" },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_channels", arguments: {} } },
  });
  check(
    "개인 토큰으로 /mcp 를 부른다",
    mcp.status === 200 && mcp.body?.result?.isError !== true,
    `${mcp.status} ${mcp.bytes}`,
  );
}

// ── 차례 ──

let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    interrupted = true;
    void finish(130);
  });
let finishing: Promise<never> | undefined;
function finish(code: number): Promise<never> {
  finishing ??= (async () => {
    wire?.close();
    await stopAll();
    // 만든 폴더가 맞는지 한 번 더 본다
    if (work.includes("dodok-compat-")) rmSync(work, { recursive: true, force: true });
    process.exit(code);
  })();
  return finishing;
}

try {
  session = await signIn(origin, given);
  secrets.push(...Object.values(headersOf(session)));
  await openWire();
  for (const [name, part] of [
    ["surface", surfacePart],
    ["runner", runnerPart],
    ["plugin", pluginPart],
  ] as const) {
    if (opts.only !== undefined && opts.only !== name) continue;
    try {
      await part();
    } catch (e) {
      check(name, false, e instanceof Error ? e.message : String(e));
      for (const child of name === "runner" ? ["runner", "fake-api"] : name === "plugin" ? ["gateway"] : [])
        console.log(
          redact(`-- ${child} 출력 끝\n${outputOf(child).slice(-(Number(process.env.COMPAT_TAIL) || 2500))}`),
        );
    }
  }
} catch (e) {
  check("준비", false, e instanceof Error ? e.message : String(e));
}
if (!interrupted) {
  console.log(`\ncompat-loop: PASS ${passes} / FAIL ${failures}`);
  await finish(failures === 0 ? 0 : 1);
}
