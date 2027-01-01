# Post messages automatically

Post a message at a set time or when another service sends a webhook, and let it call an agent. For the owner and admins.

## Create an automation

1. Open **설정** (Settings), then the **자동화** (Automations) tab, and select **만들기** (Create).
2. Enter a name and choose a channel.
3. Choose **예약** (Schedule) or **웹훅** (Webhook). You cannot change this later.
4. Write the message, up to 4,000 characters. Type `@` to mention the agent that should answer.
5. For a schedule, choose how often and when.
6. Choose the **세션** (Session) to post into, then save.

> [!NOTE]
> Only agents mentioned in the message answer. The channel's auto-reply agent does not answer automations.

## The session it posts into

| Choice | Where the message goes |
| --- | --- |
| **늘 같은 세션** (Always the same session) | One session, named `⚙` and the automation's name. This is the default |
| **기간마다 새 세션** (A new session each period) | One per period. Every `1일` (day) makes 「아침 브리핑 · 1월 3일」. Every `2주` (weeks) makes 「주간 정리 · 1월 4일~17일」 |
| **게시할 때마다 새 세션** (A new session each time) | One per message. From the second one on the same day, the title also has the time |

- Periods follow the calendar in the workspace time zone. A day changes at midnight, a week on Monday, and a month on the 1st.
- With 2 or more, such as every `2주`, counting starts from the week you chose it in. If you change the number or the unit, the next message starts a new count.
- You can choose up to 365 days, 52 weeks, or 12 months.
- **게시할 때마다 새 세션** makes up to 30 sessions a day for one automation. Later messages go to the last session of that day.
- If you close the session of a period, the next message makes a new one.

> [!NOTE]
> An agent starts without knowing the conversations in other sessions. If it needs earlier messages, such as comparing with yesterday, choose **늘 같은 세션**.

Old sessions are not closed for you. Session managers of the channel and admins can close the sessions an automation made.

## Schedules

Times use the workspace time zone, `Asia/Seoul` by default. Change it under **설정** (Settings) → **운영** (Operations).

If the server was off at the scheduled time, it posts once when it starts within 10 minutes. Later than that, it skips the post.

## Webhooks

1. Copy the address shown after you create the automation. It is shown only once.
2. Enter it in the other service as the webhook address.

Each POST adds its body under your message as a code block. Bodies can be up to 64 KiB, and one address accepts 30 requests per minute. Mentions inside the body do not call anyone.

> [!WARNING]
> Anyone who has the address can post to the channel. If it leaks, open **수정** (Edit) and select **주소 재발급** (Create a new address). The old address stops working at once.

## Run, pause, or delete

- **지금 실행** (Run now) posts the message once and leaves the schedule as it is.
- The switch on the row pauses the automation.
- **삭제** (Delete) removes the automation. Messages that it already posted stay.

A warning on the row means that a mentioned agent is missing from the channel or turned off.

## Next

- [Manage channels](manage-channels.md)
- [Work with agents](work-with-agents.md)
