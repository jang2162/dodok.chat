import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// `rounded-ui*` 는 기본 눈금에 없는 이름이라 알려 준다 — 모르면 `rounded-full` 과 함께 남아 CSS 순서가 모양을 정한다
const twMerge = extendTailwindMerge({ extend: { theme: { radius: ["ui", "ui-sm", "ui-lg"] } } });

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
