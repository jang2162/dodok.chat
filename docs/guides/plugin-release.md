# 플러그인 npm 배포 — `@dodok/openclaw-plugin`

OpenClaw 채널 플러그인(`packages/openclaw-plugin`)을 npm 패키지 `@dodok/openclaw-plugin` 으로 올리는 절차다. 올리는 일은 GitHub Actions(`.github/workflows/plugin-publish.yml`)가 하고, 사람은 판을 올려 태그를 민다. 설계는 `docs/superpowers/specs/2026-11-30-plugin-npm-publish-design.md`(D1~D8).

설정 → 에이전트와 연결의 「새 토큰 발급」 설치 한 줄과 Gateway 상세의 「업데이트」는 이 npm 판을 기본으로 깐다. 서버 이미지가 품은 tgz(`GET /api/v1/setup/plugin.tgz`)는 따로 돈다 — 그 tgz 는 서버와 **같은 커밋**의 빌드이고 npm 판은 태그를 민 커밋의 빌드다. 설치 상자의 접힌 「서버와 같은 빌드로 설치」와, `npmUpdate` 능력이 없는 옛 플러그인(0.0.0)의 원격 업데이트가 그 tgz 를 쓴다.

## 서버가 고르는 판

- 서버는 `latest` 태그를 보지 않는다. 레지스트리 메타(`https://registry.npmjs.org/@dodok%2fopenclaw-plugin`)에서 `dodok.bridgeProtocol` 이 자기 `BRIDGE_PROTOCOL` 과 같고 프리릴리스가 아닌 **가장 높은 판**을 「최신」으로 1시간 쥔다(실패는 5분). 그래서 브리지 프로토콜을 올린 판을 내도 옛 서버는 그 판을 내밀지 않는다.
- 서버는 그 판의 `dist.integrity`(sha512)도 쥐고 설치 스크립트·`plugin.update` 에 값으로 싣는다. Gateway 호스트는 `registry.npmjs.org` 에서 받은 tgz 를 그 값과 대조한 뒤 로컬 파일로 깐다 — `dist.tarball` 이 `https://registry.npmjs.org/` 아래가 아니면 받지 않는다.
- 그 판의 `openclaw.install.minHostVersion` 이 Gateway 판보다 높으면 화면의 「업데이트」가 잠기고(「이 Gateway 판(<판>)에는 깔 수 없습니다 — Gateway 를 올리세요」), 설치 스크립트는 `openclaw --version` 으로 대조해 멈춘다.
- 미러만 닿는 Gateway 는 범위 밖이다 — 받기에 실패하면 서버 tgz 로 저절로 떨어지지 않는다. 그 Gateway 는 「서버와 같은 빌드로 설치」를 쓴다.

## npm 쪽 사전 준비 (사람 몫, 한 번)

조직 `dodok`·공개 저장소는 러너와 같다(`docs/guides/runner-release.md` 「npm 쪽 사전 준비」). 다른 점은 하나 — trusted publisher 는 패키지마다 등록한다. 첫 판은 trusted publisher 를 등록할 자리가 없어 CI 로 못 올린다. **0.1.0 은 2026-12-01 에 사람이 로컬에서 `npm login` 뒤 `pnpm -F @dodok/openclaw-plugin publish --no-git-checks --access public` 로 올렸다** — 그래서 0.1.0 에는 provenance·`plugin-v0.1.0` 태그·GitHub 릴리스가 없다(태그를 밀면 워크플로가 「이미 npm 에 있다」 로 멈춘다). 같은 날 npmjs.com 의 `@dodok/openclaw-plugin` → Settings → Trusted Publisher 에 저장소 `jang2162/dodok.chat`, 워크플로 파일 `plugin-publish.yml`(environment 비움)을 등록했으므로 **0.1.1 부터는 태그만 민다** — npm 토큰 시크릿은 두지 않는다. 첫 릴리스 노트는 앞 `plugin-v*` 태그가 없어 저장소 처음부터 센다 — 길면 `gh release edit` 로 줄인다.

## 배포 절차

1. **판 올리기** — `packages/openclaw-plugin/package.json` 의 `version` 을 올린다(semver — 브리지 프로토콜(`dodok.bridgeProtocol`)이 바뀌거나 받는 Gateway 판(`openclaw.install.minHostVersion`·`openclaw.compat.pluginApi`)이 바뀌면 minor 이상). hello 의 `version` 과 「설정 → 에이전트와 연결」의 「플러그인 <판>」이 이 값이다. 브리지 프로토콜을 올렸으면 `dodok.bridgeProtocol` 도 shared `BRIDGE_PROTOCOL` 과 같게 고친다(시험 `check-pack.test.ts` 와 `prepack` 이 대조한다). 커밋해 `main` 에 병합하고 민다.
   ```bash
   git commit -m "build(plugin): release 0.2.0" packages/openclaw-plugin/package.json
   ```
