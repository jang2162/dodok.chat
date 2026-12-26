import { Button, Popover, PopoverContent, PopoverTrigger, Toolbar } from "@develma/ui";
import { REACTION_EMOJIS, type ReactionEmoji } from "@dodok/shared";
import { SmilePlusIcon } from "lucide-react";
import { type RefObject, useState } from "react";
import { FocusFirst } from "@/ui/app-dialog-focus";
import { alignedPlacement } from "@/ui/app-menu";
import { focusBack } from "@/ui/focusBack";
import { RowAction } from "@/features/messages/RowAction";

/**
 * 「반응 추가」 단추 + 이모지 8개 — 가로 한 줄이라 메뉴가 아니라 도구 줄이다(←·→ 는 `Toolbar` 가 맡는다). 메시지 행의 동작 줄에 놓여
 * 마우스를 올리거나 행 안에 초점이 있을 때 나타나고, 마우스가 없는 기기(`hover: none`)에서는 늘 보인다. 열려 있는 동안은 초점이 행
 * 밖(포털)이라 `aria-expanded` 로 붙들어 둔다. `from` 을 주면 단추를 그리지 않고 자리만 잡는다 — 좁은 화면에서 글 메뉴의 「반응 추가」 가
 * 열고(`from.open`), 닫으면 메뉴 단추(`from.opener`)로 초점을 돌려준다
 */
export function ReactionPicker({
  onPick,
  className,
  from,
}: {
  onPick: (emoji: ReactionEmoji) => void;
  className?: string;
  from?: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    opener: RefObject<HTMLButtonElement | null>;
  };
}) {
  const [own, setOwn] = useState(false);
  const open = from?.open ?? own;
  const setOpen = from?.onOpenChange ?? setOwn;
  return (
    <Popover isOpen={open} onOpenChange={setOpen}>
      <PopoverTrigger>
        <RowAction
          label="반응 추가"
          icon={<SmilePlusIcon />}
          slot="reaction-picker"
          className={className}
          style={from && { visibility: "hidden" }}
        />
      </PopoverTrigger>
      <PopoverContent
        aria-label="반응 추가"
        placement={alignedPlacement("end")}
        offset={4}
        onAfterClose={() => {
          if (from?.opener.current) focusBack(from.opener.current);
        }}
        className="min-w-0 p-1"
      >
        <Toolbar label="이모지" className="flex-nowrap gap-0.5">
          {REACTION_EMOJIS.map((emoji) => (
            <Button
              key={emoji}
              size="sm"
              color="neutral"
              buttonStyle="plain"
              className="size-8 px-0 text-lg"
              onClick={() => {
                setOpen(false);
                onPick(emoji);
              }}
            >
              {emoji}
            </Button>
          ))}
        </Toolbar>
        <FocusFirst />
      </PopoverContent>
    </Popover>
  );
}
