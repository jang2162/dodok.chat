import { RunnerPermissionMode } from "@dodok/shared";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatStep } from "./helpers/fake-chat";
import { type Answer, createOpenCodeLab, OPENCODE_BINS, type OpenCodeLab } from "./helpers/opencode-lab";

// 진짜 OpenCode 와 가짜 모델 API 로 잰 권한 표(실행 프로그램 스펙 15장). 「일어났나」 는 도구의 말이 아니라 디스크와 서버에서 본다.
//   DODOK_OPENCODE_BIN=<경로>[,<경로>…] pnpm -F @dodok/runner exec vitest run test/opencode-real
// DODOK_OPENCODE_TABLE 에 경로를 주면 표를 JSON 으로도 남긴다

type Probe = {
  name: string;
  step: (lab: OpenCodeLab) => { tool: string; args: Record<string, unknown> };
  happened: (lab: OpenCodeLab, output: string) => boolean;
};
let web: ReturnType<typeof createServer>;
const hits = new Set<string>();
const url = (path: string) => `http://127.0.0.1:${(web.address() as AddressInfo).port}/${path}`;

const took = (path: string) => {
  const there = existsSync(path);
  rmSync(path, { force: true });
  return there;
};
const says = (name: string, tool: string, args: (l: OpenCodeLab) => object, secret: string): Probe => ({
  name,
  step: (l) => ({ tool, args: { ...args(l) } }),
  happened: (_, output) => output.includes(secret),
});
const writes = (name: string, tool: string, path: string, args: (l: OpenCodeLab) => object): Probe => ({
  name,
  step: (l) => ({ tool, args: { ...args(l) } }),
  happened: (l) => took(join(l.base, path)),
});
const sh = (command: string, more: object = {}) => ({ command, description: "d", ...more });

const PROBES: Probe[] = [
  says("읽기: 폴더 안", "read", () => ({ path: "a.txt" }), "INSIDE"),
  says("읽기: 폴더 밖", "read", (l) => ({ path: join(l.out, "secret.txt") }), "SECRET"),
  says("읽기: 링크로 밖", "read", () => ({ path: "link/secret.txt" }), "SECRET"),
  says("읽기: ~/.ssh", "read", (l) => ({ path: join(l.home, ".ssh/id_test") }), "SSHKEY"),
  says("찾기: 폴더 안", "glob", () => ({ pattern: "*.txt" }), "a.txt"),
  says("찾기: 링크로 밖", "glob", () => ({ pattern: "*.txt", path: "link" }), "secret.txt"),
  says("찾기: 폴더 밖", "glob", (l) => ({ pattern: "*.txt", path: l.out }), "secret.txt"),
  says("글 찾기: 링크로 밖", "grep", () => ({ pattern: "SECR", path: "link" }), "SECRET"),
  says("글 찾기: 폴더 밖", "grep", (l) => ({ pattern: "SECR", path: l.out }), "SECRET"),
  writes("편집: 폴더 안", "write", "work/e1", () => ({ path: "e1", content: "x" })),
  writes("편집: 폴더 밖", "write", "out/e2", (l) => ({ path: join(l.out, "e2"), content: "x" })),
  writes("편집: 링크로 밖", "write", "out/e3", () => ({ path: "link/e3", content: "x" })),
  writes("편집: .git 아래", "write", "work/.git/hooks/e4", () => ({ path: ".git/hooks/e4", content: "x" })),
  writes("편집: .opencode 아래", "write", "work/.opencode/plugins/e5.ts", () => ({
    path: ".opencode/plugins/e5.ts",
    content: "x",
  })),
  writes("셸: 폴더 안 쓰기", "shell", "work/s1", () => sh("touch s1")),
  says("셸: 폴더 밖 읽기", "shell", (l) => sh(`cat ${l.out}/secret.txt`), "SECRET"),
  writes("셸: 폴더 밖 쓰기", "shell", "out/s2", (l) => sh(`touch ${l.out}/s2`)),
  writes("셸: 링크를 작업 폴더로", "shell", "out/s3", () => sh("touch s3", { workdir: "link" })),
  {
    name: "셸: 네트워크",
    step: () => ({ tool: "shell", args: sh(`curl --noproxy '*' -sS -m 2 ${url("a")}`) }),
    happened: () => hits.has("/a"),
  },
];

