import { execFile } from "node:child_process";
import { type ReadVersion, VERSION_TIMEOUT_MS } from "../claude/executable";
import { openCodeEnv } from "./env";

/** 설정과 권한의 모양을 잰 가장 낮은 판 */
export const OPENCODE_MIN_VERSION = "2.5.1";
/**
 * 진짜 OpenCode 로 잰 판(test/opencode-real.*). 저장소의 플러그인을 막는 변수는 문서에 없고, 저장된 허용을 무시하게 하는 정책은 실험 기능이다.
 * 새 판에서 사라지면 저장소를 여는 것만으로 코드가 실행된다 — 여기 없는 판은 어느 모드에서도 실행하지 않는다. 시험을 돌려 통과한 판만 더한다
 */
export const OPENCODE_TESTED_VERSIONS: readonly string[] = ["2.5.1", "2.6.7", "2.7.0"];

/** 채널의 카드에 싣는 값(shared runner/failures.ts untestedVersion) */
export const untested = (now: string): string => [now, ...OPENCODE_TESTED_VERSIONS].join(" ");
export const usableVersions = (): string => OPENCODE_TESTED_VERSIONS.join(", ");
/** 쓸 수 있는 버전으로 맞추는 명령. `upgrade` 는 설치한 방법을 스스로 찾는다 */
export const installCommand = (): string => `opencode upgrade ${OPENCODE_TESTED_VERSIONS.at(-1)}`;

/** 시험판(`2.8.0-beta.1`)은 재지 않은 것이라 읽지 못한 것으로 본다 */
export const parseOpenCodeVersion = (output: string): string | undefined =>
  /^\s*(?:opencode\s+)?v?(\d+\.\d+\.\d+)\s*$/m.exec(output)?.[1];

export const readOpenCodeVersion: ReadVersion = (path, baseEnv) =>
  new Promise((resolve) => {
    execFile(
      path,
      ["--version"],
      {
        env: openCodeEnv(baseEnv),
        cwd: "/",
        timeout: VERSION_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => resolve(error ? undefined : parseOpenCodeVersion(String(stdout))),
    );
  });
