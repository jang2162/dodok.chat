import { buttonText, type DataModel, type MessageInteraction, SurfaceInteractionValues } from "@dodok/shared";
import type { InteractionSummary } from "@/features/components/interactions";
import { buttonsIn, type SurfaceNode } from "./tree";

const SENT_LABEL = "보냄";

/** 버튼의 글. 꾸밈 없이 글자로만 보인다 */
export function buttonLabel(button: SurfaceNode, data: DataModel): string {
  return buttonText(button.children[0]?.c, data, button.id);
}

/**
 * 누른 기록 → 결과 줄. 누른 버튼이 그대로면 버튼의 글, 바뀌었거나 없어졌으면 동작의 `userMessage`, 그것도 없으면 그리지 않는다(폼은 「보냄」).
 * 데이터에 연결된 글은 누른 뒤에 바뀌었을 수 있다 — 누를 때 남긴 `userMessage` 를 먼저 쓴다
 */
export function summarizeAction(
  root: SurfaceNode,
  data: DataModel,
  ix: MessageInteraction,
): InteractionSummary | undefined {
  const parsed = SurfaceInteractionValues.safeParse(ix.values);
  if (!parsed.success) return undefined;
  const { name, userMessage, erased, fields } = parsed.data;
  const button = buttonsIn(root).find((b) => b.id === ix.itemId);
  const text = button?.children[0]?.c;
  const same = button && "event" in button.c.action && button.c.action.event.name === name;
  const bound = text?.component === "Text" && typeof text.text !== "string";
  // 값을 비웠거나 가린 기록 — 칸에 연결된 버튼의 글은 지금 데이터로는 누를 때의 글이 아니다
  if (erased || ix.values.withheld === true)
    return { itemLabel: button && !bound ? buttonLabel(button, data) : SENT_LABEL };
  if (same && !(bound && userMessage)) return { itemLabel: buttonLabel(button, data) };
  if (userMessage) return { itemLabel: userMessage };
  // 폼으로 보낸 값은 버튼을 몰라도 줄을 남긴다 — 줄이 없으면 「내용 삭제」 도 없다
  return fields ? { itemLabel: SENT_LABEL } : undefined;
}
