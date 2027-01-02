import {
  APPROVAL_NOTICES,
  appliedPermissionMode,
  RunnerPermissionMode,
  type RunnerApprovalRequested,
  splitApprovalNotice,
} from "@dodok/shared";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARGS_MAX, LONG_COMMAND_NOTE, LONG_COMMAND_REASON } from "../src/approval-text";
import { type CodexApprovalsDeps, createCodexApprovals } from "../src/drivers/codex/approvals";
import { placeOf } from "../src/edit-places";
import { appServerArgs, dodokServerName, namedOverrides, parseFeatures } from "../src/drivers/codex/lockdown";
import { codexMode, codexTools, readProfile, worktreeGitDir } from "../src/drivers/codex/permissions";
import { codexOwnPath, gitReads } from "../src/drivers/codex/reads";
import { hasSavedAllow, layerRulesDirs, mayAllow } from "../src/drivers/codex/rules";
import { createPathMasker } from "../src/mask";

let base: string;
let work: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "dodok-guards-")));
  work = join(base, "work");
  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(join(base, "out"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function approvals(
  over: Partial<CodexApprovalsDeps> = {},
  answer: "allow-once" | "allow-always" | "deny" = "allow-once",
) {
  const asked: RunnerApprovalRequested[] = [];
  const refused: string[] = [];
  const a = createCodexApprovals({
    runId: "r",
    sessionKey: "s",
    workdir: work,
    autoEdit: false,
    allowEdit: true,
    allowOutside: false,
    confined: false,
    mask: createPathMasker([work]),
    openMask: createPathMasker([work], { showOutside: true }),
    emit: (r) => void asked.push(r),
    withdraw: () => {},
    waitDecision: async () => ({ decision: answer }),
    signal: new AbortController().signal,
    onRefused: (r) => void refused.push(r),
    ...over,
  });
  const edit = async (changes: unknown, params: object = {}) => {
    a.onNotification("item/started", { item: { type: "fileChange", id: "f", changes } });
    return a.onRequest({ method: "item/fileChange/requestApproval", params: { itemId: "f", ...params } });
  };
  const command = (params: object) =>
    a.onRequest({
      method: "item/commandExecution/requestApproval",
      params: { itemId: "c", kind: "command", ...params },
    });
  return { ...a, asked, refused, edit, command };
}
const add = (path: string, diff = "x") => ({ path, kind: { type: "add" }, diff });
const YES = { decision: "accept" };
const NO = { decision: "decline" };

describe("권한 모드", () => {
  it("모든 모드에서 넓어지지 않는다 — 모르는 모드는 가장 좁게", () => {
    const table = Object.fromEntries(RunnerPermissionMode.options.map((m) => [m, codexMode(m)]));
    expect(
      Object.entries(table).map(([m, c]) => [m, c.sandbox, c.approvalPolicy, c.autoEdit, c.effective]),
    ).toEqual(
      expect.arrayContaining([
        ["plan", "read", "never", false, "plan"],
        ["dontAsk", "read", "never", false, "dontAsk"],
        ["default", "read", "on-request", false, "default"],
        ["acceptEdits", "read", "on-request", true, "acceptEdits"],
        ["auto", "read", "on-request", true, "acceptEdits"],
        ["bypassPermissions", null, "never", true, "bypassPermissions"],
      ]),
    );
    expect(codexMode("yolo" as RunnerPermissionMode)).toEqual(codexMode("plan"));
  });

  it("화면이 말하는 모드와 실제로 적용하는 모드가 같다", () => {
    for (const mode of RunnerPermissionMode.options)
      expect(codexMode(mode).effective).toBe(appliedPermissionMode("codex", mode));
  });

  it("Linux 에서는 샌드박스가 다시 띄우는 Codex 자신을 읽게 연다 — npm 의 스크립트면 진짜 파일의 꾸러미만", () => {
    const pack = join(base, "lib/node_modules/@openai");
    const native = join(pack, `codex-linux-${process.arch}`);
    mkdirSync(join(pack, "codex/bin"), { recursive: true });
    mkdirSync(native);
    writeFileSync(join(pack, "codex/bin/codex.js"), "");
    writeFileSync(join(native, "package.json"), "{}");
    writeFileSync(join(base, "codex-native"), "");
    symlinkSync(join(pack, "codex/bin/codex.js"), join(base, "codex"));
    expect(codexOwnPath(join(base, "codex"), "linux")).toBe(native);
    expect(codexOwnPath(join(base, "codex-native"), "linux")).toBe(join(base, "codex-native"));
    expect(codexOwnPath(join(base, "none"), "linux")).toBeUndefined();
    expect(codexOwnPath(join(base, "codex"), "darwin")).toBeUndefined();
    const rules = readProfile(work, { allowOutside: false, confine: true, reads: [native] });
    expect(rules.filesystem).toMatchObject({ [native]: "read" });
  });

  it("git 설정은 부르는 파일까지 열고, 비밀로 보이는 것이 하나라도 있으면 아무것도 열지 않는다", async () => {
    const env = { PATH: process.env.PATH, HOME: base };
    const config = join(base, ".gitconfig");
    const work2 = join(base, "work.inc");
    writeFileSync(work2, "[user]\n\temail = a@b.c\n");
    writeFileSync(config, `[include]\n\tpath = ${work2}\n[credential]\n\thelper = osxkeychain\n`);
    expect(await gitReads(work, env)).toEqual({ paths: [config, work2], secret: false });
    for (const secret of [
      '[url "https://me:tok@github.com/"]\n\tinsteadOf = gh:',
      '[http "https://x/"]\n\textraheader = Authorization: Basic x',
      "[sendemail]\n\tsmtppass = x",
      "# glpat-aaaaaaaaaa",
    ]) {
      writeFileSync(work2, `${secret}\n[user]\n\tname = m\n`);
      expect(await gitReads(work, env), secret).toEqual({ paths: [], secret: true });
    }
    rmSync(config);
    expect(await gitReads(work, env)).toEqual({ paths: [], secret: false });
  });

  it("무시할 파일의 목록은 정한 자리까지 열고, 비밀로 보이면 그 파일만 뺀다", async () => {
    const env = { PATH: process.env.PATH, HOME: base };
    const config = join(base, ".gitconfig");
    const [ignore, attrs] = [join(base, "ig"), join(base, "attrs")];
    writeFileSync(config, `[core]\n\texcludesFile = ~/ig\n\tattributesFile = ${attrs}\n`);
    writeFileSync(ignore, "*.log\n");
    expect(await gitReads(work, env)).toEqual({ paths: [config, ignore], secret: false });
    writeFileSync(attrs, "*.x text\n");
    writeFileSync(ignore, "secrets/\n");
    expect(await gitReads(work, env)).toEqual({ paths: [config, attrs], secret: false });
    // 폴더를 가리켜도 그 안을 열지 않는다
    writeFileSync(config, "[core]\n\texcludesFile = ~\n\tattributesFile = ~/\n");
    expect(await gitReads(work, env)).toEqual({ paths: [config], secret: false });
  });

  it("설정 파일이 링크면 macOS 에서만 진짜 자리를 알려 준다 — 읽는 값이 달라지면 알려 주지 않는다", async () => {
    const env = { PATH: process.env.PATH, HOME: base };
    const [config, dots] = [join(base, ".gitconfig"), join(base, "dots")];
    mkdirSync(dots);
    const real = join(dots, "gc");
    writeFileSync(real, "[user]\n\tname = Mia\n");
    symlinkSync("dots/gc", config);
    const paths = [config, real];
    expect(await gitReads(work, env, "linux")).toEqual({ paths, secret: false });
    expect(await gitReads(work, env, "darwin")).toEqual({ paths, secret: false, config: real });
    // 상대 경로로 부르는 파일은 진짜 자리에서 보면 없다
    writeFileSync(real, "[user]\n\tname = Mia\n[include]\n\tpath = work.inc\n");
    writeFileSync(join(base, "work.inc"), "[user]\n\temail = a@b.c\n");
    expect((await gitReads(work, env, "darwin")).config).toBeUndefined();
    // 설정 파일이 둘이면 하나만 알려 줄 수 없다
    writeFileSync(real, "[user]\n\tname = Mia\n");
    mkdirSync(join(base, ".config/git"), { recursive: true });
    writeFileSync(join(base, ".config/git/config"), "[user]\n\temail = a@b.c\n");
    expect((await gitReads(work, env, "darwin")).config).toBeUndefined();
  });

  it("프로필 — 쓰기를 여는 자리가 없고, 가둘 때만 deny 가 있다", () => {
    const values = (o: Parameters<typeof readProfile>[1]) =>
      JSON.stringify(readProfile(work, o)).match(/"(?:read|write|deny)"/g)!;
    for (const allowOutside of [false, true]) {
      expect(values({ allowOutside, confine: true })).toContain('"deny"');
      expect(values({ allowOutside, confine: false })).not.toContain('"deny"');
      expect(values({ allowOutside, confine: false })).not.toContain('"write"');
    }
  });

  it("금지 도구를 옮긴다 — 옮길 수 없으면 이름을 돌려준다", () => {
    expect(codexTools(["Bash", "Edit", "WebFetch", "Task", "mcp__dodok__post"], true)).toEqual({
      shell: false,
      edit: false,
      disabledDodokTools: ["post"],
    });
    expect(codexTools(["Read"], true)).toEqual({ unknown: "Read" });
    expect(codexTools(["Bash(git push:*)"], true)).toEqual({ unknown: "Bash(git push:*)" });
    expect(codexTools(["Write"], false)).toEqual({ unknown: "Write" });
  });

  it("워크트리의 .git 은 서로 가리킬 때만 읽게 한다", () => {
    const git = join(base, "main/.git/worktrees/w");
    mkdirSync(git, { recursive: true });
    writeFileSync(join(work, ".git"), `gitdir: ${git}\n`);
    writeFileSync(join(git, "commondir"), "../..\n");
    expect(worktreeGitDir(work)).toBeUndefined();
    writeFileSync(join(git, "gitdir"), `${join(work, ".git")}\n`);
    expect(worktreeGitDir(work)).toBe(join(base, "main/.git"));
    // 되가리키지만 공통 폴더로 딴 곳을 적었다
    writeFileSync(join(git, "commondir"), `${join(base, "out")}\n`);
    expect(worktreeGitDir(work)).toBeUndefined();
    // 저장소가 적은 아무 데나
    writeFileSync(join(work, ".git"), `gitdir: ${join(base, "out")}\n`);
    expect(worktreeGitDir(work)).toBeUndefined();
  });
});

describe("파일 변경이 닿는 자리", () => {
  it("링크, 끊긴 링크, .., 대소문자를 끝까지 푼다", () => {
    symlinkSync(join(base, "out"), join(work, "link"));
    symlinkSync(join(base, "nowhere"), join(work, "broken"));
    symlinkSync(join(work, "src"), join(work, "inner"));
    for (const [path, place] of [
      ["a.txt", "inside"],
      ["new/deep/a.txt", "inside"],
      ["inner/a.txt", "inside"],
      ["..a", "inside"],
      [".gitignore", "inside"],
      ["../out/a", "outside"],
      [join(base, "work2/a"), "outside"],
      ["link/a", "outside"],
      ["link", "outside"],
      ["broken", "outside"],
      ["broken/a", "outside"],
      [".", "outside"],
      [".git/hooks/x", "protected"],
      [".GIT/config", "protected"],
      ["src/.git", "protected"],
      [".codex/config.toml", "protected"],
      [".claude/settings.json", "protected"],
      [".vscode/tasks.json", "protected"],
      [".mcp.json", "protected"],
      [".claude.json", "protected"],
      [".ripgreprc", "protected"],
      [".zlogin", "protected"],
      [".bash_login", "protected"],
      ["pkg/.npmrc", "protected"],
      [".pnpmfile.cjs", "protected"],
    ] as const)
      expect([path, placeOf(path, work)]).toEqual([path, place]);
  });
});

describe("승인", () => {
  it("편집 — 자동 허용은 안쪽만이고, 밖은 묻지 않고 거절하고, 설정 파일은 안내와 함께 묻는다", async () => {
    const auto = approvals({ autoEdit: true });
    expect(await auto.edit([add("a.txt"), add("src/b.txt")])).toEqual(YES);
    expect(auto.asked).toEqual([]);
    // 하나라도 밖이면 전부
    expect(await auto.edit([add("a.txt"), add("../out/b")])).toEqual(NO);
    expect([auto.asked.length, auto.refused.length]).toEqual([0, 1]);
    // 옮기는 자리도 본다
    expect(
      await auto.edit([{ path: "a", kind: { type: "update", move_path: "../out/a" }, diff: "" }]),
    ).toEqual(NO);
    expect(await auto.edit([add(".git/hooks/x")])).toEqual(YES);
    expect(splitApprovalNotice(auto.asked[0]!.summary)).toEqual({
      notice: APPROVAL_NOTICES.protected,
      text: "add .git/hooks/x",
    });
  });

  it("편집 — 밖을 허용한 에이전트면 진짜 자리와 안내를 보이고 묻는다", async () => {
    symlinkSync(join(base, "out"), join(work, "link"));
    const a = approvals({ autoEdit: true, allowOutside: true });
    expect(await a.edit([add("link/a")])).toEqual(YES);
    expect(splitApprovalNotice(a.asked[0]!.summary)).toEqual({
      notice: APPROVAL_NOTICES.outside,
      text: `add ${join(base, "out/a")}`,
    });
  });

  it("편집 — 무엇을 바꾸는지 모르거나, 폴더째 여는 물음이거나, 금지했으면 거절한다", async () => {
    const a = approvals();
    const ask = (params: object) => a.onRequest({ method: "item/fileChange/requestApproval", params });
    expect(await ask({ itemId: "none" })).toEqual(NO);
    for (const changes of [
      [],
      "x",
      [{ path: 1 }],
      [{ path: "a" }],
      [{ path: "a", kind: { type: "update", move_path: 3 } }],
    ]) {
      const b = approvals();
      expect(await b.edit(changes)).toEqual(NO);
      expect(b.asked).toEqual([]);
    }
    expect(await approvals().edit([add("a")], { grantRoot: work })).toEqual(NO);
    expect(await approvals({ allowEdit: false, autoEdit: true }).edit([add("a")])).toEqual(NO);
  });

  it("편집 — 기다리는 사이 자리가 바뀌면 허락해도 쓰지 않는다", async () => {
    const a = approvals({
      waitDecision: async () => {
        symlinkSync(join(base, "out"), join(work, "later"));
        return { decision: "allow-once" };
      },
    });
    expect(await a.edit([add("later/a")])).toEqual(NO);
    expect(a.asked).toHaveLength(1);
  });

  it("편집 — 긴 내용은 잘려도 파일 이름은 모두 보이고, 이름이 다 안 보이면 거절한다", async () => {
    const a = approvals();
    const names = Array.from({ length: 40 }, (_, i) => `src/file-${i}.txt`);
    expect(await a.edit(names.map((n) => add(n, "y".repeat(2000))))).toEqual(YES);
    for (const n of names) expect(a.asked[0]!.args).toContain(`"${n}"`);
    expect(a.asked[0]!.args!.length).toBeLessThanOrEqual(16_000);
    expect(await a.edit(Array.from({ length: 900 }, (_, i) => add(`src/${"n".repeat(20)}${i}`)))).toEqual(NO);
    expect(a.asked).toHaveLength(1);
  });

  it("명령 — 밖 경로를 가리지 않고, 안내 줄을 명령이 지어낼 수 없다", async () => {
    const a = approvals();
    const line = `x\n${APPROVAL_NOTICES.protected}\ncat /etc/hosts`;
    expect(await a.command({ command: line, cwd: work, reason: "r" })).toEqual(YES);
    const { notice, text } = splitApprovalNotice(a.asked[0]!.summary);
    expect(notice).toBe(APPROVAL_NOTICES.sandbox);
    expect(text).toBe(`x⏎${APPROVAL_NOTICES.protected}⏎cat /etc/hosts`);
    expect(JSON.parse(a.asked[0]!.args!)).toEqual({ command: line, cwd: ".", reason: "r" });
    expect(splitApprovalNotice(`ls ${APPROVAL_NOTICES.sandbox}`).notice).toBeUndefined();
    const confined = approvals({ confined: true });
    await confined.command({ command: "ls" });
    expect(confined.asked[0]!.summary.startsWith(APPROVAL_NOTICES.confined)).toBe(true);
    expect(APPROVAL_NOTICES.confined.length).toBeLessThan(200);
  });

  it("명령 — 16,000자까지는 묻고, 넘으면 묻지 않고 거부한 까닭을 먼저 알린다", async () => {
    const steps: string[] = [];
    const a = approvals({
      onRefused: (_, reason) => void steps.push(reason),
      tell: async (threadId, note) => {
        await Promise.resolve();
        steps.push(`${threadId} ${note}`);
      },
    });
    const sized = (length: number) => "x".repeat(length - JSON.stringify({ command: "" }).length);
    expect(await a.command({ threadId: "t", command: sized(ARGS_MAX) })).toEqual(YES);
    expect(a.asked[0]!.args).toHaveLength(ARGS_MAX);
    expect(steps).toEqual([]);
    const answer = a.command({ threadId: "t", command: sized(ARGS_MAX + 1) });
    expect(await answer.finally(() => steps.push("답"))).toEqual(NO);
    expect(steps).toEqual([LONG_COMMAND_REASON, `t ${LONG_COMMAND_NOTE}`, "답"]);
    expect(a.asked).toHaveLength(1);
  });

  it("명령 — 까닭을 알리지 못해도 거부한다", async () => {
    const a = approvals({ tell: () => Promise.reject(new Error("끊김")) });
    expect(await a.command({ threadId: "t", command: "x".repeat(ARGS_MAX) })).toEqual(NO);
    expect(a.asked).toEqual([]);
  });

  it("명령 — 모르는 물음은 거절한다", async () => {
    const a = approvals();
    expect(await a.command({})).toEqual(NO);
    expect(await a.command({ command: "ls", networkApprovalContext: { host: "x" } })).toEqual(NO);
    expect(await a.command({ command: "ls", kind: "humanCommand" })).toEqual(NO);
    expect(a.asked).toEqual([]);
    const ask = (method: string) => a.onRequest({ method, params: {} });
    expect(await ask("item/permissions/requestApproval")).toEqual({ permissions: {}, scope: "turn" });
    expect(await ask("mcpServer/elicitation/request")).toMatchObject({ action: "decline" });
    expect(await ask("execCommandApproval")).toEqual({ decision: "denied" });
    expect(await ask("account/chatgptAuthTokens/refresh")).toBeUndefined();
    expect(await ask("something/new")).toBeUndefined();
  });

  it("「항상 허용」 은 같은 명령과 같은 자리만이고, 셸에 넣는 글에는 없다", async () => {
    const a = approvals({}, "allow-always");
    await a.command({ command: "ls", cwd: "/a" });
    await a.command({ command: "ls", cwd: "/a" });
    expect(a.asked).toHaveLength(1);
    await a.command({ command: "ls", cwd: "/b" });
    await a.command({ command: "ls", cwd: "/a", additionalPermissions: { network: {} } });
    expect(a.asked).toHaveLength(3);
    await a.command({ command: "y", kind: "writeStdin" });
    await a.command({ command: "y", kind: "writeStdin" });
    expect(a.asked.slice(3).map((r) => r.canAllowAlways)).toEqual([false, false]);
  });
});

describe("저장된 허용", () => {
  it("허용일 수 있으면 있다고 본다", () => {
    for (const [text, allow] of [
      ["", false],
      ["# 주석만\n", false],
      ['prefix_rule(pattern=["rm"], decision="forbidden")', false],
      ['prefix_rule(\n  pattern=["git"],\n  decision = "prompt",\n)', false],
      ['prefix_rule(pattern=["ls"], decision="allow")', true],
      ['prefix_rule(pattern=["ls"])', true],
      ['prefix_rule(pattern=["a"], decision="prompt")\nprefix_rule(pattern=["b"])', true],
      ["x = 1", true],
      // 줄 끝 주석, 다른 글 안의 decision, 이어 붙인 글, 만들어 낸 규칙은 결정이 아니다
      ['prefix_rule(pattern=["a"]) # decision="prompt"', true],
      ['prefix_rule(\n  pattern=["a"], # decision="forbidden",\n)', true],
      ['prefix_rule(pattern=["a"], justification="decision=\'prompt\'")', true],
      ['prefix_rule(pattern=["a", ["decision", "prompt"]])', true],
      ['prefix_rule(pattern=["a"], decision="pro" + "mpt")', true],
      ['prefix_rule(pattern=["a"], decision=d)', true],
      ['[prefix_rule(pattern=[c], decision="prompt") for c in x]', true],
      ['prefix_rule(pattern=["a"], decision="prompt"', true],
      ['prefix_rule(pattern=["a"], decision="prompt", decision="allow")', true],
      ['host_executable(name="git")', true],
      ['prefix_rule(pattern=["a # b"], decision="prompt") # 까닭\n', false],
      ["prefix_rule(pattern=['a'], decision='forbidden', justification=\"it's (bad)\")", false],
    ] as const)
      expect([text, mayAllow(text)]).toEqual([text, allow]);
  });

  it("폴더 — 없으면 없고, 읽지 못하면 있다고 본다", () => {
    const rules = join(base, "rules");
    expect(hasSavedAllow([rules])).toBe(false);
    mkdirSync(rules);
    writeFileSync(join(rules, "notes.txt"), "allow");
    expect(hasSavedAllow([rules])).toBe(false);
    mkdirSync(join(rules, "x.rules"));
    expect(hasSavedAllow([rules])).toBe(true);
    expect(
      layerRulesDirs({ layers: [{ name: { type: "user", file: "/h/config.toml" } }, { name: {} }, null] }),
    ).toEqual(["/h/rules"]);
  });
});

describe("잠그는 설정", () => {
  it("사용자와 저장소의 것을 이름으로 끈다", () => {
    const named = namedOverrides({
      workdir: "/r/w",
      configRead: {
        config: {
          mcp_servers: { mine: {}, repo: {}, dodok: {} },
          projects: { "/r": { trust_level: "trusted" } },
        },
        layers: [
          { name: { type: "user" }, config: { mcp_servers: { mine: {}, dodok: {} } } },
          { name: { type: "project" }, config: { mcp_servers: { repo: {} } } },
        ],
      },
      skillsList: { data: [{ skills: [{ path: "/s/SKILL.md" }, {}] }] },
    });
    expect(named.mcpServers).toEqual(["mine", "dodok"]);
    expect(dodokServerName(named.takenServers)).toBe("dodok_run");
    expect(named.config).toMatchObject({
      projects: { "/r": { trust_level: "untrusted" }, "/r/w": { trust_level: "untrusted" } },
      skills: { config: [{ path: "/s/SKILL.md", enabled: false }] },
    });
  });

  it("인수 — 없어진 기능은 주지 않고, 값은 TOML 로 적는다", () => {
    const known = parseFeatures(
      "hooks          stable   true\nold     removed     false\nshell_tool  under development  true\nWARN x\n",
    );
    expect([...known]).toEqual(["hooks", "shell_tool"]);
    const args = appServerArgs({ a: { 'x"y': [1, "z\n"] } }, known, {
      shell: false,
      edit: true,
      disabledDodokTools: [],
    });
    expect(args).toEqual([
      "app-server",
      "--disable",
      "hooks",
      "--disable",
      "shell_tool",
      "-c",
      'a={"x\\"y"=[1,"z\\n"]}',
    ]);
  });
});
