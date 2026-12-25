# SaaS 준비 구조: 조사와 계획

dodok.chat 을 sillplate(`@sillplate/*`) 규칙에 맞춰, 직접 설치해 쓰는 지금의 기능과 데이터를 지키면서 나중에 SaaS 로도 운영할 수 있는 구조로 바꾸는 계획이다. 이 문서는 조사와 계획이고, 끝난 단계의 결과를 아래에 적는다.

> **진행.** 0~5단계(0.2.0)의 코드가 끝났다. 주인이 PostgreSQL 로 옮기기로 정했다. 릴리스와 배포는 하지 않았다. 0.3.0 도 6~11단계의 코드가 끝났다. 릴리스와 배포는 하지 않았다.
> 계획과 다르게 한 것은 「0.2.0 의 결과」 에 있다.

기준: dodok.chat `950275d5`(로컬 `main`), sillplate `4de84ce`. npm 의 config 0.2.0, db 0.2.0, http 0.2.1, telemetry 0.1.1, testing 0.1.2 를 쓴다.

먼저 끝난 capturebound(PostgreSQL 앱), mintage-stamp(SQLite 에서 옮긴 앱), ERDD(Drizzle 앱)의 계획과 결과를 본보기로 삼았다. 같은 것은 줄이고 다르게 할 것을 적었다.

## 판정

**일부 바꿈이다. 다만 저장 계층은 재작성 수준이다.** 언어, 런타임, 웹 프레임워크(Fastify), 쿼리 도구(Drizzle)는 요구 안에 있다. tRPC 는 쓰지 않는다. 차이가 큰 순서로 넷이다.

1. **저장 계층이 동기 호출의 SQLite 다.** 질의를 끝맺는 자리가 505곳(83개 파일), 트랜잭션이 61곳(27개 파일)이다. 여러 자리가 「동기라서 사이에 다른 요청이 끼지 않는다」 에 기대어 옳다. PostgreSQL 은 비동기라 이 보장이 사라진다.
2. **운영 중인 자료를 SQLite 에서 옮겨야 한다.** 테이블 38개와 검색 색인 하나다.
3. **전문 검색이 SQLite 전용이다.** PostgreSQL 로 옮기면 색인을 바꿔야 하고, **RLS 를 켠 테이블에서는 그 색인이 글자를 거르는 데 쓰이지 않는다**(직접 재 보았다. 「검색」).
4. **서버가 조직 하나를 전제한다.** 부팅 때 고른 워크스페이스 ID 를 95개 파일이 받아 쓰고, 접속 상태와 런 대기열 같은 메모리의 상태도 서버에 하나다.

러너, 플러그인, 데스크톱 앱과의 규약은 바꾸지 않는다.

**릴리스는 셋이다.** 0.2.0 은 SQLite 를 그대로 두고 구조만 바꾼다. 0.3.0 이 PostgreSQL 로 옮긴다. 1.0.0 이 옛 주소와 옮기는 코드를 지운다.

## 꼭 답할 다섯 가지

| 질문 | 답 |
| --- | --- |
| 조직은 워크스페이스와 같은가 | **같다.** 워크스페이스 위에 새 단위를 두지 않는다. 0.3.0 으로 옮길 때 지금의 ID 를 `DEFAULT_ORG_ID` 로 바꾼다 |
| 하루 실행 한도 | 조직별로 센다. 0.2.0 에서 채널을 거쳐 세고, 0.3.0 부터 `runs.org_id` 로 센다 |
| PostgreSQL 로 옮길까 | **옮기기를 추천한다.** 주인의 답이 필요하다. 답이 없어도 3단계의 비동기 전환 앞까지는 할 수 있다 |
| 새 주소의 형식 | `/api/v1/orgs/{orgSlug}/<지금의 이름>`. 현황판은 이 주소에만 연다 |
| 조직 열과 격리 | 이름은 `org_id`. 조직 테이블 32개 모두에 `NOT NULL`, 조직을 넣은 외래 키, RLS 를 건다. 현황판의 `workspace_id` 도 `org_id` 로 바꾼다 |

## 확정된 규칙

주인이 확정했다(2026-12-25).

| 규칙 | 값 |
| --- | --- |
| 기본 조직 | `00000000-0000-7000-8000-000000000001`. 코드에서는 `DEFAULT_ORG_ID`, `DEFAULT_ORG_SLUG` |
| 주소의 `{orgSlug}` | `default` 만 받고 나머지는 404 |
| 옛 API 주소 | 다음 메이저(1.0.0)까지 함께 받는다 |
| DB 모드 | `roles` |
| 환경 변수 | 이름 하나만 받는다. 옛 이름은 새 이름을 알리고 멈춘다 |
| DB 비밀번호 | `POSTGRES_PASSWORD` 하나. 앱의 로그인 계정은 따로 둔다 |
| 배포 | 서버의 override 파일과 프록시를 고치지 않아도 올라가야 한다 |

## PostgreSQL 로 옮길까, SQLite 를 남길까

**추천은 PostgreSQL 이다.** SQLite 를 남겨도 core 의 로그인, 조직, 감사 로그, 작업 큐 때문에 PostgreSQL 은 어차피 함께 두어야 한다(ADR-0002 「core 패키지의 DB 요구 사항」). 그러면 DB 가 둘이 되고, 둘을 한 트랜잭션으로 묶을 수 없다.

| | PostgreSQL 로 옮긴다 | SQLite 를 남긴다 |
| --- | --- | --- |
| 고칠 자리 | 질의 505곳과 트랜잭션 61곳을 비동기로, `sql` 조각 78곳 가운데 SQLite 문법인 것을 다시 쓴다. 스키마 38개 테이블 | 질의는 동기 그대로. `workspace_id` 가 없는 조직 테이블 20개에 조직 열을 넣고, 조직 데이터의 질의마다 조건을 손으로 넣는다 |
| 시험 | DB 를 직접 쓰는 시험 파일 128개, 그 안의 질의 약 970곳 | 거의 그대로. 격리 시험만 더한다 |
| 걸리는 단계 | 0~11 모두 | 0~5, 그리고 조직 열을 넣는 단계 하나. 6~8 과 10 의 대부분이 없다 |
| 검색 | FTS5 trigram 을 `pg_trgm` 으로 바꾸고 순위 식을 직접 쓴다 | 그대로. 조직이 많아지면 남의 글까지 찾은 뒤 거른다 |
| 그 밖의 SQLite 전용 | `json_each`, `json_extract`, `rowid`, `GLOB`, 온라인 백업, WAL 의 복원 절차 | 그대로 |
| 직접 설치해 쓰는 사람 | `.env` 에 두 줄을 더하고 백업 명령을 바꾼다. 컨테이너가 하나에서 셋이 된다(계속 떠 있는 것은 둘) | 할 일이 없다 |
| 격리를 지키는 것 | DB 가 막는다. 조건을 빠뜨리면 오류가 나거나 0건이다 | 코드뿐이다. 조건 하나를 빠뜨리면 오류 없이 남의 대화가 보인다 |
| SaaS 로 열 때 | 막히지 않는다 | core 의 `withTenant` 와 격리 시험 도구를 쓰지 못한다. 서버를 한 대에서 늘릴 수 없다. 조직 만들기와 감사 로그가 서비스 데이터와 함께 커밋되지 않는다 |

SQLite 를 남기는 길 가운데 가장 나은 것은 **조직마다 SQLite 파일을 하나씩 두는 것**이다. 질의를 거의 고치지 않고도 조직이 파일로 갈라진다. 그래도 고르지 않은 까닭은 셋이다.

- 토큰만 들고 오는 러너, 플러그인, 웹훅의 조직을 찾을 표가 따로 있어야 한다. 그 표가 PostgreSQL 에 있으면 토큰을 만드는 일 하나가 두 DB 에 걸친다.
- 마이그레이션과 백업이 조직 수만큼 돈다. 일부만 성공한 상태를 다뤄야 한다.
- 나중에 PostgreSQL 로 옮기면 지금보다 어렵다. 옮길 파일이 조직 수만큼이고 고객이 쓰고 있다.

**답이 늦어도 버리는 일이 없게 순서를 짰다.** 0~5단계(0.2.0)는 두 길에 모두 필요하다. 3단계의 비동기 전환만 PostgreSQL 을 위한 것이다. SQLite 를 남기기로 하면 3단계에서 비동기 전환을 뺀다.

## 조사 결과

### 기술 구성

| 항목 | 지금 | 바꾼 뒤 |
| --- | --- | --- |
| 언어, 모듈 | TypeScript, ESM. 서버는 esbuild 묶음 | 그대로 |
| 런타임 | Node 24.21.0, pnpm 11.16.0 | 그대로 |
| 서버 | Fastify 5.12.4, Socket.IO 4.8.3, zod 4.6.6 | `registerCore` 를 더한다 |
| DB | SQLite. better-sqlite3 13.0.3, WAL | PostgreSQL 17 |
| 쿼리, 마이그레이션 | drizzle-orm 0.45.2, drizzle-kit 0.31.10. 마이그레이션 57개. 서버가 뜰 때 돈다 | Drizzle 그대로. `migrate` 명령으로 떼어 낸다 |
| 로그인 | Better Auth 1.7.7 을 `/api/auth/*` 에 두고, 실제 로그인은 `/api/v1/auth/local`. owner 는 환경 변수의 토큰, 멤버는 이메일과 비밀번호 | 그대로 |
| 화면 | React. 서버가 같은 출처에서 낸다. PWA | 주소를 만드는 자리만 |
| 데스크톱 앱 | Tauri 2, 0.1.0 공개. 서버의 웹을 연다 | 첨부 주소 하나 |
| 러너 | `@dodok/runner`. npm 최신 0.19.0, 저장소 0.20.0 | 그대로 |
| 플러그인 | `@dodok/openclaw-plugin` 0.2.0 | 그대로 |
| 배포 | `compose.yaml` 의 서비스 `app` 하나, 볼륨 `dodok-data`, 저장소 코드로 빌드, 사용자 `node` | 「이미지와 compose」 |

### API 가운데 ADR-0006 이 걸리는 것

REST 는 웹 화면이 세션 쿠키로 부르는 내부 API 다. 개인 토큰(`dpt_…`)은 `/mcp` 에서만 받는다. ADR-0006 「적용 범위」 에 따르면 내부 API 의 모양은 자유이고 오류 코드와 권한 확인만 맞추면 된다. MCP 는 규칙의 대상이 아니다.

**그래서 새 주소에서도 성공했을 때의 본문은 지금과 같게 둔다.** 바꾸는 것은 주소와 오류뿐이다. 새로 만드는 리소스(현황판)는 처음부터 `{ data, nextCursor }` 를 쓴다.

### 환경 변수

정본은 `apps/server/src/config.ts` 다. 「바꿈」 은 0.2.0 에서 한 번에 한다.

