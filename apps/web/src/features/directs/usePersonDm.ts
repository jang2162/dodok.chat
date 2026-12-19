import type { Person } from "@dodok/shared";
import { useRouter } from "@tanstack/react-router";
import { useRef } from "react";
import { isDeactivated } from "@/features/members/deactivated";
import { useOpenDirect } from "./queries";

/** 이 사람에게 1:1 을 열 수 있는가 — 내가 아니고, 비활성이 아니고, 역할이 있다 */
export function canMessagePerson(person: Person, meId: string | undefined): boolean {
  return person.id !== meId && !isDeactivated(person) && person.role !== undefined;
}

/**
 * 사람과의 1:1 을 열고 그 대화로 간다 — 프로필의 「메시지 보내기」와 참여자 목록의 DM 단추가 함께 쓴다. 여는 중이면 다시 부르지 않는다.
 * 답이 오기 전에 다른 화면으로 옮겼으면 이동하지 않고 `onOpened` 도 부르지 않는다(오프라인이면 요청이 연결될 때까지 쉬어 답이 한참 뒤에 온다).
 * `onOpened`·`onError` 는 부른 컴포넌트가 떠 있을 때만 불린다
 */
export function usePersonDm(): {
  open: (personId: string, opts?: { onOpened?: () => void; onError?: (message: string) => void }) => void;
  pending: boolean;
  error: string | undefined;
} {
  const { mutate, isPending, error } = useOpenDirect();
  const router = useRouter();
  // `isPending` 은 다시 그린 뒤에야 바뀐다 — 그 전에 또 누른 것까지 막는다
  const busy = useRef(false);
  const textOf = (e: Error) => e.message || "대화를 열지 못했습니다";
  return {
    open: (personId, opts) => {
      if (busy.current) return;
      busy.current = true;
      const from = router.state.location.pathname;
      mutate(
        { userIds: [personId], agentIds: [] },
        {
          onSuccess: ({ channel }) => {
            if (router.state.location.pathname !== from) return;
            opts?.onOpened?.();
            void router.navigate({ to: "/c/$channelId", params: { channelId: channel.id } });
          },
          onError: (e) => opts?.onError?.(textOf(e)),
          onSettled: () => {
            busy.current = false;
          },
        },
      );
    },
    pending: isPending,
    error: error ? textOf(error) : undefined,
  };
}
