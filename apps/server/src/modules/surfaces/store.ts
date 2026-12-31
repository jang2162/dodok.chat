import {
  A2UI_VERSION,
  type Attachment,
  inputsOf,
  type Message,
  MessageSurface,
  SURFACE_POLICY_KEY,
  surfaceAttachments,
  type SurfaceFills,
  SurfaceInteractionValues,
  type SurfacePolicy,
  type SurfaceState,
} from "@dodok/shared";
import { and, eq, inArray, isNull, lte, type SQL } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { AdapterError } from "../../adapters/types";
import { type DbOrTx, one } from "../../db/client";
import { componentInteractions, messageSurfaces, surfaceUpdates } from "../../db/schema";
import { parseStored } from "../../http/validate";

export type SurfaceRow = typeof messageSurfaces.$inferSelect;

/** 변환을 마친 새 카드 — `createAgentMessage` 가 메시지와 한 트랜잭션에 넣는다 */
export type NewSurface = { card: SurfaceState & { catalogId: string }; policy: SurfacePolicy };

/** 카드마다 남기는 중복 제거 키의 수 — 1초에 한 번이라 다시 보내기가 닿는 동안을 넉넉히 덮는다 */
const UPDATE_KEYS_KEPT = 100;

export const newSurfaceId = (): string => `srf_${uuidv7()}`;

export async function insertSurface(
  tx: DbOrTx,
  at: { messageId: string; agentId: string; now: Date },
  { card, policy }: NewSurface,
): Promise<void> {
  await tx.insert(messageSurfaces).values({
    id: card.surfaceId,
    messageId: at.messageId,
    agentId: at.agentId,
    catalogId: card.catalogId,
    components: card.components,
    dataModel: card.dataModel,
    policy,
    expiresAt: new Date(at.now.getTime() + policy.ttlMs),
    consumed: [],
    revision: 1,
    componentsRevision: 1,
    createdAt: at.now,
    updatedAt: at.now,
  });
}

/** 카드가 가리킨 첨부가 그 메시지에 있는가. 남의 첨부 id 도 없는 것과 같다 */
export function assertAttachments(
  card: Pick<SurfaceState, "components" | "dataModel">,
  attachments: readonly Attachment[],
): void {
  const { missing } = surfaceAttachments(card, attachments);
  if (missing.length === 0) return;
  const names = attachments.map((a) => a.name).join(", ");
  throw new AdapterError(
    "VALIDATION",
    `${missing.join(", ")} 가 이 메시지의 첨부에 없습니다. ${names ? `쓸 수 있는 파일: ${names}` : "show_ui 의 files 로 함께 보낸 파일만 쓸 수 있습니다"}`,
  );
}

/** 없앤 카드도 돌려준다(`deletedAt`) */
export const getSurface = async (db: DbOrTx, id: string): Promise<SurfaceRow | undefined> =>
  one(db.select().from(messageSurfaces).where(eq(messageSurfaces.id, id)));

/** 그 메시지의 카드 id — 없앤 카드도. 다시 보낸 보내기에 같은 답을 하는 데 쓴다 */
export const surfaceIdOf = async (db: DbOrTx, messageId: string): Promise<string | undefined> =>
  (
    await one(
      db
        .select({ id: messageSurfaces.id })
        .from(messageSurfaces)
        .where(eq(messageSurfaces.messageId, messageId)),
    )
  )?.id;

/** 그 메시지에 보이는 카드가 있는가 */
export const hasSurface = async (db: DbOrTx, messageId: string): Promise<boolean> =>
  (await one(
    db
      .select({ id: messageSurfaces.id })
      .from(messageSurfaces)
      .where(and(eq(messageSurfaces.messageId, messageId), isNull(messageSurfaces.deletedAt))),
  )) !== undefined;

export const stateOf = (row: SurfaceRow): SurfaceState => ({
  surfaceId: row.id,
  components: row.components,
  dataModel: row.dataModel,
});

/** 이번에 넣은 칸을 적는다. 카드에 없는 칸의 것은 버린다 */
function fillsAfter(
  row: SurfaceRow,
  { state, filled, now }: { state: SurfaceState | null; filled: readonly string[]; now: Date },
  revision: number,
): SurfaceFills {
  const here = new Set(inputsOf(state?.components ?? []).map((c) => c.id));
  return Object.fromEntries([
    ...Object.entries(row.filled).filter(([id]) => here.has(id)),
    ...filled.map((id) => [id, { revision, at: now.toISOString() }] as const),
  ]);
}

