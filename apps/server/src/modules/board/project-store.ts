import { BOARD_PROJECT_COMMITS_SHOWN, BOARD_PROJECT_PRS_SHOWN, type BoardProject } from "@dodok/shared";
import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { type DbOrTx, one } from "../../db/client";
import {
  agents,
  boardProjects,
  channelMembers,
  projectSnapshots,
  runnerProjects,
  runnerTokens,
} from "../../db/schema";
import { active } from "./project-active";
import { treesByProject } from "./trees";

// 연결한 프로젝트를 읽는 질의

type Snapshot = typeof projectSnapshots.$inferSelect;

type Trees = Pick<BoardProject, "trees" | "otherTrees">;
function toProject(row: {
  link: typeof boardProjects.$inferSelect;
  name: string;
  runner: string;
  owner: string | null;
  snapshot: Snapshot | null;
  trees: Trees;
}): BoardProject {
  const { link, name, runner, trees } = row;
  // 러너의 소유자가 바뀌었으면 연결은 앞 사람의 뜻이다 — 새 소유자가 다시 연결하기 전에는 그 사람의 것을 보이지 않는다
  const s = link.addedBy === row.owner ? row.snapshot : null;
  if (link.addedBy !== row.owner)
    return {
      id: link.id,
      projectId: link.projectId,
      name,
      runner,
      includePrs: link.includePrs,
      triedAt: link.createdAt.toISOString(),
      error: "offline",
      ...trees,
    };
  const open = (s?.prs ?? []).filter((p) => p.state === "open");
  return {
    id: link.id,
    projectId: link.projectId,
    name,
    runner,
    includePrs: link.includePrs,
    ...(s?.status
      ? {
          status: {
            ...s.status,
            unpushed: s.status.unpushed && {
              ...s.status.unpushed,
              commits: s.status.unpushed.commits.slice(0, BOARD_PROJECT_COMMITS_SHOWN),
            },
          },
        }
      : {}),
    // 켜지 않은 현황판에는 다른 채널이 켜서 읽은 것도 보이지 않는다
    ...(link.includePrs && s?.prs && s.prError === null
      ? { prs: { total: open.length, items: open.slice(0, BOARD_PROJECT_PRS_SHOWN) } }
      : {}),
    ...(s?.fetchedAt ? { fetchedAt: s.fetchedAt.toISOString() } : {}),
    ...(s ? { triedAt: s.triedAt.toISOString() } : {}),
    ...(s?.error ? { error: s.error } : {}),
    ...(link.includePrs && s?.prError ? { prError: s.prError } : {}),
    ...trees,
  };
}

export async function projectsOf(db: DbOrTx, boardId: string): Promise<BoardProject[]> {
  const rows = await db
    .select({
      link: boardProjects,
      name: runnerProjects.label,
      runner: runnerTokens.label,
      owner: runnerTokens.ownerUserId,
      snapshot: projectSnapshots,
    })
    .from(boardProjects)
    .innerJoin(runnerProjects, eq(runnerProjects.id, boardProjects.projectId))
    .innerJoin(runnerTokens, eq(runnerTokens.id, runnerProjects.runnerTokenId))
    .leftJoin(projectSnapshots, eq(projectSnapshots.projectId, boardProjects.projectId))
    .where(eq(boardProjects.boardId, boardId))
    .orderBy(asc(boardProjects.createdAt), asc(boardProjects.id));
  const trees = await treesByProject(
    db,
    boardId,
    rows.map((r) => r.link.projectId),
  );
  return rows.map((r) =>
    toProject({ ...r, trees: trees.get(r.link.projectId) ?? { trees: [], otherTrees: 0 } }),
  );
}

/** 이 사람의 러너에 있는 프로젝트. 워크트리는 부모로 충분하다 — 이 채널의 에이전트가 쓰는 것만 보인다 */
export async function connectableProjects(db: DbOrTx, userId: string, channelId: string) {
  const used = db
    .select({ id: agents.runnerProjectId })
    .from(agents)
    .innerJoin(
      channelMembers,
      and(
        eq(channelMembers.memberId, agents.id),
        eq(channelMembers.memberType, "agent"),
        eq(channelMembers.channelId, channelId),
      ),
    )
    .where(isNotNull(agents.runnerProjectId));
  const here = sql<boolean>`${runnerProjects.id} IN (${used})`;
  return (
    await db
      .select({
        projectId: runnerProjects.id,
        name: runnerProjects.label,
        runner: runnerTokens.label,
        parent: runnerProjects.parentProjectId,
        here,
      })
      .from(runnerProjects)
      .innerJoin(runnerTokens, eq(runnerTokens.id, runnerProjects.runnerTokenId))
      .where(and(eq(runnerTokens.ownerUserId, userId), active, isNull(runnerProjects.hiddenAt)))
      .orderBy(sql`${here} DESC`, asc(runnerTokens.label), asc(runnerProjects.label), asc(runnerProjects.id))
  ).flatMap(({ parent, here: isHere, ...p }) => (parent === null || isHere ? [p] : []));
}
export async function ownsProjects(db: DbOrTx, userId: string): Promise<boolean> {
  const row = await one(
    db
      .select({ id: runnerProjects.id })
      .from(runnerProjects)
      .innerJoin(runnerTokens, eq(runnerTokens.id, runnerProjects.runnerTokenId))
      .where(and(eq(runnerTokens.ownerUserId, userId), active))
      .limit(1),
  );
  return row !== undefined;
}
