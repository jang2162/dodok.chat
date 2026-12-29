import {
  type Message,
  type MessageSurface,
  type ResolvedAction,
  seenTexts,
  type SurfaceAction,
} from "@dodok/shared";
import { useState } from "react";
import { type Interact, useCardSend } from "@/features/components/useInteract";
import { emitAck } from "@/realtime/wire";

export type SurfaceIo = Omit<Interact, "send"> & {
  /** 버튼을 누른다 — `seen` 은 지금 화면에 보이는 동작이다 */
  press(id: string, seen: Extract<ResolvedAction, { kind: "event" }>): void;
  /** 누르는 사이 카드가 바뀌어 서버가 거절했다. 다시 누르면 지워진다 */
  conflict: boolean;
};

/** 카드 하나의 `surface.action` 래퍼. 동작은 서버가 다시 계산하고, 보낸 값은 본 것과 같은지 보는 데만 쓴다(A2UI 스펙 A7) */
export function useSurfaceAction(message: Message, surface: MessageSurface): SurfaceIo {
  const [conflict, setConflict] = useState(false);
  const { send, ...io } = useCardSend(message, (socket, sourceComponentId, seen) =>
    emitAck(socket, "surface.action", {
      messageId: message.id,
      surfaceId: surface.message.createSurface.surfaceId,
      sourceComponentId,
      componentsRevision: surface.componentsRevision,
      inputs: {},
      ...(seen as Pick<SurfaceAction, "seenContext" | "seenTexts">),
    }),
  );
  return {
    ...io,
    conflict,
    press: (id, seen) => {
      setConflict(false);
      const { createSurface } = surface.message;
      const values = { seenContext: seen.context, seenTexts: seenTexts(createSurface, id, seen) };
      void send(id, values, { toast: (code) => code !== "CONFLICT" }).then((r) => {
        if (!r.ok && r.code === "CONFLICT") setConflict(true);
      });
    },
  };
}
