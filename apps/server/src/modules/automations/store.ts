/**
 * 자동화 저장소(자동화 스펙 「데이터 모델」 절). 워크스페이스를 받는 함수는 다른 워크스페이스의 행을 보지도 바꾸지도 않는다.
 * 스케줄러 쪽(dueSchedules·claimRun)은 워크스페이스를 가리지 않는다 — 틱 하나가 서버의 모든 예약을 돈다.
 */
import { and, asc, eq, exists, lte, ne, or, type SQL } from "drizzle-orm";
import { roleAtLeast, type TeamRole } from "@dodok/shared";
import { plainChannelSql, readableChannelSql } from "../../auth/channel-access";
import { channelAdminSql } from "../channels/seats";
import { type DbOrTx, one, sole, changed } from "../../db/client";
import { automations, channels } from "../../db/schema";
import { apiError } from "../../http/errors";

export type AutomationRow = typeof automations.$inferSelect;
export type NewAutomationRow = typeof automations.$inferInsert & { workspaceId: string };
/** 바꿀 수 있는 칸 — id·워크스페이스는 옮기지 않는다 */
export type AutomationPatch = Partial<Omit<NewAutomationRow, "id" | "workspaceId">>;

/** 이름은 워크스페이스 안에서 유일 — 유일 인덱스가 막기 전에 칸 오류로 돌려준다(웹 대화상자가 이름 칸에 띄운다) */
async function assertNameFree(
  db: DbOrTx,
  workspaceId: string,
  name: string,
  exceptId?: string,
): Promise<void> {
  const taken = await one(
    db
      .select({ id: automations.id })
      .from(automations)
      .where(
        and(
          eq(automations.workspaceId, workspaceId),
          eq(automations.name, name),
          exceptId === undefined ? undefined : ne(automations.id, exceptId),
        ),
      ),
  );
  if (taken) throw apiError("CONFLICT", "automation name is already used", { field: "name" });
}

const inWorkspace = (workspaceId: string, id: string) =>
  and(eq(automations.id, id), eq(automations.workspaceId, workspaceId));

type Manager = { id: string; role: TeamRole };

/**
 * 그 사람이 다룰 수 있는 것 — 참여하지 않은 비공개 채널의 것은 없는 것과 같다. 지운 채널의 것은 남아 있어야 지울 수 있다. 관리자가 아니면
 * 자기가 채널 관리자인 비공개 채널의 것만
 */
const manageable = (db: DbOrTx, user: Manager): SQL =>
  exists(
    db
      .select({ id: channels.id })
      .from(channels)
      .where(
        and(
          eq(channels.id, automations.channelId),
          roleAtLeast(user.role, "admin")
            ? or(plainChannelSql(), readableChannelSql(user.id))
            : channelAdminSql(db, user.id),
        ),
      ),
  );

/** 만든 차례(같은 시각이면 id — uuid v7 이라 만든 차례) */
export async function listAutomations(
  db: DbOrTx,
  workspaceId: string,
  /** 이 사람이 다룰 수 있는 것만 — 사람에게 보일 때는 꼭 준다. 서버가 예약을 다시 셀 때만 비운다 */
  user?: Manager,
): Promise<AutomationRow[]> {
  return db
    .select()
    .from(automations)
    .where(
      and(eq(automations.workspaceId, workspaceId), user === undefined ? undefined : manageable(db, user)),
    )
    .orderBy(asc(automations.createdAt), asc(automations.id));
}

export async function getAutomation(
  db: DbOrTx,
  workspaceId: string,
  id: string,
): Promise<AutomationRow | undefined> {
  return one(db.select().from(automations).where(inWorkspace(workspaceId, id)));
}

/** 사람이 고치고 지우고 실행하기 전에 */
export async function getManageableAutomation(
  db: DbOrTx,
  workspaceId: string,
  id: string,
  user: Manager,
): Promise<AutomationRow | undefined> {
  return one(
    db
      .select()
      .from(automations)
      .where(and(inWorkspace(workspaceId, id), manageable(db, user))),
  );
}

/** 이름이 겹치면 CONFLICT(details.field = "name") */
export async function insertAutomation(db: DbOrTx, row: NewAutomationRow): Promise<AutomationRow> {
  await assertNameFree(db, row.workspaceId, row.name);
  return sole(db.insert(automations).values(row).returning());
}

/** 준 칸만 바꾼다(undefined 칸은 두고, updatedAt 도 부르는 쪽이 준다). 없으면 NOT_FOUND, 다른 행의 이름이면 CONFLICT */
export async function updateAutomation(
  db: DbOrTx,
  workspaceId: string,
  id: string,
  patch: AutomationPatch,
): Promise<AutomationRow> {
  if (patch.name !== undefined) await assertNameFree(db, workspaceId, patch.name, id);
  // 바꿀 칸이 없으면 drizzle 이 「No values to set」 으로 던진다 — 빈 PATCH 본문도 통과하는 계약이라 읽기로 대신한다
  const row = Object.values(patch).some((v) => v !== undefined)
    ? await one(db.update(automations).set(patch).where(inWorkspace(workspaceId, id)).returning())
    : await getAutomation(db, workspaceId, id);
  if (!row) throw apiError("NOT_FOUND", "automation not found");
  return row;
}

/** 게시한 메시지는 남는다(author_id 는 FK 가 아니다). 없으면 NOT_FOUND */
export async function deleteAutomation(db: DbOrTx, workspaceId: string, id: string): Promise<void> {
  const deleted = await db
    .delete(automations)
    .where(inWorkspace(workspaceId, id))
    .returning({ id: automations.id });
  if (deleted.length === 0) throw apiError("NOT_FOUND", "automation not found");
}

/** 그 워크스페이스의 켜진 예약 가운데 next_run_at 이 now 이하인 행, 이른 차례로 */
export async function dueSchedules(db: DbOrTx, workspaceId: string, now: Date): Promise<AutomationRow[]> {
  return db
    .select()
    .from(automations)
    .where(
      and(
        eq(automations.workspaceId, workspaceId),
        eq(automations.enabled, true),
        eq(automations.kind, "schedule"),
        lte(automations.nextRunAt, now),
      ),
    )
    .orderBy(asc(automations.nextRunAt), asc(automations.id));
}

/**
 * 이번 회차를 가져간다(계획 판정 PA3) — next_run_at 이 읽은 seen 그대로일 때만 next 로 올리고 true. 틱이 겹치거나 그사이 끄기·예약
 * 변경으로 next_run_at 이 바뀌었으면 false 이고 행을 건드리지 않는다. true 일 때만 게시한다. next 가 null 이면 그 예약을 멈춘다
 * (다음 시각을 셀 수 없을 때 — 다시 세는 것은 rescheduleOne·rescheduleAll)
 */
export async function claimRun(
  db: DbOrTx,
  id: string,
  seen: Date,
  next: Date | null,
  now: Date,
): Promise<boolean> {
  const moved = await changed(
    db
      .update(automations)
      .set({ nextRunAt: next, lastRunAt: now })
      .where(and(eq(automations.id, id), eq(automations.nextRunAt, seen))),
  );
  return moved === 1;
}

/** 자동화의 자기 세션을 바꿔 단다 — 게시가 대화를 새로 만든 트랜잭션 안에서 부른다(automations/post.ts) */
export async function setAutomationConversation(
  db: DbOrTx,
  id: string,
  conversationId: string,
): Promise<void> {
  await db.update(automations).set({ conversationId }).where(eq(automations.id, id));
}
