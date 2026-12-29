import {
  type BoardProject,
  type BoardProjectTree,
  type BoardView,
  PROJECT_FRESH_MS,
  type ProjectError,
  type ProjectPr,
  type ProjectPrError,
} from "@dodok/shared";
import { Alert, Badge, IconButton } from "@develma/ui";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronRightIcon, GitBranchIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import { josa } from "@/lib/josa";
import { cn } from "@/lib/utils";
import { toast } from "@/ui/toast";
import { fullTime, shortTime, useNames } from "./parts";
import { isClosed, stateText } from "./labels";
import { failText, useRefreshProjects } from "./queries";

// 브랜치 이름, 커밋과 PR 의 제목은 남이 쓴 글이다 — 마크다운이나 링크로 풀지 않고 글자 그대로 보인다. 주소는 서버가 https 이고 그 저장소의
// 호스트인 것만 준다

const runnerOf = (p: BoardProject, a: string, b: string) => `러너 ‘${p.runner}’${josa(p.runner, a, b)}`;
function errorText(p: BoardProject, error: ProjectError): string {
  switch (error) {
    case "offline":
      return p.fetchedAt
        ? `${runnerOf(p, "이", "가")} 연결되지 않아 ${fullTime(p.fetchedAt)}에 읽은 내용입니다.`
        : `${runnerOf(p, "이", "가")} 연결되지 않아 읽을 수 없습니다.`;
    case "outdated":
      return `${runnerOf(p, "을", "를")} 업데이트해야 프로젝트를 읽을 수 있습니다.`;
    case "not_git":
      return "git 저장소의 맨 위 폴더가 아니라 읽을 수 없습니다. 현황판 설정에서 연결을 해제하세요.";
    case "missing":
      return "프로젝트의 폴더를 찾을 수 없습니다. 폴더를 옮겼거나 지웠는지 확인하세요.";
    case "git_missing":
      return `러너 컴퓨터에 git이 없습니다. git을 설치하세요.`;
    case "failed":
      return "프로젝트를 읽지 못했습니다. 잠시 뒤 새로고침하세요.";
  }
}
export function prErrorText(error: ProjectPrError): string {
  switch (error) {
    case "gh_auth":
      return "PR을 읽지 못했습니다. 러너 컴퓨터에서 ‘gh auth login’을 실행하세요.";
    case "gh_missing":
      return "PR을 읽지 못했습니다. 러너 컴퓨터에 GitHub CLI(gh)를 설치하고 로그인하세요.";
    case "no_remote":
      return "PR을 읽지 못했습니다. 이 저장소에 GitHub 원격이 없습니다.";
    case "failed":
      return "PR을 읽지 못했습니다. 러너 컴퓨터의 GitHub 계정이 이 저장소를 볼 수 있는지 확인하세요.";
  }
}

const CHECKS: Record<ProjectPr["checks"], string> = {
  pass: "검사 통과",
  fail: "검사 실패",
  pending: "검사 중",
  none: "",
};
const prNote = (pr: ProjectPr) => [pr.draft ? "초안" : "", CHECKS[pr.checks]].filter(Boolean).join(" · ");

/** 한 줄의 사실들 — 덩어리마다 줄이 바뀐다 */
function factsOf({ status, prs, trees, otherTrees }: BoardProject): string[] {
  return [
    ...(status ? [status.branch ?? "브랜치 없음"] : []),
    ...(status?.changed ? [`변경된 파일 ${status.changed}`] : []),
    ...(status?.unpushed?.count ? [`push하지 않은 커밋 ${status.unpushed.count}`] : []),
    ...(prs?.total ? [`PR ${prs.total}`] : []),
    ...(trees.length + otherTrees > 0 ? [`워크트리 ${trees.length + otherTrees}`] : []),
  ];
}

