import { join } from "node:path";
import { ENV_ALLOWLIST, withDirectLoopback } from "../../env";

/** 평소 로그인의 자리를 정하는 변수 — 사람이 셸에서 바꿔 두었으면 그대로 따른다 */
const PLACE = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OPENCODE_DB"];

const allowed = (base: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string> =>
  Object.fromEntries(names.flatMap((name) => (base[name] ? [[name, base[name]]] : [])));

/** 모델이 돌리는 명령의 환경 — OpenCode 를 가리키는 변수는 넣지 않는다 */
export const shellEnv = (base: NodeJS.ProcessEnv): Record<string, string> => allowed(base, ENV_ALLOWLIST);

/** OpenCode 의 환경. 전용 로그인이면 데이터의 자리를 모두 그 폴더로 옮긴다 */
export function openCodeEnv(base: NodeJS.ProcessEnv, configDir?: string): Record<string, string> {
  const place =
    configDir === undefined
      ? allowed(base, PLACE)
      : {
          XDG_DATA_HOME: configDir,
          XDG_STATE_HOME: join(configDir, "state"),
          XDG_CACHE_HOME: join(configDir, "cache"),
        };
  return withDirectLoopback({ ...shellEnv(base), ...place });
}

/**
 * 저장소와 사람의 설정을 읽지 않게 한다. `OPENCODE_DISABLE_PROJECT_CONFIG` 가 없으면 저장소의 `.opencode/plugins` 에 있는 코드가 폴더를 여는
 * 순간 실행된다(잰 것). 문서에 없는 변수라 version.ts 의 판에서만 믿는다
 */
export const lockdownEnv = (configFolder: string): Record<string, string> => ({
  OPENCODE_CONFIG_DIR: configFolder,
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  OPENCODE_DISABLE_CLAUDE_CODE: "1",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  // 로그인하지 않아도 opencode.ai 의 무료 모델이 목록에 들어온다. 사람이 고르지 않은 곳으로 대화를 보내지 않는다
  OPENCODE_DISABLE_FREE_MODELS: "1",
});