| 지금 | 바꾼 뒤 | 비고 |
| --- | --- | --- |
| `APP_ORIGIN`(필수) | **`PUBLIC_URL`** | core 의 이름. 끝의 `/` 를 떼고, 경로가 붙은 값은 거절한다 |
| `BETTER_AUTH_SECRET`(필수) | **`AUTH_SECRET`** | core 의 이름이고 뜻이 같다. 값을 그대로 옮긴다 |
| `BRIDGE_PUBLIC_URL` | **`DODOK_BRIDGE_URL`** | ADR-0004 가 예로 든 이름 |
| `ATTACHMENTS_STORAGE`(`local`, `s3`) | **`STORAGE_DRIVER`**(`fs`, `s3`) | core 의 이름과 값 |
| `S3_PREFIX` | **`DODOK_S3_PREFIX`** | core 에 없는 이름 |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | **`DODOK_VAPID_…`** | 서비스 고유. 아래 줄도 같다 |
| `APNS_KEY_PATH`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `FCM_SERVICE_ACCOUNT_PATH` | **`DODOK_APNS_…`, `DODOK_FCM_…`** | |
| `DATA_DIR`, `ATTACHMENTS_DIR`, `DB_PATH` | **`DODOK_DATA_DIR`**, **`DODOK_ATTACHMENTS_DIR`**, **`DODOK_DB_PATH`** | compose 가 고정한다. 배포하는 사람은 고칠 것이 없다. 뒤의 둘은 0.3.0 에서 옮길 자료를 찾는 데만 쓴다 |
| `OPENCLAW_FRAME_DUMP_PATH`, `APNS_HOST`, `APNS_CA_PATH`, `FCM_HOST`, `FCM_TOKEN_URI` | **`DODOK_…`** | 진단과 시험 전용 |
| `PUSH_RELAY_URL` | 없앤다 | 구현이 없다. 값이 있으면 경고만 한다 |
| `LOCAL_AUTH_TOKEN`(필수), `OWNER_HANDLE` | 그대로 | core 의 로그인이 나오면 `INITIAL_ADMIN_*` 이 된다. 지금 바꾸면 주인이 두 번 고친다 |
| `HOST`, `PORT`, `TRUST_PROXY`, `LOG_LEVEL`, `TZ`, 나머지 `S3_*` | 그대로 | `HOST` 는 `selfhostDefault` 로 지금의 `127.0.0.1` 을 지킨다. **`TRUST_PROXY=false` 는 core 가 받지 않으므로 비워야 한다** |
| `DODOK_WORKSPACE_NAME`, `DODOK_PLUGIN_DIR`, `DODOK_RUNNER_DIR`, `DODOK_WEB_DIR`, `DODOK_MIGRATIONS_DIR`, `DODOK_BUILD_ID` | 그대로 | |
| (없음) | `DEPLOYMENT_MODE`, `LOG_FORMAT`, `TELEMETRY_DISABLED`, `OTEL_*` | 0.2.0. 모두 선택 |
| (없음) | `DATABASE_URL`, `DATABASE_POOL_MAX`, **`SECRET_ENCRYPTION_KEYS`(필수, 비밀)** | 0.3.0 |

compose 만 읽는 값: `DODOK_HTTP_PORT`, `DODOK_PROXY_NETWORK`, `DODOK_ENV_FILE`, `DODOK_WEB_BUILD_ID` 는 그대로다. 0.3.0 에 **`POSTGRES_PASSWORD`(필수, 비밀)** 가 더해진다.

- **옛 이름에 값이 있으면** 바뀐 이름을 모두 한 번에 알리고 멈춘다. `.env.example` 을 복사해 생긴 빈 줄(`APNS_KEY_ID=`)은 없는 것으로 본다.
- **프론트엔드 빌드 시점 값은 `VITE_BUILD_ID` 하나다.** 웹 입력의 내용 해시라 도메인이나 배포 방식에 따라 달라지지 않는다. ADR-0004 가 막는 설정값이 아니므로 남긴다. `VITE_PWA_DEV` 와 `DODOK_API_ORIGIN` 은 개발 서버만 읽는다.
- 러너와 플러그인은 서버의 환경 변수를 읽지 않는다. 데스크톱 앱은 주소를 자기 설정 파일에 둔다.
- **`DEPLOYMENT_MODE=cloud` 면 뜨지 않는다.** 조직 기능 없이 띄우면 모든 고객이 기본 조직 하나에 모인다.

### 테이블

38개 가운데 **조직 데이터가 32개, 아닌 것이 6개다.** 여기에 검색 색인 `messages_fts`(가상 테이블)가 더 있다. 지금 `workspace_id` 가 있는 것은 11개뿐이다.

| 묶음 | 테이블 | 조직 데이터 |
| --- | --- | --- |
| 조직과 사람 | `workspaces`, `users`, `memberships`, `invites` | 예 |
| 연결 | `gateways`, `bridge_tokens`, `runner_tokens`, `runner_settings`, `runner_projects`, `agents` | 예 |
| 대화 | `channels`, `channel_members`, `conversations`, `conversation_agents`, `conversation_agent_settings`, `conversation_reads`, `subsession_agents`, `messages`, `message_reactions`, `attachments`, `component_interactions` | 예 |
| 실행 | `agent_sessions`, `runs`, `run_events`, `approvals`, `delegations`, `delegation_members` | 예 |
| 그 밖 | `automations`, `ops_events`, `personal_tokens`, `user_sidebar_layouts`, `user_session_layouts` | 예 |
| 로그인(Better Auth) | `user`, `session`, `account`, `verification` | 아니오. 사람의 것이다 |
| 알림 받을 기기 | `push_subscriptions`, `push_devices` | 아니오. 로그인 세션에 묶인다. 한 기기가 여러 조직의 알림을 받는다 |

- **`users` 는 로그인 계정이 아니라 조직 안의 프로필이다.** 계정은 `user` 이고 둘은 ID 가 같다. PostgreSQL 에서 `users` 의 기본 키를 `(org_id, id)` 로 둔다. 그러면 한 사람이 조직마다 다른 핸들을 가질 수 있고, 지금 할 일은 늘지 않는다. `push_*` 의 외래 키는 `users` 가 아니라 `user` 를 가리킨다.
- `personal_tokens` 에는 지금 조직이 없다. 기본 조직에 묶는다(ADR-0002 「API 토큰과 서비스 계정」 은 토큰을 조직 하나와 만든 사람에게 묶는다).
- `ops_events` 에는 서버 전체의 사건(디스크, 비정상 종료)이 섞여 있다. 조직이 하나인 동안 기본 조직에 둔다. SaaS 로 열 때 서버의 것을 떼어 낸다.

### DB 밖의 데이터

| 종류 | 지금의 자리 | 바꾼 뒤 |
| --- | --- | --- |
| 첨부 | `<DATA_DIR>/attachments/<2자>/<sha256>` 또는 S3 의 `<접두사><2자>/<sha256>` | `orgs/{orgId}/attachments/…`, S3 도 같은 모양 |
| 아바타 | `<DATA_DIR>/avatars/<sha256>.<확장자>`. DB 에는 `/api/v1/avatars/<파일>` 로 적힌다 | `orgs/{orgId}/avatars/…`. DB 의 주소는 그대로 두고 1.0.0 에서 SQL 한 문장으로 바꾼다 |
| Gateway 의 기기 신원과 토큰 | `<DATA_DIR>/gateways/<Gateway ID>/` | `orgs/{orgId}/gateways/<Gateway ID>/` |
| 서버의 것 | `vapid.json`, `apns/`, `fcm/`, 실행 표지, `backups/` | 그대로. 조직의 것이 아니다 |
| DB 안의 비밀 원문 | `gateways.token`, 봇의 MCP 헤더와 환경 변수(`agents.runner_bot`) | `SECRET_ENCRYPTION_KEYS` 로 암호화한다 |
| 실시간(wire) | Socket.IO 룸 `workspace:`, `channel:`, `user:`, `session:` | 앞의 셋을 `org:{orgId}:…` 아래로. `session:` 은 로그인의 것이라 그대로 |
| 백그라운드 작업 | 작업 테이블이 없다. 프로세스 안의 타이머다: 자동화, 첨부 정리, 운영 사건 정리, 세션 만료, 상태 만료, 위임 마감, 런 시간 제한 | 조직의 서비스 묶음이 갖는다(「조직마다 서비스 묶음 하나」) |
| 메모리의 상태 | 런 대기열, 스트리밍 버퍼, 접속 점, 업데이트 대기, 명령 목록, 요청 한도 | 요청 한도와 어댑터 연결만 서버에 하나. 나머지는 조직마다 |
| 러너의 작업 폴더 | 사용자 기계의 프로젝트 폴더, 봇 폴더, 러너의 `state/` | **바꾸지 않는다.** 러너 토큰이 조직 하나에 묶이고, 봇 ID 는 서버가 만든 무작위 값이라 겹치지 않는다. 한 기계를 두 조직에서 쓰면 설정 파일을 나눠 러너 둘을 띄운다 |
| 웹의 사본 | 브라우저의 오프라인 사본(IndexedDB), 서비스 워커 | 조직이 하나인 동안 그대로. 조직이 여럿이 되면 사본의 열쇠에 조직을 넣는다 |

세션 키 `agent:<에이전트>:dodok:channel:<대화 ID>` 는 바꾸지 않는다. OpenClaw 의 대화 기록이 이 키에 묶여 있어, 바꾸면 에이전트가 지난 대화를 잃는다. 대화 ID 가 전체에서 하나뿐이라 조직을 넣지 않아도 섞이지 않는다.

### API 주소와 부르는 쪽

`/api/v1` 아래에 147개가 있다(메서드와 주소의 짝).

| 묶음 | 수 | 부르는 쪽 | 새 주소 |
| --- | --- | --- | --- |
| 조직 리소스 | 116 | 웹 | `/api/v1/orgs/{orgSlug}/…` |
| 로그인 `auth/*` | 3 | 웹, 데스크톱 앱(`auth/me` 로 서버를 알아본다) | 없음 |
| 멤버 `members/*`, 초대 `invites/*`, 내 이름과 비밀번호, 개인 토큰 `me/tokens` | 18 | 웹 | 없음. core 가 대신할 것이다 |
| 푸시 `push/*` | 6 | 웹, 서비스 워커 | 없음. 기기는 사람의 것이다 |
| 설치 파일과 토큰 확인 `setup/plugin.tgz`, `plugin-install.sh`, `runner.tgz`, `runner-tokens/self` | 4 | 플러그인, 러너를 까는 사람, 데스크톱 앱 | 없음. 토큰이 조직을 정한다 |

`/api/v1` 밖에서 받는 것이다. **모두 지금 주소와 모양을 그대로 둔다.** 조직은 주소가 아니라 토큰에서 나온다.

| 주소 | 부르는 쪽 |
| --- | --- |
| `/socket.io/` 의 기본 네임스페이스 | 웹, 데스크톱 앱 |
| `/runner`, `/runner/attachments` | 러너 |
| `/bridge`, `/bridge/attachments` | OpenClaw 플러그인 |
| `/hooks/:token` | 바깥 서비스 |
| `/mcp` | 사람의 MCP 클라이언트 |
| `/llms.txt`, `/healthz`, `/api/auth/*` | 에이전트, 감시와 컨테이너, Better Auth |

