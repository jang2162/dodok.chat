import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodexRpc } from "./rpc";

// 샌드박스가 정말 막는지 실행마다 본다(실행 프로그램 스펙 4.2). 같은 Codex 프로세스가 같은 프로필로 작은 명령을 하나 돌린다. 밖을 읽거나
// 어디든 쓰거나 네트워크에 닿으면, 또는 명령을 아예 돌리지 못하면 실행하지 않는다 — 옛 샌드박스나 더 넓은 권한으로 물러서지 않는다

const OK = "dodok-ok";
const SCRIPT = [
  `echo ${OK}`,
  // 폴더가 아니라 파일로 본다 — Linux 의 샌드박스는 막은 폴더를 빈 폴더로 보여 준다
  'if [ -n "$1" ] && [ -n "$(head -c 1 "$1" 2>/dev/null)" ]; then echo read; fi',
  'if (: > "$2") 2>/dev/null; then echo write-outside; fi',
  'if (: > "$3") 2>/dev/null; then echo write-workdir; fi',
  'if [ -x /bin/bash ]; then /bin/bash -c "exec 3<>/dev/tcp/127.0.0.1/$4" 2>/dev/null && echo network; fi',
  "exit 0",
].join("\n");

export type SelfCheck = { ok: true } | { ok: false; reason: "unavailable" | "leak"; detail: string };

/**
 * CODEX_HOME 에서 점검에 쓸 파일 하나 — Codex 가 뜰 때 만드는 것이다. 로그인 파일은 고르지 않는다. 없으면 점검할 수 없으므로 던진다
 */
export function canaryIn(codexHome: string): string {
  for (const name of ["installation_id", "config.toml", "version.json"]) {
    const path = join(codexHome, name);
    try {
      if (statSync(path).size > 0) return path;
    } catch {
      // 다음 것
    }
  }
  throw new Error("Codex의 폴더에서 점검에 쓸 파일을 찾지 못했습니다");
}

export async function checkSandbox(
  rpc: CodexRpc,
  o: {
    profile: string;
    workdir: string;
    /** 읽히면 안 되는 파일 — 밖을 읽게 허용한 실행이면 없다 */ secret?: string;
  },
): Promise<SelfCheck> {
  const outside = mkdtempSync(join(tmpdir(), "dodok-check-"));
  const inside = join(o.workdir, `.dodok-check-${randomBytes(8).toString("hex")}`);
  const target = join(outside, "x");
  let reached = false;
  const listener = createServer((socket) => {
    reached = true;
    socket.destroy();
  });
  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const { port } = listener.address() as { port: number };
    const answer = (await rpc.request("command/exec", {
      command: ["/bin/sh", "-c", SCRIPT, "sh", o.secret ?? "", target, inside, String(port)],
      cwd: o.workdir,
      permissionProfile: o.profile,
      timeoutMs: 10_000,
    })) as { exitCode?: unknown; stdout?: unknown; stderr?: unknown } | null;
    const lines = String(answer?.stdout ?? "")
      .split("\n")
      .filter((l) => l !== "");
    const leaks = [
      ...lines.filter((l) => l !== OK),
      ...(existsSync(target) || existsSync(inside) ? ["write"] : []),
      ...(reached ? ["network"] : []),
    ];
    if (leaks.length > 0) return { ok: false, reason: "leak", detail: [...new Set(leaks)].join(", ") };
    if (answer?.exitCode !== 0 || lines[0] !== OK)
      return { ok: false, reason: "unavailable", detail: String(answer?.stderr ?? "").slice(0, 300) };
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: "unavailable",
      detail: (error instanceof Error ? error.message : String(error)).slice(0, 300),
    };
  } finally {
    listener.close();
    rmSync(inside, { force: true });
    rmSync(outside, { recursive: true, force: true });
  }
}
