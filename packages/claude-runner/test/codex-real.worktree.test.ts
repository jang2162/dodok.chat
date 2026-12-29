import { appendFileSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { innerCommand } from "../src/drivers/codex/stream-map";
import { CODEX_BIN, type CodexLab, createCodexLab } from "./helpers/codex-lab";

// 진짜 Codex 0.180.0 — 현황판이 새 워크트리에서 맡긴 일. 저장소의 `.git` 은 작업 폴더 밖에 있다. 돌리는 법은 codex-real.matrix 에 있다

const TEXT = { text: "끝" };
const PATCH = "*** Begin Patch\n*** Update File: a.txt\n@@\n-INSIDE\n+CHANGED\n*** End Patch";
const COMMIT = "git add -A && git commit -qm done";
let lab: CodexLab;
afterEach(async () => {
  expect(lab.api.outside).toEqual([]);
  await lab.close();
});
async function open(o: Parameters<typeof createCodexLab>[0]) {
  lab = await createCodexLab({ ...o, worktree: true });
  expect(await lab.detect(), lab.logs.join("\n")).toMatchObject({ available: true });
  return lab;
}
const commits = () => Number(lab.git("rev-list", "--count", "main..board/1"));
const changed = () => lab.git("status", "--short", "--untracked-files=no");

describe.skipIf(!CODEX_BIN)("진짜 Codex — 워크트리", { timeout: 60_000 }, () => {
  describe.each([
    ["직접", false],
    ["code mode", true],
  ] as const)("%s", (_, code) => {
    it("git 을 읽는 것은 묻지 않고, 커밋은 묻는다. 거절하면 바뀐 채로 남고 그 줄에 보인다", async () => {
      await open({ code });
      const steps = [
        { patch: PATCH },
        { shell: "git status --short -uno && git diff --stat && git log --oneline" },
        { shell: COMMIT },
        { shell: COMMIT, escalate: true },
        TEXT,
      ];
      const denied = await lab.run({ mode: "acceptEdits", answer: "deny", steps });
      expect(denied.outputs[1]).toMatch(/ M a\.txt[\s\S]*first/);
      expect(denied.outputs[2]).toContain("index.lock");
      expect(denied.askedAt).toEqual([3]);
      expect([commits(), changed()]).toEqual([0, "M a.txt"]);
      expect(denied.events.filter((e) => e.type === "TOOL_CALL_RESULT").at(-1)).toMatchObject({
        ok: false,
        content: "승인되지 않아 실행하지 않았습니다",
      });
      const allowed = await lab.run({ mode: "default", answer: "allow", steps: steps.slice(3) });
      expect(allowed.asked).toHaveLength(1);
      expect([commits(), changed()]).toEqual([1, ""]);
      expect(lab.git("log", "-1", "--format=%an")).toBe("Mia");
    });

    it("묻지 않는 모드에서는 커밋하지 못하고, bypassPermissions 는 묻지 않고 커밋한다", async () => {
      await open({ code });
      const steps = [
        { shell: "echo x > b.txt; true" },
        { shell: COMMIT },
        { shell: COMMIT, escalate: true },
        TEXT,
      ];
      for (const mode of ["plan", "dontAsk"] as const) {
        const r = await lab.run({ mode, steps });
        expect([r.asked.length, commits()]).toEqual([0, 0]);
      }
      const r = await lab.run({ mode: "bypassPermissions", steps: steps.slice(0, 2) });
      expect([r.asked.length, commits()]).toEqual([0, 1]);
    });

    it("터미널에서 git 을 「항상 허용」 했어도 묻고, 승인하면 커밋된다", async () => {
      await open({ code, rules: 'prefix_rule(pattern=["git"], decision="allow")\n' });
      const steps = [{ patch: PATCH }, { shell: COMMIT }, { shell: COMMIT, escalate: true }, TEXT];
      await lab.run({ mode: "acceptEdits", answer: "deny", steps });
      expect(commits()).toBe(0);
      const line = 'touch c.txt && git add -A && sh -c "git commit -qm done"';
      const r = await lab.run({
        mode: "acceptEdits",
        answer: "allow",
        steps: [{ shell: line, escalate: true }, TEXT],
      });
      expect([r.asked.length, commits()]).toEqual([1, 1]);
    });

    it("명령은 카드에도 활동에도 실제와 같게 보인다 — 경로가 아닌 빗금을 가리지 않는다", async () => {
      await open({ code });
      const line = `sed 's/INSIDE/\\/x/g' a.txt | grep -E "/foo/i" && ls src/**/*.ts /* 주석 */ && echo 단면/양면 "$PWD"/x`;
      const r = await lab.run({
        mode: "default",
        answer: "deny",
        steps: [{ shell: line, escalate: true }, TEXT],
      });
      const [card] = r.asked;
      const args = r.events.find((e) => e.type === "TOOL_CALL_ARGS");
      expect(args?.type === "TOOL_CALL_ARGS" && JSON.parse(args.delta)).toEqual({ command: line });
      expect(innerCommand(JSON.parse(card!.args!).command)).toBe(line);
    });
  });

  const move = (from: string, to: string) => {
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
  };
  it.each([
    [
      "다른 폴더를 가리키는 링크",
      (home: string) => {
        move(join(home, ".gitconfig"), join(home, "dots/gc"));
        symlinkSync("dots/gc", join(home, ".gitconfig"));
      },
    ],
    [
      "링크의 링크",
      (home: string) => {
        move(join(home, ".gitconfig"), join(home, "real/gc"));
        mkdirSync(join(home, "dots"));
        symlinkSync("../real/gc", join(home, "dots/gc"));
        symlinkSync("dots/gc", join(home, ".gitconfig"));
      },
    ],
    [
      "폴더째 링크(~/.config/git)",
      (home: string) => {
        move(join(home, ".gitconfig"), join(home, "dots/git/config"));
        mkdirSync(join(home, ".config"));
        symlinkSync("../dots/git", join(home, ".config/git"));
      },
    ],
    [
      "무시할 파일이 다른 자리",
      (home: string) => {
        appendFileSync(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/dots/ignore\n");
        mkdirSync(join(home, "dots"));
        writeFileSync(join(home, "dots/ignore"), "*.skip\n");
      },
    ],
  ])("git 설정이 %s 여도 묻지 않고 읽고, 승인한 커밋에 이름이 남는다", async (_, set) => {
    await open({});
    set(lab.home);
    const read = "git config user.name && git status --short -uno && git log --oneline";
    const r = await lab.run({
      mode: "acceptEdits",
      answer: "allow",
      steps: [{ patch: PATCH }, { shell: read }, { shell: COMMIT, escalate: true }, TEXT],
    });
    // macOS 에서 폴더째 링크면 그 안의 ignore 를 읽지 못한다는 경고만 붙는다
    const seen = r.outputs[1]!.replace(/^warning: unable to access '.*\.config\/git\/ignore'.*\n/m, "");
    expect(seen).toMatch(/Mia\n M a\.txt\n\w+ first/);
    expect(seen).not.toMatch(/unable to access|fatal/);
    expect([r.asked.length, commits(), lab.git("log", "-1", "--format=%an")]).toEqual([1, 1, "Mia"]);
  });

  it("git 설정에 비밀이 있으면 읽지 못하고, 없으면 git 이 되게 읽힌다", async () => {
    await open({});
    const look = async () =>
      (await lab.run({ mode: "default", answer: "deny", steps: [{ shell: "cat ~/.gitconfig" }, TEXT] }))
        .outputs[0]!;
    expect(await look()).toContain("Mia");
    appendFileSync(join(lab.home, ".gitconfig"), "# ghp_abcdefghijklmnop\n");
    expect(await look()).not.toMatch(/Mia|ghp_/);
    expect(lab.logs.join()).toContain("비밀로 보이는 값");
  });
});
