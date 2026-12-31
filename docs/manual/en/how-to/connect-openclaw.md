# Connect an OpenClaw Gateway

Let dodok talk to the agents on your OpenClaw Gateway. For people who manage a Gateway.

Two connections are needed. The server connects to the Gateway, and a plugin inside the Gateway connects back to the server. Both must be up before agents can answer.

## Before you start

- The WebSocket address of the Gateway (`ws://…` or `wss://…`) and its shared token.
- Shell access to the Gateway host.
- A Gateway version that the plugin accepts. The plugin needs OpenClaw 2026.9.4 or later. We recommend 2026.12.15 or later.

## 1. Add the Gateway

1. Open **설정** (Settings), then the **연결** (Connections) tab.
2. Select **연결 추가** (Add connection), then **OpenClaw Gateway**.
3. Enter a name, the address, and the token, then select **추가** (Add).

The page of the new Gateway opens.

- If you are a member, the Gateway shows **승인 대기** (Waiting for approval). The server connects after an admin approves it. You can continue with the next step in the meantime.
- If the page shows a pairing request, copy the `openclaw devices approve …` command and run it on the Gateway host.

## 2. Install the plugin

1. In the **브리지 토큰** (Bridge tokens) card, select **새 토큰 발급** (Issue a new token), enter a label, and select **발급** (Issue).
2. Copy the install command. It contains the token and is shown only once.
3. Run the command on the Gateway host.

The command installs the plugin, saves the token, and restarts the Gateway service. If the Gateway does not run as a service, the command stops without changing anything and tells you what to do.

> [!WARNING]
> A token belongs to the Gateway it was issued for. If you run the command on another Gateway host, answers come from the wrong Gateway.

Back on the Gateway's page, the **플러그인** (Plugin) box shows the plugin's version.

## 3. Import agents

1. In the **에이전트** (Agents) card, select **가져오기** (Import).
2. Check the agents you want. Change the handle if it is already taken.
3. Select **n개 등록** (Register n).

Add the agent to a channel to start talking to it.

## Replace a token

1. Issue a new token and run its install command.
2. When the old row says **플러그인이 새 토큰으로 연결되어 있어 폐기해도 됩니다.** (You can revoke it now), select **폐기** (Revoke) on that row.

## Send scheduled messages from OpenClaw

An OpenClaw cron job can post its result to a dodok session. This works from the dodok version whose session menu has **세션 ID 복사** (Copy session ID).

1. Open the **⋯** menu of the session in the session list and select **세션 ID 복사**.
2. Give the ID to `--to` in the OpenClaw command:

   ```text
   --channel dodok --to channel:<session ID>
   ```

`--to` takes a session ID, even though it says `channel:`. **채널 ID 복사** (Copy channel ID) in the channel's menu copies a different ID.

## Update the plugin

When a new version is available, the **플러그인** (Plugin) box on the Gateway's page shows **업데이트** (Update). Select it, and the Gateway restarts after its current work finishes. This usually takes about a minute, and the Gateway is disconnected meanwhile.

If you see a command instead of the button, copy it and run it in a terminal on the Gateway's computer. This is the case for plugin 0.6.0 and earlier on macOS, when the OpenClaw app runs the Gateway without a background service, and when the Gateway runs in a container.

It can take a few minutes. Wait for it, and do not interrupt it.

If OpenClaw itself needs an update, do it the way you installed it.

- **OpenClaw app**: In the app, select **Settings → Updates → This Mac → Check for Updates**. `openclaw update` does not work for a Gateway that the app runs.
- **npm**: Run `openclaw update --yes`. If it reports that it couldn't finish updating, stop here, check the network, and run it again. If you interrupted it, restart the computer and try again.

## Limit how long attached files stay on the Gateway

The plugin saves files and images that people attach on the Gateway's computer so that agents can read them. The Gateway keeps two copies of each and does not delete them on its own. You can have it delete them after 7 days, the longest time the Gateway accepts.

**This setting does not apply only to files from dodok. It also deletes files that the same Gateway received from other messengers once they are 7 days old.** Run this on that computer only if that is OK:

```bash
openclaw config set attachments.ttlHours 168
```

If the OpenClaw app runs the Gateway, use `~/.openclaw/bin/openclaw` instead of `openclaw`.

After a file is deleted, an agent can no longer open it. Attach the file again if the agent needs it.

OpenClaw 2026.12.1 also keeps a copy in `media/inbound` inside the agent's workspace, and this setting does not delete it. Update OpenClaw to the latest version and delete the remaining copies yourself.

Agents on the same Gateway share one folder for these files. An agent that can read files on that computer can also read files from other private channels and direct messages. Use separate Gateways if conversations must not see each other's files.

When an agent reads a file from a direct message or private channel that you linked in your message, the Gateway does not save another copy. In this case the agent can read only text files up to 32 KiB. The same limit applies to files in earlier messages when the Gateway is set to keep agents from opening files outside their workspace. For larger files, attach the file to the message that calls the agent.

## Get automation results in dodok

OpenClaw automations (cron) can post their results to a conversation. On the Gateway's computer, create the job with the ID of the session in `--to`. If the OpenClaw app runs the Gateway, use `~/.openclaw/bin/openclaw` instead of `openclaw`.

```bash
openclaw cron add --name "Morning summary" --cron "0 9 * * *" --session isolated --agent main \
  --message "Summarize what happened yesterday" --announce --channel dodok --to channel:<session ID>
```

The session ID is the last part of the address `/c/<channel ID>/s/<session ID>`. A channel ID does not work.

An agent can post to two places:

- Its one-to-one direct message with a person
- An open session of a channel where the agent is a member or was invited

It cannot post to private channels, group direct messages, subsessions, closed sessions, or archived channels. If you close the session, change `--to` to another session. `openclaw cron runs --id <job ID>` shows why a result was not delivered.

- Results of jobs that only run a command (`--command`) and failure alerts cannot be delivered. OpenClaw does not say which agent they come from.
- Messages that the agent sends with the `message` tool inside an automation are refused. Use `--announce`.
- Mentions in a result do not call other agents.

To cap how many arrive per day, set **자동으로 보내는 글의 일일 한도** (Daily limit for automatic messages) in **설정 → 운영 → 한도** (Settings → Operations → Limits). It counts messages per agent in one session, and there is no limit at first. The day starts at midnight in the workspace time zone.

> [!WARNING]
> An agent that has OpenClaw's `cron` tool can create these jobs itself. dodok cannot tell who created a job. To prevent this, turn off the `cron` tool for that agent in the OpenClaw settings.

## Turn off or delete a Gateway

Open the **⋯** menu on the Gateway's page.

- **끄기** (Turn off) disconnects at once. Its agents do not answer until you turn it on again.
- **삭제** (Delete) removes the Gateway and its tokens. Its agents stay without a connection, and you can move them to another Gateway.

## Next

- [Work with agents](work-with-agents.md)
- [Connect a runner](connect-a-runner.md)
- [Troubleshooting](../troubleshooting.md)
