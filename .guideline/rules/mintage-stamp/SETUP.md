# mintage-stamp 세팅

## 확인

- `pnpm exec mintage --version` 이 답한다.
- `mintage.json` 과 `mintage-lock.json` 이 커밋되어 있고 토큰이 들어 있지 않다.
- `pnpm exec mintage status` 가 종료 코드 `0` 이다.

## 세팅

1. CLI 를 설치한다. 설치하기 전에 npm 의 그 이름이 이 도구인지 본다. 첫 명령이 `github.com/jang2162/mintage-stamp` 가 아니면 설치하지 않는다. CLI 0.2.0 부터는 서버도 0.2.0 이상이어야 한다. `<서버 주소>/api/v1/health` 의 `orgPaths` 가 `true` 인지 보고, 아니면 `mintage-stamp@0.1.0` 을 설치한다. 0.1.0 에서 올릴 때 `mintage.json` 과 `mintage-lock.json` 은 고치지 않는다.

   ```bash
   npm view mintage-stamp repository.url
   pnpm add -D mintage-stamp
   ```

2. 서버 주소와 토큰을 사용자에게 받는다. 로그인은 사용자가 터미널에서 한다. 토큰을 대화나 저장소의 파일에 적지 않는다.

   ```bash
   pnpm exec mintage login --server <서버 주소>
   pnpm exec mintage init --project <프로젝트 ID>
   ```

   `MINTAGE_TOKEN` 환경 변수로 토큰을 받았으면 `login` 없이 `pnpm exec mintage init --server <서버 주소> --project <프로젝트 ID>` 로 연결한다.

   프로젝트를 새로 만들려면 모든 프로젝트용 `push` 토큰이 있어야 한다. 없으면 서버 관리자에게 프로젝트를 먼저 만들어 달라고 한다.

3. `sources` 와 `outputs` 를 적고 첫 `sync` 를 돌린다(→ `00-outputs.md`). 있던 그림과 같은 자리로 받으면 덮으므로, 먼저 커밋해 두고 바뀐 것을 눈으로 비교한다.
4. CI 에서 쓰면 그 프로젝트의 `read` 토큰을 `MINTAGE_TOKEN` 으로 준다. CLI 는 `mintage.json` 의 `server` 로 토큰을 보낸다. 그 파일을 고친 PR 이 토큰을 가져갈 수 있으니, 검토하지 않은 PR 의 실행에는 넘기지 않는다.
