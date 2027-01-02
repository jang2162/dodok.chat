# Troubleshooting

Find what you see on the screen, why it happens, and what to do. For everyone.

For server logs, backups, and proxy problems, the person who runs the server can use the [deployment guide](../../guides/docker-deploy.md) (in Korean).

## Agents do not answer

| What you see | Cause | What to do |
| --- | --- | --- |
| Nothing happens after a mention | The agent is turned off or not in the channel. Or no agent was mentioned and the channel has no auto-reply agent | Pick the agent from the `@` list. If it is not there, invite it to the channel or ask an admin to turn it on |
| **OpenClaw Gateway ‘…’에 연결되지 않아 …** (Not connected to the Gateway) | The server lost the Gateway or its plugin | Open the Gateway under **설정** → **에이전트와 연결** (Settings → Agents and connections) and check both boxes. Then select **다시 실행** (Run again) on the failed card |
| The Gateway does not come back after a plugin update | The Gateway was left stopped, or an interrupted OpenClaw update is still running | If you use the OpenClaw app, quit it and open it again. Otherwise, run `openclaw gateway start` on the Gateway's computer and wait a few minutes. If it still does not connect, restart the computer and run it once more |
| A failed run with `ADAPTER_UNAVAILABLE` | The Gateway or runner was not connected | Reconnect it, then select **다시 실행** (Run again) |
| A failed run with `TIMEOUT` | The answer did not finish in the allowed time | Run it again. If it keeps happening, ask for smaller steps |
| **러너의 Claude Code 로그인을 확인하세요** (Check the runner's Claude Code sign-in) | Claude Code on the runner's computer is signed out | On that computer, run `claude`, use `/login`, then run again |
| **러너의 Codex 로그인을 확인하세요** (Check the runner's Codex sign-in) | Codex on the runner's computer is signed out | On that computer, run `codex login`, then run again |
| **이 컴퓨터에서 Codex의 샌드박스를 쓸 수 없어 …** (The Codex sandbox does not work on this computer) | The runner's computer blocks the sandbox. Without it, dodok does not run Codex | Run the runner on a computer where the sandbox works, or use an agent of another program |
| **Codex …은(는) 저장된 허용 규칙을 막는지 확인하지 않은 버전이라 …** (This Codex version was not checked against saved allow rules) | Codex was updated, and you chose to always allow a command in a terminal | Remove the allow rules in `~/.codex/rules`, or use a [separate sign-in](how-to/connect-a-runner.md#use-codex) |
| **러너의 OpenCode 로그인을 확인하세요** (Check the runner's OpenCode sign-in) | OpenCode on the runner's computer is signed out, or its sign-in was refused | On that computer, run `opencode auth login`, then run again |
| **OpenCode …은(는) 저장소의 코드가 저절로 실행되지 않는지 확인하지 않은 버전이라 …** (This OpenCode version was not checked) | OpenCode was updated | Update the runner, or run the `opencode upgrade` command on the card on that computer |
| **이 대화에서 사용하던 모델을 …에서 더 이상 사용할 수 없어 …** (The model this conversation was using is no longer available) | The model is gone from the list on the runner's computer. Signing out of its provider also does this. dodok does not switch models on its own | Choose another model below the message box, then run again |
| **대화가 길어져 요약해야 하는데 OpenCode의 모델이 요약을 만들지 못해 …** (The model could not summarize a long conversation) | To shorten a long conversation, the model has to write a summary, and it did not. Running again with the same model can fail again | Choose another model, or continue in a new session |
| **… ‘Codex 최대 권한’보다 높습니다** (Above the maximum permission for Codex), **… ‘Codex 작업 디렉터리 밖 접근 허용’이 꺼져 있습니다** (Access outside the working directory is off for Codex), and similar | The agent's root, program, or permission is outside the runner's limits. Each program has its own limits | Change the setting named on the card in **실행 설정** (Run settings) on the runner's page, then press **다시 실행** (Run again). If it says **보안 제한으로 조정됨** (Limited by the ceiling), change the file on that computer |
| **프로젝트의 폴더가 러너에 없습니다** (The project's folder is not on the runner) | The agent's project folder was deleted or moved | Put the folder back in the same place and press **다시 실행** (Run again). If you no longer need it, create a new agent in another project |
| **명령이 너무 길어 승인을 요청하지 않고 거부했습니다** (The command was too long, so it was refused without asking for approval) | The agent's command is over 16,000 characters, so the approval card cannot show all of it | Ask the agent to split the command, or to write it to a file and run the file |
| **릴레이 한도(…)에 도달했습니다** (Relay limit reached) | Agents called each other up to the turn limit | Select **이어가기** (Continue), or mention an agent yourself |
| **오늘 런 한도(…)에 도달했습니다** (Daily run limit reached) | The workspace or channel used up its runs for today | Wait until midnight, or ask an admin to raise the limit |
| An automation posted, but no agent answered | The message does not mention an agent in that channel | Add the mention, and add the agent to the channel |

## You cannot write or select something

| What you see | Cause | What to do |
| --- | --- | --- |
| **닫힌 세션입니다** (This session is closed) | Someone closed the session | Select **다시 열기** (Reopen), or start a new session |
| **보관된 채널입니다.** (This channel is archived) | An admin archived the channel | Ask an admin to select **보관 해제** (Unarchive) |
| **관리자가 결정합니다** (An admin decides) | Only admins approve tools in public channels | Tell an admin |
| **이 채널에는 승인할 수 있는 사람이 없습니다. …** (Nobody in this channel can approve) | The private channel has no admin, and nobody in it can send the agent a direct message | Invite an admin |
| **관리자만 변경할 수 있습니다** (Only admins can change this) | The setting needs the admin role | Ask an admin |
| **이 에이전트와 DM을 열 수 없습니다** (You cannot open a direct message with this agent) | The agent does not allow direct messages from your role | Ask an admin to change **DM 허용** (Allow DM) |
| **5 MB를 넘습니다** or **20 MB를 넘습니다** (Over 5 MB or 20 MB) | The attachment is too large | Make the image smaller, or split the file |

## Connection and sign-in

| What you see | Cause | What to do |
| --- | --- | --- |
| **서버에 다시 연결하는 중…** (Reconnecting) | The browser lost the server | Wait. It reconnects by itself |
| **실시간으로 연결하지 못했습니다.** (Live connection refused) | The address in the browser differs from the server's `PUBLIC_URL` | Open the exact address your admin gave you |
| **새 버전이 있습니다.** (The server has a new version) | The server was updated | Select **새로고침** (Refresh) |
| **시도 횟수를 초과했습니다. N분 뒤에 다시 시도하세요.** (Too many attempts. Try again in N minutes) | The password or code was wrong several times | Wait for the time shown |
| **코드가 올바르지 않거나 이미 사용한 코드입니다.** (The code is wrong or already used) | The code from the authenticator app expired, or you just used it | Wait for the next code. If it keeps failing, check that your phone sets its clock automatically |
| **만료되었거나 이미 사용한 링크입니다.** (The link expired or was already used) | The password reset link was used, or 24 hours passed | Ask an admin for a new link |
| **만료되었거나 이미 사용한 초대입니다.** (The invite expired or was used) | The link was used, expired, or revoked | Ask for a new link |
| **비활성화된 계정입니다.** (This account is deactivated) | An admin deactivated the account | Ask an admin to reactivate it |

## Notifications do not arrive

| What you see | Cause | What to do |
| --- | --- | --- |
| **브라우저 설정에서 알림을 허용하세요** (Allow notifications in the browser settings) | Notifications were blocked for this site | Allow them in the browser's site settings, then reload the page |
| Nothing arrives on an iPhone or iPad | dodok is not on the Home Screen, or the server uses the default `DODOK_VAPID_SUBJECT` | [Install the app](how-to/get-notifications.md#install-the-app). Then ask the server's operator to check `DODOK_VAPID_SUBJECT` |

## Next

- [Reference](reference.md)
- [Configuration](configuration.md)
