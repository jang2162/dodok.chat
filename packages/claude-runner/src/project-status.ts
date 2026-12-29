import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  PROJECT_COMMITS_MAX,
  PROJECT_PRS_MAX,
  ProjectPr,
  type ProjectPrError,
  type ProjectStatus,
  type RunnerProjectStatusRead,
  type RunnerProjectStatusResult,
} from "@dodok/shared";
import { z } from "zod";
import { isInside, resolveProject } from "./ceiling";
import type { ResolvedRunnerConfig } from "./config";
import { ghEnv, gitReadEnv, isTrustedGitHub } from "./git-env";

// 프로젝트의 지금을 읽는다(현황판 스펙 14절). 저장소의 설정은 에이전트나 남이 쓴 것일 수 있고 git 은 거기 적힌 명령을 실행한다 — 읽기만
// 하려면 그 길을 모두 막아야 한다. 정해 둔 명령만 부르고, 아무것도 받아 오지 않고, 경로와 파일 이름과 원격 주소는 돌려주지 않는다

const GIT_TIMEOUT_MS = 5_000;
const GH_TIMEOUT_MS = 15_000;
/** 이 요청 전체 — 서버의 ack 상한(RUNNER_PROJECT_STATUS_TIMEOUT_MS)보다 짧게 */
const TOTAL_MS = 30_000;
const GIT_MAX_BYTES = 1024 * 1024;
const GH_MAX_BYTES = 4 * 1024 * 1024;
const TEXT_MAX = 300;

type Ran = { code: number; stdout: string; stderr: string };
export type StatusRunner = (
  file: "git" | "gh",
  args: string[],
  opts: { cwd: string; signal: AbortSignal; input?: string; host?: string },
) => Promise<Ran>;

const exec: StatusRunner = (file, args, { cwd, signal, input, host = "github.com" }) =>
  new Promise((done, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        signal,
        timeout: file === "git" ? GIT_TIMEOUT_MS : GH_TIMEOUT_MS,
        maxBuffer: file === "git" ? GIT_MAX_BYTES : GH_MAX_BYTES,
        env: file === "git" ? gitReadEnv() : ghEnv(host),
      },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== "number") return reject(err);
        done({ code: err ? Number(err.code) : 0, stdout, stderr });
      },
    );
    // 읽지 않고 끝난 프로그램에 쓰다 난 오류는 결과가 말한다
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });

/** 저장소 설정이 명령을 실행하는 길을 끈다. 환경 변수(gitReadEnv)와 함께여야 한다 */
export const SAFE = [
  "--no-pager",
  "--no-optional-locks",
  ...[
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "core.pager=cat",
    "log.showSignature=false",
    "submodule.recurse=false",
    "protocol.allow=never",
  ].flatMap((c) => ["-c", c]),
];
/** 이 글자만 든 필터 이름은 `-c` 로 덮을 수 있다. `=` 가 들면 다른 칸이 된다 */
const FILTER_NAME = /^[\w ./-]+$/;

const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT";
const clean = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();

export async function readProject(
  cfg: Pick<ResolvedRunnerConfig, "roots">,
  req: RunnerProjectStatusRead,
  run: StatusRunner = exec,
): Promise<RunnerProjectStatusResult> {
  const project = resolveProject(cfg.roots, req);
  if (!project.ok) return { ok: false, reason: "missing" };
  const { path } = project;
  if (!existsSync(join(path, ".git"))) return { ok: false, reason: "not_git" };
  const signal = AbortSignal.timeout(TOTAL_MS);
  const git = async (args: string[], input?: string): Promise<Ran> =>
    run("git", [...SAFE, ...args], { cwd: path, signal, ...(input === undefined ? {} : { input }) });
  const roots = cfg.roots.flatMap((r) => (existsSync(r.path) ? [realpathSync.native(r.path)] : []));
  // 제목은 사람이 쓴 글이라 `/health` 같은 주소가 흔하다 — 이 컴퓨터의 자리를 드러내는 것만 가린다
  const places = [...roots, ...cfg.roots.map((r) => r.path), homedir()].sort((a, b) => b.length - a.length);
  const text = (raw: string): string =>
    places
      .reduce((s, place) => (place.length > 1 ? s.replaceAll(place, "~") : s), clean(raw))
      .slice(0, TEXT_MAX);
  try {
    const at = await git(["rev-parse", "--show-toplevel", "--git-common-dir"]);
    const [top, common] = at.stdout.split("\n");
    // core.worktree 로 다른 폴더를 가리키는 저장소는 읽지 않는다
    if (at.code !== 0 || !top || !common || realpathSync.native(top) !== realpathSync.native(path))
      return { ok: false, reason: "not_git" };
    // `.git` 이 파일이나 링크면 다른 곳의 저장소일 수 있다 — 루트 안의 것(워크트리)만 읽는다
    const store = realpathSync.native(resolve(path, common));
    if (!roots.some((r) => isInside(r, store))) return { ok: false, reason: "not_git" };
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const fetched = lstatSync(join(store, "FETCH_HEAD"), { throwIfNoEntry: false });
    const status: ProjectStatus = {
      branch: head.code === 0 ? text(head.stdout) : null,
      // 큰 저장소에서는 이것만 오래 걸린다. 나머지까지 잃지 않는다
      changed: await changedFiles(git).catch(() => null),
      unpushed: await unpushed(git, text),
      ...(fetched?.isFile() ? { fetchedAt: fetched.mtime.toISOString() } : {}),
    };
    return {
      ok: true,
      status,
      ...(req.prs ? { prs: await readPrs(git, run, signal, text, req.watch) } : {}),
    };
  } catch (e) {
    return { ok: false, reason: missing(e) ? "git_missing" : "failed" };
  }
}
type Git = (args: string[], input?: string) => Promise<Ran>;

