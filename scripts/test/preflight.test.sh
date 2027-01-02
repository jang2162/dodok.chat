#!/usr/bin/env bash
# scripts/preflight.sh 시험 — docker 는 흉내로 바꾼다. 무엇을 찾아 어떤 인자로 부르고 언제 멈추는지를 본다. 새 이미지 안에서 도는 검사는
# 흉내가 정한 종료 코드로 대신한다. Docker 가 없는 곳에서도 돈다
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
ran=0 failed=0
ok() { ran=$((ran + 1)); }
bad() { ran=$((ran + 1)); failed=$((failed + 1)); echo "실패: $1"; }

# 컨테이너 하나가 $FAKE/c/<id>/ 폴더 하나다. 파일 이름이 칸의 이름이다
mkdir -p "$tmp/bin"
cat > "$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -u
get() { cat "$FAKE/c/$1/$2" 2>/dev/null || true; }
echo "$*" >> "$FAKE/calls"
case "$1" in
info) [ ! -e "$FAKE/down" ] ;;
ps)
  for dir in "$FAKE"/c/*/; do
    [ -d "$dir" ] || continue
    id="$(basename "$dir")" keep=1
    for arg in "$@"; do
      case "$arg" in
      label=com.docker.compose.project.working_dir=*) [ "$(get "$id" project.working_dir)" = "${arg#*working_dir=}" ] || keep=0 ;;
      label=com.docker.compose.project=*) [ "$(get "$id" project)" = "${arg##*project=}" ] || keep=0 ;;
      label=com.docker.compose.oneoff=False) [ ! -e "$dir/oneoff" ] || keep=0 ;;
      esac
    done
    [ $keep = 0 ] || echo "$id"
  done ;;
inspect)
  case "$3" in
  *Labels*) key="${3#*com.docker.compose.}"; get "$4" "${key%%\"*}" ;;
  *Mounts*)
    case "$3 $4" in
    */var/run/postgresql*) [ -e "$FAKE/nosocket" ] || echo /vol/socket ;;
    *-preflight-*) cat "$FAKE/newdata" ;;
    *) get "$4" data ;;
    esac ;;
  *Networks*) case "$4" in *-preflight-app-*) cat "$FAKE/newroute" ;; *) echo 'networks proxy' ;; esac ;;
  *Env*) echo DODOK_WEB_DIR=/app/web ;;
  *Status*) get "$4" status ;;
  esac ;;
volume) cat "$FAKE/volumes" 2>/dev/null || true ;;
exec)
  case "$*" in
  *backup.js*) [ ! -e "$FAKE/nobackup" ] ;;
  *) get "$2" version ;;
  esac ;;
rm) ;;
compose)
  shift
  : > "$FAKE/args"
  while [ "${1#-}" != "$1" ]; do printf '%s|%s\n' "$1" "$2" >> "$FAKE/args"; shift 2; done
  case "$1" in
  config)
    if [ -e "$FAKE/missing" ]; then
      echo 'error while interpolating x-env.K: required variable K is missing a value: .env에 K가 없습니다' >&2
      exit 1
    fi
    if [ -e "$FAKE/broken" ]; then echo 'line 3: near "top-secret"' >&2; exit 1; fi
    printf 'name: %s\nPASSWORD: top-secret\n' "$(sed -n 's/^-p|//p' "$FAKE/args")" ;;
  build) if [ -e "$FAKE/nobuild" ]; then echo '빌드 오류 줄'; exit 1; fi ;;
  run)
    echo ' Container x Creating' >&2
    case "$*" in
    *' app dodok-server storage check')
      if [ -e "$FAKE/s3" ]; then cat "$FAKE/s3" >&2; fi
      [ ! -e "$FAKE/s3" ]
      exit ;;
    esac
    echo "검사 $*" | tr '\n' ' ' | sed 's/.* sh \([a-z]*\) $/상태=\1/'
    echo
    exit "$(cat "$FAKE/code" 2>/dev/null || echo 0)" ;;
  esac ;;
esac
STUB
chmod +x "$tmp/bin/docker"

