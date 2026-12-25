/**
 * 옮기기 시험의 표본을 만든다 — 지어낸 자료가 든 SQLite 데이터 폴더(test/fixtures/<판>/). 가짜 Gateway·러너로 도는 dev:fake 서버를
 * 띄우고 REST·wire 로 채운다. 모델을 부르지 않고 밖으로 나가지 않는다.
 *
 *   pnpm -F @dodok/server exec tsx scripts/make-fixture.ts <나올 폴더>
 *
 * | 폴더 | 내용 |
 * | --- | --- |
 * | `clean/` | 정상 종료한 데이터 폴더 — DB·첨부·아바타·Gateway 신원 |
 * | `killed/` | 강제로 꺼진 모양 — 마지막 글은 `-wal` 에만 있다(DB 파일 둘뿐, 나머지는 clean 과 같다) |
 * | `old-schema/` | 마이그레이션 OLD_SCHEMA_TAG 까지만 간 옛 DB |
 *
 * 저장소가 공개라 진짜 자료를 넣지 않는다. 토큰은 dev:fake 의 고정값이거나 이 실행이 만든 것이고 DB 에는 해시만 있다(Gateway 공유 토큰과
 * 봇의 MCP 헤더는 원문이 남는 칸이라 지어낸 글자다). 이미 있는 폴더에는 쓰지 않는다
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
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
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { io } from "socket.io-client";
import { makePng } from "../test/helpers/png";
import { DEV_FAKE_LOCAL_TOKEN, startDevFake } from "./dev-fake";

/** 옛 DB 를 멈출 자리 — 위임·서브세션·글 고치기 전 */
const OLD_SCHEMA_TAG = "0049_agent_sessions_delivered_up_to";
const APP_ORIGIN = "http://localhost:5173";

type Json = Record<string, any>;

const out = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("사용: tsx scripts/make-fixture.ts <나올 폴더>");
if (existsSync(out)) throw new Error(`이미 있다 — 지우고 다시 부른다: ${out}`);

