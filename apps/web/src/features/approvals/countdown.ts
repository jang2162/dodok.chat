import { useState } from "react";
import { useNowTick } from "@/hooks/useNowTick";

/** 이미 지난 승인의 남은 시간 문구 */
export const EXPIRED_LABEL = "만료됨";

/** 남은 밀리초. 음수면 이미 지났다 */
export function remainingMs(expiresAt: string, now: number): number {
  return Date.parse(expiresAt) - now;
}

/**
 * 남은 시간 문구 — 큰 단위 둘로 「6일 23시간」·「3시간 5분」·「1분 58초」, 1분이 안 남으면 「12초」, 지났으면 「만료됨」.
 * 만료 시각을 읽을 수 없으면(형식 오류) 만료로 보지 않고 빈 문구를 돌려준다 — 카드가 카운트다운만 감춘다
 */
export function remainingLabel(expiresAt: string, now: number): string {
  const ms = remainingMs(expiresAt, now);
  if (Number.isNaN(ms)) return "";
  if (ms <= 0) return EXPIRED_LABEL;
  const total = Math.floor(ms / 1000);
  const minutes = Math.floor(total / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}일 ${hours % 24}시간`;
  if (hours > 0) return `${hours}시간 ${minutes % 60}분`;
  return minutes > 0 ? `${minutes}분 ${total % 60}초` : `${total}초`;
}

/**
 * 1초마다 다시 세는 남은 시간(설계 5.3·5.5). 클라이언트 시계는 **표시용**이다 — 0 이 되면 「만료됨」으로 보이지만
 * 카드가 사라지지는 않고, 서버 사실(`approval.resolved`)이 오면 그쪽이 이긴다.
 * 카드마다 타이머를 따로 돌리지 않고 공용 틱(`useNowTick`)을 본다 — 같은 승인의 카드 둘(메시지 흐름·활동 탭)이
 * 같은 틱에 같은 초로 넘어간다(브라우저 검증 D6).
 * `active` 가 거짓이면(확정된 카드) 틱을 받지 않는다
 */
export function useRemaining(expiresAt: string, active: boolean): { label: string; expired: boolean } {
  // 다 센 만료 시각 — 그 뒤에는 틱을 놓는다. 서버가 만료 사실을 보낼 때까지 1초마다 헛되이 다시 그리지 않게
  const [counted, setCounted] = useState<string>();
  const now = useNowTick(active && counted !== expiresAt);
  const label = remainingLabel(expiresAt, now);
  const expired = label === EXPIRED_LABEL;
  if (expired && counted !== expiresAt) setCounted(expiresAt);
  return { label, expired };
}
