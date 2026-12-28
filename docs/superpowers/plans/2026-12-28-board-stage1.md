# 현황판 1단계 작업 순서

- 상태: 구현(2026-12-28). 주인이 시안을 보고 정한 것(1 가, 2 가, 3 가)을 따랐다. 만들며 달라진 것은 설계 12절
- 설계: `docs/superpowers/specs/2026-12-28-board-design.md`. 바탕: `2e6a6859`
- 새 버전은 서버만(0.6.0). 러너, 플러그인, 데스크톱은 그대로다
- 모델을 부르는 확인은 이 계획에 없다. 시험은 `FakeAdapter` 와 `dev:fake` 로 한다

## 순서

```
0 서브세션 고치기 ─────────────┐
1 계약(shared) ─┬─ 2 테이블과 읽기 ─ 3 상태 함수 ─┬─ 4 맡기기와 판정 ─┬─ 8 알림
                │                                  ├─ 5 /mcp 도구       │
                └─ 6 화면: 읽기 ─ 7 화면: 쓰기 ────┴────────────────────┴─ 9 채팅과 잇기 ─ 10 문서와 확인
```

- 0 은 현황판과 상관없이 먼저 병합할 수 있다. 1 과 함께 시작해도 부딪히는 파일이 없다.
- 1 이 끝나면 서버(2~5)와 화면(6~7)을 함께 할 수 있다. 화면은 계약의 모양으로 만든 가짜 응답으로 시험한다.
- 5 와 6 은 4 를 기다리지 않는다. 9 의 카드와 메뉴도 4 없이 된다.
- 작업마다 전체가 돌아가는 상태로 끝난다. 화면의 탭은 7 까지 끝난 뒤에 연다.

## 0. 서브세션의 두 문제

**파일**: `apps/server/src/modules/subsessions/store.ts`, `…/service.ts`, `modules/delegations/service.ts`, `modules/runs/background.ts`, `wiring.ts`

1. `subsessions/store.ts` 에 `isWorking(db, conversationIds, { hasTasks })` 를 만든다. 조건은 설계 5.3. 대화 id 여럿을 받아 질의 수가 늘지 않게 한다.
2. `subsessionStateOf`, `hydrateSubsessions`, `checkAttention` 이 이것을 쓴다.
3. `background.ts` 에 `hasTasks(conversationId)` 를 더한다. 끊긴 러너의 것은 거짓이다. `background` 는 `subsessions` 보다 나중에 만들어지므로 `wiring.ts` 에서 함수로 넘긴다.
4. `delegations/service.ts` 의 `close` 가 실행 없이 닫을 때(`wake_blocked`, `no_delegator`, `stopped`) `onClosedWithoutRun(conversationId)` 를 부르고, `wiring.ts` 가 `checkAttention` 에 잇는다. 대화가 이미 닫혔으면 `checkAttention` 이 스스로 그친다.
5. 자식이 닫히거나 「확인 필요」 가 되면 부모도 `checkAttention` 을 부른다.

**시험**(`apps/server/test/subsessions.service.test.ts`, `delegations.service.test.ts`). 앞의 둘은 고치기 전에 실패하는 것을 확인했다.

- 자식만 일하는 부모는 `open` 이고 알림이 없다. 자식이 멈추면 부모도 `needs_attention` 이고 알림은 각각 한 번이다.
- 정리 실행이 한도에 막히면 알림이 한 번 가고 `conversation.updated` 가 나간다.
- 백그라운드 작업이 있으면 `open`, 러너가 끊기면 `needs_attention`.
- 맡긴 에이전트가 꺼져 `no_delegator` 로 닫혀도 알린다.

**함께**: `docs/guides/plan.md` 960줄의 ② 를 지우고, `web-behavior.md` 의 「확인 필요」 설명을 고친다.

## 1. 계약

**파일**: `packages/shared/src/board/index.ts`(새), `src/index.ts`, `src/wire/index.ts`, `src/push/index.ts`(필요할 때만)

- `BoardItemStatus`, `BoardAttentionReason`, `BoardItemSummary`, `BoardItemDetail`, `BoardActivity`, `BoardLink`, 요청 본문, `BOARD_LIMITS`(제목 120, 설명 6,000, 완료 조건 1,500, 결과 8,000, 한 번에 20개).
- `boardBrief(item)` 과 그 최대 길이. 최대로 채워도 `SUBSESSION_BRIEF_MAX` 를 넘지 않아야 한다.
- `boardItemPath`, `findBoardItemLinks(text, origin)`. `findDocumentLinks` 와 같은 방법.
- wire 에 `board.item.changed`, `board.changed`.
- 상태와 이유의 값은 뒤 단계의 것(`suggested`, `waiting`, `question`)까지 미리 넣는다. 옛 웹이 모르는 값을 만나지 않게 한다. 서버는 1단계에서 그 값으로 바꾸는 요청을 거절한다.

**시험**(`packages/shared/test/board.test.ts`): 한도의 경계, 최대로 채운 글이 요청 내용의 한도 안인지, 링크 찾기(다른 오리진, 글자가 이어진 주소, 다섯 개까지), 모르는 상태의 거절.

