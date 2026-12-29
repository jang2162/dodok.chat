import type { ChannelWork } from "@dodok/shared";
import { and, eq, gt, inArray, isNull, notInArray } from "drizzle-orm";
import {
  canReadChannel,
  membersOnly,
  readableChannelSql,
  isChannelLike,
  isPlainChannel,
} from "../../auth/channel-access";
import { type Db, type DbOrTx, one } from "../../db/client";
import { approvals, boardItems, boardQuestions, boards, channels, memberships, runs } from "../../db/schema";
import type { ServerBus } from "../../realtime/bus";
import { TERMINAL_STATUSES } from "../runs/machine";

// 채널마다 도는 일 — 사이드바의 「작업 중」·「답 필요」. 값은 늘 DB 에서 다시 읽는다(메모리에 쌓으면 놓친 끝 하나가 표시를 켜 둔 채
// 남긴다). 메모리에는 마지막으로 보낸 값만 두고 달라졌을 때만 알린다. 누가 받는지는 팬아웃이 channelAudience 로 정한다(realtime/events.ts)

const TERMINAL = [...TERMINAL_STATUSES];
/** 승인이 만료된 뒤 다시 재기까지 — 만료 시각과 같은 순간에 재면 아직 살아 있는 것으로 읽힐 수 있다 */
const EXPIRY_SLACK_MS = 50;
/** setTimeout 은 이보다 길면 곧바로 울린다. 먼저 울리면 다시 재고 다시 건다 */
const TIMER_MAX_MS = 2 ** 31 - 1;

type ChannelFacts = { id: string; workspaceId: string; kind: string; dmOwnerId: string | null };
type Work = {
  channel: ChannelFacts;
  agentIds: string[];
  /** 답해야 하는 사람 */
  needs: string[];
  /** 가장 먼저 만료되는 승인 */
  expiresAt: Date | undefined;
};

const channelFacts = {
  id: channels.id,
  workspaceId: channels.workspaceId,
  kind: channels.kind,
  dmOwnerId: channels.dmOwnerId,
};

/** 도는 일이 있는 채널만. `channelId` 면 그 채널만, `userId` 면 답할 사람을 그 사람만 본다. 보관한 채널과 지운 채널은 없다 */
async function loadWork(
  db: DbOrTx,
  now: Date,
  { channelId, userId }: { channelId?: string; userId?: string } = {},
): Promise<Map<string, Work>> {
  const live = and(
    isNull(channels.archivedAt),
    isNull(channels.hiddenAt),
    channelId === undefined ? undefined : eq(channels.id, channelId),
  );
  const working = await db
    .selectDistinct({ channel: channelFacts, agentId: runs.agentId })
    .from(runs)
    .innerJoin(channels, eq(channels.id, runs.channelId))
    .where(and(live, notInArray(runs.status, TERMINAL)));
  const waiting = await db
    .select({
      channel: channelFacts,
      kind: approvals.kind,
      requestedBy: approvals.requestedBy,
      expiresAt: approvals.expiresAt,
    })
    .from(approvals)
    .innerJoin(channels, eq(channels.id, approvals.channelId))
    .where(and(live, eq(approvals.status, "pending"), gt(approvals.expiresAt, now)));
  const asked = await db
    .select({ channel: channelFacts, askedTo: boardQuestions.askedTo })
    .from(boardQuestions)
    .innerJoin(boardItems, eq(boardItems.id, boardQuestions.itemId))
    .innerJoin(boards, eq(boards.id, boardItems.boardId))
    .innerJoin(channels, eq(channels.id, boards.channelId))
    .where(
      and(
        live,
        eq(boardQuestions.status, "open"),
        eq(boardItems.status, "needs_you"),
        eq(boardItems.attentionReason, "question"),
      ),
    );

  const found = new Map<
    string,
    { channel: ChannelFacts; agents: Set<string>; people: Set<string>; expiresAt: Date | undefined }
  >();
  const at = (channel: ChannelFacts) => {
    const entry = found.get(channel.id) ?? {
      channel,
      agents: new Set<string>(),
      people: new Set<string>(),
      expiresAt: undefined,
    };
    found.set(channel.id, entry);
    return entry;
  };
  for (const row of working) at(row.channel).agents.add(row.agentId);
  if (waiting.length === 0 && asked.length === 0) return finish(db, found, new Set());

  const members = await db
    .select({ userId: memberships.userId, role: memberships.role })
    .from(memberships)
    .where(isNull(memberships.deactivatedAt));
  const admins = members.filter((m) => m.role === "owner" || m.role === "admin").map((m) => m.userId);
  for (const row of waiting) {
    const entry = at(row.channel);
    for (const id of deciders(row, admins)) entry.people.add(id);
    if (entry.expiresAt === undefined || row.expiresAt < entry.expiresAt) entry.expiresAt = row.expiresAt;
  }
  // 관리자도 답할 수 있지만 물은 사람에게만 — 남에게 온 질문이 관리자의 목록을 채우지 않게
  for (const row of asked) for (const id of row.askedTo) at(row.channel).people.add(id);
  const active = members.map((m) => m.userId).filter((id) => userId === undefined || id === userId);
  return finish(db, found, new Set(active));
}

