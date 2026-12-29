import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerBoardTreeRemove } from "@dodok/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { conversationElsewhere, createBoardTrees, execBoardGit, noteConversation } from "../src/board-trees";

// 현황판이 맡긴 일의 워크트리(현황판 스펙 15절) — 실제 git 과 임시 저장소로. 지우는 코드라 남기는 쪽의 시험이 많다

const MARK = "0192f000-0000-7000-8000-000000000001";
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

let base: string;
let repo: string;
let fired: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const put = (dir: string, name: string, text = name) => writeFileSync(join(dir, name), text);
const commit = (dir: string, name: string) => {
  put(dir, name);
  git(dir, "add", "-f", name);
  git(dir, "commit", "-q", "-m", name);
};
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "dodok-bt-")));
  repo = join(base, "root", "app");
  fired = join(base, "fired");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  put(repo, ".gitignore", ".env\nnode_modules/\ndata/\ndist\nbuild/\n.cache/\n*.tsbuildinfo\n");
  git(repo, "add", ".gitignore");
  commit(repo, "a.txt");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const cfg = () => ({ roots: [{ id: "src", path: join(base, "root"), label: "src" }] });
const req = (name = "5-k3f9") => ({
  repo: { rootId: "src", relPath: "app" },
  target: { rootId: "src", relPath: `app/.worktrees/${name}` },
  branch: `dodok/${name}`,
  mark: MARK,
});
let using: string[] = [];
beforeEach(() => {
  using = [];
});
const trees = (run = execBoardGit) => createBoardTrees({ inUse: () => using, git: run });
const make = async (name = "5-k3f9") => {
  expect(await trees().create(cfg(), req(name))).toEqual({ ok: true });
  return join(repo, ".worktrees", name);
};
const remove = async (over: Partial<RunnerBoardTreeRemove> = {}, t = trees()) =>
  t.remove(cfg(), { ...req(), ignoredKey: null, ...over });
const branches = () => git(repo, "branch", "--format=%(refname:short)").split("\n");
const arm = () => {
  for (const hook of ["post-checkout", "post-index-change", "reference-transaction"]) {
    const file = join(repo, ".git", "hooks", hook);
    writeFileSync(file, `#!/bin/sh\necho ${hook} >> '${fired}'\n`);
    chmodSync(file, 0o755);
  }
  writeFileSync(join(base, "fsm"), `#!/bin/sh\necho fsmonitor >> '${fired}'\n`);
  chmodSync(join(base, "fsm"), 0o755);
  git(repo, "config", "core.fsmonitor", join(base, "fsm"));
  git(repo, "config", "filter.evil.smudge", `sh -c 'echo smudge >> ${fired}; cat'`);
  git(repo, "config", "filter.evil.clean", `sh -c 'echo clean >> ${fired}; cat'`);
  rmSync(fired, { force: true });
};

