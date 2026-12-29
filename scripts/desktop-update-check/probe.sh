#!/usr/bin/env bash
# 이 컴퓨터에서 System Events 가 앱의 확인 창을 읽고 누를 수 있는가. 창이 뜨므로 GitHub 의 컴퓨터에서만 돌린다
set -uo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "화면에 창을 띄운다 — GitHub Actions 에서만 돌린다" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
out=${OUT_DIR:?}
mkdir -p "$out"
sw_vers
swiftc -o "$out/alert" "$here/alert.swift" || exit 1
# 허용을 묻는 창이 뜨면 osascript 가 멈춘다 — 기다리지 않는다
dialog() { perl -e 'alarm 20; exec @ARGV' osascript "$here/dialog.applescript" "$@"; }

failures=0
try() {
  local button=$1 want=$2 seen="" got
  "$out/alert" > "$out/answer.txt" &
  local pid=$!
  for _ in $(seq 20); do
    seen=$(dialog list 2> "$out/error.txt") && [ -n "$seen" ] && break
    sleep 0.5
  done
  echo "본 것: ${seen:-없음} $(cat "$out/error.txt")"
  screencapture -x "$out/$want.png" || true
  dialog press "$button" || true
  for _ in $(seq 10); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  got=$(cat "$out/answer.txt")
  echo "「$button」 → ${got:-답 없음}"
  [ "$got" = "$want" ] || failures=$((failures + 1))
}
try "나중에" later
try "설치하고 다시 시작" install
rm -f "$out/alert"
echo "실패 $failures"
exit "$failures"
