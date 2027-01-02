#!/usr/bin/env bash
# compose.yaml 의 backup 서비스가 도는 스크립트의 시험 — 운영과 같은 이미지(postgres:17)에서 0.1.0 의 표본을 옮긴 뒤 백업하고, 자료를
# 망가뜨리고, 되돌리고, 빈 서버에도 되돌린다. 키 파일은 잠근 사본이 생기기 전과 뒤의 백업을 모두 본다. 먼저 `pnpm -F @dodok/server build`. 컨테이너는 하나씩만 띄우고 만든 것만 지운다
set -euo pipefail
cd "$(dirname "$0")/../.."
work="$(mktemp -d)"
name="dodok-backup-test-$$"
trap 'docker rm -fv "$name" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
password='a@b/c:d#e'
passes=0
ok() { printf 'PASS  %s\n' "$1"; passes=$((passes + 1)); }
die() { printf 'FAIL  %s\n' "$1" >&2; exit 1; }
want() { if grep -qF -- "$2" <<<"$3"; then ok "$1"; else die "$1 — 「$2」 가 없다: $3"; fi; }

# 스크립트는 compose.yaml 에만 있다
cat >"$work/env" <<'ENV'
PUBLIC_URL=https://dodok.example.com
AUTH_SECRET=backup-test-auth-secret-0123456789abcdef
SECRET_ENCRYPTION_KEYS=k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
POSTGRES_PASSWORD=unused
ENV
DODOK_ENV_FILE="$work/env" docker compose --env-file "$work/env" -f compose.yaml config --format json |
  node -e 'const c=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(c.configs.backup.content.replaceAll("$$","$"))' >"$work/backup.sh"

start() { # 빈 서버 하나. $1 은 /data 에 넣을 폴더
  docker rm -fv "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --memory 400m -p 127.0.0.1::5432 -e POSTGRES_PASSWORD="$password" -e POSTGRES_DB=dodok postgres:17 \
    -c fsync=off >/dev/null
  docker cp -q "$work/backup.sh" "$name:/backup.sh"
  docker cp -q "$1" "$name:/data"
  docker exec "$name" sh -c 'chown -R 1000:1000 /data && chmod 644 /backup.sh'
  for _ in $(seq 60); do
    docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres -d dodok && break
    sleep 0.5
  done
  port="$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')"
}
run() { docker exec -u 1000:1000 -e PGHOST=127.0.0.1 -e PGUSER=postgres -e PGDATABASE=dodok -e PGPASSWORD="$password" "$name" sh /backup.sh "$@" 2>&1; }
sql() { docker exec -i "$name" psql -XAtq -v ON_ERROR_STOP=1 -U postgres -d "${2:-dodok}" -c "$1"; }
server() { # 번들로 명령 하나. $1 은 로그인
  local login="$1"
  shift
  env -i PATH="$PATH" HOME="$work" DODOK_DATA_DIR="$work/data" LOG_LEVEL=warn HOST=127.0.0.1 PORT="${http:-3000}" PUBLIC_URL=http://127.0.0.1:3000 \
    AUTH_SECRET=backup-test-auth-secret-0123456789abcdef \
    SECRET_ENCRYPTION_KEYS=k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= \
    DODOK_MIGRATIONS_DIR="$PWD/apps/server/drizzle-pg" DODOK_SQLITE_MIGRATIONS_DIR="$PWD/apps/server/drizzle" \
    DATABASE_URL="postgres://$login@127.0.0.1:$port/dodok" PGPASSWORD="$password" node apps/server/dist/main.js "$@" 2>&1
}
serve() { # 서버를 띄워 /ready 까지 보고 끈다
  http=$((6100 + RANDOM % 800))
  rm -f "$work/ready"
  server dodok_app >"$work/serve.log" &
  for _ in $(seq 40); do curl -sf "http://127.0.0.1:$http/ready" >"$work/ready" && break; sleep 0.5; done
  pkill -TERM -f "^node apps/server/dist/main.js\$" -P "$!" 2>/dev/null || true
  wait 2>/dev/null || true
  [ -s "$work/ready" ] || die "서버가 뜨지 않는다: $(grep -v "^    at" "$work/serve.log" | tail -12)"
}
# 키 파일마다 이름과 지문. $1 은 데이터 폴더
keys() { (cd "$1" && find vapid.json orgs -type f \( -name vapid.json -o -name 'device*.json' \) -exec shasum -a 256 {} + | sort -k2); }
# 키의 글자(개인 키, 토큰)가 그 폴더 어디에도 없다
no_keys() {
  node -e 'const fs=require("fs"),path=require("path");const walk=(d)=>fs.readdirSync(d,{withFileTypes:true}).flatMap((e)=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)]);
    const texts=(v)=>typeof v==="string"?(v.length>=20?[v]:[]):v&&typeof v==="object"?Object.values(v).flatMap(texts):[];
    const [data,dir]=process.argv.slice(1);const secrets=walk(data).filter((f)=>!f.startsWith(path.join(data,"backups"))&&/(vapid|device|device-tokens)\.json$/.test(f)).flatMap((f)=>texts(JSON.parse(fs.readFileSync(f,"utf8"))).map((t)=>t.replace(/-----[A-Z ]+-----/g,"").trim().split("\n")[0]));
    if(secrets.length<2){console.error("볼 키가 없다");process.exit(2)}
    const bad=walk(dir).filter((f)=>{const b=fs.readFileSync(f);return secrets.some((s)=>b.includes(s))});if(bad.length){console.error(bad.join("\n"));process.exit(1)}' "$1" "$2"
}
# DB 전체를 글자로 — 매번 달라지는 \restrict 줄은 뺀다
whole() { docker exec "$name" pg_dump -U postgres "${1:-dodok}" | grep -v '^\\\(un\)\?restrict' | shasum -a 256; }
named() { sed -n 's|^백업 완료: .*/\([^ ]*\) .*|\1|p'; } # 백업이 낸 말에서 이름만
backups() { docker exec "$name" sh -c 'ls -1A /data/backups' | grep -c -- "$1" || true; }

