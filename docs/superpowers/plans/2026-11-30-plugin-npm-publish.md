# OpenClaw 플러그인 npm 배포 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. 이 저장소에서는 Orca 워커가 태스크를 실행한다(AGENTS.md 「작업 방식」).

**Goal:** `@dodok/openclaw-plugin` 을 npm 에 판 번호로 내고, 처음 설치·원격 업데이트가 서버와 프로토콜이 맞는 npm 판을 서버가 준 무결성 값으로 대조해 깔게 한다.

**Architecture:** shared 가 npm 메타에서 「서버 프로토콜과 맞는 가장 새 안정 판」을 고르는 순수 함수와 계약(hello `protocol`, 능력 `npmUpdate`, `plugin.update` 의 npm 갈래)을 갖는다. 서버는 그 판·`dist.integrity` 를 1시간 쥐고 화면·설치 스크립트·`plugin.update` 에 싣는다. 플러그인은 `registry.npmjs.org` 에서 받은 tgz 를 그 값으로 대조한 뒤 기존 업데이트 스크립트에 넘긴다. 서버 tgz 갈래는 옛 플러그인과 「서버와 같은 빌드로 설치」를 위해 남는다.

**Tech Stack:** pnpm 모노레포 TypeScript, Zod, Fastify, Socket.IO, esbuild 번들, vitest, React(웹), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-11-30-plugin-npm-publish-design.md`(D1~D8). 실행자는 계획과 스펙을 함께 읽는다.

## Global Constraints

- 패키지 이름 `@dodok/openclaw-plugin`, 첫 판 `0.1.0`, 태그 `plugin-v<판>`, 워크플로 `.github/workflows/plugin-publish.yml`(`runner-publish.yml` 꼴, 액션은 커밋 SHA 핀).
- 받는 곳은 `https://registry.npmjs.org/` 하나 — 메타 `https://registry.npmjs.org/@dodok%2fopenclaw-plugin`, `dist.tarball` 이 그 아래가 아니면 실패(D8). 레지스트리 주소는 플러그인·스크립트 코드 상수, 서버가 바꾸지 못한다.
- 무결성 기대값은 서버가 준다 — `dist.integrity`(`sha512-<base64>`)(D7). 받는 쪽은 그 값과 대조한다.
- 서버의 「최신」= 메타에서 `dodok.bridgeProtocol === BRIDGE_PROTOCOL` 이고 프리릴리스가 아닌 가장 새 판(D6). 쥐는 시간 1시간, 실패 5분(러너 `apps/server/src/modules/runners/latest.ts` 와 같은 값).
- 받기 실패 시 서버 tgz 로 자동으로 떨어지지 않는다(D8).
- 문구(스펙 그대로): 「서버와 다른 빌드입니다 — npm 판이면 정상입니다」, 「이 서버와 맞는 npm 판이 없습니다 — 서버와 같은 빌드로 설치하세요」, 「이 Gateway 판(<판>)에는 깔 수 없습니다 — Gateway 를 올리세요」, 「이 플러그인 판(<판>)은 서버와 프로토콜이 다릅니다」, 「npm 레지스트리에 닿지 못했습니다 — 서버와 같은 빌드로 설치하세요」.
- 토큰은 어떤 명령의 argv·env 에도 싣지 않는다. 서버가 보내는 것은 값뿐이고 스크립트 본문은 플러그인·서버 코드가 만든다.
- shared 는 Node 전용 API 금지(해시 대조·네트워크는 플러그인·서버 쪽).
- 옛 플러그인(`npmUpdate` 능력 없음)에는 지금처럼 `{ sha256 }` 갈래만(D5).

## Review Focus

1. **`latest` 가 서버보다 새 프로토콜일 때** — 서버는 그 판을 내밀지 않고 자기 프로토콜의 가장 새 판을 「최신」으로 보인다(Task 1·4 시험).
2. **레지스트리가 다른 호스트의 `dist.tarball` 을 줄 때** — 플러그인·설치 스크립트 모두 받기 전에 실패한다(Task 3·6 시험).
3. **무결성 불일치·잘린 다운로드** — Gateway 를 건드리지 않고 ack/스크립트가 사유로 끝난다(Task 3·6 시험).
4. **Gateway 판이 그 판의 `minHostVersion` 보다 낮을 때** — 화면 단추가 잠기고 문구를 보인다, 설치 스크립트는 멈춘다(Task 5·6 시험).
5. **옛 플러그인(0.0.0, 능력 없음)** — 서버가 sha256 갈래로만 업데이트를 보내고 npm 갈래를 보내지 않는다(Task 5 시험).

