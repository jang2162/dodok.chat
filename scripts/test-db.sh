#!/usr/bin/env bash
# 서버 시험이 쓰는 PostgreSQL 17 하나. 이미 있으면 켜기만 한다. 끄기: docker stop dodok-test-db
#   메모리는 600MB 로 묶고(공용 Docker 를 바닥내지 않게) 자료는 볼륨에 둔다(메모리에 두면 그만큼 VM 의 메모리를 먹는다)
#   시험 자료라 잃어도 된다 — 디스크를 기다리지 않게 해서(fsync 끔) 빠르게 돈다
set -euo pipefail
name=dodok-test-db
port="${DODOK_TEST_DB_PORT:-55417}"
if ! docker inspect "$name" >/dev/null 2>&1; then
  docker run -d --name "$name" --memory 600m --memory-swap 600m -p "127.0.0.1:$port:5432" \
    -e POSTGRES_PASSWORD=dodok-test -v dodok-test-db:/var/lib/postgresql/data postgres:17-alpine \
    -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c shared_buffers=96MB -c max_connections=80 >/dev/null
else
  docker start "$name" >/dev/null
fi
for _ in $(seq 60); do
  if docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres; then
    echo "postgres://postgres:dodok-test@127.0.0.1:$port/postgres"
    exit 0
  fi
  sleep 0.5
done
echo "PostgreSQL 이 뜨지 않았다: docker logs $name" >&2
exit 1
