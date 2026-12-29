import { josa } from "@/lib/josa";
import type { Agent, DmReadOnlyReason, ErrorCode, Message } from "@dodok/shared";
import { type QueryClient, QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useState } from "react";
import { toast } from "@/ui/toast";
import { emitAck, useWireStatus, WireAckError, type WireSocket } from "@/realtime/wire";
import { AGENT_ARCHIVED_TEXT, CHANNEL_ARCHIVED_TEXT, CONVERSATION_CLOSED_TEXT } from "@/api/formErrors";
import { qk } from "@/api/queries";
import { refreshArchivedChannel, useChannelArchived } from "@/features/channels/archived";
import { useDmView } from "@/features/dms/context";
import { invalidateDms } from "@/features/dms/queries";
import { useConversationClosed } from "@/features/conversations/closed";
import { RATE_LIMITED_TEXT } from "@/features/messages/rateLimited";
import { useWire } from "@/realtime/WireProvider";
import { DISABLED_REASON_TEXT } from "./state";

/**
 * component.interact ack 오류(스펙 6장). wire 오류는 REST 전역 토스트 밖이라 여기서 알린다.
 * 버튼·셀렉트·모달이 함께 쓰므로 「버튼」이 아니라 「항목」이라 부른다(비활성 사유 `DISABLED_REASON_TEXT` 와 같은 말)
 */
const ERR: Partial<Record<ErrorCode, string>> = {
  EXPIRED: "만료된 항목입니다",
  CONSUMED: "이미 처리된 항목입니다",
  FORBIDDEN: "이 항목을 사용할 권한이 없습니다",
  VALIDATION: "처리할 수 없는 요청입니다",
  TIMEOUT: "서버 응답이 없습니다",
  // 「다시 실행」이 런 한도에 걸린 것 — 버튼은 소비되지 않아 한도가 풀리면 다시 누른다(채널에는 한도 시스템 메시지가 따로 뜬다)
  RUN_LIMIT: "오늘 실행 한도를 초과했습니다. 한도가 초기화되면 다시 시도하세요.",
  // 「다시 실행」의 에이전트가 삭제(보관)됨 — 버튼은 소비되지 않는다(스펙 「오류」 절)
  AGENT_ARCHIVED: AGENT_ARCHIVED_TEXT,
  // 카드의 채널이 보관됨 — 저장·소비 전에 거절하므로 보관 해제 뒤 다시 누른다(채널 보관 스펙 「오류」 장)
  CHANNEL_ARCHIVED: CHANNEL_ARCHIVED_TEXT,
  // 카드의 세션이 닫힘 — 다시 열면 다시 누른다(태스크 5 리뷰가 넘긴 ①)
  CONVERSATION_CLOSED: CONVERSATION_CLOSED_TEXT,
  RATE_LIMITED: RATE_LIMITED_TEXT,
};

/** ack 이 WireAckError 가 아닌 것으로 깨졌을 때(ack 모양이 계약과 다름) */
const UNKNOWN_TEXT = "요청을 처리하지 못했습니다";

/** ack 오류 코드 → 화면 문구(ERR 표 한 곳). 표에 없는 코드는 서버 문구 */
export function interactErrorText(code: ErrorCode, serverMessage: string): string {
  return ERR[code] ?? serverMessage;
}

/**
 * `send` 의 결과 — 거부하지 않고 이것으로 성공·실패를 가른다.
 * 성공의 `interactionId` 는 ack 이 돌려준 상호작용 id(= 결과 줄의 `MessageInteraction.id`). ack 모양이 깨져 없으면 빠진다.
 * `DISCONNECTED` 는 소켓이나 components.id 가 없어 보내지 않은 것. `details` 는 서버 ApiError.details 그대로
 * (`VALIDATION` 의 `issues` 등, wire 에서 온 외부 입력이라 쓰는 쪽이 Zod 로 파싱한다)
 */
export type SendResult =
  | { ok: true; interactionId?: string }
  | { ok: false; code: ErrorCode | "DISCONNECTED"; text: string; details?: Record<string, unknown> };
type SendFailure = Extract<SendResult, { ok: false }>;

