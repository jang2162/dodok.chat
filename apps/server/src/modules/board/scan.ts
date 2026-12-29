import type { ProjectPr, ProjectStatus } from "@dodok/shared";
import { and, eq, exists, getTableColumns, isNotNull, isNull, like, lte, ne, or } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import {
  boardItemLinks,
  boardItems,
  boardProjects,
  boards,
  type BoardSignal,
  boardWakes,
  channels,
  projectSnapshots,
  runnerProjects,
} from "../../db/schema";
import type { Logger } from "../../logger";
import { getOpsSettings } from "../ops/settings";
import type { ProjectReads } from "./projects";
import { nextScan } from "./scan-times";
import { type BoardDeps, nowOf } from "./service";
import { boardById, type BoardRow } from "./store";

// 둘러보기(현황판 스펙 14절) — 정한 때마다 프로젝트를 읽고, 볼 것이 새로 생겼을 때만 담당 봇을 한 번 깨운다. 볼 것인지는 모델 없이 읽은 값으로
// 정한다

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** 이만큼 움직이지 않은 PR 과, 이만큼 이 컴퓨터에만 있는 커밋 */
const PR_STALE_DAYS = 7;
const UNPUSHED_DAYS = 2;
/** PR 을 기다리는 항목이 있으면 둘러보기를 끈 현황판도 이만큼마다 읽는다. 모델은 쓰지 않는다 */
const WAITING_READ_MS = 15 * 60_000;

const scanZone = async (deps: BoardDeps, workspaceId: string): Promise<string> =>
  (await getOpsSettings(deps.db, workspaceId)).timeZone;

/** 볼 것 — 같은 것은 같은 key 다. 풀렸다 다시 생기면 다시 새것이다 */
export function signalsOf(
  project: { id: string; name: string; status: ProjectStatus | null; prs: readonly ProjectPr[] },
  now: Date,
): BoardSignal[] {
  const out: BoardSignal[] = [];
  const add = (key: string, text: string) =>
    out.push({ key: `${project.id}:${key}`, project: project.name, text });
  for (const pr of project.prs) {
    if (pr.state !== "open") continue;
    const name = `PR ${pr.number} ‘${pr.title}’`;
    if (pr.checks === "fail") add(`fail:${pr.number}`, `${name}: 검사 실패 (${pr.url})`);
    const days = Math.floor((now.getTime() - Date.parse(pr.updatedAt)) / DAY_MS);
    if (!pr.draft && days >= PR_STALE_DAYS)
      add(`stale:${pr.number}`, `${name}: ${days}일째 그대로 (${pr.url})`);
  }
  const { branch, unpushed } = project.status ?? { branch: null, unpushed: null };
  const oldest = unpushed?.oldest ?? unpushed?.commits.at(-1);
  if (unpushed && oldest && now.getTime() - Date.parse(oldest.at) >= UNPUSHED_DAYS * DAY_MS)
    add(
      `unpushed:${branch ?? ""}`,
      `${branch === null ? "" : `브랜치 ‘${branch}’: `}push하지 않은 커밋 ${unpushed.count}개, 가장 오래된 것은 ${oldest.at.slice(0, 10)} ‘${oldest.title}’`,
    );
  return out;
}

