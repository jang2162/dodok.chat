# 서버 환경 변수

<!-- 만들어진 파일이다. apps/server/src/config.ts 를 고치고 pnpm -F @dodok/server config:docs 를 돌린다 -->

서버가 읽는 변수 전부다. 배포할 때 무엇을 채우는지와 옛 이름은 [배포 문서](docker-deploy.md)에 있다.

- 비밀인 변수는 `<이름>_FILE` 로 파일 경로를 줄 수 있다. 둘 다 주면 시작하지 않는다.
- 빈 값(`KEY=`)은 없는 것으로 본다.
- 지금 값은 `docker compose exec app dodok-server config check` 가 비밀을 가려 보여 준다.
- 「공개」 는 로그인 없이 부르는 `GET /api/config` 에 나가는 이름이다.

| 변수 | 필수 | 기본값 | 시크릿 | 공개 | 설명 |
| --- | --- | --- | --- | --- | --- |
| `DEPLOYMENT_MODE` | 아니오 | `selfhost` | 아니오 | `deploymentMode` | 배포 형태(selfhost 또는 cloud). 실행 중에 바뀌지 않는다. |
| `PUBLIC_URL` | 예 | - | 아니오 | `publicUrl` | 외부에서 접속하는 주소. 링크·쿠키·OIDC 콜백·웹훅 생성에 쓴다. |
| `HOST` | 아니오 | `127.0.0.1` (cloud: 0.0.0.0) | 아니오 | 아니오 | 서버가 바인딩할 주소. |
| `PORT` | 아니오 | `3000` | 아니오 | 아니오 | 서버가 듣는 포트(1~65535). |
| `LOG_LEVEL` | 아니오 | `info` | 아니오 | 아니오 | 로그 수준(fatal, error, warn, info, debug, trace). |
| `DATABASE_URL` | 예 | - | 예 | 아니오 | PostgreSQL 접속 URL. 비밀번호를 담는다. |
| `DATABASE_POOL_MAX` | 아니오 | `10` | 아니오 | 아니오 | DB 연결 풀의 최대 연결 수. |
| `MIGRATE_ON_START` | 아니오 | `false` | 아니오 | 아니오 | true면 시작할 때 마이그레이션을 먼저 실행한다. 기본은 별도 migrate 단계. |
| `SECRET_ENCRYPTION_KEYS` | 예 | - | 예 | 아니오 | DB에 저장하는 비밀값을 암호화하는 키 목록(`id:base64 32바이트`, 쉼표 구분, 첫 키로 암호화). 키 만들기: `echo "k1:$(openssl rand -base64 32)"` |
| `TRUST_PROXY` | 아니오 | - | 아니오 | 아니오 | 믿는 리버스 프록시의 IP·CIDR(쉼표 목록, 프록시 하나면 `/32`). 비우거나 `false` 면 아무도 믿지 않는다. `true` 와 대역 이름은 받지 않는다. |
| `AUTH_SECRET` | 예 | - | 예 | 아니오 | 세션 서명 비밀(32자 이상). |
| `LOCAL_AUTH_TOKEN` | 예 | - | 예 | 아니오 | 로그인 토큰이자 owner 의 비밀번호(16자 이상). 바꾸면 기존 세션이 끊긴다. |
| `OWNER_HANDLE` | 아니오 | `owner` | 아니오 | 아니오 | owner 의 핸들. |
| `DODOK_WORKSPACE_NAME` | 아니오 | `dodok` | 아니오 | 아니오 | 처음 뜰 때 만드는 워크스페이스의 이름. |
| `DODOK_BRIDGE_URL` | 아니오 | - | 아니오 | 아니오 | 플러그인이 붙을 공개 주소. 비우면 `PUBLIC_URL` 에서 만든다(`https:` → `wss:`, `/bridge`). |
| `DODOK_DATA_DIR` | 아니오 | `./data` | 아니오 | 아니오 | 첨부·Gateway 신원을 두는 폴더. 이미지는 `/data` 로 고정한다. |
| `DODOK_DB_PATH` | 아니오 | - | 아니오 | 아니오 | 0.3.0 앞의 SQLite 파일. `migrate` 가 여기서 가져온다. 비우면 `<DODOK_DATA_DIR>/dodok.sqlite`. |
| `DODOK_ATTACHMENTS_DIR` | 아니오 | - | 아니오 | 아니오 | 첨부를 다른 디스크에 둘 때 그 폴더. 비우면 `DODOK_DATA_DIR`. 첨부는 이 아래 `orgs/<조직>/attachments` 에 쌓인다. `STORAGE_DRIVER=fs` 에서만 쓴다. |
| `STORAGE_DRIVER` | 아니오 | `fs` | 아니오 | 아니오 | 첨부를 두는 곳. `s3` 면 아래 `S3_*` 의 버킷이다. 바꿔도 이미 있는 첨부는 옮기지 않는다. |
| `S3_ENDPOINT` | 아니오 | - | 아니오 | 아니오 | S3 호환 저장소의 주소. 비우면 AWS. |
| `S3_REGION` | 아니오 | - | 아니오 | 아니오 | 리전. `STORAGE_DRIVER=s3` 면 필수. |
| `S3_BUCKET` | 아니오 | - | 아니오 | 아니오 | 버킷. `STORAGE_DRIVER=s3` 면 필수. |
| `S3_ACCESS_KEY_ID` | 아니오 | - | 예 | 아니오 | 접근 키 ID. `STORAGE_DRIVER=s3` 면 필수. |
| `S3_SECRET_ACCESS_KEY` | 아니오 | - | 예 | 아니오 | 접근 키 시크릿. `STORAGE_DRIVER=s3` 면 필수. |
| `S3_FORCE_PATH_STYLE` | 아니오 | `false` | 아니오 | 아니오 | `true` 면 `http://주소/버킷/키` 꼴로 부른다. MinIO 는 보통 `true`. |
| `DODOK_S3_PREFIX` | 아니오 | - | 아니오 | 아니오 | 버킷을 나눠 쓸 때 객체 키 앞에 붙는 글자. |
| `DODOK_VAPID_SUBJECT` | 아니오 | `mailto:dodok@localhost` | 아니오 | 아니오 | 푸시 서비스가 연락할 주소(`mailto:` 또는 `https://`). 기본값은 개발용이고 Apple 이 거부한다. |
| `DODOK_VAPID_PUBLIC_KEY` | 아니오 | - | 아니오 | 아니오 | 웹 푸시 공개 키. 비밀 키와 함께 있어야 쓴다. 비우면 데이터 폴더의 `vapid.json`(없으면 만든다). |
| `DODOK_VAPID_PRIVATE_KEY` | 아니오 | - | 예 | 아니오 | 웹 푸시 비밀 키. |
| `DODOK_APNS_KEY_PATH` | 아니오 | - | 아니오 | 아니오 | iOS 앱 푸시 인증 키(`.p8`)의 경로. 비우면 데이터 폴더의 `apns/key.p8`. |
| `DODOK_APNS_KEY_ID` | 아니오 | - | 아니오 | 아니오 | 그 키의 ID. |
| `DODOK_APNS_TEAM_ID` | 아니오 | - | 아니오 | 아니오 | Apple 팀 ID. |
| `DODOK_FCM_SERVICE_ACCOUNT_PATH` | 아니오 | - | 아니오 | 아니오 | Android 앱 푸시 서비스 계정 JSON 의 경로. 비우면 데이터 폴더의 `fcm/service-account.json`. |
| `DODOK_MIGRATIONS_DIR` | 아니오 | - | 아니오 | 아니오 | PostgreSQL 마이그레이션 폴더. 이미지가 `/app/drizzle-pg` 로 고정한다. |
| `DODOK_SQLITE_MIGRATIONS_DIR` | 아니오 | - | 아니오 | 아니오 | 0.3.0 앞의 SQLite 마이그레이션 폴더. 옛 자료를 옮길 때 쓴다. 이미지가 `/app/drizzle` 로 고정한다. |
| `DODOK_PLUGIN_DIR` | 아니오 | - | 아니오 | 아니오 | 내려 줄 플러그인 파일의 폴더. 이미지가 `/app/plugin` 으로 고정한다. |
| `DODOK_RUNNER_DIR` | 아니오 | - | 아니오 | 아니오 | 내려 줄 러너 파일의 폴더. 이미지가 `/app/runner` 로 고정한다. |
| `DODOK_WEB_DIR` | 아니오 | - | 아니오 | 아니오 | 빌드된 웹의 폴더. 이미지가 `/app/web` 으로 고정한다. 없으면 웹을 내지 않는다. |
| `DODOK_BUILD_ID` | 아니오 | - | 아니오 | 아니오 | 운영 화면에 보일 빌드 표시. 비우면 이미지가 품은 해시. |
| `DODOK_OPENCLAW_FRAME_DUMP_PATH` | 아니오 | - | 아니오 | 아니오 | 진단용. 받은 Gateway 프레임을 본문까지 `<경로>.<Gateway id>` 에 쌓는다. |
| `DODOK_APNS_HOST` | 아니오 | - | 아니오 | 아니오 | 가짜 APNs 의 호스트[:포트]. 시험과 개발에서만 쓴다. |
| `DODOK_APNS_CA_PATH` | 아니오 | - | 아니오 | 아니오 | 가짜 APNs 의 인증서(PEM). 시험과 개발에서만 쓴다. |
| `DODOK_FCM_HOST` | 아니오 | - | 아니오 | 아니오 | 가짜 FCM 의 주소. 시험과 개발에서만 쓴다. |
| `DODOK_FCM_TOKEN_URI` | 아니오 | - | 아니오 | 아니오 | 가짜 FCM 의 토큰 주소. 시험과 개발에서만 쓴다. |
