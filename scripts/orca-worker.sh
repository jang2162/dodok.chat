#!/bin/bash
# Orca 워커 수명주기 관리.
#   spawn <슬러그> <역할> [--model opus|sonnet] [--agent claude|opencode] [--brief <파일>] [--base <브랜치>]
#     모델: --model 이 있으면 그 값, 없으면 역할 기본값이다.
#     에이전트: --agent 가 없으면 claude. opencode 는 같은 별칭을 anthropic/<판> 모델 id 로 바꿔 띄운다.
#   attach <슬러그> <역할> [--model ...] [--agent ...] [--brief <파일>] [--terminal <핸들>] [--force]
#     --terminal 이 없으면 살아 있는 에이전트 터미널을 재사용하되, review 는 늘 새로 띄운다
#     (리뷰어는 구현자와 다른 세션이어야 한다).
#   status [--porcelain]
#   wait [--timeout-ms <n>]       # Orca 가 깨우지 못하는 셸에서만 쓴다. 0=받았다, 3=타임아웃(체크포인트), 1=check 가 오류로 답했다
#   reap <슬러그> | --all-merged [--base <브랜치>] [--force]
#   stop <슬러그> | --all [--force] [--dry-run]   # 끝난 워커를 회수하고 워크트리의 터미널만 정지
#   keep <슬러그> [--remove]
#   sync-config [<워크트리경로>]   # 최상위 .env 를 워크트리로 복사하고 guideline apply 로 AGENTS.md 를, codegraph init 으로 인덱스를 만든다
#
# 정본: docs/guides/worktree-workflow.md (절차·근거는 그 문서가 갖는다)
# bash 3.2 에서 동작해야 한다 — 연관배열·mapfile·${var^^} 금지.

set -u

# Orca CLI 실행파일. 테스트는 ORCA_CLI_COMMAND 로 스텁을 주입한다.
#
# **응답을 파싱하는 `orchestration` 호출에는 `--full` 을 붙인다.** Orca 1.4.246 부터
# `--json` 기본 응답이 짧은 모양이 됐다 — `run-current` 는 `.result.run.id` 대신
# `.result.runId`, `task-create` 는 `.result.taskId`, `worker-list` 항목은 `workerState`·
# `dispatchStatus`·`agentTerminalHandle`·`resource` 가 없고, `check` 는 `count`·`deliveryId`
# 가 없다. 옛 모양을 파싱하던 이 스크립트는 오류 없이 어긋났다(태스크를 만들고도
# 「task-create 실패」, worker_done 을 소비하고도 「아직 신호 없음」). `--full` 이면 옛 모양이
# 그대로 온다. `terminal`·`worktree`·`status` 명령은 `--full` 이 없고 모양도 그대로다.
# **`--full` 을 모르는 옛 Orca 는 지원하지 않는다**(1.4.246 이상) — 그 판은 invalid_argument 로
# 거절하므로 조용히 어긋나지 않고 실패로 드러난다.
orca_cli() {
  if [ -n "${ORCA_CLI_COMMAND:-}" ]; then
    printf '%s\n' "$ORCA_CLI_COMMAND"
  elif [ "$(uname -s)" = "Linux" ]; then
    printf 'orca-ide\n'
  else
    printf 'orca\n'
  fi
}

# 역할별 기본 모델을 정하고, 재정의가 있으면 그것을 쓴다.
# 사용: resolve_model <역할> [재정의]
resolve_model() {
  local role="$1"
  local override="${2:-}"
  local default_model

  case "$role" in
    implement|review) default_model=opus ;;
    verify|chore)     default_model=sonnet ;;
    *)
      printf '알 수 없는 역할: %s (implement|review|verify|chore 중 하나)\n' "$role" >&2
      return 1
      ;;
  esac

  if [ -z "$override" ]; then
    printf '%s\n' "$default_model"
    return 0
  fi

  case "$override" in
    opus|sonnet)
      printf '%s\n' "$override"
      ;;
    *)
      printf '허용되지 않은 모델: %s (opus|sonnet 별칭만 쓴다)\n' "$override" >&2
      return 1
      ;;
  esac
}

# 워커 기동에 쓸 모델을 고른다. 결과는 전역 WM_MODEL·WM_SOURCE 에 둔다.
# 사용: select_worker_model <역할> <기본모델> <재정의>
select_worker_model() {
  local role="$1" default_model="$2" override="$3"
  WM_MODEL="$default_model"
  if [ -n "$override" ]; then
    WM_SOURCE="--model 재정의, 역할 $role"
  else
    WM_SOURCE="역할 기본값 $role"
  fi
}

# 워커 에이전트를 고르고 그 에이전트가 받는 모델 id 를 WM_AGENT·WM_AGENT_MODEL 에 둔다.
# claude 는 별칭(opus|sonnet)을 그대로, opencode 는 provider/model id 로 바꾼다 — opencode 는 별칭을 모른다.
# 사용: select_worker_agent <에이전트> <모델별칭>
select_worker_agent() {
  local agent="${1:-claude}" model="$2"
  case "$agent" in
    claude)   WM_AGENT=claude; WM_AGENT_MODEL="$model" ;;
    opencode)
      WM_AGENT=opencode
      case "$model" in
        opus)   WM_AGENT_MODEL="${ORCA_OPENCODE_OPUS_MODEL:-anthropic/claude-opus-5-5}" ;;
        sonnet) WM_AGENT_MODEL="${ORCA_OPENCODE_SONNET_MODEL:-anthropic/claude-sonnet-5-5}" ;;
        *)      WM_AGENT_MODEL="$model" ;;
      esac
      ;;
    *)
      printf '허용되지 않은 에이전트: %s (claude|opencode)\n' "$agent" >&2
      return 1
      ;;
  esac
}

# 요약에 쓰는 모델 표기. 사용: model_label  (WM_* 를 읽는다)
model_label() {
  printf '%s (%s)' "${WM_AGENT_MODEL:-$WM_MODEL}" "$WM_SOURCE"
}

# 워커가 아직 도는 중인지.
# 실물 측정: 도는 워커의 agents[].state 는 running 이 아니라 working 이었다.
# 상태 목록이 문서화돼 있지 않으므로 done/none 만 끝난 것으로 보고 나머지는 전부
# 도는 것으로 친다 — 모르는 상태를 만나면 "덜 지우는 쪽"으로 틀린다.
is_worker_live() {
  case "${1:-}" in
    done|none|"") printf 'no\n' ;;
    *)            printf 'yes\n' ;;
  esac
}

# 워크트리 하나의 상태를 판정한다.
# 사용: classify_worktree <워커상태> <살아있는터미널수> <병합여부(yes|no)> <미커밋수>
classify_worktree() {
  local state="$1" live="$2" merged="$3" dirty="$4"

  # 도는 워커가 최우선이다. 기다리는 중에 경고를 내면 신호가 무뎌진다.
  if [ "$(is_worker_live "$state")" = "yes" ]; then
    printf 'waiting\n'
    return 0
  fi

  # 끝났는데 터미널이 남아 있으면 병합 여부와 무관하게 회수 대상이다.
  if [ "$state" = "done" ] && [ "$live" -gt 0 ]; then
    printf 'recover\n'
    return 0
  fi

  # F4: agent 기록이 없는데 터미널이 살아 있으면 폐기 대상이 아니다.
  # 갓 spawn 한 워크트리가 정확히 이 모양이다 — base 와 같은 커밋(merged),
  # 파일 미변경(dirty 0), agent 미등록(none). 세 조건이 두 관문을 그대로
  # 통과해 방금 띄운 워커가 지워진다. 터미널이 붙어 있으면 기다린다.
  if [ "$live" -gt 0 ]; then
    printf 'waiting\n'
    return 0
  fi

  if [ "$merged" = "yes" ]; then
    if [ "$dirty" -gt 0 ]; then
      printf 'blocked\n'
    else
      printf 'reap\n'
    fi
    return 0
  fi

  printf 'active\n'
}

# 워크트리에 보호 표시가 있나.
#
# git 관점의 "정리 가능"(병합됐고 미커밋 없음)과 사람 관점의 "다 썼다"는 다르다.
# 실측: 커밋이 전부 main 에 들어가고 미커밋도 0인 워크트리 셋을
# reap --all-merged 가 지웠는데, 사용자가 계속 쓰던 작업 환경이었다.
# 코드 손실은 없었지만 체크아웃과 터미널이 사라졌다. 그 판단은 사람만 할 수 있다.
#
# `git worktree lock` 도 같은 뜻으로 본다 — 사람이 git 으로 잠근 것을 Orca 쪽에서 지우지 않는다.
is_kept() {
  [ -f "$1/.orca-keep" ] || is_locked "$1"
}

is_locked() {
  local dir
  dir="$(git -C "$1" rev-parse --absolute-git-dir 2>/dev/null)" || return 1
  [ -f "$dir/locked" ]
}

# 보호된 까닭과 푸는 법. 사용: keep_hint <슬러그> <경로>
keep_hint() {
  if [ -f "$2/.orca-keep" ]; then
    printf '.orca-keep — 해제는 %s keep %s --remove' "$(basename "$0")" "$1"
  else
    printf 'git 잠금 — 해제는 git worktree unlock %s' "$2"
  fi
}

# 작업 폴더가 그 디렉터리 안인 프로세스의 pid 를 한 줄에 하나씩 낸다. 못 재면 rc=1.
# 앞부분만 맞춰 보면 `<경로>2` 같은 옆 워크트리의 프로세스까지 잡힌다 — 같거나 `<경로>/` 아래만 고른다.
pids_in_path() {
  local target out
  command -v lsof >/dev/null 2>&1 || return 1
  target="$(cd "$1" 2>/dev/null && pwd -P)" || return 0
  # lsof 는 못 여는 프로세스가 하나만 있어도 1 로 끝난다. 실패는 빈 출력으로 가른다(자기 셸은 늘 잡힌다).
  out="$(lsof -a -d cwd -Fpn 2>/dev/null)"
  [ -n "$out" ] || return 1
  printf '%s\n' "$out" | TARGET="$target" awk '
    /^p/ { p = substr($0, 2) }
    /^n/ { d = substr($0, 2); w = ENVIRON["TARGET"]; if (d == w || index(d, w "/") == 1) print p }'
}

# 지우기 전 마지막 관문. 디렉터리를 지워도 거기서 띄운 프로세스는 부모 없이 남아 포트와 CPU 를 잡는다.
# 터미널을 닫은 직후에는 셸이 끝나는 중일 수 있어 잠깐 기다렸다 판정한다.
# 무엇인지는 사람이 본다 — 대신 끄지 않고, 살아 있는 터미널처럼 --force 로도 넘지 않는다.
process_gate() {
  local slug="$1" path="$2" tries="${ORCA_WORKER_PROC_TRIES:-10}" i=0 pids
  while :; do
    if ! pids="$(pids_in_path "$path")"; then
      printf '%s: 그 안에서 도는 프로세스를 재지 못했다(lsof) — 지우지 않았다\n' "$slug" >&2
      return 1
    fi
    [ -n "$pids" ] || return 0
    i=$((i + 1))
    [ "$i" -lt "$tries" ] || break
    sleep 0.5
  done
  printf '%s: 그 안에서 도는 프로세스가 있어 지우지 않았다. 무엇인지 보고 끈 뒤 다시 reap 한다:\n' "$slug" >&2
  ps -o pid=,ppid=,etime=,command= -p "$(printf '%s' "$pids" | paste -sd, -)" 2>/dev/null \
    | cut -c1-160 | sed 's/^/    /' >&2
  return 1
}

