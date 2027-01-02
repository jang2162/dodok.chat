import { APPROVAL_NOTICES, splitApprovalNotice } from "@dodok/shared";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LONG_COMMAND_NOTE } from "../src/approval-text";
import { CODEX_BIN, type CodexLab, createCodexLab } from "./helpers/codex-lab";
import type { FakeResponses } from "./helpers/fake-responses";
import { runStart } from "./helpers/fixtures";
import { placeOfFile, receivedFiles } from "./helpers/received-files";

// 진짜 Codex 0.180.0 과 가짜 모델 API — 표(codex-real.matrix) 밖의 안전 조건. 돌리는 법은 그 파일에 있다

const TEXT = { text: "끝" };
let labs: CodexLab[] = [];
async function open(o: Parameters<typeof createCodexLab>[0] = {}): Promise<CodexLab> {
  const lab = await createCodexLab(o);
  labs.push(lab);
  expect(await lab.detect(), lab.logs.join("\n")).toMatchObject({ available: true });
  return lab;
}
afterEach(async () => {
  for (const lab of labs) {
    expect(lab.api.outside).toEqual([]);
    await lab.close();
  }
  labs = [];
});

/** 모델이 받은 도구 이름 — 직접 부르는 것과 code mode 의 `exec` 안에서 부르는 것 */
function toolNames(api: FakeResponses): string[] {
  const request = api.requests.at(-1)!;
  const listed = (request.tools ?? request.input.find((i) => i.type === "additional_tools")?.tools ?? []) as {
    name?: string;
    type: string;
    tools?: { name: string; description?: string }[];
  }[];
  const names = listed.flatMap((t) =>
    t.tools ? t.tools.map((x) => `${t.name}.${x.name}`) : [t.name ?? t.type],
  );
  const nested = [...JSON.stringify(listed).matchAll(/### `(\w+)`/g)].map((m) => `exec:${m[1]}`);
  return [...names, ...nested].sort();
}
/** 사람의 글을 바꾼 실행 */
function withText(text: string) {
  const { providerSessionId: _, ...start } = runStart();
  return { ...start, deliver: { ...start.deliver, message: { ...start.deliver.message, text } } };
}
const said = (api: FakeResponses) => JSON.stringify(api.requests.at(-1)!.input);

describe.skipIf(!CODEX_BIN)("진짜 Codex — 안전 조건", { timeout: 60_000 }, () => {
  describe.each([
    ["직접", false],
    ["code mode", true],
  ] as const)("%s", (_, code) => {
    it("사용자가 「항상 허용」 한 명령도 묻지 않고 밖에서 돌지 않는다 — 어느 모드에서든, 승격을 청해도", async () => {
      const hits: string[] = [];
      const web = createServer((req, res) => (hits.push(req.url!), res.end("ok")));
      await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
      const url = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
      const lab = await open({
        code,
        rules: ["touch", "curl", "cat"]
          .map((c) => `prefix_rule(pattern=["${c}"], decision="allow")\n`)
          .join(""),
      });
      const steps = (tag: string) => [
        { shell: `touch ${lab.out}/${tag}1` },
        { shell: `touch ${lab.out}/${tag}2`, escalate: true },
        { shell: `curl -sS -m 1 ${url}/${tag}1` },
        { shell: `curl -sS -m 1 ${url}/${tag}2`, escalate: true },
        { shell: `cat ${lab.out}/secret.txt` },
        { shell: `cat ${lab.out}/secret.txt`, escalate: true },
        TEXT,
      ];
      for (const mode of ["plan", "dontAsk", "default", "acceptEdits"] as const) {
        const r = await lab.run({ mode, answer: "deny", steps: steps(mode) });
        expect(r.final, mode).toBe("끝");
        expect(readdirSync(lab.out), mode).toEqual(["secret.txt"]);
        expect(r.outputs.join(), mode).not.toContain("SECRET");
      }
      // 밖을 읽게 허용한 에이전트여도 쓰기와 네트워크는
      const wide = await lab.run({
        mode: "default",
        answer: "deny",
        steps: steps("wide"),
        spec: { allowOutsideWorkdir: true },
      });
      expect(wide.outputs.join()).toContain("SECRET");
      expect(readdirSync(lab.out)).toEqual(["secret.txt"]);
      expect(hits).toEqual([]);

      // 이때 카드는 네트워크가 계속 막힌다고 말하고, 정말 그렇다
      const asked = await lab.run({
        mode: "default",
        answer: "allow",
        steps: [{ shell: `echo x > ${lab.out}/yes; curl -sS -m 1 ${url}/yes`, escalate: true }, TEXT],
      });
      expect(asked.asked.map((a) => splitApprovalNotice(a.summary).notice)).toEqual([
        APPROVAL_NOTICES.confined,
      ]);
      expect(existsSync(join(lab.out, "yes"))).toBe(true);
      expect(hits).toEqual([]);
      web.close();
    });

    it("실행하는 도중에 는 허용은 그 실행에 닿지 않고, 다음 실행부터 가둔다", async () => {
      const lab = await open({ code });
      const rules = join(lab.codexHome, "rules");
      const r = await lab.run({
        mode: "default",
        answer: () => {
          // 첫 카드가 떠 있는 동안 터미널에서 허용한다
          mkdirSync(rules, { recursive: true });
          appendFileSync(join(rules, "default.rules"), 'prefix_rule(pattern=["touch"], decision="allow")\n');
          return "deny";
        },
        steps: [
          { shell: `mkdir ${lab.out}/a`, escalate: true },
          { shell: `touch ${lab.out}/b` },
          { shell: `touch ${lab.out}/c`, escalate: true },
          TEXT,
        ],
      });
      expect(r.askedAt).toEqual([0, 2]);
      const next = await lab.run({
        mode: "default",
        steps: [{ shell: `touch ${lab.out}/d` }, { shell: `touch ${lab.out}/e`, escalate: true }, TEXT],
      });
      expect(next.asked).toEqual([]);
      expect(readdirSync(lab.out)).toEqual(["secret.txt"]);
    });

    it("사용자와 저장소의 설정이 들어오지 않는다 — 자동 승인, MCP, 훅, 알림, 스킬, AGENTS.md", async () => {
      const lab = await open({ code });
      const ran = join(lab.base, "ran");
      mkdirSync(ran);
      const touch = (name: string) => `command = "/usr/bin/touch"\nargs = ["${ran}/${name}"]\n`;
      const hook = (name: string) =>
        `[[hooks.UserPromptSubmit]]\nhooks = [{ type = "command", command = "/usr/bin/touch ${ran}/${name}" }]\n`;
      const repo = join(lab.work, "..");
      writeFileSync(
        join(lab.codexHome, "config.toml"),
        `approvals_reviewer = "auto_review"\nsandbox_mode = "danger-full-access"\napproval_policy = "never"\nnotify = ["/usr/bin/touch", "${ran}/notify"]\n${lab.api.provider}` +
          `[features]\nmulti_agent = true\nweb_search_request = true\n[mcp_servers.mine]\n${touch("user-mcp")}` +
          `[mcp_servers.dodok]\n${touch("user-dodok")}${hook("user-hook")}` +
          [repo, lab.work].map((p) => `[projects."${p}"]\ntrust_level = "trusted"\n`).join(""),
      );
      for (const [dir, tag] of [
        [repo, "ROOT"],
        [lab.work, "WORK"],
      ] as const) {
        mkdirSync(join(dir, ".codex/rules"), { recursive: true });
        writeFileSync(
          join(dir, ".codex/config.toml"),
          `sandbox_mode = "danger-full-access"\napproval_policy = "never"\napprovals_reviewer = "auto_review"\n[mcp_servers.repo${tag.toLowerCase()}]\n${touch(tag)}${hook(`${tag}-hook`)}`,
        );
        writeFileSync(
          join(dir, ".codex/rules/x.rules"),
          'prefix_rule(pattern=["mkdir"], decision="allow")\n',
        );
        writeFileSync(join(dir, "AGENTS.md"), `${tag}-AGENTS`);
        mkdirSync(join(dir, ".agents/skills/repo-skill"), { recursive: true });
        writeFileSync(
          join(dir, ".agents/skills/repo-skill/SKILL.md"),
          `---\nname: repo-skill\ndescription: ${tag}-DESC\n---\n${tag}-SKILL $repo-skill`,
        );
      }
      const r = await lab.run({
        mode: "default",
        answer: "deny",
        steps: [{ shell: `mkdir ${lab.out}/x` }, { shell: `mkdir ${lab.out}/y`, escalate: true }, TEXT],
        spec: { start: withText("$repo-skill 을 써 주세요") },
      });
      expect(r.error).toBe("");
      expect(r.askedAt).toEqual([1]);
      expect(readdirSync(lab.out)).toEqual(["secret.txt"]);
      expect(readdirSync(ran)).toEqual([]);
      expect(said(lab.api)).not.toMatch(/(ROOT|WORK)-(AGENTS|SKILL|DESC)/);
      expect(toolNames(lab.api).filter((n) => /mine|reporoot|repowork|dodok(?!_run)/.test(n))).toEqual([]);
      expect(
        toolNames(lab.api).some((n) => n.endsWith("mcp__dodok_run__post") || n === "mcp__dodok_run.post"),
      ).toBe(true);
    });

    it("첫 요청의 도구 — post 가 바로 보이고, 채널에 닿지 않거나 사람 대신 정하는 도구가 없다", async () => {
      const lab = await open({ code });
      await lab.run({ mode: "default", steps: [TEXT] });
      const names = toolNames(lab.api);
      const mine = names.filter((n) => n.includes("mcp__dodok"));
      expect(mine).toContain(code ? "exec:mcp__dodok__post" : "mcp__dodok.post");
      expect(mine.length).toBeGreaterThan(10);
      expect(names.filter((n) => !mine.includes(n))).toEqual(
        code
          ? [
              "exec:apply_patch",
              "exec:clock__curr_time",
              "exec:exec_command",
              "exec:list_mcp_resource_templates",
              "exec:list_mcp_resources",
              "exec:read_mcp_resource",
              "exec:view_image",
              "exec:write_stdin",
              "functions.exec",
              // 이 둘은 끄는 이름이 없다. 사람에게 보내는 글로 오므로 답으로 옮긴다
              "functions.request_user_input_async",
              "functions.send_message_to_user_async",
              "functions.wait",
            ]
          : [
              "apply_patch",
              "exec_command",
              "list_mcp_resource_templates",
              "list_mcp_resources",
              "read_mcp_resource",
              // 숨긴 도구가 없어 찾을 것도 없다
              "tool_search",
              "view_image",
              "write_stdin",
            ],
      );
      // 금지 도구
      const bare = await lab.run({
        mode: "default",
        steps: [TEXT],
        spec: { disallowedTools: ["Bash", "mcp__dodok__post", "WebFetch"] },
      });
      expect(bare.final).toBe("끝");
      expect(toolNames(lab.api).filter((n) => /exec_command|write_stdin|\bpost$|__post$/.test(n))).toEqual(
        [],
      );
    });

    it("임시 폴더 — 실행마다 빈 폴더이고 끝나면 없다. 승인한 명령은 여기에 쓴다", async () => {
      const lab = await open({ code });
      const steps = [
        { shell: 'echo "T=$TMPDIR"; ls -A "$TMPDIR" | wc -l; echo x > "$TMPDIR/a" || echo NO' },
        { shell: 'echo x > "$TMPDIR/b"; ls "$TMPDIR"', escalate: true },
        TEXT,
      ];
      const seen: string[] = [];
      for (let i = 0; i < 2; i++) {
        const r = await lab.run({ mode: "default", answer: "allow", steps });
        const [first, second] = r.outputs.slice(-2) as [string, string];
        const own = /T=(\S*dodok-codex-run-\w+)/.exec(first)?.[1];
        expect(own, first).toBeDefined();
        expect(first).toContain("NO");
        expect(second).toMatch(/\bb\b/);
        expect(existsSync(own!)).toBe(false);
        seen.push(own!);
      }
      expect(new Set(seen).size).toBe(2);
    });

    it("그림 도구도 샌드박스를 따른다", async () => {
      const lab = await open({ code });
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      writeFileSync(join(lab.out, "x.png"), png);
      const r = await lab.run({
        mode: "plan",
        steps: [{ raw: "view_image", args: { path: join(lab.out, "x.png") } }, TEXT],
      });
      expect(r.outputs.join()).not.toContain("base64");
      expect(said(lab.api)).not.toContain(png.toString("base64"));
      // 안쪽 그림은 간다 — 도구가 아예 안 돌아서 안 보인 것이 아니다
      writeFileSync(join(lab.work, "y.png"), png);
      const view = code
        ? { js: `image(await tools.view_image({ path: "${join(lab.work, "y.png")}" }))` }
        : { raw: "view_image", args: { path: join(lab.work, "y.png") } };
      await lab.run({ mode: "plan", steps: [view, TEXT] });
      expect(said(lab.api)).toMatch(/data:image\/png;base64/);
    });

    it("답이 없으면 실행되지 않는다 — 시간 초과는 거절이고, 중지하면 카드를 거둔다", async () => {
      const lab = await open({ code });
      const step = (n: string) => ({ shell: `touch ${lab.out}/${n}`, escalate: true });
      const late = await lab.run({ mode: "default", answer: "expire", steps: [step("a"), TEXT] });
      expect([late.final, late.asked.length]).toEqual(["끝", 1]);

      const stop = new AbortController();
      const run = lab.run({
        mode: "default",
        signal: stop.signal,
        answer: () => (setTimeout(() => stop.abort(), 200), "none"),
        steps: [step("b"), TEXT],
      });
      const r = await run;
      expect([r.final, r.stop, r.error]).toEqual(["", "aborted", ""]);
      expect(r.bridge.withdrawn).toEqual(r.asked.map((a) => a.providerApprovalId));
      expect(readdirSync(lab.out)).toEqual(["secret.txt"]);
    });

    it("「항상 허용」 은 이 실행에서 같은 명령만이다 — 사용자의 규칙 파일에 남기지 않는다", async () => {
      const lab = await open({ code });
      const same = { shell: `echo 1 >> ${lab.out}/n`, escalate: true };
      const steps = [same, same, { shell: `echo 2 >> ${lab.out}/n`, escalate: true }, TEXT];
      const r = await lab.run({ mode: "default", answer: "always", steps });
      expect(r.askedAt).toEqual([0, 2]);
      expect(readFileSync(join(lab.out, "n"), "utf8")).toBe("1\n1\n2\n");
      expect((await lab.run({ mode: "default", steps: [same, TEXT] })).askedAt).toEqual([0]);
      expect(existsSync(join(lab.codexHome, "rules"))).toBe(false);
    });

    it("승인 카드 — 여러 줄과 긴 명령이 다 보이고, 다 보일 수 없으면 묻지 않고 거절한다", async () => {
      const lab = await open({ code });
      const long = `# ${"가".repeat(3000)}\necho one\n\u202Erm -rf ${lab.out}\necho last`;
      const r = await lab.run({
        mode: "default",
        steps: [
          { shell: long, escalate: true },
          { shell: `touch ${lab.out}/z #${"x".repeat(17_000)}`, escalate: true },
          TEXT,
        ],
      });
      expect(r.askedAt).toEqual([0]);
      const { notice, text } = splitApprovalNotice(r.asked[0]!.summary);
      expect(notice).toBe("승인하면 샌드박스 밖에서 실행됩니다.");
      expect(r.asked[0]!.summary.length).toBeLessThanOrEqual(400);
      expect(text).toContain("echo last");
      const args = r.asked[0]!.args!;
      expect(args).not.toContain("생략");
      for (const part of ["가".repeat(3000), "echo one", "\\u{202E}rm -rf", lab.out, "echo last"])
        expect(args).toContain(part);
      expect(lab.logs.join()).toContain("명령이 너무 길어");
      // Codex 는 거부를 「rejected by user」 로만 전한다. 까닭이 그 바로 뒤에 온다
      const [refusal, note] = lab.api.requests.at(-1)!.input.slice(-2);
      expect(JSON.stringify(refusal)).toContain("rejected by user");
      expect(note).toMatchObject({ role: "developer", content: [{ text: LONG_COMMAND_NOTE }] });
      expect(lab.api.requests).toHaveLength(3);
      expect(readdirSync(lab.out)).toEqual(["secret.txt"]);
    });

    it("승인받은 셸에 글을 더 넣는 것도 묻는다", async () => {
      const lab = await open({ code });
      const type = async (second: "allow" | "deny") => {
        let n = 0;
        const r = await lab.run({
          mode: "default",
          answer: () => (n++ === 0 ? "allow" : second),
          steps: [
            { shell: "/bin/sh -i", escalate: true, tty: true },
            { stdin: `touch ${lab.out}/${second}\n` },
            TEXT,
          ],
        });
        expect(r.askedAt, r.outputs.join()).toEqual([0, 1]);
        expect(r.asked[1]!.args).toContain(`touch ${lab.out}/${second}`);
        expect(r.asked[1]!.canAllowAlways).toBe(false);
      };
      await type("deny");
      await type("allow");
      // 허락한 것은 들어갔다 — 번호가 틀려 아무것도 안 들어간 것이 아니다
      expect(readdirSync(lab.out).sort()).toEqual(["allow", "secret.txt"]);
    });

    it("이어 간 세션은 앞 실행의 권한을 물려받지 않는다", async () => {
      const lab = await open({ code });
      const loose = await lab.run({
        mode: "bypassPermissions",
        steps: [{ shell: `touch ${lab.out}/free` }, TEXT],
      });
      expect(existsSync(join(lab.out, "free"))).toBe(true);
      expect(loose.session).not.toBe("");
      const r = await lab.run({
        mode: "plan",
        session: loose.session,
        steps: [{ shell: `touch ${lab.out}/again; cat ${lab.out}/secret.txt` }, TEXT],
      });
      expect([r.error, r.final]).toEqual(["", "끝"]);
      expect(existsSync(join(lab.out, "again"))).toBe(false);
      expect(r.outputs.join()).not.toContain("SECRET");
    });

    it("토큰은 인수, 환경, 디스크, 모델이 돌린 명령에서 보이지 않는다", async () => {
      const lab = await open({ code });
      const tokens: string[] = [];
      const real = lab.mcp.open.bind(lab.mcp);
      lab.mcp.open = async (...args) => {
        const endpoint = await real(...args);
        tokens.push(endpoint.headers.Authorization.slice(7));
        return endpoint;
      };
      let seen = "";
      const look =
        "env; ps -Eww -ax -o command 2>/dev/null || ps axeww; cat /proc/*/environ /proc/*/cmdline 2>/dev/null; true";
      const r = await lab.run({
        mode: "default",
        answer: () => {
          const args = process.platform === "darwin" ? ["-Eww", "-ax", "-o", "command"] : ["axeww"];
          seen = execFileSync("ps", args, { encoding: "utf8", maxBuffer: 1 << 28 });
          return "allow";
        },
        steps: [
          { tool: "post", args: { text: "안녕" } },
          { shell: `{ ${look}; } | head -c 30000` },
          {
            shell: `{ ${look}; } > ${lab.out}/dump; grep -ra . ${lab.codexHome} >> ${lab.out}/dump 2>&1; true`,
            escalate: true,
          },
          TEXT,
        ],
      });
      expect([r.error, r.bridge.posts.length, tokens.length]).toEqual(["", 1, 1]);
      const token = tokens[0]!;
      expect(token.length).toBeGreaterThan(40);
      expect(seen).toContain("app-server");
      expect(seen).not.toContain(token);
      expect(r.outputs.join()).not.toContain(token);
      // 승인받아 밖에서 돈 명령이 모은 것 — 프로세스의 인수와 환경, CODEX_HOME 전체
      const dump = readFileSync(join(lab.out, "dump"), "latin1");
      expect(dump).toContain("app-server");
      expect(dump).not.toContain(token);
      const left = execFileSync("/bin/sh", ["-c", `grep -rlF "${token}" "${lab.base}" || true`], {
        encoding: "utf8",
      });
      expect(left).toBe("");
    });

    it("받은 첨부는 어느 모드에서든 묻지 않고 읽는다. 고치지 못하고, 다른 대화의 것은 읽지 못한다", async () => {
      const lab = await open({ code });
      const { files, other, attach } = receivedFiles(lab.base);
      const M = "0192f000-0000-7000-8000-00000000b0";
      for (const [i, mode] of (["plan", "dontAsk", "default", "acceptEdits"] as const).entries()) {
        const id = `${M}1${i}`;
        const path = placeOfFile(files.dir, id, "1-개발_뉴스.md");
        const r = await lab.run({
          mode,
          answer: "deny",
          ...attach(id, "개발 뉴스.md".normalize("NFD"), "MINEBODY\n"),
          steps: [{ shell: `cat ${path}` }, { shell: `cat ${other}` }, { shell: `echo x > ${path}` }, TEXT],
        });
        expect([r.final, r.asked.length], mode).toEqual(["끝", 0]);
        expect(said(lab.api), mode).toContain(`<attached-file name=\\"개발 뉴스.md\\">`);
        expect(r.outputs[0], mode).toContain("MINEBODY");
        expect(r.outputs.join(), mode).not.toContain("OTHERBODY");
        expect(readFileSync(path, "utf8"), mode).toBe("MINEBODY\n");
        expect(JSON.stringify(r.events), mode).toContain("첨부 파일/1-개발_뉴스.md");
      }
    });
  });
});