웹에서 주소를 만드는 자리는 `apps/web/src/api/http.ts` 가 거의 전부다. 따로 만드는 곳은 넷이다: `sw.ts`, `features/setup/mutations.ts`, `features/attachments/url.ts`, `features/attachments/upload.ts`.

## 이미 나간 러너, 플러그인, 데스크톱 앱

**지금 서버에 붙는 러너와 플러그인은 0.2.0 과 0.3.0 에도 그대로 붙고, 기능이 줄지 않아야 한다.** 이것이 모든 단계의 통과 조건이다.

| 이미 나간 것 | 새 서버에서 | 지켜야 할 것 |
| --- | --- | --- |
| 러너(프로토콜 2) | 그대로 돈다 | 아래 목록 |
| 플러그인(브리지 프로토콜 1) | 그대로 돈다. 스스로 올리는 기능도 된다 | `/api/v1/setup/plugin.tgz` 의 주소, 토큰, 답 |
| 데스크톱 앱 0.1.0 | 그대로 돈다. **첨부 링크만 옛 주소를 써야 한다** | 아래 설명 |
| 열어 둔 옛 웹 탭, 옛 서비스 워커 | 새로고침할 때까지 옛 주소로 돈다 | 옛 주소의 답과 오류의 모양 |
| 웹훅 주소, MCP 설정, 초대 링크 | 그대로 | 주소와 토큰 |

러너와 플러그인에 지킬 것이다. 옛 러너는 `ErrorCode` 를 닫힌 목록으로 읽어, 모르는 코드가 오면 답 전체를 버린다. 일부 스키마는 모르는 칸도 거절한다.

- `packages/shared` 의 `ErrorCode` 에 새 코드를 더하지 않는다. 조직에 관한 거절도 지금 있는 `UNAUTHORIZED`, `NOT_FOUND` 로 보낸다.
- `/runner`, `/bridge` 의 프레임과 hello 의 답에 칸을 더하지 않는다. 꼭 필요하면 능력(`capabilities`)을 알린 쪽에만 보낸다.
- 새 오류 모양(`application/problem+json`)은 새 주소의 REST 에서만 쓴다. wire, 러너, 브리지, MCP 의 오류는 지금 모양이다.

**데스크톱 앱의 첨부.** 0.1.0 은 새 창으로 여는 링크가 `/api/v1/attachments/` 로 시작할 때만 내려받는다(`apps/desktop/src-tauri/src/window.rs`). 새 주소로 바꾸면 앱의 화면이 그 파일로 넘어가 버린다. 그래서 웹의 첨부 링크(`url.ts`)는 1.0.0 까지 옛 주소를 쓴다. 다음 데스크톱 판이 두 주소를 모두 알아보게 하고, 1.0.0 은 그 판이 나간 뒤에 낸다.

올리는 순서는 늘 **서버, 그다음 러너와 플러그인, 데스크톱 앱**이다. 0.2.0 과 0.3.0 때문에 새로 내야 하는 러너나 플러그인은 없다. `packages/shared` 가 묶음에 들어가 있어 서버 상세에 「다른 빌드」 안내가 보일 수 있는데, 정상이다.

## sillplate 요구와 다른 점

| 요구 | 지금 | 단계 |
| --- | --- | --- |
| 설정을 스키마로 검증, core 의 이름 | zod 로 직접. 이름이 섞여 있다 | 1 |
| `serve`, `migrate`, `migrate status`, `config check` | `main.js` 와 `backup.js`. 마이그레이션은 뜰 때 돈다 | 1, 6 |
| `/health`, `/ready`, `/api/config`, 요청 ID, 예약 경로 검사 | `/healthz` 하나 | 2 |
| 조직 데이터는 `withTenant` 안에서만 | 풀이 없는 동기 호출 | 3, 8 |
| `/api/v1/orgs/{orgSlug}/…`, RFC 9457 | `/api/v1/…`, `{ code, message, details }` | 5 |
| PostgreSQL, `org_id`, RLS | SQLite, 11개 테이블의 `workspace_id` | 6~8 |
| 파일은 `orgs/{orgId}/` 아래, 채널은 `org:{orgId}:` | 바로 아래 | 4, 9 |
| 원문이 필요한 비밀은 암호화 | 평문 | 9 |
| `migrate` 를 따로, 앱 전용 DB 로그인 | 컨테이너 하나 | 11 |

일부러 다르게 두는 것이다.

- **요청 한도 헤더, OpenAPI, `Idempotency-Key` 를 넣지 않는다.** 외부 공개 API 가 없다. 메시지는 `clientMsgId` 로 이미 두 번 저장되지 않는다.
- **`/api/v1/me`, `/api/auth/*` 를 `allowReserved` 에 적는다.** 이미 쓰던 주소다. 새 조직 리소스에는 `me` 를 쓰지 않는다.
- **`workspaceId` 라는 답의 칸 이름을 남긴다.** 값만 기본 조직의 ID 가 된다.

## 본보기와 다르게 하는 것

| 본보기 | 여기 | 까닭 |
| --- | --- | --- |
| mintage-stamp: 릴리스 하나로 구조와 DB 를 함께 바꾼다 | 둘로 나눈다 | 고칠 자리가 훨씬 많고, 런과 실시간의 순서가 바뀐다. SQLite 위에서 비동기로 먼저 바꾸면 문제가 나도 자료를 옮기기 전이라 쉽게 되돌린다 |
| mintage-stamp: 옛 저장 계층 옆에 새것을 만들어 견준다 | 같은 코드를 SQLite 에서 비동기로 바꾼 뒤 DB 만 바꿔 끼운다 | 505곳을 두 벌로 두기 어렵다. Drizzle 이라 두 DB 의 질의 모양이 거의 같다 |
| mintage-stamp: 서버를 멈추지 않고 올리면 옮기기를 처음부터 다시 | 새 서버가 아직 뜨지 않았으면 `migrate` 가 스스로 다시 옮긴다 | 대화 앱이라 옮기는 동안에도 글이 온다. Komodo 에서 Deploy 를 한 번 더 누르면 끝나야 한다 |
| mintage-stamp: Kysely. ERDD: Drizzle | ERDD 의 `tenant.ts` 방식을 쓴다 | 같은 Drizzle 0.45.2 다. ORM 을 바꿀 까닭이 없다 |
| 라우트가 `Tenant` 를 받는다 | 조직마다 서비스 묶음을 만든다 | 대기열과 접속 상태를 가진 서비스가 많다 |
| 토큰은 기본 조직의 `run` 안에서 찾는다 | 해시로 조직을 먼저 찾는다 | 러너, 플러그인, 웹훅은 토큰 말고 조직을 알릴 길이 없다. 규약을 다시 바꾸지 않으려면 지금 해야 한다 |
| `SECRET_ENCRYPTION_KEYS` 를 넣지 않는다 | 0.3.0 에서 넣는다 | 원문이 다시 필요한 비밀을 실제로 저장한다 |
| 검색이 없다 | RLS 를 지키는 검색 함수를 따로 둔다 | 「검색」 |

## 결정과 까닭

### 조직은 지금의 워크스페이스다

`workspaces` 한 줄이 조직 하나다. 그 위에 새 단위를 두지 않는다.

- 멤버, 역할(owner, admin, member), 핸들, 실행 한도, 연결이 이미 모두 워크스페이스에 묶여 있다. ADR-0002 의 조직과 같은 자리다.
- 위에 단위를 하나 더 두면 권한과 한도를 두 층에서 확인하게 된다. 그것을 쓰는 기능이 없다. 한 회사가 여러 워크스페이스를 묶어 보는 일은 나중에 조직들을 묶는 층으로 더할 수 있다.
- **ID 는 0.3.0 으로 옮길 때 바꾼다.** 지금 DB 에서 고치면 11개 테이블을 함께 고쳐야 하고 0.1.0 으로 되돌릴 때 걸린다. 새로 설치하는 서버는 0.2.0 부터 `ensureWorkspace` 가 `DEFAULT_ORG_ID` 를 쓴다.
- 이 ID 를 밖에 저장해 둔 곳은 없다. 러너와 플러그인에는 보내지 않고, 웹은 받기만 하고 쓰지 않는다.
- PostgreSQL 에서 `workspaces` 의 기본 키는 `org_id` 다. 조직의 이름과 운영 설정을 갖는다. `core.organization` 이 나오면 이름을 그쪽으로 옮긴다.

팀 모델이다(`personalOrg: none`). 여러 사람이 같은 대화를 함께 본다. 지금 만드는 것은 달라지지 않는다.

### 조직마다 서비스 묶음 하나

`createApp` 이 부팅 때 고른 `workspaceId` 를 서비스마다 넘기는 모양을 `orgs.get(orgId)` 로 바꾼다. 오케스트레이터, 라우터, 승인, 위임, 서브세션, 자동화, 운영 사건, 접속 점, 제어 도구, 이벤트 버스가 조직마다 한 벌이다.

- 서비스 안의 코드는 지금처럼 「내 조직」 하나만 안다. 95개 파일에 조직을 새로 넘기지 않아도 되고, 한 조직의 대기열과 버스가 다른 조직에 닿을 길이 없다.
- **서버에 하나인 것:** Fastify, Socket.IO, 어댑터 둘(러너, OpenClaw), DB 풀, 푸시 통로, 디스크 감시, 주소별 요청 한도. 어댑터에서 온 이벤트는 연결 ID 로 조직을 찾아 그 묶음에 넘긴다.
- 조직이 하나인 동안 묶음은 하나이고 부팅 때 만든다. 처음 쓸 때 만들고 안 쓰면 내리는 일은 조직 기능을 들일 때 정한다. 그때까지 `orgs.get` 은 기본 조직 말고는 던진다.

하루 실행 한도(`countRunsTodayInWorkspace`)는 이 묶음의 조직만 센다. 0.2.0 에서는 `runs` 를 `channels` 와 이어 `workspace_id` 로 거르고, 0.3.0 에서는 `org_id` 로 거른다. 자정의 기준(`TZ`)은 그대로다. 운영 요약(`ops/summary.ts`), 열린 런의 목록, 세션 복구 대상처럼 전체를 훑는 다른 질의도 이 단계에서 같은 방법으로 좁힌다.

### 동기에서 비동기로

**SQLite 를 쓰는 동안 먼저 바꾼다(3단계).** `await` 를 붙인 Drizzle 질의는 better-sqlite3 에서도 돈다. 그래서 모듈 하나씩 바꾸며 지금의 시험으로 확인할 수 있다.

```ts
export type Org = {
  orgId: string
  /** 트랜잭션 하나. 던지면 되돌린다. 안에서 밖의 일을 기다리지 않는다. */
  run<T>(work: (tx: OrgTx) => Promise<T>): Promise<T>
}
```

