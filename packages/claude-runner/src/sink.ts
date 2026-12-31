import {
  mapExpressStrings,
  RUNNER_SHUTDOWN_STOP_REASON,
  type ErrorCode,
  type OutboundSurface,
  type RunEventBody,
  type RunnerApprovalRequested,
  type RunnerApprovalResolve,
  type RunnerControlCall,
  type RunnerModelEntry,
  type RunnerOutboundAck,
  type RunnerOutboundPost,
  type RunnerRunFinal,
  type RunnerSurfaceAck,
} from "@dodok/shared";
import type { AttachmentsHttp } from "./attachments-http";
import type { ControlCallOutcome } from "./control-tools";
import type { SessionFiles } from "./inbound-files";
import { createPathMasker, type PathMasker, workdirRoots } from "./mask";

// 런이 서버로 내보내는 한 자리(러너 일반화 스펙 4장 RunSink). 호스트 경로 가림은 여기서 정한다 — 가리는 뿌리(작업 디렉터리의
// 설정 경로와 realpath)는 workdirMasker 하나가 짓고, 드라이버는 스트리밍 꼬리 쥐기·카드 길이 검사처럼 구조를 아는 자리에서
// sink.mask 를 쓴다. 그와 별도로 sink 는 run.event·run.final·run.error·outbound.post 의 글 칸을 내보내기 직전에 한 번 더
// 가린다 — 가림은 두 번 해도 같은 글이라(가린 글에는 작업 디렉터리·절대 경로가 남지 않는다) 드라이버가 빠뜨린 칸의 그물이다.
// 보지 않는 것: control.call 인자(채널 프롬프트 등 사람이 시킨 글이다), 이미지·파일 바이트, approval.requested 의 summary·args —
// 드라이버가 sink.mask 로 가린 뒤 가운데를 줄인 글이라 다시 가리면 멱등이 깨진다: 생략 표시(끝이 공백) 뒤 상대 경로의
// `/…` 가 절대 경로로 보여 꼬리가 「작업 디렉터리 밖」 표지로 숨거나, 요약이 400자를 넘어 승인 프레임이 버려진다(태스크 2 리뷰 H1)

const ERROR_MESSAGE_MAX = 2000;

/** interrupt 로 끝난 런의 final — 어댑터가 메시지 없는 중지로 닫는다(판정 R1) */
export const ABORTED_STOP_REASON = "aborted";

/**
 * 중지로 끝난 런 — 메시지 없는 final(조율자 판정 R1). 러너는 수명 이벤트를 run.event 로 내지 않는다.
 * reason 은 중지 signal 의 reason — 러너를 끄느라 멈췄으면 stopReason 이 runner_shutdown 이다
 */
export function abortedFinal(
  costKind: RunnerRunFinal["costKind"] = "subscription_estimate",
  reason?: unknown,
): Omit<RunnerRunFinal, "runId"> {
  return { text: "", stopReason: abortStopReason(reason), costKind };
}

export function abortStopReason(reason: unknown): string {
  return reason === RUNNER_SHUTDOWN_STOP_REASON ? RUNNER_SHUTDOWN_STOP_REASON : ABORTED_STOP_REASON;
}

export type ApprovalOutcome = Pick<RunnerApprovalResolve, "decision" | "reason">;

/** 작업 디렉터리 경로를 가리는 함수 — 이 런의 sink 와 드라이버의 요약(승인 카드)이 같은 뿌리를 쓴다 */
export const workdirMasker = (
  workdir: string,
  allowOutsideWorkdir = false,
  files?: SessionFiles,
): PathMasker =>
  createPathMasker(workdirRoots(workdir), {
    showOutside: allowOutsideWorkdir,
    ...(files === undefined ? {} : { files: files.dir }),
  });

/** run.* 프레임을 내보내는 길 — 연결이 연결 세대에 묶어 만든다 */
export type RunEmitter = {
  event(event: RunEventBody): void;
  final(final: Omit<RunnerRunFinal, "runId">): void;
  error(code: ErrorCode, message: string): void;
  /** 프로그램이 스스로 지은 세션 id(run.session) — serverSessionIds 가 없는 드라이버만 */
  session(providerSessionId: string, replaces?: string): void;
  /** 이 실행이 실제로 쓰는 모델 — 첫 글보다 먼저 알린다. 「기본」이 바뀌는 드라이버만 */
  model?(model: string, label: string): void;
  /** 지금 다시 본 「기본」(목록의 default 줄) — 화면이 쥔 이름을 고친다 */
  defaultModel?(row: RunnerModelEntry | undefined): void;
};

