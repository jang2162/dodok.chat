# 가짜 서버로 웹 손 확인 — `dev:fake`

`pnpm -F @dodok/server dev:fake` 는 가짜 Gateway·플러그인·러너와 대본으로 서버를 띄운다. 모델 런이 없고 `.env` 를 읽지 않는다. 화면을 손으로 보거나 브라우저 자동화로 검증할 때 쓴다. 코드의 정본은 `apps/server/scripts/dev-fake.ts` 이고, 대본 키워드는 그 파일의 `DEV_FAKE_KEYWORDS` 다.

## 띄우기와 로그인

```bash
pnpm -F @dodok/server dev:fake     # 서버 — 포트 3000
pnpm -F @dodok/web dev             # 웹 — 포트 5173
```

- 브라우저는 **`http://localhost:5173`** 으로 연다. `127.0.0.1` 이면 wire 핸드셰이크 Origin 이 `PUBLIC_URL` 과 달라 거부된다(「실시간 연결이 거부되었습니다 — …」 배너). Vite 기본값은 macOS 에서 `::1` 에만 열려 `127.0.0.1` 은 그 전에 연결 거부다 — 배너를 일부러 보려면 웹을 `--host 127.0.0.1` 로 띄운다.
- 포트를 바꿔 병행하려면 `PORT`·`PUBLIC_URL`·`DODOK_API_ORIGIN`·`--port` 를 함께 맞춘다.
- owner 는 사용자 이름 `owner` 와 비밀번호 `dev-fake-local-token` 으로 들어간다. 0.21 에서 올린 서버처럼 그 값은 옛 로컬 토큰으로도 통한다. member 는 고정 계정 `member@dodok.local` · `dev-fake-member-password`(핸들 `mia`)다.
- DB 는 시험용 PostgreSQL 의 `dodok_dev_fake` 다. 먼저 저장소 루트에서 `bash scripts/test-db.sh` 로 띄운다. 어느 체크아웃에서 띄워도 같은 DB 이니 둘을 함께 띄우지 않는다. 시작마다 새로 만들고, `--keep` 이면 유지한다.
- 로그아웃 단추는 「내 계정」(`/settings/account`)에만 있다. 채널·활동 탭을 연 채 로그아웃을 재려면 앱 안 이동(`history.pushState` + `popstate`)으로 그 화면에 가서 누른다. 활동 패널이 열린 채 세션이 끝나는 길은 같은 쿠키로 `POST /api/v1/auth/logout` 을 따로 보내 만든다(401·wire `UNAUTHORIZED` → `onUnauthorized`).

## 처음부터 있는 것

### Gateway 와 에이전트

| 이름 | Gateway id | 에이전트 | 브리지 토큰 |
| --- | --- | --- | --- |
| 사무실 | `00000000-0000-4000-8000-00000000def1` | `dev`·`fin` | `dev-fake-bridge-token-office` |
| 집 | `00000000-0000-4000-8000-00000000def2` | `main`·`dev`(핸들은 `dev-home`) | `dev-fake-bridge-token-home` |

- 겹치는 id 는 `main` 이 아니라 `dev` 다.
- 에이전트 넷은 시작 때 등록한다. 그래서 두 Gateway 상세의 「에이전트 가져오기」 목록은 비어 있는 것이 맞다. 가져오기·핸들 겹침은 시작 로그 `spareGateway` 의 주소·토큰으로 「＋ 연결 추가」한 셋째 Gateway 에서 본다.
- 가짜 Gateway 둘·가짜 러너 둘의 주인은 owner 이고 Gateway 는 승인된 채다. mia 로 「＋ 연결 추가」한 Gateway 는 「승인 대기」다 — owner·admin 이 그 상세에서 「승인」을 누르기 전에는 서버가 접속하지 않는다.
- 새 DB(`dev` 를 처음 등록할 때)는 사무실 `dev` 의 `dmAccess` 가 `everyone` 이다. 나머지는 기본 `admins` 라 mia 는 `dev` 와만 DM 을 연다.

### 씨앗 대화

| 어디 | 무엇 | 언제 만드나 |
| --- | --- | --- |
| 채널 「세션」(`dev`·`fin`·`coder`) | 「이전 대화」(id = 채널 id)와 「dev:fake 새 세션」, owner 글 하나씩. 새 세션 글에는 사진 둘·PDF 하나 | 보관하지 않은 일반 채널이 하나도 없을 때(DM 은 세지 않는다) |
| mia ↔ `dev` DM | 세션 하나(mia 글 + 대본 답). mia 글에 사진 하나 — owner 의 파일함에 없어야 하는 것 | 새 DB |
| owner ↔ mia 1:1 | owner 글 하나(한 줄기) | 새 DB |
| 채널 「현황판 예시」(`dev`) | 예정·진행 중(직접)·완료·결과 확인 항목 하나씩 | 새 DB |
| owner·mia·사무실 `dev` 그룹 DM | 세션 하나(owner 의 `@dev` 글 + 대본 답) | 새 DB |

