import { type ProjectPr, prOfUrl, PROJECT_PRS_WATCHED } from "@dodok/shared";
import { and, asc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import {
  boardItemLinks,
  boardItems,
  boardProjects,
  boardWakes,
  projectSnapshots,
  runnerProjects,
  runnerTokens,
} from "../../db/schema";
import { active } from "./project-active";

// 항목에 연결한 PR. 상태는 연결한 프로젝트를 읽을 때 함께 온다

type KnownPr = Pick<ProjectPr, "state" | "endedAt">;

/** 이 현황판이 지금 읽을 수 있는 PR — 주소로 찾는다. 읽지 못하게 된 프로젝트의 옛 값은 넣지 않는다 */
async function prsOfBoard(db: DbOrTx, boardId: string): Promise<Map<string, KnownPr>> {
  const rows = await db
    .select({ prs: projectSnapshots.prs })
    .from(boardProjects)
    .innerJoin(projectSnapshots, eq(projectSnapshots.projectId, boardProjects.projectId))
    .innerJoin(runnerProjects, eq(runnerProjects.id, boardProjects.projectId))
    .innerJoin(runnerTokens, eq(runnerTokens.id, runnerProjects.runnerTokenId))
    .where(
      and(
        eq(boardProjects.boardId, boardId),
        eq(boardProjects.includePrs, true),
        eq(boardProjects.addedBy, runnerTokens.ownerUserId),
        isNull(projectSnapshots.error),
        isNull(projectSnapshots.prError),
        active,
      ),
    );
  return new Map(
    rows.flatMap((r) =>
      (r.prs ?? []).flatMap((p): [string, KnownPr][] => {
        const pr = prOfUrl(p.url);
        return pr ? [[pr.key, p]] : [];
      }),
    ),
  );
}

type PrLink = Pick<typeof boardItemLinks.$inferSelect, "url" | "prState">;
/**
 * 화면과 닫기 판정이 믿을 수 있는 상태만. 「열림」 은 지금도 읽을 수 있을 때만이다 — 러너를 폐기하거나 끊긴 뒤의 옛 「열림」 이 항목을 닫지
 * 못하게 막지 않는다
 */
export async function trustedPrs(
  db: DbOrTx,
  boardId: string,
  links: readonly PrLink[],
): Promise<Map<PrLink, { number: number; state: ProjectPr["state"] }>> {
  const known = links.some((l) => l.prState === "open") ? await prsOfBoard(db, boardId) : undefined;
  return new Map(
    links.flatMap((l) => {
      const pr = l.prState === null ? undefined : prOfUrl(l.url ?? "");
      if (!pr || l.prState === null || (l.prState === "open" && !known?.has(pr.key))) return [];
      return [[l, { number: pr.number, state: l.prState }] as const];
    }),
  );
}

/** 이 프로젝트를 읽을 때 번호로 함께 물을 PR — 닫히지 않은 항목에 연결했고 아직 끝난 것을 모르는 것. 오래 묻지 않은 것부터 */
export async function watchedPrs(db: DbOrTx, boardIds: readonly string[]) {
  if (boardIds.length === 0) return { watch: [], linkIds: [] };
  const rows = await db
    .select({ id: boardItemLinks.id, url: boardItemLinks.url })
    .from(boardItemLinks)
    .innerJoin(boardItems, eq(boardItems.id, boardItemLinks.itemId))
    .where(
      and(
        inArray(boardItems.boardId, [...boardIds]),
        notInArray(boardItems.status, ["done", "canceled"]),
        eq(boardItemLinks.kind, "url"),
        or(isNull(boardItemLinks.prState), eq(boardItemLinks.prState, "open")),
      ),
    )
    .orderBy(sql`${boardItemLinks.checkedAt} ASC NULLS FIRST`, asc(boardItemLinks.id));
  const watch = new Map<string, { repo: string; number: number }>();
  const linkIds: string[] = [];
  for (const { id, url } of rows) {
    const pr = prOfUrl(url ?? "");
    if (!pr || (!watch.has(pr.key) && watch.size >= PROJECT_PRS_WATCHED)) continue;
    watch.set(pr.key, { repo: pr.repo, number: pr.number });
    linkIds.push(id);
  }
  return { watch: [...watch.values()], linkIds };
}

/**
 * 항목에 연결한 PR 의 상태를 맞춘다. 병합되거나 닫힌 것을 처음 봤고 그 항목이 대기 중이면 기다리던 때가 된 것으로 본다. 기다리기 전에 이미 끝나
 * 있던 PR 로는 깨우지 않는다 — PR 읽기를 껐다 켜거나 프로젝트를 나중에 연결하면 옛 병합을 처음 보게 된다
 */
export async function matchPrs(
  db: DbOrTx,
  boardId: string,
  { wake, now }: { wake: boolean; now: Date },
): Promise<boolean> {
  const known = await prsOfBoard(db, boardId);
  if (known.size === 0) return false;
  const links = await db
    .select({
      id: boardItemLinks.id,
      url: boardItemLinks.url,
      state: boardItemLinks.prState,
      itemId: boardItems.id,
      status: boardItems.status,
    })
    .from(boardItemLinks)
    .innerJoin(boardItems, eq(boardItems.id, boardItemLinks.itemId))
    .where(and(eq(boardItems.boardId, boardId), eq(boardItemLinks.kind, "url")));
  let woke = false;
  for (const link of links) {
    const pr = known.get(prOfUrl(link.url ?? "")?.key ?? "");
    if (pr === undefined) continue;
    await db
      .update(boardItemLinks)
      .set({ prState: pr.state, checkedAt: now })
      .where(eq(boardItemLinks.id, link.id));
    if (!wake || pr.state === "open" || pr.state === link.state || link.status !== "waiting") continue;
    const waits = and(
      eq(boardWakes.itemId, link.itemId),
      eq(boardWakes.kind, "due"),
      eq(boardWakes.status, "scheduled"),
    );
    const [wait] = await db.select({ since: boardWakes.createdAt }).from(boardWakes).where(waits);
    if (!wait) continue;
    const ended = pr.endedAt === undefined ? undefined : Date.parse(pr.endedAt);
    if (link.state !== "open" && (ended === undefined || ended <= wait.since.getTime())) continue;
    await db.update(boardWakes).set({ dueAt: now }).where(waits);
    woke = true;
  }
  return woke;
}
