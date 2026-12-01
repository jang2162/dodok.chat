# OpenClaw 플러그인 npm 배포 — 설계

작성 2026-11-30. 결정은 이 날 사용자와의 대화에서 나왔다(「npm 먼저로 진행」·「그대로 진행」). 제안으로 표시한 것은 조율자의 판단이고 사용자가 그대로 받아들였다.

## 1. 왜

- 「설정 → 연결」의 플러그인 칸이 늘 `플러그인 0.0.0` 이다 — `packages/openclaw-plugin/package.json` 이 `private: true`·`0.0.0` 이라 판 번호가 의미가 없다(2026-11-30 사용자 스크린샷).
- 플러그인은 서버 이미지 안 tgz 로만 나간다. 플러그인을 고치면 서버를 다시 배포해야 플러그인을 올릴 수 있다.
- 러너(`@dodok/runner`)는 이미 npm 판이고(`docs/guides/runner-release.md`), 「판 X · 최신 Y」·「업데이트」 흐름이 있다. 플러그인도 같은 꼴로 맞춘다. 계획서에도 「안정화 후 npm `@dodok/openclaw-plugin` 퍼블리시」로 적혀 있었다(`docs/guides/plan.md` 4장 「원격 배치」, ADR 0002 9절).

## 2. 목표 · 하지 않을 것 · 실패로 볼 것

**목표**
1. `@dodok/openclaw-plugin` 을 npm 에 판 번호를 붙여 낸다(태그 → CI).
2. 처음 설치(「새 토큰 발급」의 설치 한 줄)는 npm 판이 기본, 서버가 품은 tgz 는 접힌 대안.
3. 원격 업데이트는 npm `latest` 를 받는다. 화면은 「판 X · 최신 Y」 + 「업데이트」.
4. 지금 깔린 옛 플러그인(0.0.0)도 끊기지 않고 새 판으로 넘어온다.

**하지 않을 것**
- ClawHub 게시, Gateway RPC(`plugins.install`)로 하는 원격 설치 — 다음 단계(아래 4절 「접근」).
- 업데이트 스크립트(`stop → plugins install → start`)를 새로 짜는 것. 2026-11-30 의 「업데이트 중…」 멈춤(Gateway 2026.11.11) 원인 조사는 별건(plan.md 8장 「이월」).
- 플러그인과 서버를 같은 커밋으로 묶는 보장 — npm 판은 태그를 민 커밋의 빌드다.

**실패로 볼 것(돌아가도)**
- 옛 플러그인(0.0.0)이 새 서버에서 업데이트 길을 잃는다(손 설치 말고 넘어올 길이 없다).
- npm 에서 받은 파일을 검증 없이 Gateway 에 깐다 — 지금의 sha256 대조만큼 지켜야 한다.
- 서버와 프로토콜이 다른 npm 판이 조용히 붙지 못하고, 화면에는 「접속 안 됨」만 남는다.

## 3. 제약

- 브리지 hello 의 `protocol` 은 값이 정확히 같아야 붙는다(`packages/shared/src/bridge/index.ts` `z.literal(BRIDGE_PROTOCOL)`). npm 판이 서버와 커밋이 다르면 프로토콜이 바뀐 사이에서는 붙지 못한다(러너의 `PROTOCOL_MISMATCH` 와 같은 구조).
- 플러그인은 OpenClaw SDK 판에 묶인다 — 빌드 `openclaw.build.openclawVersion` 2026.11.10, `openclaw.compat.pluginApi` `>=2026.9.4`. OpenClaw 패키지 3종은 배포 Gateway 판과 정확 핀(AGENTS.md 「불변 규칙」).
- OpenClaw 에서 npm 은 「믿는 출처」가 아니다 — 비대화형 설치에 `--force` 가 든다(지금 tgz 설치와 같다, OpenClaw 문서 `docs/tools/plugin.md`). npm 설치는 `latest` 가운데 이 Gateway 와 맞는 가장 새 판을 고른다(`openclaw.install.minHostVersion`).
- 토큰은 어떤 명령의 argv·env 에도 싣지 않는다(설치 스크립트·`self-update.ts` 의 기존 규칙). 서버가 Gateway 호스트에 임의 명령을 돌리게 하지 않는다 — 서버가 보내는 것은 값뿐이고 스크립트 본문은 플러그인 코드가 만든다(`packages/openclaw-plugin/src/self-update.ts` 머리 주석).
- npm 조직 `dodok`·OIDC trusted publisher·`NPM_TOKEN` 은 러너에서 이미 쓴다(`docs/guides/runner-release.md` 「npm 쪽 사전 준비」). 새 패키지는 trusted publisher 를 패키지마다 등록해야 한다 — 첫 판은 토큰으로.