## 2. 테이블, 만들기, 읽기

**파일**: `apps/server/src/db/schema.ts`, `drizzle-pg/0005_board.sql`, `sqlite-import/tables.ts`, `modules/board/store.ts`, `…/routes.ts`(새), `org.ts`, `realtime/bus.ts`, `realtime/events.ts`

- 테이블 넷과 `SELECT core.enable_tenant_rls(...)`. `SINCE_PG` 에 넷을 더한다.
- `ON DELETE SET NULL` 이 있으면 `SET NULL (부모 열)` 로 고친다. 외래 키의 이름이 63자를 넘으면 직접 짓는다.
- 현황판 만들기(현황판 세션도 같은 구역에서), 읽기, 목록, 상세. 모두 `orgOnly`.
- 채널 판정은 `canReadChannel` 이 먼저, 역할이 다음. `kind = 'channel'` 이 아니면 없는 것과 같다.
- 현황판의 존재와 항목이 못 읽는 사람에게 드러나지 않게, 항목 id 로 들어오는 주소도 채널을 먼저 푼다.

**시험**: `pg-isolation.test.ts` 의 테이블 수 35 → 39, 다른 조직의 채널과 문서를 연결하지 못함. `board.routes.test.ts`(새): 못 읽는 채널과 없는 항목이 같은 404, 멤버의 만들기 403, 옛 주소 404, 두 번 만들기 `CONFLICT`, 목록의 다음 쪽과 검색. `sqlite-import.test.ts` 가 그대로 통과.

## 3. 상태 함수와 쓰기

**파일**: `modules/board/service.ts`(새), `…/rules.ts`(새. 표와 조건만 있는 순수 함수), `routes.ts`

- `transition`, `addItems`, `editItem`, `comment`, `addLink`, `removeLink`, `close`, `reopen`. 화면과 도구가 모두 이것을 부른다.
- 번호는 `boards.last_number` 를 같은 구역에서 올려 받는다.
- 고치면 `version`, 내용을 고치면 `content_version` 과 마지막으로 고친 사람도 바꾼다.
- 활동 기록은 상태를 바꾼 트랜잭션에서 함께 쓴다. 알림은 `afterCommit`.
- 보관한 채널은 `assertChannelWritable` 로 막는다.

**시험**(`board.rules.test.ts`, `board.service.test.ts`): 상태 표의 줄마다 되는 것과 거절되는 것, 실행 중인 일이 없는 에이전트 담당의 「진행 중」 거절, 닫기 규칙의 남은 것마다 하나씩, 강제로 닫기는 사람만, 같은 `version` 의 동시 수정 둘 가운데 하나만, 댓글은 `content_version` 을 올리지 않음, 다시 열기의 기록.

## 4. 맡기기와 판정

**파일**: `modules/board/start.ts`, `…/watch.ts`(새), `wiring.ts`, `org.ts`, `subsessions/service.ts`

- `brief`, `start`: 설계 5.5. `contentVersion` 이 다르면 `CONFLICT`. 같은 에이전트나 같은 `runner_project_id` 의 항목이 진행 중이면 `CONFLICT` 와 그 번호. 이 검사와 서브세션 열기가 한 구역이어야 두 사람이 동시에 맡기지 못한다.
- `blocked` 의 이유(`run_limit`, `open_failed`)는 바로 멈춤으로. 서브세션이 생기지 않았으면 항목은 그대로 두고 오류를 돌려준다.
- 현황판 세션이 닫혔으면 새로 만든다.
- 사건: `run.state`(실행이 서면 되돌리기), 서브세션 닫힘(결과 확인, 문서 연결). 서브세션 서비스에 닫힌 뒤의 훅을 하나 더한다. `(본 세션이 닫힘)` 으로 닫힌 것은 결과로 보지 않고 멈춤으로 둔다.
- 주기: `startAttachmentSweeper` 와 같은 방법으로 30초. `org.start()` 에서 켜고 `org.stop()` 에서 자동화 다음에 끈다. 시계와 간격을 시험에서 넣을 수 있게 한다.
- `org.recover()` 의 맨 끝에서 진행 중 항목을 한 번 잰다. 옮기지는 않고 시각만 적는다.

**시험**(`board.start.test.ts`, `board.watch.test.ts`): 설계 9절의 「실행 중인 일」, 「멈춤」, 「다시 시작」, 「맡기기」. 다시 시작은 같은 DB 로 서비스를 두 번 만들어 본다. 항목 1개와 200개에서 주기의 질의 수가 같은지 센다.

## 5. `/mcp` 도구 넷

**파일**: `packages/shared/src/control/tools.ts`(`EXTERNAL_CONTROL_TOOLS`), `modules/control/handlers.ts`, `…/service.ts`

- `list_board_items`, `get_board_item` 은 `read`, 나머지 둘은 `write`. 이 목록의 도구는 개인 토큰에만 보여 러너와 플러그인의 버전이 그대로다.
- `update_board_item` 은 맡기기와 강제로 닫기를 받지 않는다. 설명에 화면에서 하라고 적는다.
- 채널에 시스템 메시지를 남기지 않는다(`channelId` 를 주지 않는다). 활동 기록이 대신한다. 운영 이벤트는 남는다.

