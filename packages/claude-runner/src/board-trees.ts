import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  BOARD_TREE_IGNORED_NAMES,
  type BoardTreeKept,
  type BoardTreeStatus,
  type RunnerBoardTree,
  type RunnerBoardTreeCreateResult,
  type RunnerBoardTreeRemove,
  type RunnerBoardTreeRemoveResult,
  type RunnerBoardTreeStatusResult,
} from "@dodok/shared";
import { z } from "zod";
import { isInside, resolveProject } from "./ceiling";
import type { ResolvedRunnerConfig } from "./config";
import { gitReadEnv } from "./git-env";
import { createPathMasker } from "./mask";
import { configuredFilters, SAFE } from "./project-status";
import {
  excludeTarget,
  type GitResult,
  hasLostCommits,
  hidesChanges,
  isGitTop,
  knownWorktrees,
  realpathOr,
} from "./worktrees";

// 현황판이 맡긴 일의 워크트리(현황판 스펙 15절). 사람이 시키지 않아도 지우므로, 서버의 말만 믿지 않는다: 만들 때 저장소의 git 폴더에 남긴
// 표식과 자리와 브랜치가 모두 맞아야 하고, 잃을 것이 있거나 알 수 없으면 남긴다. 저장소의 설정이 실행하는 것(훅, fsmonitor, 필터)은 모두 끈다

type Git = (args: string[], cwd: string, over?: GitOver) => Promise<GitResult>;
type GitOver = {
  input?: string;
  env?: Record<string, string>;
  /** 0 이면 끊지 않는다 */
  timeout?: number;
};
type Config = Pick<ResolvedRunnerConfig, "roots">;

/** 체크아웃이 가장 오래 걸린다 — 서버의 ack 상한(RUNNER_BOARD_TREE_TIMEOUT_MS)보다 짧게 */
const GIT_TIMEOUT_MS = 40_000;
const MARK_FILE = "dodok-board.json";
const Mark = z.object({
  mark: z.string(),
  branch: z.string(),
  /** 시작한 커밋 */
  base: z.string().regex(/^[0-9a-f]{40,64}$/),
  /** 이 브랜치를 우리가 만들었나 */
  fresh: z.boolean(),
  /** 여기서 실행한 대화 */
  conversations: z.array(z.string()),
});
type Mark = z.infer<typeof Mark>;

/** 설치하거나 실행하면 다시 생기는 것 — 지웠다고 말할 것도 없다 */
const INSTALLED = new Set([
  "node_modules",
  ".pnpm-store",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".turbo",
  ".DS_Store",
]);
/** 빌드하거나 시험하면 다시 생기는 폴더. 우리가 빈 채로 만든 워크트리라 그 안에서 만든 것이다 */
const BUILT = new Set([
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".nyc_output",
  ".next",
  ".nuxt",
  ".output",
  ".svelte-kit",
  ".astro",
  ".angular",
  ".vite",
  ".cache",
  ".parcel-cache",
  ".gradle",
  ".venv",
  "venv",
  ".tox",
  ".eggs",
  "test-results",
  "playwright-report",
]);
/** 그런 폴더 안에 있어도 다시 생기지 않는 것 */
const PRECIOUS = /^\.env(?:rc|\..+)?$|\.(?:db|db3|sqlite|sqlite3)$/i;
/** 저장소의 맨 위인가 — 작업 폴더 없는 저장소는 `.git` 없이 그 안의 것이 바로 있다 */
const isRepo = (names: readonly string[]): boolean =>
  names.includes(".git") || ["HEAD", "objects", "refs"].every((n) => names.includes(n));
/** 우리가 쥔 HEAD.lock 의 내용 — git 의 것에는 커밋이나 브랜치가 적힌다 */
const OUR_LOCK = "dodok-runner\n";
const LOOK_MAX = 200_000;

