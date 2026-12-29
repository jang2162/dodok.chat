import {
  type DataModel,
  type MessageInteraction,
  resolveText,
  SurfaceInteractionValues,
} from "@dodok/shared";
import type { InteractionSummary } from "@/features/components/interactions";
import { buttonsIn, type SurfaceNode } from "./tree";

/** 버튼의 글. 꾸밈 없이 글자로만 보인다 */
export function buttonLabel(button: SurfaceNode, data: DataModel): string {
  const child = button.children[0]?.c;
  return (child?.component === "Text" && resolveText(child.text, data).trim()) || button.id;
}

/**
 * 누른 기록 → 결과 줄. 누른 버튼이 그대로면 버튼의 글, 바뀌었거나 없어졌으면 동작의 `userMessage`, 그것도 없으면 그리지 않는다.
 * 데이터에 연결된 글은 누른 뒤에 바뀌었을 수 있다 — 누를 때 남긴 `userMessage` 를 먼저 쓴다
 */
export function summarizeAction(
  root: SurfaceNode,
  data: DataModel,
  ix: MessageInteraction,
): InteractionSummary | undefined {
  const parsed = SurfaceInteractionValues.safeParse(ix.values);
  if (!parsed.success) return undefined;
  const { name, userMessage } = parsed.data;
  const button = buttonsIn(root).find((b) => b.id === ix.itemId);
  const text = button?.children[0]?.c;
  const same = button && "event" in button.c.action && button.c.action.event.name === name;
  const bound = text?.component === "Text" && typeof text.text !== "string";
  if (same && !(bound && userMessage)) return { itemLabel: buttonLabel(button, data) };
  return userMessage ? { itemLabel: userMessage } : undefined;
}