## 4. 접근

| 접근 | 무엇 | 득 | 실 |
| --- | --- | --- | --- |
| **A. npm (고름)** | 러너와 같은 태그 → CI → npm, 서버는 `latest` 를 본다 | 지금 있는 장치(npm 조직·워크플로·`latest.ts`·원격 업데이트 스크립트)를 거의 그대로. 급한 수정을 바로 낸다 | OpenClaw 에서 믿는 출처가 아니라 `--force`. 원격 업데이트는 여전히 우리 스크립트 |
| B. ClawHub | `clawhub package publish`, Gateway RPC 로 원격 설치 | 믿는 출처(`--force` 불필요), RPC 로 우리 스크립트를 걷어낼 수 있을지도 | 게시 뒤 검토·검증이 끝나야 설치 화면에 보인다. 서버의 Gateway 연결 권한으로 RPC 를 부를 수 있는지·재시작을 누가 하는지 모른다 |
| C. 그대로(서버 tgz) | 판 표시만 빌드 해시로 | 가장 작다 | 플러그인을 고칠 때마다 서버 배포. 판 개념이 없다 |

사용자가 A 를 골랐다(2026-11-30). B 는 A 위에 더할 수 있다(같은 패키지를 두 곳에 낸다) — 서버의 RPC 권한·재시작·검토 시간을 로컬 Gateway 로 확인한 뒤 따로 정한다.

## 5. 결정

### D1. 패키지·판·배포 (제안 — 사용자 승인)

- `packages/openclaw-plugin/package.json`: `private` 를 걷고 첫 판 `0.1.0`, `publishConfig`(공개·provenance)는 러너와 같은 꼴. `files` 는 지금처럼 번들(`dist/`)·`openclaw.plugin.json`·README·LICENSE 만. 런타임 의존은 번들에 들고(지금처럼 단일 번들), `openclaw` 는 피어/개발 의존 — 꾸러미에 SDK 를 넣지 않는다(빌더가 지금 번들 구성을 확인해 정한다).
- `openclaw.install.minHostVersion` 과 `openclaw.compat.pluginApi` 로 받는 Gateway 판을 밝힌다(OpenClaw 가 npm 설치 때 맞는 판을 고른다).
- 판을 올리는 기준은 러너와 같다 — 브리지 프로토콜이 바뀌거나 받는 Gateway 판이 바뀌면 minor 이상.
- 새 워크플로 `.github/workflows/plugin-publish.yml`: `plugin-v<판>` 태그. 순서는 `runner-publish.yml` 과 같다(태그 커밋이 `main` 에 있는가 → Node·pnpm 판 대조 → 태그와 `version` 대조 → frozen install → 플러그인 typecheck·test·build → publish → GitHub 릴리스). 액션은 커밋 SHA 핀.
- 운영 문서 `docs/guides/plugin-release.md`(새) — `runner-release.md` 꼴. AGENTS.md 「프로젝트 참조 문서」 표에 줄 하나(소스 `.ruler/AGENTS.md` 를 고치고 `pnpm exec guideline apply`).

### D2. 처음 설치 — npm 기본, 서버 tgz 는 대안 (제안 — 사용자 승인)

- 설치 스크립트(`apps/server/src/modules/setup/plugin-install-script.ts`, `GET /api/v1/setup/plugin-install.sh`)는 그대로 계정 설정·토큰을 넣고, **받는 곳만** 기본을 npm 으로 바꾼다 — 받는 길은 D8, 판과 무결성 값은 서버가 D6·D7 로 고른 것을 스크립트에 값으로 박는다(서버가 맞는 판을 모르면 설치 상자가 서버 tgz 갈래만 보인다).
- 서버가 품은 tgz 설치는 같은 스크립트의 다른 갈래로 남긴다(`DODOK_PLUGIN_SOURCE=server` 처럼 env 로 고른다 — 이름은 빌더). 「설정 → 연결」의 설치 상자에 접힌 「서버와 같은 빌드로 설치」(러너 상세와 같은 꼴).
- npm 설치도 받은 파일을 검증한다 — 빌더가 `openclaw plugins install npm:…` 이 무결성을 보는지 확인하고, 보지 않으면 스크립트가 레지스트리 메타의 `dist.integrity` 로 받은 tgz 를 대조한 뒤 로컬 경로로 설치한다(D3 의 업데이트와 같은 길이면 더 좋다).

