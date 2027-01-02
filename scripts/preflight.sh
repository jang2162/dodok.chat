#!/bin/sh
# 배포하기 전에 새 버전으로 올릴 수 있는지 본다. `docker compose up` 은 옛 서버를 먼저 내린 뒤에 실패하므로 그 앞에서 돌린다.
# 옛 서버의 마지막 백업을 남기고 새 이미지를 빌드하는 것 말고는 아무것도 바꾸지 않는다. 저장소 루트에서:
#
#   sh scripts/preflight.sh                                                     Stack 이름과 compose 파일을 떠 있는 서버의 라벨에서 찾는다
#   sh scripts/preflight.sh -p <Stack 이름> -f compose.yaml -f <override 파일>   적은 대로 쓴다(docker compose 의 인자 그대로)
#
# Komodo 는 Pre Deploy 에 한 줄로 둔다. 앞부분은 이 파일이 없는 0.2.x 로 되돌릴 때 배포를 막지 않으려는 것이다:
#   [ ! -f scripts/preflight.sh ] || sh scripts/preflight.sh
set -eu

usage='sh scripts/preflight.sh -p <Stack 이름> -f compose.yaml -f <override 파일>'
fail() {
  printf '배포를 멈춥니다: %s\n지금 서버는 그대로입니다. 고친 뒤 다시 배포하세요.\n' "$1" >&2
  exit 1
}
label() { docker inspect -f "{{index .Config.Labels \"com.docker.compose.$2\"}}" "$1"; }
# app 컨테이너의 id. `docker compose run` 이 남긴 일회용은 뺀다
apps() { docker ps -aq --filter label=com.docker.compose.service=app --filter label=com.docker.compose.oneoff=False "$@"; }
# <컨테이너> <폴더> 에 붙은 자리
mount_of() { docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$2\"}}{{.Source}}{{end}}{{end}}" "$1"; }
# 바깥으로 나가는 길을 정하는 것들. 이름은 가나다순으로 나온다
route_of() { docker inspect -f 'networks {{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}· extra_hosts {{json .HostConfig.ExtraHosts}} · dns {{json .HostConfig.Dns}}' "$1"; }

[ -f compose.yaml ] || fail '저장소 폴더(compose.yaml이 있는 곳)에서 실행하세요.'
docker info >/dev/null 2>&1 || fail 'Docker에 연결하지 못했습니다.'

if [ $# -eq 0 ]; then
  # 심볼릭 링크로 들어온 폴더면 라벨에 어느 쪽이 남았는지 알 수 없어 둘 다 본다
  found=$(for dir in "$(pwd)" "$(pwd -P)"; do apps --filter "label=com.docker.compose.project.working_dir=$dir"; done | sort -u)
  names=$(for id in $found; do label "$id" project; done | sort -u)
  if [ "$(printf '%s\n' "$names" | wc -l)" -gt 1 ]; then
    fail "이 폴더에서 배포한 Stack이 둘 이상입니다: $(printf '%s' "$names" | tr '\n' ' '). 이름을 적어 실행하세요: $usage"
  fi
  if [ -z "$names" ]; then
    # 새 설치는 막지 않는다. 다만 폴더가 옮겨졌거나 데이터만 남은 것을 새 설치로 보면 검사 없이 지나가므로 가른다
    for id in $(apps); do
      docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$id" | grep -q '^DODOK_WEB_DIR=' || continue
      dir=$(label "$id" project.working_dir)
      [ -d "$dir" ] || fail "dodok 서버($(label "$id" project))가 있지만 배포한 폴더($dir)가 없습니다. 이 서버를 올리는 것이면 이름을 적어 실행하세요: $usage"
    done
    for name in $(docker volume ls --filter label=com.docker.compose.volume=dodok-data --format '{{.Label "com.docker.compose.project"}}'); do
      [ -n "$(apps --filter "label=com.docker.compose.project=$name")" ] ||
        fail "서버 컨테이너는 없지만 데이터 볼륨이 있습니다(Stack $name). 이 데이터를 쓰는 것이면 이름을 적어 실행하세요: $usage"
    done
    echo '새 설치입니다. 이 폴더에서 배포한 서버도, 남은 데이터 볼륨도 없습니다. 배포해도 됩니다.'
    exit 0
  fi
  app=$(printf '%s\n' "$found" | head -n 1)
  files=$(label "$app" project.config_files)
  envs=$(label "$app" project.environment_file)
  set -- -p "$names"
  set -f
  IFS=,
  for file in $files; do
    [ -f "$file" ] || fail "지난 배포에 쓴 파일이 없습니다: $file. 지금 쓰는 파일을 적어 실행하세요: $usage"
    set -- "$@" -f "$file"
  done
  for file in $envs; do
    if [ -f "$file" ]; then set -- "$@" --env-file "$file"; fi
  done
  unset IFS
  set +f
  echo "Stack $names, 파일 $files"
fi

log=$(mktemp)
probe=''
server=''
cleanup() {
  rm -f "$log"
  for id in $probe $server; do docker rm -f "$id" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# 합친 설정에는 비밀이 있다. 이름만 꺼내고, 오류도 없는 변수의 안내만 옮긴다
if ! docker compose "$@" config >/dev/null 2>"$log"; then
  missing=$(sed -n 's/.*is missing a value: //p' "$log" | sort -u)
  fail "${missing:-compose 설정을 읽지 못했습니다. 저장소 폴더에서 docker compose … config --quiet로 까닭을 볼 수 있습니다.}"
fi
name=$(docker compose "$@" config 2>/dev/null | sed -n 's/^name: //p' | tr -d "\"'")
app=$(apps --filter "label=com.docker.compose.project=$name" | head -n 1)

# old: 0.2.x 가 떠 있다. 이때만 백업하고, 가져올 SQLite 가 꼭 있어야 한다
state=none
if [ -n "$app" ]; then
  state=stopped
  if [ "$(docker inspect -f '{{.State.Status}}' "$app")" = running ]; then
    state=$(docker exec "$app" sh -c 'if [ -d /app/drizzle-pg ]; then echo new; else echo old; fi') || fail '서버 컨테이너를 살펴보지 못했습니다.'
  fi
fi
case $state in
old)
  echo '이전 서버를 백업합니다.'
  # 기본값이면 최근 7개만 남기고 지운다
  docker exec "$app" node dist/backup.js --keep 1000 || fail '이전 서버를 백업하지 못했습니다. 위의 글을 확인하세요.'
  ;;
stopped) echo '서버가 꺼져 있어 백업은 건너뜁니다.' ;;
esac