/** 런이 서버와 주고받는 길 — 연결이 연결 세대에 묶어 만든다(끊긴 연결의 런은 새 연결로 보내지 않는다) */
export type RunBridge = {
  http: AttachmentsHttp;
  /** 서버가 문서 도구를 받는다(hello 결과의 기능 documents) */
  documents: boolean;
  /** 서버가 앞서 온 첨부를 읽는 도구를 받는다(기능 attachmentRead) */
  attachmentRead: boolean;
  /** 서버가 현황판 도구를 받는다(기능 board) */
  board: boolean;
  boardSelfAdd: boolean;
  /** 서버가 카드 도구를 받는다(기능 a2ui) */
  a2ui: boolean;
  /** 카드에 입력 칸도 받는다(기능 a2uiForms) */
  a2uiForms: boolean;
  /** 표, 이미지, 파일도 받는다(기능 a2uiMedia) */
  a2uiMedia: boolean;
  /** 차트도 받는다(기능 a2uiCharts) */
  a2uiCharts: boolean;
  post(message: RunnerOutboundPost): Promise<RunnerOutboundAck>;
  /** 보낸 카드를 고친다 */
  updateSurface(update: OutboundSurface): Promise<RunnerSurfaceAck>;
  /** 제어 도구 호출 — 던지지 않는다. 보낸 뒤 답을 못 받으면 unknown(서버가 실행했을 수 있다) */
  control(call: RunnerControlCall): Promise<ControlCallOutcome>;
  requestApproval(request: RunnerApprovalRequested): void;
  withdrawApproval(providerApprovalId: string): void;
  /** approval.resolve 가 오면 풀리고 signal 이 끊기면 거절된다 */
  waitDecision(providerApprovalId: string, signal: AbortSignal): Promise<ApprovalOutcome>;
};

export type RunSink = Required<RunEmitter> &
  RunBridge & {
    /** 이 런의 작업 디렉터리 가림 */
    mask: PathMasker;
  };

function maskEvent(event: RunEventBody, mask: PathMasker): RunEventBody | undefined {
  switch (event.type) {
    case "TEXT_MESSAGE_CONTENT":
    case "REASONING_MESSAGE_CONTENT": {
      const delta = mask(event.delta);
      return delta ? { ...event, delta } : undefined;
    }
    case "TOOL_CALL_ARGS":
      return { ...event, delta: mask.json(event.delta) };
    case "TOOL_CALL_RESULT":
      return { ...event, content: mask(event.content) };
    default:
      return event;
  }
}

export function createRunSink(o: {
  workdir: string;
  /** 이 런의 에이전트가 「작업 디렉터리 밖 접근 허용」을 켰다 — 밖 경로를 가리지 않는다 */
  allowOutsideWorkdir?: boolean;
  files?: SessionFiles;
  emit: RunEmitter;
  bridge: RunBridge;
}): RunSink {
  const mask = workdirMasker(o.workdir, o.allowOutsideWorkdir, o.files);
  const { emit, bridge } = o;
  return {
    mask,
    http: bridge.http,
    documents: bridge.documents,
    attachmentRead: bridge.attachmentRead,
    board: bridge.board,
    boardSelfAdd: bridge.boardSelfAdd,
    a2ui: bridge.a2ui,
    a2uiForms: bridge.a2uiForms,
    a2uiMedia: bridge.a2uiMedia,
    a2uiCharts: bridge.a2uiCharts,
    event(event) {
      const masked = maskEvent(event, mask);
      if (masked) emit.event(masked);
    },
    final(final) {
      emit.final({ ...final, text: mask(final.text) });
    },
    error(code, message) {
      emit.error(code, mask(message).slice(0, ERROR_MESSAGE_MAX));
    },
    session: (id, replaces) => emit.session(id, replaces),
    model: (model, label) => emit.model?.(model, label),
    defaultModel: (row) => emit.defaultModel?.(row),
    post(message) {
      return bridge.post({
        ...message,
        text: mask(message.text),
        ...(message.components === undefined
          ? {}
          : { components: mask.value(message.components) as RunnerOutboundPost["components"] }),
        ...(message.surface === undefined
          ? {}
          : { surface: { ...message.surface, code: mapExpressStrings(message.surface.code, mask) } }),
      });
    },
    updateSurface: (update) =>
      bridge.updateSurface({ ...update, code: mapExpressStrings(update.code, mask) }),
    control: (call) => bridge.control(call),
    requestApproval: (request) => bridge.requestApproval(request),
    withdrawApproval: (id) => bridge.withdrawApproval(id),
    waitDecision: (id, signal) => bridge.waitDecision(id, signal),
  };
}
