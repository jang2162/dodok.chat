import { Button } from "@develma/ui";
import type { Block, Message } from "@dodok/shared";
import { useContext, useId } from "react";
import { useMe } from "@/api/queries";
import { CARD_BUTTON_WRAP } from "../cardButton";
import { reasonHints, SpentHintId } from "../DisabledHint";
import { itemState, reasonText } from "../state";
import type { Interact } from "../useInteract";
import { cardLink } from "./artifact";
import { SelectItem } from "./SelectItem";

/** 계약의 단추 꼴 → ui 의 색. 위험한 단추도 테두리만 — 채운 빨강은 마지막 확인에만 쓴다 */
const STYLE = {
  primary: { color: "primary" },
  secondary: { color: "neutral" },
  success: { color: "primary" },
  danger: { color: "danger", buttonStyle: "outline" },
} as const;

type Props = { block: Extract<Block, { type: "actions" }>; message: Message; io: Interact; expired: boolean };

/**
 * actions 블록 — 「버튼 1~5개」 또는 「셀렉트 정확히 1개」(shared 스키마가 강제).
 * 링크 버튼은 새 탭, 그 밖의 버튼은 누르면 `component.interact`. 비활성 규칙은 `itemState` 한 곳.
 *
 * 링크 버튼의 URL 은 media·file 과 같은 `resolveRef`(첨부 스펙 6.3)로 가른다(`cardLink`): `https://` 는 그대로, `artifact://<이름 또는 id>` 는
 * **그 메시지의** 첨부로 풀어 자기 서버 경로(`/api/v1/attachments/<id>`)를 새 탭으로 연다. 계약 `SafeUrl` 이 앞에서 막지만 옛 행·
 * 느슨해진 계약이면 렌더러가 마지막 방어다 — 못 푼 값은 링크 없는 비활성 버튼으로 떨어뜨리고 사유를 보이는 글로 싣는다(`ReasonHint`):
 * 첨부에 없으면 「첨부를 찾을 수 없습니다」, 그 밖의 스킴·상대 주소와 첨부로 풀렸지만 자기 서버 경로를 못 만드는 값(`https` url 첨부)은
 * 「열 수 없는 링크입니다」(media·file 과 같은 문구)
 */
export function ActionsBlock({ block, message, io, expired }: Props) {
  const meId = useMe().data?.user.id;
  const hintBase = useId();
  const spentId = useContext(SpentHintId);

  // 셀렉트는 블록에 홀로 있다(shared 스키마)
  const select = block.items.find((i) => i.type === "select");
  if (select)
    return <SelectItem item={select} blockId={block.id} message={message} io={io} expired={expired} />;

  const buttons = block.items.flatMap((i) => (i.type === "button" ? [i] : []));
  const rows = buttons.map((item) => {
    const label = `${item.emoji ? `${item.emoji} ` : ""}${item.label}`;
    if (item.url) {
      const link = cardLink(item.url, message.attachments);
      return "href" in link
        ? { item, label, kind: "link" as const, href: link.href, why: undefined }
        : { item, label, kind: "blocked" as const, why: link.why };
    }
    const state = itemState({
      message,
      connected: io.connected,
      hasSocket: io.hasSocket,
      archived: io.archived,
      closed: io.closed,
      dmReadOnly: io.dmReadOnly,
      meId,
      expired,
      busy: io.busy,
      allowedUsers: item.allowedUsers,
      itemId: item.id,
    });
    const spent = state.reason === "consumed" ? spentId : undefined;
    const why = spent ? undefined : reasonText(state);
    return { item, label, kind: "button" as const, state, why, spent };
  });

  const { hintId, hints } = reasonHints(hintBase, rows);

  return (
    <div className="flex flex-wrap items-center gap-2" data-slot="actions">
      {rows.map((row) => {
        if (row.kind === "blocked") {
          return (
            <Button
              size="sm"
              color="neutral"
              key={row.item.id}
              className={CARD_BUTTON_WRAP}
              disabled
              aria-describedby={hintId(row.why)}
            >
              {row.label}
            </Button>
          );
        }
        if (row.kind === "link") {
          return (
            <Button
              size="sm"
              color="neutral"
              key={row.item.id}
              className={CARD_BUTTON_WRAP}
              href={row.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {row.label}
            </Button>
          );
        }
        const { item, state, spent } = row;
        return (
          <Button
            size="sm"
            key={item.id}
            {...STYLE[item.style]}
            className={CARD_BUTTON_WRAP}
            disabled={state.disabled}
            aria-describedby={spent ?? hintId(row.why)}
            onClick={() => void io.send(item.id, {}, block.id ? { blockId: block.id } : {})}
          >
            {row.label}
          </Button>
        );
      })}
      {hints}
    </div>
  );
}
