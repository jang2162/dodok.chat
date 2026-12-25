import {
  type Attachment,
  SEARCH_SNIPPET_CLOSE,
  SEARCH_SNIPPET_OPEN,
  SearchQuery,
  SearchResult,
} from "@dodok/shared";
import Database from "better-sqlite3";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { v7 as uuid } from "uuid";
import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import * as authSchema from "../src/db/auth-schema";
import * as schema from "../src/db/schema.sqlite";
import { agents, memberships, messages, users } from "../src/db/schema.sqlite";
import { createAgent } from "../src/modules/agents/service";
import { addMember, createChannel } from "../src/modules/channels/service";
import {
  createAgentMessage,
  createAutomationMessage,
  createSystemMessage,
  createUserMessage,
} from "../src/modules/messages/service";
import { searchMessages } from "../src/modules/search/service";
import { ServerBus } from "../src/realtime/bus";
import { migrationsFolder } from "../src/runtime";
import { newTestDb } from "./helpers/db";
import { seedConversation, seedWorkspace } from "./helpers/seed";

const NOW = new Date("2026-09-25T12:00:00+09:00");
const DAY = 86_400_000;

async function setup() {
  const db = newTestDb();
  const bus = new ServerBus();
  const { workspaceId, userId } = seedWorkspace(db, { userHandle: "jang" });
  const channel = await createChannel(db, { workspaceId, createdBy: userId, name: "general" });
  const other = await createChannel(db, { workspaceId, createdBy: userId, name: "random" });
  const dev = await createAgent(db, { workspaceId, providerAgentId: "dev", handle: "dev", name: "Dev" });
  await addMember(db, channel.id, { memberType: "agent", memberId: dev.id }, { warn: () => {} });
  // 채널마다 세션 하나
  const conversationOf: Record<string, string> = {
    [channel.id]: await seedConversation(db, channel.id),
    [other.id]: await seedConversation(db, other.id),
  };
  let n = 0;
  const say = async (bodyMd: string, opts: { channelId?: string; at?: Date } = {}) => {
    const m = await createUserMessage(db, bus, {
      conversationId: conversationOf[opts.channelId ?? channel.id] ?? "",
      authorId: userId,
      bodyMd,
      clientMsgId: `c${n++}`,
    });
    if (opts.at) at(db, m.id, opts.at);
    return m;
  };
  const agentSays = async (bodyMd: string, opts: { at?: Date } = {}) => {
    const m = await createAgentMessage(db, bus, {
      conversationId: conversationOf[channel.id] ?? "",
      agentId: dev.id,
      externalId: `e${n++}`,
      bodyMd,
    });
    if (opts.at) at(db, m.id, opts.at);
    return m;
  };
  const search = async (q: string, rest: Record<string, string> = {}) =>
    SearchResult.parse(await searchMessages(db, workspaceId, userId, SearchQuery.parse({ q, ...rest }), NOW));
  return {
    db,
    bus,
    workspaceId,
    userId,
    channelId: channel.id,
    conversationId: conversationOf[channel.id] ?? "",
    otherId: other.id,
    devId: dev.id,
    say,
    agentSays,
    search,
  };
}

function at(db: Db, id: string, createdAt: Date) {
  db.update(messages).set({ createdAt }).where(eq(messages.id, id)).run();
}

// 짝 없는 서로게이트가 없는가 — String.prototype.isWellFormed(ES2024)는 이 패키지의 lib 밖이다
const wellFormed = (s: string) =>
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
const ids = (r: SearchResult) => r.hits.map((h) => h.messageId);
const ftsCount = (db: Db) => db.get<{ n: number }>(sql`SELECT count(*) AS n FROM messages_fts`)?.n;

