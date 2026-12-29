import { BOARD_PROJECTS_MAX, type BoardProjectBody, type RunnerProjectStatusResult } from "@dodok/shared";
import type { RunnerAdapter } from "@dodok/runner-adapter";
import { and, count, eq, inArray, isNotNull } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { roleOf } from "../../auth/roles";
import { one } from "../../db/client";
import {
  boardItemLinks,
  boardItems,
  boardProjects,
  boards,
  projectSnapshots,
  runnerProjects,
  runnerTokens,
} from "../../db/schema";
import { apiError } from "../../http/errors";
import type { Logger } from "../../logger";
import { assertChannelWritable } from "../channels/service";
import { type BoardCaller, type BoardDeps, boardChanged, nowOf } from "./service";
import { matchPrs, watchedPrs } from "./pr-links";
import { active } from "./project-active";
import { type BoardRow, boardById, readableBoard } from "./store";

// 현황판에 연결한 프로젝트(현황판 스펙 14절). 러너가 읽은 것을 저장해 두고 보인다 — 읽기는 러너의 소유자의 컴퓨터와 GitHub 계정으로 하므로
// 연결은 그 사람만 하고, 해제는 관리자도 한다. 읽은 글은 모두 남이 쓴 것이다

export type ProjectReader = Pick<RunnerAdapter, "runnerInfo" | "hasCapability" | "projectStatus">;
/** 사람이 거듭 눌러도 이보다 자주 읽지 않는다 */
const AGAIN_MS = 10_000;

/** 연결하거나, 이미 연결한 것의 PR 읽기를 바꾼다 */
export async function connectProject(
  deps: BoardDeps,
  caller: BoardCaller & { userId: string },
  boardId: string,
  { projectId, includePrs }: BoardProjectBody,
): Promise<BoardRow> {
  const { db } = deps;
  return db.section(async () => {
    const board = await readableBoard(db, caller.reader, boardId);
    await assertChannelWritable(db, board.channelId);
    // 남의 러너의 프로젝트는 관리자에게도 없는 것과 같다
    const project = await one(
      db
        .select({ id: runnerProjects.id })
        .from(runnerProjects)
        .innerJoin(runnerTokens, eq(runnerTokens.id, runnerProjects.runnerTokenId))
        .where(and(eq(runnerProjects.id, projectId), eq(runnerTokens.ownerUserId, caller.userId), active)),
    );
    if (!project)
      throw apiError("NOT_FOUND", "프로젝트를 찾을 수 없습니다. 자기 러너의 프로젝트만 연결할 수 있습니다");
    const held = await one(
      db
        .select()
        .from(boardProjects)
        .where(and(eq(boardProjects.boardId, board.id), eq(boardProjects.projectId, projectId))),
    );
    if (held) {
      await db
        .update(boardProjects)
        .set({ includePrs, addedBy: caller.userId })
        .where(eq(boardProjects.id, held.id));
      if (held.includePrs && !includePrs) await forgetPrs(deps, board.id);
    } else {
      const n = await one(
        db.select({ n: count() }).from(boardProjects).where(eq(boardProjects.boardId, board.id)),
      );
      if ((n?.n ?? 0) >= BOARD_PROJECTS_MAX)
        throw apiError("VALIDATION", `프로젝트는 ${BOARD_PROJECTS_MAX}개까지 연결할 수 있습니다`);
      await db.insert(boardProjects).values({
        id: uuidv7(),
        boardId: board.id,
        projectId,
        includePrs,
        addedBy: caller.userId,
        createdAt: nowOf(deps),
      });
    }
    await boardChanged(deps, { channelId: board.channelId });
    return board;
  });
}

