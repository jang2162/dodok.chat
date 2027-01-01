import type { Approval, ApprovalDecision, ApprovalKind } from "@dodok/shared";
import { useQueryClient } from "@tanstack/react-query";
import { meQuery } from "@/api/queries";
import { emitAck, useWireStatus, WireAckError } from "@/realtime/wire";
import { useWire } from "@/realtime/WireProvider";
import { useApprovalStore } from "./approvalStore";

/**
 * `approval.resolve` ack 실패 문구(설계 4.4 표·5.3). wire 오류는 REST 전역 토스트 밖이라 부르는 쪽이 보인다.
 * `CONFLICT`·`ADAPTER_UNAVAILABLE` 뒤에도 행은 `pending` 으로 남아 다시 누를 수 있다(p2-t5 보고서 1).
 * 도구 승인(`tool`)은 러너에서 온다 — 연결이 없다는 말도 러너로(러너 계획 판정 P6)
 */
export function resolveErrorMessage(e: unknown, kind?: ApprovalKind): string {
  if (!(e instanceof WireAckError)) return "승인을 처리하지 못했습니다";
  switch (e.code) {
    case "CONFLICT":
      return "이미 처리되었거나 만료되었습니다";
    case "VALIDATION":
      return "이 승인에서 선택할 수 없는 항목입니다";
    case "FORBIDDEN":
      return kind === "dodok_control" ? "요청한 사람만 결정할 수 있습니다" : "권한이 없습니다";
    case "ADAPTER_UNAVAILABLE":
      return kind === "tool" ? "러너에 연결되지 않았습니다" : "Gateway에 연결되지 않았습니다";
    case "NOT_FOUND":
      return "승인 요청을 찾을 수 없습니다";
    case "TIMEOUT":
      return "서버 응답이 없어 승인을 처리하지 못했습니다";
    default:
      return `승인을 처리하지 못했습니다 (${e.code})`;
  }
}

/**
 * 승인에 답하는 한 길 — 대화의 카드와 홈이 함께 쓴다. 누른 것을 스토어에 적어 두 자리의 버튼을 함께 잠그고, 성공해도 풀지 않는다 — 서버가
 * 보낸 확정이 푼다. 실패하면 풀고, 까닭을 적은 `Error` 로 거절한다. 권한은 서버가 누를 때마다 다시 본다
 */
export function useResolveApproval() {
  const { socket } = useWire();
  const qc = useQueryClient();
  const connected = useWireStatus((s) => s.status === "connected");
  const resolve = async (approval: Approval, decision: ApprovalDecision): Promise<void> => {
    if (!socket) return;
    const { apply, setSending } = useApprovalStore.getState();
    // 구독하지 않은 대화의 승인은 스토어에 없을 수 있다 — 잠글 자리를 만든다
    apply(approval);
    setSending(approval.id, decision);
    try {
      await emitAck(socket, "approval.resolve", { approvalId: approval.id, decision });
    } catch (e) {
      // 역할이 내려갔다 — me 를 다시 받아 버튼을 거둔다(REST 403 의 전역 처리와 같은 규칙, app/queryClient)
      if (e instanceof WireAckError && e.code === "FORBIDDEN")
        void qc.fetchQuery({ ...meQuery, staleTime: 0 }).catch(() => undefined);
      setSending(approval.id, undefined);
      throw new Error(resolveErrorMessage(e, approval.kind));
    }
  };
  return { ready: socket !== undefined && connected, resolve };
}
