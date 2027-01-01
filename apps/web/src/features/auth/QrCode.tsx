import { useMemo } from "react";
import { encode } from "uqr";

/**
 * QR 코드 — 비밀값이 든 주소라 화면 안에서 만든다(바깥의 QR 서비스에 보내지 않는다). 다크에서도 흰 바탕에 검게 그린다: 색을 뒤집으면 읽지
 * 못하는 인증 앱이 있다
 */
export function QrCode({ text, label }: { text: string; label: string }) {
  const { size, path } = useMemo(() => {
    const code = encode(text, { border: 2 });
    const cells = code.data.flatMap((row, y) =>
      row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : [])),
    );
    return { size: code.size, path: cells.join("") };
  }, [text]);
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      shapeRendering="crispEdges"
      className="size-44 self-center rounded-ui"
    >
      <rect width={size} height={size} fill="white" />
      <path d={path} fill="black" />
    </svg>
  );
}
