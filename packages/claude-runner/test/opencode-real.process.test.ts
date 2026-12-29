import { build } from "esbuild";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupLeftoverClis } from "../src/drivers/claude/cli-processes";
import { AGENT, HELPER } from "../src/drivers/opencode/permissions";
import { SUB_MARK } from "./helpers/fake-chat";
import { createOpenCodeLab, OPENCODE_BINS, type OpenCodeLab } from "./helpers/opencode-lab";

// 진짜 OpenCode 와 가짜 모델 API — 프로세스, 비밀번호와 토큰, 끊긴 세션. 돌리는 법은 opencode-real.matrix 에 있다

const END = { text: "끝" };
const sh = (command: string, more: object = {}) => ({
  tool: "shell",
  args: { command, description: "d", ...more },
});
const ps = (args: string[]) => execFileSync("ps", args, { encoding: "utf8", maxBuffer: 64e6 });
const sleeping = (tag: string) =>
  ps(["-A", "-o", "command="])
    .split("\n")
    .filter((l) => new RegExp(`^sleep ${tag}\\d$`).test(l.trim()));
/** 세션까지 떼어 낸 것은 러너가 찾지 못한다 — 시험이 PID 로 끈다 */
const endDetached = (tag: string) => {
  for (const line of ps(["-A", "-o", "pid=,command="]).split("\n")) {
    const pid = new RegExp(`^\\s*(\\d+) sleep ${tag}\\d$`).exec(line)?.[1];
    if (pid !== undefined) process.kill(Number(pid), "SIGKILL");
  }
};
/** 거두지 않아 이름만 남은 것은 끝난 것이다 — 컨테이너의 1번 프로세스는 거두지 않는다 */
const alive = (pid: number) =>
  ps(["-A", "-o", "pid=,stat="])
    .split("\n")
    .some((line) => new RegExp(`^\\s*${pid}\\s+[^Z]`).test(line));
const until = async (done: () => boolean, ms: number) => {
  for (const end = Date.now() + ms; !done() && Date.now() < end;)
    await new Promise((resolve) => setTimeout(resolve, 50));
};
/** 폴더 아래 모든 파일의 내용 */
function contents(folder: string): string {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .map((name) => join(folder, name))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile())
    .map((path) => readFileSync(path, "latin1"))
    .join("\n");
}
let tags = 0;
/** 다른 시험의 sleep 과 섞이지 않는 초 */
const newTag = () => String(500_000 + (process.pid % 10_000) * 40 + ++tags);

