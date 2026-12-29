/**
 * 채널 프롬프트를 OpenClaw Gateway 설정에 반영한다(서버 코어 스펙 3.4, 멀티 Gateway 계획 판정 PG10). Gateway 설정 경로(config.set)는
 * OpenClaw 몫이다 — 러너 어댑터는 채널 프롬프트를 매 런 싣는다(판정 P3). 보내는 때는 셋이다:
 * - 프롬프트를 바꿀 때 — 그 채널의 Gateway 들(channelGatewayIds)
 * - 채널에 Gateway 가 새로 들어올 때(에이전트를 넣거나 다른 Gateway 로 옮길 때) — 그 Gateway 에만
 * - Gateway 의 플러그인이 hello 할 때 — 그 Gateway 에 에이전트를 둔 채널들. 꺼졌던 Gateway 를 다시 켜거나 플러그인이 끊긴 사이
 *   프롬프트가 바뀌었어도 따라온다. 플러그인은 같은 값이면 설정 파일을 바꾸지 않고, 채널 항목은 계정 재시작 없이 읽힌다
 *   (packages/openclaw-plugin/src/config-writer.ts)
 * 채널 변경은 이미 유효하다 — 반영은 비동기, 실패는 system.notice 로만 알린다(DM 이면 주인에게만, direct 면 사람 참여자에게만)
 */
import { isChannelLike, isPlainChannel } from "../../auth/channel-access";
import { eq } from "drizzle-orm";
import type { AdapterRegistry } from "../../adapters/registry";
import { type GatewaySetupEntry, hasGateways } from "../../adapters/types";
import { type Db, type DbOrTx, one } from "../../db/client";
import { agents, gateways } from "../../db/schema";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";
import {
  type ChannelRecord,
  channelGatewayIds,
  channelParticipants,
  channelsOnGateway,
  getChannel,
} from "./service";

export type PromptSyncContext = {
  db: Db;
  bus: ServerBus;
  logger: Logger;
  registry: Pick<AdapterRegistry, "forProvider">;
};

/**
 * 그 Gateway 에 보낼 프롬프트 — DM 의 지시는 주인이 원래 에이전트에게 쓴 것이라 그 DM 에이전트의 Gateway 에만 보내고, 그 DM 의 세션에
 * 초대한 에이전트만 둔 Gateway 에는 빈 값을 보낸다(세션 에이전트 초대 I17). 같은 Gateway 면 설정은 채널 단위라 플러그인이 초대된 런에서
 * 그 값을 쓰지 않는다(openclaw-plugin context.ts groupSystemPromptFor)
 */
async function promptFor(db: DbOrTx, channel: ChannelRecord, gatewayId: string): Promise<string> {
  if (channel.kind !== "dm" || channel.dmAgentId === null) return channel.prompt ?? "";
  const dmAgent = await one(
    db.select({ gatewayId: agents.gatewayId }).from(agents).where(eq(agents.id, channel.dmAgentId)),
  );
  return dmAgent?.gatewayId === gatewayId ? (channel.prompt ?? "") : "";
}

async function send(ctx: PromptSyncContext, channel: ChannelRecord, gatewayId: string): Promise<void> {
  const openclaw = ctx.registry.forProvider("openclaw");
  if (!openclaw) return;
  const config = { systemPrompt: await promptFor(ctx.db, channel, gatewayId) };
  // 실패 처리까지 구역 밖에서 — 요청의 구역에서 이어지면 그 구역이 닫히는 사이에 낸 알림이 사라진다
  void ctx.db.detached(() =>
    openclaw
      .syncChannelConfig(channel.id, config, gatewayId)
      .catch((err: unknown) =>
        ctx.db.section(async () => {
          ctx.logger.warn({ err, channelId: channel.id, gatewayId }, "syncChannelConfig failed");
          const reason = err instanceof Error ? err.message : String(err);
          for (const notice of await failureNotices(ctx.db, channel, reason))
            await ctx.bus.emit("system.notice", notice);
        }),
      )
      .catch((err: unknown) => ctx.logger.error({ err, channelId: channel.id }, "prompt sync notice failed")),
  );
}