/** 연결 해제 — 그 러너의 소유자나 관리자. 마지막 것이면 둘러보기도 끈다 */
export async function disconnectProject(
  deps: BoardDeps,
  caller: BoardCaller & { userId: string },
  boardId: string,
  linkId: string,
  isAdmin: boolean,
): Promise<BoardRow> {
  const { db } = deps;
  return db.section(async () => {
    const board = await readableBoard(db, caller.reader, boardId);
    await assertChannelWritable(db, board.channelId);
    const link = await one(
      db
        .select({ id: boardProjects.id, owner: runnerTokens.ownerUserId })
        .from(boardProjects)
        .innerJoin(runnerProjects, eq(runnerProjects.id, boardProjects.projectId))
        .innerJoin(runnerTokens, eq(runnerTokens.id, runnerProjects.runnerTokenId))
        .where(and(eq(boardProjects.id, linkId), eq(boardProjects.boardId, board.id))),
    );
    if (!link) throw apiError("NOT_FOUND", "연결한 프로젝트를 찾을 수 없습니다");
    if (!isAdmin && link.owner !== caller.userId)
      throw apiError("FORBIDDEN", "러너 소유자나 관리자만 연결을 해제할 수 있습니다");
    await db.delete(boardProjects).where(eq(boardProjects.id, link.id));
    await forgetPrs(deps, board.id);
    const left = await one(
      db.select({ n: count() }).from(boardProjects).where(eq(boardProjects.boardId, board.id)),
    );
    if (!left?.n)
      await db
        .update(boards)
        .set({ scan: "off", nextScanAt: null, scanSeen: [] })
        .where(eq(boards.id, board.id));
    await boardChanged(deps, { channelId: board.channelId });
    return boardById(db, board.id);
  });
}

/** 더 읽지 않는 PR 의 상태를 지운다 — 옛 「열림」 이 남으면 항목을 닫지 못한다. 아직 읽는 것은 다음에 다시 채운다 */
async function forgetPrs(deps: BoardDeps, boardId: string): Promise<void> {
  const { db } = deps;
  await db
    .update(boardItemLinks)
    .set({ prState: null, checkedAt: null })
    .where(
      and(
        isNotNull(boardItemLinks.prState),
        inArray(
          boardItemLinks.itemId,
          db.select({ id: boardItems.id }).from(boardItems).where(eq(boardItems.boardId, boardId)),
        ),
      ),
    );
  await matchPrs(db, boardId, { wake: false, now: nowOf(deps) });
}

export type ProjectReads = {
  /** 이 현황판의 프로젝트를 읽고 저장한다. 어디서도 던지지 않는다 — 못 읽은 까닭도 결과다. 읽은 프로젝트의 id 를 준다 */
  refresh(boardId: string, olderThanMs?: number): Promise<string[]>;
  closed(): boolean;
  close(): void;
};

