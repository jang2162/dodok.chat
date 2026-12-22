import { useEffect, useRef, useState } from "react";

/**
 * 값이 없어진 뒤에도 앞의 값을 보이는 시간. 러너는 작업 목록과 끝난 실행의 활동을 각자 1초씩 묶어 보내므로, 이어지는 일이나 끝
 * 소식이 그만큼 늦게 온다
 */
export const LINGER_MS = 1_500;

/**
 * `gone` 이 되어도 LINGER_MS 동안은 앞의 값을 돌려준다 — 곧 새 값이 오면 화면이 깜박이지 않는다. 처음부터 `gone` 이면 그대로다
 */
export function useLinger<T>(value: T, gone: boolean): T {
  const last = useRef(value);
  const [expired, setExpired] = useState(gone);
  useEffect(() => {
    if (!gone) {
      setExpired(false);
      return;
    }
    const timer = setTimeout(() => setExpired(true), LINGER_MS);
    return () => clearTimeout(timer);
  }, [gone]);
  if (!gone) last.current = value;
  return gone && !expired ? last.current : value;
}