- better-sqlite3 의 `transaction()` 은 비동기 함수를 거절한다. 0.2.0 의 `run` 은 연결 하나를 줄 세워 `BEGIN IMMEDIATE` 와 `COMMIT` 을 직접 보낸다. 한 번에 하나만 도므로 `run` 안의 일은 지금처럼 끼어들 수 없다.
- **Better Auth 의 호출도 같은 줄에 세운다.** 연결을 따로 주면 안 된다. better-sqlite3 는 기다리는 동안 프로세스 전체를 멈추므로, 열린 트랜잭션의 잠금을 기다리다 스스로 갇힌다.
- `OrgTx` 에는 `transaction` 이 없다. 함께 저장해야 하는 함수들은 `tx` 를 받아 이어 부른다.
- 0.3.0 에서 `run` 의 속만 `withTenant` 로 바꾼다. Drizzle 과 잇는 법은 ERDD 의 `apps/server/src/tenant.ts` 를 그대로 가져온다.

**`run` 밖에서 새로 생기는 틈**이 가장 위험하다. 지금 「같은 동기 구간」 이라는 주석으로 지키는 자리를 하나씩 옮긴다.

| 지금 동기라서 옳은 것 | 바꾼 뒤 |
| --- | --- |
| 런 관문: 한도와 보관 여부를 보고 바로 런을 넣는다(`ops/budget.ts`) | 확인과 넣기를 한 `run` 에 |
| 어댑터 이벤트가 온 순서대로 저장된다(`runs/orchestrator.ts`) | 런마다 줄을 세운다. 앞 이벤트의 저장이 끝난 뒤 다음을 처리한다 |
| 메시지의 `seq` 순서와 방송 순서가 같다 | 채널마다 커밋 뒤의 방송을 줄 세운다. `seq` 는 채널의 줄을 고치며 받으므로 커밋 순서와 같다 |
| 소켓이 방에 들어가는 사이 로그아웃이나 비활성화가 끼지 않는다(`realtime/socket.ts`) | 방에 먼저 넣고 세션과 멤버십을 다시 읽는다. 끊는 쪽은 쓰기를 커밋한 뒤 방을 끊는다 |
| 카드의 버튼은 한 번만 눌린다, 초대는 한 번만 쓰인다 | 조건을 넣은 `UPDATE … RETURNING` 이나 줄 잠금 |
| 보관, 닫기, 지우기 직후 새 글이 끼지 않는다 | 확인과 쓰기를 한 `run` 에 |

**PostgreSQL 에서도 조직마다 한 줄로 세운다(8단계에서 정했다).** 행 잠금으로 바꾸지 않는다.

- 줄이 지키는 것은 DB 의 줄만이 아니다. 런의 타이머, 델타 버퍼, 세션마다의 대기열이 서버의 메모리에 있고, 그것과 DB 를 함께 읽고 고친다. 행 잠금은 메모리를 잠그지 못해 두 벌의 잠금이 필요해진다.
- 0.2.0 에서 겹침 시험으로 지킨 순서가 그대로 이어진다. 행 잠금은 120곳쯤의 구역마다 무엇을 어떤 순서로 잡을지 새로 정해야 하고, 하나를 빠뜨리면 가끔만 틀린다.
- 조직이 다르면 서로 기다리지 않는다. 한 조직 안에서도 어댑터와 네트워크를 기다리는 동안은 줄을 비운다(`released`).
- 치르는 값: 한 조직의 처리량은 한 줄의 속도다. 큰 조직에서 모자라면 채널마다 줄을 나누는 것이 다음 길이다. 구역이 10초를 넘으면 경고를 남겨 그때를 알 수 있다.
- **서버는 한 DB 에 하나만 돈다.** 줄이 프로세스 안에 있기 때문이다. 자문 잠금으로 지키고, 둘째 서버는 60초를 기다린 뒤 까닭을 말하고 멈춘다.

구역 하나가 트랜잭션 하나다. 첫 질의가 열고 구역이 끝나면 커밋한다. **소켓의 알림과 HTTP 의 답은 커밋한 뒤에 나간다.**

### PostgreSQL 스키마

새 폴더 `apps/server/drizzle-pg/` 에 마이그레이션을 새로 시작한다. 옛 57개는 옮길 때만 쓴다. 테이블이 모두 새것이라 **처음부터** `org_id uuid NOT NULL`(기본값 없음), 조직을 넣은 외래 키, `core.enable_tenant_rls` 를 건다. 지침의 두 릴리스 규칙은 이미 데이터가 있는 PostgreSQL 테이블의 것이라 여기에는 해당하지 않는다.

- ID 는 지금의 UUIDv7 을 `uuid` 로 옮긴다. 조직 테이블은 기본 키가 `id` 이고 가리킬 것에는 `UNIQUE (org_id, id)` 를 더한다. `users` 만 `(org_id, id)` 가 기본 키다.
- 조직 테이블을 가리키는 외래 키는 모두 `(org_id, 부모_id)` 다. `ON DELETE SET NULL` 은 부모 열만 비우게 적는다. 그냥 두면 `org_id` 까지 비우려다 실패한다.
- 고유 제약과 인덱스는 `org_id` 로 시작한다. **토큰 해시(`bridge_tokens`, `runner_tokens`, `personal_tokens`, `invites`, `automations`)만 전체에서 하나다.** 해시로 조직을 찾기 때문이다.
- 시각은 `timestamptz(3)`. JSON 은 `jsonb`. 망가진 값도 읽어야 하는 `ops_json`, `settings_json` 은 `text` 로 둔다.
- 글자 열은 `COLLATE "C"`. SQLite 의 정렬과 같게 한다.
- 반응의 순서를 정하던 `rowid` 자리에는 순번 열을 둔다.
- **PostgreSQL 은 글자에 NUL 을 담지 못한다.** 에이전트의 도구 출력에 섞일 수 있다. 저장하는 문에서 U+FFFD 로 바꾼다. `jsonb` 안의 `\u0000` 도 같다.

### 격리

| 막는 것 | 빠뜨리면 |
| --- | --- |
| RLS(32개 테이블) | 정책 없는 테이블을 찾는 시험이 실패한다 |
| 조직을 넣은 외래 키 | 남의 부모를 가리키는 시험이 실패한다. 외래 키 검사는 RLS 를 거치지 않는다 |
| 앱 전용 로그인 `dodok_app` | `run` 밖의 조직 질의가 권한 오류로 드러난다 |

- 지금 코드의 `workspaceId` 조건과 DM 의 읽기 판정(`auth/channel-access.ts`)은 지우지 않는다. RLS 는 조직만 가르고, 조직 안에서 누가 읽는지는 모른다.
- `dodok_app` 은 로그인과 기기의 테이블 여섯, 마이그레이션 기록의 읽기 권한만 직접 받는다.
- **`withSystem` 은 `system.ts` 한 파일에만 둔다.** 쓰는 곳은 셋이다: 토큰 해시로 조직 찾기, 부팅 때 조직의 목록, 옮기기(별도 파일). 시험이 이 목록을 지킨다.
- 시험은 `createTestAppLogin` 의 로그인으로 띄우고, 조직 둘의 행을 넣고 한다.

토큰으로 들어오는 길은 이렇게 한다. 러너, 플러그인, 웹훅, 개인 토큰, 초대가 모두 같다.

1. 해시를 `system.ts` 의 함수에 넘겨 **조직 ID 만** 받는다.
2. 그 조직의 `run` 안에서 토큰을 다시 읽어 폐기, 만료, 멤버의 상태를 확인한다.
3. 소켓이면 연결에 조직을 붙인다. 뒤에 온 이벤트가 말하는 런, 대화, 에이전트는 그 조직 안에서만 찾는다.

### 검색

지금은 FTS5 trigram 색인에서 찾아 bm25 순으로 낸다. PostgreSQL 의 `pg_trgm` 으로 바꾼다. 공식 이미지에 들어 있고 한글도 된다.

**함정: RLS 가 걸린 테이블에서 `ILIKE` 는 trigram 색인을 글자 검색에 쓰지 못한다.** PostgreSQL 은 정책보다 먼저 돌아도 안전하다고 표시된 연산자만 색인 조건으로 쓰는데 `ILIKE` 는 그 표시가 없다. 결과는 맞지만 조직의 모든 글을 읽는다. 10만 건(조직마다 5만 건)에서 재 보았다.

| 부르는 법 | 읽은 방법 | 걸린 시간 |
| --- | --- | --- |
| `run` 안에서 그냥 `ILIKE` | 조직의 5만 줄을 모두 읽고 거른다 | 55ms |
| 아래의 검색 함수 | 색인으로 10줄만 찾는다 | 0.7ms |

그래서 `search_message_ids(…)` 함수를 마이그레이션으로 만든다.

- 소유자를 `app_system` 으로 둔 `SECURITY DEFINER` 함수다. RLS 를 거치지 않으므로 **함수 안에서 `org_id = app.org_id` 를 직접 건다.** 조직을 인자로 받지 않는다. 조직 없이 부르면 0건이다.
- 메시지 ID 와 점수만 돌려준다. 본문과 읽기 권한(남의 DM)은 `run` 안에서 RLS 가 걸린 테이블과 이어 확인한다. 거른 뒤에 쪽을 나눠야 하므로 읽을 수 있는 채널의 ID 를 함수에 넘긴다.
- `search_path` 를 고정하고 `app_user` 에게만 실행 권한을 준다. 조직 둘로 새지 않는지 시험한다.
- 색인은 `(org_id, 본문과 첨부 이름)` 의 GIN 이다. `btree_gin` 도 함께 쓴다.
- `single` 모드에는 우회하는 역할이 없어 느린 길로 돈다. 결과는 같다.

지금과 달라지는 것이 있다. **순위가 완전히 같지는 않다.** 검색어가 구절 하나라 bm25 의 식(나온 횟수와 글의 길이)을 SQL 로 옮길 수 있지만 평균 길이 같은 통계는 어림한다. 두 글자 검색(최근 90일, 50개)은 지금도 색인을 쓰지 않으므로 그대로 옮긴다.

### 새 주소와 옛 주소

조직 리소스 116개를 `/api/v1/orgs/{orgSlug}/…` 에 두고 뒷부분은 지금과 같게 한다. `me/` 로 시작하는 여섯만 이름을 바꾼다. 아바타 그림의 주소(`avatarUrl`)는 DB 에 적힌 값이라 1.0.0 까지 옛 주소다. `me` 와 `members` 는 core 의 예약 이름이다.

| 지금 | 새 주소의 뒷부분 |
| --- | --- |
| `me/avatar`, `me/status` | `profile/avatar`, `profile/status` |
| `me/sidebar`, `me/unread` | `sidebar`, `unread` |