repo="$tmp/stacks/my-stack"
over="$tmp/overrides/my stack.override.yaml"
mkdir -p "$repo/scripts" "$tmp/overrides"
cp "$here/../preflight.sh" "$repo/scripts/"
touch "$repo/compose.yaml" "$repo/.env" "$over"
export FAKE="$tmp/fake"

container() { # <id> <Stack 이름> <폴더> <파일들>
  local dir="$FAKE/c/$1"
  mkdir -p "$dir"
  echo "$2" > "$dir/project"
  echo "$3" > "$dir/project.working_dir"
  echo "$4" > "$dir/project.config_files"
  echo "$3/.env" > "$dir/project.environment_file"
  echo running > "$dir/status"
  echo old > "$dir/version"
  echo /vol/data > "$dir/data"
}
reset() { # 0.2.x 서버 하나가 저장소 밖의 override 로 떠 있다
  rm -rf "$FAKE"
  mkdir -p "$FAKE/c"
  echo /vol/data > "$FAKE/newdata"
  echo 'networks proxy' > "$FAKE/newroute"
  container app1 chat "$repo" "$repo/compose.yaml,$over"
}
# expect <이름> <ok|fail> <나와야 할 글자> [인자…]. sh 가 bash 인 곳과 dash 인 곳에서 모두 돌린다
shells=(sh)
if command -v dash >/dev/null; then shells+=(dash); fi
if command -v bash >/dev/null; then shells+=(bash); fi
expect() {
  local name="$1" want="$2" text="$3" sh got
  shift 3
  for sh in "${shells[@]}"; do
    got=ok
    rm -f "$FAKE/calls"
    (cd "$repo" && PATH="$tmp/bin:$PATH" "$sh" scripts/preflight.sh "$@") > "$tmp/out" 2>&1 < /dev/null || got=fail
    if [ "$got" = "$want" ]; then ok; else bad "$name/$sh ($got, $want 여야 한다): $(cat "$tmp/out")"; fi
    if grep -qF -- "$text" "$tmp/out"; then ok; else bad "$name/$sh — '$text' 가 없다: $(cat "$tmp/out")"; fi
    if grep -q top-secret "$tmp/out"; then bad "$name/$sh — 비밀이 나왔다"; else ok; fi
    if [ "$want" = fail ]; then text2='지금 서버는 그대로입니다'; else text2='배포해도 됩니다.'; fi
    if tail -n 1 "$tmp/out" | grep -qF "$text2"; then ok; else bad "$name/$sh — 마지막 줄이 '$text2' 가 아니다: $(tail -n 1 "$tmp/out")"; fi
  done
}
called() { if grep -qE -- "$2" "$FAKE/calls"; then ok; else bad "$1 — 부르지 않았다: $2"; fi; }
uncalled() { if grep -qE -- "$2" "$FAKE/calls"; then bad "$1 — 불렀다: $2"; else ok; fi; }
args() { if [ "$(cat "$FAKE/args")" = "$2" ]; then ok; else bad "$1 — 인자가 다르다: $(cat "$FAKE/args")"; fi; }

reset
expect '라벨에서 찾는다' ok '상태=old'
args '빈칸이 든 절대 경로도 그대로 넘긴다' "-p|chat
-f|$repo/compose.yaml
-f|$over
--env-file|$repo/.env"
called '옛 백업을 지우지 않고 남긴다' '^exec app1 node dist/backup.js --keep 1000$'
called '일회용 컨테이너를 치운다' '^rm -f chat-preflight-[0-9]'
called 'S3 를 본 컨테이너도 치운다' '^rm -f chat-preflight-app-'
if grep -q 주의 "$tmp/out"; then bad '길이 같으면 알리지 않는다'; else ok; fi
uncalled '배포는 하지 않는다' '^compose .*(up|down|stop)( |$)'

container run1 chat "$repo" "$repo/compose.yaml" && touch "$FAKE/c/run1/oneoff"
expect 'compose run 이 남긴 컨테이너는 보지 않는다' ok '상태=old'
container app2 other "$tmp" "$tmp/compose.yaml"
expect '다른 폴더의 Stack 은 보지 않는다' ok 'Stack chat,'
container app3 chat2 "$repo" "$repo/compose.yaml"
expect '같은 폴더의 Stack 이 둘이면 멈춘다' fail 'chat chat2'
uncalled '멈추면 백업도 빌드도 하지 않는다' '^(exec|compose)'
expect '이름을 적으면 그대로 쓴다' ok '상태=old' -p chat2 -f compose.yaml
args '적은 인자만 넘긴다' '-p|chat2
-f|compose.yaml'
called '적은 이름의 서버를 백업한다' '^exec app3 node'