mkdir "$work/data" && cp -R apps/server/test/fixtures/0.1.0/clean/. "$work/data/"
start "$work/data"
want '새 설치에서는 배포 전 백업을 하지 않는다' '백업할 것이 없습니다' "$(run before-deploy)"
# 표본에는 0.21 까지의 계정이 있다. 이 버전은 옮기지 않으므로 빈 DB 를 그대로 두고 멈춰야 한다
if refused="$(server postgres migrate)"; then die '계정이 든 SQLite 를 옮겼다'; fi
want '계정이 든 SQLite 는 0.22.0 을 먼저 거치라고 한다' '0.22.0으로 먼저 올려' "$refused"
[ "$(sql "SELECT count(*) FROM pg_namespace WHERE nspname IN ('core', 'drizzle')")" = 0 ] && ok '멈춘 DB 는 빈 채다' || die '멈췄는데 DB 에 무엇을 만들었다'
node apps/server/scripts/drop-logins.mjs "$work/data/dodok.sqlite"
server postgres migrate >"$work/migrate.log" || die "migrate: $(cat "$work/migrate.log")"
server postgres grant-app-login dodok_app >/dev/null
# 옮긴 파일까지 컨테이너로. 사람이 둔 것과 0.2.x 의 백업도 섞어 둔다
(cd apps/server && node -e 'process.stdout.write(JSON.stringify(require("web-push").generateVAPIDKeys()))') >"$work/data/vapid.json"
# 표본의 기기 키는 이름뿐이다. 진짜 꼴로 바꾸고 토큰도 둔다
node -e 'const fs=require("fs"),c=require("crypto");for(const dir of process.argv.slice(1)){const k=c.generateKeyPairSync("ed25519",{publicKeyEncoding:{type:"spki",format:"pem"},privateKeyEncoding:{type:"pkcs8",format:"pem"}});
  const raw=c.createPublicKey(k.publicKey).export({type:"spki",format:"der"}).subarray(-32);
  fs.writeFileSync(dir+"/device.json",JSON.stringify({createdAtMs:1,deviceId:c.createHash("sha256").update(raw).digest("hex"),privateKeyPem:k.privateKey,publicKeyPem:k.publicKey}));
  fs.writeFileSync(dir+"/device-tokens.json",JSON.stringify({operator:{token:c.randomBytes(24).toString("base64url")}}))}' "$work"/data/orgs/*/gateways/*
