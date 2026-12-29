# 화면을 찍어 올리기

웹 화면은 Capturebound(`.capturebound.json`)에 올려 피드백을 받는다. 로그인은 컴퓨터마다 한 번 사람이 터미널에서 `pnpm exec capturebound login` 으로 한다. 받은 피드백은 `capturebound` 스킬의 순서로 처리한다.

```bash
bash scripts/test-db.sh                               # 시험용 PostgreSQL
pnpm -F @dodok/server exec playwright-core install chromium-headless-shell   # 처음 한 번
pnpm captures                                         # 웹을 빌드하고 temp/captures/ 에 찍는다
pnpm exec capturebound push temp/captures --dry-run   # 화면 키와, 이미지에 보이지 않는 글을 확인한다
pnpm exec capturebound push temp/captures
```

- 찍는 화면은 `apps/server/scripts/captures.ts` 에 더하고, 보이는 이름은 `capturebound.yaml` 에 적는다. **키는 한 번 올리면 바꾸지 않는다.** 바꾸면 새 화면이 되고 지난 버전과 피드백은 옛 키에 남는다.
- **올린 캡처는 지울 수 없다.** `dev:fake` 의 가짜 서버와 그 스크립트의 지어낸 글로만 찍는다. 운영 서버나 사람의 대화를 올리지 않는다.
- 이미지 옆의 `.html` 은 웹 캡처다(`capturebound/web` 의 `saveWebCapture`). 같은 화면을 스크립트 없는 HTML 로 담아, 웹에서 너비를 바꿔 보고 요소에 피드백을 단다. **가려진 글과 낭독기 이름도 들어간다.** 화면이나 자료를 더했으면 `--dry-run` 의 목록을 사람에게 보인 뒤에 올린다.
- **화면을 더할 때는 다 읽은 뒤에만 있는 글을 기다린다.** 답이 늦으면 불러오는 중인 화면이 찍히고도 성공으로 끝난다.
- **해시만 보지 말고 그림을 열어 본다.** 창이 안 보이거나 시각이 틀린 그림도 두 번 찍으면 같다.
- **코드가 같으면 그림도 같아야 한다.** 화면이나 자료를 더했으면 두 번 찍어 파일이 같은지 본다. 글꼴과 렌더링이 운영체제마다 달라 macOS 에서만 찍는다.
- `dodok_dev_fake` DB 를 새로 만든다. 띄워 둔 `dev:fake` 가 있으면 먼저 끈다.
- 빌드, 훅, CI 는 Capturebound 서버를 부르지 않는다.
- `capturebound-mcp` 의 버전을 올리면 스킬을 다시 복사한다: `cp node_modules/capturebound-mcp/skill/SKILL.md .ruler/skills/capturebound/`
