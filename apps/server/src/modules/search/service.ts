import {
  PLAIN_MENTION_RE,
  resolveMentionRun,
  SEARCH_SNIPPET_CLOSE,
  SEARCH_SNIPPET_OPEN,
  SearchHit,
  type SearchQuery,
  type SearchResult,
} from "@dodok/shared";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "../../db/client";
import { agents, asUuid, channelMembers, channels, users } from "../../db/schema";
import { type ChannelReader, readerSql } from "../../auth/channel-access";
import { apiError } from "../../http/errors";
import { parseStored } from "../../http/validate";
import { workspaceHandles } from "../channels/service";
import {
  type Glyph,
  glyphRange,
  type HandleOf,
  plainGlyphs,
  readableGlyphs,
  readableWindow,
  type Span,
} from "./readable";

/** 전문 검색(스레드·검색 스펙 5장). 색인과 검색 함수는 drizzle-pg/0001_tenant_search.sql 에 있다 */

export const SEARCH_PAGE_SIZE = 20;
/** 2글자 검색어 — trigram 색인을 못 타 LIKE 로 훑으므로 범위를 좁힌다(스펙 결정 8) */
export const SHORT_QUERY_LIMITS = { maxAgeDays: 90, maxHits: 50 } as const;
// 일치 앞뒤 코드 포인트(화면 글자). 강조 범위는 멘션을 푼 글자라 검색어보다 길 수 있어서(별칭 「@wr」 → 「@writer」)
// 강조가 길면 앞뒤를 줄이고, 그래도 넘치면 강조를 자른다 — SNIPPET_BUDGET 은 SearchHit.snippet 상한 400 에서 표시·말줄임 4 를 뺀 값
// (zod 4 의 문자열 길이는 코드 포인트로 센다 — 아스트랄 문자가 가득해도 넘치지 않는다)
const SNIPPET_CONTEXT = 64;
const SNIPPET_BUDGET = 396;
/**
 * 검색어 하나가 만드는 needles 수 상한 — 원래 검색어(글자 그대로) 몫 하나를 늘 남기고, `@핸들` 이 여러 사람·에이전트로 풀린
 * 대체 검색어는 나머지 안에서 만든다. 넘치면 뒤 핸들은 글자 그대로 찾는다
 */
const MAX_NEEDLES = 8;
/** 스니펫 — 강조를 그릴 수 있는 일치를 찾아 변환해 보는 창 수 상한. 일치가 모두 숨은 글(링크 주소 등) 안인 긴 본문에서 창을 끝없이 변환하지 않게 */
export const MAX_SNIPPET_WINDOWS = 4;
const DAY_MS = 86_400_000;

type HitRow = {
  id: string;
  channelId: string;
  conversationId: string;
  conversationTitle: string;
  seq: number;
  authorType: string;
  authorId: string | null;
  createdAt: number;
  bodyMd: string;
  attachments: { name?: unknown }[];
  threadRootId: string | null;
  channelArchived: boolean;
  rank?: number;
};

const MatchCursor = z.object({ rank: z.number(), createdAt: z.int(), id: z.string() });
type MatchCursor = z.infer<typeof MatchCursor>;

const SELECT_HIT = sql`m.id AS id, m.channel_id AS "channelId", m.conversation_id AS "conversationId",
  (SELECT v.title FROM conversations v WHERE v.id = m.conversation_id) AS "conversationTitle",
  m.seq AS seq, m.author_type AS "authorType", m.author_id AS "authorId",
  (extract(epoch from m.created_at) * 1000)::float8 AS "createdAt", m.body_md AS "bodyMd", m.attachments_json AS "attachments",
  m.thread_root_id AS "threadRootId",
  (SELECT c.archived_at IS NOT NULL FROM channels c WHERE c.id = m.channel_id) AS "channelArchived"`;

/**
 * 3글자 이상은 색인(bm25 다음 최신순, 커서 페이지), 2글자는 LIKE(최근 90일·50개, 커서 없음 — `limited: true`).
 * 글자 수는 코드 포인트로 센다 — trigram 토큰이 코드 포인트 셋이고, SearchQuery 의 2~200 도 zod 4 가 코드 포인트로 잰다
 */
