import type { RunEvent, ServerToClientEvents } from "@dodok/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { useWire } from "@/realtime/WireProvider";
import {
  isTimelineEvent,
  keepTimelineEvents,
  mergeRunEvents,
  type OwnedEvents,
  reuseRows,
  splitByOwner,
  withoutText,
} from "./timeline";

const NONE: readonly RunEvent[] = [];

/**
 * 고른 런의 실시간 `run.event` 를 모은다(설계 5.2). REST 로 받은 바탕(`useRunEvents`)과 `mergeRunEvents` 로
 * 합치면 겹친 seq 는 한 번만 남는다 — 그래서 REST 응답을 기다리는 동안 온 이벤트도 잃지 않는다.
 *
 * 런 스토어(`runStore`)는 텍스트와 마지막 seq 만 들고 있어 타임라인 행을 만들 수 없다. 소켓에서 곧바로 받는다 —
 * 이벤트마다 REST 를 다시 부르면 델타 한 줄에 한 번씩 부르게 된다. 끝난 런에서도 듣는다 — 백그라운드 서브에이전트의 활동은
 * `run.state` 없이 이어 온다. 그 런의 답이 지워지면 모아 둔 글을 걷는다(REST 쪽은 처리기가 다시 받게 한다)
 */
export function useLiveRunEvents(runId: string | undefined): readonly RunEvent[] {
  const { socket } = useWire();
  // 런을 바꾼 프레임에 옛 런의 이벤트가 새어 나오지 않게 runId 를 같이 들고 있는다
  const [buffer, setBuffer] = useState<{ runId?: string; events: readonly RunEvent[] }>({ events: NONE });

  useEffect(() => {
    if (!socket || runId === undefined) return;
    const onEvent = ({ event }: Parameters<ServerToClientEvents["run.event"]>[0]) => {
      if (event.runId !== runId || !isTimelineEvent(event)) return;
      setBuffer((prev) =>
        prev.runId === runId
          ? { runId, events: mergeRunEvents(prev.events, [event]) }
          : { runId, events: [event] },
      );
    };
    const onUpdated = ({ message }: Parameters<ServerToClientEvents["message.updated"]>[0]) => {
      if (message.runId !== runId || message.deletedAt === undefined) return;
      setBuffer((prev) => (prev.runId === runId ? { runId, events: withoutText(prev.events) } : prev));
    };
    socket.on("run.event", onEvent);
    socket.on("message.updated", onUpdated);
    return () => {
      socket.off("run.event", onEvent);
      socket.off("message.updated", onUpdated);
    };
  }, [socket, runId]);

  return buffer.runId === runId ? buffer.events : NONE;
}

/** REST 로 받은 기록(`useRunEvents`)에 실시간을 이은 것과, 그것을 주인마다 나눈 것 — 새 이벤트가 없는 주인의 목록은 참조가 그대로다 */
export function useOwnedRunEvents(
  runId: string,
  recorded: readonly RunEvent[] | undefined,
): { events: readonly RunEvent[]; owned: OwnedEvents } {
  const live = useLiveRunEvents(runId);
  const base = useMemo(() => keepTimelineEvents(recorded ?? NONE), [recorded]);
  const events = useMemo(() => mergeRunEvents(base, live), [base, live]);
  const prev = useRef<OwnedEvents>(undefined);
  const owned = useMemo(() => splitByOwner(events, prev.current), [events]);
  prev.current = owned;
  return { events, owned };
}

/** 앞에 그린 행과 같은 것은 그 객체를 다시 쓴다(`reuseRows`) */
export function useReusedRows<R extends { key: string }>(rows: readonly R[]): readonly R[] {
  const prev = useRef<readonly R[]>([]);
  const reused = useMemo(() => reuseRows(prev.current, rows), [rows]);
  prev.current = reused;
  return reused;
}
