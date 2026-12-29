import { Alert } from "@develma/ui";
import { type Message, type MessageSurface, resolveAction, SURFACE_POLICY_KEY } from "@dodok/shared";
import { useId, useMemo } from "react";
import { useMe } from "@/api/queries";
import { cardLink, LINK_BLOCKED } from "@/features/components/blocks/artifact";
import { InteractionLog, useExpired } from "@/features/components/Components";
import { reasonHints } from "@/features/components/DisabledHint";
import { itemState, reasonText } from "@/features/components/state";
import { buttonLabel, summarizeAction } from "./interactions";
import { type ButtonView, renderNode } from "./registry";
import { buttonsIn, hasUnsupported, surfaceTree } from "./tree";
import { useSurfaceAction } from "./useSurfaceAction";

export const CONFLICT_TEXT = "내용이 바뀌었습니다. 다시 확인하세요";

/**
 * 못 그린 부품이 있으면 보내는 버튼을 잠근다 — 보이지 않는 조건이나 금액에 동의하게 된다. 캐시된 옛 웹이면 새로고침으로 풀린다
 */
export const UNSUPPORTED_LOCK_TEXT = "표시할 수 없는 항목이 있어 누를 수 없습니다. 새로고침하세요";

/**
 * 메시지에 붙은 A2UI 카드 — 에이전트가 같은 자리에서 고친다(A2UI 스펙 5.5). 구조와 데이터는 shared 의 함수로 풀고, 잠금 규칙과 결과
 * 줄은 components v1 과 같은 것을 쓴다. 테두리는 여기 하나뿐이다
 */
export function Surface({ message, surface }: { message: Message; surface: MessageSurface }) {
  const { dataModel, metadata } = surface.message.createSurface;
  const meId = useMe().data?.user.id;
  const hintBase = useId();
  const expired = useExpired(surface.expiresAt);
  const io = useSurfaceAction(message, surface);
  const root = useMemo(() => surfaceTree(surface), [surface]);
  const partial = hasUnsupported(root);

  const rows = buttonsIn(root).map((node) => {
    const label = buttonLabel(node, dataModel);
    const action = resolveAction(node.c.action, dataModel);
    const { id } = node;
    if (action.kind === "link") {
      const link =
        action.url === undefined ? { why: LINK_BLOCKED } : cardLink(action.url, message.attachments);
      return "href" in link ? { id, label, why: undefined, ...link } : { id, label, why: link.why };
    }
    const state = itemState({
      message,
      connected: io.connected,
      hasSocket: io.hasSocket,
      archived: io.archived,
      closed: io.closed,
      dmReadOnly: io.dmReadOnly,
      meId,
      expired,
      busy: io.busy,
      allowedUsers: metadata.extensions[SURFACE_POLICY_KEY].allowedUsers,
      itemId: id,
    });
    // 보내는 중은 버튼의 도는 표시로 충분하다
    const busy = state.reason === "busy";
    return {
      id,
      label,
      busy,
      why: busy ? undefined : (reasonText(state) ?? (partial ? UNSUPPORTED_LOCK_TEXT : undefined)),
      press: () => io.press(id, action),
    };
  });
  // 누른 뒤 에이전트가 새 버튼을 내면 잠긴 버튼과 섞인다
  const { hintId, hints } = reasonHints(
    hintBase,
    rows,
    rows.some((r) => "press" in r && r.why === undefined),
  );
  const buttons = new Map<string, ButtonView>(
    rows.map(({ why, ...row }) => [
      row.id,
      { busy: false, ...row, disabled: why !== undefined, hintId: hintId(why) },
    ]),
  );

  return (
    <div className="mt-2 flex w-full max-w-lg flex-col gap-2" data-slot="surface">
      <div
        role="group"
        aria-label="카드"
        className="flex min-w-0 flex-col gap-3 rounded-ui border bg-ui-card p-3"
      >
        {renderNode(root, dataModel, buttons)}
        {hints.length > 0 && <div className="flex flex-wrap gap-x-3">{hints}</div>}
        {io.conflict && (
          <Alert color="warn" live="assertive">
            {CONFLICT_TEXT}
          </Alert>
        )}
      </div>
      <InteractionLog
        summarize={(ix) => summarizeAction(root, dataModel, ix)}
        interactions={message.interactions}
        focusId={io.focusId}
        onFocused={io.focusDone}
      />
    </div>
  );
}
