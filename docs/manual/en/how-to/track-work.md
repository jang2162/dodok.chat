# Track work on the board

Keep a list of the channel's work, hand items to agents, and check their results. For everyone who works in a channel.

## What the board is

Each channel can have one board, called **현황** (Board). An item is one result or one decision. It stays after its sessions are closed. Everyone who can see the channel can see the board. Direct messages do not have one.

## Create the board

You need to be an admin.

1. Open the channel and select **현황** (Board) at the top. On a phone, select **더 보기** (More) first.
2. Select **만들기** (Create).

In a channel without a board, an admin can also ask an agent to put work on the board. Select **허용** (Allow) on the confirmation card to create the board and its items together.

## Add an item

1. Select **항목 추가** (Add item).
2. Enter a title. A description and completion criteria are optional.
3. Select **추가** (Add).

You can also open **더 보기** (More) on a message and select **현황에 항목 추가** (Add item to board). The item links back to the message.

## Accept suggestions from agents

When an agent finds leftover work or an open decision, it adds a suggestion under its reply. Select **예정에 추가** (Add to planned) to make it an item, or **제거** (Remove) to drop it.

Admins can change this for each channel with **에이전트가 스스로 추가** (Agents add on their own) in **현황판 설정** (Board settings).

- **안 함** (Never): agents add items only when asked.
- **제안으로** (As suggestions): a person accepts each one. This is the default.
- **바로 항목으로** (As items): they become items right away.

## Hand an item to an agent

1. Open the item and select **에이전트에게 맡기기** (Assign to agent).
2. Choose an agent.
3. Check **작업 위치** (Work location). If another item is in progress in the project, **새 워크트리** (New worktree) is already selected.
4. Read what the agent will receive, and select **맡기기** (Assign).

The agent works with your permissions. If another person wrote the text, read it carefully first.

To do it yourself, select **직접 하기** (Do it myself).

## Hand out several items at once

A worktree is a separate working copy of a git repository. Each agent works in its own, so their files do not mix.

- It starts from the last commit of the project. Uncommitted files, `.env`, and installed packages are not in it.
- The result is committed to the branch shown on the item. Push and merge it yourself.
- Each project can have up to 5.
- Projects that are not git repositories, or that use Git LFS or submodules, take one item at a time.

Closing the item deletes the worktree and keeps the branch. A worktree with uncommitted files is not deleted. **Files that git ignores, such as `.env`, are deleted with it and cannot be recovered.** Check their names in the dialog before you close the item.

## Check what needs you

The number next to **현황** (Board) counts the items that need you. You also get a notification. A dot in the list marks an item that changed since you last opened it.

| State | Meaning | What to do |
| --- | --- | --- |
| **질문** (Question) | The agent asked something and is waiting | Choose or type your answers, then select **답 보내기** (Send answers). If there are no choices, select **서브세션에서 답하기** (Answer in subsession) |
| **결과 확인** (Review) | The agent finished and left a result | Check the result, then select **완료로 닫기** (Close as done) |
| **다시 확인** (Check again) | It is time to check what the item was waiting for | Check it, then select **닫기** (Close) or **더 기다리기** (Keep waiting) |
| **멈춤** (Stalled) | The work stopped because of an error, a limit, or a restart | Open the subsession, or select **다시 맡기기** (Assign again) |

A stop shows on the board about two minutes after it happens.

The people who were asked and admins can answer. Only the first set of answers counts. The agent then continues with the permissions of the person who answered. You can answer days later.

Items from all your channels are gathered on **홈** (Home), the screen you see when you open the app. What needs you comes first.

## Put an item on hold

Use this when you wait for a reply or a date.

1. Open **더 보기** (More) on the item and select **대기 중으로 변경** (Change to waiting).
2. Enter what you are waiting for, and choose when to check again.
3. Select **변경** (Change).

When the time comes, the board bot checks first. If there is no board bot, you get a notification.

## Choose a board bot

You need to be an admin. The board bot runs on its own when a result arrives or a waiting item is due. It compares the result with the completion criteria, leaves a comment, and asks when a person has to decide.

1. Select **현황판 설정** (Board settings) at the top of **현황** (Board).
2. Choose the **담당 봇** (Board bot) and select **저장** (Save). Only agents in this channel can be chosen.

- The board bot cannot close items, hand work to other agents, or make documents.
- If it finds new work, it leaves a **제안** (Suggestion). It becomes an item when you select **예정에 추가** (Add to planned).
- It runs on its own up to 20 times a day. After that, results come straight to you.

## See the state of a project

Connect a project on your runner to show its branch, changed files, and unpushed commits at the top of the board. **Everyone who can see the channel can see them.**

1. Select **현황판 설정** (Board settings). You see it if you are an admin or have your own runner.
2. Under **프로젝트** (Projects), choose what to connect.
3. To show pull requests, choose **GitHub PR도 읽기** (Also read GitHub PRs). The runner computer needs the GitHub CLI (`gh`), signed in.
4. Select **저장** (Save).

Only the runner's owner can connect a project. Admins can also disconnect it. If you link a PR address to an item, the item shows whether the PR is open, merged, or closed. A waiting item is checked again when that PR is merged or closed.

## Turn on the board check

The board bot can look at the connected projects on a schedule and suggest work. This is off at first.

1. In **현황판 설정** (Board settings), choose a board bot and connect a project.
2. Choose how often under **둘러보기** (Board check), and select **저장** (Save).

The bot runs only when there is something new to see: a PR with failing checks, a PR with no change for 7 days, or a commit not pushed for 2 days. Each run uses the agent's quota.

## Close and reopen an item

1. Open **더 보기** (More) on the item and select **닫기** (Close).
2. Choose **완료** (Done) or **취소** (Canceled), and enter the result or the reason.

You cannot close an item while its agent is working, its subsession is open, a question is unanswered, it is waiting for something, or a linked PR is open. **강제로 닫기** (Force close) closes it anyway, but does not stop the agent.

To continue a closed item, select **다시 열기** (Reopen). The earlier result stays in the history.

## Next

- [Organize work in sessions](organize-sessions.md)
- [Read and keep documents](read-documents.md)
