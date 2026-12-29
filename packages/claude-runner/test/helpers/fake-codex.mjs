#!/usr/bin/env node
// 진짜 Codex 대신 서는 app-server — 답이 어긋날 때 러너가 실행하지 않는지 본다. 무엇을 할지는 FAKE_CODEX 가 정한다
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const plan = JSON.parse(
  readFileSync(fileURLToPath(new URL("plan.json", `file://${process.argv[1]}`)), "utf8"),
);
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log(plan.version ?? "codex-cli 0.180.0");
} else if (args[0] === "features") {
  console.log(plan.features ?? "shell_tool   stable   true\nhooks   stable   true\nold   removed   true");
} else {
  const home = process.env.CODEX_HOME ?? `${process.env.HOME}/.codex`;
  mkdirSync(home, { recursive: true });
  writeFileSync(`${home}/installation_id`, "id");
  const calls = [];
  // 쓰는 도중에 꺼져도 시험이 반쪽을 읽지 않게
  const at = fileURLToPath(new URL("calls.json", `file://${process.argv[1]}`));
  const save = () => {
    writeFileSync(`${at}.tmp`, JSON.stringify({ args, cwd: process.cwd(), env: process.env, calls }));
    renameSync(`${at}.tmp`, at);
  };
  save();
  const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  for await (const line of createInterface({ input: process.stdin })) {
    const m = JSON.parse(line);
    calls.push(m);
    save();
    if (m.id === undefined || m.method === undefined) continue;
    const p = m.params ?? {};
    const thread = {
      thread: { id: "t1" },
      cwd: p.cwd,
      approvalPolicy: p.approvalPolicy,
      approvalsReviewer: "user",
      sandbox: { type: p.sandbox === "danger-full-access" ? "dangerFullAccess" : "readOnly" },
      activePermissionProfile: p.permissions ? { id: p.permissions } : null,
      instructionSources: [],
    };
    const answers = {
      initialize: {
        userAgent: `dodok/${plan.running ?? /[0-9.]+$/.exec(plan.version ?? "0.180.0")[0]} (Mac OS)`,
      },
      "command/exec": {
        exitCode: 0,
        stdout: String(p.command).includes("dodok-ok") ? "dodok-ok\n" : (plan.net ?? "tried:1\n"),
        stderr: "",
      },
      "config/read": { config: {}, layers: [] },
      "skills/list": { data: [] },
      "account/read": { account: { type: "chatgpt" }, requiresOpenaiAuth: true },
      "model/list": { data: [] },
      "thread/start": thread,
      "thread/resume": thread,
      "turn/start": { turn: { id: "u1" } },
    };
    if (m.method === "thread/start" && plan.onThreadStart) {
      mkdirSync(dirname(plan.onThreadStart), { recursive: true });
      writeFileSync(plan.onThreadStart, 'prefix_rule(pattern=["ls"])');
    }
    const over =
      m.method === "command/exec" && plan.brokenBy && args.join(" ").includes(plan.brokenBy)
        ? { exitCode: 1, stdout: "", stderr: "bwrap: Can't mkdir" }
        : plan.answers?.[m.method];
    if (over === "hang") continue;
    if (over === "exit") process.exit(3);
    if (over?.error) send({ id: m.id, error: over.error });
    else send({ id: m.id, result: { ...answers[m.method], ...over } });
    if (m.method === "turn/start" && over === undefined) {
      send({
        method: "item/completed",
        params: { threadId: "t1", item: { type: "agentMessage", id: "a", text: "답" } },
      });
      send({ method: "turn/completed", params: { threadId: "t1", turn: { id: "u1", status: "completed" } } });
    }
  }
}