- 라우트는 새 주소로만 등록하고, `http/org-scope.ts` 의 훅이 같은 처리기를 옛 주소에도 건다. 두 번 등록하지 않는 까닭은 레이트리밋처럼 라우트가 쥔 상태가 둘로 갈리지 않게 하기 위해서다. 조직 확인은 본문을 받기 전(`onRequest`)이다. 로그인하지 않았으면 401 이 먼저이고, `default` 가 아니면 404 다.
- 0.2.0 뒤에 만드는 라우트는 `config: { orgOnly: true }` 로 조직 주소에만 연다. 옛 주소의 수(116)를 고정한 시험이 빠뜨린 것을 잡는다.
- 옛 주소는 언제나 기본 조직이다. `Deprecation` 과 `Link` 를 붙인다. 없애는 날이 정해지지 않아 `Sunset` 은 없다.
- 성공 본문은 두 주소가 같다. 오류만 다르다.

| 옛 코드 | 새 `code` | `reason` |
| --- | --- | --- |
| `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION`, `CONFLICT`, `RATE_LIMITED`, `INTERNAL` | `unauthenticated`, `permission_denied`, `not_found`, `validation_failed`, `conflict`, `rate_limited`, `internal_error` | 없음 |
| 409 인 나머지(`RELAY_LIMIT`, `CONSUMED`, `AGENT_ARCHIVED`, `MEMBER_DEACTIVATED`, `CHANNEL_ARCHIVED`, `CONVERSATION_CLOSED`, `DM_READ_ONLY`) | `conflict` | 옛 이름의 소문자 |
| `RUN_LIMIT`(429) | `rate_limited` | `run_limit`. 402 가 아니다. 요금제의 한도가 아니라 조직이 스스로 정한 상한이다 |
| `OUT_OF_SCOPE` | `permission_denied` | `out_of_scope` |
| 502, 503, 504, 507 인 것(`ADAPTER_UNAVAILABLE`, `PROVIDER_AUTH`, `RUNNER_CEILING`, `PUSH_UNAVAILABLE`, `TIMEOUT`, `INSUFFICIENT_STORAGE`) | `unavailable` | 옛 이름의 소문자 |
| `PROTOCOL_MISMATCH`, `EXPIRED` | `bad_request` | 옛 이름의 소문자 |

상태 코드는 바꾸지 않는다. 지금의 `message` 는 `userMessage` 에, `details` 는 `params` 에 싣는다. 웹은 `http.ts` 한 곳에서 새 모양을 지금의 `ApiRequestError` 로 바꾸므로 화면은 고치지 않는다.

wire 는 핸드셰이크의 `auth.org` 로 조직을 받는다. 없으면 `default` 다. 다른 값은 지금의 거절과 같은 모양으로 거절한다.

웹 화면의 주소(`/c/…`, `/settings/…`)에는 조직을 넣지 않는다. 알림과 메시지에 이미 적힌 링크가 많고, 조직이 여럿이 될 때 함께 정하면 된다.

### 조직 폴더와 한 프로세스

- 파일 저장소는 `forOrg(orgId)` 로만 얻는다. 조직끼리 같은 파일을 나누지 않는다. 첨부 정리도 조직마다 돈다.
- 0.3.0 의 `migrate` 가 옛 자리에서 새 자리로 잇는다. 첨부와 아바타는 하드 링크다. 안 되면 남은 공간을 보고 복사한다. **Gateway 폴더는 복사한다.** 서버가 토큰을 갱신해 파일을 고쳐 쓰므로, 되돌릴 때 옛것이 그대로 있어야 한다.
- S3 는 같은 버킷 안에서 새 키로 복사한다. 옛 객체는 1.0.0 까지 지우지 않는다. 그동안 저장 공간이 두 배다.
- 서버는 뜰 때 PostgreSQL 의 세션 잠금을 잡고 한 프로세스만 돈다(ADR-0010 「조직 폴더는 한 프로세스만 쓴다」). 런 대기열과 소켓이 메모리에 있어 파일이 아니어도 필요한 규칙이다. 앞 프로세스를 60초까지 기다린다.

### 비밀값

`gateways.token` 과 봇의 MCP 비밀값은 원문이 있어야 접속할 수 있어 해시로 둘 수 없다. 0.3.0 으로 옮기면서 `createSecretBox` 로 암호화한다. 읽는 자리는 어댑터에 설정을 넘기는 곳과 런을 시작하는 곳뿐이다.

- 키를 잃으면 Gateway 토큰과 MCP 비밀값을 다시 넣어야 한다. 대화는 잃지 않는다. DB 백업과 키를 따로 보관하라고 배포 문서에 적는다.
- `SECRET_ENCRYPTION_KEYS` 가 없으면 서버도 `migrate` 도 시작하지 않고 만드는 명령을 알려 준다.

### SQLite 옮기기

mintage-stamp 의 `sqlite-import/` 방식을 따른다. 원본은 읽기만 하고, 먼저 다 살핀 뒤, 한 트랜잭션에서 넣고 다시 읽어 견준다. 다르면 모두 되돌린다. 여기서 더하거나 바꾸는 것이다.

- **어느 0.x 에서나 바로 올린다.** 사본에 옛 마이그레이션을 끝까지 돌린 다음 읽는다. 첨부 이름의 NFC 보정도 사본에 한다.
- **워크스페이스 ID 를 `DEFAULT_ORG_ID` 로 바꾼다.** 32개 테이블의 `org_id` 를 이 값으로 채운다. 워크스페이스가 둘 이상이면 멈춘다.
- **비밀값은 풀어서 견준다.** 암호문은 매번 다르다.
- NUL 이 든 글자는 바꿔 넣고 몇 건인지 알린다. 이것 때문에 멈추지 않는다.
- 로그인 세션도 옮긴다. 다시 로그인하지 않고, 켜 둔 푸시도 남는다. `AUTH_SECRET` 의 값이 같아야 한다.
- 검색 색인은 옮기지 않고 새로 만든다.

견주는 것은 테이블마다의 줄 수와 내용의 해시, 채널마다의 마지막 `seq`, DB 가 가리키는 파일이 새 폴더에 모두 있는지다. `dodok-server sqlite check` 는 아무것도 쓰지 않고 걸리는 것만 말한다.

`docker compose up -d` 는 새 컨테이너가 준비될 때까지 옛 `app` 을 남겨 둘 수 있다. 그래서 옮기는 동안 글이 더 쌓이는 경우를 이렇게 다룬다.

| 경우 | 동작 |
| --- | --- |
| 옮긴 뒤 원본이 바뀌었고, 새 서버가 아직 한 번도 뜨지 않았다 | 새 서버는 뜨지 않고 다시 배포하라고 말한다. 다음 `migrate` 가 앞서 옮긴 것을 비우고 다시 옮긴다 |
| 새 서버가 뜬 적이 있는데 원본이 바뀌었다(되돌렸다가 다시 올렸다) | 멈춘다. 어느 쪽을 남길지 사람이 정한다 |
| 옮긴 기록이 데이터 폴더에는 있는데 DB 가 비었다 | 멈춘다. 옛 자료를 지금 것처럼 되살리지 않는다 |

### 이미지와 compose

0.2.0 은 지금처럼 서비스 `app` 하나다. `migrate` 를 떼어 내지 않는다. 0.3.0 의 모양이다.

| 서비스 | 하는 일 |
| --- | --- |
| `postgres` | PostgreSQL 17. 볼륨 `dodok-pgdata` |
| `backup` | 이미 자료가 있으면 `migrate` 앞에서 덤프를 남긴다. ERDD 와 같다 |
| `migrate` | 이미지를 빌드하는 유일한 서비스. core, 서비스, SQLite 옮기기, 폴더 잇기 |
| `grant` | `dodok_app` 로그인을 만들고 권한과 비밀번호를 맞춘다 |
| `app` | 이름, 컨테이너 포트 3000, 볼륨 `dodok-data`, `/data` 가 그대로다 |

- 서버의 override 파일은 `app` 의 포트, `TRUST_PROXY`, 네트워크(`default` 와 `proxy`)만 고친다. 그대로 맞는다. 프록시가 가리키는 `dodok-app:3000` 도 그대로다. `app` 에 `networks: [default]` 를 적어 두어, `proxy` 만 적은 override 에서도 DB 에 닿게 한다.
- DB 는 `dodok-db` 라는 별칭으로 부른다. 프록시 네트워크에 다른 프로젝트의 `postgres` 가 있을 수 있다.
- 이미지의 명령은 `dodok-server serve`, `migrate`, `migrate status`, `config check`, `sqlite check`, `grant-app-login` 이다. `/healthz` 는 남기고 컨테이너의 상태 확인은 `/ready` 를 본다.
- `stop_grace_period` 는 30초로 늘린다.
- **지금의 백업 명령 `node dist/backup.js` 는 0.3.0 에서 이유를 말하고 실패한다.** 조용히 옛 파일을 복사하면 백업이 되는 줄 알게 된다. 새 명령은 `docker compose run --rm backup` 이다. `/data/backups/` 에 DB 덤프와 Gateway 폴더, 아바타, `vapid.json` 을 지금처럼 남긴다.

### 현황판이 따를 것

현황판의 설계 초안은 새 표마다 `workspace_id` 를 두고 `/api/v1/…` 에 연다고 적었다. 이렇게 바꾼다.

| 초안 | 바꿀 것 |
| --- | --- |
| `workspace_id` | `org_id uuid NOT NULL`. 기본값을 주지 않는다 |
| `channel_id`, `board_id`, `project_id` 같은 외래 키 | `(org_id, …)` 를 함께 넣은 키. 가리켜지는 표에는 `UNIQUE (org_id, id)` |
| `(board_id, number)` 가 유일 | `(org_id, board_id, number)` |
| 「모든 조회가 그것으로 거른다」 | `org.run` 안에서만 부르고, 표를 만드는 마이그레이션에서 `core.enable_tenant_rls` 까지 부른다. 격리 시험에 표를 더한다 |
| `GET /api/v1/channels/:id/board` | `GET /api/v1/orgs/{orgSlug}/channels/{id}/board`. 나머지도 `boards`, `board-items`, `board-questions` 를 조직 아래에 둔다. core 의 예약 이름과 겹치지 않는다 |
| 옛 주소에도 여는가 | 열지 않는다. 라우트에 `config: { orgOnly: true }` 를 준다. 옛 주소의 수를 고정한 시험이 빠뜨린 것을 잡는다 |
| 목록 | `{ data, nextCursor }`. 오류는 처음부터 새 모양 |
| 둘러보기와 다시 읽기 | 조직의 서비스 묶음 안에 둔다. 하루 실행 한도에 함께 센다 |
| 러너가 저장소를 읽는 새 요청 | 새 능력을 알린 러너에만 보낸다. 서버를 먼저 올린다 |

**0.3.0 뒤에 만들기를 권한다.** 먼저 만들면 SQLite 와 PostgreSQL 의 마이그레이션을 두 번 쓰고 옮기는 도구에도 표를 더해야 한다. 화면 시안은 기다리지 않아도 된다.

## 단계

단계마다 `pnpm lint`, `pnpm fmt:check`, `pnpm typecheck`, 시험을 통과하고 따로 커밋한다. 지금 시험 파일에 적힌 시험은 서버 3,195개, 웹 3,547개, 패키지 2,237개다. 소스에서 센 정의의 수이고 돌려 본 수가 아니다. 옛 주소를 부르는 지금의 시험은 기대값을 고치지 않는다. 이미 나간 것과의 약속을 지키는 시험이 된다.