echo '새 이미지를 빌드합니다. 몇 분 걸릴 수 있습니다.'
if ! docker compose "$@" build migrate >"$log" 2>&1; then
  tail -n 30 "$log" >&2
  fail '새 이미지를 빌드하지 못했습니다. 위의 글을 확인하세요.'
fi

# 새 이미지로, 배포 때와 같은 볼륨과 설정을 붙여 본다. 끝난 뒤 붙었던 자리를 봐야 해서 --rm 을 쓰지 않는다
# shellcheck disable=SC2016 # 컨테이너 안에서 펼친다
check='
dodok-server config check >/dev/null || exit 10
db=${DODOK_DB_PATH:-${DODOK_DATA_DIR:-/data}/dodok.sqlite}
if [ "$1" = new ]; then dodok-server migrate status >/dev/null || exit 14; fi
if [ -e "$(dirname "$db")/sqlite-import.json" ]; then echo "SQLite 데이터는 이미 가져왔습니다."; exit 0; fi
if [ ! -f "$db" ]; then echo "가져올 SQLite 데이터가 없습니다: $db"; [ "$1" != old ] || exit 13; exit 0; fi
size=$(du -cm "$db" "$db-wal" 2>/dev/null | tail -n 1 | cut -f 1)
left=$(df -Pm "${TMPDIR:-/tmp}" | tail -n 1 | tr -s " " | cut -d " " -f 4)
if [ "$left" -lt $((size * 3 + 100)) ]; then echo "필요: $((size * 3 + 100))MB, 남음: ${left}MB"; exit 11; fi
dodok-server sqlite check || exit 12
'
probe="$name-preflight-$$"
code=0
docker compose "$@" run --name "$probe" --no-deps -T migrate sh -c "$check" sh "$state" </dev/null 2>"$log" || code=$?
grep -vE '^ *(Container|Image|Network|Volume|\[\+\]) ' "$log" >&2 || true

if [ -n "$app" ] && [ "$(mount_of "$app" /data)" != "$(mount_of "$probe" /data)" ]; then
  fail "새 버전이 지금 서버와 다른 데이터 폴더를 씁니다(지금: $(mount_of "$app" /data), 새 버전: $(mount_of "$probe" /data)). override 파일에서 app의 /data를 바꿨으면 backup, migrate, grant에도 같은 volumes를 적으세요. Stack 이름이나 파일이 다르면 적어 실행하세요: $usage"
fi
case $code in
0) ;;
10) fail '설정이 틀렸습니다. 위에 나온 이름의 값을 고치세요.' ;;
11) fail 'Docker 디스크에 빈 공간이 부족합니다. SQLite 크기의 세 배와 100MB가 필요합니다.' ;;
12) fail 'SQLite 데이터를 가져올 수 없습니다. 위의 글을 확인하세요.' ;;
13) fail '지금 서버에는 데이터가 있지만 새 버전에서 보이지 않습니다. DODOK_DB_PATH와 override 파일을 확인하세요.' ;;
14) fail '이 버전으로 바로 올릴 수 없습니다. 위의 글을 확인하세요.' ;;
*) fail "새 이미지로 검사를 실행하지 못했습니다(코드 $code). 위의 글을 확인하세요." ;;
esac

# 새 서버와 같은 네트워크에서 첨부 저장소(S3)에 닿는지 본다. override 는 app 의 네트워크만 바꿀 수 있어 위의 컨테이너로는 알 수 없다
server="$name-preflight-app-$$"
code=0
docker compose "$@" run --name "$server" --no-deps -T app dodok-server storage check </dev/null >"$log" 2>&1 || code=$?
grep -vE '^ *(Container|Image|Network|Volume|\[\+\]) ' "$log" >&2 || true
if [ $code != 0 ] && grep -qi 'address already in use' "$log"; then
  # 고정 주소를 지금 서버가 쓰고 있다. 막으면 배포할 수 없게 되므로 알리기만 한다
  echo '주의: app에 고정 주소가 있어 서버가 떠 있는 동안에는 S3 연결을 미리 확인할 수 없습니다.'
else
  if [ -z "$(mount_of "$server" /var/run/postgresql)" ]; then
    fail 'app에 DB 소켓 볼륨이 없습니다. override 파일에서 app의 volumes를 !override로 바꿨으면 dodok-pgsocket:/var/run/postgresql을 더하세요.'
  fi
  if [ -n "$app" ] && [ "$(route_of "$app")" != "$(route_of "$server")" ]; then
    printf '주의: 새 버전의 app이 바깥에 연결하는 설정이 지금과 다릅니다. 의도한 것인지 확인하세요.\n  지금: %s\n  새 버전: %s\n' "$(route_of "$app")" "$(route_of "$server")"
  fi
  [ $code = 0 ] || fail '새 서버를 시작할 수 없습니다. 위의 글을 확인하세요.'
fi
echo '검사를 통과했습니다. 배포해도 됩니다.'
