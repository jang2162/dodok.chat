# 배포 — Docker 로 dodok 앱을 올리고 원격 Gateway·폰까지 잇기

dodok 은 **앱 컨테이너 하나와 PostgreSQL** 이다 — 서버가 웹 화면·API·실시간(Socket.IO)·브리지·러너·웹훅·`/mcp`·`/llms.txt` 를 한 포트로 낸다. 저장소 루트의 `compose.yaml` 로 한 호스트에 올리고, HTTPS·도메인은 그 호스트의 리버스 프록시(Caddy·nginx 등)가 맡는다. 웹의 「설정 → 에이전트와 연결」에서 원격 OpenClaw Gateway 를 하나 이상 추가하면 서버가 Gateway 마다 붙고, Gateway 마다 설치한 플러그인이 그 도메인의 브리지로 붙고, 폰이 PWA·푸시로 붙는다. 사람의 머신에서 Claude Code 같은 에이전트를 돌리는 러너도 같은 도메인으로 붙는다(「러너 설치」 절).
설계는 `docs/superpowers/specs/2026-10-20-app-only-docker-design.md`(앱 컨테이너 하나), 웹의 「설정 → 에이전트와 연결」(브리지 토큰·플러그인 설치 명령)는 `docs/superpowers/specs/2026-09-24-setup-wizard-design.md`, Gateway 여럿은 `docs/superpowers/specs/2026-10-04-multi-gateway-design.md` 다(구현과 달라진 것은 각 스펙의 「구현과 맞춘 것」 장). 각 파일이 **왜 그렇게 생겼는지는 그 파일의 머리 주석이 정본**이다 — `compose.yaml`·`Dockerfile`·`scripts/check-deploy.sh`, 서버가 웹을 내는 규칙은 `apps/server/src/http/web-static.ts`.
본문은 `docker compose` 기준이다. Komodo 의 Git Repo Stack 으로 올릴 때 Komodo 안에만 남는 설정은 끝의 「부록 — Komodo Git Repo Stack」 절이다.

표기: **[A]** dodok 호스트(Docker·Compose v2 — `!reset` 을 읽는 판, git), **[B]** Gateway 호스트, **[PC]** 개발 PC(이 저장소, Node·pnpm — `mise.toml`), **[폰]**.
명령은 [A] 의 저장소 루트에서 부른다(따로 적지 않으면).

## 무엇이 뜨나

- **떠 있는 서비스는 둘** — `app`(서버)과 `postgres`(PostgreSQL 17, 바깥에 열지 않는다). `docker compose up -d` 한 번이 `postgres` → `backup` → `migrate` → `grant` → `app` 의 순서로 띄우고, 가운데 셋은 할 일을 하고 끝난다(`Exited (0)` 이 정상이다). 하나라도 실패하면 `app` 이 뜨지 않는다. **옛 `app` 은 이미 내려간 뒤라 서버는 멈춘 채다**(Docker Compose 5.8.1 에서 확인). 까닭은 `docker compose logs backup migrate grant` 에 있다. 고쳐서 다시 `up -d` 하거나 옛 커밋으로 되돌린다.
  - `backup` — 이미 자료가 있으면 마이그레이션 앞에서 백업을 남긴다. `migrate` — DB 를 최신 스키마로 올린다. `grant` — 서버의 DB 로그인(`dodok_app`)을 맞춘다.
- **이미지** — 저장소 루트 `Dockerfile` 로 [A] 에서 빌드한다(레지스트리 없음). 빌드하는 서비스는 `migrate` 하나이고 `grant`·`app` 이 그 이미지를 쓴다. 이미지가 서버 번들·마이그레이션·플러그인 tgz·러너 tgz·빌드된 웹을 함께 품는다.
- **포트** — 컨테이너 3000. 호스트에는 `127.0.0.1:${DODOK_HTTP_PORT:-3000}` 루프백에만 연다 — 프록시 없이 바깥에 드러나지 않게. 프록시가 컨테이너면 서버 덮어쓰기 파일로 이 포트도 닫는다(「프록시 붙이기」).
- **DB 연결** — 네 서비스가 `postgres` 에 네트워크가 아니라 소켓으로 붙는다(볼륨 `dodok_dodok-pgsocket`. 자료는 들어 있지 않다). 그래서 `app` 은 덮어쓰기 파일이 적은 네트워크에만 있고, S3·Gateway 로 나가는 길도 그것만 정한다. `backup`·`migrate`·`grant` 는 바깥에 연결하지 않으므로 네트워크를 적을 일이 없다.
- **데이터** — 볼륨 둘. `dodok_dodok-pgdata`(DB)와 `dodok_dodok-data`(`/data` — 첨부·사진·Gateway 디바이스는 `orgs/<조직 id>/` 아래, 그리고 VAPID 키·백업).
- **서버가 웹을 내는 규칙** — `/api/*`·`/socket.io/*`·`/bridge/*`·`/runner/*`·`/hooks/*`·`/p/*`(링크로 공개한 문서)·`/mcp`·`/healthz`·`/health`·`/ready`·`/llms.txt` 는 서버 라우트이고 없는 경로는 서버의 JSON 404 다(웹 화면으로 떨어지지 않는다). `/assets/*` 는 있는 파일만 `Cache-Control: public, max-age=31536000, immutable`, 없는 청크는 404. 나머지 GET·HEAD 는 파일이 있으면 그 파일, 없으면 `index.html` 이고 둘 다 `no-cache`(`sw.js`·매니페스트 포함 — 서비스 워커가 캐시되면 새 버전이 안 뜬다). 텍스트 파일은 이미지 빌드가 미리 만든 `.br`·`.gz` 를 `Accept-Encoding` 에 맞춰 낸다. 모든 응답에 `X-Content-Type-Options: nosniff`·`Referrer-Policy: strict-origin-when-cross-origin`·CSP(아래 「보안」), `PUBLIC_URL` 이 `https:` 면 `Strict-Transport-Security: max-age=31536000` 도.
- **HTTPS·인증서·도메인은 프록시 몫**이다. 앱은 TLS 를 하지 않는다.

## 시크릿 규칙

`docs/guides/live-smoke.md` 「시크릿 규칙」 절과 같다. 이 문서의 명령은 값을 화면에 찍지 않는 꼴이다. 배포에서 더 조심할 것:

- `.env` 를 `cat`·`grep` 하지 않는다. 값이 필요하면 서브셸에서 `. ./.env` 로 **셸 변수**로만 읽는다.
- ⚠ **`docker compose config` 와 `docker compose exec app env` 는 `.env` 값을 그대로 찍는다** — 그대로 부르지 않는다. 합쳐진 설정은 값이 안 나오는 꼴로만 본다: `docker compose config --services`(서비스 이름만), `docker compose config --quiet`(오류만), `docker compose config --format json | jq -c '.services|map_values({ports, networks, pull_policy})'`(`environment` 를 찍지 않는다).
- 서버 로그(`docker compose logs app`)는 토큰·비밀 키를 가린다(pino redact). 옮기기 전에는 그래도 `grep -c -F` 로 개수만 확인한다.
- 자동화 웹훅 주소(`/hooks/whk_…`)는 토큰이 경로에 든 주소다 — 서버 로그는 `whk_` 와 그 뒤 6자만 남기고 `…` 로 가린다(아래 「자동화 웹훅」). **프록시의 접근 로그는 앱이 가릴 수 없다**(「프록시 접근 로그」). 주소 원문은 만들 때 대화상자에 한 번 보이는 것뿐이니 채팅·이슈에 붙여 넣지 않는다.

## 준비

[A] 에 둘 것: Docker·Compose v2(덮어쓰기 파일의 `!reset` 을 읽는 판 — 이 저장소의 로컬 검증은 Docker Compose 5.6.0), git, 그리고 HTTPS 를 끝내 줄 리버스 프록시(이미 있는 것을 쓴다 — 「프록시 붙이기」). 빌드 중에 npm 레지스트리에 닿아야 한다(`pnpm fetch`·`pnpm deploy`).

### 설정 — `.env`

`.env` 는 저장소 루트에 하나 둔다(git 제외). compose 가 같은 파일을 두 번 읽는다 — 변수 치환(`${DODOK_HTTP_PORT}`·`${TRUST_PROXY}` 등, compose 파일과 같은 디렉터리의 `.env`)과 앱 설정(`compose.yaml` 의 `env_file` — 컨테이너 환경변수가 된다). 운영 번들은 `.env` 파일을 직접 읽지 않는다.

**만들기** — 토큰은 셸이 만들어 파일에만 쓴다.

```bash
cp .env.example .env && chmod 600 .env
for k in AUTH_SECRET POSTGRES_PASSWORD; do
  sed -i.bak "s/^$k=\$/$k=$(openssl rand -hex 32)/" .env; done
sed -i.bak "s|^SECRET_ENCRYPTION_KEYS=\$|SECRET_ENCRYPTION_KEYS=k1:$(openssl rand -base64 32)|" .env; rm .env.bak
${EDITOR:-vi} .env      # 아래 표의 나머지 값
```

OpenClaw Gateway 의 주소·공유 토큰과 브리지 토큰은 `.env` 에 두지 않는다 — 웹의 「설정 → 에이전트와 연결」에서 Gateway 를 추가하고(체크리스트 3) 그 Gateway 의 브리지 토큰을 발급한다(체크리스트 4). 둘 다 DB 에 들어간다. 서버는 Gateway 가 하나도 없어도 뜬다(시작 로그 `no OpenClaw gateway configured — add one in the connection page`).

| 값 | 배포에서 | 뜻 |
| --- | --- | --- |
| `PUBLIC_URL` | **필수** | `https://<도메인>` — 슬래시 없이 정확히. 쿠키(`Secure`)·wire 핸드셰이크 `Origin` 검사·HSTS 의 기준이라 브라우저 주소와 다르면 웹이 「실시간 연결이 거부되었습니다 — …」 배너로 막힌다 |
| `AUTH_SECRET` | **필수**(≥32자) | 세션 서명 비밀 |
| `POSTGRES_PASSWORD` | **필수** | DB 비밀번호. 이 하나를 관리자와 서버의 로그인이 함께 쓴다. **첫 기동 때 DB 에 새겨지므로 나중에 여기만 바꾸면 접속하지 못한다**(「DB 비밀번호 바꾸기」). `$` 나 `#` 이 들어가면 작은따옴표로 감싼다 |
| `SECRET_ENCRYPTION_KEYS` | **필수** | Gateway 토큰, 봇의 MCP 비밀값, 인증 앱의 비밀값을 암호화하는 키. `이름:base64(32바이트)` 꼴. **DB 백업과 다른 곳에도 보관한다.** 잃으면 그 값들을 다시 넣고, 인증 앱을 켠 사람은 복구 코드로 들어와 다시 등록해야 한다(대화는 잃지 않는다) |
| `TRUST_PROXY` | **프록시 뒤면 필수** | 믿는 프록시 주소 — IP·CIDR 쉼표 목록, 프록시 하나면 그 주소 `/32`. 비우거나 `false` 면 아무도 믿지 않는다(모든 요청이 연결 주소로 — 프록시 뒤면 모두가 프록시 주소 하나로 묶인다). `true` 는 받지 않는다(부팅 때 설정 오류). 정하는 법은 「신뢰 주소 — `TRUST_PROXY`」 |
| `DODOK_PROXY_NETWORK` | 프록시가 컨테이너면 필수 | 프록시와 함께 쓰는 Docker 네트워크 이름 — 「컨테이너 프록시」의 덮어쓰기 파일이 읽는다 |
| `DODOK_HTTP_PORT` | 선택(기본 `3000`) | 호스트 루프백 포트(compose 치환만 — 컨테이너는 늘 3000). 호스트에 깐 프록시가 다른 포트로 보낼 때 |
| `DODOK_BRIDGE_URL` | 선택 | `wss://<도메인>/bridge`. 비우면 `PUBLIC_URL` 의 `https:` → `wss:` + `/bridge` 로 같은 값이 된다. 「설정 → 에이전트와 연결」이 보여 주고, 발급한 설정 조각의 `bridgeUrl` 에 들어간다(서버는 이 값으로 리슨하지 않는다). 모든 Gateway 의 플러그인이 이 한 주소로 붙고, 서버는 토큰으로 어느 Gateway 의 플러그인인지 가른다 |
| `DODOK_VAPID_SUBJECT` | **필수**(실제 연락처) | `mailto:<실제 주소>` 또는 `https://…`. 로컬 자리값(`localhost`·`*.local`)이면 Apple Push 가 `403 BadJwtToken` 으로 거부한다 — 폰 푸시가 안 온다 |
| `LOG_LEVEL` | 선택 | 기본 `info` |
| `LOCAL_AUTH_TOKEN` · `OWNER_HANDLE` · `DODOK_WORKSPACE_NAME` | 쓰지 않는다(0.22.0 부터) | 소유자의 이름과 비밀번호, 워크스페이스 이름은 첫 설정에서 정한다. **지워도 된다.** 다만 옮겨 온 서버의 소유자가 비밀번호를 아직 바꾸지 않았으면 `LOCAL_AUTH_TOKEN` 의 값이 그 비밀번호이니 바꾼 뒤에 지운다. 남아 있으면 로그에 경고가 한 줄씩 나온다 |
| `TZ` | 선택(IANA 이름, 예 `Asia/Seoul`) | 「하루」의 경계다 — 일일 런 상한(워크스페이스·채널)이 서버 현지 자정에 풀리고, 한도 문구 「내일 0시에 풀립니다」와 운영 화면의 「오늘」 집계도 그 자정을 따른다. 비우면 이미지 기본인 UTC 라 한국에서는 오전 9시에 하루가 바뀐다. 이미지가 시간대 데이터를 품고 있어 값만 주면 된다(`docker run --rm -e TZ=Asia/Seoul node:24.21.0-bookworm-slim node -e 'console.log(new Date(0).getHours())'` → `9`) |
| `DODOK_VAPID_PUBLIC_KEY` · `DODOK_VAPID_PRIVATE_KEY` | 선택 | 비우면 서버가 `/data/vapid.json` 을 만들어 쓴다(볼륨에 남는다). 키가 바뀌면 모든 기기의 푸시 구독이 무효가 된다 |
| `DODOK_APNS_KEY_PATH` · `DODOK_APNS_KEY_ID` · `DODOK_APNS_TEAM_ID` | 선택(iOS 앱 푸시) | APNs 인증 키(.p8)의 **컨테이너 안 경로**·키 id·팀 id. 비우면 `/data/apns/key.p8`·`/data/apns/config.json`(`{ "keyId": …, "teamId": … }`)을 본다 — 둘 다 없으면 iOS 통로는 꺼진다. 절차는 아래 「네이티브 푸시 자격 증명」 |
| `DODOK_FCM_SERVICE_ACCOUNT_PATH` | 선택(Android 앱 푸시) | Firebase 서비스 계정 JSON 의 컨테이너 안 경로. 비우면 `/data/fcm/service-account.json`. 없으면 Android 통로는 꺼진다 |
| `DODOK_DB_PATH` · `DODOK_ATTACHMENTS_DIR` | **비워 둔다** | 기본값이 `/data` 아래다. 볼륨 밖 경로를 주면 컨테이너를 다시 만들 때 그 데이터가 사라진다 |
| `STORAGE_DRIVER` | 선택(기본 `fs`) | 첨부 블롭을 둘 곳 — `fs` 는 볼륨의 `/data/orgs/<조직 id>/attachments`, `s3` 는 S3 호환 버킷(아래 「S3 저장소」). 바꿔도 이미 있는 블롭은 옮기지 않는다 |
| `S3_REGION` · `S3_BUCKET` · `S3_ACCESS_KEY_ID` · `S3_SECRET_ACCESS_KEY` | `s3` 모드면 **필수** | 리전·버킷·접근 키. 하나라도 비면 부팅 때 그 이름이 든 설정 오류로 멈춘다(값은 싣지 않는다). 키는 `.env` 에만 |
| `S3_ENDPOINT` · `DODOK_S3_PREFIX` · `S3_FORCE_PATH_STYLE` | 선택 | S3 호환 엔드포인트(비우면 AWS 기본)·키 접두사(기본 빈 값 — 객체 키는 `<DODOK_S3_PREFIX>orgs/<조직 id>/attachments/<sha 앞 2자>/<sha>`, 앞의 `/` 는 떼고 끝은 `/` 하나로 맞춘다 — `dodok`·`/dodok/` 모두 `dodok/`)·경로 방식 주소 `true`/`false`(기본 `false`, MinIO 는 보통 `true`) |
| `HOST` · `PORT` · `DATABASE_URL` · `DODOK_DATA_DIR` · `DODOK_MIGRATIONS_DIR` · `DODOK_PLUGIN_DIR` · `DODOK_RUNNER_DIR` · `DODOK_WEB_DIR` | 무시된다 | compose 가 `environment` 로 `0.0.0.0`·`3000`·DB 의 주소·`/data`·`/app/drizzle-pg`·`/app/plugin`(이미지가 품은 플러그인 tgz)·`/app/runner`(러너 tgz)·`/app/web`(빌드된 웹)을 고정한다. `.env.example` 을 복사해 생긴 빈 줄(`HOST=`)이 그대로 있어도 된다 — 이미지 ENV 로만 두면 그 빈 줄이 값을 덮는다 |
| `DODOK_OPENCLAW_FRAME_DUMP_PATH` · `BRIDGE_URL` | 쓰지 않는다 | 진단·스파이크 전용 |

compose 가 `.env` 와 상관없이 더 고정하는 것 — 로그 로테이션(`json-file`, 파일 10 MB × 5개 — 최대 50 MB)과 `stop_grace_period: 30s`(앱의 종료 상한 10초보다 길게 — 짧으면 SIGKILL 이 먼저 와 깨끗한 종료 표지를 못 쓰고, 다음 부팅의 운영 화면에 사건 「이전에 비정상 종료됨」이 뜬다). 컨테이너에 먹었는지는 `docker inspect <컨테이너> --format '{{json .HostConfig.LogConfig}} {{.Config.StopTimeout}}'`.

`DODOK_WEB_BUILD_ID` 는 `.env` 에 두지 않는다 — 넘기지 않으면 이미지 빌드가 웹 입력의 내용 해시로 정한다(아래 「기동」). `.env` 에 고정하면 웹이 바뀌어도 ID 가 그대로라 클라이언트가 옛 오프라인 사본을 버리지 않는다. `DODOK_ENV_FILE` 도 운영에서는 두지 않는다 — `compose.yaml` 이 `.env` 대신 읽을 파일을 정하는 손잡이로, 로컬 검사(`scripts/check-deploy.sh`)가 개발용 `.env` 와 부딪히지 않게 쓴다(변수 치환도 같은 파일을 읽게 `--env-file` 과 함께).

`PUBLIC_URL`·`AUTH_SECRET`·`POSTGRES_PASSWORD`·`SECRET_ENCRYPTION_KEYS` 가 비어 있으면 `docker compose` 가 빌드 전에 `.env에 …이 없습니다` 로 멈춘다. 길이·꼴이 틀린 값은 서버가 부팅 때 설정 오류로 알린다.
전체 변수 목록과 기본값은 [설정 문서](configuration.md), 형식은 `.env.example`. 0.2.0 전에 만든 `.env` 는 이름을 바꿔야 한다(「0.2.0 에서 바꿀 이름」).

## 체크리스트 — 처음 배포

### 1. [A] 저장소·`.env`·프록시

```bash
git clone <저장소 URL> dodok.chat && cd dodok.chat
```

그다음 위 「설정 — `.env`」 대로 `.env` 를 만든다. 프록시가 컨테이너면 `up` 전에 「컨테이너 프록시」의 덮어쓰기 파일을 둔다. 도메인의 DNS·방화벽·인증서는 그 프록시 몫이다.

### 2. [A] 기동

```bash
docker compose up -d --build
docker compose ps                                  # app, postgres (healthy)
curl -fsS http://127.0.0.1:3000/healthz            # {"ok":true,"db":"ok"} — 컨테이너 프록시 꼴(포트를 닫음)이면 건너뛴다
```

그다음 「프록시 붙이기」대로 프록시를 잇고 공개 주소로 본다.

```bash
curl -fsS https://<도메인>/healthz                 # {"ok":true,"db":"ok"}
bash scripts/check-deploy.sh app https://<도메인> "$(docker compose ps -q app)"   # 줄마다 PASS/FAIL, 끝 줄 「PASS n / FAIL 0 / SKIP 0」
```

- `docker compose` 를 `-f` 없이 부르면 Compose 가 `compose.yaml` 과 **`compose.override.yaml`(있으면)** 을 함께 읽는다 — 이 문서의 명령은 모두 그 꼴이다. `-f compose.yaml` 을 직접 쓰는 명령에는 덮어쓰기 파일도 `-f compose.override.yaml` 로 붙여야 한다(Komodo 가 그렇게 부른다 — 부록).
- **웹 빌드 ID** 는 웹 산출물에 들어가는 값이다(`__BUILD_ID__` — 오프라인 사본을 버리는 기준, 청크·`sw.js` 이름에도 스민다). `Dockerfile` 의 `web` 단계가 웹 빌드 입력(그 단계의 「웹 빌드 ID」 주석이 경로 목록의 정본 — `Dockerfile` 자신도 든다)의 **내용 해시**로 정한다 — 서버만 바뀐 배포에서는 ID 가 그대로고 웹 산출물이 바이트 단위로 같아, 클라이언트는 새 버전 토스트도 오프라인 사본 폐기도 겪지 않는다. `Dockerfile`·루트 `.gitignore`(Tailwind 가 클래스를 찾을 파일을 거른다)·`.npmrc` 만 고친 배포도 ID 가 바뀐다(클라이언트가 청크를 한 번 다시 받는 쪽 — 안전하다). 셸 계산이 없어 얕은 클론·Komodo 에서도 같다. 빌드 로그의 `웹 빌드 ID(내용 해시): <12자>` 줄로 값을 본다.
  - 선택: `DODOK_WEB_BUILD_ID=<값> docker compose up -d --build` 로 넘기면 그 값이 이긴다. `.env` 에는 두지 않는다(위 「설정 — `.env`」).
  - 해시는 빌드 컨텍스트의 파일로 잰다 — 호스트에서 웹 입력 파일을 손으로 고쳐 빌드하면 그 변경도 ID 를 바꾼다(커밋 여부와 상관없다).
- `check-deploy.sh app` 을 1분 안에 다섯 번 넘게 돌리면 `/bridge/attachments`·`/runner/attachments` 두 줄이 429 로 FAIL 한다 — 그 두 확인이 토큰 없는 요청을 보내 브리지 실패 카운터(`LIMITS.bridgeFail`)에 쌓인다. 1분 기다리거나 `docker compose restart app`. 이 스크립트가 보지 않는 것은 아래 「확인 — `scripts/check-deploy.sh`」.

### 첫 설정 — 소유자 만들기

처음 뜬 서버는 아무도 들이지 않는다. 서버 로그에 나온 링크로 소유자를 만든다.

```bash
docker compose logs app | grep -A 6 '초기 설정이 필요합니다'
```

1. 로그의 링크(`<PUBLIC_URL>/setup#…`)를 연다. **24시간 안에 한 번만** 쓸 수 있다. 지났으면 `docker compose exec app dodok-server setup key` 로 새로 만든다(앞의 것은 무효가 된다).
2. 워크스페이스 이름, 로그인 방식, 소유자의 사용자 이름과 비밀번호를 정한다. 사용자 이름은 `@멘션` 에도 쓴다.
   - **비밀번호와 2단계 인증** 을 고르면 모든 멤버가 인증 앱이나 패스키를 등록해야 로그인된다. 나중에 바꿀 수 있다(「멤버 초대·비밀번호 재설정·비활성화」 의 「로그인 방식」).
3. 「설정 완료」 를 누르면 로그인된다.

**이 링크를 본 사람이 서버의 주인이 된다.** 로그를 볼 수 있는 사람은 누구나 쓸 수 있으니, 바깥에 열기 전이나 연 직후에 마친다. 설정을 마치기 전에는 화면과 상태 확인 말고 모든 주소가 닫혀 있다.

### 3. [웹] Gateway 추가·페어링 확인

Gateway 는 dodok 웹의 **설정 → 에이전트와 연결**(`https://<도메인>/settings/connection`)에서 붙인다. 개발 PC 는 필요 없다. Gateway 가 여럿이면 Gateway 마다 이 단계와 4·5 를 되풀이한다.

**「에이전트와 연결」 탭 열기** — 브라우저로 `https://<도메인>` 에 로그인하고 사이드바 하단 「설정」 → 「에이전트와 연결」 탭. 탭은 누구나 보고 연결도 누구나 더한다 — 연결을 만든 사람이 그 연결의 주인이고, Gateway·토큰을 다루는 것은 그 연결의 주인과 admin 이상이다(남의 Gateway 상세에는 이름·상태·주인·에이전트만 보인다). **member 가 더한 Gateway 는 admin 이 그 상세의 「승인」을 누를 때까지 서버가 접속하지 않는다** — 승인 대기 동안에도 브리지 토큰 발급·플러그인 설치는 된다. 승인된 Gateway 의 주소를 member 가 바꾸면 다시 승인 대기다. owner 가 처음 배포하며 더하는 Gateway 는 만들 때 승인된다(규칙은 `docs/guides/web-behavior.md` 「연결의 주인과 승인」). 연결이 하나도 없으면 목록에 「연결이 없습니다」. OpenClaw 가 끊겼다는 배너의 「연결 설정 보기」는 그 Gateway 상세(여럿이면 「에이전트와 연결」 탭)로 간다.

**Gateway 추가** — 「＋ 연결 추가」 → 「OpenClaw Gateway」 → 이름·주소·토큰 → 「추가」. 저장하면 그 Gateway 상세로 간다.

- **이름** — 화면에 보일 이름(예: 사무실). 1~32자, 워크스페이스 안에서 겹치지 않는다(겹치면 「이미 사용 중인 이름입니다. 다른 이름을 입력하세요.」).
- **주소** — [B] Gateway 의 WS 주소. `ws://` 또는 `wss://` 만(원격이면 `wss://…`), 주소에 사용자 이름·비밀번호를 넣을 수 없다.
- **토큰** — [B] Gateway 의 공유 토큰. 서버는 DB 에 암호문으로 두고(`SECRET_ENCRYPTION_KEYS`) 화면·API·로그 어디에도 다시 내보내지 않는다. 디바이스 아이덴티티는 볼륨에 평문으로 있으니 볼륨도 비밀로 다룬다. 상세의 「수정」 대화상자에서 토큰 칸은 「변경하려면 입력」이고, 비워 두면 그대로다.

저장하면 서버가 재시작 없이 곧바로 붙는다. 상세 머리의 배지가 상태다 — 「연결됨」·「재연결 중」·「페어링 대기」·「꺼짐」·「연결 안 됨」. 그 아래 한 줄에 「OpenClaw Gateway · <주소> · <버전>」이 보이고, 버전이 저장소 핀(`packages/openclaw-adapter/src/version.ts` 의 `OPENCLAW_PINNED_VERSION`)과 다르면 「<버전> — 저장소가 검증한 버전(<핀>)과 다릅니다」가 붙는다. 「연결 안 됨」이면 카드가 「Gateway 주소·토큰과 서버 로그를 확인하세요.」라고 한다. 카드 머리의 「수정」·「끄기」(꺼져 있으면 「켜기」)·「삭제」는 아래 「Gateway 수정·끄기·삭제」 절.

**페어링** — 공유 토큰이면 보통 몇 초 안에 자동 승인이라 할 일이 없다(ADR 0001 「재시도하면 사람 없이 통과한다」 절). 루프백 Gateway 는 거절 없이 곧바로 붙는다(ADR 0003 「환경」 절). 상세의 「플러그인」 맨 위에 「Gateway 가 이 서버의 기기 페어링 승인을 기다립니다 (요청 id …).」가 계속 보이면 「승인 명령 복사」로 `openclaw devices approve <requestId>` 를 복사해 [B] 에서 돌린다. 요청 id 를 못 받았으면 「목록 명령 복사」(`openclaw devices list`)로 목록에서 이 서버의 요청을 골라 승인한다. 5분 넘게 기다리면 「5분 넘게 승인을 기다리고 있습니다.」로 붉게 강조한다.

서버 로그로도 본다 — Gateway 연결의 줄에는 `gatewayId` 가 붙는다.

```bash
docker compose logs app | grep -E 'gateway connected|pairing required'
```

- `"gateway connected"` 줄의 `gatewayVersion` 이 저장소가 핀한 OpenClaw 버전(`packages/openclaw-adapter/package.json` 의 `@openclaw/gateway-client`)과 같은지 본다. 원격이 `2026.9.5` 이상이면 플러그인은 ADR 0004 이후 번들이어야 한다(`docs/guides/live-smoke.md` 「원격 Gateway 에서 같은 절차를」 절).
- `"gateway pairing required; retrying"` 줄이 **계속** 나오면 그 줄의 `requestId` 필드 값으로 [B] 에서 `openclaw devices approve <requestId>`.
- 디바이스 아이덴티티와 디바이스 토큰은 Gateway 마다 `/data/orgs/<조직 id>/gateways/<Gateway id>/` 에 생긴다 — `device.json`, 그리고 Gateway 가 디바이스 토큰을 내주면 `device-tokens.json`(볼륨 — 재시작해도 다시 페어링하지 않는다). 주소를 바꾸면 그 Gateway 의 `device-tokens.json` 이 지워져 다시 페어링하고, Gateway 를 지우면 그 디렉터리가 지워진다.

### 4. [웹 → B] 플러그인 설치·브리지 토큰

플러그인 설치와 브리지 토큰은 **Gateway 상세마다** 한 번에 한다 — 그 Gateway 상세에서 브리지 토큰을 발급하면 발급 대화상자가 [B] 에 붙여 넣을 **설치 명령 한 줄**을 준다. 그 한 줄이 서버의 설치 스크립트를 받아 플러그인 받기·대조·설치·계정 설정(그 토큰)까지 다 한다. 플러그인은 **npm 판(`@dodok/openclaw-plugin`)이 기본**이다 — 서버가 레지스트리에서 자기와 브리지 프로토콜이 맞는 가장 새 안정 판과 그 무결성(`dist.integrity`, sha512)을 골라(1시간 쥔다, 서버가 `registry.npmjs.org` 에 나가야 한다) 스크립트 본문에 박는다. 서버가 품은 tgz(서버와 같은 빌드)는 대화상자의 접힌 「서버와 같은 빌드로 설치」 한 줄(`bash` 앞에 `DODOK_PLUGIN_SOURCE=server`)이고, 서버가 맞는 npm 판을 모르면 스크립트가 그 tgz 를 받는다. 판을 내는 절차는 `docs/guides/plugin-release.md`. Gateway 가 여럿이면 [B] 호스트마다 그 Gateway 상세에서 발급한 명령을 돌린다. 「OpenClaw Gateway」 블록 머리의 「플러그인 설치」는 이 안내 한 줄뿐이다. 거기에 「서버에 플러그인 파일이 없습니다. 저장소에서 만든 뒤 서버를 재시작하세요.」가 보이면 이미지가 파일을 품지 못한 것이다(소스 실행의 개발 서버에서만 난다 — `pnpm -F @dodok/openclaw-plugin run pack:plugin` 뒤 서버 재시작). 그동안 발급 대화상자는 설치 명령 대신 그 만드는 명령을 보인다.

**브리지 토큰 발급** — 그 Gateway 상세의 「브리지 토큰」에서 「새 토큰 발급」 → 라벨(알아볼 이름, 예: Gateway 호스트 이름 — 1~60자) → 「발급」.

- ⚠ **토큰은 발급한 상세의 Gateway 에 묶인다.** 서버는 플러그인이 낸 토큰만으로 어느 Gateway 의 플러그인인지 안다 — 다른 Gateway 호스트에 넣으면 그 플러그인은 발급한 상세의 Gateway 로 붙어, 에이전트 답이 엉뚱한 Gateway 로 간다.

- **원문은 이 대화상자에서 한 번만 보인다.** 서버는 해시만 두고, 목록·로그·새로고침·뒤로 가기 어디에서도 원문을 다시 볼 수 없다. 원문이 보이는 동안 대화상자는 「복사했습니다」로만 닫히고, 다른 곳으로 가려 하면 한 번 더 묻는다(탭 닫기·새로고침은 브라우저가 묻는다. 세션이 끝나 로그인 화면으로 보내질 때만은 묻지 않고 원문이 사라진다). 복사하지 못한 채 닫았으면 그 토큰을 폐기하고 새로 발급한다.
- 대화상자의 「설치 명령」 아래 「복사」(「설치 명령 복사」)로 한 줄을 복사해 「복사했습니다」.

**[B] 설치** — 복사한 한 줄을 [B] 의 셸에 그대로 붙여 넣는다. 꼴은 아래와 같다(오리진과 토큰 자리만 다르다).

```bash
 (set -o pipefail; curl -fsS https://<도메인>/api/v1/setup/plugin-install.sh | DODOK_BRIDGE_TOKEN='<브리지 토큰>' bash)
```

- **맨 앞 공백 한 칸**은 우분투 기본 bash(`HISTCONTROL=ignoreboth`)가 이 줄을 셸 기록에 남기지 않게 한다. 다른 셸·설정에서는 기록에 남을 수 있다 — 토큰이 든 줄이니 원문처럼 다룬다. 토큰은 bash 의 환경 변수로만 가고 어떤 명령의 인자에도 실리지 않는다(`ps` 에 안 보인다).
- **`set -o pipefail`(괄호 안 서브셸)** 은 스크립트를 받지 못했을 때(404·429·연결 실패) 끝 코드를 curl 의 실패 코드로 만든다 — 없으면 빈 입력을 받은 bash 가 0 으로 끝나 성공처럼 보인다. bash·zsh 에서 통한다.
- **npm 갈래(기본)가 다른 점** — 위 한 줄 그대로다. 스크립트는 ① `openclaw --version` 을 그 판의 `openclaw.install.minHostVersion`·`openclaw.compat.pluginApi` 와 대조하고(낮으면 「이 Gateway 버전(<판>)에는 설치할 수 없습니다. Gateway를 업데이트하세요.」로 아무것도 받지 않고 멈춘다) ② `https://registry.npmjs.org/@dodok%2fopenclaw-plugin/<판>` 메타의 `dist.tarball` 을 — `https://registry.npmjs.org/` 아래가 아니면 받기 전에 멈춘다 — 토큰 없이(`--proto =https`, 리다이렉트를 따르지 않는다) 받고 ③ 받은 파일의 sha512 를 서버가 박은 무결성과 대조한 뒤(어긋나면 Gateway 를 건드리지 않고 멈춘다) 아래 4번부터 같다. 6번의 번들 sha256 대조는 하지 않는다(npm 판은 서버 빌드와 다른 것이 정상이다). 레지스트리 주소는 스크립트 코드의 상수이고 호스트의 npm 설정·미러를 따르지 않는다. 받지 못하면 「npm 레지스트리에 연결하지 못했습니다. 서버와 같은 빌드로 설치하세요」로 멈추고 서버 tgz 로 저절로 떨어지지 않는다 — **미러만 닿는 Gateway** 는 처음부터 `… | DODOK_PLUGIN_SOURCE=server DODOK_BRIDGE_TOKEN='…' bash`(접힌 「서버와 같은 빌드로 설치」)로 깐다.
- **스크립트가 하는 일**(서버 빌드 갈래 — `GET /api/v1/setup/plugin-install.sh` 는 로그인 없이 받는다. 본문에는 `llms.txt` 에 이미 공개된 공개 오리진·`bridgeUrl`·두 sha256, 서버가 고른 npm 판·무결성만 있고 토큰은 없다. 돌리기 전에 읽어 보려면 `curl -fsS https://<도메인>/api/v1/setup/plugin-install.sh | less`):
  0. 어느 `openclaw` 로 할지 고른다 — OpenClaw 앱이 돌리는 Gateway 면 앱의 `~/.openclaw/bin/openclaw`, 아니면 PATH 의 것(아래 「플러그인을 터미널에서 올리기」). 앱만 쓰는 Mac 에 `node` 가 없으면 앱의 bun 으로 대신한다.
  1. 토큰 꼴(`dbt_…`)과 `openclaw`·`curl`·`node`·`mktemp`·sha256 도구(`sha256sum`, 없으면 `shasum -a 256`)를 확인한다.
  2. 그 토큰으로 서버가 품은 플러그인 tgz 를 `mktemp -d` 자리에 받는다(끝나면 지운다). 401 이면 「토큰이 틀렸거나 폐기됐습니다」, 404 면 서버에 파일이 없음, 409 면 서버를 재시작하라고 말하고 멈춘다.
  3. 받은 파일의 sha256 을 서버가 알린 값과 대조한다 — 어긋나면 Gateway 를 건드리지 않고 멈춘다.
  4. Gateway 가 서비스로 깔렸는지 보고(`openclaw gateway status --json --no-probe` 의 `service.loaded`), `openclaw` 명령이 Gateway 보다 새 판이면 멈추고(그대로 설치하면 설정에 새 판이 적혀 옛 Gateway 가 시작을 거부한다. `openclaw update --yes` 로 맞춘다. 앱이 돌리는 Gateway 면 앱을 업데이트한다), 내린다(`openclaw gateway stop --force` — 2026.9.5 는 떠 있는 Gateway 에 라이브 리로드를 시도하다 실패하면서 파일도 안 바꾼다, `docs/guides/live-smoke.md` 「절차」 절 (b)).
  5. 설치한다(`openclaw plugins install <tgz> --force --accept-capabilities`).
  6. 로드(`openclaw plugins inspect dodok --json` 의 status `loaded`, channelIds 에 `dodok`)와 **번들 sha256**(설치된 `dist/index.js` — inspect 가 알려 준 자리, 없으면 `${OPENCLAW_STATE_DIR:-~/.openclaw}/extensions/dodok/dist/index.js`)을 대조한다.
  7. 계정 설정(`channels.dodok.accounts.default` 의 `bridgeUrl`·`token`)을 `openclaw config patch --stdin` 으로 넣는다.
  8. Gateway 를 올린다(`openclaw gateway start`).
  - 4번 뒤 어디서 실패하든 내린 Gateway 를 다시 올리고 실패로 끝난다. 7번이 실패하면 「이번에 발급한 토큰은 쓰이지 않았으니 설정 → 에이전트와 연결의 그 Gateway 화면에서 폐기하세요」를 덧붙인다 — 그 토큰은 폐기하고 새로 발급해 다시 돌린다.
- **Gateway 가 서비스(systemd·launchd)가 아니면** 4번에서 「이 호스트의 Gateway 가 서비스로 깔려 있지 않아 설치하지 않았습니다」로 멈춘다(아무것도 바꾸지 않았다). 서비스인데 내리다 실패하면 「Gateway 서비스를 내리지 못해 설치하지 않았습니다」로 멈추고, 반쯤 내려갔을 수 있어 `openclaw gateway start` 를 한 번 시도한다. 서비스가 없을 때의 `openclaw gateway stop` 은 실패하지 않고 떠 있는 Gateway 를 내리는데 `gateway start` 로는 다시 올릴 수 없어서, 스크립트가 먼저 잰다. Gateway 를 직접 내린 뒤 같은 줄의 bash 앞에 `DODOK_GATEWAY_SERVICE=0` 을 붙여(`… | DODOK_GATEWAY_SERVICE=0 DODOK_BRIDGE_TOKEN='…' bash`) 다시 돌리고, 끝나면 Gateway 를 직접 올린다.
- 상태 디렉터리를 바꿔 쓰는 호스트(`OPENCLAW_STATE_DIR`)면 같은 셸에 그 값이 있어야 번들 대조가 맞는 파일을 본다.
- `--accept-capabilities` 가 없으면 설치되지 않는다(스크립트가 붙인다). 호스트에 `security.installPolicy` 가 있으면 archive 설치(`provenance-invalid`)가 막힐 수 있다 — ADR 0002 「원격 배포 절차」.
- 첨부를 쓰기 전에 [B] 의 `attachments.ttlHours`(다른 메신저의 파일도 함께 지운다)·`tools.fs.workspaceOnly` 를 정한다 — `docs/guides/live-smoke.md` 「원격 Gateway 에서 같은 절차를」 절의 첨부 항목.
- 끝 문구대로 「설정 → 에이전트와 연결」의 그 Gateway 상세를 본다(아래 5). 상세에 기기 페어링 대기가 보이면 [B] 에서 `openclaw devices approve <요청 id>`.

**AI 에게 맡기는 길** — [B] 에서 셸을 쓰는 AI 에이전트(Claude Code 등)가 돌면 위 설치를 그 AI 에게 맡길 수 있다. 브리지 토큰 발급 대화상자의 원문 바로 아래 「AI에게 설치 요청」에서 「복사」로 한 줄을 복사해 [B] 의 AI 에게 건넨다 — `<공개 오리진>/llms.txt 문서를 읽고 ‘OpenClaw Gateway 호스트’ 절에 따라 이 호스트에 dodok 플러그인을 설치해 줘. 브리지 토큰: <원문>`. 이 줄에는 원문이 들어 있어 원문과 같은 규칙이다(이 대화상자에서 한 번만 보인다). AI 의 대화 기록에도 원문이 남는다 — 믿는 AI 에게만 건넨다.

- **`llms.txt`** — 서버가 로그인 없이 내주는 평문 안내서다(노드 설치 두 절과 `/mcp` 붙이는 법. 루트 `/` 도 `Link` 헤더로 이것을 가리키고, 마크다운·글을 먼저 원하는 요청에는 이 본문을 준다. `GET /llms.txt`, `text/plain`, IP 당 분당 30 — 아래 「운영 화면」 레이트리밋 표). 서버가 자기 공개 오리진(`DODOK_BRIDGE_URL` 의 오리진, 없으면 `PUBLIC_URL`)·계정 설정의 `bridgeUrl`·서버가 품은 플러그인 파일의 파일 sha256·번들 sha256 을 채운다(러너 절은 npm 레지스트리의 `@dodok/runner` 를 설치하므로 해시가 없다). 토큰·Gateway 목록·사람 이름은 싣지 않는다. 서버에 플러그인 파일이 없으면 Gateway 절은 「서버에 파일이 없습니다」 한 줄이고 AI 는 거기서 멈춘다 — 러너 절은 서버에 러너 파일이 없어도 그대로 나온다. 본문 틀의 정본은 `apps/server/src/modules/setup/llms.ts` 다.
- **「OpenClaw Gateway 호스트」 절이 하는 일** — 위 [B] 설치와 같은 설치 스크립트를 돌린다. 사람용 한 줄과 다른 점은 받아서 읽은 뒤 돌리는 것이다. ① 토큰을 0600 파일 `~/.dodok-bridge-token` 에 둔다 ② 설치 스크립트를 `mktemp -d` 자리에 `-o` 로 받아 읽는다 ③ `DODOK_BRIDGE_TOKEN="$(cat ~/.dodok-bridge-token)" bash "${dir:?}/install.sh"` 로 돌리고, 성공·실패와 상관없이 토큰 파일과 임시 디렉터리를 지운다 ④ 사람의 확인(아래). 토큰은 어떤 명령의 인자에도 싣지 않는다 — 스크립트의 환경 변수로만 넘긴다.
- **AI 가 멈추고 사람에게 묻는 자리** — 스크립트가 실패로 끝났을 때(스크립트가 이유를 말한다 — 다시 하려면 토큰을 다시 건넨다. 토큰 파일은 이미 지워졌다), 스크립트가 `DODOK_GATEWAY_SERVICE=0` 을 말하며 멈췄을 때(Gateway 가 서비스가 아니다 — 사람에게 Gateway 를 어떻게 내리고 올리는지 묻는다), 그리고 마지막 확인: 사람이 이 「설정 → 에이전트와 연결」의 그 Gateway 상세의 「플러그인」이 「연결됨」이고 npm 판이면 「서버와 다른 빌드입니다. npm 버전이면 정상입니다.」, 서버 빌드면 「서버와 같은 빌드입니다」인지 본다(위 5). 카드에 페어링 대기가 보이면 요청 id 를 AI 에게 준다(`openclaw devices approve <요청 id>`).
- **노드에서 토큰으로 설치 파일 받기** — 설치 스크립트가 받는 `GET /api/v1/setup/plugin.tgz` 는 owner 세션 **또는** `Authorization: Bearer <브리지 토큰>`(폐기되지 않았고 묶인 Gateway 가 켜져 있을 것)으로 받는다. 폐기된 토큰·러너 토큰·틀린 값은 401 이고 브리지 실패 카운터(`bridgeFail`)에 센다. 꺼진 Gateway 의 토큰과 Bearer 없는 요청은 401 이되 세지 않는다. 로그인한 owner 아닌 사람은 403 이다. 손으로 받을 때도 토큰을 명령 인자에 넣지 않고, 받는 자리는 고정 `/tmp` 이름이 아니라 `mktemp -d` 자리로 둔다(공유 `/tmp` 의 같은 이름은 다른 사용자가 미리 만들거나 바꿔치기할 수 있다). 설치한 뒤 `rm -rf "${dir:?}"` 로 지운다:
  ```bash
  dir="$(mktemp -d "${TMPDIR:-/tmp}/dodok.XXXXXX")" && echo "$dir"
  printf 'header = "Authorization: Bearer %s"\n' "$(cat ~/.dodok-bridge-token)" \
    | curl -fsS -K - https://<도메인>/api/v1/setup/plugin.tgz -o "${dir:?}/dodok-openclaw-plugin.tgz"
  ```

### 5. [웹] 브리지 접속 확인

「설정 → 에이전트와 연결」이 실시간으로 바뀐다(새로고침하지 않아도 된다).

- 그 Gateway 상세의 「플러그인」: 상태 「연결됨」, 플러그인·SDK·Gateway 버전, **「서버와 같은 빌드입니다」**. 「다른 빌드입니다 — 「새 토큰 발급」의 설치 명령을 다시 돌리세요」면 [B] 에 다른 번들이 깔려 있다 — 그 상세에서 새 토큰을 발급해 체크리스트 4 의 설치 명령을 다시 돌린다. 「빌드를 알 수 없습니다 — 「새 토큰 발급」의 설치 명령을 다시 돌리세요」면 번들 sha256 을 보내지 않는 옛 플러그인이다.
- 같은 상세의 「브리지 토큰」: 방금 발급한 줄에 「사용 중」. 이 상세가 아니라 다른 Gateway 상세가 「연결됨」으로 바뀌었으면 다른 상세에서 발급한 토큰을 넣은 것이다 — 체크리스트 4 의 ⚠.

서버 로그로도 본다.

```bash
docker compose logs app | grep -E 'bridge plugin hello|bridge connection rejected'
```

`"bridge plugin hello"` 줄이 있으면 플러그인이 `wss://<도메인>/bridge` 로 붙었다(Socket.IO `/socket.io/` 의 `/bridge` 네임스페이스 — 프록시가 WebSocket 업그레이드를 넘겨야 한다). 그 줄의 `gatewayVersion` 은 플러그인이 보낸 Gateway 런타임 버전이다. 같은 줄의 `pluginBuiltWithSdk` 는 플러그인 빌드 때 박힌 SDK 버전이라 Gateway 버전이 아니다. 같은 줄에 `tokenId`(붙은 브리지 토큰의 id — 원문이 아니다)와 `capabilities`(플러그인이 아는 능력 — `threads` 가 없으면 스레드를 모르는 옛 플러그인이다)도 실린다.
안 붙으면: [B] 계정 설정의 `bridgeUrl` 이 상세 「브리지 토큰」의 「브리지 주소」 줄(`wss://`, 경로 `/bridge`)와 같은지, [B] 에서 `https://<도메인>/healthz` 가 닿는지. `"bridge connection rejected"` 의 `token mismatch from <주소>` 는 토큰이 켜진 Gateway 의 활성 토큰 어느 것과도 맞지 않는다는 뜻이다(틀린 값·폐기된 토큰·꺼졌거나 지운 Gateway 의 토큰 — 마지막 것은 아래 「운영 화면」 레이트리밋 표의 `bridgeFail` 에 세지 않는다. 재접속이 되풀이돼도 주소마다 1분에 한 줄, 넘친 수는 `(N more suppressed)`). 로그의 주소가 모두 프록시 주소 하나면 `TRUST_PROXY` 가 그 프록시와 맞지 않는다(「신뢰 주소 — `TRUST_PROXY`」).
첨부 바이트는 같은 오리진의 HTTP `/bridge/attachments` 로 오간다 — 서버 라우트라 프록시가 모든 경로를 앱에 넘기면 된다. 폐기된 토큰과 꺼진 Gateway 의 토큰은 첨부 HTTP 에서도 401 이다.

### 6. [폰] 로그인·설치·푸시

1. `https://<도메인>` → 로그인(owner 는 첫 설정에서 정한 사용자 이름, 초대로 가입한 멤버는 이메일 — 아래 「멤버 초대·비밀번호 재설정·비활성화」).
2. iOS(16.4+): Safari 공유 → 「홈 화면에 추가」 → **그 아이콘으로 연다**(iOS 는 홈 화면 PWA 에서만 푸시가 된다). 안드로이드: Chrome 에서 연다(설치는 선택).
3. 사이드바 하단 「설정」 → 「알림」 탭(`/settings/notifications`)에서 「푸시 알림 켜기」 → OS 권한 허용.
4. [PC] 브라우저에서 에이전트에게 사람을 부르는 답을 내게 한다(예: 「@<핸들> 불러 줘」 류) — 또는 승인 요청.
5. 폰을 잠근 채 푸시가 오는지, 누르면 그 채널이 열리는지 본다.
6. **CSP 확인** — 처음 배포에서는 PC 브라우저 개발자 도구 콘솔(가능하면 iOS 는 Mac Safari 웹 속성)에서 `Content-Security-Policy` 위반 줄이 0 인지, 서비스 워커가 등록되는지, wire 가 붙는지(사이드바 아래 연결 상태 단추) 본다. 정책 글은 `apps/server/src/http/web-static.ts` 의 `SECURITY_HEADERS`(각 허용의 까닭은 그 주석). 위반이 나면 결과 표에 그 줄을 적는다.

결과는 아래 「사람이 한 번 따라 한 결과」 절에 적는다.

### 7. [A] 백업 한 번

```bash
docker compose run --rm backup now
# 백업 완료: /data/backups/<UTC 시각> (<N>바이트)
```

정기 백업은 아래 「백업」 절의 cron 줄.

## 프록시 붙이기

프록시는 [A] 마다 다르다(이미 도는 Caddy·nginx·Traefik·Nginx Proxy Manager 등). 저장소의 `compose.yaml` 은 고치지 않고, 서버마다 다른 것은 **서버에서만 쓰는 덮어쓰기 파일 `compose.override.yaml`**(저장소 루트, git 이 무시한다)과 `.env` 가 갖는다. 프록시는 **모든 경로를 앱 포트 하나로** 넘긴다 — 경로는 서버가 나눈다.

### 프록시가 갖출 것

- **HTTPS** — 인증서·TLS 는 프록시가 끝낸다. 앱까지는 HTTP 다. 세션 쿠키의 `Secure`·wire 핸드셰이크 `Origin` 검사·HSTS·초대·웹훅 링크는 모두 `PUBLIC_URL`·`DODOK_BRIDGE_URL` 로 정해지므로 프록시 → 앱 구간이 HTTP 여도 쿠키는 `Secure` 로 나가고 wire 가 붙는다.
- **모든 경로를 앱 포트 하나로** — 대상은 `http://127.0.0.1:<DODOK_HTTP_PORT>`(호스트에 깐 프록시) 또는 `http://dodok-app:3000`(공유 네트워크의 별칭 — 컨테이너 프록시). 경로를 골라 넘기는 프록시면 웹 화면(`/`·`/assets/*`·`/sw.js` …)과 함께 `/api`·`/socket.io`·`/bridge`·`/runner`·`/hooks`·`/mcp`·`/healthz`·`/health`·`/ready`·`/llms.txt` 를 모두 넘긴다 — 하나가 빠지면 그 기능만 조용히 404 다.
- **WebSocket** — `/socket.io/` 의 업그레이드를 넘긴다(nginx 는 `proxy_http_version 1.1` 과 `Upgrade`·`Connection` 머리). 웹·플러그인·러너의 연결은 늘 열려 있고 Socket.IO 가 25초마다 핑을 보낸다 — 유휴 상한이 그보다 길어야 한다(넉넉히 몇 분 — 아래 예시는 1시간).
- **본문 크기** — 32 MB 이상(사람·에이전트 파일 20 MiB + 여유). 작으면(nginx 기본 `client_max_body_size 1m`) 첨부가 프록시의 413 으로 끊긴다.
- **`X-Forwarded-For`** — 받은 값 뒤에 연결 주소를 덧붙이거나(nginx `$proxy_add_x_forwarded_for`) 연결 주소로 덮는다. 둘 다 된다 — 앱이 `TRUST_PROXY` 의 주소만 믿고 오른쪽부터 그 주소를 건너뛴 첫 주소를 클라이언트로 삼는다(아래 「신뢰 주소 — `TRUST_PROXY`」).
- **Host** — 앱은 Host 로 가르지 않는다(어느 Host 든 같은 사이트). 프록시의 다른 사이트와 섞이지 않게 프록시 쪽 사이트 이름만 맞춘다.
- **HSTS** — 앱이 `PUBLIC_URL` 이 `https:` 면 붙여 보낸다. 프록시도 붙이면 머리가 두 줄이 되니 한쪽만 둔다.
- **`X-Forwarded-Proto`** — 넘겨도 되지만 앱은 읽지 않는다(위 HTTPS 줄).
- **로그** — ⚠ 아래 「프록시 접근 로그」.

### 신뢰 주소 — `TRUST_PROXY`

레이트리밋(로그인 분당 5 등)과 브리지·러너·웹훅·`/mcp` 실패 카운터는 클라이언트 IP 로 건다. 앱은 연결이 `TRUST_PROXY` 의 주소에서 온 것일 때만 `X-Forwarded-For` 를 읽고, 오른쪽부터 믿는 주소를 건너뛴 첫 주소를 쓴다(Fastify `trustProxy` 와 같은 `@fastify/proxy-addr` 판정 — REST 와 소켓 핸드셰이크가 같다, `apps/server/src/http/client-address.ts`). 연결 주소가 `::ffff:` 꼴(IPv4-mapped)이어도 같은 IPv4 로 본다.

- **값은 프록시 주소 `/32` 하나**(프록시가 여럿이면 쉼표로). 컨테이너 프록시면 공유 네트워크에서 그 프록시의 고정 주소, 호스트에 깐 프록시면 이 Stack 기본 네트워크 `dodok_default` 의 게이트웨이(호스트에서 게시 포트로 들어온 연결이 그 주소에서 온 것으로 보인다).
- ⚠ **네트워크 서브넷 전체를 주지 않는다.** 같은 네트워크의 다른 컨테이너(또는 게이트웨이로 보이는 연결)가 「믿는 프록시」가 되어, 그것이 꾸민 `X-Forwarded-For` 로 레이트리밋·실패 카운터를 피한다. `scripts/check-deploy.sh proxy` 의 덮어쓰기 파일에서 `TRUST_PROXY` 를 그 네트워크의 `/24` 로 바꿔 돌리면 「XFF 위조」 두 줄이 6번 모두 401 로 FAIL 한다(`/32` 면 6번째가 429).
- ⚠ **비우면(아무도 믿지 않으면) 프록시 뒤 모든 요청이 프록시 주소 하나로 묶인다** — 로그인 1분 5회, 브리지 실패 카운터 `bridgeFail` 60초 10번이 모든 사용자·모든 Gateway·러너 몫이 된다(플러그인 하나의 틀린 토큰이 모든 Gateway·러너 연결을 막는다).
- `true`(모두 믿기)는 받지 않는다 — 부팅이 `설정 오류: TRUST_PROXY: TRUST_PROXY=true 는 받지 않는다 — …` 로 멈춘다. 이름 붙은 범위(`loopback`·`uniquelocal` 등)와 `/0` 도 설정 오류다.
- **주소가 바뀌면** — 프록시 컨테이너를 다시 만들면 주소가 바뀔 수 있다. Docker 는 비어 있는 가장 낮은 주소를 다시 주므로, 프록시가 내려간 사이 공유 네트워크에 다른 컨테이너가 뜨면 그 컨테이너가 프록시의 옛 주소를 가져가 그것이 보낸 `X-Forwarded-For` 를 믿는다. 그래서 **프록시에 고정 주소를 준다**(공유 네트워크를 `docker network create --subnet <CIDR> <이름>` 으로 만들고 프록시에 `ipv4_address`·`docker run --ip`·`docker network connect --ip`). 고정할 수 없으면 프록시를 다시 만들 때마다 주소를 다시 보고 `.env` 를 고쳐 `docker compose up -d` 한다.

### 컨테이너 프록시

프록시가 컨테이너면 앱을 그 프록시와 같은 Docker 네트워크(공유 네트워크)에 붙이고 호스트 포트를 닫는다.

1. **공유 네트워크** — 프록시와 함께 쓸 네트워크가 [A] 에 먼저 있어야 한다(`external` — 없으면 `up` 이 멈춘다). 프록시가 이미 쓰는 네트워크가 있으면 그 이름, 없으면 `docker network create --subnet <CIDR> <이름>` 으로 만들고 `docker network connect --ip <주소> <이름> <프록시 컨테이너>` 로 프록시를 고정 주소로 붙인다.
2. **신뢰 주소** — 프록시가 그 네트워크에서 갖는 주소.
   ```bash
   docker inspect <프록시 컨테이너> --format '{{(index .NetworkSettings.Networks "<네트워크>").IPAddress}}'
   ```
3. **`.env`** — `TRUST_PROXY=<그 주소>/32`, `DODOK_PROXY_NETWORK=<네트워크 이름>`.
4. **덮어쓰기 파일** — 저장소 루트에 `compose.override.yaml`(git 이 무시한다). 기본 파일의 키를 복사하지 않고 달라지는 키만 쓴다:
   ```yaml
   services:
     app:
       # 호스트 포트를 닫는다 — 열어 두면 프록시를 건너뛰는 길이 생기고, 다른 Stack 과 포트가 겹치면 up 이 멈춘다
       ports: !reset []
       environment:
         # 비어 있으면 up 이 여기서 멈춘다 — 프록시 뒤에서 비면 모든 요청이 프록시 주소 하나로 묶인다
         TRUST_PROXY: ${TRUST_PROXY:?TRUST_PROXY 가 필요하다 — 프록시 컨테이너의 고정 주소 /32}
       networks:
         # 적은 것에만 붙는다. DB 는 소켓으로 붙으므로 default 는 필요 없다
         proxy:
           # 프록시가 겨눌 이름. 공유 네트워크에서 서비스 이름 app 은 다른 Stack 의 app 과 겹쳐 DNS 가 둘을 번갈아 돌려준다
           aliases: [dodok-app]
   networks:
     proxy:
       external: true
       name: ${DODOK_PROXY_NETWORK:?DODOK_PROXY_NETWORK 가 필요하다 — 프록시와 함께 쓰는 Docker 네트워크 이름}
   ```
   `scripts/check-deploy.sh proxy` 가 이 꼴로 띄워 잰다(네트워크 이름·`TRUST_PROXY`·별칭만 그 검사의 임시 값을 글자로 넣는다) — 이 조각을 바꾸면 그 스크립트의 덮어쓰기 파일도 함께 바꾼다.
5. **기동·확인** — `docker compose up -d --build` → `docker compose ps` 의 PORTS 가 비어 있다. 병합 결과는 값이 나오지 않는 꼴로 본다: `docker compose config --format json | jq -c '.services|map_values({ports, networks, pull_policy})'` → `app` 의 `ports` 가 `null`, `networks` 에 `proxy`. 오래된 Compose 는 `!reset` 을 읽지 못한다 — 이 명령이 오류 없이 `ports` 를 `null` 로 보이는지 본다.

### 호스트에 깐 프록시

프록시가 호스트 프로세스(systemd 의 nginx·Caddy 등)면 덮어쓰기 파일 없이 기본 파일 그대로 쓴다 — 앱은 `127.0.0.1:3000` 에 열려 있고 프록시는 `http://127.0.0.1:3000` 으로 넘긴다.

- **다른 포트**가 필요하면 `.env` 의 `DODOK_HTTP_PORT` 를 바꾼다(그 값도 루프백에만 열린다). 루프백이 아닌 주소에 열어야 하면 덮어쓰기 파일에서 `ports: !override ["<주소>:<포트>:3000"]` — ⚠ 아래 루프백 줄을 먼저 읽는다.
- **신뢰 주소** — `dodok_default` 네트워크의 게이트웨이 `/32`. 그 네트워크는 첫 `up` 이 만드니 `TRUST_PROXY` 를 비운 채 한 번 올리고(그동안은 아무도 믿지 않아 모든 요청이 게이트웨이 하나로 묶인다) 값을 본 뒤 `.env` 에 넣고 `docker compose up -d`.
  ```bash
  docker network inspect dodok_default --format '{{(index .IPAM.Config 0).Gateway}}'
  ```
  `docker compose down` 뒤 다시 올리면 네트워크가 새로 생겨 게이트웨이가 바뀔 수 있다. 바뀌면 아무도 믿지 않는 쪽(한 버킷)으로 떨어지니 아래 「프록시 뒤 확인」의 「주소 확인」으로 보고 다시 넣는다.
- ⚠ **포트는 `127.0.0.1` 에만 연다.** 게이트웨이를 믿으므로 그 포트로 들어오는 연결은 모두 「믿는 프록시」가 된다. 프록시를 거치지 않고 그 포트에 닿는 누구나 꾸민 `X-Forwarded-For` 로 레이트리밋을 피한다. 루프백에만 열면 그럴 수 있는 것은 호스트의 프로세스뿐이다.
- 이 저장소의 로컬 검증(colima 의 Linux VM, Docker Engine 29.2.1)에서 호스트가 `127.0.0.1:3000` 으로 보낸 요청은 앱 로그에 그 Stack 기본 네트워크의 /24 로 보였다(로그는 /24 로 줄여 싣어 게이트웨이 `.1` 인지까지는 로그로 가를 수 없다). 다른 Docker(데스크톱·userland-proxy 를 끈 Linux 등)는 다를 수 있다 — 「프록시 뒤 확인」의 「위조 확인」·「주소 확인」으로 잰다.

### 예시 조각 — Caddy·nginx

프록시 종류마다 설정 글은 다르니 위 「프록시가 갖출 것」의 성질을 맞춘다. `<도메인>` 과 대상만 바꿔 쓴다. 이 저장소가 돌려 본 것은 `scripts/check-deploy.sh proxy` 의 Caddy 꼴(`caddy:2.11.4`, 내부 CA)뿐이다 — 아래 nginx 조각은 돌려 보지 않았다.

**Caddy** — 기본 동작이 이 목록에 맞는다(WebSocket·Host·`X-Forwarded-For`·`X-Forwarded-Proto` 를 넘기고, 믿지 않는 클라이언트가 보낸 `X-Forwarded-For` 는 자기가 본 주소로 바꾼다, 유휴 상한 없음). 본문 상한만 정한다.

```caddyfile
<도메인> {
	request_body {
		max_size 32MB
	}
	# 컨테이너 Caddy(공유 네트워크)면 dodok-app:3000, 호스트에 깐 Caddy 면 127.0.0.1:3000
	reverse_proxy dodok-app:3000
}
```

**nginx**

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
server {
    listen 443 ssl;
    http2 on;
    server_name <도메인>;
    # ssl_certificate … · ssl_certificate_key …
    client_max_body_size 32m;

    location / {
        # 호스트에 깐 nginx 면 127.0.0.1:3000, 컨테이너 nginx(공유 네트워크)면 dodok-app:3000
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
    # 웹훅 경로에는 토큰이 든다 — 접근 로그를 끈다(아래 「프록시 접근 로그」). 문서를 링크로 공개하면 /p/ 에도 같은 블록을 둔다
    location /hooks/ {
        access_log off;
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

### 프록시 접근 로그

⚠ 앱은 웹훅 토큰(`/hooks/whk_…`), 링크로 공개한 문서의 주소(`/p/…` — 아는 것만으로 열린다), 쿼리에 잘못 실린 개인 토큰(`?token=dpt_…`), 초대 링크 토큰(웹 페이지 `/join/dit_…` — 서버가 웹도 내므로 그 페이지를 여는 요청도 로그에 남는다. 첫 설정과 재설정 링크의 키는 `#` 뒤에 있어 서버로 오지 않는다)을 **자기 로그에서** 가리지만(「자동화 웹훅」·「제어 MCP」 절), **프록시의 로그는 모른다.** 접근 로그가 켜진 프록시는 그 URL 을 원문으로 남긴다 — 로그를 읽는 사람이 그 주소로 글을 올려 런 비용을 만들 수 있고, 수락 전의 초대·재설정 링크로는 계정을 만들거나 비밀번호를 바꿀 수 있다. Caddy 는 접근 로그가 꺼져 있어도 앱이 내려간 동안의 502 같은 오류 로그(`http.log.error`)에 요청 URI 를 남긴다.

- **Caddy** — 전역 옵션에 오류 로그 필터를, 사이트에 접근 로그를 켰다면 그 로그에도 같은 필터를 둔다. 꼴은 서버의 `redactUrl`(`apps/server/src/logger.ts`)과 같다 — `/hooks/` 다음 조각(대소문자 무관)은 앞 10자, 그 밖 어디든 `whk_`·`dpt_` 토큰 꼴은 접두 + 6자 뒤를, `dit_`·`drt_` 토큰 꼴은 접두 + 4자(목록의 접두 8자) 뒤를, `/p/` 다음 조각(공개한 문서의 주소)은 앞 6자 뒤를 `…` 로. 필드 하나에 필터 하나라 네 규칙을 교대로 합쳤다(맞지 않은 쪽 그룹은 빈 글).
  ```caddyfile
  {
  	log default {
  		format filter {
  			request>uri regexp "((?i:/hooks/)[^/?#]{10}|(?i:/p/)[^/?#]{6})[^/?#]+|(whk_[\w-]{6})[\w-]+|(dpt_[\w-]{6})[\w-]+|(d(?:it|rt)_[\w-]{4})[\w-]+" "${1}${2}${3}${4}…"
  		}
  	}
  }
  ```
  `log_credentials` 는 켜지 않는다 — 켜면 오류 로그에 `Authorization` 머리(개인 토큰 `dpt_`·브리지 토큰)가 원문으로 남는다.
- **nginx** — `/hooks/` 와 `/p/` 의 `access_log off`(위 조각). 쿼리의 `dpt_` 는 경로로 고를 수 없으니 `/mcp` 접근 로그도 끄거나 `$uri`(쿼리 없음)만 싣는 `log_format` 을 쓴다. 초대 링크는 웹 페이지 경로라 `location /join/ { access_log off; … }` 로 끈다(`…` 는 `location /` 와 같은 `proxy_pass`·머리 설정).
- **러너 둘러보기의 `relPath`** — 「에이전트와 연결」 탭 러너 상세의 「프로젝트 추가」 둘러보기(`GET /api/v1/orgs/default/runners/:id/fs?rootId=…&relPath=…`, 0.2.0 전의 주소는 `/api/v1/runners/…`)의 `relPath` 는 러너 머신의 디렉터리 구조다. 서버 로그는 그 값을 `…` 로 가리지만 **프록시 접근 로그에는 원문이 남는다.** 두 경로(`/api/v1/orgs/default/runners/` 와 `/api/v1/runners/`)의 접근 로그를 모두 끄거나(nginx `location ~ ^/api/v1/(orgs/[^/]+/)?runners/ { access_log off; … }`) Caddy 필터에 `relPath` 쿼리를 더한다 — 서버는 쿼리 키를 퍼센트 디코드해서 보므로(`rel%50ath=` 도 같은 키) 문자열 필터는 그런 요청을 놓친다. 끄는 쪽이 확실하다.
- 확인은 개수만 세는 꼴로: 프록시 로그에서 `grep -c 'whk_[A-Za-z0-9_-]\{7,\}'`·`grep -c 'dpt_[A-Za-z0-9_-]\{7,\}'` 가 0 이어야 한다(가린 줄은 접두 뒤 6자 + `…`). 초대·재설정은 `grep -cE 'd(it|rt)_[A-Za-z0-9_-]{5,}'` 가 0(접두 뒤 4자 + `…`).

### 프록시 뒤 확인

```bash
curl -fsS https://<도메인>/healthz                                                 # {"ok":true,"db":"ok"}
bash scripts/check-deploy.sh app https://<도메인> "$(docker compose ps -q app)"      # 끝 줄 「PASS n / FAIL 0 / SKIP 0」
```

- **위조 확인** — 틀린 로그인을 XFF 를 바꿔 가며 6번 보내면 6번째가 429 여야 한다. 6번 모두 401 이면 꾸민 XFF 가 앱의 판정에 닿는 것이다(`TRUST_PROXY` 에 서브넷·이웃이 들었다).
  ```bash
  for i in 1 2 3 4 5 6; do curl -s -o /dev/null -w '%{http_code} ' -X POST -H 'content-type: application/json' \
    -H "X-Forwarded-For: 1.2.3.$i" --data '{"email":"nobody@example.com","password":"wrong-wrong-wrong"}' https://<도메인>/api/v1/auth/local; done; echo
  ```
  1분 안에 같은 주소의 정상 로그인도 막히니 사람이 쓰지 않을 때 한다(재시작하면 풀린다 — `docker compose restart app`).
- **주소 확인** — `docker compose logs app | grep -o '"remoteAddress":"[^"]*"' | sort | uniq -c` 에 클라이언트들의 주소(앞 /24)가 보여야 한다. 프록시 네트워크·게이트웨이의 주소 하나만 보이면 `TRUST_PROXY` 가 프록시와 맞지 않는다(헬스체크는 `127.0.0.0/24` 로 보인다 — 그것은 빼고 본다). 단 프록시 자체가 클라이언트를 게이트웨이 주소로 보는 환경(Docker Desktop 의 게시 포트 등)에서는 그 주소가 보이는 것이 맞다.

## 브리지 토큰 교체

브리지 토큰은 Gateway 마다 따로다 — 아래는 바꿀 Gateway 의 상세에서 한다. 토큰은 겹쳐서 바꾼다 — 새 토큰을 넣고 다시 붙는 동안 옛 토큰도 통하므로 토큰 때문에 에이전트가 멈추지는 않는다(Gateway 재시작 동안의 짧은 끊김은 있다).

1. **발급** — 그 Gateway 상세의 「브리지 토큰」에서 「새 토큰 발급」(체크리스트 4 「브리지 토큰 발급」과 같다 — 원문은 한 번만 보인다). 대화상자의 「설치 명령」을 복사하고 「복사했습니다」.
2. **[B] 설치 명령** — 복사한 한 줄을 [B] 에 붙여 넣는다(체크리스트 4 「[B] 설치」). 토큰만이 아니라 **플러그인도 서버가 품은 빌드로 다시 설치된다** — 스크립트가 Gateway 를 내리고 설치·계정 설정을 바꾼 뒤 다시 올린다. 업데이트(「다른 빌드입니다」)도 이 교체와 같은 흐름이다.
3. **접속 이동 확인** — 같은 상세의 「브리지 토큰」에서 「사용 중」이 새 줄로 옮겨 가고, 옛 줄에 「플러그인이 새 토큰으로 연결되어 있어 폐기해도 됩니다.」가 뜬다. 옮겨 가지 않으면 [B] 에서 설치 명령이 0 으로 끝났는지(스크립트의 끝 문구)를 다시 본다 — 이 단계 전에는 옛 토큰을 폐기하지 않는다.
4. **옛 토큰 폐기** — 옛 줄의 「폐기」 → 확인. 그 토큰으로 붙은 세션은 곧바로 끊기고, 그 뒤 핸드셰이크·첨부 HTTP 모두 거절된다. 되돌릴 수 없다.
   - 지금 접속 중인 토큰이면 확인 대화상자가 「폐기하면 곧바로 끊기고 에이전트가 멈춥니다」라고 알린다.
   - 활성 토큰이 하나도 남지 않게 되면 두 번째 확인(「폐기」)이 뜬다. 첫 확인 버튼이 있던 자리에는 「취소」가 오고(초점도 거기), 「폐기」는 반대쪽에 잠시(600ms) 누를 수 없게 나타난다 — 두 번 누르기·Enter 연타가 두 번째 확인으로 번지지 않는다.

## Gateway 수정·끄기·삭제

「설정 → 에이전트와 연결」의 Gateway 상세 머리의 버튼 셋이다 — 「수정」·「끄기」(꺼져 있으면 「켜기」)·「삭제」(화면 읽기 프로그램에는 「<이름> 수정」처럼 Gateway 이름이 붙는다). 그 Gateway 의 주인과 admin 이상이 하고, 저장하면 재시작 없이 곧바로 반영된다(member 가 주소를 바꾸면 승인 대기로 돌아가 끊긴다).

- **수정** — 이름·주소·토큰. 이름만 바꾸면 다시 붙지 않는다. 주소나 토큰을 바꾸면 이 Gateway 만 다시 붙고, 진행 중인 런은 「다시 실행」 카드로 닫힌다. 주소를 바꾸면 디바이스 토큰이 지워져 다시 페어링한다(체크리스트 3 「페어링」). 플러그인과 브리지 토큰은 그대로다 — 브리지 토큰은 Gateway 주소와 상관없다.
- **끄기** — 확인 없이 바로 끈다. Gateway 연결과 그 Gateway 플러그인의 브리지 세션을 끊고, 진행 중인 런은 `ADAPTER_UNAVAILABLE` run_error 카드(「다시 실행」)로 닫는다. 꺼진 동안 그 Gateway 의 에이전트를 부르면 곧바로 같은 카드가 남는다. 꺼진 Gateway 의 브리지 토큰은 핸드셰이크·첨부 HTTP 모두 거절된다(인증 실패로는 세지 않는다). 꺼진 Gateway 는 연결 상태 단추·배너·운영 화면 상태 카드·끊김 사건에서 빠진다. 「켜기」로 다시 붙으면 그 Gateway 의 플러그인이 hello 할 때 그 Gateway 에 에이전트를 둔 채널의 프롬프트를 다시 보낸다.
- **삭제** — 상세 안에서 한 번 더 묻는다: 「「<이름>」 Gateway 를 삭제할까요?」 + 「이 Gateway 의 에이전트 N개는 남고 연결이 비어 옮기기를 기다립니다 · 브리지 토큰 M개가 지워집니다」(M 은 폐기된 토큰도 센다). 지우면 그 Gateway 의 브리지 토큰과 디바이스 디렉터리(`/data/orgs/<조직 id>/gateways/<Gateway id>/`)가 지워지고, 에이전트는 남아 연결이 빈다 — 「연결」 목록의 「연결 없음」에 서고, 그 에이전트 상세에 「Gateway가 삭제되었습니다. 다른 Gateway로 이동하세요.」.
  - **옮기기** — 그 에이전트 상세의 「다른 Gateway로 이동」(admin 이상 — member 는 원래 Gateway 와 옮길 Gateway 가 둘 다 자기 것일 때만)에서 옮길 Gateway 를 고른다. 그 Gateway 의 OpenClaw 에 같은 id 의 에이전트가 있어야 답하고, 그 Gateway 로 이미 등록된 같은 id 가 있으면 옮길 수 없다(「이동할 Gateway에 같은 id의 에이전트가 이미 있습니다」). 옮긴 뒤 그 에이전트의 run_error 카드 「다시 실행」은 새 Gateway 로 간다. 「다른 Gateway로 이동」는 연결된 에이전트 상세에도 있다 — 잘못 고른 Gateway 를 바로잡는 길도 같다.
  - 지운 Gateway 의 [B] 플러그인은 계속 다시 붙으려다 `token mismatch` 로 거절된다(카운터에는 세지 않는다) — [B] 에서 플러그인을 내리거나 계정 설정을 지운다.

### OpenClaw owner 권한 — dodok 사람에게 줄 때(선택, 기본은 주지 않는다)

dodok 에서 에이전트를 부른 사람은 **OpenClaw 의 owner 가 아니다** — Gateway 주인의 1:1 DM 에서도 그렇다. 그래서 owner 만 할 수 있는 일(Gateway 재시작·설정 변경, owner 전용 툴·명령)을 시키면 에이전트가 「gateway needs the owner's authority, and this turn was not started by the owner」로 거절한다. 채널 플러그인이 owner 를 표시할 공개 자리는 OpenClaw 에 없고, owner 로 만드는 길은 [B] 의 OpenClaw 설정 하나뿐이다(조사·실물 확인 `docs/superpowers/reports/2026-11-28-openclaw-owner-authority-report.md`).

```bash
# [B] — 기존 항목이 있으면 합쳐서 적는다. 값은 dodok 발신자 id `dodok:user:<dodok 핸들>`
openclaw config get commands.ownerAllowFrom
openclaw config set commands.ownerAllowFrom '["dodok:user:<핸들>"]'
```

**켜기 전에 알 것** — 넓히는 결정은 Gateway 운영자 몫이다.

- **그 사람이 시킨 모든 턴이 owner 다** — 주인 DM 만이 아니라 일반 채널·그룹 DM·스레드도. owner 전용 툴(`terminal`·`computer` 등)과 owner 전용 텍스트 명령(`/config` 류 — dodok 은 명령 글을 텍스트 명령으로 넘긴다)이 그 사람의 턴에서 열린다.
- **바깥 글이 owner 턴의 모델을 움직일 수 있다** — 그 사람의 채널 턴에는 「최근 대화」로 남이 쓴 글, 웹훅 자동화 글(워크스페이스 밖에서 온 내용), 첨부, 링크 펼치기가 함께 실린다. 웹훅이 글을 쓰는 채널에서는 특히 조심한다. 에이전트가 쓴 글(릴레이)은 발신자가 `agent:<핸들>` 이라 owner 가 아니다.
- **한 Gateway 에 dodok 서버(워크스페이스)를 둘 이상 붙였으면 쓰지 않는다** — 목록은 계정을 가르지 않아 다른 워크스페이스의 같은 핸들도 owner 가 된다. 같은 워크스페이스 안에서는 핸들이 사람·에이전트를 통틀어 유일하고 지금은 바꾸는 길이 없다.
- **dodok 쪽 변화를 따라가지 않는다** — dodok 에서 Gateway 주인을 바꾸거나 그 사람을 비활성화해도 OpenClaw 목록은 그대로다. 사람이 바뀌면 [B] 에서 목록을 고친다. 그 dodok 계정이나 dodok 서버(브리지 토큰)를 쥔 사람은 그 Gateway 의 owner 권한도 쥔다 — 이 설정을 켠 Gateway 는 dodok 서버와 그 계정을 그만큼 믿는다는 뜻이다.
- 끄려면 그 항목을 목록에서 뺀다(`openclaw config set commands.ownerAllowFrom '[…남길 것…]'`).

### 오래 도는 런 — Gateway 쪽 에이전트 상한

dodok 서버는 런에 기본 상한을 두지 않는다 — 에이전트 상세의 「실행 시간 제한」(분, 1~1440)을 준 에이전트만 그 시간에 닫는다(`docs/guides/plan.md` 10장 #30). OpenClaw Gateway 는 따로 에이전트 런 상한을 가진다: `agents.defaults.timeoutSeconds`(기본 172800초 = 48시간, `0` 이면 없음). 플러그인·서버는 이 값을 쓰지 않는다 — 48시간보다 긴 런이 필요하거나 Gateway 쪽에서 더 짧게 끊고 싶으면 [B] 의 OpenClaw 설정에서 운영자가 바꾼다. Gateway 가 이 상한으로 끊은 런이 dodok 에 어떻게 닫히는지는 실연으로 재지 않았다(`docs/guides/plan.md` 8장 「이월」).

## 러너 설치

러너(`@dodok/runner`, 명령 `dodok-runner`)는 **사람의 머신에서** 에이전트를 돌려 dodok 채널에 붙인다 — 그 머신의 저장소를 작업 디렉터리로 쓰는 에이전트를 팀 채널에서 부르는 길이다. 지금 돌릴 수 있는 프로그램은 Claude Code 하나(Claude Agent SDK)다. OpenClaw Gateway 는 거치지 않는다. 러너는 **나가는 연결만** 쓴다 — Socket.IO `/runner` 네임스페이스(`/socket.io/`)와 첨부 HTTP `/runner/attachments` 둘 다 [A] 의 공개 도메인 443 으로 간다(둘 다 서버 라우트 — 프록시가 모든 경로를 앱에 넘기면 된다). 머신 쪽 포트는 열지 않는다.

러너의 **실행 설정은 dodok 앱**에서 정한다 — 에이전트가 돌 수 있는 디렉터리(루트)·켜 둘 프로그램·권한 상한·작업 디렉터리 밖 접근·동시 실행 수·둘러보기·앱 MCP(설정 → 「에이전트와 연결」의 러너 상세 「실행 설정」 카드, 그 러너의 주인·admin 이상). 러너 머신의 설정 파일은 머신 값(서버 주소·토큰 자리·전용 로그인·실행 파일·원격 업데이트·봇 폴더)과 **선택 보안 제한**(`ceiling`)만 쥔다. 보안 제한이 없으면 앱 설정이 그대로 실효값이고, 보안 제한을 두면 실효값은 앱 설정과 보안 제한의 교집합이다(넘는 칸은 러너가 깎는다 — 아래 4번 「보안 제한」). 루트 안의 **프로젝트와 에이전트도 앱**(러너·프로젝트 상세)에서 더하고, 서버가 런마다 에이전트 정의를 실어 보내면 러너가 실효 설정 안인지 보고 돌린다. 설계는 `docs/superpowers/specs/2026-10-25-runner-generalization-design.md`·`docs/superpowers/specs/2026-12-03-runner-settings-in-app-design.md`(앱 설정·보안 제한), 바뀌지 않은 러너 동작(승인·`post`·경로 가림·끊김)은 `docs/superpowers/specs/2026-09-27-claude-runner-design.md`(구현과 달라진 것은 각 스펙의 「구현과 맞춘 것」 장).

표기: **[R]** 러너를 돌릴 머신(macOS 또는 Linux, Node — 저장소가 재는 판은 24, npm 레지스트리에 닿는 네트워크), **[웹]** 설정 → 에이전트와 연결(`/settings/connection`)의 「연결 추가」(러너 — 멤버 누구나, 발급한 사람이 그 러너의 주인)와 그 러너 상세, **[웹·주인]** 그 러너의 주인이나 admin 이상으로 연 같은 탭의 러너 상세·프로젝트 상세.

1. **[웹] 러너 토큰** — 「새 러너 토큰 발급」 → 라벨(머신 이름) → 원문 `drn_…` 이 **한 번만** 보인다(서버는 해시만 저장). 원문 아래에 「설치」(`npm i -g @dodok/runner`)·「실행」(`dodok-runner`)·「서버 주소」가 복사 단추와 함께 있다 — 4번에서 러너가 묻는 값이 서버 주소와 이 원문이다. 원문을 옮겨 둔 뒤 「복사했습니다」로 닫는다. 토큰 하나 = 러너 하나다.
2. **[R] 설치** — npm 레지스트리에서 `npm i -g @dodok/runner`(러너 상세 「설치 안내」 1단계의 「설치 명령 복사」가 같은 줄이다). `dodok-runner --version` 으로 판본을 본다. 러너는 Claude Agent SDK 를 품지 않는다 — 설치할 때 npm 에서 SDK(과 플랫폼별 번들 CLI, 약 340 MB)·`socket.io-client`·`zod` 를 받는다. 러너는 이 머신에 **설치된 `claude`**(러너를 띄운 셸의 `PATH` 에서 찾는다)로 돌고, 없을 때만 그 번들 CLI 로 돈다 — 4번 `programs` 의 `executable`.
   - **서버와 같은 빌드가 필요할 때** — npm 판은 `runner-v<판본>` 태그를 민 커밋의 빌드라(`docs/guides/runner-release.md`) 서버와 커밋이 다를 수 있다. 서버 이미지는 같은 커밋의 러너 tgz 를 품고 내려준다: 「설정 → 에이전트와 연결」 「설치」 1단계의 접힌 「서버와 같은 빌드로 설치」를 펼쳐 「러너 다운로드」 → `dodok-claude-runner-<sha 12자>.tgz` 를 [R] 로 옮기고 `npm install -g ./dodok-claude-runner-<sha 12자>.tgz`(그 안의 「파일 설치 명령 복사」가 같은 줄이다). 서버에 러너 파일이 없으면 그 자리에 만드는 명령(`pnpm -F @dodok/runner run pack:runner`)이 보인다.
3. **[R] Claude 로그인** — 러너는 이 머신의 **평소 Claude Code 로그인**(`~/.claude`)을 쓴다. `claude` 로 로그인돼 있으면 건너뛴다. 아니면 `claude` 를 열어 `/login` 을 마치고 나온다.
   ```bash
   claude
   # claude 명령이 없으면(러너도 번들 CLI 로 돈다) 러너가 품은 번들 CLI 로(플랫폼별 패키지 디렉터리 이름은 `ls "$(node -p 'path.resolve(fs.realpathSync(process.argv[1]), "../..")' "$(command -v dodok-runner)")/node_modules/@anthropic-ai"` 로 본다 — 아래 경로의 이름과 다르면 그 이름으로 바꾼다):
   "$(node -p 'path.resolve(fs.realpathSync(process.argv[1]), "../..")' "$(command -v dodok-runner)")/node_modules/@anthropic-ai/claude-agent-sdk-$(node -p 'process.platform+"-"+process.arch')/claude"
   ```
   러너 런은 평소 계정으로 돈다 — 계정 이메일이 에이전트에게 보이고(아래 「드러나는 것」 1), 러너 세션의 대화 기록이 이 머신의 `claude --resume` 목록에도 남는다. ⚠ 채널에서 쓰는 러너 세션을 터미널에서 이어 쓰지 않는다 — 대화가 섞인다.
   - **러너 전용 로그인을 따로 쓰려면** — 위 명령 앞에 `CLAUDE_CONFIG_DIR=~/.dodok-runner/claude ` 를 붙여(`CLAUDE_CONFIG_DIR=~/.dodok-runner/claude claude`) 그 디렉터리에 로그인하고, 4번 설정의 `programs.claude` 에 `"configDir": "~/.dodok-runner/claude"` 를 적는다. 전용 로그인이면 대화 기록도 그 디렉터리에 따로 남고, macOS 키체인 항목도 디렉터리마다 따로다(ADR 0007 「함정」). 이메일이 걱정되면 러너 전용 Claude 계정으로 로그인한다.
   **Codex 도 쓰려면** `codex login` 을 한 번 더 한다. 러너는 평소 로그인(`~/.codex`)을 쓰고, 설정에 `programs.codex.configDir` 을 적으면 전용 로그인이다(`CODEX_HOME=<그 폴더> codex login`). 붙은 뒤 앱의 「실행 설정」 에서 「Codex 켜기」 를 켠다. 샌드박스를 쓸 수 없는 머신(Docker 기본 설정 등)에서는 「사용할 수 없음」 이다. 자세한 것은 `docs/manual/ko/how-to/connect-a-runner.md` 「Codex 쓰기」.
   **OpenCode 도 쓰려면** `opencode auth login` 을 한 번 한다. 러너는 평소 로그인을 쓰고, 설정에 `programs.opencode.configDir` 을 적으면 전용 로그인이다(`XDG_DATA_HOME=<그 폴더> opencode auth login --standalone`). 확인한 버전(2.5.1, 2.6.7, 2.7.0)에서만 실행한다. 자세한 것은 같은 문서 「OpenCode 쓰기」.
4. **[R] 설정 — 처음 실행하면 터미널이 묻는다.** 설정 파일(`~/.dodok-runner/config.json`, 다른 자리면 `dodok-runner --config <경로>`)이 없을 때 터미널에서 `dodok-runner` 를 띄우면 차례로 묻는다(대괄호 안은 Enter 로 받는 기본값).
   1. **서버 주소** — 1번의 「서버 주소」 값. `http://`·`https://` 가 아니면 다시 묻는다.
   2. **러너 토큰** — 1번의 원문. 화면에 찍히지 않는다(서버 주소 칸에 토큰까지 한꺼번에 붙여 넣어도 찍히지 않는다). 설정 파일과 같은 디렉터리의 `token`(기본 `~/.dodok-runner/token`, 디렉터리 0700, 파일 0600)에 쓰고 설정에는 `tokenFile` 로만 적는다 — `--config` 로 러너를 둘 띄우면 토큰도 갈린다.
   3. **보안 제한** — 「보안 제한: 앱에서 정하는 루트와 권한을 이 컴퓨터에서 더 좁힙니다. 없으면 앱 설정을 그대로 사용합니다.」 다음 「보안 제한을 둘까요? (y/N)」. 기본은 두지 않는다 — 루트·권한 상한은 붙은 뒤 앱(6번)에서 정한다. `y` 면 아래 4·6번을 보안 제한(`ceiling`)으로 묻는다.
   4. **보안 제한 루트**(보안 제한을 둘 때만) — 경로(기본: 지금 디렉터리, `~` 를 푼다, 있는 디렉터리여야 한다)와 라벨(기본: 디렉터리 이름). `id` 는 라벨에서 영문 소문자·숫자·`-` 로 만든다(한글뿐이면 `root`, 겹치면 `-2`). 「루트를 더 추가할까요? (y/N)」로 16개까지.
   5. **Claude Code** — 묻지 않고 보여 준다: 러너가 쓸 CLI(「설치본 2.1.322 (<경로>)」 또는 「내장 2.1.283」)와 로그인 디렉터리 유무(없으면 「claude 를 열어 /login 하세요」 — 3번).
   6. **권한 상한**(보안 제한을 둘 때만) — `default`(기본)·`acceptEdits`·`plan`·`auto`·`bypassPermissions` 중 번호로. 끝의 둘을 고르면 「승인 카드 없이 실행됩니다. 이 권한을 허용한 사람에게 책임이 있습니다」를 보이고 「이 권한으로 설정할까요? (y/N)」 — `y` 가 아니면 다시 고른다.

   만든 설정을 보여 주고(토큰은 빼고) 「저장하고 시작할까요? (Y/n)」 — 저장(0600)하고 곧바로 5번처럼 붙는다. `Ctrl+C` 나 입력 끝(EOF)이면 아무것도 쓰지 않고 끝난다. 보안 제한을 두지 않으면 파일에는 `serverUrl`·`tokenFile` 만 적힌다. 터미널이 아니면(서비스·파이프) 묻지 않고 「설정 파일이 없습니다 … 터미널에서 dodok-runner 를 실행하면 설정을 만듭니다」로 끝난다. 설정 파일이 있는데 깨졌으면 덮지 않고 오류로 끝난다. **다시 만들기**는 `dodok-runner setup` — 설정이 있으면 덮기 전에 묻고, 덮으면 옛 파일을 `config.json.bak` 으로 둔다. 지금 값(서버 주소·토큰·보안 제한 루트·권한 상한)이 기본값이다. 지금 설정에 보안 제한이 있으면(아래 옛 모양 포함) 보안 제한 질문이 「보안 제한을 둘까요? (Y/n)」로 기본이 둔다이고, 옛 모양 파일이면 그 값 전체를 `ceiling` 아래로 옮겨 새 모양으로 쓴다 — Enter 만으로 보안 제한이 풀리지 않는다. ⚠ 여기서 `n` 이면 보안 제한을 걷는다 — 그 러너는 앱 설정만으로 돈다. 보안 제한 루트는 하나씩 「그대로 둘까요? (Y/n)」로 묻고 남긴 루트의 `id` 는 바뀌지 않는다(앱의 루트·프로젝트가 그 `id` 로 가리킨다 — 바뀌면 「루트 없음」). 새로 더한 루트의 `id` 는 지금·뺀 루트의 `id` 와 겹치지 않게 만든다. 디렉터리가 없어진 루트는 알리고 뺀다. 묻지 않는 키(머신 값 `botsDir`·`remoteUpdate`·`configDir`·`executable`, 보안 제한의 `maxConcurrentRuns`·`browse`·`appMcp`·`disallowedTools`·`allowedToolsCeiling` 등)는 그대로 둔다. **토큰만 바꾸기**는 `dodok-runner token` — 새 토큰을 숨김 입력으로 받아 그 설정의 `tokenFile` 자리에 쓰고 설정 파일은 건드리지 않는다. 설정이 없거나 `tokenFile` 이 없으면(env 토큰) 무엇을 할지 한 줄로 알리고 끝난다. 둘 다 터미널에서만 돈다.

   **고급 — 직접 쓰기.** 설정 파일을 손으로 써도 된다(AI 에게 맡기는 길도 이렇게 쓴다). 정본은 `packages/claude-runner/src/config.ts` 의 `RunnerConfigFile`(새 모양)·`LegacyRunnerConfig`(옛 모양) — 모르는 키는 거절한다. 토큰은 설정 파일 본문에 적지 않는다(적으면 러너가 설정 오류로 거절한다) — `tokenFile`(0600 이 아니면 러너가 켤 때마다 경고한다) 또는 env `DODOK_RUNNER_TOKEN`. env 로 줄 때는 `tokenFile` 키를 뺀다 — 키가 있으면 env 는 무시되고 파일을 못 읽으면 끝난다. 보안 제한 없는 기본 꼴:
   ```json
   {
     "serverUrl": "https://<도메인>",
     "tokenFile": "~/.dodok-runner/token"
   }
   ```
   보안 제한을 둔 꼴(이 머신에서 루트를 `~/src` 안으로, 권한 상한을 `default` 로, 작업 디렉터리 밖 접근을 막음으로 묶는다 — 적지 않은 칸은 보안 제한이 없다):
   ```json
   {
     "serverUrl": "https://<도메인>",
     "tokenFile": "~/.dodok-runner/token",
     "ceiling": {
       "roots": [
         { "id": "src", "path": "~/src", "label": "내 저장소들" }
       ],
       "programs": {
         "claude": {
           "maxPermissionMode": "default",
           "allowOutsideWorkdir": false
         }
       }
     }
   }
   ```
   **머신 값**(앱으로 옮기지 않는다):
   - `serverUrl` — 공개 주소(`https://<도메인>`). 웹의 「서버 주소」 값은 `DODOK_BRIDGE_URL`(없으면 `PUBLIC_URL`)의 오리진이다.
   - `programs.<프로그램>.configDir`·`executable` — 둘 다 선택이다(프로그램 키는 지금 `claude` 하나). `configDir` 을 적지 않으면 평소 Claude Code 로그인(`~/.claude`, 러너를 띄운 셸에 `CLAUDE_CONFIG_DIR` 이 있으면 그 자리), 적으면 그 디렉터리의 전용 로그인(3번 「러너 전용 로그인을 따로 쓰려면」). 빈 문자열은 거절한다 — 평소 로그인을 쓰려면 줄을 지운다. 러너 상세의 프로그램 줄에 로그인 상태 뒤 「(평소 로그인)」·「(전용 로그인)」으로 보인다. `executable` 은 `~` 를 푼다 — 적지 않으면 러너를 띄운 셸의 `PATH` 에서 처음 찾은 `claude`, 그것도 없으면 SDK 에 든 번들 CLI 로 돈다. 적으면 그 실행 파일로 돌고, 그 경로가 없거나 실행할 수 없으면 번들로 돌아가지 않는다 — 프로그램 줄이 「쓸 수 없음 · 설정의 executable 이 없거나 실행할 수 없습니다 …」이고 그 에이전트를 부르면 `program` 카드다. 빈 문자열은 거절한다. 판본은 러너가 붙을 때마다 그 실행 파일의 `claude --version` 으로 읽어(5초 제한) 프로그램 줄에 「2.1.322 (설치본)」처럼, 번들이면 SDK 에 든 판 「(내장)」으로 보인다 — `claude` 를 업데이트하면 러너를 다시 띄우거나 다시 붙은 뒤에 바뀐다(도는 러너는 붙은 때 고른 실행 파일을 계속 쓴다). 판을 못 읽으면 판 없이 「(설치본)」만 보이고 실행은 그대로 한다. 프로그램을 켜고 끄는 것은 앱(아래 실행 설정)이다 — 여기 적었다고 켜지지 않는다.
   - `remoteUpdate` — 기본 `true`, `false` 면 웹의 「업데이트」를 거절한다(아래 「업데이트」). `botsDir` — 봇 폴더 자리(기본 `~/.dodok-runner/bots`, 봇마다 그 아래 폴더를 러너가 만든다). 둘 다 앱으로 옮기지 않는다 — 앱이 보안 제한 루트 밖에 쓰기 가능한 폴더를 만들 길을 두지 않는다.

   **실행 설정** — 앱의 「실행 설정」 카드에서 정하는 칸이고, 보안 제한(`ceiling`)에 같은 이름으로 적으면 그 칸을 이 머신에서 묶는다. 보안 제한 없는 새 러너의 첫 값은 안전한 기본값이다 — Claude Code 켜짐·권한 상한 `default`·작업 디렉터리 밖 접근 막음·앱 MCP `http`·동시 실행 3·둘러보기 켜짐·루트 없음. 넓히는 것(루트 더하기·권한 상한 `auto`·`bypassPermissions`·밖 접근 허용·앱 MCP `all`)은 앱의 확인 대화상자 「권한을 확대할까요?」를 거친다.
   - **루트** — 에이전트가 돌 수 있는 디렉터리(16개까지). **루트가 경계다** — 앱의 프로젝트는 루트 안의 디렉터리이고(숨김 디렉터리도 경로를 적으면 프로젝트로 만들 수 있다), 루트 밖(`..`·밖을 가리키는 링크)은 러너가 거절한다. 러너는 링크를 푼 자리로 쥔다. 루트마다 고정 `id` 가 있고 앱의 프로젝트가 그 `id` 로 루트를 가리킨다 — ⚠ **루트를 빼면 그 루트의 프로젝트가 모두 「루트 없음」이 되고** 그 에이전트를 부르면 「러너 설정이 이 에이전트를 허용하지 않습니다(root)」 카드다(되돌리면 「다시 실행」이 돈다). 앱에서 루트를 더하는 꼴은 둘이다 — 보안 제한에 루트가 없으면 **러너 머신의 절대 경로**(`~/src`·`/srv/app` — `~` 는 러너가 푼다), 보안 제한에 루트가 있으면 **보안 제한 루트 + 그 아래 상대 경로**. ⚠ **보안 제한에 루트가 없는 러너는 앱이 정한 절대 경로를 서버가 저장하고 러너에 보낸다** — 「호스트 경로는 서버로 가지 않는다」는 보안 제한에 루트를 둔 러너에서만 지켜진다. 그 러너는 서버로 루트 `id`·라벨만 보낸다(⚠ 보안 제한 루트의 `label` 을 꼭 적는다 — 안 적으면 디렉터리 이름(홈이면 계정 이름)이 라벨로 간다). 보안 제한의 `roots` 는 `id` 가 영문 소문자·숫자·`-`(1~32자)이고 러너 안에서 유일하며 `path` 가 있는 디렉터리여야 한다. `"roots": []` 는 루트 금지(봇만 도는 러너), `roots` 키가 없으면 루트 보안 제한이 없다.
     - **경로 확인** — 보안 제한에 루트가 없는 러너에서 앱이 경로 루트를 더하면, 러너가 붙어 있으면 저장 전에 그 경로가 있는 디렉터리인지 러너에 묻는다(있음·없음·디렉터리 아님·보안 제한 밖만 돌려준다 — 목록은 받지 않는다). 러너가 꺼져 있으면 「러너가 연결되어 있지 않습니다. 저장하면 다시 연결될 때 확인합니다.」와 함께 더해지고, 다시 붙은 뒤 러너가 판정해 쓸 수 없으면 그 루트 줄에 「루트 없음」·「디렉터리 아님」. 경로 확인은 한 사람이 둘러보기와 같은 한도(1분에 60번, `runnerBrowsePerMin`)까지다 — 넘으면 429.
     - **보안 제한 루트와 링크** — 보안 제한에 루트가 있으면 러너는 앱의 경로를 먼저 **적힌 글자 그대로**(`~` 만 풀고) 보안 제한 루트 안인지 본 뒤에 파일 시스템을 본다 — 보안 제한 밖 경로의 있음·없음이 새지 않게. 보안 제한 루트는 링크를 푼 자리로 쥐므로, 링크를 거친 경로(macOS 의 `/tmp` 대 `/private/tmp` 등)는 보안 제한 안이어도 「보안 제한 밖」이다 — 실제 경로로 적는다.
     - **머신에서 보안 제한 루트를 더하면** 러너가 붙을 때 서버가 그 루트를 앱의 루트에 「보안 제한과 같음」로 더한다. 서버는 그 러너에서 이미 본 보안 제한 루트 `id` 를 기억해 **처음 보는 것만** 더한다 — 앱에서 뺀 보안 제한 루트는 되살아나지 않는다. 머신의 보안 제한에서 빠진 루트는 앱에서 지우지 않고 「보안 제한 밖」으로 보인다.
   - **동시 실행 수**(`maxConcurrentRuns`) — 동시 CLI 수(1~16, 기본 3). 런 중 CLI 하나가 약 300 MiB 다. 넘치면 서버 쪽에 대기(`RUN_QUEUED`)로 보이고 자리가 날 때까지 기다린다 — 기다림도 그 에이전트의 런 상한(기본 없음, 에이전트 상세 「실행 시간 제한」) 안이다.
   - **둘러보기**(`browse`) — 끄면 앱의 디렉터리 둘러보기를 거절한다(경로를 직접 적어 프로젝트를 더하는 것은 된다).
   - **프로그램** — 앱에서 켜고 끈다(지금은 Claude Code 하나). 보안 제한에 `programs` 를 적으면 거기 적은 프로그램만 켤 수 있다.
   - **권한 상한**(`maxPermissionMode`) — 앱이 에이전트에 줄 수 있는 권한 모드의 상한. 순서는 `plan` < `dontAsk` < `default` < `acceptEdits` < `auto` < `bypassPermissions`(기본 `default`). `auto`(모델 분류기가 승인)·`bypassPermissions`(묻지 않음)는 **승인 카드 없이** 돈다 — 그 상한을 연 사람이 책임을 진다. 「쓰기 도구는 승인 카드」는 상한이 이 둘을 열지 않은 러너에서만 보장된다. 두 모드는 러너 0.11.0 부터 받는다. **허용 도구 상한**(`allowedToolsCeiling`)이 목록이면 앱의 에이전트 「허용 도구」는 그 부분집합이어야 하고(없으면 상한 없음 — 그래도 권한 모드와 승인이 남는다), **금지 도구**(`disallowedTools`)는 늘 막는다. 보안 제한 칸이면 권한 상한은 둘 중 낮은 것, 금지 도구는 합집합, 허용 도구 상한은 교집합이다. ⚠ **서버나 앱 계정(그 러너의 주인·admin)을 손에 넣은 사람이 넘지 못하는 것은 보안 제한에 적은 칸뿐이다** — 보안 제한이 없는 러너는 앱 설정이 곧 실효값이다. 실효값을 넘는 에이전트는 런마다 러너가 거절하고 채널에 「러너 설정이 이 에이전트를 허용하지 않습니다(<항목>). 러너 상세의 실행 설정이나 러너의 보안 제한을 확인하세요」 + 「다시 실행」 카드가 남는다(항목은 `root`·`program`·`permissionMode`·`allowedTools`·`outsideWorkdir`). 프로젝트 폴더가 없거나 루트 밖이면 항목 대신 그 까닭과 할 일을 말한다.
   - **작업 디렉터리 밖 접근 허용**(`allowOutsideWorkdir`) — 앱에서 에이전트의 「작업 디렉터리 밖 접근 허용」을 켤 수 있는가(기본 막음). 열면 켠 에이전트의 런은 Claude Code 가 파일 시스템 루트(`/`)를 작업 디렉터리로 더해 돈다 — 루트 밖 파일도 「작업 디렉터리 밖」이라는 이유로는 묻지 않고 읽고(권한 모드가 허용하면) 쓴다. 권한 모드·금지 도구·허용 도구 상한은 그대로 걸린다 — 다만 **권한 모드가 「계획(plan)」·「묻지 않고 거절(dontAsk)」이어도 밖 읽기는 묻지 않고 열린다**(그 모드가 막는 것은 쓰기·셸이고, 작업 디렉터리 안 읽기는 원래 묻지 않는다). 읽기까지 막으려면 금지 도구·허용 도구 상한으로 읽기 도구를 빼야 한다. **루트가 경계라는 위 약속은 이 값을 열지 않은 러너에서만 맞다** — 열면 에이전트가 이 계정이 읽을 수 있는 파일(`~/.ssh` 등)에 닿는다. 켠 에이전트의 답·승인 카드·활동 탭은 밖 경로를 가리지 않는다 — 이 머신의 사용자 이름·폴더 구조가 그 대화를 보는 사람에게 보인다. 막혔는데 켠 에이전트는 `outsideWorkdir` 카드다. 열면 러너 상세의 프로그램 줄 끝에 「작업 디렉터리 밖 접근 허용」이 붙는다.
   - **앱 MCP**(`appMcp`·`appMcpCommands`) — 봇 상세에서 적은 MCP 서버를 어디까지 받는가 — `off`(모두 막음)·`http`(원격 http·sse 만, 로컬·사설 주소는 막음 — 기본)·`all`(stdio 명령까지). `all` 은 앱의 러너 주인·admin 을 이 머신에서 코드를 돌려도 되는 사람으로 믿는다는 뜻이다. `appMcpCommands` 는 `all` 일 때 stdio 명령의 실행 파일 이름 허용 목록이다 — 앱 화면에는 칸이 없어 보안 제한(`ceiling.appMcpCommands`)에 적는다. 보안 제한 칸이면 더 좁은 쪽(`off` < `http` < `all`), 명령 목록은 교집합이다.
   - 권한 모드에서 미리 허용하지 않은 쓰기 도구(파일 쓰기·명령 실행 등)를 CLI 가 물으면 채널에 **도구 승인 카드**가 뜨고 admin 이상이 결정한다(10분 안에 아무도 안 누르면 거절). 「항상 허용」은 그 세션에만 걸리고 설정 파일·작업 디렉터리의 설정에는 쓰지 않는다. CLI 가 읽기 전용으로 보는 명령 일부(`git log` 등)는 규칙이 없어도 묻지 않고 돌린다(ADR 0007 「질문별」 권한 콜백). 러너는 `mcp__dodok__post`(채널에 카드·파일 보내기)를 늘 허용하고, 채널이 아니라 러너 머신에 묻거나 알리는 `AskUserQuestion`·`PushNotification` 과 턴이 끝난 뒤에 도는 예약·원격 실행 도구(`ScheduleWakeup`·`CronCreate`·`CronDelete`·`CronList`·`RemoteTrigger`)는 늘 막는다 — 실효 금지 도구와 합친다(정본 `packages/claude-runner/src/drivers/claude/run.ts` 의 `RUNNER_DISALLOWED_TOOLS`).
   - 러너는 작업 디렉터리의 `CLAUDE.md`·`.claude/settings.json` 을 읽지 않는다(`settingSources: []`). 계정의 claude.ai 커넥터도 붙이지 않는다.

   **설정이 러너에 닿는 길** — 러너가 붙을 때 서버가 hello 답에 그 러너의 앱 설정을 싣고, 러너는 버전과 상관없이 그것을 정본으로 쓴다(서버 DB 를 새로 만들어 버전이 낮아져도 앱의 값이 닿는다). 앱 설정 행이 없는 서버(예: 이 기능 전 백업으로 복원)에 보안 제한 없는 러너가 붙으면 안전한 기본값(루트 없음·권한 상한 default)으로 시작한다 — 러너가 캐시한 값을 보안 제한으로 오인하지 않으려는 것이라, 루트는 앱에서 다시 더한다(머신 보안 제한이 있는 러너는 그 보안 제한 값으로 채워진다). 붙어 있는 동안 앱에서 저장하면 서버가 곧바로 보내고, 러너는 지금보다 새 버전만 적용한다. 런은 러너가 그 런을 받을 때의 값으로 끝까지 판정한다 — 동시 실행 수에 막혀 러너 대기열에 서 있던 런도 받을 때의 값이고, 새 설정은 그 뒤에 받는 런부터다. 러너가 붙을 때 알리지 않은 프로그램(꺼져 있던 프로그램)을 앱에서 새로 켜면, 설치·로그인 상태를 알기 위해 러너가 다시 붙어야 쓸 수 있다. 러너는 받은 설정을 설정 파일 옆 `settings-cache.json`(0600, 서버 주소별)에 두어 서버에 붙기 전에도 마지막 설정으로 돈다 — 이 기능을 모르는 옛 서버에 붙으면 캐시 → 없으면 보안 제한 값 → 없으면 루트 없이 돈다. 거꾸로 이 기능을 모르는 옛 러너는 로컬 설정만 쓰고, 앱의 「실행 설정」은 「이 러너 버전은 앱 설정을 받지 않습니다. 러너를 업데이트하세요.」와 읽기 전용 값이다.

   **옛 모양 파일** — `ceiling` 키 없이 최상위에 `roots`(와 `maxConcurrentRuns`·`browse`·`appMcp`·`programs.<p>.maxPermissionMode` 등)를 적은 파일은 **그 값 전체를 보안 제한으로 읽는다** — 업데이트만으로 조용히 풀리지 않는다. 보안 칸은 적지 않은 기본값까지 보안 제한이다 — 적지 않은 `allowOutsideWorkdir`(막음)·`appMcp`(`http`)·`maxPermissionMode`(`default`)·적지 않은 프로그램(금지)·`roots`(그 목록, 빈 목록이면 루트 금지). 보안과 무관한 `maxConcurrentRuns`·`browse` 는 적었을 때만 보안 제한이다. 러너는 시작할 때 「이 설정 파일의 값은 보안 제한으로 적용됩니다. 앱에서 설정을 수정하려면 dodok-runner setup으로 새로 만들거나 값을 ceiling 아래로 이동하세요」를 한 번 찍는다. 그 러너가 처음 붙으면 앱의 실행 설정도 그 보안 제한 값으로 채워져 실효값이 지금까지와 같다. 보안 제한을 풀려면 `dodok-runner setup` 에서 보안 제한 질문에 `n` 으로 답하거나, 파일을 새 모양으로 고쳐 쓴다. `ceiling` 과 옛 최상위 `roots` 를 한 파일에 함께 적으면 「설정 파일 오류: ceiling과 이전 형식의 최상위 roots를 함께 둘 수 없습니다. 이전 값을 ceiling 아래로 이동하세요」로 거절한다 — 새 모양에서 옛 최상위 실행 키(`maxConcurrentRuns`·`browse`·`appMcp` 등)는 모르는 키로 거절한다.
   - ⚠ 더 옛 설정(에이전트를 이 파일의 `agents` 에 적던 판)은 「에이전트는 이제 앱에서 만듭니다. 설정에서 agents를 삭제하고 roots를 입력하세요」 한 줄을 찍고 끝난다.
5. **[R] 실행** — `dodok-runner`(4번 마법사로 만들었으면 저장한 뒤 이미 돌고 있다). 첫 줄에 러너·SDK·내장 Claude Code 판본과 루트(id·라벨)·프로그램·동시 수, 이어서 실제로 쓰는 CLI(`Claude Code 설치본 2.1.322` 또는 `Claude Code 내장 2.1.283` — 경로는 찍지 않는다)와 `연결됨(서버 …)`. 그 러너 상세의 「러너 토큰」 줄에 「사용 중」과 「서버와 같은 빌드입니다」가 붙고, 같은 상세 머리가 「연결됨」·판본·루트 라벨·프로그램 줄( — 판본·설치본/내장·로그인·권한 상한·허용 도구 상한)가 생긴다. 러너는 전경에 머문다 — 터미널을 닫아도 돌게 하려면 아래 「백그라운드로 띄우기」.
6. **[웹·주인] 루트·프로젝트 더하기** — 보안 제한 없는 새 러너는 루트가 없다. 설정 → 에이전트와 연결 → 그 러너 상세의 「실행 설정」 카드에서 「루트 경로」(`~/src`·`/srv/app`)와 「루트 이름」을 적고 「루트 추가」(러너가 붙어 있으면 그 자리에서 경로를 확인한다) → 「저장」 → 「권한을 확대할까요?」의 「저장」. 권한 상한 등도 같은 카드에서 고친다(사용법은 `docs/guides/web-behavior.md` 「러너 상세」). 저장한 루트는 러너를 다시 띄우지 않아도 곧바로 「프로젝트 추가」의 루트 목록에 나온다 — 그 목록은 서버에 저장된 앱 설정의 루트이고, 러너가 마지막으로 「루트 없음」·「디렉터리 아님」·「보안 제한 밖」이라고 알린 루트는 고를 수 없다(러너가 아직 확인하지 않은 루트는 고를 수 있고, 프로젝트를 더할 때 러너가 그 자리를 판정한다). 그다음 그 러너 상세의 「프로젝트 추가」 → 루트 고르기 → 「둘러보기」(디렉터리만·숨김 제외·500개까지, git 저장소 표시) 또는 「직접 입력」(루트 안의 상대 경로 — 비우면 루트 자신) → 「확인하고 추가」. 서버가 러너에 그 자리를 물어 루트 밖·없음·파일이면 사유와 함께 거절한다. 같은 러너의 같은 자리는 하나다. 붙은 러너에만 더할 수 있다.
7. **[웹·주인] 에이전트 만들기** — 그 프로젝트 상세의 「에이전트 만들기」(러너·프로젝트는 그 프로젝트로 정해져 있다) → 프로그램(못 쓰는 것은 사유와 함께 흐리다) → 핸들·이름·모델·권한 모드(러너 상한까지만 고를 수 있다)·허용 도구(상한의 부분집합)·지시·DM 허용 → 「만들기」. 끊긴 러너로는 만들 수 없다. 채널에 넣고 멘션한다 — 에이전트는 그 프로젝트 디렉터리에서 돈다. 지시와 채널 프롬프트는 **매 런** 요청에 실리고, 지시나 채널 규칙(프롬프트·채널 지시·릴레이 정책)을 바꾸면 서버가 그 에이전트의 러너 세션을 다음 런에서 새로 연다 — 사람이 새 세션을 열 필요가 없고, 대가로 세션 이력(앞 도구 결과·긴 작업 문맥)을 잃는다(`docs/guides/agent-guide.md` 「러너 에이전트」). 프로그램은 만든 뒤 바꾸지 않는다(새 에이전트를 만든다), 프로젝트는 프로젝트 상세의 「이동」로만 바뀐다.

**AI 에게 맡기는 길** — [R] 에서 셸을 쓰는 AI 에이전트가 돌면 2~5번을 그 AI 에게 맡길 수 있다. 1번 발급 대화상자의 원문 바로 아래 「AI에게 설치 요청」에서 「복사」로 한 줄을 복사해 [R] 의 AI 에게 건넨다 — `<공개 오리진>/llms.txt 문서를 읽고 ‘러너 머신’ 절에 따라 이 머신에 dodok 러너를 설치해 줘. 러너 토큰: <원문>`(원문이 들어 있다 — 체크리스트 4 「AI 에게 맡기는 길」과 같은 규칙). `llms.txt` 의 「러너 머신」 절은 토큰을 `~/.dodok-runner/token`(0600)에 두고, 2번처럼 npm 레지스트리에서 `@dodok/runner` 를 설치해(옛 이름 uninstall 을 앞에 붙여) `dodok-runner --version` 을 본 뒤, 설정 파일을 만들고 `dodok-runner` 를 띄운다. 서버가 품은 러너 tgz 는 받지 않으므로 서버에 그 파일이 없어도 이 절은 그대로 나온다. 서버와 같은 빌드가 필요하면 사람이 2번의 「서버와 같은 빌드가 필요할 때」로 설치한다 — 토큰으로 받는 `GET /api/v1/setup/runner.tgz`(`Authorization: Bearer <러너 토큰>` — owner 세션 대신. 폐기된 토큰·브리지 토큰·틀린 값은 401 이고 브리지 실패 카운터에 센다)는 그대로 있다. 6·7번(루트·프로젝트·에이전트)은 사람이 앱에서 한다.

- **AI 가 멈추고 사람에게 묻는 자리** — 3번 Claude 로그인(AI 가 `claude auth status` 로 로그인돼 있는지 보고 — `claude` 명령이 없으면 위 번들 CLI 줄로 — 안 돼 있으면 사람이 `/login` 한다. AI 는 기다린다. 전용 로그인은 사람이 원한다고 할 때만), 4번 보안 제한을 둘지(두면 보안 제한 루트의 경로·라벨·id 와 권한 상한), 2번 설치가 실패할 때(권한 오류 `EACCES` 포함 — `sudo` 를 쓰지 않는다). 5번 `dodok-runner` 는 끝나지 않고 전경에 머무니, 출력에 `연결됨` 이 보이면 AI 가 사람에게 넘긴다(끄기는 Ctrl+C) — 사람이 설정 → 에이전트와 연결의 그 러너 상세에서 「연결됨」인지 본다.
- 안내서의 설정 예시는 4번의 보안 제한 없는 꼴(`serverUrl`·`tokenFile`)이다 — 루트·권한 상한은 사람이 6번에서 앱으로 정한다. 사람이 보안 제한을 원한다고 하면 AI 가 4번 「보안 제한을 둔 꼴」대로 `ceiling` 을 더한다.

**드러나는 것 넷** — 앱 화면에는 이 설명이 없다. 러너를 붙이기 전에 여기서 본다.

1. 러너가 쓰는 Claude 계정의 **이메일이 에이전트 문맥에 들어간다**(끌 방법이 없다) — 에이전트가 채널에 그 이메일을 쓸 수 있다. 기본은 이 머신의 평소 계정이다 — 걱정되면 러너 전용 계정으로 전용 로그인(3번)을 쓴다.
2. **채널 멤버 누구나 이 러너의 에이전트를 부를 수 있다** — 에이전트를 통해 러너 작업 디렉터리 안의 파일을 읽는다.
3. **토큰 하나가 그 러너의 모든 에이전트를 맡는다** — 토큰은 믿는 머신에만 준다. 새는 것이 걱정되면 「재발급」으로 원문을 바꾼다(아래 — 프로젝트·에이전트는 그대로).
4. **admin 은 루트 안 아무 디렉터리에서 상한까지의 도구로 에이전트를 만들 수 있고, 그 러너의 주인·admin 은 앱에서 루트·상한 자체를 넓힐 수 있다(서버를 손에 넣은 사람도)** — 루트는 좁게, 상한은 낮게. 서버·앱 계정과 상관없이 머신 주인이 쥐는 안전장치는 이 머신의 보안 제한(`ceiling`, 4번)뿐이다 — 팀의 admin 을 다 믿지 않거나 member 가 자기 컴퓨터의 러너를 팀에 내놓으면 보안 제한을 둔다.

**파일 보내기는 macOS·Linux 만** — 에이전트가 `post` 로 작업 디렉터리 안의 파일을 채널에 보낼 때 러너는 경로의 어느 성분도 링크가 아닌지 macOS 는 `O_NOFOLLOW_ANY`, Linux 는 `/proc/self/fd` 로 확인한다. 둘 다 없는 플랫폼에서는 파일을 거절한다(카드·글은 보낸다). 작업 디렉터리 밖(`..`·밖을 가리키는 링크·밖의 절대 경로)은 어느 플랫폼에서든 거절하고, 사유만 에이전트에게 돌려준다.

**끊김·끄기**

- **서버 재시작·네트워크 끊김·덮개 닫힘** — 러너가 그때 돌던 런을 멈추고, 1초~30초 백오프로 **스스로 다시 붙는다**. 서버는 그 런을 「@<에이전트> 실행이 실패했습니다: ADAPTER_UNAVAILABLE」 + 「다시 실행」으로 닫는다 — 다시 붙은 뒤 「다시 실행」은 같은 세션을 잇는다. 끊김은 운영 사건으로 남지 않는다(덮개를 닫으면 끊기는 것은 예상한 일이다) — 「설정 → 에이전트와 연결」의 접속 점과 운영 상태 카드의 「러너」 줄로 본다. 끊긴 동안 러너 상세는 「연결 끊김」 하나만 보인다(서버는 러너가 알린 루트·프로그램을 메모리에만 든다) — 다만 앱 설정을 받는 러너는 루트가 서버에 저장된 「실행 설정」의 것이라, 끊긴 동안에도 러너 머리 값 줄의 루트와 프로젝트 줄의 루트 라벨이 그대로 보인다(상태는 다시 붙은 러너가 판정한다). 프로그램 줄은 붙은 러너만 알린다.
- **토큰 폐기·다시 발급·같은 토큰으로 다른 러너가 붙음** — 서버가 끊은 것이라 러너는 도는 런을 멈추고(아래 「끄기」와 같이 최대 5초 기다린다 — CLI 가 남아 턴을 이어 가지 않게) 사유를 한 줄 찍고 **끝난다**(종료 코드 2 — 같은 토큰의 두 러너가 서로를 밀어내지 않게). 다시 띄워야 한다. 서버가 러너를 거절하면(핸드셰이크의 토큰 거절 `UNAUTHORIZED`, hello 의 판본 불일치 `PROTOCOL_MISMATCH`) 역시 같은 방식으로 끝난다 — 토큰을 확인하거나 러너를 다시 받는다. 인증 실패가 반복돼 주소가 막힌 것(`RATE_LIMITED`)은 끝나지 않고 풀릴 때까지 다시 시도한다(아래 「운영 화면」 레이트리밋 표의 `bridgeFail`).
- **끄기** — `Ctrl+C`(SIGINT) 또는 SIGTERM. 러너가 도는 런을 멈추고(최대 5초) 끝난다 — 그 런은 채널에 「@<에이전트> 실행이 실패했습니다: ADAPTER_UNAVAILABLE」 카드로 닫히고, 러너를 다시 띄운 뒤 「다시 실행」으로 같은 세션을 이어 간다. 대기열에 서 있던 런도 같다. 한 번 더 누르면 기다리지 않고 끝난다. ⚠ `kill -9` 는 쓰지 않는다 — 러너만 죽고 CLI 가 남아 그 턴을 끝까지 돈다(모델 비용이 들고, 채널에 없던 답이 세션 이력에 남는다 — `docs/superpowers/reports/2026-09-29-claude-runner-harness-live-smoke-report.md` 「19.4 새로 찾은 것 (코드는 고치지 않았다)」).

**백그라운드로 띄우기** — 터미널을 닫아도, 재부팅·로그인 뒤에도 돌게 하려면 `dodok-runner service` 로 OS 의 서비스 관리자(macOS launchd 사용자 LaunchAgent · Linux systemd 사용자 서비스)에 등록한다. 러너가 스스로 데몬이 되는 옵션은 없다. Windows 는 이 문서가 다루지 않는다(`service` 는 한 줄로 알리고 1 로 끝난다). 설계는 `docs/superpowers/specs/2026-11-27-runner-service-command-design.md`.

- **터미널 러너의 안내** — 터미널에서 띄운 러너는 시작 때 서비스 상태를 한 번 보고(상한 3초, 못 읽으면 말없이 넘어간다) 한 줄을 남긴다: 등록 안 됨이면 「백그라운드로 두려면: dodok-runner service install (재부팅 뒤 자동 시작)」, 등록됐지만 꺼져 있으면 「서비스가 꺼져 있습니다. 켜려면 Ctrl+C로 이 러너를 종료하고 dodok-runner service start」, 서비스가 돌고 있으면 경고 「서비스로 실행 중인 러너가 있습니다. 둘을 함께 실행하면 하나의 연결이 끊깁니다」. 서비스로 뜬 러너 자신은 남기지 않는다. 설계는 `docs/superpowers/specs/2026-12-03-runner-service-hint-design.md`.
- **먼저 터미널에서 한 번 띄운다** — 서비스로 띄운 러너는 터미널이 아니라 설정을 묻지 않고 끝난다. 위 3~5번으로 Claude 로그인·설정 파일(`~/.dodok-runner/config.json`)·토큰 파일을 만들고 `연결됨` 을 본 뒤 `Ctrl+C` 로 끈다.
- **등록** — 러너가 잘 돌던 **그 터미널에서** `dodok-runner service install`(다른 설정이면 `--config <경로>`). install 은 `--check-config` 와 같은 검사를 먼저 하고, 실패하면 사유를 찍고 아무것도 쓰지 않는다. 토큰은 `tokenFile` 이어야 한다 — env `DODOK_RUNNER_TOKEN` 으로만 토큰을 주는 설정은 거절한다(서비스에는 env 를 넘기지 않는다). 실행 줄은 지금 프로세스의 절대 경로(node 를 띄운 경로 + 러너 진입 파일의 실제 경로 + 기본 자리가 아니면 `--config <절대 경로>`)로 짓고, env 는 **지금 셸의 `PATH`**(설치본 `claude`·npm 을 찾는 데 쓴다)·`DODOK_RUNNER_SERVICE`·`DODOK_RUNNER_SERVICE_NAME`(그 서비스 자신의 이름 — 원격 업데이트가 이 이름을 다시 시작한다) 셋만 싣는다 — 셸의 `CLAUDE_CONFIG_DIR` 같은 다른 env 는 가지 않으니 전용 로그인은 설정의 `configDir` 로 적는다. 이미 등록돼 있으면 파일을 새로 쓰고 다시 띄운다(그 파일이 install 이 만든 것이 아니면 — 생성 파일 첫머리의 「dodok-runner service install 이 만든 파일」 주석이 없으면 — 「직접 작성한 서비스 파일을 덮어씁니다. 이전 파일은 <경로>.bak」 을 찍고 옛 파일을 `.bak` 으로 남긴다) — 서비스에 박히는 node 는 띄운 경로(Homebrew 면 `/opt/homebrew/bin/node`)다 — brew upgrade 뒤에도 그대로 뜬다(띄운 경로가 절대 경로가 아니면 `PATH` 의 첫 `node`, 그것이 지금 node 와 다른 파일 — mise·asdf shim 등 — 이면 실제 경로 `process.execPath`). node 판을 바꾸거나 러너를 다른 자리에 깔았으면 `install` 을 다시 부른다(같은 자리에 `npm i -g` 로 올렸으면 `restart` 로 된다). 그 뒤 `dodok-runner service logs -f` 로 `연결됨` 을 본다. 같은 토큰으로 터미널에 러너가 남아 있으면 서비스 쪽이 붙고 터미널 쪽은 코드 2 로 끝난다. Linux 는 `loginctl enable-linger` 도 시도한다 — 실패하면(권한) `sudo loginctl enable-linger <사용자>` 를 한 번 돌리라고 알린다(없으면 로그인한 동안만 돈다). 서비스 이름은 기본 설정이면 `chat.dodok.runner`(launchd)·`dodok-runner`(systemd), 다른 `--config` 면 그 절대 경로 sha256 앞 8자를 붙인 `chat.dodok.runner.<h>`·`dodok-runner-<h>` 다 — 이름은 `service status --json` 의 `name` 으로 본다. 이 판 전에 다른 `--config` 로 등록한 서비스는 옛 이름 그대로 쓴다(그 서비스의 `status`·`restart`·`install` 이 옛 이름을 잡는다). 그때 기본 설정의 `install` 은 그 서비스를 덮지 않고 「이 서비스 이름은 다른 설정(<경로>)이 쓰고 있습니다 — …」로 1 로 끝나고, 기본 설정의 `status --json` 은 등록 안 됨으로 본다 — 그 서비스를 먼저 지우거나(`service uninstall --config <그 경로>`) 기본 설정을 쓰지 않는다.
- **원격 업데이트** — 서비스로 띄운 러너도 웹의 「업데이트」를 받는다. 설치·`--check-config`·되돌리기는 터미널과 같고, 마지막에 분리된 러너를 띄우는 대신 서비스 관리자에게 다시 시작을 맡긴다(macOS `launchctl kickstart -k gui/<uid>/chat.dodok.runner`, Linux `systemctl --user --no-block restart dodok-runner` — 기본 설정의 이름이다. 다른 `--config` 의 서비스는 서비스 파일 env `DODOK_RUNNER_SERVICE_NAME` 의 이름 `chat.dodok.runner.<h>`·`dodok-runner-<h>` 를, 그 env 가 없는 서비스 파일(이 판 전에 등록했거나 손으로 쓴 것)은 옛 이름을 쓴다) — 새 판도 같은 서비스로 뜬다. `remoteUpdate: false` 는 필요 없다. 그 명령이 곧바로 실패하거나 60초 안에 러너를 끝내지 않으면(손으로 쓴 서비스 파일의 라벨·유닛 이름이 다름, SSH 세션이라 launchd 도메인이 다름 등) 러너는 로그에 사유와 「다음 다시 시작 때 새 판으로 뜹니다 — 지금 바꾸려면 dodok-runner service restart」를 남기고 지금 판으로 다시 붙는다(새 판은 이미 깔려 있다).
- **다시 띄우는 조건** — 러너는 네트워크·서버가 끊겨도 스스로 다시 붙으므로(위 「끊김·끄기」) 서비스 관리자가 다시 띄울 일은 거의 없다. 러너가 **스스로 끝나는** 것은 사람이 손봐야 하는 경우다: 종료 코드 1(설정 오류)·2(토큰 폐기·다시 발급·같은 토큰의 다른 러너·`UNAUTHORIZED`·`PROTOCOL_MISMATCH`). 코드 2 를 다시 띄우면 옛 토큰으로 되풀이해 붙다가 그 주소가 잠시 막히므로 생성하는 설정은 2 를 다시 띄우지 않는다. 끌 때 서비스 관리자가 보내는 SIGTERM 은 `Ctrl+C` 와 같다(도는 런을 멈추고 최대 약 11초 뒤 끝난다) — 생성하는 설정은 30초를 기다린다.

| 하려는 일 | 명령 |
| --- | --- |
| 등록·다시 등록(node·러너 자리나 설정 자리를 바꾼 뒤) | `dodok-runner service install [--config <경로>]` |
| 상태(등록·실행 중·pid·마지막 종료 코드·로그 자리) | `dodok-runner service status` |
| 로그(끝 200줄, `-f` 면 따라간다) | `dodok-runner service logs [-f]` |
| 다시 시작(설정·토큰을 바꾼 뒤, 손으로 `npm i -g` 로 올린 뒤) | `dodok-runner service restart` |
| 멈춤(SIGTERM — 다음 로그인에 다시 뜬다)·시작 | `dodok-runner service stop` · `dodok-runner service start` |
| 서비스 해제(설정·토큰·로그는 남긴다) | `dodok-runner service uninstall` |

- **스스로 끝났으면 로그의 마지막 줄을 본다** — `status` 가 코드 2 면 「토큰이나 버전 문제입니다. 로그의 마지막 줄을 확인하세요」를 붙인다(토큰이면 `dodok-runner token` 으로 새 토큰을 넣고 `restart`, 판본이면 러너를 올리고 `restart`). 서비스 관리자는 이 경우 다시 띄우지 않는다.
- **토큰을 다시 발급할 때** — `service stop` 뒤 `dodok-runner token` 을 터미널에서 돌리고 `service start`(아래 「토큰 재발급」의 ⚠ 와 같다).
- **`kill -9` 를 쓰지 않는다** — 위 「끊김·끄기」. 끄기는 `service stop` 으로.
- macOS 로그(설정 디렉터리 옆 `logs/runner.log`, 기본 `~/.dodok-runner/logs/runner.log`)는 저절로 잘리지 않는다 — 커지면 서비스를 멈추고 파일을 비운다. Linux 로그는 journal(`journalctl --user -u dodok-runner`)이다. 전경에서 잠깐 띄우는 것으로 충분하면 서비스 대신 `tmux`·`screen` 세션 안에서 `dodok-runner` 를 띄우고 세션에서 빠져나와도 된다. `nohup dodok-runner &` 는 쓰지 않는다 — 러너가 SIGHUP 을 끄기 신호로 받으므로(위 「끊김·끄기」) 터미널을 닫으면 같이 끝난다.

**직접 쓰려면** — `service install` 이 짓는 파일과 값이 같다(정본 `packages/claude-runner/src/service.ts` — 실행 줄만 다르다: install 은 node 와 러너 진입 파일의 절대 경로를 따로 적고 `PATH` 를 따옴표로 감싼다). 손으로 쓸 때는 러너가 잘 도는 터미널에서 `command -v dodok-runner`(실행 파일 경로)와 `echo "$PATH"` 를 적어 아래 `<RUNNER>`·`<PATH>` 자리에 넣는다(`~` 는 쓰지 않고 절대 경로로). 서비스 관리자는 로그인 셸의 `PATH` 를 읽지 않는다 — `PATH` 를 넘기지 않으면 `dodok-runner` 의 `#!/usr/bin/env node` 가 `node` 를 못 찾고(mise·nvm·Homebrew 의 node), 러너가 설치본 `claude` 대신 번들 CLI 로 돈다. `DODOK_RUNNER_SERVICE` 를 빼면 원격 업데이트가 새 판을 서비스 **밖에** 분리된 프로세스로 띄운다 — 그때는 `"remoteUpdate": false` 로 끄고 손으로 올린 뒤 서비스를 다시 시작한다.

macOS — 사용자 LaunchAgent(로그인하면 뜬다. 로그인 키체인의 Claude 로그인을 그대로 쓴다). `~/Library/LaunchAgents/chat.dodok.runner.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>chat.dodok.runner</string>
  <key>ProgramArguments</key>
  <array><string><RUNNER></string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string><PATH></string>
    <key>DODOK_RUNNER_SERVICE</key><string>launchd</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <!-- 비정상 종료(신호로 죽음)만 다시 띄운다 — 코드 1·2 는 사람이 본다 -->
  <key>KeepAlive</key><dict><key>Crashed</key><true/></dict>
  <key>ExitTimeOut</key><integer>30</integer>
  <key>StandardOutPath</key><string>/Users/<사용자>/.dodok-runner/logs/runner.log</string>
  <key>StandardErrorPath</key><string>/Users/<사용자>/.dodok-runner/logs/runner.log</string>
</dict>
</plist>
```

```bash
mkdir -p ~/.dodok-runner/logs          # launchd 는 로그 디렉터리를 만들지 않는다
plutil -lint ~/Library/LaunchAgents/chat.dodok.runner.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/chat.dodok.runner.plist   # 등록 + 시작
tail -f ~/.dodok-runner/logs/runner.log                                           # `연결됨` 을 본다
```

Linux — systemd 사용자 서비스. `~/.config/systemd/user/dodok-runner.service`:

```ini
[Unit]
Description=dodok runner
After=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
ExecStart=<RUNNER>
Environment=PATH=<PATH>
Environment=DODOK_RUNNER_SERVICE=systemd
# 코드 1·비정상 종료는 다시 띄우고, 2(토큰·프로토콜)는 다시 띄우지 않는다
Restart=on-failure
RestartPreventExitStatus=2
RestartSec=10
TimeoutStopSec=30

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now dodok-runner
loginctl enable-linger "$USER"     # 로그아웃해도·부팅하자마자 돌게(이게 없으면 로그인한 동안만 돈다)
journalctl --user -u dodok-runner -f
```

손으로 등록한 서비스의 명령(`dodok-runner service …` 가 부르는 것과 같다). 아래 이름은 기본 설정의 것이다 — `dodok-runner service install --config <경로>` 로 다른 설정을 등록했으면 `chat.dodok.runner.<h>`·`dodok-runner-<h>`(그 절대 경로 sha256 앞 8자, `service status --json` 의 `name`)로 바꿔 쓴다. 이 판 전에 다른 `--config` 로 등록한 서비스는 옛 이름 그대로다.

| 하려는 일 | macOS | Linux |
| --- | --- | --- |
| 상태·로그 | `launchctl print gui/$(id -u)/chat.dodok.runner` · `tail -f ~/.dodok-runner/logs/runner.log` | `systemctl --user status dodok-runner` · `journalctl --user -u dodok-runner -f` |
| 다시 시작(업데이트·설정·토큰을 바꾼 뒤) | `launchctl kickstart -k gui/$(id -u)/chat.dodok.runner` | `systemctl --user restart dodok-runner` |
| 멈춤(다음 로그인에 다시 뜬다) | `launchctl kill TERM gui/$(id -u)/chat.dodok.runner` | `systemctl --user stop dodok-runner` |
| 서비스 해제 | `launchctl bootout gui/$(id -u)/chat.dodok.runner` 뒤 plist 삭제 | `systemctl --user disable --now dodok-runner` 뒤 파일 삭제 |

**토큰 다시 발급** — 러너 상세의 「러너 토큰」 줄의 「재발급」(그 러너의 주인·admin 이상): 같은 러너의 원문만 바뀐다 — 옛 원문은 곧바로 안 통하고 그 토큰으로 붙은 러너는 끊겨 끝나며(위), 그 러너에서 돌던 런은 「다시 실행」 카드로 닫힌다. **프로젝트·에이전트·세션은 그대로 그 러너에 남는다.** 새 원문은 한 번만 보이고, 그 대화상자의 「AI에게 설치 요청」 줄은 설치가 아니라 「토큰만 바꾸고 다시 띄우기」다. 대화상자의 「실행」 칸은 `dodok-runner token` 이다 — 설정은 그대로 두고 새 원문만 `tokenFile` 자리에 넣는다(4번). ⚠ 다시 발급하면 **먼저 러너 서비스를 멈추고** `dodok-runner token` 으로 새 토큰을 넣거나 `tokenFile`(기본 `~/.dodok-runner/token`)에 직접 덮어쓴 뒤 띄운다 — 옛 토큰으로 되풀이해 붙으면 그 주소가 잠시 막힌다(실패 카운터). 폐기한 토큰은 다시 발급할 수 없다(새 토큰을 발급한다).

**러너 폐기·옮기기** — 토큰 「폐기」는 그 러너를 닫는다 — 프로젝트·에이전트는 남지만 런은 `ADAPTER_UNAVAILABLE` 이다. 다른 머신으로 옮기려면 새 토큰으로 그 머신에 러너를 붙이고, 그 프로젝트 상세의 「이동」(admin 이상)로 옮길 러너를 고른다 — 옮길 러너가 붙어 있고 **같은 루트 id·같은 상대 경로**에 디렉터리가 있어야 하며, 옮길 러너의 보안 제한(프로그램·권한 상한·도구 상한) 밖인 에이전트가 하나라도 있으면 아무것도 옮기지 않는다. 그 프로젝트의 에이전트가 함께 옮겨 가고 다음 런은 새 세션이다(세션 전사는 옛 머신에 남는다).

**업데이트** — 웹에서: 「설정 → 에이전트와 연결」의 러너 상세가 「판 X · 최신 Y」를 보이고, 최신(npm `@dodok/runner` 의 `latest`, 서버가 1시간 쥔다 — 서버가 `registry.npmjs.org` 에 나가야 한다)이 더 높으면 「업데이트」로 그 머신의 러너가 자기 npm 전역 자리(`<prefix>/lib/node_modules/@dodok/runner`)에 `npm install --global --prefix <prefix> @dodok/runner@<판>` 을 돌리고 같은 인자·env 로 스스로 다시 뜬다(도는 런이 있으면 거절). 다시 뜨기 전에 새 판을 지금 설정으로 `dodok-runner --check-config`(설정만 읽고 끝남, 상한 20초)로 돌려 보고, 0 이 아니면 옛 판으로 `npm install --global --prefix <prefix> @dodok/runner@<옛 판>` 되돌린 뒤 지금 러너가 그대로 붙어 있는다(웹에는 사유 한 줄). npm 레지스트리는 그 머신의 npm 설정 그대로다. 원격 업데이트를 받지 않으려면 그 머신의 러너 설정에 `"remoteUpdate": false` 를 넣고 러너를 다시 띄운다(기본은 받는다). `dodok-runner service install` 로 띄운 러너는 마지막 단계만 다르다 — 분리된 러너를 띄우는 대신 서비스 관리자에게 다시 시작을 맡겨(`launchctl kickstart -k` · `systemctl --user --no-block restart`) 새 판도 같은 서비스로 뜬다(위 「백그라운드로 띄우기」 — 그 명령이 실패하거나 60초 안에 러너를 끝내지 않으면 지금 판으로 다시 붙고, 새 판은 `dodok-runner service restart` 때 뜬다). 서비스 파일을 손으로 쓰면서 `DODOK_RUNNER_SERVICE` 를 빼면 새 판이 서비스 밖의 분리된 프로세스로 뜬다(systemd 는 주 프로세스가 끝나면 같은 cgroup 의 그 자식까지 거둘 수 있고, 끝나면 다시 띄우는 설정이면 두 러너가 같은 토큰으로 잠깐 서로를 밀어낸다) — 그때는 `remoteUpdate: false` 로 끄고 손으로 올린다. 손으로: npm 으로 깐 러너는 2번의 설치 줄을 다시 돌려 새 판으로 올리고 러너를 다시 띄운다(`npm i -g` 가 같은 이름을 덮는다 — 서비스로 띄웠으면 `dodok-runner service restart`). 서버를 올리면(아래 「업데이트」) 새 이미지가 그 커밋의 러너 tgz 를 품는다 — 「설정 → 에이전트와 연결」의 토큰 줄은 번들 sha256 으로 견주어 「서버와 같은 빌드입니다」나 「서버와 다른 빌드입니다 — npm 판이면 정상입니다. …」를 보인다. 다른 빌드는 경고가 아니다: npm 판은 서버와 커밋이 달라도 서버의 러너 프로토콜과 맞으면 그대로 붙는다(안 맞으면 러너가 `PROTOCOL_MISMATCH` 로 끝난다 — 아래 「문제 해결」). 서버와 같은 빌드가 필요하면 2번의 「서버와 같은 빌드가 필요할 때」로 다시 설치한다. 토큰·설정 파일·로그인은 그대로다. SDK 판본은 러너가 정확 핀으로 들고 오므로 [R] 에서 따로 올리지 않는다.

**봇의 도구(앱에서 적는 MCP)** — 봇 상세의 「도구」에 적은 MCP 서버를 이 머신이 어디까지 받을지는 러너 설정의 `"appMcp"` 가 정한다: `"http"`(기본 — 원격 http·sse 만, 로컬·사설 주소 제외)·`"off"`(모두 막음)·`"all"`(stdio 명령 서버도 — 앱의 이 러너 주인·admin 을 이 머신에서 코드를 돌려도 되는 사람으로 믿는다는 뜻이다). `"all"` 이면 `"appMcpCommands": ["npx", "uvx"]` 로 실행 파일 이름(basename)을 좁힐 수 있다 — 그래도 `args`·`env` 로 임의 코드가 돈다. 바꾸면 러너를 다시 띄운다. 러너는 런마다 이 설정으로 다시 판정하고 막은 서버는 로그 `bot mcp blocked <이름> <사유>` 한 줄로 남긴다. 자세한 것은 `packages/claude-runner/README.md` 「봇의 도구」. 봇의 업데이트 요청(「이 러너 설정 제어」)은 바로 보내지 않고 그 러너의 런이 모두 끝나면 보낸다(「업데이트 대기」 — `docs/guides/web-behavior.md`).

## 멤버 초대·비밀번호 재설정·비활성화

사람은 초대 링크로 들인다 — 공개 가입은 없고 메일도 보내지 않는다. 역할은 셋이다: **owner**(한 명 — 첫 설정에서 만든 계정), **admin**(에이전트 동작·비용 설정·채널의 세션 정책·세션 관리자·도구 승인·에이전트 등록·member 관리·운영 화면), **member**(채널에서 대화하기·채널 만들기·이름·설명·에이전트 넣기·빼기). 무엇을 누가 하는지의 표는 팀 스펙 `docs/superpowers/specs/2026-09-26-team-members-design.md` 「역할과 권한」 절이고, 서버가 요청마다 막는다(화면에서 숨기는 것은 편의다). 화면은 사이드바 하단 「설정」 → 「멤버」 탭(`/settings/members`, owner·admin).

**초대**

1. 「초대」 → 역할을 고른다(owner 는 멤버·관리자, admin 은 멤버만) → 「링크 만들기」.
2. 링크 `<PUBLIC_URL>/join/dit_…` 가 **한 번만** 보인다 — 서버는 해시만 저장해 다시 보여 줄 수 없다. 「복사」 → 메신저로 그 사람에게 건넨다 → 「복사했습니다」로 닫는다. 잃었으면 대기 중인 초대에서 「폐기」하고 새로 만든다.
   - 링크의 앞부분은 `.env` 의 `PUBLIC_URL` 이다. 실제 도메인(`https://<도메인>`)이 아니면 받은 사람이 엉뚱한 주소를 연다 — 틀렸으면 `.env` 를 고치고 `docker compose up -d` 뒤 새 링크를 만든다.
   - 링크는 **1회용·7일**이다. 대기 중인 초대(역할·만료)는 같은 화면 아래에 있고 「폐기」로 무효로 만든다(admin 은 관리자 초대를 폐기하지 못한다).
3. 받은 사람이 링크를 열어 핸들·표시 이름·이메일·비밀번호(12자 이상. 흔한 것과 핸들이 든 것은 거절한다)를 넣으면 곧바로 로그인돼 첫 채널로 간다. 2단계 인증이 필수인 서버면 그 전에 인증 앱이나 패스키를 등록한다. 핸들은 사람과 에이전트를 통틀어 겹칠 수 없다(비활성 멤버의 핸들도 그 사람 몫이다). 이미 다른 계정으로 로그인된 브라우저에서 열면 폼 위에 「지금 @<핸들> 로 로그인돼 있습니다 — 가입하면 이 브라우저는 새 계정으로 바뀝니다」가 뜬다.
4. 「초대가 만료되었거나 이미 사용되었습니다」가 뜨면 쓰였거나·만료됐거나·폐기된 링크다(까닭을 가르지 않는다) — 새 링크를 만든다. 「잠시 뒤 다시 시도하세요」는 한 주소(같은 사무실 NAT 포함)에서 초대 조회·가입·재설정이 1분에 20번을 넘은 것이다(위 「운영 화면」의 레이트리밋 표).

가입한 사람은 이메일과 비밀번호로 로그인한다(핸들이 영문 소문자와 숫자로 3자 이상이면 이메일 대신 핸들로도 된다). 채널은 워크스페이스 전원이 본다(에이전트와의 다이렉트 메시지는 주인만 — `docs/guides/web-behavior.md` 「다이렉트 메시지」 절) — 그 채널에 처음 쓰거나 멘션받으면 저절로 채널에 참여하고, 그때부터 에이전트가 받는 「참여자:」 줄에 실린다(`docs/guides/agent-guide.md` 「매 턴의 인바운드」 절).

**비밀번호 재설정** — 메일이 없으므로 관리자가 링크를 만든다.

1. 멤버 줄의 「재설정 링크」 → 확인(앞서 만든 그 사람의 재설정 링크는 쓸 수 없게 된다) → 링크 `<PUBLIC_URL>/recover#…` 가 한 번만 보인다 → 메신저로 건넨다. admin 은 member 에게만, owner 는 owner 를 뺀 누구에게나 만든다 — 링크를 쓸 때도 같은 규칙을 지금 역할로 다시 보고, admin 이 만든 링크는 대상이 admin 으로 오를 때 폐기돼 다시 member 로 내려가도 쓸 수 없다. **1회용·24시간.**
2. 받은 사람이 새 비밀번호를 정하고 로그인한다. **그 사람의 로그인(모든 기기의 세션과 열린 연결)은 모두 끊긴다.** 2단계 인증을 켠 사람은 로그인할 때 여전히 코드나 패스키가 필요하다.
3. 본인이 비밀번호를 알면 「설정」 → 「보안」 탭(`/settings/security`)에서 바꾼다 — 이 기기는 남고 다른 기기의 로그인은 끊긴다.

**2단계 인증** — 누구나 「설정」 → 「보안」 에서 인증 앱과 패스키를 등록하고 복구 코드를 받는다. 멤버 표에 켰는지가 보인다.

- **기기와 복구 코드를 모두 잃은 멤버** — **owner 만** 풀 수 있다. 그 줄의 「재설정 링크」 에서 「2단계 인증도 초기화」 를 고르고 링크를 건넨다. 받은 사람이 그 링크로 비밀번호를 새로 정할 때 인증 앱, 패스키, 복구 코드가 모두 지워진다.
- **패스키는 `PUBLIC_URL` 의 도메인에 묶인다.** 도메인을 바꾸면 등록한 패스키를 쓸 수 없다. 그 전에 인증 앱이나 복구 코드를 준비하게 한다. 데스크톱 앱도 이 주소로 연결해야 패스키로 로그인한다.

**로그인 방식** — 서버에서 본다. 바꾸면 다시 켜지 않아도 로그인에는 바로, 이미 로그인한 사람에게는 10초 안에 적용된다.

```bash
docker compose exec app dodok-server admin sign-in-policy                                # 지금 방식
docker compose exec app dodok-server admin sign-in-policy password-and-second-factor     # 모두에게 2단계 인증을 요구한다
docker compose exec app dodok-server admin sign-in-policy password                       # 비밀번호만으로도 된다. 이미 켠 사람은 켜진 채다
```

필수로 바꾸면 2단계 인증을 거치지 않은 로그인이 모두 끊긴다. 명령이 아직 등록하지 않은 사람을 보여 주니 **바로 로그인해 등록하게 한다.** 그 전에는 비밀번호를 아는 사람이 먼저 등록할 수 있다.

**owner 가 들어오지 못할 때** — 서버에서 링크를 만든다. 24시간 안에 한 번만 쓸 수 있다.

```bash
docker compose exec app dodok-server admin list                                          # 사용자 이름
docker compose exec app dodok-server admin reset-link <사용자 이름>                        # 비밀번호를 잊었다
docker compose exec app dodok-server admin reset-link <사용자 이름> --reset-2fa            # 기기와 복구 코드도 잃었다
```

**역할 바꾸기** — owner 만, 멤버 표의 역할 칸(관리자 ↔ 멤버). 바꾸는 즉시 적용된다(확인 대화상자가 없다). 관리자를 멤버로 내리면 그 사람이 만들어 두고 아직 쓰이지 않은 초대·재설정 링크가 모두 폐기된다 — 다시 올려도 살아나지 않는다.

**비활성화** — 멤버 줄의 「비활성화」 → 확인(「@<핸들> 을 비활성화합니다. 로그인할 수 없게 되고, 쓴 메시지는 남습니다. 다시 활성화하면 그대로 돌아옵니다.」). admin 은 member 만, owner 는 owner 를 뺀 누구나. 비활성화한 사람은 곧바로 아무것도 못 한다 — 열린 화면은 로그인 화면으로 가고, 연결이 끊기고, 푸시 구독이 지워진다. 그 사람이 만들었거나 그 사람을 겨눈 쓰이지 않은 초대·재설정 링크도 폐기된다. 계정·핸들·이메일·역할·비밀번호·채널 참여는 남는다 — 쓴 메시지는 그 이름에 「비활성」이 붙어 보이고, 멘션 후보와 에이전트가 받는 「참여자:」에서 빠지며, 멘션해도 푸시가 가지 않는다. 그 사람이 맞는 비밀번호로 로그인하면 「비활성화된 계정입니다. 관리자에게 문의하세요.」(틀리면 보통의 실패 문구 그대로), 그 이메일로 초대를 수락하면 「비활성화된 멤버의 이메일입니다. 관리자에게 활성화를 요청하세요.」가 뜨고 초대는 쓰이지 않는다. 비활성화가 끝에서 실패하면(로그인 세션 지우기) 500 과 운영 사건 「멤버 비활성화 실패」가 남는다 — 그 사람은 이미 막혀 있고, 원인을 보고 다시 비활성화하면 남은 세션을 지운다.

**다시 활성화** — 멤버 표 아래 접힌 「비활성 멤버 N」을 펼쳐 줄의 「활성화」(권한은 비활성화와 같다). 역할·채널 참여가 그대로 돌아오고 예전 비밀번호로 로그인한다. 비밀번호를 모르면 새 재설정 링크를 만든다 — 비활성 중 폐기된 링크는 되살아나지 않는다. 비활성 줄에는 역할 바꾸기·재설정 링크가 없다(다시 활성화한 뒤에 한다). 계정을 지우는 길은 없다.

## 자동화 웹훅

자동화(웹 「설정」 → 「자동화」 탭, admin 이상 — 화면 쓰는 법은 `docs/guides/web-behavior.md` 「자동화 (admin 이상)」 절)의 웹훅은 바깥 서비스가 `POST https://<도메인>/hooks/whk_<토큰>` 으로 보내면 정한 채널에 문구와 그 본문을 올린다. 설계는 `docs/superpowers/specs/2026-10-05-automations-design.md`(구현과 달라진 것은 「구현과 맞춘 것」 장).

- **공개 경로** — 로그인·쿠키 없이 토큰만 본다. `/hooks/*` 는 서버 라우트다 — 경로를 골라 넘기는 프록시면 `/hooks/` 를 빼먹지 않는다(빠지면 바깥 서비스의 POST 가 프록시에서 끝난다). `/api` 밖이라 로그인 사용자의 REST 상한을 타지 않고, 토큰마다 분당 상한과 웹훅 전용 실패 카운터를 따로 쓴다(아래 「운영 화면」 레이트리밋 표).
- **주소의 오리진** — 브리지 공개 주소(`DODOK_BRIDGE_URL`, 없으면 `PUBLIC_URL`)의 오리진을 `https:`(`ws:` 면 `http:`)로 바꾼 것이다 — 러너 설정의 `serverUrl` 과 같은 규칙. 운영에서는 `https://<도메인>` 이다.
- **토큰** — `whk_` + 43자. DB 에는 sha256 해시와 `whk_` 뒤 6자(목록에 보이는 앞부분)만 둔다. 원문은 만들기·「주소 재발급」 응답 한 번뿐이다(`Cache-Control: no-store`). 새었으면 「주소 재발급」 — 옛 주소는 곧바로 404 다.
- **응답** — 받으면 `202 {"messageId":"…"}`(에이전트 답을 기다리지 않는다). 모르는 토큰·꺼 둔 자동화·예약 종류·재발급 전 옛 토큰은 **모두 같은 404** `{"code":"NOT_FOUND","message":"not found"}` 다(어느 경우인지 드러내지 않는다). 본문 64 KiB 초과 413, 토큰 상한 초과 429, 보관한 채널 409 `CHANNEL_ARCHIVED`. `Content-Type` 머리의 꼴이 틀리면(`;;;`·빈 값) Fastify 가 파서 전에 415 를 낸다. 본문은 바이트로 받아 UTF-8 로 풀고(틀린 바이트는 `�`), 타입과 무관하게 받아들인다.
- **로그 가림** — 토큰이 경로에 있어 요청 로그가 그대로 남기면 로그를 읽는 사람이 그 주소로 글을 올려 런 비용을 만든다. 서버는 요청 로그(`incoming request` 의 `url`)와 Fastify 의 404 줄(`Route POST:/hooks/… not found`)을 `/hooks/` 다음 10자(`whk_` + 6자)와 `…` 로 가린다. 그 밖 자리의 `whk_` 토큰 꼴(쿼리 등)도 같다. ⚠ 프록시의 로그는 따로 막아야 한다 — 위 「프록시 접근 로그」. 확인은 개수만 세는 꼴로:
  ```bash
  docker compose logs app | grep -c 'whk_[A-Za-z0-9_-]\{7,\}'   # 0 이어야 한다(가린 줄은 whk_ 뒤 6자 + …)
  ```
- **손으로 보내 보기** — 화면에서 복사한 주소로 `curl -sS -X POST -H 'content-type: application/json' -d '{"ok":false}' '<주소>'` → `202`. 주소를 셸 기록에 남기지 않으려면 앞에 공백을 두거나(`HISTCONTROL=ignorespace`) 변수로 읽는다.

## 제어 MCP — 바깥 클라이언트의 `/mcp`

사람이 자기 Claude Code·Claude Desktop 같은 MCP 클라이언트로 채널·에이전트 설정을 읽고 바꾸는 입구다(도구 목록·권한은 `docs/guides/agent-guide.md` 「제어 도구 — 채널·에이전트 설정 읽고 바꾸기」 절, 화면은 `docs/guides/web-behavior.md` 「내 계정」 절의 「MCP 토큰」). 설계는 `docs/superpowers/specs/2026-10-06-control-mcp-design.md`(구현과 달라진 것은 「구현과 맞춘 것」 장).

- **주소는 끝 슬래시 없이 `https://<도메인>/mcp`** 다. 서버는 `/mcp` 를 정확히 받는다 — `/mcp/` 와 그 아래는 404(JSON)다. 경로를 골라 넘기는 프록시면 `/mcp` 도 넘긴다 — 「내 계정」의 `claude mcp add` 예시는 웹 페이지의 오리진에 `/mcp` 를 붙인 주소라, 빠지면 예시 명령이 404 다.
- **로그** — 서버는 제어 호출마다(`/mcp`·채널 안 에이전트 모두) info 한 줄 `control call` 을 남긴다: `tool`·`via`(`pat`·`agent`)·`userId`·`agentId`·`runId`·`result`(`ok` 또는 오류 코드)·`ms`. 인자 값·프롬프트·토큰은 싣지 않는다 — 에이전트가 무엇을 읽고 바꾸려 했는지는 이 줄과 `control_change` 사건으로 본다. OpenClaw 에이전트의 확인 카드는 5분, 그 밖은 10분이다.
- **토큰** — 사람마다 「내 계정」에서 발급하는 개인 토큰 `dpt_` + 43자(사람마다 10개). DB 에는 sha256 해시와 앞 6자만 둔다. 원문은 발급 응답 한 번뿐이다. `Authorization: Bearer dpt_…` 머리로만 받는다 — URL·쿼리의 토큰은 보지 않는다. 그 사람의 **지금 역할**로 판정하고(REST 와 같은 규칙), 비활성화하면 그 사람의 토큰이 모두 폐기된다(다시 활성화해도 되살아나지 않는다). 바깥 클라이언트의 쓰기에는 확인 카드가 없다 — 클라이언트의 도구 확인에 맡긴다.
- **붙이기** — 「내 계정」의 예시 명령 그대로다(`claude mcp add --transport http dodok https://<도메인>/mcp --header "Authorization: Bearer dpt_…"`) → `claude mcp list` 가 `dodok: … (HTTP) - ✔ Connected`. ⚠ `claude mcp get dodok` 은 머리를 원문으로 보인다(`add`·`list` 는 `[REDACTED]`) — 화면 공유 중에는 부르지 않는다. 틀리거나 폐기된 토큰이면 `list` 가 `✘ Failed to connect — Server rejected the configured Authorization header (HTTP 401) … OAuth fallback is disabled when headers.Authorization is set. Error detail: {"code":"UNAUTHORIZED","message":"mcp 토큰이 맞지 않습니다"}` 를 보인다 — 클라이언트가 OAuth 로그인으로 빠지지 않으니, 「내 계정」에서 새 토큰을 발급해 `claude mcp remove dodok` 뒤 다시 붙인다.
- **응답** — `POST` 만 받는다(상태 없는 Streamable HTTP, JSON 응답 — SSE 없음). `GET`·`DELETE` 는 토큰과 무관하게 405 `Allow: POST`. 토큰이 없거나 틀리면 401 `{"code":"UNAUTHORIZED","message":"mcp 토큰이 맞지 않습니다"}`(`WWW-Authenticate` 없음), 맞는 토큰이어도 비활성 멤버면 401. 도구가 거절되면 HTTP 는 200 이고 MCP 결과가 `isError: true` + `{"code","message"}`(예: member 토큰의 `set_channel_prompt` → `FORBIDDEN`).
- **실패 카운터는 `/mcp` 전용**이다 — 아래 「운영 화면」 레이트리밋 표. 같은 머신의 러너·같은 출구 주소의 Gateway 플러그인과 나눈다(틀린 토큰을 넣은 클라이언트가 그 머신의 러너 핸드셰이크·런 도중의 첨부를 막지 않게).
- **로그 가림** — 토큰은 머리로만 오므로 요청 로그에 남지 않는다(`authorization` 머리는 로그에서 가린다). 쿼리에 `?token=dpt_…` 로 잘못 넣어 보낸 요청도 서버 요청 로그가 `dpt_` 뒤 6자 + `…` 로 가린다. ⚠ 프록시의 로그는 따로 막아야 한다(위 「프록시 접근 로그」 — Caddy 면 `log_credentials` 를 켜지 않는다). 확인은 개수만 세는 꼴로:
  ```bash
  docker compose logs app | grep -c 'dpt_[A-Za-z0-9_-]\{7,\}'   # 0 이어야 한다(가린 줄은 dpt_ 뒤 6자 + …)
  ```
- **채널 안 에이전트는 이 입구를 쓰지 않는다** — 러너는 `/runner`, OpenClaw 플러그인은 `/bridge` 의 기존 연결로 같은 도구를 부르고, 쓰기는 그 런을 시킨 사람의 확인 카드를 지난다. 그래서 그 둘을 쓰려면 러너·플러그인이 제어 도구를 아는 판이어야 한다(아래 「업데이트」).

## 네이티브 푸시 자격 증명

iOS·Android **앱**(모바일 하위 프로젝트)에 알림을 보내려면 서버가 Apple·Google 에 낼 자격 증명이 있어야 한다. 웹 푸시(VAPID)는 이것과 따로 늘 켜져 있다. 설계는 `docs/superpowers/specs/2026-10-06-native-push-design.md`(구현과 달라진 것은 「구현과 맞춘 것」 장). 두 통로는 **독립**이라 한쪽만 설정해도 된다. 자격 증명이 없는 통로는 꺼진 채로 서버가 정상 부팅하고, 그 플랫폼의 기기 등록은 `503 PUSH_UNAVAILABLE` 이다. 알림 본문에는 메시지 내용이 없다 — 누가·어디(제목은 늘 `dodok`)만 실린다.

**iOS — APNs 인증 키(.p8)**

1. Apple Developer → Certificates, Identifiers & Profiles → **Keys** → 「+」 → 이름을 정하고 **Apple Push Notifications service (APNs)** 를 체크해 만든다.
2. **키 id**(10자)를 적어 두고 `.p8` 파일을 받는다. ⚠ **`.p8` 은 이때 한 번만 받을 수 있다.** 서버 백업은 이 파일을 담지 않으므로 저장소 밖 안전한 곳에 따로 둔다.
3. **팀 id**(10자)는 Developer 계정 → Membership details 에 있다.
4. 서버의 데이터 볼륨에 둔다. 컨테이너는 `node`(1000:1000)로 도니 파일이 그 사용자 몫이어야 읽힌다(`docker cp` 로 넣은 파일은 root 소유가 되고 권한 비트는 원본을 따른다 — 원본이 0600 이면 서버가 못 읽어 부팅 로그가 APNs 는 `off(key unreadable)`, FCM 은 `off(no service account)` 가 된다. 아래 `chown`·`chmod` 로 늘 맞춰 둔다):
   ```bash
   docker compose exec app mkdir -p /data/apns
   docker compose cp ./AuthKey_<키 id>.p8 app:/data/apns/key.p8
   printf '{ "keyId": "<키 id>", "teamId": "<팀 id>" }' > apns-config.json
   docker compose cp ./apns-config.json app:/data/apns/config.json
   docker compose exec -u 0 app chown -R 1000:1000 /data/apns
   docker compose exec -u 0 app chmod 600 /data/apns/key.p8
   ```
   파일 대신 `.env` 의 `DODOK_APNS_KEY_PATH`(컨테이너 안 경로)·`DODOK_APNS_KEY_ID`·`DODOK_APNS_TEAM_ID` 로 줘도 된다 — 환경 변수가 파일보다 먼저다. 호스트에 내려 둔 원본은 안전한 곳으로 옮기고 작업 폴더에 남기지 않는다.
5. 키는 **ES256(P-256) `.p8`** 이어야 한다. 다른 곡선·RSA 키는 부팅 때 `off(invalid key)` 로 걸러진다.
6. iOS 앱이 기기 토큰을 등록할 때 `environment` 로 `sandbox`(Xcode 디버그 빌드)·`production` 을 알려 준다 — 서버는 그 값으로 `api.sandbox.push.apple.com`·`api.push.apple.com` 을 가른다. 앱의 번들 id 가 `apns-topic` 이 되므로 그 번들 id 에 푸시 기능(Capability)이 켜져 있어야 한다. 키 하나로 둘 다 보낸다.

**Android — Firebase 서비스 계정**

1. Firebase 콘솔 → 프로젝트 설정 → **서비스 계정** → 「새 비공개 키 생성」 → JSON 을 받는다. 앱(`google-services.json`)과 같은 Firebase 프로젝트의 계정이어야 한다.
2. 데이터 볼륨에 둔다(소유자 규칙은 위 iOS 4번과 같다):
   ```bash
   docker compose exec app mkdir -p /data/fcm
   docker compose cp ./<받은 파일>.json app:/data/fcm/service-account.json
   docker compose exec -u 0 app chown -R 1000:1000 /data/fcm
   docker compose exec -u 0 app chmod 600 /data/fcm/service-account.json
   ```
   경로를 바꾸려면 `.env` 의 `DODOK_FCM_SERVICE_ACCOUNT_PATH`. 이것도 백업에 들어가지 않으니 원본을 안전한 곳에 둔다.
3. 키는 RSA 서비스 계정 키여야 한다 — `project_id`·`client_email`·`private_key` 가 든 파일이 아니면 `off(invalid service account)` 다.

**켜졌는지 보기** — 서버를 다시 띄운 뒤 부팅 로그 두 줄로 안다. 사유는 고정 문구라 키·이메일은 로그에 없다.

```bash
docker compose up -d --force-recreate app   # 파일만 놓았으면 다시 띄워야 읽는다
docker compose logs app | grep 'push transport'
# push transport apns: on | off(no key | no key id | no team id | key unreadable | config unreadable | invalid config | invalid key)
# push transport fcm:  on | off(no service account | invalid service account)
```

로그인한 사용자(쿠키 세션)의 `GET /api/v1/push/capabilities` 가 `{ "webpush": true, "ios": …, "android": … }` 로 같은 사실을 돌려준다. 앱은 이것으로 어느 플랫폼을 등록할 수 있는지 안다.

**운영 중 신호**
- 알림이 가지 않을 때 **자격 증명이 거절된** 것이면(APNs 403 — 토픽 문제는 400 이라 아니다 · FCM 토큰 교환 400·401·403, 발송 401·403) 기기 행은 남기고 운영 화면에 사건 「푸시 자격 증명이 거부되었습니다(apns)」·「…(fcm)」(`push_credentials_invalid`, key `push:<통로>`, 같은 통로는 확인 전 1시간 안이면 한 줄)가 뜬다 — 키를 폐기했거나 팀·키 id 가 틀렸다는 뜻이다. 고친 뒤 확인(ack)한다.
- 기기가 사라진 것(APNs 410·`BadDeviceToken`·`DeviceTokenNotForTopic`, FCM `UNREGISTERED`)은 그 기기 행만 조용히 지운다. 429·5xx·네트워크 오류는 그 알림을 버리고 warn 이다(재시도 없음 — APNs 가 GOAWAY·REFUSED_STREAM 으로 **처리하지 않은** 요청만 한 번 더 보낸다).
- 로그 수준 `debug` 면 디스패처가 `push sent`·`push skipped — watching`·`push skipped — transport off` 를 남긴다(`transport`·`result` 필드). 거절 사유(`statusCode`와 고정 문구 `reason`)는 각 통로가 warn 으로 남긴다. 토큰·키·본문은 로그에 없다.
- 로그아웃·비밀번호 변경·비활성화로 세션이 지워지면 그 세션의 기기도 지워진다(웹 구독과 같은 규칙). 세션 하나에는 기기 한 행만 둔다 — 같은 세션이 새 토큰을 등록하면 옛 토큰 행은 지워진다.

실제 기기로 한 번 쏴 보는 법은 `docs/guides/live-smoke.md` 「네이티브 푸시 손 확인」 절.

## 운영 화면

웹 「설정」 → 「운영」 탭(`/settings/operations`, owner·admin — member 에게는 탭이 없고 직접 주소는 「권한이 없습니다」)이 「어젯밤 무슨 일이 있었나」에 답한다. 외부 모니터링 스택·푸시·웹훅 알림은 없다 — 사이드바 하단 「설정」과 「운영」 탭에 붙는 배지(확인 안 한 사건 수, admin 이상)로 알아챈다. 설계는 `docs/superpowers/specs/2026-09-25-ops-hardening-design.md`(구현과 달라진 것은 그 스펙의 「구현과 맞춘 것」 장).

- **상태**(맨 위 카드) — 켜진 Gateway 를 한 줄로(「2개 모두 정상」, 확인할 것이 있으면 「‘집’ 확인 필요」 — 끊겼거나, 플러그인이 끊겼거나, 검증하지 않은 버전이다. 무엇인지는 「연결 상태 보기」 로 간 화면에 있다), 러너 연결(「러너」 줄 — 「<n>대 붙음 / 토큰 <m>개」 — 러너는 사람 PC 라 꺼져 있을 수 있어 이 줄은 강조하지 않고, 끊김도 사건으로 남기지 않는다), 디스크 여유, 직전 종료, 서버·DB. 문제가 있는 줄만 강조한다. 연결 줄은 wire 로 실시간이고, 나머지 칸은 사건이 올 때와 화면을 보는 동안 30초마다 다시 받는다. Gateway 버전이 저장소 핀(`packages/openclaw-adapter/src/version.ts` 의 `OPENCLAW_PINNED_VERSION`)과 다르면 「연결 상태」 에 「버전 확인 필요」, 그 Gateway 의 상세에 두 버전이 보인다.
- **런**(표) — 「오늘 / 7일」, 채널별·에이전트별 런·실패·중지·차단. OpenClaw 에이전트 런의 토큰·금액은 「측정 불가」다 — Gateway 가 주는 출력 토큰·비용 값이 틀린다(`docs/adr/0005-usage-values.md`). 러너 에이전트 런(프로그램 Claude Code)은 러너가 CLI 의 값으로 보낸 토큰·금액이 보인다(ADR 0007 「질문별」 usage·비용). 러너가 구독 로그인이면 금액은 청구액이 아니라 공시 단가 환산이라 「환산 포함」이 붙고, 한 행에 두 종류 런이 섞이면 더한 것은 러너 런뿐이라 「m/n개만」이 붙는다.
- **한도** — 워크스페이스 일일 런 상한. 값을 정한 적이 없으면 **300**, 1~10000, 비우면 무제한. 채널별 상한은 각 채널 설정 「릴레이 정책」의 「일일 실행 한도」이다. 둘 다 그 채널·워크스페이스에서 오늘 **만들어진 모든 런**(사람 멘션·자동 응답·릴레이·컴포넌트 상호작용·다시 실행)을 센다 — 한도로 막혀 만들지 않은 런은 세지 않는다. 막히면 런을 만들지 않고, 그 채널에 「오늘 런 한도(N)에 도달했습니다 — 내일 0시에 풀립니다」(채널 상한이면 「이 채널의」가 붙는다)를 범위마다 **하루 한 번** 남기며, 사람이 보낸 메시지는 그대로 저장된다. 「하루」는 `TZ` 의 자정이다(위 「설정 — `.env`」).
  - **자동으로 보내는 글의 일일 한도** — OpenClaw 자동화(cron)의 announce 처럼 사람이 부르지 않은 글을 에이전트 하나가 세션 하나에 하루 몇 개까지 저장하나. 채널로 보낸 것(`--to channel:<채널 ID>`)은 그 채널에 올린 글을 모두 센다. 값을 정한 적이 없으면 **제한이 없다**. 1~10000. 넘으면 저장하지 않고 그 까닭이 OpenClaw 의 작업 기록에 남는다. 이미 보낸 글도 세므로 켠 날부터 맞다. 사람이 시킨 일의 늦은 답장은 세지 않는다. 이 「하루」는 `TZ` 가 아니라 아래 **워크스페이스 시간대**의 자정이다.
- **시간대** — 워크스페이스 시간대(기본 `Asia/Seoul`, IANA 이름 — `+09:00` 같은 고정 오프셋은 받지 않는다). 예약 자동화의 시각 기준이고, 바꾸면 켜진 예약의 다음 실행 시각을 다시 센다. 저장값은 서버 Intl 의 정규형이다(`asia/seoul` → `Asia/Seoul`, `EST` → `America/Panama`). 런 상한의 「하루」는 이 값이 아니라 `TZ` 다.
- **최근 사건** — 심각도 필터·「모두 확인」·「더 보기」. 같은 종류·대상의 사건은 확인하기 전 1시간 안이면 한 줄로 묶여 「×n」이 오르고, 30일 지난 줄은 지워진다. Gateway 사건은 이름이 붙는다(「Gateway 「집」 연결 끊김」·「Gateway 「집」 플러그인 연결 끊김」·「Gateway 「집」 검증 안 된 버전 (…)」 — 이름을 바꿨으면 지금 이름, 지운 Gateway 는 사건을 연 때의 이름). 자동화 사건은 둘이다 — 「자동화 예약을 놓쳐 건너뜀」(서버가 꺼져 있어 놓친 회차가 10분을 넘었다 — 몰아 올리지 않는다)과 「자동화 실행 실패」(게시 실패 — 보관한 채널이면 「(CHANNEL_ARCHIVED)」). 끊김 사건(Gateway·플러그인)은 Gateway 마다 **60초 넘게** 끊겨야 열리고(그 안에 돌아오면 남지 않는다), 붙으면 같은 줄이 「(n분 동안)」으로 닫힌다. 「(n분 동안)」은 서버가 다시 붙은 때까지다 — Gateway 가 먼저 떠도 서버의 재접속 백오프(최대 30초)만큼 길게 나온다.
- **배지** — 확인 안 한 주의·오류 사건 수(100 이상은 「99+」). 좁은 화면에서는 채널 목록 메뉴 버튼의 빨간 점. 「모두 확인」 뒤 사라진다.
- **다시 실행** — 디스패치 실패·타임아웃으로 끝난 런의 채널 알림 「@<에이전트> 실행이 실패했습니다: <코드>」에 1회용 「다시 실행」 버튼이 붙는다(채널의 사람 누구나, 24시간). 같은 트리거로 새 런을 만들고, 한도에 걸리면 버튼은 소비되지 않는다.

**서버 로그에서 사건 모으기** — 사건을 기록한 줄마다 `event` 필드가 `ops.<kind>` 다(메시지 `ops event`). 같은 줄이 폭주해도 1초에 한 번으로 모이고 모은 수가 `coalesced` 에 실린다.

```bash
docker compose logs app | grep '"event":"ops.'
```

**`/healthz`** — 인증 없이 열려 있고 본문은 `{"ok":true,"db":"ok"}`(DB 를 못 읽으면 503 `{"ok":false,"db":"error"}`)뿐이다. 워크스페이스 id·어댑터 상세는 admin 이상만 읽는 `GET /api/v1/ops/status`(운영 화면이 읽는 것)에만 있다.

**`/ready`·`/health`·`/api/config`** — 역시 인증 없이 열려 있다. `/ready` 는 요청을 받을 수 있는지(`{"status":"ready","checks":{"database":"ok"}}`, 아니면 503), `/health` 는 프로세스가 살아 있는지만, `/api/config` 는 배포 형태, 공개 주소, 로그인 화면이 그릴 것(로그인 수단, 첫 설정이 필요한지)만 낸다. `/healthz` 는 그대로 남아 있어 지금 쓰는 감시를 바꿀 것이 없다.

**디스크 여유** — 부팅 때와 10분마다 `DODOK_DATA_DIR` 이 든 파일 시스템을 잰다. 여유가 1 GiB 미만 **또는** 5% 미만이면 사건 「디스크 여유 부족」(주의), **256 MiB 미만이면 오류이고 첨부 업로드(사람·에이전트 업로드 모두)를 507 `INSUFFICIENT_STORAGE` 로 거절한다** — SQLite 가 쓸 자리를 남긴다. 웹 칩은 「서버 디스크 여유가 부족해 업로드하지 못했습니다」. 공간을 비우면 다음 측정(최대 10분 뒤, 또는 `restart app`)부터 다시 받는다. 재지 못하면(`statfs` 실패, 또는 한 번의 측정이 5초를 넘김 — 네트워크 파일 시스템이 멈췄을 때, 로그 `disk check failed` 의 `code: "timeout"`) 「알 수 없음」이고 업로드는 막지 않는다. 멈춘 측정이 끝날 때까지는 다시 재지 않는다.

**레이트리밋** — 숫자의 정본은 `apps/server/src/modules/ops/limits.ts` 의 `LIMITS` 하나다(`grep -nE 'PerMin|perMin|socketsPerUser|bridgeFail' apps/server/src/modules/ops/limits.ts`). 상태는 서버 메모리에 있어 재시작하면 풀린다. 걸릴 때마다 사건 「요청 제한 발동」(정보 — 배지에는 안 잡힌다)이 남고, 주소는 IPv4 /24·IPv6 /48 로 줄여 적힌다. 「IP 당」·「주소」는 `TRUST_PROXY` 판정의 클라이언트 주소다(위 「신뢰 주소 — `TRUST_PROXY`」).

| 입구 | `LIMITS` 키 | 넘으면 |
| --- | --- | --- |
| `POST /api/v1/auth/local`(0.21 까지의 로그인 주소)·`POST /api/v1/me/password` | `localLoginPerMin`(IP 당 분당, 둘이 한 버킷) | 429 |
| `POST /api/v1/invites/lookup`·`/accept`(초대 링크) | `invitePublicPerMin`(IP 당 분당, 한 버킷 — 로그인과 따로) | 429 |
| `/api/auth/*`(로그인·첫 설정·복구) | 여기에 없다 — 로그인 패키지가 틀린 시도만 센다. 전에 로그인한 브라우저는 따로 센다 | 429 |
| `GET /llms.txt`(노드 설치 안내서 — 로그인 없음) | `llmsTxtPerMin`(IP 당 분당) | 429 |
| `GET /p/<토큰>`·`/p/<토큰>/content`·`/p/<토큰>/print`(링크로 공개한 문서 — 로그인 없음) | `documentPublicPerMin`(IP 당 분당 60, 셋이 한 버킷 — 한 번 여는 데 둘을 쓴다) | 429 |
| `POST /hooks/<토큰>`(자동화 웹훅 — 로그인 없음) | `webhookPerMin`(토큰마다 분당, 재발급한 토큰은 새 버킷) | 429 |
| `POST /hooks/<토큰>` 의 모르는 토큰 | `bridgeFail` 과 같은 숫자의 **웹훅 전용** 카운터(브리지·러너와 나누지 않는다) | 막힌 주소에서 모르는·꺼진 토큰은 429, 사건 「브리지 인증이 반복 실패해 주소를 차단함」(detail `path: webhook`). **켜진 자동화의 토큰은 막힌 주소에서도 통과한다** — GitHub 처럼 여러 고객이 발신 주소를 나눠 쓰는 서비스에서 남의 틀린 토큰이 내 웹훅을 막지 않게 |
| `POST /api/v1/invites`·`POST /api/v1/members/:userId/reset-link`(링크 발급) | `inviteIssuePerMin`(사용자당 분당, 둘이 한 버킷) | 429 |
| 로그인 뒤 REST `/api/v1/*` | `restPerMin`(사용자당 분당) | 429 `rate_limited`(옛 주소는 `{"code":"RATE_LIMITED"}`) |
| 첨부 업로드 `POST /api/v1/attachments` | `uploadPerMin`(사용자당 분당, REST 상한 위에 한 번 더) | 429 `RATE_LIMITED` |
| wire `message.send`·`component.interact`·`surface.action`·`run.abort` | `wire.heavy`(소켓마다 토큰 버킷 — 분당·연속) | ack `RATE_LIMITED` — 작성기는 「메시지를 너무 많이 보냈습니다. 잠시 뒤 다시 시도하세요.」, 「다시 보내기」는 같은 메시지라 런이 두 번 뜨지 않는다 |
| wire `run.events.replay` | `wire.replay` | ack `RATE_LIMITED` |
| wire `approval.resolve` | `wire.approval` | ack `RATE_LIMITED` |
| wire `typing`·`presence.update` | `wire.chatter` | 조용히 버린다(ack 없음) |
| wire `conversation.read` | `wire.chatter`(typing·presence.update 와 소켓마다 한 버킷) | ack `RATE_LIMITED` — 웹은 버리고 다음 조건이 서면 다시 보낸다(서버 값은 커지기만 한다) |
| wire `reaction.set` | `wire.chatter`(위 셋과 소켓마다 한 버킷) | ack `RATE_LIMITED` — 웹은 그 칩을 서버가 아는 상태로 되돌리고 「반응을 저장하지 못했습니다」 |
| wire 동시 소켓 | `socketsPerUser`(사용자당) | 새 연결을 핸드셰이크에서 거절 |
| 러너가 보내는 `run.event` | `runner.events`(러너 소켓마다 토큰 버킷 — 정상 스트리밍이 걸리지 않는 숫자, 근거는 그 키의 주석) | 버린다. 서버 로그 warn `runner frames rate limited — dropped` 와 사건 key `runner:<프레임>` 은 **주소마다 1분에 한 번**, 그사이 버린 수(`dropped`)와 함께 |
| 러너가 보내는 `hello`·`outbound.post`, 그리고 열린 런·기다리는 승인을 가리키지 않거나 서버가 받아들이지 않는(계약 위반·세션 키 불일치 등) `run.final`·`run.error`·`approval.*` | `runner.control`(같은 소켓의 둘째 버킷) | 같다 — `outbound.post` 는 ack `RATE_LIMITED`(에이전트의 `post` 도구가 실패로 받는다). 그 러너의 열린 런을 닫는 `run.final`·`run.error`, 그 런의 새 승인 요청(런마다 누계 32개까지 — 철회·결정으로 줄지 않는다, 러너 어댑터 `RUN_FREE_APPROVALS`), 기다리는 승인의 철회는 버킷을 세지 않는다 — `post` 가 버킷을 비워도 런이 런 상한(에이전트별, 기본 없음)까지 매달리지 않게 |
| `POST /mcp` 의 틀린·폐기된 개인 토큰 | `bridgeFail` 과 같은 숫자의 **`/mcp` 전용** 카운터(브리지·러너·첨부·설치 파일과 나누지 않는다) | 막힌 동안은 맞는 토큰도 429 `RATE_LIMITED`(토큰을 보지 않는다), 사건 「브리지 인증이 반복 실패해 주소를 차단함」(detail `path: mcp`). 맞는 토큰이어도 비활성 멤버면 401 이되 세지 않는다 |
| 제어 도구 호출(`/mcp`·러너 `control.call`·플러그인 `control.call`) | `controlPerMin`·쓰기는 그 안에서 한 번 더 `controlWritePerMin`(주체마다 — 개인 토큰이면 그 사람, 채널 안 에이전트면 (그 에이전트, 그 런을 시킨 사람). 같은 사람의 개인 토큰과 에이전트마다 버킷이 따로다) | 도구 결과 `isError` `RATE_LIMITED`, 사건 「요청 제한 발동」(key `control:<pat\|agent>`) |
| 러너가 보내는 `control.call` | `runner.control`(위 `hello`·`outbound.post` 와 같은 버킷) | ack `RATE_LIMITED`(에이전트의 도구가 오류로 받는다). 플러그인의 `control.call` 에는 프레임 버킷이 없다 — `/bridge` 는 원래 프레임을 세지 않는다 |
| `/bridge`·`/runner` 핸드셰이크, `/bridge/attachments`·`/runner/attachments`, 토큰으로 받는 설치 파일(`GET /api/v1/setup/plugin.tgz`·`runner.tgz` 의 `Authorization: Bearer`) | `bridgeFail`(**여섯이 한 카운터**(웹훅은 위 줄의 따로 둔 카운터), **실패만** 센다 — 한 주소가 창 안에 정해진 수만큼 틀리면 그 주소를 막는다. 설치 파일은 Bearer 가 없는 요청을 세지 않는다) | 막힌 동안은 토큰을 보지 않고 거절(첨부 HTTP·설치 파일은 429 「인증 실패가 너무 많습니다」), 사건 「브리지 인증이 반복 실패해 주소를 차단함」. 성공은 카운터를 비우지 않아 막힌 주소의 정상 플러그인도 막힌 동안은 거절되고, 풀리면 저절로 붙는다 |

사건 「브리지 인증이 반복 실패해 주소를 차단함」은 막히게 한 경로마다 따로 한 줄이다(key `bridge:bridge`·`bridge:runner`·`bridge:mcp`·`bridge:webhook`) — 웹훅 소음이 같은 시간의 브리지 막힘을 덮지 않는다.

토큰을 바꾼 직후 옛 토큰으로 재접속을 되풀이하는 플러그인이 [B] 와 같은 주소의 정상 플러그인까지 잠시 막을 수 있다 — 옛 플러그인 설정을 먼저 고치고, 풀리기를 기다린다(아래 「오류」).

## S3 저장소

`STORAGE_DRIVER=s3` 면 첨부 블롭(사람·에이전트가 올린 사진·파일)과 문서의 내용(`orgs/<조직 id>/documents/`)을 S3 호환 저장소(AWS S3·MinIO·Cloudflare R2 등)의 버킷에 둔다. DB·아바타·VAPID 키·Gateway 디바이스·백업은 그대로 볼륨 `/data` 에 남는다. 업로드·내려받기 주소(웹 `/api/v1/attachments/:id`, 플러그인 `/bridge/attachments`, 러너 `/runner/attachments`)와 권한은 `local` 과 같다 — 내려받기는 서버가 권한을 확인한 뒤 버킷 객체를 그대로 흘린다(서명 URL 로 버킷에 직접 보내지 않는다).

**1. 버킷을 만든다** — 이 앱 전용 버킷이 좋다. 다른 것과 나눠 쓰면 `DODOK_S3_PREFIX`(예: `dodok/`)로 자리를 가른다 — 정리는 그 접두사 아래 `<sha 앞 2자>/<sha>` 꼴의 키만 본다. **한 버킷·접두사는 dodok 서버 하나만 쓴다** — 스테이징·복사본 서버는 다른 버킷이나 다른 `DODOK_S3_PREFIX` 를 준다. 같은 자리를 쓰면 그 서버의 정리가 자기 DB 에 없는 객체(다른 서버의 첨부)를 지운다. 공개 읽기는 켜지 않는다.

**2. 최소 권한의 키** — 그 버킷(과 접두사)에 아래만 준다. AWS IAM 정책 예:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": ["s3:ListBucket"], "Resource": "arn:aws:s3:::<버킷>" },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::<버킷>/*"
    }
  ]
}
```

`HeadBucket`(부팅 확인)은 `s3:ListBucket` 으로, `HeadObject`(같은 바이트가 있는지)는 `s3:GetObject` 로 허락된다. MinIO·R2 는 그 저장소의 정책·토큰 화면에서 같은 네 동작을 준다.

**3. `.env`** — 위 표의 `STORAGE_DRIVER=s3` 와 `S3_*`. MinIO 예:

```bash
STORAGE_DRIVER=s3
S3_ENDPOINT=http://minio:9000
S3_REGION=us-east-1
S3_BUCKET=dodok
S3_ACCESS_KEY_ID=<키 id>
S3_SECRET_ACCESS_KEY=<시크릿>
S3_FORCE_PATH_STYLE=true
```

**4. 기동 확인** — 부팅 때 `HeadBucket` 으로 버킷에 닿는지 본다. 닿지 않으면(버킷 없음·키 틀림·엔드포인트 닿지 않음) 서버가 뜨지 않고 로그에 한 줄을 남긴다 — 업로드만 조용히 실패하는 일을 막는다. 문구에는 실패 종류만 있고 키·시크릿은 없다:

```
설정 오류: 첨부 저장소(S3)에 연결할 수 없습니다. 주소: http://minio:9000. HeadBucket NotFound (HTTP 404). S3_ENDPOINT, S3_REGION, S3_BUCKET, 키를 확인하세요
```

`NotFound (HTTP 404)` 는 버킷 없음, `… (HTTP 403)`(HEAD 응답이라 이름은 `Unknown`·`Forbidden` 등 저장소마다 다르다)은 키·권한, `ECONNREFUSED`·`ENOTFOUND` 같은 네트워크 코드는 엔드포인트다. `ETIMEDOUT`·`TimeoutError` 는 엔드포인트가 접속을 받고 답하지 않거나(응답 헤더까지 30초) 연결이 서지 않는(5초) 것이다 — SDK 가 세 번까지 다시 시도하므로 그 한 줄은 응답이 없으면 1분 반 남짓, 연결이 서지 않으면 15초 남짓 뒤에 나온다. 업로드(PutObject)는 본문을 보내는 시간도 상한에 들어가 크기만큼 늘린다 — 30초 + 바이트 / 64 KiB/s(20 MiB 면 약 6분)라, 서버→저장소 업링크가 64 KiB/s 보다 느리면 큰 첨부 업로드가 실패한다. 뜬 뒤의 S3 오류(업로드·내려받기)는 500 이고 로그에도 `S3 <동작> 실패: <종류> (HTTP <상태>)` 만 남는다.

서버를 띄우지 않고 보려면 `docker compose run --rm --no-deps app dodok-server storage check`. `scripts/preflight.sh` 도 새 서버와 같은 네트워크에서 이것을 부른다.

**정리** — 미묶음 첨부는 24시간 뒤 지우고(그때 다른 행이 안 쓰는 블롭도 함께), 행 없는 고아 객체(채널 삭제가 남긴 것, 쓰기 뒤 행을 넣기 전에 죽은 것)는 **하루 한 번** 버킷 목록을 훑어 지운다 — 1시간 안 된 객체는 올리는 중일 수 있어 남긴다. 훑은 시각은 메모리에 있어 재시작하면 첫 정리가 한 번 더 훑는다. 버킷 수명 주기 규칙으로 이 앱의 객체를 지우지 않는다 — 행이 있는 블롭이 사라지면 그 첨부는 404 가 된다.

**버전 관리** — 버킷의 버전 관리(versioning)를 켜면 정리·실수로 지운 객체도 이전 버전으로 남는다(지우기는 삭제 표지만 단다). 되살릴 수 있는 대신 저장 비용이 는다 — 오래된 이전 버전만 지우는 수명 주기 규칙(예: 이전 버전 30일)과 함께 쓴다.

**바꾸기** — `fs` ↔ `s3` 는 이미 있는 블롭을 옮기지 않는다. 바꾼 뒤 옛 저장소에만 있는 첨부는 404 다. 빈 앱으로 시작할 때 고른다.

## 백업

```bash
docker compose run --rm backup now [--keep 개수]
```

- 서버를 멈추지 않는다. `pg_dump` 가 한 시점의 모습을 그대로 뜬다.
- 결과는 `/data/backups/<UTC 시각>/` 이다. `dodok.dump`(DB), `vapid.json.sealed`(웹 푸시 키), `orgs/<조직 id>/gateways/`(Gateway 마다 `device.json.sealed` 와 `device-tokens.json.sealed`), `orgs/<조직 id>/avatars/`(사진)가 든다. 파일은 0600, 디렉터리는 0700.
- **`.sealed`** 는 서버가 키 파일마다 옆에 두는 사본이고 `SECRET_ENCRYPTION_KEYS` 로 연다. 백업이 `주의: 키 파일 …개는 잠기지 않은 채로 담았습니다` 를 내면 서버를 띄운 뒤 아래를 한 번 부른다. 백업 폴더 모두를 보고, 잠근 것을 다시 읽어 확인한 뒤에 바꾼다. 여러 번 불러도 된다. 다른 곳으로 꺼내 둔 사본은 바꾸지 않는다.

  ```bash
  docker compose exec app dodok-server backups seal
  ```

- **보관**: 최근 7개(기본), `--keep` 으로 바꾼다. 넘친 것은 오래된 것부터 지운다. 이름이 `YYYY-MM-DDTHH-MM-SS-mmmZ` 꼴이고 `dodok.dump` 가 든 디렉터리만 센다. 오래 둘 백업은 다른 이름으로 옮겨 둔다. 0.2.x 의 백업(`dodok.sqlite`)은 세지도 지우지도 않는다.
- **배포할 때마다** `backup` 서비스가 마이그레이션 앞에서 `before-deploy-<UTC 시각>/` 을 남긴다. 최근 셋만 두고, 위의 보관 개수와 따로 센다. 디스크가 모자라 이 백업이 실패하면 배포도 멈춘다.
- 만드는 중인 것은 `.partial-…` 이다. 중단돼 남은 것은 **복원에 쓰지 않는다** — 1시간이 지나면 다음 백업이 지운다.
- **문서의 내용도 들어가지 않는다.** 문서의 원문과 정리한 결과는 첨부와 같은 저장소의 `orgs/<조직 id>/documents/` 에 있다. DB 만 복원하면 제목과 버전만 보이고 내용은 열리지 않는다. 첨부와 함께 옮긴다.
- **첨부는 들어가지 않는다.** 내용이 바뀌지 않는 파일이라 백업마다 복사하지 않는다. 첨부까지 옮기려면 아래 「볼륨째 옮기기」. S3 모드면 첨부는 버킷 쪽이고, 보존은 버킷의 버전 관리·복제로 한다. DB 를 되돌리면 그 뒤에 올린 첨부의 객체는 행이 없어 다음 하루 훑기가 지운다.
- **`SECRET_ENCRYPTION_KEYS` 도 들어가지 않는다.** 백업에는 Gateway 토큰과 봇의 MCP 비밀값, 키 파일이 암호문으로만 있어, 이 키 없이 복원하면 그 값들을 다시 넣고, Gateway 를 다시 페어링하고, 푸시를 다시 켜야 한다. 키는 백업과 다른 곳에 보관한다.
- 네이티브 푸시 자격 증명(`/data/apns/`·`/data/fcm/`)도 들어가지 않는다. 원본 보관본에서 다시 놓는다(위 「네이티브 푸시 자격 증명」).
- 백업은 같은 호스트의 볼륨에 있다 — 호스트가 죽으면 같이 잃는다. `docker compose cp app:/data/backups/<이름> ./<이름>` 으로 꺼내 다른 곳에 둔다.
- 0.2.x 의 명령 `node dist/backup.js` 는 **0.3.0 에서 새 명령을 알리고 실패한다.** cron 에 적어 두었으면 바꾼다.

**cron 예시**(매일 04:00, 14개 보관). cron 에는 TTY 가 없으므로 `-T`. 저장소 루트에서 부르면 `.env`·덮어쓰기 파일을 compose 가 함께 읽는다.

```cron
0 4 * * * cd <저장소 경로> && docker compose run --rm -T backup now --keep 14 >> "$HOME/dodok-backup.log" 2>&1
```

### 볼륨째 옮기기(첨부 포함)

DB 는 백업으로, 첨부는 볼륨 `dodok_dodok-data` 로 옮긴다. DB 의 볼륨을 파일째 복사하지 않는다 — 떠 있는 채로 복사하면 깨진다.

```bash
docker compose run --rm backup now                 # 이 이름을 적어 둔다
docker compose stop app
docker compose run --rm --no-deps -u 0 -v "$PWD":/out --entrypoint tar app czf /out/dodok-data.tgz -C /data .
docker compose start app
```

새 호스트에서는 같은 저장소·`.env`·덮어쓰기 파일을 두고 `docker compose build migrate` 뒤 파일을 푼다(`docker compose run --rm --no-deps -u 0 -v "$PWD":/in --entrypoint sh app -c 'tar xzf /in/dodok-data.tgz -C /data && chown -R 1000:1000 /data'`). 그다음 「복원」 대로 `restore` 와 `up -d` 를 한다. S3 모드면 첨부는 버킷에 있으니 새 호스트의 `.env` 에 같은 `S3_*` 를 둔다. 이 절은 아직 끝까지 돌려 보지 않았다 — 처음 쓰는 사람이 결과를 「사람이 한 번 따라 한 결과」 절에 적는다.

### DB 비밀번호 바꾸기

`POSTGRES_PASSWORD` 는 빈 볼륨을 처음 초기화할 때만 DB 에 새겨진다. DB 부터 바꾸고 `.env` 를 바꾼다. 서버의 로그인은 `grant` 가 맞춘다.

```bash
docker compose exec postgres psql -U postgres -c '\password postgres'   # 새 비밀번호를 두 번 묻는다
${EDITOR:-vi} .env                                                     # POSTGRES_PASSWORD 를 같은 값으로
docker compose up -d
```

### 암호화 키 바꾸기

1. 새 키를 **앞에** 더한다: `SECRET_ENCRYPTION_KEYS=k2:<새 키>,k1:<옛 키>`.
2. `docker compose up -d` 로 다시 시작한다. **`docker compose restart` 는 바뀐 `.env` 를 읽지 않는다.** 뜰 때 Gateway 토큰과 키 파일을 새 키로 다시 잠근다(로그 `secrets re-encrypted with the first key`, 키 파일의 사본은 `key files synced with their sealed copies`).
3. 인증 앱의 비밀값을 다시 잠근다. **이것을 빼고 옛 키를 지우면 인증 앱의 코드가 모두 틀리게 된다.**

   ```bash
   docker compose exec app dodok-server secrets renew
   ```

   `첫 키(k2)로 다시 암호화했습니다` 처럼 **새 키의 이름** 이 나오는지 본다. 키가 하나뿐이라는 말과 함께 실패하면 2번을 다시 한다. 몇 번 돌려도 된다.
4. 옛 키를 빼고 `docker compose up -d` 를 다시 한다. 옛 백업을 되돌릴 일이 있으면 옛 키도 보관한다.

## 복원

```bash
docker compose stop app
docker compose run --rm backup restore <백업 이름>      # 이름 없이 부르면 있는 것을 보여 준다
docker compose up -d
docker compose ps     # app (healthy)
```

- 새 DB 에 다 넣은 뒤 이름을 바꾼다. 도중에 실패하면 지금 DB 는 그대로다.
- **지금까지 쓰던 DB 는 지우지 않는다.** `dodok_before_restore_<시각>` 으로 남고, 지우는 명령을 끝에 알려 준다. 확인한 뒤 지운다.
- 사진은 백업의 것으로 덮어 합친다. Gateway 의 디바이스와 `vapid.json` 은 지금 것이 있으면 그대로 두고, 없을 때만 백업의 것을 쓴다 — 바꾸면 다시 페어링하거나, 그 뒤에 켠 기기의 푸시 구독이 무효가 된다.
- **0.22.0 앞의 백업은 0.22.0 으로 먼저 복원해 한 번 띄운 뒤 올린다.** 0.23.0 부터는 그때의 계정을 옮기는 코드가 없다. 바로 올리면 `migrate` 가 DB 를 바꾸지 않고 멈춰 그렇게 알린다. 0.22.0 으로 올릴 때 생긴 `before-deploy-…` 도 그 앞 판의 자료다.
- **`.sealed` 가 든 백업은 0.20.0 이후의 서버에서만 연다.** 키 파일이 없는 서버에 복원한 뒤 그 앞의 판을 띄우면 키를 새로 만든다.
- 서버가 떠 있으면 하지 않는다.
- 빈 서버에도 그대로 된다. `/data/backups/` 에 백업을 놓고 위를 한다.
- 배포가 잘못됐을 때는 `before-deploy-…` 를 고른다. 이때는 아래 「되돌리기」의 순서를 따른다. `before-deploy-…` 는 셋만 남고 **실패한 배포도 하나씩 만든다** — 다시 해 보는 사이에 올리기 전의 것이 밀려나니, 돌아갈 백업은 `backup now` 로 만든 것을 쓴다.

## 업데이트

```bash
docker compose run --rm backup now              # 이 백업의 이름을 적어 둔다(배포가 하나 더 남긴다)
git rev-parse --short HEAD                      # 되돌아갈 커밋을 적어 둔다
git pull --ff-only
docker compose up -d --build
docker compose ps                               # app (healthy)
```

서버 판은 「설정 → 운영」 상태 카드의 「서버」 줄에 `0.1.0 (a1b2c3d)` 꼴로 뜬다 — 앞은 `apps/server/package.json` 의 `version`(기능 묶음을 배포할 때 사람이 올린다), 괄호 안은 이미지 빌드가 붙이는 해시 앞 7자다(`Dockerfile` 의 `server-id` 단계 — 이미지 전체 입력의 내용 해시라 웹만 바뀐 배포도 바뀐다, 빌드 로그 `서버 빌드 해시(내용 해시): <12자>` 줄). 업데이트 뒤 괄호 안이 바뀌었으면 새 빌드가 뜬 것이다. Docker 밖(`pnpm -F @dodok/server dev`·dev:fake)은 `(dev)` 다. `DODOK_BUILD_ID` 를 `.env` 에 두면 이미지 해시 대신 그 값의 앞 7자를 보인다 — 보통은 두지 않는다.

마이그레이션은 부팅 때 자동이다. 러너를 쓰면 러너 상세의 「러너 토큰」 줄의 빌드 줄도 본다 — 위 「러너 설치」 절의 「업데이트」. 플러그인은 npm 판이 기본이라 서버 업데이트와 따로 돈다 — npm 갈래를 아는 플러그인(0.1.0 이후)이면 Gateway 상세의 「플러그인」이 「플러그인 <판> · 최신 <판>」이고, 최신(서버가 고른, 이 서버와 브리지 프로토콜이 맞는 가장 새 안정 npm 판 — 1시간 쥔다)이 더 높으면 「업데이트」가 그 판을 깐다. 플러그인이 `registry.npmjs.org` 에서 그 판을 토큰 없이 받아 서버가 준 무결성(sha512)으로 대조한 뒤 아래와 같은 스크립트로 내리고·설치하고·올린다. 그 판이 받는 Gateway 판보다 이 Gateway 가 낮으면 단추가 잠기고 「이 Gateway 버전(<판>)에는 설치할 수 없습니다. Gateway를 업데이트하세요.」, 맞는 판이 없으면 「이 서버와 호환되는 npm 버전이 없습니다. 서버와 같은 빌드로 설치하세요.」. 이때 「서버와 다른 빌드입니다. npm 버전이면 정상입니다.」는 경고가 아니다. 프로토콜이 달라 서버가 플러그인을 거절했으면 「이 플러그인 판(<판>)은 서버와 프로토콜이 다릅니다 — …」 띠가 뜬다 — 붙어 있지 않으니 「새 토큰 발급」의 설치 한 줄로 다시 깐다. 옛 플러그인(0.0.0 — npm 갈래를 모른다)은 아래처럼 서버 tgz 로 한 번 업데이트하면 npm 갈래를 아는 판이 된다. 새 이미지는 그 커밋의 플러그인 tgz 를 품는다 — 옛 플러그인의 「플러그인」이 「다른 빌드입니다 — 「새 토큰 발급」의 설치 명령을 다시 돌리세요」면 그 상세에서 새 토큰을 발급해 [B] 에 설치 명령을 다시 돌린다 — 업데이트마다 토큰이 바뀌므로 끝나면 위 「브리지 토큰 교체」 3·4 대로 옛 토큰을 폐기한다. 「서버와 같은 빌드입니다」면 플러그인은 그대로 둔다. 원격 업데이트를 아는 플러그인(이 판 이후)이면 그 상세의 「업데이트」로 대신할 수 있다 — 플러그인이 Gateway 상태 디렉터리 아래 `dodok-update/update.sh` 를 써서 Gateway 밖에서 돌리고(systemd 서비스면 `systemd-run --user --scope` 로, macOS 면 한 번만 도는 임시 launchd 작업 `chat.dodok.plugin-update.<시각>` 으로 — 끝나면 스스로 지운다), 서버의 플러그인 파일을 그 브리지 토큰으로 받아 sha256 을 대조한 뒤 `openclaw gateway stop` → `openclaw plugins install <tgz> --force --accept-capabilities` → `openclaw gateway start` 를 한다. 토큰이 바뀌지 않으므로 옛 토큰 폐기가 없다. 로그는 같은 자리의 `update.log`, 결과는 `last.json`. 받기·sha256 대조·서비스 확인(`openclaw gateway status`)은 Gateway 프로세스 안에서 먼저 하고, 그 단계의 실패는 Gateway 를 건드리지 않고 웹에 곧바로 사유로 돌아간다 — 스크립트에는 검증된 tgz 경로만 넘긴다(토큰은 넘기지 않는다). 받지 않으려면 [B] 의 OpenClaw 설정에 `channels.dodok.remoteUpdate: false`(`openclaw config set channels.dodok.remoteUpdate false`). 원격 업데이트를 켜 두면 dodok 서버가 그 Gateway 호스트에 플러그인 코드를 깔 수 있다 — 서버를 그만큼 믿지 않으면 `channels.dodok.remoteUpdate: false`. 서버를 옛 이미지로 되돌리면 「업데이트」가 플러그인도 그 판으로 맞춘다.

**OpenClaw 핀이 바뀌는 판(2026-11-27 의 `2026.9.4` → `2026.11.10`, 2026-12-03 의 `2026.11.10` → `2026.12.1` 처럼)으로 올릴 때는 원격 Gateway 도 같은 판으로 올린다(사람 몫 — 저장소는 Gateway 호스트를 만지지 않는다).** 핀은 「배포 Gateway 와 같은 판」이 약속이라(`docs/guides/plan.md` 10장 결정 #8) 서버만 올리면 그 동안 둘이 갈린다. 프로토콜이 v4 그대로면 런은 그대로 돈다 — 플러그인 `pluginApi` 하한(`>=2026.9.4`)이 옛 Gateway 에도 설치를 허락한다. 원격을 올리기 전 화면에 뜨는 것은 예상된 것이다: ① 「설정 → 에이전트와 연결」의 Gateway 상세와 「설정 → 운영」 상태 카드의 버전 줄에 「<원격 판> — 저장소가 검증한 버전(2026.12.1)과 다릅니다」 ② 서버가 그 Gateway 판을 처음 보거나 판이 바뀐 때 운영 사건 「Gateway 「<이름>」 검증 안 된 버전 (<판>)」(info — 같은 판을 이미 본 Gateway 면 서버 업데이트만으로는 새로 뜨지 않는다) ③ 새 이미지의 플러그인 번들은 빌드에 박힌 SDK 판 상수가 바뀌어 sha256 이 달라지므로 모든 Gateway 상세의 「플러그인」이 「다른 빌드입니다 — 「새 토큰 발급」의 설치 명령을 다시 돌리세요」 — 위 문단대로 다시 설치하거나 「업데이트」한다. 순서: 서버를 올린다 → [B] 마다 OpenClaw 를 그 판으로 올린다(그 호스트의 OpenClaw 업데이트 방법대로) → 플러그인을 다시 설치하거나 「업데이트」한다. 원격을 올리면 운영 사건 「Gateway 「<이름>」 버전이 바뀜 (<옛 판> → 2026.12.1)」(warn)이 한 번 남고 ①·② 는 더 생기지 않는다. 서버 로그 `"gateway connected"` 의 `gatewayVersion` 이 핀과 같은지 본다(체크리스트 3).

**푸시 구독이 세션에 묶이는 판(마이그레이션 `0010_push_session`)으로 올리면 기존 푸시 구독 행은 모두 지워진다** — 어느 세션이 등록했는지 몰라서다. 로그인한 채 앱을 한 번 열면 그 기기의 구독이 지금 세션으로 다시 등록된다(웹이 앱을 열 때마다 하는 동기화). 그때까지 그 기기에는 푸시가 가지 않는다.

**스레드가 있는 판(Phase 4 ① 이후)으로 올릴 때는 플러그인을 반드시 다시 설치한다.** 스레드 런은 hello 에 `threads` 를 싣는 플러그인이 붙어 있어야 돈다. 옛 플러그인이 붙어 있으면 스레드에서 에이전트를 부를 때마다 스레드에 「@dev 가 스레드에서 답하지 못했습니다. 플러그인을 새로 설치해야 합니다(「설정 → 에이전트와 연결」)」 run_error 카드(`PLUGIN_OUTDATED`)가 남고, 채널 최상위 멘션은 그대로 돈다. 다시 설치한 뒤 그 카드의 「다시 실행」을 누르면 스레드에서 답한다.

**반응이 있는 판으로 올릴 때는 플러그인을 다시 설치해야 OpenClaw 에이전트가 반응을 본다.** 서버는 에이전트의 다음 턴에 그 에이전트 메시지에 달린 반응을 싣고 플러그인이 헤더에 그 줄을 넣는데(`docs/guides/agent-guide.md` 「반응 — 지난 턴 뒤 내 메시지에 달린 것」 절), 옛 플러그인은 모르는 필드를 버린다 — 턴은 그대로 돌고 반응 줄만 없다. 「설정 → 에이전트와 연결」은 그 Gateway 상세에 「다른 빌드입니다 — 「새 토큰 발급」의 설치 명령을 다시 돌리세요」를 보인다. Claude 러너(`dodok-runner`)는 다시 설치하지 않는다 — 턴 사실은 서버가 만들어 보낸다. 반응 판의 플러그인은 hello 를 바꾸지 않아 아래 「되돌리기」에서 반응 전 서버(Phase 4 ① 이후)에도 붙는다 — 반응 줄이 없을 뿐이다. 마이그레이션(`0019_message_reactions`)이 기존 에이전트 세션의 반응 기준 시각을 마이그레이션 때로 채운다 — 올리기 전의 반응은 없으니 잃는 것이 없다.

**자동화가 있는 판으로 올릴 때는 플러그인·러너를 다시 설치하지 않는다.** 에이전트는 자동화 글을 보낸 사람 `system:automation` 으로 받는데, 플러그인과 러너가 이미 다루는 꼴이다. 마이그레이션(`0020_automations`)은 새 표만 만든다. 웹훅 수신 경로 `/hooks/*` 는 서버 라우트라 `up -d --build` 로 함께 올라간다.

**제어 MCP 가 있는 판으로 올릴 때는 플러그인과 러너를 모두 다시 설치해야 채널 안 에이전트가 제어 도구를 쓴다.** 옛 플러그인·옛 `dodok-runner` 는 도구가 없을 뿐 런은 그대로 돈다(옛 플러그인은 hello 에 `control` 을 싣지 않아 서버가 그 Gateway 의 제어 호출을 받지 않는다). 「설정 → 에이전트와 연결」은 그 Gateway 상세에 「다른 빌드입니다 — 「새 토큰 발급」의 설치 명령을 다시 돌리세요」를, 러너 토큰 줄에 「서버와 다른 빌드입니다 — …」를 보인다(러너 줄은 npm 판이면 늘 보이는 정보라 이 판을 지났는지는 러너 판본으로 본다) — 플러그인은 그 상세에서 새 토큰을 발급해 체크리스트 4 의 설치 명령, 러너는 위 「러너 설치」 절의 「업데이트」. 바깥 클라이언트의 `/mcp` 는 서버 라우트라 `up -d --build` 로 함께 올라간다. 마이그레이션(`0022_run_requested_by`·`0023_personal_tokens`·`0024_approval_requested_by`)은 열·표만 더한다 — 올리기 전의 런은 「시킨 사람」이 비어 있어, 그 런의 「다시 실행」으로 생긴 런도 읽기 도구만 쓴다.

**채널 세션이 있는 판으로 올릴 때는 플러그인과 `dodok-runner` 를 모두 다시 설치해야 한다 — 안 하면 에이전트 답이 저장되지 않는다.** 이 판부터 에이전트가 보내는 글(플러그인 `OutboundMessage`·러너 `RunnerOutboundPost`)은 채널 id 대신 세션(대화) id(`conversationId`)를 싣고, 첨부 올리기 헤더도 `x-dodok-channel-id` 가 아니라 `x-dodok-conversation-id` 다 — 옛 플러그인·옛 러너의 답 글·첨부는 서버 Zod 에서 거절된다. 제어 도구도 바뀌었다: 옛 판은 `read_messages` 에 `channelId` 를 보내 `VALIDATION` 이 되고 새 읽기 도구 `list_conversations` 가 없다. 「설정 → 에이전트와 연결」은 그 Gateway 상세에 「다른 빌드입니다 — 「새 토큰 발급」의 설치 명령을 다시 돌리세요」를, 러너 토큰 줄에 「서버와 다른 빌드입니다 — …」를 보인다(러너 줄은 npm 판이면 늘 보이는 정보라 이 판을 지났는지는 러너 판본으로 본다) — 플러그인은 그 상세에서 새 토큰을 발급해 체크리스트 4 의 설치 명령, 러너는 위 「러너 설치」 절의 「업데이트」. 마이그레이션(`0025_channel_conversations`~`0028_conversation_reads`)은 채널마다 「이전 대화」 세션 하나(id = 그 채널 id)를 만들어 그 채널의 메시지·런·에이전트 세션·읽음을 모두 옮긴다 — 저장된 세션 키가 그대로라 에이전트는 「이전 대화」에서 전 대화를 이어 간다(`docs/superpowers/reports/2026-10-26-channel-sessions-live-smoke-report.md` 「26.3 합격 기준」 기준 4). 이 마이그레이션은 `messages` 등 네 표를 다시 만들므로 올리기 전 백업(위 첫 줄)을 꼭 남긴다.

**에이전트 DM 이 있는 판으로 올릴 때는 플러그인을 다시 설치해야 OpenClaw 에이전트가 DM 인 줄 안다.** DM 의 런에서 서버가 인바운드에 주인 핸들을 싣고 플러그인이 헤더에 `다이렉트 메시지: @<주인> 님과 1:1` 줄을 넣는데(`docs/guides/agent-guide.md` 「DM — 주인과 1:1」 절), 옛 플러그인은 모르는 필드를 버린다 — DM 런은 그대로 돌고 그 줄만 없다(참여자·「DM 에는 릴레이가 없습니다」 릴레이 줄은 서버가 만들어 옛 플러그인에도 간다). 「설정 → 에이전트와 연결」은 그 Gateway 상세에 「다른 빌드입니다 — 「새 토큰 발급」의 설치 명령을 다시 돌리세요」를 보인다 — 그 상세에서 새 토큰을 발급해 체크리스트 4 의 설치 명령. Claude 러너(`dodok-runner`)는 다시 설치하지 않는다 — DM 의 턴 사실·DM 틀은 서버가 만들어 보낸다. 마이그레이션(`0029_agent_dms`)은 열과 인덱스만 더한다 — `channels.kind`(기존 채널은 모두 `channel`)·`dm_owner_id`·`dm_agent_id`, 유일 인덱스 `channels_dm_pair`, `agents.dm_access`(기존 에이전트는 모두 기본 `admins` — owner·admin 만 DM 을 연다). 올린 뒤 member 에게 DM 을 열어 주려면 「설정」 → 「에이전트와 연결」의 그 에이전트 상세에서 「DM 허용」을 「모두」로 바꾼다(`docs/guides/web-behavior.md` 「다이렉트 메시지」 절).

**사람 간 DM(사람 1:1·그룹 DM)이 있는 판으로 올릴 때도 플러그인을 다시 설치해야 OpenClaw 에이전트가 그룹 DM 인 줄 안다.** 그룹 DM 의 런에서 서버가 인바운드에 `groupDm` 을 싣고 플러그인이 헤더에 `그룹 DM: 참여자만 보는 대화` 줄을 넣는데(`docs/guides/agent-guide.md` 「그룹 DM」 절), 옛 플러그인은 그 필드를 버린다 — 그룹 DM 런은 그대로 돌고 그 줄만 없다(참여자·릴레이 줄은 서버가 만들어 옛 플러그인에도 간다). 설치는 위 에이전트 DM 문단과 같다(Gateway 상세에서 새 토큰 발급 → 체크리스트 4 의 설치 명령). Claude 러너는 다시 설치하지 않는다 — 그룹 DM 의 턴 사실·틀도 서버가 만들어 보낸다. 마이그레이션(`0035_human_dms`)은 열과 인덱스만 더한다 — `channels.direct_key`(기존 채널은 모두 비어 있다)와 유일 인덱스 `channels_direct_key`(`kind = 'direct'` 인 행만). 그룹 DM 에 에이전트를 넣으려면 참여하는 사람 모두가 그 에이전트의 「DM 허용」 안이어야 한다 — 기본 `admins` 인 에이전트는 member 가 든 그룹에 넣을 수 없으니, 그런 그룹이 필요하면 그 에이전트를 「모두」로 바꾼다.

**러너 세션 설정 판(마이그레이션 `0037_conversation_agent_settings`)으로 올릴 때는 플러그인·`dodok-runner` 를 다시 설치하지 않아도 런은 돈다.** 러너 에이전트의 모델·권한 모드가 에이전트 정의에서 대화(세션)마다의 설정으로 옮겨 간다 — 0037 이 기존 러너 에이전트의 모델·권한 모드를 그 에이전트의 세션이 있는 대화마다 한 행으로 옮기고, 같은 값을 그 에이전트의 「새 세션 기본값」에도 옮긴 뒤 옛 열(`model`·`permission_mode`·`allowed_tools_json`)을 지운다. **허용 도구는 버린다** — 올린 뒤 그 에이전트는 미리 허용한 도구 없이 돌고, 쓰기 도구는 승인 카드로 묻는다(러너 설정의 도구 상한은 그대로 걸린다). 금지 도구(`disallowed_tools_json`)는 남는다. 서버가 실어 보내는 effort 는 옛 `dodok-runner` 가 모르는 필드라 버리고 런은 그대로 돈다 — effort 를 쓰려면 위 「러너 설치」 절의 「업데이트」로 러너를 올린다. 옛 러너는 실행 끝에 컨텍스트 사용량을 싣지 않아 상태 줄의 컨텍스트가 「—」로 남는다. 열을 지우는 마이그레이션이라 올리기 전 백업(위 첫 줄)을 남긴다.

**사이드바 섹션 판(마이그레이션 `0038_user_sidebar_layouts`)으로 올릴 때는 플러그인·`dodok-runner` 를 다시 설치하지 않는다.** 새 표 하나만 만든다 — 섹션은 사람마다 웹에서 새로 만든다.

**세션 에이전트 초대 판(마이그레이션 `0039_conversation_agents`)으로 올릴 때는 플러그인을 다시 설치해야 OpenClaw 에이전트가 「초대됨」을 안다.** 새 표 하나만 만든다 — 올리기 전에는 초대가 없으니 잃는 것이 없다. 서버가 인바운드 참여자에 `invited` 를 싣고 플러그인이 헤더에 `(에이전트, 초대됨)` 과 `세션 초대: …` 줄을 넣는데(`docs/guides/agent-guide.md` 「세션」 절), 옛 플러그인은 모르는 필드를 버린다 — 초대받은 에이전트의 런은 그대로 돌고 그 표시만 없다(참여자 줄·릴레이 규칙은 서버가 만들어 옛 플러그인에도 간다). `dodok-runner` 는 다시 설치하지 않는다 — 러너의 턴 사실은 서버가 만들어 보낸다. 이 판부터 채널에서 뺀 에이전트의 늦게 온 답도 저장만 된다(릴레이·푸시 없음).

**러너 일반화 판(마이그레이션 `0030_runner_provider`·`0031_runner_projects`)으로 올릴 때는 `dodok-runner` 를 다시 설치하고 설정 파일을 새 꼴로 바꿔야 한다.** 러너 프로토콜이 2 로 올라 옛 러너는 `PROTOCOL_MISMATCH` 로 끝나고, 새 러너는 `agents` 키가 든 옛 설정을 거절한다(「러너 설치」 4). 서버는 기존 러너 에이전트의 작업 디렉터리를 모르므로(러너 설정에만 있었다) **0031 이 프로젝트 없는 러너 에이전트를 모두 보관한다** — 메시지·런의 작성자로 남고, 「보관한 에이전트」 줄은 「프로젝트가 없어 복원할 수 없습니다. 새로 만드세요.」다. 순서: 서버를 올린다 → [R] 에서 러너를 다시 설치하고(「러너 설치」 2) 설정을 `roots`·`programs` 로 바꿔 띄운다 → 설정 → 에이전트와 연결의 그 러너 상세에서 그 디렉터리를 프로젝트로 더하고 에이전트를 새로 만든다(핸들은 보관한 에이전트가 쥐고 있으니 다른 핸들로) → 채널에 넣는다. 플러그인은 그대로다.

### 플러그인을 터미널에서 올리기

화면의 「업데이트」 를 쓸 수 없거나 실패했을 때 Gateway 가 있는 컴퓨터의 터미널에서 한다. **「설정 → 에이전트와 연결」 의 그 Gateway 에 보이는 명령을 복사해 실행한다** — 서버가 그 Gateway 에 맞는 명령과 버전을 정해 보인다. 화면을 볼 수 없으면 아래 한 줄이 같은 일을 한다. 토큰이 필요 없고 설정은 그대로다.

```sh
curl -fsS https://<도메인>/api/v1/setup/plugin-install.sh | bash -s update
```

Gateway 를 끄고, 서버가 고른 npm 버전을 설치하고, 다시 켠다(앱이 서비스 없이 직접 돌리는 Gateway 는 떠 있는 채 설치하고 끝에 한 번 끈다). 몇 분 걸릴 수 있으니 끊지 말고 기다린다.

| Gateway 를 돌리는 것 | 화면의 「업데이트」 | 직접 할 때 화면에 보이는 명령 | OpenClaw 를 올리는 법 |
| --- | --- | --- | --- |
| OpenClaw 앱(백그라운드 서비스, LaunchAgent) | 됨 | 앱의 `~/.openclaw/bin/openclaw` 로 끄고, 설치하고, 켠다 | 앱에서(Settings → Updates → This Mac → Check for Updates) |
| OpenClaw 앱이 직접(서비스 없음) | 안 됨. 버튼 대신 명령을 보인다 | 앱의 `openclaw` 로 떠 있는 채 설치하고 끝에 한 번 끈다. 앱이 새 플러그인으로 다시 켠다(먼저 끄면 앱이 곧바로 켜서 설치와 부딪힌다). 1분을 못 채우고 다섯 번 꺼지면 앱이 멈추니, 그때는 앱을 종료했다 다시 연다 | 앱에서 |
| npm 으로 깐 것(macOS, Linux 의 서비스) | 됨 | `openclaw` 로 끄고, 설치하고, 켠다 | `openclaw update --yes` |
| 공식 컨테이너 이미지 | 안 됨. 버튼 대신 명령을 보인다 | 컨테이너 안에서 설치하고 컨테이너를 다시 시작한다 | 새 이미지로 컨테이너를 다시 만든다 |
| 모름(0.8.1 까지의 플러그인) | macOS 의 0.6.0 까지만 안 됨 | 위의 `… \| bash -s update`. 그 컴퓨터에서 앱인지 npm 인지 보고 고른다 | |

- **OpenClaw 앱을 쓰면 `openclaw update` 를 치지 않는다** — 「Managed by OpenClaw.app」 으로 거절된다. Gateway 가 끊겨 있으면 앱을 종료했다 다시 연다.
- **npm 으로 깔았고 `openclaw --version` 이 Gateway 보다 새 버전이면** 먼저 `openclaw update --yes` 를 친다. 「couldn't finish updating」 으로 끝나면 거기서 멈춘다 — Gateway 는 그대로 떠 있다. 「already running」 이면 끊긴 업데이트가 뒤에 남아 있는 것이니 컴퓨터를 다시 시작한 뒤 다시 한다. 「restart could not be confirmed」 는 꺼져 있던 Gateway 에서 나오며 괜찮다.
- **설치가 도중에 끊긴 뒤라면** OpenClaw 의 잠금이 풀리기를 기다리느라 6분까지 걸린다.
- **끝난 뒤에도 Gateway 가 꺼져 있으면** 「설정 → 에이전트와 연결」 에서 몇 분 지켜보고, 그래도 끊겨 있으면 앱은 종료했다 다시 열고 npm 은 컴퓨터를 다시 시작한 뒤 `openclaw gateway start` 를 친다. 오류로 끝나도 Gateway 는 떠 있을 수 있으니 화면에서 연결됐는지 먼저 본다.

Gateway 가 꺼진 채 남던 까닭 — 둘 다 옛 플러그인(0.6.0 까지)의 원격 업데이트에서 났다.

- **OpenClaw 앱이 돌리는 Gateway** — 앱은 그 Gateway 에게 임시 폴더에 만든 `openclaw` 를 준다. Gateway 가 꺼지면 그 파일도 사라져서, 옛 플러그인은 끈 뒤에 설치도 켜기도 하지 못했다. 0.7.0 부터는 Gateway 를 돌리던 파일로 설치하고 launchd 로 켠다.
- **PATH 의 `openclaw` 가 Gateway 보다 새 버전일 때** — 그것으로 설치하면 설정에 새 버전이 적히고, 옛 버전의 Gateway 는 그 설정으로 시작하기를 거부한다. 앱을 쓰면서 npm 으로도 깔아 둔 컴퓨터에서도 그렇다. 그래서 앱의 Gateway 에는 앱의 것을 경로로 부른다.

어느 것으로 할지는 앱이 깔려 있는지로 정하지 않는다 — 앱은 창으로만 쓰고 Gateway 는 npm 으로 돌리는 구성(OpenClaw 문서 「Switch an app-managed Gateway to npm」)에도 앱의 `~/.openclaw/bin/openclaw` 가 남아 있다. LaunchAgent 가 실제로 돌리는 것을 본다. `OPENCLAW_PROFILE` 을 쓰는 이름 있는 프로필은 고르지 않고 PATH 의 `openclaw` 를 쓴다.

확인한 것과 못 한 것 — GitHub 의 일회용 컴퓨터에서 화면이 보이는 명령을 글자 그대로 쳐서, 새 플러그인이 붙어 가짜 모델로 답하는 것까지 봤다(2026-12-31).

- **진짜 OpenClaw 앱 2026.12.23, macOS 26**(`.github/workflows/plugin-update-app.yml`): 떠 있음, 앱을 새 버전으로 바꾼 뒤, 앱이 직접 실행, npm 의 새 `openclaw` 가 PATH 에 따로 있음, 앱은 두고 Gateway 는 npm(`openclaw update` 를 거친 뒤까지), 공식 설치기의 옛 Node 서비스와 앱이 그것을 넘겨받은 뒤.
- **공식 컨테이너 이미지 2026.12.23**(같은 파일).
- **npm 으로 깐 것**: macOS 와 Ubuntu 의 서비스(`plugin-update-check.yml`), 시작을 거부하는 Gateway 와 도중에 끊긴 OpenClaw 업데이트(`plugin-update-repro.yml`).
- **못 본 것**: 컴퓨터를 실제로 다시 시작하는 것, macOS 27, 이름 있는 프로필, OpenClaw 의 Windows·Linux 데스크톱 앱.

### 0.23.0 으로 올리기

0.21 까지의 로컬 토큰과, 그 판으로 되돌아가기 위한 코드와 DB 의 옛 로그인 표를 지우는 판이다. `.env` 에 더할 값은 없다. 위 「업데이트」 대로 서버만 올린다.

⚠ **0.22.0 을 먼저 거친다.** 계정을 새 로그인으로 옮기는 코드는 0.22.0 에만 있다. 0.21 까지의 서버나 그 백업에서 바로 올리면 `migrate` 가 **DB 를 바꾸지 않고** 멈춰 「0.22.0으로 먼저 올린 뒤 이 버전으로 올리세요」 라고 알린다. compose 가 옛 서버를 먼저 내리므로 서버는 멈춘 채다. 앞 커밋으로 다시 `up` 하면 그대로 이어진다. `scripts/preflight.sh` 는 서버를 내리기 전에 같은 것을 알린다.

- 0.22.0 으로 올린 뒤 0.21.0 으로 되돌린 적이 있고, 그동안 가입하거나 비밀번호를 바꾼 사람이 있어도 멈춘다. 0.22.0 을 한 번 더 띄우면 된다.
- 0.3.0 앞의 SQLite 에서도 같다. 0.22.0 으로 옮긴 뒤 올린다. 이미 옮긴 서버는 옛 파일이 남아 있어도 된다.

**올리기 전에**

- **기기마다 앱을 한 번 연다.** 0.22.0 으로 올린 뒤 한 번도 열지 않은 기기는 이번에 로그아웃되고 알림도 그친다. 로그인해 앱을 열면 알림이 다시 온다.
- **직접 백업을 하나 만들고 이름을 적는다**(`docker compose run --rm backup now`). 되돌릴 때 이것을 쓴다.

**달라지는 것**

- 로컬 토큰으로 세션을 받던 스크립트는 더 되지 않는다. 이름과 비밀번호로 로그인하거나(쿠키), 제어 MCP 를 개인 토큰으로 쓴다.
- 로그인 화면의 「소유자 로컬 토큰으로 로그인」 과 보안 화면의 「이전 로컬 토큰」, `admin lock-for-rollback` 이 없어진다.
- `.env` 의 `LOCAL_AUTH_TOKEN`, `OWNER_HANDLE`, `DODOK_WORKSPACE_NAME` 을 지워도 된다. **소유자가 비밀번호를 아직 바꾸지 않았으면 `LOCAL_AUTH_TOKEN` 의 값이 지금의 비밀번호다.** 바꾼 뒤에 지운다.
- 그대로인 것: 사용자 이름 `owner`, 비밀번호, 2단계 인증, 패스키, 로그인된 브라우저, 초대와 재설정 링크, 개인 토큰, 러너, 플러그인, 데스크톱 앱.
- 새로고침하지 않은 0.22.0 의 보안 화면은 소유자에게 「찾을 수 없는 주소입니다」 를 띄운다. 나머지는 그대로 쓸 수 있고, 새로고침하면 사라진다.

**되돌리기** — ⚠ **커밋만 되돌리면 뜨지 않는다.** 0.22.0 의 `migrate` 가 지운 표를 찾다가 `DB 오류 42P01` 로 멈춘다. DB 는 그대로라 0.23.0 으로 다시 `up` 하면 이어진다. 0.22.0 으로 돌아가려면 위에서 만든 백업을 복원한다. 차례는 아래 「되돌리기」 의 명령 그대로이고, **올린 뒤에 쓴 글과 가입한 사람은 잃는다.** 0.21 이하로는 그 백업으로도 돌아갈 수 없다.

### 0.22.0 으로 올리기

사람의 로그인이 바뀌는 판이다. 소유자도 사용자 이름과 비밀번호로 로그인하고, 누구나 2단계 인증(인증 앱, 패스키)을 켤 수 있다. **`.env` 에 더할 값도 지울 값도 없다.** 위 「업데이트」 대로 서버만 올린다. 0.19.1 이나 그 앞에서 바로 올리면 아래 「0.20.0 으로 올리기」 의 「올린 뒤 한 번」 도 한다(0.19.0 이나 그 앞이면 「0.19.1 로 올리기」 의 준비까지).

- **다시 로그인하지 않는다.** 멤버의 이메일과 비밀번호, 푸시 구독, 러너, 플러그인, 데스크톱 앱, 개인 토큰, 초대 링크가 그대로다. 쓰이지 않은 재설정 링크만 무효가 되니 새로 만든다.
- **올린 뒤 소유자가 한 번** — 「설정」 → 「보안」 → 비밀번호 「변경」. 「현재 비밀번호」 는 `.env` 의 `LOCAL_AUTH_TOKEN` 값이다. 로그아웃된 기기에서는 사용자 이름 `owner` 와 그 값으로 로그인한다.
- **`LOCAL_AUTH_TOKEN` 을 `.env` 에서 지우지 않는다.** 0.22.0 은 읽지 않지만, 없으면 0.21.0 으로 되돌릴 때 `docker compose` 가 멈춘다.
- **그 토큰을 쓰는 스크립트** — 올린 때부터 90일 동안 그대로 된다. 웹 로그인, 관리자 초대, 역할 바꾸기, 재설정 링크는 그 토큰으로 할 수 없다. 쓰는 곳이 없으면 「보안」 의 「이전 로컬 토큰」 에서 먼저 「폐기」 한다. **폐기하기 전에 그 토큰으로 만든 것은 폐기해도 남는다.** 토큰이 샜을 수 있으면 멤버 목록, 「대기 중인 초대」, 「내 계정」 의 「MCP 토큰」 에 모르는 것이 있는지 함께 본다.
- **이메일이 겹치는 계정** — 대소문자만 다른 이메일이 둘이면 먼저 만든 사람만 이메일로 로그인한다. 나머지는 사용자 이름으로 로그인한다. 누구이고 그 이름이 무엇인지 `docker compose logs migrate` 에 나온다.
- **올린 직후 로그인하지 못하는 사람이 있으면** — `docker compose run --rm migrate` 를 한 번 더 부른다. 서버를 켜 둔 채로 되고 다른 사람의 로그인은 끊기지 않는다. 올리는 동안 옛 서버에서 가입하거나 비밀번호를 바꾼 사람을 마저 옮긴다(옛 서버를 먼저 내린 뒤 옮기므로 보통은 생기지 않는다).
- **열어 둔 화면** — 새로고침할 때까지 그대로 동작한다. 옛 화면의 「소유자 로컬 토큰으로 로그인」 만 새로고침하라고 답한다.
- **데스크톱 앱** — 쓰던 앱 그대로 된다. 앱에서 패스키로 로그인하려면 0.3.0-preview.4 이상으로 업데이트한다. 그 앞의 앱에는 버튼 대신 업데이트 안내가 보인다. **2단계 인증 수단이 패스키뿐인 사람은 옛 앱에서 복구 코드로만 로그인한다.** 이미 로그인된 앱은 그대로다.
- **모두에게 2단계 인증을 요구하려면** 위 「멤버 초대·비밀번호 재설정·비활성화」 의 「로그인 방식」.

**되돌리기**

⚠ **2단계 인증을 켠 사람도 0.21.0 에서는 비밀번호만으로 들어온다.** 소유자는 `LOCAL_AUTH_TOKEN` 만으로 들어온다. 그 판에는 2단계 인증이 없다. 멤버의 것을 막으려면 **되돌리기 직전에, 아직 0.22.0 이 떠 있을 때** 잠근다.

```bash
docker compose exec app dodok-server admin lock-for-rollback     # 선택. 2단계 인증을 켠 멤버를 0.21.0 에서 로그인하지 못하게 한다
```

- 잠근 멤버는 0.21.0 에서 로그인할 수 없다. 급하면 0.21.0 에서 재설정 링크를 만들어 준다. 다시 올리면 저절로 풀린다.
- 소유자는 잠그지 않는다. 0.21.0 이 뜰 때마다 소유자의 비밀번호를 `LOCAL_AUTH_TOKEN` 으로 맞추기 때문이고, 그래서 모두 잠겨도 소유자는 들어온다.

그다음 0.21.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.**

- **다시 로그인한다.** 0.21.0 은 새 로그인을 모른다. 멤버는 0.22.0 에서 바꾼 비밀번호와 거기서 가입한 계정으로도 이메일로 들어온다. 소유자는 `LOCAL_AUTH_TOKEN` 이다. 로그인한 뒤 앱을 열면 그 기기의 푸시가 다시 온다.
- **다시 올린 뒤** — 소유자의 새 비밀번호, 인증 앱, 패스키, 복구 코드가 그대로다. 되돌린 동안 바꾼 비밀번호와 가입한 사람, 그때의 로그인과 푸시도 이어진다.

### 0.21.0 으로 올리기

앱을 열면 홈이 먼저 보이고, ⌘K 한 창에서 채널, 세션, 사람, 문서, 메시지를 찾고, 설정의 메뉴가 사이드바에 서는 판이다. DB 스키마와 설정은 바뀌지 않는다. 위 「업데이트」 대로 서버만 올린다. 0.19.1 이나 그 앞에서 바로 올리면 아래 「0.20.0 으로 올리기」 의 「올린 뒤 한 번」 도 한다(0.19.0 이나 그 앞이면 「0.19.1 로 올리기」 의 준비까지).

- **열어 둔 화면** — 새로고침할 때까지 옛 화면이 새 서버로 그대로 동작한다. 앱을 다시 열거나 탭을 하나 더 열면 「새 버전이 있습니다」 가 뜬다. 「새로고침」 을 누르면 **열어 둔 탭이 모두 새로고침되고, 보내지 않은 글은 사라진다.** 홈은 그다음에 열 때부터 먼저 보인다.
- **그대로인 것** — 주소와 북마크(`/board` 는 홈을 연다), 단축키, 사이드바의 너비와 섹션, 로그인, 푸시, 러너, 플러그인, 데스크톱 앱.
- **러너 0.30.0**(서버와 따로 올린다) — 16,000자를 넘어 승인 카드에 다 보일 수 없는 명령을 Claude Code 도 묻지 않고 거부한다. **러너를 올려야 적용된다.** 「설정 → 업데이트」 에서 러너를 올린다. 서버와 러너 가운데 무엇을 먼저 올려도 된다. 올리기 전의 러너는 끝이 잘린 명령도 묻는다.

**되돌리기** — 0.20.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.**

- **열어 둔 새 화면** — 새로고침할 때까지 홈에는 「승인 요청을 불러오지 못했습니다」, 찾기에는 「세션과 문서를 검색하지 못했습니다」 가 보인다. 대화는 그대로 된다.

### 0.20.0 으로 올리기

다시 로그인할 때 쓰던 글과 알림이 이어지고, 키 파일의 사본을 백업에 담고, 이전 판이 남긴 데이터를 지우는 명령이 생기는 판이다. DB 스키마와 설정은 바뀌지 않는다. 위 「업데이트」 대로 서버만 올린다. 0.19.0 이나 그 앞에서 바로 올리면 아래 「0.19.1 로 올리기」 의 준비도 한다.

- **올린 뒤 한 번** — `docker compose exec app dodok-server backups seal`. 배포가 남긴 `before-deploy-…` 는 새 서버가 뜨기 전에 만들어져 사본이 아직 없다.
- **로그인** — 쓰는 동안 30일이 계속 늘어난다. 30일 동안 쓰지 않으면 끝난다.
- **이전 판의 데이터** — 0.2.x 에서 옮겨 온 서버면 「설정 → 운영」 상태 카드에 「이전 버전의 데이터」 가 보인다. 지우는 법은 아래 「0.3.0 으로 올리기」 의 「옛 파일 지우기」.

**되돌리기** — 0.19.1 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 다시 페어링하지 않고 푸시 구독도 그대로다.

- **0.20.0 에서 만든 백업** — 되돌린 서버에서 복원해도 지금의 키 파일이 있으면 그대로 된다. 키 파일이 없는 빈 서버에는 0.20.0 이후의 판으로 복원한다.
- **다시 올린 뒤** — 되돌린 동안 바뀐 키가 그대로 이긴다. 할 일은 없다.

### 0.19.1 로 올리기

세션 값의 꼴이 바뀌는 판이다. **올리면 모두 한 번 다시 로그인한다.** DB 스키마와 설정은 바뀌지 않는다(`AUTH_SECRET` 도 그대로 둔다). 위 「업데이트」 대로 서버만 올린다.

- **올리기 전에 알린다** — 서버가 바뀌면 열어 둔 화면이 곧바로 로그인 화면으로 가고, **보내지 않은 글은 사라진다.** 로그인하면 보던 채널로 돌아온다.
- **알림** — 웹 푸시를 켠 기기는 다시 로그인한 뒤 설정의 「알림」 에서 한 번 다시 켠다. 데스크톱 앱은 로그인할 때까지 알림이 오지 않으니 창을 한 번 연다.
- **로그인은 IP 마다 1분에 5번이다** — 여럿이 한 주소 뒤에 있으면 나누어 로그인한다.
- **그대로인 것** — 러너, 플러그인, 개인 토큰(`/mcp`), 웹훅, 초대와 재설정 링크, 문서의 공개 주소.

**되돌리기** — 0.19.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 0.19.1 에서 한 로그인은 그대로 이어진다.

- **비밀번호** — 되돌린 동안 0.19.1 에서 로그인한 기기로 비밀번호를 바꾸면 그 기기도 로그아웃된다.
- **다시 올린 뒤** — 되돌린 동안 로그인한 사람은 한 번 더 로그인한다. 0.19.1 에서 로그인해 둔 사람은 그대로다.

### 0.19.0 으로 올리기

자동화의 글을 기간마다 한 세션에 모으는 판이다. 앱의 자동화는 글을 올릴 세션을 고르고, OpenClaw 자동화(cron)는 `--to channel:<채널 ID>/2w` 처럼 기간을 적는다. 있던 표 둘에 열이 둘씩 는다(마이그레이션 `0017_automation_session`). 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 「설정 → 에이전트와 연결 → 업데이트」 에서 플러그인(0.13.0)을 올린다. 러너는 0.29.1 그대로다. 0.17.1 이나 0.17.0 에서 바로 올리면 아래 「0.18.0 으로 올리기」 를, 0.17.0 이면 「0.17.1 으로 올리기」 도 함께 보고 러너를 0.29.1 로 올린다.
- **있던 것은 그대로다** — 앱의 자동화는 모두 「늘 같은 세션」 이다. cron 의 `session:`, `channel:`, `/daily` 작업도 그대로이고, `/daily` 는 올린 날에도 그날의 세션을 잇는다.
- **플러그인만 올렸을 때** — 기간을 모르는 서버에는 `/2w` 의 글을 보내지 않는다. 까닭은 `openclaw cron runs --id <작업 ID>` 에 남는다. 서버만 올리면 플러그인 0.12.0 이 `/2w` 를 읽을 수 없는 받는 곳으로 거절한다.

**되돌리기** — 0.18.0 이나 0.17.x 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 플러그인과 러너는 그대로 둔다. 만든 세션과 글은 보통 세션으로 남는다.

- **앱의 자동화** — 되돌린 동안 모두 자기 세션(`⚙ <이름>`)에 올린다. 고른 것은 DB 에 남아 다시 올리면 돌아온다.
- **cron 의 `/2w` 같은 작업** — 되돌린 동안 까닭과 함께 실패하고 글은 오지 않는다. 급하면 `--to` 를 바꾼다. `session:` 은 어느 판에서나 되고, `channel:` 과 `/daily` 는 0.18.0 에서만 된다(0.17.x 에서는 거절된다. 「이전 대화」 가 있는 채널이면 `channel:` 은 거기로 간다).
- **다시 올린 뒤** — 0.18.0 은 7일 지난 기록을 치운다. 0.18.0 으로 되돌렸다가 다시 올리면 `/2w` 같은 작업의 기간을 새로 셀 수 있다. 앱의 자동화는 그대로 이어 센다.

### 0.18.0 으로 올리기

OpenClaw 자동화(cron)의 결과를 채널로 보내면 새 세션을 여는 판이다. 표 하나가 는다(마이그레이션 `0016_proactive_sessions`). 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 「설정 → 에이전트와 연결 → 업데이트」 에서 플러그인(0.12.0)을 올린다. 러너는 0.29.1 그대로다. 플러그인이 0.11.1 이하면 채널로 보낸 글은 지금처럼 거절되고, 까닭에 플러그인을 올리라고 나온다. 0.17.0 에서 바로 올리면 러너도 0.29.1 로 올리고, 아래 「0.17.1 으로 올리기」 를 함께 본다.
- **받는 곳** — `--to channel:<채널 ID>` 는 실행마다 새 세션, `channel:<채널 ID>/daily` 는 날마다 세션 하나다. 에이전트가 글의 첫 줄로 고르게 할 수도 있다(매뉴얼 「OpenClaw 연결하기」 의 「자동화의 결과를 dodok으로 받기」).
- **달라지는 작업** — `--to channel:<「이전 대화」의 ID>` 로 만든 작업은 「이전 대화」 대신 **새 세션을 연다**(그 ID 는 채널 ID 와 같다). 그대로 두려면 작업의 `--to` 를 `session:<ID>` 로 바꾼다. 접두어가 없는 작업과, 다른 세션의 ID 를 적은 작업은 그대로다.

**되돌리기** — 0.17.1 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 새 표는 옛 서버가 보지 않고, 자동화가 연 세션은 보통 세션으로 남아 읽고 닫을 수 있다. 플러그인은 그대로 둔다. 되돌린 동안 채널로 보낸 글은 거절되고(「이전 대화」 가 있는 채널이면 거기로 간다), `session:` 은 그대로 된다.

### 0.17.1 으로 올리기

확인 카드를 놓치지 않게 하고, 복사한 ID 앞에 `session:` 과 `channel:` 을 붙이고, 메시지의 표를 복사하는 판이다. DB 와 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 「설정 → 에이전트와 연결 → 업데이트」 에서 러너(0.29.1)와 플러그인(0.11.1)을 함께 올린다.
- **복사한 `session:<ID>`** — 플러그인이 0.11.0 이하면 `--to session:<ID>` 로 만든 작업이 실행은 되고 전달만 `dodok: invalid target session:<ID>` 로 실패한다. 러너가 0.29.0 이하면 Claude Code, Codex, OpenCode 에이전트에게 그대로 줬을 때 도구가 `invalid_format` 으로 거절한다. `session:` 을 떼고 ID 만 주면 옛 판에서도 된다. 전에 `--to channel:<세션 ID>` 로 만든 작업은 고치지 않아도 된다.
- **확인 카드** — 플러그인 0.11.1 부터 확인 카드를 띄우는 도구를 모델이 직접 부른다. OpenClaw 의 Code Mode 나 Tool Search 를 쓰는 에이전트는 요청마다 입력이 약 3,500 토큰 는다(글자 수로 어림한 값). 카드의 유효 시간은 5분 그대로다.

**되돌리기** — 0.17.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 러너와 플러그인은 그대로 둔다. `--to session:<ID>` 로 만든 작업은 플러그인이 0.11.1 이면 계속 된다. OpenClaw 에이전트의 제어 도구에는 `session:` 을 뗀 ID 를 준다 — 0.17.0 의 서버는 접두어를 받지 않는다.

### 0.17.0 으로 올리기

OpenClaw 자동화(cron)의 결과를 dodok 의 세션으로 받는 판이다. 세션과 채널의 메뉴에서 ID 를 복사하고, 데스크톱 앱에서 연 화면에 앱 설정 창으로 가는 길도 생긴다. `messages` 에 열 하나와 색인 하나가 는다(마이그레이션 `0015_proactive_messages`). 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 「설정 → 에이전트와 연결 → 업데이트」 에서 플러그인(0.11.0)을 올린다. 러너는 0.29.0 그대로다. 플러그인이 0.10.0 이하면 자동화의 결과는 지금처럼 모두 거절된다.
- **받는 곳** — 그 에이전트와의 1:1 DM 과, 에이전트가 멤버이거나 초대된 일반 채널의 열린 세션이다. `--to channel:<ID>` 에는 세션 ID 를 쓴다(세션 줄 「⋯」 의 「세션 ID 복사」). 채널 ID 는 다른 값이다. 이미 만들어 둔 작업도 받는 곳이 맞으면 그대로 된다.
- **한도** — 처음에는 없다. 「설정 → 운영 → 한도」 의 「자동으로 보내는 글의 일일 한도」 로 정한다.
- **데스크톱 앱** — 앱에서 연 설정 목록의 맨 아래에 「데스크톱 앱」 이 있다. 앱 0.3.0-preview.3 부터 누르면 창이 열린다. 옛 앱에서는 여는 곳을 적는다.

**되돌리기** — 0.16.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 플러그인과 데스크톱 앱은 그대로 둔다. 되돌린 동안 플러그인 0.11.0 이 보내는 자동화의 결과는 그 에이전트가 답한 적이 있는 대화에만 들어가고, **받는 곳의 다른 제한과 하루 한도는 없다.** 초대만 되고 불린 적이 없는 세션으로는 거절된다. 이미 온 글과 정해 둔 한도는 남아 다시 올리면 그대로다.

### 0.16.0 으로 올리기

에이전트가 카드에 표, 차트, 이미지, 파일을 보내는 판이다. DB 와 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 「설정 → 에이전트와 연결 → 업데이트」 에서 러너(0.29.0)와 플러그인(0.10.0)을 함께 올린다. 옛 판이면 표와 차트의 사용법을 싣지 않아 에이전트가 만들지 않을 뿐, 나머지는 그대로 된다.
- **입력 토큰이 조금 는다** — 카드 도구의 설명이 3,248자에서 5,025자가 되고 매 실행에 실린다.
- **러너의 설치 크기가 80~110 MB 는다** — 든 Claude Code 가 2.1.283 에서 2.1.358 로 바뀐다.
- **이어지는 답** — 에이전트가 답을 쓰는 사이에 서브에이전트나 백그라운드 작업이 끝나면 이어지는 답이 사라지던 것이 러너 0.29.0 에서 고쳐진다.
- **바깥 이미지** — 카드의 `https://` 이미지는 사람이 눌러야 불러온다. 누르면 그 사이트가 누른 사람의 IP 주소와 본 시각을 안다.
- **글의 모양이 바뀐다** — 취소선은 `~~글~~` 만이다. 물결표 하나로 그은 옛 글의 취소선은 사라지고 물결표가 보인다. 이미 만든 문서도 다음에 열 때 새 규칙으로 다시 정리된다. 문서의 제목은 만들 때 정해져 그대로다.

**되돌리기** — 0.15.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 러너와 플러그인은 그대로 둔다. 되돌린 동안 표, 차트, 이미지, 파일의 자리는 「표시할 수 없는 항목입니다」 로 보이고, 본문은 남고, 카드에 실린 파일은 보통 첨부로 보여 받을 수 있다. 그 카드는 에이전트가 고칠 수 없고, 다시 올리면 돌아와 고쳐진다.

### 0.15.0 으로 올리기

에이전트가 사람이 붙인 파일의 내용을 읽고, 파일을 대화 어디에나 끌어다 놓는 판이다. DB 에 열이 하나 늘고(0014) 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 「설정 → 에이전트와 연결 → 업데이트」 에서 러너(0.28.0)와 플러그인(0.9.0)을 함께 올린다. 옛 판이면 에이전트가 파일의 이름만 받는다. 나머지는 그대로 된다. 플러그인이 0.6.0 이하면 위 「플러그인을 터미널에서 올리기」 대로 한다.
- **붙인 파일이 남는 곳이 늘어난다** — 서버의 첨부 저장소 말고도 에이전트를 실행하는 컴퓨터에 사본이 생긴다. 서버에서 메시지를 지워도 사본은 아래 기간까지 남는다.
  - 러너: `~/.dodok-runner/files`(설정 폴더를 바꿨으면 그 아래). 그 대화의 마지막 실행 뒤 30일이 지나면 지우고, 모두 2 GiB 를 넘으면 오래 쓰지 않은 대화부터 지운다.
  - OpenClaw: Gateway 의 미디어 폴더에 두 벌. **스스로 지우지 않는다.** 그 컴퓨터에서 `openclaw config set attachments.ttlHours 168` 을 실행하면 7일(받는 가장 큰 값) 뒤에 지운다. **dodok 의 첨부만이 아니라 그 Gateway 의 미디어 폴더 전체다. 다른 메신저의 파일도 함께 지워진다. 괜찮을 때만 켠다.** OpenClaw 앱이 돌리는 Gateway 면 `openclaw` 대신 `~/.openclaw/bin/openclaw` 로 친다 — PATH 의 것이 더 새 버전이면 설정에 새 버전이 적혀 Gateway 가 시작을 거부한다. **OpenClaw 2026.12.1 은 에이전트의 작업 공간(`media/inbound/openclaw-staged-*`)에도 사본을 두고, 이것은 그 설정으로도 지워지지 않는다**(정리가 미디어 폴더만 본다). 2026.12.24 는 미디어 폴더 안에만 두었다. 폴더가 하나라, 파일을 읽을 수 있는 에이전트는 같은 Gateway 의 다른 비공개 채널과 DM 의 파일도 읽을 수 있다.
- **데스크톱 앱** — 파일을 끌어다 놓는 것은 앱을 0.3.0-preview.2 이상으로 올려야 된다. 브라우저는 서버만 올리면 된다.

**되돌리기** — 0.14.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 늘어난 열은 0.14.0 이 쓰지 않는다. 러너와 플러그인은 그대로 둔다. 새 러너와 플러그인은 되돌린 서버에서도 부른 글의 파일을 받는다. 앞선 메시지의 첨부를 읽는 도구만 없어진다. 되돌린 동안에는 에이전트가 폼의 값을 바꿔도 사람이 고친 칸은 그대로 남고, 그때 바꾼 값은 다시 올려도 나중 것으로 치지 않는다. 러너까지 0.27.1 이하로 되돌리면 받아 둔 파일을 지우는 일이 멈춘다. 지우려면 `~/.dodok-runner/files` 를 직접 지운다.

### 0.14.0 으로 올리기

에이전트가 카드에 입력 폼을 보내고, 사람이 채워 한 번에 보내는 판이다. DB 와 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 러너(0.27.0)와 플러그인(0.8.1)을 업데이트한다. 러너와 플러그인이 옛 판이면 폼의 사용법을 싣지 않아 에이전트가 폼을 만들지 않을 뿐, 나머지는 그대로 된다. macOS 에서 플러그인이 0.6.0 이하면 위 「플러그인을 터미널에서 올리기」 대로 한다.
- **보낸 값이 남는 곳** — DB 와 백업, 그리고 그 에이전트를 실행하는 컴퓨터의 대화 기록이다. 「내용 삭제」 는 DB 와 화면에서만 지운다.

**되돌리기** — 0.13.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 러너와 플러그인은 그대로 둔다. 되돌린 동안 폼의 칸과 보낸 값은 「표시할 수 없는 항목입니다」 로 보이고 보낼 수 없다. **보낸 내용을 삭제할 수도 없다** — 지울 것은 되돌리기 전에 지운다. 화면에는 보이지 않지만 보낸 값이 그 대화를 읽는 사람의 기기 사본에 담기고, 다시 올려 앱을 열면 지워진다. 다시 올리면 보낸 폼과 기다리던 폼이 돌아온다. 만료 시각은 그동안에도 지나간다.

### 비공개 채널이 있는 버전으로 올리기

> **비공개 채널을 만든 뒤 앞 버전으로 되돌리면 그 채널에 아무도 들어갈 수 없습니다.** 참여자와 소유자도 같습니다. 대화는 지워지지 않고, 이 버전으로 다시 올리면 그대로 보입니다. DB 에서 `kind` 를 직접 `channel` 로 바꾸지 마세요. 그 순간 모든 멤버가 지난 대화까지 볼 수 있습니다.

DB 에 열이 하나 늘고(0013) 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올린다. 러너와 플러그인은 그대로 두어도 된다. 러너 0.24.0 과 플러그인 0.6.0 의 에이전트는 비공개 채널에서 답하지만 스스로 비공개 채널을 만들지는 못한다(도구가 옛 설명으로 거절한다). 플러그인을 업데이트해야 OpenClaw 에이전트의 머리글에 `비공개 채널:` 줄이 붙는다.
- **macOS 의 Gateway 는 이번 한 번 터미널에서 올린다** — 업데이트를 하는 쪽은 옛 플러그인이라, 0.6.0 까지는 화면의 「업데이트」 가 Gateway 를 꺼진 채 남길 수 있다. 위 「플러그인을 터미널에서 올리기」. 0.7.0 부터 화면의 「업데이트」 를 쓴다.
- **앞 버전에서 비공개로 표시한 채널** — 저절로 바뀌지 않고 지금처럼 모든 멤버가 본다. 만든 사람과 관리자의 「설정 → 보관한 채널」 에 나오면 하나씩 「공개로 유지」 나 「비공개로 변경」 을 고른다.
- **서버의 주인** — DB 와 백업, 첨부 저장소를 볼 수 있는 사람은 비공개 채널의 글도 읽을 수 있다. 암호화된 대화가 아니다.

**되돌리기** — 앞 버전의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 0.12.0 보다 앞으로 되돌리면 자동화 목록이 소유자와 관리자에게 비공개 채널의 자동화 이름과 문구를 보인다. 되돌린 동안 그 채널의 예약 자동화는 실패로 기록되고, 기다리던 도구 승인은 아무도 결정하지 못한다.

### 0.12.0 으로 올리기

한 세션에서 Claude Code 와 Codex 를 바꿔 가며 쓰고, 한 창에서 프로그램, 모델, 추론 강도를 함께 고르는 판이다. DB 에 열이 하나 늘고(0012) 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 러너(0.25.0)를 업데이트한다. 플러그인은 그대로 둔다(0.6.0). 러너 0.24.0 이 있어도 실행과 전환은 된다. 「모델 목록 새로고침」 만 러너를 업데이트하라고 거절한다.

**되돌리기** — 0.11.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 러너는 그대로 둔다. 되돌린 동안 **프로그램을 바꾼 세션은 에이전트의 프로그램으로 실행된다** — 모델과 세션 번호는 섞이지 않고, 다시 올리면 고른 프로그램이 자기 세션을 이으며 그 사이의 글을 받는다. 되돌린 동안 Claude Code 는 Codex 가 한 답을 받지 못한다. **에이전트 설정에서 프로그램 자체를 바꿨으면** 그 전에 연 세션도 되돌린 동안 새 프로그램으로 실행된다.

### 0.11.0 으로 올리기

러너에서 Codex 에이전트를 쓰고, 에이전트가 고칠 수 있는 카드를 보내고, 목록에 작업 중과 답 필요가 보이고, 러너와 플러그인을 한꺼번에 업데이트하는 판이다. DB 에 표와 열이 늘고(0009~0011) 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 러너(0.24.0)와 플러그인(0.6.0)을 업데이트한다. 옛것이 있어도 실행은 그대로 돈다. Codex 는 러너 0.24.0 부터이고, 카드는 러너 0.24.0 과 플러그인 0.6.0 부터다.
- **업데이트가 기다린다** — 실행이 끝난 뒤에 하나씩 나간다(`docs/guides/web-behavior.md` 「업데이트 한꺼번에」).

**되돌리기** — 0.10.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 러너와 플러그인은 그대로 둔다. 러너까지 0.23.0 으로 되돌리면 Codex 에이전트가 실행되지 않는다. 되돌린 동안 카드는 본문 글로만 보이고 누를 수 없으며, 다시 올리면 돌아온다. **추론 강도를 `low`·`medium`·`high`·`xhigh`·`max` 가 아닌 값(`minimal` 등)으로 정한 Codex 세션은 0.10.0 에서 `ADAPTER_ERROR:INTERNAL` 로 실패한다** — 그 세션의 추론 강도를 기본으로 바꾸면 된다.

### 0.10.0 으로 올리기

현황판의 일을 새 워크트리에서 나란히 맡기고, 여러 채널의 현황을 모아 보고, 프로젝트의 위치를 바꾸는 판이다. DB 에 열이 늘고(0008) 설정은 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 러너를 0.23.0 으로 업데이트한다. 플러그인은 그대로 둔다. 옛 러너여도 실행은 그대로 돈다. 겹치는 항목은 지금처럼 하나씩만 맡길 수 있고 「러너 업데이트 필요」 로 보인다.
- **러너 컴퓨터의 git** — 워크트리는 프로젝트의 `.worktrees/` 아래에 생기고, 저장소의 `.git/info/exclude` 에 그 폴더가 적힌다. `.gitignore` 는 바꾸지 않는다.

**되돌리기** — 0.9.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 먼저 워크트리에서 하고 있는 항목을 끝내거나 닫는다. 0.9.0 은 워크트리를 몰라 그 서브세션을 이어서 부르면 프로젝트 폴더로 보낸다. **러너는 0.23.0 으로 둔다** — 0.23.0 은 그런 실행을 거절하고, 러너까지 되돌리면 프로젝트 폴더에서 실행돼 다른 일과 섞인다. 되돌린 동안 닫은 항목의 워크트리는 다시 올리면 지운다.

### 0.9.0 으로 올리기

입력칸에 dodok 명령(`/invite` 등, `docs/guides/web-behavior.md` 「명령」 절)이 생기고, 플러그인의 원격 업데이트, 프로젝트 폴더를 못 쓸 때의 안내, 워크트리 보관을 고친 판이다. DB 도 설정도 바뀌지 않는다. 위 「업데이트」 대로 올린다.

- **순서** — 서버를 먼저 올리고 러너(0.22.1)와 플러그인(0.5.1)을 업데이트한다. 셋 중 옛것이 있어도 실행은 그대로 돈다. 옛 러너는 폴더를 못 쓰는 이유를 알리지 않고, 워크트리 보관은 러너를 올려야 고쳐진다.
- **올리면 바로 달라지는 것** — 채널에서 맨 앞에 `/new` 처럼 dodok 명령의 이름을 직접 치면 에이전트에게 가지 않고 dodok 이 처리한다. 에이전트에게 보내려면 `@에이전트 /이름` 으로 쓴다.
- **macOS 의 Gateway** — 0.6.0 까지의 플러그인은 스스로 업데이트하지 못하거나, 업데이트하다 Gateway 를 꺼진 채 남길 수 있다. 위 「플러그인을 터미널에서 올리기」 대로 한다. 0.7.0 부터 화면의 「업데이트」 를 쓴다.

**되돌리기** — 0.8.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 러너와 플러그인은 되돌리지 않아도 된다.

### 0.8.0 으로 올리기

에이전트가 남은 일을 현황에 스스로 제안하고, 현황판에 러너의 프로젝트를 연결하는 판이다(`docs/guides/web-behavior.md` 「현황」 절). **`.env` 와 덮어쓰기 파일은 그대로 두고 위 「업데이트」 대로 올린다.**

- **DB** — `migrate` 가 새 표 둘(`board_projects`·`project_snapshots`)을 만들고 `boards`·`board_items`·`board_item_links`·`board_wakes` 에 빌 수 있거나 기본값이 있는 열을 더한다. `board_wakes.item_id` 는 빌 수 있게 된다.
- **순서** — 서버를 먼저 올리고 러너(0.22.0)와 플러그인(0.5.0)을 업데이트한다. 셋 중 옛것이 있어도 실행은 그대로 돈다. 옛 러너와 플러그인의 에이전트는 시킬 때만 항목을 추가하고, 옛 러너의 프로젝트는 읽지 못한다고 보인다.
- **올리면 바로 달라지는 것** — 이미 있는 현황판의 「에이전트가 스스로 추가」 가 「제안으로」 가 된다. 원하지 않으면 「현황판 설정」 에서 「안 함」 으로 바꾼다. 둘러보기는 꺼져 있다.

**되돌리기** — 0.7.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 항목과 제안은 모두 0.7.0 에서도 보인다. 연결한 프로젝트와 설정은 DB 에 남고 0.7.0 은 보지 않는다. 다시 0.8.0 으로 올리면 이어진다.

### 0.7.0 으로 올리기

현황판에 담당 봇, 질문과 답, 대기가 생기는 판이다(`docs/guides/web-behavior.md` 「현황」 절). **`.env` 와 덮어쓰기 파일은 그대로 두고 위 「업데이트」 대로 올린다.**

- **DB** — `migrate` 가 새 표 셋(`board_questions`·`board_wakes`·`board_item_reads`)을 만들고 `boards`·`board_items` 에 빌 수 있거나 기본값이 있는 열을 더한다.
- **순서** — 서버를 먼저 올리고 러너(0.21.0)와 플러그인(0.4.0)을 업데이트한다. 셋 중 옛것이 있어도 실행은 그대로 돌고, 에이전트에게 현황판 도구만 보이지 않는다.

**되돌리기** — 0.6.1 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 항목은 모두 0.6.1 에서도 보인다. 질문의 선택지, 담당 봇, 확인할 때는 DB 에 남지만 0.6.1 은 보지 않는다 — 대기 중인 항목은 되돌린 동안 깨어나지 않고, 기록의 새 줄 몇 가지는 내용 없이 보인다. 다시 0.7.0 으로 올리면 이어진다. 그사이 때가 지난 대기는 한 번 확인하고, 그사이 다른 상태가 된 항목의 질문과 깨우기는 거둔다.

### 0.6.1 로 올리기

세션 닫기를 고친 판이다(`docs/guides/web-behavior.md` 「닫기」). DB 도 설정도 바뀌지 않는다. 위 「업데이트」 대로 올리고, 되돌리려면 0.6.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다.

### 0.6.0 으로 올리기

채널에 현황판이 생기는 판이다(`docs/guides/web-behavior.md` 「현황」 절). **`.env` 와 덮어쓰기 파일은 그대로 두고 위 「업데이트」 대로 올린다.**

- **DB** — `migrate` 가 새 표 넷(`boards`·`board_items`·`board_item_links`·`board_item_activities`)을 만든다. 있던 표는 바꾸지 않는다.
- **러너와 플러그인**은 그대로 쓴다(러너 0.20.0, 플러그인 0.3.0).

**되돌리기** — 0.5.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 새 표와 그 안의 항목은 DB 에 남고 0.5.0 은 보지 않는다. 다시 0.6.0 으로 올리면 항목이 그대로 보인다. 맡긴 일은 서브세션이라 0.5.0 에서도 열린다. 되돌린 동안 끝난 일은 다시 올렸을 때 판정한다.

### 0.5.0 으로 올리기

에이전트가 문서를 직접 만드는 판이다(`docs/guides/agent-guide.md` 「문서」 절). **`.env` 와 덮어쓰기 파일은 그대로 두고 위 「업데이트」 대로 올린다.** 0.3.0 에서 바로 올리면 아래 「0.4.0 으로 올리기」 의 S3 와 프록시도 본다.

- **순서** — 서버를 먼저 올리고 러너(0.20.0)와 플러그인(0.3.0)을 업데이트한다. 셋 중 옛것이 있어도 실행은 그대로 돌고, 문서 도구만 보이지 않는다.
- **DB** — `migrate` 가 `document_versions` 에 열 하나(`call_id`)와 인덱스 하나를 더한다.
- **이미 쓰는 에이전트** — 도구 설명만으로도 쓰지만, 답에 주소를 적게 하려면 지시에 한 줄을 더한다(`docs/guides/agent-guide.md` 의 붙여 넣을 블록).

**되돌리기** — 0.4.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다.** 그동안의 대화와 문서가 남고, 문서는 0.4.0 에서도 열린다. 러너와 플러그인은 되돌리지 않아도 된다.

### 0.4.0 으로 올리기

문서(`docs/guides/web-behavior.md` 「문서」 절)가 생기는 판이다. **`.env` 와 덮어쓰기 파일은 그대로 두고 위 「업데이트」 대로 올린다.** 0.2.x 에서 바로 올리면 아래 「0.3.0 으로 올리기」 를 따른다.

- **DB** — `migrate` 가 새 표 셋(`documents`·`document_versions`·`document_links`)을 만든다. 있던 표는 바꾸지 않는다.
- **러너와 플러그인**은 다시 설치하지 않는다.
- **덮어쓰기 파일** — 0.3.0 때 적은 `app`·`migrate` 의 `networks: { default: {}, proxy: { gw_priority: 1 } }` 는 지워도 되고 두어도 된다. **0.3.0 의 `6e04e84a` 로 되돌릴 수 있게 두려면 지우지 않는다.**
- **S3** — 문서의 내용은 `orgs/<조직 id>/documents/` 에 둔다. 키의 권한을 `attachments/` 앞부분으로만 묶었으면 `documents/` 도 연다. 버킷 전체면 할 일이 없다.
- **프록시** — 경로를 골라 넘기면 `/p/` 를 더한다(링크로 공개한 문서). 접근 로그를 켜 두었으면 그 주소를 가린다(위 「프록시 접근 로그」).
- **링크로 공개**는 꺼진 채로 올라간다. 관리자가 「설정 → 운영」 의 「링크로 공개 허용」 을 켜야 쓸 수 있다.

**되돌리기** — 0.3.0 의 커밋으로 가서 `docker compose up -d --build` 만 한다. **백업을 복원하지 않는다** — 0.3.0 은 새 표를 모른 채 그대로 뜨고, 그동안의 대화가 남는다. 문서와 공개 링크는 그동안 열리지 않고, 다시 올리면 같은 주소로 열린다(링크는 기간이 남았을 때).

### 0.3.0 으로 올리기

0.3.0 은 자료를 SQLite 에서 PostgreSQL 로 옮긴다. **0.2.0 을 먼저 거친다** — 환경 변수의 옛 이름을 0.2.0 에서 바꾸었기 때문이다(아래 「0.2.0 에서 바꿀 이름」. 자료는 어느 0.x 의 것이든 옮겨진다). 덮어쓰기 파일, 프록시, 포트, 러너, 플러그인의 설정은 고칠 것이 없다. **0.23.0 이후로 바로 올리지 않는다** — SQLite 의 계정은 0.22.0 까지만 옮긴다(위 「0.23.0 으로 올리기」).

옮기기는 원본을 읽기만 한다. 넣은 뒤 다시 읽어 줄 수와 내용을 원본과 견주고, 하나라도 다르면 모두 되돌린다.

**1. 옛 서버를 켜 둔 채 미리 본다.** 옛 서버의 마지막 백업을 남기고, 새 이미지를 빌드하고, 그 이미지로 설정과 옛 자료와 디스크를 본다. 떠 있는 서버와 자료는 바꾸지 않는다.

```bash
git pull --ff-only
# .env 에 두 값을 더한다. 있던 값은 바꾸지 않는다(AUTH_SECRET 이 바뀌면 모두 로그아웃된다)
printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)" >> .env
printf 'SECRET_ENCRYPTION_KEYS=k1:%s\n' "$(openssl rand -base64 32)" >> .env
sh scripts/preflight.sh     # 끝줄이 「검사를 통과했습니다. 배포해도 됩니다.」
```

`scripts/preflight.sh` 는 Stack 이름과 compose 파일을 떠 있는 서버의 라벨에서 찾는다. 찾지 못하거나 둘 이상이면 멈추니, `docker compose` 에 주던 인자를 그대로 적는다: `sh scripts/preflight.sh -p <이름> -f compose.yaml -f <덮어쓰기 파일>`. 덮어쓰기 파일의 자리를 바꾸는 배포에서도 적는다(라벨에는 지난 배포의 것이 남아 있다).

**덮어쓰기 파일에서 `app` 의 `/data` 를 다른 폴더로 바꿔 두었으면** `backup`·`migrate`·`grant` 에도 같은 `volumes` 를 적는다. 빠지면 옮길 자료를 찾지 못한다. 이 검사가 두 자리를 견줘 멈춘다.

**S3 를 쓰는 서버** — 고칠 것이 없다. 옮기는 동안(`migrate`)에는 S3 에 연결하지 않는다. 서버가 뜬 뒤 첨부를 버킷 안에서 새 키로 복사하고, 그동안은 옛 키에서 읽는다. 끝나면 로그에 `attachments copied to their new place` 가 남는다. 실패하면 10분마다 다시 한다. 이 검사는 새 `app` 과 같은 네트워크에서 S3 에 닿는지 보고, 닿지 못하면 멈춘다. `app` 의 `networks`·`extra_hosts`·`dns` 가 지금 서버와 다르면 둘을 함께 보여 준다.

⚠ **커밋 `6e04e84a`(처음의 0.3.0)만** `migrate` 도 S3 에 연결하고, `app` 이 `default` 에도 붙는다. 바깥으로 나가는 길은 Docker 가 네트워크 이름의 순서로 고르므로, S3 가 프록시의 네트워크로만 닿는 서버는 `S3 HeadObject 실패: TimeoutError` 로 멈춘다. 그 커밋을 쓸 때만 덮어쓰기 파일의 `app` 과 `migrate` 에 `networks: { default: {}, proxy: { gw_priority: 1 } }` 를 적는다(Docker Engine 28, Compose 2.33 부터). 뒤 커밋으로 올린 다음에는 지워도 되고 두어도 된다.

**이 걸음을 건너뛰지 않는다.** 여기서 문제가 나오면 옛 서버는 그대로 돌고 있다. 2 에서 나오면 서버가 멈춘 뒤다. `SECRET_ENCRYPTION_KEYS` 를 다른 곳에도 보관한다.

**자리** — 옮기는 동안 컨테이너의 `/tmp`(Docker 의 디스크)에 SQLite 크기의 두 배와 100 MB, DB 볼륨에 SQLite 만큼이 필요하다. 첨부는 하드 링크라 자리를 더 쓰지 않는다. `/tmp` 가 모자라면 시작하기 전에 얼마가 필요한지 말하고 멈춘다. 그때는 `.env` 에 `TMPDIR=/data` 를 잠시 두면 볼륨을 쓴다. S3 모드면 버킷 안에서 새 키로 복사하므로 첨부만큼이 더 든다.

**2. 옛 서버를 멈추고 올린다.**

```bash
docker compose stop app
docker compose up -d
docker compose logs migrate      # 테이블마다 「일치」, 「SQLite 데이터를 모두 가져왔습니다」
docker compose ps                # app, postgres (healthy)
```

자료 270 MB 에 1분쯤 걸리고 그동안 서버는 멈춰 있다. `stop` 을 빼먹어도 자료를 잃지는 않는다 — compose 가 옛 서버를 먼저 내리고, 그래도 옮기는 사이에 원본이 바뀌면 `migrate` 나 `app` 이 까닭을 말하고 멈춘다. `migrate` 가 실패하면 PostgreSQL 에는 아무것도 저장되지 않고 옛 자료도 그대로다. 아래 「되돌리기」로 바로 돌아갈 수 있다.

**3. 그날 확인한다.** 로그인이 그대로인지(0.19.1 이후로 바로 올리면 한 번 다시 로그인한다), 지난 대화와 첨부와 사진, 검색, Gateway 와 러너가 「연결됨」인지(다시 페어링하지 않는다), 멘션에 답이 오는지. 로그에 `주의: DB에 기록된 파일 …개가 없습니다` 가 있으면 전부터 열리지 않던 첨부다.

**4. 백업의 cron 을 바꾼다**(「백업」). 바꾸지 않으면 그날부터 실패한다.

**되돌리기** — `git checkout <0.2.x 의 커밋>` 뒤 `docker compose up -d --build --remove-orphans`. 옛 SQLite 와 첨부가 제자리에 있어 **옮기기 직전의 모습으로 뜬다. 옮긴 뒤에 나눈 대화는 0.2.x 에서 보이지 않는다.** PostgreSQL 볼륨은 그대로 남는다. 다시 0.3.0 으로 올리면 양쪽이 갈라진 것이라 `migrate` 가 멈추고, 어느 쪽을 남길지와 그 방법을 말한다(옛 서버는 뜨기만 해도 SQLite 에 기록을 남긴다).

**옛 파일 지우기**(0.20.0 이후) — 옛 파일(`/data/dodok.sqlite`, `/data/attachments/`, `/data/avatars/`, `/data/gateways/`, 0.2.x 의 백업)은 서버가 스스로 지우지 않는다. 0.2.x 로 되돌릴 일이 없으면 명령으로 지운다. **되돌릴 수 없고, 지운 뒤에는 0.2.x 로 되돌리지 못한다.**

```bash
docker compose run --rm backup now                                  # 지우기 전 24시간 안의 백업이 있어야 한다
docker compose exec app dodok-server old-data check                 # 지울 것과 크기, 지금 지울 수 있는지
docker compose exec app dodok-server old-data remove --yes          # 0.2.x 의 백업까지면 --with-backups 를 붙인다
```

- 옮긴 기록이 없거나, 옮긴 뒤 SQLite 가 바뀌었거나, 새 자리에 없는 파일이 옛 자리에 있으면 까닭을 말하고 아무것도 지우지 않는다.
- 서버를 멈추지 않아도 된다. 도중에 꺼지면 같은 명령을 다시 부른다. 그사이에도 서버는 뜬다.
- S3 를 쓰는 서버에 남은 옛 로컬 첨부(`/data/attachments/`)는 다루지 않는다.
- 손으로 지우지 않는다. 특히 `dodok.sqlite-wal` 만 지우면 서버가 뜨지 않는다. **`/data/sqlite-import.json` 은 남긴다** — DB 를 잃었을 때 옛 자료를 지금 것으로 되살리지 않게 하는 표지다.

### 0.2.0 에서 바꿀 이름

**0.2.0 으로 올리기 전에 `.env`(Komodo 면 Stack 의 Environment)에서 아래 이름을 바꾼다.** 옛 이름은 받지 않는다. 값이 남아 있으면 서버가 바꿀 이름을 모두 말하고, DB 와 파일을 열기 전에 멈춘다. 빈 줄(`APNS_KEY_ID=`)은 그대로 두어도 된다.

대부분의 서버는 `APP_ORIGIN`, `BETTER_AUTH_SECRET`, `VAPID_SUBJECT` 셋이면 된다. 덮어쓰기 파일, 프록시, 포트, 러너와 플러그인의 설정은 고칠 것이 없다. 단, **프록시에서 `/api/v1/runners/` 의 접근 로그를 꺼 두었으면** 새 주소 `/api/v1/orgs/default/runners/` 도 끈다(「프록시 접근 로그」의 `relPath`). 그대로 두어도 서버는 뜨지만 러너 머신의 폴더 경로가 프록시 로그에 남는다. 덮어쓰기 파일의 `environment` 에 옛 이름을 적어 두었으면 그것도 바꾼다.

| 옛 이름 | 새 이름 | 값 |
| --- | --- | --- |
| `APP_ORIGIN` | `PUBLIC_URL` | 값 그대로(`https://<도메인>`) |
| `BETTER_AUTH_SECRET` | `AUTH_SECRET` | **값 그대로** — 새로 만들면 모두 로그아웃된다 |
| `BRIDGE_PUBLIC_URL` | `DODOK_BRIDGE_URL` | 값 그대로 |
| `ATTACHMENTS_STORAGE` | `STORAGE_DRIVER` | `local` 은 `fs` 로, `s3` 는 그대로 |
| `S3_PREFIX` | `DODOK_S3_PREFIX` | 값 그대로 — 바꾸면 있던 첨부를 못 찾는다 |
| `VAPID_PUBLIC_KEY` | `DODOK_VAPID_PUBLIC_KEY` | 값 그대로 — 바뀌면 푸시 구독이 모두 끊긴다 |
| `VAPID_PRIVATE_KEY` | `DODOK_VAPID_PRIVATE_KEY` | 값 그대로 |
| `VAPID_SUBJECT` | `DODOK_VAPID_SUBJECT` | 값 그대로 |
| `APNS_KEY_PATH` | `DODOK_APNS_KEY_PATH` | 값 그대로 |
| `APNS_KEY_ID` | `DODOK_APNS_KEY_ID` | 값 그대로 |
| `APNS_TEAM_ID` | `DODOK_APNS_TEAM_ID` | 값 그대로 |
| `APNS_HOST` | `DODOK_APNS_HOST` | 시험용. 운영에는 없다 |
| `APNS_CA_PATH` | `DODOK_APNS_CA_PATH` | 시험용. 운영에는 없다 |
| `FCM_SERVICE_ACCOUNT_PATH` | `DODOK_FCM_SERVICE_ACCOUNT_PATH` | 값 그대로 |
| `FCM_HOST` | `DODOK_FCM_HOST` | 시험용. 운영에는 없다 |
| `FCM_TOKEN_URI` | `DODOK_FCM_TOKEN_URI` | 시험용. 운영에는 없다 |
| `DATA_DIR` | `DODOK_DATA_DIR` | compose 가 고정한다. `.env` 에 값이 있으면 줄을 지운다 |
| `DB_PATH` | `DODOK_DB_PATH` | 보통 비어 있다 |
| `ATTACHMENTS_DIR` | `DODOK_ATTACHMENTS_DIR` | 보통 비어 있다 |
| `OPENCLAW_FRAME_DUMP_PATH` | `DODOK_OPENCLAW_FRAME_DUMP_PATH` | 진단용. 보통 비어 있다 |

`PUSH_RELAY_URL` 은 없어졌다. 남아 있으면 경고만 한다. 새 이름을 넣고 옛 줄을 지운 뒤, 컨테이너를 바꾸기 전에 확인한다.

```bash
docker compose build
docker compose run --rm --no-deps app dodok-server config check   # 비밀은 가려서 보여 준다
```

되돌릴 때는 옛 커밋과 함께 `.env` 도 옛 이름으로 되돌린다. 바꾸기 전의 `.env` 를 따로 남겨 둔다.

### 되돌리기

부팅에 실패하면(`app` 이 unhealthy·재시작 반복 — `docker compose logs app`):

**0.23.0 에서 0.22.0 으로** 는 백업을 복원해야 한다(위 「0.23.0 으로 올리기」 의 「되돌리기」, 명령은 아래). **0.3.0 에서 0.2.x 로** 되돌리는 것은 위 「0.3.0 으로 올리기」의 「되돌리기」다. **0.22.0 에서 0.21.0 으로**, **0.21.0 에서 0.20.0 으로**, **0.20.0 에서 0.19.1 로**, **0.19.1 에서 0.19.0 으로**, **0.19.0 에서 0.18.0 으로**, **0.18.0 에서 0.17.1 로**, **0.17.1 에서 0.17.0 으로**, **0.17.0 에서 0.16.0 으로**, **0.16.0 에서 0.15.0 으로**, **0.15.0 에서 0.14.0 으로**, **0.14.0 에서 0.13.0 으로**, **0.13.0 에서 0.12.0 으로**, **0.12.0 에서 0.11.0 으로**, **0.11.0 에서 0.10.0 으로**, **0.10.0 에서 0.9.0 으로**, **0.9.0 에서 0.8.0 으로**, **0.8.0 에서 0.7.0 으로**, **0.7.0 에서 0.6.0 으로**, **0.6.0 에서 0.5.0 으로**, **0.5.0 에서 0.4.0 으로**, **0.4.0 에서 0.3.0 으로** 는 「0.22.0 으로 올리기」, 「0.21.0 으로 올리기」, 「0.20.0 으로 올리기」, 「0.19.1 로 올리기」, 「0.19.0 으로 올리기」, 「0.18.0 으로 올리기」, 「0.17.1 으로 올리기」, 「0.17.0 으로 올리기」, 「0.16.0 으로 올리기」, 「0.15.0 으로 올리기」, 「0.14.0 으로 올리기」, 「비공개 채널이 있는 버전으로 올리기」, 「0.12.0 으로 올리기」, 「0.11.0 으로 올리기」, 「0.10.0 으로 올리기」, 「0.9.0 으로 올리기」, 「0.8.0 으로 올리기」, 「0.7.0 으로 올리기」, 「0.6.0 으로 올리기」, 「0.5.0 으로 올리기」, 「0.4.0 으로 올리기」의 「되돌리기」다(복원하지 않는다). 아래는 그 밖의 순서다.

순서가 중요하다 — **서버를 멈춘 채 옛 커밋으로 가서 DB 를 되돌리고, 그 뒤에 띄운다.** 새 커밋인 채로 `up` 을 하면 새 코드가 되돌린 DB 에 마이그레이션을 다시 올려 되돌리기가 조용히 무효가 된다.

```bash
docker compose stop app
git checkout <적어 둔 커밋>
docker compose run --rm backup restore <업데이트 직전 백업 이름>    # before-deploy-… 도 된다
docker compose up -d
docker compose ps     # app (healthy)
```

**서버와 플러그인의 판이 엇갈릴 때** — 되돌리기는 서버만 옛 커밋으로 가므로 Gateway 의 플러그인은 새 판 그대로 남는다.

| 서버 | 플러그인 | 결과 |
| --- | --- | --- |
| 모르는 hello capability 를 버리는 서버(Phase 4 ① 이후) | 새 판(`threads` 를 싣는다) | 붙는다 — 서버가 모르는 값만 버린다 |
| Phase 4 ① 이후 서버 | 옛 판(`threads` 없음) | 채널만 돈다 — 스레드 멘션은 `PLUGIN_OUTDATED` 카드 |
| 채널 세션 전 서버 | 채널 세션 판 | 에이전트에게 인바운드가 닿지 않는다 — 새 플러그인은 `InboundDeliver.conversationTitle` 을 필수로 읽어 옛 서버의 인바운드를 거절한다(이 롤백 경로는 지키지 않는다). 플러그인도 옛 커밋의 것으로 다시 설치한다 |
| 채널 세션 판 서버 | 채널 세션 전 판 | 붙지만 에이전트 답·첨부가 서버 Zod 에서 거절돼 저장되지 않는다(위 「업데이트」) |
| 채널 세션 판 서버(DM 전) | DM 판 | 붙는다 — 인바운드의 `dm` 은 선택 필드라 DM 전 서버의 인바운드도 그대로 받는다 |
| DM 판 서버 | DM 전 판 | 붙는다 — DM 런의 헤더에 DM 줄만 없다(위 「업데이트」) |
| 사람 간 DM 판 서버 | 사람 간 DM 전 판 | 붙는다 — 그룹 DM 런의 헤더에 그룹 DM 줄만 없다(위 「업데이트」) |

⚠ **되돌릴 때는 반드시 업데이트 직전 백업으로 복원한다.** 마이그레이션은 앞으로만 간다 — 새 코드가 이미 올린 스키마를 옛 코드가 읽지 못한다. 더 오래된 백업이면 그 뒤의 데이터를 잃고, 더 새 백업(업데이트 뒤)이면 옛 코드가 못 연다. 백업 뒤 업데이트 사이에 쓰인 것은 잃는다.
⚠ **에이전트 DM 판에서 DM 전 판으로 되돌릴 때 DB 를 그대로 두면 DM 이 드러난다** — DM 전 서버는 `channels.kind` 를 몰라 DM 채널(이름 `dm`)을 일반 채널처럼 모든 사람의 채널 목록·검색에 낸다. 위 순서대로 업데이트 직전 백업을 복원하면 그 백업에는 DM 이 없다.
⚠ **사람 간 DM 판에서 그 전 판으로 되돌릴 때도 DB 를 그대로 두면 사람 DM 이 드러난다** — 그 전 서버는 `kind = 'direct'` 를 몰라 일반 채널로 읽는 자리가 있다. 업데이트 직전 백업을 복원한다.
고친 뒤 돌아올 때는 `git checkout main && git pull --ff-only` 부터 업데이트를 다시 한다(`checkout <커밋>` 은 detached HEAD 라 `pull` 이 안 된다).

## 오류

| 증상 | 원인·확인 | 고침 |
| --- | --- | --- |
| 앱이 `설정 오류: 첨부 저장소(S3)에 연결할 수 없습니다. …` 한 줄로 멈춤(재시작 반복) | `STORAGE_DRIVER=s3` 인데 버킷에 닿지 않는다 — `NotFound (HTTP 404)` 버킷 없음, `… (HTTP 403)` 키·권한, 네트워크 코드(`ECONNREFUSED` 등)는 엔드포인트 | 「S3 저장소」 1~3 — 버킷·키·`S3_ENDPOINT`·`S3_FORCE_PATH_STYLE` 을 고치고 `docker compose up -d` |
| 앱이 `설정 오류:` 와 `S3_…: STORAGE_DRIVER=s3 에 필요하다` 로 멈춤 | `s3` 모드의 필수 값이 `.env` 에 없다 | 그 줄의 이름을 `.env` 에 채운다 |
| `up` 이 `port is already allocated`(`Bind for 127.0.0.1:3000 failed` 류)로 멈춤 | 호스트의 그 루프백 포트를 다른 것이 쓴다 | `.env` 의 `DODOK_HTTP_PORT` 를 빈 포트로(프록시 대상도 함께), 또는 컨테이너 프록시면 「컨테이너 프록시」의 덮어쓰기 파일로 포트를 닫는다 |
| `up` 이 `TRUST_PROXY 가 필요하다 — …`·`DODOK_PROXY_NETWORK 가 필요하다 — …` 로 멈춤 | 덮어쓰기 파일(「컨테이너 프록시」)이 읽는 값이 `.env` 에 없다 | `.env` 에 값을 넣는다 |
| `up` 이 `network … declared as external, but could not be found` 로 멈춤 | 공유 네트워크가 [A] 에 없다 | 「컨테이너 프록시」 1 |
| 프록시가 502·연결 거부 | `app` 이 아직 안 떴거나 재시작 중 — 또는 프록시 대상이 틀렸다(컨테이너 프록시면 공유 네트워크·별칭 `dodok-app`, 호스트 프록시면 `127.0.0.1:<DODOK_HTTP_PORT>`) | `docker compose ps`·`logs app`, 프록시 대상 |
| 모든 화면 경로(`/`·`/c/…`)가 JSON 404 `Route GET:/ not found` | 서버가 웹을 내지 않는다 — 부팅 로그에 `DODOK_WEB_DIR 에 index.html 이 없다` 가 있으면 이미지의 웹 단계가 빠졌다(소스 실행의 개발 서버는 원래 웹을 내지 않는다 — Vite 가 낸다) | `docker compose build` 로그의 `web` 단계·`precompress-web` 줄, `DODOK_WEB_DIR` 은 compose 가 고정한다 |
| 프록시 뒤에서 로그인 429 가 모두에게 함께 걸림(또는 플러그인 하나의 틀린 토큰에 모든 Gateway·러너 연결이 함께 막힘), 앱 로그 `remoteAddress` 가 프록시 네트워크 하나 | `TRUST_PROXY` 가 비었거나 프록시의 지금 주소와 다르다(프록시 컨테이너를 다시 만들어 주소가 바뀌었다 등). 그 옛 주소를 다른 컨테이너가 받았으면 그 컨테이너가 보낸 `X-Forwarded-For` 를 믿는다 | 「신뢰 주소 — `TRUST_PROXY`」로 주소를 다시 보고 `.env` 를 고쳐 `docker compose up -d`. 다시 바뀌지 않게 프록시에 고정 주소를 준다 |
| `app` 이 재시작을 되풀이 | `.env` 필수 값이 없거나 틀렸다 — `docker compose logs app` 에 `Error: 설정 오류:` 줄(그 위에 소스 위치와 `^` 줄이 먼저 나온다)과 그 아래 틀린 항목마다 한 줄(`<이름>: <사유>`, 예 `TRUST_PROXY: TRUST_PROXY=true 는 받지 않는다 — …`), 이어서 Node 스택 | 그 값을 고치고 `up -d` |
| `app` 로그 한 줄: `설정 오류: DODOK_DATA_DIR 에 쓸 수 없다: /data (EACCES) — 컨테이너면 볼륨 소유자를 1000:1000 으로: …` | 볼륨이 다른 UID(예: root)로 채워진 적이 있다. 컨테이너는 `node`(1000:1000)로 돈다. 빈 볼륨은 Docker 가 이미지의 `/data` 소유자를 입혀 이 경우가 안 생긴다 — 파일이 이미 든 볼륨에서만 난다 | `docker compose run --rm -u 0 app chown -R 1000:1000 /data` 뒤 `up -d` |
| 업데이트 뒤 `app` unhealthy | 마이그레이션·부팅 실패 — `logs app` | 위 「되돌리기」 |
| 웹 배너 「실시간 연결이 거부되었습니다 — …」 | 브라우저 주소와 `PUBLIC_URL` 이 다르다(스킴·포트·끝 슬래시까지) — 또는 프록시가 WebSocket 업그레이드를 넘기지 않는다 | `PUBLIC_URL=https://<도메인>`, 「프록시가 갖출 것」의 WebSocket |
| 채널 작성기 자리에 「보관된 채널입니다.」, 사이드바에 그 채널이 없음, 에이전트의 message 툴이 `CHANNEL_ARCHIVED` 로 실패 | admin 이상이 그 채널을 보관했다 — 기록은 남고 누구나 읽지만 보내기·카드·반응·채널 설정·첨부는 409 `CHANNEL_ARCHIVED`, 그 채널에는 런·푸시가 없다(보관할 때 돌던 실행은 「중지」와 같이 멈춘다) | admin 이상이 채널 작성기 자리나 「설정」 → 「보관한 채널」 탭에서 「보관 해제」 — 멤버·에이전트 대화가 그대로라 같은 대화로 이어진다. 지우는 길은 없다 |
| Gateway 상세 「재연결 중」·「연결 안 됨」, 로그에 그 `gatewayId` 의 재시도, 1분 뒤 「OpenClaw Gateway ‘<이름>’에 연결하지 못하고 있습니다」 알림 | 그 Gateway 의 주소·토큰, 방화벽 — 서버는 멈추지 않고 그 Gateway 만 재시도한다(다른 Gateway 는 그대로) | 상세 「수정」(「Gateway 수정·끄기·삭제」), 체크리스트 3 |
| 에이전트 가져오기가 「Gateway에 연결되지 않았습니다」 | 고른 Gateway 가 끊겼거나 꺼졌다 | 「설정 → 에이전트와 연결」의 그 Gateway 상세 |
| 에이전트 상세 「Gateway가 삭제되었습니다. 다른 Gateway로 이동하세요.」, 멘션하면 `ADAPTER_UNAVAILABLE` 카드 | 그 에이전트의 Gateway 를 지웠다 | 「다른 Gateway로 이동」 뒤 카드의 「다시 실행」(「Gateway 수정·끄기·삭제」) |
| `bridge plugin hello` 가 안 나옴 | 플러그인 `bridgeUrl`·`token`, [B] → [A] 443, 프록시의 WebSocket. `bridge connection rejected` 의 `token mismatch` 면 토큰이 활성 토큰과 맞지 않는다 | 체크리스트 5 |
| Gateway 상세 「브리지 토큰」의 「사용할 수 있는 토큰이 없습니다」 | 그 Gateway 의 활성 토큰이 0개다(막 추가했거나 전부 폐기) — 그 Gateway 의 브리지 접속은 모두 거절된다 | 체크리스트 4 「브리지 토큰 발급」 |
| 「설정 → 에이전트와 연결」의 Gateway 상세 「다른 빌드입니다」·「빌드를 알 수 없습니다」 | 그 Gateway 의 [B] 플러그인이 이 서버 이미지가 품은 번들과 다르다(또는 번들 sha256 을 보내지 않는 옛 플러그인) | 그 상세에서 새 토큰을 발급해 체크리스트 4 의 설치 명령 |
| 설치 명령이 「서버의 플러그인 파일이 서버가 뜬 뒤 다시 빌드됐습니다(409)」로 멈춤 | 부팅 때 잰 tgz 와 지금 파일이 다르다(서버 409 `PLUGIN_FILE_CHANGED`) — 이미지로 돌면 나지 않는다 | 서버 재시작 뒤 설치 명령을 다시 |
| 설치 명령이 「토큰이 틀렸거나 폐기됐습니다(401)」로 멈춤 | 붙여 넣은 토큰이 폐기됐거나, 그 Gateway 가 꺼져 있다 | 그 상세에서 새 토큰을 발급해 다시 |
| 설치 명령이 「…서비스로 깔려 있지 않아 설치하지 않았습니다」·「Gateway 서비스를 내리지 못해 설치하지 않았습니다」로 멈춤 | [B] 의 Gateway 가 systemd·launchd 서비스가 아니다(`openclaw gateway status` 의 `service.loaded` 가 false, 또는 `stop` 실패) | Gateway 를 직접 내리고 bash 앞에 `DODOK_GATEWAY_SERVICE=0` 을 붙여 다시, 끝나면 직접 올린다(체크리스트 4) |
| 폰에 푸시가 안 옴(앱의 알림 설정이 꺼져 보임) | 푸시 구독은 등록한 세션에 묶인다 — 그 세션이 끝나면(로그아웃·비밀번호 변경·재설정·비활성화·30일 미사용 만료) 서버가 구독을 지우고, 웹도 401 을 보면 기기 구독을 해지한다 | 다시 로그인한 뒤 「설정」 → 「알림」 탭에서 「푸시 알림 켜기」 |
| 폰에 푸시가 안 옴(iOS) | `DODOK_VAPID_SUBJECT` 가 로컬 자리값이면 Apple 이 `403 BadJwtToken` — 서버 시작 로그에 warn 한 줄 | 실제 연락처로 바꾸고 `up -d` |
| `docker compose` 가 `.env에 POSTGRES_PASSWORD가 없습니다`·`SECRET_ENCRYPTION_KEYS가 없습니다` 로 멈춤 | 0.3.0 에서 생긴 값이다 | 「0.3.0 으로 올리기」 1 |
| `migrate` 가 `password authentication failed`(또는 `DB 오류 28P01`)로 끝남 | `.env` 의 `POSTGRES_PASSWORD` 가 DB 를 처음 만들 때의 값과 다르다 | 옛 값으로 되돌리거나 「DB 비밀번호 바꾸기」 |
| `migrate` 가 `디스크 공간이 부족합니다` 로 끝남 | 임시 사본을 만들 디스크가 모자란다. 아무것도 바꾸지 않았다 | 자리를 비우거나 `.env` 에 `TMPDIR=/data` 를 잠시 두고 다시 `up -d` |
| `migrate` 나 `app` 이 `이전 서버를 중지하고 …다시 실행하세요` 로 끝남 | 옮기는 사이나 옮긴 뒤에 옛 서버가 글을 더 썼다 | `docker compose stop app` 뒤 `docker compose up -d` |
| `app` 이 `같은 DB로 실행 중인 dodok 서버가 있습니다` 로 멈춤 | 서버는 한 DB 에 하나만 돈다. 앞의 것이 아직 내려가는 중이거나 둘을 띄웠다 | 앞의 것을 내린다. 60초까지는 스스로 기다린다 |
| 로그 `stored secrets cannot be decrypted`, Gateway 가 인증에 실패 | `SECRET_ENCRYPTION_KEYS` 가 저장할 때의 키와 다르다 | 옛 키를 되찾아 넣는다. 잃었으면 Gateway 의 토큰과 봇의 MCP 비밀값을 다시 넣는다 |
| 백업이 `실패: …` exit 1 | 한 줄 사유. 만들던 것은 지워진다 | 공간 확보 뒤 다시 |
| 앱(iOS·Android)이 기기 등록에서 503 `PUSH_UNAVAILABLE` · 부팅 로그 `push transport apns: off(…)`·`fcm: off(…)` | 그 플랫폼의 자격 증명이 없거나 못 읽는다 — 사유가 고정 문구다(`no key`·`no key id`·`no team id`·`key unreadable`·`config unreadable`·`invalid key`·`invalid config`·`no service account`·`invalid service account`). 원본이 0600 이던 파일을 `docker cp` 로 넣으면 root 소유라 못 읽는다 — APNs 는 `key unreadable`, FCM 은 못 읽어도 `no service account` 로 보인다(파일이 있는데 이 사유면 소유자·권한부터 본다) | 위 「네이티브 푸시 자격 증명」 절 그대로 파일을 놓고 소유자를 1000:1000 으로 맞춘 뒤 `up -d --force-recreate app` |
| 첨부 업로드가 507 `INSUFFICIENT_STORAGE`, 운영 화면 「디스크 여유 부족」(오류) | 데이터 볼륨의 여유가 256 MiB 미만 | 공간 확보(`backups/` 의 오래된 백업, 호스트의 다른 파일) → 최대 10분 뒤 또는 `docker compose restart app`. 위 「운영 화면」 |
| 멘션해도 답이 없고 채널에 「오늘 런 한도(N)에 도달했습니다 — 내일 0시에 풀립니다」 | 워크스페이스 또는 채널 일일 런 상한 | 운영 화면 「한도」 또는 채널 설정 「일일 실행 한도」. 자정이 예상과 다르면 `TZ` |
| 요청이 429 `RATE_LIMITED`, 운영 화면 「요청 제한 발동」 | 레이트리밋(위 「운영 화면」의 표) — 한 사람·한 탭의 폭주 | 1분 안에 저절로 풀린다. 되풀이되면 그 사건의 `key`(경로·이벤트 이름)로 무엇이 두드리는지 본다 |
| 바깥 서비스의 웹훅이 404 `{"code":"NOT_FOUND","message":"not found"}` | 주소의 토큰이 지금 켜진 웹훅 자동화의 것이 아니다 — 틀린 주소, 꺼 둔 자동화, 지운 자동화, 「주소 재발급」 전의 옛 주소가 모두 같은 404 다 | 「자동화」 탭에서 켜져 있는지 보고, 주소를 잃었으면 「주소 재발급」 뒤 바깥 서비스의 주소를 바꾼다(「자동화 웹훅」) |
| 웹훅이 409 `CHANNEL_ARCHIVED`, 또는 예약이 「실패」·운영 화면 「자동화 실행 실패 (CHANNEL_ARCHIVED)」 | 자동화의 채널을 보관했다 — 목록에 「채널이 보관되었습니다」 | 채널 보관 해제, 또는 자동화의 채널을 바꾼다 |
| 운영 화면 「자동화 예약을 놓쳐 건너뜀」 | 예약 시각에 서버가 꺼져 있었고 켜졌을 때 가장 이른 놓친 회차가 10분을 넘었다 — 그 회차는 올리지 않고 다음 회차부터 돈다 | 할 일 없음. 놓친 글이 필요하면 「지금 실행」 |
| 웹훅이 413 / 415 / 429 | 본문 64 KiB 초과 / `Content-Type` 머리의 꼴이 틀림 / 그 토큰이 분당 30번을 넘었거나(토큰 상한) 그 주소가 모르는 토큰을 되풀이해 막혔다 | 본문을 줄인다 / 머리를 고친다 / 보내는 쪽의 재시도 간격을 늘린다. 켜진 웹훅의 토큰은 주소 막힘과 무관하게 통과한다 |
| 플러그인이 안 붙고 로그 `bridge connection rejected … blocked after repeated failures`, 운영 화면 「브리지 인증이 반복 실패해 주소를 차단함」 | 한 주소에서 틀린 토큰이 되풀이됐다(옛 토큰으로 재접속하는 플러그인 등) — `TRUST_PROXY` 가 프록시와 맞지 않으면 모든 플러그인이 프록시 주소 하나로 묶여 함께 막힌다 | 틀린 토큰을 쓰는 쪽을 고친 뒤 막힘이 풀리기를 기다린다(`LIMITS.bridgeFail.blockMs`) — 재시작해도 풀린다 |
| 첨부 업로드 413 | 프록시의 본문 상한(nginx 기본 1 MB 등)이면 프록시의 413, 20 MiB~프록시 상한이면 서버의 413 JSON `{"code":"VALIDATION","message":"최대 크기를 넘었습니다","details":{"maxBytes":20971520}}`(사람·에이전트 같은 꼴). 웹과 플러그인은 올리기 전에 크기를 걸러 자기 문구를 낸다 | 파일을 줄이거나 프록시 상한을 32 MB 이상으로(「프록시가 갖출 것」) |
| 러너가 `dodok-runner: 설정 파일 오류 — ceiling.roots[0].path: 디렉터리가 없습니다(라벨 …)`(옛 모양이면 `roots[0].path`) 처럼 한 줄 찍고 끝남 | 설정 파일(`~/.dodok-runner/config.json`)이 틀렸다 — 어느 키가 왜 틀렸는지가 그 줄에 있다. 연결은 시도하지 않는다 | 그 키를 고치고 다시 띄운다(「러너 설치」 4) |
| 러너가 `dodok-runner: 에이전트는 이제 앱에서 만듭니다. 설정에서 agents를 삭제하고 roots를 입력하세요` 로 끝남 | 에이전트를 러너 설정에 적던 옛 판의 설정 파일이다 | `agents` 를 지우고 `roots`·`programs` 를 적은 뒤(「러너 설치」 4) 앱에서 프로젝트·에이전트를 만든다(같은 절 6·7) |
| 러너가 `서버가 러너 토큰을 거절했습니다(UNAUTHORIZED) — 토큰이 틀렸거나 폐기됐습니다 …` 로 끝남(종료 코드 2) | 토큰 파일의 값이 활성 러너 토큰이 아니다 | 새 러너 토큰 발급 → 토큰 파일 교체 → 다시 띄우기 |
| 러너는 붙었는데 멘션이 「실행이 실패했습니다: ADAPTER_UNAVAILABLE」, 에이전트 상세에 「토큰이 폐기돼 맡을 러너가 없습니다」 | 그 에이전트의 프로젝트가 폐기한 러너 토큰에 있다 | 그 프로젝트 상세에서 붙어 있는 러너로 「이동」(「러너 설치」 「러너 폐기·옮기기」) |
| 「@<에이전트> 실행이 실패했습니다: …」 뒤에 실행 설정의 칸 이름(‘Codex 최대 권한’, ‘Codex 작업 디렉터리 밖 접근 허용’ 등)이 나온다(런 오류 코드 `RUNNER_CEILING`) | 러너의 실효 설정(앱의 「실행 설정」과 머신 보안 제한) 밖이다 — `root` 루트가 빠졌거나 「보안 제한 밖」·「루트 없음」, `program` 프로그램이 꺼졌거나 쓸 수 없음, `permissionMode` 그 세션의 권한 모드가 상한 위, `outsideWorkdir` 밖을 쓰는 에이전트인데 그 프로그램에는 꺼져 있음 | 러너 상세 「실행 설정」(「보안 제한으로 조정됨」이면 [R] 의 `ceiling`)을 되돌리거나 채널 작성기 위 상태 줄의 권한 칩으로 그 세션의 권한을 낮춘 뒤 카드의 「다시 실행」 |
| 「@<에이전트> 실행이 실패했습니다: 프로젝트 `<이름>`의 폴더가 러너에 없습니다…」(「위치에 폴더가 아니라 파일이 있습니다」, 「폴더가 러너에서 허용한 루트 밖에 있습니다」) | 그 에이전트의 프로젝트 폴더를 지웠거나 옮겼거나, 루트 밖을 가리키는 링크로 바꿨다. 러너가 0.22.0 이하면 까닭을 가르지 못해 「폴더를 사용할 수 없습니다」 로 나온다 — 러너 상세의 그 프로젝트 「⋯」 → 「확인」 이 까닭을 말한다 | 같은 위치에 폴더를 되돌리고 「다시 실행」. 되돌리지 않을 폴더면 다른 프로젝트에 에이전트를 새로 만든다. 에이전트의 프로젝트는 바꿀 수 없고, 루트를 더해도 이미 있는 프로젝트는 처음 루트에 묶여 있다 |
| 러너가 `서버가 이 러너의 연결을 해제했습니다. 같은 토큰으로 다른 러너가 연결되었거나 토큰이 폐기되었습니다` 로 끝남 | 같은 토큰을 두 머신에서 썼거나 「설정 → 에이전트와 연결」에서 폐기했다 | 머신마다 토큰을 따로 발급한다 |
| 러너가 `서버가 러너를 거절했습니다(PROTOCOL_MISMATCH: …) — 서버와 러너 판본을 맞추세요` 로 끝남 | 서버를 올렸는데 러너가 옛 판이다(또는 그 반대) | 「러너 설치」 2 로 러너를 다시 설치한다 — npm 판이 서버보다 앞서거나 뒤처졌으면 2번의 「서버와 같은 빌드가 필요할 때」로 서버가 품은 tgz 를 깐다 |
| 러너 에이전트를 멘션하면 「@<에이전트> 실행이 실패했습니다: ADAPTER_UNAVAILABLE」 | 그 에이전트의 러너가 붙어 있지 않다(꺼짐·끊김), 또는 런이 도는 중에 러너가 꺼지거나 끊겼다(토큰 다시 발급 포함) | 러너를 띄운 뒤 「다시 실행」 |
| 「@<에이전트> 실행이 실패했습니다: 러너의 Claude Code 로그인을 확인하세요」(런 오류 코드 `PROVIDER_AUTH` — 이름은 그 에이전트의 프로그램) | 러너가 쓰는 Claude 로그인(평소 로그인 또는 `configDir` 의 전용 로그인)이 없거나 만료됐다 | [R] 에서 「러너 설치」 3 의 로그인을 다시 한 뒤 카드의 「다시 실행」 — 평소 로그인이면 `claude` 로, 설정에 `configDir` 을 적었으면 `CLAUDE_CONFIG_DIR=<그 디렉터리> claude` 로 `/login` 한다 |

## 보안

- 호스트에 열리는 포트는 `127.0.0.1:${DODOK_HTTP_PORT:-3000}` 하나(루프백)이고, 컨테이너 프록시 꼴이면 그것도 닫는다. 바깥에 여는 것은 프록시 몫이다.
- 컨테이너는 비루트(`node`)로 돈다. `.env`·`data/`·`compose.override.yaml` 은 이미지에 들어가지 않는다(`.dockerignore`).
- HSTS(`PUBLIC_URL` 이 `https:` 일 때)·`nosniff`·`Referrer-Policy`·**CSP(강제)** 는 서버가 모든 응답에 붙인다. CSP 는 스크립트를 이 오리진의 파일만 허용하고(인라인·eval 없음), 스타일은 인라인까지(라이브러리가 런타임에 `<style>` 을 꽂는다), 이미지는 이 오리진·`data:`·`blob:`(작성기 미리보기)·`https:`(components media 블록의 외부 이미지), 연결은 이 오리진(wss 포함), 워커는 `/sw.js`, 다른 사이트의 틀 안에는 못 넣는다(`frame-ancestors 'none'`). 정책 글과 각 허용의 까닭은 `apps/server/src/http/web-static.ts` 의 `SECURITY_HEADERS` 주석, `check-deploy.sh` 는 헤더가 강제이고 `script-src 'self'` 만인지를 본다. 정책을 넓히거나 좁혔으면 로그인·채널·스트리밍·첨부 이미지·코드 하이라이트·서비스 워커를 돌며 콘솔의 CSP 위반이 0 인지 본다 — 독립 Playwright Chromium 으로 `securitypolicyviolation` 이벤트를 `addInitScript` 로 모은다(`docs/guides/browser-verification.md` 「배포 이미지(앱 컨테이너)를 볼 때」). 웹은 zod 를 jitless 로 둔다(`apps/web/src/lib/zodJitless.ts`) — 아니면 zod 의 `Function("")` 탐지가 페이지마다 위반 보고를 낸다(막혀도 앱은 돈다).
- **자동화 웹훅은 로그인 없는 공개 경로다**(`POST /hooks/<토큰>`, 위 「자동화 웹훅」) — 256비트 토큰이 유일한 열쇠이고, 서버 로그는 그 토큰을 가린다(프록시 로그는 「프록시 접근 로그」). 본문은 글자로만 다룬다 — 실행하거나 템플릿으로 풀지 않고, 본문 속 `@핸들`·멘션 토큰은 아무도 부르지 않는다. 서명 검증(GitHub `X-Hub-Signature-256` 등)은 없다.
- **`X-Forwarded-For` 를 위조해도 레이트리밋·실패 카운터는 우회되지 않는다** — 앱이 `TRUST_PROXY` 의 주소에서 온 연결의 XFF 만, 오른쪽부터 믿는 주소를 건너뛰어 읽는다(위 「신뢰 주소 — `TRUST_PROXY`」). 프록시가 클라이언트의 XFF 뒤에 덧붙이는 꼴(nginx `$proxy_add_x_forwarded_for`)이어도 앱이 고르는 것은 프록시가 붙인 진짜 주소다. `scripts/check-deploy.sh proxy` 가 덧붙이는 프록시로 잰다 — 프록시를 거친 위조 6회와 프록시가 아닌 이웃 컨테이너가 앱에 직접 보낸 위조 6회 모두 6번째가 429, 같은 프록시 뒤 다른 클라이언트의 첫 요청은 401.
- **서버 로그에는 IP 전체를 싣지 않는다.** 요청 로그(`incoming request` 줄의 `req.remoteAddress`)와 브리지·러너 핸드셰이크 거절 로그(`bridge connection rejected` 의 `reason`, `runner connection rejected` 의 `address`)는 운영 사건과 같이 IPv4 /24·IPv6 /48 로 줄인 값이다(`apps/server/src/modules/ops/ip.ts` 의 `ipPrefix`). 레이트리밋·인증 실패 카운터는 전체 IP 로 센다 — 로그만 줄인다. 이 가림은 로그뿐이다: DB 의 로그인 세션 행(`core.session.ip_address`)에는 로그인한 IP 전체가 남는다(`docs/guides/plan.md` 8장 이월).

## Docker 정리 규칙

이 저장소를 만지는 사람·에이전트는 **다른 프로젝트와 한 Docker 데몬을 나눠 쓴다**(개발 PC 가 그렇고, 배포 호스트도 그럴 수 있다).

- ⚠ **`docker image prune`·`volume prune`·`system prune`·`builder prune` 을 쓰지 않는다 — 어떤 필터로도.** 남의 dangling 이미지·빌드 캐시·볼륨이 함께 지워지고 되돌릴 수 없다.
- 지울 때는 **자기가 만든 것만, 이름이나 ID 로** 지운다. dangling 이미지는 `docker image ls --filter dangling=true --format '{{.ID}} {{.CreatedAt}}'` 로 생성 시각을 보고, 자기 작업 시간대의 것만 ID 로 `docker image rm`(지우면 그 부모 층이 새로 dangling 으로 보이니 같은 기준으로 되풀이한다).
- 다른 compose 프로젝트의 컨테이너·볼륨·네트워크는 읽기만 한다. 작업 전후로 `docker ps -a`·`docker volume ls`·`docker image ls -a` 를 떠 두고 대조하면 무엇을 남겼는지 안다.
- 이 저장소가 만드는 이름: 이미지 `dodok-app:local`(0.2.x 까지는 `dodok-app`), 볼륨 `dodok_dodok-data`·`dodok_dodok-pgdata`, 네트워크 `dodok_default`. `scripts/check-deploy.sh proxy` 는 `dodok-check-<pid>` 로 시작하는 프로젝트·네트워크·컨테이너를 만들고 끝나면(trap) 이름으로 지운다. 베이스 이미지(`node:24.21.0-bookworm`·`node:24.21.0-bookworm-slim`·`caddy:2.11.4` — 마지막은 검사 스크립트의 임시 프록시)는 다음 빌드의 캐시라 두는 것이 기본이다.
- ⚠ 운영 호스트에서 `down -v` 는 **데이터 볼륨을 지운다.** 운영에서는 `-v` 를 붙이지 않는다.
- ⚠ **zsh 는 따옴표 없는 변수를 낱말로 쪼개지 않는다** — `IDS=$(…); for id in $IDS` 는 목록 전체를 한 번에 넘겨 아무것도 지우지 않고 오류도 내지 않는다. ID 목록은 배열(`ids=(${(f)"$(…)"})`)로 받거나 `${=IDS}` 로 돌린다. 지운 뒤 `docker image ls -a` 를 시작 스냅숏과 diff 해 실제로 사라졌는지 본다.

## 확인 — `scripts/check-deploy.sh`

앱이 웹·백엔드를 바르게 내는지 curl 로 단언한다. 줄마다 `PASS`/`FAIL`/`SKIP`, 끝 줄 `check-deploy <모드>: PASS n / FAIL n / SKIP n`, FAIL 이 있으면 종료 1. 확인 항목과 각 항목의 까닭은 그 스크립트가 정본이다.

- **`app <오리진> [컨테이너]`** — 떠 있는 앱을 두드린다(프록시 앞이든 앱 직결이든). `/healthz`·`/`·SPA 깊은 경로·`HEAD /`·`sw.js`·매니페스트의 `no-cache`, `/assets/<빌드 파일>` 의 `immutable` 과 미리 압축한 `br`, 없는 청크 404, 백엔드 경로가 서버로 가는지(없는 API JSON 404·Socket.IO 폴링 핸드셰이크·`/bridge`·`/runner` 첨부 401·`/hooks` 404·`/mcp` 401·`/llms.txt`), 보안 헤더(https 오리진이면 HSTS, 아니면 없음)와 CSP. 컨테이너 이름·id 를 주면 웹훅·`dpt_` 토큰을 실은 요청을 보낸 뒤 그 컨테이너 로그(`docker logs`)에 원문이 없고 가린 줄이 있는지 본다(`LOG_LEVEL=info` 이상).
- **`proxy`** — 이 머신에서 프록시 뒤 꼴을 흉내 낸다. 0.1.0 의 자료가 든 볼륨 위에 올려 `migrate` 가 옮기는지, 떠 있는 채로 백업되는지도 본다. 임시 네트워크(서브넷 지정)·Caddy 컨테이너(고정 IP, 내부 CA HTTPS, 받은 XFF 뒤에 덧붙이게 둠)·앱(`-f compose.yaml` + 「컨테이너 프록시」 꼴의 임시 덮어쓰기 파일, `TRUST_PROXY=<Caddy IP>/32`)을 만들고 `app` 모드 검사에 더해 `config` 에 호스트 포트가 없는지, HTTPS 로그인 쿠키 `Secure`, WebSocket 업그레이드 101, 20 MiB 첨부 업로드(Gateway·채널·브리지 토큰을 만들어 `/bridge/attachments` 로), XFF 위조(위 「보안」)를 잰 뒤 만든 것만 지운다. 개발용 `.env` 와 부딪히지 않게 임시 env 파일을 `DODOK_ENV_FILE` 과 `--env-file` 로 준다. 호스트 포트 `127.0.0.1:8443`(이미 쓰이면 `DODOK_CHECK_HTTPS_PORT`) 하나를 쓰고, 이미지를 빌드하므로 처음이면 몇 분 걸린다.
- **로컬에서 운영 이미지를 띄워 볼 때** — 개발용 `.env`(`PUBLIC_URL` 이 Vite 5173)와 부딪히지 않게 임시 env 파일과 프로젝트 이름을 따로 준다:
  ```bash
  cp .env.example /tmp/dodok-local.env      # PUBLIC_URL=http://localhost:3000 · AUTH_SECRET · POSTGRES_PASSWORD · SECRET_ENCRYPTION_KEYS · DODOK_VAPID_SUBJECT 를 채운다
  DODOK_ENV_FILE=/tmp/dodok-local.env docker compose --env-file /tmp/dodok-local.env -p dodok-local -f compose.yaml up -d --build --wait
  bash scripts/check-deploy.sh app http://localhost:3000 "$(docker compose --env-file /tmp/dodok-local.env -p dodok-local -f compose.yaml ps -q app)"
  DODOK_ENV_FILE=/tmp/dodok-local.env docker compose --env-file /tmp/dodok-local.env -p dodok-local -f compose.yaml down -v && docker image rm dodok-local-app:local
  ```
  브라우저는 `PUBLIC_URL` 과 같은 주소로 연다(`localhost` 는 보안 컨텍스트라 서비스 워커·푸시 구독도 된다).

**이 스크립트가 보지 않는 것** — 실제 도메인의 인증서(`proxy` 는 Caddy 내부 CA 라 `-k`), 프록시 자신의 로그 가림(「프록시 접근 로그」 — 프록시마다 다르다), 실기기 푸시, 브라우저에서 CSP 위반 0(헤더 글자만 본다). 그리고 nginx 등 Caddy 가 아닌 프록시 — 운영 프록시 뒤에서는 `app` 모드와 「프록시 뒤 확인」의 「위조 확인」·「주소 확인」으로 잰다.

## 사람이 한 번 따라 한 결과

실제 서버·도메인·폰으로 위 체크리스트를 처음 따라 한 사람이 채운다. 이것이 채워지면 Phase 2 ④ 가 넘긴 실기기 푸시 확인(`docs/guides/plan.md` 8장 이월 「PWA·푸시」)이 닫힌다. 틀린 명령·빠진 단계는 이 문서 본문을 고치고, 여기에는 결과만 적는다.

| 단계 | 결과 | 메모(호스트·OS·버전·프록시 종류·걸린 것) |
| --- | --- | --- |
| 1. 저장소·`.env`·프록시(컨테이너·호스트 중 어느 꼴, 덮어쓰기 파일) | | |
| 2. 기동(healthy·`/healthz`·`check-deploy.sh app https://<도메인>`·「위조 확인」·「주소 확인」) | | |
| 3. 「설정 → 에이전트와 연결」 「＋ 연결 추가」(OpenClaw Gateway)·페어링(`gatewayVersion`, Gateway 상세 — 페어링 대기였으면 요청 id·승인 명령이 보였나) | | |
| 4. 「설정 → 에이전트와 연결」 — Gateway 상세에서 토큰 발급 → [B] 에 설치 명령 한 줄(스크립트가 파일·번들 sha256 대조·설치·계정 설정) | | |
| 5. 브리지 접속(「사용 중」·「서버와 같은 빌드입니다」·`bridge plugin hello`) | | |
| 브리지 토큰 교체(발급 → [B] 설정 교체 → 「사용 중」 이동 → 옛 토큰 폐기) | | |
| 둘째 Gateway(있으면) — 추가·설치·토큰, 같은 id 에이전트를 핸들을 달리해 가져와 각각 멘션 | | |
| 6. 폰 — iOS 홈 화면 PWA 푸시·누르기 | | |
| 6. 폰 — 안드로이드 Chrome 푸시·누르기 | | |
| 네이티브 푸시(앱) — 자격 증명(부팅 로그 `push transport … on`)·`docs/guides/live-smoke.md` 「네이티브 푸시 손 확인」 절의 실기기 알림 | | |
| 멤버 초대 — 다른 브라우저·폰에서 가입, 서로 멘션해 폰에 푸시가 오는가, 비활성화 뒤 그 화면·다시 활성화 뒤 같은 비밀번호 로그인 | | |
| 7. 백업·cron | | |
| 복원(업데이트 직전 백업) | | |
| 업데이트·되돌리기 | | |
| 볼륨째 옮기기 | | |
| 프록시 로그 가림(웹훅·`dpt_` 개수 0) | | |
| Komodo(쓰면) — 부록의 Stack 으로 Deploy, 덮어쓰기 파일 | | |

## 부록 — Komodo Git Repo Stack

dodok 을 [Komodo](https://komo.do) 의 **Git Repo Stack** 으로 올릴 때의 Stack 설정이다. 설치 절차·`.env` 의 뜻·운영은 위 본문이 정본이고 `docker compose` 기준이다 — 이 부록은 그 절차를 Komodo 로 부를 때 Komodo 안에만 남는 설정을 적는다. Stack 을 바꾸면 같은 커밋에서 이 표도 고친다.

Komodo 서버 이름, Periphery 가 clone 하는 호스트 경로, 공유 네트워크 이름·프록시 주소는 서버마다 달라 여기 적지 않는다 — Komodo 에서 고르거나 Environment 에 넣는다.

### Komodo 가 부르는 명령

Komodo 의 Periphery 는 저장소를 `<stack_dir>/<Stack 이름>/<clone_path>` 에 clone(이미 있으면 pull)하고, 그 아래 Run Directory 에 Environment 를 `.env`(`env_file_path`)로 쓴 뒤, Run Directory 에서 다음 꼴로 부른다(Environment 가 비면 `.env` 를 새로 쓰지 않는다 — 그 자리에 파일이 이미 있으면 그 파일을 `--env-file` 로 넘기고, 없으면 `--env-file` 도 없다).

```
docker compose -p <Stack 이름> -f <File Paths 1> [-f <File Paths 2>] --env-file .env config
docker compose -p <Stack 이름> -f … --env-file .env build        # Run Build 를 켰을 때만
docker compose -p <Stack 이름> -f … --env-file .env pull         # Auto Pull(기본 켬) — postgres 만 받는다. 나머지는 pull_policy 가 build·never 라 건너뛴다
docker compose -p <Stack 이름> -f … --env-file .env up -d
```

출처: moghtech/komodo `main`(780ac68) 의 `bin/periphery/src/api/compose.rs`(`env_file_args` — 추가 env 파일 다음 Komodo 의 `.env` 를 마지막에 붙인다, `up -d` 명령 줄), `bin/periphery/src/stack/write.rs`(clone 자리·Run Directory·`.env` 를 쓰는 자리), `client/core/rs/src/entities/stack.rs`(필드 기본값 — `project_name` 이 비면 Stack 이름, `env_file_path` 기본 `.env`, `auto_pull`·`webhook_enabled` 기본 켬), 공식 문서 [Docker Compose](https://komo.do/docs/deploy/compose).

이 꼴이 dodok 의 compose 와 맞는 까닭:

- **Run Directory 를 저장소 루트로 두면 `.env` 하나를 둘이 같이 쓴다** — 변수 치환(덮어쓰기 파일의 `${TRUST_PROXY:?}` 등)은 `--env-file .env` 로, 앱 설정은 `compose.yaml` 의 `env_file: ${DODOK_ENV_FILE:-.env}`(Environment 에 `DODOK_ENV_FILE` 을 넣지 않으면 `.env`)로 같은 파일을 읽는다.
- **`-f` 를 주므로 `compose.override.yaml` 을 저절로 읽지 않는다** — 덮어쓰기 파일은 File Paths 에 직접 적는다(아래 표).
- **`up -d` 에 `--build` 가 없어도 빌드한다** — `pull_policy: build` 라 `up` 이 매번 저장소 코드로 빌드한다. 웹 빌드 ID 는 이미지 빌드가 웹 입력의 내용 해시로 정하므로 셸 계산이 없어도 서버만 바뀐 배포에서 그대로다(본문 「기동」).
- `-p <Stack 이름>` 이 `compose.yaml` 의 `name: dodok` 을 이긴다 — Stack 이름을 `dodok` 으로 두어야 볼륨 이름(`dodok_dodok-data`)이 본문과 같다. 다른 이름이면 볼륨 이름의 앞이 그 이름이 된다.

이 꼴은 로컬에서 흉내 내 확인할 수 있다 — `scripts/check-deploy.sh proxy` 가 `-p <이름> -f compose.yaml -f <덮어쓰기 파일>` 로 띄우고 `config` 에 호스트 포트가 없는지 본다. 실제 Komodo 로 배포해 보지는 않았다.

### Stack 설정

| 항목 | 값 |
| --- | --- |
| Name | `dodok` — compose 프로젝트 이름이 된다(Project Name 은 비운다) |
| Source | Git Repo — Git Provider 와 Repo 는 자기가 받는 원격의 것(이 저장소면 `github.com`·`jang2162/dodok.chat`)·Branch `main`. ⚠ Git Provider 의 기본값은 `github.com` 이라 다른 곳의 사본을 쓰면서 바꾸지 않으면 clone 이 실패한다(`stack.rs` 의 `default_git_provider`). 비공개 저장소면 Komodo 에 등록한 Git Account |
| Run Directory | 비운다(저장소 루트). Komodo 가 여기 `.env` 를 쓴다 |
| File Paths | 호스트에 깐 프록시(포트 그대로): `compose.yaml` 하나. 컨테이너 프록시(또는 포트·네트워크를 바꾸는 서버): `compose.yaml` **다음에** `compose.override.yaml` — 순서가 바뀌면 기본 파일이 덮어쓰기를 덮어 호스트 포트가 다시 열린다 |
| Env File Path | 기본 `.env` 그대로 |
| Run Build | 끈다 — `pull_policy: build` 라 `up` 이 빌드한다(켜면 빌드를 한 번 더 부를 뿐이다) |
| Auto Pull | 기본(켬) 그대로 — `postgres:17` 의 보안 갱신을 받는다. 큰 판(17)은 바뀌지 않는다 |
| Ignore Services | `backup`, `migrate`, `grant` — 할 일을 마치고 끝나는 컨테이너라, 빼지 않으면 Stack 이 비정상으로 보일 수 있다 |
| Pre Deploy | Command 에 `[ ! -f scripts/preflight.sh ] \|\| sh scripts/preflight.sh`, Path 는 비운다. 옛 서버를 내리기 전에 검사하고, 실패하면 배포를 멈춰 옛 서버를 남긴다. 앞부분은 이 파일이 없는 0.2.x 로 되돌릴 때 막지 않으려는 것이다. 올린 뒤에도 둔다 |
| Destroy Before Deploy | 끈다 — 켜면 배포마다 `down` 뒤 `up` 이라 끊김이 길어진다 |
| Reclone | 끈다(기본) — 켜면 배포마다 clone 디렉터리를 지우고 다시 받아 서버 덮어쓰기 파일이 매번 사라진다 |
| Webhook | **끈다**(Komodo 기본은 켬) — 까닭은 아래 |
| Environment | 아래 표 |
| 덮어쓰기 파일 | `compose.override.yaml`(서버에서 직접 쓴다 — 아래 「서버 덮어쓰기 파일」) |

**Webhook 을 끄는 까닭** — push 마다 재배포하면 `app` 컨테이너가 다시 만들어지며 그때 돌던 에이전트 런이 `ADAPTER_UNAVAILABLE`(「다시 실행」 카드)로 닫히고, 웹·Gateway 플러그인·러너의 연결이 모두 끊겼다 다시 붙는다(`stop_grace_period` 30초 안에 깨끗이 내린다). 마이그레이션도 배포 때 돈다. 사람이 보고 있을 때 Komodo 에서 Deploy 한다.

### Environment

Komodo 가 위 `.env` 로 쓴다 — compose 변수 치환과 앱의 `env_file` 이 같은 파일이라 컨테이너에도 그대로 들어간다. 값의 뜻·필수 여부는 본문 「설정 — `.env`」 표가 정본이고, 여기는 Stack 에 넣을 꼴이다. 비밀은 평문으로 쓰지 않고 Komodo Variable(Secret)로 두어 `[[…]]` 로 참조한다 — Variable 은 Komodo 전체가 나눠 쓰니 이름 앞에 `DODOK_` 을 붙인다.

| 키 | 필수 | 꼴 |
| --- | --- | --- |
| `PUBLIC_URL` | 필수 | `https://<도메인>` |
| `AUTH_SECRET` | 필수(비밀) | `[[DODOK_BETTER_AUTH_SECRET]]` |
| `POSTGRES_PASSWORD` | 필수(비밀, 0.3.0 부터) | `[[DODOK_POSTGRES_PASSWORD]]` — 첫 Deploy 뒤에는 여기만 바꾸지 않는다(본문 「DB 비밀번호 바꾸기」) |
| `SECRET_ENCRYPTION_KEYS` | 필수(비밀, 0.3.0 부터) | `[[DODOK_SECRET_ENCRYPTION_KEYS]]` — 다른 곳에도 보관한다 |
| `DODOK_VAPID_SUBJECT` | 필수 | `mailto:<실제 주소>` |
| `TRUST_PROXY` | 프록시 뒤면 필수 | 프록시 주소 `/32`(본문 「신뢰 주소 — `TRUST_PROXY`」 — 서브넷 전체를 주지 않는다). 호스트에 깐 프록시면 `dodok_default` 게이트웨이 `/32` — 첫 Deploy 는 비우고, 게이트웨이를 본 뒤 넣고 다시 Deploy. 컨테이너 프록시의 덮어쓰기 파일은 이 값이 없으면 `config` 에서 멈춘다 |
| `DODOK_PROXY_NETWORK` | 컨테이너 프록시면 필수 | 공유 네트워크 이름(본문 「컨테이너 프록시」) — 덮어쓰기 파일이 읽는다 |
| `DODOK_HTTP_PORT` | 선택 | 호스트 루프백 포트(기본 `3000`) |
| `TZ` | 선택 | 예 `Asia/Seoul` |
| `DODOK_BRIDGE_URL` · `LOG_LEVEL` | 선택 | 본문 표 |
| `LOCAL_AUTH_TOKEN` · `OWNER_HANDLE` · `DODOK_WORKSPACE_NAME` | 쓰지 않는다 | 지워도 된다. 소유자가 비밀번호를 아직 바꾸지 않았으면 `LOCAL_AUTH_TOKEN` 은 바꾼 뒤에 지운다 |
| `DODOK_VAPID_PUBLIC_KEY` · `DODOK_VAPID_PRIVATE_KEY` | 선택(비밀) | 비우면 서버가 볼륨에 만든다. 주면 `[[DODOK_VAPID_PRIVATE_KEY]]` |
| `DODOK_APNS_KEY_PATH` · `DODOK_APNS_KEY_ID` · `DODOK_APNS_TEAM_ID` · `DODOK_FCM_SERVICE_ACCOUNT_PATH` | 선택 | 본문 「네이티브 푸시 자격 증명」 |

- `DODOK_WEB_BUILD_ID`·`DODOK_ENV_FILE` 은 넣지 않는다 — 앞은 웹이 바뀌어도 ID 가 그대로가 되고(본문 「설정 — `.env`」), 뒤는 앱이 Komodo 의 `.env` 대신 다른 파일을 읽게 된다.
- `HOST`·`PORT`·`DODOK_DATA_DIR`·`DODOK_WEB_DIR` 등 compose 가 고정하는 값은 넣어도 무시된다(본문 표의 「무시된다」 줄).
- Environment 를 바꾼 뒤에는 Deploy 를 다시 한다 — 떠 있는 컨테이너는 옛 값으로 돈다.
- Komodo 는 배포 기록에 `config` 결과(합친 설정 — `env_file` 로 읽은 값 포함)를 남기고, 가리는 것은 Secret Variable 로 치환한 값뿐이다(`compose.rs` 의 `merged_config`). 그래서 비밀은 꼭 `[[…]]` 로 둔다.

### 서버 덮어쓰기 파일

`compose.override.yaml` 은 저장소에 없고(`.gitignore`) 서버에서 직접 쓴다. Periphery 가 clone 한 디렉터리(그 호스트 경로는 Periphery 컨테이너 정의의 `root_directory`·`stack_dir` 바인드로 본다)의 루트에 둔다. 내용은 본문 「컨테이너 프록시」 4 의 조각 그대로다 — 서버마다 다른 값은 Environment 의 `TRUST_PROXY`·`DODOK_PROXY_NETWORK` 가 갖는다. 저장소 밖에도 사본을 둔다.

- 본문의 조각이 바뀌면(저장소를 pull 한 뒤 `git diff` 에 `docs/guides/docker-deploy.md` 「컨테이너 프록시」 가 보이면) 서버의 파일도 고친다. 갱신(pull)은 이 파일을 건드리지 않는다.
- ⚠ **clone 을 다시 하면 이 파일이 사라진다** — Stack 을 지우고 다시 만들거나, 이름·저장소·브랜치를 바꾸거나, Reclone 을 켜 두면 Periphery 가 디렉터리를 통째로 다시 만든다. 그 뒤 Deploy 는 File Paths 의 파일이 없어 실패한다. 파일을 다시 쓰고 Deploy 한다.
- 쓴 뒤 clone 디렉터리에서 값이 나오지 않는 꼴로 확인한다: `docker compose -p dodok -f compose.yaml -f compose.override.yaml --env-file .env config --quiet`(오류만), `… config --services`(서비스 이름만). 포트·네트워크는 본문 「컨테이너 프록시」 5 의 `jq` 꼴.
- 프록시가 갖출 것과 확인 절차는 본문 「프록시 붙이기」.

### 호스트에서 운영 명령 부르기

로그·`exec` 는 파일 없이 프로젝트 이름만으로 돈다(Compose 가 컨테이너 라벨로 찾는다 — 어느 디렉터리에서든). 본문의 `docker compose <명령>` 을 아래 꼴로 읽는다.

```bash
docker compose -p dodok ps
docker compose -p dodok logs app
```

- `up`·`run`·`build`·`config` 는 파일이 필요하다. 본문의 「복원」·「되돌리기」·「볼륨째 옮기기」처럼 `run --rm` 을 쓰는 절차는 clone 디렉터리에서 Komodo 와 같은 꼴로 부른다:
  ```bash
  kc() { docker compose -p dodok -f compose.yaml -f compose.override.yaml --env-file .env "$@"; }   # 덮어쓰기 파일이 없는 서버는 둘째 -f 를 뺀다
  ```
  백업은 `kc run --rm backup now` 다. cron(매일 04:00, 14개 보관):
  ```cron
  0 4 * * * cd <clone 디렉터리> && docker compose -p dodok -f compose.yaml -f compose.override.yaml --env-file .env run --rm -T backup now --keep 14 >> "$HOME/dodok-backup.log" 2>&1
  ```
  `.env` 는 Komodo 가 마지막 배포 때 쓴 파일이다. ⚠ `kc config` 는 그 값을 찍는다(본문 「시크릿 규칙」).
- **0.3.0 으로 올릴 때** 「0.3.0 으로 올리기」 1 은 위 표의 Pre Deploy 가 한다. Environment 에 두 비밀을 더하고 Deploy 하면 된다. Komodo 는 저장소를 받고 `.env` 를 쓴 뒤, `up` 앞에서 이 명령을 돌린다(v2.4.0 의 `compose.rs`).
- 「되돌리기」의 `git checkout <커밋>` 은 Komodo 의 clone 을 옮긴다 — 다음 Deploy 의 갱신이 Branch 로 되돌린다(Periphery 의 갱신은 `git checkout -f`·`git pull`). 되돌린 채 두려면 Komodo 의 Stack 설정에서 Commit 을 그 커밋으로 고정하고 Deploy 한다.

확인 못 한 것: Komodo 화면의 버튼 이름·위치는 판마다 다를 수 있어 필드 이름(`file_paths`·`run_directory`·`env_file_path`·`webhook_enabled`·`run_build`·`auto_pull`·`destroy_before_deploy`·`reclone`·`commit`)으로 적었다. 실제 Komodo 서버에 이 Stack 을 만들어 배포해 본 사람이 결과를 본문 「사람이 한 번 따라 한 결과」 표에 적는다.
