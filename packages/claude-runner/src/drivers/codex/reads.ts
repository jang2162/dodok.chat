import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitReadEnv } from "../../git-env";

// 작업 폴더 밖에서 묻지 않고 읽게 여는 것 — 이것이 없으면 샌드박스 안에서 도구 자체가 돌지 않는다. 파일 하나씩만 연다

/**
 * Linux 의 샌드박스는 안에서 Codex 자신을 다시 띄운다. 홈에 깔린 것(nvm 등)이면 그 자리가 막혀 샌드박스가 뜨지 않으므로 실행 파일만 연다.
 * npm 과 pnpm 의 `codex` 는 플랫폼별 패키지의 진짜 파일을 부르는 스크립트다
 */
export function codexOwnPath(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "linux") return undefined;
  try {
    const real = realpathSync.native(executable);
    if (!/\.[cm]?js$/.test(real)) return real;
    const own = createRequire(real).resolve(`@openai/codex-${platform}-${process.arch}/package.json`);
    return dirname(realpathSync.native(own));
  } catch {
    return undefined;
  }
}

/**
 * macOS 의 `/usr/bin` 에 있는 git, python3, make 등은 Xcode 의 도구를 찾아 부르는 껍데기다. 찾은 자리를 임시 폴더의 이 파일에 적어 두는데,
 * 읽지 못하면 부를 때마다 다시 찾느라 2초가 넘게 걸린다. 도구의 위치만 들어 있다
 */
export function toolCachePath(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "darwin") return undefined;
  try {
    return join(realpathSync.native(tmpdir()), "xcrun_db");
  } catch {
    return undefined;
  }
}

const GIT_TIMEOUT_MS = 5_000;
/** 값이나 이름에 비밀이 든 설정 — 주소에 적은 계정, 인증 머리말, 알려진 토큰의 꼴 */
const SECRET =
  /:\/\/[^/\s]*@|extraheader|token|pass(?:w|\b)|secret|authorization|\b(?:gh[a-z]_|github_pat_|glpat-|xox[a-z]-|AKIA|sk-)\w/i;

/**
 * 사람의 git 설정(`~/.gitconfig`, 그것이 부르는 파일). macOS 에서 이것이 막히면 git 의 모든 명령이 실패한다. 비밀이 든 줄이 하나라도 있으면
 * 아무것도 열지 않는다 — 그때 git 은 승인을 받아 밖에서 돈다. git 에게 물어 이 폴더에서 실제로 읽는 파일만 안다
 */
export async function gitConfigPaths(
  workdir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ paths: string[]; secret: boolean }> {
  const out = await new Promise<string>((resolve) =>
    execFile(
      "git",
      ["-C", workdir, "config", "--global", "--includes", "--show-origin", "--list", "-z"],
      { env: gitReadEnv(env), encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 4 << 20 },
      (error, stdout) => resolve(error ? "" : stdout),
    ),
  );
  // `file:<자리> NUL <이름> 줄바꿈 <값> NUL` 이 되풀이된다
  const origins = out
    .split("\0")
    .flatMap((part, i) => (i % 2 === 0 && part.startsWith("file:/") ? [part.slice(5)] : []));
  const home = env.HOME || homedir();
  // 여기 것이 막히면 명령마다 경고가 붙는다
  const own = ["ignore", "attributes"].map((name) =>
    join(env.XDG_CONFIG_HOME || join(home, ".config"), "git", name),
  );
  const paths = [...new Set([...origins, ...own])].filter((p) => existsSync(p));
  try {
    // 주석까지 읽히므로 git 이 읽은 값이 아니라 파일의 글로 본다
    if (paths.some((p) => SECRET.test(readFileSync(p, "utf8")))) return { paths: [], secret: true };
  } catch {
    return { paths: [], secret: true };
  }
  return { paths: [...new Set(paths.flatMap(withReal))], secret: false };
}
/** 설정 파일은 다른 곳의 것을 가리키는 링크일 때가 많다(dotfiles) */
const withReal = (path: string): string[] => {
  try {
    return [path, realpathSync.native(path)];
  } catch {
    return [path];
  }
};

export async function codexReads(o: {
  executable: string;
  workdir: string;
  env: NodeJS.ProcessEnv;
  log?: ((line: string) => void) | undefined;
}): Promise<string[]> {
  const git = await gitConfigPaths(o.workdir, o.env);
  if (git.secret)
    o.log?.(
      "dodok-runner: git 설정에 비밀로 보이는 값이 있어 Codex의 샌드박스에서 읽지 못하게 했습니다. git 명령은 승인을 받아야 실행됩니다",
    );
  return [codexOwnPath(o.executable), toolCachePath(), ...git.paths].filter((p) => p !== undefined);
}
