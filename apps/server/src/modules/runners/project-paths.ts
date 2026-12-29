import type { ProjectPathIssue, RunnerProjectCheckResult } from "@dodok/shared";
import { and, eq, inArray, isNotNull, isNull, lte, ne, or } from "drizzle-orm";
import { type Db, type DbOrTx, one } from "../../db/client";
import { agents, runnerProjects } from "../../db/schema";
import type { Logger } from "../../logger";
import type { RunnerLiveApi } from "./live";

// 프로젝트의 폴더가 러너에 있는가(현황판 스펙 15절) — 실행이 실패하기 전에 알린다. 러너가 붙을 때와 화면을 열 때 물어 저장한다

const FRESH_MS = 60_000;

export type ProjectPaths = {
  /** 이 러너의 프로젝트를 확인한다. 조금 전에 확인한 것은 건너뛴다. 던지지 않는다 */
  check(tokenId: string): Promise<void>;
  close(): void;
};

/** 루트가 없는 것은 화면이 따로 말한다(「루트 없음」) */
const issueOf = (r: RunnerProjectCheckResult): ProjectPathIssue | null =>
  r.ok || r.reason === "root_missing" ? null : r.reason;

export function createProjectPaths(deps: {
  db: Db;
  runners: Pick<RunnerLiveApi, "runnerInfo" | "projectCheck"> | null;
  logger: Pick<Logger, "error">;
  /** 달라진 것이 있으면 한 번 */
  onChanged: () => Promise<unknown>;
  now?: () => Date;
}): ProjectPaths {
  const { db, runners, logger, onChanged } = deps;
  const now = deps.now ?? (() => new Date());
  const running = new Map<string, Promise<void>>();
  let closed = false;

  async function run(tokenId: string): Promise<void> {
    const due = await db.section(async () =>
      db
        .select({ id: runnerProjects.id, rootId: runnerProjects.rootId, relPath: runnerProjects.relPath })
        .from(runnerProjects)
        .where(
          and(
            eq(runnerProjects.runnerTokenId, tokenId),
            isNull(runnerProjects.archivedAt),
            // 현황판의 워크트리는 저절로 지운다 — 없어진 것이 문제가 아니다
            or(isNull(runnerProjects.origin), ne(runnerProjects.origin, "board")),
            or(
              isNull(runnerProjects.pathCheckedAt),
              // 되돌아왔는지는 늘 다시 본다 — 맡기기를 막는 표시라 낡으면 안 된다
              isNotNull(runnerProjects.pathIssue),
              lte(runnerProjects.pathCheckedAt, new Date(now().getTime() - FRESH_MS)),
            ),
          ),
        ),
    );
    let changed = false;
    for (const p of due) {
      if (closed || !runners?.runnerInfo(tokenId)) break;
      const result = await runners.projectCheck(tokenId, { rootId: p.rootId, relPath: p.relPath });
      if (closed) return;
      changed = (await db.section(async () => savePathIssue(db, p, issueOf(result), now()))) || changed;
    }
    if (changed) await db.section(async () => onChanged());
  }

  return {
    check(tokenId) {
      const going = running.get(tokenId);
      if (going) return going;
      const work = run(tokenId)
        .catch((err: unknown) => {
          // 끊겼거나 늦었다 — 앞에 안 것을 둔다
          if (!closed) logger.error({ err, tokenId }, "project path check failed");
        })
        .finally(() => running.delete(tokenId));
      running.set(tokenId, work);
      return work;
    },
    close() {
      closed = true;
    },
  };
}

/** 묻는 사이 위치가 바뀌었으면 앞 위치의 답이라 버린다. 달라졌으면 true */
export async function savePathIssue(
  db: DbOrTx,
  at: { id: string; rootId: string; relPath: string },
  issue: ProjectPathIssue | null,
  now: Date,
): Promise<boolean> {
  const here = and(
    eq(runnerProjects.id, at.id),
    eq(runnerProjects.rootId, at.rootId),
    eq(runnerProjects.relPath, at.relPath),
  );
  const row = await one(db.select({ issue: runnerProjects.pathIssue }).from(runnerProjects).where(here));
  if (!row) return false;
  await db.update(runnerProjects).set({ pathIssue: issue, pathCheckedAt: now }).where(here);
  return row.issue !== issue;
}

/** 실행이 폴더 때문에 실패했다 — 다음 확인을 기다리지 않고 적는다 */
export async function notePathIssue(db: DbOrTx, agentId: string, issue: ProjectPathIssue): Promise<void> {
  await db
    .update(runnerProjects)
    .set({ pathIssue: issue })
    .where(
      inArray(
        runnerProjects.id,
        db.select({ id: agents.runnerProjectId }).from(agents).where(eq(agents.id, agentId)),
      ),
    );
}