export async function searchMessages(
  db: DbOrTx,
  workspaceId: string,
  reader: ChannelReader,
  q: SearchQuery,
  now: Date,
): Promise<SearchResult> {
  // 첨부 이름은 NFC 로 저장한다(attachments/service·sqlite-import/nfc-backfill) — NFD 로 온 검색어(macOS 조합형)도 같은 꼴로. 2글자 판정·LIKE·FTS 가
  // 모두 이 값을 쓴다
  q = { ...q, q: q.q.normalize("NFC") };
  // PostgreSQL 의 글자는 NUL 을 담지 못해 DB 오류(500)가 된다
  if (q.q.includes("\u0000")) throw apiError("VALIDATION", "검색어에 NUL 문자를 사용할 수 없습니다");
  const where = [sql`m.kind = 'normal'`, readableChannels(workspaceId, reader), ...filters(q)];
  const mentions = await mentionDirectory(db, workspaceId, reader, q.channelId);
  const needles = expandHandles(q.q, mentions, await workspaceHandles(db, { workspaceId }, q.q));
  const hit = (r: HitRow) => toHit(r, needles, mentions.handleOf);
  if ([...q.q].length === 2) {
    const since = new Date(now.getTime() - SHORT_QUERY_LIMITS.maxAgeDays * DAY_MS);
    // 2글자 검색어에는 `@핸들`(핸들 2자 이상)이 들어갈 수 없어 needles 는 늘 [q] 다 — 경로 문턱이 바뀌어도 두 경로가 같은 규칙으로 찾게 같은 needles 를 쓴다
    const like = sql.join(
      needles.map((n) => sql`m.body_md ILIKE ${likePattern(n)} ESCAPE '\\'`),
      sql` OR `,
    );
    const { rows } = await db.execute<HitRow>(sql`SELECT ${SELECT_HIT} FROM messages m
      WHERE ${sql.join(where, sql` AND `)} AND m.created_at >= ${since} AND (${like})
      ORDER BY m.created_at DESC, m.id DESC LIMIT ${SHORT_QUERY_LIMITS.maxHits}`);
    return { hits: rows.map(hit), limited: true };
  }
  if (q.cursor !== undefined) where.push(afterCursor(decodeCursor(q.cursor)));
  // 색인은 이 함수로만 탄다(RLS 아래의 LIKE 는 색인의 조건이 되지 못한다 — drizzle-pg/0001). 읽을 수 있는 채널은 함수에 주고, 바깥의
  // messages 는 RLS 를 거친다. 순위는 반올림한다 — 더하는 순서에 따른 끝자리 차이가 쪽 사이에서 같은 글을 빼거나 두 번 싣지 않게
  const inChannels = q.channelId === undefined ? sql`true` : eq(channels.id, q.channelId);
  const { rows } = await db.execute<HitRow>(sql`WITH hits AS MATERIALIZED (
      SELECT f.id, round(f.rank::numeric, 9)::float8 AS rank
      FROM public.search_message_ids(${sql.param(needles)}::text[],
        ARRAY(SELECT ${channels.id} FROM ${channels} WHERE ${channels.workspaceId} = ${workspaceId} AND ${readerSql(reader)} AND ${inChannels})) f
    )
    SELECT ${SELECT_HIT}, h.rank AS rank FROM hits h JOIN messages m ON m.id = h.id
    WHERE ${sql.join(where, sql` AND `)}
    ORDER BY h.rank ASC, m.created_at DESC, m.id DESC LIMIT ${SEARCH_PAGE_SIZE + 1}`);
  const page = rows.slice(0, SEARCH_PAGE_SIZE);
  const last = page.at(-1);
  const nextCursor =
    rows.length > SEARCH_PAGE_SIZE && last
      ? encodeCursor({ rank: last.rank ?? 0, createdAt: last.createdAt, id: last.id })
      : undefined;
  return { hits: page.map(hit), limited: false, ...(nextCursor ? { nextCursor } : {}) };
}

/** 멘션 토큰 → 보이는 핸들(스니펫과 같은 규칙) — 제어 도구 read_messages 가 본문을 읽는 글로 바꿀 때 */
export async function mentionHandleOf(db: DbOrTx, workspaceId: string): Promise<HandleOf> {
  // handleOf 는 워크스페이스의 사람·에이전트만 본다 — 채널 별칭(읽는 사람마다 범위가 다른 것)을 쓰지 않아 읽는 사람이 필요 없다
  return (await mentionDirectory(db, workspaceId, "", undefined)).handleOf;
}

type MentionDirectory = {
  handleOf: HandleOf;
  /** 소문자 핸들 → 그 핸들로 보이는 멘션 토큰들 */
  tokensOf(handle: string): string[];
};

/**
 * 멘션 토큰 ↔ 보이는 핸들. 스니펫이 토큰을 푸는 규칙과 검색어 `@핸들` 을 토큰으로 바꾸는 규칙은 서로 역이다 —
 * 스니펫에 보인 「@핸들」 로 다시 찾으면 그 메시지가 나온다. 핸들은 웹 useAuthors 의 mention 과 같게 고른다(비활성 멤버도 그 핸들).
 * 별칭은 검색 범위 채널(channelId 가 없으면 그 사람이 읽을 수 있는 모든 채널)의 것만 — 별칭은 채널마다 따로 붙는다
 */
