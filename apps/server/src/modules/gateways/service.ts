/**
 * OpenClaw Gateway 저장소(멀티 Gateway 스펙 「gateways (새 표)」·「Gateway API」 절). 주소·공유 토큰의 정본은 이 표다 — 어댑터는 부팅 때(`bootGateways`)와 저장할
 * 때마다(라우트) `upsertGateway` 로 따라온다. 공유 토큰은 평문으로 두고(스펙 결정 4) 이 모듈 밖으로는 어댑터 설정으로만 나간다 —
 * 응답(`GatewaySummary`)·로그에는 싣지 않는다.
 */
import {
  type CreateGatewayBody,
  type DeleteGatewayResult,
  type GatewaySummary,
  type TeamRole,
  type UpdateGatewayBody,
} from "@dodok/shared";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import type { GatewayConnectionConfig, OpenClawGateways } from "../../adapters/types";
import { canApproveGateway } from "../../auth/policies";
import { type Db, type DbOrTx, one, changed, sole } from "../../db/client";
import { agents, bridgeTokens, gateways } from "../../db/schema";
import { apiError } from "../../http/errors";

export type GatewayRow = typeof gateways.$inferSelect;

/** 만들거나 고치거나 승인하는 사람 — 역할은 부르는 쪽이 그 요청에서 읽은 값 */
export type GatewayActor = { userId: string; role: TeamRole };

export function toGatewaySummary(row: GatewayRow): GatewaySummary {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    enabled: row.enabled,
    tokenSet: true,
    ownerUserId: row.ownerUserId,
    approved: row.approvedAt !== null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * 어댑터에 넘기는 연결 설정 — 공유 토큰이 들어가는 유일한 자리이자 승인을 거는 유일한 자리. 승인 전 Gateway 는 켜져 있어도 꺼진 채로
 * 넘겨 서버가 그 주소에 접속하지 않게 한다(연결 탭 통합 스펙 5.4 — member 가 넣은 주소로 서버가 사내망을 두드리지 않게)
 */
export function gatewayConfig(row: GatewayRow): GatewayConnectionConfig {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    token: row.token,
    enabled: row.enabled && row.approvedAt !== null,
  };
}

/** 더한 차례(같은 시각이면 id — uuid v7 이라 만든 차례) */
export async function listGatewayRows(db: DbOrTx, workspaceId: string): Promise<GatewayRow[]> {
  return db
    .select()
    .from(gateways)
    .where(eq(gateways.workspaceId, workspaceId))
    .orderBy(asc(gateways.createdAt), asc(gateways.id));
}

export async function getGatewayRow(
  db: DbOrTx,
  workspaceId: string,
  id: string,
): Promise<GatewayRow | undefined> {
  return one(
    db
      .select()
      .from(gateways)
      .where(and(eq(gateways.id, id), eq(gateways.workspaceId, workspaceId))),
  );
}

async function requireGatewayRow(db: DbOrTx, workspaceId: string, id: string): Promise<GatewayRow> {
  const row = await getGatewayRow(db, workspaceId, id);
  if (!row) throw apiError("NOT_FOUND", "gateway not found");
  return row;
}

/** 이름은 워크스페이스 안에서 유일 — 유일 인덱스가 막기 전에 칸 오류로 돌려준다(웹 대화상자가 이름 칸에 띄운다) */
async function assertNameFree(
  tx: DbOrTx,
  workspaceId: string,
  name: string,
  exceptId?: string,
): Promise<void> {
  const taken = await one(
    tx
      .select({ id: gateways.id })
      .from(gateways)
      .where(
        and(
          eq(gateways.workspaceId, workspaceId),
          eq(gateways.name, name),
          exceptId === undefined ? undefined : ne(gateways.id, exceptId),
        ),
      ),
  );
  if (taken) throw apiError("CONFLICT", "gateway name is already used", { field: "name" });
}

