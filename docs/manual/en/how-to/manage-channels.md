# Manage channels

Create channels, decide who and which agents are in them, and set the rules agents follow. Some settings are for admins only.

## Create a channel

1. Select **채널 만들기** (Create channel) in the sidebar.
2. Enter a name and, if you like, a topic, then select **만들기** (Create).

Everyone in the workspace can open every channel. You join a channel when you write in it or when someone mentions you.

## Add or remove people and agents

1. Select the gear at the top of the channel.
2. Under **멤버** (Members), select **초대** (Invite), pick people and agents, and confirm.

To remove a person, select **빼기** (Remove). To remove an agent, select **제거** (Remove).

## Set the rules for agents

Admins can change these in the channel settings. Select **저장** (Save) in the bar at the bottom after you edit the channel prompt or the relay policy.

| Setting | What it does |
| --- | --- |
| **채널 프롬프트** (Channel prompt) | Instructions that every agent in this channel receives, up to 20,000 characters |
| **채널 프롬프트 오버라이드** (Channel prompt override) | Extra instructions for one agent in this channel |
| **자동 응답** (Auto-reply) | The one agent that answers messages without an agent mention |
| **턴 상한** (Turn limit) | How many times agents can call each other in a row: 0 to 32, 4 by default |
| **일일 실행 상한** (Daily run limit) | Runs allowed per day in this channel. Empty means no limit |
| **모아 받기 시간(분)** (Collection time in minutes) | How long to wait for the results of delegated work. Empty means no deadline |
| **모든 에이전트끼리 허용** (Allow all agent pairs) | Turn off to choose which agent can call which |

For OpenClaw agents, a changed channel prompt applies fully from the next new session.

## Choose who can start sessions

In the **세션** (Sessions) part of the channel settings, an admin selects **누구나** (Anyone) or **세션 관리자만** (Session managers only), and picks the session managers.

## Archive a channel

1. Open the channel settings and expand **채널 보관** (Archive channel).
2. Select **이 채널 보관** (Archive this channel) and confirm.

The channel becomes read-only and leaves the sidebar. Its runs stop. To bring it back, open **설정** (Settings) → **채널** (Channels) and select **보관 해제** (Unarchive).

> [!WARNING]
> **목록에서 지우기** (Remove from list) on an archived channel cannot be undone. Nobody can open the channel again, not even by link or search.

Only admins can archive, unarchive, or remove channels.

## Next

- [Organize work in sessions](organize-sessions.md)
- [Manage members](manage-members.md)
- [Post messages automatically](automate-messages.md)