async function mentionDirectory(
  db: DbOrTx,
  workspaceId: string,
  reader: ChannelReader,
  channelId: string | undefined,
): Promise<MentionDirectory> {
  const byId = new Map<string, string>();
  const byHandle = new Map<string, Set<string>>();
  const add = (handle: string, token: string) => {
    const key = handle.toLowerCase();
    const set = byHandle.get(key) ?? new Set<string>();
    set.add(token);
    byHandle.set(key, set);
  };
  const bots = await db
    .select({ id: agents.id, handle: agents.handle })
    .from(agents)
    .where(eq(agents.workspaceId, workspaceId));
  for (const a of bots) {
    byId.set(`a:${a.id}`, a.handle);
    add(a.handle, `<@a:${a.id}>`);
  }
  const people = await db
    .select({ id: users.id, handle: users.handle })
    .from(users)
    .where(eq(users.workspaceId, workspaceId));
  for (const p of people) {
    byId.set(`u:${p.id}`, p.handle);
    add(p.handle, `<@u:${p.id}>`);
  }
  const aliased = await db
    .select({ memberId: channelMembers.memberId, aliases: channelMembers.aliases })
    .from(channelMembers)
    .innerJoin(channels, eq(channels.id, channelMembers.channelId))
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        readerSql(reader),
        eq(channelMembers.memberType, "agent"),
        ...(channelId ? [eq(channelMembers.channelId, channelId)] : []),
      ),
    );
  for (const m of aliased) for (const alias of m.aliases) add(alias, `<@a:${m.memberId}>`);
  return {
    handleOf: (kind, id) => byId.get(`${kind}:${id}`),
    tokensOf: (handle) => [...(byHandle.get(handle.toLowerCase()) ?? [])],
  };
}

/**
 * 원래 검색어와, 그 안의 `@핸들` 을 멘션 토큰으로 바꾼 대체 검색어들 — 색인(원문)에는 토큰이 들어 있어서다. 핸들 하나가 여럿으로
 * 풀리면(사람과 에이전트가 같은 핸들 등) 경우마다 하나씩 만들어 OR 로 찾는다. 모르는 핸들은 글자 그대로. 핸들을 찾는 꼴은 shared
 * tokenize 와 같은 PLAIN_MENTION_RE 다 — 본문을 토큰으로 바꾼 규칙과 같아야 같은 자리가 찾힌다.
 * 붙여 쓴 조사를 떼는 집합은 게시와 같은 워크스페이스의 알려진 핸들(workspaceHandles — 읽을 수 없는 채널의 별칭 포함)이다. 그 가장 긴
 * 핸들이 이 검색에서 토큰을 모르면(다른 채널의 별칭) 글자 그대로 찾는다 — 게시도 그런 `@핸들` 을 글자로 남겼다.
 * 원래 검색어를 늘 함께 찾는 까닭: tokenize 는 그 채널 참가자만 토큰으로 바꾸고 코드 안은 건드리지 않아, 화면에 `@dev` 로 보이는
 * 글자 그대로의 본문이 흔하다(dev 가 없는 채널, 코드 안)
 */
function expandHandles(
  q: string,
  mentions: MentionDirectory,
  knownHandles: (handle: string) => boolean,
): string[] {
  let alts = [""];
  let last = 0;
  for (const m of q.matchAll(PLAIN_MENTION_RE)) {
    // q 는 이미 NFC 라 붙여 쓴 조사(rest)의 길이가 원문 꼬리와 같다
    const found = resolveMentionRun(
      m[2] as string,
      (h) => knownHandles(h) || mentions.tokensOf(h).length > 0,
    );
    if (!found) continue;
    const at = (m.index as number) + (m[1] as string).length;
    const end = (m.index as number) + m[0].length - found.rest.length;
    const tokens = mentions.tokensOf(found.handle);
    const choices =
      tokens.length > 0 && alts.length * tokens.length <= MAX_NEEDLES - 1 ? tokens : [q.slice(at, end)];
    const between = q.slice(last, at);
    alts = alts.flatMap((a) => choices.map((c) => a + between + c));
    last = end;
  }
  return [...new Set([q, ...alts.map((a) => a + q.slice(last))])];
}

