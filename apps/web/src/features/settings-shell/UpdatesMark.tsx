import { Badge, Spinner } from "@develma/ui";
import { isMoving, useUpdateGroups } from "@/features/connections/updates";

/** 「업데이트」 탭의 끝 — 기다리는 수, 하는 중이면 얼마나 했는지. 할 것도 하는 것도 없으면 없다. 링크 안에 넣는다 */
export function UpdatesMark() {
  const { progress, done, ready, manual } = useUpdateGroups().groups;
  const moving = progress.filter(isMoving);
  const total = progress.length + ready.length + manual.length;
  if (total === 0) return null;
  if (moving.length === 0)
    return (
      <>
        <Badge aria-hidden>{total}</Badge>
        <span className="sr-only"> ({total}개)</span>
      </>
    );
  const halted = moving.every((i) => i.queued?.waiting === "halted");
  const all = progress.length + done.length;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-xs text-ui-muted tabular-nums">
      {!halted && <Spinner size="sm" decorative />}
      <span aria-hidden>
        {halted && "멈춤 "}
        {done.length}/{all}
      </span>
      <span className="sr-only">
        {halted ? "멈춤, " : "중, "}
        {all}개 중 {done.length}개 완료
      </span>
    </span>
  );
}