---

### Task 1: shared — 계약과 판 고르기

**Files:**
- Modify: `packages/shared/src/bridge/index.ts`(`BridgeCapability` 에 `"npmUpdate"`, `BridgeHello` 에 `protocol: z.number().int().optional()`, `PluginUpdate` 를 `{ sha256 }` | `{ npm: { version, integrity } }` 유니온으로)
- Create: `packages/shared/src/plugin-npm/index.ts`(+ `packages/shared/src/index.ts` 내보내기)
- Test: `packages/shared/test/plugin-npm.test.ts`, `packages/shared/test/bridge.test.ts`

**Interfaces:**
- Produces:
  - `PLUGIN_NPM_NAME = "@dodok/openclaw-plugin"`, `NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org"`, `PLUGIN_NPM_META_URL = "https://registry.npmjs.org/@dodok%2fopenclaw-plugin"`
  - `NpmIntegrity`(Zod — `/^sha512-[A-Za-z0-9+/]+={0,2}$/`)
  - `type PluginNpmRelease = { version: string; integrity: string; tarball: string; minHostVersion?: string; pluginApi?: string }`
  - `selectPluginRelease(meta: unknown, protocol: number): PluginNpmRelease | null` — 메타(`versions[v].dodok.bridgeProtocol`, `versions[v].dist`, `versions[v].openclaw.install.minHostVersion`, `versions[v].openclaw.compat.pluginApi`)에서 프로토콜이 같고 프리릴리스가 아닌 가장 높은 semver. `dist.tarball` 이 `NPM_REGISTRY_ORIGIN + "/"` 로 시작하지 않는 판은 건너뛴다. 메타가 틀리면 null.
  - `compareSemver(a: string, b: string): number`, `satisfiesMinimum(version: string, min: string): boolean`(`>=x.y.z` 꼴 범위와 맨 판 둘 다 받는다 — OpenClaw 판 `2026.11.10` 같은 세 자리 수)
  - `PluginUpdate` 유니온 타입, 능력 `"npmUpdate"`

- [ ] **Step 1: 실패하는 시험** — `plugin-npm.test.ts`: `selectPluginRelease` 가 ① 프로토콜 1·2 가 섞인 메타에서 1 의 가장 새 판 ② `0.3.0-beta.1` 건너뜀 ③ `tarball` 이 `https://evil.example/…` 인 판 건너뜀 ④ 맞는 판이 없으면 null ⑤ `meta` 가 `{}`·문자열이면 null. `satisfiesMinimum("2026.11.10", ">=2026.9.4") === true`, `satisfiesMinimum("2026.9.3", "2026.9.4") === false`. `bridge.test.ts`: `PluginUpdate.parse({ npm: { version: "0.1.0", integrity: "sha512-AAAA" } })` 통과, `{ npm: { version: "0.1.0", integrity: "md5-x" } }` 실패, 옛 `{ sha256 }` 통과, hello 의 `protocol` 없음·있음 둘 다 통과, 모르는 능력은 버림(기존 규칙 그대로).
- [ ] **Step 2:** `pnpm -F @dodok/shared test` — 새 시험 실패 확인.
- [ ] **Step 3:** 구현(위 시그니처).
- [ ] **Step 4:** `pnpm -F @dodok/shared test` 통과, 실행 수 기록.
- [ ] **Step 5:** `git add packages/shared/src/bridge/index.ts packages/shared/src/plugin-npm/index.ts packages/shared/src/index.ts packages/shared/test/plugin-npm.test.ts packages/shared/test/bridge.test.ts && git commit -m "feat(shared): plugin npm release selection and update contract"`

### Task 2: 플러그인 패키지·hello·배포 장치