describe("색인 트리거 (스펙 5.1)", () => {
  it("삽입하면 찾히고, 본문을 고치면 옛 말은 안 찾히고 새 말이 찾히고, 지우면 안 찾힌다", async () => {
    const t = await setup();
    const m = await t.say("오늘 배포를 마쳤다");
    expect(ids(await t.search("배포를"))).toEqual([m.id]);
    await t.db.update(messages).set({ bodyMd: "내일 회고를 한다" }).where(eq(messages.id, m.id)).run();
    expect(ids(await t.search("배포를"))).toEqual([]);
    expect(ids(await t.search("회고를"))).toEqual([m.id]);
    await t.db.delete(messages).where(eq(messages.id, m.id)).run();
    expect(ids(await t.search("회고를"))).toEqual([]);
  });

  it("맨 끝 메시지를 지우고 새 메시지를 넣어도(rowid 재사용) 지운 말로 새 메시지가 찾히지 않는다", async () => {
    const t = await setup();
    const gone = await t.say("지워질유령단어 메시지");
    const rowidOf = (id: string) =>
      t.db.get<{ r: number }>(sql`SELECT rowid AS r FROM messages WHERE id = ${id}`)?.r;
    const oldRowid = rowidOf(gone.id);
    await t.db.delete(messages).where(eq(messages.id, gone.id)).run();
    const next = await t.say("전혀 다른 본문");
    // text PK 라 rowid 는 별명이 아니다 — 맨 끝 행을 지우면 다음 INSERT 가 같은 rowid 를 다시 쓴다
    expect(rowidOf(next.id)).toBe(oldRowid);
    expect(ids(await t.search("지워질유령단어"))).toEqual([]);
    expect(ids(await t.search("다른 본문"))).toEqual([next.id]);
  });

  it("kind 를 normal → system → normal 로 바꾸면 안 찾혔다가 다시 찾힌다", async () => {
    const t = await setup();
    const m = await t.say("종류전환 메시지");
    const setKind = (kind: string) =>
      t.db.run(sql`UPDATE messages SET kind = ${kind}, author_type = ${kind === "system" ? "system" : "user"}
        WHERE id = ${m.id}`);
    setKind("system");
    expect(ids(await t.search("종류전환"))).toEqual([]);
    expect(ftsCount(t.db)).toBe(0);
    setKind("normal");
    expect(ids(await t.search("종류전환"))).toEqual([m.id]);
    expect(ftsCount(t.db)).toBe(1);
  });

  it("색인 행 수는 normal 메시지 수와 같다 — 시스템 메시지와 그 본문 수정은 색인에 들지 않는다", async () => {
    const t = await setup();
    await t.say("사람 메시지 하나");
    await t.agentSays("에이전트 메시지 하나");
    const sys = await createSystemMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      kind: "info",
      bodyMd: "시스템 공지",
    });
    await createSystemMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      kind: "info",
      bodyMd: "또 공지",
    });
    await t.db.update(messages).set({ bodyMd: "고친 시스템 공지" }).where(eq(messages.id, sys.id)).run();
    const normal = (
      await t.db.get<{ n: number }>(sql`SELECT count(*) AS n FROM messages WHERE kind = 'normal'`)
    )?.n;
    expect(normal).toBe(2);
    expect(ftsCount(t.db)).toBe(normal);
  });

  it("본문·첨부가 그대로인 UPDATE(components 상태 등)는 색인을 흔들지 않는다", async () => {
    const t = await setup();
    const m = await t.say("상태만 바뀌는 메시지");
    await t.db
      .update(messages)
      .set({ componentState: { disabled: true } as never })
      .where(eq(messages.id, m.id))
      .run();
    expect(ids(await t.search("바뀌는"))).toEqual([m.id]);
  });

  it("시스템 메시지는 찾지 않는다", async () => {
    const t = await setup();
    await createSystemMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      kind: "info",
      bodyMd: "시스템 공지 배포를 알림",
    });
    expect(ids(await t.search("배포를"))).toEqual([]);
  });

  it("첨부 이름으로 찾힌다", async () => {
    const t = await setup();
    const m = await t.say("파일 올림");
    const a: Attachment = {
      id: uuid(),
      kind: "file",
      url: `artifact://${uuid()}`,
      name: "분기보고서_최종.pdf",
      mime: "application/pdf",
      size: 10,
    };
    await t.db
      .update(messages)
      .set({ attachments: [a] })
      .where(eq(messages.id, m.id))
      .run();
    expect(ids(await t.search("분기보고서"))).toEqual([m.id]);
  });

  it("NFD(조합형) 검색어로 NFC 첨부 이름·본문이 찾힌다 — 3글자 이상(FTS)과 2글자(LIKE) 둘 다", async () => {
    const t = await setup();
    const m = await t.say("회의록 정리");
    const a: Attachment = {
      id: uuid(),
      kind: "file",
      url: `artifact://${uuid()}`,
      name: "분기회의록.pdf",
      mime: "application/pdf",
      size: 10,
    };
    const f = await t.say("파일 올림");
    await t.db
      .update(messages)
      .set({ attachments: [a] })
      .where(eq(messages.id, f.id))
      .run();
    const nfd = (s: string) => s.normalize("NFD");
    expect(nfd("회의록")).not.toBe("회의록");
    expect(ids(await t.search(nfd("회의록"))).sort()).toEqual([m.id, f.id].sort());
    expect(ids(await t.search(nfd("분기회의")))).toEqual([f.id]);
    const short = await t.search(nfd("회의"));
    expect(short.limited).toBe(true);
    expect(ids(short)).toEqual([m.id]);
  });
});

