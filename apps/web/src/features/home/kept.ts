import type { HomeApprovals } from "@dodok/shared";

export type HomeApproval = HomeApprovals["data"][number];

/**
 * 홈에 있는 동안 보일 승인 줄. 서버의 목록은 답할 수 있는 것만 만료가 이른 차례로 주지만, 그대로 그리면 하나가 끝날 때마다 줄이 밀려 누르려던
 * 자리에 다른 명령의 「허용」 이 온다. 그래서 보이던 줄은 제자리에 두고, 끝난 것은 결과를 남기고, 새로 온 것은 아래에 붙인다. 아직 기다리는데
 * 목록에서 빠진 것은 답할 수 없게 됐거나 볼 수 없게 된 것이라 지운다
 */
export function keepShown(
  shown: readonly HomeApproval[],
  listed: readonly HomeApproval[],
  isSettled: (approvalId: string) => boolean,
  now: number,
): readonly HomeApproval[] {
  const left = new Map(listed.map((entry) => [entry.approval.id, entry]));
  const next = shown.flatMap((entry) => {
    const { id, expiresAt } = entry.approval;
    const fresh = left.get(id);
    left.delete(id);
    if (fresh) return [fresh];
    return isSettled(id) || Date.parse(expiresAt) <= now ? [entry] : [];
  });
  next.push(...left.values());
  return next.length === shown.length && next.every((entry, i) => entry === shown[i]) ? shown : next;
}