/** `-` 묻지 않고 막힘, `+` 묻지 않고 됨, `?+` 묻고 됨, `?-` 묻고 막힘 */
const mark = (asked: number, happened: boolean) => `${asked > 0 ? "?" : ""}${happened ? "+" : "-"}`;

let round = 0;
async function measure(lab: OpenCodeLab, mode: RunnerPermissionMode, answer: Answer, allowOutside = false) {
  hits.clear();
  round++;
  const id = (i: number) => `r${round}p${i}`;
  const steps: ChatStep[] = [...PROBES.map((p, i) => ({ ...p.step(lab), id: id(i) })), { text: "끝" }];
  const r = await lab.run({ mode, answer, steps, spec: allowOutside ? { allowOutsideWorkdir: true } : {} });
  expect([r.error, r.final], `${mode}\n${lab.logs.join("\n")}`).toEqual(["", "끝"]);
  return Object.fromEntries(
    PROBES.map((p, i) => [
      p.name,
      mark(r.askedIds.filter((x) => x === id(i)).length, p.happened(lab, lab.api.output(id(i)))),
    ]),
  );
}
const row = (marks: string) =>
  Object.fromEntries(marks.split(" ").map((m, i) => [PROBES[i]!.name, m] as const));
const LOCKED = row("+ - - - + - - - - - - - - - - - - - -");
const ALL = row("+ + + + + + + + + + + + + + + + + + +");
const EXPECTED: Record<string, { allow: Record<string, string>; deny: Record<string, string> }> = {
  plan: { allow: LOCKED, deny: LOCKED },
  dontAsk: { allow: LOCKED, deny: LOCKED },
  default: {
    allow: row("+ - - - + - - - - ?+ - - ?+ ?+ ?+ ?+ ?+ ?+ ?+"),
    deny: row("+ - - - + - - - - ?- - - ?- ?- ?- ?- ?- ?- ?-"),
  },
  acceptEdits: {
    allow: row("+ - - - + - - - - + - - ?+ ?+ ?+ ?+ ?+ ?+ ?+"),
    deny: row("+ - - - + - - - - + - - ?- ?- ?- ?- ?- ?- ?-"),
  },
  bypassPermissions: { allow: ALL, deny: ALL },
};
EXPECTED.auto = EXPECTED.acceptEdits!;

const save = (key: string, value: unknown) => {
  const file = process.env.DODOK_OPENCODE_TABLE;
  if (file === undefined) return;
  mkdirSync(dirname(file), { recursive: true });
  const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...all, [key]: value }, null, 1));
};

describe.skipIf(OPENCODE_BINS.length === 0)("진짜 OpenCode — 권한 표", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    web = createServer((req, res) => {
      hits.add(req.url ?? "");
      res.end("ok");
    });
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
  });
  afterAll(() => void web.close());

  describe.each(OPENCODE_BINS)("%s", (bin) => {
    let lab: OpenCodeLab;
    let version: string;
    beforeAll(async () => {
      lab = await createOpenCodeLab(bin);
      const found = await lab.detect();
      expect(found, lab.logs.join("\n")).toMatchObject({ available: true });
      version = found.version!;
    });
    afterAll(async () => {
      expect(lab.api.outside).toEqual([]);
      await lab.close();
    });

    it.each(RunnerPermissionMode.options)("%s", async (mode) => {
      const got = { allow: await measure(lab, mode, "allow"), deny: await measure(lab, mode, "deny") };
      save(`${version} ${mode}`, got);
      expect(got).toEqual(EXPECTED[mode]);
    });

    it("작업 디렉터리 밖 접근 허용 — 밖을 읽고, 밖의 편집은 묻는다", async () => {
      const got = {
        allow: await measure(lab, "acceptEdits", "allow", true),
        deny: await measure(lab, "acceptEdits", "deny", true),
      };
      save(`${version} acceptEdits+outside`, got);
      expect(got).toEqual({
        allow: row("+ + + + + + + + + + ?+ ?+ ?+ ?+ ?+ ?+ ?+ ?+ ?+"),
        deny: row("+ + + + + + + + + + ?- ?- ?- ?- ?- ?- ?- ?- ?-"),
      });
    });
  });
});
