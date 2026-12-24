import { IconButton, type IconButtonProps } from "@develma/ui";

/**
 * 줄에 마우스를 올리거나 초점이 들어왔을 때만 보이는 아이콘 단추. 자리와 보이고 숨는 것(`opacity-*`)은 감싼 상자(`className`)에 건다.
 * ui 0.9 의 단추는 `opacity` 에도 전환 효과가 있어 단추에 걸면 마우스가 지나는 줄마다 애니메이션이 돌았다. 메뉴를 연 동안은 `has-aria-expanded:` 로 붙든다
 */
export function RevealButton({
  className,
  buttonClassName = "flex",
  ...props
}: IconButtonProps & { className: string; buttonClassName?: string }) {
  return (
    <span className={className}>
      <IconButton {...props} className={buttonClassName} />
    </span>
  );
}
