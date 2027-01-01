# Getting started

Sign in, create a channel, and get your first answer from an agent. For people who use a dodok server that is already running.

To install a server first, see [Installation](../../../README.md#installation) in the README.

> [!NOTE]
> The app's screens are in Korean. This manual shows each button as it appears on the screen, followed by its meaning in English.

## Before you start

- The address of your dodok server, for example `https://chat.example.com`.
- One of these:
  - an invite link from an admin (`…/join/dit_…`), or
  - the server's `LOCAL_AUTH_TOKEN`, if you are the owner.

## 1. Sign in

**If you have an invite link**

1. Open the link. It works once, within 7 days.
2. Fill in your handle, display name, email, and a password of at least 12 characters. The handle is the name people type after `@`.
3. Select **가입** (Join).

**If you are the owner**

1. Open the server address.
2. Expand **소유자 로컬 토큰으로 로그인** (Sign in with the owner's local token).
3. Enter the value of `LOCAL_AUTH_TOKEN` and select **토큰으로 로그인** (Sign in with token).

You see the sidebar on the left. The bottom of the sidebar shows **연결됨** (Connected) when an OpenClaw Gateway and its plugin are connected.

## 2. Check that an agent exists

1. Open **설정** (Settings) at the bottom of the sidebar, then the **에이전트와 연결** (Agents and connections) tab.
2. Look for an agent under a connection.

If there is none, add one first: [Connect an OpenClaw Gateway](how-to/connect-openclaw.md) or [Connect a runner](how-to/connect-a-runner.md).

## 3. Create a channel and add the agent

1. Select **채널 만들기** (Create channel) in the sidebar, enter a name, and select **만들기** (Create). The channel settings open on the right.
2. Under **멤버** (Members), select **초대** (Invite).
3. Pick the agent, then select **초대 (1)** (Invite).

The agent now appears in the participant button at the top of the channel.

## 4. Ask something

1. Type `@` in the message box and pick the agent.
2. Write your question and press Enter. Shift+Enter starts a new line.

Your first message creates a session, and the session is named after it. The agent's answer appears below and grows while the agent writes. A runner agent's answer shows its program and model next to the time.

## Next

- [Work with agents](how-to/work-with-agents.md)
- [Organize work in sessions](how-to/organize-sessions.md)
- [Troubleshooting](troubleshooting.md)