const treeState = (t: BoardProjectTree): string => {
  if (!isClosed(t)) return stateText(t);
  if (t.state === "removing") return "삭제를 기다리는 중";
  return t.reason === "dirty" && t.changed ? `커밋하지 않은 파일 ${t.changed}개` : "남긴 워크트리";
};
function TreeList({ project: p, at }: { project: BoardProject; at: At }) {
  const { name } = useNames();
  if (p.trees.length + p.otherTrees === 0) return null;
  return (
    <ul aria-label="워크트리" className="flex flex-col gap-1">
      {p.trees.map((t) => (
        <li key={t.itemId + t.branch} className="flex min-w-0 items-start gap-2">
          <Link
            to="/c/$channelId/s/$conversationId/board/$itemId"
            params={{ ...at, itemId: t.itemId }}
            className="min-w-0 flex-1 rounded-ui wrap-anywhere hover:underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
          >
            <code className="font-mono text-[0.92em]">
              <bdi>{t.branch}</bdi>
            </code>{" "}
            <span className="text-ui-muted">
              {[`${t.number ?? ""}번`, isClosed(t) ? "닫힘" : t.assignee && name(t.assignee)]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </Link>
          <span className="shrink-0 text-ui-muted">{treeState(t)}</span>
        </li>
      ))}
      {p.otherTrees > 0 && <li className="text-xs text-ui-muted">다른 채널의 워크트리 {p.otherTrees}개</li>}
    </ul>
  );
}

type At = { channelId: string; conversationId: string };
function ProjectRow({ project: p, at }: { project: BoardProject; at: At }) {
  const [open, setOpen] = useState(false);
  const commits = p.status?.unpushed?.commits ?? [];
  const prs = p.prs?.items ?? [];
  const more = commits.length + prs.length + p.trees.length > 0;
  const facts = factsOf(p);
  const Icon = more ? (open ? ChevronDownIcon : ChevronRightIcon) : GitBranchIcon;
  const failing = prs.some((x) => x.checks === "fail");
  const head = (
    <>
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-ui-muted" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-start gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            <bdi>{p.name}</bdi>
          </span>
          {failing && !open && <Badge color="warn">검사 실패</Badge>}
        </span>
        {facts.length > 0 && (
          <span
            className={cn("flex min-w-0 items-start gap-2 text-xs text-ui-muted", p.error && "opacity-70")}
          >
            <span className="flex min-w-0 flex-1 flex-wrap">
              {facts.map((fact, i) => (
                <span key={i} className="max-w-full truncate">
                  <bdi>{fact}</bdi>
                  {i < facts.length - 1 && <span className="whitespace-pre"> · </span>}
                </span>
              ))}
            </span>
            {p.fetchedAt && (
              <time dateTime={p.fetchedAt} title={fullTime(p.fetchedAt)} className="shrink-0">
                {shortTime(p.fetchedAt)}
              </time>
            )}
          </span>
        )}
      </span>
    </>
  );
  const row = "flex w-full items-start gap-2 rounded-ui px-2.5 py-2 text-left";
  return (
    <li className="border-t first:border-t-0">
      {more ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={cn(
            row,
            "hover:bg-ui-hover focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none focus-visible:ring-inset",
          )}
        >
          {head}
        </button>
      ) : (
        <div className={row}>{head}</div>
      )}
      {open && more && (
        <div className="flex flex-col gap-2 pr-2.5 pb-2.5 pl-[34px] text-sm">
          <TreeList project={p} at={at} />
          {commits.length > 0 && (
            <ul aria-label="push하지 않은 커밋" className="flex flex-col gap-1">
              {commits.map((c, i) => (
                <li key={i} className="flex min-w-0 gap-2">
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    <bdi>{c.title}</bdi>
                  </span>
                  <span className="shrink-0 text-xs text-ui-muted">{shortTime(c.at)}</span>
                </li>
              ))}
              {p.status!.unpushed!.count > commits.length && (
                <li className="text-xs text-ui-muted">
                  그 밖에 커밋 {p.status!.unpushed!.count - commits.length}개
                </li>
              )}
            </ul>
          )}
          {prs.length > 0 && (
            <ul aria-label="열린 PR" className="flex flex-col gap-1">
              {prs.map((pr) => (
                <li key={pr.number} className="flex min-w-0 gap-2">
                  <a
                    href={pr.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-w-0 flex-1 rounded-ui wrap-anywhere hover:underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
                  >
                    PR {pr.number} <bdi>{pr.title}</bdi>
                  </a>
                  <span
                    className={cn("shrink-0", pr.checks === "fail" ? "text-ui-danger-text" : "text-ui-muted")}
                  >
                    {prNote(pr)}
                  </span>
                </li>
              ))}
              {p.prs!.total > prs.length && (
                <li className="text-xs text-ui-muted">그 밖에 PR {p.prs!.total - prs.length}개</li>
              )}
            </ul>
          )}
          {commits.length > 0 && p.status?.fetchedAt && (
            <p className="text-xs text-ui-muted">
              push 여부는 {fullTime(p.status.fetchedAt)}에 받은 원격이 기준입니다.
            </p>
          )}
        </div>
      )}
      {p.error && (
        <div className="px-2.5 pb-2.5">
          <Alert color="warn">{errorText(p, p.error)}</Alert>
        </div>
      )}
      {!p.error && p.prError && (
        <div className="px-2.5 pb-2.5">
          <Alert color="warn">{prErrorText(p.prError)}</Alert>
        </div>
      )}
      {p.triedAt === undefined && (
        <p role="status" className="px-2.5 pb-2.5 pl-[34px] text-xs text-ui-muted">
          읽는 중…
        </p>
      )}
    </li>
  );
}

/** 목록 맨 위의 프로젝트 — 접으면 한 줄이고, 읽지 못했으면 그 까닭까지 */
export function Projects({ projects, at }: { projects: BoardView["projects"]; at: At }) {
  if (projects.length === 0) return null;
  return (
    <section aria-label="프로젝트">
      <ul className="flex flex-col rounded-ui border">
        {projects.map((p) => (
          <ProjectRow key={p.id} project={p} at={at} />
        ))}
      </ul>
    </section>
  );
}

/** 현황을 열었을 때 오래된 것은 저절로 읽고, 누르면 지금 읽는다. 읽기만 해서 에이전트 사용량이 들지 않는다 */
export function RefreshProjects({
  boardId,
  channelId,
  projects,
}: {
  boardId: string;
  channelId: string;
  projects: BoardView["projects"];
}) {
  const refresh = useRefreshProjects(boardId, channelId);
  const stale = useEffectEvent(() =>
    projects.some((p) => p.triedAt === undefined || Date.now() - Date.parse(p.triedAt) > PROJECT_FRESH_MS),
  );
  const auto = useEffectEvent(() => refresh.mutate(true));
  useEffect(() => {
    if (stale()) auto();
  }, [boardId]);
  if (projects.length === 0) return null;
  return (
    <IconButton
      label="프로젝트 새로고침"
      size="sm"
      loading={refresh.isPending}
      icon={<RefreshCwIcon />}
      onClick={() =>
        refresh.mutate(false, { onError: (e) => toast.error(failText(e, "새로고침하지 못했습니다")) })
      }
    />
  );
}