const work = mkdtempSync(join(tmpdir(), "dodok-fixture-"));
try {
  await makeCurrent(join(work, "data"));
  makeOldSchema(join(out, "old-schema"));
  console.log(`표본: ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(0);

async function makeCurrent(dataDir: string): Promise<void> {
  const dev = await startDevFake({
    port: 0,
    dataDir,
    logLevel: "error",
    appOrigin: APP_ORIGIN,
    pushSend: async () => ({ statusCode: 201 }),
  });
  const db = join(dataDir, "dev-fake.sqlite");
  try {
    await fill(dev.url, () => {
      const other = new Database(db);
      other.pragma("wal_checkpoint(TRUNCATE)");
      other.close();
    });
    mkdirSync(join(out, "killed"), { recursive: true });
    cpSync(db, join(out, "killed/dodok.sqlite"));
    cpSync(`${db}-wal`, join(out, "killed/dodok.sqlite-wal"));
  } finally {
    await dev.close();
  }
  keepDecomposedName(db);
  const clean = join(out, "clean");
  mkdirSync(clean, { recursive: true });
  cpSync(db, join(clean, "dodok.sqlite"));
  for (const name of ["attachments", "avatars"])
    cpSync(join(dataDir, name), join(clean, name), { recursive: true });
  // 신원 파일에는 개인 키가 있다 — 자리만 같게 두고 내용은 지어낸다(옮기는 도구는 내용을 읽지 않고 옮긴다)
  for (const id of readdirSync(join(dataDir, "gateways"))) {
    mkdirSync(join(clean, "gateways", id), { recursive: true });
    writeFileSync(join(clean, "gateways", id, "device.json"), `${JSON.stringify({ fixture: id })}\n`);
  }
}

/** beforeLast — 마지막 글만 -wal 에 남게 그 앞까지를 DB 파일로 옮긴다 */
async function fill(origin: string, beforeLast: () => void): Promise<void> {
  let session = "";
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const raw = body instanceof Uint8Array;
    const res = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: {
        ...(session ? { authorization: `Bearer ${session}` } : {}),
        ...(body === undefined || raw ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: raw ? (body as Uint8Array<ArrayBuffer>) : JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`);
    return (text ? JSON.parse(text) : null) as Json;
  };
  session = (await call("POST", "/auth/local", { token: DEV_FAKE_LOCAL_TOKEN })).sessionToken;

  const socket = io(origin, {
    auth: { token: session, protocol: 1 },
    transports: ["websocket"],
    forceNew: true,
    reconnection: false,
  });
  await new Promise<void>((done, reject) => {
    socket.once("connect", () => done());
    socket.once("connect_error", reject);
  });
  const emit = async (event: string, payload: unknown): Promise<any> => {
    const res = (await socket.timeout(10_000).emitWithAck(event, payload)) as Json;
    if (!res.ok) throw new Error(`${event} → ${JSON.stringify(res.error)}`);
    return res.data;
  };
  let sent = 0;
  const send = async (channelId: string, bodyMd: string, more: Json): Promise<Json> =>
    emit("message.send", { channelId, clientMsgId: `fixture-${++sent}`, bodyMd, ...more });
  const until = async <T>(what: string, look: () => Promise<T | undefined>): Promise<T> => {
    for (const end = Date.now() + 15_000; Date.now() < end;) {
      const found = await look();
      if (found !== undefined) return found;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`기다렸지만 오지 않았다: ${what}`);
  };

  const { agents } = await call("GET", "/agents");
  const dev = (agents as Json[]).find((a) => a.handle === "dev");
  if (!dev) throw new Error("dev:fake 에 @dev 가 없다");
  const channel = (
    await call("POST", "/channels", { name: "표본", topic: "지어낸 자료", prompt: "짧게 답한다" })
  ).channel as Json;
  await call("POST", `/channels/${channel.id}/members`, {
    memberType: "agent",
    memberId: dev.id,
    aliases: ["개발"],
  });

  // 첨부가 있는 글, 스레드 답글, 반응, 고친 글, 지운 글
  const file = await call("POST", `/attachments?channelId=${channel.id}`, makePng(8, 8), {
    "content-type": "image/png",
    "x-dodok-file-name": encodeURIComponent("그림 한 장.png"),
  });
  const attachment = (file.attachment ?? file) as Json;
  const first = await send(channel.id, "배포 순서를 적어 둡니다. **굵게** 와 `코드`, 이모지 🙂", {
    newConversation: {},
    attachments: [attachment.id],
  });
  const conversationId = first.message.conversationId as string;
  const reply = await send(channel.id, "답글입니다", { conversationId, threadRootId: first.message.id });
  await emit("reaction.set", { messageId: first.message.id, emoji: "👍", on: true });
  await emit("reaction.set", { messageId: first.message.id, emoji: "🎉", on: true });
  await call("PATCH", `/messages/${reply.message.id}`, { bodyMd: "고친 답글입니다" });
  const gone = await send(channel.id, "지울 글입니다", { conversationId });
  await call("DELETE", `/messages/${gone.message.id}`);

  // 에이전트 런 하나를 끝까지
  await send(channel.id, `<@a:${dev.id}> 안녕하세요`, { conversationId });
  await until("에이전트의 답", async () => {
    const { runs } = await call("GET", `/channels/${channel.id}/runs`);
    return (runs as Json[]).find((r) => r.status === "done");
  });

  // 서브세션을 열고 닫는다
  const opened = await call("POST", `/conversations/${conversationId}/subsessions`, {
    targets: [{ agentId: dev.id, brief: "자료를 찾아 주세요", title: "자료 찾기" }],
  });
  const child = (opened.subsessions as Json[])[0];
  if (!child) throw new Error(`서브세션이 열리지 않았다: ${JSON.stringify(opened)}`);
  await call("POST", `/conversations/${child.conversationId}/close-subsession`, {
    result: "찾았습니다",
    cascade: true,
  });

  // 자동화 둘(예약은 꺼 둔다 — 표본을 띄운 시험에서 저절로 돌지 않게), 개인 토큰, 상태, 사이드바, 보관한 채널
  await call("POST", "/automations", {
    kind: "schedule",
    name: "아침 점검",
    channelId: channel.id,
    bodyMd: "점검합니다",
    schedule: { repeat: "daily", time: "09:00" },
    enabled: false,
  });
  await call("POST", "/automations", {
    kind: "webhook",
    name: "빌드 알림",
    channelId: channel.id,
    bodyMd: "빌드가 끝났습니다",
  });
  await call("POST", "/me/tokens", { label: "표본 토큰" });
  await call("PUT", "/me/avatar", makePng(64, 64), { "content-type": "image/png" });
  const old = (await call("POST", "/channels", { name: "지난-일" })).channel as Json;
  await call("POST", `/channels/${old.id}/archive`);

  // 원문이 남는 비밀 칸 — 봇의 MCP 헤더
  const { runners } = await call("GET", "/runners");
  const runner = (runners as Json[]).find((r) => r.connected && r.capabilities?.includes("botMcp"));
  if (!runner) throw new Error("dev:fake 에 botMcp 를 아는 러너가 없다");
  await call("POST", "/agents", {
    provider: "runner",
    runnerTokenId: runner.id,
    program: "claude",
    handle: "fixture-bot",
    name: "표본 봇",
    bot: {
      purpose: "표본",
      watches: "",
      does: "",
      reports: "",
      mcpServers: {
        sample: {
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer not-a-real-secret" },
        },
      },
    },
  });

  beforeLast();
  await send(channel.id, "마지막 글 — 강제로 꺼진 표본에서는 -wal 에만 있다", { conversationId });
  socket.close();
}