2. **로컬에서 꾸러미 보기(선택)** — `pnpm -F @dodok/openclaw-plugin pack:plugin` 으로 `packages/openclaw-plugin/dist/dodok-openclaw-plugin-<판>.tgz` 를 만들고 `tar -tzf` 로 `package/dist/index.js`·`package/openclaw.plugin.json`·`package/README.md`·`package/LICENSE`·`package/package.json` 다섯인지 본다. `pnpm -F @dodok/openclaw-plugin publish --dry-run --no-git-checks` 는 올리지 않고 같은 확인(`prepack`)을 돈다.
3. **CI 가 초록인지 보기** — `main` 의 그 커밋에서 `ci` 워크플로가 성공했는지 본다(명령과 까닭은 `docs/guides/runner-release.md` 「배포 절차」의 같은 단계).
4. **태그 밀기** — 판과 같은 `plugin-v<판>` 태그를 그 커밋에 달아 `origin`(GitHub)에 민다.
   ```bash
   git tag plugin-v0.2.0
   git push origin plugin-v0.2.0
   ```
5. **게시 워크플로** — `plugin-publish` 의 잡 넷(`build`·`ci` → `publish` → `release`)이 돈다. 하는 일·권한·수동 실행(dry-run)은 러너와 같다(`docs/guides/runner-release.md` 「배포 절차」의 「게시 워크플로」) — 태그는 `plugin-v<package.json version>`, 꾸러미는 `pack:plugin` 이 만든다.
6. **확인** — `npm view @dodok/openclaw-plugin version dodok` 이 새 판과 브리지 프로토콜이다. 서버마다 1시간 안에 Gateway 상세의 「최신」에 뜬다.

## GitHub 릴리스

워크플로의 마지막 잡이 같은 태그의 릴리스를 만든다 — 본문은 `scripts/release-notes.sh <태그>` 가 내는 앞 `plugin-v*` 태그부터 `packages/openclaw-plugin`·`packages/shared/src/bridge` 를 건드린 feat·fix 커밋 제목. 같은 저장소의 러너 릴리스가 「Latest」 표시를 쥐도록 플러그인 릴리스는 `--latest=false` 로 만든다. 같은 태그의 릴리스가 이미 있으면 건드리지 않는다.

올라간 판은 지울 수 없다(72시간 안 unpublish 는 되지만 같은 판 번호는 다시 못 쓴다). 잘못 올렸으면 판을 올려 다시 배포하고 `npm deprecate @dodok/openclaw-plugin@<판> "<사유>"`. 서버는 deprecate 를 보지 않으므로, 잘못된 판이 「최신」이면 더 높은 판을 내서 덮는다.

## 꾸러미에 들어가는 것

- `files` — `dist/index.js`(esbuild 단일 번들, `@dodok/shared`·`zod`·`socket.io-client` 를 품는다)·`openclaw.plugin.json`·`README.md`·`LICENSE`(MIT).
- 런타임 `dependencies` 는 없다. `openclaw` 는 `devDependencies` 에만 둔다 — 번들은 Gateway 런타임의 `openclaw` 를 쓰고, `peerDependencies` 로 두면 npm 이 SDK 를 받아 깐다(`check-pack.mjs` 가 거른다).
- `devDependencies` 의 `workspace:*`(`@dodok/shared`)는 pnpm 이 pack 때 `0.0.0` 으로 바꿔 쓴다. npm 에 없는 판이지만 devDependencies 라 설치하는 쪽이 받지 않는다(서버 tgz 도 같은 꼴이다).
- `dodok.bridgeProtocol` — 서버가 판을 고르는 값. `openclaw.install.minHostVersion`·`openclaw.compat.pluginApi` — 받는 Gateway 판. `minHostVersion` 은 `>=x.y.z` 꼴로 쓴다 — `openclaw plugins install npm:…` 은 맨 판을 `must use a semver floor` 로 거부한다.

## 실패할 때 볼 것

| 증상 | 원인·할 일 |
| --- | --- |
| `tag commit is not on main` | 태그를 `main` 에 병합되지 않은 커밋에 달았다. 병합한 커밋에 다시 단다 |
| `tag plugin-vX != plugin-vY` | 태그와 `package.json` 의 `version` 이 다르다. 태그를 지우고(`git push origin :refs/tags/plugin-vX`, `git tag -d plugin-vX`) 판을 맞춘 커밋에 다시 단다 |
| `publish 전 확인 실패 — …` | `scripts/check-pack.mjs` 가 걸렀다 — 빠진 파일, 판이 다른 번들, `dodok.bridgeProtocol` 이 shared 와 다름, `openclaw.install.minHostVersion` 이 `>=x.y.z` 꼴이 아님(OpenClaw 가 npm 설치를 거부한다 — 0.1.0 이 맨 판 `2026.9.4` 라 거부됐다), `dependencies` 의 `workspace:`, 꾸러미 의존의 `openclaw` |
| `태그 꼴이 아니다`·`CI 가 … 이다`·`… 에 CI 실행이 없다`·`… 은 이미 npm 에 있다`·`E404`·`E403`·`ENEEDAUTH`·provenance 오류 | 러너와 같다(`docs/guides/runner-release.md` 「실패할 때 볼 것」) — 패키지 이름만 `@dodok%2fopenclaw-plugin` |
| 새 판을 냈는데 Gateway 상세의 「최신」이 옛 판 | 1시간 쥔다. 그 뒤에도 옛 판이면 새 판의 `dodok.bridgeProtocol` 이 서버와 다르다(새 프로토콜 판은 새 서버에서만 보인다) |
