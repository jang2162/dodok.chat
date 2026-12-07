# 운영 사건 정리 · 권한 안내 제거 · 서버 판 표시 — 짧은 설계

날짜: 2026-12-07 · 크기: 작은 변경 셋을 한 묶음으로

## 왜

실사용 중 운영 화면에서 나온 불편 셋이다.

- 「최근 사건」이 러너 끊김 줄로 덮인다. 러너는 노트북에서 돌고, 덮을 때마다 끊긴다 — 예상한 일이라 사건으로 남길 까닭이 없다.
- 권한 칩·목록의 「— 승인 카드 없이 실행됩니다」 안내와 ⚠·경고색이 불필요하다(고른 사람이 이미 아는 것).
- 운영 탭 「서버」 줄이 `0.0.0` 이다 — `apps/server/package.json` 의 `version` 을 그대로 보여 주는데 판을 매긴 적이 없다. 배포가 새 판으로 떴는지 알 수 없다.

## 목표 · 비목표

목표

1. 러너 끊김(`runner_down`)을 더는 사건으로 기록하지 않고, 이미 쌓인 줄도 지운다.
2. 컴포저 에이전트 설정 바의 권한 칩·목록에서 「승인 카드 없이 실행됩니다」 안내와 ⚠·경고색을 걷는다.
3. 서버 판을 `<semver> (<빌드 해시 7자>)` 로 보여 준다(예: `0.1.0 (a1b2c3d)`).

비목표

- Gateway·플러그인 끊김, Gateway 판 바뀜·「검증 안 된 버전」 사건은 그대로 둔다.
- 러너 「실행 설정」에서 상한을 올릴 때 뜨는 확인 대화상자(`apps/web/src/features/runners/RunnerSettingsCard.tsx`)는 남긴다 — 저장 전 안전장치다.
- 러너 접속 표시(연결 탭의 접속 점·운영 상태 「러너 n대 붙음」)는 그대로다.

## 접근 (서버 판)

고려한 셋 — 사람이 A 를 골랐다.

- **A. semver + 빌드 해시 (채택).** `package.json` 판을 손으로 올리고, Docker 빌드가 소스 내용 해시를 붙인다. 판 번호로 크기를, 해시로 「새 빌드가 떴나」를 안다. 판은 손으로 올려야 한다.
- B. 빌드 해시만 — 올릴 일은 없지만 어느 쪽이 새것인지 모른다.
- C. 빌드 날짜 — 읽기 쉽지만 같은 날 두 배포를 못 가른다.

커밋 해시는 못 쓴다 — `.dockerignore` 가 `.git` 을 빼고, Komodo 배포에는 셸에서 git 으로 계산해 넘길 단계가 없다(웹 빌드 ID 와 같은 사정).

## 정한 것

### 1. 러너 끊김 사건

- `watchRunners`(`apps/server/src/modules/ops/health.ts`)가 `runner_down` 을 기록·해소하지 않게 한다. 그 감시가 다른 일을 하지 않으면 감시째 걷는다.
- 새 마이그레이션으로 `ops_events` 의 `kind = 'runner_down'` 줄을 지운다(확인 여부 무관).
- 토큰 폐기 때 `runner_down` 을 해소하던 자리(`apps/server/src/modules/runners/tokens.ts`·`routes.ts`)와 웹 문구(`apps/web/src/features/ops/copy.ts`·`StatusCard.tsx`)도 정리한다.

### 2. 권한 안내

- `apps/web/src/features/composer/AgentSettingsBar` 의 권한 목록 항목에서 「 — 승인 카드 없이 실행됩니다」 꼬리를 뗀다(값 이름만).
- 칩의 ⚠ 아이콘·경고색과 접근 이름의 그 꼬리도 뗀다 — 칩은 다른 권한 값과 같은 모양이다.
- 에이전트 설정의 같은 안내(`apps/web/src/features/agents/agentsRunner.test.tsx` 가 재는 칸의 안내)도 같은 문구라 함께 걷는다.

### 3. 서버 판

- `apps/server/package.json` 의 `version` 을 `0.1.0` 으로 올린다.
- Dockerfile 에 서버 빌드 해시를 웹 빌드 ID 와 같은 방식(정렬한 파일들의 sha256 → 다시 sha256)으로 만들고, runtime 이미지의 `/app/build-id` 파일로 넘긴다(Dockerfile `ENV` 는 앞 단계에서 계산한 값을 받을 수 없다 — `DODOK_BUILD_ID` env 는 덮어쓰기용). 입력은 서버 번들에 드는 경로 전부.
- 서버는 표시용 판 문자열을 한곳에서 만든다 — env 가 있으면 `0.1.0 (a1b2c3d)`, 없으면(Docker 밖 개발) `0.1.0 (dev)`.
- 운영 상태 「서버」 줄, 셋업 상태 `server.version`, MCP 서버 이름의 판이 모두 그 값을 쓴다(`apps/server/src/app.ts` 의 `serverVersion: packageJson.version` 다섯 자리).
- 판을 언제 올리는지는 `docs/guides/docker-deploy.md`(업데이트 절)에 한 줄로 적는다.

## 빌더에게 남긴 것

- `runner_down` 을 shared 의 사건 kind 목록(`packages/shared/src/ops/index.ts`)에서 아예 뺄지 — 마이그레이션이 옛 줄을 지우므로 빼도 되지만, 빼면 시험·문구가 더 많이 움직인다. 더 작은 쪽을 고른다.
- 빌드 해시 입력 경로의 정확한 목록, env 이름.
- 문서 갱신: `docs/guides/plan.md`(사건 목록·운영 상태를 적은 자리), `docs/manual/user-guide.md`(운영 탭·권한 칩 설명이 있으면).
