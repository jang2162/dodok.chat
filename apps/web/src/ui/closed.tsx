import { useEffect, useRef } from "react";

/** 창 안에 두면 그 창이 화면에서 사라진 뒤에 부른다. 부품을 다시 그리는 것(StrictMode)은 사라진 것이 아니다 */
export function Closed({ run }: { run: () => void }) {
  const marker = useRef<HTMLSpanElement>(null);
  const latest = useRef(run);
  useEffect(() => {
    latest.current = run;
  });
  useEffect(() => {
    const el = marker.current;
    return () => {
      requestAnimationFrame(() => {
        if (!el?.isConnected) latest.current();
      });
    };
  }, []);
  return <span ref={marker} hidden />;
}