mkdir -p "$work/data/backups/2026-01-01T00-00-00-000Z" "$work/data/backups/오래 둘 것"
touch "$work/data/backups/2026-01-01T00-00-00-000Z/dodok.sqlite"
docker exec "$name" rm -rf /data && docker cp -q "$work/data" "$name:/data" && docker exec "$name" chown -R 1000:1000 /data

for _ in 1 2 3 4; do run before-deploy >/dev/null; done
[ "$(backups '^before-deploy-')" = 3 ] && ok '배포 전 백업은 셋만 남는다' || die "배포 전 백업 $(backups '^before-deploy-')개"
for _ in 1 2 3; do run now --keep 2 >/dev/null; done
[ "$(backups '^20')" = 3 ] && ok '--keep 2 는 새 백업 둘만 남기고 0.2.x 의 백업은 두고 간다' || die "백업 $(backups '^20')개"
[ "$(backups '오래 둘 것')" = 1 ] && [ "$(backups partial)" = 0 ] && ok '사람이 둔 폴더는 남고 임시 폴더는 없다' || die '백업 폴더'
for bad in 'now --keep 0' 'now --keep x' 'now --kep 3' 'restore 없는것' 'restore' ''; do
  # shellcheck disable=SC2086
  if run $bad >/dev/null; then die "받지 말아야 한다: $bad"; fi
done
ok '틀린 인자는 거절한다'
if docker exec -u 1000:1000 -e PGHOST=127.0.0.1 -e PGUSER=postgres -e PGDATABASE=dodok -e PGPORT=1 "$name" sh /backup.sh now >/dev/null 2>&1; then die '닿지 않는 DB 를 백업했다'; fi
if docker exec -u 1000:1000 -e PGHOST=127.0.0.1 -e PGUSER=postgres -e PGDATABASE=dodok -e PGPORT=1 "$name" sh /backup.sh before-deploy >/dev/null 2>&1; then die '닿지 않는 DB 를 새 설치로 읽었다'; fi
ok '배포 전에 DB 에 닿지 못하면 새 설치로 읽지 않고 멈춘다'
[ "$(backups partial)" = 0 ] && [ "$(backups '^20')" = 3 ] && ok '실패한 백업은 아무것도 남기지 않는다' || die '실패한 백업이 남았다'

line="$(run now)"
backup="$(named <<<"$line")"
inside="$(docker exec "$name" sh -c "cd '/data/backups/$backup' && find . -type f -printf '%m %u %p\n' | sort -k3")"
want '백업에 DB, 푸시 키, Gateway 신원, 사진이 든다' 'dodok.dump' "$inside"
want '잠근 사본이 아직 없으면 그대로 담고 잠그는 법을 말한다' 'dodok-server backups seal' "$line"
grep -q vapid.json <<<"$inside" && grep -q gateways/ <<<"$inside" && grep -q avatars/ <<<"$inside" || die "$inside"
if grep -q attachments <<<"$inside"; then die '첨부가 백업에 들었다'; fi
if grep -v '^600 ' <<<"$inside" | grep -q .; then die "남이 읽을 수 있는 파일: $inside"; fi
ok '모두 주인만 읽는다'
if docker exec "$name" sh -c "pg_restore -f - '/data/backups/$backup/dodok.dump'" | grep -qE 'fake-gateway-token|not-a-real-secret'; then die '덤프에 비밀의 원문이 있다'; fi
ok '덤프에 Gateway 토큰과 MCP 비밀의 원문이 없다'