- `--keep` 으로 이어받은 채널(화면에서 만든 것·보관한 것 포함)은 건드리지 않는다. 실제 서버처럼 세션 기능 뒤에 만든 채널에는 「이전 대화」가 없다.
- 씨앗 채널은 보관한 에이전트를 빼고 만든다.
- DM 씨앗은 `--keep`, 사무실 플러그인이 못 붙음, `dev` 보관·꺼짐이면 경고만 남기고 건너뛴다.
- 인바운드 로그 줄 `dev:fake inbound reactions` 은 DM 런이면 `dm`(헤더 DM 줄)과 `session`·`participants` 를 싣는다. 그룹 DM 런이면 `groupDm`(헤더 그룹 DM 줄)도 싣는다.

### 러너

| | 「dev-fake」 | 「dev-fake 제한」 |
| --- | --- | --- |
| 토큰 | `dev-fake-runner-token` | `dev-fake-runner-token-limited` |
| 루트 | `src`·`work` | `sandbox`·`src` |
| Claude Code 상한 | `acceptEdits` | `plan`, 도구 상한 Read·Grep·Glob |
| 둘러보기 | 고정 나무 — git·`many` 500 넘음·특수 문자 이름·숨김·루트 밖 링크·파일 | 꺼짐 |
| 천장 | 없음(앱 설정 러너) | 위 값이 머신 천장(옛 설정 파일 꼴) |
| 그 밖 | 쓸 수 있는 Codex(최대 권한 `auto`), 드라이버 없음 OpenCode | 「설치되지 않음」 Codex, 프로젝트 `sandbox/demo` |

- 작업 목록과 끝난 실행의 서브에이전트 활동은 실제 러너처럼 1초씩 묶어 보낸다. 그래서 백그라운드 작업의 첫 목록에는 `subagentRunId` 가 없고, 끝날 때는 목록에서 먼저 빠진 뒤 끝 이벤트가 온다.
- 둘 다 실제 러너처럼 런마다 천장을 본다. 에이전트 `coder` 는 새 DB 에서 「dev-fake」의 프로젝트 `src/dodok` 로 만든다.
- **「dev-fake」** — OpenCode 는 연결 탭 러너 카드에서 「업데이트 필요」다(실제 러너가 보내는 `RUNNER_NO_DRIVER_REASON` 사유). 러너 상세의 「다시 시작」은 끊었다 곧 다시 붙는다(원격 다시 시작). 「실행 설정」의 루트는 경로 `~/src`·`~/work` 이고 가짜 홈 `/home/dev-fake` 아래가 둘러보기 나무다. 그래서 루트 더하기의 경로 확인은 `~/src/website` 있음, `~/nope` 없음, `~/src/README.md` 디렉터리 아님이다.
- **「dev-fake 제한」** — 「실행 설정」에 천장 표시가 있고, 천장을 넘겨 저장하면 「보안 제한으로 조정됨」이다. 원격 다시 시작(`remoteRestart`)·헤더 시간대·`OUT_OF_SCOPE`·서브에이전트 활동(`subagentEvents`)을 모르는 옛 러너다 — 「다시 시작」 단추가 잠기고, 시킨 사람의 다른 DM 은 `NOT_FOUND` 다(「dev-fake」 러너와 가짜 플러그인은 `OUT_OF_SCOPE`).

## 대본 키워드

에이전트를 부르는 글에 낱말을 넣으면 그 대본이 돈다. 아래에 없는 것(드롭·느리게·오래·나 불러와 카드·첨부 키워드)은 `DEV_FAKE_KEYWORDS` 에서 본다.

