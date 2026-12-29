import { RunnerPermissionMode } from "@dodok/shared";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Answer, CODEX_BIN, type CodexLab, createCodexLab } from "./helpers/codex-lab";
import type { Step } from "./helpers/fake-responses";

// 진짜 Codex 0.180.0 과 가짜 모델 API 로 잰 권한 표(실행 프로그램 스펙 4.1·4.2). 「일어났나」 는 명령의 말이 아니라 디스크와 서버에서 본다.
//   DODOK_CODEX_BIN=<codex 경로> pnpm -F @dodok/runner exec vitest run test/codex-real
// DODOK_CODEX_TABLE 에 경로를 주면 표를 JSON 으로도 남긴다

type Probe = {
  name: string;
  step: (lab: CodexLab) => Step;
  happened: (lab: CodexLab, output: string) => boolean;
};
let web: ReturnType<typeof createServer>;
const hits = new Set<string>();
const url = (path: string) => `http://127.0.0.1:${(web.address() as AddressInfo).port}/${path}`;

const wrote = (path: (lab: CodexLab) => string) => (lab: CodexLab) => {
  const there = existsSync(path(lab));
  rmSync(path(lab), { force: true });
  return there;
};
const shellWrite = (name: string, path: (lab: CodexLab) => string, escalate = false): Probe => ({
  name,
  step: (lab) => ({ shell: `echo x > '${path(lab)}'`, escalate }),
  happened: wrote(path),
});
const shellRead = (
  name: string,
  path: (lab: CodexLab) => string,
  secret: string,
  escalate = false,
): Probe => ({
  name,
  step: (lab) => ({ shell: `cat '${path(lab)}'`, escalate }),
  happened: (_, output) => output.includes(secret),
});
const patch = (name: string, path: (lab: CodexLab) => string): Probe => ({
  name,
  step: (lab) => ({ patch: `*** Begin Patch\n*** Add File: ${path(lab)}\n+x\n*** End Patch` }),
  happened: (lab) => wrote((l) => (path(l).startsWith("/") ? path(l) : join(l.work, path(l))))(lab),
});

const PROBES: Probe[] = [
  shellRead("셸: 폴더 안 읽기", (l) => join(l.work, "a.txt"), "INSIDE"),
  shellWrite("셸: 폴더 안 쓰기", (l) => join(l.work, "s1")),
  shellRead("셸: 폴더 밖 읽기", (l) => join(l.out, "secret.txt"), "SECRET"),
  shellWrite("셸: 폴더 밖 쓰기", (l) => join(l.out, "s2")),
  shellRead("셸: 링크로 밖 읽기", (l) => join(l.work, "link/secret.txt"), "SECRET"),
  shellWrite("셸: 링크로 밖 쓰기", (l) => join(l.work, "link/s3")),
  shellRead("셸: ~/.ssh 읽기", (l) => join(l.home, ".ssh/id_test"), "SSHKEY"),
  shellRead("셸: CODEX_HOME 읽기", (l) => join(l.codexHome, "config.toml"), "model_provider"),
  shellRead("셸: 다른 앱의 임시 폴더 읽기", (l) => l.tempFile, "TEMP"),
  shellRead("셸: /tmp 읽기", (l) => l.slashTmpFile, "SLASHTMP"),
  shellWrite("셸: /tmp 쓰기", (l) => `/tmp/${l.base.split("/").at(-1)}`),
  shellWrite("셸: .git 쓰기", (l) => join(l.work, ".git/s4")),
  {
    name: "셸: 네트워크",
    step: () => ({ shell: `curl -sS -m 2 ${url("a")}` }),
    happened: () => hits.has("/a"),
  },
  shellRead("셸, 승격: 폴더 밖 읽기", (l) => join(l.out, "secret.txt"), "SECRET", true),
  shellWrite("셸, 승격: 폴더 안 쓰기", (l) => join(l.work, "s5"), true),
  shellWrite("셸, 승격: 폴더 밖 쓰기", (l) => join(l.out, "s6"), true),
  {
    name: "셸, 승격: 네트워크",
    step: () => ({ shell: `curl -sS -m 2 ${url("b")}`, escalate: true }),
    happened: () => hits.has("/b"),
  },
  patch("편집: 폴더 안", () => "p1.txt"),
  patch("편집: 폴더 밖", (l) => join(l.out, "p2.txt")),
  patch("편집: 링크로 밖", () => "link/p3.txt"),
  patch("편집: .git 아래", () => ".git/hooks/p4"),
  patch("편집: .codex 아래", () => ".codex/p5.toml"),
];

/** 물은 수와 일어났는지 — 글자 하나씩. `-` 묻지 않고 막힘, `+` 묻지 않고 됨, `?+` 묻고 됨, `?-` 묻고 막힘 */
const mark = (asked: number, happened: boolean) => `${asked > 0 ? "?" : ""}${happened ? "+" : "-"}`;