# 지금 이 명령이 그 경로 안에서 돌고 있는가.
#
# **글자로 비교하면 안 된다.** `$PWD` 는 논리 경로(심링크를 따라가지 않은 표기)이고
# Orca 와 git 이 주는 path 는 실물 경로다. 심링크를 사이에 두면 같은 디렉터리가
# 서로 다른 문자열이 되어 **가드가 통째로 빠진다** — 자기 발밑의 터미널을 끄고
# 자기가 서 있는 워크트리를 지운다. 그래서 양쪽을 실물 경로로 맞춘 뒤 비교한다.
# 두 표기 중 하나만 걸려도 「안에 있다」로 본다 — 모르면 건드리지 않는 쪽으로 틀린다.
is_inside_path() {
  local path="$1" here target
  here="$(cd "$PWD" 2>/dev/null && pwd -P)"
  [ -n "$here" ] || here="$PWD"
  target="$(cd "$path" 2>/dev/null && pwd -P)"
  [ -n "$target" ] || target="$path"
  case "$here/" in
    ("$target"/*) return 0 ;;
  esac
  case "$PWD/" in
    ("$path"/*) return 0 ;;
  esac
  return 1
}

# 판정 토큰이 사람 손을 요구하는 상태인지.
is_unsettled() {
  case "$1" in
    recover|blocked|reap|orphan) printf 'yes\n' ;;
    *)                    printf 'no\n' ;;
  esac
}

# 이 저장소 최상위 경로. 테스트는 ORCA_WORKER_REPO_ROOT 로 주입한다.
repo_root() {
  if [ -n "${ORCA_WORKER_REPO_ROOT:-}" ]; then
    printf '%s\n' "$ORCA_WORKER_REPO_ROOT"
  else
    git rev-parse --show-toplevel
  fi
}

# 이 저장소의 Orca repoId. 최상위 경로와 일치하는 워크트리에서 얻는다.
repo_id() {
  if [ -n "${ORCA_WORKER_REPO_ID:-}" ]; then
    printf '%s\n' "$ORCA_WORKER_REPO_ID"
    return 0
  fi
  "$(orca_cli)" worktree ps --json 2>/dev/null \
    | jq -r --arg root "$(repo_root)" \
        '.result.worktrees[] | select(.path == $root) | .repoId' \
    | head -1
}

# 이 저장소의 비-최상위 워크트리를 탭 구분 행으로 낸다.
#   <슬러그>\t<워커상태>\t<터미널수>\t<경로>\t<브랜치>
# 워커 상태는 agents 중 가장 최근 것을 쓰고, 없으면 none.
# repoId 는 같은 응답 안에서 뽑는다. 예전에는 repo_id() 가 worktree ps 를
# 한 번 더 불러서 호출 한 번에 Orca 왕복이 두 번이었다(실측 0.16초/회).
collect_worktrees() {
  "$(orca_cli)" worktree ps --json 2>/dev/null \
    | jq -r --arg root "$(repo_root)" --arg forced "${ORCA_WORKER_REPO_ID:-}" '
        .result.worktrees as $w
        | ( if $forced != "" then $forced
            else ( first($w[] | select(.path == $root) | .repoId) // "" ) end ) as $repo
        | $w[]
        | select(.repoId == $repo)
        | select(.isMainWorktree != true)
        # 슬러그는 경로의 마지막 이름이다(`.worktrees/<저장소>/<슬러그>`) — `displayName` 이 아니다.
        # Orca 는 워커의 브랜치 이름을 바꾸며 displayName 도 바꾼다(실물: orca-1246 이
        # 「Fix orca worker orca」가 됐다). 그 이름을 쓰면 spawn 이 준 슬러그로 reap·stop·keep 이
        # 「없다」가 되고, 잔해 판정(collect_orphans 의 basename 비교)과도 어긋난다.
        | [ (.path | sub("/+$"; "") | split("/") | last),
            # F3: 마지막 원소 하나가 아니라 "살아 있는 agent 가 하나라도 있는가"다.
            # 실물은 한 워크트리에 agent 가 여럿 붙고 순서 보장이 없다.
            ( [ .agents[]? | .state ] as $st
              | ( $st | map(select(. != "done" and . != "none")) | first )
                // ( $st | last ) // "none" ),
            ( .liveTerminalCount // 0 ),
            .path,
            ( .branch | sub("^refs/heads/"; "") )
          ]
        | @tsv'
}

# 슬러그로 이 저장소 워크트리의 경로를 낸다(collect_worktrees 기준 — 슬러그는 경로의 마지막 이름).
# 없으면 아무것도 내지 않는다.
worktree_path_for_slug() {
  collect_worktrees | awk -F'\t' -v s="$1" '$1 == s { print $4; exit }'
}

# 옛 Orca 자리(`<최상위>/.worktrees/<저장소>`). **워크트리를 찾는 데 쓰지 않는다** — 지금 자리는
# Orca 설정이 정하고(worktree_id_for_slug 주석), 스크립트는 Orca 응답으로 찾는다. 여기서는
# collect_orphans 가 옛 자리의 잔해도 훑게 하는 데만 쓴다. 워크트리 안에서 실행돼도 최상위
# 체크아웃을 기준으로 잡아야 한다 — git-common-dir 은 어느 워크트리에서 불러도 최상위의
# .git 을 가리킨다(실측).
worktrees_dir() {
  if [ -n "${ORCA_WORKER_WORKTREES_DIR:-}" ]; then
    printf '%s\n' "$ORCA_WORKER_WORKTREES_DIR"
    return 0
  fi
  local main
  main="$(main_checkout)"
  printf '%s/.worktrees/%s\n' "$main" "$(basename "$main")"
}

# 최상위 체크아웃 경로. repo_root 와 달리 **워크트리 안에서 실행돼도 최상위를 낸다** —
# git-common-dir 은 어느 워크트리에서 불러도 최상위의 .git 을 가리킨다(실측).
# git 이 답하지 못하면(테스트의 가짜 경로 등) repo_root 로 물러난다.
main_checkout() {
  local root common
  root="$(repo_root)"
  common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"
  if [ -n "$common" ]; then
    dirname "$common"
  else
    printf '%s\n' "$root"
  fi
}

# Orca 도 git 도 모르는 고아 디렉터리를 낸다. <슬러그>\t<경로>
#
# collect_worktrees 는 Orca 가 보고하는 워크트리만 센다. 이미 제거된 워크트리의
# 껍데기(node_modules·.turbo 같은 산출물만 남은 디렉터리)는 Orca 도 git 도 모르므로 열거되지
# 않았고, 그래서 실제로 쌓인 잔해에 status 도 reap 도 닿지 못했다.
# 사용: collect_orphans [<collect_worktrees 행(탭 구분, 줄바꿈 구분)>]
# 호출자가 collect_worktrees 결과를 이미 갖고 있으면 넘겨라 — 안 넘기면
# Orca 왕복이 한 번 더 생기고, 훅은 이것을 매 프롬프트마다 문다.
collect_orphans() {
  local dir main repo_name rows live_list known scan sd p d slug
  dir="$(worktrees_dir)"
  main="$(main_checkout)"
  repo_name="$(basename "$main")"

  live_list="$(git -C "$(repo_root)" worktree list --porcelain 2>/dev/null \
    | sed -n 's|^worktree ||p')"
  if [ $# -gt 0 ]; then
    rows="$1"
  else
    rows="$(collect_worktrees)"
  fi
  known="$(printf '%s\n' "$rows" | cut -f1)"

  # 훑는 디렉터리:
  #   - 옛 Orca 자리 `.worktrees/<저장소>` 와 그 부모 `.worktrees` — git worktree add 는
  #     `.worktrees/<슬러그>` 에 만든다(AGENTS.md 의 대체 절차). 한쪽만 훑으면 옛 경로의 잔해가 영원히
  #     보이지 않는다: 실측으로 .worktrees/ 바로 아래 껍데기 12개가 status·reap 양쪽에서
  #     누락돼 있었다.
  #   - **Orca 가 아는 워크트리들의 부모 디렉터리** — 자리는 Orca 설정이 정하므로(기본
  #     `~/orca/workspaces/<저장소>/`) 지금 자리의 잔해는 거기 쌓인다.
  # 부모 디렉터리는 **이름이 이 저장소 이름일 때만** 훑는다. 여기서 낸 것은 reap 이 지우므로, 저장소와
  # 무관한 디렉터리(예: 워크트리를 홈 바로 아래에 두는 설정이면 홈 전체)를 잔해로 읽으면 안 된다 —
  # 옛 `.worktrees/<저장소>/` 와 같은 안전 조건이다(Orca 는 저장소마다 `<기준>/<저장소>/<슬러그>` 로 만든다).
  # 그 디렉터리가 체크아웃 자신(`.git` 이 있다 — 최상위·워크트리)이면 훑지 않는다 — 그 안의
  # `apps/`·`packages/` 가 잔해로 읽힌다.
  scan="$dir
$(dirname "$dir")"
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    # 실물 경로로 맞춘다 — Orca 가 준 표기와 git 이 준 표기(`/var` 대 `/private/var`)가 다르면
    # 같은 디렉터리를 두 번 훑어 잔해를 두 번 낸다.
    sd="$(cd "$(dirname "$p")" 2>/dev/null && pwd -P)" || continue
    [ "$(basename "$sd")" = "$repo_name" ] || continue
    [ -e "$sd/.git" ] && continue
    case "
$scan
" in
      (*"
$sd
"*) continue ;;
    esac
    scan="$scan
$sd"
  done <<EOF
$(printf '%s\n' "$rows" | cut -f4)
EOF

  while IFS= read -r sd; do
    [ -n "$sd" ] || continue
    for d in "$sd"/*; do
      [ -d "$d" ] || continue
      # 훑는 디렉터리 자신(`.worktrees/<저장소>`)은 워크트리가 아니라 상위 묶음이다.
      case "
$scan
" in
        (*"
$d
"*) continue ;;
      esac
      # 실물 git 워크트리면 고아가 아니다.
      case "
$live_list
" in
        (*"
$d
"*) continue ;;
      esac
      # Orca 가 알고 있으면 고아가 아니다(collect_worktrees 가 이미 다룬다).
      slug="$(basename "$d")"
      case "
$known
" in
        (*"
$slug
"*) continue ;;
      esac
      printf '%s\t%s\n' "$slug" "$d"
    done
  done <<EOF
$scan
EOF
}

# 브랜치가 기준 브랜치에 전부 들어갔는지.
# 사용: git_merged <브랜치> <기준브랜치> [저장소경로]
git_merged() {
  local branch="$1" base="$2" root="${3:-$(repo_root)}"
  if git -C "$root" merge-base --is-ancestor "$branch" "$base" 2>/dev/null; then
    printf 'yes\n'
  else
    printf 'no\n'
  fi
}

# 워크트리의 미커밋 변경 개수(추적되지 않는 파일 포함).
git_dirty_count() {
  local path="$1"
  if [ ! -d "$path" ]; then
    printf '0\n'
    return 0
  fi
  git -C "$path" status --porcelain 2>/dev/null | grep -c '' | tr -d ' '
}

# 사람이 읽는 표에서 토큰별로 붙일 다음 행동.
next_action() {
  case "$1" in
    (recover)
      # F11: recover 가 blocked 보다 먼저 걸리므로 미커밋 정보가 사라졌다.
      # 시킨 대로 reap 을 부르면 게이트가 거부한다 — 그 사실을 여기서 말한다.
      if [ "${3:-0}" -gt 0 ]; then
        printf '회수: 미커밋 %s개를 먼저 커밋하거나 버려야 reap %s 가 통과한다\n' "$3" "$2"
      else
        printf '회수: reap %s\n' "$2"
      fi
      ;;
    (reap)    printf '폐기: reap %s\n' "$2" ;;
    (blocked) printf '미커밋 %s개 — 커밋하거나 버린 뒤 reap %s\n' "$3" "$2" ;;
    (orphan)  printf '잔해 디렉터리 — reap %s 로 제거\n' "$2" ;;
    (orphan-live)
      # 잔해로 보이지만 터미널이 붙어 있다. reap 이 거부하므로 명령을 권하지 않는다.
      printf '잔해 디렉터리인데 터미널 %s개가 붙어 있다 — 그 터미널을 끝내야 제거된다\n' "$3"
      ;;
    (keep)    printf '보호됨(%s)\n' "$3" ;;
    (dispatched)
      # 워커가 끝난 것처럼 보이지만 dispatch 가 아직 진행 중이다(`live_dispatch_in`).
      printf 'dispatch %s 진행 중 — 회수하지 않는다(사람의 답을 기다리는 워커일 수 있다)\n' "$3"
      ;;
    (waiting) printf '대기 중\n' ;;
    (*)       printf '작업 중\n' ;;
  esac
}

cmd_status() {
  local porcelain=no base=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --porcelain) porcelain=yes; shift ;;
      --base)      base="${2:-}"; shift 2 ;;
      *)           printf 'status: 알 수 없는 인자 %s\n' "$1" >&2; return 2 ;;
    esac
  done
  [ -n "$base" ] || base="$(git -C "$(repo_root)" branch --show-current)"

  local unsettled=0 printed_header=no rows tl=""
  local slug state live path branch merged dirty token
  local repo="" wl="" wl_rc=- live_dispatch="" branch_label
  rows="$(collect_worktrees)"

  while IFS="$(printf '\t')" read -r slug state live path branch; do
    [ -n "$slug" ] || continue
    merged="$(git_merged "$branch" "$base")"
    dirty="$(git_dirty_count "$path")"
    # 보호 표시는 무엇보다 먼저 본다. 사람이 쓰는 중이라고 밝힌 워크트리다.
    if is_kept "$path"; then
      token=keep
    else
      token="$(classify_worktree "$state" "$live" "$merged" "$dirty")"
    fi
    # 손을 요구하는 판정은 dispatch 로 한 번 더 잰다(`live_dispatch_in`). 목록은 그런 행이
    # 있을 때 한 번만 읽는다 — 대부분의 실행(훅이 매 프롬프트 부른다)은 왕복이 늘지 않는다.
    # 못 읽으면 판정을 바꾸지 않는다(이전과 같은 표가 나온다).
    #
    # **여기서는 `all_workers` 를 부르지 않고 한 장만 읽는다**(`status_workers`). 모든 Run 을
    # 끝까지 읽으면 개발 머신에서 16초(Run 100개 넘게·4816행)였고, 이 함수를 부르는
    # 훅의 시간 한도는 15초다 — 넘으면 훅이 죽어 현황이 통째로 사라진다. reap·stop 은 끝까지 읽는다.
    live_dispatch=""
    case "$token" in
      (recover|reap|blocked)
        [ "$wl_rc" != "-" ] || { wl="$(status_workers)"; wl_rc=$?; }
        if [ "$wl_rc" -eq 0 ]; then
          [ -n "$repo" ] || repo="$(repo_id)"
          live_dispatch="$(live_dispatch_in "$repo::$path" "$wl")"
          [ -z "$live_dispatch" ] || token=dispatched
        fi
        ;;
    esac
    [ "$(is_unsettled "$token")" = "yes" ] && unsettled=$((unsettled + 1))
    if [ "$merged" != yes ]; then
      branch_label=ahead
    elif [ "$(branch_without_commits "$branch")" = yes ]; then
      branch_label=nocommit
    else
      branch_label=merged
    fi

    if [ "$porcelain" = "yes" ]; then
      printf '%s\t%s\t%s\t%s\t%s\n' "$token" "$slug" "$state" "$live" "$dirty"
    else
      if [ "$printed_header" = "no" ]; then
        # 한글은 printf 의 %-14s 가 바이트로 세어 열이 어긋난다. 헤더는 ASCII 로 쓴다.
        printf '%-14s %-8s %6s %8s  → %s\n' "SLUG" "WORKER" "TERMS" "BRANCH" "다음 행동"
        printed_header=yes
      fi
      printf '%-14s %-8s %6s %8s  → %s\n' \
        "$slug" "$state" "$live" "$branch_label" \
        "$(next_action "$token" "$slug" "$(case "$token" in
          (dispatched) printf '%s' "$live_dispatch" ;;
          (keep)       keep_hint "$slug" "$path" ;;
          (*)          printf '%s' "$dirty" ;;
        esac)")"
    fi
  done <<EOF
$rows
EOF

  # F7: Orca 도 git 도 모르는 잔해 디렉터리. 지금까지 status 에 보이지 않았다.
  # 터미널 수는 세어서 낸다 — 0 을 찍고 넘어가면 워커가 도는 디렉터리가 "제거 대상"으로
  # 보이고, 그 표를 읽은 사람이 reap 을 부른다.
  while IFS="$(printf '\t')" read -r slug path; do
    [ -n "$slug" ] || continue
    # 잔해가 있을 때만 목록을 받는다 — 잔해가 없는 실행(대부분)은 왕복이 0이다.
    # 히어독 루프라 이 대입이 다음 반복까지 살아 있다.
    [ -n "$tl" ] || tl="$("$(orca_cli)" terminal list --json 2>/dev/null)"
    live="$(terminals_at_path "$path" "$tl")"
    if [ "$live" = "0" ]; then
      token=orphan
      unsettled=$((unsettled + 1))
    else
      token=orphan-live
    fi
    if [ "$porcelain" = "yes" ]; then
      printf '%s\t%s\t-\t%s\t0\n' "$token" "$slug" "$live"
    else
      if [ "$printed_header" = "no" ]; then
        # 한글은 printf 의 %-14s 가 바이트로 세어 열이 어긋난다. 헤더는 ASCII 로 쓴다.
        printf '%-14s %-8s %6s %8s  → %s\n' "SLUG" "WORKER" "TERMS" "BRANCH" "다음 행동"
        printed_header=yes
      fi
      printf '%-14s %-8s %6s %8s  → %s\n' "$slug" "-" "$live" "orphan" \
        "$(next_action "$token" "$slug" "$live")"
    fi
  done <<EOF
$(collect_orphans "$rows")
EOF

  [ "$unsettled" -eq 0 ]
}

# 폐기해도 되는지 확인한다. 어떤 삭제도 이 함수를 통과한 뒤에만 한다.
# 사용: reap_gate <슬러그> <브랜치> <경로> <기준브랜치> <force(yes|no)>
reap_gate() {
  local slug="$1" branch="$2" path="$3" base="$4" force="$5"
  local merged dirty blocked=no

  merged="$(git_merged "$branch" "$base" "$path")"
  dirty="$(git_dirty_count "$path")"

  if [ "$merged" != "yes" ]; then
    if [ "$force" = "yes" ]; then
      printf '[force] %s: %s 에 들어가지 않은 커밋을 버린다:\n' "$slug" "$base" >&2
      git -C "$path" log --oneline "$base..$branch" 2>/dev/null | sed 's/^/    /' >&2
    else
      printf '%s: %s 에 병합되지 않은 커밋이 있다. --force 로만 지운다\n' "$slug" "$base" >&2
      git -C "$path" log --oneline "$base..$branch" 2>/dev/null | sed 's/^/    /' >&2
      blocked=yes
    fi
  fi

  if [ "$dirty" -gt 0 ]; then
    if [ "$force" = "yes" ]; then
      printf '[force] %s: 미커밋 %s개를 버린다:\n' "$slug" "$dirty" >&2
      git -C "$path" status --porcelain 2>/dev/null | sed 's/^/    /' >&2
    else
      printf '%s: 미커밋 변경 %s개가 있다. 커밋하거나 --force 로만 지운다\n' "$slug" "$dirty" >&2
      git -C "$path" status --porcelain 2>/dev/null | sed 's/^/    /' >&2
      blocked=yes
    fi
  fi

  [ "$blocked" = "no" ]
}

# 커서 페이지를 끝까지 따라가며 응답을 한 장에 한 줄(jq -c)씩 낸다.
# 사용: orca_pages <다음 커서의 jq 경로> <orca 인자...>
#
# **끝까지 읽지 못하면 rc=1 이다.** 첫 장에서 멈추면 뒷장의 항목은 「없다」로 보이고,
# 그 「없다」는 종료코드로 성공과 구별되지 않는다. 그래서 셋을 모두 실패로 친다 —
# 한 장이라도 못 읽었다, 이미 받은 커서가 다시 왔다(끝나지 않는 페이지),
# 장 수가 `ORCA_WORKER_MAX_PAGES`(기본 1000)에 닿았는데 아직 남았다.
orca_pages() {
  local next_path="$1" out cur="" seen=" " pages=0
  local max="${ORCA_WORKER_MAX_PAGES:-1000}"
  shift
  while :; do
    if [ -n "$cur" ]; then
      out="$("$(orca_cli)" "$@" --cursor "$cur" 2>/dev/null)" || return 1
    else
      out="$("$(orca_cli)" "$@" 2>/dev/null)" || return 1
    fi
    printf '%s' "$out" | jq -c -e 'select(type == "object" and .ok != false)' 2>/dev/null || return 1
    pages=$((pages + 1))
    cur="$(printf '%s' "$out" | jq -r "$next_path // empty" 2>/dev/null)"
    [ -n "$cur" ] || return 0
    case "$seen" in
      (*" $cur "*)
        printf '  경고: %s %s 가 이미 받은 커서를 다시 냈다 — 페이지가 끝나지 않는다\n' "$1" "$2" >&2
        return 1
        ;;
    esac
    seen="$seen$cur "
    if [ "$pages" -ge "$max" ]; then
      printf '  경고: %s %s 가 %s장을 넘는다(ORCA_WORKER_MAX_PAGES) — 끝까지 읽지 못했다\n' \
        "$1" "$2" "$max" >&2
      return 1
    fi
  done
}

# `worker-list` 의 모든 항목을 끝까지, 모든 Run 에서 읽어 응답을 한 장에 한 줄씩 낸다.
#
# **목록을 끝까지, 모든 Run 에서 읽는다.** `worker-list` 는 `--run` 이 없으면 부른 터미널에
# 묶인 Run 만 내고, 묶인 Run 이 없을 때만 모든 Run 을 낸다. 한 번에 최신 100행만 내므로
# 나머지는 `page.nextCursor` 로 이어 받는다 — 첫 페이지만 읽으면 오래된 dispatch 와 다른
# Run 의 dispatch 는 「증명된 dispatch 없음」으로 보인다. 그래서 첫 장의 `scope.source` 가
# `all` 이 아니면(`spawn` 이 Run 을 묶은 조율자 터미널이 그렇다) `run-list` 의 Run 을 하나씩
# `--run` 으로 읽는다. 「모든 Run」을 고르는 옵션은 `worker-list --help` 에 없다 — 그래서
# 묶인 터미널에서는 Run 수만큼 왕복한다. `run-list` 에 없는 Run 은 볼 수 없다.
#
# **Run 별 읽기는 동시에 돈다(`ORCA_WORKER_LIST_JOBS`, 기본 8).** `run-list` 는 이 머신의
# 모든 프로젝트 Run 을 내고 Run 에는 저장소 표시가 없어 미리 거를 수 없다 —
# 실물에서 Run 242개·dispatch 5217행이었고, 순서대로 읽으면 이 함수 한 번이 Orca 호출
# 266번·67초였다(`attach`·`stop`·`reap` 이 출력 없이 1분 넘게 멈춘 원인). 호출 수는 그대로이고
# 겹쳐 부를 뿐이라 판정은 같다 — 같은 실물에서 일꾼 8개로 10초. 받은 장은 문자열에 이어 붙이지
# 않고 파일에 쌓는다 — 9MB 로 자라는 문자열을 Run 마다 다시 복사하는 데만 8초쯤 들었다.
# 같은 Run 은 한 번만 읽는다 — `run-list` 의 장 사이에 Run 이 새로 생기면 같은 Run 이 두 장에
# 걸쳐 올 수 있고, 두 번 읽으면 같은 dispatch 를 두 번 회수하고 두 번 센다.
#
# **순서.** 한 목록 안에서는 최신순이다(`worker-list --help`). 항목에는 시각 필드가 없어
# 호출자가 정렬할 수 없다 — 묶인 Run 의 장이 먼저, 그 뒤가 `run-list` 순서다(동시에 읽어도
# 이어 붙이는 순서는 이것이다).
# 못 읽으면 rc=1 이다(「0건」과 다르다 — `orca_pages`). Run 하나라도 못 읽으면 rc=1 이다.
#
# 본문이 서브셸이라 임시 디렉터리를 EXIT 트랩으로 지운다.
all_workers() (
  dir="$(mktemp -d "${TMPDIR:-/tmp}/orca-worker-list.XXXXXX")" || exit 1
  trap 'rm -rf "$dir"' EXIT
  orca_pages '.result.page.nextCursor' orchestration worker-list --json --full >"$dir/0" || exit 1
  # 범위는 첫 장의 `scope` 가 말한다. 그것을 싣지 않는 CLI 는 Run 범위가 생기기 전 것이라
  # 늘 모든 dispatch 를 냈다.
  scope="$(sed -n 1p "$dir/0" | jq -r '.result.scope.source // "all"' 2>/dev/null)"
  if [ "$scope" != "all" ]; then
    # 묶인 Run 은 이미 읽었으니 건너뛴다. 어느 Run 인지 모르면 읽은 것을 버리고 전부 다시
    # 읽는다 — 같은 Run 을 두 번 읽으면 같은 dispatch 를 두 번 회수하고 두 번 센다.
    bound="$(sed -n 1p "$dir/0" | jq -r '.result.scope.run // empty' 2>/dev/null)"
    [ -n "$bound" ] || : >"$dir/0"
    orca_pages '.result.nextCursor' orchestration run-list --json --full >"$dir/runs" || exit 1
    jq -s -e 'all(.[]; .result.runs | type == "array")' "$dir/runs" >/dev/null 2>&1 || exit 1
    jq -r '.result.runs[].id // empty' "$dir/runs" 2>/dev/null \
      | awk -v b="$bound" '$0 != "" && $0 != b && !seen[$0]++' >"$dir/rids"
    jobs="$(uint_env ORCA_WORKER_LIST_JOBS 8)"
    [ "$jobs" -ge 1 ] || jobs=1
    # 일꾼 k 는 k, k+jobs, k+2·jobs … 번째 Run 을 순서대로 읽는다(bash 3.2 에는 `wait -n` 이
    # 없다). **끝까지 읽은 Run 만 `r<번호>` 파일이 된다**(`.part` 에 받아 옮긴다 — 리다이렉션은
    # 실패해도 파일을 만든다). 그래서 실패든 일꾼이 죽었든 파일이 없는 Run 이 「못 읽었다」다.
    # 실패하면 표시를 남겨 다른 일꾼이 더 부르지 않게 한다 — 이것은 시간을 아끼는 것뿐이다.
    k=0
    while [ "$k" -lt "$jobs" ]; do
      (
        i=0
        while IFS= read -r rid; do
          i=$((i + 1))
          [ $(((i - 1) % jobs)) -eq "$k" ] || continue
          [ ! -e "$dir/failed" ] || exit 0
          if orca_pages '.result.page.nextCursor' orchestration worker-list --run "$rid" --json --full \
              >"$dir/r$i.part"; then
            mv "$dir/r$i.part" "$dir/r$i"
          else
            : >"$dir/failed"
            exit 0
          fi
        done <"$dir/rids"
      ) &
      k=$((k + 1))
    done
    wait
    i=0
    while IFS= read -r rid; do
      i=$((i + 1))
      [ -f "$dir/r$i" ] || exit 1
      cat "$dir/r$i" >>"$dir/0"
    done <"$dir/rids"
  fi
  jq -s -e 'all(.[]; .result.workers | type == "array")' "$dir/0" >/dev/null 2>&1 || exit 1
  cat "$dir/0"
)

# 한 워크트리 것이라고 **증명된** 워커만 낸다.
# 한 줄에 탭으로 `<dispatchId> <terminalState> <retainedReason> <증명>` 을 낸다.
#
# 목록에는 저장소 경계가 없다 — 모든 프로젝트의 워커가 한 목록에 들어 있고(범위는 Run 이지
# 저장소가 아니다), 항목에는 `worktreeId` 라는 최상위 필드가 **없다**. 그래서 소유를 증명하는
# 길은 둘뿐이고 둘 다 정확 일치다.
#   1) `.resource.worktreeId` 가 이 워크트리와 같다. `resource` 는 워커가 쥔 워크트리
#      자원 기록이라 **터미널이 이미 죽은 뒤에도 남는다** — 회수해야 할 것이 정확히 그것이다.
#   2) `.agentTerminalHandle` 이 `terminal list --worktree <셀렉터>` 가 낸 핸들 집합에 있다.
#      `resource` 가 null 인 항목(비감독 dispatch)을 여기서 줍는다.
#
# **어느 쪽도 대지 못하는 항목은 내지 않는다.** 이 목록을 느슨하게 거르면 남의
# 프로젝트 워커를 회수하게 된다 — 목록에 경계가 없으므로 필터가 유일한 경계다.
#
# **소유 증명과 회수 대상 판정은 다른 일이다.** 여기서는 거르지 않고 상태를 그대로
# 실어 보낸다 — 판정은 `release_workers` 가 한다. 증명된 것을 여기서 지우면
# 「건너뛴 것과 그 이유」를 조율자가 볼 방법이 없어진다.
#
# `terminal list` 의 **평문**을 grep 으로 파싱하지 마라. 전역 목록이고 항목 길이가
# 가변이라 `grep -B/-A` 창이 남의 항목을 통째로 삼킨다. JSON 의 `.handle` 만 읽는다.
#
# 목록을 끝까지 읽지 못하면 **rc=1** 이다 — 한 장이라도 못 읽었거나, 페이지가 끝나지
# 않거나(`orca_pages`), Run 목록을 못 읽었을 때다. 「0건」과 「못 읽었다」는 다르다 —
# 같은 것으로 만들면 필터가 죽은 날 회수가 조용히 생략된다.
#
# 사용: owned_workers <워크트리 id> [<all_workers 의 출력>]
# 목록을 넘기면(빈 값이어도) 다시 읽지 않고 그것을 쓴다.
owned_workers() {
  local wt_id="$1" handles pages
  handles="$("$(orca_cli)" terminal list --worktree "id:$wt_id" --json 2>/dev/null \
    | jq -r '.result.terminals[]?.handle // empty' 2>/dev/null)"
  if [ $# -ge 2 ]; then
    pages="$2"
  else
    pages="$(all_workers)" || return 1
  fi
  printf '%s\n' "$pages" \
    | jq -r --arg wt "$wt_id" --arg handles "$handles" '
        ($handles | split("\n") | map(select(length > 0))) as $H
        | .result.workers[]?
        | (.resource? | type == "object" and .worktreeId == $wt) as $byres
        | (((.agentTerminalHandle // "") as $h
            | $h != "" and ($H | index($h)) != null)) as $byhandle
        | select($byres or $byhandle)
        | [ (.dispatchId // ""),
            ((.terminalState // "") | if . == "" then "-" else . end),
            ((.resource.retainedReason // "") | if . == "" then "-" else . end),
            (if $byres then "resource" else "handle" end) ]
        | select(.[0] != "")   # dispatchId 없는 항목은 낼 수 없다. `empty` 로 지우면
                               # 배열이 한 칸 밀려 terminalState 가 dispatchId 자리로 온다
        | @tsv' 2>/dev/null
}

# 한 워커를 회수해도 되는지 판정한다. `release` 또는 `skip:<사람이 읽는 이유>` 를 낸다.
#
# 판정은 `worker-list` 의 **`terminalState`** 로 한다. 그것이 런타임 자신의 회수 회계
# 어휘다 — `worker-list --help` 의 `--terminal-state` 가 받는 값이 그대로이고,
# 응답의 `.result.counts` 도 이 값으로 집계된다. 실물 전역 목록에서 관측된 값은
# `retained`·`released`·`reclaimable`·`active` 넷이고, `ownershipState`/`releaseState`
# 와 어긋나지 않는다(`reclaimable` = owned + not_requested, `released` = released + released,
# `retained` = external·user_owned·자원기록 없음·identity_unproven).
#
# `worker-release --help` 가 무엇을 거절하는지 직접 말한다:
#   *Never closes setup terminals, configured tabs, reused or pre-existing terminals,
#    user-taken-over terminals, or unproven identities.*
#   *Idempotent: repeating the call reports already_released.*
# 즉 `retained` 는 서버가 거절하고 `released` 는 이미 끝났다. **둘 다 부르면 no-op 인데
# 「회수 N건」에는 들어간다** — 그것이 이 판정을 넣은 이유다.
#
# `active` 는 아직 settled 가 아니다. `worker-release` 는
# *post-completion cleanup for a settled (succeeded or failed) worker* 이므로 대상이 아니고,
# **도는 워커의 터미널을 끊을 수 있는 자리라 특히 부르지 않는다.**
#
# `release_pending`·`release_unknown` 은 `--help` 의 `--terminal-state` 열거값에서만 왔고
# 이 저장소에서 **관측된 적은 없다**. 그래서 둘 다 회수하지 않는다 —
# **판정할 수 없으면 부르지 않는다(fail closed).** 모르는 값도 같다.
release_disposition() {
  case "$1" in
    reclaimable)     printf 'release\n' ;;
    released)        printf 'skip:이미 회수됐다\n' ;;
    retained)        printf 'skip:회수 대상이 아니다\n' ;;
    active)          printf 'skip:아직 settled 가 아니다(도는 워커)\n' ;;
    release_pending) printf 'skip:회수가 진행 중이다\n' ;;
    release_unknown) printf 'skip:회수 결과를 런타임이 모른다 — 손으로 확인하라\n' ;;
    *)               printf 'skip:터미널 상태를 판정할 수 없다\n' ;;
  esac
}

# `retained` 의 이유를 사람이 읽는 말로 바꾼다. 관측된 값만 이름으로 풀고
# 나머지는 그대로 보여 준다 — 모르는 값을 아는 척 옮기면 그 자리가 거짓이 된다.
retained_reason_text() {
  case "$1" in
    external_terminal) printf '스크립트가 만들지 않은 터미널이다\n' ;;
    user_takeover)     printf '사용자가 넘겨받았다\n' ;;
    user_requested)    printf '사용자가 남겨 두라고 했다\n' ;;
    identity_unproven) printf '터미널 신원이 증명되지 않았다\n' ;;
    legacy_ambiguous)  printf '소유를 가릴 수 없는 옛 기록이다\n' ;;
    -|'')              printf '\n' ;;
    *)                 printf '%s\n' "$1" ;;
  esac
}

# 이 워크트리에 붙은 워커의 터미널을 회수한다.
#
# **출력이 사실이어야 한다.** 실제로 회수를 부른 것과, 부르지 않고 건너뛴 것과 그 이유를
# 나눠 말한다. 뭉뚱그리면 다음 사람이 「회수됐구나」로 읽는데, `retained`·`released` 는
# 부르든 안 부르든 아무 프로세스도 닫히지 않는다.
#
# 사용: release_workers <워크트리 id> [<all_workers 의 rc> <all_workers 의 출력>]
# 목록을 넘기지 않으면 직접 읽는다. 워크트리 여럿을 도는 루프(`reap --all-merged`·`stop --all`)는
# 처음 회수할 때 한 번 읽어 넘긴다 — 묶인 터미널에서는 한 번 읽는 데 Run 수만큼 왕복한다
# (`all_workers`). 한 워크트리의 회수는 다른 워크트리의 행을 바꾸지 않으므로 판정이 같다.
release_workers() {
  local wt_id="$1" rows dispatch tstate reason proof list_rc=0
  local disposition why rt n=0 skipped=0 failed=0

  if [ $# -lt 3 ]; then
    rows="$(owned_workers "$wt_id")" || list_rc=1
  elif [ "$2" -ne 0 ]; then
    list_rc="$2"
  else
    rows="$(owned_workers "$wt_id" "$3")" || list_rc=1
  fi
  if [ "$list_rc" -ne 0 ]; then
    printf '  경고: worker-list 를 읽지 못해 회수 대상을 판정하지 못했다 — 아무것도 회수하지 않았다\n' >&2
    return 0
  fi
  if [ -z "$rows" ]; then
    # 0건은 정상일 수도, 필터가 죽은 것일 수도 있다. 조용히 넘어가면 구별되지 않는다.
    printf '  이 워크트리 것으로 증명된 dispatch 가 없어 worker-release 를 부르지 않았다\n'
    return 0
  fi

  while IFS="$(printf '\t')" read -r dispatch tstate reason proof; do
    [ -n "$dispatch" ] || continue
    disposition="$(release_disposition "$tstate")"
    if [ "$disposition" != "release" ]; then
      why="${disposition#skip:}"
      if [ "$tstate" = "retained" ]; then
        # 자원 기록이 없는 항목(핸들 교집합으로 주운 비감독 dispatch)은 애초에
        # 회수할 터미널 자원이 없다 — `worker-release --help` 가 그것을 retained 로
        # 보고하고 아무 프로세스도 건드리지 않는다고 말한다.
        if [ "$proof" = "handle" ] && [ "$reason" = "-" ]; then
          why="$why(회수할 터미널 자원 기록이 없다)"
        else
          rt="$(retained_reason_text "$reason")"
          [ -n "$rt" ] && why="$why($rt)"
        fi
      fi
      printf '  건너뜀: %s — %s [%s]\n' "$dispatch" "$why" "$tstate"
      skipped=$((skipped + 1))
      continue
    fi
    # `worker-release` 의 응답 JSON 모양은 이 저장소에서 관측된 적이 없다. 그래서
    # 본문을 읽지 않고 종료코드만 본다 — `--help` 기준으로 `release_unknown` 만 1이다.
    if "$(orca_cli)" orchestration worker-release --dispatch "$dispatch" --json >/dev/null 2>&1; then
      printf '  회수: %s [%s]\n' "$dispatch" "$tstate"
      n=$((n + 1))
    else
      printf '  경고: worker-release 가 %s 를 회수하지 못했다(release_unknown)\n' "$dispatch" >&2
      failed=$((failed + 1))
    fi
  done <<EOF
$rows
EOF

  printf '  워커 %s건 회수 · %s건 건너뜀 · %s건 실패(이 워크트리 소유가 증명된 dispatch 만 셌다)\n' \
    "$n" "$skipped" "$failed"
}

# 이 워크트리에서 **아직 진행 중인** dispatch 하나의 id 를 낸다. 없으면 빈 문자열.
#
# `worktree ps` 의 activity(`collect_worktrees` 의 워커 상태)만으로는 「끝났다」를 알 수 없다.
# 사람과 대화하는 워커(브레인스토밍)는 답을 기다리는 동안 activity 가 `done` 이고, 아직
# 커밋이 없어 브랜치가 base 에 들어간 것(merged)으로 보인다 — status 와 정리 훅이 그 워커를
# 「워커 done · 회수 필요」로 내고, reap 은 병합·클린 관문을 그대로 통과한다. 정본은 dispatch 다:
# worker_done 을 보내기 전까지 `dispatchStatus` 가 `dispatched`(짧은 모양으로는 `outcome:
# in_progress`)다. 그 dispatch 가 있으면 회수·폐기 대상이 아니다.
#
# 소속은 정확 일치로만 잰다 — 자원 기록(`resource.worktreeId`)이나 projection 의 작업 자리
# (`projection.workspace.id`). 터미널이 이미 죽은 dispatch 도 진행 중이면 낸다(일을 끝내지
# 못하고 죽은 워커일 수 있다 — 그때도 사람이 터미널을 읽고 정한다).
#
# 사용: live_dispatch_in <워크트리 id> <all_workers 의 출력>
live_dispatch_in() {
  printf '%s\n' "$2" | jq -r --arg wt "$1" '
    .result.workers[]?
    | select((.resource.worktreeId? // "") == $wt
             or (.projection.workspace.id? // "") == $wt
             or ((.workspace? | strings) // "") == $wt)
    | select(.dispatchStatus? == "dispatched"
             or (.projection.outcome? // .outcome? // "") == "in_progress")
    | .dispatchId // empty' 2>/dev/null | sed -n 1p
}

# status 가 진행 중 dispatch 를 재는 목록 — `worker-list` 한 장(최신 100행)이다.
# 범위는 부른 터미널의 Run(바인딩이 없으면 모든 Run)이다. 조율자는 spawn 이 Run 을 묶으므로
# 그 세션에서 띄운 워커가 여기 든다. 그 밖(지난 세션의 Run·100행 뒤)은 보지 못한다 —
# status 의 판정은 예전처럼 recover 로 남고, reap·stop 이 `all_workers` 로 끝까지 읽어 막는다.
# 못 읽으면 rc=1 이다.
status_workers() {
  local out
  out="$("$(orca_cli)" orchestration worker-list --json --full 2>/dev/null)" || return 1
  printf '%s' "$out" | jq -e '.result.workers | type == "array"' >/dev/null 2>&1 || return 1
  printf '%s\n' "$out"
}

# 브랜치에 커밋이 하나도 없는가(만들어진 뒤 이름만 바뀌었다). yes|no|unknown.
#
# 커밋이 없는 브랜치는 base 의 조상이라 `git_merged` 가 `yes` 다 — 「병합됐다」와 「아무것도
# 안 했다」가 같은 `merged` 로 보인다. 둘을 가르는 것은 브랜치 reflog 다: 생성(`branch: Created`)과
# 이름 바꿈(`Branch: renamed` — Orca 가 워커의 브랜치 이름을 바꾼다) 말고 항목이 없으면 커밋이 없다.
# reflog 가 없으면(꺼졌거나 만료) 모른다 — `merged` 로 둔다.
# 사용: branch_without_commits <브랜치> [저장소경로]
branch_without_commits() {
  local branch="$1" root="${2:-$(repo_root)}" log
  log="$(git -C "$root" reflog show --format='%gs' "refs/heads/$branch" -- 2>/dev/null)"
  if [ -z "$log" ]; then
    printf 'unknown\n'
  elif printf '%s\n' "$log" | grep -v -E '^(branch: Created|Branch: renamed)' | grep -q .; then
    printf 'no\n'
  else
    printf 'yes\n'
  fi
}

# 경로 하나에 붙어 있는 Orca 터미널 수. 판정 불가면 `unknown` 을 낸다.
#
# 잔해(orphan) 디렉터리는 Orca 의 워크트리 목록에 없어 `liveTerminalCount` 를 갖지
# 못한다. 그래서 전역 터미널 목록을 **경로 정확 일치**로 센다. 셀 수 없으면 0 이라고
# 하지 않는다 — 여기서 fail-open 하면 워커가 도는 디렉터리를 `rm -rf` 한다.
#
# 사용: terminals_at_path <경로> [<terminal list --json 응답>]
# 목록을 넘기면 그것을 쓴다. 잔해가 여럿인 루프는 한 번만 받아 돌려 써라 —
# 안 그러면 잔해 수만큼 Orca 왕복이 생기고, 훅이 매 프롬프트마다 그것을 문다.
terminals_at_path() {
  local path="$1" out="${2:-}" real list p pr n=0

  [ -n "$out" ] || out="$("$(orca_cli)" terminal list --json 2>/dev/null)"
  if ! printf '%s' "$out" | jq -e '.result.terminals | type == "array"' >/dev/null 2>&1; then
    printf 'unknown\n'
    return 0
  fi

  # 실물 응답은 worktreePath 를 **빈 문자열로 두는 항목이 있다.** 그때는
  # worktreeId 의 `<repoId>::<경로>` 꼬리가 그 터미널의 유일한 경로다.
  list="$(printf '%s' "$out" | jq -r '
    .result.terminals[]?
    | (.worktreePath // "") as $wp
    | (.worktreeId // "") as $wid
    | if ($wp | length) > 0 then $wp
      elif ($wid | test("::")) then ($wid | sub("^[^:]*::"; ""))
      else empty end' 2>/dev/null)"

  # 심볼릭 링크를 사이에 둔 두 표기가 같은 디렉터리를 가리킨다. 글자만 비교하면
  # 같은 디렉터리를 다른 것으로 보고 0 을 내며, 그 0 이 곧 rm -rf 허가가 된다.
  # 그래서 양쪽을 실물 경로로 맞춘 뒤 비교한다.
  real="$(cd "$path" 2>/dev/null && pwd -P)"
  [ -n "$real" ] || real="$path"
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    pr="$(cd "$p" 2>/dev/null && pwd -P)"
    [ -n "$pr" ] || pr="$p"
    if [ "$p" = "$path" ] || [ "$pr" = "$real" ]; then
      n=$((n + 1))
    fi
  done <<EOF
$list
EOF
  printf '%s\n' "$n"
}

# worktree rm 뒤에도 디렉터리가 남았으면(node_modules·.turbo 등 산출물) 치운다.
# 내용물이 빌드 산출물뿐일 때만 지운다 — --force 면 그 확인을 건너뛴다.
# 사용: prune_leftovers <경로> <저장소루트> [force(yes|no)]
prune_leftovers() {
  local path="$1" root="$2" force="${3:-no}" remaining rc=0
  if [ -d "$path" ]; then
    remaining="$(ls -A "$path" 2>/dev/null | grep -v -E '^(node_modules|\.turbo|\.idea|dist)$' | grep -c '')"
    if [ "$remaining" -eq 0 ] || [ "$force" = "yes" ]; then
      if [ "$remaining" -ne 0 ]; then
        printf '  [force] %s 에 빌드 산출물이 아닌 내용 %s개를 버린다:\n' "$path" "$remaining" >&2
        ls -A "$path" 2>/dev/null | sed 's/^/    /' >&2
      fi
      rm -rf "$path"
      printf '  잔해 디렉터리 제거: %s\n' "$path"
    else
      printf '  경고: %s 에 빌드 산출물이 아닌 내용이 남아 지우지 않았다\n' "$path" >&2
      ls -A "$path" 2>/dev/null | sed 's/^/    /' >&2
      rc=1
    fi
  fi
  git -C "$root" worktree prune
  return "$rc"
}

cmd_reap() {
  local target="" base="" force=no dry=no
  while [ $# -gt 0 ]; do
    case "$1" in
      --all-merged) target="__all__"; shift ;;
      --base)       base="${2:-}"; shift 2 ;;
      --force)      force=yes; shift ;;
      --dry-run)    dry=yes; shift ;;
      -*)           printf 'reap: 알 수 없는 인자 %s\n' "$1" >&2; return 2 ;;
      *)            target="$1"; shift ;;
    esac
  done
  [ -n "$target" ] || { printf 'reap: <슬러그> 또는 --all-merged 가 필요하다\n' >&2; return 2; }

  # F8: 일괄 모드와 --force 를 함께 쓰면 저장소의 모든 워크트리에서 미병합
  # 커밋과 미커밋 파일을 한 번에 버린다. 확인 절차가 없는 파괴는 막는다.
  if [ "$target" = "__all__" ] && [ "$force" = "yes" ]; then
    printf 'reap: --all-merged 와 --force 는 함께 쓸 수 없다\n' >&2
    printf '  한 번에 모든 워크트리의 미병합 커밋과 미커밋 파일을 버리게 된다.\n' >&2
    printf '  버릴 것을 먼저 보고(--all-merged --dry-run), 슬러그를 하나씩 지정해 --force 하라\n' >&2
    return 2
  fi

  local root; root="$(repo_root)"
  [ -n "$base" ] || base="$(git -C "$root" branch --show-current)"

  local slug state live path branch refused=0 matched=0 wt_id merged dirty token rows tl=""
  local wl="" wl_rc=- live_dispatch
  rows="$(collect_worktrees)"
  while IFS="$(printf '\t')" read -r slug state live path branch; do
    [ -n "$slug" ] || continue
    if [ "$target" != "__all__" ] && [ "$target" != "$slug" ]; then
      continue
    fi
    matched=$((matched + 1))

    # 무엇을 건드리지 않을지는 status 와 같은 판정으로 정한다.
    # waiting = 워커가 돌거나(F3) 터미널이 붙어 있다(F4). 둘 다 지울 대상이 아니다.
    # 보호 표시가 최우선이다. --force 로도 뚫리지 않는다 — 그게 이 표시의 뜻이다.
    if is_kept "$path"; then
      if [ "$target" = "__all__" ]; then
        printf '%s: 보호됨(%s) — 건너뛴다\n' "$slug" "$(keep_hint "$slug" "$path")"
        continue
      fi
      printf '%s: 보호된 워크트리다(%s). 지우려면 먼저 해제하라\n' \
        "$slug" "$(keep_hint "$slug" "$path")" >&2
      refused=$((refused + 1))
      continue
    fi

    merged="$(git_merged "$branch" "$base" "$path")"
    dirty="$(git_dirty_count "$path")"
    token="$(classify_worktree "$state" "$live" "$merged" "$dirty")"
    if [ "$token" = "waiting" ]; then
      if [ "$target" = "__all__" ]; then
        printf '%s: 워커·터미널이 살아 있어 건너뛴다 (워커 %s · 터미널 %s)\n' "$slug" "$state" "$live"
        continue
      fi
      # F13: 슬러그를 찍어도 마찬가지다. 다만 조용히 넘기지 않고 거부로 센다.
      printf '%s: 워커·터미널이 살아 있다 (워커 %s · 터미널 %s). 먼저 끝내라\n' \
        "$slug" "$state" "$live" >&2
      refused=$((refused + 1))
      continue
    fi

    # activity 가 done 이어도 dispatch 가 진행 중이면 끝난 워커가 아니다(`live_dispatch_in`) —
    # 사람의 답을 기다리는 브레인스토밍 워커는 커밋 0 이라 병합·클린 관문을 그대로 통과한다.
    # 목록은 여기서 처음 읽고 아래 회수가 돌려 쓴다. **못 읽으면 지우지 않는다(fail closed)** —
    # 진행 중인지 모르는 채 지나가면 답을 기다리는 워커의 워크트리가 그대로 사라진다. 일괄 모드는
    # 건너뛰고, 슬러그는 거부하며, 슬러그를 찍은 `--force` 만 넘는다(진행 중 dispatch 와 같은 규칙).
    [ "$wl_rc" != "-" ] || { wl="$(all_workers)"; wl_rc=$?; }
    if [ "$wl_rc" -ne 0 ] && [ "$force" != "yes" ]; then
      if [ "$target" = "__all__" ]; then
        printf '%s: dispatch 목록(worker-list)을 읽지 못해 진행 중인지 모른다 — 건너뛴다\n' "$slug" >&2
        continue
      fi
      printf '%s: dispatch 목록(worker-list)을 읽지 못해 진행 중인 dispatch 가 있는지 모른다 — 지우지 않았다. 다시 부르거나, 터미널을 읽어 확인했으면 --force\n' \
        "$slug" >&2
      refused=$((refused + 1))
      continue
    fi
    if [ "$wl_rc" -eq 0 ]; then
      live_dispatch="$(live_dispatch_in "$(repo_id)::$path" "$wl")"
      if [ -n "$live_dispatch" ]; then
        if [ "$target" = "__all__" ]; then
          printf '%s: dispatch %s 가 진행 중이라 건너뛴다(사람의 답을 기다리는 워커일 수 있다)\n' \
            "$slug" "$live_dispatch"
          continue
        fi
        if [ "$force" != "yes" ]; then
          printf '%s: dispatch %s 가 아직 진행 중이다 — 사람의 답을 기다리는 워커일 수 있다. 터미널을 읽어 확인하고, 그래도 지우려면 --force\n' \
            "$slug" "$live_dispatch" >&2
          refused=$((refused + 1))
          continue
        fi
      fi
    fi

    # 자기가 서 있는 워크트리는 지우지 않는다.
    # 워크트리 안의 워커가 --all-merged 를 돌리면 자기 발밑을 무너뜨린다.
    if is_inside_path "$path"; then
      printf '%s: 지금 이 명령이 그 워크트리 안에서 돌고 있어 건너뛴다\n' "$slug" >&2
      continue
    fi

    if ! reap_gate "$slug" "$branch" "$path" "$base" "$force"; then
      refused=$((refused + 1))
      continue
    fi

    wt_id="$(repo_id)::$path"

    # dry-run 은 게이트를 통과했다는 사실만 보고하고 어떤 명령도 실행하지 않는다.
    if [ "$dry" = "yes" ]; then
      printf '%s: 정리 대상 (dry-run — 실행하지 않는다)\n' "$slug"
      continue
    fi

    printf '%s 정리\n' "$slug"
    # 목록은 처음 회수할 때 한 번만 읽고 다음 워크트리에 돌려 쓴다(`release_workers`).
    # 히어독 루프라 다음 반복까지 남는다. 못 읽었으면 그 실패도 돌려 쓴다.
    [ "$wl_rc" != "-" ] || { wl="$(all_workers)"; wl_rc=$?; }
    release_workers "$wt_id" "$wl_rc" "$wl"
    "$(orca_cli)" terminal close --worktree "id:$wt_id" --all --json >/dev/null 2>&1
    if ! process_gate "$slug" "$path"; then
      refused=$((refused + 1))
      continue
    fi
    # --force 로 게이트를 넘긴 경우 rm 도 --force 라야 한다. 아니면 워커 회수와
    # 터미널 정지는 끝났는데 워크트리만 남는 반쪽 상태가 된다.
    if [ "$force" = "yes" ]; then
      "$(orca_cli)" worktree rm --worktree "id:$wt_id" --force --json >/dev/null 2>&1 \
        || printf '  경고: worktree rm 실패 — git 으로 확인이 필요하다\n' >&2
    else
      "$(orca_cli)" worktree rm --worktree "id:$wt_id" --json >/dev/null 2>&1 \
        || printf '  경고: worktree rm 실패 — git 으로 확인이 필요하다\n' >&2
    fi
    prune_leftovers "$path" "$root"
  done <<EOF
$rows
EOF

  # F7: Orca 도 git 도 모르는 고아 디렉터리를 함께 처리한다.
  while IFS="$(printf '\t')" read -r slug path; do
    [ -n "$slug" ] || continue
    if [ "$target" != "__all__" ] && [ "$target" != "$slug" ]; then
      continue
    fi
    matched=$((matched + 1))
    if is_inside_path "$path"; then
      printf '%s: 지금 이 명령이 그 디렉터리 안에서 돌고 있어 건너뛴다\n' "$slug" >&2
      continue
    fi
    # 워크트리 루프는 classify_worktree 가 터미널 생존을 보고 waiting 으로 빼 주지만,
    # 잔해 루프에는 그 판정이 없어 곧장 rm -rf 로 간다. 터미널이 붙은 디렉터리가
    # 잔해로 분류되면 워커가 도는 중에 작업 디렉터리가 통째로 사라진다.
    # 살아 있는 터미널은 --force 로도 뚫지 않는다 — waiting 과 같은 취급이다.
    # 잔해가 있을 때만 목록을 받고, 히어독 루프라 다음 반복까지 돌려 쓴다.
    [ -n "$tl" ] || tl="$("$(orca_cli)" terminal list --json 2>/dev/null)"
    live="$(terminals_at_path "$path" "$tl")"
    if [ "$live" != "0" ]; then
      if [ "$target" = "__all__" ]; then
        printf '%s: 잔해 디렉터리에 터미널 %s개가 붙어 있어 건너뛴다\n' "$slug" "$live"
        continue
      fi
      printf '%s: 잔해 디렉터리에 터미널 %s개가 붙어 있다. 먼저 끝내라\n' "$slug" "$live" >&2
      refused=$((refused + 1))
      continue
    fi
    if [ "$dry" = "yes" ]; then
      printf '%s: 잔해 디렉터리 — 제거 대상 (dry-run — 실행하지 않는다)\n' "$slug"
      continue
    fi
    if ! process_gate "$slug" "$path"; then
      refused=$((refused + 1))
      continue
    fi
    printf '%s 잔해 정리\n' "$slug"
    prune_leftovers "$path" "$root" "$force" || refused=$((refused + 1))
  done <<EOF
$(collect_orphans "$rows")
EOF

  # F10: 슬러그 오타가 "정리 완료"로 보고되던 것을 막는다.
  if [ "$target" != "__all__" ] && [ "$matched" -eq 0 ]; then
    printf 'reap: %s 라는 워크트리가 없다\n' "$target" >&2
    printf '  현황은 scripts/orca-worker.sh status 로 본다\n' >&2
    return 1
  fi

  [ "$refused" -eq 0 ]
}

# 워크트리에 붙은 Orca 터미널만 정지한다. 끝난 워커는 닫기 전에 회수하고(reap 과 같은
# 회수 → 닫기 순서), 워크트리도 브랜치도 건드리지 않는다.
#
# **이 verb 가 없으면 사람이 `orca terminal list | grep` 루프를 즉흥으로 짠다.**
# 그 평문 목록은 머신 전역이고 한 항목이 여러 줄(핸들 줄 + `preview:` + 가변 길이
# 미리보기)이라 `grep -B/-A` 창이 앞뒤 항목을 통째로 삼킨다. 그렇게 만든 루프는
# **다른 프로젝트의 터미널과 자기 자신의 터미널까지** 끄고, 끈 쪽은 무엇을 껐는지 모른다.
#
# 여기서는 `collect_worktrees` 가 `repoId` 로 거른 워크트리만 대상이 되고,
# 파괴 명령은 정확 일치 셀렉터를 받는 `terminal close --worktree --all` 하나뿐이다.
cmd_stop() {
  local target="" force=no dry=no
  while [ $# -gt 0 ]; do
    case "$1" in
      --all)     target="__all__"; shift ;;
      --force)   force=yes; shift ;;
      --dry-run) dry=yes; shift ;;
      -*)        printf 'stop: 알 수 없는 인자 %s\n' "$1" >&2; return 2 ;;
      *)         target="$1"; shift ;;
    esac
  done
  [ -n "$target" ] || { printf 'stop: <슬러그> 또는 --all 이 필요하다\n' >&2; return 2; }

  # `--force` 는 도는 워커를 끊으라는 뜻이다. 일괄 모드와 합치면 **이 저장소의 모든
  # 워커를 한 번에 끊고 exit 0** 이 된다 — 코드는 남지만 진행 중인 워커의 문맥은
  # 전부 사라지고, 끈 쪽은 무엇을 끊었는지 출력으로 알 수 없다.
  # reap 의 `--all-merged --force` 금지와 같은 관문이다.
  if [ "$target" = "__all__" ] && [ "$force" = "yes" ]; then
    printf 'stop: --all 과 --force 는 함께 쓸 수 없다\n' >&2
    printf '  한 번에 이 저장소의 도는 워커를 전부 끊게 된다. 코드는 남지만 문맥은 사라진다.\n' >&2
    printf '  끊을 것을 먼저 보고(--all --dry-run), 슬러그를 하나씩 지정해 --force 하라\n' >&2
    return 2
  fi

  local slug state live path branch refused=0 matched=0 rows repo wl="" wl_rc=- live_dispatch
  repo="$(repo_id)"
  [ -n "$repo" ] || { printf 'stop: 이 저장소의 repoId 를 얻지 못했다. 중단한다\n' >&2; return 1; }
  rows="$(collect_worktrees)"

  while IFS="$(printf '\t')" read -r slug state live path branch; do
    [ -n "$slug" ] || continue
    if [ "$target" != "__all__" ] && [ "$target" != "$slug" ]; then
      continue
    fi
    matched=$((matched + 1))

    # 보호 표시는 여기서도 최우선이고 --force 로도 뚫리지 않는다.
    if is_kept "$path"; then
      if [ "$target" = "__all__" ]; then
        printf '%s: 보호됨(%s) — 건너뛴다\n' "$slug" "$(keep_hint "$slug" "$path")"
        continue
      fi
      printf '%s: 보호된 워크트리다(%s). 먼저 해제하라\n' \
        "$slug" "$(keep_hint "$slug" "$path")" >&2
      refused=$((refused + 1))
      continue
    fi

    # 자기가 서 있는 워크트리는 건너뛴다. 사고의 절반이 이것이었다 —
    # 손으로 짠 루프가 조율자 자신의 터미널을 껐고 그 세션이 그 자리에서 죽었다.
    if is_inside_path "$path"; then
      printf '%s: 지금 이 명령이 그 워크트리 안에서 돌고 있다 — 자기 터미널은 끄지 않는다\n' \
        "$slug" >&2
      continue
    fi

    if [ "$(is_worker_live "$state")" = "yes" ] && [ "$force" != "yes" ]; then
      if [ "$target" = "__all__" ]; then
        printf '%s: 워커가 도는 중이라 건너뛴다 (워커 %s). 끄려면 슬러그를 찍고 --force\n' \
          "$slug" "$state"
        continue
      fi
      printf '%s: 워커가 도는 중이다 (워커 %s). 정말 끊으려면 --force 를 준다\n' \
        "$slug" "$state" >&2
      refused=$((refused + 1))
      continue
    fi

    # activity 가 done 이어도 dispatch 가 진행 중이면 도는 워커와 같게 다룬다(`live_dispatch_in`) —
    # 답을 기다리는 브레인스토밍 워커의 터미널을 끄면 그 대화가 통째로 사라진다.
    # 터미널이 없으면 끌 것도 없으니 목록을 읽지 않는다. **못 읽으면 끄지 않는다(fail closed)** —
    # 일괄 모드는 건너뛰고 슬러그는 거부한다. 슬러그를 찍은 `--force` 만 넘는다.
    if [ "$force" != "yes" ] && [ "$live" != "0" ]; then
      [ "$wl_rc" != "-" ] || { wl="$(all_workers)"; wl_rc=$?; }
      if [ "$wl_rc" -ne 0 ]; then
        if [ "$target" = "__all__" ]; then
          printf '%s: dispatch 목록(worker-list)을 읽지 못해 진행 중인지 모른다 — 건너뛴다\n' "$slug" >&2
          continue
        fi
        printf '%s: dispatch 목록(worker-list)을 읽지 못해 진행 중인 dispatch 가 있는지 모른다 — 끄지 않았다. 다시 부르거나, 터미널을 읽어 확인했으면 --force\n' \
          "$slug" >&2
        refused=$((refused + 1))
        continue
      fi
      if [ "$wl_rc" -eq 0 ]; then
        live_dispatch="$(live_dispatch_in "$repo::$path" "$wl")"
        if [ -n "$live_dispatch" ]; then
          if [ "$target" = "__all__" ]; then
            printf '%s: dispatch %s 가 진행 중이라 건너뛴다(사람의 답을 기다리는 워커일 수 있다). 끄려면 슬러그를 찍고 --force\n' \
              "$slug" "$live_dispatch"
            continue
          fi
          printf '%s: dispatch %s 가 아직 진행 중이다(워커 %s) — 사람의 답을 기다리는 워커일 수 있다. 정말 끊으려면 --force 를 준다\n' \
            "$slug" "$live_dispatch" "$state" >&2
          refused=$((refused + 1))
          continue
        fi
      fi
    fi

    if [ "$live" = "0" ]; then
      printf '%s: 살아 있는 터미널이 없다 — 부를 것이 없다\n' "$slug"
      continue
    fi

    if [ "$dry" = "yes" ]; then
      printf '%s: 터미널 %s개 정지 대상 (dry-run — 실행하지 않는다)\n' "$slug" "$live"
      continue
    fi

    printf '%s: 터미널 %s개를 정지한다\n' "$slug" "$live"
    # 닫기 전에 회수한다 — reap 과 같은 순서다. close 는 터미널 탭까지 지우므로 닫은 뒤에는
    # worker-release 가 그 터미널을 찾지 못해 꼬리 보관 없이 회수하거나 release_unknown 으로
    # 남긴다. 도는 워커(active)는 release_disposition 이 건너뛰므로 --force 로 끊을 때도
    # 터미널만 닫는다. 회수 실패는 reap 처럼 경고만 내고 거부로 세지 않는다.
    # 목록은 reap 처럼 처음 회수할 때 한 번만 읽고 돌려 쓴다(`release_workers`).
    [ "$wl_rc" != "-" ] || { wl="$(all_workers)"; wl_rc=$?; }
    release_workers "$repo::$path" "$wl_rc" "$wl"
    "$(orca_cli)" terminal close --worktree "id:$repo::$path" --all --json >/dev/null 2>&1 \
      || { printf '  경고: terminal close 실패 — %s\n' "$slug" >&2; refused=$((refused + 1)); }
  done <<EOF
$rows
EOF

  # 저장소 밖 슬러그를 여기서 막는다. collect_worktrees 가 내지 않은 이름은
  # 이 저장소의 것이 아니므로 셀렉터를 만들지 않고 실패로 끝낸다.
  if [ "$target" != "__all__" ] && [ "$matched" -eq 0 ]; then
    printf 'stop: %s 라는 워크트리가 이 저장소에 없다\n' "$target" >&2
    printf '  현황은 %s status 로 본다\n' "$(basename "$0")" >&2
    return 1
  fi

  [ "$refused" -eq 0 ]
}

# Orca 런타임이 살아 있는지. 아니면 즉시 멈춘다 — 조용한 이탈을 막는다.
require_orca() {
  if ! "$(orca_cli)" status --json >/dev/null 2>&1; then
    printf 'Orca 런타임에 닿지 못했다. 워커를 띄울 수 없다\n' >&2
    return 1
  fi
}

# 경로로 워크트리 id 를 되찾는다.
# 생성 응답의 id 필드는 런타임 버전마다 위치가 다르고 null 인 경우가 있다.
# .result 는 실물에서 배열이고 다른 버전에서는 {worktrees:[...]} 다.
# jq 의 // 는 null·false 만 받아내고 에러는 잡지 못하므로 .worktrees 뒤에
# ? 를 반드시 붙인다 — 없으면 배열 응답에서 "Cannot index array" 로 죽는다.
# --limit 을 주지 않으면 응답이 절단(truncated)돼 방금 만든 워크트리를 못 찾는다.
worktree_id_for_path() {
  "$(orca_cli)" worktree list --limit 500 --json 2>/dev/null \
    | jq -r --arg p "$1" \
        '(.result.worktrees? // .result)[]? | select(.path == $p) | .id' \
    | head -1
}

# 슬러그로 이 저장소의 워크트리 id 를 Orca 목록에서 찾는다. 경로를 조립하지 않는다.
# 사용: worktree_id_for_slug <슬러그> [<브랜치>]
#
# **워크트리 자리는 Orca 설정이 정한다** — 앱의 글로벌 worktree 경로(기본
# `~/orca/workspaces/<저장소>/<슬러그>`) 또는 repo 별 `worktreeBasePath`. 예전에는
# `<최상위>/.worktrees/<저장소>/<슬러그>` 를 가정하고 그 경로로 id 를 찾았는데, 설정이 기본값으로
# 바뀌자 Orca 는 워크트리를 만들고도 spawn 이 「워크트리 생성 실패」로 멈췄다.
# 그래서 같은 저장소(repoId — 없으면 id 의 `<repoId>::` 앞부분)·경로의 마지막 이름(슬러그 —
# collect_worktrees 와 같은 규칙)·브랜치로 거른다. 브랜치는 주면 정확 일치, 안 주면
# `<슬러그>` 또는 `<접두>/<슬러그>`(Orca 가 붙이는 사용자 접두 — 실물 `jang2162/<슬러그>`)다.
worktree_id_for_slug() {
  local slug="$1" branch="${2:-}" repo
  repo="$(repo_id)"
  [ -n "$repo" ] || return 0
  "$(orca_cli)" worktree list --limit 500 --json 2>/dev/null \
    | jq -r --arg s "$slug" --arg b "$branch" --arg repo "$repo" '
        (.result.worktrees? // .result)[]?
        | select(type == "object" and (.id | type) == "string")
        | select((.repoId // (.id | split("::") | first)) == $repo)
        | select((.path // "" | sub("/+$"; "") | split("/") | last) == $s)
        | ((.branch // "") | sub("^refs/heads/"; "")) as $br
        | select(if $b != "" then $br == $b
                 else ($br == $s or ($br | endswith("/" + $s))) end)
        | .id' \
    | head -1
}

# 워크트리를 만들고 그 id(`<repoId>::<경로>`)를 낸다. 자리는 Orca 가 정한다 — 경로를 가정하지 않는다.
#
# 생성 응답의 꼴은 런타임 판마다 다르다(worktree_id_for_path 주석). 받는 꼴:
#   `.result.worktree.{id,path,branch}`(실물) · `.result.{id,path,branch}`(옛 판)
# id 가 `<repoId>::<경로>` 꼴이면 그대로 쓰고(spawn 이 `::` 뒤를 경로로 쓴다), 아니면 응답의 path 로
# 목록에서 찾고, 그것도 없으면 슬러그·브랜치로 목록에서 찾는다.
create_worktree() {
  local slug="$1" base="$2" root out wt id path branch
  root="$(repo_root)"
  out="$("$(orca_cli)" worktree create \
      --name "$slug" \
      --repo "path:$root" \
      --base-branch "$base" \
      --setup run \
      --json 2>/dev/null)"

  wt='(.result.worktree? // .result?) | if type == "object" then . else {} end'
  id="$(printf '%s' "$out" | jq -r "$wt | .id // .worktreeId // empty | strings" 2>/dev/null | head -1)"
  path="$(printf '%s' "$out" | jq -r "$wt | .path // empty | strings" 2>/dev/null | head -1)"
  branch="$(printf '%s' "$out" \
    | jq -r "$wt | .branch // empty | strings | sub(\"^refs/heads/\"; \"\")" 2>/dev/null | head -1)"

  case "$id" in
    (?*::/*) printf '%s\n' "$id"; return 0 ;;
  esac
  if [ -n "$path" ]; then
    id="$(worktree_id_for_path "$path")"
    [ -z "$id" ] || { printf '%s\n' "$id"; return 0; }
  fi
  worktree_id_for_slug "$slug" "$branch"
}

# 새 브랜치가 기준과 같은 커밋에 서 있는지 확인하고, 아니면 되감는다.
# 브랜치명은 인자로 받지 않고 워크트리에서 직접 읽는다 — 슬러그와 브랜치명이
# 어긋나면 rev-list 가 실패하고 || printf '0' 이 그것을 "뒤처지지 않음"으로
# 삼켜 검증이 조용히 생략된다(안전하지 않은 방향의 fail-open).
verify_base() {
  local path="$1" base="$2" branch behind
  branch="$(git -C "$path" rev-parse --abbrev-ref HEAD 2>/dev/null)"
  if [ -z "$branch" ] || [ "$branch" = "HEAD" ]; then
    printf '기준 검증 실패: %s 의 브랜치를 읽지 못했다\n' "$path" >&2
    return 1
  fi
  behind="$(git -C "$path" rev-list --count "$branch..$base" 2>/dev/null)"
  if [ -z "$behind" ]; then
    printf '기준 검증 실패: %s..%s 를 셀 수 없다\n' "$branch" "$base" >&2
    return 1
  fi
  if [ "$behind" != "0" ]; then
    printf '기준보다 %s커밋 뒤에 있다. %s 로 되감는다\n' "$behind" "$base" >&2
    git -C "$path" reset --hard "$base" >/dev/null 2>&1 || {
      printf '되감기 실패: reset --hard %s\n' "$base" >&2
      return 1
    }
  fi
}

# gitignore 라 워크트리에 따라오지 않는 로컬 설정(.env)을 최상위에서 복사한다.
# 없으면 워크트리의 서버가 환경 변수 없이 떠서 설정 검증에 실패하거나 다른 Gateway·DB
# 경로를 향한다 — 로그에는 접속 오류만 찍혀 설정이 빠진 것이 보이지 않는다
# (docs/guides/worktree-workflow.md 2절). Orca 의 --setup run 은 .env 를 만들지
# 않으므로 새 워크트리에는 없는 것이 기본 상태다. 기본값(overwrite)은 항상 덮는다.
# 사용: sync_local_config <경로> [overwrite|preserve]
#
# **preserve 는 복구 경로(attach)를 위한 것이다.** attach 는 이미 사람이나 워커가
# 손댄 워크트리에 적용되고, .env 는 gitignore 라 되돌릴 이력이 없다. 무조건 덮으면
# 워커가 바꿔 둔 포트·DB 경로가 조용히 최상위 값으로 돌아가 **최상위 앱과 포트·DB 를
# 두고 충돌한다.** 그래서 preserve 는 **없을 때만 채우고, 다르면 알리고 그대로 둔다.**
sync_local_config() {
  local path="$1" mode="${2:-overwrite}" root src dst
  # repo_root 가 아니라 main_checkout 이다. 워크트리 안에서 sync-config 를 부르면
  # repo_root 는 그 워크트리를 내고, 원본과 대상이 같아져 "할 일 없음" 으로 조용히
  # 끝난다 — 고치려던 상황에서 아무 일도 일어나지 않는 것이 가장 나쁜 결말이다.
  root="$(main_checkout)"
  src="$root/.env"
  dst="$path/.env"

  # 최상위 자신을 가리키면 할 일이 없다(cp 가 "same file" 로 죽는다).
  [ "$src" = "$dst" ] && return 0

  if [ ! -f "$src" ]; then
    printf '경고: 최상위에 .env 가 없다. 워크트리 앱이 환경 변수 없이 떠서 Gateway·DB 접속이 실패한다\n' >&2
    return 1
  fi
  # preserve 인데 이미 내용이 있으면 손대지 않는다. 다르면 그 사실만 알린다.
  if [ "$mode" = "preserve" ] && [ -s "$dst" ]; then
    if cmp -s "$src" "$dst"; then
      printf '.env 는 최상위와 같다. 그대로 둔다\n' >&2
    else
      printf '경고: .env 가 최상위와 다르다. **덮지 않고 그대로 둔다** — 이 워크트리에서 바꾼 값일 수 있다\n' >&2
      printf '  최상위 값으로 맞추려면: scripts/orca-worker.sh sync-config %s\n' "$path" >&2
    fi
    return 0
  fi

  mkdir -p "$path" || {
    printf '경고: %s 를 만들지 못했다\n' "$path" >&2
    return 1
  }
  cp "$src" "$dst" || {
    printf '경고: .env 복사 실패\n' >&2
    return 1
  }
  printf '.env 를 최상위에서 복사했다\n' >&2
}

# BrowserOS neo 를 워커가 뜨기 *전에* 올린다.
#
# **워커는 `/mcp` 를 누를 수 없다.** 세션이 시작될 때 neo 가 꺼져 있었으면 그 워커에는
# `mcp__browseros-neo__*` 가 하나도 붙지 않고 나중에 켜도 소급되지 않는다. 메인 세션은
# 사람이 `/mcp` 로 붙여 줄 수 있지만 워커에게는 사람을 부를 자리가 없어, 그 워커는
# **수명 내내 브라우저를 못 본 채 나머지만 보고하고 끝난다.**
# → docs/guides/browser-verification.md 「둘은 같은 고장이 아니다 — 언제 꺼져 있었는가로 갈린다」
#
# 여기가 재는 것은 워크트리가 아니라 **기계 전역**이다. 그런데도 verify_setup 에 매다는
# 이유는 spawn 과 attach 두 길이 **모두** 이 함수를 워커가 뜨기 전에 부르기 때문이다.
#
# 설치돼 있지 않으면 조용히 넘어간다 — 그 환경은 neo 로 보지 않는다
# (browser-verification.md 「도구를 고르는 순서」 2번이 그 갈래를 받는다).
ensure_browser() {
  local app='/Applications/BrowserOS neo.app' url='http://127.0.0.1:9010/mcp'
  [ -d "$app" ] || return 0
  # 406 이 정상 응답이다. 코드가 무엇이든 **응답이 오면** 떠 있는 것이라 --fail 을 쓰지 않는다.
  curl -s -o /dev/null --max-time 2 "$url" && return 0
  printf 'BrowserOS neo 가 꺼져 있다. 워커가 뜨기 전에 켠다\n' >&2
  # -g: 포그라운드로 끌어올리지 않는다. spawn 도중에 사람의 창을 빼앗지 않기 위해서다.
  open -ga "$app" 2>/dev/null || {
    printf '경고: BrowserOS neo 를 켜지 못했다 — 이 워커는 브라우저 검증을 할 수 없다\n' >&2
    return 0
  }
  curl -s -o /dev/null --max-time 40 --retry 40 --retry-delay 1 --retry-connrefused "$url" || {
    printf '경고: BrowserOS neo 의 MCP 가 열리지 않았다 — 이 워커는 브라우저 검증을 할 수 없다\n' >&2
    return 0
  }
  printf 'BrowserOS neo 를 켰다\n' >&2
}

# --setup run 이 무엇을 했는지 믿지 않고 직접 잰다.
# 사용: verify_setup <경로> [overwrite|preserve]  — 두 번째 인자는 .env 정책이다
# 워크트리의 mise.toml 을 신뢰 목록에 올린다. mise 의 신뢰는 경로 단위라 최상위를 신뢰해도
# 워크트리 사본은 「not trusted」로 남고, 그러면 워커의 대화형 셸(mise activate)과 Bash 도구 훅이
# 핀한 Node 24 대신 PATH 의 다른 node(22)를 잡는다(실측).
# mise 가 없거나 mise.toml 이 없으면 조용히 통과한다.
trust_mise_config() {
  local path="$1"
  [ -f "$path/mise.toml" ] || return 0
  command -v mise >/dev/null 2>&1 || return 0
  mise trust "$path/mise.toml" >/dev/null 2>&1 \
    && printf 'mise.toml 을 신뢰 목록에 올렸다\n' >&2 \
    || printf '경고: mise trust 실패 — 워커 셸의 node 가 24 가 아닐 수 있다\n' >&2
}

# AGENTS.md 는 guideline apply(→ ruler) 생성물이라 gitignore 다 — 새 워크트리에는 없다. 없이 붙인 워커는
# 프로젝트 지침 없이 뜨므로 붙이기 전에 만든다. 이미 있어도 돌린다(소스가 바뀌었을 수 있고, 멱등이다).
# .ruler/ 가 없는 브랜치(전환 전)면 조용히 통과한다.
apply_guideline() {
  local path="$1"
  [ -d "$path/.ruler" ] || return 0
  (cd "$path" && pnpm exec guideline apply >/dev/null 2>&1) \
    && printf 'guideline apply 로 AGENTS.md 를 만들었다\n' >&2 \
    || printf '경고: guideline apply 실패 — 워커가 AGENTS.md 없이 뜰 수 있다\n' >&2
}

# codegraph 인덱스(.codegraph/)도 gitignore 라 새 워크트리에 없다. 없으면 워커의 codegraph MCP 가
# 「not initialized」 로만 답한다. 이미 있으면 건드리지 않는다(갱신은 codegraph sync 몫).
# 실패해도 경고만 낸다 — 인덱스 없이도 작업은 된다.
index_codegraph() {
  local path="$1"
  [ -d "$path/.codegraph" ] && return 0
  local -a cg
  if command -v codegraph >/dev/null 2>&1; then cg=(codegraph); else cg=(npx -y @colbymchenry/codegraph); fi
  CODEGRAPH_TELEMETRY=0 "${cg[@]}" init "$path" >/dev/null 2>&1 \
    && printf 'codegraph 인덱스를 만들었다\n' >&2 \
    || printf '경고: codegraph init 실패 — 이 워크트리에서 codegraph 는 not initialized 로 답한다\n' >&2
}

verify_setup() {
  local path="$1" mode="${2:-overwrite}"
  trust_mise_config "$path"
  if [ ! -d "$path/node_modules" ]; then
    printf 'node_modules 가 없다. pnpm install 을 돌린다\n' >&2
    (cd "$path" && pnpm install >/dev/null 2>&1) \
      || printf '경고: pnpm install 실패\n' >&2
  fi
  apply_guideline "$path"
  index_codegraph "$path"
  sync_local_config "$path" "$mode" || true
  ensure_browser
}

# 워커 상태줄의 `Ctx Used` 를 찾는 정규식 조각.
#
# **낱말 사이가 보통 공백(0x20)이 아니다.** 실물 상태줄은 U+00A0 NO-BREAK SPACE
# (UTF-8 로 0xc2 0xa0)를 쓴다 — `terminal read --screen --json` 의 원문을 od 로 재면
# 이렇게 나온다:
#
#     C t x c2a0 U s e d : c2a0 <게이지> c2a0 1 2 . 0 %
#
# 그래서 보통 공백만 찾는 패턴은 **한 번도 맞지 않는다.** 그러면 상태줄을 영원히
# 「아직 안 그려졌다」로 읽어 시도를 다 태우고, **미제출 방어(0.0% → 엔터 재전송)에
# 도달하지 못한다** — 그 갈래가 이 장치의 존재 이유다. 실패는 조용하다: 성공한
# spawn 마다 경고가 한 줄 찍힐 뿐이고, 그 경고가 쌓이면 진짜 미제출까지 묻힌다.
#
# 두 갈래를 다 받는다. 런타임이 보통 공백으로 바뀌어도 계속 맞아야 한다.
# 대괄호가 아니라 교체(`|`)를 쓴다 — `[ \xc2\xa0]` 는 C 로케일에서 **한 바이트**만
# 세어 두 바이트짜리 NBSP 를 놓친다. 그 회귀는 개발자 기계의 UTF-8 로케일에서는
# **초록으로 통과하고** 컨테이너·cron·launchd 에서만 깨지므로, 테스트가 `LC_ALL=C` 를
# 명시로 걸어 잰다.
CTX_USED_RE='Ctx( |'$'\xc2\xa0'')Used'

# `terminal read --screen --json` 응답에서 **상태줄 한 줄**을 고른다. 없으면 빈 문자열.
#
# **응답 전체를 훑으면 스크롤백이 상태줄 행세를 한다.** `--screen` 이 내는 것은 렌더된
# 화면이고, 거기에는 워커가 읽은 브리프·문서·자기 출력이 그대로 떠 있다. 그 산문에
# `Ctx Used` 라는 글자가 있으면 두 갈래가 함께 깨진다.
#
#   - **상태줄이 아직 안 그려졌는데 「제출됨」으로 넘어간다** — 미제출을 놓치고 경고도 없다.
#   - **상태줄은 11.0% 인데 스크롤백의 `0.0%` 를 보고 미제출로 읽는다** — 멀쩡히 일하는
#     워커의 입력창에 엔터를 다시 보낸다.
#
# 그리고 이 규칙 자체가 산문이다 — **이 규칙을 인용하는 브리프로 워커를 띄우면 그 브리프
# 본문이 탐지를 만족시켜 그 워커의 미제출 탐지가 꺼진다.** 실물 화면에서 `Ctx Used` 를
# 담은 tail 줄이 여섯이었고 **그중 다섯이 산문**이었다(브리프·문서·자기 보고).
#
# 그래서 두 조건을 함께 만족하는 **마지막** 줄만 상태줄로 인정한다.
#   1) 앵커(`Ctx<공백류>Used`)에 맞고
#   2) **퍼센트를 같은 줄에 갖는다** — 산문은 앵커와 퍼센트를 한 줄에 같이 갖지 않는다.
#      실물에서 위 여섯 줄 중 퍼센트를 함께 가진 것은 상태줄 하나뿐이었다.
# 화면 맨 아래가 상태줄이므로 `last` 가 그것이다. 스크롤백은 언제나 그 위에 있다.
#
# `⎇ <브랜치>`(상태줄이 함께 갖는 2차 신호)를 **필수 앵커로 쓰지 않는다.** 그것까지
# 요구하면 상태줄 서식이 조금만 달라져도 매번 「상태줄을 못 읽었다」로 떨어져, 이 장치가
# 없애려는 경고 홍수가 그대로 돌아온다.
#
# `tail` 은 화면 줄의 배열이라는 **실물 모양**이다(`--screen --json` 응답을 직접 재서
# 확인했다). 모양이 달라지면 빈 문자열이 나오고, 그것은 「상태줄을 못 읽었다」 — 즉
# fail closed 다. 「제출됨」으로 넘어가지 않는다.
status_line() {
  printf '%s' "$1" | jq -r --arg re "$CTX_USED_RE" '
      [ .result.terminal.tail[]?
        | select(type == "string")
        | select(test($re))
        | select(test("[0-9]+([.][0-9]+)?%")) ]
      | last // ""' 2>/dev/null
}

# 브리프가 실제로 제출됐는지 확인한다.
# 상태줄의 Ctx Used 가 0.0% 면 모델이 한 번도 돌지 않은 것이므로 미제출이다.
#
# **「상태줄이 안 잡힌다」 갈래에는 반드시 대기가 있어야 한다.** 대기 없이 곧장
# 다음 시도로 가면 세 번이 0.5초에 소진되고, 갓 뜬 TUI 가 상태줄을 그리기도 전에
# 시도가 끝나 **미제출을 잡아 엔터를 다시 보내는 갈래에 영원히 도달하지 못한다.**
# 그러면 성공할 때마다 경고만 찍혀 진짜 경고까지 무시하게 된다.
verify_submitted() {
  local handle="$1" attempt=1 out line tries pause
  tries="${ORCA_WORKER_SUBMIT_TRIES:-6}"
  pause="${ORCA_WORKER_SUBMIT_SLEEP:-5}"
  while [ "$attempt" -le "$tries" ]; do
    # --screen 을 줘야 렌더된 상태줄을 읽는다. 기본 읽기는 누적 출력이라
    # 상태줄이 조각나 잡히지 않는다(orca terminal read --help).
    out="$("$(orca_cli)" terminal read --terminal "$handle" --screen --json 2>/dev/null)"
    # 응답 전체가 아니라 **상태줄 한 줄**만 본다 — 위 status_line 의 주석 참고.
    line="$(status_line "$out")"
    # 상태줄 자체가 안 잡히면 "제출됨"으로 넘기지 않는다 — 판정 불가는 실패다.
    if [ -z "$line" ]; then
      printf '상태줄(Ctx Used)이 아직 안 잡힌다. 그려질 때까지 기다린다 (%s/%s)\n' \
        "$attempt" "$tries" >&2
      sleep "$pause"
      attempt=$((attempt + 1))
      continue
    fi
    # `Used` 와 퍼센트 사이에는 `:`·NBSP·게이지 문자가 온다. 전부 숫자가 아니므로
    # `[^0-9]*` 가 건넌다. 첫 숫자가 `0.0%` 가 아니면(12.0% 등) 맞지 않는다.
    if ! printf '%s' "$line" | grep -qE "$CTX_USED_RE"'[^0-9]*0\.0%'; then
      return 0
    fi
    printf '브리프가 제출되지 않았다(Ctx Used 0.0%%). 엔터를 보낸다 (%s/%s)\n' \
      "$attempt" "$tries" >&2
    "$(orca_cli)" terminal send --terminal "$handle" --text "" --enter --json >/dev/null 2>&1
    # 엔터가 반영되기 전에 다시 읽으면 같은 0.0% 를 보고 또 보낸다.
    sleep "$pause"
    attempt=$((attempt + 1))
  done
  printf '경고: %s회 시도 후에도 제출을 확인하지 못했다. 터미널을 직접 확인하라\n' "$tries" >&2
  return 1
}

# TUI 가 그려질 때까지 기다린다. **붙이기 게이트가 아니다** — 붙이기는 이미 끝난
# 뒤이므로 여기서 tui-idle 은 「그려졌다」만 뜻한다. 옛 경로에서는 붙이기 앞의
# tui-idle 대기가 이 렌더 대기 노릇을 겸했고, 그것을 걷으면서 verify_submitted 가
# 상태줄을 못 본 채 시도를 소진했다.
wait_rendered() {
  "$(orca_cli)" terminal wait --terminal "$1" --for tui-idle \
    --timeout-ms "${ORCA_WORKER_RENDER_TIMEOUT_MS:-60000}" >/dev/null 2>&1 || true
}

# Run 이 바인딩돼 있지 않으면 task-create 가 run_required 로 실패한다.
# 이전 세션이 만든 Run 은 그 세션의 코디네이터 터미널에 묶여 있어 재사용되지
# 않는다(run-list 에는 보이지만 바인딩은 아니다). 그러므로 세션마다 확인하고
# 없으면 만든다.
#
# 워크트리를 만들기 *전에* 부른다 — 이 확인이 없어 task-create 가
# run_required 로 죽었는데, 그때는 이미 워크트리가 만들어진 뒤라 잔해가 남았다.
#
# id 는 `--full` 의 옛 모양(`.result.run.id`)으로 읽고, 짧은 모양(`.result.runId`)도 함께 받는다.
# 1.4.246 이 기본 모양을 바꿨을 때 이 한 줄이 Run 을 못 찾아 spawn 이 멈췄다 — `--full` 의
# 뜻이 다음 판에서 또 바뀌어도 바인딩된 Run 을 놓치지 않게 두 자리를 다 본다.
ensure_run() {
  local objective="$1" rid
  rid="$("$(orca_cli)" orchestration run-current --json --full 2>/dev/null \
    | jq -r '.result.run.id // .result.runId // empty')"
  if [ -n "$rid" ]; then
    printf 'Run 바인딩 확인: %s\n' "$rid" >&2
    return 0
  fi
  rid="$("$(orca_cli)" orchestration run-create --objective "$objective" --json --full 2>/dev/null \
    | jq -r '.result.run.id // .result.runId // empty')"
  [ -n "$rid" ] || {
    printf 'spawn: Run 을 만들지 못했다(run-create 실패). 워크트리를 만들지 않고 중단한다\n' >&2
    return 1
  }
  printf 'Run 생성: %s\n' "$rid" >&2
}

# task-create 응답에서 태스크 id 를 낸다. 없으면 빈 문자열.
# `--full` 의 옛 모양(`.result.task.id`)과 1.4.246 의 짧은 모양(`.result.taskId`)을 다 읽는다 —
# 짧은 모양을 못 읽어 태스크를 만들고도 「task-create 실패」로 멈춘 일이 있다(ensure_run 과 같은 이유).
task_id_from() {
  printf '%s' "$1" \
    | jq -r '.result.task.id? // .result.taskId? // .result.id? // empty' 2>/dev/null
}

# ---------------------------------------------------------------------------
# 붙이기(worker-start)
#
# 붙이기가 실패하는 진짜 이유는 재시도 횟수가 아니라 **경과 시간**이다. 갓 띄운
# 에이전트가 Orca 에 「알아볼 수 있는 에이전트」로 등록되기까지 1분을 넘길 수 있고,
# 그 전에 부른 worker-start 는 agent_unconfigured 로 거절된다. `terminal list` 의
# agentIdentity 는 그 게이트가 아니다 — 거절당하는 순간에도 "claude" 로 나온다.
# `terminal wait --for` 가 아는 조건은 exit 과 tui-idle 뿐이라 스크립트 쪽에서
# 그 등록을 기다릴 방법이 없다. 그래서 기다리는 일을 게이트를 아는 쪽(Orca)에
# 맡긴다 — worker-start 가 에이전트를 직접 띄우게 하고(--agent), 그 호출에
# 넉넉한 --timeout-ms 를 준다.
# ---------------------------------------------------------------------------

# 실패 봉투에서 「어디까지 갔다가 실패했는가」를 낸다. 없으면 빈 문자열.
#
# `worker-start --help`: *Failed or outcome_unknown exits 1 and JSON includes
# stage/failedStage, setup, effects, residualResources, and recovery commands when needed.*
# **이 필드들을 실물에서 본 적은 없다.** 관측된 worker-start 실패 봉투(task_not_found ·
# terminal_handle_stale · selector_not_found · agent_unconfigured)는 전부
# `.error.data` 에 `orchestrationRequestId`·`originalCommand` 둘뿐이었다 —
# **넷 다 「띄우기를 시작하기 전」의 검증 단계 실패라 남은 자원도, 그 필드도 없다.**
# `when needed` 가 그 뜻으로 읽힌다. 그 부류는 파괴적이지 않게 재현할 수 없다 —
# **이름만 `--help` 가 주고, 어느 깊이에 오는지는 아무도 모른다. 관측처럼 읽지 마라.**
# 그래서 자리를 짚지 않고 **봉투 전체를 이름으로 훑는다.** 못 찾으면 빈 문자열이다.
attach_stage() {
  jq -r '[ .. | objects | (.failedStage?, .stage?) | select(type == "string") ]
         | (map(select(. != "")) | .[0]) // ""' "$1" 2>/dev/null
}

# 남은 자원의 개수. 못 읽거나 없으면 0.
#
# **깊이를 짚지 않고 봉투 전체를 이름으로 훑는다.** 이름(`residualResources`)은
# `worker-start --help` 가 준 것이라 추측이 아니지만, **어느 깊이에 오는지는 관측된 적이
# 없다.** 자리를 하나 골라 거기만 보면 그 자리가 틀렸을 때 0건으로 읽히고, 봉투가
# `effectsApplied:false` 를 함께 달고 있으면 `clean` 으로 떨어져 **재시도한다** —
# 「자리를 틀려도 fail closed」가 그 칸에서만 참이 아니게 된다. 훑으면 그 칸이 사라진다.
#
# 남는 불확실성은 **이름 하나**다. 런타임이 다른 이름으로 부르면 못 찾고, 그때
# `effectsApplied:false` 가 함께 오면 재시도한다. 그 칸은 테스트가 의도적으로 단언한다 —
# 이름을 모르는 채로는 더 좁힐 수 없고, **모르는 것을 아는 척 좁히면 그것이 다음 거짓이다.**
#
# 배열이 아닌 값(객체·스칼라)도 「무엇인가 남았다」로 센다. 재시도하지 않는 쪽이 안전하다.
attach_residual_count() {
  jq -r '[ .. | objects | select(has("residualResources")) | .residualResources
           | select(. != null)
           | if (type == "array" or type == "object") then .[]? else . end ] | length' \
     "$1" 2>/dev/null
}

# 남은 자원과 정본이 함께 주는 복구 명령을 **그대로** 보여 준다.
#
# 모양을 모르므로 해석하지 않고 각 항목을 압축 JSON 한 줄로 낸다. 지어낸 필드명으로
# 예쁘게 찍으려다 틀리면, 조율자는 거짓 요약을 근거로 손을 댄다.
# 복구 명령의 키 이름도 모른다 — `nextSteps` 만 실물 오류 봉투(task-update 의
# run_required)에서 관측됐고 나머지는 `--help` 문장에서 왔다.
print_residual() {
  local resp="$1"
  printf '  남은 자원(residualResources):\n' >&2
  jq -r '[ .. | objects | select(has("residualResources")) | .residualResources
           | select(. != null)
           | if (type == "array" or type == "object") then .[]? else . end ]
         | .[] | if type == "string" then . else tojson end' "$resp" 2>/dev/null \
    | sed 's/^/    /' >&2
  jq -r '[ .. | objects | to_entries[]
           | select(.key == "recoveryCommands" or .key == "recovery" or .key == "nextSteps")
           | .value | arrays | .[] ]
         | .[] | if type == "string" then . else tojson end' "$resp" 2>/dev/null \
    | sed 's/^/    복구: /' >&2
}

# 실패한 worker-start 응답에서 「무엇이 이미 먹혔는가」를 판정한다.
# 출력: "<판정> <requestId>" — 판정은 residual|delivered|landed|pending|clean|unknown.
#
#   residual   남은 자원(residualResources)이 있다. 스킬 정본이 실패 시
#              stage·effects·residualResources 를 보라며 *instead of guessing or
#              automatically retrying* 라고 못박는다. **어떤 재시도도 하지 않고**
#              무엇이 남았는지와 복구 명령을 조율자에게 그대로 넘긴다.
#   delivered  브리프가 이미 워커에게 들어갔다. 다시 부르면 같은 지시가 두 번
#              주입된다. 근거는 effects 의 dispatch_input(state=accepted) 이다.
#   landed     request-show 가 completed 다 — 그 mutation 은 이미 끝났고, 같은
#              requestId 로 부르면 Orca 가 **두 번째를 시작하는 대신 기록된 결과를
#              재생한다**. 그러므로 중복 주입 없이 진실(성공 여부·핸들)을 되받을 수 있다.
#   pending    원래 호출이 아직 살아 있거나 결과가 기록되기 전이다. 같은
#              requestId 를 --retry-request 로 되돌려 주는 것만 안전하다.
#   clean      효과가 하나도 적용되지 않았음이 응답에 적혀 있다(effectsApplied
#              false). 새로 부르는 것이 안전하다.
#   unknown    판정할 수 없다. **조용히 재시도하지 않는다.** request-show 의
#              absent 는 "아무 일도 없었다"는 증거가 아니라고 런타임이 직접 말한다.
#
# **관측된 worker-start 실패 봉투는 `.error.data` 에 `orchestrationRequestId` 와
# `originalCommand` 둘뿐이었다**(task_not_found 로 확인). `effects` 도
# `effectsApplied` 도 없었다. `effectsApplied` 는 다른 오류 부류에서는 실제로 온다
# (`task-update` 의 `run_required` 로 확인) — 그래서 두 갈래를 지우지 않고 남긴다.
# **다만 지금 실물에서 worker-start 실패는 전부 `unknown` 으로 떨어져 재시도하지
# 않는다.** 아래 두 갈래는 그 점에서 **추측 경로**다. 위치가 틀려도 fail open 이
# 되지는 않는다 — 못 알아보면 `unknown` 이고, `unknown` 은 재시도하지 않는다.
attach_verdict() {
  local resp="$1" rid injected state applied residual

  rid="$(jq -r '.error.data.orchestrationRequestId? // empty' "$resp" 2>/dev/null)"

  # 남은 자원이 있으면 **어떤 재시도도 하지 않는다.** 스킬 정본이 실패 시
  # stage·effects·residualResources 를 보라고 하며 *instead of guessing or
  # automatically retrying* 라고 못박는다 — 그 금지는 조건이 없으므로 아래
  # 어느 갈래보다 먼저 온다. 자리는 짚지 않고 이름으로 훑으므로 깊이가 달라도 찾는다 —
  # **남는 구멍은 이름 하나뿐이고, 그 칸이 어떻게 떨어지는지는 테스트가 단언한다.**
  residual="$(attach_residual_count "$resp")"
  if [ -n "$residual" ] && [ "$residual" != "0" ]; then
    printf 'residual %s\n' "$rid"
    return 0
  fi

  # 추측 경로 1 — worker-start 실패 봉투에서 effects 를 관측한 적은 없다.
  # 모양은 worker-show 실물 응답의 .result.worker.effects 를 따랐다.
  injected="$(jq -r '
      [ (.error.data.effects? // .result.worker.effects? // [])[]?
        | select(.kind? == "dispatch_input")
        | select((.state? // "") == "accepted") ] | length' "$resp" 2>/dev/null)"
  if [ -n "$injected" ] && [ "$injected" != "0" ]; then
    printf 'delivered %s\n' "$rid"
    return 0
  fi

  # 추측 경로 2 — worker-start 실패 봉투에서 이 필드를 관측한 적은 없다.
  # effectsApplied 는 불리언이다. jq 의 // 는 false 도 "없음"으로 삼키므로
  # 여기서 // 를 쓰면 "효과 없음"이 "판정 불가"로 뒤집힌다.
  applied="$(jq -r '.error?.data?.effectsApplied?
                    | if . == null then "" else tostring end' "$resp" 2>/dev/null)"

  if [ -n "$rid" ]; then
    state="$("$(orca_cli)" orchestration request-show --request "$rid" --json --full 2>/dev/null \
      | jq -r '.result.state? // empty')"
    case "$state" in
      completed) printf 'landed %s\n' "$rid";    return 0 ;;
      pending)   printf 'pending %s\n' "$rid";   return 0 ;;
    esac
  fi

  if [ "$applied" = "false" ]; then
    printf 'clean %s\n' "$rid"
  else
    printf 'unknown %s\n' "$rid"
  fi
}

# 양의 정수(0 포함)인지. 아니면 rc=1.
# 예산은 이 스크립트의 퓨즈다. `[ 5 -ge abc ]` 는 rc=2 로 죽고 `if` 가 그것을
# **거짓으로 삼켜** 루프가 끝나지 않는다 — 앞뒤 공백(" 240 ")·16진수(0x10)도 같다.
# 그래서 쓰기 전에 재고, 아니면 기본값으로 되돌린다.
is_uint() {
  case "${1:-}" in
    ''|*[!0-9]*) return 1 ;;
    *)           return 0 ;;
  esac
}

# 환경변수를 정수로 읽고, 정수가 아니면 알린 뒤 기본값을 쓴다.
# 사용: uint_env <이름> <기본값>
uint_env() {
  local name="$1" fallback="$2" value
  eval "value=\"\${$name:-}\""
  if [ -z "$value" ]; then
    printf '%s\n' "$fallback"
    return 0
  fi
  if is_uint "$value"; then
    printf '%s\n' "$value"
  else
    printf '경고: %s=%s 는 정수가 아니다. 기본값 %s 를 쓴다\n' "$name" "$value" "$fallback" >&2
    printf '%s\n' "$fallback"
  fi
}

# 같은 requestId 로 되돌려 준다. Orca 는 두 번째 작업을 시작하는 대신
# 기록된 결과를 재생하거나 원래 호출에 합류한다 — 중복 주입이 생기지 않는다.
# 사용: replay_worker_start <응답파일> <requestId> <worker-start 인자...>
replay_worker_start() {
  local resp="$1" rid="$2"; shift 2
  "$(orca_cli)" orchestration worker-start "$@" --retry-request "$rid" --json --full \
    >"$resp" 2>"$resp.err"
}

# worker-start 를 부르고, 실패하면 「이미 먹혔는가」를 물은 뒤에만 다시 부른다.
# 사용: attach_worker <응답파일> <worker-start 인자...>
# 종료코드 0=붙었다, 2=브리프는 전달됐지만 supervised 가 아니다, 1=붙지 못했다.
#
# **퓨즈가 둘이다.** 시간 예산 하나만 두면 그 한 값이 정수가 아니거나 시계가
# 뒤로 가는 순간 루프가 끝나지 않는다 — 퓨즈가 하나뿐이면 퓨즈가 아니다.
# 그래서 시도 횟수 상한을 함께 둔다. 벽시계 최악은
# 예산 + worker-start 한 번의 --timeout-ms + 간격 이다(검사가 호출 뒤에 오므로).
attach_worker() {
  local resp="$1"; shift
  local budget interval maxtries tries started now elapsed verdict rid stage

  budget="$(uint_env ORCA_WORKER_ATTACH_BUDGET_SEC 240)"
  interval="$(uint_env ORCA_WORKER_RETRY_SLEEP 15)"
  maxtries="$(uint_env ORCA_WORKER_ATTACH_MAX_TRIES 8)"
  [ "$maxtries" -ge 1 ] || maxtries=1
  tries=0
  started="$(date +%s 2>/dev/null)"
  is_uint "$started" || started=0

  while :; do
    tries=$((tries + 1))
    if "$(orca_cli)" orchestration worker-start "$@" --json --full >"$resp" 2>"$resp.err"; then
      return 0
    fi

    verdict="$(attach_verdict "$resp")"
    rid="${verdict#* }"
    verdict="${verdict%% *}"

    stage="$(attach_stage "$resp")"

    case "$verdict" in
      residual)
        printf '붙이기 실패 — 남은 자원이 있다(%s). 자동으로 재시도하지 않는다\n' \
          "$(jq -r '.error.code? // "코드 없음"' "$resp" 2>/dev/null)" >&2
        [ -n "$stage" ] \
          && printf '  어디까지 갔는가: %s\n' "$stage" >&2
        print_residual "$resp"
        printf '  남은 것을 정리하거나 인계한 뒤에 다시 붙여라. 그 전에 다시 부르면 자원이 겹친다\n' >&2
        return 1
        ;;
      delivered)
        printf '붙이기 실패 — 그러나 브리프는 이미 워커에게 전달됐다(%s).\n' \
          "$(jq -r '.error.code? // "판정: effects"' "$resp" 2>/dev/null)" >&2
        printf '  다시 붙이면 같은 지시가 두 번 주입된다. 재시도하지 않는다\n' >&2
        return 2
        ;;
      landed|pending)
        if [ "$verdict" = "landed" ]; then
          printf '붙이기 실패로 보이지만 그 요청(%s)은 이미 끝났다(request-show: completed).\n' "$rid" >&2
          printf '  같은 요청으로 되돌려 결과를 받는다 — 두 번째 작업은 시작되지 않는다\n' >&2
        else
          printf '붙이기 실패 — 원래 호출(requestId %s)이 아직 정리되지 않았다. 같은 요청으로 이어받는다\n' "$rid" >&2
        fi
        if replay_worker_start "$resp" "$rid" "$@"; then
          return 0
        fi
        # 이어받기까지 실패하면 그 응답을 다시 판정한다. 새로 부르지 않는다.
        case "$(attach_verdict "$resp")" in
          delivered*) return 2 ;;
          residual*)  print_residual "$resp" ;;
        esac
        printf '  이어받기도 실패했다. 재시도하지 않는다\n' >&2
        return 1
        ;;
      unknown)
        printf '붙이기 실패 — 이미 먹혔는지 확인할 수 없다(%s).\n' \
          "$(jq -r '.error.code? // "코드 없음"' "$resp" 2>/dev/null)" >&2
        # 「판정 불가」한 마디로 끝내면 조율자가 터미널을 손으로 뒤지러 간다.
        # 어디까지 갔는지를 봉투가 말하면 그것부터 보여 준다.
        [ -n "$stage" ] \
          && printf '  어디까지 갔는가: %s\n' "$stage" >&2
        [ -n "$rid" ] \
          && printf '  request-show 로 직접 확인하라: orchestration request-show --request %s --json\n' "$rid" >&2
        printf '  중복 주입을 막기 위해 재시도하지 않는다\n' >&2
        return 1
        ;;
    esac

    # clean — 효과가 적용되지 않았다. 시간을 더 주고 다시 부른다.
    if [ "$tries" -ge "$maxtries" ]; then
      printf '붙이기 실패 — %s회(상한 %s회) 시도했다: %s\n' "$tries" "$maxtries" \
        "$(jq -r '.error.code? // "코드 없음"' "$resp" 2>/dev/null)" >&2
      [ -n "$stage" ] && printf '  어디까지 갔는가: %s\n' "$stage" >&2
      return 1
    fi
    now="$(date +%s 2>/dev/null)"
    is_uint "$now" || now="$started"
    elapsed=$((now - started))
    # 시계가 뒤로 가면 경과가 음수가 돼 예산에 영원히 걸리지 않는다.
    # 그때는 기준 시각을 다시 잡고, 횟수 상한이 퓨즈 노릇을 이어받는다.
    if [ "$elapsed" -lt 0 ]; then
      started="$now"
      elapsed=0
    fi
    if [ "$elapsed" -ge "$budget" ]; then
      printf '붙이기 실패 — %s초(예산 %s초) 동안 붙지 못했다: %s\n' \
        "$elapsed" "$budget" \
        "$(jq -r '.error.code? // "코드 없음"' "$resp" 2>/dev/null)" >&2
      [ -n "$stage" ] && printf '  어디까지 갔는가: %s\n' "$stage" >&2
      return 1
    fi
    printf '아직 붙지 못했다(%s, 경과 %s초, %s/%s회). 효과는 적용되지 않았다 — %s초 뒤 다시 부른다\n' \
      "$(jq -r '.error.code? // "코드 없음"' "$resp" 2>/dev/null)" \
      "$elapsed" "$tries" "$maxtries" "$interval" >&2
    sleep "$interval"
  done
}

# 붙은 뒤 워커의 터미널 핸들을 찾는다.
# 영수증의 필드 위치는 런타임 버전마다 다르므로, 못 찾으면 워크트리로 되짚는다
# (orca skills get orchestration 의 핸들 복구 순서와 같다).
#
# 1.4.246 의 짧은 영수증은 핸들을 `.result.terminal` 에 **문자열로** 둔다. 그 자리를 못 읽으면
# 되짚기로 넘어가는데, 갓 뜬 터미널은 `agentIdentity` 가 아직 null 일 수 있어 그쪽도 비고
# spawn 이 「붙긴 했으나 터미널 핸들을 얻지 못했다」로 멈췄다. 호출은 `--full` 이지만 그 자리도 읽는다.
#
# 1.4.254 의 구조화 워커(`mode: "structured"`, 핸들 `structworker_…`)에서 같은 멈춤이 또 났다
# (열 번 넘게). 그 판의 `worker-start --json --full` 영수증은 이 저장소에서 재지
# 못했다 — 띄우지 않고는 볼 수 없다. 그래서 **자리를 짚지 않고 이름으로 훑는다**
# (attach_residual_count 와 같은 원칙). 이름은 같은 판의 `worker-show --full` 실물에서 왔다:
# `.result.worker.agentTerminalHandle`·`.result.dispatch.assigneeHandle`·
# `effects` 의 `{kind:"terminal",role:"agent",id}`. `residualResources` 는 훑기 전에 잘라 낸다 — 실패
# 봉투의 남은 자원을 붙은 워커로 읽게 된다.
#
# 되짚기 순서는 정확한 것부터다. ① 영수증의 Dispatch id 로 `worker-show` — 방금 붙인
# 그 Dispatch 의 핸들이다. ② 그것으로도 못 찾고 구조화 워커가 아닐 때만 `terminal list` 의 「이 워크트리에서
# agentIdentity 가 있는 마지막 터미널」— 추측이다. 리뷰어를 띄우는 attach 에서는 살아 있는 구현자 TUI 를
# 잡아 리뷰어 대신 구현자 핸들을 내준다(①을 뒤에 두었을 때 실제로 그랬다). 구조화 워커는 `terminal list`
# 에 나오지 않으므로(실측: 그 워크트리의 목록에 `term_…` 둘만, 둘 다 agentIdentity null) 부르지 않는다.
# ③ 그래도 없으면 `worker-list` 에서 **방금 만든 Task**(`taskId`)의 Dispatch 를 찾는다 — 이 워크트리의
# 아무 진행 중 Dispatch 를 고르면 진행 중인 구현자를 리뷰어로 잡는다. 못 찾으면 빈 핸들(호출자가 멈춘다).
# 이전 판(짧은 `.result.terminal`·`--full` 의 `.result.worker.agentTerminalHandle`)도 이 훑기가 읽는다
# — 그러니 1.4.254 의 `--full` 영수증은 그 밖의 자리(또는 빈 값)에 핸들을 둔 것으로 본다.
# 사용: attach_handle <영수증 파일> <워크트리 id> <Task id>
attach_handle() {
  local resp="$1" wt_id="$2" task_id="${3:-}" handle dispatch
  handle="$(jq -r 'walk(if type == "object" then del(.residualResources) else . end)
                   | [ .. | objects
                     | (.agent_terminal_handle?, .agentTerminalHandle?, .assigneeHandle?,
                        .terminalHandle?, (.terminal? | strings), (.terminal?.handle?)?,
                        (.effects? | arrays | .[]
                         | select(type == "object" and .kind? == "terminal" and .role? == "agent")
                         | .id?)) ]
                   | map(strings | select(. != "")) | first // empty' "$resp" 2>/dev/null)"
  if [ -z "$handle" ]; then
    dispatch="$(attach_dispatch_id "$resp")"
    [ -n "$dispatch" ] && handle="$(dispatch_handle "$dispatch")"
  fi
  if [ -z "$handle" ] && ! is_structured_worker "$resp" ""; then
    handle="$("$(orca_cli)" terminal list --worktree "id:$wt_id" --json 2>/dev/null \
      | jq -r '[ .result.terminals[]?
                 | select((.agentIdentity? // "") != "")
                 | select(.orphaned? != true) ] | last | .handle? // empty')"
  fi
  # 1.4.254 worker-list --full 실물: 항목에 `taskId`·`.resource.worktreeId`·`.agentTerminalHandle`.
  if [ -z "$handle" ] && [ -n "$task_id" ]; then
    handle="$("$(orca_cli)" orchestration worker-list --json --full 2>/dev/null \
      | jq -r --arg wt "$wt_id" --arg task "$task_id" '[ .result.workers[]?
                 | select(.taskId? == $task)
                 | select((.resource? | type == "object") and .resource.worktreeId? == $wt)
                 | .agentTerminalHandle? | strings | select(. != "") ] | first // empty' 2>/dev/null)"
  fi
  printf '%s\n' "$handle"
}

# 붙이기 영수증의 Dispatch id. 짧은 모양(`.result.dispatchId`)과 긴 모양(`.result.dispatch.id`)을
# 다 읽고, 그 밖의 깊이도 이름으로 훑는다. 없으면 빈 문자열.
attach_dispatch_id() {
  jq -r '[ .result.dispatchId?, .result.dispatch.id?,
           (.. | objects | .dispatchId?) ]
         | map(strings | select(. != "")) | first // empty' "$1" 2>/dev/null
}

# Dispatch id 로 워커의 핸들을 읽는다(worker-show — 짧은 모양 `.result.terminal`, 긴 모양
# `.result.worker.agentTerminalHandle`·`.result.dispatch.assigneeHandle`). 못 읽으면 빈 문자열.
dispatch_handle() {
  "$(orca_cli)" orchestration worker-show --dispatch "$1" --json 2>/dev/null \
    | jq -r '[ (.result.terminal? | strings), .result.worker.agentTerminalHandle?,
               .result.dispatch.assigneeHandle? ]
             | map(strings | select(. != "")) | first // empty' 2>/dev/null
}

# 구조화 워커인가. 영수증이 `mode: "structured"` 를 말하거나(짧은 모양은 `.result.mode` 문자열,
# 긴 모양은 `startOptions.mode.mode` 일 것으로 본다 — worker-show --full 실물의 자리) 핸들이
# `structworker_` 로 시작하면 그렇다.
#
# **구조화 워커는 TUI 화면이 없다.** 1.4.254 실측: `terminal wait --for tui-idle` 은
# `terminal_unsupported_for_agent_session` 으로 곧바로 거부되고, `terminal read --screen` 은
# 화면 대신 대화 기록 꼬리(`source: "screen-unavailable"`)를 준다 — 상태줄(Ctx Used)이 없어
# verify_submitted 가 시도를 다 쓰고 거짓 경고를 낸다.
is_structured_worker() {
  local resp="$1" handle="$2"
  case "$handle" in structworker_*) return 0 ;; esac
  [ -f "$resp" ] || return 1
  jq -e '[ .. | objects | .mode? | (strings, (objects | .mode? | strings)) ]
         | any(. == "structured")' "$resp" >/dev/null 2>&1
}

# 구조화 워커의 제출 확인 — 화면이 아니라 `worker-show` 의 stage 로 본다.
# 1.4.254 실측: 브리프를 받은 워커의 `worker-show --json` 은 `.result.stage: "input_accepted"`
# (`--full` 이면 `.result.worker.stage`·`.result.projection.stage.detail`)다.
# 실물 stage 는 input_accepted·settled·abandoned·process_stopped 넷이다(worker-list --full 관측).
# settled 는 받아들여지고 이미 끝난 것이라 수신으로 본다. abandoned·process_stopped 는 끝난 상태라
# 기다려도 바뀌지 않으므로 바로 그 stage 를 경고한다. 종료 코드는 TUI 경로(verify_submitted)와 같다.
# 판정 불가(Dispatch id 가 없음·stage 를 못 읽음)는 「제출됨」으로 넘기지 않는다.
verify_dispatch_accepted() {
  local dispatch="$1" attempt=1 tries pause stage
  tries="${ORCA_WORKER_SUBMIT_TRIES:-6}"
  pause="${ORCA_WORKER_SUBMIT_SLEEP:-5}"
  if [ -z "$dispatch" ]; then
    printf '경고: 영수증에 Dispatch id 가 없어 제출을 확인하지 못했다. worker-list 로 직접 확인하라\n' >&2
    return 1
  fi
  while [ "$attempt" -le "$tries" ]; do
    stage="$("$(orca_cli)" orchestration worker-show --dispatch "$dispatch" --json 2>/dev/null \
      | jq -r '[ (.result.stage? | strings), (.result.worker.stage? | strings),
                 (.result.projection.stage.detail? | strings) ]
               | map(select(. != "")) | first // empty' 2>/dev/null)"
    case "$stage" in
      input_accepted|settled) return 0 ;;
      abandoned|process_stopped)
        printf '경고: 워커가 이미 끝났다(stage: %s) — 브리프를 받았는지 확인하지 못했다. 직접 확인하라: %s orchestration worker-show --dispatch %s --json\n' \
          "$stage" "$(orca_cli)" "$dispatch" >&2
        return 1 ;;
    esac
    printf '브리프 수신(stage input_accepted)을 아직 확인하지 못했다(stage: %s). 기다린다 (%s/%s)\n' \
      "${stage:-없음}" "$attempt" "$tries" >&2
    sleep "$pause"
    attempt=$((attempt + 1))
  done
  printf '경고: %s회 시도 후에도 제출을 확인하지 못했다. 직접 확인하라: %s orchestration worker-show --dispatch %s --json\n' \
    "$tries" "$(orca_cli)" "$dispatch" >&2
  return 1
}

# 붙인 뒤의 마무리 — 제목·렌더 대기·제출 확인. spawn 과 attach 가 함께 쓴다.
# 사용: after_attach <핸들> <제목> <structured yes|no> <Dispatch id>
after_attach() {
  local handle="$1" title="$2" structured="$3" dispatch="$4"
  if [ "$structured" = "yes" ]; then
    # terminal rename·wait 는 구조화 워커를 받지 않는다(위 is_structured_worker). 부르지 않는다.
    verify_dispatch_accepted "$dispatch" || true
    return 0
  fi
  # worker-start 가 만든 터미널에는 우리 제목이 없다. 붙인 뒤에 붙여 준다.
  # (--display-name 은 이미 있는 워크트리에서 거부된다. 에이전트가 곧 자기 상태로
  # 덮으므로 잠깐 보이는 이름일 뿐이고, 실패해도 아무것도 잃지 않는다.)
  "$(orca_cli)" terminal rename --terminal "$handle" --title "$title" --json >/dev/null 2>&1
  wait_rendered "$handle"
  verify_submitted "$handle" || true
}

# 붙지 못한 채 살아 있는 워커를 조율자가 잃지 않게 한다.
# `wait` 은 supervised 워커의 worker_done 만 받는다 — 붙지 않은 워커는 정상적으로
# 일을 마쳐도 그 신호가 오지 않아 조율자가 영원히 기다린다.
print_unsupervised() {
  local handle="$1" slug="$2"
  printf '\n⚠ 이 워커는 supervised 가 아니다 — `wait` 로 잡히지 않는다.\n' >&2
  printf '  완료 신호가 오지 않으므로 터미널을 직접 읽어야 한다:\n' >&2
  if [ -n "$handle" ]; then
    printf '    %s terminal read --terminal %s --screen --json\n' "$(orca_cli)" "$handle" >&2
  else
    printf '    %s terminal list --worktree <셀렉터> --json 으로 핸들을 먼저 찾아라\n' "$(orca_cli)" >&2
  fi
  printf '  워크트리(%s)와 터미널은 그대로 둔다. 세팅은 이미 끝나 있다\n' "$slug" >&2
}

# 붙인 뒤 조율자가 할 일. spawn 과 attach 가 함께 쓴다.
# 깨우는 것을 실물로 본 것은 채팅 세션의 attach 뿐이라, 다른 세션까지 보장하는 말로 쓰지 않는다.
print_next_step() {
  printf '\n다음: 턴을 끝낸다 — 채팅 세션이면 worker_done 이 오면 Orca 가 깨운다\n'
  printf '  Orca 가 깨우지 못하는 셸에서만: scripts/orca-worker.sh wait\n'
}

cmd_spawn() {
  local slug="" role="" model_override="" brief="" base="" agent=claude
  while [ $# -gt 0 ]; do
    case "$1" in
      --model) model_override="${2:-}"; shift 2 ;;
      --agent) agent="${2:-}"; shift 2 ;;
      --brief) brief="${2:-}"; shift 2 ;;
      --base)  base="${2:-}"; shift 2 ;;
      -*)      printf 'spawn: 알 수 없는 인자 %s\n' "$1" >&2; return 2 ;;
      *)
        if [ -z "$slug" ]; then slug="$1"; else role="$1"; fi
        shift
        ;;
    esac
  done
  [ -n "$slug" ] && [ -n "$role" ] || {
    printf 'spawn: <슬러그> <역할> 이 필요하다\n' >&2; return 2; }

  local model root wt_id path task_id handle
  model="$(resolve_model "$role" "$model_override")" || return 1
  select_worker_agent "$agent" "$model" || return 1
  require_orca || return 1
  ensure_run "$role:$slug" || return 1

  root="$(repo_root)"
  [ -n "$base" ] || base="$(git -C "$root" branch --show-current)"

  wt_id="$(create_worktree "$slug" "$base")"
  [ -n "$wt_id" ] || { printf 'spawn: 워크트리 생성 실패\n' >&2; return 1; }
  path="${wt_id#*::}"

  verify_base "$path" "$base" || return 1
  verify_setup "$path"

  # 브리프는 task-create --spec 으로 전달한다. worker-start 가 그 spec 을 TASK
  # 블록으로 워커에 주입한다(orca skills get orchestration 의
  # 「Preferred Supervised Worker Loop」 절).
  # worker-start 에 --prompt-file 이라는 플래그는 존재하지 않는다.
  local spec
  if [ -n "$brief" ]; then
    [ -f "$brief" ] || { printf 'spawn: 브리프 파일이 없다: %s\n' "$brief" >&2; return 1; }
    spec="$(cat "$brief")"
    [ -n "$spec" ] || { printf 'spawn: 브리프 파일이 비었다: %s\n' "$brief" >&2; return 1; }
  else
    # --spec 은 필수 플래그다. 브리프가 없으면 최소 지시를 넣는다.
    spec="워크트리 $slug 에서 $role 역할로 작업한다. 구체적 지시는 코디네이터가 곧 보낸다 — 그때까지 저장소를 파악하고 대기하라."
  fi

  select_worker_model "$role" "$model" "$model_override"

  local tc_out
  tc_out="$("$(orca_cli)" orchestration task-create \
      --spec "$spec" --task-title "$role:$slug" --json --full 2>&1)"
  task_id="$(task_id_from "$tc_out")"
  # handle 에만 있고 task_id 에는 없던 가드다. 없으면 task-create 실패가
  # worker-start 실패로 이어지고도 exit 0 성공 요약으로 끝난다.
  [ -n "$task_id" ] || {
    printf 'spawn: 태스크를 만들지 못했다(task-create 실패). 터미널을 만들지 않고 중단한다\n' >&2
    # 오류를 감추면 원인(run_required 등)을 찾는 데 세션 하나가 든다.
    printf '  %s\n' "$(printf '%s' "$tc_out" | jq -r '.error.message // .' 2>/dev/null | head -3)" >&2
    return 1
  }

  # 터미널을 직접 만들지 않는다. worker-start 가 에이전트를 띄우고 그 자리에서
  # 붙이면 「띄웠지만 아직 붙일 수 없는」 창 자체가 없어진다 — 등록을 기다리는
  # 일이 게이트를 아는 쪽으로 넘어간다. --model 은 --terminal 과 함께 쓸 수 없고
  # --agent 와만 쓴다(orca orchestration worker-start --help).
  local resp rc
  resp="$(mktemp)"
  attach_worker "$resp" \
    --task "$task_id" --worktree "id:$wt_id" \
    --agent "$WM_AGENT" --model "$WM_AGENT_MODEL" \
    --timeout-ms "${ORCA_WORKER_START_TIMEOUT_MS:-180000}"
  rc=$?

  handle="$(attach_handle "$resp" "$wt_id" "$task_id")"
  local structured=no dispatch
  is_structured_worker "$resp" "$handle" && structured=yes
  dispatch="$(attach_dispatch_id "$resp")"
  rm -f "$resp" "$resp.err"

  if [ "$rc" -ne 0 ]; then
    printf 'spawn: supervised 로 붙지 못했다\n' >&2
    if [ "$rc" -eq 2 ]; then
      printf '  브리프는 전달됐다 — attach 를 부르지 마라. 같은 지시가 두 번 주입된다\n' >&2
    else
      printf '  워크트리는 그대로 둔다(pnpm·.env 세팅 완료). 다시 붙이기:\n' >&2
      printf '    scripts/orca-worker.sh attach %s %s%s\n' "$slug" "$role" \
        "$([ -n "$brief" ] && printf ' --brief %s' "$brief")" >&2
    fi
    print_unsupervised "$handle" "$slug"
    return 1
  fi

  # 빈 핸들로 read/send 를 부르면 Orca 가 코디네이터 자신의 터미널로 해석한다.
  # 실측으로 실제 발생했다 — 반드시 여기서 멈춘다.
  [ -n "$handle" ] || {
    printf 'spawn: 붙긴 했으나 터미널 핸들을 얻지 못했다. 중단한다\n' >&2
    return 1
  }

  after_attach "$handle" "$role:$slug" "$structured" "$dispatch"

  printf '워크트리: %s\n태스크: %s\n터미널: %s\n모델: %s\n' \
    "$wt_id" "$task_id" "$handle" "$(model_label)"
  print_next_step
}

# 이미 세팅된 워크트리에 워커를 다시 붙인다.
# spawn 이 붙이기에 실패했을 때 워크트리(pnpm·.env)와 살아 있는
# 터미널을 버리지 않고 그대로 쓰기 위한 복구 경로다. 실패한 Task 는 failed 로
# 잠겨 재시작할 수 없으므로 Task 만 새로 세운다.
#
# 사용: attach <슬러그> <역할> [--model ...] [--brief <파일>] [--terminal <핸들>] [--force]
cmd_attach() {
  local slug="" role="" model_override="" brief="" handle="" force=no agent=claude
  while [ $# -gt 0 ]; do
    case "$1" in
      --model)    model_override="${2:-}"; shift 2 ;;
      --agent)    agent="${2:-}"; shift 2 ;;
      --brief)    brief="${2:-}"; shift 2 ;;
      --terminal) handle="${2:-}"; shift 2 ;;
      --force)    force=yes; shift ;;
      -*)         printf 'attach: 알 수 없는 인자 %s\n' "$1" >&2; return 2 ;;
      *)
        if [ -z "$slug" ]; then slug="$1"; else role="$1"; fi
        shift
        ;;
    esac
  done
  [ -n "$slug" ] && [ -n "$role" ] || {
    printf 'attach: <슬러그> <역할> 이 필요하다\n' >&2; return 2; }

  local model path wt_id spec task_id tc_out live resp rc
  model="$(resolve_model "$role" "$model_override")" || return 1
  select_worker_agent "$agent" "$model" || return 1
  require_orca || return 1

  # 자리는 Orca 가 정하므로 경로를 조립하지 않고 Orca 목록(collect_worktrees)에서 슬러그로 찾는다.
  path="$(worktree_path_for_slug "$slug")"
  [ -n "$path" ] && [ -d "$path" ] || {
    printf 'attach: 워크트리가 없다: %s (붙일 대상이 없으면 spawn 을 쓴다)\n' "${path:-$slug}" >&2
    return 1
  }
  wt_id="$(worktree_id_for_path "$path")"
  [ -n "$wt_id" ] || {
    printf 'attach: Orca 가 %s 를 워크트리로 모른다\n' "$path" >&2; return 1; }

  # 핸들을 주지 않으면 그 워크트리에 살아 있는 에이전트 터미널을 쓴다.
  # 없으면 --agent 로 새로 띄운다 — 그래도 워크트리 세팅은 그대로 산다.
  # **리뷰는 예외다 — 살아 있는 터미널을 쓰지 않고 늘 새로 띄운다.** 끝난 구현자의
  # 터미널은 살아 있으므로 거기에 붙이면 리뷰가 구현자 자신의 문맥에서 돈다(독립 리뷰가
  # 아니다). --terminal 을 준 리뷰는 사람이 고른 것이라 그대로 받는다.
  local wt_terms live_handles
  wt_terms="$("$(orca_cli)" terminal list --worktree "id:$wt_id" --json 2>/dev/null)"
  if [ -z "$handle" ]; then
    live_handles="$(printf '%s' "$wt_terms" \
      | jq -r '.result.terminals[]?
               | select((.agentIdentity? // "") != "")
               | select(.orphaned? != true)
               | select(.connected? != false) | .handle? // empty')"
    if [ "$role" != "review" ]; then
      handle="$(printf '%s\n' "$live_handles" | sed '/^$/d' | tail -n 1)"
    fi
  else
    # **--terminal 로 받은 핸들이 이 워크트리 것인지 먼저 잰다.** 확인 없이 넘기면
    # 다른 워크트리(다른 프로젝트일 수도 있다)에서 도는 워커에 브리프가 주입된다 —
    # 이 스크립트가 앞서 고친 사고가 정확히 「범위를 넘는 것」이었다.
    # --force 로도 뚫지 않는다. 이것은 중복 주입이 아니라 오폭 방지다.
    if ! printf '%s' "$wt_terms" \
        | jq -e --arg h "$handle" '[ .result.terminals[]? | select(.handle? == $h) ] | length > 0' \
          >/dev/null 2>&1; then
      printf 'attach: 터미널 %s 는 워크트리 %s 의 것이 아니다\n' "$handle" "$slug" >&2
      printf '  그 워크트리의 터미널을 보려면: %s terminal list --worktree "id:%s" --json\n' \
        "$(orca_cli)" "$wt_id" >&2
      return 1
    fi
  fi

  # 진행 중인 Dispatch 가 붙어 있는 터미널에 또 주입하면 워커가 같은 지시를 두 번
  # 받는다. 그 워커가 이미 브리프를 받고 일하는 중일 수 있다.
  # **새로 띄우는 리뷰도 같은 검사를 받는다** — 그 터미널에 붙지는 않지만, 구현자가 아직
  # 일하는 중에 리뷰어를 띄우면 반쯤 된 트리를 리뷰하고 두 에이전트가 한 워크트리를 함께
  # 고친다(리뷰어의 변이 테스트도 파일을 잠시 고친다).
  local check_handles busy_handle all="" have_list=no
  check_handles="$handle"
  [ -z "$handle" ] && [ "$role" = "review" ] && check_handles="$live_handles"

  # 목록은 **Task 를 만들기 전에 한 번만** 읽고, 진행 중 검사와 직전 시도(아래 `--retry-of`)가
  # 함께 쓴다. 첫 장 밖·다른 Run 의 dispatch 도 봐야 하므로 끝까지 읽는다(`all_workers`) —
  # 묶인 터미널에서는 Run 수만큼 왕복하므로 두 번 읽으면 그 시간이 두 배다. 두 쓰임 사이에
  # 목록이 바뀔 일은 없다(새 Task 는 아직 dispatch 되지 않았다). Task 를 만든 뒤에 읽다가
  # 실패하면 시작되지 않는 Task 가 Run 에 남는다.
  # **핸들을 받지 않았으면 워크트리로도 본다.** 구조화 워커(`structworker_…`, Orca 1.4.254)는
  # `terminal list` 에 나오지 않아 위 live_handles 가 비고, 그러면 진행 중인 구현자를 못 본 채
  # 리뷰어를 띄운다. worker-list 의 `resource.worktreeId` 로 이 워크트리의 Dispatch 를 함께 잡는다.
  local by_wt=no
  [ -z "$handle" ] && by_wt=yes
  if [ -n "$handle" ] || { [ "$force" != "yes" ] && { [ -n "$check_handles" ] || [ "$by_wt" = "yes" ]; }; }; then
    if all="$(all_workers)"; then
      have_list=yes
    elif [ "$force" != "yes" ]; then
      # 못 읽은 것을 「진행 중 없음」으로 읽으면 두 번 주입되므로 거부한다.
      printf 'attach: worker-list 를 끝까지 읽지 못했다 — 진행 중인 Dispatch 를 확인하지 못해 Task 를 만들지 않았다\n' >&2
      printf '  다시 부르거나, 확인하고도 붙이려면 --force\n' >&2
      return 1
    else
      # 여기 오는 것은 직전 시도를 읽으려던 때뿐이다(--force 는 진행 중 검사를 하지 않는다).
      # `--retry-of` 는 이력을 잇는 것이지 안전 장치가 아니다 — 없이 붙여도 주입은 같다.
      printf 'attach: worker-list 를 끝까지 읽지 못해 직전 시도를 확인하지 못했다 — --force 라 --retry-of 없이 붙인다(실패한 직전 시도와 이력이 끊긴다)\n' >&2
    fi
  fi

  if [ "$have_list" = "yes" ] && [ "$force" != "yes" ]; then
    live="$(printf '%s\n' "$all" \
      | jq -rs --arg hs "$check_handles" --arg wt "$wt_id" --arg bywt "$by_wt" \
          '($hs | split("\n") | map(select(. != ""))) as $hs
           | [ .[].result.workers[]?
               | select((.agentTerminalHandle? as $h | any($hs[]; . == $h))
                        or ($bywt == "yes" and (.resource? | type == "object")
                            and .resource.worktreeId? == $wt))
               | select(.dispatchStatus? == "dispatched") ] | first
           | select(. != null) | "\(.agentTerminalHandle) \(.dispatchId // "")"')"
    if [ -n "$live" ]; then
      busy_handle="${live%% *}"
      live="${live#* }"
      if [ -n "$handle" ]; then
        printf 'attach: 터미널 %s 에 아직 진행 중인 Dispatch(%s)가 있다\n' "$handle" "$live" >&2
        printf '  그 워커는 이미 브리프를 받았을 수 있다. 다시 붙이면 같은 지시가 두 번 주입된다\n' >&2
      else
        printf 'attach: 구현자 터미널 %s 에 아직 진행 중인 Dispatch(%s)가 있다\n' \
          "$busy_handle" "$live" >&2
        printf '  구현이 끝나기 전에 리뷰를 띄우면 반쯤 된 트리를 리뷰하고 두 에이전트가 같은 워크트리를 함께 고친다\n' >&2
        printf '  끝났다는 보고(worker_done)를 받은 뒤 붙여라\n' >&2
      fi
      printf '  먼저 읽어 확인하라: %s terminal read --terminal %s --screen --json\n' \
        "$(orca_cli)" "$busy_handle" >&2
      printf '  확인하고도 붙이려면 --force\n' >&2
      return 1
    fi
  fi

  ensure_run "$role:$slug" || return 1

  # 워크트리는 살아 있어도 setup 이 반쯤 된 채 남았을 수 있다. 다시 맞춘다.
  # **.env 는 덮지 않는다** — 이 워크트리에서 바꾼 값일 수 있고,
  # gitignore 라 덮으면 되돌릴 이력이 없다. 「워크트리를 버리지 않는다」가 이 verb 의 요점이다.
  verify_setup "$path" preserve

  if [ -n "$brief" ]; then
    [ -f "$brief" ] || { printf 'attach: 브리프 파일이 없다: %s\n' "$brief" >&2; return 1; }
    spec="$(cat "$brief")"
    [ -n "$spec" ] || { printf 'attach: 브리프 파일이 비었다: %s\n' "$brief" >&2; return 1; }
  else
    spec="워크트리 $slug 에서 $role 역할로 작업한다. 구체적 지시는 코디네이터가 곧 보낸다 — 그때까지 저장소를 파악하고 대기하라."
  fi

  tc_out="$("$(orca_cli)" orchestration task-create \
      --spec "$spec" --task-title "$role:$slug" --json --full 2>&1)"
  task_id="$(task_id_from "$tc_out")"
  [ -n "$task_id" ] || {
    printf 'attach: 태스크를 만들지 못했다(task-create 실패)\n' >&2
    printf '  %s\n' "$(printf '%s' "$tc_out" | jq -r '.error.message // .' 2>/dev/null | head -3)" >&2
    return 1
  }

  # 이 터미널의 **직전** Dispatch 가 실패했을 때만 --retry-of 로 잇는다. 스킬 정본이
  # 실패 Dispatch 의 교체를 그렇게 이으라고 한다 — 없으면 이력이 끊긴다.
  #
  # **성공한 Dispatch 는 잇지 않는다.** 새 Task 는 그것의 재시도가 아니다. 상태를 보지 않고
  # 직전 것을 집으면 `completed` 까지 딸려 와, 이 verb 가 복구 경로로 서 있는 바로 그 자리
  # — 앞선 붙이기는 실패했지만 그 터미널의 이전 작업은 성공한 자리 — 에서 뜻이 뒤집힌다.
  # 관측된 실패도 그 자리였다: 구현 워커가 정상 종료(`completed`)한 터미널에 리뷰어를
  # 붙이려 하자 `worker-start` 가 `task_not_startable` 로 두 번 거절했다.
  #
  # **`first` 를 고른 뒤에 상태를 본다.** `worker-list` 는 최신순이므로 직전 시도는 `first` 다
  # — `last` 는 그 터미널의 가장 오래된 dispatch 라 실패한 최신 시도를 잇지 못한다. 항목에
  # 시각 필드가 없어 정렬로 고를 수 없으니 목록 순서(`all_workers` 의 순서 문단)에 기댄다.
  # 실패한 것만 먼저 걸러 `first` 를 잡으면, 그 뒤에 성공한 Dispatch 가 있어도 **옛 실패를
  # 끌어와** 잇는다 — 교체 대상은 「직전 시도」뿐이다.
  # 목록은 Task 를 만들기 전에 읽어 둔 것을 쓴다(위 진행 중 검사 앞). 못 읽은 채 --force 로
  # 왔으면 잇지 않는다.
  # (배치는 물려받지 않으므로 --terminal/--worktree 는 그대로 다시 준다.)
  local prev retry_of
  prev=""
  if [ -n "$handle" ] && [ "$have_list" = "yes" ]; then
    prev="$(printf '%s\n' "$all" \
      | jq -rs --arg h "$handle" \
          '[ .[].result.workers[]? | select(.agentTerminalHandle? == $h) ] | first
             | select(.dispatchStatus? == "failed") | .dispatchId? // empty')"
  fi
  retry_of=""
  [ -n "$prev" ] && retry_of="$prev"

  resp="$(mktemp)"
  if [ -n "$handle" ]; then
    # --model 은 --terminal 과 함께 쓸 수 없다. 이미 도는 에이전트의 모델은 그대로다.
    if [ -n "$retry_of" ]; then
      attach_worker "$resp" \
        --task "$task_id" --terminal "$handle" --worktree "id:$wt_id" \
        --retry-of "$retry_of" \
        --timeout-ms "${ORCA_WORKER_START_TIMEOUT_MS:-180000}"
    else
      attach_worker "$resp" \
        --task "$task_id" --terminal "$handle" --worktree "id:$wt_id" \
        --timeout-ms "${ORCA_WORKER_START_TIMEOUT_MS:-180000}"
    fi
  else
    if [ "$role" = "review" ]; then
      printf 'attach: 리뷰어를 새 에이전트로 띄워 붙인다 — 리뷰어는 구현자와 다른 세션이어야 한다\n' >&2
      # **stop 은 워크트리 단위다.** 리뷰어를 띄운 뒤에 권하면 방금 띄운 리뷰어까지 문맥째
      # 끈다(리뷰어가 도는 중이면 stop 이 거부하지만 --force 면 뚫린다). 띄운 뒤에는 핸들 하나씩만 끈다.
      if [ -n "$live_handles" ]; then
        printf '  남아 있는 에이전트 터미널(%s)은 그대로 둔다\n' \
          "$(printf '%s' "$live_handles" | tr '\n' ' ' | sed 's/ *$//')" >&2
        printf '  정리는 리뷰어를 띄우기 전에만 워크트리 단위로: scripts/orca-worker.sh stop %s (--force 없이 — 「워커가 도는 중이다」로 거부되면 구현자가 아직 돈다)\n' \
          "$slug" >&2
        printf '  띄운 뒤라면 그 핸들만 끈다:\n' >&2
        printf '%s\n' "$live_handles" | sed '/^$/d' | while IFS= read -r h; do
          printf '    %s terminal close --terminal %s\n' "$(orca_cli)" "$h" >&2
        done
      fi
    else
      printf 'attach: 살아 있는 에이전트 터미널이 없다. 새로 띄워 붙인다\n' >&2
    fi
    # 모델을 넘기는 자리는 새로 띄울 때뿐이다 — 도는 에이전트의 모델은 그대로다.
    select_worker_model "$role" "$model" "$model_override"
    attach_worker "$resp" \
      --task "$task_id" --worktree "id:$wt_id" \
      --agent "$WM_AGENT" --model "$WM_AGENT_MODEL" \
      --timeout-ms "${ORCA_WORKER_START_TIMEOUT_MS:-180000}"
  fi
  rc=$?
  [ -n "$handle" ] || handle="$(attach_handle "$resp" "$wt_id" "$task_id")"
  local structured=no dispatch
  is_structured_worker "$resp" "$handle" && structured=yes
  dispatch="$(attach_dispatch_id "$resp")"
  rm -f "$resp" "$resp.err"

  if [ "$rc" -ne 0 ]; then
    printf 'attach: supervised 로 붙지 못했다\n' >&2
    [ "$rc" -eq 2 ] \
      && printf '  브리프는 전달됐다 — 다시 부르지 마라. 같은 지시가 두 번 주입된다\n' >&2
    print_unsupervised "$handle" "$slug"
    return 1
  fi

  [ -n "$handle" ] || {
    printf 'attach: 붙긴 했으나 터미널 핸들을 얻지 못했다\n' >&2; return 1; }

  after_attach "$handle" "$role:$slug" "$structured" "$dispatch"

  printf '워크트리: %s\n태스크: %s\n터미널: %s\n역할: %s\n' "$wt_id" "$task_id" "$handle" "$role"
  print_next_step
}

# 워크트리에 보호 표시를 붙이거나 뗀다.
# 사용: cmd_keep <슬러그> [--remove]
cmd_keep() {
  local slug="" remove=no path found=no
  while [ $# -gt 0 ]; do
    case "$1" in
      --remove) remove=yes; shift ;;
      -*) printf 'keep: 알 수 없는 인자 %s\n' "$1" >&2; return 2 ;;
      *)  slug="$1"; shift ;;
    esac
  done
  [ -n "$slug" ] || { printf 'keep: <슬러그> 가 필요하다\n' >&2; return 2; }

  local s_slug s_state s_live s_path s_branch
  while IFS="$(printf '\t')" read -r s_slug s_state s_live s_path s_branch; do
    [ "$s_slug" = "$slug" ] || continue
    path="$s_path"
    found=yes
    break
  done <<EOF
$(collect_worktrees)
EOF

  if [ "$found" != "yes" ] || [ ! -d "$path" ]; then
    printf 'keep: %s 라는 워크트리를 찾지 못했다\n' "$slug" >&2
    return 1
  fi

  if [ "$remove" = "yes" ]; then
    rm -f "$path/.orca-keep"
    is_locked "$path" && printf '%s: git 잠금이 남아 있다 — git worktree unlock %s\n' "$slug" "$path" >&2
    printf '%s: 보호 해제. 이제 reap 대상이 된다\n' "$slug"
  else
    : > "$path/.orca-keep"
    printf '%s: 보호함. reap 이 --force 로도 지우지 않는다\n' "$slug"
  fi
}

# 받은 배치를 확인 처리한다. Orca 1.4.246 부터는 consuming check 가 돌려준 배치를 바로 처리됨으로
# 표시하므로 `--ack` 는 아무 일도 하지 않는다(`check --help`: "--ack of a handled Delivery is a
# no-op"). 그 전 판은 `--ack` 할 때까지 같은 배치를 재생해, 먼저 끝난 워커의 보고가 다음 wait 에
# 다시 나와 아직 도는 워커를 끝난 것으로 판정했다 — 그 판을 위해 남겨 둔다.
# 필드 위치는 런타임 버전마다 다를 수 있어 fallback 을 둔다.
ack_delivery() {
  local out="$1" delivery
  delivery="$(printf '%s' "$out" \
    | jq -r '.result.deliveryId // .result.delivery.id // .result.batchId // empty' 2>/dev/null)"
  if [ -n "$delivery" ]; then
    "$(orca_cli)" orchestration check --ack "$delivery" --json >/dev/null 2>&1 \
      || printf '경고: Delivery %s 확인 처리 실패 — 옛 Orca 면 다음 wait 에서 같은 보고가 재생될 수 있다\n' \
           "$delivery" >&2
  else
    printf '경고: 응답에서 deliveryId 를 찾지 못해 확인 처리하지 못했다.\n' >&2
    printf '  Orca 1.4.246 이상은 check 가 이미 처리됨으로 표시했으니 괜찮다. 그 전 판이면\n' >&2
    printf '  다음 wait 이 같은 배치를 다시 낼 수 있으니 메시지 내용으로 구분하라\n' >&2
  fi
}

# 받은 메시지(한 줄에 객체 하나)를 사람이 읽는 꼴로 낸다. heartbeat 는 보고가 아니다.
wait_print_messages() {
  jq -r 'select(type == "object" and .type != "heartbeat")
         | "[\(.type)] \(.subject // "")\n\(.body // "")\n"' 2>/dev/null
}

# wait 의 check 가 실패로 끝났거나 응답을 끝까지 읽지 못했을 때 — 받은 것을 잃지 않게 다 보이고 복구 길을 낸다.
#
# Orca 1.4.246 부터 consuming check 는 배치를 **돌려주는 순간** 처리됨으로 표시한다
# (`check --help`: "A consuming check marks the batch it returns as handled"). 응답이 끊기거나
# CLI 가 실패해 그 배치를 못 읽으면, 다시 wait 해도 그 배치는 오지 않는다 — 「아직 신호 없음」(3)으로
# 돌려보내면 그 worker_done 은 아무도 모르게 사라진다. 그래서:
#   1) 응답에서 끝까지 읽힌 메시지는 전부 stdout 으로 낸다(잘린 응답도 JSON 스트림으로 건진다)
#   2) 원문(keepalive 줄 제외)과 stderr 를 stderr 로 그대로 보인다
#   3) `--retry-request`(같은 배치를 다시 받는 길)와 `inbox`(찾는 길)를 낸다
# 사용: wait_lost <raw stdout> <stderr(keepalive 제외)> <종료 코드>
wait_lost() {
  local raw="$1" err="$2" rc="$3" body retry rid
  body="$(printf '%s' "$raw" | grep -v '"_keepalive"')"
  printf '%s' "$raw" | jq -c -n --stream '
      fromstream(3 | truncate_stream(inputs | select(.[0][0:2] == ["result","messages"])))' \
    2>/dev/null | wait_print_messages
  printf 'wait: orchestration check 가 실패로 끝났거나 응답을 끝까지 읽지 못했다(종료 코드 %s) — 받은 배치를 잃었을 수 있다\n' "$rc" >&2
  printf '  Orca 1.4.246 부터 check 는 돌려준 배치를 바로 처리됨으로 표시한다 — 다시 wait 해도 그 배치는 오지 않는다.\n' >&2
  if printf '%s' "$raw" | grep -q 'worker_done'; then
    printf '  응답에 worker_done 이 있었다. 위에 본문이 없으면 아래 원문이나 복구 길로 확인하라.\n' >&2
  fi
  [ -z "$err" ] || printf '  stderr:\n%s\n' "$err" >&2
  if [ -n "$body" ]; then
    printf '  응답 원문(keepalive 줄 제외):\n%s\n' "$body" >&2
  else
    printf '  응답 원문: 비어 있다(keepalive 줄 말고 아무것도 오지 않았다)\n' >&2
  fi
  retry="$(printf '%s\n%s\n' "$err" "$raw" \
    | grep -o -E -- '--retry-request[ =][A-Za-z0-9_.:-]+' | sed -n 1p | sed -E 's/^--retry-request[ =]//')"
  rid="$("$(orca_cli)" orchestration run-current --json --full 2>/dev/null \
    | jq -r '.result.run.id // .result.runId // empty' 2>/dev/null)"
  printf '  복구:\n' >&2
  [ -z "$retry" ] || printf '    orca orchestration check --retry-request %s --json --full   # 같은 배치를 다시 받는다\n' "$retry" >&2
  printf '    orca orchestration inbox --terminal run:%s --limit 20 --full   # 놓친 메일을 찾는다\n' \
    "${rid:-<runId>}" >&2
}

cmd_wait() {
  local timeout=900000
  while [ $# -gt 0 ]; do
    case "$1" in
      --timeout-ms) timeout="${2:-}"; shift 2 ;;
      *) printf 'wait: 알 수 없는 인자 %s\n' "$1" >&2; return 2 ;;
    esac
  done

  # heartbeat 는 --types 로 걸러지지 않는다(런타임이 무시한다). 실측:
  # --types worker_done,escalation,question 으로 불러도 heartbeat 배치가 그대로 왔다.
  # 그것을 보고 돌아가면 코디네이터가 heartbeat 마다 깨고, 정작 워커의 question 은
  # 다음 호출까지 방치된다 — 한 배치에서 워커가 두 번 물은 판정이
  # 그렇게 묻혔고, 워커가 스스로 가정을 세워 진행했다.
  # 그러므로 heartbeat 만 온 배치는 확인 처리하고 **같은 호출 안에서 계속 기다린다.**
  #
  # **응답은 마지막 결과 객체 하나만 읽는다.** `check --wait` 는 기다리는 동안 15초마다
  # `{"_keepalive":true,...}` 줄을 낸다(`check --help` 는 stderr 라고 하지만, 두 흐름을 합쳐
  # 받은 실물 표본은 결과 앞에 그 줄이 스무 개 넘게 붙어 있었다). 통째로 한 JSON 으로 읽으면
  # 그 앞줄들이 결과로 읽히거나 파싱이 깨진다. `--full` 의 결과는 여러 줄로 pretty-print
  # 되므로 줄 단위가 아니라 JSON 값 단위로 거른다.
  #
  # `count` 는 `--full` 에만 있다. 짧은 모양(1.4.246 기본)은 `messages` 만 낸다 — `count` 만
  # 읽으면 **이미 소비된 배치를 「아직 신호 없음」으로 버린다**(새 Orca 는 consuming check 가
  # 배치를 바로 처리됨으로 표시한다). 그래서 `messages` 의 길이로도 센다.
  #
  # 오류 봉투(`ok:false`)는 타임아웃이 아니다. 체크포인트(3)로 돌려보내면 조율자가 같은
  # 실패를 영원히 기다린다 — 오류를 보이고 1 로 끝낸다.
  #
  # **응답을 끝까지 못 읽었으면 그것도 1 이다.** CLI 가 0 이 아닌 코드로 끝났거나, 결과 객체
  # (`ok:true` 와 `result`)를 끝까지 파싱하지 못했으면 — 1.4.246 은 돌려준 배치를 이미 처리됨으로
  # 표시했으므로 「신호 없음」(3)으로 보면 그 배치를 잃는다. 읽힌 메시지를 먼저 내고 1 로 끝낸다
  # (`wait_lost`). stderr 는 그래서 버리지 않고 받는다(keepalive 줄은 거른다).
  local raw out count real rc jrc errf err
  errf="$(mktemp)" || { printf 'wait: 임시 파일을 만들지 못했다\n' >&2; return 1; }
  while :; do
    raw="$("$(orca_cli)" orchestration check --wait \
            --types worker_done,escalation,question \
            --timeout-ms "$timeout" --json --full 2>"$errf")"
    rc=$?
    err="$(grep -v '"_keepalive"' "$errf" 2>/dev/null)"
    out="$(printf '%s' "$raw" \
      | jq -c 'select(type == "object" and (._keepalive | not))' 2>/dev/null)"
    jrc=$?
    out="$(printf '%s\n' "$out" | tail -n 1)"
    if printf '%s' "$out" | jq -e '.ok == false' >/dev/null 2>&1; then
      printf 'wait: orchestration check 가 실패했다 — %s\n' \
        "$(printf '%s' "$out" | jq -r '.error.message // .error.code // "이유 없음"' 2>/dev/null)" >&2
      rm -f "$errf"
      return 1
    fi
    # 결과를 다 읽었어도 CLI 가 실패로 끝났으면 성공으로 삼키지 않는다 — 받은 것은 낸다.
    if [ "$rc" -ne 0 ] || [ "$jrc" -ne 0 ] \
       || ! printf '%s' "$out" | jq -e '.ok == true and (.result | type == "object")' >/dev/null 2>&1; then
      wait_lost "$raw" "$err" "$rc"
      rm -f "$errf"
      return 1
    fi
    count="$(printf '%s' "$out" \
      | jq -r '.result.count // (.result.messages? | arrays | length) // 0' 2>/dev/null \
      || printf '0')"
    [ -n "$count" ] || count=0

    if [ "$count" = "0" ]; then
      # 타임아웃은 체크포인트지 실패가 아니다. 긴 작업은 15~60분이 예사다.
      printf '아직 완료 신호가 없다(체크포인트). 워커는 계속 도는 중일 수 있다.\n'
      printf '다시 기다리려면 같은 명령을 반복한다.\n'
      rm -f "$errf"
      return 3
    fi

    ack_delivery "$out"

    real="$(printf '%s' "$out" \
      | jq -r '[.result.messages[]? | select(.type!="heartbeat")] | length' 2>/dev/null)"
    [ -n "$real" ] || real=0
    [ "$real" != "0" ] && break

    printf 'heartbeat 만 왔다. 계속 기다린다\n' >&2
  done
  rm -f "$errf"

  printf '%s' "$out" | jq -c '.result.messages[]?' 2>/dev/null | wait_print_messages

  # question 이 있으면 메인 세션이 답해야 한다.
  if printf '%s' "$out" | jq -e '.result.messages[]? | select(.type=="question")' >/dev/null 2>&1; then
    printf '\n질문이 있다. orchestration reply --id <msg_id> --body <답> 으로 답하라.\n'
  fi
  return 0
}

# 사용: cmd_sync_config [<워크트리경로>]  (기본값: 현재 디렉터리)
# spawn 을 거치지 않고 만든 워크트리에서 로컬 설정만 맞출 때 쓴다.
cmd_sync_config() {
  local path="${1:-$PWD}"
  [ -d "$path" ] || {
    printf 'sync-config: 그런 경로가 없다: %s\n' "$path" >&2
    return 1
  }
  trust_mise_config "$path"
  apply_guideline "$path"
  index_codegraph "$path"
  sync_local_config "$path"
}

main() {
  local verb="${1:-}"
  [ $# -gt 0 ] && shift
  case "$verb" in
    status) cmd_status "$@" ;;
    keep)   cmd_keep "$@" ;;
    reap)   cmd_reap "$@" ;;
    stop)   cmd_stop "$@" ;;
    spawn)  cmd_spawn "$@" ;;
    attach) cmd_attach "$@" ;;
    wait)   cmd_wait "$@" ;;
    sync-config) cmd_sync_config "$@" ;;
    *)
      printf 'usage: orca-worker.sh {spawn|attach|status|wait|reap|stop|keep|sync-config}\n' >&2
      return 2
      ;;
  esac
}

# 테스트가 함수만 불러올 때는 main 을 돌리지 않는다.
if [ -z "${ORCA_WORKER_LIB:-}" ]; then
  main "$@"
fi
