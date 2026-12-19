# Post messages automatically

Post a message at a set time or when another service sends a webhook, and let it call an agent. For the owner and admins.

## Create an automation

1. Open **설정** (Settings), then the **자동화** (Automations) tab, and select **만들기** (Create).
2. Enter a name and choose a channel.
3. Choose **예약** (Schedule) or **웹훅** (Webhook). You cannot change this later.
4. Write the message, up to 4,000 characters. Type `@` to mention the agent that should answer.
5. For a schedule, choose how often and when. Then save.

Each automation posts into its own session, named `⚙` and the automation's name.

> [!NOTE]
> Only agents mentioned in the message answer. The channel's auto-reply agent does not answer automations.

## Schedules

Times use the workspace time zone, `Asia/Seoul` by default. Change it under **설정** (Settings) → **운영** (Operations).

If the server was off at the scheduled time, it posts once when it starts within 10 minutes. Later than that, it skips the post.

## Webhooks

1. Copy the address shown after you create the automation. It is shown only once.
2. Enter it in the other service as the webhook address.

Each POST adds its body under your message as a code block. Bodies can be up to 64 KiB, and one address accepts 30 requests per minute. Mentions inside the body do not call anyone.

> [!WARNING]
> Anyone who has the address can post to the channel. If it leaks, open **수정** (Edit) and select **주소 다시 만들기** (Create a new address). The old address stops working at once.

## Run, pause, or delete

- **지금 실행** (Run now) posts the message once and leaves the schedule as it is.
- The switch on the row pauses the automation.
- **삭제** (Delete) removes the automation. Messages that it already posted stay.

A warning on the row means that a mentioned agent is missing from the channel or turned off.

## Next

- [Manage channels](manage-channels.md)
- [Work with agents](work-with-agents.md)
