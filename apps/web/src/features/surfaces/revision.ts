import type { Message } from "@dodok/shared";

/**
 * 받은 메시지의 카드가 가진 것보다 옛것이면 가진 카드를 남긴다. 고치기가 잦아, 늦게 온 응답이나 이벤트가 새 카드를 덮을 수 있다.
 * 누른 버튼은 늘기만 하므로 둘을 합친다 — 누르기는 `revision` 을 올리지 않는다
 */
export function keepNewerSurface(prev: Message | undefined, next: Message): Message {
  const had = prev?.surface;
  const got = next.surface;
  if (!had || !got || got.revision > had.revision) return next;
  const surface = got.revision < had.revision ? had : got;
  const consumed = [...new Set([...had.consumed, ...got.consumed])];
  return { ...next, surface: { ...surface, consumed } };
}
