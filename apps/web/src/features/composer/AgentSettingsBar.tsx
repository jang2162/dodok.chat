import {
  type Agent,
  type AgentSettingsPatch,
  type ConversationAgentSettings,
  roleAtLeast,
  type SessionDefaults,
} from "@dodok/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiRequestError } from "@/api/http";
import { useAgents, useCachedMe, useMembers, useRole } from "@/api/queries";
import { useConnectionList } from "@/features/connections/queries";
import { agentOwnerOf } from "@/features/connections/useConnectionTree";
import {
  useAgentCeilings,
  useAgentSettings,
  usePatchAgentSettings,
} from "@/features/conversations/agentSettings";
import { useSessionInvitedAgents } from "@/features/conversations/invitedAgents";
import { NEW_CONVERSATION } from "@/features/messages/timeline";
import { useIsNarrow } from "@/hooks/useIsNarrow";
import { cn } from "@/lib/utils";
import { agentColorVar } from "@/theme/agentColor";
import { AgentSettingChips, RAISE_LOCKED } from "./AgentSettingChips";
import { AgentPills, contextWarn, type PillItem } from "./AgentPills";
import { ContextGauge } from "./ContextGauge";
import { onAgentSettingsRequest } from "./insertMention";

const SAVE_FAILED = "저장하지 못했습니다";
const CEILING_REFUSED = "러너 상한 위의 권한 모드입니다";

/** 새 세션 창에서 바꾼 값(에이전트 id → 바꾼 칸) — 첫 글과 함께 간다(S11) */
export type PendingAgentSettings = Readonly<Record<string, AgentSettingsPatch>>;

const NO_DEFAULTS: SessionDefaults = { model: null, effort: null, permissionMode: null };

/**
 * 알약·패널 줄 순서(작성기 도구 줄 스펙 T4) — 컨텍스트가 주의 구간(70%) 이상인 것이 앞, 그 안과 나머지는 받은 순서(채널 멤버 →
 * 세션에 초대한 순). 멘션으로는 바꾸지 않는다(입력 중 흔들림 — T6)
 */
export function orderForPills<T extends { agent: Agent; row: ConversationAgentSettings }>(
  items: readonly T[],
): T[] {
  const warn = (i: T) => contextWarn(i.row);
  return [...items.filter(warn), ...items.filter((i) => !warn(i))];
}

const NO_MENTIONS: ReadonlySet<string> = new Set();

function errorText(e: unknown): string {
  if (e instanceof ApiRequestError) {
    if (e.code === "FORBIDDEN") return RAISE_LOCKED;
    if (e.code === "VALIDATION") return CEILING_REFUSED;
  }
  return SAVE_FAILED;
}

/**
 * 작성기 도구 줄의 에이전트 칸(세션 설정 스펙 S3·5.4, 작성기 칩 스펙 5.4, 도구 줄 스펙 T4·T5) — 그 대화에 든 러너 에이전트(S13)마다 한 줄: 모델·effort·권한 칩과
 * 컨텍스트 게이지.
 * 대화가 있으면 서버 값(`GET …/agent-settings`, 스레드면 컨텍스트 % 만 그 스레드의 것 — S9), 새 세션 창이면 에이전트 시작값에 화면에서
 * 바꾼 값(`pending`)을 얹는다 — 저장하지 않고 첫 글이 싣는다(S11). 러너 에이전트가 없으면(OpenClaw 만) 그리지 않는다
 */