describe("3글자 이상 — MATCH", () => {
  it("조사가 붙은 한국어: 「배포를 마쳤다」 에서 배포를·마쳤다가 찾힌다", async () => {
    const t = await setup();
    const m = await t.say("배포를 마쳤다");
    await t.say("관계없는 말");
    expect(ids(await t.search("배포를"))).toEqual([m.id]);
    expect(ids(await t.search("마쳤다"))).toEqual([m.id]);
    const r = await t.search("배포를");
    expect(r.limited).toBe(false);
  });

  it("대소문자를 가리지 않는다", async () => {
    const t = await setup();
    const m = await t.say("Deploy Finished");
    expect(ids(await t.search("deploy"))).toEqual([m.id]);
  });

  it.each([
    '"x"y',
    "100%_",
    "a*b*",
    "foo OR bar",
    "NEAR(ab",
    "body:abc",
    "a\\b_c",
    "'; DROP",
    "ab)(",
    "^abc",
    "-abc",
    "\ud800ab",
  ])("연산자·특수 문자 %s 는 글자 그대로 찾고 던지지 않는다", async (q) => {
    const t = await setup();
    const hit = await t.say(`앞 ${q} 뒤`);
    await t.say("관계없는 말 foo bar abc 100");
    expect(ids(await t.search(q))).toEqual([hit.id]);
  });

  it.each(["a\u0000bc", "\u0000\u0000"])("NUL 이 든 검색어 %j 는 500 이 아니라 400 VALIDATION", async (q) => {
    const t = await setup();
    await t.say("abc");
    await expect(async () => t.search(q)).rejects.toThrow(expect.objectContaining({ status: 400 }));
  });

  it("에이전트·사람·채널·기간 필터", async () => {
    const t = await setup();
    const u = await t.say("공통검색어 사람", { at: new Date(NOW.getTime() - 3 * DAY) });
    const a = await t.agentSays("공통검색어 에이전트", { at: new Date(NOW.getTime() - DAY) });
    const o = await t.say("공통검색어 다른 채널", { channelId: t.otherId, at: NOW });
    expect(new Set(ids(await t.search("공통검색어")))).toEqual(new Set([u.id, a.id, o.id]));
    expect(ids(await t.search("공통검색어", { authorType: "agent" }))).toEqual([a.id]);
    expect(ids(await t.search("공통검색어", { authorId: t.devId }))).toEqual([a.id]);
    expect(new Set(ids(await t.search("공통검색어", { authorType: "user" })))).toEqual(new Set([u.id, o.id]));
    expect(ids(await t.search("공통검색어", { channelId: t.otherId }))).toEqual([o.id]);
    expect(ids(await t.search("공통검색어", { conversationId: t.conversationId })).sort()).toEqual(
      [u.id, a.id].sort(),
    );
    const localDate = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const dayOf = (msAgo: number) => localDate(new Date(NOW.getTime() - msAgo));
    // from·to 는 서버 현지 날짜 — to 는 그날 끝까지 든다
    expect(ids(await t.search("공통검색어", { from: dayOf(DAY), to: dayOf(DAY) }))).toEqual([a.id]);
    expect(new Set(ids(await t.search("공통검색어", { from: dayOf(DAY) })))).toEqual(new Set([a.id, o.id]));
    expect(ids(await t.search("공통검색어", { to: dayOf(2 * DAY) }))).toEqual([u.id]);
  });

  it("세션 필터 — 같은 채널의 다른 세션 글은 빼고, 결과는 그 세션 id·지금 제목을 싣는다", async () => {
    const t = await setup();
    const side = await seedConversation(t.db, t.channelId, { title: "곁 세션" });
    const here = await t.say("세션필터 여기");
    const there = await createUserMessage(t.db, t.bus, {
      conversationId: side,
      authorId: t.userId,
      bodyMd: "세션필터 저기",
      clientMsgId: "side-1",
    });
    expect(ids(await t.search("세션필터", { conversationId: side }))).toEqual([there.id]);
    expect(ids(await t.search("세션필터", { conversationId: t.conversationId }))).toEqual([here.id]);
    // 채널과 함께 주면 둘 다 맞아야 한다
    expect(ids(await t.search("세션필터", { channelId: t.otherId, conversationId: side }))).toEqual([]);
    const all = (await t.search("세션필터")).hits;
    expect(all.map((h) => [h.messageId, h.conversationId, h.conversationTitle]).sort()).toEqual(
      [
        [here.id, t.conversationId, "테스트 세션"],
        [there.id, side, "곁 세션"],
      ].sort(),
    );
  });

  it("다른 워크스페이스의 메시지는 나오지 않는다", async () => {
    const t = await setup();
    const mine = await t.say("워크스페이스경계");
    const w2 = seedWorkspace(t.db, { userHandle: "other" });
    const ch2 = await createChannel(t.db, { workspaceId: w2.workspaceId, createdBy: w2.userId, name: "x" });
    await createUserMessage(t.db, t.bus, {
      conversationId: await seedConversation(t.db, ch2.id),
      authorId: w2.userId,
      bodyMd: "워크스페이스경계",
      clientMsgId: "z",
    });
    expect(ids(await t.search("워크스페이스경계"))).toEqual([mine.id]);
  });

  it("한 페이지 20개, 커서로 다음 페이지 — 겹침·빠짐 없음", async () => {
    const t = await setup();
    const all = new Set<string>();
    for (let i = 0; i < 27; i++)
      all.add(
        (await t.say(`페이지검색 ${"반복 ".repeat(i % 4)}${i}`, { at: new Date(NOW.getTime() - i * 1000) }))
          .id,
      );
    const p1 = await t.search("페이지검색");
    expect(p1.hits).toHaveLength(20);
    expect(p1.nextCursor).toBeTypeOf("string");
    const p2 = await t.search("페이지검색", { cursor: p1.nextCursor as string });
    expect(p2.hits).toHaveLength(7);
    expect(p2.nextCursor).toBeUndefined();
    const got = [...ids(p1), ...ids(p2)];
    expect(new Set(got).size).toBe(27);
    expect(new Set(got)).toEqual(all);
  });

  it("망가진 커서는 400 VALIDATION", async () => {
    const t = await setup();
    await t.say("커서검사");
    for (const cursor of [
      "!!!",
      Buffer.from("{}").toString("base64url"),
      Buffer.from("[1]").toString("base64url"),
    ])
      await expect(async () => t.search("커서검사", { cursor })).rejects.toThrow(
        expect.objectContaining({ status: 400 }),
      );
  });
});

describe("자동화 글", () => {
  it("작성자 automation 메시지가 검색 결과에 실린다 — FTS·2글자 두 경로, 한 행이 결과 전체를 죽이지 않는다", async () => {
    const t = await setup();
    const automationId = uuid();
    const posted = await createAutomationMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      automationId,
      bodyMd: "배포 점검 결과",
    });
    const human = await t.say("배포 점검 끝");
    for (const q of ["배포 점검", "배포"]) {
      const r = await t.search(q);
      expect(ids(r).sort(), q).toEqual([posted.id, human.id].sort());
      expect(
        r.hits.find((h) => h.messageId === posted.id),
        q,
      ).toMatchObject({
        authorType: "automation",
        authorId: automationId,
      });
    }
  });
});

describe("2글자 — LIKE", () => {
  it("LIKE 경로 — limited: true, 90일 밖은 안 찾힌다, 시스템 메시지 제외", async () => {
    const t = await setup();
    const inside = await t.say("배포 완료", { at: new Date(NOW.getTime() - 89 * DAY) });
    await t.say("배포 옛날", { at: new Date(NOW.getTime() - 91 * DAY) });
    await createSystemMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      kind: "info",
      bodyMd: "배포 공지",
    });
    const r = await t.search("배포");
    expect(r.limited).toBe(true);
    expect(ids(r)).toEqual([inside.id]);
    expect(r.nextCursor).toBeUndefined();
  });

  it("최신순 최대 50개", async () => {
    const t = await setup();
    const made: string[] = [];
    for (let i = 0; i < 55; i++)
      made.push((await t.say(`배포 ${i}`, { at: new Date(NOW.getTime() - i * 1000) })).id);
    const r = await t.search("배포");
    expect(ids(r)).toEqual(made.slice(0, 50));
  });

  it.each(["%%", "__", "\\\\", "%_", '""', "a%"])("%s 는 글자 그대로(LIKE 와일드카드 아님)", async (q) => {
    const t = await setup();
    const hit = await t.say(`x${q}y`);
    await t.say("아무 글자나 있는 메시지 abc");
    expect(ids(await t.search(q))).toEqual([hit.id]);
  });

  it("이모지 둘은 2글자 경로", async () => {
    const t = await setup();
    const m = await t.say("축하 😀🎉 합니다");
    const r = await t.search("😀🎉");
    expect(r.limited).toBe(true);
    expect(ids(r)).toEqual([m.id]);
  });
});

