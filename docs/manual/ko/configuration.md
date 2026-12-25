<!-- source: docs/manual/en/configuration.md @ 2026-12-20 -->
# 설정

서버 설정값을 찾아봅니다. dodok 서버를 설치하고 운영하는 사람을 위한 문서입니다.

설정은 저장소 루트의 `.env` 에 있습니다. `docker compose` 가 이 파일을 읽습니다. 바꾼 뒤에는 `docker compose up -d` 를 실행하세요.

OpenClaw Gateway 와 러너의 연결은 여기서 정하지 않습니다. 앱에서 추가하세요: [OpenClaw Gateway 연결하기](how-to/connect-openclaw.md), [러너 연결하기](how-to/connect-a-runner.md).

> [!WARNING]
> `.env` 에는 비밀값이 들어 있습니다. 커밋하지 말고, 읽을 수 있는 사람을 제한하세요(`chmod 600 .env`).

## 필수

하나라도 비어 있으면 `docker compose` 가 빌드하기 전에 멈춥니다.

| 항목 | 타입 | 설명 |
| --- | --- | --- |
| `PUBLIC_URL` | URL | 사람들이 브라우저에서 여는 정확한 주소. 예: `https://chat.example.com`. 끝에 슬래시를 붙이지 않습니다 |
| `LOCAL_AUTH_TOKEN` | 16자 이상의 글자 | 소유자의 로그인 토큰. 바꾸면 소유자가 로그아웃됩니다 |
| `AUTH_SECRET` | 32자 이상의 글자 | 로그인 세션에 서명하는 비밀값 |
| `POSTGRES_PASSWORD` | 글자 | DB 비밀번호. 처음 시작할 때 DB 에 저장되므로, 여기만 바꾸면 서버가 접속하지 못합니다. `$` 나 `#` 이 들어가면 작은따옴표로 감싸세요 |
| `SECRET_ENCRYPTION_KEYS` | `이름:base64`(32바이트) | Gateway 토큰과 MCP 비밀값을 암호화하는 키. 서버 밖에도 보관하세요. 잃으면 그 값들을 다시 넣어야 합니다 |

## 네트워크

| 항목 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `TRUST_PROXY` | 쉼표로 나눈 IP 주소나 CIDR 범위 | 빈 값(아무도 믿지 않음) | 리버스 프록시의 주소. 예: `172.20.0.2/32`. 서버가 프록시 뒤에 있으면 넣으세요. `true` 는 받지 않습니다 |
| `DODOK_HTTP_PORT` | 숫자 | `3000` | 호스트의 포트. `127.0.0.1` 에서만 받습니다 |
| `DODOK_PROXY_NETWORK` | 글자 | 빈 값 | 컨테이너로 도는 프록시와 함께 쓰는 Docker 네트워크 |
| `DODOK_BRIDGE_URL` | URL | `PUBLIC_URL` 을 `wss://` 로 바꾸고 `/bridge` 를 붙인 값 | OpenClaw 플러그인이 접속하는 주소 |

## 워크스페이스

| 항목 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `DODOK_WORKSPACE_NAME` | 글자 | `dodok` | 워크스페이스 이름. 데이터베이스를 처음 만들 때 씁니다 |
| `OWNER_HANDLE` | 2~32자의 글자 | `owner` | 소유자의 핸들 |
| `TZ` | IANA 시간대 | `UTC` | 일일 실행 한도에서 하루가 시작되는 때를 정합니다. 예: `Asia/Seoul` |
| `LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` | `info` | 서버가 남기는 로그의 양 |

## 푸시 알림

| 항목 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `DODOK_VAPID_SUBJECT` | `mailto:` 또는 `https:` URL | `mailto:dodok@localhost` | 실제 연락처. 기본값이면 Apple 기기가 알림을 받지 못합니다 |
| `DODOK_VAPID_PUBLIC_KEY`, `DODOK_VAPID_PRIVATE_KEY` | 글자 | 처음 시작할 때 만듭니다 | 키 쌍. 바꾸면 모든 기기의 구독이 취소됩니다 |

## 파일 저장소

| 항목 | 타입 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `STORAGE_DRIVER` | `fs` 또는 `s3` | `fs` | 첨부 파일을 두는 곳. 바꿔도 이미 있는 파일은 옮기지 않습니다 |
| `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | 글자 | 빈 값 | `s3` 이면 필수입니다 |
| `S3_ENDPOINT` | URL | AWS | 다른 S3 호환 서비스의 주소 |
| `DODOK_S3_PREFIX` | 글자 | 빈 값 | 모든 객체 앞에 붙는 폴더 이름 |
| `S3_FORCE_PATH_STYLE` | `true` 또는 `false` | `false` | MinIO 는 보통 `true` 가 필요합니다 |

`HOST`, `PORT`, `DODOK_DATA_DIR`, `DODOK_DB_PATH`, `DODOK_ATTACHMENTS_DIR` 은 비워 두세요. 앞의 셋은 컨테이너가 정하고, 뒤의 둘은 기본값이어야 데이터가 Docker 볼륨에 남습니다.

## 다음 문서

- [시작하기](getting-started.md)
- [문제 해결](troubleshooting.md)
