import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerProjectStatusRead } from "@dodok/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ghEnv, gitEnv, gitReadEnv } from "../src/git-env";
import { readProject, repoOfRemote, type StatusRunner } from "../src/project-status";
import { createWorktree } from "../src/worktrees";

// 실제 git 으로 임시 저장소를 읽는다. 저장소의 설정에 명령을 심고 하나도 실행되지 않는지를 센다. gh 는 부르지 않는다

beforeAll(() => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});
afterAll(() => vi.unstubAllEnvs());

let base: string;
let repo: string;
let ran: string;
let evil: string;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" },
  }).trim();
const script = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};
const commit = (title: string, file = "a", body = `${title}\n`) => {
  writeFileSync(join(repo, file), body);
  git(repo, "add", file);
  git(repo, "commit", "-q", "-m", title);
};

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "dodok-ps-")));
  repo = join(base, "root", "app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  commit("첫 커밋");
  ran = join(base, "ran");
  evil = script(join(base, "evil.sh"), `echo "$0 $*" >> '${ran}'\ncat`);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const cfg = () => ({ roots: [{ id: "src", path: join(base, "root"), label: "src" }] });
const read = (over: Partial<RunnerProjectStatusRead> = {}, run?: StatusRunner) =>
  readProject(cfg(), { rootId: "src", relPath: "app", prs: false, watch: [], ...over }, run);
const statusOf = async () => {
  const r = await read();
  if (!r.ok) throw new Error(r.reason);
  return r.status;
};
const push = () => {
  git(base, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(repo, "remote", "add", "origin", join(base, "origin.git"));
  git(repo, "push", "-q", "-u", "origin", "main");
};

describe("읽는 것", () => {
  it("브랜치, 바뀐 파일, 어느 원격에도 없는 커밋. 경로와 파일 이름은 없다", async () => {
    push();
    git(repo, "checkout", "-q", "-b", "gift-wrap");
    commit("포장 문구 칸 추가");
    commit(`${repo}/비밀 을 고침`);
    writeFileSync(join(repo, "a"), "바뀜\n");
    writeFileSync(join(repo, "secret-name.txt"), "새 파일\n");
    const status = await statusOf();
    expect(status).toMatchObject({ branch: "gift-wrap", changed: 2, unpushed: { count: 2 } });
    expect(status.unpushed!.commits.map((c) => c.title)).toEqual([expect.any(String), "포장 문구 칸 추가"]);
    expect(JSON.stringify(status)).not.toContain(base);
    expect(JSON.stringify(status)).not.toContain("secret-name");
    expect(status.fetchedAt).toBeUndefined();
    git(repo, "fetch", "-q");
    utimesSync(join(repo, ".git", "FETCH_HEAD"), new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    expect((await statusOf()).fetchedAt).toBe(new Date(1_700_000_000_000).toISOString());
  });
  it("원격이 없거나 커밋이 없거나 브랜치가 아닌 저장소", async () => {
    expect((await statusOf()).unpushed).toBeNull();
    git(repo, "checkout", "-q", "--detach");
    expect((await statusOf()).branch).toBeNull();
    const empty = join(base, "root", "empty");
    mkdirSync(empty);
    git(empty, "init", "-q", "-b", "main");
    expect(await read({ relPath: "empty" })).toMatchObject({
      ok: true,
      status: { branch: "main", changed: 0, unpushed: null },
    });
  });
  it("워크트리도 읽는다. 저장소가 아닌 폴더, 없는 폴더, 루트 밖은 까닭만", async () => {
    git(repo, "worktree", "add", "-q", "-b", "feat", join(base, "root", "wt"));
    expect(await read({ relPath: "wt" })).toMatchObject({ ok: true, status: { branch: "feat" } });
    mkdirSync(join(repo, "sub"));
    expect(await read({ relPath: "app/sub" })).toEqual({ ok: false, reason: "not_git" });
    expect(await read({ relPath: "none" })).toEqual({ ok: false, reason: "missing" });
  });
  it("작업 폴더를 다른 곳으로 돌린 저장소는 읽지 않는다", async () => {
    const other = join(base, "outside");
    mkdirSync(other);
    git(repo, "config", "core.worktree", other);
    expect(await read()).toEqual({ ok: false, reason: "not_git" });
  });
  it("루트 밖의 저장소를 가리키는 폴더는 읽지 않는다", async () => {
    const outside = join(base, "private");
    mkdirSync(outside);
    git(outside, "init", "-q", "-b", "main");
    const a = join(base, "root", "a");
    const b = join(base, "root", "b");
    for (const dir of [a, b]) mkdirSync(dir);
    writeFileSync(join(a, ".git"), `gitdir: ${join(outside, ".git")}\n`);
    symlinkSync(join(outside, ".git"), join(b, ".git"));
    for (const relPath of ["a", "b"])
      expect(await read({ relPath })).toEqual({ ok: false, reason: "not_git" });
  });
  it("파일을 세다 오래 걸려도 나머지는 읽는다", async () => {
    const slow: StatusRunner = async (file, args, opts) => {
      if (args.includes("status")) throw Object.assign(new Error("x"), { killed: true });
      const r = spawnSync(file, args, { cwd: opts.cwd, encoding: "utf8", input: opts.input ?? "" });
      return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    };
    expect(await read({}, slow)).toMatchObject({ ok: true, status: { branch: "main", changed: null } });
  });
  it("커밋이 많으면 가장 오래된 것을 따로 준다. 제목의 주소는 가리지 않는다", async () => {
    push();
    commit("Add /health endpoint");
    for (let i = 0; i < 21; i++) commit(`c${i}`);
    const { unpushed } = await statusOf();
    expect(unpushed).toMatchObject({ count: 22, oldest: { title: "Add /health endpoint" } });
    expect(unpushed!.commits).toHaveLength(20);
  });
  it("git 이 없으면 그렇다고 한다", async () => {
    const none: StatusRunner = async () => {
      throw Object.assign(new Error("x"), { code: "ENOENT" });
    };
    expect(await read({}, none)).toEqual({ ok: false, reason: "git_missing" });
  });
});

describe("저장소의 설정이 명령을 실행하지 못한다", () => {
  const plant = () => {
    for (const [k, v] of Object.entries({
      "core.fsmonitor": evil,
      "filter.x.clean": `${evil} clean`,
      "diff.external": evil,
      "diff.x.textconv": evil,
      "core.pager": evil,
      "pager.status": evil,
      "pager.log": evil,
      "log.showSignature": "true",
      "gpg.program": evil,
      "core.sshCommand": evil,
      "core.askPass": evil,
      "credential.helper": evil,
    }))
      git(repo, "config", k, v);
    const hooks = join(base, "hooks");
    mkdirSync(hooks, { recursive: true });
    for (const h of ["post-index-change", "reference-transaction", "post-checkout"])
      script(join(hooks, h), `echo "${h}" >> '${ran}'`);
    git(repo, "config", "core.hooksPath", hooks);
    writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=x diff=x\n");
  };
  /** 색인의 시각만 어긋나게 — git 이 내용을 다시 읽으며 필터를 부르게 된다 */
  const touch = () => utimesSync(join(repo, "a"), new Date(), new Date(Date.now() + 60_000));

  it("심은 것이 정말 실행되는 것이고, 읽을 때는 하나도 실행되지 않는다", async () => {
    push();
    commit("둘째");
    plant();
    touch();
    execFileSync("git", ["status", "--porcelain"], { cwd: repo, env: process.env });
    const without = readFileSync(ran, "utf8");
    expect(without).toContain("clean");
    expect(without).toContain("post-index-change");
    rmSync(ran);
    git(repo, "config", "filter.x.process", `${evil} process`);
    git(repo, "config", "filter.x.required", "true");
    // 위의 status 가 색인을 고쳐 놓았다 — 다시 어긋나게
    writeFileSync(join(repo, "a"), "바뀜\n");
    touch();
    const status = await statusOf();
    expect(existsSync(ran)).toBe(false);
    expect(status).toMatchObject({ branch: "main", unpushed: { count: 1 } });
    // 필터를 비워 틀릴 수 있는 수는 내지 않는다
    expect(status.changed).toBeNull();
  });
  it("필터가 있어도 바뀐 파일이 그것을 쓰지 않으면 센다", async () => {
    git(repo, "config", "filter.lfs.clean", evil);
    writeFileSync(join(repo, "a"), "바뀜\n");
    expect((await statusOf()).changed).toBe(1);
    expect(existsSync(ran)).toBe(false);
  });
  it("덮을 수 없는 이름의 필터가 있으면 세지 않는다", async () => {
    writeFileSync(
      join(repo, ".git", "config"),
      `${readFileSync(join(repo, ".git", "config"), "utf8")}\n[filter "a=b"]\n\tclean = ${evil}\n`,
    );
    writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=a=b\n");
    writeFileSync(join(repo, "a"), "바뀜\n");
    expect((await statusOf()).changed).toBeNull();
    expect(existsSync(ran)).toBe(false);
  });
  it("하위 모듈의 설정도, 일부만 받은 저장소의 원격도 건드리지 않는다", async () => {
    push();
    git(join(base, "origin.git"), "config", "uploadpack.allowFilter", "true");
    const part = join(base, "root", "part");
    git(
      base,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--filter=blob:none",
      "--no-checkout",
      `file://${join(base, "origin.git")}`,
      part,
    );
    git(part, "config", "remote.origin.uploadpack", evil);
    git(part, "config", "protocol.allow", "always");
    git(part, "config", "protocol.file.allow", "always");
    expect(await read({ relPath: "part" })).toMatchObject({ ok: true, status: { branch: "main" } });
    expect(existsSync(ran)).toBe(false);

    const sub = join(base, "sub");
    mkdirSync(sub);
    git(sub, "init", "-q");
    writeFileSync(join(sub, "s"), "s\n");
    git(sub, "add", "s");
    git(sub, "commit", "-q", "-m", "s");
    git(repo, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", sub, "m");
    git(join(repo, "m"), "config", "core.fsmonitor", evil);
    await statusOf();
    expect(existsSync(ran)).toBe(false);
  });
});

describe("PR", () => {
  const gh = (
    open: object[] | { code: number; stderr?: string },
    views: Record<string, object> = {},
    remote = "https://user:s3cret@github.com/acme/bookshop.git",
  ) => {
    const calls: { args: string[]; cwd: string }[] = [];
    const run: StatusRunner = async (file, args, opts) => {
      if (file === "git") {
        const said = args.includes("get-url")
          ? `${remote}\n`
          : args.at(-1) === "remote"
            ? "origin\n"
            : undefined;
        if (said) return { code: 0, stdout: said, stderr: "" };
        const r = spawnSync("git", args, { cwd: opts.cwd, encoding: "utf8", input: opts.input ?? "" });
        return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      }
      calls.push({ args, cwd: opts.cwd });
      if (!Array.isArray(open)) return { code: open.code, stdout: "", stderr: open.stderr ?? "" };
      if (args[1] === "list") return { code: 0, stdout: JSON.stringify(open), stderr: "" };
      const one = views[args[2]!];
      return one
        ? { code: 0, stdout: JSON.stringify(one), stderr: "" }
        : { code: 1, stdout: "", stderr: "no pull requests found" };
    };
    return { run, calls };
  };
  const pr = (over: object = {}) => ({
    number: 31,
    title: "선물 포장 옵션",
    url: "https://github.com/acme/bookshop/pull/31",
    state: "OPEN",
    isDraft: false,
    updatedAt: "2026-12-28T00:00:00Z",
    statusCheckRollup: [],
    ...over,
  });
  const prsOf = async (run: StatusRunner) => {
    const r = await read({ prs: true }, run);
    return r.ok ? r.prs : undefined;
  };

  it("검사 결과를 하나로 모으고, 저장소 밖에서 부르고, 비밀번호를 넘기지 않는다", async () => {
    const { run, calls } = gh(
      [
        pr({ statusCheckRollup: [{ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }] }),
        pr({ number: 28, statusCheckRollup: [{ conclusion: "SUCCESS" }, { state: "SUCCESS" }] }),
        pr({ number: 29, statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }] }),
        pr({ number: 30, url: "https://evil.example/acme/bookshop/pull/30" }),
      ],
      { "20": pr({ number: 20, state: "MERGED", closedAt: "2026-12-28T01:00:00Z" }) },
    );
    const repoKey = "GitHub.com/Acme/bookshop";
    const watch = [
      { repo: repoKey, number: 20 },
      { repo: repoKey, number: 31 },
      { repo: repoKey, number: 404 },
      { repo: "github.com/other/repo", number: 7 },
    ];
    const r = await read({ prs: true, watch }, run);
    expect(r.ok && r.prs).toMatchObject({
      ok: true,
      items: [
        { number: 31, checks: "fail", state: "open" },
        { number: 28, checks: "pass" },
        { number: 29, checks: "pending" },
        { number: 20, checks: "none", state: "merged", endedAt: "2026-12-28T01:00:00Z" },
      ],
    });
    // 연결한 PR 가운데 목록에 없는 것만 하나씩 읽는다
    expect(calls.map((c) => c.args.slice(0, 3))).toEqual([
      ["pr", "list", "--state"],
      ["pr", "view", "20"],
      ["pr", "view", "404"],
    ]);
    expect(calls[0]!.args).toContain("github.com/acme/bookshop");
    expect(JSON.stringify(calls)).not.toContain("s3cret");
    expect(calls[0]!.cwd.startsWith(join(base, "root"))).toBe(false);
    expect(existsSync(calls[0]!.cwd)).toBe(false);
  });
  it("읽지 못한 까닭 — 로그인, gh 없음, 원격 없음", async () => {
    expect(await prsOf(gh({ code: 4 }).run)).toEqual({ ok: false, reason: "gh_auth" });
    expect(await prsOf(gh({ code: 1, stderr: "HTTP 502" }).run)).toEqual({ ok: false, reason: "failed" });
    const { run } = gh([]);
    const none: StatusRunner = async (file, args, opts) => {
      if (file === "gh") throw Object.assign(new Error("x"), { code: "ENOENT" });
      return run(file, args, opts);
    };
    expect(await prsOf(none)).toEqual({ ok: false, reason: "gh_missing" });
    const r = await read({ prs: true });
    expect(r).toMatchObject({ ok: true, prs: { ok: false, reason: "no_remote" } });
  });
  it("GitHub 이 아닌 호스트는 사람이 GH_HOST 로 정한 것만 읽고, 그 토큰은 그때만 넘긴다", async () => {
    const calls = gh([], {}, "https://evil.example.com/a/b.git");
    expect(await prsOf(calls.run)).toEqual({ ok: false, reason: "no_remote" });
    expect(calls.calls).toEqual([]);
    vi.stubEnv("GH_HOST", "ghe.example.com");
    try {
      const own = gh([], {}, "https://ghe.example.com/a/b.git");
      expect(await prsOf(own.run)).toEqual({ ok: true, items: [] });
      expect(own.calls[0]!.args).toContain("ghe.example.com/a/b");
    } finally {
      vi.unstubAllEnvs();
      vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    }
    const env = { GH_TOKEN: "t", GH_ENTERPRISE_TOKEN: "e", GH_HOST: "ghe.example.com" };
    expect(ghEnv("github.com", env)).not.toHaveProperty("GH_ENTERPRISE_TOKEN");
    expect(ghEnv("ghe.example.com", env)).toMatchObject({ GH_ENTERPRISE_TOKEN: "e" });
    expect(ghEnv("ghe.example.com", env)).not.toHaveProperty("GH_TOKEN");
  });
  it.each([
    ["git@github-work:acme/bookshop.git", "github.com", "acme/bookshop"],
    ["git@github.com:acme/bookshop.git", "github.com", "acme/bookshop"],
    ["ssh://git@github.com:22/acme/book.shop", "github.com", "acme/book.shop"],
    ["https://tok@ghe.example.com/a/b/", "ghe.example.com", "a/b"],
    ["/Users/x/origin.git", undefined, undefined],
    ["file:///Users/x/y", undefined, undefined],
    ["git@github.com:--help/x", undefined, undefined],
    ["https://github.com/a/b/c", undefined, undefined],
  ])("%s", (url, host, repoName) => {
    expect(repoOfRemote(url)).toEqual(host === undefined ? undefined : { host, repo: repoName });
  });
});

describe("git 에 넘기는 환경 변수", () => {
  const base0 = {
    PATH: "/bin",
    HOME: "/h",
    SSH_AUTH_SOCK: "/s",
    HTTPS_PROXY: "http://p",
    GIT_SSH_COMMAND: "ssh -i k",
    DBUS_SESSION_BUS_ADDRESS: "unix:x",
    OTHER_ONE: "no",
    OTHER_TWO: "no",
    OTHER_THREE: "no",
    GH_TOKEN: "gh",
  };
  it("필요한 것만 — 러너의 토큰과 키는 어느 쪽에도 없다", () => {
    expect(gitEnv(base0)).toEqual({
      PATH: "/bin",
      HOME: "/h",
      SSH_AUTH_SOCK: "/s",
      HTTPS_PROXY: "http://p",
      GIT_SSH_COMMAND: "ssh -i k",
      DBUS_SESSION_BUS_ADDRESS: "unix:x",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    });
    expect(gitReadEnv(base0)).not.toHaveProperty("SSH_AUTH_SOCK");
    // 환경 변수로 준 git 설정(safe.directory 등)
    const config = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
    for (const env of [gitEnv(config), gitReadEnv(config)]) expect(env).toMatchObject(config);
    expect(ghEnv("github.com", base0)).toMatchObject({ GH_TOKEN: "gh", HOME: "/h" });
    for (const env of [gitEnv(base0), gitReadEnv(base0), ghEnv("github.com", base0)])
      expect(Object.values(env)).not.toContain("no");
  });

  it("워크트리를 만들 때 훅은 넘긴 것만 보고, ssh 로 없는 파일을 받아 온다", async () => {
    push();
    git(join(base, "origin.git"), "config", "uploadpack.allowFilter", "true");
    const seen = join(base, "ssh-env");
    // ssh 흉내 — 받은 환경 변수를 적고, 원격에서 돌 명령을 여기서 돌린다
    const ssh = script(join(base, "ssh.sh"), `env > '${seen}'\nfor last; do :; done\nexec sh -c "$last"`);
    const part = join(base, "root", "part");
    execFileSync(
      "git",
      [
        "clone",
        "-q",
        "--filter=blob:none",
        "--no-checkout",
        `ssh://git@host.example${join(base, "origin.git")}`,
        part,
      ],
      { env: { ...process.env, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: "ssh" }, stdio: "pipe" },
    );
    rmSync(seen);
    const hookEnv = join(base, "hook-env");
    script(join(part, ".git", "hooks", "post-checkout"), `env > '${hookEnv}'`);
    vi.stubEnv("GIT_SSH_COMMAND", ssh);
    vi.stubEnv("GIT_SSH_VARIANT", "ssh");
    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/agent.sock");
    vi.stubEnv("OTHER_ONE", "not-needed");
    try {
      const made = await createWorktree(cfg(), {
        repo: { rootId: "src", relPath: "part" },
        target: { rootId: "src", relPath: "part/.worktrees/t" },
        branch: "topic",
      });
      expect(made).toMatchObject({ ok: true, created: true });
      expect(readFileSync(join(part, ".worktrees", "t", "a"), "utf8")).toBe("첫 커밋\n");
      for (const file of [seen, hookEnv]) {
        const env = readFileSync(file, "utf8");
        expect(env).toContain("SSH_AUTH_SOCK=/tmp/agent.sock");
        expect(env).not.toContain("not-needed");
      }
    } finally {
      vi.unstubAllEnvs();
      vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
      vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    }
  });
});