describe("스니펫", () => {
  const O = SEARCH_SNIPPET_OPEN;
  const C = SEARCH_SNIPPET_CLOSE;

  it("일치 부분을 표시 문자로 감싸고 앞뒤 64자만 남긴다", async () => {
    const t = await setup();
    const before = "가".repeat(100);
    const after = "나".repeat(100);
    await t.say(`${before}목표어${after}`);
    const [hit] = (await t.search("목표어")).hits;
    expect(hit?.snippet).toBe(`…${"가".repeat(64)}${O}목표어${C}${"나".repeat(64)}…`);
  });

  it("짧은 본문은 자르지 않는다, 대소문자가 달라도 본문 글자 그대로 감싼다", async () => {
    const t = await setup();
    await t.say("the Deploy is done");
    expect((await t.search("deploy")).hits[0]?.snippet).toBe(`the ${O}Deploy${C} is done`);
  });

  it("본문에 이미 든 표시 문자는 걷는다", async () => {
    const t = await setup();
    await t.say(`가짜${O}강조${C} 진짜검색어`);
    expect((await t.search("진짜검색어")).hits[0]?.snippet).toBe(`가짜강조 ${O}진짜검색어${C}`);
  });

  it("줄바꿈·연속 공백은 공백 하나로", async () => {
    const t = await setup();
    await t.say("첫 줄\n\n둘째   줄 검색어다");
    expect((await t.search("검색어")).hits[0]?.snippet).toBe(`첫 줄 둘째 줄 ${O}검색어${C}다`);
  });

  it("본문에 없고 첨부 이름으로 찾힌 결과는 첨부 이름에서 자른다", async () => {
    const t = await setup();
    const m = await t.say("");
    const a: Attachment = {
      id: uuid(),
      kind: "file",
      url: `artifact://${uuid()}`,
      name: "회의록.pdf",
      mime: "application/pdf",
      size: 1,
    };
    await t.db
      .update(messages)
      .set({ attachments: [a] })
      .where(eq(messages.id, m.id))
      .run();
    expect((await t.search("회의록")).hits[0]?.snippet).toBe(`${O}회의록${C}.pdf`);
  });

  it("아스트랄 문자 200자 검색어도 앞뒤 64자를 다 싣고 스키마(코드 포인트 400) 안이다", async () => {
    const t = await setup();
    await t.say(`${"😀".repeat(100)}${"🎉".repeat(200)}${"😀".repeat(100)}`);
    const snippet = (await t.search("🎉".repeat(200))).hits[0]?.snippet; // setup 의 search 가 SearchResult 로 파싱한다
    expect(snippet).toBe(`…${"😀".repeat(64)}${O}${"🎉".repeat(200)}${C}${"😀".repeat(64)}…`);
  });
});