reset; mv "$over" "$over.x"
expect '지난 배포의 파일이 없으면 멈춘다' fail '지난 배포에 쓴 파일이 없습니다'
mv "$over.x" "$over"

reset; echo new > "$FAKE/c/app1/version"
expect '이미 새 버전이면 백업을 건너뛴다' ok '상태=new'
uncalled '이미 새 버전이면 백업을 건너뛴다' 'backup.js'
reset; echo exited > "$FAKE/c/app1/status"
expect '꺼져 있어도 검사는 한다' ok '상태=stopped'

reset; echo /other > "$FAKE/newdata"
expect '데이터 폴더가 다르면 검사가 통과해도 멈춘다' fail 'backup, migrate, grant에도'
echo exited > "$FAKE/c/app1/status"
expect '꺼져 있어도 데이터 폴더를 견준다' fail '다른 데이터 폴더'

for row in '10:설정이 틀렸습니다' '11:빈 공간이 부족합니다' '12:가져올 수 없습니다' '13:새 버전에서 보이지 않습니다' '14:바로 올릴 수 없습니다' '125:코드 125'; do
  reset; echo "${row%%:*}" > "$FAKE/code"
  expect "검사 코드 ${row%%:*}" fail "${row#*:}"
done
reset; echo '주소: http://s3.test:9000' > "$FAKE/s3"
expect 'S3 에 닿지 못하면 멈춘다' fail '주소: http://s3.test:9000'
echo 'networks chat_default' > "$FAKE/newroute"
expect '바깥 길이 달라졌으면 둘을 함께 알린다' fail '새 버전: networks chat_default'
rm "$FAKE/s3"
expect '길만 다르면 알리고 지나간다' ok '새 버전의 app이 바깥에 연결하는 설정이 지금과 다릅니다'
reset; echo 'Error response from daemon: Address already in use' > "$FAKE/s3"
expect '고정 주소라 볼 수 없으면 알리고 지나간다' ok '고정 주소'
reset; touch "$FAKE/nosocket"
expect 'app 에 소켓이 없으면 멈춘다' fail 'dodok-pgsocket'

reset; touch "$FAKE/missing"; expect '없는 변수의 이름을 알린다' fail '.env에 K가 없습니다'
uncalled '설정을 읽지 못하면 백업하지 않는다' '^exec'
reset; touch "$FAKE/broken"; expect '설정을 읽지 못한 까닭은 옮기지 않는다' fail 'compose 설정을 읽지 못했습니다'
reset; touch "$FAKE/nobuild"; expect '빌드 실패' fail '빌드 오류 줄'
reset; touch "$FAKE/nobackup"; expect '백업 실패' fail '백업하지 못했습니다'
uncalled '백업이 실패하면 빌드하지 않는다' ' build '
reset; touch "$FAKE/down"; expect 'Docker 가 없다' fail 'Docker에 연결하지 못했습니다'

reset; rm -r "$FAKE/c/app1"
expect '새 설치는 막지 않는다' ok '새 설치입니다'
container app2 other "$tmp" "$tmp/compose.yaml"; echo other > "$FAKE/volumes"
expect '다른 Stack 이 있어도 새 설치는 막지 않는다' ok '새 설치입니다'
echo gone > "$FAKE/volumes"
expect '데이터 볼륨만 남았으면 멈춘다' fail 'Stack gone'
rm "$FAKE/volumes"; echo "$tmp/moved" > "$FAKE/c/app2/project.working_dir"
expect '배포한 폴더가 사라진 서버가 있으면 멈춘다' fail "$tmp/moved"
expect '이름을 적으면 컨테이너가 없어도 검사한다' ok '상태=none' -p fresh -f compose.yaml

echo "preflight: $ran 개 실행, $failed 개 실패"
[ "$failed" = 0 ]