/**
 * 빌드 결과의 폴더 안에서 다시 만들 수 없는 것 — 따로 받은 저장소(dist 에 둔 gh-pages 등)는 git 이 말없이 함께 지운다. 끝까지 볼 수 없으면
 * 폴더째로 그런 것으로 본다. 링크는 따라가지 않는다(git 도 링크만 지운다)
 */
async function preciousIn(root: string, folder: string, budget: { left: number }): Promise<string[]> {
  const found: string[] = [];
  const rest = [folder];
  try {
    for (let dir = rest.pop(); dir !== undefined; dir = rest.pop()) {
      const entries = await readdir(join(root, dir), { withFileTypes: true });
      budget.left -= entries.length;
      if (budget.left < 0) return [folder];
      if (isRepo(entries.map((e) => e.name))) {
        found.push(dir);
        continue;
      }
      for (const e of entries) {
        const at = `${dir}${e.name}${e.isDirectory() ? "/" : ""}`;
        if (PRECIOUS.test(e.name)) found.push(at);
        else if (e.isDirectory()) rest.push(at);
      }
    }
  } catch {
    return [folder];
  }
  return found;
}

/** 설치한 패키지 사이에 따로 받아 둔 저장소 — 패키지는 저장소째로 설치되지 않는다. 범위(@)까지만 본다 */
async function clonesIn(root: string, folder: string): Promise<string[]> {
  const found: string[] = [];
  try {
    const at = async (dir: string) =>
      (await readdir(join(root, dir), { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => `${dir}${e.name}/`);
    const top = await at(folder);
    const scoped = await Promise.all(top.filter((d) => basename(d).startsWith("@")).map(at));
    for (const dir of [...top, ...scoped.flat()]) if (existsSync(join(root, dir, ".git"))) found.push(dir);
  } catch {
    return [folder];
  }
  return found;
}

export const execBoardGit: Git = (args, cwd, over = {}) =>
  new Promise((done, reject) => {
    const child = execFile(
      "git",
      args,
      {
        cwd,
        timeout: over.timeout ?? GIT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...gitReadEnv(), ...over.env },
      },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== "number") return reject(err);
        done({ code: err ? Number(err.code) : 0, stdout, stderr });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(over.input ?? "");
  });

class Unknown extends Error {}
const must = (r: GitResult): string => {
  if (r.code !== 0) throw new Unknown(r.stderr);
  return r.stdout;
};

/** 저장소의 설정이 실행하는 길을 모두 끈 git. 끌 수 없는 이름의 필터가 있으면 던진다 */
async function safeGit(git: Git, repo: string): Promise<{ git: Git; filters: Set<string> }> {
  const base: Git = async (args, cwd, over) => git([...SAFE, ...args], cwd, over);
  const filters = await configuredFilters(async (args) => base(args, repo));
  if (!filters) throw new Unknown("filters");
  return {
    filters: filters.names,
    // 사람의 설정이 추적하지 않는 파일을 숨기면 깨끗한지 알 수 없다
    git: async (args, cwd, over) =>
      base([...filters.off, "-c", "status.showUntrackedFiles=all", ...args], cwd, over),
  };
}

type Repo = { path: string; common: string; mask: (s: string) => string };
async function repoOf(cfg: Config, req: RunnerBoardTree, git: Git): Promise<Repo | "missing" | "not_git"> {
  const project = resolveProject(cfg.roots, req.repo);
  if (!project.ok) return "missing";
  const { path, root } = project;
  if (!(await isGitTop(path, async (args, cwd) => git([...SAFE, ...args], cwd)))) return "not_git";
  const common = realpathSync.native(join(path, ".git"));
  // `.git` 이 루트 밖의 저장소를 가리키는 링크면 다루지 않는다
  if (!cfg.roots.some((r) => isInside(realpathOr(r.path), common))) return "not_git";
  return { path, common, mask: createPathMasker([root.path, realpathOr(root.path)]) };
}
/** 자리는 `<저장소>/.worktrees/<이름>` 하나뿐이다. 링크를 거치면 우리 자리가 아니다 */
function placeOf(repo: Repo, req: RunnerBoardTree): string | undefined {
  const parent = req.repo.relPath === "" ? ".worktrees/" : `${req.repo.relPath}/.worktrees/`;
  const name = req.target.relPath.startsWith(parent) ? req.target.relPath.slice(parent.length) : "";
  if (req.target.rootId !== req.repo.rootId || !/^\w[\w.-]{0,79}$/.test(name)) return undefined;
  const dir = join(repo.path, ".worktrees");
  if (existsSync(dir) && realpathOr(dir) !== dir) return undefined;
  const path = join(dir, name);
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? undefined : path;
}

const readMark = (admin: string): Mark | undefined => {
  try {
    return Mark.parse(JSON.parse(readFileSync(join(admin, MARK_FILE), "utf8")));
  } catch {
    return undefined;
  }
};
const writeMark = (admin: string, mark: Mark): void =>
  writeFileSync(join(admin, MARK_FILE), JSON.stringify(mark), { mode: 0o600 });

/** 저장소가 아는 워크트리의 관리 폴더(.git/worktrees/<이름>)들 */
const adminsOf = (common: string): string[] => {
  try {
    return readdirSync(join(common, "worktrees")).map((name) => join(common, "worktrees", name));
  } catch {
    return [];
  }
};
/** 그 폴더의 관리 폴더 — 폴더가 없어졌어도 등록은 남아 있을 수 있다 */
const adminOf = (common: string, path: string): string | undefined =>
  adminsOf(common).find((admin) => {
    try {
      return realpathOr(dirname(readFileSync(join(admin, "gitdir"), "utf8").trim())) === path;
    } catch {
      return false;
    }
  });

/** 지우다 꺼진 러너가 남긴 우리 잠금을 거둔다. 같은 저장소의 일은 하나씩 하므로, 여기서 보이는 것은 지금 쥔 것이 아니다 */
function dropStaleLock(admin: string): void {
  const file = join(admin, "HEAD.lock");
  try {
    if (readFileSync(file, "utf8") === OUR_LOCK) rmSync(file);
  } catch {
    // 없거나 남의 것이다
  }
}

type Found = { repo: Repo; path: string; admin: string; mark: Mark };
/** 서버가 말한 것이 정말 우리가 만든 것인가. gone 은 폴더도 등록도 없다 */
async function find(cfg: Config, req: RunnerBoardTree, git: Git): Promise<Found | "gone" | "not_ours"> {
  const repo = await repoOf(cfg, req, git);
  if (typeof repo === "string") return "not_ours";
  const path = placeOf(repo, req);
  if (path === undefined) return "not_ours";
  const admin = adminOf(repo.common, path);
  if (admin === undefined) return existsSync(path) ? "not_ours" : "gone";
  const mark = readMark(admin);
  if (mark?.mark !== req.mark || mark.branch !== req.branch) return "not_ours";
  dropStaleLock(admin);
  return { repo, path, admin, mark };
}

const shown = (paths: string[]): string[] =>
  paths.slice(0, BOARD_TREE_IGNORED_NAMES).map((p) => p.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 100));