/** 저장할 때 NFC 로 맞추기 전의 행 — macOS 가 올린 한글 파일 이름(NFD). 뜰 때마다 도는 보정을 옮기는 도구도 해야 한다 */
function keepDecomposedName(file: string): void {
  const db = new Database(file);
  try {
    const row = db
      .prepare("SELECT id, message_id AS messageId FROM attachments WHERE name = ?")
      .get("그림 한 장.png") as { id: string; messageId: string } | undefined;
    if (!row) throw new Error("표본 첨부가 없다");
    const nfd = "그림 한 장.png".normalize("NFD");
    db.prepare("UPDATE attachments SET name = ? WHERE id = ?").run(nfd, row.id);
    const message = db
      .prepare("SELECT attachments_json AS json FROM messages WHERE id = ?")
      .get(row.messageId) as {
      json: string;
    };
    const list = (JSON.parse(message.json) as Json[]).map((a) => (a.id === row.id ? { ...a, name: nfd } : a));
    db.prepare("UPDATE messages SET attachments_json = ? WHERE id = ?").run(
      JSON.stringify(list),
      row.messageId,
    );
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.pragma("journal_mode = DELETE");
  } finally {
    db.close();
  }
}

function makeOldSchema(dir: string): void {
  const source = resolve(import.meta.dirname, "../drizzle");
  const folder = join(work, "drizzle-old");
  cpSync(source, folder, { recursive: true });
  const journalFile = join(folder, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalFile, "utf8")) as { entries: { tag: string }[] };
  const last = journal.entries.findIndex((e) => e.tag === OLD_SCHEMA_TAG);
  if (last < 0) throw new Error(`마이그레이션이 없다: ${OLD_SCHEMA_TAG}`);
  journal.entries = journal.entries.slice(0, last + 1);
  writeFileSync(journalFile, JSON.stringify(journal));

  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "dodok.sqlite"));
  try {
    db.pragma("foreign_keys = ON");
    migrate(drizzle(db), { migrationsFolder: folder });
    const id = (n: number) => `0199a6c0-0000-7000-8000-${String(n).padStart(12, "0")}`;
    const at = Date.UTC(2026, 9, 1);
    const insert = (table: string, row: Record<string, string | number | null>) => {
      const keys = Object.keys(row);
      db.prepare(
        `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map((k) => `@${k}`).join(", ")})`,
      ).run(row);
    };
    insert("workspaces", { id: id(1), name: "옛 표본", created_at: at });
    insert("user", {
      id: id(2),
      name: "owner",
      email: "owner@dodok.local",
      email_verified: 1,
      created_at: at,
      updated_at: at,
    });
    insert("users", {
      id: id(2),
      workspace_id: id(1),
      handle: "owner",
      display_name: "주인",
      email: "owner@dodok.local",
      auth_provider: "local",
      created_at: at,
    });
    insert("memberships", { id: id(3), workspace_id: id(1), user_id: id(2), role: "owner" });
    insert("channels", {
      id: id(4),
      workspace_id: id(1),
      name: "옛 채널",
      relay_policy_json: JSON.stringify({ maxRelayTurns: 4, allowPairs: "all" }),
      visibility: "public",
      created_by: id(2),
      last_seq: 1,
      created_at: at,
    });
    insert("conversations", {
      id: id(5),
      channel_id: id(4),
      title: "옛 세션",
      title_source: "user",
      created_by_type: "user",
      created_by_id: id(2),
      created_at: at,
      last_message_at: at,
      last_seq: 1,
    });
    insert("messages", {
      id: id(6),
      channel_id: id(4),
      conversation_id: id(5),
      seq: 1,
      kind: "normal",
      author_type: "user",
      author_id: id(2),
      body_md: "옛 판에서 쓴 글",
      mentions_json: JSON.stringify({ users: [], agents: [] }),
      created_at: at,
    });
  } finally {
    db.close();
  }
}
