import { execFile } from "node:child_process";
import { type ReadVersion, VERSION_TIMEOUT_MS } from "../claude/executable";
import { parseFeatures } from "./lockdown";
import { codexEnv } from "./run";

/**
 * 진짜 Codex 로 권한 표와 저장된 허용을 잰 판(test/codex-real.*). 저장된 허용이 샌드박스에 갇히는 것은 문서에 없는 동작이고 자가 점검도
 * 보지 못한다 — 여기 없는 판에서 저장된 허용이 있으면 실행하지 않는다. 시험을 돌려 통과한 판만 더한다
 */
export const CODEX_TESTED_VERSIONS: readonly string[] = ["0.180.0"];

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