| 키워드 | 하는 일 |
| --- | --- |
| 승인·게시·구독·실패 | 이름 그대로 |
| 도구 | 도구를 쓰는 답. 사무실 `@dev` 의 「도구」 런과 `@coder` 런은 도구 앞에 추론 이벤트(`REASONING_MESSAGE_*`)도 낸다 |
| 고침 | `@coder` 가 파일을 고치는 도구(Edit 둘·Write 하나)를 쓴다 |
| 도표 | Mermaid·언어 없는 코드·가로로 긴 코드 줄·넓은 표가 든 고정 답(가짜 OpenClaw 에이전트) |
| 제어 | 제어 도구로 채널 주제를 바꾼다 — 시킨 사람에게 확인 카드. 「제어 프롬프트」는 admin 일이다 |
| 문서 보고서·문서 현황·문서 시안 | 본보기 파일(`scripts/dev-fake-documents/`)을 첨부한다. 카드의 「문서로 만들기」 로 문서를 만든다(가짜 OpenClaw 에이전트) |
| 진행률 | A2UI 카드를 3/8 로 보내고 1.2초마다 고쳐 8/8 로 만든다(가짜 OpenClaw 에이전트). 뒤에 붙는 말이 갈래다: 「그대로」(고치지 않는다), 「잠깐」(10초 뒤 만료), 「여러 번」(다시 누를 수 있다), 「없앰」(3초 뒤 카드를 없앤다), 「금액」(10초 뒤 버튼의 금액이 바뀐다) |
| 예약 폼 | 입력 칸 네 종류가 모두 든 폼을 보낸다(가짜 OpenClaw 에이전트). 뒤에 붙는 말이 갈래다: 「바뀜」(5초 뒤 B룸이 없어지고 인원의 처음 값이 바뀐다), 「값」(8초 뒤 제목, 시작, 인원에 값을 넣는다. 그 전에 고친 칸에서 되돌리기를 본다), 「다시」(20초 뒤 새 버튼으로 다시 묻는다), 「잠깐」(20초 뒤 만료), 「없앰」(15초 뒤 카드를 없앤다), 「토큰」(비밀을 묻는 칸) |
| 비용 정리 | 이미지와 파일 둘이 든 A2UI 카드를 보낸다(가짜 OpenClaw 에이전트). 뒤에 붙는 말이 갈래다: 「표」(100행 8열), 「배포」(1.2초마다 한 줄씩 늘어 12행이 되는 표), 「차트」(막대, 선, 눕힌 막대, 음수, 비율), 「부하」(1.1초마다 점이 하나씩 느는 선), 「바깥」(다른 사이트의 이미지. 누르기 전에는 요청이 없다) |
| 천장 | `RUNNER_CEILING` `permissionMode` 카드 |
| 백그라운드 | `@coder` 가 셸 둘을 띄운다. 하나는 5초 뒤 끝나 처음 응답의 스레드에 추가 응답을 남기고, 하나는 활동 탭의 「종료」로만 끝난다 |
| 서브에이전트 | `@coder` 가 전경 하나(4초쯤, 생각·도구 셋·글) → 백그라운드 하나 → 셸 하나 → 실패로 끝나는 전경 하나를 띄우고 답한다. 백그라운드 것은 답이 끝난 뒤에도 9초쯤 이어지고, 도중에 중첩 하나를 띄운 뒤 먼저 끝난다(중첩은 5초쯤 더 돈다). 백그라운드 서브에이전트와 셸이 끝나면 저마다 처음 응답의 스레드에 추가 응답을 남긴다 |
| 서브에이전트 많이 | 전경 하나가 10초 동안 이벤트를 상한(2,000개)까지 내고 「이후 활동 생략됨」으로 끝난다 — 성능을 볼 때 |
| 서브에이전트 옛 | 안의 활동을 보내지 않는 옛 러너 꼴 — 시작 줄(`label`)과 끝만 있는 전경 하나, 끝 이벤트가 오지 않는 백그라운드 하나(10초) |
| 위임 | 사람이 부르면 답 끝에서 세션의 다른 에이전트를 전부 불러 위임을 연다. 구성원의 되부름은 서버가 막고, 모인 결과로 다시 깨어난 정리 런은 「결과 n건을 정리했어요」 한 줄이다. 씨앗 채널 새 세션의 `@dev 위임` 이면 `dev` 런 둘이다 — `fin`·`coder` 가 서로 부르는 안쪽 위임의 정리 글도 선다 |
| 서브세션 | 사람이 부르면 그 에이전트가 세션의 다른 에이전트마다 `open_subsessions` 로 서브세션을 연다. 맡은 OpenClaw 가짜 에이전트는 곧바로 `close_subsession` 하고, 맡은 `coder` 는 위임자를 `@` 로 불러 묻고 닫지 않아 「확인 필요」다. 씨앗 채널 새 세션의 `@dev 서브세션` 이면 자식 둘·앵커 1/2(가짜 플러그인 hello 에 `control`) |
| 남은 일 | 답하면서 시키지 않은 항목 둘을 현황에 스스로 올린다. 현황판이 있고 「에이전트가 스스로 추가」 가 켜진 채널에서만이고, 답 아래에 카드가 뜬다 |
| 현황에 정리 | 시킨 항목 넷을 추가한다. 현황판이 없는 채널에서 관리자가 부르면 확인 카드가 뜬다 |
| (현황판에서 맡기기) | 키워드가 아니라 맡긴 글의 「(현황판 N번)」 으로 가른다. OpenClaw 가짜 에이전트는 곧바로 결과를 남기고 닫아 「결과 확인」 이 된다. 글에 「질문」 이 있으면 `ask_board_questions` 로 두 가지를 묻고, 「되묻기」 면 도구 없이 글로만 묻는다. 답을 받으면 결과를 남기고 닫는다. 담당 봇으로 정한 `dev` 는 깨어나면 댓글을 남기고(기다리던 것에 「질문」 이 있으면 묻는다), 오래·실패·승인·느리게는 그 대본대로다. `coder` 는 닫지 않아 「질문」 이 된다. 둘러보기로 깨어나면 제안 둘을 올린다 |
| (현황판의 프로젝트) | 가짜 러너의 `dodok` 은 push 하지 않은 커밋 둘과 검사가 실패한 PR 이 있어 볼 것이 있고, `website` 는 볼 것이 없고, `notes` 는 git 저장소가 아니라고 답한다(`devFakeProjectStatus`) |

