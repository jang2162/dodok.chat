import type { BoardItemDetail, BoardTree, BoardTreeKept, BoardTreeStatus } from "@dodok/shared";
import { Alert, Button, IconButton } from "@develma/ui";
import { CopyIcon, GitBranchIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { copyWithToast, SelectedField } from "@/features/messages/copyText";
import { toast } from "@/ui/toast";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { failText, useRefreshTree, useRemoveTree } from "./queries";

// 이 일의 워크트리(현황판 스펙 15절) — 무엇이 남아 있고 지우면 무엇이 사라지는지. 브랜치와 파일의 이름은 에이전트가 지을 수 있는 글이라 글자
// 그대로 보인다

/** 열 때 이보다 오래된 상태면 새로 읽는다 */
const FRESH_MS = 60_000;

const Branch = ({ children }: { children: string }) => (
  <code className="font-mono text-[0.92em] wrap-anywhere">
    <bdi>{children}</bdi>
  </code>
);
const listed = ({ names, count }: { names: string[]; count: number }): string =>
  names.join(", ") + (count > names.length ? ` 외 ${count - names.length}개` : "");

function factsOf(s: BoardTreeStatus | undefined): string {
  if (!s) return "아직 상태를 읽지 못했습니다";
  const push =
    s.unpushed === null || s.unpushed === 0
      ? ""
      : s.unpushed === s.commits
        ? ", push하지 않음"
        : `, 그중 ${s.unpushed}개는 push하지 않음`;
  const facts = [
    ...(s.commits > 0 ? [`커밋 ${s.commits}개${push}`] : []),
    ...(s.changed > 0 ? [`커밋하지 않은 파일 ${s.changed}개`] : []),
    ...(s.lost ? ["브랜치에 없는 커밋 있음"] : []),
  ];
  return facts.length > 0 ? facts.join(" · ") : "아직 바뀐 것이 없습니다";
}

const KEPT: Record<BoardTreeKept, string> = {
  dirty: "커밋하지 않은 파일이 있어 워크트리를 남겼습니다. 필요하면 커밋한 뒤 삭제하세요.",
  lost: "어느 브랜치에도 없는 커밋이 있어 워크트리를 남겼습니다. 필요하면 브랜치를 만든 뒤 삭제하세요.",
  ignored: "git이 무시하는 파일이 있어 워크트리를 남겼습니다. 필요한 것이 없는지 확인한 뒤 삭제하세요.",
  nested: "이 폴더를 쓰는 다른 워크트리나 프로젝트가 있어 남겼습니다.",
  branch_changed: "다른 브랜치로 바뀌어 있어 워크트리를 남겼습니다. 원래 브랜치로 되돌린 뒤 삭제하세요.",
  not_ours: "현황판이 만든 워크트리인지 확인하지 못해 남겼습니다. 러너 컴퓨터에서 직접 확인하세요.",
  locked: "러너 컴퓨터에서 잠근 워크트리라 남겼습니다. ‘git worktree unlock’으로 잠금을 푼 뒤 삭제하세요.",
  in_use: "아직 쓰는 중이라 워크트리를 남겼습니다.",
  git_failed: "지워도 되는지 확인하지 못해 워크트리를 남겼습니다. 잠시 뒤 다시 삭제하세요.",
};

/** 상태가 낡았으면 한 번 읽는다. 읽지 못해도 앞의 것을 둔다 */
function useFreshTree(item: BoardItemDetail): boolean {
  const { mutate, isPending } = useRefreshTree(item.id);
  const { tree } = item;
  const read = useEffectEvent(() => {
    if (!tree || tree.state === "removed") return;
    if (tree.checkedAt === undefined || Date.now() - Date.parse(tree.checkedAt) > FRESH_MS) mutate();
  });
  useEffect(() => read(), [item.id]);
  return isPending;
}

export function TreeSection({ item, writable }: { item: BoardItemDetail; writable: boolean }) {
  useFreshTree(item);
  return item.tree ? <Tree item={item} tree={item.tree} writable={writable} /> : null;
}
function Tree({ item, tree, writable }: { item: BoardItemDetail; tree: BoardTree; writable: boolean }) {
  const remove = useRemoveTree(item.id);
  const [asking, setAsking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const ignored = tree.status?.ignored;
  const send = () =>
    remove.mutate(ignored && ignored.count > 0 ? ignored.key : null, {
      onSettled: () => setAsking(false),
      onSuccess: (now) => {
        if (now.tree?.state === "kept") toast.error("워크트리를 남겼습니다. 이유를 확인하세요.");
      },
    });
  const copy = () =>
    void copyWithToast(tree.branch, {
      id: "board-branch",
      copied: "브랜치 이름을 복사했습니다",
      failed: "브랜치 이름을 복사하지 못했습니다. 아래 이름을 복사하세요.",
      fallback: <SelectedField label="브랜치 이름" value={tree.branch} />,
    });
  return (
    <section aria-label="워크트리" className="flex flex-col gap-1.5">
      <h3 className="flex min-h-7 items-center text-sm font-semibold">워크트리</h3>
      <div className="flex min-w-0 items-start gap-2 text-sm">
        <GitBranchIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-ui-muted" />
        <div className="min-w-0 flex-1">
          <Branch>{tree.branch}</Branch>
          <p className="text-ui-muted">
            {tree.state !== "removed"
              ? factsOf(tree.status)
              : tree.folderKept
                ? "목록에서만 뺐습니다. 폴더는 러너 컴퓨터에 남아 있습니다."
                : tree.branchDeleted
                  ? "워크트리를 삭제했습니다. 커밋이 없어 브랜치도 삭제했습니다."
                  : tree.status?.commits
                    ? `워크트리를 삭제했습니다. 커밋 ${tree.status.commits}개는 이 브랜치에 남아 있습니다.`
                    : "워크트리가 없습니다. 커밋했다면 이 브랜치에 남아 있습니다."}
          </p>
          {tree.state === "removing" && (
            <p className="text-ui-muted">
              서브세션이 열려 있으면 닫은 뒤에, 실행 중이면 끝난 뒤에 삭제합니다. 러너 ‘{tree.runner}’의
              연결이 끊겼으면 연결된 뒤에 삭제합니다.
            </p>
          )}
        </div>
        {!(tree.state === "removed" && tree.branchDeleted) && (
          <IconButton label="브랜치 이름 복사" size="sm" icon={<CopyIcon />} onClick={copy} />
        )}
      </div>
      {tree.state === "kept" && (
        <>
          <Alert color="warn">
            {KEPT[tree.reason ?? "git_failed"]}
            {ignored && ignored.count > 0 && (
              <p className="mt-1 wrap-anywhere">
                무시하는 파일: <bdi>{listed(ignored)}</bdi>
              </p>
            )}
          </Alert>
          {writable && tree.mayRemove && (
            <div>
              <Button
                ref={button}
                size="sm"
                color="neutral"
                loading={remove.isPending}
                onClick={() => (ignored && ignored.count > 0 ? setAsking(true) : send())}
              >
                워크트리 삭제
              </Button>
            </div>
          )}
          {remove.error && (
            <Alert color="danger">{failText(remove.error, "워크트리를 삭제하지 못했습니다")}</Alert>
          )}
          {ignored && (
            <ConfirmDialog
              open={asking}
              onOpenChange={setAsking}
              title="워크트리를 삭제할까요?"
              description={`git이 무시하는 파일도 함께 삭제되고 되돌릴 수 없습니다: ${listed(ignored)}`}
              confirmLabel="삭제"
              pendingLabel="삭제하는 중…"
              pending={remove.isPending}
              returnFocus={button}
              onConfirm={send}
            />
          )}
        </>
      )}
    </section>
  );
}

/** 닫기 창에서 닫을 때 함께 보내는 것 — 창이 그 목록을 보였을 때만 지문을 보낸다 */
export function useClosingTree(item: BoardItemDetail) {
  const reading = useFreshTree(item);
  const { tree } = item;
  const s = tree?.status;
  const live = tree !== undefined && tree.state !== "removed";
  const goes = live && !reading && s !== undefined && s.changed === 0 && !s.lost;
  const asks = goes && s.ignored.count > 0;
  return {
    reading,
    /** 무시하는 파일이 있어도 지울 수 있는 사람인가. 아니면 남는다 */
    goes: goes && (!asks || tree.mayRemove),
    body: asks && tree.mayRemove ? { treeIgnoredKey: s.ignored.key } : {},
  };
}

/** 닫기 창 — 닫으면 워크트리가 어떻게 되는가 */
export function CloseTree({
  item,
  closing: { reading, goes },
}: {
  item: BoardItemDetail;
  closing: ReturnType<typeof useClosingTree>;
}) {
  const { tree } = item;
  if (!tree || tree.state === "removed") return null;
  const s = tree.status;
  let text;
  if (reading) text = "상태를 읽는 중…";
  else if (!s)
    text =
      "지금 상태를 읽지 못했습니다. 커밋하지 않은 파일이나 git이 무시하는 파일이 있으면 남기고, 없으면 삭제합니다.";
  else if (s.changed > 0) text = `커밋하지 않은 파일이 ${s.changed}개 있어 삭제하지 않고 남깁니다.`;
  else if (s.lost) text = "어느 브랜치에도 없는 커밋이 있어 삭제하지 않고 남깁니다.";
  else if (!goes)
    text =
      "git이 무시하는 파일이 있어 삭제하지 않고 남깁니다. 맡긴 사람, 러너의 소유자, 관리자가 항목에서 삭제할 수 있습니다.";
  else
    text = (
      <>
        {item.links.some((l) => l.kind === "conversation" && l.state !== "closed")
          ? "항목과 서브세션을 모두 닫으면 삭제합니다."
          : "닫으면 삭제합니다."}{" "}
        {s.commits > 0 && (
          <>
            커밋 {s.commits}개는 브랜치 <Branch>{tree.branch}</Branch>에 남습니다.
          </>
        )}
      </>
    );
  return (
    <section aria-label="워크트리" className="flex flex-col gap-1 text-sm">
      <h3 className="font-medium">워크트리</h3>
      <p role="status" className="text-ui-muted">
        {text}
      </p>
      {goes && s !== undefined && s.ignored.count > 0 && (
        <Alert color="warn">
          <span className="wrap-anywhere">
            git이 무시하는 파일도 함께 삭제되고 되돌릴 수 없습니다: <bdi>{listed(s.ignored)}</bdi>
          </span>
        </Alert>
      )}
      {goes && s !== undefined && s.built.count > 0 && (
        <p className="wrap-anywhere text-ui-muted">
          빌드 결과도 삭제됩니다: <bdi>{listed(s.built)}</bdi>
        </p>
      )}
    </section>
  );
}
/** 이만큼 지나도 시작하지 않았으면 순서를 기다리는 것이다 — 보통은 곧 시작한다 */
const QUEUED_MS = 5_000;
export function Queued({ since }: { since: string | undefined }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (since === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), QUEUED_MS);
    return () => clearTimeout(timer);
  }, [since]);
  if (since === undefined || now - Date.parse(since) < QUEUED_MS) return null;
  return (
    <p role="status" className="text-sm text-ui-muted">
      순서를 기다리는 중입니다. 앞의 실행이 끝나면 시작합니다.
    </p>
  );
}
