# 러너 원격 다시 시작 — 설계

날짜: 2026-12-07

## 1. 왜

러너의 로컬 설정 파일(머신 값·`ceiling`)은 러너가 시작할 때 한 번만 읽는다. 지금은 파일을 고친 뒤 그 머신에서 `dodok-runner service restart`(또는 터미널 재실행)를 해야 반영된다. 앱에서 버튼 하나로 다시 시작해 고친 설정을 반영하고 싶다(사용자 요청, 2026-12-07).

## 2. 목표 · 하지 않을 것

목표

- 연결 탭 러너 상세에서 「다시 시작」을 누르면, 붙어 있는 러너가 **같은 판·같은 인자**로 다시 떠서 설정 파일을 새로 읽는다.
- 다시 시작하기 전에 지금 설정 파일을 검사하고, 깨져 있으면 **거절하고 지금 러너를 그대로 둔다**(오타 하나로 러너가 죽어 앱에서 손댈 수 없게 되는 것을 막는다).

하지 않을 것

- 끊긴 러너(노트북을 덮음 등)를 살리는 것 — 명령은 붙은 러너에게만 닿는다.
- 설정 파일 감시·자동 재시작, 다시 시작 없는 설정 다시 읽기(사용자가 고르지 않은 B·C 안).
- 앱에서 로컬 설정 파일을 편집하는 것.

실패로 볼 것: 검사를 통과하지 못한 설정으로 러너가 내려가 다시 붙지 않는 것, 도는 런이 말없이 끊기는 것.

## 3. 접근

- **A. 앱 버튼 + 러너가 원격 업데이트의 다시 띄우기 길을 설치 없이 탄다 (채택).**
- B. 러너가 설정 파일을 감시하다 바뀌면 스스로 다시 시작 — 반쯤 쓴 파일에 반응하고 저장마다 런이 끊길 수 있다.
- C. 다시 시작 없이 설정만 다시 읽기 — 서버 주소·토큰·로그인 자리는 연결을 새로 맺어야 해 결국 재시작과 비슷하고 손이 가장 많이 간다.

A 를 고른 까닭: 원격 업데이트(`docs/superpowers/specs/2026-11-23-remote-update-design.md`)가 이미 「서비스면 서비스 관리자로(`launchctl kickstart -k`·`systemctl --user restart`), 아니면 같은 인자로 분리된 자식을 띄우고 끝남」과 「`--check-config` 로 설정 검사」를 갖고 있다(`packages/claude-runner/src/self-update.ts`).

## 4. 결정

### 4.1 wire

- 서버 → 러너 ack 요청 `runner.restart`(본문 없음 — `{}`), 결과는 `RemoteUpdateAck` 와 같은 꼴(`{ ok: true }` 또는 `{ ok: false, reason, message }`). 스키마·이벤트 맵은 `packages/shared/src/runner/index.ts` 의 `runner.update` 옆에 둔다.
- 러너 hello 능력에 새 값 `remoteRestart` 를 더한다. 없으면 옛 러너 — 서버는 명령을 보내지 않고 화면은 버튼을 끈다.

### 4.2 러너

- `self-update.ts` 의 다시 띄우기 부분(검사 → `beforeRestart` → 서비스 다시 시작 또는 spawn+exit)을 함수로 떼어 업데이트와 다시 시작이 함께 쓴다. 다시 시작은 npm 설치·되돌리기가 없다.
- 검사는 **지금 진입 파일**에 같은 인자 + `--check-config` 로 돌린다(`CHECK_TIMEOUT_MS`). 실패하면 `{ ok: false, reason: "failed", message: "설정 파일 검사에 실패했습니다 — <가린 출력 앞부분>" }`(400자 상한, 업데이트와 같은 가리기) 로 답하고 그대로 붙어 있는다.
- 런이 돌거나 기다리면 `{ ok: false, reason: "busy", message: BUSY_MESSAGE }`(「런이 끝난 뒤 다시 시도하세요」). 업데이트·다시 시작이 진행 중이면 busy(`ALREADY_UPDATING_MESSAGE` 와 같은 처리 — 문구는 「이미 다시 시작하는 중입니다」).
- 소스 실행(`dev` 판)도 다시 시작은 허용한다 — 설치가 없으므로 npm 전역 자리 조건이 필요 없다. 진입 파일이 없으면 `unsupported`.
- 다시 띄우기가 실패하면(서비스 명령 실패·시간 초과·spawn 던짐) 업데이트와 같이 지금 프로세스로 다시 붙는다(connection 의 기존 복구 길). 이때 ok ack 는 이미 나갔다 — 다시 시작 명령이 이 프로세스를 끝내므로 ack 를 먼저 보낼 수밖에 없다. 그래서 성공 판정은 서버가 한다(4.3 `bootId`).
- 러너 hello 에 프로세스마다 새로 만드는 `bootId` 를 싣는다(리뷰 판정, 2026-12-07).
- 로컬 설정 `remoteUpdate: false` 는 **다시 시작을 막지 않는다**(설계자 판단 — 코드가 바뀌지 않는 동작이고, 그 머신이 원격 설치를 막으려 둔 값이다).