/** 주인은 만든 사람. admin 이상이 만들면 그 자리에서 승인된다 — member 가 만든 것은 승인 대기(스펙 5.4) */
export async function createGateway(
  db: Db,
  workspaceId: string,
  body: CreateGatewayBody,
  actor: GatewayActor,
  now = new Date(),
): Promise<GatewayRow> {
  const approved = canApproveGateway(actor.role);
  return db.tx(async (tx) => {
    await assertNameFree(tx, workspaceId, body.name);
    return sole(
      tx
        .insert(gateways)
        .values({
          id: uuidv7(),
          workspaceId,
          name: body.name,
          url: body.url,
          token: body.token,
          enabled: true,
          ownerUserId: actor.userId,
          approvedAt: approved ? now : null,
          approvedBy: approved ? actor.userId : null,
          lastVersion: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning(),
    );
  });
}

/**
 * 빈 토큰은 「바꾸지 않음」(수정 대화상자의 「바꾸려면 입력」 칸). 바뀐 것이 없으면 행을 쓰지 않는다(changed 거짓). admin 미만이 주소를
 * 바꾸면 승인이 풀린다 — 승인받은 뒤 주소만 바꿔 승인을 우회하지 못하게(스펙 5.4). 이름·토큰·켜기만 바꾸면 그대로
 */
export async function updateGateway(
  db: Db,
  workspaceId: string,
  id: string,
  patch: UpdateGatewayBody,
  actor: GatewayActor,
  now = new Date(),
): Promise<{ before: GatewayRow; row: GatewayRow; changed: boolean }> {
  return db.tx(async (tx) => {
    const current = await requireGatewayRow(tx, workspaceId, id);
    const set: Partial<GatewayRow> = {};
    if (patch.name !== undefined && patch.name !== current.name) {
      await assertNameFree(tx, workspaceId, patch.name, id);
      set.name = patch.name;
    }
    if (patch.url !== undefined && patch.url !== current.url) {
      set.url = patch.url;
      if (!canApproveGateway(actor.role)) {
        set.approvedAt = null;
        set.approvedBy = null;
      }
    }
    if (patch.token !== undefined && patch.token !== "" && patch.token !== current.token)
      set.token = patch.token;
    if (patch.enabled !== undefined && patch.enabled !== current.enabled) set.enabled = patch.enabled;
    if (Object.keys(set).length === 0) return { before: current, row: current, changed: false };
    const row = await sole(
      tx
        .update(gateways)
        .set({ ...set, updatedAt: now })
        .where(eq(gateways.id, id))
        .returning(),
    );
    return { before: current, row, changed: true };
  });
}

/**
 * 승인(admin 이상 — 권한은 부르는 쪽이 본다). `seenUrl` 은 승인하는 사람이 화면에서 본 주소 — 지금 행의 주소와 다르면 CONFLICT 로 거절하고
 * 행을 쓰지 않는다(그 사이 주인이 주소를 바꿨다. 본 적 없는 주소로 서버가 나가지 않게, 스펙 5.4). 같은 트랜잭션에서 읽고 쓰므로 비교와
 * 승인 사이에 주소가 바뀌지 않는다. 이미 승인됐으면 행을 그대로 돌려준다(approved 거짓)
 */
export async function approveGateway(
  db: Db,
  workspaceId: string,
  id: string,
  seenUrl: string,
  actor: GatewayActor,
  now = new Date(),
): Promise<{ row: GatewayRow; approved: boolean }> {
  return db.tx(async (tx) => {
    const current = await requireGatewayRow(tx, workspaceId, id);
    if (current.url !== seenUrl)
      throw apiError("CONFLICT", "gateway url changed — review it again", { field: "url" });
    if (current.approvedAt !== null) return { row: current, approved: false };
    const row = await sole(
      tx
        .update(gateways)
        .set({ approvedAt: now, approvedBy: actor.userId })
        .where(eq(gateways.id, id))
        .returning(),
    );
    return { row, approved: true };
  });
}

/**
 * 한 트랜잭션(계획 판정 PG9) — 그 Gateway 에이전트의 연결을 비우고(에이전트·채널 멤버십·이력은 남는다, 스펙 결정 7) Gateway 행을
 * 지운다. 브리지 토큰은 FK cascade 로 함께 지워진다(폐기된 것도). 어댑터 연결은 부르는 쪽이 커밋 뒤에 `removeGateway` 로 끊는다
 */
export async function deleteGateway(db: Db, workspaceId: string, id: string): Promise<DeleteGatewayResult> {
  return db.tx(async (tx) => {
    await requireGatewayRow(tx, workspaceId, id);
    const deletedTokens =
      (
        await one(
          tx
            .select({ n: sql<number>`count(*)::int` })
            .from(bridgeTokens)
            .where(eq(bridgeTokens.gatewayId, id)),
        )
      )?.n ?? 0;
    const unboundAgents = await changed(
      tx.update(agents).set({ gatewayId: null }).where(eq(agents.gatewayId, id)),
    );
    await tx.delete(gateways).where(eq(gateways.id, id));
    return { unboundAgents, deletedTokens };
  });
}

/**
 * 부팅 때 DB 의 Gateway 를 모두 어댑터에 넣는다(스펙 6.2) — 꺼진 것·승인 전인 것도 `enabled: false` 로 넣어 「연결」 탭에 「꺼짐」·「승인 대기」로 보이게 한다.
 * 한 Gateway 의 설정이 어댑터에 거절돼도(id 규칙) 나머지는 넣는다 — 부르는 쪽이 실패를 로그로 남긴다
 */
export async function bootGateways(
  db: DbOrTx,
  workspaceId: string,
  host: Pick<OpenClawGateways, "upsertGateway">,
  onError: (gatewayId: string, err: unknown) => void,
): Promise<number> {
  const rows = await listGatewayRows(db, workspaceId);
  for (const row of rows) {
    try {
      host.upsertGateway(gatewayConfig(row));
    } catch (err) {
      onError(row.id, err);
    }
  }
  return rows.length;
}

/**
 * 그 Gateway 에서 마지막으로 본 버전(`last_version`, 멀티 Gateway 스펙 「gateways (새 표)」 절)을 version 으로 바꾼다 — 지운 Gateway 면 아무것도
 * 하지 않는다. 설정이 아니라 관측값이라 `updated_at` 은 건드리지 않는다
 */
export async function setGatewayLastVersion(
  db: Db,
  workspaceId: string,
  id: string,
  version: string,
): Promise<void> {
  await db
    .update(gateways)
    .set({ lastVersion: version })
    .where(and(eq(gateways.workspaceId, workspaceId), eq(gateways.id, id)));
}