before="$(whole)"
sql "DELETE FROM message_reactions; UPDATE messages SET body_md = '망가짐'" >/dev/null
[ "$(whole)" != "$before" ] || die '망가뜨리지 못했다'
docker exec -d "$name" psql -U postgres -d dodok -c 'SELECT pg_sleep(4)'
sleep 1
want '서버가 떠 있으면 복원하지 않는다' '먼저 docker compose stop app' "$(run restore "$backup" || true)"
sleep 4
want '복원' '복원 완료' "$(run restore "$backup")"
[ "$(whole)" = "$before" ] && ok '되돌린 DB 가 백업 때와 글자까지 같다' || die '되돌린 DB 가 다르다'
old="$(sql "SELECT datname FROM pg_database WHERE datname LIKE 'dodok_before_restore_%'" postgres)"
[ "$(sql "SELECT count(*) FROM messages WHERE body_md = '망가짐'" "$old")" != 0 ] && ok '복원 전의 DB 는 이름을 바꿔 남겨 둔다' || die '복원 전의 DB 가 없다'

# 다른 서버 — 역할도 DB 도 없고 볼륨에 백업만 있다
rm -rf "$work/new" && mkdir -p "$work/new/backups"
docker cp -q "$name:/data/backups/$backup" "$work/new/backups/$backup"
start "$work/new"
want '빈 서버에 복원' '복원 완료' "$(run restore "$backup")"
[ "$(whole)" = "$before" ] && ok '빈 서버에서도 글자까지 같다' || die '빈 서버의 DB 가 다르다'
rm -rf "$work/data" && docker cp -q "$name:/data" "$work/data"
[ -f "$work/data/vapid.json" ] && ok '없던 푸시 키를 되돌린다' || die '푸시 키가 없다'
server postgres migrate >/dev/null && server postgres grant-app-login dodok_app >/dev/null
first="$(keys "$work/data")"
serve
ok '되돌린 서버가 뜬다'
[ "$(keys "$work/data")" = "$first" ] && ok '키 파일은 그대로다' || die "키가 바뀌었다: $(keys "$work/data")"

# 이제 키마다 잠근 사본이 있다
if no_keys "$work/data" "$work/data/backups" 2>/dev/null; then die '잠그기 전인데 키의 글자가 없다 — 이 검사가 아무것도 보지 않는다'; fi
want '있던 백업을 잠근다' "$backup: 키 파일" "$(server dodok_app backups seal)"
no_keys "$work/data" "$work/data/backups" && ok '잠근 백업에는 키의 글자가 없다' || die '잠근 백업에 키의 글자가 있다'
want '다시 불러도 된다' '잠글 파일이 없습니다' "$(server dodok_app backups seal)"
docker exec "$name" rm -rf /data && docker cp -q "$work/data" "$name:/data" && docker exec "$name" chown -R 1000:1000 /data
line="$(run now)"
sealed="$(named <<<"$line")"
if grep -q '주의' <<<"$line"; then die "$line"; fi
rm -rf "$work/new" && mkdir -p "$work/new/backups"
docker cp -q "$name:/data/backups/$sealed" "$work/new/backups/$sealed"
no_keys "$work/data" "$work/new" && ok '새 백업에는 키의 글자가 없다' || die '새 백업에 키의 글자가 있다'
docker cp -q "$name:/data/backups/$backup" "$work/new/backups/$backup"
for from in "$sealed" "$backup"; do
  start "$work/new"
  run restore "$from" >/dev/null || die "복원: $from"
  rm -rf "$work/data" && docker cp -q "$name:/data" "$work/data"
  server postgres migrate >/dev/null && server postgres grant-app-login dodok_app >/dev/null
  serve
  [ "$(keys "$work/data")" = "$first" ] && ok "잠긴 백업만으로 같은 키가 돌아온다: $from" || die "키가 다르다: $(keys "$work/data")"
done

if out="$(node apps/server/dist/backup.js 2>&1)"; then die '옛 백업 명령이 성공했다'; fi
want '옛 백업 명령은 새 명령을 말하고 실패한다' 'docker compose run --rm backup now' "$out"
printf 'backup.test: PASS %d\n' "$passes"
