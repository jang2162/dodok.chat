#!/usr/bin/env bash
# compose.yaml 과 같은 순서로 저장소의 서버와 웹을 띄운다 — migrate, grant, serve. 일회용 컴퓨터에서만 쓰는 값이라 비밀이 아니다
#   REPO 띄울 저장소(기본: 이 저장소), ADMIN_DB 관리자의 주소, APP_DB 서버의 주소, DATA 자료 폴더
set -euo pipefail
: "${ADMIN_DB:?}" "${APP_DB:?}" "${DATA:?}"
cd "${REPO:-$(dirname "$0")/../..}"
mkdir -p "$DATA"
export HOST=127.0.0.1 PORT=3000 PUBLIC_URL=http://localhost:18231 LOG_LEVEL=${LOG_LEVEL:-warn}
export DODOK_DATA_DIR="$DATA" DODOK_WEB_DIR="$PWD/apps/web/dist"
export AUTH_SECRET=published-check-auth-secret-0000000000
SECRET_ENCRYPTION_KEYS="k1:$(head -c 32 /dev/zero | base64)"
export SECRET_ENCRYPTION_KEYS
cd apps/server
DATABASE_URL="$ADMIN_DB" node --import tsx src/main.ts migrate
DATABASE_URL="$ADMIN_DB" node --import tsx src/main.ts grant-app-login dodok_app
DATABASE_URL="$APP_DB" node --import tsx src/main.ts admin create checker <<<published-check-password
DATABASE_URL="$APP_DB" exec node --import tsx src/main.ts