### D3. 원격 업데이트 — npm 판 (제안 — 사용자 승인)

- 서버는 npm `@dodok/openclaw-plugin` 에서 D6 대로 고른 판(자기 프로토콜과 맞는 가장 새 안정 판)을 1시간 쥔다 — `apps/server/src/modules/runners/latest.ts` 를 일반화하거나 같은 꼴로 하나 더(실패도 잠깐 쥔다, dev:fake·시험은 고정 값).
- 화면(Gateway 상세 「플러그인」 칸): 「플러그인 <판> · 최신 <판>」, 최신이 더 높으면 「업데이트」. 같으면 단추 없음. 최신을 모르면 「최신 알 수 없음」.
- 서버 → 플러그인 `plugin.update` 페이로드에 npm 갈래를 더한다 — `{ npm: { version, integrity } }`(D7 — 지금의 `{ sha256 }` 는 서버 tgz 갈래로 남긴다). 새 플러그인은 그 판의 tgz 를 **레지스트리에서 직접** 받고(D8), 서버가 준 `integrity` 로 대조한 뒤 지금의 스크립트(`self-update.ts`)에 검증된 경로를 넘긴다. 레지스트리 주소는 플러그인 코드 상수(서버가 바꾸지 못한다).
- 새 브리지 능력(예 `npmUpdate`)을 hello 에 싣는 플러그인에만 npm 갈래를 보낸다. 능력이 없는 플러그인에는 지금처럼 서버 tgz 갈래(D5).
- 판 비교는 semver. 프리릴리스는 `latest` 로 올리지 않는다(러너와 같다).

### D4. 「같은 빌드인가」 → 판·프로토콜 (제안 — 사용자 승인)

- npm 판으로 붙은 플러그인은 서버 tgz 와 sha256 이 다른 것이 정상이다 — 「다른 빌드입니다 — 「새 토큰 발급」의 설치 명령을 다시 돌리세요」 경고를 걷고, 러너처럼 「서버와 다른 빌드입니다 — npm 판이면 정상입니다」 안내(경고 아님)로. 서버 tgz 로 깐 플러그인(판이 서버 빌드와 같은 커밋)은 「서버와 같은 빌드입니다」 그대로.
- 프로토콜이 달라 붙지 못한 플러그인: 서버가 hello 를 거절할 때 그 Gateway 에 「이 플러그인 판(<판>)은 서버와 프로토콜이 다릅니다 — 업데이트하거나 서버와 같은 빌드로 다시 설치하세요」를 남긴다(운영 사건 또는 Gateway 상세의 상태 — 빌더가 지금 거절이 어디에 남는지 보고 정한다). 원격 업데이트는 붙어 있어야 되므로 이때는 손 설치 안내.

### D5. 옛 플러그인(0.0.0)에서 넘어오기 (제안 — 사용자 승인)

- 지금 깔린 플러그인은 `npmUpdate` 능력이 없고 `{ sha256 }` 갈래만 안다. 서버는 그 플러그인에 지금처럼 **서버 tgz 갈래**로 업데이트를 준다 — 서버 이미지가 품은 tgz 가 이 설계가 들어간 새 플러그인이므로, 한 번 업데이트하면 npm 갈래를 아는 판이 된다. 그다음부터 npm.
- 그래서 서버 tgz(빌드·`/api/v1/setup/plugin.tgz`·sha256 대조)는 지우지 않는다.

### D6. 서버는 자기와 맞는 판만 내민다 (조율자 판단 — 검토 질문 1·2)