describe("스니펫 — 읽는 글(멘션 풀기·마크다운 걷기)", () => {
  const O = SEARCH_SNIPPET_OPEN;
  const C = SEARCH_SNIPPET_CLOSE;
  const setBody = (t: Awaited<ReturnType<typeof setup>>, id: string, bodyMd: string) =>
    t.db.update(messages).set({ bodyMd }).where(eq(messages.id, id)).run();

  it("멘션 토큰은 자르지 않고 @핸들로 푼다 — 앞뒤 64자는 푼 글자로 센다", async () => {
    const t = await setup();
    // 원문으로 세면 64자 창이 토큰(41자) 한가운데서 잘린다
    await t.say(`${"가".repeat(10)} @dev ${"나".repeat(30)}보고서`);
    expect((await t.search("보고서")).hits[0]?.snippet).toBe(
      `${"가".repeat(10)} @dev ${"나".repeat(30)}${O}보고서${C}`,
    );
  });

  it("사람 멘션은 사람 핸들 — 비활성 멤버도 그 핸들, 모르는 id 는 「@알 수 없음」(웹 칩과 같은 표기)", async () => {
    const t = await setup();
    const m = await t.say("@jang 님 확인 부탁");
    expect((await t.search("확인 부탁")).hits[0]?.snippet).toBe(`@jang 님 ${O}확인 부탁${C}`);
    const workspaceId =
      (await t.db.select().from(users).where(eq(users.id, t.userId)).get())?.workspaceId ?? "";
    await t.db.delete(memberships).where(eq(memberships.userId, t.userId)).run();
    await t.db
      .insert(memberships)
      .values({ id: uuid(), workspaceId, userId: t.userId, role: "member", deactivatedAt: new Date() })
      .run();
    expect((await t.search("확인 부탁")).hits[0]?.snippet).toBe(`@jang 님 ${O}확인 부탁${C}`);
    setBody(t, m.id, `<@a:${uuid()}> 님 확인 부탁`);
    expect((await t.search("확인 부탁")).hits[0]?.snippet).toBe(`@알 수 없음 님 ${O}확인 부탁${C}`);
  });

  it("일치가 토큰 안에 걸리면 푼 @핸들 전체를 감싼다", async () => {
    const t = await setup();
    await t.say("@dev 보고서 줘");
    expect((await t.search(t.devId.slice(0, 8))).hits[0]?.snippet).toBe(`${O}@dev${C} 보고서 줘`);
  });

  it("마크다운 표시(제목·강조·목록·인라인 코드·링크·인용)를 걷는다", async () => {
    const t = await setup();
    await t.say("## 주간 **보고서** 정리\n- 첫 `항목`\n> 인용 [링크 글](https://x.y/z) _기울임_ ~~취소~~");
    expect((await t.search("보고서")).hits[0]?.snippet).toBe(
      `주간 ${O}보고서${C} 정리 첫 항목 인용 링크 글 기울임 취소`,
    );
  });

  it("코드 펜스 줄은 걷고 코드는 글자 그대로 — 코드 안 별표·밑줄은 남긴다", async () => {
    const t = await setup();
    await t.say("앞 글\n```ts\nconst a_b = 2 * 3 // 보고서\n```\n뒤 글");
    expect((await t.search("보고서")).hits[0]?.snippet).toBe(
      `앞 글 const a_b = 2 * 3 // ${O}보고서${C} 뒤 글`,
    );
  });

  it("단어 안 밑줄·짝 없는 별표는 그대로 둔다", async () => {
    const t = await setup();
    await t.say("snake_case_name 과 2 * 3 보고서");
    expect((await t.search("보고서")).hits[0]?.snippet).toBe(`snake_case_name 과 2 * 3 ${O}보고서${C}`);
  });

  it("검색어에 마크다운 표시가 들어 있어도 강조는 걷은 뒤의 일치 글자를 정확히 감싼다", async () => {
    const t = await setup();
    await t.say("주간 **보고서** 정리");
    expect((await t.search("**보고서**")).hits[0]?.snippet).toBe(`주간 ${O}보고서${C} 정리`);
    expect((await t.search("보고서** 정")).hits[0]?.snippet).toBe(`주간 ${O}보고서 정${C}리`);
  });

  it("앞뒤 64자는 걷은 뒤의 글자로 센다", async () => {
    const t = await setup();
    await t.say(`${"[가](https://x.y)".repeat(70)}목표어**${"나".repeat(70)}**`);
    expect((await t.search("목표어")).hits[0]?.snippet).toBe(
      `…${"가".repeat(64)}${O}목표어${C}${"나".repeat(64)}…`,
    );
  });

  it("첫 일치가 숨은 링크 주소 안이면 뒤에 보이는 일치를 감싼다", async () => {
    const t = await setup();
    await t.say(`[x](http://a/보고서) ${"가".repeat(200)} 보고서 정리`);
    expect((await t.search("보고서")).hits[0]?.snippet).toBe(`…${"가".repeat(63)} ${O}보고서${C} 정리`);
  });

  it("숨은 첫 일치의 창 끝 가까이에서 보이는 일치를 찾아도 뒤 문맥을 다 싣는다", async () => {
    const t = await setup();
    await t.say(`[x](http://a/보고서) ${"가".repeat(1990)} 보고서 ${"나".repeat(200)}`);
    expect((await t.search("보고서")).hits[0]?.snippet).toBe(
      `…${"가".repeat(63)} ${O}보고서${C} ${"나".repeat(63)}…`,
    );
  });

  it("100 KB 한 줄의 짝 없는 강조·링크 표시 본문도 일치를 감싼다(변환은 일치 주변 창만)", async () => {
    const t = await setup();
    for (const unit of ["*a ", "![a"]) {
      const m = await t.say("임시");
      const body = `${unit.repeat(16_000)}목표어${unit.repeat(16_000)}`;
      setBody(t, m.id, body);
      const snippet = (await t.search("목표어")).hits.find((h) => h.messageId === m.id)?.snippet ?? "";
      expect(snippet).toContain(`${O}목표어${C}`);
      expect(snippet.startsWith("…")).toBe(true);
      expect(snippet.endsWith("…")).toBe(true);
    }
  });

  it("창 경계가 이모지 한가운데에 걸려도 스니펫에 짝 없는 서로게이트가 없다", async () => {
    const t = await setup();
    // 창 시작(일치 - 2048)이 low surrogate 자리 · 창 끝(일치 끝 + 2048)이 high surrogate 바로 뒤
    const cases: Array<[string, string]> = [
      [`${"x".repeat(10)}😀${" ".repeat(2047)}목표어 뒤`, `…😀 ${O}목표어${C} 뒤`],
      [`앞 목표어${" ".repeat(2047)}😀${"뒤".repeat(100)}`, `앞 ${O}목표어${C} 😀…`],
    ];
    for (const [body, want] of cases) {
      const m = await t.say("임시");
      setBody(t, m.id, body);
      const snippet = (await t.search("목표어")).hits.find((h) => h.messageId === m.id)?.snippet ?? "";
      expect(wellFormed(snippet)).toBe(true);
      expect(snippet).toBe(want);
    }
  });

  it("옆 줄이 길어도 일치 앞뒤 문맥을 버리지 않는다", async () => {
    const t = await setup();
    const before = await t.say("임시");
    setBody(t, before.id, `${"가".repeat(3000)}\n목표어 뒤`);
    const after = await t.say("임시");
    setBody(t, after.id, `앞 목표어\n${"나".repeat(3000)}`);
    const head = await t.say("임시");
    setBody(t, head.id, `제목\n${"다".repeat(3000)} [x](http://a/숨은말)`);
    const snippetOf = async (q: string, id: string) =>
      (await t.search(q)).hits.find((h) => h.messageId === id)?.snippet;
    expect(await snippetOf("목표어", before.id)).toBe(`…${"가".repeat(63)} ${O}목표어${C} 뒤`);
    expect(await snippetOf("목표어", after.id)).toBe(`앞 ${O}목표어${C} ${"나".repeat(63)}…`);
    expect(await snippetOf("숨은말", head.id)).toBe(`제목 ${"다".repeat(125)}…`);
  });

  it("2글자(LIKE) 경로의 스니펫도 읽는 글로", async () => {
    const t = await setup();
    const m = await t.say("임시");
    setBody(t, m.id, "## **머리** <@a:00000000-0000-4000-8000-000000000000> 끝");
    expect((await t.search("머리")).hits[0]?.snippet).toBe(`${O}머리${C} @알 수 없음 끝`);
  });
});

