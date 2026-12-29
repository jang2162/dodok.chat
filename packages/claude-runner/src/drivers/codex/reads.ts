import { execFile } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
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

const listGitConfig = (workdir: string, env: NodeJS.ProcessEnv, global?: string) =>
  new Promise<{ file: string; entry: string }[]>((resolve) =>
    execFile(
      "git",
      ["-C", workdir, "config", "--global", "--includes", "--show-origin", "--list", "-z"],
      {
        // 샌드박스 안의 명령이 받는 것만(shell_environment_policy) — 다른 변수로 정한 설정은 거기서 읽히지 않는다
        env: gitReadEnv({
          PATH: env.PATH,
          HOME: env.HOME || homedir(),
          ...(global === undefined ? {} : { GIT_CONFIG_GLOBAL: global }),
        }),
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 4 << 20,
      },
      (error, stdout) => {
        if (error) return resolve([]);
        // `file:<자리> NUL <이름> 줄바꿈 <값> NUL` 이 되풀이된다
        const parts = stdout.split("\0");
        resolve(
          parts.flatMap((part, i) =>
            i % 2 === 0 && part.startsWith("file:/")
              ? [{ file: part.slice(5), entry: parts[i + 1] ?? "" }]
              : [],
          ),
        );
      },
    ),
  );

export type GitReads = {
  paths: string[];
  /** 설정에 비밀로 보이는 것이 있어 아무것도 열지 않았다 */
  secret: boolean;
  /** git 에게 알려 줄 설정 파일의 진짜 자리 — 링크를 그대로 따라가지 못하는 macOS 에서만 */
  config?: string;
};

/**
 * 사람의 git 설정(`~/.gitconfig`, 그것이 부르는 파일). macOS 에서 이것이 막히면 git 의 모든 명령이 실패한다. 비밀이 든 줄이 하나라도 있으면
 * 아무것도 열지 않는다 — 그때 git 은 승인을 받아 밖에서 돈다. git 에게 물어 이 폴더에서 실제로 읽는 파일만 안다
 */
export async function gitReads(
  workdir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<GitReads> {
  const listed = await listGitConfig(workdir, env);
  const files = [...new Set(listed.map((l) => l.file))];
  // 주석까지 읽히므로 git 이 읽은 값이 아니라 파일의 글로 본다
  if (files.some(hasSecret)) return { paths: [], secret: true };
  const home = env.HOME || homedir();
  const valueOf = (key: string) =>
    listed
      .filter((l) => l.entry.startsWith(`${key}\n`))
      .at(-1)
      ?.entry.slice(key.length + 1);
  // 이것이 막히면 git 은 되지만 명령마다 경고가 붙고 무시할 파일을 모른다
  const own = (["excludesfile", "attributesfile"] as const).map((key, i) => {
    const set = valueOf(`core.${key}`);
    return set === undefined
      ? join(home, ".config/git", ["ignore", "attributes"][i]!)
      : set.replace(/^~(?=\/)/, home);
  });
  const paths = [...files, ...own.filter((p) => isAbsolute(p) && isFile(p) && !hasSecret(p))];
  const config = platform === "darwin" ? await unlinked(workdir, env, listed, home) : undefined;
  return {
    paths: [...new Set(paths.flatMap(withReal))],
    secret: false,
    ...(config === undefined ? {} : { config }),
  };
}

/**
 * macOS 의 샌드박스는 링크의 자리를 열어 줘도 그 링크를 따라가지 못해, `~/.gitconfig` 가 링크면(dotfiles) git 이 모두 실패한다. 진짜 자리를
 * 바로 주면 읽는다. 상대 경로로 부르는 파일은 뜻이 달라질 수 있으므로 읽은 값이 모두 같을 때만 준다
 */
async function unlinked(
  workdir: string,
  env: NodeJS.ProcessEnv,
  listed: { file: string; entry: string }[],
  home: string,
): Promise<string | undefined> {
  if (listed.every((l) => realOf(l.file) === l.file)) return undefined;
  const top = [join(home, ".config/git/config"), join(home, ".gitconfig")].filter(isFile);
  const real = top.length === 1 ? realOf(top[0]!) : undefined;
  if (real === undefined) return undefined;
  const again = await listGitConfig(workdir, env, real);
  const same =
    again.length === listed.length &&
    again.every((l, i) => l.entry === listed[i]!.entry && realOf(l.file) === l.file);
  return same ? real : undefined;
}

const realOf = (path: string): string | undefined => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};
const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
/** 읽지 못하면 있다고 본다 */
const hasSecret = (path: string): boolean => {
  try {
    return SECRET.test(readFileSync(path, "utf8"));
  } catch {
    return true;
  }
};
const withReal = (path: string): string[] => [path, realOf(path) ?? path];

/** 이것이 없으면 샌드박스가 뜨지 않거나 도구가 몹시 느린 것 */
export const toolReads = (executable: string): string[] =>
  [codexOwnPath(executable), toolCachePath()].filter((p) => p !== undefined);
