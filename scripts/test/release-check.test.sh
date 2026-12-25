#!/usr/bin/env bash
# scripts/release-check.sh·release-notes.sh 시험 — gh 는 흉내로 바꾸고, 태그는 임시 저장소에서 만든다
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
check="$here/../release-check.sh"
notes="$here/../release-notes.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
ran=0 failed=0
ok() { ran=$((ran + 1)); }
bad() { ran=$((ran + 1)); failed=$((failed + 1)); echo "실패: $1"; }
expect() { # <이름> <ok|fail> <명령…>
  local name="$1" want="$2" got=ok
  shift 2
  "$@" > "$tmp/out" 2>&1 || got=fail
  if [ "$got" = "$want" ]; then ok; else bad "$name ($got, $want 여야 한다): $(cat "$tmp/out")"; fi
}
same() { if [ "$2" = "$3" ]; then ok; else bad "$1 — '$2' ('$3' 이어야 한다)"; fi; }
has() { if grep -qF -- "$2" <<< "$3"; then ok; else bad "$1 — '$2' 가 없다"; fi; }
hasnt() { if grep -qF -- "$2" <<< "$3"; then bad "$1 — '$2' 가 있다"; else ok; fi; }

# 태그 꼴
for t in runner-v0.1.0 runner-v10.20.30 runner-v0.2.0-beta.1; do expect "태그 $t" ok bash "$check" tag runner-v "$t"; done
for t in runner-v1.2 runner-v01.2.3 runner-v1.2.3+build runner-v1.2.3-rc.1 runner-v1.2.3-beta runner-v1.2.3-beta.01 xrunner-v1.2.3 plugin-v1.2.3 'runner-v1.2.3 x'; do
  expect "태그 $t" fail bash "$check" tag runner-v "$t"
done

for t in desktop-v0.2.0 desktop-v0.2.0-preview.1 desktop-v0.2.0-preview.10; do expect "태그 $t" ok bash "$check" tag desktop-v "$t"; done
for t in desktop-v0.2.0-beta.1 desktop-v0.2.0-rc.1 desktop-v0.2.0-preview desktop-v0.2.0-preview.01 desktop-v0.2.0-preview.1.2 v0.2.0-preview.1; do
  expect "태그 $t" fail bash "$check" tag desktop-v "$t"
done
expect "preview 는 데스크톱만" fail bash "$check" tag runner-v runner-v0.2.0-preview.1

# 앞 태그와 본문
repo="$tmp/repo"
git init -q -b main "$repo"
cd "$repo"
git config user.email t@example.com
git config user.name t
git config commit.gpgsign false
git config tag.gpgsign false
commit() { mkdir -p "$(dirname "$2")"; echo "$1" >> "$2"; git add "$2"; git commit -q -m "$1"; }
commit "feat(desktop): first window" apps/desktop/a
commit "chore(desktop): tidy" apps/desktop/a
git tag desktop-v0.1.0
commit "feat(plugin): unrelated" packages/openclaw-plugin/a
git tag plugin-v0.1.0
commit "fix(desktop): second fix" apps/desktop/a
git tag desktop-v0.2.0-preview.1
commit "fix(desktop): after preview" apps/desktop/a
git tag desktop-v0.2.0-preview.2
commit "feat(desktop): third" apps/desktop/a
git tag desktop-v0.2.0
git tag desktop-v0.10.0
same "첫 판은 앞 태그가 없다" "$(bash "$check" prev desktop-v desktop-v0.1.0)" ""
same "다른 접두 태그는 보지 않는다" "$(bash "$check" prev desktop-v desktop-v0.2.0-preview.1)" "desktop-v0.1.0"
same "preview 의 앞은 앞 preview 다" "$(bash "$check" prev desktop-v desktop-v0.2.0-preview.2)" "desktop-v0.2.0-preview.1"
same "정식의 앞은 preview 가 아니라 정식이다" "$(bash "$check" prev desktop-v desktop-v0.2.0)" "desktop-v0.1.0"
expect "없는 태그" fail bash "$check" prev desktop-v desktop-v9.9.9
git checkout -q --orphan other
git commit -q -m "feat(desktop): other line"
git tag desktop-v0.11.0
expect "앞 판이 있는데 이력에서 못 찾으면 멈춘다" fail bash "$check" prev desktop-v desktop-v0.11.0
expect "그때는 본문도 만들지 않는다" fail bash "$notes" desktop-v0.11.0
git checkout -q main
out="$(bash "$notes" desktop-v0.1.0)"
has "첫 판 본문" "- feat(desktop): first window" "$out"
hasnt "chore 는 싣지 않는다" "tidy" "$out"
hasnt "첫 판에는 비교 링크가 없다" "compare/" "$out"
out="$(bash "$notes" desktop-v0.2.0)"
has "둘째 판 본문" "- feat(desktop): third" "$out"
has "preview 에 들어간 것도 정식 본문에 싣는다" "second fix" "$out"
hasnt "앞 판의 커밋은 싣지 않는다" "first window" "$out"
has "비교 링크" "compare/desktop-v0.1.0...desktop-v0.2.0" "$out"
git tag runner-v0.1.0-beta.1 desktop-v0.1.0
git tag runner-v0.1.0
same "러너의 beta 는 앞 태그로 남는다" "$(bash "$check" prev runner-v runner-v0.1.0)" "runner-v0.1.0-beta.1"
has "플러그인 본문" "- feat(plugin): unrelated" "$(bash "$notes" plugin-v0.1.0)"
expect "모르는 접두" fail bash "$notes" desktop-latest
cd "$here"