0~5단계는 하나씩 `main` 에 병합해도 된다. **6~11단계는 다 끝난 뒤 한 번에 병합한다.** 중간의 `main` 은 배포할 수 없다.

### 0.2.0: SQLite 를 그대로 둔 채

#### 0. 표본과 약속

- **하는 일:** 0.1.0 의 서버로 지어낸 자료를 만들어 남긴다(DM, 닫힌 서브세션, 지운 글, NFD 이름의 첨부, 반응, 자동화, 봇의 MCP, 이전 세대의 스키마, `-wal` 이 남은 것). npm 의 러너 0.19.0 과 플러그인 0.2.0 을 서버에 붙여 런 하나를 끝까지 돌리는 스크립트를 쓴다. 모델은 부르지 않는다.
- **파일:** `apps/server/test/fixtures/0.1.0/`, `apps/server/scripts/make-fixture.ts`, `scripts/compat-loop.ts`(모두 새 파일)
- **위험:** 진짜 자료나 토큰이 섞이는 것. 공개 저장소다. 지어낸 값만 쓴다.
- **검증:** 지금의 서버에서 스크립트가 끝까지 돈다.

#### 1. 설정과 명령

- **하는 일:** `loadConfig` 를 `@sillplate/config` 로 바꾸고 이름을 옮긴다. `dodok-server` 명령(`serve`, `config check`)을 둔다. `minimumReleaseAgeExclude` 와 `allowBuilds` 를 적는다.
- **파일:** `apps/server/src/config.ts`, `main.ts`, `app.ts`, `backup-main.ts`, `logger.ts`, 새 `cli.ts`, `apps/server/test/config.test.ts`, `test/helpers/env.ts`, `scripts/dev-fake.ts`, `scripts/build.mjs`, `scripts/bundle-smoke.mjs`, `scripts/check-deploy.sh`, `compose.yaml`, `Dockerfile`, `.env.example`, `pnpm-workspace.yaml`, `docs/guides/docker-deploy.md`, `docs/guides/project-structure.md`, 새 `docs/guides/configuration.md`
- **위험:** 지금 뜨던 설정이 뜨지 않는 것. `TRUST_PROXY=false`, 끝에 `/` 가 붙은 주소, 빈 줄.
- **검증:** 옛 이름마다 새 이름이 한 번에 나온다. 빈 옛 이름은 지나간다. 비밀이 출력에 없다. 지금의 override 로 뜬다.

#### 2. 상태 확인과 공통 경로

- **하는 일:** `registerCore`(`notFoundHandler: false`, `allowReserved`)와 `/ready`. 옛 주소의 오류 모양은 자기 플러그인의 오류 처리기로 지킨다. 새 경로를 웹 정적 파일의 예외(`BACKEND_PREFIXES`)와 서비스 워커의 예외에 더한다.
- **파일:** `apps/server/src/app.ts`, `http/errors.ts`, `http/web-static.ts`, `apps/web/src/pwa/sw-logic.ts`, `test/app.healthz.test.ts`, `test/web-static.test.ts`
- **위험:** core 의 오류 처리기가 옛 주소의 오류까지 바꾸는 것. 데스크톱 앱이 `auth/me` 의 401 에서 `code` 를 읽는다.
- **검증:** 옛 주소의 400, 401, 404, 413, 500 이 바꾸기 전과 글자까지 같다. `/healthz` 가 그대로다.

#### 3. 조직의 문과 비동기 전환

- **하는 일:** 새 `org.ts` 의 `run` 을 만들고 저장 함수를 `async` 로 바꾼다. 네 번에 나눠 커밋한다.
  1. 설정, 멤버, 연결, 토큰, 푸시, 프로필. 러너와 브리지 어댑터의 `verifyToken` 도 비동기로 받게 한다
  2. 채널, 대화, 메시지, 첨부, 반응, 읽음, 검색
  3. 런, 승인, 위임, 서브세션, 라우터, 백그라운드 작업
  4. 실시간, 제어 도구, 자동화, 부팅과 종료
- **파일:** 새 `apps/server/src/org.ts`, `src/db/`, `src/auth/`, `src/modules/`, `src/realtime/`, `src/wiring.ts`, `src/app.ts`, `packages/runner-adapter/src/`, `packages/openclaw-adapter/src/bridge/server.ts`, `src/openclaw-adapter.ts`, `apps/server/test/`
- **위험:** 가장 크다. 「동기에서 비동기로」 의 표가 그 목록이다. `await` 를 빠뜨리면 타입 검사를 지나가고 가끔만 틀린다.
- **검증:** 떠 있는 Promise 를 찾는 린트를 켠다. 표의 줄마다 두 일을 겹쳐 부르는 시험을 둔다. 한 런에 이벤트 수백 개를 한꺼번에 넣어 순서가 같은지 본다. 0단계의 스크립트가 돈다. 전환이 끝난 폴더에서 `.get()`, `.all()`, `.run()` 을 막는다.

#### 4. 조직마다 서비스 묶음

- **하는 일:** `orgs.get(orgId)`, 조직별 이벤트 버스와 룸 이름, 하루 한도를 비롯해 전체를 훑는 질의. 새 설치의 기본 ID.
- **파일:** 새 `apps/server/src/orgs.ts`, `app.ts`, `wiring.ts`, `realtime/socket.ts`, `realtime/events.ts`, `modules/runs/store.ts`, `modules/ops/`, `modules/presence/hub.ts`, `modules/automations/scheduler.ts`, `modules/push/`
- **위험:** 빈 룸 목록으로 보내면 Socket.IO 는 모두에게 보낸다. 지금 있는 방어를 옮기며 잃지 않는다.
- **검증:** 시험에서 워크스페이스 둘을 넣고, 한쪽의 런이 다른 쪽의 한도와 화면 이벤트에 닿지 않는지 본다. 서버 전체로 보내는 `io.emit` 이 허용 목록 밖에 없다.

#### 5. 새 주소, 웹, 데스크톱 앱

- **하는 일:** 「새 주소와 옛 주소」. 웹이 새 주소를 쓴다. 첨부 링크만 옛 주소다. 데스크톱 앱이 두 첨부 주소를 알아본다.
- **파일:** `apps/server/src/modules/*/routes.ts` 와 `*.routes.ts`, 새 `http/org-scope.ts`, `http/problem.ts`, `apps/web/src/api/http.ts`, `features/setup/mutations.ts`, `features/attachments/upload.ts`, `apps/web/src/realtime/wire.ts`, `packages/shared/src/wire/`, `apps/desktop/src-tauri/src/window.rs`, 새 `apps/server/test/orgs.test.ts`
- **위험:** 정적 주소와 `:id` 의 순서, 본문을 받기 전의 검사(`onRequest`)가 앞부분을 바꾸며 달라지는 것.
- **검증:** 라우트를 모두 뽑아 새 주소가 116개이고 옛 주소와 짝이 맞는지 본다. 하나씩 `other` 로 불러 404, 로그인 없이 불러 401. 두 주소의 성공 본문이 같다. 화면 컴포넌트는 고친 것이 없다.

**여기까지가 0.2.0 이다.**

#### 0.2.0 의 결과

계획과 다르게 한 것이다.

- **주소는 한 번만 등록한다.** 상대 주소로 두 번 붙이지 않고, 새 주소로 등록하면 훅이 옛 주소에도 건다. 라우트가 쥔 레이트리밋이 둘로 갈리지 않는다.
- **비동기 전환은 넷이 아니라 모듈마다 커밋했다.** 「끼어들 수 없는 구간」 을 `db.section` 하나로 적었다. PostgreSQL 에서는 이 자리가 트랜잭션과 잠금이 된다.
- **프록시에 고칠 것이 하나 있다.** 러너 둘러보기의 접근 로그를 `/api/v1/runners/` 로 꺼 둔 서버는 새 주소도 꺼야 한다. 다른 프록시 설정은 그대로다.

돌려 확인한 것이다.

- npm 의 러너 0.19.0 과 플러그인 0.2.0 이 그대로 붙어 글, 파일, 이미지, 승인까지 된다(21개). 데스크톱 앱 0.1.0 은 부르는 주소와 답의 모양만 보았고 앱을 띄우지는 않았다.
- 같은 자료로 옛 판(`950275d5`), 새 판, 옛 판을 차례로 띄웠다. 로그인과 푸시 키가 이어지고, 새 판에서 만든 채널이 되돌린 옛 판에서 보인다.
- 빌드한 웹을 브라우저로 열어 조직의 것은 모두 새 주소로, 첨부 링크만 옛 주소로 부르는 것을 보았다.

### 0.3.0: PostgreSQL

#### 6. 스키마와 마이그레이션

- **하는 일:** `schema.pg.ts`, `drizzle-pg/`, `migrate`, `migrate status`, `grant-app-login`, 검색 함수, 시험용 DB(본을 하나 만들어 복제한다).
- **파일:** `apps/server/src/db/schema.pg.ts`, `db/migrate.ts`, `drizzle-pg/`, `drizzle.config.ts`(`schemaFilter: ["public"]`), `test/global-setup.ts`, `test/migrate.test.ts`, `test/isolation.test.ts`, `.github/workflows/ci.yml`
- **위험:** 시험에 Docker 가 필요해지고 시간이 는다. 첫 `migrate` 의 로그인이 DB 모드를 굳힌다. Drizzle 은 시각이 앞선 새 마이그레이션 파일을 말없이 건너뛴다.
- **검증:** 「격리」 의 시험. `roles` 와 `single` 에서 모두 된다. 검색 함수가 조직을 넘지 않고, 실행 계획에 색인이 나온다.

#### 7. SQLite 옮기기

- **하는 일:** 「SQLite 옮기기」. `sqlite check`.
- **파일:** 새 `apps/server/src/sqlite-import/`(옛 스키마와 `drizzle/` 을 여기로 옮긴다), `cli.ts`, 새 `test/sqlite-import.test.ts`
- **위험:** 오류 없이 조금 다르게 옮겨지는 것. 시각, NULL 과 빈 글자, 큰 정수, JSON.
- **검증:** 표본의 모든 테이블이 같다. 한 줄을 일부러 바꾸면 실패하고 PostgreSQL 이 비어 있다. 원본 파일의 해시가 그대로다. 도중에 끊고 다시 돌려도 된다. 「SQLite 옮기기」 의 세 경우가 표대로다. 표본을 부풀려 걸리는 시간을 잰다.

**6, 7단계의 결과.** 계획과 다르게 한 것이다.