export function AgentSettingsBar({
  channelId,
  conversationId,
  threadRootId,
  mentioned = NO_MENTIONS,
  folded = false,
  pending,
  onPendingChange,
}: {
  channelId: string;
  conversationId: string;
  threadRootId?: string;
  /** 초안이 부르는 에이전트 id(작성기 도구 줄 스펙 T6) */
  mentioned?: ReadonlySet<string>;
  /** 한 줄로 접힌 작성기(좁은 화면) — 남는 폭은 입력의 것이라 단추 폭만 차지한다 */
  folded?: boolean;
  pending?: PendingAgentSettings;
  onPendingChange?: (agentId: string, patch: AgentSettingsPatch) => void;
}) {
  const isNew = conversationId === NEW_CONVERSATION && threadRootId === undefined;
  const members = useMembers(channelId);
  const agents = useAgents();
  const narrow = useIsNarrow();
  const memberRunners = (members.data ?? []).flatMap((m) => {
    if (m.memberType !== "agent") return [];
    const agent = agents.data?.find((a) => a.id === m.memberId);
    return agent && agent.provider === "runner" && agent.archivedAt === null ? [agent] : [];
  });
  // 그 세션에 초대한 러너 에이전트도 한 줄(세션 에이전트 초대 스펙 5.2·5.4) — 새 세션 창에는 초대가 없다
  const invitedRunners = useSessionInvitedAgents(conversationId, { enabled: !isNew }).filter(
    (agent) => agent.provider === "runner" && !memberRunners.some((m) => m.id === agent.id),
  );
  const invitedIds = new Set(invitedRunners.map((a) => a.id));
  const runnerAgents = [...memberRunners, ...invitedRunners];
  // 러너 에이전트가 없는 대화(OpenClaw 만·사람끼리)는 묻지 않는다
  const settings = useAgentSettings(conversationId, threadRootId, { enabled: runnerAgents.length > 0 });
  // 대화가 없는 새 세션 창은 상한을 채널 단위로 받는다 — 대화가 있으면 줄에 실려 온다
  const ceilings = useAgentCeilings(channelId, { enabled: isNew && runnerAgents.length > 0 });
  // 참여자 목록의 ⚙(UI 시안 03) — 이 자리 작성기의 설정을 그 에이전트 줄에 초점을 두고 연다
  const subscribe = useCallback(
    (open: (agentId: string) => void) =>
      onAgentSettingsRequest(
        { channelId, conversationId, ...(threadRootId === undefined ? {} : { threadRootId }) },
        open,
      ),
    [channelId, conversationId, threadRootId],
  );
  const single = useRef<HTMLDivElement>(null);
  // 넓은 화면의 1명만 칩을 펼친다 — 좁은 화면은 1명이어도 단추 하나와 시트(대화 화면 다듬기 스펙 4.3)
  const singleAgent = !narrow && runnerAgents.length === 1 ? runnerAgents[0] : undefined;
  const singleId = singleAgent?.id;
  // 칩을 펼친 자리에는 패널이 없다 — 첫 칩으로 초점만
  useEffect(() => {
    if (singleId === undefined) return;
    return subscribe((agentId) => {
      if (agentId === singleId) single.current?.querySelector<HTMLElement>("button")?.focus();
    });
  }, [subscribe, singleId]);
  if (runnerAgents.length === 0) return null;

  const rowOf = (agent: Agent): ConversationAgentSettings => {
    const saved = settings.data?.find((s) => s.agentId === agent.id);
    if (!isNew && saved) return saved;
    const base = agent.sessionDefaults ?? NO_DEFAULTS;
    const line = ceilings.data?.find((c) => c.agentId === agent.id);
    return {
      agentId: agent.id,
      ...base,
      ...(isNew ? pending?.[agent.id] : {}),
      contextPercent: null,
      ceiling: line?.ceiling ?? null,
      context: null,
      // 새 세션 창은 모델 목록도 채널의 agent-ceilings 로 받는다(작성기 칩 스펙 5.3) — 없으면 고정 목록
      models: line?.models ?? [],
    };
  };

  // 넓은 화면의 1명 — 칩 셋을 도구 줄에 펼친다(작성기 도구 줄 스펙 T2)
  if (singleAgent) {
    const agent = singleAgent;
    return (
      <div
        ref={single}
        className="flex min-w-0 flex-1 text-xs text-muted-foreground"
        data-testid="agent-settings-bar"
      >
        <SettingsLine
          agent={agent}
          invited={invitedIds.has(agent.id)}
          row={rowOf(agent)}
          conversationId={conversationId}
          isNew={isNew}
          inToolbar
          {...(onPendingChange ? { onPendingChange } : {})}
        />
      </div>
    );
  }

  // 2명 이상 — 「⚙ 에이전트 N」 + 주의가 필요한 알약, 누르면 전원 설정 패널(T3·T4, UI 시안 01). 좁은 화면(1명부터)·스레드 작성기는 단추
  // 하나(T5)
  const items: PillItem[] = orderForPills(
    runnerAgents.map((agent) => ({ agent, row: rowOf(agent), invited: invitedIds.has(agent.id) })),
  );
  return (
    <div
      className={cn("flex min-w-0 text-xs text-muted-foreground", folded ? "shrink-0" : "flex-1")}
      data-testid="agent-settings-bar"
    >
      <AgentPills
        items={items}
        mentioned={mentioned}
        compact={narrow || threadRootId !== undefined}
        sheet={narrow}
        folded={folded}
        isNew={isNew}
        subscribe={subscribe}
        renderLine={(item) => (
          <SettingsLine
            agent={item.agent}
            invited={item.invited}
            row={item.row}
            conversationId={conversationId}
            isNew={isNew}
            stacked={narrow && items.length === 1}
            {...(onPendingChange ? { onPendingChange } : {})}
          />
        )}
      />
    </div>
  );
}

