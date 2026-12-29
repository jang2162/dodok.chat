import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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
import { resolveProject } from "./ceiling";
import type { ResolvedRunnerConfig } from "./config";
import { ghEnv, gitReadEnv } from "./git-env";
import { createPathMasker } from "./mask";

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
  opts: { cwd: string; signal: AbortSignal; input?: string },
) => Promise<Ran>;

const exec: StatusRunner = (file, args, { cwd, signal, input }) =>
  new Promise((done, reject) => {
    const child = execFile(
      file,
      args,
      {
        cwd,
        signal,
        timeout: file === "git" ? GIT_TIMEOUT_MS : GH_TIMEOUT_MS,
        maxBuffer: file === "git" ? GIT_MAX_BYTES : GH_MAX_BYTES,
        env: file === "git" ? gitReadEnv() : ghEnv(),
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
const SAFE = [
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
  const { path, root } = project;
  if (!existsSync(join(path, ".git"))) return { ok: false, reason: "not_git" };
  const signal = AbortSignal.timeout(TOTAL_MS);
  const git = async (args: string[], input?: string): Promise<Ran> =>
    run("git", [...SAFE, ...args], { cwd: path, signal, ...(input === undefined ? {} : { input }) });
  const real = realpathSync.native(root.path);
  const mask = createPathMasker([...new Set([root.path, real])]);
  const text = (raw: string): string => mask(clean(raw)).slice(0, TEXT_MAX);
  try {
    const at = await git(["rev-parse", "--show-toplevel", "--git-common-dir"]);
    const [top, common] = at.stdout.split("\n");
    // core.worktree 로 다른 폴더를 가리키는 저장소는 읽지 않는다
    if (at.code !== 0 || !top || !common || realpathSync.native(top) !== realpathSync.native(path))
      return { ok: false, reason: "not_git" };
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const fetched = lstatSync(join(resolve(path, common), "FETCH_HEAD"), { throwIfNoEntry: false });
    const status: ProjectStatus = {
      branch: head.code === 0 ? text(head.stdout) : null,
      changed: await changedFiles(git),
      unpushed: await unpushed(git, text),
      ...(fetched?.isFile() ? { fetchedAt: fetched.mtime.toISOString() } : {}),
    };
    return { ok: true, status, ...(req.prs ? { prs: await readPrs(git, run, signal, text) } : {}) };
  } catch (e) {
    return { ok: false, reason: missing(e) ? "git_missing" : "failed" };
  }
}
type Git = (args: string[], input?: string) => Promise<Ran>;

/**
 * 바뀐 파일의 수. 필터(`filter.<이름>.clean`)는 fsmonitor 와 훅을 꺼도 실행되므로 이름마다 비운다. 비우면 필터를 쓰는 파일은 바뀌지 않았어도
 * 바뀐 것으로 나온다 — 그런 파일이 섞였으면 세지 않는다
 */
async function changedFiles(git: Git): Promise<number | null> {
  const listed = await git(["config", "-z", "--name-only", "--get-regexp", "^filter\\."]);
  if (listed.code > 1) return null;
  const names = new Set(
    listed.stdout.split("\0").flatMap((key) => {
      const name = key.slice("filter.".length, key.lastIndexOf("."));
      return key === "" ? [] : [name];
    }),
  );
  if ([...names].some((name) => !FILTER_NAME.test(name))) return null;
  const off = [...names].flatMap((name) =>
    ["clean=", "smudge=", "process=", "required=false"].flatMap((v) => ["-c", `filter.${name}.${v}`]),
  );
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
    "--format=%cI%x1f%s",
    ...range,
  ]);
  if (log.code !== 0) return null;
  const commits = log.stdout.split("\0").flatMap((line) => {
    const [at = "", title = ""] = line.split("\x1f");
    const when = new Date(at);
    return Number.isNaN(when.getTime()) ? [] : [{ title: text(title), at: when.toISOString() }];
  });
  return { count: Number(count.stdout.trim()) || 0, commits };
}

/** 원격 주소에서 호스트와 저장소만 — 주소에는 비밀번호가 들어 있을 수 있어 그대로 쓰거나 돌려주지 않는다 */
export function repoOfRemote(url: string): { host: string; repo: string } | undefined {
  const m =
    /^(?:https?|ssh|git):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(url) ??
    /^(?:[^@/:]+@)?([^/:]+):(?!\/)(.+)$/.exec(url);
  const host = m?.[1]?.toLowerCase();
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
): Promise<Prs> {
  const names = (await git(["remote"])).stdout.split("\n").filter((n) => n !== "" && !n.startsWith("-"));
  // 포크에서 일하면 PR 은 원래 저장소에 있다 — gh 가 고르는 차례와 같다
  const name = ["upstream", "github", "origin"].find((n) => names.includes(n)) ?? names[0];
  if (name === undefined) return { ok: false, reason: "no_remote" };
  const at = repoOfRemote((await git(["remote", "get-url", name])).stdout.trim());
  if (!at) return { ok: false, reason: "no_remote" };
  // 저장소 밖의 빈 폴더에서 — gh 가 저장소의 설정을 읽지 않게
  const cwd = mkdtempSync(join(tmpdir(), "dodok-gh-"));
  const list = async (state: "open" | "closed", fields: string) =>
    run(
      "gh",
      [
        "pr",
        "list",
        "--repo",
        `${at.host}/${at.repo}`,
        "--state",
        state,
        "--limit",
        String(PROJECT_PRS_MAX),
        "--json",
        fields,
      ],
      { cwd, signal },
    );
  const FIELDS = "number,title,url,state,isDraft,updatedAt";
  try {
    const pages = await Promise.all([list("open", `${FIELDS},statusCheckRollup`), list("closed", FIELDS)]);
    const bad = pages.find((p) => p.code !== 0);
    // 4 는 로그인이 필요하다는 gh 의 끝 코드
    if (bad)
      return { ok: false, reason: bad.code === 4 || /gh auth login/.test(bad.stderr) ? "gh_auth" : "failed" };
    const items = pages.flatMap((p) => z.array(GhPr).parse(JSON.parse(p.stdout)));
    return {
      ok: true,
      items: items.flatMap((pr): ProjectPr[] => {
        const parsed = ProjectPr.safeParse({
          number: pr.number,
          title: text(pr.title),
          url: pr.url,
          state: pr.state.toLowerCase(),
          draft: pr.isDraft,
          checks: checksOf(pr.statusCheckRollup ?? []),
          updatedAt: pr.updatedAt,
        });
        return parsed.success && new URL(parsed.data.url).hostname === at.host ? [parsed.data] : [];
      }),
    };
  } catch (e) {
    return { ok: false, reason: missing(e) ? "gh_missing" : "failed" };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
