/**
 * 서버는 ack 가 늦으면 같은 전달을 다시 보낸다. 파일을 받는 동안 다시 온 것은 진행 중인 일의 답을 함께 기다린다 — 또 받아 또 저장하지 않게.
 * 끝난 답도 얼마간 기억한다: 늦은 ack 는 서버가 이미 버렸으므로 다시 온 것에 같은 답을 준다. 실패는 기억하지 않는다
 */
const REMEMBERED = 200;

export function createDeliveryOnce<T>(): (deliveryId: string, run: () => Promise<T>) => Promise<T> {
  const seen = new Map<string, Promise<T>>();
  return (deliveryId, run) => {
    const known = seen.get(deliveryId);
    if (known) return known;
    const mine = run();
    seen.set(deliveryId, mine);
    mine.catch(() => seen.delete(deliveryId));
    if (seen.size > REMEMBERED) seen.delete(seen.keys().next().value!);
    return mine;
  };
}
