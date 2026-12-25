#!/usr/bin/env bash
# 릴리스 워크플로 셋(runner-publish·plugin-publish·desktop-release)이 함께 쓰는 검사. 로컬에서도 그대로 돈다.
#   release-check.sh tag <접두> <태그>    태그가 <접두>X.Y.Z 나 그 시험 버전 꼴이 아니면 실패한다. 시험 버전은 desktop-v 가 -preview.N
#                                         (앱의 업데이트 채널 「시험」), 그 밖은 -beta.N 이다
#   release-check.sh prev <접두> <태그>   같은 접두의 바로 앞 태그를 낸다. desktop-v 정식 버전이면 preview 를 건너뛴다(정식을 쓰던 사람이 볼 본문). 첫 판이면 빈 줄, 앞 판이 있는데 못 찾으면 실패한다
#   release-check.sh ci <커밋>            main 의 그 커밋에서 CI(ci.yml)가 성공할 때까지 기다린다. 성공이 아니면 실패한다(gh 필요)
set -euo pipefail

die() { echo "::error::$*" >&2; exit 1; }

case "${1:-}" in
  tag)
    prefix="${2:?접두}" tag="${3:?태그}"
    n='(0|[1-9][0-9]*)'
    # 파일 이름과 내려받기 주소에 그대로 들어가므로 prerelease 꼴을 하나로 묶는다
    case "$prefix" in desktop-v) pre=preview ;; *) pre=beta ;; esac
    re="^${prefix}${n}\.${n}\.${n}(-${pre}\.${n})?\$"
    [[ "$tag" =~ $re ]] || die "태그 꼴이 아니다: $tag (${prefix}X.Y.Z 나 ${prefix}X.Y.Z-${pre}.N)"
    ;;
  prev)
    prefix="${2:?접두}" tag="${3:?태그}"
    git rev-parse -q --verify "refs/tags/$tag" > /dev/null || die "태그 $tag 가 없다 — git fetch origin 'refs/tags/*:refs/tags/*'"
    # preview 태그의 앞은 preview 도 된다. 정식의 앞은 정식만이다
    case "$tag" in *-preview.*) skip='//' ;; *) skip='*-preview.*' ;; esac
    # 판 순서로 이 태그보다 낮은 것이 없으면 첫 판이다(versionsort.suffix — 시험 버전은 같은 X.Y.Z 보다 낮다)
    lower="$(git -c versionsort.suffix=-beta -c versionsort.suffix=-preview tag --list "$prefix*" --sort=v:refname \
      | awk -v t="$tag" -v stable="$([ "$skip" = '//' ] || echo 1)" '$0 == t { seen = 1 } !seen && !(stable && /-preview\./)')"
    [ -n "$lower" ] || exit 0
    git describe --tags --abbrev=0 --match "$prefix*" --exclude "$skip" "$tag^" \
      || die "$tag 앞의 $prefix* 태그를 찾지 못했다 — 이력을 다 받았는지 본다(fetch-depth: 0)"
    ;;
  ci)
    sha="${2:?커밋}"
    repo="${GH_REPO:?GH_REPO}"
    tries="${RELEASE_CI_TRIES:-120}" pause="${RELEASE_CI_PAUSE:-30}"
    # 태그와 main 을 함께 밀면 CI 실행이 아직 없을 수 있다 — 10번까지는 생기기를 기다린다
    none=0
    for ((i = 1; i <= tries; i++)); do
      run="$(gh api "repos/$repo/actions/workflows/ci.yml/runs?head_sha=$sha&branch=main&event=push&per_page=1" \
        --jq '.workflow_runs[0] // empty | [.status, (.conclusion // "-"), .html_url] | @tsv')" || run="error"
      case "$run" in
        error) echo "CI 조회 실패 — 다시 본다" ;;
        "")
          none=$((none + 1))
          [ "$none" -lt 10 ] || die "main 의 $sha 에 CI 실행이 없다 — 그 커밋이 main 의 맨 끝으로 push 됐는지 본다"
          ;;
        *)
          IFS=$'\t' read -r status conclusion url <<< "$run"
          if [ "$status" = completed ]; then
            [ "$conclusion" = success ] || die "CI 가 $conclusion 이다: $url — CI 를 다시 돌려 초록이 되면 이 실행의 「Re-run failed jobs」"
            echo "CI 통과: $url"
            exit 0
          fi
          echo "CI $status ($i/$tries): $url"
          ;;
      esac
      [ "$i" -eq "$tries" ] || sleep "$pause"
    done
    die "CI 가 끝나기를 기다리다 시간이 다 됐다($sha)"
    ;;
  *) die "usage: release-check.sh tag <prefix> <tag> | prev <prefix> <tag> | ci <sha>" ;;
esac