/** 고친 결과를 저장한다. `state` 가 null 이면 카드를 없애고 내용을 비운다 */
export async function saveUpdate(
  tx: DbOrTx,
  row: SurfaceRow,
  change: {
    outboundId: string;
    state: SurfaceState | null;
    componentsChanged: boolean;
    filled: readonly string[];
    now: Date;
  },
): Promise<number> {
  const { state, now } = change;
  const revision = row.revision + 1;
  await tx
    .update(messageSurfaces)
    .set({
      components: state?.components ?? [],
      dataModel: state?.dataModel ?? {},
      filled: fillsAfter(row, change, revision),
      revision,
      ...(change.componentsChanged ? { componentsRevision: row.componentsRevision + 1 } : {}),
      ...(state === null ? { deletedAt: now } : {}),
      updatedAt: now,
    })
    .where(eq(messageSurfaces.id, row.id));
  // 카드와 함께 보이지 않게 되는 값을 DB 에 남겨 두지 않는다
  if (state === null) await eraseSent(tx, eq(componentInteractions.componentId, row.id));
  await tx
    .insert(surfaceUpdates)
    .values({ surfaceId: row.id, outboundId: change.outboundId, revision, createdAt: now });
  await tx
    .delete(surfaceUpdates)
    .where(
      and(eq(surfaceUpdates.surfaceId, row.id), lte(surfaceUpdates.revision, revision - UPDATE_KEYS_KEPT)),
    );
  return revision;
}

/**
 * 누른 기록에서 보낸 내용을 비운다. 누른 사실(동작의 이름)만 남는다 — `userMessage` 에도 사람이 쓴 값이 들어갈 수 있다.
 * 비운 기록의 수를 돌려준다
 */
export async function eraseSent(tx: DbOrTx, where: SQL): Promise<number> {
  const rows = await tx.select().from(componentInteractions).where(where);
  let erased = 0;
  for (const { id, values } of rows) {
    const sent = SurfaceInteractionValues.safeParse(values);
    if (!sent.success || sent.data.fields === undefined) continue;
    const kept: SurfaceInteractionValues = { name: sent.data.name, context: {}, erased: true };
    await tx.update(componentInteractions).set({ values: kept }).where(eq(componentInteractions.id, id));
    erased++;
  }
  return erased;
}

/** 그 수정을 이미 적용했으면 그때의 번호 */
export const appliedRevision = async (
  db: DbOrTx,
  surfaceId: string,
  outboundId: string,
): Promise<number | undefined> =>
  (
    await one(
      db
        .select({ revision: surfaceUpdates.revision })
        .from(surfaceUpdates)
        .where(and(eq(surfaceUpdates.surfaceId, surfaceId), eq(surfaceUpdates.outboundId, outboundId))),
    )
  )?.revision;

/**
 * 1회용 카드의 버튼 하나를 눌렀다 — 지금 카드에 있는 버튼을 모두 쓴 것으로 둔다. 에이전트가 그 뒤에 새 id 로 넣은 버튼만 눌린다.
 * 지금 링크인 버튼도 넣는다: 같은 id 를 동작 버튼으로 바꿔 풀리지 않게. 링크는 이 값을 보지 않는다.
 * 번호와 고친 때는 그대로다. 누르기는 에이전트의 수정이 아니다
 */
export async function consumeButtons(tx: DbOrTx, row: SurfaceRow): Promise<void> {
  const buttons = row.components.filter((c) => c.component === "Button").map((c) => c.id);
  await tx
    .update(messageSurfaces)
    .set({ consumed: [...new Set([...row.consumed, ...buttons])] })
    .where(eq(messageSurfaces.id, row.id));
}

function rowToSurface(row: SurfaceRow): MessageSurface {
  return parseStored(
    MessageSurface,
    {
      message: {
        version: A2UI_VERSION,
        createSurface: {
          surfaceId: row.id,
          catalogId: row.catalogId,
          metadata: { extensions: { [SURFACE_POLICY_KEY]: row.policy } },
          dataModel: row.dataModel,
          components: row.components,
        },
      },
      revision: row.revision,
      componentsRevision: row.componentsRevision,
      expiresAt: row.expiresAt.toISOString(),
      consumed: row.consumed,
      ...(Object.keys(row.filled).length === 0 ? {} : { filled: row.filled }),
    },
    "surface",
  );
}

/**
 * 클라이언트가 볼 Message 에 카드를 붙인다. 카드는 에이전트의 보통 글에만 있다 — 그런 글이 없으면 질의하지 않고, 있으면 한 번이다.
 * 누른 기록은 카드가 있는 글에만 붙으므로 `withInteractions` 보다 먼저 부른다
 */
export async function withSurfaces(db: DbOrTx, msgs: Message[]): Promise<Message[]> {
  const ids = msgs
    .filter((m) => m.authorType === "agent" && m.components === undefined && m.deletedAt === undefined)
    .map((m) => m.id);
  if (ids.length === 0) return msgs;
  const rows = await db
    .select()
    .from(messageSurfaces)
    .where(and(inArray(messageSurfaces.messageId, ids), isNull(messageSurfaces.deletedAt)));
  if (rows.length === 0) return msgs;
  const byMessage = new Map(rows.map((r) => [r.messageId, r]));
  return msgs.map((m) => {
    const row = byMessage.get(m.id);
    return row ? { ...m, surface: rowToSurface(row) } : m;
  });
}