/** 그 승인을 결정할 수 있는 사람 — wire `approval.resolve`(realtime/socket.ts)와 승인 서비스의 판정을 합친 것이다 */
function deciders(
  row: { channel: ChannelFacts; kind: string; requestedBy: string | null },
  admins: readonly string[],
): readonly string[] {
  const requester = row.requestedBy === null ? [] : [row.requestedBy];
  if (row.channel.kind === "dm") {
    const owner = row.channel.dmOwnerId;
    return owner === null || (row.kind === "dodok_control" && row.requestedBy !== owner) ? [] : [owner];
  }
  if (row.channel.kind === "direct" || row.kind === "dodok_control") return requester;
  if (isPlainChannel(row.channel)) return admins;
  // 비공개 채널은 요청한 사람도 — 관리자가 하나도 없는 채널에서 멈추지 않게. 참여하지 않은 관리자는 finish 가 뺀다
  return isChannelLike(row.channel) ? [...requester, ...admins] : [];
}

/** 지금 멤버이고 그 채널을 읽을 수 있는 사람만 남긴다 */
async function finish(
  db: DbOrTx,
  found: Map<
    string,
    { channel: ChannelFacts; agents: Set<string>; people: Set<string>; expiresAt: Date | undefined }
  >,
  active: ReadonlySet<string>,
): Promise<Map<string, Work>> {
  const out = new Map<string, Work>();
  for (const [id, { channel, agents, people, expiresAt }] of found) {
    const needs: string[] = [];
    for (const userId of [...people].sort())
      // 일반 채널은 멤버면 읽는다(지운 채널은 loadWork 가 뺐다) — 사람마다 묻지 않는다
      if (active.has(userId) && (isPlainChannel(channel) || (await canReadChannel(db, { userId }, channel))))
        needs.push(userId);
    out.set(id, { channel, agentIds: [...agents].sort(), needs, expiresAt });
  }
  return out;
}

export type WorkHub = {
  /** 그 사람이 읽을 수 있는 채널의 지금 값 — 도는 일이 있는 것만 */
  snapshotFor(userId: string): Promise<ChannelWork[]>;
  close(): void;
};