/**
 * 사용자가 읽을 수 있는 채널 — 워크스페이스의 일반 채널과 그 사람의 DM(auth/channel-access.ts). SQL 단계에서 거른다: 결과를 뽑은 뒤
 * 거르면 남의 DM 에 걸린 행이 페이지 자리·커서를 먹는다(에이전트 DM 스펙 4장)
 */
function readableChannels(workspaceId: string, reader: ChannelReader): SQL {
  return sql`m.channel_id IN (SELECT ${channels.id} FROM ${channels} WHERE ${channels.workspaceId} = ${workspaceId} AND ${readerSql(reader)})`;
}

function filters(q: SearchQuery): SQL[] {
  const out: SQL[] = [];
  if (q.channelId) out.push(sql`m.channel_id = ${asUuid(q.channelId)}`);
  if (q.conversationId) out.push(sql`m.conversation_id = ${asUuid(q.conversationId)}`);
  if (q.authorType) out.push(sql`m.author_type = ${q.authorType}`);
  if (q.authorId) out.push(sql`m.author_id = ${asUuid(q.authorId)}`);
  // from·to 는 서버 현지 날짜 — to 는 그날 끝까지(다음 날 자정 미만)
  if (q.from) out.push(sql`m.created_at >= ${localMidnight(q.from, 0)}`);
  if (q.to) out.push(sql`m.created_at < ${localMidnight(q.to, 1)}`);
  return out;
}

function localMidnight(isoDate: string, addDays: number): Date {
  const [y, m, d] = isoDate.split("-").map(Number) as [number, number, number];
  return new Date(y, m - 1, d + addDays);
}

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function afterCursor(c: MatchCursor): SQL {
  return sql`(h.rank > ${c.rank} OR (h.rank = ${c.rank} AND (m.created_at < ${new Date(c.createdAt)}
    OR (m.created_at = ${new Date(c.createdAt)} AND m.id < ${asUuid(c.id)}))))`;
}

// 커서는 불투명 문자열이다 — 웹은 받은 그대로 되돌려 준다. bm25 는 말뭉치 통계라 페이지 사이에 메시지가 늘면 순위가 조금 흔들린다
function encodeCursor(c: MatchCursor): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

function decodeCursor(raw: string): MatchCursor {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw apiError("VALIDATION", "cursor가 올바르지 않습니다");
  }
  const parsed = MatchCursor.safeParse(value);
  if (!parsed.success) throw apiError("VALIDATION", "cursor가 올바르지 않습니다");
  return parsed.data;
}

/** 행 → SearchHit 변환은 여기 한 곳이다(MATCH·LIKE 두 경로). 스레드 답글이면 그 루트 id 를 싣는다 */
function toHit(row: HitRow, needles: string[], handleOf: HandleOf): SearchHit {
  return parseStored(
    SearchHit,
    {
      messageId: row.id,
      channelId: row.channelId,
      conversationId: row.conversationId,
      conversationTitle: row.conversationTitle,
      seq: row.seq,
      authorType: row.authorType,
      authorId: row.authorId ?? undefined,
      threadRootId: row.threadRootId ?? undefined,
      channelArchived: row.channelArchived,
      createdAt: new Date(row.createdAt).toISOString(),
      snippet: snippetOf(row, needles, handleOf),
    },
    "search hit",
  );
}

/**
 * 본문에서 강조를 그릴 수 있는 첫 일치를 자른다. 첨부 이름으로만 찾힌 행은 이름에서, 그래도 없으면(대소문자 접기 차이 등) 본문 머리를 표시 없이.
 * 본문은 읽는 글(readable.ts — 멘션은 @핸들, 마크다운 문법은 걷음)로 보인다. 일치는 원문에서 찾고 강조는 그 원문 범위를 낳은 화면 글자에 둔다.
 * 본문은 일치 주변 창만 변환한다(readable.ts 머리 주석의 ⚠)
 */
function snippetOf(row: HitRow, needles: string[], handleOf: HandleOf): string {
  const body = stripMarks(row.bodyMd);
  const names = stripMarks(attachmentNames(row.attachments));
  const bodyIn = (w: Span) => readableGlyphs(body, handleOf, w);
  const whole = (s: string): Span => ({ from: 0, to: s.length });
  return (
    cutAround(body, needles, bodyIn, (from, to) => readableWindow(body, from, to)) ??
    cutAround(
      names,
      needles,
      () => plainGlyphs(names),
      () => whole(names),
    ) ??
    head(body, bodyIn)
  );
}

function attachmentNames(list: HitRow["attachments"]): string {
  return list.map((a) => (typeof a.name === "string" ? a.name : "")).join(" ");
}