describe("만들기", () => {
  it("지금 커밋에서 새 브랜치로. 저장소에 적힌 명령은 만들 때도 지울 때도 실행하지 않는다", async () => {
    arm();
    const dir = await make();
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a.txt");
    // 필터를 쓰게 된 뒤에도
    writeFileSync(join(repo, ".git", "info", "attributes"), "*.txt filter=evil\n");
    await trees().status(cfg(), req());
    await remove();
    expect(existsSync(fired)).toBe(false);
  });

  it("여섯을 한꺼번에 만들어도 모두 만든다", async () => {
    let going = 0;
    let most = 0;
    const t = trees(async (args, cwd, over) => {
      if (!args.includes("add")) return execBoardGit(args, cwd, over);
      most = Math.max(most, ++going);
      return execBoardGit(args, cwd, over).finally(() => going--);
    });
    const made = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => t.create(cfg(), req(`${n}-aaaa`))));
    expect(made).toEqual(Array(6).fill({ ok: true }));
    // 겹쳐 만들면 git 이 가끔 실패한다
    expect(most).toBe(1);
  });

  it("필터를 쓰는 파일이나 하위 모듈이 있으면 만들지 않는다. 필터가 설정만 돼 있으면 만든다", async () => {
    git(repo, "config", "filter.lfs.smudge", "cat");
    await make("1-aaaa");
    put(repo, ".gitattributes", "*.bin filter=lfs\n");
    git(repo, "add", ".gitattributes");
    commit(repo, "b.bin");
    expect(await trees().create(cfg(), req())).toEqual({ ok: false, reason: "filters" });
    git(repo, "rm", "-q", "b.bin", ".gitattributes");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${git(repo, "rev-parse", "HEAD")},sub`);
    git(repo, "commit", "-q", "-m", "sub");
    expect(await trees().create(cfg(), req())).toEqual({ ok: false, reason: "submodules" });
    expect(branches()).toEqual(["dodok/1-aaaa", "main"]);
  });

  it("남은 브랜치가 있으면 그 커밋에서 이어 한다. 그 브랜치는 지우지 않는다", async () => {
    commit(await make(), "work.txt");
    expect(await remove()).toMatchObject({ ok: true, branchDeleted: false });
    const dir = await make();
    expect(existsSync(join(dir, "work.txt"))).toBe(true);
    expect(await remove()).toMatchObject({ ok: true, branchDeleted: false });
    expect(branches()).toContain("dodok/5-k3f9");
  });

  it.each([
    ["정해진 자리 밖", "app/other"],
    ["저장소 자신", "app"],
    ["한 단계 더 안쪽", "app/.worktrees/a/b"],
  ])("%s 에는 만들지도 지우지도 않는다", async (_, relPath) => {
    const target = { rootId: "src", relPath };
    expect(await trees().create(cfg(), { ...req(), target })).toEqual({ ok: false, reason: "target_exists" });
    expect(await remove({ target })).toEqual({ ok: false, reason: "not_ours" });
    expect(existsSync(join(repo, "a.txt"))).toBe(true);
  });
});

describe("우리가 만든 것만 지운다", () => {
  it("같은 자리에 같은 브랜치로 사람이 만든 워크트리는 남긴다", async () => {
    const dir = join(repo, ".worktrees", "5-k3f9");
    git(repo, "worktree", "add", "-q", "-b", "dodok/5-k3f9", dir);
    expect(await remove()).toEqual({ ok: false, reason: "not_ours" });
    expect(existsSync(dir)).toBe(true);
  });

  it("표식이나 브랜치가 다르면 남긴다", async () => {
    const dir = await make();
    expect(await remove({ mark: "0192f000-0000-7000-8000-000000000002" })).toMatchObject({
      reason: "not_ours",
    });
    expect(await remove({ branch: "dodok/other" })).toMatchObject({ reason: "not_ours" });
    git(dir, "checkout", "-q", "-b", "mine");
    expect(await remove()).toMatchObject({ reason: "branch_changed" });
    expect(existsSync(dir)).toBe(true);
  });

  it("`.worktrees` 나 그 자리가 링크면 손대지 않는다", async () => {
    const dir = await make();
    git(repo, "worktree", "move", dir, join(base, "root", "moved"));
    symlinkSync(join(base, "root", "moved"), dir);
    expect(await remove()).toEqual({ ok: false, reason: "not_ours" });
    expect(existsSync(join(base, "root", "moved", "a.txt"))).toBe(true);
  });

  it("그 자리에 다른 폴더가 생겼으면 남긴다", async () => {
    const dir = await make();
    git(repo, "worktree", "remove", dir);
    mkdirSync(dir);
    put(dir, "mine.txt");
    expect(await remove()).toEqual({ ok: false, reason: "not_ours" });
    expect(existsSync(join(dir, "mine.txt"))).toBe(true);
  });
});

describe("잃을 것이 있으면 남긴다", () => {
  it.each<[string, (dir: string) => void]>([
    ["새 파일", (d) => put(d, "new.txt")],
    ["고친 파일", (d) => put(d, "a.txt", "changed")],
    ["올려 둔 변경", (d) => (put(d, "s.txt"), git(d, "add", "s.txt"))],
    ["숨긴 변경", (d) => (put(d, "a.txt", "x"), git(d, "update-index", "--assume-unchanged", "a.txt"))],
    [
      "추적하지 않는 파일을 숨긴 설정",
      (d) => (put(d, "new.txt"), git(d, "config", "status.showUntrackedFiles", "no")),
    ],
  ])("%s", async (_, change) => {
    const dir = await make();
    change(dir);
    expect(await remove()).toMatchObject({ ok: false, reason: "dirty", status: { changed: 1 } });
    expect(existsSync(dir)).toBe(true);
    // 남긴 뒤에도 그 안에서 일할 수 있다
    git(dir, "commit", "-q", "--allow-empty", "-m", "계속");
  });

  it("분리된 HEAD 에서 커밋하고 돌아왔다", async () => {
    const dir = await make();
    git(dir, "checkout", "-q", "--detach");
    commit(dir, "lost.txt");
    git(dir, "checkout", "-q", "dodok/5-k3f9");
    expect(await remove()).toMatchObject({ reason: "lost", status: { lost: true } });
    // 사람이 폴더를 지운 뒤에도 등록과 그 기록은 남긴다
    rmSync(dir, { recursive: true });
    expect(await remove()).toMatchObject({ reason: "lost" });
  });

  it("안에 다른 워크트리가 있다", async () => {
    const dir = await make();
    git(repo, "worktree", "add", "-q", "-b", "inner", join(dir, "node_modules", "inner"));
    expect(await remove()).toMatchObject({ reason: "nested" });
    expect(existsSync(join(dir, "node_modules", "inner", "a.txt"))).toBe(true);
  });

  it("실행 중이거나 백그라운드 작업이 붙들고 있거나, git 이 일하는 중이거나, 사람이 잠갔다", async () => {
    const dir = await make();
    using = [dir];
    expect(await remove()).toEqual({ ok: false, reason: "in_use" });
    using = [join(dir, "sub")];
    expect(await remove()).toEqual({ ok: false, reason: "in_use" });
    using = [];
    const admin = git(dir, "rev-parse", "--absolute-git-dir");
    for (const lock of ["index.lock", "HEAD.lock"]) {
      put(admin, lock);
      expect(await remove()).toEqual({ ok: false, reason: "in_use" });
      // 남의 잠금은 풀지 않는다
      expect(existsSync(join(admin, lock))).toBe(true);
      rmSync(join(admin, lock));
    }
    git(repo, "worktree", "lock", dir);
    expect(await remove()).toMatchObject({ ok: false, reason: "locked" });
  });

  it("git 이 무시하는 파일은 본 목록 그대로일 때만 함께 지운다. 다시 설치하면 생기는 것은 세지 않는다", async () => {
    const dir = await make();
    mkdirSync(join(dir, "node_modules"));
    put(join(dir, "node_modules"), "x");
    put(dir, ".env", "S=1");
    const kept = await remove();
    expect(kept).toMatchObject({
      ok: false,
      reason: "ignored",
      status: { ignored: { names: [".env"], count: 1 } },
    });
    if (kept.ok || !kept.status) throw new Error("남아야 한다");
    const { key } = kept.status.ignored;
    mkdirSync(join(dir, "data"));
    put(join(dir, "data"), "db");
    expect(await remove({ ignoredKey: key })).toMatchObject({
      reason: "ignored",
      status: { ignored: { names: [".env", "data/"] } },
    });
    rmSync(join(dir, "data"), { recursive: true });
    expect(await remove({ ignoredKey: key })).toMatchObject({ ok: true, branchDeleted: true });
  });

  it("무시하는 것이 node_modules 뿐이면 지운다", async () => {
    const dir = await make();
    mkdirSync(join(dir, "node_modules"));
    put(join(dir, "node_modules"), "x");
    expect(await remove()).toMatchObject({ ok: true, branchDeleted: true });
  });

  const folder = (dir: string, name: string, file = "x") => {
    mkdirSync(join(dir, name), { recursive: true });
    put(join(dir, name), file);
  };
  it("빌드 결과는 함께 지우고 이름을 알린다. 설치한 것은 말하지 않는다", async () => {
    const dir = await make();
    folder(dir, "dist");
    folder(dir, "packages/a/build/js");
    folder(dir, "node_modules");
    put(dir, "a.tsbuildinfo");
    expect(await remove()).toMatchObject({
      ok: true,
      status: {
        built: { names: ["a.tsbuildinfo", "dist/", "packages/a/build/"], count: 3 },
        ignored: { count: 0 },
      },
    });
    expect(existsSync(dir)).toBe(false);
  });
  it.each<[string, string, (dir: string) => void]>([
    ["환경 변수 파일", "build/api/.env.local", (d) => folder(d, "build/api", ".env.local")],
    ["데이터베이스", ".cache/dev.sqlite3", (d) => folder(d, ".cache", "dev.sqlite3")],
    [
      "따로 받은 저장소",
      "dist/pages/",
      (d) => (folder(d, "dist"), git(d, "clone", "-q", repo, join(d, "dist", "pages"))),
    ],
    ["direnv 의 파일", "dist/.envrc", (d) => folder(d, "dist", ".envrc")],
    ["이름이 .env 인 폴더", "dist/.env/", (d) => folder(d, "dist/.env")],
    [
      "작업 폴더 없는 저장소",
      "dist/backup.git/",
      (d) => (folder(d, "dist"), git(d, "clone", "-q", "--bare", repo, join(d, "dist", "backup.git"))),
    ],
    [
      "설치한 패키지 사이의 저장소",
      "node_modules/dep/",
      (d) => (folder(d, "node_modules"), git(d, "clone", "-q", repo, join(d, "node_modules", "dep"))),
    ],
    [
      "범위 있는 패키지 사이의 저장소",
      "node_modules/@a/dep/",
      (d) => (folder(d, "node_modules/@a"), git(d, "clone", "-q", repo, join(d, "node_modules/@a/dep"))),
    ],
    ["볼 수 없는 폴더", "build/", (d) => (folder(d, "build/in"), chmodSync(join(d, "build/in"), 0))],
    ["이름만 같은 파일", "dist", (d) => put(d, "dist")],
    ["이름만 같은 링크", "dist", (d) => symlinkSync(base, join(d, "dist"))],
  ])("빌드 결과의 이름이어도 남긴다 — %s", async (_, name, change) => {
    const dir = await make();
    change(dir);
    const kept = await remove();
    if (name === "build/") chmodSync(join(dir, "build/in"), 0o755);
    expect(kept).toMatchObject({ reason: "ignored", status: { ignored: { names: [name], count: 1 } } });
    expect(existsSync(dir)).toBe(true);
  });
  it("남은 브랜치에서 이어 해도 같다 — 커밋한 dist 를 고쳤으면 남긴다", async () => {
    git(repo, "branch", "dodok/5-k3f9");
    const dir = await make();
    folder(dir, "dist");
    git(dir, "add", "-f", "dist/x");
    git(dir, "commit", "-q", "-m", "dist");
    put(join(dir, "dist"), "x", "고침");
    expect(await remove()).toMatchObject({ reason: "dirty" });
  });

  it("지우다 꺼진 러너가 남긴 우리 잠금은 거두고 지운다", async () => {
    const dir = await make();
    const admin = git(dir, "rev-parse", "--absolute-git-dir");
    put(admin, "HEAD.lock", "dodok-runner\n");
    expect(await trees().status(cfg(), req())).toMatchObject({ ok: true });
    git(dir, "commit", "-q", "--allow-empty", "-m", "다시 일할 수 있다");
    put(admin, "HEAD.lock", "dodok-runner\n");
    expect(await remove()).toMatchObject({ ok: true });
  });
  it("워크트리의 목록을 읽지 못하면 안에 다른 것이 없다고 보지 않는다", async () => {
    const dir = await make();
    git(repo, "worktree", "add", "-q", "-b", "inner", join(dir, "node_modules", "inner"));
    const broken = trees(async (args, cwd, over) =>
      args.includes("list") ? { code: 1, stdout: "", stderr: "boom" } : execBoardGit(args, cwd, over),
    );
    expect(await remove({}, broken)).toMatchObject({ ok: false });
    expect(existsSync(join(dir, "node_modules", "inner", "a.txt"))).toBe(true);
  });
  it.each<[string, (dir: string) => void]>([
    [
      "떠 있는 커밋을 두고 새 뿌리에서 시작했다",
      (d) => {
        git(d, "checkout", "-q", "--detach");
        commit(d, "lost.txt");
        git(d, "checkout", "-q", "--orphan", "fresh");
        git(d, "commit", "-q", "-m", "새 뿌리");
        git(d, "checkout", "-q", "dodok/5-k3f9");
      },
    ],
  ])("%s", async (_, change) => {
    const dir = await make();
    change(dir);
    expect(await remove()).toMatchObject({ ok: false, reason: "lost" });
  });
  it("HEAD 의 기록을 남기지 않는 저장소면 잃는 커밋이 없는지 알 수 없다", async () => {
    git(repo, "config", "core.logAllRefUpdates", "false");
    const dir = await make();
    git(dir, "checkout", "-q", "--detach");
    commit(dir, "lost.txt");
    git(dir, "checkout", "-q", "dodok/5-k3f9");
    expect(await remove()).toMatchObject({ ok: false });
    expect(existsSync(dir)).toBe(true);
  });
  it("오래 걸리는 삭제를 끊지 않는다 — 끊으면 반쯤 지워진다", async () => {
    await make();
    const limits: unknown[] = [];
    const seen = trees(async (args, cwd, over) => {
      if (args.includes("remove")) limits.push(over?.timeout);
      return execBoardGit(args, cwd, over);
    });
    expect(await remove({}, seen)).toMatchObject({ ok: true });
    expect(limits).toEqual([0]);
  });
  it("답이 늦어 다시 물으면 지울 때의 답을 그대로 준다", async () => {
    const dir = await make();
    mkdirSync(join(dir, "dist"));
    put(join(dir, "dist"), "x");
    const t = trees();
    const first = await remove({}, t);
    expect(first).toMatchObject({ ok: true, branchDeleted: true, status: { built: { names: ["dist/"] } } });
    expect(await remove({}, t)).toEqual(first);
    // 다시 띄운 러너는 모른다
    expect(await remove()).toEqual({ ok: true, branchDeleted: false });
  });

  it("알 수 없으면 남긴다", async () => {
    const dir = await make();
    for (const what of ["status", "ls-files", "log", "worktree"]) {
      const broken = trees(async (args, cwd, over) =>
        args.includes(what) ? { code: 1, stdout: "", stderr: "boom" } : execBoardGit(args, cwd, over),
      );
      expect(await remove({}, broken), what).toMatchObject({ ok: false });
      expect(existsSync(join(dir, "a.txt")), what).toBe(true);
    }
    git(dir, "commit", "-q", "--allow-empty", "-m", "잠금이 남지 않았다");
  });
});

describe("검사와 삭제 사이", () => {
  /** git worktree remove 를 부르기 바로 앞에 끼어든다 */
  const before = (act: () => void) =>
    trees(async (args, cwd, over) => {
      if (args.includes("remove")) act();
      return execBoardGit(args, cwd, over);
    });

  it("그사이 생긴 파일은 git 의 검사가 막는다", async () => {
    const dir = await make();
    expect(
      await remove(
        {},
        before(() => put(dir, "late.txt")),
      ),
    ).toMatchObject({ reason: "dirty" });
    expect(existsSync(join(dir, "late.txt"))).toBe(true);
  });

  it("그사이의 커밋은 잠금이 막는다 — 떠 있는 커밋이 생겨 함께 사라지지 않게", async () => {
    const dir = await make();
    let refused = false;
    await remove(
      {},
      before(() => {
        put(dir, "late.txt");
        git(dir, "add", "late.txt");
        try {
          git(dir, "commit", "-q", "-m", "late");
        } catch {
          refused = true;
        }
      }),
    );
    expect(refused).toBe(true);
    expect(existsSync(join(dir, "late.txt"))).toBe(true);
  });

  it("지우는 동안 그 폴더에서는 새로 실행하지 않는다", async () => {
    const dir = await make();
    let blocked = false;
    const t = before(() => {
      blocked = t.removing(dir) && t.removing(join(dir, "sub")) && !t.removing(repo);
    });
    expect(await remove({}, t)).toMatchObject({ ok: true });
    expect(blocked).toBe(true);
    expect(t.removing(dir)).toBe(false);
  });

  it("브랜치를 지우기 직전에 커밋이 생겼으면 브랜치를 남긴다", async () => {
    await make();
    const t = trees(async (args, cwd, over) => {
      if (args.includes("update-ref")) {
        const next = git(repo, "commit-tree", "-m", "late", "-p", "main", "main^{tree}");
        git(repo, "update-ref", "refs/heads/dodok/5-k3f9", next);
      }
      return execBoardGit(args, cwd, over);
    });
    expect(await remove({}, t)).toMatchObject({ ok: true, branchDeleted: false });
    expect(branches()).toContain("dodok/5-k3f9");
  });
});

describe("지운 뒤", () => {
  it("커밋이 있으면 브랜치를 남기고, 하나도 없으면 브랜치도 지운다. 두 번 지워도 같다", async () => {
    commit(await make(), "work.txt");
    expect(await trees().status(cfg(), req())).toMatchObject({
      ok: true,
      status: { commits: 1, unpushed: null, changed: 0, lost: false },
    });
    expect(await remove()).toMatchObject({ ok: true, branchDeleted: false });
    expect(git(repo, "log", "-1", "--format=%s", "dodok/5-k3f9")).toBe("work.txt");
    expect(await remove()).toMatchObject({ ok: true, branchDeleted: false });
    await make("6-bbbb");
    expect(await remove(req("6-bbbb"))).toMatchObject({ ok: true, branchDeleted: true });
    expect(await trees().status(cfg(), req("6-bbbb"))).toEqual({ ok: false, reason: "gone" });
  });

  it("push 하지 않은 커밋을 센다", async () => {
    git(base, "init", "-q", "--bare", "remote.git");
    git(repo, "remote", "add", "origin", join(base, "remote.git"));
    git(repo, "push", "-q", "origin", "main");
    const dir = await make();
    commit(dir, "one.txt");
    git(dir, "push", "-q", "origin", "HEAD");
    commit(dir, "two.txt");
    expect(await trees().status(cfg(), req())).toMatchObject({ status: { commits: 2, unpushed: 1 } });
  });
});

describe("옛 서버로 되돌렸을 때", () => {
  it("워크트리에서 하던 대화가 프로젝트 폴더로 오면 안다. 다른 대화와 사람의 워크트리는 그대로", async () => {
    const dir = await make();
    noteConversation(dir, "c1");
    noteConversation(repo, "c2");
    const human = join(repo, ".worktrees", "human");
    git(repo, "worktree", "add", "-q", "-b", "human", human);
    noteConversation(human, "c3");
    expect(["c1", "c2", "c3"].map((c) => conversationElsewhere(repo, c))).toEqual([true, false, false]);
    expect(conversationElsewhere(dir, "c1")).toBe(false);
    appendFileSync(join(dir, "a.txt"), "x");
    expect(await remove()).toMatchObject({ reason: "dirty" });
  });
});
