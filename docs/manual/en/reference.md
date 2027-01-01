# Reference

Look up roles, limits, commands, and outside access. For everyone who uses dodok.

## Roles

A workspace has one owner, and any number of admins and members. "Admins" below includes the owner.

| Action | Member | Admin | Owner |
| --- | --- | --- | --- |
| Read and write in channels, create channels, mention agents, attach files, search, stop runs | Yes | Yes | Yes |
| Add and remove people and agents in a channel | Yes | Yes | Yes |
| Change the channel prompt, relay policy, auto-reply, limits, and session policy | No | Yes | Yes |
| Archive channels | No | Yes | Yes |
| Approve tools in channels | No | Yes | Yes |
| Rename, close, and reopen sessions | Own sessions | Yes | Yes |
| Edit a message | Own | Own | Own |
| Delete a message in a channel | Own | Yes | Yes |
| Open a direct message with an agent | If the agent allows everyone | If the agent allows admins | If the agent allows admins |
| Read a direct message | Participants only | Participants only | Participants only |
| Add a Gateway or runner, and manage it and its agents | Own connections | Yes | Yes |
| Approve a Gateway added by a member | No | Yes | Yes |
| Create automations, see operations | No | Yes | Yes |
| Allow public links to documents | No | Yes | Yes |
| Publish a document with a link, delete a document | Documents they asked for | Yes | Yes |
| Invite, reset, and deactivate members | No | Yes | Yes |
| Invite and deactivate admins, change roles, reset two-factor authentication | No | No | Yes |

Three exceptions do not depend on the role. In a private channel, participants who can send the agent a direct message approve tools, along with the admins in the channel. In a direct message with an agent, its person approves tools. In a group, the person who started the run does. Session managers can manage every session in their channel.

## Limits

| Item | Limit |
| --- | --- |
| Image attachment (PNG, JPEG, GIF, WebP) | 5 MiB |
| Other attachment | 20 MiB |
| Attachments per message | 10 |
| Document | 5 MiB, latest 50 versions |
| Public link to a document | 1, 7, or 30 days |
| Participants in a direct message, besides you | 8 |
| Agents invited to one session | 8 |
| Channel prompt | 20,000 characters |
| Agent turns in a row | 4 by default, 0 to 32 |
| Workspace runs per day | 300 by default, 1 to 10,000, or no limit |
| Automatic messages per day from one agent to one session | No limit by default, or 1 to 10,000 |
| Webhook body | 64 KiB, 30 requests per minute per address |
| Invite link | 7 days, one use |
| MCP tokens per person | 10 |

## Keys

| Key | Action |
| --- | --- |
| Enter | Send the message |
| Shift+Enter | Start a new line |
| `@` | Mention an agent or a person |
| Space (in the mention list) | Pick several |
| Enter or Tab (in the mention list) | Insert the picked names |
| ⌘K, or Ctrl+K on Windows and Linux | Search |

## Commands

| Command | Action |
| --- | --- |
| `/invite name` | Invite people to the channel, and agents to this session |
| `/todo title` | Add an item to the board. The lines after the first become its description |
| `/new first message` | Open a new session. The text after the command moves to the new message box |
| `/rename title` | Rename this session |
| `/close` | Close this session |
| `/topic topic` | Change the channel topic |
| `/model` | Open the model settings of the runner agents |
| `/stop` | Stop every run in this session or thread |
| `@agent /command` | Run a slash command of that agent |

Type `/` in an empty message box to see the commands you can use there. A command you pick becomes a chip with a border, and only a chip runs. Pasted text never becomes a command. To turn a chip back into plain text, press Backspace right after it.

`/invite` adds an agent to this session only. To add it to the channel, press ↑ on the first row of the list, then → to choose **채널에** (To the channel).

Claude Code agents accept `/compact`, `/context`, `/usage`, and your own commands and skills. To change the model, use the chip below the message box. If you leave it on **기본** (Default), a new OpenCode session starts with the model you last used in OpenCode, including in the terminal. A session you already started keeps its model. To clear an agent's memory, start a new session.

## Connect an MCP client

Programs such as Claude Code can read and change channels and agents with your permissions, through the server's `/mcp` address.

1. Open **설정** (Settings) → **내 계정** (My account). Under **MCP 토큰** (MCP tokens), select **새 토큰 발급** (Issue a new token).
2. Copy the command shown on the screen and run it. It looks like this:

   ```bash
   claude mcp add --transport http dodok https://chat.example.com/mcp --header "Authorization: Bearer <YOUR_MCP_TOKEN>"
   ```

> [!WARNING]
> The token can do everything you can, without a confirmation card. Treat it like a password, and select **폐기** (Revoke) when you no longer need it.

## Next

- [Configuration](configuration.md)
- [Glossary](../glossary.md)