**Files:**
- Modify: `packages/openclaw-plugin/package.json`(`private` 제거, `version: "0.1.0"`, `"dodok": { "bridgeProtocol": 1 }`, `openclaw.install.minHostVersion: "2026.9.4"`, `publishConfig` 러너와 같은 꼴, `repository`·`license`, `prepublishOnly` 가 build + check-pack, `files` 에 README·LICENSE)
- Modify: `packages/openclaw-plugin/scripts/build.mjs`(`__DODOK_PLUGIN_VERSION__` 을 package.json 판으로 — 지금 값 확인)
- Create: `packages/openclaw-plugin/scripts/check-pack.mjs`(러너 `packages/claude-runner/scripts/check-pack.mjs` 꼴 — 꾸러미 파일 목록, 번들 판 = package.json 판, `dodok.bridgeProtocol === BRIDGE_PROTOCOL`, `dependencies` 에 `workspace:` 없음, `openclaw` 를 꾸러미에 넣지 않음), `packages/openclaw-plugin/README.md`, `packages/openclaw-plugin/LICENSE`
- Modify: `packages/openclaw-plugin/src/channel.ts`(hello 에 `protocol: BRIDGE_PROTOCOL`, 능력에 `"npmUpdate"` — `DODOK_BRIDGE_CAPABILITIES`)
- Create: `.github/workflows/plugin-publish.yml`, `docs/guides/plugin-release.md`(`docs/guides/runner-release.md` 꼴)
- Modify: `.ruler/AGENTS.md`(「프로젝트 참조 문서」 표에 `docs/guides/plugin-release.md` 한 줄) → `pnpm exec guideline apply`
- Test: `packages/openclaw-plugin/test/channel.test.ts`(hello 단언), `packages/openclaw-plugin/test/check-pack.test.ts`(새 — check-pack 이 판 어긋남·프로토콜 어긋남·`workspace:` 를 거른다)

**Interfaces:**
- Consumes: Task 1 의 `BRIDGE_PROTOCOL`·능력 `"npmUpdate"`.
- Produces: 꾸러미 `package.json` 의 `dodok.bridgeProtocol`·`openclaw.install.minHostVersion`(Task 1 `selectPluginRelease` 가 읽는 자리).

- [ ] **Step 1:** 실패하는 시험 — hello 에 `protocol: 1`·능력 `npmUpdate`, check-pack 거름 셋.
- [ ] **Step 2:** `pnpm -F @dodok/openclaw-plugin test` 실패 확인.
- [ ] **Step 3:** 구현. `pnpm -F @dodok/openclaw-plugin publish --dry-run --no-git-checks` 로 꾸러미 확인(올리지 않는다).
- [ ] **Step 4:** 시험 통과·dry-run 파일 목록 기록. 워크플로는 `runner-publish.yml` 과 단계별로 대조해 보고에 적는다(실행은 사람이 첫 태그를 밀 때).
- [ ] **Step 5:** 경로를 적어 stage, `git commit -m "build(plugin): publish @dodok/openclaw-plugin to npm"`.

### Task 3: 플러그인 — npm 갈래 원격 업데이트

**Files:**
- Modify: `packages/openclaw-plugin/src/bridge-client.ts`(`plugin.update` 가 유니온을 받는다)
- Modify: `packages/openclaw-plugin/src/self-update.ts`(새 `fetchNpmPluginTgz`, 이어 기존 스크립트)
- Test: `packages/openclaw-plugin/test/self-update.test.ts`, `packages/openclaw-plugin/test/bridge-client.test.ts`(있으면 — 없으면 self-update 시험에 갈래 판정)

**Interfaces:**
- Consumes: Task 1 `PluginUpdate`, `NPM_REGISTRY_ORIGIN`, `PLUGIN_NPM_META_URL`, `NpmIntegrity`.
- Produces: `fetchNpmPluginTgz(input: { version: string; integrity: string; dir: string; fetch?: typeof fetch }): Promise<{ ok: true; path: string } | { ok: false; message: string }>` — 메타 `PLUGIN_NPM_META_URL` 에서 그 판의 `dist.tarball` 을 읽고(`NPM_REGISTRY_ORIGIN + "/"` 밖이면 실패), 받은 바이트의 sha512 base64 를 `integrity` 와 대조. 상한은 기존 `FETCH_TIMEOUT_MS`. 실패 문구는 Global Constraints 의 「npm 레지스트리에 닿지 못했습니다 — …」(닿지 못함)·「받은 파일이 서버가 알려 준 무결성과 다릅니다」(대조 실패)·「npm 메타의 받을 주소가 registry.npmjs.org 가 아닙니다」.

- [ ] **Step 1:** 실패하는 시험 — 가짜 fetch 로 ① 정상 → 검증된 경로 + 스크립트 띄움 ② 무결성 불일치 → ack `ok:false` + 스크립트 안 띄움 ③ 다른 호스트 tarball → 받기 전에 실패 ④ 메타 404·시간 초과 → 닿지 못함 문구 ⑤ `{ sha256 }` 갈래는 지금과 같다.
- [ ] **Step 2:** 실패 확인 → **Step 3:** 구현 → **Step 4:** `pnpm -F @dodok/openclaw-plugin test` 통과, 무결성 대조 줄을 되돌려 ② 가 깨지는지 실증·복구.
- [ ] **Step 5:** `git commit -m "feat(plugin): update from npm with server-supplied integrity"`(경로 명시).