/** 설정에 적힌 필터의 이름과, 그것을 모두 비우는 인자. 비울 수 없는 이름이 있으면 undefined */
export async function configuredFilters(
  git: (args: string[]) => Promise<{ code: number; stdout: string }>,
): Promise<{ names: Set<string>; off: string[] } | undefined> {
  const listed = await git(["config", "-z", "--name-only", "--get-regexp", "^filter\\."]);
  if (listed.code > 1) return undefined;
  const names = new Set(
    listed.stdout.split("\0").flatMap((key) => {
      const name = key.slice("filter.".length, key.lastIndexOf("."));
      return key === "" ? [] : [name];
    }),
  );
  if ([...names].some((name) => !FILTER_NAME.test(name))) return undefined;
  const off = [...names].flatMap((name) =>
    ["clean=", "smudge=", "process=", "required=false"].flatMap((v) => ["-c", `filter.${name}.${v}`]),
  );
  return { names, off };
}

/**
 * 바뀐 파일의 수. 필터(`filter.<이름>.clean`)는 fsmonitor 와 훅을 꺼도 실행되므로 이름마다 비운다. 비우면 필터를 쓰는 파일은 바뀌지 않았어도
 * 바뀐 것으로 나온다 — 그런 파일이 섞였으면 세지 않는다
 */
async function changedFiles(git: Git): Promise<number | null> {
  const filters = await configuredFilters(git);
  if (!filters) return null;
  const { names, off } = filters;
  const r = await git([
    ...off,
    "status",
    "--porcelain=v1",
    "-z",
    "--no-renames",
    "--untracked-files=normal",
    "--ignore-submodules=all",
  ]);
  if (r.code !== 0) return null;
  const paths = r.stdout.split("\0").flatMap((line) => (line === "" ? [] : [line.slice(3)]));
  if (paths.length === 0 || names.size === 0) return paths.length;
  const attrs = await git(["check-attr", "-z", "--stdin", "filter"], paths.join("\0"));
  if (attrs.code !== 0) return null;
  const values = attrs.stdout.split("\0").filter((_, i) => i % 3 === 2);
  return values.some((v) => names.has(v)) ? null : paths.length;
}

/** 어느 원격 브랜치에도 없는 커밋 — 업스트림을 정하지 않은 브랜치도 잰다. 받은 원격이 없으면 견줄 것이 없다 */
async function unpushed(git: Git, text: (raw: string) => string): Promise<ProjectStatus["unpushed"]> {
  const LOG = ["--format=%cI%x1f%s"];
  const parsed = (out: string) =>
    out.split("\0").flatMap((line) => {
      const [at = "", title = ""] = line.split("\x1f");
      const when = new Date(at);
      return Number.isNaN(when.getTime()) ? [] : [{ title: text(title), at: when.toISOString() }];
    });
  const remote = await git(["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes"]);
  if (remote.code !== 0 || remote.stdout.trim() === "") return null;
  const range = ["HEAD", "--not", "--remotes"];
  const count = await git(["rev-list", "--count", ...range]);
  if (count.code !== 0) return null;
  const log = await git([
    "log",
    "-z",
    "--no-show-signature",
    `--max-count=${PROJECT_COMMITS_MAX}`,
    ...LOG,
    ...range,
  ]);
  if (log.code !== 0) return null;
  const commits = parsed(log.stdout);
  const total = Number(count.stdout.trim()) || 0;
  if (total <= commits.length) return { count: total, commits };
  const last = await git(["log", "-z", "--no-show-signature", ...LOG, `--skip=${total - 1}`, ...range]);
  const [oldest] = last.code === 0 ? parsed(last.stdout) : [];
  return { count: total, commits, ...(oldest ? { oldest } : {}) };
}

