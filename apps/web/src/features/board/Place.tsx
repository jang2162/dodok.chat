import type { BoardItemBrief, BoardTreeUnavailable } from "@dodok/shared";
import { BOARD_TREES_MAX } from "@dodok/shared";
import { Alert, Radio, RadioGroup } from "@develma/ui";
import { Field } from "@/ui/field";

type Place = BoardItemBrief["places"][number];
export type Where = "project" | "worktree";

/** 고른 에이전트가 일할 곳. 고르지 않았으면 비어 있을 때는 프로젝트, 다른 일이 있거나 하던 워크트리가 남아 있으면 워크트리 */
export function whereOf(place: Place | undefined, busy: boolean, want: Where | undefined): Where | undefined {
  const tree = place?.tree.ok === true;
  if (want === "worktree" && tree) return "worktree";
  if (want === "project" && !busy) return "project";
  if (tree && (busy || (place.tree.ok && place.tree.resumes))) return "worktree";
  return busy ? undefined : "project";
}

const SHORT: Record<BoardTreeUnavailable, string> = {
  not_git: "git 저장소가 아님",
  is_worktree: "이미 워크트리에서 일하는 에이전트",
  offline: "러너가 연결되지 않음",
  outdated: "러너 업데이트 필요",
  full: `${BOARD_TREES_MAX}개를 모두 사용 중`,
};
/** 나란히 할 수 없는 까닭과 할 일 */
const BLOCKED: Record<BoardTreeUnavailable, string> = {
  not_git: "프로젝트가 git 저장소가 아니라 워크트리를 만들 수 없습니다. 그 일이 끝난 뒤 맡기세요.",
  is_worktree:
    "이미 워크트리에서 일하는 에이전트라 새 워크트리를 만들 수 없습니다. 그 일이 끝난 뒤 맡기세요.",
  offline: "러너가 연결되지 않아 워크트리를 만들 수 없습니다. 러너를 실행하거나, 그 일이 끝난 뒤 맡기세요.",
  outdated: "나란히 맡기려면 러너를 업데이트하세요. 지금 버전에서는 그 일이 끝난 뒤 맡길 수 있습니다.",
  full: `프로젝트마다 워크트리는 ${BOARD_TREES_MAX}개까지입니다. 현황에서 끝난 워크트리를 삭제하세요.`,
};

/** 맡기기 창의 「작업 위치」 */
export function PlacePicker({
  place,
  busy,
  where,
  onChange,
}: {
  place: Place;
  /** 프로젝트에서 하는 다른 일 — 없으면 undefined */
  busy: string | undefined;
  where: Where | undefined;
  onChange: (where: Where) => void;
}) {
  const { tree } = place;
  // git 저장소가 아니면 고를 것이 없다. 비어 있으면 지금처럼 맡긴다
  if (busy === undefined && !tree.ok && (tree.why === "not_git" || tree.why === "is_worktree")) return null;
  return (
    <div className="flex flex-col gap-2">
      <Field label="작업 위치">
        <RadioGroup value={where ?? ""} onChange={(v) => onChange(v as Where)}>
          <Radio value="project" isDisabled={busy !== undefined}>
            이 프로젝트{" "}
            <span className="text-ui-muted">{busy ?? (place.from && <bdi>{place.from}</bdi>)}</span>
          </Radio>
          <Radio value="worktree" isDisabled={!tree.ok}>
            {tree.ok && tree.resumes ? "남아 있는 워크트리" : "새 워크트리"}{" "}
            <span className="text-ui-muted wrap-anywhere">{tree.ok ? tree.branch : SHORT[tree.why]}</span>
          </Radio>
        </RadioGroup>
      </Field>
      {busy !== undefined && !tree.ok && <Alert color="warn">{BLOCKED[tree.why]}</Alert>}
      {where === "worktree" && tree.ok && (
        <p className="text-sm text-ui-muted">
          {tree.resumes ? (
            "이 항목에서 하던 워크트리에서 이어 합니다."
          ) : (
            <>
              {place.from === undefined ? "프로젝트" : <bdi>{place.from}</bdi>}의 마지막 커밋에서 시작합니다.
              프로젝트의 커밋하지 않은 파일{place.changed ? ` ${place.changed}개` : ""}과 git이 무시하는
              파일(.env, 설치한 패키지)은 들어 있지 않습니다.
            </>
          )}
        </p>
      )}
    </div>
  );
}
