import {
  BOARD_TREES_MAX,
  type BoardProjectTree,
  type BoardTree,
  type BoardTreeKept,
  type BoardTreeUnavailable,
  type RunnerBoardTree,
  type RunnerBoardTreeRemoveResult,
} from "@dodok/shared";
import type { RunnerAdapter } from "@dodok/runner-adapter";
import {
  and,
  count,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  ne,
  notExists,
  notInArray,
  or,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { v7 as uuidv7 } from "uuid";
import { roleOf } from "../../auth/roles";
import { type DbOrTx, one, sole } from "../../db/client";
import { released } from "../../db/section";
import {
  agents,
  boardItems,
  conversations,
  projectSnapshots,
  runnerProjects,
  runnerTokens,
  runs,
} from "../../db/schema";
import { apiError } from "../../http/errors";
import type { Logger } from "../../logger";
import type { RunnerProjectRow } from "../runners/projects";
import { TERMINAL_STATUSES } from "../runs/machine";
import { hasBackgroundWork } from "../subsessions/working";
import { isClosed } from "./rules";
import { boardChanged, type BoardDeps, nowOf } from "./service";
import { type BoardItem, getItem, insertActivity } from "./store";

// 현황판이 맡긴 일의 워크트리(현황판 스펙 15절). 하위 프로젝트(runner_projects)로 두고 서브세션이 그것을 가리킨다. 지우는 것은 저절로 일어나므로
// 여기서는 「지워도 되는가」 를 거르고, 러너가 자리와 표식과 남은 것을 다시 본다. 어느 쪽이든 모르면 남긴다

export type TreeRunners = Pick<
  RunnerAdapter,
  "runnerInfo" | "hasCapability" | "boardTreeCreate" | "boardTreeStatus" | "boardTreeRemove"
>;
/** 화면이 거듭 물어도 이보다 자주 읽지 않는다 */
const AGAIN_MS = 10_000;

const ours = and(eq(runnerProjects.origin, "board"), isNull(runnerProjects.archivedAt));

/** 브랜치와 폴더의 이름 — 번호는 현황판마다 따로라 항목의 글자를 붙인다. 다시 맡겨도 같은 이름이라 남은 브랜치에서 이어 한다 */
const nameOf = (item: BoardItem): string => `${item.number ?? 0}-${item.id.replaceAll("-", "").slice(-6)}`;
export const branchOf = (item: BoardItem): string => `dodok/${nameOf(item)}`;

/** 이 항목이 그 프로젝트에 남겨 둔 워크트리 — 다시 맡기면 거기서 이어 한다 */
const keptTree = async (
  db: DbOrTx,
  itemId: string,
  parentId: string,
): Promise<RunnerProjectRow | undefined> =>
  one(
    db
      .select()
      .from(runnerProjects)
      .where(and(ours, eq(runnerProjects.boardItemId, itemId), eq(runnerProjects.parentProjectId, parentId))),
  );

export type TreeOption =
  | { ok: true; project: RunnerProjectRow; kept: RunnerProjectRow | undefined }
  | { ok: false; why: BoardTreeUnavailable };
/** 이 항목을 이 프로젝트의 새 워크트리에서 할 수 있는가 */
export async function treeOption(deps: BoardDeps, item: BoardItem, projectId: string): Promise<TreeOption> {
  const { db, trees } = deps;
  const project = await one(db.select().from(runnerProjects).where(eq(runnerProjects.id, projectId)));
  if (!project) return { ok: false, why: "not_git" };
  if (project.parentProjectId !== null) return { ok: false, why: "is_worktree" };
  if (!project.isGit) return { ok: false, why: "not_git" };
  const token = project.runnerTokenId;
  if (!trees?.runnerInfo(token)) return { ok: false, why: "offline" };
  if (!trees.hasCapability(token, "boardTrees")) return { ok: false, why: "outdated" };
  const kept = await keptTree(db, item.id, project.id);
  if (kept) return { ok: true, project, kept };
  const { n } = await sole(
    db
      .select({ n: count() })
      .from(runnerProjects)
      .where(and(ours, eq(runnerProjects.parentProjectId, project.id))),
  );
  return n >= BOARD_TREES_MAX ? { ok: false, why: "full" } : { ok: true, project, kept: undefined };
}

export const UNAVAILABLE: Record<BoardTreeUnavailable, string> = {
  not_git: "프로젝트가 git 저장소가 아니라 새 워크트리에서 나란히 할 수 없습니다",
  is_worktree: "이 에이전트는 이미 워크트리에서 일해 새 워크트리를 만들 수 없습니다",
  offline: "러너가 연결되어 있지 않아 워크트리를 만들 수 없습니다",
  outdated: "새 워크트리에서 나란히 하려면 러너를 업데이트하세요",
  full: `프로젝트마다 워크트리는 ${BOARD_TREES_MAX}개까지입니다. 끝난 워크트리를 삭제하세요`,
};
const CREATE_FAILED: Record<string, string> = {
  missing: "프로젝트의 폴더를 찾을 수 없습니다",
  not_git: "프로젝트가 git 저장소의 맨 위 폴더가 아닙니다",
  target_exists: "워크트리를 만들 위치에 이미 다른 폴더가 있습니다",
  branch_in_use: "이 항목의 브랜치를 다른 워크트리에서 사용하고 있습니다",
  filters: "Git LFS처럼 필터를 쓰는 저장소라 새 워크트리에서 나란히 할 수 없습니다",
  submodules: "하위 모듈이 있는 저장소라 새 워크트리에서 나란히 할 수 없습니다",
  git_failed: "git이 실패했습니다. 러너 컴퓨터의 남은 용량을 확인하세요",
};

const refOf = (tree: RunnerProjectRow, parent: RunnerProjectRow): RunnerBoardTree => ({
  repo: { rootId: parent.rootId, relPath: parent.relPath },
  target: { rootId: tree.rootId, relPath: tree.relPath },
  branch: tree.branch!,
  mark: tree.id,
});

/**
 * 워크트리를 만들고 그 행을 준다. 러너를 기다리는 동안 구역을 비우므로, 돌아온 뒤 부르는 쪽이 항목을 다시 확인한다. 행을 먼저 적는다 — 만드는
 * 사이 서버가 꺼져도 남은 폴더를 알 수 있게(sweep 이 치운다)
 */
export async function makeTree(
  deps: BoardDeps,
  item: BoardItem,
  option: TreeOption & { ok: true },
  userId: string,
): Promise<RunnerProjectRow> {
  const { db, trees } = deps;
  const { project, kept } = option;
  if (kept) {
    await cancelRemoval(deps, item.id);
    return kept;
  }
  const relPath = `${project.relPath === "" ? "" : `${project.relPath}/`}.worktrees/${nameOf(item)}`;
  const tree = await sole(
    db
      .insert(runnerProjects)
      .values({
        id: uuidv7(),
        runnerTokenId: project.runnerTokenId,
        rootId: project.rootId,
        relPath,
        label: nameOf(item),
        parentProjectId: project.id,
        branch: branchOf(item),
        origin: "board",
        boardItemId: item.id,
        createdBy: userId,
        createdAt: nowOf(deps),
      })
      .returning(),
  );
  let result;
  try {
    result = await released(async () => trees!.boardTreeCreate(project.runnerTokenId, refOf(tree, project)));
  } catch {
    // 늦게라도 만들었을 수 있다 — 지워 달라고 남겨 둔다
    await requestRemoval(deps, tree.id, null);
    throw apiError(
      "ADAPTER_UNAVAILABLE",
      "러너가 응답하지 않아 워크트리를 만들지 못했습니다. 다시 시도하세요",
    );
  }
  if (!result.ok) {
    await requestRemoval(deps, tree.id, null);
    throw apiError("VALIDATION", `맡기지 못했습니다. ${CREATE_FAILED[result.reason]}`, {
      reason: result.reason,
      ...(result.message === undefined ? {} : { message: result.message }),
    });
  }
  return tree;
}

/** 지워 달라고 적는다 — 지금 지울 수 없으면 지울 수 있을 때까지 남는다. 아무도 쓰지 않은 것(맡기지 못함)도 이 길로 */
export async function requestRemoval(
  deps: BoardDeps,
  treeId: string,
  ignoredKey: string | null,
): Promise<void> {
  await deps.db
    .update(runnerProjects)
    .set({ removeRequestedAt: nowOf(deps), removeIgnoredKey: ignoredKey, worktreeCleanup: null })
    .where(and(ours, eq(runnerProjects.id, treeId)));
  deps.kickTrees?.();
}
/** 항목을 다시 열었거나 다시 맡겼다 — 아직 지우지 않았으면 그만둔다 */
export async function cancelRemoval(deps: BoardDeps, itemId: string): Promise<void> {
  await deps.db
    .update(runnerProjects)
    .set({ removeRequestedAt: null, removeIgnoredKey: null, worktreeCleanup: null })
    .where(and(ours, eq(runnerProjects.boardItemId, itemId)));
}
/** 닫힌 항목의 워크트리를 지워 달라고 — 다른 프로젝트로 다시 맡겨 여럿이면 모두 */
export async function closeTrees(deps: BoardDeps, itemId: string, ignoredKey: string | null): Promise<void> {
  for (const { id } of await deps.db
    .select({ id: runnerProjects.id })
    .from(runnerProjects)
    .where(and(ours, eq(runnerProjects.boardItemId, itemId))))
    await requestRemoval(deps, id, ignoredKey);
}

/** 이 서브세션의 워크트리 — 지웠으면 다시 열 수 없다. 그 폴더가 없고, 프로젝트 폴더에서 이어 하면 다른 일과 섞인다 */
export async function isTreeGone(db: DbOrTx, conversationId: string): Promise<boolean> {
  return (
    (await one(
      db
        .select({ id: runnerProjects.id })
        .from(conversations)
        .innerJoin(runnerProjects, eq(runnerProjects.id, conversations.worktreeProjectId))
        .where(and(eq(conversations.id, conversationId), isNotNull(runnerProjects.archivedAt))),
    )) !== undefined
  );
}

/** 이 워크트리에서 한 서브세션이 있는가 */
export const isUsed = async (db: DbOrTx, treeId: string): Promise<boolean> =>
  (await one(
    db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.worktreeProjectId, treeId))
      .limit(1),
  )) !== undefined;

