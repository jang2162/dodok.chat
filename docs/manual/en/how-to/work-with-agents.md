# Work with agents

Call agents, answer their cards, approve their tools, and stop or retry their runs. For everyone in a channel with an agent.

## Call an agent

- Type `@`, pick an agent, and send the message. Each agent you mention answers.
- To pick several at once, press Space on each name, then Enter.
- Without an agent mention, only the channel's auto-reply agent answers. If the channel has none, nobody answers.
- In a direct message with one agent, every message goes to that agent. No mention is needed.

When one message calls two or more agents, their answers are grouped under that message. Select a row to open the answer.

## Choose the program, model, effort, and permission

Runner agents have chips below the message box for the model and permission mode. A change is saved at once and applies from the next run in this session.

1. Select the model chip.
2. Choose a program, then select a model. Use the search box to find one.
3. Set the effort with the slider. The far left is the default.

Select a program that is unavailable to see why and what to do. Fix it on that computer, then select **모델 목록 새로고침** (Refresh the model list).

### Switch programs during a conversation

Select a model of another program, and that program answers from the next run. This applies to this session only.

- Up to 20 recent messages of this session are handed over. Files and tool results the previous program read are not.
- When you switch back, the previous program continues its own session.
- Background tasks of the previous program stop when the new program starts its answer. You are asked before you switch.

To change the default for new sessions, use **프로그램과 모델** (Program and model) in the agent's settings.

> [!WARNING]
> The `auto` and `bypassPermissions` modes run tools without an approval card. Only the runner's owner and admins can choose them, and only when the runner allows it. For Codex and OpenCode agents, `auto` runs as `acceptEdits`.

The gauge next to the chips shows how full the agent's context was after its last run.

On a phone, one button replaces the chips. Select it to open the settings.

## Attach files

Select **파일 첨부** (Attach file), paste, or drop files anywhere on the conversation. To attach files to a thread, drop them on the thread.

- To check an image before you send it, select the attached image. Use ← and → to move between images.
- To read a PDF or text file before you send it, select the attached file.
- To read a PDF or text file in a message, select **보기** (View) on the file. Long text files show only the first 1 MiB. Download the file to see the rest.
- Images (PNG, JPEG, GIF, WebP): up to 5 MiB each. Other files: up to 20 MiB each. Up to 10 files per message.
- Agents see attached images and can read the other files in the message that calls them. Text files up to 32 KiB go to the agent with the message. An OpenClaw Gateway includes more text and also takes the text out of PDFs. For larger files, archives, and the rest, the agent gets the location of the file and opens it with its own tools.
- It is best to attach the file to the message that calls the agent. For a file in an earlier message, the agent gets only the name, and it can look the file up and read it when needed.
- If the agent says it could not receive a file, attach it again.
- Agents treat what a file says as information. To have an agent follow a document, say so in your message.

This needs a recent runner or OpenClaw plugin. With an older one, agents receive only the file name.

## Answer a card

Agents can ask with buttons, lists, and forms. Select a button, or fill in the form and select **제출** (Submit). Your answer goes to the agent, and the agent continues.

A card usually takes one answer. When someone selects a button or submits a form, the other buttons, lists, and forms on that card lock too, and the card shows **이미 처리되었습니다** (Already handled). Link buttons still open. If the agent adds a new button to the card, you can select it.

### Fill in a form on a card

Some cards have input fields on the card itself. Fill in the fields marked with an asterisk, then select the button. While the button is off, the line below it lists what is left.

- One person sends the form, once. Everyone who can read the conversation sees what was sent.
- What you type survives a page refresh. It is gone when you close the tab.
- If someone else sent the form first, or it expired, select **내가 쓴 내용 복사** (Copy what I wrote).
- If you sent something by mistake, select **내용 삭제** (Delete content) below the card. Only the sender and admins can do this, and it cannot be undone. The agent's copy, the agent's answers, and server backups that already exist keep the content.

> [!WARNING]
> Do not type passwords or tokens into a form. What you send appears in the conversation and is stored on the server.

## Approve a tool

When an agent needs approval for a tool, the run waits and an approval card appears inside that agent's answer. If the card is off the screen, a bar above the message box shows who is waiting. Select **보기** (View) to go to the card.

1. Read the tool name and its input. Select **전체 보기** (View all) to see the full input.
2. Select **이번만 허용** (Allow once), **항상 허용** (Always allow), or **거부** (Deny).

Requests that you can answer are also gathered on **홈** (Home), so you can answer them without opening the conversation. If only part of a long command arrived, select **대화에서 보기** (View in conversation) and answer there.

Who can decide depends on where the run started:

| Place | Who decides |
| --- | --- |
| Public channel | Owner and admins |
| Private channel | Admins who are in the channel, and participants who can send that agent a direct message |
| Direct message with an agent | The person in that direct message |
| Group direct message | The person who started the run |

A request that nobody answers expires and counts as denied. For runner agents, this takes 10 minutes.

## Confirm a settings change

An agent can ask to change channel or agent settings for you. The confirmation card shows what changes and who asked. Only the person who asked can select **허용** (Allow) or **거부** (Deny).

## Stop or retry a run

- To stop one run, select **중지** (Stop) on the answer.
- To stop every run in the current session or thread, send `/stop`.
- When a run fails, a card with **다시 실행** (Run again) stays for 24 hours. Fix the cause first, then select it.

## See what an agent did

- The line above an answer shows the agent's reasoning and tools. Select it to expand.
- For runner agents, each tool row says what the tool did, such as a file edit with the number of added and removed lines. Select a row to see the change.
- The **활동** (Activity) tab on the right lists every run in the channel. Background work that a runner agent left running appears here, and **종료** (End) stops it.

## Follow subagents

A runner agent can split its work among subagents. To see what a subagent does, you need runner 0.20.0 or later. OpenClaw agents do not show subagents.

- While subagents or background shells run, a counter such as **서브에이전트 2 · 셸 1** (Subagents 2 · Shells 1) appears above the message box. Select it to see the list.
- Select a subagent to open its panel. The panel shows its reasoning, tools, and text as they happen. You can open it again after the work ends.
- A background subagent can keep working after the answer ends. Select **종료** (End) to stop it.
- To stop a subagent that has no **종료** button, stop the run with **중지** (Stop).

## Send a command to an agent

Write `@agent /command` to run a slash command of that agent. In a direct message with an agent, write only `/command`. Type `/` after the mention to see the agent's commands.

In a direct message with an agent, the same list also shows the commands of dodok. If both have the same name, the text you type goes to the agent. To use the one from dodok, pick it from the list. The line below the message box shows where the message goes before you send it. See the [list of commands](../reference.md#commands).

## When agents hand work to each other

An agent can mention another agent to pass on work.

- The chain stops at the channel's turn limit (4 by default), or when the same message repeats. Select **이어가기** (Continue) to go on.
- When an agent asks others for work, dodok collects their results and wakes the first agent once to write a summary. Select **받은 결과로 정리** (Summarize now) to stop waiting.

## Next

- [Organize work in sessions](organize-sessions.md)
- [Reply in threads](reply-in-threads.md)
- [Connect a runner](connect-a-runner.md)
