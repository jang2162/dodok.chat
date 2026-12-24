import { Button, Radio, RadioGroup } from "@develma/ui";
import type { Agent } from "@dodok/shared";
import { useId, useState } from "react";
import { ApiRequestError } from "@/api/http";
import { useAdapterStatus } from "@/api/queries";

import { useMoveAgentGateway } from "./mutations";
import { AppDialog, DialogActions } from "@/ui/app-dialog";

/** 옮기기 실패 — 서버 문구 대신 고정 문구. 그 밖(네트워크·5xx·403)은 전역 토스트가 알린다 */
function moveErrorText(e: unknown): string | undefined {
  if (!(e instanceof ApiRequestError)) return undefined;
  if (e.code === "CONFLICT") return "옮길 Gateway 에 같은 id 의 에이전트가 이미 있습니다";
  if (e.code === "VALIDATION") return "그 Gateway 를 찾지 못했습니다 — 다시 고르세요";
  return undefined;
}

/**
 * 「Gateway 옮기기」 버튼과 대화상자(멀티 Gateway 스펙 「에이전트 API」·「웹」 절 — admin 이상, 또는 두 Gateway 가 다 자기 것인 member: 연결 탭
 * 통합 스펙 5.2) — 지금 Gateway 를 뺀 Gateway 가운데 하나를 고른다. `allowed` 를 주면 그것이 참인 Gateway 만(member 의 자기 Gateway).
 * Gateway 목록은 어댑터 상태(연결 점과 같은 캐시)에서. 옮기면 응답의 에이전트로 목록 캐시를 고친다(mutations). 옮기는 중엔 닫지 않는다
 */
export function MoveGatewayDialog({
  agent,
  allowed = () => true,
}: {
  agent: Agent;
  allowed?: (gatewayId: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string>();
  const move = useMoveAgentGateway();
  const fieldId = useId();
  const adapter = useAdapterStatus().data;
  const targets = (adapter?.provider === "openclaw" ? adapter.gateways : []).filter(
    (g) => g.id !== agent.gateway?.id && allowed(g.id),
  );
  const target = targets.some((g) => g.id === picked) ? picked : targets[0]?.id;
  const handle = `@${agent.handle}`;
  const error = move.isError ? moveErrorText(move.error) : undefined;

  function change(next: boolean) {
    if (!next && move.isPending) return;
    if (next) {
      setPicked(undefined);
      move.reset();
    }
    setOpen(next);
  }

  return (
    <AppDialog
      open={open}
      onOpenChange={change}
      trigger={
        <Button size="sm" color="neutral" aria-label={`${handle} Gateway 옮기기`}>
          Gateway 옮기기
        </Button>
      }
      title="Gateway 옮기기"
      busy={move.isPending}
    >
      {targets.length === 0 ? (
        <p className="text-sm text-ui-muted">옮길 다른 Gateway 가 없습니다.</p>
      ) : (
        <fieldset className="grid gap-2" disabled={move.isPending}>
          <legend className="mb-1 text-sm font-medium">옮길 Gateway</legend>
          <RadioGroup value={target ?? ""} onChange={setPicked}>
            {targets.map((g) => (
              <Radio key={g.id} value={g.id}>
                {g.name}
                {!g.enabled && <span className="text-ui-muted"> (꺼짐)</span>}
              </Radio>
            ))}
          </RadioGroup>
        </fieldset>
      )}
      {error && (
        <p role="alert" className="text-sm text-ui-danger-text">
          {error}
        </p>
      )}
      <DialogActions>
        <Button color="neutral" disabled={move.isPending} onClick={() => change(false)}>
          취소
        </Button>
        {target !== undefined && (
          <Button
            disabled={move.isPending}
            onClick={() =>
              move.mutate({ id: agent.id, gatewayId: target }, { onSuccess: () => setOpen(false) })
            }
          >
            {move.isPending ? "옮기는 중…" : "옮기기"}
          </Button>
        )}
      </DialogActions>
    </AppDialog>
  );
}