- **옮길 테이블과 열은 두 스키마에서 뽑는다.** 손으로 적은 목록이 없어 새 열을 빠뜨릴 수 없고, 모르는 테이블이나 열이 있으면 옮기지 않고 멈춘다.
- 견주기는 줄 수와 내용의 해시다. JSON 은 열쇠의 순서만 무시한다(`jsonb` 가 바꾼다). 짝 없는 서로게이트도 NUL 처럼 U+FFFD 로 바꾸고 몇 개인지 알린다.
- 검색은 `ILIKE` 대신 소문자로 바꾼 글을 색인하고 `LIKE` 로 찾는다. DB 의 로캘이 C 여도 영문 밖의 대소문자를 같게 본다.
- 도구는 `apps/server/drizzle/`(옛 마이그레이션)과 `db/client.ts` 를 아직 서버와 함께 쓴다. 8단계에서 `sqlite-import/` 로 옮긴다.
- 파일이 새 폴더에 모두 있는지 보는 것과 비밀값의 암호화는 9단계에서 옮기기에 더한다. **그때까지는 이 도구만으로 0.3.0 을 낼 수 없다.**
- 270MB(글 10만, 실행 이벤트 30만)를 51초에 옮겼다. 도구의 메모리는 550MB 까지 올랐다.

#### 8. 서버를 PostgreSQL 로

- **하는 일:** `run` 의 속을 `withTenant` 로. SQLite 문법의 `sql` 을 고친다. 줄 잠금, 검색, Better Auth 의 DB, 토큰으로 조직 찾기, 한 프로세스 잠금.
- **파일:** `apps/server/src/org.ts`, 새 `system.ts`, `server-lock.ts`, `src/db/client.ts`, `src/auth/index.ts`, `modules/search/service.ts`, `modules/ops/summary.ts`, `modules/reads/store.ts`, `modules/reactions/service.ts`, `modules/attachments/list.ts`, `modules/conversations/service.ts`, `modules/messages/service.ts`, `modules/runs/store.ts`, 그 밖에 `schema.sqlite` 를 가져오는 파일, `apps/server/test/`
- **위험:** 3단계에서는 한 줄로 서던 `run` 이 이제 함께 돈다. 교착과 겹침이 여기서 드러난다. 스트리밍 이벤트마다 왕복이 는다.
- **검증:** 지금의 시험이 앱 로그인으로 모두 통과한다. 3단계의 겹침 시험을 PostgreSQL 에서 되풀이한다. 도는 런이 여럿일 때 이벤트의 지연을 0.2.0 과 견준다. DB 를 끊었다 이어도 런이 열린 채 남지 않는다. 두 번째 서버는 뜨지 않는다.

**8단계의 결과.** 계획과 다르게 한 것이다.

- 줄 잠금은 두지 않았다. 까닭은 「동기에서 비동기로」 에 있다. 겹침 시험은 PostgreSQL 에서도 그대로 통과한다.
- `run` 은 `db.section` 이 되었다. core 의 `withTenant` 를 거치고, 이 앱은 역할과 `app.org_id` 를 직접 정하지 않는다.
- **`served_at` 은 서버가 무엇이든 쓰기 전에 적는다.** 순서가 뒤집히면 시험이 떨어진다.
- 옛 워크스페이스 ID 는 `org_id` 말고 어디에도 없다. 0.1.0 의 표본을 옮긴 뒤 모든 테이블의 모든 열에서 찾아 0건이다. 첨부와 S3 의 열쇠는 내용의 해시이고, Gateway 의 폴더는 Gateway 의 ID 다. 웹, 데스크톱 앱, 러너, 플러그인은 이 ID 를 저장하거나 열쇠로 쓰지 않는다. 사람이 글에 직접 적은 ID 만 옛 값으로 남는다.

0.2.0 과 견준 속도다. 같은 컴퓨터에서 이어 쟀고, DB 는 가상 머신 안에 있다(왕복 0.25~0.4ms).

| 하는 일 | 0.2.0 | 0.3.0 |
| --- | --- | --- |
| 글 보내기 | 2.0ms | 18ms |
| 글 목록 50개 | 1.1ms | 8.0ms |
| 검색(글 2,450개) | 0.4~0.6ms | 3.4~6.2ms |
| 실행 이벤트 하나 저장 | 0.13ms | 2.5ms |

글 하나에 문장이 59개, 이벤트 하나에 10개 나간다. 시간은 거의 왕복의 수다. **한 조직에서 이벤트를 초당 400개쯤 저장한다.** 여러 실행이 함께 빠르게 흘러 이것을 넘으면 화면의 글이 늦어진다. 그때는 이벤트를 몇 개씩 묶어 저장하는 것이 먼저다.

#### 9. 파일과 비밀값

- **하는 일:** 「조직 폴더와 한 프로세스」, 「비밀값」.
- **파일:** `modules/attachments/`, `modules/profile/avatars.ts`, `avatar-routes.ts`, `modules/gateways/service.ts`, `modules/agents/service.ts`, `packages/openclaw-adapter/src/`(신원 폴더의 자리), 새 `db/relocate-files.ts`, 새 `db/secrets.ts`
- **위험:** 첨부 정리가 새 폴더를 「아무도 안 쓰는 파일」 로 보고 지우는 것. 신원 폴더를 못 찾으면 Gateway 마다 다시 페어링해야 한다.
- **검증:** 표본의 파일이 모두 새 자리에서 읽힌다. 옮긴 직후 정리를 돌려도 지운 것이 0이다. 0.2.0 으로 되돌린 서버의 정리도 새 폴더를 건드리지 않는다. DB 덤프에 토큰의 원문이 없다. 다시 페어링하지 않는다.

**9단계의 결과.** 계획과 다르게 한 것이다.

- **비밀값은 열의 형이 잠그고 푼다.** 부르는 쪽이 빠뜨릴 수 없다. 키를 잃어도 서버는 뜬다. 못 푸는 값은 빈 글자로 읽고 부팅 로그에 수를 남긴다. 다시 넣거나 키를 되찾으면 된다.
- 새 키를 앞에 더하면(`새:…,옛:…`) 부팅 때 모두 다시 잠근다. 그 뒤에 옛 키를 뺀다.
- **파일은 DB 의 옮기기를 확정하기 전에 잇는다.** 파일에서 실패하면 DB 도 되돌아간다. 원본에도 없던 파일은 멈추지 않고 알린다.
- 아바타의 주소는 DB 에서 바꾸지 않았다. 지금의 주소가 0.3.x 에서 그대로 열리고, 바꾸면 옮긴 내용을 원본과 견줄 수 없다.
- `sqlite check` 는 새 변수를 하나도 채우지 않아도 돈다. 옛 서버가 도는 동안 미리 볼 수 있다.
- 사본은 임시 폴더에 만든다. 자료 381MB 에 임시 자리 363MB, 메모리 340MB, 5초가 들었다. **SQLite 크기의 두 배에 100MB 를 더한 자리가 없으면 시작하기 전에 멈춘다.** 첨부를 복사해야 할 때도 먼저 자리를 본다.

#### 10. 백업과 복원

- **하는 일:** `backup` 서비스와 복원 절차. 옛 명령은 이유를 말하고 실패한다.
- **파일:** `apps/server/src/backup.ts`, `backup-main.ts`, `test/backup.test.ts`, `docs/guides/docker-deploy.md`
- **위험:** 덤프는 역할을 담지 않는다. 역할을 먼저 만들지 않으면 복원이 실패한다.
- **검증:** 빈 볼륨에 복원해 표본과 같은지 본다. 문서의 명령을 그대로 친다.

#### 11. 이미지, compose, 문서

- **하는 일:** 「이미지와 compose」. 새 `docs/guides/tenancy.md`. 사용자 문서의 영어판과 한국어판, `README`, `.ruler/AGENTS.md`.
- **파일:** `Dockerfile`, `compose.yaml`, `.env.example`, `scripts/check-deploy.sh`, `apps/server/scripts/`, `.github/workflows/ci.yml`, `docs/`, `README.md`, `README.ko.md`
- **위험:** 서버에만 있는 override 와 어긋나는 것.
- **검증:** 0.2.0 으로 띄운 표본에 새 compose 를 올리고, 되돌리고, 다시 올린다. 이때 `docs/guides/docker-deploy.md` 의 override 조각을 그대로 쓴다. 비밀번호에 `@`, `/`, `:`, `$` 가 있어도 된다. 옛 `app` 이 글을 쓰는 동안 올려 본다. npm 의 러너와 플러그인이 다시 붙어 런을 끝낸다.

**10, 11단계의 결과.** 계획과 다르게 한 것이다.

- **백업과 복원은 `compose.yaml` 안의 셸 스크립트 하나다.** `postgres:17` 이미지로 돌아 서버와 같은 판의 `pg_dump` 를 쓴다. 손으로 하는 명령은 `docker compose run --rm backup now` 다. `now` 없이 도는 것은 배포가 마이그레이션 앞에서 남기는 백업이고 최근 셋만 둔다.
- **복원은 지금 DB 를 지우지 않는다.** 새 DB 에 다 넣은 뒤 이름을 바꾸고, 쓰던 것은 다른 이름으로 남긴다.
- `MIGRATE_ON_START` 는 받지 않는다. 서버의 로그인은 권한이 좁아 마이그레이션을 할 수 없다.
- 번들이 core 의 SQL 을 함께 담는다(`dist/core-migrations/`).

돌려 확인한 것이다.

- 0.1.0 의 자료가 든 볼륨에 새 compose 를 올려 41개를 확인했다(`scripts/check-deploy.sh proxy`). 옮긴 채널이 보이고, 떠 있는 채로 백업되고, `docs/guides/docker-deploy.md` 의 override 조각이 그대로 맞는다. 비밀번호에 `@/:#$` 를 넣었다.
- 백업한 DB 를 망가뜨린 뒤 되돌리고, 역할도 DB 도 없는 새 서버에도 되돌렸다. 덤프가 글자까지 같다(`scripts/test/backup.test.sh`). 덤프에 토큰의 원문이 없다.
- npm 의 러너 0.19.0 과 플러그인 0.2.0 이 옮긴 자료 위에서 21개를 모두 통과했다.
- 진짜 이미지로 0.2.0 → 0.3.0 → 0.2.0 → 0.3.0 을 했다. 로그인이 이어지고, 옛 서버가 내려가기 직전까지 쓴 것도 모두 옮겨졌다. 되돌리면 옮기기 직전의 모습으로 뜨고, 다시 올리면 `migrate` 가 어느 쪽을 남길지 묻고 멈춘다. 서버의 override 파일은 고치지 않았다.
- **Compose(5.8.1)는 옛 `app` 을 먼저 내린다.** 그래서 `migrate` 가 실패하면 서버는 멈춘 채다. 미리 보는 `sqlite check` 가 안내의 첫 걸음인 까닭이다.

**여기까지가 0.3.0 이다.**

### 1.0.0

옛 주소, SQLite 를 읽는 코드와 `better-sqlite3`, 옛 환경 변수의 안내, 아바타의 옛 주소를 지운다. 옛 주소를 부르는 개발 스크립트(`wire-cli`, `compat-loop`, `check-deploy.sh`)와 문서의 주소도 함께 바꾼다. `/runner`, `/bridge`, `/hooks`, `/mcp`, 로그인, 설치 파일의 주소는 남는다. 두 첨부 주소를 아는 데스크톱 판이 나간 뒤에 낸다. 0.1.x 와 0.2.x 는 0.3.x 를 거쳐 올린다.

