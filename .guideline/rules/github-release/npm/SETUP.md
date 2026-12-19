# github-release/npm 세팅

새 패키지를 공개 npm 에 처음 낼 때 한다. `github-release` 세팅을 먼저 마친다. 패키지가 여럿이면 3~8 을 패키지마다 한다.

## 확인

- `npm view <패키지>@<첫 버전> version` 이 그 버전을 낸다. 목록에 `0.0.0-stage` 만 있으면 npm 이 만든 자리표시일 뿐, 아직 게시된 것이 아니다.
- npmjs.com 의 그 패키지 Settings → Trusted Publisher 에 이 저장소와 워크플로 파일이 등록돼 있다.
- 최근 버전의 `npm view <패키지>@<버전> --json` 에 `dist.attestations` 가 있다(OIDC·provenance 로 올라갔다).
- `gh secret list` 에 npm 토큰(`NPM_TOKEN` 등)이 없다.

## 세팅

1. **(사람, npmjs.com)** 계정에 2FA(쓰기 포함)를 켠다. 스코프 패키지면 그 이름의 **조직**을 먼저 만든다(무료 조직이면 된다) — 없으면 첫 게시가 `404 PUT …/@<스코프>%2f<패키지>` 나 E403 으로 죽는다.
2. **(사람, GitHub)** 저장소를 **공개**로 둔다. 비공개 저장소의 provenance 게시는 거절된다. 비공개여야 하면 provenance 를 빼는 결정부터 한다.
3. **(저장소)** 매니페스트를 정리한다 — 「매니페스트」 파일. 마치면 `pnpm pack`(또는 `npm pack`) 결과물을 저장소 밖 빈 폴더에 설치해 실제로 import·실행되는지 본다.
4. **(저장소)** 게시 워크플로를 쓰고 main 에 병합한다 — 「게시 잡」 파일. **워크플로 파일 이름은 여기서 확정한다.** npm 이 그 이름으로 신원을 대조한다.
5. **(사람, 로컬)** 첫 버전을 손으로 올린다. 에이전트는 명령을 안내만 하고 사람이 자기 터미널에서 돌린다(OTP 를 묻는다).
   ```bash
   git worktree add --detach ../<패키지>-publish <버전 커밋>   # 작업 중인 변경이 섞이지 않게
   cd ../<패키지>-publish && pnpm install --frozen-lockfile && pnpm build
   pnpm -C <패키지 경로> pack --pack-destination /tmp/<패키지>-pack
   npm config get @<스코프>:registry       # undefined 여야 한다. 사내 레지스트리가 남아 있으면 그쪽으로 간다
   npm login
   npm publish /tmp/<패키지>-pack/*.tgz --access public --dry-run   # 대상이 https://registry.npmjs.org/ 인지 본다
   npm publish /tmp/<패키지>-pack/*.tgz --access public
   npm view <패키지>@<버전> dist.integrity   # 팩한 파일과 대조한다
   echo "sha512-$(openssl dgst -sha512 -binary /tmp/<패키지>-pack/*.tgz | openssl base64 -A)"
   ```
   - 이 버전에는 provenance 가 없다. 그래도 된다.
   - **이 버전의 태그는 밀지 않는다.** 밀었으면 그 워크플로 실행을 취소한다 — CI 가 같은 버전을 올리려다 「cannot publish over the previously published versions」 로 죽고, 그 빨간 실행이 손 게시를 실패로 보이게 한다.
   - 저장소 안 `.npmrc` 에 토큰을 적지 않는다. 커밋 대상이다.
6. **(사람, npmjs.com)** 패키지 Settings → Trusted Publisher → GitHub Actions 를 등록한다. 칸은 **대소문자까지 정확히** 넣는다 — npm 은 저장할 때 검사하지 않고, 틀리면 다음 게시에서야 드러나며, 만든 연결은 고칠 수 없어 지우고 다시 만들어야 한다.

   | 칸 | 값 |
   | --- | --- |
   | Organization or user | `<owner>` |
   | Repository | `<repo>` |
   | Workflow filename | 파일 이름만(`release.yml`, 경로 없이) |
   | Environment | 워크플로에 `environment:` 가 없으면 비운다. 있으면 같은 이름 |
   | 허용 동작 | **`npm publish` 허용을 체크한다.** 안 하면 staged publish 만 허용돼 `npm publish` 가 거절된다 |

   CLI 로도 건다: `npm trust github <패키지> --file <워크플로>.yml --repo <owner>/<repo> --allow-publish -y`(npm 11.15 이상, 2FA).
   - 패키지가 여럿이면 **이번에 실제로 낼 패키지에만, 실배포 직전에** 건다. npm 문서 기준으로 등록 뒤 이틀 안에 성공한 게시가 없으면 설정이 만료된다(dry-run 은 셈에 들지 않는다).
7. **(저장소)** 버전을 올려 첫 CI 게시를 한다 — `github-release` 의 「릴리스 절차」. 게시 뒤 `npm view <패키지>@<버전> --json` 의 `_npmUser` 가 GitHub Actions 이고 `dist.attestations` 가 있는지, npmjs.com 에 provenance 표시가 있는지 본다.
8. **(사람, npmjs.com)** 첫 OIDC 게시가 성공한 것을 본 뒤 Settings → Publishing access 를 「Require two-factor authentication and disallow tokens」 로 바꾸고 **「Update Package Settings」 를 누른다.** 이 설정은 trusted publisher 와 따로 저장된다. 토큰이 새도 패키지를 덮어쓸 수 없게 되고, OIDC 게시는 그대로 된다.
9. **(사람)** 세팅 중에 npm 토큰을 만들었으면 `gh secret delete <이름>` 하고 npmjs.com → Access Tokens 에서 폐기한다. 워크플로의 `NODE_AUTH_TOKEN`·`_authToken` 줄도 지운다 — 빈 시크릿 참조가 남으면 어느 인증으로 올라가는지 헷갈린다.
