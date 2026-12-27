---
load: reference
when: "@sillplate/* 를 들이거나 버전을 올릴 때, 환경 변수나 설정 스키마를 더하거나 고칠 때, 앱의 실행 명령이나 이미지 진입점을 바꿀 때"
---

# 패키지와 설정

## `@sillplate/*` 는 모두 함께 올리고 `@sillplate/config` 가 한 벌인지 본다

```bash
pnpm up --latest "@sillplate/*"
pnpm why @sillplate/config   # 버전이 하나여야 한다
```

- **Why:** 하나만 올려 `@sillplate/config` 가 두 벌이 되면 설정 메타데이터도 두 벌이 된다. 시크릿 가림과 공개 설정이 오류 없이 빠진다. 버전 번호는 패키지마다 달라도 된다.
- **How to apply:** 0.x 라 minor 에서 깨질 수 있다. 올리기 전에 패키지마다 `CHANGELOG.md` 를 읽고, 올린 뒤 `<서비스> migrate status` 로 새 core 마이그레이션이 있는지 본다. pnpm 11 이상은 공개된 지 하루가 안 된 버전을 말없이 건너뛰므로, 갓 나온 것은 `@0.2.0` 처럼 정확한 버전을 적는다.

## 환경 변수는 스키마에 선언하고 `env()` 를 맨 마지막에 씌운다

```ts
MYAPP_TOKEN: env(z.string().optional(), { description: '…', secret: true }), // 맞다
MYAPP_TOKEN: env(z.string(), { description: '…', secret: true }).optional(), // 표시가 사라진다
```

- **Why:** 표시는 스키마 인스턴스에 붙는다. 뒤에 `.default()` 나 `.optional()` 을 더 부르면 새 인스턴스가 되어 `secret` 이 사라지고, `config check` 가 비밀값을 그대로 찍는다.
- **How to apply:**
  - 비밀이면 `secret: true` 다. `public` 을 적은 값은 로그인하지 않은 사람도 `GET /api/config` 로 본다.
  - 앱 코드는 `process.env` 를 읽지 않는다. 화면에는 빌드 시점 변수(`VITE_*`) 대신 `GET /api/config` 로 준다. 같은 이미지가 어느 주소에서든 돌아야 한다.
  - 서비스 변수는 `<서비스>_` 로 시작한다. **이름은 하나만 받는다.** 이름을 바꾸면 `aliases` 로 옛 이름을 함께 받지 말고, 옛 이름이 있으면 새 이름을 알려 주고 뜨지 않게 한다. 조용히 무시하면 기본값으로 뜬다. compose 에도 `${새 이름:-${옛 이름}}` 을 쓰지 않고, 바뀐 이름을 CHANGELOG 와 배포 문서의 맨 위에 적는다. core 변수의 셀프호스트 기본값은 `extendFragment` 로 추가한다.
  - `.env.example` 과 설정 문서는 손으로 고치지 않고 스키마에서 다시 만들어 같은 커밋에 넣는다.

## 모든 명령을 `--import ./dist/instrument.js` 로 띄운다

- **Why:** 계측은 모듈을 불러오는 순간에 걸린다. 빠뜨리거나 `instrument.ts` 가 다른 모듈을 먼저 부르면 앱은 멀쩡한데 트레이스만 비어 있다.
- **How to apply:** `instrument.ts` 는 `@sillplate/telemetry/config` 와 `/otel` 만 쓴다. 루트 `@sillplate/telemetry` 는 pino 를 불러오므로 쓰지 않는다. 시작 스크립트와 `Dockerfile` 의 `ENTRYPOINT` 를 함께 본다.