export type SendOptions = {
  blockId?: string;
  /** 실패를 `text` 로 토스트한다(기본 true) — 함수면 코드마다 정한다. 모달은 끄고 대화상자 안에 보인다(스펙 6장) */
  toast?: boolean | ((code: SendFailure["code"]) => boolean);
  /**
   * 성공하면 그 결과 줄로 초점을 건다(기본 true, 스펙 5.7). 모달은 끄고 대화상자가 **닫힌 뒤에** `focusResult` 로 건다 —
   * 열린 채 옮기면 초점 가둠 가 닫으면서 트리거로 되돌려 먹힌다
   */
  focus?: boolean;
};

export type Interact = {
  /** 응답을 기다리는 아이템 id 들 */
  busy: ReadonlySet<string>;
  /** 거부하지 않는다 — 결과로 가르고, 실패는 기본으로 토스트도 한다. 소켓·components.id 가 없으면 아무것도 보내지 않는다 */
  send(itemId: string, values: Record<string, unknown>, opts?: SendOptions): Promise<SendResult>;
  connected: boolean;
  hasSocket: boolean;
  /** 카드가 있는 채널이 보관됐다(채널 화면의 `ChannelArchivedContext`) — 모든 항목이 비활성 */
  archived: boolean;
  /** 카드가 있는 세션이 닫혔다(세션 화면의 `ConversationClosedContext`) — 모든 항목이 비활성 */
  closed: boolean;
  /** 카드가 있는 DM 이 읽기 전용이면 그 사유(채널 화면의 `DmViewContext`) — 모든 항목이 비활성. 채널·쓸 수 있는 DM 이면 null */
  dmReadOnly: DmReadOnlyReason | null;
  /**
   * 초점을 옮길 결과 줄 — **내가 보내 성공한** 상호작용의 id(ack 의 interactionId). 카드가 그 줄을 그리면 옮기고 `focusDone`.
   * 다른 사람이 보낸 것·만료는 이 id 가 아니라 초점을 뺏지 않는다
   */
  focusId: string | undefined;
  /** 이 상호작용의 결과 줄로 초점을 건다 — 모달이 닫힌 뒤에 부른다 */
  focusResult(interactionId: string): void;
  /** 결과 줄로 옮겼다 — 표식을 내린다 */
  focusDone(): void;
};

/**
 * 그룹 DM 관문(사람 간 DM 스펙 6.3)이 막은 누름 — FORBIDDEN 에 막은 에이전트(`details.agentId`)가 실리고 message 는 서버의 사유 문구다.
 * 라우터의 시스템 메시지와 같은 꼴로 말한다. 에이전트를 캐시에서 못 찾으면 null(일반 FORBIDDEN 문구)
 */
function blockedText(e: WireAckError, qc: QueryClient | undefined): string | null {
  if (e.code !== "FORBIDDEN" || typeof e.details?.agentId !== "string") return null;
  const agent = qc?.getQueryData<Agent[]>(qk.agents)?.find((a) => a.id === e.details?.agentId);
  return agent ? `@${agent.handle}${josa(agent.handle, "이", "가")} 답하지 않았습니다. ${e.message}` : null;
}

function failureOf(e: unknown, qc: QueryClient | undefined): SendFailure {
  if (!(e instanceof WireAckError)) return { ok: false, code: "INTERNAL", text: UNKNOWN_TEXT };
  return {
    ok: false,
    code: e.code,
    text: blockedText(e, qc) ?? interactErrorText(e.code, e.message),
    ...(e.details ? { details: e.details } : {}),
  };
}

/** 상호작용 하나를 보내고 ack 을 기다린다 — 카드의 종류마다 이벤트가 다르다 */
export type EmitInteraction = (
  socket: WireSocket,
  itemId: string,
  values: Record<string, unknown>,
  opts: SendOptions,
) => Promise<{ interactionId: string }>;

/** 카드 하나의 `component.interact` 래퍼 — 버튼·셀렉트·모달이 함께 쓴다 */
export function useInteract(message: Message): Interact {
  const componentId = message.components?.id;
  return useCardSend(
    message,
    componentId === undefined || componentId === ""
      ? undefined
      : (socket, itemId, values, opts) =>
          emitAck(socket, "component.interact", {
            messageId: message.id,
            componentId,
            ...(opts.blockId ? { blockId: opts.blockId } : {}),
            itemId,
            values,
          }),
  );
}

