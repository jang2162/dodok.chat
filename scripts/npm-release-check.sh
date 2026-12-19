#!/usr/bin/env bash
# npm 게시 워크플로(runner-publish·plugin-publish)가 올리기 전에 부르는 검사. 로컬에서도 그대로 돈다.
#   npm-release-check.sh unpublished <패키지> <판>      그 판이 npm 에 이미 있으면 실패한다
#   npm-release-check.sh tarball <tgz> <패키지> <판>    꾸러미의 이름·판이 맞고 workspace: 가 남지 않았는지 본다
set -euo pipefail

die() { echo "::error::$*" >&2; exit 1; }

case "${1:-}" in
  unpublished)
    pkg="${2:?패키지}" version="${3:?판}"
    # E404 만 「없음」이다. 네트워크·인증 오류를 「없음」으로 읽으면 확인하지 않은 채 게시로 넘어간다
    if out="$(npm view "$pkg@$version" version 2>&1)"; then
      # 패키지는 있고 그 판만 없을 때 빈 출력과 종료 코드 0 을 내는 npm 판이 있다
      [ -z "$out" ] || die "$pkg@$version 은 이미 npm 에 있다 — package.json 의 version 을 올려 새 태그로 낸다"
    elif ! grep -q E404 <<<"$out"; then
      echo "$out" >&2
      die "$pkg@$version 이 npm 에 있는지 확인하지 못했다"
    fi
    echo "$pkg@$version 은 npm 에 없다"
    ;;
  tarball)
    tgz="${2:?tgz}" pkg="${3:?패키지}" version="${4:?판}"
    manifest="$(tar -xzOf "$tgz" package/package.json)"
    got="$(node -p 'const p = JSON.parse(process.argv[1]); `${p.name}@${p.version}`' "$manifest")"
    [ "$got" = "$pkg@$version" ] || die "꾸러미가 $got 이다($pkg@$version 이어야 한다)"
    if grep -q '"workspace:' <<<"$manifest"; then die "꾸러미의 package.json 에 workspace: 가 남아 있다"; fi
    echo "꾸러미 확인: $got"
    ;;
  *) die "usage: npm-release-check.sh unpublished <pkg> <version> | tarball <tgz> <pkg> <version>" ;;
esac