/** 이 대화가 새 워크트리에서 하는 서브세션이면 그 브랜치 */
export async function treeBranchOf(db: DbOrTx, conversationId: string): Promise<string | undefined> {
  const row = await one(
    db
      .select({ branch: runnerProjects.branch })
      .from(conversations)
      .innerJoin(runnerProjects, eq(runnerProjects.id, conversations.worktreeProjectId))
      .where(eq(conversations.id, conversationId)),
  );
  return row?.branch ?? undefined;
}

const parents = alias(runnerProjects, "parent");
/** 항목의 마지막 워크트리 — 화면이 보는 모양 */
export async function treeOf(
  db: DbOrTx,
  item: BoardItem,
  userId: string | null,
): Promise<BoardTree | undefined> {
  const row = await one(
    db
      .select({ tree: runnerProjects, runner: runnerTokens.label, owner: runnerTokens.ownerUserId })
      .from(runnerProjects)
      .innerJoin(runnerTokens, eq(runnerTokens.id, runnerProjects.runnerTokenId))
      .where(
        and(
          eq(runnerProjects.boardItemId, item.id),
          // 만들다 만 것은 이 항목의 일을 한 적이 없다
          inArray(
            runnerProjects.id,
            db
              .select({ id: conversations.worktreeProjectId })
              .from(conversations)
              .where(isNotNull(conversations.worktreeProjectId)),
          ),
        ),
      )
      .orderBy(desc(runnerProjects.id))
      .limit(1),
  );
  if (!row) return undefined;
  const { tree } = row;
  const reason = tree.worktreeCleanup as BoardTreeKept | null;
  const state =
    tree.archivedAt !== null
      ? "removed"
      : tree.removeRequestedAt !== null
        ? "removing"
        : reason !== null
          ? "kept"
          : "active";
  return {
    branch: tree.branch!,
    state,
    ...(state === "kept" ? { reason: reason! } : {}),
    ...(tree.treeStatus === null ? {} : { status: tree.treeStatus }),
    ...(tree.treeStatusAt === null ? {} : { checkedAt: tree.treeStatusAt.toISOString() }),
    runner: row.runner,
    branchDeleted: tree.branchDeleted,
    mayRemove: userId !== null && (await mayRemove(db, item, row.owner, userId)),
  };
}
async function mayRemove(
  db: DbOrTx,
  item: BoardItem,
  owner: string | null,
  userId: string,
): Promise<boolean> {
  const role = await roleOf(db, item.workspaceId, userId);
  return role !== undefined && (role !== "member" || owner === userId || item.sponsorUserId === userId);
}

