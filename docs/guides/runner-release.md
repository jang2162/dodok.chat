# 러너 npm 배포 — `@dodok/runner`

러너 CLI `dodok-runner`(`packages/claude-runner`)를 npm 패키지 `@dodok/runner` 로 올리는 절차다. 올리는 일은 GitHub Actions(`.github/workflows/runner-publish.yml`)가 하고, 사람은 판본을 올려 태그를 민다.

설정 → 에이전트와 연결의 러너 상세(「설치 안내」 1단계)와 `/llms.txt` 「러너 머신」 절은 이 npm 판을 기본으로 안내한다(`npm i -g @dodok/runner`). 서버 이미지가 품고 러너 상세의 접힌 「서버와 같은 빌드로 설치」가 내려 주는 tgz(`docs/guides/docker-deploy.md` 「러너 설치」 2 「서버와 같은 빌드가 필요할 때」)는 이 배포와 따로 돈다 — 그 tgz 는 서버와 **같은 커밋**의 빌드이고, npm 판은 태그를 민 커밋의 빌드다. 설정 → 에이전트와 연결의 「서버와 같은 빌드입니다」는 번들 sha256 으로 견주므로, npm 판으로 붙은 러너는 서버와 커밋이 다르면 「서버와 다른 빌드입니다 — npm 판이면 정상입니다. …」(경고가 아닌 안내)로 보인다.

## npm 쪽 사전 준비 (사람 몫, 한 번)

1. **npm 조직 `dodok`** — npmjs.com 에서 조직 `dodok` 을 만든다(무료 조직, 공개 패키지). 스코프 `@dodok` 은 이 조직이 쥔다 — 없으면 첫 publish 가 `404 Not Found - PUT https://registry.npmjs.org/@dodok%2frunner` 나 `E403` 로 실패한다.
2. **인증 — trusted publisher 하나.** npmjs.com 의 `@dodok/runner` → Settings → Trusted Publisher 에 GitHub Actions 로 저장소 `jang2162/dodok.chat`, 워크플로 파일 `runner-publish.yml` 을 등록한다(environment 는 비운다 — 워크플로가 쓰지 않는다). 워크플로의 게시 잡이 OIDC 토큰(`id-token: write`)으로 올리므로 npm 토큰 시크릿을 두지 않는다. **워크플로 파일 이름을 바꾸면 다시 등록한다.** 패키지가 아직 없으면 등록할 자리가 없으니 첫 판만 사람이 로컬에서 `npm login` 뒤 올린다.
3. 저장소가 **공개**여야 provenance 가 붙는다. provenance 는 워크플로의 `npm publish --provenance` 플래그가 건다. 비공개 저장소면 publish 가 provenance 에서 실패한다 — 그때는 워크플로의 `--provenance` 를 빼는 결정을 먼저 한다. `publishConfig.provenance` 는 두지 않는다 — 켜 두면 손 게시가 provenance 를 만들지 못해 멈춘다.

## 배포 절차

1. **판본 올리기** — `packages/claude-runner/package.json` 의 `version` 을 올린다(semver — 설정 파일의 키가 바뀌거나 서버와의 프로토콜이 바뀌면 minor 이상). 번들의 `dodok-runner --version` 과 hello 의 `runnerVersion` 이 이 값이다. 커밋해 `main` 에 병합하고 민다 — 이 커밋이 push 의 맨 끝이어야 그 커밋의 CI 가 돈다.
   ```bash
   git commit -m "build(runner): release 0.2.0" packages/claude-runner/package.json
   ```
2. **로컬에서 꾸러미 보기(선택)** — `pnpm -F @dodok/runner pack:runner` 로 `packages/claude-runner/dist/dodok-runner-<판본>.tgz` 를 만들고 `tar -tzf` 로 `package/dist/main.js`·`package/README.md`·`package/LICENSE`·`package/package.json` 넷인지 본다. `pnpm -F @dodok/runner publish --dry-run --no-git-checks` 는 올리지 않고 같은 확인(`prepack`)을 돈다.
3. **CI 가 초록인지 보기** — `main` 의 그 커밋에서 `ci` 워크플로가 성공했는지 본다. 게시 워크플로는 러너 패키지만 시험하고, npm 에 올린 판은 되돌릴 수 없다.
   ```bash
   gh run list --workflow ci.yml --branch main --commit "$(git rev-parse origin/main)"
   ```
   태그를 먼저 밀어도 워크플로의 `ci` 잡이 그 커밋의 CI 를 기다렸다가 초록이 아니면 게시하지 않는다. CI 가 도는 동안 `main` 에 새 push 가 들어가면 앞 실행이 취소되니, 끝날 때까지 다음 push 를 미룬다.