export function createBoardScan(deps: BoardDeps & { reads: ProjectReads; logger: Pick<Logger, "error"> }): {
  tick(): Promise<void>;
} {
  const { db, logger } = deps;

  /** 때가 된 현황판을 잡는다 — 다음 때를 먼저 적어, 읽다가 꺼져도 곧바로 되풀이하지 않는다 */
  async function claim(): Promise<BoardRow[]> {
    return db.section(async () => {
      const now = nowOf(deps);
      const due = await db
        .select(getTableColumns(boards))
        .from(boards)
        .innerJoin(channels, eq(channels.id, boards.channelId))
        .where(
          and(
            ne(boards.scan, "off"),
            isNotNull(boards.nextScanAt),
            lte(boards.nextScanAt, now),
            isNull(channels.archivedAt),
          ),
        );
      for (const b of due)
        await db
          .update(boards)
          .set({ nextScanAt: nextScan(b.scan, await scanZone(deps, b.workspaceId), now) })
          .where(eq(boards.id, b.id));
      return due;
    });
  }

  async function scan(board: BoardRow): Promise<void> {
    await deps.reads.refresh(board.id);
    if (deps.reads.closed()) return;
    await db.section(async () => {
      const now = nowOf(deps);
      const held = await boardById(db, board.id);
      // 읽는 사이 껐다
      if (held.scan === "off" || held.managerAgentId === null) return;
      const rows = await db
        .select({
          id: boardProjects.projectId,
          name: runnerProjects.label,
          prs: boardProjects.includePrs,
          s: projectSnapshots,
        })
        .from(boardProjects)
        .innerJoin(runnerProjects, eq(runnerProjects.id, boardProjects.projectId))
        .leftJoin(projectSnapshots, eq(projectSnapshots.projectId, boardProjects.projectId))
        .where(eq(boardProjects.boardId, board.id));
      const signals: BoardSignal[] = [];
      const keep: string[] = [];
      const seen = new Set(held.scanSeen);
      for (const p of rows) {
        const mine = held.scanSeen.filter((k) => k.startsWith(`${p.id}:`));
        // 읽지 못한 것은 본 것으로 두지도, 풀린 것으로 보지도 않는다
        if (!p.s || p.s.error !== null) {
          keep.push(...mine);
          continue;
        }
        const prs = p.prs && p.s.prError === null ? (p.s.prs ?? []) : [];
        if (p.prs && p.s.prError !== null) keep.push(...mine.filter((k) => !k.includes(":unpushed:")));
        signals.push(...signalsOf({ id: p.id, name: p.name, status: p.s.status, prs }, now));
      }
      const fresh = signals.filter((s) => !seen.has(s.key));
      await db
        .update(boards)
        .set({ scanSeen: [...new Set([...keep, ...signals.map((s) => s.key)])] })
        .where(eq(boards.id, board.id));
      if (fresh.length === 0) return;
      await db.insert(boardWakes).values({
        id: uuidv7(),
        boardId: board.id,
        itemId: null,
        kind: "scan",
        status: "scheduled",
        signals: fresh,
        dueAt: now,
        createdAt: now,
      });
      deps.kick?.();
    });
  }

  /** 대기 중인 항목에 끝난 것을 모르는 PR 이 연결돼 있다 — 읽어야 병합된 것을 안다 */
  async function waitingOnPrs(): Promise<string[]> {
    return db.section(async () =>
      (
        await db
          .select({ id: boards.id })
          .from(boards)
          .innerJoin(channels, eq(channels.id, boards.channelId))
          .where(
            and(
              isNull(channels.archivedAt),
              exists(
                db
                  .select({ id: boardProjects.id })
                  .from(boardProjects)
                  .where(and(eq(boardProjects.boardId, boards.id), eq(boardProjects.includePrs, true))),
              ),
              exists(
                db
                  .select({ id: boardItems.id })
                  .from(boardItems)
                  .innerJoin(boardItemLinks, eq(boardItemLinks.itemId, boardItems.id))
                  .where(
                    and(
                      eq(boardItems.boardId, boards.id),
                      eq(boardItems.status, "waiting"),
                      // 연결한 뒤 아직 읽지 못한 것도 — 방금 만든 PR 이 그렇다
                      or(
                        eq(boardItemLinks.prState, "open"),
                        and(isNull(boardItemLinks.prState), like(boardItemLinks.url, "%/pull/%")),
                      ),
                    ),
                  ),
              ),
            ),
          )
      ).map((b) => b.id),
    );
  }

  return {
    async tick() {
      if (deps.reads.closed()) return;
      const due = await claim();
      for (const board of due)
        await scan(board).catch((err: unknown) =>
          logger.error({ err, boardId: board.id }, "board scan failed"),
        );
      if (deps.reads.closed()) return;
      for (const id of await waitingOnPrs())
        if (!due.some((b) => b.id === id)) await deps.reads.refresh(id, WAITING_READ_MS);
    },
  };
}