# CI 대기 — 흉내 gh 가 부를 때마다 $tmp/replies 의 다음 줄을 낸다(마지막 줄은 되풀이)
mkdir -p "$tmp/bin"
cat > "$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$STUB_DIR/calls"
n=$(wc -l < "$STUB_DIR/calls" | tr -d ' ')
line="$(sed -n "${n}p" "$STUB_DIR/replies")"
[ -n "$line" ] || line="$(tail -n 1 "$STUB_DIR/replies")"
case "$line" in
  none) ;;
  boom) exit 1 ;;
  *) printf '%s\t%s\thttps://example.com/run\n' "${line%%/*}" "${line##*/}" ;;
esac
STUB
chmod +x "$tmp/bin/gh"
ci() { # <답…>
  printf '%s\n' "$@" > "$tmp/replies"
  : > "$tmp/calls"
  STUB_DIR="$tmp" PATH="$tmp/bin:$PATH" GH_REPO=o/r RELEASE_CI_PAUSE=0 RELEASE_CI_TRIES=15 bash "$check" ci abc123
}
expect "CI 성공" ok ci completed/success
expect "도는 중이면 기다린다" ok ci queued/- in_progress/- completed/success
same "세 번 물었다" "$(wc -l < "$tmp/calls" | tr -d ' ')" 3
has "그 커밋의 main push 실행을 묻는다" "head_sha=abc123&branch=main&event=push" "$(cat "$tmp/calls")"
expect "실행이 늦게 생겨도 기다린다" ok ci none none completed/success
expect "조회가 한 번 실패해도 다시 본다" ok ci boom completed/success
expect "CI 실패" fail ci completed/failure
expect "CI 취소" fail ci in_progress/- completed/cancelled
expect "실행이 끝내 없다" fail ci none
same "열 번 보고 멈춘다" "$(wc -l < "$tmp/calls" | tr -d ' ')" 10
expect "끝나지 않으면 시간 초과" fail ci in_progress/-
expect "조회가 계속 실패하면 통과가 아니다" fail ci boom
# 데스크톱 시험 버전은 정식 채널의 자리(desktop-latest)와 Latest 를 건드리지 않는다 — 워크플로의 조건이 남아 있는지 본다
flow="$(cat "$here/../../.github/workflows/desktop-release.yml")"
updater="$(sed -n '/^  updater:/,$p' <<< "$flow")"
has "고정 릴리스는 정식만 갈아 끼운다" "needs.version.outputs.prerelease == 'false'" "$(grep '^    if:' <<< "$updater")"
same "고정 릴리스를 올리는 곳은 그 잡뿐이다" "$(grep -c 'gh release upload desktop-latest' <<< "$flow")" "$(grep -c 'gh release upload desktop-latest' <<< "$updater")"
has "시험 버전은 prerelease 로 만든다" '--latest=false --prerelease="$PRERELEASE"' "$flow"
has "공개할 때도 Latest 를 가져가지 않는다" "--draft=false --latest=false" "$flow"

echo "release-check: $ran 개 실행, $failed 개 실패"
[ "$failed" -eq 0 ]