/** 새 워크트리가 시작하는 곳 — 프로젝트를 읽은 적이 있으면 */
export async function startsFrom(db: DbOrTx, projectId: string) {
  const row = await one(
    db
      .select({ status: projectSnapshots.status })
      .from(projectSnapshots)
      .where(eq(projectSnapshots.projectId, projectId)),
  );
  return {
    ...(row?.status?.branch ? { from: row.status.branch } : {}),
    ...(row?.status?.changed ? { changed: row.status.changed } : {}),
  };
}

/** 프로젝트마다 살아 있는 워크트리 — 다른 현황판의 항목은 수만. 번호와 상태가 그 채널의 것이다 */
export async function treesByProject(
  db: DbOrTx,
  boardId: string,
  projectIds: string[],
): Promise<Map<string, { trees: BoardProjectTree[]; otherTrees: number }>> {
  const out = new Map<string, { trees: BoardProjectTree[]; otherTrees: number }>();
  if (projectIds.length === 0) return out;
  const rows = await db
    .select({ tree: runnerProjects, item: boardItems })
    .from(runnerProjects)
    .innerJoin(boardItems, eq(boardItems.id, runnerProjects.boardItemId))
    .where(and(ours, inArray(runnerProjects.parentProjectId, projectIds)))
    .orderBy(runnerProjects.id);
  for (const { tree, item } of rows) {
    const at = out.get(tree.parentProjectId!) ?? { trees: [], otherTrees: 0 };
    out.set(tree.parentProjectId!, at);
    if (item.boardId !== boardId) {
      at.otherTrees += 1;
      continue;
    }
    at.trees.push({
      branch: tree.branch!,
      itemId: item.id,
      number: item.number,
      ...(item.assigneeType === null || item.assigneeId === null
        ? {}
        : { assignee: { type: item.assigneeType, id: item.assigneeId } }),
      status: item.status,
      ...(item.attentionReason === null ? {} : { attentionReason: item.attentionReason }),
      state: tree.removeRequestedAt !== null ? "removing" : tree.worktreeCleanup !== null ? "kept" : "active",
      ...(tree.worktreeCleanup === null ? {} : { reason: tree.worktreeCleanup as BoardTreeKept }),
      ...(tree.treeStatus === null ? {} : { changed: tree.treeStatus.changed }),
    });
  }
  return out;
}