**시험**: `packages/shared/test/control.test.ts` 의 이름, 갈래, 입력 표. `control.mcp.test.ts`: 멤버의 토큰으로 추가, 수정, 닫기. 못 읽는 채널은 `NOT_FOUND`. 채널 안 에이전트가 부르면 모르는 도구. 20개 한 번에.

## 6. 화면: 탭과 읽기

**파일**: `apps/web/src/features/board/`(`queries.ts`, `BoardPanel.tsx`, `ItemView.tsx`, `parts.tsx`, 새), `app/router.tsx`, `app/layout/PanelTabs.tsx`, `ChannelHeader.tsx`, `features/messages/ChannelPage.tsx`, `realtime/handlers.ts`, `pwa/sw-logic.ts`

- 탭은 고른 것만 이름, 줄은 두 줄, 크게 보면 목록 옆에 상세.
- 묶음, 접힘, 더 보기, 빈 화면 둘, 불러오는 중, 오류, 찾을 수 없음, 보관한 채널의 읽기 전용.
- 실시간은 `version` 이 큰 것만 반영. 다시 연결되면 새로 받는다.
- 채널에서만 탭을 둔다. DM 은 `ChannelPage.tsx` 의 `only` 목록에 넣지 않으면 된다.
- `useIsNarrow()` 를 `&&` 나 `||` 뒤에서 부르지 않는다. 시안에서 「크게 보기」 가 이것으로 고장 났다.

**시험**(`board.test.tsx`): 묶음의 순서와 내 차례 먼저, 6번째부터 더 보기, 낡은 `version` 의 이벤트를 버림, 관리자와 멤버의 빈 화면, 보관한 채널에 버튼이 없음. `layout.test.tsx` 의 탭 이름 시험은 고른 탭만 이름을 보이는 것에 맞춰 고친다. `sw-logic` 의 허용 주소. `a11y.test.tsx` 에 두 화면.

## 7. 화면: 쓰기

**파일**: `features/board/dialogs.tsx`, `mutations.ts`(새), `ItemView.tsx`

- 추가, 수정, 충돌, 맡기기, 닫기, 강제로 닫기, 다시 열기, 댓글, 링크.
- 맡기기 창의 글은 `GET …/brief` 로 받는다. 창을 연 동안 `content_version` 이 바뀌면 버튼을 막고 다시 확인받는다.
- 충돌에서 쓰던 글을 지우지 않는다.

**시험**: 창을 연 뒤 바뀌면 맡기지 못함, 다른 사람이 고친 글의 경고, 진행 중인 에이전트를 고르지 못하고 번호를 보임, 남은 일이 있을 때 닫기 버튼이 없음, 충돌에서 두 갈래, 실패하면 창과 글이 남음.

## 8. 알림

**파일**: `modules/push/triggers.ts`, `…/service.ts`

- 멈춤과 결과 확인을 맡긴 사람에게. 주소는 항목의 것. 제목과 내용은 싣지 않는다.
- 항목에 연결된 서브세션의 「확인 필요」 푸시는 보내지 않는다. 화면의 표시는 그대로다.

**시험**: 받는 사람, 내용이 실리지 않음, 한 사건에 알림 하나, 보관한 채널은 보내지 않음.

## 9. 채팅과 잇기

**파일**: `features/messages/MessageItem.tsx`, `features/conversations/SubsessionHeader.tsx`, `features/board/ItemCard.tsx`(새), 서버의 대화 응답

- 메시지 메뉴의 「현황에 항목 추가」, 서브세션 머리의 항목 링크, 본문 주소의 카드.
- 서브세션 머리는 대화 응답에 `boardItem: { id, number, title }` 을 실어 그린다. 머리마다 현황판 전체를 받지 않는다. 선택 칸이라 옛 웹은 지나친다.
- 360px 에서는 항목 링크를 아래 줄에 둔다. 한 줄에 두면 본 세션의 이름이 사라진다.

**시험**: 카드가 못 읽는 항목의 제목을 드러내지 않음, 메뉴에서 만든 항목에 원본 메시지가 연결됨, 360px 에서 넘치지 않음.

## 10. 문서와 마지막 확인

- `plan.md` 결정 표, `web-behavior.md`, `project-structure.md`, `dev-fake.md`(현황판 씨앗과 대본), 사용 설명서 `track-work.md`(영어와 한국어), 용어집, `.ruler/60-ui.md`.
- `dev:fake` 에 현황판 하나와 상태별 항목을 넣는다.
- `dev:fake` 로 Chromium, WebKit, Firefox 에서 추가 → 맡기기 → 결과 확인 → 닫기 → 다시 열기. 키보드만으로도 한 번. 360, 390, 1440px 와 두 테마.
- 서버를 실행 중에 껐다 켜고 2분 뒤 멈춤이 되는지 본다.
- 서버 0.6.0. 되돌릴 때는 옛 이미지로 바꾸면 된다. 새 테이블은 남고 옛 서버는 보지 않는다.
