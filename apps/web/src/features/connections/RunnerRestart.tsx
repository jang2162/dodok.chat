import type { RunnerSummary } from "@dodok/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { RotateCwIcon } from "lucide-react";
import { toast } from "sonner";
import { ApiRequestError, api } from "@/api/http";
import { qk } from "@/api/queries";
import { Button } from "@/ui/button";

// 러너 다시 시작(러너 다시 시작 스펙 4.4) — 러너 상세 머리 아래. 확인 없이 보낸다(되돌릴 수 없는 일이 아니다). 러너가 설정 파일을 검사하고
// 답할 때까지 「다시 시작하는 중…」, 받아들여지면 토스트, 거절이면 받은 글을 그 자리에

export const RESTARTED_TEXT = "다시 시작했습니다 — 곧 다시 붙습니다";
export const RESTART_UNSUPPORTED_TEXT = "러너를 업데이트하면 쓸 수 있어요";

/** 서버가 이 화면에 맞춰 한국어 문구를 싣는다(409·503). 네트워크·그 밖은 고정 문구 */
function restartError(error: unknown): string {
  if (error instanceof ApiRequestError && (error.status === 409 || error.status === 503))
    return error.message;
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