describe("@핸들 검색 — 멘션 토큰으로 바꿔 찾는다(색인은 그대로)", () => {
  const O = SEARCH_SNIPPET_OPEN;
  const C = SEARCH_SNIPPET_CLOSE;

  it("「@dev」는 dev 멘션이 든 메시지를 찾고, 글자 dev 만 든 메시지는 찾지 않는다", async () => {
    const t = await setup();
    const hit = await t.say("@dev 보고서 줘");
    await t.say("dev 서버 재시작");
    expect(ids(await t.search("@dev"))).toEqual([hit.id]);
    expect((await t.search("@dev")).hits[0]?.snippet).toBe(`${O}@dev${C} 보고서 줘`);
  });

  it("「@dev 보고서」처럼 섞인 검색어도 된다", async () => {
    const t = await setup();
    const hit = await t.say("@dev 보고서 줘");
    await t.say("@dev 회의록 줘");
    expect(ids(await t.search("@dev 보고서"))).toEqual([hit.id]);
    expect((await t.search("@dev 보고서")).hits[0]?.snippet).toBe(`${O}@dev 보고서${C} 줘`);
  });

  it("사람 핸들도 — 「@jang」", async () => {
    const t = await setup();
    const hit = await t.say("@jang 확인 부탁");
    expect(ids(await t.search("@jang"))).toEqual([hit.id]);
  });

  it("핸들이 바뀐 뒤에도 옛 메시지를 지금 핸들로 찾는다", async () => {
    const t = await setup();
    const hit = await t.say("@dev 보고서 줘");
    await t.db.update(agents).set({ handle: "devops" }).where(eq(agents.id, t.devId)).run();
    expect(ids(await t.search("@devops"))).toEqual([hit.id]);
    expect((await t.search("@devops")).hits[0]?.snippet).toBe(`${O}@devops${C} 보고서 줘`);
    expect(ids(await t.search("@dev 보고서"))).toEqual([]);
  });

  it("채널 별칭도 그 에이전트로 찾는다", async () => {
    const t = await setup();
    const writer = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: "writer",
      handle: "writer",
      name: "W",
    });
    await addMember(
      t.db,
      t.channelId,
      { memberType: "agent", memberId: writer.id, aliases: ["wr"] },
      { warn: () => {} },
    );
    const hit = await t.say("@wr 초안 부탁");
    expect(ids(await t.search("@wr"))).toEqual([hit.id]);
    expect(ids(await t.search("@writer 초안"))).toEqual([hit.id]);
  });

  it("한글 핸들 — 「@개발봇에게」처럼 조사를 붙여 찾아도 그 멘션으로 찾는다", async () => {
    const t = await setup();
    const bot = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: "devbot",
      handle: "개발봇",
      name: "개발봇",
    });
    await addMember(t.db, t.channelId, { memberType: "agent", memberId: bot.id }, { warn: () => {} });
    const hit = await t.say("@개발봇에게 보고서 부탁");
    await t.say("개발봇 이야기");
    expect(ids(await t.search("@개발봇"))).toEqual([hit.id]);
    expect(ids(await t.search("@개발봇에게 보고서"))).toEqual([hit.id]);
    expect((await t.search("@개발봇에게 보고서")).hits[0]?.snippet).toBe(`${O}@개발봇에게 보고서${C} 부탁`);
  });

  it("한글 핸들 — 워크스페이스의 가장 긴 핸들로 가른다: 다른 채널의 별칭 「개발반」을 이 채널의 「개발」로 읽지 않는다(게시와 같은 판정)", async () => {
    const t = await setup();
    const short = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: "kdev",
      handle: "개발",
      name: "개발",
    });
    await addMember(t.db, t.channelId, { memberType: "agent", memberId: short.id }, { warn: () => {} });
    const far = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: "far",
      handle: "far",
      name: "F",
    });
    await addMember(
      t.db,
      t.otherId,
      { memberType: "agent", memberId: far.id, aliases: ["개발반"] },
      { warn: () => {} },
    );
    const literal = await t.say("@개발반이 와");
    expect(literal.bodyMd).toBe("@개발반이 와");
    await t.say(`<@a:${short.id}>반이 와`);
    expect(ids(await t.search("@개발반이", { channelId: t.channelId }))).toEqual([literal.id]);
  });

  it("모르는 핸들은 글자 그대로 찾는다", async () => {
    const t = await setup();
    const hit = await t.say("`@nobody` 는 없는 사람");
    expect(ids(await t.search("@nobody"))).toEqual([hit.id]);
  });

  it("다른 워크스페이스의 같은 핸들은 바꾸지 않는다", async () => {
    const t = await setup();
    const otherWs = seedWorkspace(t.db, { userHandle: "ghost" });
    await createAgent(t.db, {
      workspaceId: otherWs.workspaceId,
      providerAgentId: "ghostbot",
      handle: "ghostbot",
      name: "G",
    });
    const hit = await t.say("`@ghostbot` 글자");
    expect(ids(await t.search("@ghostbot"))).toEqual([hit.id]);
  });

  it("같은 핸들이 사람·에이전트 둘이면 둘 다 찾는다", async () => {
    const t = await setup();
    const person = uuid();
    await t.db
      .insert(users)
      .values({
        id: person,
        workspaceId: t.workspaceId,
        handle: "dev",
        displayName: "Dev 사람",
        authProvider: "local",
        createdAt: NOW,
      })
      .run();
    const toAgent = await t.say("@dev 에이전트에게");
    const toPerson = await t.say("임시");
    await t.db
      .update(messages)
      .set({ bodyMd: `<@u:${person}> 사람에게` })
      .where(eq(messages.id, toPerson.id))
      .run();
    expect(ids(await t.search("@dev")).sort()).toEqual([toAgent.id, toPerson.id].sort());
    expect((await t.search("@dev 사람")).hits[0]?.snippet).toBe(`${O}@dev 사람${C}에게`);
  });

  it("풀린 핸들이 길어 강조가 길어져도 스니펫은 스키마 상한(400) 안이다", async () => {
    const t = await setup();
    const long = "l".repeat(32);
    const agent = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: long,
      handle: long,
      name: "L",
    });
    await addMember(
      t.db,
      t.channelId,
      { memberType: "agent", memberId: agent.id, aliases: ["wr"] },
      { warn: () => {} },
    );
    const q = "@wr ".repeat(50).trim();
    const hit = await t.say(`앞 ${q} 뒤`);
    const r = await t.search(q); // setup 의 search 가 SearchResult 로 파싱한다 — 넘치면 여기서 던진다
    expect(ids(r)).toEqual([hit.id]);
    const snippet = r.hits[0]?.snippet ?? "";
    // 강조가 상한을 다 쓰면 앞뒤 문맥 없이 강조를 자르고 말줄임
    expect([...snippet].length).toBe(400);
    expect(snippet.startsWith(`…${O}@${long} @${long}`)).toBe(true);
    expect(snippet.endsWith(`${C}…`)).toBe(true);
  });

  it("멘션이 되지 않고 글자로 남은 @dev(채널 밖·코드 안)도 「@dev」로 찾는다", async () => {
    const t = await setup();
    const token = await t.say("@dev 보고서 줘");
    // random 에는 dev 가 없어 tokenize 가 풀지 않는다 — 본문에 글자 @dev 로 남는다
    const outside = await t.say("@dev 보고서 여기 없어", { channelId: t.otherId });
    expect((await t.db.select().from(messages).where(eq(messages.id, outside.id)).get())?.bodyMd).toBe(
      "@dev 보고서 여기 없어",
    );
    const code = await t.say("`@dev` 코드 안");
    expect(ids(await t.search("@dev")).sort()).toEqual([token.id, outside.id, code.id].sort());
    expect(ids(await t.search("@dev 보고서")).sort()).toEqual([token.id, outside.id].sort());
    expect((await t.search("@dev 보고서", { channelId: t.otherId })).hits[0]?.snippet).toBe(
      `${O}@dev 보고서${C} 여기 없어`,
    );
  });

  it("대소문자가 달라도 — 「@DEV」는 dev 멘션을 찾는다", async () => {
    const t = await setup();
    const hit = await t.say("@dev 보고서 줘");
    expect(ids(await t.search("@DEV"))).toEqual([hit.id]);
  });

  it("두 대체 검색어가 다 든 본문은 원문에서 더 앞에 있는 일치를 감싼다", async () => {
    const t = await setup();
    const person = uuid();
    await t.db
      .insert(users)
      .values({
        id: person,
        workspaceId: t.workspaceId,
        handle: "dev",
        displayName: "Dev 사람",
        authProvider: "local",
        createdAt: NOW,
      })
      .run();
    const m = await t.say("임시");
    // 대체 검색어는 에이전트 토큰이 먼저다 — 원문에서는 사람 토큰이 앞에 있다
    await t.db
      .update(messages)
      .set({ bodyMd: `<@u:${person}> 먼저 그리고 <@a:${t.devId}> 나중` })
      .where(eq(messages.id, m.id))
      .run();
    expect((await t.search("@dev")).hits[0]?.snippet).toBe(`${O}@dev${C} 먼저 그리고 @dev 나중`);
  });

  it("channelId 로 좁히면 다른 채널의 별칭은 풀지 않는다", async () => {
    const t = await setup();
    const writer = await createAgent(t.db, {
      workspaceId: t.workspaceId,
      providerAgentId: "writer",
      handle: "writer",
      name: "W",
    });
    await addMember(
      t.db,
      t.channelId,
      { memberType: "agent", memberId: writer.id, aliases: ["wr"] },
      { warn: () => {} },
    );
    const m = await t.say("임시", { channelId: t.otherId });
    await t.db
      .update(messages)
      .set({ bodyMd: `<@a:${writer.id}> 초안 부탁` })
      .where(eq(messages.id, m.id))
      .run();
    expect(ids(await t.search("@wr", { channelId: t.otherId }))).toEqual([]);
    expect(ids(await t.search("@wr"))).toEqual([m.id]);
  });

  it("대체 검색어가 상한을 채워도 원래 검색어(글자 그대로)는 늘 찾는다", async () => {
    const t = await setup();
    const person = uuid();
    await t.db
      .insert(users)
      .values({
        id: person,
        workspaceId: t.workspaceId,
        handle: "dev",
        displayName: "Dev 사람",
        authProvider: "local",
        createdAt: NOW,
      })
      .run();
    const q = "@dev @dev @dev";
    const plain = await t.say("임시", { channelId: t.otherId });
    await t.db
      .update(messages)
      .set({ bodyMd: `${q} 끝` })
      .where(eq(messages.id, plain.id))
      .run();
    const mixed = await t.say("임시");
    await t.db
      .update(messages)
      .set({ bodyMd: `<@u:${person}> <@a:${t.devId}> @dev 끝` })
      .where(eq(messages.id, mixed.id))
      .run();
    expect(ids(await t.search(q)).sort()).toEqual([plain.id, mixed.id].sort());
  });

  it("2글자(LIKE) 경로 — 「@d」는 핸들이 될 수 없어(핸들 2자 이상) 글자 그대로", async () => {
    const t = await setup();
    const hit = await t.say("메모 @d 끝");
    await t.say("@dev 보고서");
    expect(ids(await t.search("@d"))).toEqual([hit.id]);
  });
});

