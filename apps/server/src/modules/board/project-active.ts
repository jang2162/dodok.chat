import { and, isNull } from "drizzle-orm";
import { runnerProjects, runnerTokens } from "../../db/schema";

/** 보관하지 않은 프로젝트와 폐기하지 않은 러너 */
export const active = and(isNull(runnerProjects.archivedAt), isNull(runnerTokens.revokedAt));