4. **태그 밀기** — 판본과 같은 `runner-v<판본>` 태그를 그 커밋에 달아 `origin`(GitHub) 에 민다.
   ```bash
   git tag runner-v0.2.0
   git push origin runner-v0.2.0
   ```
5. **게시 워크플로** — `runner-publish` 의 잡 넷이 돈다(`build` 와 `ci` 가 함께 돌고, 둘 다 성공해야 `publish` 로 간다). 같은 워크플로의 다른 태그와 겹치면 하나씩 차례로 돈다.
   - `build`(읽기 권한만) — 태그 커밋이 `origin/main` 에 있는지 → Node·pnpm 판이 `mise.toml` 과 같은지 → 태그가 `runner-v<package.json version>` 과 같은지 → **그 판이 npm 에 이미 있으면 실패**(`scripts/npm-release-check.sh`) → `pnpm install --frozen-lockfile`(러너와 그 의존 패키지만) → typecheck·test → `pack:runner`(`prepack` 이 빌드하고 `scripts/check-pack.mjs` 로 확인한 뒤 꾸린다). 낼 판·npm 태그·게시 여부는 실행 화면의 요약에 남는다.
   - `ci`(Actions 읽기만) — 태그 커밋의 `main` CI 가 성공할 때까지 기다린다(`scripts/release-check.sh ci`, 길어야 한 시간). 실패했거나 취소됐으면 멈춘다.
   - `publish`(npm 신원만) — `build` 가 만든 tgz 를 다시 빌드하지 않고 `npm publish --provenance` 로 올린다. prerelease 판은 `0.20.0-beta.1` 꼴만 받고(`scripts/release-check.sh tag`), `--tag next` 로 올라가 `latest` 를 옮기지 않는다.
   - `release`(GitHub 릴리스 쓰기만) — 아래 「GitHub 릴리스」.

   태그 전에 흐름만 보려면 Actions → runner-publish → **Run workflow** — `build` 만 돌고 끝에서 `npm publish --dry-run` 을 한다(올리지 않는다. 아직 안 낸 판이어야 통과한다).
6. **확인** — `npm view @dodok/runner version` 이 새 판본이고, npmjs.com 패키지 화면에 provenance 표시가 붙는다. 다른 머신에서 `npm i -g @dodok/runner && dodok-runner --version`. GitHub 의 Releases 에 「@dodok/runner <판본>」이 생겼는지도 본다(아래 「GitHub 릴리스」).

## GitHub 릴리스

npm 에 올린 뒤 워크플로의 마지막 잡이 같은 태그의 GitHub 릴리스를 만든다. 본문은 `scripts/release-notes.sh <태그>` 가 만든다 — 설치 한 줄, 앞 `runner-v*` 태그부터의 feat·fix 커밋 제목을 「러너」(`packages/claude-runner`·`packages/shared/src/runner` 를 건드린 것)와 「함께 들어간 서버·웹 변경」(앞 20줄, 나머지는 「외 N건」)으로 가르고, 비교 링크를 붙인다. 같은 태그의 릴리스가 이미 있으면 건드리지 않는다.

- 사람이 읽을 요약을 더하고 싶으면 워크플로가 끝난 뒤 `gh release edit <태그> --notes-file <파일>` 로 고친다.
- 워크플로가 릴리스를 만들지 못했거나(0.12.1 까지는 이 단계가 없어 0.6.0~0.13.0 이 빠졌다 — 2026-11-26 에 채움) 손으로 채울 때도 같은 스크립트를 쓴다. 오래된 판부터 만들고, 가장 새 판에만 `--latest` 를 준다.
  ```bash
  scripts/release-notes.sh runner-v0.13.0 > /tmp/notes.md
  gh release create runner-v0.13.0 --verify-tag --latest --title "@dodok/runner 0.13.0" --notes-file /tmp/notes.md
  ```

배포한 판은 서버마다 1시간 안에 「설정 → 에이전트와 연결」의 러너 상세 「최신」에 뜨고, 그 상세의 「업데이트」가 러너 머신에 `npm i -g @dodok/runner@<그 판>` 을 시킨다(원격 업데이트 — `docs/guides/docker-deploy.md` 「러너 설치」의 「업데이트」). 서버는 npm 의 `latest` 태그만 본다 — 프리릴리스를 `latest` 로 올리지 않는다.