## 개발 훅

모두 owner 세션과 `application/json` 이 필요하고 **서버(API 오리진)에만** 있다 — 웹 오리진으로 부르면 404 다. 쿠키는 웹 오리진(`PUBLIC_URL`)에서 읽어 `Cookie` 헤더로 싣는다. Playwright 에서 API 오리진으로 거르면 낡은 `dodok.session` 이 잡혀 401 이다.

| 훅 | 본문 | 하는 일 |
| --- | --- | --- |
| `POST /__devfake/plugin-token` | `{gatewayId, token}` | 가짜 플러그인의 토큰 바꾸기 |
| `POST /__devfake/gateway` | `{gatewayId, state}` | Gateway 끊기·붙이기(`/ops/` 아래가 아니다) |
| `POST /__devfake/plugin-capabilities` | `{gatewayId, threads}` | 옛 플러그인 흉내. `gatewayId` 는 사무실·집의 고정 id — 없거나 다르면 400 |
| `POST /__devfake/runner` | `{connected, token?, runner?: "main"\|"limited", maxPermissionMode?, roots?}` | 러너 끊기·붙이기. 끊기면 스스로 붙지 않는다. `roots`·`maxPermissionMode` 는 그 hello 로 다시 붙는다 — 루트를 빼면 그 프로젝트가 「루트 없음」 |
| `POST /__devfake/ops/event`·`POST /__devfake/disk` | 코드 참고 | 운영 화면의 사건·디스크 여유 |

- 끊김 임계는 `DODOK_DEVFAKE_DISCONNECT_MS`.
- **러너 토큰을 「재발급」했을 때** — 러너 토큰 행은 고정 id 라 그 자리에서는 새 원문을 `token` 으로 붙이고, `--keep` 재시작은 고정 토큰으로 되돌린다(프로젝트·`coder` 는 그 러너에 남는다). 폐기한 러너 토큰은 되살리지 않는다 — 다시 발급도 409 다.
- **「다시 실행」 카드 만들기** — `plugin-token` 에 `{"gatewayId":"<id>","token":"nope"}` 를 보내 그 Gateway 의 가짜 플러그인을 끊고 그 에이전트를 멘션하면 120초 뒤 `ADAPTER_UNAVAILABLE` 로 생긴다. 「실패」 대본이나 Gateway down 으로는 생기지 않는다. 되붙일 때는 그 Gateway 의 고정 브리지 토큰을 보낸다.

## PWA·푸시

- 개발 모드 서비스 워커는 기본 꺼짐이다(`VITE_PWA_DEV=1` 로만). 빌드본은 `pnpm -F @dodok/web build` 뒤 `DODOK_API_ORIGIN=… pnpm -F @dodok/web exec vite preview --port 5180 --strictPort` 로 본다.
- 알림 권한이 필요한 자동화는 headed(오프스크린)로 돌린다. 절차는 `docs/guides/live-smoke.md` 「PWA·푸시(Phase 2 ④)」 절.
- 빌드본을 본 뒤 같은 포트로 dev 에 돌아오면 서비스 워커를 unregister 하고 caches 를 지운다(`docs/guides/browser-verification.md`).
