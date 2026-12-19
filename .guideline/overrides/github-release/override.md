# github-release 바꿈 — 이 프로젝트에서 바꾸는 규칙

## 릴리스 워크플로의 dry-run 은 수동 실행만 둔다
바꾸는 절: `github-release/02-workflow-security.md` 「공개 판정은 ref 가 아니라 이벤트까지 본다」

그 절의 **PR 트리거만** 뺀다. 릴리스 워크플로 셋(`runner-publish`·`plugin-publish`·`desktop-release`)은 태그 push 와 `workflow_dispatch` 로만 돈다. 이벤트까지 보는 공개 판정과 실행 요약(`$GITHUB_STEP_SUMMARY`)은 그 절을 따른다.

- **Why:** 이 저장소는 PR 을 쓰지 않고 로컬에서 `main` 에 병합해 민다. PR 트리거를 두어도 돌지 않으면서 「태그 전에 흐름을 봤다」 고 믿게 한다.
- **How to apply:**
  - 릴리스 워크플로나 릴리스 스크립트를 바꿨으면 `main` 에 민 뒤 태그를 달기 전에 그 워크플로를 「Run workflow」 로 한 번 돌린다.
  - PR 로 병합하기 시작하면 이 바꿈을 지우고 PR 트리거를 넣는다.

## 버전 커밋은 로컬에서 병합하고, CI 는 태그 전에 사람이 보고 워크플로가 한 번 더 본다
바꾸는 절: `github-release/00-release-flow.md` 「매 릴리스는 버전 커밋 → main 병합 → CI 통과 확인 → 태그 하나 push 순서로 한다」

그 절의 **3번(PR 로 병합)만** 바꾼다. 버전 커밋을 로컬에서 `main` 에 병합해 밀고, 그 커밋이 push 의 맨 끝이 되게 한다. 나머지 순서는 그 절을 따른다.

- **Why:** CI 는 push 의 맨 끝 커밋에서만 돈다. 중간 커밋에 태그를 달면 확인할 CI 가 없다. 예전에는 CI 가 끝나기 전에 태그를 밀어 세 판을 연달아 게시했다 — 결과는 성공이었지만, 실패했어도 npm 판은 되돌릴 수 없었다.
- **How to apply:** 세 워크플로의 `ci` 잡(`scripts/release-check.sh ci`)이 태그 커밋의 CI 가 성공할 때까지 게시를 막는다. 이 잡을 빼지 않는다.