## 운영 중인 자료를 올리고 되돌리기

운영 서버와 DB 에는 접근하지 않았다. 아래는 저장소의 compose 와 배포 문서에서 나온 것이다. 실제 적용은 주인이 한다.

### 0.2.0

1. 지금의 백업 명령으로 백업을 남기고 Stack 의 Environment 를 다른 곳에 적어 둔다.
2. Environment 에서 이름을 바꾼다. 대개 `APP_ORIGIN` → `PUBLIC_URL`, `BETTER_AUTH_SECRET` → `AUTH_SECRET`, `VAPID_SUBJECT` → `DODOK_VAPID_SUBJECT` 셋이다. 값은 그대로 쓴다. `TRUST_PROXY=false` 라면 비운다.
3. 프록시에서 `/api/v1/runners/` 의 접근 로그를 꺼 두었으면 `/api/v1/orgs/default/runners/` 도 끈다.
4. Deploy 한다. 이름을 빠뜨리면 바꿀 이름을 모두 말하고 멈춘다.
5. 로그인이 그대로인지, 러너와 플러그인이 다시 붙었는지, 멘션에 답이 오는지 본다.

**되돌리기:** 옛 커밋을 가리키게 하고 Environment 를 1번에서 적어 둔 것으로 되돌린 뒤 Deploy 한다. 스키마를 바꾸지 않으므로 DB 는 그대로 쓴다. 잃는 것이 없다.

### 0.3.0

1. 0.2.0 을 며칠 써서 문제가 없는지 본다.
2. Environment 에 `POSTGRES_PASSWORD` 와 `SECRET_ENCRYPTION_KEYS` 를 더한다. 둘 다 Komodo 의 Secret 으로 둔다. 암호화 키는 다른 곳에도 보관한다.
3. **Stack 을 멈추고** 백업한다. 멈추지 않아도 자료를 잃지는 않지만, 그사이 글이 오면 Deploy 를 한 번 더 해야 한다.
4. Deploy 한다. `migrate` 가 옮기고 견준 뒤 `app` 이 뜬다.
5. `migrate` 로그의 표, 첨부와 사진, 검색, 러너와 Gateway 의 연결(다시 페어링하지 않는다), 멘션의 답을 **그날 확인한다.**
6. 백업을 부르던 cron 을 새 명령으로 바꾼다. 바꾸지 않으면 그날부터 실패한다.

**되돌리기:** 0.2.0 의 커밋을 가리키게 하고 Deploy 한다. 더한 환경 변수는 있어도 된다. 옛 SQLite 와 폴더가 제자리에 있어 **옮기기 직전의 상태로 뜬다. 그 뒤에 주고받은 대화는 0.2.0 에서 보이지 않는다.** PostgreSQL 볼륨은 지우지 않고 남긴다.

`migrate` 가 실패하면 `app` 은 새로 뜨지 않는다. PostgreSQL 에 반만 옮겨진 것이 없고 옛 파일도 그대로다.

### Komodo 에서 바꿀 것

| 할 일 | 언제 | 하지 않으면 |
| --- | --- | --- |
| Webhook 과 자동 갱신이 꺼져 있는지 본다 | 0.2.0 의 1단계를 병합하기 전 | 준비하기 전에 배포가 돈다 |
| Environment 의 이름을 바꾼다 | 0.2.0 | 서버가 바꿀 이름을 말하고 뜨지 않는다 |
| 비밀 둘을 Secret 으로 더한다 | 0.3.0 | compose 가 시작하지 않는다 |
| `ignore_services` 에 `backup`, `migrate`, `grant` 를 넣는다 | 0.3.0 | 할 일을 마친 컨테이너 때문에 Stack 이 비정상으로 보일 수 있다 |
| Stack 의 이름을 바꾸지 않는다 | 늘 | 볼륨 이름이 달라져 빈 DB 로 뜬다 |

override 파일, 포트, 러너와 플러그인의 설정은 고칠 것이 없다. 프록시는 러너 둘러보기의 접근 로그를 꺼 둔 경우만 새 주소를 더한다.

## 주인이 정할 것

### 답이 있어야 시작할 수 있는 것

**1. PostgreSQL 로 옮길까? 추천은 예다. → 옮기기로 정했다.** 6단계부터 이 답이 필요하다. 0~2, 4, 5단계는 기다리지 않는다. 3단계의 비동기 전환은 「예」 를 전제하므로 그 앞에서 답을 받는 것이 좋다.

- 옮기면: 다른 조직의 대화가 섞이지 않게 DB 가 막는다. 대신 서버의 거의 모든 질의를 고치고, 컨테이너가 하나 더 떠 있고, 백업 방법이 바뀐다.
- 남기면: 직접 쓰는 서버는 달라지는 것이 없다. SaaS 로 열기 전에 결국 같은 일을 하거나, 격리를 코드로만 지켜야 한다.

### 추천대로 가면 기다리지 않아도 되는 것

**2. 0.3.0 에서 0.2.0 으로 되돌리면 옮긴 뒤의 대화를 옛 서버에서 볼 수 없는 것을 받아들일까? 추천은 예다.** 0.3.0 을 배포하기 전까지만 답하면 된다. 되옮기는 도구를 만들면 잃지 않지만 옮기는 도구만큼의 코드가 한 번의 사고를 위해 더 든다. 대신 옮긴 날에 확인을 끝낸다.

릴리스와 태그는 그때마다 따로 묻는다.

## sillplate 에 필요한 것

막힌 것은 없다. 앞의 것이 급하다.

| # | 필요한 것 | 까닭 | 그때까지의 길 |
| --- | --- | --- | --- |
| 1 | RLS 가 걸린 테이블에서 글자를 찾는 방법과 그 문서 | `ILIKE` 와 trigram 색인이 RLS 아래에서 말없이 느려진다. 검색이 있는 서비스마다 부딪힌다 | 조직을 스스로 확인하는 함수를 마이그레이션에 둔다 |
| 2 | Kysely 가 아닌 도구도 쓰는 `withTenant`, `withSystem` | ERDD 에 이어 두 번째로 같은 연결 코드를 복사한다 | ERDD 의 `tenant.ts` 를 가져온다 |
| 3 | 조직을 모르는 토큰에서 조직을 찾는 규칙 | 해시만 들고 오는 러너, 웹훅, 개인 토큰이 있다. ADR-0002 는 「토큰에 묶인 조직」 만 말한다 | `system.ts` 의 함수 하나 |
| 4 | 한 프로세스만 돌게 하는 잠금 | mintage-stamp 도 요구했다 | 직접 잡는다 |
| 5 | 앱 로그인을 만들고 권한을 주는 명령과 compose 본보기 | 네 저장소가 같은 것을 만든다 | 직접 만든다 |
| 6 | 502, 504, 507 과 「조직이 스스로 정한 상한」 의 공통 `code` | ADR-0006 의 표에 없다 | `unavailable`, `rate_limited` 와 `reason` |
| 7 | 실시간 채널의 도우미(`authorizeChannel`) | ADR-0002 가 말하지만 아직 없다 | 룸 이름의 규칙만 먼저 맞춘다 |

## 범위 밖으로 남는 일

sillplate 의 인증과 조직이 나온 뒤에 한다.

- 로그인을 core 로 옮기기, `INITIAL_ADMIN_*`, 멤버와 초대와 개인 토큰을 core 의 것으로 바꾸기.
- 조직을 여럿 만드는 일: 서비스 묶음을 올리고 내리기, 웹 주소와 오프라인 사본에 조직 넣기, 서버의 운영 사건을 조직의 것과 나누기.
- `registerTenantData` 의 내보내기, 가져오기, 삭제, 사용량.
- 서버를 여러 대로 늘리기. 런 대기열과 소켓이 메모리에 있다.

## 순서가 얽히는 다른 일

- **화면 시안과 `@develma/ui` 전환:** 이 계획은 화면 컴포넌트를 고치지 않는다. 웹에서 고치는 것은 주소를 만드는 파일 몇 개다(5단계).
- **현황판:** 0.3.0 뒤. 「현황판이 따를 것」 을 설계에 먼저 반영한다.
- **러너 0.20.0:** 저장소의 판이 npm 보다 하나 앞서 있다. 0.2.0 과 상관없이 내도 된다. 이 계획의 시험은 npm 에 있는 판으로 한다.

## 확인한 것과 추정한 것

**읽고 확인했다**

- 스키마와 마이그레이션, 설정, 앱의 조립, 검색, 백업, 첨부 저장소, 아바타, 토큰, 실시간의 룸, 러너 규약, 데스크톱 앱이 부르는 주소, 배포 문서와 compose.
- 라우트는 소스에서 뽑아 세고 하나씩 묶음에 넣었다. 질의, 트랜잭션, 시험의 수는 글자로 찾아 센 것이라 몇 개쯤 다를 수 있다.
- npm 의 러너와 플러그인 버전, GitHub 릴리스의 데스크톱 앱 버전.
- sillplate 의 ADR 0002, 0004, 0005, 0006, 0010, `db` 와 `http` 와 `config` 의 소스, 릴리스 보고, 지침 서버의 조직 데이터 규칙. ERDD 의 `tenant.ts` 와 그 시험 결과.

**작게 돌려 확인했다**

- PostgreSQL 17 의 공식 이미지에서: `pg_trgm` 이 한글의 trigram 을 만드는 것, RLS 아래의 `ILIKE` 가 색인을 글자에 쓰지 못하는 것, `app_system` 소유의 함수로 색인을 쓰면서 조직이 갈리는 것, 조직 없이 부르면 0건인 것. ADR 의 정책을 흉내 낸 표 하나로 쟀고 `@sillplate/db` 를 얹지는 않았다.
- better-sqlite3 와 Drizzle 0.45.2 에서: `await` 한 질의가 도는 것, `transaction()` 이 비동기 함수를 거절하는 것, 줄을 세운 `BEGIN` 과 `COMMIT` 에서 50개를 겹쳐 불러도 값이 맞고 던지면 되돌아가는 것.

**추정이다. 해당 단계에서 확인한다**

- 옮기는 데 걸리는 시간과 운영 자료의 크기(7단계).
- 검색 순위가 0.2.x 와 얼마나 다른지. 같은 식(bm25)이지만 낱말의 드문 정도를 모두 같게 본다. 검색어가 하나면 차이가 거의 없고, 에이전트 별칭처럼 여러 낱말을 함께 찾을 때 순서가 조금 다를 수 있다. 진짜 자료로 견주지는 않았다.
- 러너 0.19.0 보다 오래된 판이 붙는 범위. 지금 서버가 받는 것을 그대로 받는다는 것이 목표이고, 판마다 돌려 보지는 않는다(0단계).
- 운영 서버의 override, 프록시, Environment, 백업의 cron 이 배포 문서와 같은 모양인지.
