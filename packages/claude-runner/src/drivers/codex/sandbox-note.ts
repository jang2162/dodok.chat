import type { CodexMode, CodexTools } from "./permissions";

// 매 실행에 붙는 글이다. Codex 가 스스로 모델에게 하는 말에 빠진 것만 적는다 — 이 컴퓨터의 주소까지 막힌다는 것(그쪽의 예는 DNS 와
// 내려받기뿐이라 켜져 있는 서버를 꺼졌다고 말했다), 샌드박스가 읽기 전용이어도 apply_patch 는 된다는 것(셸로 쓰려고 매번 승인을 청했다),
// 가둔 실행에서는 승인해도 네트워크가 열리지 않는다는 것

const NO_NETWORK = "Shell commands have no network access here, not even to 127.0.0.1 or localhost.";
const BLOCKED = `${NO_NETWORK} Approval cannot open it, so do not request approval for network access. When a connection fails, say you could not check because network access is blocked here; do not say the server is down.`;
const MAY_ASK = `${NO_NETWORK} A failed connection may be the sandbox, not the server: rerun the command with sandbox_permissions "require_escalated" to request approval. Blame the server only if the approved run fails too. If approval is denied, say you could not check.`;

/** 이 실행의 샌드박스 안내 — 이어 간 대화에는 앞 모드의 안내가 남아 있어 제한이 없는 모드에서도 적는다 */
export function sandboxNote(o: {
  mode: Pick<CodexMode, "sandbox" | "approvalPolicy" | "autoEdit">;
  /** 승인해도 샌드박스가 남는다(permissions.ts confine) */
  confined: boolean;
  tools: Pick<CodexTools, "shell" | "edit">;
}): string {
  const { mode, tools } = o;
  const lines = ["Sandbox for this run (replaces any earlier sandbox note):"];
  if (mode.sandbox === null)
    lines.push("There is no sandbox. Commands and edits run without approval, with network access.");
  else {
    const asks = mode.approvalPolicy === "on-request";
    if (tools.shell) lines.push(asks && !o.confined ? MAY_ASK : BLOCKED);
    if (!asks) lines.push("Files are read-only: apply_patch and shell writes are refused.");
    else if (tools.edit)
      lines.push(
        `Create and edit files with apply_patch, not the shell${tools.shell ? ": shell commands cannot write files without approval" : ""}. apply_patch ${mode.autoEdit ? "usually needs no approval inside the project" : "requests approval by itself"}.`,
      );
    else lines.push("File edits are turned off for this agent.");
  }
  return lines.join("\n");
}
