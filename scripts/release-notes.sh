#!/usr/bin/env bash
# GitHub 릴리스 본문 — 태그와 그 앞 같은 접두 태그 사이의 feat·fix 커밋 제목으로 만든다.
# 릴리스 워크플로 셋이 부르고, 빠진 릴리스를 손으로 채울 때도 같은 것을 쓴다(docs/guides/runner-release.md 「GitHub 릴리스」).
# 앞 태그는 scripts/release-check.sh prev 가 찾는다 — 첫 판이면 처음부터 센다.
# macOS 기본 bash 3.2 에서도 돌게 배열 함수(mapfile)를 쓰지 않는다.
# 쓰기: scripts/release-notes.sh <runner-v…|plugin-v…|desktop-v…> > notes.md
set -euo pipefail

tag="${1:?usage: release-notes.sh <runner-v|plugin-v|desktop-v><version>}"
prefix="${tag%%-v*}-v"
version="${tag#"$prefix"}"
here="$(cd "$(dirname "$0")" && pwd)"
prev="$(bash "$here/release-check.sh" prev "$prefix" "$tag")"
range="${prev:+$prev..}$tag"
max_others=20

subjects() { git log --no-merges --format='%s' "$range" "$@" | grep -E '^(feat|fix)' || true; }
list() { if [ -n "$1" ]; then printf '%s\n' "$1" | sed 's/^/- /'; else printf -- '- %s\n' "$2"; fi; }

case "$prefix" in
  runner-v)
    # 러너 쪽 — 러너 패키지와 러너가 품는 shared 의 러너 프롬프트·계약
    runner="$(subjects -- packages/claude-runner packages/shared/src/runner)"
    # 러너 줄은 함께 들어간 목록에서 뺀다
    if [ -n "$runner" ]; then
      others="$(subjects | grep -vxF -- "$runner" || true)"
    else
      others="$(subjects)"
    fi
    printf '## @dodok/runner %s\n\n' "$version"
    printf '```bash\nnpm i -g @dodok/runner@%s\ndodok-runner\n```\n\n' "$version"
    printf '설정 → 에이전트와 연결의 러너 상세 「업데이트」로도 이 판으로 올린다.\n\n'
    printf '### 러너\n\n'
    list "$runner" "러너 코드 변경 없음(판본만 올림)"
    if [ -n "$others" ]; then
      n="$(printf '%s\n' "$others" | wc -l | tr -d ' ')"
      printf '\n### 함께 들어간 서버·웹 변경 (같은 `main`)\n\n'
      # head 로 자르면 목록이 길 때 앞의 printf 가 SIGPIPE 로 죽는다(pipefail)
      printf '%s\n' "$others" | sed -n "1,${max_others}s/^/- /p"
      if [ "$n" -gt "$max_others" ]; then printf -- '- 외 %d건\n' "$((n - max_others))"; fi
    fi
    ;;
  plugin-v)
    printf '## @dodok/openclaw-plugin %s\n\n' "$version"
    printf '설정 → 에이전트와 연결의 Gateway 상세 「업데이트」나 「새 토큰 발급」의 설치 한 줄로 이 판을 깐다.\n\n'
    list "$(subjects -- packages/openclaw-plugin packages/shared/src/bridge)" "플러그인 코드 변경 없음(판만 올림)"
    ;;
  desktop-v)
    printf '## dodok 데스크톱 %s\n\n' "$version"
    printf '설치된 앱은 트레이의 「업데이트 확인…」으로 이 판을 받는다. 처음 설치는 아래 파일에서 고른다.\n\n'
    list "$(subjects -- apps/desktop)" "앱 코드 변경 없음(판만 올림)"
    ;;
  *) echo "::error::모르는 태그 접두: $tag" >&2; exit 1 ;;
esac
if [ -n "$prev" ]; then printf '\n비교: https://github.com/jang2162/dodok.chat/compare/%s...%s\n' "$prev" "$tag"; fi
