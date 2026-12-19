---
load: reference
when: "npm 게시 잡(팩·게시 명령·dist-tag·게시 순서·이미 있나 판정)을 쓰거나 고칠 때"
---

# 게시 잡

## pnpm 워크스페이스는 설치 뒤 `pnpm pack` 한 tarball 을 올린다

```bash
pnpm install --frozen-lockfile
pnpm -C packages/<패키지> pack --pack-destination "$RUNNER_TEMP/pack"
npm publish "$RUNNER_TEMP"/pack/<패키지>-*.tgz --access public --provenance "${tag[@]}"   # tag 는 아래 prerelease 절
```

- **Why:** `npm pack`·`npm publish <폴더>` 는 `workspace:*` 를 실제 버전으로 바꾸지 않는다 — 그대로 나가면 **설치가 깨진다.** 설치하기 전의 `pnpm pack` 은 `ERR_PNPM_CANNOT_RESOLVE_WORKSPACE_PROTOCOL` 로 죽는다. 그리고 `pnpm --filter … publish`(`-F`)는 pnpm 판과 상관없이 재귀 게시라 이미 있는 버전을 종료 코드 0 으로 **조용히 건너뛴다.** pnpm 10 은 npm 에 넘길 때 `--provenance` 도 떨어뜨린다.
- **How to apply:**
  - `pnpm -F <패키지> publish --access public --provenance --no-git-checks` 는 pnpm 11 이상에서만, 앞 단계가 「이미 있나」 를 조회해 있으면 죽일 때만 쓴다.
  - `workspace:` 의존이 없는 단일 패키지는 폴더에서 바로 `npm publish` 해도 된다.
  - 팩한 tarball 의 `package/package.json` 에 `workspace:` 가 남았는지, 이름·버전이 기대와 같은지 게시 전에 검사한다.
  - `--no-git-checks` 는 태그 실행이 detached HEAD 라 pnpm 10·11 에서 필요하다. 브랜치뿐 아니라 **작업 트리가 깨끗한지, 원격과 같은지 보는 검사도 함께 꺼진다.** 손 게시에는 붙이지 않는다.

## prerelease 버전에만 `--tag next` 를 주고, 안정판에는 `--tag` 를 쓰지 않는다

```bash
tag=(); case "$VERSION" in *-*) tag=(--tag next) ;; esac
```

- **Why:** npm 11 은 `--tag` 없는 prerelease 게시를 거절한다. 그 전 판은 받아서 `latest` 를 prerelease 로 옮긴다 — 버전 없이 설치하는 모든 소비처가 preview 를 받는다. 반대로 안정판에 `--tag latest` 를 명시하면 「더 높은 버전이 이미 있다」 는 npm 의 거절이 꺼져, 옛 줄기의 패치가 `latest` 를 끌어내린다.
- **How to apply:** 안정판만 내는 저장소도 이 분기를 둔다. 첫 prerelease 를 낼 때 없다는 것을 알게 되면 늦다.

## 서로 의존하는 패키지는 의존되는 쪽을 먼저 게시한다

- **Why:** 뒤 패키지가 레지스트리에 아직 없는 버전을 가리키는 순간이 생기고, 중간에 죽으면 그 상태로 남는다.
- **How to apply:** 순서를 명시하거나 의존 그래프를 위상 정렬하고 순환이면 죽는다. 레지스트리 반영은 패키지마다 순서가 뒤바뀌어 먼저 올린 쪽이 더 늦게 보이기도 한다 — 다음 패키지를 올리기 전에 `npm view <의존 패키지>@<버전> version` 이 나올 때까지 시간 제한을 두고 기다린다. 의존되는 패키지를 올리면 **기대는 패키지 버전도 함께 올린다** — `workspace:*` 는 팩할 때의 정확한 버전으로 고정되므로, 기대는 쪽을 안 올리면 이미 나간 버전이 계속 옛 의존을 가리킨다.

## 「이미 있나」 는 E404 만 「없음」 으로 읽는다

```bash
if out="$(npm view "$PKG@$VERSION" version 2>&1)"; then echo yes
elif grep -q E404 <<<"$out"; then echo no
else echo "$out" >&2; exit 1; fi
```

- **Why:** 네트워크·인증 오류를 「없음」 으로 읽으면 게시를 시도해 엉뚱한 오류로 죽거나, 반대로 건너뛰어야 할 것을 낸다.
- **How to apply:** 이 판정을 쓰는 워크플로는 `concurrency` 를 워크플로 하나로 묶는다(`github-release` 「워크플로 권한과 시크릿」 의 직렬 절) — 두 실행이 겹치면 서로의 결과를 못 본다. 게시 직후 몇 분은 반영 전이라 「없음」 으로 나올 수 있으니 바로 재실행하지 않는다.

## 태그가 가리키는 주 패키지는 「이미 있으면 건너뛰기」 를 하지 않는다

- **Why:** 버전을 안 올리고 단 태그가 초록 파이프라인으로 끝나 「게시됐다」 고 착각하게 된다.
- **How to apply:**
  - 단일 패키지: 이미 있으면 죽는다.
  - 여러 패키지를 한 태그로 내는 모노레포: 「레지스트리에 없는 버전만 낸다」 로 재실행을 멱등하게 하되, **낼 것이 0개면 죽는다.** 일부만 올라가고 죽은 실행을 재시도할 때 「파일이 바뀌었나」 만 보는 가드가 영구히 막지 않게, 가드 조건에 「그 버전이 이미 있나」 를 넣는다.

## 게시 잡은 신원 옆에 남의 것을 두지 않는다

```yaml
- uses: actions/checkout@<sha> # vX
  with: { persist-credentials: false }
- uses: actions/setup-node@<sha> # vX
  with: { node-version: 24, package-manager-cache: false }
# 도구 설치를 mise-action 으로 하면 with: { cache: false }
```

- **Why:** `id-token: write` 가 있는 잡에서 다른 실행이 만든 패키지 캐시를 복원하면, 그 캐시가 게시 신원 옆에서 쓰인다. 설치 액션은 `cache:` 를 안 적어도 **기본으로 캐시를 복원할 수 있으니** 꺼짐을 명시한다. `persist-credentials` 를 끄지 않으면 뒤 단계가 `GITHUB_TOKEN` 을 읽을 수 있다.
- **How to apply:** 검증은 앞 잡(또는 재사용 CI 워크플로)에서 하고, 게시 잡은 그 산출물을 artifact 로 받아 다시 빌드하지 않는다. artifact 는 `include-hidden-files: true` 가 없으면 점 파일이 조용히 빠지고, 보존 기간이 지나면 그 실행을 재시도할 수 없다. 런타임 버전은 저장소의 고정 파일(`mise.toml`, `.nvmrc`)과 대조하거나 그 파일을 읽는 설치 액션을 쓴다.

## 실배포 전에 같은 경로를 dry-run 으로 돌릴 수 있게 둔다

```yaml
on:
  push: { tags: ["v*"] }
  workflow_dispatch:      # 늘 dry-run 이다. 끄는 입력을 두지 않는다
# 게시 스텝: npm publish <tgz> ... ${{ github.event_name != 'push' && '--dry-run' || '' }}
```

- **Why:** 낼 것·건너뛸 것 목록과 tarball 의 의존 버전을 태그 전에 본다. 특히 여러 패키지를 처음 낼 때. dry-run 을 끄는 입력을 두면 태그·버전·main 검사 없이 아무 브랜치에서나 게시된다.
- **How to apply:** dry-run 은 trusted publisher 만료(이틀) 셈에 들지 않는다. 등록 직후에는 실제 게시로 확인한다.