/**
 * 반영 실패 알림 — 일반 채널은 전원에게, 비공개 채널은 참여자에게 #이름으로. DM 은 주인에게만, direct 는 비활성이 아닌 사람 참여자 각자에게, 이름 대신 「DM」(에이전트
 * DM 계획 판정 PD4·사람 간 DM 스펙 7.3) — 전원에게 가면 그 대화가 있다는 것이 드러난다. 모르는 kind 는 아무에게도 알리지 않는다(로그만)
 */
async function failureNotices(
  db: DbOrTx,
  channel: ChannelRecord,
  reason: string,
): Promise<{ level: "warn"; message: string; userId?: string }[]> {
  const failed = `#${channel.name} 채널 프롬프트를 Gateway에 적용하지 못했습니다: ${reason}`;
  if (isPlainChannel(channel)) return [{ level: "warn", message: failed }];
  if (isChannelLike(channel))
    return (await channelParticipants(db, channel.id))
      .filter((p) => p.type === "user")
      .map((p) => ({ level: "warn", message: failed, userId: p.id }));
  if (channel.kind === "dm")
    return channel.dmOwnerId === null
      ? []
      : [
          {
            level: "warn",
            message: `DM의 지시를 Gateway에 적용하지 못했습니다: ${reason}`,
            userId: channel.dmOwnerId,
          },
        ];
  if (channel.kind === "direct")
    // direct 에는 지시가 없다 — 보내는 것은 빈 프롬프트라 「설정」이라 부른다
    return (await channelParticipants(db, channel.id))
      .filter((p) => p.type === "user")
      .map((p) => ({
        level: "warn",
        message: `DM의 설정을 Gateway에 적용하지 못했습니다: ${reason}`,
        userId: p.id,
      }));
  return [];
}

/** 프롬프트를 바꿨을 때 — 그 채널의 켜진 Gateway 마다 한 번. OpenClaw 에이전트가 없는 채널은 보내지 않는다 */
export async function syncChannelPrompt(ctx: PromptSyncContext, channel: ChannelRecord): Promise<void> {
  for (const gatewayId of await channelGatewayIds(ctx.db, channel.id)) await send(ctx, channel, gatewayId);
}

/** 그 채널의 프롬프트를 그 Gateway 하나에 — 꺼진 Gateway 는 건너뛴다(다시 켜면 hello 때 보낸다) */
export async function syncPromptToGateway(
  ctx: PromptSyncContext,
  channelId: string,
  gatewayId: string,
): Promise<void> {
  const channel = await getChannel(ctx.db, channelId);
  if (!channel) return;
  const gateway = await one(
    ctx.db.select({ enabled: gateways.enabled }).from(gateways).where(eq(gateways.id, gatewayId)),
  );
  if (gateway?.enabled !== true) return;
  await send(ctx, channel, gatewayId);
}

/** 붙은 플러그인 하나를 가르는 값 — 다시 붙으면 connectedAt 이 바뀐다. 플러그인이 없거나 꺼진 Gateway 는 null */
function pluginKey(entry: GatewaySetupEntry): string | null {
  const plugin = entry.enabled ? entry.bridge.plugin : null;
  return plugin ? `${plugin.tokenId ?? ""}\u0000${plugin.connectedAt}` : null;
}

/**
 * Gateway 마다 플러그인 hello(setup 이벤트로 알게 된 새 플러그인)를 보고 그 Gateway 의 채널 프롬프트를 다시 보낸다. 시작할 때 이미
 * 붙어 있던 플러그인은 새 것으로 치지 않는다. 돌려준 함수로 그만둔다
 */
export function watchPluginHellos(
  ctx: PromptSyncContext & { registry: Pick<AdapterRegistry, "forProvider" | "onEvent"> },
): () => void {
  const openclaw = ctx.registry.forProvider("openclaw");
  if (!openclaw || !hasGateways(openclaw)) return () => {};
  const plugins = () => new Map(openclaw.gatewaySetupDetails().map((entry) => [entry.id, pluginKey(entry)]));
  let seen = plugins();
  return ctx.registry.onEvent((event) => {
    if (event.kind !== "setup") return;
    const now = plugins();
    for (const [gatewayId, key] of now) {
      if (key === null || seen.get(gatewayId) === key) continue;
      ctx.db.later(
        async () => {
          for (const channelId of await channelsOnGateway(ctx.db, gatewayId))
            await syncPromptToGateway(ctx, channelId, gatewayId);
        },
        (err) => ctx.logger.error({ err, gatewayId }, "channel prompt resync on plugin hello failed"),
      );
    }
    seen = now;
  });
}