async function statusOf(git: Git, { path, mark }: Found): Promise<BoardTreeStatus> {
  const count = async (...args: string[]) =>
    Number(must(await git(["rev-list", "--count", `${mark.base}..HEAD`, ...args], path)).trim());
  const remote = must(
    await git(["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes"], path),
  ).trim();
  const entries = must(
    await git(["status", "--porcelain=v1", "-z", "--no-renames", "--ignored=matching"], path),
  )
    .split("\0")
    .filter((e) => e !== "");
  const ignored: string[] = [];
  const built: string[] = [];
  const budget = { left: LOOK_MAX };
  for (const p of entries.flatMap((e) => (e.startsWith("!! ") ? [e.slice(3)] : []))) {
    if (INSTALLED.has(basename(p))) {
      if (basename(p) === "node_modules" && p.endsWith("/")) ignored.push(...(await clonesIn(path, p)));
      continue;
    }
    const folder = p.endsWith("/") && BUILT.has(basename(p));
    if (!folder && !p.endsWith(".tsbuildinfo")) {
      ignored.push(p);
      continue;
    }
    const precious = folder ? await preciousIn(path, p, budget) : [];
    if (precious.length > 0) ignored.push(...precious);
    else built.push(p);
  }
  ignored.sort();
  return {
    commits: await count(),
    unpushed: remote === "" ? null : await count("--not", "--remotes"),
    // 숨긴 변경은 수를 알 수 없다 — 있다는 것만
    changed: entries.filter((e) => !e.startsWith("!! ")).length + ((await hidesChanges(git, path)) ? 1 : 0),
    lost: await hasLostCommits(git, path),
    built: { names: shown(built.sort()), count: built.length },
    ignored: {
      names: shown(ignored),
      count: ignored.length,
      key:
        ignored.length === 0
          ? ""
          : createHash("sha256").update(ignored.join("\0")).digest("hex").slice(0, 32),
    },
  };
}