/**
 * FTS snippet() 을 쓰지 않는 까닭: 토큰 단위라 trigram 에서는 잘리는 글자 수가 흔들린다. 그래서 원문에서 직접 찾는다.
 * 모든 needles 의 일치를 원문 앞에서부터 보며 화면 글자를 낳는 첫 일치를 쓴다 — 링크 주소·코드 펜스 표시처럼 보이지 않는 자리의
 * 일치는 건너뛴다. 창 MAX_SNIPPET_WINDOWS 개 안에서 못 찾으면 일치 없음
 */
function cutAround(
  raw: string,
  needles: string[],
  render: (w: Span) => Glyph[],
  windowOf: (from: number, to: number) => Span,
): string | undefined {
  let win: Span | undefined;
  let glyphs: Glyph[] = [];
  let windows = 0;
  for (const [from, to] of matchesFolded(raw, needles)) {
    if (win === undefined || from < win.from || to > win.to) {
      if (windows++ === MAX_SNIPPET_WINDOWS) return undefined;
      win = windowOf(from, to);
      glyphs = render(win);
    }
    if (glyphRange(glyphs, from, to) === undefined) continue;
    // 앞 일치를 보려고 만든 창이면 이 일치를 가운데 둔 창으로 다시 — 뒤쪽 문맥이 창 끝에서 잘리지 않게
    const centered = windowOf(from, to);
    if (centered.from !== win.from || centered.to !== win.to) {
      const again = render(centered);
      if (glyphRange(again, from, to) !== undefined) {
        win = centered;
        glyphs = again;
      }
    }
    return cut(glyphs, glyphRange(glyphs, from, to) as [number, number], win.from > 0, win.to < raw.length);
  }
  return undefined;
}

/** 강조 범위 앞뒤로 SNIPPET_CONTEXT 글자. 창 밖에도 원문이 있으면(before·after) 창 끝에서도 말줄임 */
function cut(glyphs: Glyph[], range: [number, number], before: boolean, after: boolean): string {
  const at = range[0];
  const end = Math.min(range[1] + 1, at + SNIPPET_BUDGET);
  const context = Math.min(SNIPPET_CONTEXT, Math.floor((SNIPPET_BUDGET - (end - at)) / 2));
  const start = Math.max(0, at - context);
  const stop = Math.min(glyphs.length, end + context);
  const part = (from: number, to: number) => text(glyphs.slice(from, to));
  return `${start > 0 || before ? "…" : ""}${part(start, at)}${SEARCH_SNIPPET_OPEN}${part(at, end)}${SEARCH_SNIPPET_CLOSE}${part(end, stop)}${stop < glyphs.length || after ? "…" : ""}`;
}

function head(raw: string, render: (w: Span) => Glyph[]): string {
  const win = readableWindow(raw, 0, 0);
  const glyphs = render(win);
  const shown = glyphs.slice(0, SNIPPET_CONTEXT * 2);
  return `${text(shown)}${shown.length < glyphs.length || win.to < raw.length ? "…" : ""}`;
}

const text = (glyphs: Glyph[]): string => glyphs.map((g) => g.ch).join("");
// 본문에 이미 든 표시 문자는 먼저 걷는다 — 두면 웹이 가짜 강조를 그린다(shared search 의 SEARCH_SNIPPET_OPEN 주석)
const stripMarks = (s: string): string =>
  s.replaceAll(SEARCH_SNIPPET_OPEN, "").replaceAll(SEARCH_SNIPPET_CLOSE, "");

/** trigram case_sensitive 0 처럼 대소문자만 접는다. 접으면 길이가 바뀌는 글자(İ 등)는 그대로 둬 위치가 어긋나지 않게 */
function fold(ch: string): string {
  const lower = ch.toLowerCase();
  return lower.length === ch.length ? lower : ch;
}

/**
 * 모든 needles 의 일치를 원문 범위(UTF-16 오프셋 [from, to))로, 앞에서부터. 대소문자를 접은 글은 글자마다 길이가 같아(fold)
 * 원문과 오프셋이 같으므로 접은 글에서 indexOf 로 찾는다(짝 없는 서로게이트가 든 검색어는 쌍 한가운데에 걸릴 수 있다 —
 * 강조가 그 글자 하나를 통째로 감쌀 뿐이다)
 */
function matchesFolded(raw: string, needles: string[]): Array<[number, number]> {
  const hay = Array.from(raw, fold).join("");
  const found: Array<[number, number]> = [];
  for (const needle of needles) {
    const want = Array.from(needle, fold).join("");
    if (want.length === 0) continue;
    for (let i = hay.indexOf(want); i >= 0; i = hay.indexOf(want, i + 1)) found.push([i, i + want.length]);
  }
  return found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}