### 4.3 서버

- 라우트 `POST /api/v1/runners/:tokenId/restart` — 원격 업데이트 라우트와 같은 모듈(`apps/server/src/modules/connections/remote-updates.ts` 와 그 라우트)에, 같은 권한(그 러너의 주인 또는 admin 이상, `authorizeRunnerManage`)으로 둔다.
- 러너 어댑터(`packages/runner-adapter/src/runner-adapter.ts`)에 `runnerRestart(tokenId)` 를 `runnerUpdate` 옆에 둔다. 러너가 안 붙었으면 503 ADAPTER_UNAVAILABLE, 러너가 거절하면 409 CONFLICT + `details.reason`(업데이트 라우트와 같다), 능력이 없으면 같은 「옛 러너」 코드.
- ok ack 뒤 서버는 그 토큰의 러너가 **다른 `bootId` 로** 다시 붙을 때까지 기다려서야 200 으로 답한다. 같은 `bootId` 로 다시 붙으면 409 「다시 시작하지 못했습니다 — 지금 러너로 다시 붙었습니다」, 상한 안에 안 붙으면 「아직 다시 붙지 않았습니다」.
- ack 상한은 검사·서비스 다시 시작이 들어갈 만큼(`CHECK_TIMEOUT_MS` + 서비스 다시 시작 상한 + 여유). 정확한 값은 빌더가 정해 shared 상수로.
- 운영 사건은 남기지 않는다(성공·실패 모두 응답으로 끝난다).

### 4.4 웹

- 연결 탭 러너 상세(`apps/web/src/features/connections/RemoteUpdate.tsx` 가 사는 자리)에 「다시 시작」 버튼. 누르면 확인 대화상자 없이 보낸다(되돌릴 수 없는 일이 아니다) — 응답을 기다리는 동안 버튼은 「다시 시작하는 중…」.
- 성공 → 「다시 시작했습니다」 토스트(서버가 새 bootId 로 다시 붙은 것을 확인한 뒤). 실패 → 받은 `message` 를 그 자리에 보인다.
- 옛 러너(능력 없음) → 버튼을 끄고 「러너를 업데이트하면 쓸 수 있어요」. 끊긴 러너 → 버튼을 끈다.

### 4.5 dev:fake·배포

- dev:fake 의 가짜 러너 둘이 `runner.restart` 를 받는다 — 「dev-fake」 는 성공(끊었다 곧 다시 붙음), 「dev-fake 제한」 은 능력 없음(옛 러너) 으로 두어 두 화면을 손으로 볼 수 있게 한다.
- 러너 새 판을 낸다 — `docs/guides/runner-release.md` 를 따른다(판 올리기는 사람의 배포 단계).
- 문서: `packages/claude-runner/README.md`(설정을 고친 뒤 앱의 「다시 시작」), `docs/manual/user-guide.md`(러너 상세), `docs/guides/plan.md` 8장.

## 5. 빌더에게 남긴 것

- `self-update.ts` 에서 떼어 낼 함수의 이름·경계.
- ack 상한 값, 서버 오류 코드 이름(업데이트 라우트의 것을 따른다).
- 웹 버튼의 정확한 자리(업데이트 칸 옆 또는 러너 상세 머리).