/** 이 대화가 다른 워크트리에서 하던 일인가 — 워크트리를 모르는 옛 서버는 같은 대화를 프로젝트 폴더로 보낸다 */
export function conversationElsewhere(workdir: string, conversationId: string): boolean {
  return adminsOf(join(workdir, ".git")).some(
    (admin) => readMark(admin)?.conversations.includes(conversationId) === true,
  );
}
/** 우리 워크트리에서 실행하면 그 대화를 표식에 적는다 */
export function noteConversation(workdir: string, conversationId: string): void {
  let admin: string;
  try {
    const pointer = /^gitdir: (.+)$/m.exec(readFileSync(join(workdir, ".git"), "utf8"));
    if (!pointer) return;
    admin = resolve(workdir, pointer[1]!.trim());
  } catch {
    return;
  }
  const mark = readMark(admin);
  if (!mark || mark.conversations.includes(conversationId)) return;
  try {
    writeMark(admin, { ...mark, conversations: [...mark.conversations, conversationId] });
  } catch {
    // 되돌린 서버를 막는 데만 쓴다 — 못 적어도 실행은 한다
  }
}

export type BoardTrees = {
  create(cfg: Config, req: RunnerBoardTree): Promise<RunnerBoardTreeCreateResult>;
  status(cfg: Config, req: RunnerBoardTree): Promise<RunnerBoardTreeStatusResult>;
  remove(cfg: Config, req: RunnerBoardTreeRemove): Promise<RunnerBoardTreeRemoveResult>;
  /** 지우는 중인 폴더 — 여기서 새로 실행하지 않는다 */
  removing(workdir: string): boolean;
};

