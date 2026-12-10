import type { Message, MessageDelegation } from "@dodok/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { api } from "@/api/http";
import { useNowTick } from "@/hooks/useNowTick";
import { patchTimeline, updateThread } from "@/realtime/timelineCache";
import { Button } from "@/ui/button";
import type { Timeline } from "./timeline";

const MINUTE_MS = 60_000;

/** 모으는 중의 남은 시간 — 1분 미만(마감이 지났는데 서버가 아직 닫지 않은 때 포함)은 「곧 마감」 */
function remaining(deadline: string, now: number): string {
  const minutes = Math.floor((Date.parse(deadline) - now) / MINUTE_MS);
  return minutes < 1 ? "곧 마감" : `${minutes}분 남음`;
}

/** 마감 없는 위임의 경과 시간(서브세션 스펙 「시간 초과」) — 위임 글을 쓴 때부터. 1분 미만은 「방금 시작」 */
function elapsed(startedAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(startedAt)) / MINUTE_MS);
  return minutes < 1 ? "방금 시작" : `${minutes}분째`;
}

function label(delegation: MessageDelegation, handle: string, now: number, startedAt?: string): string {
  const counts = `모으는 중 ${delegation.finished}/${delegation.total}`;
  switch (delegation.status) {
    case "gathering":
      // 마감이 없는 위임(채널 정책에 모아 받기 시간이 없다)은 남은 시간 대신 경과 시간
      return delegation.deadline !== undefined
        ? `${counts} · ${remaining(delegation.deadline, now)}`
        : startedAt === undefined
          ? counts
          : `${counts} · ${elapsed(startedAt, now)}`;
    case "summarizing":
      // 사람이 「지금까지로 정리」로 깨웠으면 일부만 끝났을 수 있다 — 「모두 끝남」이라고 말하지 않는다
      return `${delegation.gatheredByPerson ? "사람이 정리함" : delegation.timedOut ? "시간 초과" : "모두 끝남"} · @${handle} 정리 중`;
    case "done":
      return delegation.gatheredByPerson ? "사람이 정리함 · 정리 완료" : "정리 완료";
    case "failed":
      return "정리 실패";
    case "stopped":
      return "중지됨 — 정리하지 않음";
    case "no_delegator":
      return "정리할 에이전트가 없어 끝남";
    case "wake_blocked":
      return "한도에 막혀 정리하지 못함";
  }
}

type DelegationMessage = Pick<Message, "id" | "channelId" | "conversationId" | "threadRootId">;

/**
 * 「지금까지로 정리」(서브세션 스펙 「시간 초과」) — `POST /delegations/:id/gather-now`(위임 id = 위임 글 id). 응답의 요약으로 그 글을
 * 세션 타임라인·스레드 캐시에서 갈아 끼운다 — 같은 값이 message.updated 로도 온다. 서버는 두 번 눌러도 한 번만 깨운다
 */
function useGatherNow(message: DelegationMessage) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () =>
      (await api<{ delegation: MessageDelegation }>("POST", `/delegations/${message.id}/gather-now`))
        .delegation,
    onSuccess: (delegation) => {
      const set = (t: Timeline): Timeline => ({
        ...t,
        items: t.items.map((m) => (m.id === message.id ? { ...m, delegation } : m)),
      });
      patchTimeline(qc, message.channelId, message.conversationId, set);
      updateThread(qc, message.channelId, message.conversationId, message.threadRootId ?? message.id, set);
    },
  });
}

/** 모으는 중인 위임을 지금까지의 결과로 곧장 깨우는 단추 — 응답을 기다리는 동안은 다시 보내지 않는다 */
function GatherNowButton({ message }: { message: DelegationMessage }) {
  const gather = useGatherNow(message);
  const sending = useRef(false);
  return (
    <Button
      variant="outline"
      size="xs"
      disabled={gather.isPending}
      onClick={() => {
        if (sending.current) return;
        sending.current = true;
        gather.mutate(undefined, {
          onSettled: () => {
            sending.current = false;
          },
        });
      }}
    >
      지금까지로 정리
    </Button>
  );
}

/**
 * 위임 글 아래 위임 상태 줄(위임 모아 받기 스펙 「진행 상태」). 상태는 서버가 정본이고 바뀌면 message.updated 로 온다 — 여기서는 모으는
 * 중의 남은 분(마감이 없으면 `startedAt` 부터의 경과 분)만 앱 시계(`useNowTick`)로 다시 그린다. `gather` 는 그 대화에 쓸 수 있는 자리에서
 * 위임 글을 넘긴 것이다 — 모으는 중이면 「지금까지로 정리」를 단다(서브세션 스펙 「시간 초과」)
 */
export function DelegationStatus({
  delegation,
  delegatorHandle,
  startedAt,
  gather,
}: {
  delegation: MessageDelegation;
  delegatorHandle: string;
  startedAt?: string;
  gather?: DelegationMessage;
}) {
  const gathering = delegation.status === "gathering";
  const now = useNowTick(gathering);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="status" className="text-xs text-muted-foreground">
        {label(delegation, delegatorHandle, now, startedAt)}
      </p>
      {gathering && gather && <GatherNowButton message={gather} />}
    </div>
  );
}
