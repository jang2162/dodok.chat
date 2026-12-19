---
load: reference
when: "npm 게시 인증(trusted publishing·OIDC·provenance)을 설정하거나, 게시가 인증 오류(ENEEDAUTH·E401·E403·E404)로 거절될 때"
---

# trusted publishing 인증

## 게시는 OIDC 로 하고, 저장소에 npm 토큰을 두지 않는다

- **Why:** 장기 토큰은 그 자체로 유출 표면이다. 그리고 npm 은 2FA 를 우회하는 토큰의 직접 게시를 2027-02-28 을 목표로 끝내고 그런 토큰을 만료시킨다(2026-12-14 공지) — 토큰으로 게시하는 워크플로는 그때 멈춘다. 우회가 꺼진 토큰으로 CI 게시를 하다 403 을 맞은 일도 있다. OIDC 는 실행마다 짧은 자격을 받으니 둘 다 없다.
- **How to apply:** 워크플로에서 `NODE_AUTH_TOKEN`·`.npmrc` 의 `_authToken` 줄을 지운다. 첫 버전은 손으로 올린다(`SETUP.md` 5). 토큰 폴백 경로를 남겨 두지 않는다 — 돌지 않는 경로는 정작 필요할 때 깨져 있다.

## OIDC 게시의 전제 다섯 가지를 지킨다

| 전제 | 어기면 |
| --- | --- |
| 게시 잡에 `permissions: id-token: write` | OIDC 교환과 provenance 가 실패한다 |
| npm CLI ≥ 11.5.1 | 교환을 못 해 ENEEDAUTH. **Node 22 에 딸린 npm 은 이보다 낮다** |
| GitHub 호스트 러너(`ubuntu-*`) | npm 이 셀프 호스트 러너의 OIDC 게시를 받지 않는다 |
| 게시 단계가 **등록한 워크플로 파일 안**에 있다 | `workflow_call` 로 불린 쪽에서 게시하면 **부른 쪽** 파일 이름으로 대조돼 거절된다 |
| `package.json` 의 `repository.url` 이 실제 GitHub 저장소 | provenance·trusted publishing 이 빌드한 저장소와 대조해 거절한다 |

```yaml
permissions: { contents: read }
jobs:
  publish:
    runs-on: ubuntu-24.04
    permissions: { contents: read, id-token: write }
    steps:
      - uses: actions/setup-node@<sha> # vX
        with: { node-version: 24 }      # Node 24 는 npm 11 이 딸려 온다
      # Node 22 를 써야 하면: npm install -g 'npm@^11.5.1'
```

```json
"repository": { "type": "git", "url": "git+https://github.com/<owner>/<repo>.git", "directory": "packages/<패키지>" }
```

- **Why:** 다섯 가지 모두 어기면 「인증 실패」 하나로 보여서, 기본 로그만 봐서는 어느 것인지 가를 수 없다.
- **How to apply:** 검증은 재사용 워크플로(`workflow_call`)로 불러도 된다. `npm publish` 단계만 등록한 파일에 둔다. **워크플로 파일 이름을 바꾸면 패키지마다 trusted publisher 를 다시 등록한다.** 모노레포면 `repository.directory` 를 패키지 경로로 둔다.

## GitHub `environment:` 를 붙이면 trusted publisher 에도 같은 이름을 넣는다

- **Why:** 한쪽에만 있으면 OIDC 게시가 거절된다. 그리고 등록한 연결은 고칠 수 없다.
- **How to apply:** environment(필수 리뷰어 등)를 새로 붙일 때는 패키지마다 연결을 지우고 같은 이름으로 다시 만든다. 그 커밋과 같은 릴리스에서 바꾼다.

## provenance 는 명시한다

```bash
npm publish <tgz> --access public --provenance
pnpm publish --access public --provenance --no-git-checks
```

- **Why:** npm CLI 로 OIDC 게시하면 플래그 없이도 붙지만, **pnpm 은 `publishConfig.provenance` 를 읽지 않는다.** 도구를 바꿨을 때 조용히 빠지지 않게 명시해 둔다.
- **How to apply:** 명시는 **CI 의 게시 명령에만** 한다. `publishConfig.provenance` 나 `~/.npmrc` 에 켜 두면 첫 버전의 손 게시가 「Automatic provenance generation not supported for provider」 로 멈춘다. 게시 뒤 `npm view <패키지>@<버전> --json` 의 `dist.attestations` 로 붙었는지 본다.

## OIDC 게시가 거절되면 trusted publisher 칸부터 본다

| 증상 | 먼저 볼 것 |
| --- | --- |
| ENEEDAUTH | Workflow filename·Organization·Repository·Environment 칸(대소문자까지), `id-token: write`, npm CLI 버전(≥ 11.5.1), GitHub 호스트 러너인지 |
| E401 / E403 | 「`npm publish` 허용」 체크, `repository.url`, 남은 토큰으로 게시하고 있지 않은지 |
| E404 `PUT …/@<스코프>%2f<패키지>` | 스코프 조직이 없음, 또는 trusted publisher 등록 전 첫 게시(손으로 올려야 한다) |
| 등록 직후는 됐는데 며칠 뒤 거절 | 등록 뒤 이틀 안에 성공한 게시가 없어 만료(npm 문서 기준) — 다시 등록한다 |

- **Why:** 칸을 틀려도 npm 은 저장할 때 아무 말이 없고, 거절 메시지는 어느 칸인지 말하지 않는다. npm 은 OIDC 교환이 실패한 이유를 verbose 로그에만 남긴다.
- **How to apply:** `npm publish … --loglevel verbose`(pnpm 은 `--loglevel=debug`)로 다시 돌려 `oidc` 줄을 본다. 칸이 틀렸으면 연결을 지우고 다시 만든다(고칠 수 없다). 고친 뒤에는 「릴리스 절차」의 실패 복구 표에서 「원인이 커밋 밖」 줄대로 재실행한다.

## 게시 성공은 레지스트리 조회로 판정한다

투명성 로그(sigstore)에 서명이 올라간 것을 게시 성공으로 읽지 않는다.

- **Why:** 「Provenance statement published to transparency log」 가 찍힌 **직후** 403 으로 죽은 실행이 있다. 서명은 남았지만 패키지는 올라가지 않았다.
- **How to apply:** `npm view <패키지>@<버전> version` 이 그 버전을 내는지 본다. 바로 안 보이면 「릴리스」 파일의 반영 지연 절을 본다.