/** 러너에게 묻는 동안 DB 를 잡지 않는다. 같은 프로젝트를 겹쳐 물으면 도는 것을 함께 기다린다 */
export function createProjectReads(
  deps: BoardDeps & { runners?: ProjectReader | null; logger: Pick<Logger, "error"> },
): ProjectReads {
  const { db, logger } = deps;
  const running = new Map<string, Promise<boolean>>();
  let closed = false;
  const start = (id: string): Promise<boolean> => {
    const reading: Promise<boolean> = readOne(id).finally(() => {
      if (running.get(id) === reading) running.delete(id);
    });
    running.set(id, reading);
    return reading;
  };

  async function targetOf(projectId: string) {
    return db.section(async () => {
      const row = await one(
        db
          .select({
            rootId: runnerProjects.rootId,
            relPath: runnerProjects.relPath,
            tokenId: runnerProjects.runnerTokenId,
            workspaceId: runnerProjects.workspaceId,
            owner: runnerTokens.ownerUserId,
          })
          .from(runnerProjects)
          .innerJoin(runnerTokens, eq(runnerTokens.id, runnerProjects.runnerTokenId))
          .where(and(eq(runnerProjects.id, projectId), active)),
      );
      // 연결한 사람이 아직 그 러너의 소유자이고 멤버일 때만 — 넘긴 러너를 앞 사람의 뜻으로 읽지 않는다
      if (!row?.owner || (await roleOf(db, row.workspaceId, row.owner)) === undefined) return undefined;
      const links = await db
        .select({ boardId: boardProjects.boardId, prs: boardProjects.includePrs })
        .from(boardProjects)
        .where(and(eq(boardProjects.projectId, projectId), eq(boardProjects.addedBy, row.owner)));
      if (links.length === 0) return undefined;
      const boardIds = links.flatMap((l) => (l.prs ? [l.boardId] : []));
      return { ...row, prs: boardIds.length > 0, ...(await watchedPrs(db, boardIds)) };
    });
  }

  async function ask(target: NonNullable<Awaited<ReturnType<typeof targetOf>>>) {
    const { runners } = deps;
    if (!runners?.runnerInfo(target.tokenId)) return { ok: false, reason: "offline" } as const;
    if (!runners.hasCapability(target.tokenId, "projectStatus"))
      return { ok: false, reason: "outdated" } as const;
    try {
      const { rootId, relPath, prs, watch } = target;
      return await runners.projectStatus(target.tokenId, { rootId, relPath, prs, watch });
    } catch (err) {
      logger.error({ err, tokenId: target.tokenId }, "project status failed");
      return { ok: false, reason: runners.runnerInfo(target.tokenId) ? "failed" : "offline" } as const;
    }
  }

  async function save(
    projectId: string,
    result: RunnerProjectStatusResult | { ok: false; reason: "offline" | "outdated" },
    linkIds: string[],
    /** 물을 때의 자리 — 읽는 사이 위치가 바뀌었으면 앞 저장소의 답이라 버린다 */
    at: { rootId: string; relPath: string } | undefined,
  ): Promise<void> {
    await db.section(async () => {
      const now = nowOf(deps);
      const read = {
        triedAt: now,
        ...(result.ok
          ? {
              status: result.status,
              fetchedAt: now,
              error: null,
              ...(result.prs === undefined
                ? {}
                : result.prs.ok
                  ? { prs: result.prs.items, prsFetchedAt: now, prError: null }
                  : { prError: result.prs.reason }),
            }
          : { error: result.reason }),
      };
      // 읽는 사이 프로젝트가 지워졌으면 적을 곳이 없다
      if (
        !(await one(
          db
            .select({ id: runnerProjects.id })
            .from(runnerProjects)
            .where(
              and(
                eq(runnerProjects.id, projectId),
                ...(at ? [eq(runnerProjects.rootId, at.rootId), eq(runnerProjects.relPath, at.relPath)] : []),
              ),
            ),
        ))
      )
        return;
      await db
        .insert(projectSnapshots)
        .values({ projectId, ...read })
        .onConflictDoUpdate({
          target: [projectSnapshots.workspaceId, projectSnapshots.projectId],
          set: read,
        });
      // 답이 없던 것(다른 저장소의 PR)도 물은 때를 적는다 — 늘 맨 앞에 서서 다른 것을 막지 않게
      if (result.ok && linkIds.length > 0)
        await db.update(boardItemLinks).set({ checkedAt: now }).where(inArray(boardItemLinks.id, linkIds));
      for (const b of await db
        .select({ id: boards.id, channelId: boards.channelId })
        .from(boardProjects)
        .innerJoin(boards, eq(boards.id, boardProjects.boardId))
        .where(eq(boardProjects.projectId, projectId))) {
        if (result.ok && (await matchPrs(db, b.id, { wake: true, now }))) deps.kick?.();
        await boardChanged(deps, { channelId: b.channelId });
      }
    });
  }

  async function readOne(projectId: string): Promise<boolean> {
    try {
      const target = await targetOf(projectId);
      const result = target ? await ask(target) : ({ ok: false, reason: "offline" } as const);
      if (closed) return false;
      await save(projectId, result, target?.linkIds ?? [], target);
      return result.ok;
    } catch (err) {
      logger.error({ err, projectId }, "project read failed");
      return false;
    }
  }

  return {
    closed: () => closed,
    close() {
      closed = true;
    },
    async refresh(boardId, olderThanMs = AGAIN_MS) {
      if (closed) return [];
      const due = await db.section(async () => {
        const before = nowOf(deps).getTime() - olderThanMs;
        return (
          await db
            .select({
              id: boardProjects.projectId,
              triedAt: projectSnapshots.triedAt,
            })
            .from(boardProjects)
            .leftJoin(projectSnapshots, eq(projectSnapshots.projectId, boardProjects.projectId))
            .where(eq(boardProjects.boardId, boardId))
        ).flatMap((p) => (p.triedAt === null || p.triedAt.getTime() <= before ? [p.id] : []));
      });
      const read = await Promise.all(
        due.map(async (id) => {
          const held = running.get(id);
          // 지금 읽으라는 것(0)이면 도는 것은 바꾸기 전의 설정으로 묻고 있을 수 있다 — 끝난 뒤 한 번 더
          const reading =
            held === undefined ? start(id) : olderThanMs > 0 ? held : held.then(async () => start(id));
          return (await reading) ? id : undefined;
        }),
      );
      return read.flatMap((id) => (id === undefined ? [] : [id]));
    },
  };
}