올라간 판본은 지울 수 없다(72시간 안 unpublish 는 되지만 같은 판본 번호는 다시 못 쓴다). 잘못 올렸으면 판본을 올려 다시 배포하고, 필요하면 `npm deprecate @dodok/runner@<판본> "<사유>"`.

## 꾸러미에 들어가는 것

- `package.json` 의 `files` — `dist/main.js`(esbuild 단일 번들, `@dodok/shared` 를 품는다)·`README.md`·`LICENSE`(MIT). 테스트·소스·스크립트는 들어가지 않는다.
- `dependencies` 는 정확 핀 셋(`@anthropic-ai/claude-agent-sdk`·`socket.io-client`·`zod`) — 설치할 때 npm 이 받는다. SDK 는 번들에 넣지 않는다(ADR 0007 2절 라이선스).
- `devDependencies` 의 `workspace:*`(`@dodok/shared`·`@dodok/runner-adapter`)는 pnpm 이 pack 때 실제 판본(`0.0.0`)으로 바꿔 쓴다. 두 패키지는 npm 에 없지만 devDependencies 라 `npm i -g` 가 받지 않는다.
- pnpm 은 올리는 `package.json` 에서 `scripts` 의 수명주기 스크립트를 빼고 쓴다(manifest obfuscation) — 설치하는 쪽에서 `prepack` 등이 돌지 않는다.

## 실패할 때 볼 것

| 증상 | 원인·할 일 |
| --- | --- |
| `tag commit is not on main` | 태그를 `main` 에 병합되지 않은 커밋에 달았다. 병합한 커밋에 다시 단다 |
| `tag runner-vX != runner-vY` | 태그와 `package.json` 의 `version` 이 다르다. 태그를 지우고(`git push origin :refs/tags/runner-vX`, `git tag -d runner-vX`) 판본을 맞춘 커밋에 다시 단다 |
| `태그 꼴이 아니다` | 판이 `X.Y.Z` 나 `X.Y.Z-beta.N` 이 아니다. 판을 고쳐 새 태그로 낸다 |
| `CI 가 … 이다` | 그 커밋의 `main` CI 가 실패했거나 취소됐다. 코드 탓이 아니면 CI 를 다시 돌려 초록이 된 뒤 이 실행의 「Re-run failed jobs」. 코드 탓이면 아직 게시 전이니 태그를 지우고, 고친 커밋에 다시 단다 |
| `main 의 … 에 CI 실행이 없다` | 그 커밋이 push 의 맨 끝이 아니어서 CI 가 돌지 않았다. 태그를 지우고 CI 가 돈 커밋에 다시 단다 |
| `… 앞의 runner-v* 태그를 찾지 못했다` | 앞 판 태그가 이 커밋의 이력에 없다. 태그를 엉뚱한 줄기에 달았는지 본다 |
| `node … != mise.toml …`·`pnpm … != mise.toml …` | `mise.toml` 핀을 바꾸고 워크플로의 `node-version`(또는 `package.json` 의 `packageManager`)을 함께 안 바꿨다. 둘을 맞춘다 |
| `ERR_PNPM_OUTDATED_LOCKFILE` | 태그 커밋의 `pnpm-lock.yaml` 이 `package.json` 과 다르다. 로컬에서 `pnpm install` 한 lockfile 을 커밋한다 |
| `publish 전 확인 실패 — …` | `scripts/check-pack.mjs` 가 걸렀다 — 빠진 파일, shebang 없는 번들, 판본이 다른 번들, `dependencies` 의 `workspace:` |
| `E404`·`E403`(PUT `@dodok%2frunner`) | 조직 `dodok` 이 없거나, trusted publisher 의 저장소·워크플로 파일 이름이 다르다 |
| `ENEEDAUTH`·`E401` | trusted publisher 가 등록되지 않았거나 칸이 틀렸다 — 위 「npm 쪽 사전 준비」 2. 고친 뒤 「Re-run failed jobs」 |
| provenance 오류(`Unsupported GitHub Actions source repository visibility` 등) | 저장소가 비공개거나 `id-token: write` 가 빠졌다 |
| `… 은 이미 npm 에 있다`·`cannot publish over the previously published versions` | 그 판본이 이미 올라가 있다. 판본을 올려 새 태그로 다시. 게시까지 된 실행에서 `release` 잡만 실패했으면 「Re-run failed jobs」(「Re-run all jobs」 는 `build` 에서 이 오류로 멈춘다) |
| `… 이 npm 에 있는지 확인하지 못했다` | npm 조회가 네트워크 오류 등으로 실패했다. 「Re-run failed jobs」 |
