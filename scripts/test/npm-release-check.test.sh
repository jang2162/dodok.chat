#!/usr/bin/env bash
# scripts/npm-release-check.sh 시험 — npm 은 흉내로 바꾸고 레지스트리에 붙지 않는다
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
check="$here/../npm-release-check.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/package"
cat > "$tmp/bin/npm" <<'STUB'
#!/usr/bin/env bash
case "$STUB" in
  exists) echo 1.0.0 ;;
  empty) ;;
  missing) echo "npm error code E404" >&2; exit 1 ;;
  network) echo "npm error code ENOTFOUND" >&2; exit 1 ;;
esac
STUB
chmod +x "$tmp/bin/npm"
ran=0 failed=0
expect() { # <이름> <ok|fail> <명령…>
  local name="$1" want="$2" got=ok
  shift 2
  "$@" > "$tmp/out" 2>&1 || got=fail
  ran=$((ran + 1))
  if [ "$got" != "$want" ]; then failed=$((failed + 1)); echo "실패: $name ($got, $want 여야 한다)"; cat "$tmp/out"; fi
}
view() { STUB="$1" PATH="$tmp/bin:$PATH" bash "$check" unpublished @x/y 1.0.0; }
pack() { printf '%s' "$1" > "$tmp/package/package.json"; tar -czf "$tmp/p.tgz" -C "$tmp" package; bash "$check" tarball "$tmp/p.tgz" @x/y 1.0.0; }

expect "이미 있는 판은 막는다" fail view exists
expect "없는 판(E404)은 지나간다" ok view missing
expect "없는 판(빈 출력)은 지나간다" ok view empty
expect "네트워크 오류는 없음이 아니다" fail view network
expect "맞는 꾸러미" ok pack '{"name":"@x/y","version":"1.0.0","devDependencies":{"a":"0.0.0"}}'
expect "판이 다른 꾸러미" fail pack '{"name":"@x/y","version":"1.0.1"}'
expect "이름이 다른 꾸러미" fail pack '{"name":"@x/z","version":"1.0.0"}'
expect "workspace: 가 남은 꾸러미" fail pack '{"name":"@x/y","version":"1.0.0","dependencies":{"a":"workspace:*"}}'
echo "npm-release-check: $ran 개 실행, $failed 개 실패"
[ "$failed" -eq 0 ]
