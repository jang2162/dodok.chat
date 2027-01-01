import type {
  Approval,
  ApprovalDecision,
  ChannelSubscribeResult,
  ClientToServerEvents,
  ComponentInteract,
  SurfaceAction,
  RunEventsReplayResult,
  RunState,
  ServerToClientEvents,
  WireClientFeature,
} from "@dodok/shared";
import type { Server, Socket } from "socket.io";

/** 인증 미들웨어가 채운다. 쿠키와 토큰의 원문은 소켓에 두지 않는다 */
export type WireSocketData = {
  userId: string;
  sessionId: string;
  /**
   * 그 세션이 어디 있는가. `login` 은 core 의 세션, `old` 는 배포하는 순간 열려 있던 탭이 옛 쿠키로 다시 붙은 것, `script` 는 옛 로컬
   * 토큰으로 받은 값이다. 뒤의 둘은 `public.session` 의 줄이다
   */
  via: "login" | "old" | "script";
  /** 핸드셰이크 auth.features 중 서버가 아는 것 — 알리지 않은(옛) 클라이언트는 빈 집합 */
  features: ReadonlySet<WireClientFeature>;
};

/** 기본 네임스페이스 wire 서버(계약 스펙 7장). 서버 간 이벤트는 없다(단일 프로세스). */
export type WireServer = Server<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  WireSocketData
>;
export type WireSocket = Socket<
  ClientToServerEvents,
  ServerToClientEvents,
  Record<string, never>,
  WireSocketData
>;

/** wire 가 런에 대해 부르는 면. 태스크 9 가 오케스트레이터·상호작용 서비스로 구현한다. */
export type RunsFacade = {
  /** 채널의 종료되지 않은 런 */
  activeRuns(channelId: string): Promise<RunState[]>;
  /** 채널의 아직 살아 있는 승인(만료 시각이 지난 것은 뺀다) — 구독 ack */
  pendingApprovals(channelId: string): Promise<Approval[]>;
  /** 승인 카드의 버튼 — 설계 4.4 의 검사를 통과할 때만 Gateway 로 나간다 */
  resolveApproval(input: { approvalId: string; decision: ApprovalDecision; userId: string }): Promise<void>;
  /** 런이 남의 DM 에 있으면 abort·replay 둘 다 없는 런과 같은 NOT_FOUND(auth/channel-access.ts) */
  abort(runId: string, userId: string): Promise<void>;
  /** 채널 구독 결과의 백그라운드 작업 — 그 채널 대화들의 지금 값 */
  backgroundTasks(channelId: string): ChannelSubscribeResult["tasks"];
  /** 「종료」 — 그 런이 띄운 백그라운드 작업 하나. 권한은 abort 와 같다(남의 DM 의 런은 NOT_FOUND) */
  stopTask(runId: string, taskId: string, userId: string): Promise<void>;
  /** attributed — 소속 칸(subagentRunId)이 붙은 이벤트도 싣는다(그 소켓이 subagentAttribution 을 알렸을 때) */
  replay(
    runId: string,
    afterSeq: number,
    userId: string,
    attributed?: boolean,
  ): Promise<RunEventsReplayResult>;
  interact(input: ComponentInteract & { userId: string }): Promise<{ interactionId: string }>;
  /** A2UI 카드의 버튼(surfaces/action.ts) */
  pressSurface(input: SurfaceAction & { userId: string }): Promise<{ interactionId: string }>;
};