export type BoardTreeKeeper = {
  /** 지워 달라고 한 것을 지울 수 있으면 지운다. 던지지 않는다 */
  sweep(): Promise<void>;
  /** 지금 상태를 읽어 저장한다. 읽을 수 없으면 앞의 것을 둔다 */
  refresh(itemId: string): Promise<void>;
  /** 사람이 직접 — 결과가 나올 때까지 기다린다 */
  removeByPerson(itemId: string, userId: string, ignoredKey: string | null): Promise<void>;
  close(): void;
};
type Target = { tree: RunnerProjectRow; parent: RunnerProjectRow };
/** 만드는 데 걸리는 시간보다 넉넉하게 — 이보다 오래 아무 서브세션도 쓰지 않으면 만들다 만 것이다 */
const ABANDONED_MS = 5 * 60_000;

export function createTreeKeeper(
  deps: BoardDeps & { logger: Pick<Logger, "error" | "info"> },
): BoardTreeKeeper {
  const { db, trees, logger } = deps;
  const busy = new Map<string, Promise<void>>();
  let closed = false;

  const reachable = (tokenId: string): boolean =>
    trees?.runnerInfo(tokenId) != null && trees.hasCapability(tokenId, "boardTrees");

  /** 지금 지워도 되는가. wait 는 다음에 다시, stop 은 지워 달라던 것을 거둔다 */
  async function judge(treeId: string): Promise<(Target & { used: boolean }) | "wait" | "stop"> {
    const row = await one(
      db
        .select({ tree: runnerProjects, parent: parents, revokedAt: runnerTokens.revokedAt })
        .from(runnerProjects)
        .innerJoin(parents, eq(parents.id, runnerProjects.parentProjectId))
        .innerJoin(runnerTokens, eq(runnerTokens.id, runnerProjects.runnerTokenId))
        .where(and(ours, eq(runnerProjects.id, treeId), isNotNull(runnerProjects.removeRequestedAt))),
    );
    if (!row) return "stop";
    const { tree, parent } = row;
    const users = await db
      .select({ id: conversations.id, closedAt: conversations.closedAt })
      .from(conversations)
      .where(eq(conversations.worktreeProjectId, tree.id));
    const item = await getItem(db, tree.boardItemId);
    // 쓴 적이 없으면(맡기지 못함) 항목이 열려 있어도 치운다
    if (users.length > 0 && item && !isClosed(item.status)) return "stop";
    if (users.some((c) => c.closedAt === null || hasBackgroundWork(db, c.id))) return "wait";
    const ids = users.map((c) => c.id);
    if (
      ids.length > 0 &&
      (await one(
        db
          .select({ id: runs.id })
          .from(runs)
          .where(and(inArray(runs.conversationId, ids), notInArray(runs.status, [...TERMINAL_STATUSES])))
          .limit(1),
      ))
    )
      return "wait";
    // 이 폴더나 그 안을 쓰는 다른 프로젝트와 에이전트
    const inside = tree.relPath.replace(/[\\%_]/g, "\\$&");
    const other = await one(
      db
        .select({ id: runnerProjects.id })
        .from(runnerProjects)
        .where(
          and(
            eq(runnerProjects.runnerTokenId, tree.runnerTokenId),
            eq(runnerProjects.rootId, tree.rootId),
            isNull(runnerProjects.archivedAt),
            ne(runnerProjects.id, tree.id),
            or(eq(runnerProjects.relPath, tree.relPath), like(runnerProjects.relPath, `${inside}/%`)),
          ),
        )
        .limit(1),
    );
    const agent = await one(
      db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.runnerProjectId, tree.id), isNull(agents.archivedAt)))
        .limit(1),
    );
    if (other || agent) {
      await keep(tree, { ok: false, reason: "nested" });
      return "stop";
    }
    if (row.revokedAt !== null || !reachable(tree.runnerTokenId)) return "wait";
    return { tree, parent, used: users.length > 0 };
  }

  async function keep(
    tree: RunnerProjectRow,
    { reason, status }: Extract<RunnerBoardTreeRemoveResult, { ok: false }>,
  ): Promise<void> {
    // 쓰는 중이면 끝난 뒤에 다시
    if (reason === "in_use") return;
    const now = nowOf(deps);
    await db
      .update(runnerProjects)
      .set({
        removeRequestedAt: null,
        removeIgnoredKey: null,
        worktreeCleanup: reason,
        ...(status ? { treeStatus: status, treeStatusAt: now } : {}),
      })
      .where(eq(runnerProjects.id, tree.id));
    await tell(tree, { kind: "tree_kept", text: keptText(reason, status) });
  }
  async function tell(
    tree: RunnerProjectRow,
    activity: { kind: "tree_kept" | "tree_removed"; text: string } | undefined,
  ) {
    const item = await getItem(db, tree.boardItemId);
    if (!item) return;
    if (activity) await insertActivity(db, item.id, activity, nowOf(deps));
    await boardChanged(deps, item);
  }

  async function removeOne(treeId: string): Promise<void> {
    try {
      const target = await db.section(async () => {
        const at = await judge(treeId);
        if (at === "stop")
          await db
            .update(runnerProjects)
            .set({ removeRequestedAt: null })
            .where(and(eq(runnerProjects.id, treeId), isNull(runnerProjects.archivedAt)));
        return at;
      });
      if (typeof target === "string") return;
      const { tree, parent, used } = target;
      const result = await trees!.boardTreeRemove(tree.runnerTokenId, {
        ...refOf(tree, parent),
        ignoredKey: tree.removeIgnoredKey,
      });
      if (closed) return;
      logger.info({ treeId, result: result.ok ? "removed" : result.reason }, "board worktree removal");
      await db.section(async () => {
        // 만들지 못한 것 — 우리 것이 거기 없으니 적어 둔 것만 거둔다
        if (!result.ok && !(result.reason === "not_ours" && !used)) return keep(tree, result);
        await db
          .update(runnerProjects)
          .set({
            archivedAt: nowOf(deps),
            removeRequestedAt: null,
            worktreeCleanup: null,
            branchDeleted: result.ok && result.branchDeleted,
          })
          .where(eq(runnerProjects.id, tree.id));
        await tell(
          tree,
          used
            ? {
                kind: "tree_removed",
                text: removedText(tree.branch!, result),
              }
            : undefined,
        );
      });
    } catch (err) {
      // 끊겼거나 늦었다 — 지워졌는지 모른다. 다음에 다시 물으면 러너가 없어진 것을 안다
      if (!closed) logger.error({ err, treeId }, "board worktree removal failed");
    }
  }
  function run(treeId: string): Promise<void> {
    const going = busy.get(treeId);
    if (going) return going;
    const work = removeOne(treeId).finally(() => busy.delete(treeId));
    busy.set(treeId, work);
    return work;
  }

  /** 항목의 살아 있는 워크트리들 */
  const activeOf = async (itemId: string): Promise<Target[]> =>
    (
      await db
        .select({ tree: runnerProjects, parent: parents })
        .from(runnerProjects)
        .innerJoin(parents, eq(parents.id, runnerProjects.parentProjectId))
        .where(and(ours, eq(runnerProjects.boardItemId, itemId)))
    ).map(({ tree, parent }) => ({ tree, parent }));

  return {
    close() {
      closed = true;
    },
    async sweep() {
      if (closed) return;
      try {
        const due = await db.section(async () => {
          const now = nowOf(deps);
          await db
            .update(runnerProjects)
            .set({ removeRequestedAt: now })
            .where(
              and(
                ours,
                isNull(runnerProjects.removeRequestedAt),
                isNull(runnerProjects.worktreeCleanup),
                lt(runnerProjects.createdAt, new Date(now.getTime() - ABANDONED_MS)),
                notExists(
                  db
                    .select({ id: conversations.id })
                    .from(conversations)
                    .where(eq(conversations.worktreeProjectId, runnerProjects.id)),
                ),
              ),
            );
          return db
            .select({ id: runnerProjects.id })
            .from(runnerProjects)
            .where(and(ours, isNotNull(runnerProjects.removeRequestedAt)));
        });
        await Promise.all(due.map(async ({ id }) => run(id)));
      } catch (err) {
        logger.error({ err }, "board worktree sweep failed");
      }
    },
    async refresh(itemId) {
      const due = await db.section(async () => {
        const before = nowOf(deps).getTime() - AGAIN_MS;
        return (await activeOf(itemId)).filter(
          ({ tree }) =>
            (tree.treeStatusAt === null || tree.treeStatusAt.getTime() <= before) &&
            reachable(tree.runnerTokenId),
        );
      });
      await Promise.all(
        due.map(async ({ tree, parent }) => {
          const read = await trees!
            .boardTreeStatus(tree.runnerTokenId, refOf(tree, parent))
            .catch((err: unknown) => {
              logger.error({ err, treeId: tree.id }, "board worktree status failed");
              return undefined;
            });
          if (!read?.ok || closed) return;
          await db.section(async () => {
            await db
              .update(runnerProjects)
              .set({ treeStatus: read.status, treeStatusAt: nowOf(deps) })
              .where(eq(runnerProjects.id, tree.id));
            await tell(tree, undefined);
          });
        }),
      );
    },
    async removeByPerson(itemId, userId, ignoredKey) {
      const ids = await db.section(async () => {
        const item = (await getItem(db, itemId))!;
        if (!isClosed(item.status)) throw apiError("CONFLICT", "항목을 닫으면 워크트리를 삭제합니다");
        const found = await activeOf(itemId);
        if (found.length === 0) throw apiError("CONFLICT", "이미 삭제한 워크트리입니다");
        for (const { tree } of found) {
          const token = await one(
            db
              .select({ owner: runnerTokens.ownerUserId })
              .from(runnerTokens)
              .where(eq(runnerTokens.id, tree.runnerTokenId)),
          );
          if (!(await mayRemove(db, item, token?.owner ?? null, userId)))
            throw apiError("FORBIDDEN", "맡긴 사람, 러너의 소유자, 관리자만 삭제할 수 있습니다");
          await db
            .update(runnerProjects)
            .set({ removeRequestedAt: nowOf(deps), removeIgnoredKey: ignoredKey, worktreeCleanup: null })
            .where(eq(runnerProjects.id, tree.id));
        }
        return found.map(({ tree }) => tree.id);
      });
      await Promise.all(ids.map(run));
    },
  };
}

