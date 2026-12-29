import { type ProjectPr, prOfUrl } from "@dodok/shared";
import { and, eq } from "drizzle-orm";
import type { DbOrTx } from "../../db/client";
import { boardItemLinks, boardItems, boardProjects, boardWakes, projectSnapshots } from "../../db/schema";

/** 이 현황판이 읽는 PR — 주소로 찾는다 */
async function prsOfBoard(db: DbOrTx, boardId: string): Promise<Map<string, ProjectPr["state"]>> {
  const rows = await db
    .select({ prs: projectSnapshots.prs })
    .from(boardProjects)
    .innerJoin(projectSnapshots, eq(projectSnapshots.projectId, boardProjects.projectId))
    .where(and(eq(boardProjects.boardId, boardId), eq(boardProjects.includePrs, true)));
  return new Map(
    rows.flatMap((r) =>
      (r.prs ?? []).flatMap((p): [string, ProjectPr["state"]][] => {
        const pr = prOfUrl(p.url);
        return pr ? [[pr.key, p.state]] : [];
      }),
    ),
  );
}

/**
 * 항목에 연결한 PR 의 상태를 맞춘다. 병합되거나 닫힌 것을 처음 봤고 그 항목이 대기 중이면 기다리던 때가 된 것으로 본다 — 바뀐 때 한 번만이라, 이미
 * 병합된 뒤에 기다리기로 한 항목은 깨우지 않는다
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
    const state = known.get(prOfUrl(link.url ?? "")?.key ?? "");
    if (state === undefined) continue;
    await db
      .update(boardItemLinks)
      .set({ prState: state, checkedAt: now })
      .where(eq(boardItemLinks.id, link.id));
    if (!wake || state === "open" || state === link.state || link.status !== "waiting") continue;
    await db
      .update(boardWakes)
      .set({ dueAt: now })
      .where(
        and(
          eq(boardWakes.itemId, link.itemId),
          eq(boardWakes.kind, "due"),
          eq(boardWakes.status, "scheduled"),
        ),
      );
    woke = true;
  }
  return woke;
}