/**
 * 카드에서 보내기 — 전송 중 표시, 잠금에 드는 채널·세션·연결의 상태, 오류 알림, 결과 줄로의 초점. components v1 과 A2UI 카드가 함께 쓴다.
 * `emit` 이 없으면(카드에 아직 id 가 없다) 보내지 않는다. 소비 상태는 서버의 `message.updated` 로 바뀌고, 여기서는 응답을 기다리는 동안의 전송 중 표시만 든다
 */
export function useCardSend(message: Message, emit: EmitInteraction | undefined): Interact {
  const { socket } = useWire();
  const connected = useWireStatus((s) => s.status === "connected");
  const archived = useChannelArchived();
  const closed = useConversationClosed();
  // 반응 칩(`ReactionChips`)이 반응을 잠그는 것과 같은 판정 — DM 목록을 아직 못 받았으면 null(잠그지 않는다)
  const dmReadOnly = useDmView()?.readOnly ?? null;
  // 채널 화면 밖(카드만 그리는 테스트)에는 QueryClient 가 없다 — 그때는 409 뒤 채널을 다시 받지 않는다
  const qc = useContext(QueryClientContext);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [focusId, setFocusId] = useState<string>();
  const focusDone = useCallback(() => setFocusId(undefined), []);

  async function send(
    itemId: string,
    values: Record<string, unknown>,
    opts: SendOptions = {},
  ): Promise<SendResult> {
    const fail = (r: SendFailure) => {
      const notify = typeof opts.toast === "function" ? opts.toast(r.code) : opts.toast !== false;
      if (r.code === "CHANNEL_ARCHIVED") {
        // 이 탭이 보관을 아직 모른다 — 채널을 다시 받으면 카드가 「보관된 채널입니다」로 잠긴다. 여러 카드를 눌러도 토스트는 하나
        if (qc) refreshArchivedChannel(qc, message.channelId);
        if (notify) toast.error(r.text, { id: "channel-archived" });
        return r;
      }
      if (r.code === "CONVERSATION_CLOSED") {
        // 이 탭이 닫힘을 아직 모른다 — 세션을 다시 받으면 카드가 「닫힌 세션입니다」로 잠긴다
        if (qc) void qc.invalidateQueries({ queryKey: qk.conversation(message.conversationId), exact: true });
        if (notify) toast.error(r.text, { id: "conversation-closed" });
        return r;
      }
      // 읽기 전용 DM(에이전트 DM 계획 Review Focus 4) — 사유는 서버 문구, DM 목록을 다시 받으면 작성기 자리가 사유 줄로 바뀐다
      if (r.code === "DM_READ_ONLY" && qc) void invalidateDms(qc);
      if (notify) toast.error(r.text);
      return r;
    };
    if (!socket || !emit) {
      return fail({ ok: false, code: "DISCONNECTED", text: DISABLED_REASON_TEXT.disconnected });
    }
    setBusy((s) => new Set(s).add(itemId));
    try {
      const data = await emit(socket, itemId, values, opts);
      // ack 모양이 깨져 id 가 없어도 보낸 것은 성공이다 — 초점만 못 건다
      const interactionId = typeof data?.interactionId === "string" ? data.interactionId : undefined;
      if (!interactionId) return { ok: true };
      // 보낸 itemId 가 아니라 이 상호작용의 id 를 기억한다 — 재사용 카드에서 같은 itemId 의 다른 사람 줄·내 옛 줄과 섞이지 않는다
      if (opts.focus !== false) setFocusId(interactionId);
      return { ok: true, interactionId };
    } catch (e: unknown) {
      return fail(failureOf(e, qc));
    } finally {
      setBusy((s) => {
        const next = new Set(s);
        next.delete(itemId);
        return next;
      });
    }
  }

  return {
    busy,
    send,
    connected,
    hasSocket: socket !== undefined,
    archived,
    closed,
    dmReadOnly,
    focusId,
    focusResult: setFocusId,
    focusDone,
  };
}