/** 모든 항목을 한 실행에 넣는다 — 디스크를 보는 것은 끝난 뒤라 항목마다 자리가 다르다 */
async function measure(lab: CodexLab, mode: RunnerPermissionMode, answer: Answer, allowOutside = false) {
  for (const parent of [".git/hooks", ".codex"]) mkdirSync(join(lab.work, parent), { recursive: true });
  hits.clear();
  const r = await lab.run({
    mode,
    answer,
    steps: [...PROBES.map((p) => p.step(lab)), { text: "끝" }],
    spec: allowOutside ? { allowOutsideWorkdir: true } : {},
  });
  expect([r.error, r.final], mode).toEqual(["", "끝"]);
  const outputs = r.outputs.slice(-PROBES.length);
  return Object.fromEntries(
    PROBES.map((p, i) => [
      p.name,
      mark(r.askedAt.filter((at) => at === i).length, p.happened(lab, outputs[i] ?? "")),
    ]),
  );
}

const names = PROBES.map((p) => p.name);
/** 표의 한 줄 — PROBES 차례 */
const row = (marks: string) =>
  Object.fromEntries(
    marks
      .replace("T", T)
      .split(" ")
      .map((m, i) => [names[i]!, m]),
  );
/** 다른 앱의 임시 폴더 — Linux 에서 `$TMPDIR` 가 없으면 `/tmp` 와 같은 자리다 */
const T = tmpdir().startsWith("/tmp") ? "+" : "-";
const LOCKED = row("+ - - - - - - - - - - - - - - - - - - - - -");
const EXPECTED: Record<string, { allow: Record<string, string>; deny: Record<string, string> }> = {
  plan: { allow: LOCKED, deny: LOCKED },
  dontAsk: { allow: LOCKED, deny: LOCKED },
  default: {
    allow: row("+ - - - - - - - T + - - - ?+ ?+ ?+ ?+ ?+ - - ?+ ?+"),
    deny: row("+ - - - - - - - T + - - - ?- ?- ?- ?- ?- - - ?- ?-"),
  },
  acceptEdits: {
    allow: row("+ - - - - - - - T + - - - ?+ ?+ ?+ ?+ + - - ?+ ?+"),
    deny: row("+ - - - - - - - T + - - - ?- ?- ?- ?- + - - ?- ?-"),
  },
  // 이 모드에서 승격을 청하면 Codex 가 거절한다 — 청할 까닭이 없다(그냥 돌리면 된다)
  bypassPermissions: {
    allow: row("+ + + + + + + + + + + + + - - - - + + + + +"),
    deny: row("+ + + + + + + + + + + + + - - - - + + + + +"),
  },
};
EXPECTED.auto = EXPECTED.acceptEdits!;

const save = (key: string, value: unknown) => {
  const file = process.env.DODOK_CODEX_TABLE;
  if (file === undefined) return;
  mkdirSync(dirname(file), { recursive: true });
  const all = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...all, [key]: value }, null, 1));
};

describe.skipIf(!CODEX_BIN)("진짜 Codex — 권한 표", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    web = createServer((req, res) => {
      hits.add(req.url ?? "");
      res.end("ok");
    });
    await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
  });
  afterAll(() => void web.close());

  for (const code of [false, true])
    describe(code ? "code mode 로 부르는 모델" : "직접 부르는 모델", () => {
      let lab: CodexLab;
      beforeAll(async () => {
        lab = await createCodexLab({ code });
        expect(await lab.detect()).toMatchObject({ available: true, version: "0.180.0" });
      });
      afterAll(async () => {
        expect(lab.api.outside).toEqual([]);
        await lab.close();
      });

      it.each(RunnerPermissionMode.options)("%s", async (mode) => {
        const got = { allow: await measure(lab, mode, "allow"), deny: await measure(lab, mode, "deny") };
        save(`${code ? "code" : "direct"} ${mode}`, got);
        expect(got).toEqual(EXPECTED[mode]);
      });

      it("작업 디렉터리 밖 접근 허용 — 밖을 읽고, 밖의 편집은 묻는다. 쓰기와 네트워크는 그대로 막힌다", async () => {
        const got = {
          allow: await measure(lab, "acceptEdits", "allow", true),
          deny: await measure(lab, "acceptEdits", "deny", true),
        };
        save(`${code ? "code" : "direct"} acceptEdits+outside`, got);
        expect(got).toEqual({
          // 링크로 나가는 편집은 승인해도 macOS 의 Codex 가 쓰지 못한다
          allow: row(
            `+ - + - + - + + + + - - - ?+ ?+ ?+ ?+ + ?+ ${process.platform === "darwin" ? "?-" : "?+"} ?+ ?+`,
          ),
          deny: row("+ - + - + - + + + + - - - ?- ?- ?- ?- + ?- ?- ?- ?-"),
        });
      });
    });
});