describe("결과 모양", () => {
  it("messageId·channelId·conversationId·conversationTitle·seq·channelArchived·authorType·authorId·createdAt", async () => {
    const t = await setup();
    await t.say("앞 메시지");
    const m = await t.agentSays("모양검사 본문");
    const [hit] = (await t.search("모양검사")).hits;
    expect(hit).toEqual({
      messageId: m.id,
      channelId: t.channelId,
      conversationId: m.conversationId,
      conversationTitle: "테스트 세션",
      seq: m.seq,
      channelArchived: false,
      authorType: "agent",
      authorId: t.devId,
      createdAt: m.createdAt,
      snippet: `${SEARCH_SNIPPET_OPEN}모양검사${SEARCH_SNIPPET_CLOSE} 본문`,
    });
  });

  it("스레드 답글 결과에는 루트 id(threadRootId), 루트·일반 메시지에는 없다", async () => {
    const t = await setup();
    const root = await t.say("스레드루트 본문");
    const reply = await createUserMessage(t.db, t.bus, {
      conversationId: t.conversationId,
      authorId: t.userId,
      bodyMd: "스레드답글 본문",
      clientMsgId: "reply",
      threadRootId: root.id,
    });
    expect((await t.search("스레드답글")).hits).toEqual([
      expect.objectContaining({ messageId: reply.id, seq: reply.seq, threadRootId: root.id }),
    ]);
    const [rootHit] = (await t.search("스레드루트")).hits;
    expect(rootHit?.messageId).toBe(root.id);
    expect(rootHit).not.toHaveProperty("threadRootId");
    // 2글자(LIKE) 경로도 같은 변환을 지난다
    expect((await t.search("답글")).hits).toEqual([
      expect.objectContaining({ messageId: reply.id, seq: reply.seq, threadRootId: root.id }),
    ]);
  });
});