/** 원격 주소에서 호스트와 저장소만 — 주소에는 비밀번호가 들어 있을 수 있어 그대로 쓰거나 돌려주지 않는다 */
export function repoOfRemote(url: string): { host: string; repo: string } | undefined {
  const m =
    /^(?:https?|ssh|git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(url) ??
    /^(?:[^@/:]+@)?([^/:]+):(?!\/)(.+)$/.exec(url);
  // ssh 설정의 별칭(github-work)은 github.com 으로 본다. 여러 계정을 쓸 때 흔하다
  const host = m?.[1]?.toLowerCase().replace(/^github[\w-]*$/, "github.com");
  const repo = m?.[2]?.replace(/\/+$/, "").replace(/\.git$/, "");
  if (!host || !repo || !/^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+$/.test(host)) return undefined;
  return /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(repo) ? { host, repo } : undefined;
}

const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const Check = z.object({
  conclusion: z.string().nullish(),
  state: z.string().nullish(),
});
const GhPr = z.object({
  number: z.int(),
  title: z.string(),
  url: z.string(),
  state: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  closedAt: z.string().nullish(),
  statusCheckRollup: z.array(Check).nullish(),
});
function checksOf(rollup: readonly z.infer<typeof Check>[]): ProjectPr["checks"] {
  const results = rollup.map((c) => (c.conclusion || c.state || "").toUpperCase());
  if (results.length === 0) return "none";
  if (results.some((r) => FAILED.has(r))) return "fail";
  return results.every((r) => PASSED.has(r) || r === "CANCELLED") ? "pass" : "pending";
}

type Prs = { ok: true; items: ProjectPr[] } | { ok: false; reason: ProjectPrError };
async function readPrs(
  git: Git,
  run: StatusRunner,
  signal: AbortSignal,
  text: (raw: string) => string,
  watch: RunnerProjectStatusRead["watch"],
): Promise<Prs> {
  const names = (await git(["remote"])).stdout.split("\n").filter((n) => n !== "" && !n.startsWith("-"));
  // 포크에서 일하면 PR 은 원래 저장소에 있다 — gh 가 고르는 차례와 같다
  const order = [...new Set(["upstream", "github", "origin", ...names])].filter((n) => names.includes(n));
  let at: ReturnType<typeof repoOfRemote>;
  for (const name of order) {
    const found = repoOfRemote((await git(["remote", "get-url", name])).stdout.trim());
    if (found && isTrustedGitHub(found.host)) {
      at = found;
      break;
    }
  }
  if (!at) return { ok: false, reason: "no_remote" };
  const { host, repo } = at;
  // 저장소 밖의 빈 폴더에서 — gh 가 저장소의 설정을 읽지 않게
  const cwd = mkdtempSync(join(tmpdir(), "dodok-gh-"));
  const gh = async (args: string[], fields: string) =>
    run("gh", ["pr", ...args, "--repo", `${host}/${repo}`, "--json", fields], { cwd, signal, host });
  const toPr = (pr: z.infer<typeof GhPr>): ProjectPr[] => {
    const parsed = ProjectPr.safeParse({
      number: pr.number,
      title: text(pr.title),
      url: pr.url,
      state: pr.state.toLowerCase(),
      draft: pr.isDraft,
      checks: checksOf(pr.statusCheckRollup ?? []),
      updatedAt: pr.updatedAt,
      ...(pr.closedAt ? { endedAt: pr.closedAt } : {}),
    });
    return parsed.success && new URL(parsed.data.url).hostname === host ? [parsed.data] : [];
  };
  const FIELDS = "number,title,url,state,isDraft,updatedAt,closedAt";
  try {
    const list = await gh(
      ["list", "--state", "open", "--limit", String(PROJECT_PRS_MAX)],
      `${FIELDS},statusCheckRollup`,
    );
    // 4 는 로그인이 필요하다는 gh 의 끝 코드
    if (list.code !== 0)
      return {
        ok: false,
        reason: list.code === 4 || /gh auth login/.test(list.stderr) ? "gh_auth" : "failed",
      };
    const open = z.array(GhPr).parse(JSON.parse(list.stdout)).flatMap(toPr);
    // gh 의 목록은 만든 순서라, 오래전에 만든 PR 이 병합된 것은 번호로 물어야 안다. 하나를 못 읽어도 나머지는 준다
    const asked = watch.filter(
      (w) =>
        w.repo.toLowerCase() === `${host}/${repo}`.toLowerCase() && !open.some((p) => p.number === w.number),
    );
    const others = await Promise.all(
      asked.map(async (w) => {
        const one = await gh(["view", String(w.number)], FIELDS).catch(() => undefined);
        return one?.code === 0 ? toPr(GhPr.parse(JSON.parse(one.stdout))) : [];
      }),
    );
    return { ok: true, items: [...open, ...others.flat()] };
  } catch (e) {
    return { ok: false, reason: missing(e) ? "gh_missing" : "failed" };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