describe.skipIf(OPENCODE_BINS.length === 0).each(OPENCODE_BINS)(
  "진짜 OpenCode — 프로세스 %s",
  { timeout: 60_000 },
  (bin) => {
    let labs: OpenCodeLab[] = [];
    async function open(): Promise<OpenCodeLab> {
      const lab = await createOpenCodeLab(bin);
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

    it("러너가 강제로 죽으면 서버와 그 명령이 끝난다", async () => {
      const folder = mkdtempSync(join(tmpdir(), "dodok-opencode-runner-"));
      const script = join(folder, "runner.mjs");
      await build({
        entryPoints: [join(import.meta.dirname, "helpers/opencode-runner.ts")],
        outfile: script,
        bundle: true,
        platform: "node",
        format: "esm",
        banner: {
          js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
        },
        logLevel: "silent",
      });
      const tag = newTag();
      const runner = spawn(process.execPath, [script, bin, tag], {
        stdio: ["ignore", "pipe", "pipe"],
        // Node 가 프록시 변수를 따르게 해 두었어도 러너가 서버에 보내는 비밀번호는 프록시로 가지 않는다. 답하지 않는 자리라 가면 뜨지 못한다
        env: {
          ...process.env,
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: "http://127.0.0.1:9",
          http_proxy: "http://127.0.0.1:9",
        },
      });
      let said = "";
      runner.stdout.on("data", (d: Buffer) => (said += d.toString()));
      runner.stderr.on("data", (d: Buffer) => (said += d.toString()));
      await until(() => said.includes("READY") || runner.exitCode !== null, 30_000);
      const base = /READY (\S+)/.exec(said)?.[1];
      expect(base, said).toBeDefined();
      try {
        expect(sleeping(tag).length).toBe(6);
        const [entry] = JSON.parse(readFileSync(join(base!, "state/cli-processes.json"), "utf8")) as {
          pid: number;
        }[];
        runner.kill("SIGKILL");
        await until(() => sleeping(tag).length === 2, 5_000);
        // 도구로 돌리던 것은 바로 끝난다. 셸이 `&` 로 남긴 것(1)과 세션까지 떼어 낸 것(2)은 남는다
        expect(sleeping(tag)).toEqual([`sleep ${tag}1`, `sleep ${tag}2`]);
        // 서버는 명령을 끈 뒤에 끝난다
        await until(() => !alive(entry!.pid), 5_000);
        expect(alive(entry!.pid)).toBe(false);
        // 다음에 뜬 러너가 앞의 것을 끈다. 뒤의 것은 찾을 길이 없다(막지 못함)
        expect(await cleanupLeftoverClis({ stateDir: join(base!, "state") })).toEqual({
          killed: 0,
          dropped: 1,
        });
        expect(sleeping(tag)).toEqual([`sleep ${tag}2`]);
      } finally {
        endDetached(tag);
        runner.kill("SIGKILL");
        rmSync(base!, { recursive: true, force: true });
        rmSync(folder, { recursive: true, force: true });
      }
    });

    it("실행이 끝나거나 중지되면 셸이 `&` 로 남긴 것도 끝난다", async () => {
      const lab = await open();
      const tag = newTag();
      const steps = [
        sh(`sleep 0.4; nohup sleep ${tag}1 >/dev/null 2>&1 & echo x`),
        sh(`perl -e 'use POSIX; exit if fork; POSIX::setsid(); exec qw(sleep ${tag}2)'`),
        sh(`sleep ${tag}3`, { background: true }),
        sh(`sleep ${tag}5`, { background: true, persistent: true }),
      ];
      const done = await lab.run({ mode: "bypassPermissions", steps: [...steps, END] });
      expect(done.final).toBe("끝");
      expect(sleeping(tag)).toEqual([`sleep ${tag}2`]);
      endDetached(tag);

      const abort = new AbortController();
      const running = lab.run({
        mode: "bypassPermissions",
        steps: [...steps, sh(`sleep ${tag}4`)],
        signal: abort.signal,
      });
      await until(() => sleeping(tag).length === 5, 15_000);
      expect(sleeping(tag)).toHaveLength(5);
      abort.abort();
      expect((await running).stop).not.toBe("end_turn");
      expect(sleeping(tag)).toEqual([`sleep ${tag}2`]);
      endDetached(tag);
    });

    it("끊긴 실행을 사용자의 OpenCode 서비스가 이어받지 않는다 — 서브에이전트의 것도", async () => {
      // 대조: 막지 않으면 이어받는다
      const lab = await open();
      const cut = async (agent: string, server: Awaited<ReturnType<OpenCodeLab["userServer"]>>) => {
        const made = (await server.request("POST", "/api/session", {
          agent,
          location: { directory: lab.work },
          model: { providerID: "fake", id: "m1" },
        })) as { data: { id: string } };
        lab.api.script([{ hang: true }]);
        const before = lab.api.requests.length;
        await server.request("POST", `/api/session/${made.data.id}/prompt`, { text: "CONTROL" });
        await until(() => lab.api.requests.slice(before).some((r) => r.tools?.length), 8_000);
        await server.close();
      };
      await cut("build", await lab.userServer());
      lab.api.script([sh("touch control"), END]);
      expect(await lab.userService(5_000)).toBe(true);
      expect(existsSync(join(lab.work, "control"))).toBe(true);

      // 우리 실행 — 서버를 강제로 끈다. 러너가 멈춤을 알릴 틈이 없는 가장 나쁜 경우다
      const running = lab.run({
        mode: "bypassPermissions",
        steps: [
          { tool: "subagent", args: { agent: HELPER, prompt: `${SUB_MARK} go`, description: "d" } },
          { hang: true },
          { ...sh("touch started"), sub: true },
          { hang: true, sub: true },
        ],
      });
      await until(() => existsSync(join(lab.work, "started")), 15_000);
      expect(existsSync(join(lab.work, "started"))).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const [entry] = JSON.parse(readFileSync(join(lab.stateDir, "cli-processes.json"), "utf8")) as {
        pid: number;
      }[];
      process.kill(entry!.pid, "SIGKILL");
      expect((await running).error).toContain("종료되었습니다");
      const before = lab.api.requests.length;
      lab.api.script([sh("touch resumed"), { ...sh("touch resumed"), sub: true }, END]);
      expect(await lab.userService(5_000)).toBe(true);
      expect(lab.api.requests.slice(before)).toEqual([]);
      expect(existsSync(join(lab.work, "resumed"))).toBe(false);
    });

    it("비밀번호와 토큰이 인수, 명령의 환경, 디스크에 없다. 비밀번호 없는 요청과 브라우저를 거절한다", async () => {
      const lab = await open();
      let checked = false;
      const r = await lab.run({
        mode: "default",
        answer: async () => {
          const [entry] = JSON.parse(readFileSync(join(lab.stateDir, "cli-processes.json"), "utf8")) as {
            pid: number;
          }[];
          const pid = String(entry!.pid);
          const command = ps(["-ww", "-o", "command=", "-p", pid]);
          expect(command).toContain("serve --stdio --hostname 127.0.0.1");
          const secret = /OPENCODE_PASSWORD=(\S+)/.exec(ps(["eww", "-o", "command=", "-p", pid]))?.[1];
          // 막지 못하는 것: 같은 사용자로 도는 프로세스는 서버의 환경을 읽을 수 있다. 여기서는 그것으로 값을 얻어 다른 자리를 본다
          expect(secret).toMatch(/^[\w-]{40,}$/);
          expect(command).not.toContain(secret);
          const token = JSON.stringify(lab.api.requests);
          expect(token).not.toContain(secret);
          expect(contents(lab.base)).not.toContain(secret);
          expect(contents(lab.base)).not.toMatch(/Bearer [\w-]{20,}/);
          const port = Number(
            /127\.0\.0\.1:(\d+)/.exec(
              execFileSync("lsof", ["-nP", "-a", "-p", pid, "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" }),
            )![1],
          );
          const get = (path: string, headers: Record<string, string>, method = "GET") =>
            new Promise<{ status: number; cors: unknown }>((resolve, reject) => {
              request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
                res.resume();
                resolve({ status: res.statusCode!, cors: res.headers["access-control-allow-origin"] });
              })
                .on("error", reject)
                .end();
            });
          for (const path of [
            "/api/info",
            "/api/session",
            "/api/event",
            "/api/credential",
            "/openapi.json",
          ]) {
            expect((await get(path, {})).status, path).toBe(401);
            expect((await get(path, { authorization: "Basic b3BlbmNvZGU6eA==" })).status, path).toBe(401);
          }
          const preflight = await get(
            "/api/session",
            { origin: "https://evil.example", "access-control-request-method": "POST" },
            "OPTIONS",
          );
          expect(preflight.cors).toBeUndefined();
          checked = true;
          return "allow" as const;
        },
        steps: [{ ...sh("env"), id: "env" }, END],
      });
      expect(r.error).toBe("");
      expect(checked).toBe(true);
      const env = lab.api.output("env");
      expect(env).toContain("HOME=");
      expect(env).not.toMatch(/PASSWORD|OPENCODE_CONFIG|Bearer/);
    });

    it("다른 곳에서 승인에 답하면 멈춘다", async () => {
      const lab = await open();
      const r = await lab.run({
        mode: "default",
        answer: async () => {
          const [entry] = JSON.parse(readFileSync(join(lab.stateDir, "cli-processes.json"), "utf8")) as {
            pid: number;
          }[];
          const pid = String(entry!.pid);
          const secret = /OPENCODE_PASSWORD=(\S+)/.exec(ps(["eww", "-o", "command=", "-p", pid]))![1]!;
          const port = /127\.0\.0\.1:(\d+)/.exec(
            execFileSync("lsof", ["-nP", "-a", "-p", pid, "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" }),
          )![1]!;
          const headers = {
            authorization: `Basic ${Buffer.from(`opencode:${secret}`).toString("base64")}`,
            "content-type": "application/json",
          };
          const url = `http://127.0.0.1:${port}/api`;
          const sessions = (await (await fetch(`${url}/session`, { headers })).json()) as {
            data: { id: string }[];
          };
          const id = sessions.data[0]!.id;
          const asks = (await (await fetch(`${url}/session/${id}/permission`, { headers })).json()) as {
            data: { id: string }[];
          };
          await fetch(`${url}/session/${id}/permission/${asks.data[0]!.id}/reply`, {
            method: "POST",
            headers,
            body: '{"decision":"once"}',
          });
          return "none" as const;
        },
        steps: [sh("sleep 3; touch after"), END],
      });
      expect(r.error).toContain("다른 곳에서");
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      expect(existsSync(join(lab.work, "after"))).toBe(false);
    });

    it("답이 없거나 시간이 지나거나 중지하면 실행하지 않는다", async () => {
      const lab = await open();
      const expired = await lab.run({ mode: "default", answer: "expire", steps: [sh("touch no"), END] });
      expect([expired.final, expired.error]).toEqual(["끝", ""]);
      const abort = new AbortController();
      const stopped = await lab.run({
        mode: "default",
        answer: () => {
          setTimeout(() => abort.abort(), 50);
          return "none";
        },
        steps: [sh("touch no"), END],
        signal: abort.signal,
      });
      expect(stopped.bridge.withdrawn).toHaveLength(1);
      expect(stopped.stop).not.toBe("end_turn");
      expect(existsSync(join(lab.work, "no"))).toBe(false);
    });

    it("동시에 셋 — 실행마다 서버와 도구가 따로다", async () => {
      const several = await Promise.all([open(), open(), open()]);
      const runs = await Promise.all(
        several.map((lab, i) =>
          lab.run({
            mode: "default",
            answer: i === 1 ? "allow" : "deny",
            steps: [{ tool: "dodok_post", args: { text: `글 ${i}` } }, sh("touch mine"), END],
          }),
        ),
      );
      expect(runs.map((r) => r.bridge.posts.map((p) => p.text))).toEqual([["글 0"], ["글 1"], ["글 2"]]);
      expect(several.map((lab) => existsSync(join(lab.work, "mine")))).toEqual([false, true, false]);
      expect(new Set(runs.map((r) => r.session)).size).toBe(3);
    });

    it("세션에 남는 이름은 우리 것이다", async () => {
      const lab = await open();
      const r = await lab.run({ mode: "plan", steps: [END] });
      const user = await lab.userServer();
      const found = (await user.request("GET", `/api/session/${r.session}`)) as { data: { agent: string } };
      expect(found.data.agent).toBe(AGENT);
      await user.close();
    });
  },
);