describe("마이그레이션 — 기존 DB 에 색인을 채운다", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("직전 마이그레이션까지 적용된 DB 의 normal 메시지를 백필한다(시스템 제외) — rowid 구멍·뒤 마이그레이션에도 트리거·행이 맞다", async () => {
    dir = mkdtempSync(join(tmpdir(), "dodok-search-mig-"));
    const src = migrationsFolder();
    const journal = JSON.parse(readFileSync(join(src, "meta/_journal.json"), "utf8")) as {
      entries: Array<{ tag: string }>;
    };
    const idx = journal.entries.findIndex((e) => e.tag.endsWith("_search_fts"));
    expect(idx).toBeGreaterThan(0);
    const older = join(dir, "older");
    mkdirSync(join(older, "meta"), { recursive: true });
    writeFileSync(
      join(older, "meta/_journal.json"),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, idx) }),
    );
    for (const e of journal.entries.slice(0, idx))
      copyFileSync(join(src, `${e.tag}.sql`), join(older, `${e.tag}.sql`));

    const sqlite = new Database(join(dir, "app.db"));
    try {
      const db = drizzle(sqlite, { schema: { ...schema, ...authSchema } });
      migrate(db, { migrationsFolder: older });
      // 스키마 객체로 넣으면 drizzle 이 뒤 마이그레이션의 열까지 싣는다 — 옛 DB 에는 SQL 로 넣는다
      const workspaceId = uuid();
      const userId = uuid();
      await db.run(
        sql`INSERT INTO workspaces (id, name, created_at) VALUES (${workspaceId}, 'w', ${NOW.getTime()})`,
      );
      await db.run(sql`INSERT INTO users (id, workspace_id, handle, display_name, auth_provider, created_at)
        VALUES (${userId}, ${workspaceId}, 'owner', 'owner', 'local', ${NOW.getTime()})`);
      const ch = { id: uuid() };
      await db.run(sql`INSERT INTO channels (id, workspace_id, name, relay_policy_json, visibility, created_by, created_at)
        VALUES (${ch.id}, ${workspaceId}, 'g', '{"maxRelayTurns":4,"allowPairs":"all"}', 'public', ${userId}, ${NOW.getTime()})`);
      let seq = 0;
      const insert = (id: string, kind: string, body: string, attachmentsJson = "[]") =>
        db.run(sql`INSERT INTO messages (id, channel_id, seq, kind, author_type, author_id, body_md, mentions_json,
          attachments_json, created_at) VALUES (${id}, ${ch.id}, ${++seq}, ${kind},
          ${kind === "system" ? "system" : "user"}, ${kind === "system" ? null : userId}, ${body},
          '{"agents":[],"users":[]}', ${attachmentsJson}, ${NOW.getTime()})`);
      const normal = uuid();
      const holed = uuid();
      const afterHole = uuid();
      const withFile = uuid();
      insert(normal, "normal", "예전에 쓴 백필대상 메시지 첫행고유");
      insert(holed, "normal", "가운데 지울 행 구멍고유");
      insert(afterHole, "normal", "구멍 뒤 행 뒤행고유");
      insert(uuid(), "system", "예전 시스템 백필대상");
      insert(withFile, "normal", "", JSON.stringify([{ name: "옛첨부파일.png" }, { name: "둘째.txt" }]));
      // 가운데 normal 행을 지워 rowid 에 구멍을 낸다 — messages 를 다시 만드는 마이그레이션이 rowid 를 새로 매기면
      // 구멍 뒤 행들이 엉뚱한 메시지를 가리킨다
      await db.run(sql`DELETE FROM messages WHERE id = ${holed}`);

      migrate(db, { migrationsFolder: src });
      // 모든 마이그레이션 뒤에도 트리거 셋이 messages 에 걸려 있다 — 뒤 마이그레이션이 messages 를 다시 만들며
      // 트리거·백필을 다시 넣지 않으면 여기서 깨진다
      const triggers = sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'messages' ORDER BY name",
        )
        .all()
        .map((r) => (r as { name: string }).name);
      expect(triggers).toEqual(
        expect.arrayContaining(["messages_fts_ad", "messages_fts_ai", "messages_fts_au"]),
      );
      const found = async (q: string) =>
        (
          await searchMessages(db as unknown as Db, workspaceId, userId, SearchQuery.parse({ q }), NOW)
        ).hits.map((h) => h.messageId);
      expect(await found("백필대상")).toEqual([normal]);
      expect(await found("첫행고유")).toEqual([normal]);
      expect(await found("구멍고유")).toEqual([]);
      expect(await found("뒤행고유")).toEqual([afterHole]);
      expect(await found("옛첨부파일")).toEqual([withFile]);
      expect(await found("둘째.txt")).toEqual([withFile]);
      const fresh = uuid();
      // 마이그레이션 뒤의 messages 에는 conversation_id 가 있다 — 「이전 대화」 id 는 채널 id 와 같다
      await db.run(sql`INSERT INTO messages (id, channel_id, conversation_id, seq, kind, author_type, author_id, body_md,
        mentions_json, created_at) VALUES (${fresh}, ${ch.id}, ${ch.id}, ${++seq}, 'normal', 'user', ${userId},
        '마이그레이션 뒤 새행고유', '{"agents":[],"users":[]}', ${NOW.getTime()})`);
      expect(await found("새행고유")).toEqual([fresh]);

      // VACUUM 뒤에도 행마다 제 id 로만 찾힌다(m1) — text PK 테이블(messages)은 SQLite 문서상 VACUUM 이 rowid 를
      // 바꿀 수 있다. 지금 번들 판은 안 바뀌지만, 판이 올라가 이 가정이 깨지면 여기서 잡는다
      sqlite.exec("VACUUM");
      expect(await found("백필대상")).toEqual([normal]);
      expect(await found("첫행고유")).toEqual([normal]);
      expect(await found("구멍고유")).toEqual([]);
      expect(await found("뒤행고유")).toEqual([afterHole]);
      expect(await found("옛첨부파일")).toEqual([withFile]);
      expect(await found("둘째.txt")).toEqual([withFile]);
      expect(await found("새행고유")).toEqual([fresh]);
    } finally {
      sqlite.close();
    }
  });
});
