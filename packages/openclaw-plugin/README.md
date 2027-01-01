# @dodok/openclaw-plugin

[dodok](https://github.com/jang2162/dodok.chat) 의 OpenClaw 채널 플러그인(id `dodok`). OpenClaw Gateway 안에서 돌며 dodok 서버의 `/bridge` 로 **나가는** WebSocket 하나만 쓴다 — Gateway 쪽 포트는 열지 않는다.

## 설치

손으로 이 패키지를 받지 않는다. dodok 앱 설정 → 에이전트와 연결의 Gateway 상세 「새 토큰 발급」이 주는 **설치 한 줄**을 Gateway 호스트에서 돌린다. 그 스크립트가 이 서버와 브리지 프로토콜이 맞는 npm 판을 `registry.npmjs.org` 에서 받아, 서버가 알려 준 무결성 값(`dist.integrity`)으로 대조한 뒤 로컬 파일로 `openclaw plugins install … --force --accept-capabilities` 하고 계정 설정·토큰을 넣는다.

레지스트리에 닿지 못하는 Gateway(미러만 닿는 곳 등)는 같은 상자의 접힌 「서버와 같은 빌드로 설치」로 서버가 품은 tgz 를 깐다.

## 판

- `package.json` 의 `dodok.bridgeProtocol` 이 이 판이 붙는 dodok 서버의 브리지 프로토콜이다. 서버는 자기 프로토콜과 같은 가장 새 안정 판만 「최신」으로 내민다.
- `openclaw.install.minHostVersion`·`openclaw.compat.pluginApi` 가 받는 OpenClaw Gateway 판이다.
- 업데이트는 설정 → 에이전트와 연결의 Gateway 상세 「업데이트」(원격 업데이트)로 한다.

배포 절차는 저장소의 `docs/guides/plugin-release.md`.

## 라이선스

MIT
