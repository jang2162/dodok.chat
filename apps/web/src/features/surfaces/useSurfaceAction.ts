import {
  type DataModel,
  type InputValues,
  type Message,
  type MessageSurface,
  type ResolvedAction,
  seenTexts,
  type SurfaceAction,
} from "@dodok/shared";
import { useState } from "react";
import { type Interact, type SendResult, useCardSend } from "@/features/components/useInteract";
import { emitAck } from "@/realtime/wire";

export type SurfaceIo = Omit<Interact, "send"> & {
  /** 버튼을 누른다 — `seen` 은 지금 화면에 보이는 동작이다 */
  press(id: string, seen: Extract<ResolvedAction, { kind: "event" }>, form?: FilledForm): Promise<SendResult>;
  /** 누르는 사이 카드가 바뀌어 서버가 거절했다. 다시 누르면 지워진다 */
  conflict: boolean;
};

/** 버튼과 함께 보내는 칸들의 값, 그리고 그 값을 얹은 데이터(보이는 글을 이것으로 계산했다) */
export type FilledForm = { inputs: InputValues; dataModel: DataModel };

/** 카드 하나의 `surface.action` 래퍼. 동작은 서버가 다시 계산하고, 보낸 값은 본 것과 같은지 보는 데만 쓴다(A2UI 스펙 A7) */
export function useSurfaceAction(message: Message, surface: MessageSurface): SurfaceIo {
  const [conflict, setConflict] = useState(false);
  const { send, ...io } = useCardSend(message, (socket, sourceComponentId, seen) =>
    emitAck(socket, "surface.action", {
      messageId: message.id,
      surfaceId: surface.message.createSurface.surfaceId,
      sourceComponentId,
      componentsRevision: surface.componentsRevision,
      ...(seen as Pick<SurfaceAction, "inputs" | "seenContext" | "seenTexts">),
    }),
  );
  return {
    ...io,
    conflict,
    press: async (id, seen, form) => {
      setConflict(false);
      const { components, dataModel } = surface.message.createSurface;
      const shown = { components, dataModel: form?.dataModel ?? dataModel };
      const r = await send(
        id,
        { inputs: form?.inputs ?? {}, seenContext: seen.context, seenTexts: seenTexts(shown, id, seen) },
        { toast: (code) => code !== "CONFLICT" },
      );
      if (!r.ok && r.code === "CONFLICT") setConflict(true);
      return r;
    },
  };
}