- 지금 hello(`BridgeHello`)에는 `protocol` 이 없고, 어긋남은 플러그인 쪽(`packages/openclaw-plugin/src/bridge-client.ts` hello 결과 대조)에서만 끝나 서버는 모른다. 그래서 **어긋난 판을 깔지 않는 것**을 막는 자리로 삼는다.
- 플러그인 `package.json` 에 브리지 프로토콜을 밝힌다(예 `"dodok": { "bridgeProtocol": 1 }` — 값은 빌드 때 shared `BRIDGE_PROTOCOL` 에서 넣고 `check-pack` 이 대조).
- 서버는 `latest` 대신 **레지스트리의 판 목록(`/@dodok%2fopenclaw-plugin` 메타)에서 「프로토콜이 자기와 같은 가장 새 안정 판」** 을 「최신」으로 쥔다(1시간). 그런 판이 없으면 「최신 알 수 없음」이 아니라 「이 서버와 맞는 npm 판이 없습니다 — 서버와 같은 빌드로 설치하세요」.
- 업데이트 단추는 그 판의 `openclaw.install.minHostVersion`(있으면)·`openclaw.compat.pluginApi` 를 hello 의 `gatewayVersion` 과 대조해 맞을 때만 연다. 맞지 않으면 「이 Gateway 판(<판>)에는 깔 수 없습니다 — Gateway 를 올리세요」. `gatewayVersion` 이 없으면(옛 플러그인) 막지 않고 플러그인 쪽 설치 결과에 맡긴다.
- 처음 설치(D2)도 같은 판을 쓴다 — 서버가 고른 판을 스크립트에 박는다. 그래서 「판을 박으면 OpenClaw 의 맞추기를 건너뛴다」는 서버 쪽 대조로 대신한다(스크립트를 받는 시점에는 Gateway 판을 모르므로 스크립트가 `openclaw --version` 으로 대조하고 맞지 않으면 멈춘다).
- 그래도 붙지 못한 경우(손으로 다른 판을 깐 경우 등)를 서버가 알 수 있게 hello 에 선택 필드 `protocol` 을 더하고, 서버가 다르면 그 Gateway 상세에 「이 플러그인 판(<판>)은 서버와 프로토콜이 다릅니다」를 남긴 뒤 거절한다(옛 플러그인은 필드가 없어 지금처럼).

### D7. 무결성 기대값은 서버가 준다 (조율자 판단 — 검토 질문 3)

- 지금의 「서버가 준 sha256 ↔ 받은 파일」처럼 기대값과 파일의 출처를 가른다. 서버가 D6 에서 판을 고를 때 그 판의 `dist.integrity`(sha512)도 쥐고, `plugin.update` 페이로드(`{ npm: { version, integrity } }`)와 처음 설치 스크립트에 값으로 싣는다. 플러그인·스크립트는 레지스트리에서 받은 tgz 를 그 값과 대조한다. 레지스트리가 서버와 Gateway 호스트에 서로 다른 것을 주면 실패한다.

### D8. 받는 곳은 `registry.npmjs.org` 하나, 자동 대체 없음 (조율자 판단 — 검토 질문 4)

- 처음 설치와 원격 업데이트 모두 **같은 길**로 받는다 — 레지스트리 메타의 `dist.tarball` 을 `https://registry.npmjs.org/` 아래에서만 받고(그 밖의 주소면 실패), D7 의 값으로 대조한 뒤 **로컬 경로로** `openclaw plugins install <tgz> --force --accept-capabilities`. `openclaw plugins install npm:…` 은 쓰지 않는다(호스트 npm 설정·미러를 따라 두 길이 갈라지므로).
- 받기에 실패하면 서버 tgz 로 자동으로 떨어지지 않는다 — 실패 사유(「npm 레지스트리에 닿지 못했습니다 — 서버와 같은 빌드로 설치하세요」)를 보이고, 사람이 접힌 「서버와 같은 빌드로 설치」를 고른다. 미러만 닿는 Gateway 는 이번 범위 밖(서버 tgz 갈래로 쓴다) — 운영 문서에 적는다.
- D2 의 「npm 설치가 무결성을 보는지 확인」은 이 결정으로 필요 없어졌다.

## 6. 빌더 몫(정해지지 않은 것)

- 번들·꾸러미 구성(D1)과 `check-pack` 같은 publish 전 확인(러너 `scripts/check-pack.mjs` 꼴).
- 설치 스크립트의 npm 갈래 모양(D2·D8 — 받기·대조·로컬 설치).
- `latest` 쥐기를 러너와 함께 일반화할지(D3), 거절된 hello 를 어디에 보일지(D4).
- 문서: `docs/guides/docker-deploy.md` 「[웹 → B] 플러그인 설치」·업데이트 절, `docs/manual/user-guide.md` 「연결」 절, `/llms.txt`(웹 지침 `docs/guideline/web/00-llms-txt.md` — 설치 방법이 바뀐다), plan.md 8장 완료 줄과 「이월」의 「플러그인 판 번호가 늘 `0.0.0`」 항목 닫기.
- 실연: 로컬 dev Gateway(스크래치 openclaw CLI `--dev`, 런 0회)에서 npm 갈래 설치·업데이트를 재려면 실제 npm 판이 있어야 한다 — 로컬 레지스트리(verdaccio 등)나 `file:` 대체로 흉내 낼지 빌더가 정한다. 첫 실제 판은 사람이 태그를 민다.