function SettingsLine({
  agent,
  invited,
  row,
  conversationId,
  isNew,
  inToolbar = false,
  stacked = false,
  onPendingChange,
}: {
  agent: Agent;
  /** 이 세션에만 초대한 에이전트 — 핸들 옆 「초대됨」 */
  invited: boolean;
  row: ConversationAgentSettings;
  conversationId: string;
  isNew: boolean;
  /** 도구 줄에 바로 펼친 1명 — 핸들·칩을 한 묶음으로, 게이지는 「컨텍스트」를 붙여 보내기 앞(T2) */
  inToolbar?: boolean;
  /** 좁은 화면 시트의 1명 — 견줄 줄이 없으니 열을 맞추는 대신 칩 셋을 세로로 쌓아 가로 스크롤 없이 다 보인다 */
  stacked?: boolean;
  onPendingChange?: (agentId: string, patch: AgentSettingsPatch) => void;
}) {
  const role = useRole();
  const meId = useCachedMe()?.user.id ?? null;
  const connections = useConnectionList();
  const patch = usePatchAgentSettings(conversationId);
  const [error, setError] = useState<string>();
  const owner = agentOwnerOf(agent, connections.data);
  // 상한·모델 목록은 서버가 줄에 싣는다(누구에게나) — 남의 러너는 `GET /runners` 에 없어 member 화면이 모른다(리뷰 건 1)
  const canRaise = roleAtLeast(role, "admin") || (meId !== null && owner === meId);

  async function save(change: AgentSettingsPatch): Promise<boolean> {
    setError(undefined);
    if (isNew) {
      onPendingChange?.(agent.id, change);
      return true;
    }
    try {
      await patch.mutateAsync({ agentId: agent.id, patch: change });
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    }
  }

  const chips = (
    <AgentSettingChips
      handle={agent.handle}
      row={row}
      models={row.models}
      canRaise={canRaise}
      saving={patch.isPending}
      onSave={save}
    />
  );
  const alert = error && (
    <span role="alert" className="text-destructive">
      {error}
    </span>
  );
  const name = (
    <>
      <span
        className="size-2 shrink-0 rounded-full"
        style={{ backgroundColor: agentColorVar(agent.handle) }}
        aria-hidden
      />
      <span className="max-w-32 truncate font-medium text-foreground">@{agent.handle}</span>
      {invited && <span className="rounded-sm bg-muted px-1 text-xs">초대됨</span>}
    </>
  );
  if (inToolbar)
    return (
      // 좁은 화면(390px)에서는 칩이 줄을 바꾼다 — 가로 스크롤이 생기지 않게
      <div
        className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5"
        data-testid={`agent-settings-${agent.handle}`}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1 rounded-2xl bg-muted/60 py-0.5 pr-0.5 pl-2">
          {name}
          {chips}
          {alert}
        </div>
        <span className="ml-auto">
          <ContextGauge percent={row.contextPercent} context={row.context} label />
        </span>
      </div>
    );
  if (stacked)
    return (
      // 시트의 표는 내용 폭만큼 넓어진다(AgentPills `w-max`) — 폭 0 에서 표의 폭까지만 늘려, 긴 모델 이름이 표를 화면 밖으로 밀지 않고 칩
      // 안에서 잘리게 한다. 게이지는 칩 뒤에 둔다 — 시트를 열면 이 줄의 첫 버튼이 초점을 받는다
      <div
        className="col-span-full flex w-0 min-w-full flex-col gap-2"
        data-testid={`agent-settings-${agent.handle}`}
      >
        <span className="flex min-w-0 items-center gap-1.5">{name}</span>
        <div
          className="flex min-w-0 flex-col gap-2 [&_button]:h-11 [&_button]:max-w-full [&_button]:px-3 [&_button>svg:last-child]:ml-auto [&_input]:h-11 [&>button]:w-full [&>span>button]:flex-1 [&>span>button]:justify-start [&>button]:justify-start"
          data-testid="agent-settings-stack"
        >
          {chips}
        </div>
        {alert}
        <span className="flex [&>button]:h-11">
          <ContextGauge percent={row.contextPercent} context={row.context} label />
        </span>
      </div>
    );
  return (
    // 설정 패널의 한 줄 — 상자 없이(contents) 칸 다섯(핸들·모델·노력·권한·컨텍스트)을 패널 grid 에 그대로 내놓아 줄끼리 열이 맞는다
    // (AgentPills PANEL_COLUMNS, 채널 UI·권한 모드 스펙 2장). 오류는 그 아래 한 줄을 다 쓴다
    <div className="contents" data-testid={`agent-settings-${agent.handle}`}>
      <span className="flex min-w-0 items-center gap-1.5">{name}</span>
      {chips}
      <ContextGauge percent={row.contextPercent} context={row.context} />
      {alert && <span className="col-span-full">{alert}</span>}
    </div>
  );
}