export function createWorkHub(deps: {
  db: Db;
  bus: ServerBus;
  /** 만료 타이머가 띄운 계산이 던졌다 — 받아 줄 사람이 없다 */
  onError: (err: unknown) => void;
  now?: () => Date;
}): WorkHub {
  const { db, bus } = deps;
  const now = deps.now ?? (() => new Date());
  /**
   * 채널마다 마지막으로 낸 값. 모르는 채널이면 빈 값이어도 보낸다 — 서버가 다시 뜨는 사이 붙은 소켓이 앞의 값을 들고 있을 수 있다.
   * `sent` 는 그 구역이 저장돼 소켓으로 나갔는가다. 되돌려진 구역의 값은 나가지 않았으므로 모르는 것으로 본다
   */
  const last = new Map<string, { agents: string; needs: ReadonlySet<string>; sent: boolean }>();
  /** 이미 센 열린 실행 — 도구를 쓸 때마다 오는 상태 변화로 다시 읽지 않게 */
  const open = new Set<string>();
  const expiry = new Map<string, ReturnType<typeof setTimeout>>();
  let closed = false;

  async function publish(channel: ChannelFacts, work: Work | undefined, everyone = false): Promise<void> {
    const agentIds = work?.agentIds ?? [];
    const needs = work?.needs ?? [];
    schedule(channel.id, work?.expiresAt);
    const before = last.get(channel.id);
    const agents = agentIds.join();
    const entry = { agents, needs: new Set(needs), sent: false };
    last.set(channel.id, entry);
    db.afterCommit(() => {
      entry.sent = true;
    });
    if (everyone || !before?.sent || before.agents !== agents) {
      await bus.emit("channel.work", { channelId: channel.id, agentIds, needs });
      return;
    }
    // 답할 사람만 바뀌었으면 그 사람에게만 — 남에게는 무엇이 바뀌었다는 것도 알리지 않는다
    const changed = [
      ...needs.filter((id) => !before.needs.has(id)),
      ...[...before.needs].filter((id) => !needs.includes(id)),
    ];
    if (changed.length > 0)
      await bus.emit("channel.work", { channelId: channel.id, agentIds, needs, only: changed });
  }

  function schedule(channelId: string, at: Date | undefined): void {
    clearTimeout(expiry.get(channelId));
    expiry.delete(channelId);
    if (at === undefined || closed) return;
    const timer = setTimeout(
      () => {
        expiry.delete(channelId);
        db.later(async () => recompute(channelId), deps.onError);
      },
      Math.min(Math.max(0, at.getTime() - now().getTime()) + EXPIRY_SLACK_MS, TIMER_MAX_MS),
    );
    timer.unref?.();
    expiry.set(channelId, timer);
  }

  const factsOf = async (channelId: string) =>
    one(db.select(channelFacts).from(channels).where(eq(channels.id, channelId)));

  async function recompute(channelId: string, everyone = false): Promise<void> {
    if (closed) return;
    const work = (await loadWork(db, now(), { channelId })).get(channelId);
    const channel = work?.channel ?? (await factsOf(channelId));
    if (channel) await publish(channel, work, everyone);
  }

  const offs = [
    bus.on("run.state", async ({ run }) => {
      const ended = TERMINAL_STATUSES.has(run.status);
      if (!ended && open.has(run.id)) return;
      // 되돌려진 구역의 시작을 센 것으로 치면 다음 시작을 건너뛴다
      db.afterCommit(() => void (ended ? open.delete(run.id) : open.add(run.id)));
      await recompute(run.channelId);
    }),
    bus.on("approval.requested", async ({ approval }) => recompute(approval.channelId)),
    bus.on("approval.resolved", async ({ approval }) => recompute(approval.channelId)),
    bus.on("board.changed", async ({ channelId }) => recompute(channelId)),
    // 보관·보관 해제
    bus.on("channel.updated", async ({ channel }) => recompute(channel.id)),
    // 참여자만 읽는 대화에 사람이 들어왔으면 그 사람은 지금 값을 모른다 — 값이 그대로여도 보낸다
    bus.on("channel.member.changed", async ({ channelId }) => {
      const channel = await factsOf(channelId);
      if (channel && membersOnly(channel)) await recompute(channelId, true);
    }),
    // 역할이 바뀌었거나 비활성화됐다 — 답할 수 있는 사람이 달라진다
    bus.on("people.changed", async () => {
      if (closed) return;
      const works = await loadWork(db, now());
      for (const id of new Set([...last.keys(), ...works.keys()])) {
        const work = works.get(id);
        const channel = work?.channel ?? (await factsOf(id));
        if (channel) await publish(channel, work);
      }
    }),
  ];

  return {
    async snapshotFor(userId) {
      const works = await loadWork(db, now(), { userId });
      if (works.size === 0) return [];
      const readable = await db
        .select({ id: channels.id })
        .from(channels)
        .where(and(inArray(channels.id, [...works.keys()]), readableChannelSql(userId)));
      return readable.flatMap(({ id }) => {
        const work = works.get(id);
        if (!work) return [];
        const needsReply = work.needs.includes(userId);
        return work.agentIds.length === 0 && !needsReply
          ? []
          : [{ channelId: id, agentIds: work.agentIds, needsReply }];
      });
    },
    close() {
      closed = true;
      for (const off of offs) off();
      for (const timer of expiry.values()) clearTimeout(timer);
      expiry.clear();
    },
  };
}