### Task 4: 서버 — 맞는 npm 판 쥐기

**Files:**
- Create: `apps/server/src/modules/setup/plugin-latest.ts`(러너 `latest.ts` 와 같은 꼴 — 공통으로 뺄 수 있으면 `apps/server/src/modules/runners/latest.ts` 와 함께 일반화하고 보고)
- Modify: `apps/server/src/app.ts`(만들어 넘기기), `apps/server/scripts/dev-fake.ts`(고정 값 — 프로토콜 맞는 판 `0.1.0`)
- Test: `apps/server/test/setup.plugin-latest.test.ts`

**Interfaces:**
- Consumes: Task 1 `selectPluginRelease`, `PLUGIN_NPM_META_URL`, `BRIDGE_PROTOCOL`.
- Produces: `createLatestPluginRelease(opts: { fetch?: typeof fetch; now?: () => number; url?: string; fixed?: PluginNpmRelease | null }): { get(): Promise<PluginNpmRelease | null>; peek(): { value: PluginNpmRelease | null | undefined; fresh: boolean } }` — TTL 1시간, 실패 5분, 동시 요청 하나.

- [ ] **Step 1:** 실패하는 시험 — 1시간 안 재요청 없음, 실패 5분 쥠, 새 프로토콜 `latest` 를 건너뛰고 자기 프로토콜 판, 맞는 판 없음 → null, `fixed`.
- [ ] **Step 2~4:** 실패 확인 → 구현 → 통과.
- [ ] **Step 5:** `git commit -m "feat(server): hold the newest protocol-compatible plugin release"`.

### Task 5: 서버 — 상태·원격 업데이트·프로토콜 거절

**Files:**
- Modify: `apps/server/src/modules/setup/status.ts`(Gateway 의 플러그인 줄: 판·최신·`npm` 안내·Gateway 판 대조 결과), `apps/server/src/modules/connections/remote-updates.ts`(`gatewayView`·업데이트 시작이 능력 `npmUpdate` 면 `{ npm: { version, integrity } }`, 아니면 `{ sha256 }`), `apps/server/src/modules/gateways/routes.ts`(업데이트 라우트가 Gateway 판 대조 — 맞지 않으면 409 와 문구), `packages/openclaw-adapter/src/bridge/server.ts`(hello `protocol` 이 있고 `BRIDGE_PROTOCOL` 과 다르면 거절하고 그 사실을 서버로 알림 — 알림 자리는 지금 거절·사건 경로를 보고 정한다)
- Modify: `packages/shared/src/setup/*` 또는 상태 응답 스키마가 있는 곳(웹이 읽는 필드 — `plugin.npm?: { latest: string | null; installable: boolean; reason?: string }` 꼴, 이름은 구현자가 기존 스키마에 맞춘다)
- Test: `apps/server/test/setup.status.test.ts`, `apps/server/test/setup.routes.test.ts`, 원격 업데이트를 재는 기존 시험(`grep -rln "plugin.update" apps/server/test packages/openclaw-adapter/test`), `packages/openclaw-adapter/test/` 의 hello 시험, `apps/server/test/roles.matrix.test.ts`(라우트 권한이 지나면)

**Interfaces:**
- Consumes: Task 4 `createLatestPluginRelease`, Task 1 `satisfiesMinimum`·`PluginUpdate`.
- Produces: 상태 응답의 플러그인 npm 필드(Task 7 이 그린다).

- [ ] **Step 1:** 실패하는 시험 — ① 능력 있는 플러그인 → `plugin.update` 가 npm 갈래(판·무결성은 Task 4 값) ② 능력 없는 플러그인 → sha256 갈래(Review Focus 5) ③ `gatewayVersion` 이 `minHostVersion` 미만 → 업데이트 409 「이 Gateway 판(<판>)에는 깔 수 없습니다 — Gateway 를 올리세요」, 상태는 `installable:false`(Review Focus 4) ④ 맞는 판 없음 → 「이 서버와 맞는 npm 판이 없습니다 — …」 ⑤ npm 판으로 붙은 플러그인은 「다른 빌드」 경고 대신 「서버와 다른 빌드입니다 — npm 판이면 정상입니다」 ⑥ hello `protocol: 2` → 거절 + 그 Gateway 에 「이 플러그인 판(<판>)은 서버와 프로토콜이 다릅니다」, `protocol` 없음 → 지금처럼.
- [ ] **Step 2~4:** 실패 확인 → 구현 → 통과. ① 의 능력 판정을 되돌려 ② 와 섞이는지 실증·복구.
- [ ] **Step 5:** `git commit -m "feat(server): npm plugin updates gated on protocol and Gateway version"`.