## 7. 구현과 맞춘 것 (2026-12-01)

- **판 고르기(D6)** — shared `selectPluginRelease`(`packages/shared/src/plugin-npm/index.ts`)가 메타의 `versions[*]` 에서 `dodok.bridgeProtocol` 이 같고 프리릴리스가 아니며 `dist.tarball` 이 `https://registry.npmjs.org/` 아래이고 `dist.integrity` 가 sha512 인 가장 높은 판을 고른다. 서버는 `apps/server/src/modules/setup/plugin-latest.ts` 로 1시간 쥔다 — 러너 `latest.ts` 를 `createHeldRegistryValue` 로 일반화해 둘이 같은 쥐기를 쓴다. 「맞는 판 없음」(null)은 실패가 아니라 1시간 쥔다.
- **플러그인 쪽 받기(D3·D8)** — 메타 전체 대신 그 판의 문서(`…/@dodok%2fopenclaw-plugin/<판>`)를 받는다(작고 브리지 ack 상한 안에 든다). tarball 은 리다이렉트를 따르지 않고 16 MiB(0.1.0 꾸러미 약 240 KB 의 60배 넘게)를 넘으면 받다가 끊는다. 레지스트리로는 토큰을 보내지 않는다.
- **처음 설치(D2)** — 설치 스크립트는 부팅 때 한 번이 아니라 요청마다 렌더한다(서버가 고른 판이 바뀐다). 품은 tgz 가 없어도 npm 판이 있으면 200(npm 갈래만). npm 갈래는 6번의 번들 sha256 대조를 건너뛴다. `openclaw --version` 을 읽지 못하면 멈춘다.
- **프로토콜 거절 알림(D4·D6)** — 운영 사건이 아니라 그 Gateway 연결 상세의 상태 `bridge.rejected {version, protocol, at}` 로 남긴다(맞는 hello 가 붙으면 사라지는 상태라서). 브리지는 `PROTOCOL_MISMATCH` 로 답하고 끊는다. 플러그인은 백오프 상한(10초)마다 다시 붙으므로 같은 판·프로토콜의 거듭 거절은 `at` 만 바꾸고 warn·상태 방출은 첫 거절에만 한다. hello 전에 끝난 연결의 끊김도 상태를 방출하지 않는다.
- **상태 응답** — `SetupStatus.pluginRelease`(available·none·unknown), `gateways[].pluginNpm {installable, reason}`, `bridge.plugin.npmUpdate`, `bridge.rejected`. 문구 상수는 shared.
- **npm 갈래 플러그인 + 맞는 판 없음/모름** — 서버 tgz 로 대신 보내지 않고 409(문구). 레지스트리 실패면 상태 응답과 같은 `npmGate` 로 「최신 판을 알 수 없습니다」 쪽 문구다. 같은·낮은 판이면 409 `invalid_version`.
- **읽지 못하는 Gateway 판(D6)** — 플러그인이 보낸 `gatewayVersion` 이 세 수 꼴(`N.N.N`, 꼬리 `-…`·`+…` 허용)이 아니면 없는 것과 같이 막지 않는다(`releaseInstallableOn`). 설치 스크립트가 `openclaw --version` 으로 다시 대조한다.
- **업데이트 끝 판정** — 「목표 판으로 다시 붙음」도 끝으로 친다(npm 판은 서버 번들 sha 와 다르다).
- **꾸러미(D1)** — `openclaw` 는 `devDependencies` 에만(`peerDependencies` 면 npm 7+ 가 SDK 를 받아 깐다), `check-pack.mjs` 가 꾸러미 의존의 `openclaw` 를 거른다. `check-pack` 은 shared `BRIDGE_PROTOCOL` 을 `common.ts` 줄에서 읽는다(node 가 shared TS 를 바로 import 하지 못한다).
- **릴리스 노트** — 별도 스크립트 없이 워크플로 안에서, `--latest=false`(러너 릴리스가 「Latest」를 쥔다).
- **안 한 것** — `/llms.txt` 는 여전히 부팅 때 렌더한다(npm 판 값을 싣지 않고 스크립트의 두 갈래를 글로 말한다). 서버에 플러그인 파일이 없으면 그 절은 「서버에 파일이 없습니다」로 멈춘다 — npm 판만 있는 서버에서도 그렇다(이미지는 늘 파일을 품으므로 개발 서버에서만 난다).