const listed = ({ names, count: n }: { names: string[]; count: number }): string =>
  names.join(", ") + (n > names.length ? ` 외 ${n - names.length}개` : "");
function removedText(branch: string, result: RunnerBoardTreeRemoveResult): string {
  const built = result.ok ? result.status?.built : undefined;
  return [
    ...(result.ok && result.branchDeleted ? [] : [`커밋은 브랜치 ${branch}에 남아 있습니다`]),
    ...(built !== undefined && built.count > 0 ? [`빌드 결과도 삭제했습니다: ${listed(built)}`] : []),
  ].join(". ");
}

/** 남긴 까닭 — 기록에 남는다. 무시하는 파일은 이름까지: 에이전트가 닫으면 창이 없어 여기서만 드러난다 */
function keptText(reason: BoardTreeKept, status?: RunnerBoardTreeRemoveStatus): string {
  switch (reason) {
    case "dirty":
      return "커밋하지 않은 파일이 있습니다";
    case "lost":
      return "어느 브랜치에도 없는 커밋이 있습니다";
    case "ignored": {
      const files = status?.ignored;
      return `git이 무시하는 파일이 있습니다${files ? `: ${listed(files)}` : ""}`;
    }
    case "nested":
      return "이 폴더를 쓰는 다른 워크트리나 프로젝트가 있습니다";
    case "branch_changed":
      return "다른 브랜치로 바뀌어 있습니다";
    case "not_ours":
      return "현황판이 만든 워크트리인지 확인하지 못했습니다";
    case "in_use":
    case "git_failed":
      return "지워도 되는지 확인하지 못했습니다";
  }
}
type RunnerBoardTreeRemoveStatus = Extract<RunnerBoardTreeRemoveResult, { ok: false }>["status"];
