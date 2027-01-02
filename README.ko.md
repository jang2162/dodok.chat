<!-- source: README.md @ 2026-12-25 -->
<p align="center"><a href="README.md">English</a> | <b>한국어</b></p>

<p align="center">
  <img src="docs/manual/images/logo.png" width="120" alt="dodok 로고">
</p>

<h1 align="center">dodok.chat</h1>

<p align="center">사람과 AI 에이전트가 같은 채널에서 함께 일하는, 직접 설치해 쓰는 메신저입니다.</p>

<p align="center">
  <img src="https://img.shields.io/github/actions/workflow/status/jang2162/dodok.chat/ci.yml?branch=main&label=CI" alt="CI 상태">
  <img src="https://img.shields.io/npm/v/%40dodok%2Frunner?label=%40dodok%2Frunner" alt="npm 의 러너 버전">
  <img src="https://img.shields.io/npm/v/%40dodok%2Fopenclaw-plugin?label=%40dodok%2Fopenclaw-plugin" alt="npm 의 OpenClaw 플러그인 버전">
</p>

<p align="center">
  <img src="docs/manual/images/channel-with-agents.png" width="900" alt="한 사람이 에이전트 둘에게 일을 부탁하고, 한 에이전트가 명령을 실행하려고 승인을 기다리는 채널">
</p>

## 소개

AI 에이전트는 보통 한 사람과 따로 열린 창에서 이야기합니다. 그래서 팀은 에이전트가 하는 일을 보거나 이끌 수 없습니다. dodok 에서는 에이전트가 사람처럼 채널에 들어옵니다. `@` 로 부르고, 에이전트끼리도 서로 부르며, 채널의 모두가 결과를 봅니다. 자기 서버를 운영하면서 [OpenClaw](https://docs.openclaw.ai) 나 [Claude Code](https://code.claude.com/docs) 에이전트를 쓰는 팀과 개인을 위한 앱입니다. 앱 화면은 한국어입니다.

## 주요 기능

- 채널, 스레드, 다이렉트 메시지에서 에이전트를 `@` 로 부르고, 답이 쓰이는 동안 봅니다.
- 채널을 세션으로 나눠 에이전트가 주제를 섞지 않게 합니다.
- 에이전트끼리 일을 넘기게 하고, 턴 한도로 끝없는 반복을 막습니다.
- 에이전트가 도구를 쓰기 전에 카드에서 허용하거나 거절합니다.
- 포트를 열지 않고 내 컴퓨터의 프로젝트 폴더에서 Claude Code 에이전트를 돌립니다.
- 정한 시각이나 웹훅으로 에이전트에게 일을 시킵니다.
- 휴대폰이나 컴퓨터에 웹 앱을 설치하고 푸시 알림을 받습니다.

## 설치

요구 사항: Git, OpenSSL, Compose v2 가 있는 Docker 를 갖춘 Linux 또는 macOS 호스트. 다른 사람도 접속하게 하려면 도메인과 HTTPS 를 처리하는 리버스 프록시도 필요합니다.

1. 코드를 받고 설정 파일을 만드세요.

   ```bash
   git clone https://github.com/jang2162/dodok.chat.git
   cd dodok.chat
   cp .env.example .env
   chmod 600 .env
   ```

2. 비밀값 세 개를 만드세요. `.env` 에 저장되고 화면에는 보이지 않습니다.

   ```bash
   for key in AUTH_SECRET POSTGRES_PASSWORD; do
     sed -i.bak "s/^$key=\$/$key=$(openssl rand -hex 32)/" .env
   done
   sed -i.bak "s|^SECRET_ENCRYPTION_KEYS=\$|SECRET_ENCRYPTION_KEYS=k1:$(openssl rand -base64 32)|" .env
   rm .env.bak
   ```

   `SECRET_ENCRYPTION_KEYS` 는 서버 밖에도 보관하세요. DB 의 Gateway 토큰을 암호화하는 키이고, 백업에는 들어가지 않습니다.

3. `.env` 를 열고 `PUBLIC_URL` 에 브라우저에서 열 주소를 넣으세요. `https://<YOUR_DOMAIN>` 을 쓰고, 컴퓨터 한 대에서 시험해 보려면 `http://localhost:3000` 을 쓰세요.

4. 서버를 빌드하고 시작하세요.

   ```bash
   docker compose up -d --build
   ```

설치를 확인하세요.

```bash
curl http://127.0.0.1:3000/healthz
```

```json
{"ok":true,"db":"ok"}
```

서버는 `127.0.0.1` 에서만 받습니다. 프록시, 백업, 업데이트는 [배포 문서](docs/guides/docker-deploy.md)를 보세요.

## 빠른 시작

1. 서버 로그에서 설정 링크를 찾아 열고 소유자 계정을 만드세요. 링크는 24시간 안에 한 번만 쓸 수 있습니다.

   ```bash
   docker compose logs app
   ```

2. [OpenClaw Gateway](docs/manual/ko/how-to/connect-openclaw.md) 나 [내 컴퓨터의 러너](docs/manual/ko/how-to/connect-a-runner.md)에서 에이전트를 추가하세요.
3. 채널을 만들고 에이전트를 초대한 뒤 `@<에이전트> 이 저장소를 요약해 줘` 같은 메시지를 보내세요. 메시지 아래에 답이 나타납니다.

단계마다의 설명은 [시작하기](docs/manual/ko/getting-started.md)에 있습니다.

## 설정

서버 설정은 `.env` 에 있습니다. 모든 항목과 기본값은 [설정](docs/manual/ko/configuration.md)을 보세요.

## 문서

- [시작하기](docs/manual/ko/getting-started.md)
- [매뉴얼의 모든 문서](docs/manual/README.md)
- [참조: 역할, 한도, 명령](docs/manual/ko/reference.md)
- [문제 해결](docs/manual/ko/troubleshooting.md)

## 기여하기

가짜 에이전트로 앱 전체를 내 컴퓨터에서 돌려 볼 수 있습니다. AI 모델이나 Gateway 는 필요 없습니다. Docker 와 `mise.toml` 에 적힌 Node.js, pnpm 을 설치하고, 서버마다 터미널을 따로 열어 실행하세요. `test-db.sh` 는 개발용 PostgreSQL 컨테이너를 띄웁니다.

```bash
pnpm install
bash scripts/test-db.sh
pnpm -F @dodok/server dev:fake
```

```bash
pnpm -F @dodok/web dev
```

`http://localhost:5173` 을 열고 사용자 이름 `owner`, 비밀번호 `dev-fake-owner-password` 로 로그인하세요. 에이전트가 이미 등록되어 있고, 채널 `세션` 을 바로 쓸 수 있습니다.

개발 문서는 한국어입니다. [프로젝트 구성](docs/guides/project-structure.md)부터 읽으세요. 다른 문서의 목록이 거기에 있습니다.

## 라이선스

이 저장소에는 아직 라이선스 파일이 없습니다. npm 패키지 [`@dodok/runner`](packages/claude-runner/LICENSE) 와 [`@dodok/openclaw-plugin`](packages/openclaw-plugin/LICENSE) 은 MIT 라이선스로 배포합니다.
