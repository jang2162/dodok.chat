import { execFile } from "node:child_process";
import { type ReadVersion, VERSION_TIMEOUT_MS } from "../claude/executable";
import { parseFeatures } from "./lockdown";
import { codexEnv } from "./run";

/** `codex-cli 0.180.0` 꼴 — 시험판(`0.181.0-alpha.3`)은 재지 않은 것이라 읽지 못한 것으로 본다 */
export const parseCodexVersion = (output: string): string | undefined =>
  /^\s*codex(?:-cli)?\s+(\d+\.\d+\.\d+)\s*$/m.exec(output)?.[1];

const read = (path: string, args: string[], env: Record<string, string>): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(
      path,
      args,
      { env, timeout: VERSION_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 256 * 1024 },
      (error, stdout) => resolve(error ? undefined : String(stdout)),
    );
  });

export const readCodexVersion: ReadVersion = async (path, baseEnv) =>
  parseCodexVersion((await read(path, ["--version"], codexEnv(baseEnv))) ?? "");

/** 읽지 못하면 undefined — 무엇을 껐는지 모르므로 실행하지 않는다 */
export async function readCodexFeatures(
  path: string,
  baseEnv: NodeJS.ProcessEnv,
  configDir?: string,
): Promise<Set<string> | undefined> {
  const features = parseFeatures(
    (await read(path, ["features", "list"], codexEnv(baseEnv, configDir))) ?? "",
  );
  return features.has("shell_tool") ? features : undefined;
}