### Task 6: 설치 스크립트 — npm 기본, 서버 tgz 대안

**Files:**
- Modify: `apps/server/src/modules/setup/plugin-install-script.ts`(입력에 `npm?: PluginNpmRelease`, 기본 갈래 npm — 받기·대조·`openclaw --version` 대 `minHostVersion`·로컬 경로 설치. `DODOK_PLUGIN_SOURCE=server` 면 지금의 서버 tgz 갈래. `npm` 이 없으면 서버 tgz 만), 그 라우트(`apps/server/src/modules/setup/routes.ts`)가 Task 4 값을 넘긴다
- Test: `apps/server/test/setup.plugin-install-script.test.ts`(가짜 openclaw·curl 위 bash — 기존 꼴)

**Interfaces:**
- Consumes: Task 4 값, Task 1 상수.
- Produces: 설치 상자의 두 명령(npm 기본 한 줄, 접힌 「서버와 같은 빌드로 설치」 줄)의 모양 — Task 7.

- [ ] **Step 1:** 실패하는 시험 — ① npm 갈래 정상 설치(받은 tgz 를 sha512 대조 후 `plugins install <로컬 경로> --force --accept-capabilities`) ② 무결성 불일치 → 설치 없이 0 아닌 종료와 문구 ③ tarball 이 다른 호스트 → 받기 전에 멈춤 ④ `openclaw --version` 이 `minHostVersion` 미만 → 멈춤 ⑤ `DODOK_PLUGIN_SOURCE=server` → 지금 갈래 그대로 ⑥ 토큰이 argv·env 에 새지 않음(기존 시험 유지).
- [ ] **Step 2~4:** 실패 확인 → 구현 → 통과(셸에서 sha512 는 `node -e` 로 — 스크립트가 이미 `node` 를 요구한다).
- [ ] **Step 5:** `git commit -m "feat(server): install the plugin from npm by default"`.

### Task 7: 웹 — 플러그인 칸·설치 상자

**Files:**
- Modify: `apps/web/src/features/setup/GatewayCard.tsx`(「플러그인 <판> · 최신 <판>」·「업데이트」·잠김 문구·npm 안내·프로토콜 거절 문구, 설치 상자는 npm 기본 + 접힌 「서버와 같은 빌드로 설치」 — 러너 카드 `RunnerTokenList.tsx` 의 접힌 꼴을 따른다)
- Test: `apps/web/src/features/setup/connection.test.tsx`

**Interfaces:**
- Consumes: Task 5 상태 필드, Task 6 명령 두 줄.

- [ ] **Step 1:** 실패하는 시험 — 판·최신 표시, 최신이 같으면 단추 없음, `installable:false` 면 단추 잠김 + 문구, 맞는 판 없음 문구, npm 판 안내(경고 띠 아님), 접힌 서버 빌드 설치.
- [ ] **Step 2~4:** 실패 확인 → 구현 → `pnpm -F @dodok/web test` 통과.
- [ ] **Step 5:** `git commit -m "feat(web): show plugin npm version and update"`.
- [ ] **Step 6: 브라우저 확인** — dev:fake + 웹을 이 워크트리 전용 포트로(AGENTS.md 「웹 손 확인」, `localhost`), 플러그인 칸·업데이트 단추·설치 상자를 본다. 네가 연 탭은 네가 닫는다.

### Task 8: 문서·이월

**Files:**
- Modify: `docs/guides/docker-deploy.md`(「[웹 → B] 플러그인 설치·브리지 토큰」·업데이트 절 — npm 기본, 미러만 닿는 Gateway 는 서버 빌드 갈래, 무결성은 서버가 준다), `docs/manual/user-guide.md`(「연결」 절의 플러그인 칸), `/llms.txt` 를 만드는 곳(`apps/server/src/modules/setup/llms.ts` — 설치 방법), `docs/guides/plan.md`(8장 완료 한 줄, 「이월」의 「플러그인 판 번호가 늘 `0.0.0`」 닫기), 스펙 「구현과 맞춘 것」 장(실제와 달라진 것)
- Test: `apps/server/test/setup.llms.test.ts`(바뀌면)

- [ ] **Step 1:** 문서 갱신, `---` 앞 빈 줄·표 줄 눈으로.
- [ ] **Step 2:** 전체 검증 — `pnpm lint`·`pnpm fmt:check`·`pnpm typecheck`, 그 뒤 따로 `pnpm exec turbo run test --continue`. 패키지별 실행 수.
- [ ] **Step 3:** `git commit -m "docs: plugin npm publish"`.
