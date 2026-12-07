import type { RunnerSummary } from "@dodok/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { RotateCwIcon } from "lucide-react";
import { toast } from "sonner";
import { ApiRequestError, api } from "@/api/http";
import { qk } from "@/api/queries";
import { Button } from "@/ui/button";

// 러너 다시 시작(러너 다시 시작 스펙 4.4) — 러너 상세 머리 아래. 확인 없이 보낸다(되돌릴 수 없는 일이 아니다). 서버는 러너가 설정을 검사하고
// 새 프로세스로 다시 붙을 때까지(길면 1분 남짓) 답하지 않는다 — 그동안 「다시 시작하는 중…」, 성공이면 토스트, 실패면 받은 글을 그 자리에

export const RESTARTED_TEXT = "다시 시작했습니다";
export const RESTART_UNSUPPORTED_TEXT = "러너를 업데이트하면 쓸 수 있어요";

/**
 * 409(거절·같은 프로세스로 다시 붙음)·504(다시 붙지 않음)는 서버가 이 화면에 맞춘 한국어 글을 싣는다. 503 의 글은 영어(어댑터의
 * 「runner is not connected」 등)라 고정 문구로, 네트워크·그 밖도 고정 문구
 */
function restartError(error: unknown): string {
  if (error instanceof ApiRequestError && (error.status === 409 || error.status === 504))
    return error.message;
  if (error instanceof ApiRequestError && error.status === 503) return "러너가 연결되어 있지 않습니다";
  return "다시 시작하지 못했습니다 — 잠시 뒤 다시 시도하세요";
}

export function RunnerRestart({ runner }: { runner: RunnerSummary }) {
  const qc = useQueryClient();
  const start = useMutation({
    mutationFn: () => api<{ ok: true }>("POST", `/runners/${runner.id}/restart`),
    onSuccess: () => toast.success(RESTARTED_TEXT),
    onSettled: () => qc.invalidateQueries({ queryKey: qk.runners() }),
  });
  // 옛 서버는 restart 를 싣지 않는다 — 단추를 두지 않는다
  if (runner.revoked || runner.restart === undefined) return null;
  const unsupported = runner.connected && runner.restart === "unsupported";
  return (
    <div aria-label="러너 다시 시작" role="group" className="flex flex-col gap-1.5 text-sm">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!runner.connected || runner.restart !== "on" || start.isPending}
          onClick={() => start.mutate()}
        >
          <RotateCwIcon />
          {start.isPending ? "다시 시작하는 중…" : "다시 시작"}
        </Button>
        {unsupported && <span className="text-muted-foreground">{RESTART_UNSUPPORTED_TEXT}</span>}
      </p>
      {start.isError && (
        <p role="alert" className="font-medium text-destructive">
          {restartError(start.error)}
        </p>
      )}
    </div>
  );
}
