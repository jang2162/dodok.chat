# dodok.chat

사람과 AI 에이전트가 같은 채널에서 대화하는 에이전트 네이티브 메신저. 1차 연동은 OpenClaw.
계획: docs/guides/plan.md · 구성: docs/guides/project-structure.md · 결정: docs/guides/plan.md 10장, docs/adr/

## 필수 참조 문서
- docs/guides/worktree-workflow.md — 워크트리·Orca 워커·병렬 작업·폐기. 코드 변경 전에 0절로 「직접 처리 / 워크트리」를 정한다.
- docs/guides/browser-verification.md — 이 앱에서 화면을 확인할 때만 해당하는 것(실시간 검증은 처음부터 Playwright 를 neo 에, 기록기, neo 가 잘 하는 것). 도구 순서와 공통 원리는 아래 「BrowserOS neo 가 깔려 있으면 neo 로 본다」와 두 「참조 지침」.

## 구조
pnpm 모노레포, npm 스코프 @dodok. apps/web(React+Vite PWA), apps/server(Fastify+Socket.IO+브리지 엔드포인트), apps/desktop(Tauri 2 데스크톱 앱 — 사람이 입력한 서버의 웹을 연다, Rust 는 `apps/desktop/src-tauri`),
packages/shared(타입·Zod·components 규약·wire/bridge 계약), packages/openclaw-plugin(원격 Gateway 안 채널 플러그인, id "dodok"),
packages/openclaw-adapter(서버 측 브리지 서버+Gateway WS 클라이언트), packages/runner-adapter(서버 측 /runner 러너 어댑터), packages/claude-runner(사람 머신의 러너 CLI dodok-runner — 실행 설정(루트·프로그램·권한 상한 등)·프로젝트·러너 에이전트는 앱에서 정하고, 로컬 설정 파일은 머신 값과 선택 보안 천장(`ceiling` — 옛 모양 파일은 전부 천장)만 쥔다(plan.md 10장 #32). 드라이버는 Claude Code 하나 — Claude Agent SDK 는 정확 핀, 실행은 머신에 설치된 claude(없으면 SDK 내장 CLI, plan.md 10장 #27)).

## 불변 규칙
- 에이전트 간 소통은 채널 @멘션 릴레이로만. OpenClaw agentToAgent는 꺼둔다.
- 세션 키는 대화(채널의 세션)마다 에이전트별 1개: agent:<agentId>:dodok:channel:<conversationId> — 두 번째 값은 채널 id 가 아니라 대화 id 다(세션 기능 전부터 있던 채널의 「이전 대화」만 id 가 그 채널 id 와 같다). 서브세션도 대화라 그 서브세션의 대화 id 다(키 꼴은 같다). 스레드는 그 아래 하위 세션 …:thread:<rootId 소문자>(스레드마다 1개). 키는 shared dodokSessionKey·parseDodokSessionKey 로만 만들고 푼다(따로 조립·정규식 금지).
- 응답 정본은 플러그인 경로, Gateway WS는 델타/툴 이벤트/승인. runId로 dedupe.
- Gateway는 원격이 기본. 플러그인이 서버 /bridge 로 아웃바운드 WSS 접속. Gateway 쪽 포트를 열지 않는다.
- OpenClaw 패키지 3종은 배포 Gateway와 같은 버전으로 정확 핀(현재 2026.12.1, 프로토콜 v4 — 플러그인 pluginApi 하한은 >=2026.9.4).
- Claude Agent SDK(`@anthropic-ai/claude-agent-sdk`)는 claude-runner 의 dependencies 에만 정확 핀, 번들에 넣지 않는다. 러너 CLI env 는 허용 목록(ANTHROPIC_* 를 넘기지 않는다). 모델 런은 실행 직전 사용자 승인 — 하네스는 설치본 또는 내장 CLI + 로컬 가짜 Messages API(docs/guides/live-smoke.md 「Claude 러너 런 0회 하네스」).
- components v1 제약(액션 로우 버튼≤5 또는 셀렉트 1, 옵션≤25, 모달 필드≤5)은 shared 스키마가 강제.
- A2UI 카드(`show_ui`·`update_ui`)의 정의와 처리는 `packages/shared/src/surfaces` 하나에 둔다. Express 글을 A2UI JSON 으로 바꾸는 `@a2ui/agent` 는 `apps/server/src/modules/surfaces/express.ts` 에서만 부르고, 웹에는 넣지 않는다.
- 자료는 조직 하나에 속한다. DB 의 질의는 `db.section` 안에서만 하고, 그 안에서 어댑터·네트워크·파일을 기다리지 않는다(`released`). 새 테이블에는 `org_id` 와 RLS 를 함께 둔다(docs/guides/tenancy.md).
- 외부 입력은 경계에서 Zod 파싱. shared는 Node 전용 API 금지.
- 시크릿·디바이스 아이덴티티·브리지 토큰은 data/ 와 .env 에만. 커밋 금지.

## 작업 방식 (정본: docs/guides/worktree-workflow.md)
- 코드 변경은 기본이 워크트리. 예외는 브레인스토밍·스펙·계획 없이 바로 구현 가능한 것(문서·설정·지침 갱신, 진단 끝난 버그, 기계적 변경)뿐이며 그때만 최상위에서 직접. 최상위에서 checkout/switch 금지.
- 워커에게 맡길지는 「워크트리를 쓰는가」가 아니라 일의 크기로 정한다(아래 「따로 떼어 낼 만큼 큰 일만 워커에게 맡긴다」). 읽기·고치기·검증 몇 번으로 끝나는 일은 메인 세션이 워크트리에서 직접 한다. 맡기기로 했고 Orca 런타임이 살아 있으면(orca status --json) scripts/orca-worker.sh 로 띄운 워커를 쓴다. SDD 의 Agent 디스패치·EnterWorktree 는 Orca 가 없을 때만.
- 흐름: spawn <슬러그> <역할> --brief <파일> → 턴을 끝낸다(보고·질문이 오면 Orca 가 깨운다. wait 는 Orca 가 깨우지 못하는 셸에서만) → (구현자 터미널을 끄려면 여기서 stop <슬러그> — `--force` 없이. 끝난 구현자는 회수된 뒤 꺼지고, 「워커가 도는 중이다」로 거부되면 아직 도는 것이니 끝났다는 보고를 기다린다. 워크트리 단위라 리뷰어를 띄운 뒤에 부르면 리뷰어도 끈다) → attach <슬러그> review(구현자 터미널을 재사용하지 않고 새 에이전트로 띄운다, 구현자의 Dispatch 가 진행 중이면 거부) → 판정(git diff --name-only 를 브리프 목록과 대조) → 병합 → reap <슬러그>. 역할 기본 모델: implement/review=opus, verify/chore=sonnet. `--model` 로 덮어쓴다. 에이전트는 기본 claude, `--agent opencode` 면 opencode 로 띄우고 별칭을 `anthropic/claude-opus-5-5`·`anthropic/claude-sonnet-5-5` 로 바꾼다(ORCA_OPENCODE_OPUS_MODEL·ORCA_OPENCODE_SONNET_MODEL 로 덮어쓴다).
- 워크트리 자리는 Orca 가 정한 자리다(Orca 의 worktree 경로 설정 — 기본 ~/orca/workspaces/dodok.chat/<슬러그>, repo 별 worktreeBasePath 가 있으면 우선. 저장소 밖이어도 된다). 스크립트는 자리를 가정하지 않고 Orca 응답·목록으로 찾는다. git worktree add 로 만든 워크트리는 Orca 가 인식하지 않으므로 워커를 붙일 워크트리는 spawn 으로 만든다. 손으로 만들면 자리는 .worktrees/<슬러그>(또는 .worktrees/dodok.chat/<슬러그>), --base-branch $(git branch --show-current), pnpm install, scripts/orca-worker.sh sync-config <경로>(.env 복사·guideline apply). data/ 는 복사하지 않는다.
- 브라우저 검증은 그 일을 하는 세션이 한다. 워커에게 맡기면 BrowserOS neo 는 워커를 띄우기 전에 떠 있어야 한다(spawn 이 켠다). 브리프에 "네가 연 탭은 네가 닫아라".
- 커밋: git add -A / git commit -a 금지, 경로를 명시해 stage. Conventional Commits, 패키지 스코프(feat(plugin): …). zsh 는 변수를 단어로 가르지 않고 `=` 로 시작하는 단어를 명령 경로로 펼친다 — `git add`·`cp`·`git checkout` 처럼 여러 경로를 받는 명령에는 경로를 직접 적고(`cp $F` 가 한 인자로 넘어가 조용히 실패한 뒤 이어진 `git checkout` 이 고친 내용을 지운 일이 있다), `=` 로 시작하는 단어(`echo ====` 같은 구분선)는 따옴표로 감싼다.

## 이 프로젝트 고유의 지침은 `.ruler/AGENTS.md` 에 쓴다
AGENTS.md·.mcp.json·.claude/skills 는 ruler 생성물(gitignore)이고, 공용 지침은 지침 서버(https://guideline.develma.com) 사본이다 — 규칙은 아래 「공용 지침 관리」·「ruler 소스와 생성물」. 새 워크트리에는 생성물이 없으므로 `orca.yaml` 셋업과 `scripts/orca-worker.sh` spawn·sync-config 가 `guideline apply` 와 `codegraph init` 을 돌린다(안 돌리면 워커가 지침·MCP 없이, codegraph 는 「not initialized」 로 뜬다).

## 명령
pnpm i · pnpm -F @dodok/server dev · pnpm -F @dodok/web dev (루트 `pnpm dev` 는 없다)
pnpm test · pnpm typecheck · pnpm lint · pnpm lint:fix · pnpm fmt · pnpm fmt:check (oxlint / oxfmt · test·typecheck 는 Turbo 캐시 off) · oxfmt 는 `**/*.md` 를 보지 않는다 — 문서를 고친 뒤 `---` 앞의 빈 줄(빠지면 앞 문단이 H2 가 된다)과 표 줄은 눈으로 본다 · `pnpm test` 는 다른 검사(typecheck·build)와 동시에 돌리지 않는다 — 실제 시간을 재는 웹 테스트가 깨진다 · 다른 워커가 많이 도는 머신에서는 혼자 돌려도 실제 시간 시험이 흔들릴 수 있다 — 실패하면 그 시험만 다시 돌려 보고, 실패가 되풀이되면 단언 순서가 강조 시간(`HIGHLIGHT_MS` 2초)에 기대는지 본다 · 루트 `pnpm test` 는 한 패키지가 실패하면 Turbo 가 나머지 패키지 시험을 끊는다 — 실행 수를 재야 하면 `pnpm exec turbo run test --continue` 로 끝까지 돌리거나 끊긴 패키지를 `pnpm -F <패키지> test` 로 따로 혼자 돌린다
서버의 PostgreSQL 시험(`apps/server/test/pg-*`·`sqlite-import`)은 먼저 `bash scripts/test-db.sh`(컨테이너 `dodok-test-db`, 메모리 600MB) · 새 PostgreSQL 마이그레이션은 `pnpm -F @dodok/server db:generate` — `ON DELETE set null` 을 `SET NULL (부모 열)` 로 고치고, 조직 테이블이면 `core.enable_tenant_rls` 를 부른다
Node 24.21.0 · pnpm 11.16.0 은 mise.toml 핀(`mise install`). Bash 도구는 SessionStart 훅(.claude/hooks/node-env.sh)이 PATH 를 잡는다. `node -v` 가 24 가 아니면 `export PATH="$(mise where node)/bin:$PATH"`.
scripts/orca-worker.sh status|spawn|attach|wait|reap|stop|keep|sync-config · bash scripts/test/orca-worker.test.sh
CI: `.github/workflows/ci.yml` — `main` 푸시·PR 마다 잡 셋. check 는 `pnpm install --frozen-lockfile` → lint → fmt:check → typecheck → `bash scripts/test/orca-worker.test.sh`·`npm-release-check.test.sh`·`release-check.test.sh`·`preflight.test.sh` → 서버 번들 스모크(build·bundle:smoke), test 는 `pnpm exec turbo run test --continue --concurrency=1`(실제 시간 시험이 typecheck 와 다른 머신에서 패키지 하나씩), desktop 은 Tauri 시스템 의존성 → `mise.toml` 의 rust → `apps/desktop/src-tauri` 의 `cargo fmt --check`·`cargo clippy --all-targets -- -D warnings`·`cargo test`(ubuntu). 같은 브랜치의 새 푸시는 앞 실행을 취소한다. 액션은 커밋 SHA 핀(옆에 판 주석) — `runner-publish.yml`·`desktop-release.yml` 도 같다. Node·pnpm 판은 `mise.toml` 과 대조한다
시험용 PostgreSQL: `bash scripts/test-db.sh`(컨테이너 `dodok-test-db`, 600 MB) — 서버 시험·`dev:fake`·`bundle:smoke` 가 쓴다. 먼저 띄운다. 백업·복원 시험은 `bash scripts/test/backup.test.sh`(서버 빌드 뒤, 컨테이너를 스스로 띄운다)
서버 단독: pnpm -F @dodok/server dev(루트 .env 의 `DATABASE_URL` 에 먼저 `pnpm -F @dodok/server exec tsx src/main.ts migrate`, 루트 .env, 이미 있는 env 는 안 덮음) · pnpm wire-cli <origin> [localToken] <명령>(REST·wire 손 점검) · dev Gateway 실연 절차 docs/guides/live-smoke.md(지난 결과 docs/superpowers/reports/*-live-smoke-report.md)
러너: pnpm -F @dodok/runner pack:runner(서버가 부팅 때 dist 의 tgz 를 잰다 — 서버보다 먼저) · 런 0회 하네스 node packages/claude-runner/scripts/fake-messages-api.ts(live-smoke 「Claude 러너 런 0회 하네스」 절). 러너 전용 로그인 ~/.dodok-runner/claude 는 하네스에서 쓰지 않는다.
데스크톱: pnpm -F @dodok/desktop dev · 디버그 번들 pnpm -F @dodok/desktop build:debug(띄우는 법·정리는 live-smoke 「데스크톱 앱 스모크」 — 실제 launchd 등록·알림 허용은 사람에게 묻는다) · Rust 검사는 `apps/desktop/src-tauri` 에서 `cargo fmt --check`·`cargo clippy --all-targets -- -D warnings`·`cargo test` · 릴리스는 `desktop-v<판>` 태그 → `.github/workflows/desktop-release.yml`(서명·공증·업데이트 `desktop-latest` 의 `latest.json`, 절차 docs/guides/desktop-release.md — 비밀·업데이트 서명 키는 사람 몫, 정식 태그는 낼 때마다 주인에게 묻고 시험 버전 `-preview.N` 은 묻지 않고 낸다)
웹 손 확인: `pnpm -F @dodok/server dev:fake`(가짜 Gateway·러너·대본, 모델 런 없음 — 포트 3000, 시험용 PostgreSQL 의 `dodok_dev_fake` 를 시작마다 새로 만든다) + `pnpm -F @dodok/web dev`(5173). 브라우저는 `http://localhost:5173` 으로 연다(`127.0.0.1` 은 Origin 이 달라 거부). 로그인 토큰·씨앗 대화·대본 키워드·개발 훅·PWA 빌드본은 docs/guides/dev-fake.md
배포: 루트 `compose.yaml` 로 `docker compose up -d --build` · 로컬 검증 `bash scripts/check-deploy.sh app <origin> [컨테이너]`·`… proxy` · 서버 번들 `pnpm -F @dodok/server build && pnpm -F @dodok/server bundle:smoke`. 절차·`.env`·프록시(`TRUST_PROXY` 는 프록시 `/32`)·Komodo 는 docs/guides/docker-deploy.md. Docker 는 다른 프로젝트와 데몬을 같이 쓴다 — `docker … prune` 금지, 자기가 만든 것만 이름·ID 로 지운다.

## 현재 단계
제품 상태의 정본은 docs/guides/plan.md 8장(「다음 순서 — 실사용」·「이월」)이다. 끝난 항목의 기록은 docs/superpowers/reports/2026-12-20-plan-history-report.md·2026-10-30-stage-history-report.md(이력 — 지금 규칙으로 읽지 않는다).
- 대화: 채널(주제마다 세션 — 세션 안에서 맡긴 일은 서브세션, 닫을 때 결과만 본 세션으로)·스레드·DM(주인 사람 + 에이전트 1:1, 사람 1:1, 사람 여럿 + 에이전트의 그룹 DM — 참여자만 본다)에서 사람과 에이전트가 함께 쓴다 — @멘션·자동 응답·릴레이(턴 한도)·스트리밍 버블·중지, components v1 카드, 첨부(사람도 파일), 파일함(대화마다·전체), 반응, 읽지 않음, 검색(⌘K), 자동화(예약·웹훅), 활동 탭·도구 승인 카드, 프로필(아바타·상태 다섯·상태 메시지·방해 금지)과 사람·에이전트 접속 점.
- 에이전트 연결: OpenClaw Gateway 여럿(설정 → 「연결」 탭에서 추가 — 연결마다 주인이 있어 member 도 자기 연결을 붙이고, member 의 Gateway 는 admin 승인 뒤 접속한다. 플러그인은 발급 대화상자의 설치 한 줄로 깔고 /bridge 로 붙는다)과 러너(dodok-runner — 실행 설정은 러너 상세 「실행 설정」에서, 머신 천장은 선택, 로그인은 기본이 그 머신의 평소 claude 로그인, 프로젝트·러너 에이전트는 앱에서). 제어 MCP(바깥 /mcp + 채널 안 에이전트의 제어 도구 — 쓰기는 시킨 사람의 확인 카드).
- 팀·운영: owner·admin·member, 초대·재설정 링크, 멤버 비활성화, 채널·에이전트 보관, 런 한도·「다시 실행」·운영 사건·레이트리밋(설정 → 운영).
- 알림: PWA 설치·오프라인 사본·웹 푸시, 서버의 APNs·FCM 통로(앱 쪽 토큰 등록은 아직 없다), 데스크톱 앱의 네이티브 알림(서버가 그 사람의 wire 로 보낸 `me.notify`).
- 데스크톱 앱(Tauri 2, 0.2.0 릴리스됨 — macOS 는 주인이 시험 버전으로 써 봤고, Windows·Linux 는 확인 전): 서버 주소 화면, 트레이·배지·전역 단축키·자동 실행, 앱 안에서 이 컴퓨터를 러너(OS 서비스)로 연결(macOS·Linux), 앱 자체 업데이트(채널 「정식」·「시험」).
- 배포: 루트 Dockerfile·compose.yaml 의 앱과 PostgreSQL(HTTPS 는 각 서버의 프록시) — 로컬 검증(scripts/check-deploy.sh)까지.
- 문서: README·docs/manual/(쓰는 사람 — 영어 원본 `README.md`·`docs/manual/en/` 을 고치면 같은 커밋에서 `README.ko.md`·`docs/manual/ko/` 도 맞춘다)·docs/guides/web-behavior.md(화면 동작의 자세한 정본)·docs/guides/agent-guide.md(에이전트가 받는 것)·docs/guides/docker-deploy.md(설치·운영)·docs/guides/live-smoke.md(실연 절차·런 0회 하네스).
- 로컬 dev Gateway 는 스크래치에 설치한 openclaw CLI(`--dev`)로 돌린다 — 글로벌 설치 금지, 원격 Gateway 호스트는 사람이 만진다(live-smoke 「전제」·「원격 Gateway 에서 같은 절차를 돌릴 때 다른 점」).

사람 몫으로 남은 것:
- 실제 서버·도메인·프록시(Komodo)에 배포하고 docker-deploy.md 체크리스트를 따라 「사람이 한 번 따라 한 결과」 표를 채운다.
- 실기기 푸시(live-smoke 「네이티브 푸시 손 확인」)와 자동화가 원리상 못 재는 것(live-smoke 「사람이 눈·귀로 확인할 것」·「PWA·푸시(Phase 2 ④)」 절의 「사람이 볼 것」).
- 원격 Gateway 의 OpenClaw 판 확인과 핀 정책(plan.md 8장 「이월」 「플러그인·OpenClaw 버전」).
- 데스크톱 앱 — 실기기 확인(plan.md 8장 「이월」 「데스크톱 앱」 의 「사람이 확인할 것」).

다음: plan.md 8장 「다음 순서 — 실사용」 — ① 서버 배포·웹 확인 ② 쓰면서 나온 수정·기능 ③ 데스크톱·모바일 앱(로드맵 docs/superpowers/specs/2026-10-06-native-apps-roadmap.md — 데스크톱은 구현 완료, 모바일은 스펙 전). Codex·Hermes 어댑터는 미뤘다. 남은 문제는 plan.md 8장 「이월」 한곳에 적는다.
