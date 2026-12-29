import { Button } from "@develma/ui";
import type { SurfaceComponentOf } from "@dodok/shared";
import { CARD_BUTTON_WRAP } from "@/features/components/cardButton";
import type { ViewProps } from "../registry";

/** 카탈로그의 모양 → ui 의 색. 위험한 버튼도 테두리만 — 채운 빨강은 마지막 확인에만 쓴다 */
const VARIANT = {
  default: { color: "neutral" },
  primary: { color: "primary" },
  borderless: { color: "neutral", buttonStyle: "plain" },
  danger: { color: "danger", buttonStyle: "outline" },
} as const;

/**
 * 버튼 하나. 무엇을 하고 왜 잠겼는지는 `Surface` 가 정해 준다(`button`). 잠겨도 `aria-disabled` 로 두어 누르던 자리의 초점이 남는다
 */
export function SurfaceButton({ c, button }: ViewProps<SurfaceComponentOf<"Button">>) {
  if (!button) return null;
  const look = {
    size: "sm",
    ...VARIANT[c.variant ?? "default"],
    className: `${CARD_BUTTON_WRAP} self-start`,
  } as const;
  if (button.href !== undefined)
    return (
      <Button {...look} href={button.href} target="_blank" rel="noopener noreferrer">
        {button.label}
      </Button>
    );
  return (
    <Button
      {...look}
      disabledMode="aria"
      disabled={button.disabled}
      loading={button.busy}
      aria-describedby={button.hintId}
      onClick={button.press}
    >
      {button.label}
    </Button>
  );
}