export function createBoardTrees(opts: {
  /** 실행 중이거나 기다리거나, 백그라운드 작업이 붙들고 있는 폴더 */
  inUse: () => readonly string[];
  git?: Git;
}): BoardTrees {
  const raw = opts.git ?? execBoardGit;
  const removing = new Set<string>();
  /** 지운 것의 답 — 서버가 답을 못 받고 다시 물으면 그대로 준다 */
  const removed = new Map<string, RunnerBoardTreeRemoveResult>();
  /** 같은 저장소에서는 한 번에 하나 — 겹쳐 만들면 git 이 실패한다 */
  const last = new Map<string, Promise<unknown>>();
  function alone<T>(req: RunnerBoardTree, work: () => Promise<T>): Promise<T> {
    const key = `${req.repo.rootId}/${req.repo.relPath}`;
    const next = (last.get(key) ?? Promise.resolve()).then(work, work);
    last.set(key, next);
    void next
      .catch(() => {})
      .finally(() => {
        if (last.get(key) === next) last.delete(key);
      });
    return next;
  }

  /** 새 폴더에 온전히 풀 수 없는 것이 있는가. 만들기 전에 임시 색인으로 본다 — 만든 뒤에 알면 지워야 한다 */
  async function unsupported(git: Git, repo: Repo, filters: Set<string>) {
    const dir = mkdtempSync(join(tmpdir(), "dodok-index-"));
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    try {
      must(await git(["read-tree", "HEAD"], repo.path, { env }));
      const files = must(await git(["ls-files", "-s", "-z"], repo.path, { env }))
        .split("\0")
        .filter((l) => l !== "");
      if (files.some((l) => l.startsWith("160000 "))) return "submodules" as const;
      if (filters.size === 0) return undefined;
      const input = files.map((l) => l.slice(l.indexOf("\t") + 1)).join("\0");
      const attrs = must(
        await git(["check-attr", "--cached", "-z", "--stdin", "filter"], repo.path, { env, input }),
      ).split("\0");
      return attrs.some((v, i) => i % 3 === 2 && filters.has(v)) ? ("filters" as const) : undefined;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async function make(cfg: Config, req: RunnerBoardTree): Promise<RunnerBoardTreeCreateResult> {
    let mask = (s: string) => s;
    try {
      const repo = await repoOf(cfg, req, raw);
      if (typeof repo === "string") return { ok: false, reason: repo };
      ({ mask } = repo);
      const path = placeOf(repo, req);
      if (path === undefined || existsSync(path) || adminOf(repo.common, path)) {
        return { ok: false, reason: "target_exists" };
      }
      const { git, filters } = await safeGit(raw, repo.path);
      const head = must(await git(["rev-parse", "--verify", "HEAD^{commit}"], repo.path)).trim();
      const why = await unsupported(git, repo, filters);
      if (why) return { ok: false, reason: why };
      const ref = `refs/heads/${req.branch}`;
      const fresh = (await git(["rev-parse", "--verify", "--quiet", ref], repo.path)).code !== 0;
      if ([...(await knownWorktrees(git, repo.path)).values()].includes(req.branch))
        return { ok: false, reason: "branch_in_use" };
      const base = fresh ? head : must(await git(["merge-base", head, ref], repo.path)).trim();
      const add = await git(
        fresh
          ? ["worktree", "add", "--no-track", "-b", req.branch, "--", path, head]
          : ["worktree", "add", "--", path, req.branch],
        repo.path,
      );
      if (add.code !== 0) throw new Unknown(add.stderr);
      const admin = adminOf(repo.common, path);
      if (!admin) throw new Unknown("");
      writeMark(admin, { mark: req.mark, branch: req.branch, base, fresh, conversations: [] });
      await excludeTarget(git, repo.path, path);
      return { ok: true };
    } catch (e) {
      const message = mask(e instanceof Unknown ? e.message.trim() : "").slice(0, 200);
      return { ok: false, reason: "git_failed", ...(message === "" ? {} : { message }) };
    }
  }

  async function take(cfg: Config, req: RunnerBoardTreeRemove): Promise<RunnerBoardTreeRemoveResult> {
    const keep = (reason: BoardTreeKept, status?: BoardTreeStatus): RunnerBoardTreeRemoveResult => ({
      ok: false,
      reason,
      ...(status ? { status } : {}),
    });
    let held: string | undefined;
    let lock: string | undefined;
    try {
      const found = await find(cfg, req, raw);
      if (found === "gone") return removed.get(req.mark) ?? { ok: true, branchDeleted: false };
      if (found === "not_ours") return keep("not_ours");
      const { repo, path, admin, mark } = found;
      // 묻기와 막기 사이에 기다리지 않는다 — 그 틈에 새 실행이 서지 않게
      if (opts.inUse().some((p) => isInside(path, p))) return keep("in_use");
      held = path;
      removing.add(path);
      const { git } = await safeGit(raw, repo.path);
      let status: BoardTreeStatus | undefined;
      if (existsSync(path)) {
        if (existsSync(join(admin, "locked"))) return keep("locked");
        if (existsSync(join(admin, "index.lock"))) return keep("in_use");
        // 이 워크트리의 커밋과 체크아웃을 막는다 — 검사와 삭제 사이에 새 커밋이 생기지 않게. 지우면 관리 폴더와 함께 사라진다
        const file = join(admin, "HEAD.lock");
        try {
          writeFileSync(file, OUR_LOCK, { flag: "wx" });
        } catch {
          return keep("in_use");
        }
        lock = file;
        const others = [...(await knownWorktrees(git, repo.path)).keys()];
        if (others.some((p) => p !== path && isInside(path, p))) return keep("nested");
        const head = await git(["symbolic-ref", "--quiet", "HEAD"], path);
        status = await statusOf(git, found);
        if (status.lost) return keep("lost", status);
        if (head.stdout.trim() !== `refs/heads/${mark.branch}`) return keep("branch_changed", status);
        if (status.changed > 0) return keep("dirty", status);
        if (status.ignored.count > 0 && status.ignored.key !== req.ignoredKey) return keep("ignored", status);
      } else if (await hasLostCommits(async (args) => git(["--git-dir", admin, ...args], repo.path), path)) {
        // 폴더는 사람이 지웠지만 등록까지 지우면 떠 있는 커밋의 기록이 사라진다
        return keep("lost");
      }
      // 큰 폴더는 오래 걸린다. 끊으면 반쯤 지워져, 다음부터는 커밋하지 않은 변경으로 보인다
      const r = await git(["worktree", "remove", "--", path], repo.path, { timeout: 0 });
      if (r.code !== 0)
        return /contains modified or untracked files/.test(r.stderr)
          ? keep("dirty", status)
          : keep("git_failed", status);
      lock = undefined;
      const result = {
        ok: true as const,
        branchDeleted: await dropBranch(git, repo.path, mark),
        ...(status ? { status } : {}),
      };
      removed.set(req.mark, result);
      return result;
    } catch {
      return keep("git_failed");
    } finally {
      if (lock !== undefined) rmSync(lock, { force: true });
      if (held !== undefined) removing.delete(held);
    }
  }

  /** 우리가 만들고 커밋이 하나도 없는 브랜치만. 견준 커밋을 함께 주어, 그사이 커밋이 생겼으면 git 이 거절한다 */
  async function dropBranch(git: Git, repo: string, mark: Mark): Promise<boolean> {
    if (!mark.fresh) return false;
    try {
      const ref = `refs/heads/${mark.branch}`;
      const tip = await git(["rev-parse", "--verify", "--quiet", ref], repo);
      if (tip.code !== 0 || tip.stdout.trim() !== mark.base) return false;
      if ([...(await knownWorktrees(git, repo)).values()].includes(mark.branch)) return false;
      return (await git(["update-ref", "-d", ref, mark.base], repo)).code === 0;
    } catch {
      return false;
    }
  }

  return {
    create: async (cfg, req) => alone(req, async () => make(cfg, req)),
    // 지우는 중이면 끝난 뒤에 답한다 — 서버가 이 답을 보고 이어 쓸지 정한다
    status: async (cfg, req) => alone(req, async () => look(cfg, req)),
    remove: async (cfg, req) => alone(req, async () => take(cfg, req)),
    removing: (workdir) => [...removing].some((p) => isInside(p, workdir)),
  };

  async function look(cfg: Config, req: RunnerBoardTree): Promise<RunnerBoardTreeStatusResult> {
    try {
      const found = await find(cfg, req, raw);
      if (typeof found === "string") return { ok: false, reason: found };
      if (!existsSync(found.path)) return { ok: false, reason: "gone" };
      const { git } = await safeGit(raw, found.repo.path);
      return { ok: true, status: await statusOf(git, found) };
    } catch {
      return { ok: false, reason: "git_failed" };
    }
  }
}
