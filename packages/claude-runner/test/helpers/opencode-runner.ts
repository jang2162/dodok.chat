import { existsSync } from "node:fs";
import { join } from "node:path";
import { SUB_MARK } from "./fake-chat";
import { createOpenCodeLab } from "./opencode-lab";
import { HELPER } from "../../src/drivers/opencode/permissions";

// 러너 노릇을 하는 따로 뜬 프로세스 — 시험이 이것을 강제로 끈다. 가짜 모델도 여기 있으므로 끊긴 뒤의 일은 시험이 파일로 본다.
// 인수: <opencode> <표시>
const [bin, tag] = process.argv.slice(2) as [string, string];
const lab = await createOpenCodeLab(bin);
const found = await lab.detect();
if (!found.available) throw new Error(lab.logs.join("\n"));
const sh = (command: string, more: object = {}) => ({
  tool: "shell",
  args: { command, description: "d", ...more },
});
void lab.run({
  mode: "bypassPermissions",
  steps: [
    sh(`sleep 0.4; nohup sleep ${tag}1 >/dev/null 2>&1 & echo x`),
    sh(`perl -e 'use POSIX; exit if fork; POSIX::setsid(); exec qw(sleep ${tag}2)'`),
    sh(`sleep ${tag}3`, { background: true }),
    sh(`sleep ${tag}6`, { background: true, persistent: true }),
    { tool: "subagent", args: { agent: HELPER, prompt: `${SUB_MARK} go`, description: "d" } },
    { ...sh(`touch sub; sleep ${tag}4`), sub: true },
    sh(`touch ready; sleep ${tag}5`),
  ],
});
while (!existsSync(join(lab.work, "ready")) || !existsSync(join(lab.work, "sub")))
  await new Promise((resolve) => setTimeout(resolve, 50));
process.stdout.write(`READY ${lab.base}\n`);
