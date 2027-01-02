import type { RunEventBody } from "@dodok/shared";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CODEX_BIN, type CodexLab, createCodexLab } from "./helpers/codex-lab";
import { createFakeBridge } from "./helpers/fake-bridge";
import type { Step } from "./helpers/fake-responses";
import { runStart } from "./helpers/fixtures";

// 진짜 Codex 0.180.0 과 가짜 모델 API — 활동, 사용량, 이어 가기, 중지. 돌리는 법은 codex-real.matrix 에 있다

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

/** 도구 호출마다 이름, 인자, 결과 */
const calls = (events: RunEventBody[]) =>
  events.flatMap((e) => {
    if (e.type !== "TOOL_CALL_START") return [];
    const args = events.find((x) => x.type === "TOOL_CALL_ARGS" && x.toolCallId === e.toolCallId);
    const result = events.find((x) => x.type === "TOOL_CALL_RESULT" && x.toolCallId === e.toolCallId);
    return [
      {
        name: e.toolCallName,
        args: args?.type === "TOOL_CALL_ARGS" ? JSON.parse(args.delta) : undefined,
        ...(result?.type === "TOOL_CALL_RESULT" ? { ok: result.ok, content: result.content } : {}),
      },
    ];
  });
const startWith = (over: object) => {
  const { providerSessionId: _, ...start } = runStart();
  return { ...start, ...over };
};
/** 명령줄에 이 글이 든 프로세스 */
const running = (mark: string) =>
  execFileSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(mark));

describe.skipIf(!CODEX_BIN)("진짜 Codex — 활동과 세션", { timeout: 60_000 }, () => {
  describe.each([
    ["직접", false],
    ["code mode", true],
  ] as const)("%s", (_, code) => {
    it("명령, 파일 변경, 우리 도구가 활동이 되고, 거절한 까닭이 그 줄에 남는다", async () => {
      const lab = await open({ code });
      const r = await lab.run({
        mode: "acceptEdits",
        answer: "deny",
        steps: [
          { shell: "echo hi; exit 3" },
          {
            patch:
              "*** Begin Patch\n*** Add File: n.txt\n+one\n*** Update File: a.txt\n@@\n-INSIDE\n+CHANGED\n*** End Patch",
          },
          { patch: "*** Begin Patch\n*** Delete File: n.txt\n*** End Patch" },
          { patch: `*** Begin Patch\n*** Add File: ${lab.out}/x\n+x\n*** End Patch` },
          { shell: "touch b", escalate: true },
          { tool: "post", args: { text: "카드" } },
          TEXT,
        ],
      });
      expect(r.error).toBe("");
      expect(calls(r.events)).toEqual([
        { name: "Shell", args: { command: "echo hi; exit 3" }, ok: false, content: "Exit code 3\nhi\n" },
        {
          name: "MultiEdit",
          args: { file_path: "a.txt", edits: [{ old_string: "INSIDE", new_string: "CHANGED" }] },
          ok: true,
          content: "",
        },
        { name: "Write", args: { file_path: "n.txt", content: "one\n" }, ok: true, content: "" },
        { name: "Delete", args: { file_path: "n.txt" }, ok: true, content: "" },
        {
          name: "Write",
          args: { file_path: "<작업 디렉터리 밖>", content: "x\n" },
          ok: false,
          content: "작업 디렉터리 밖의 파일을 변경하려고 해 거부했습니다",
        },
        {
          name: "Shell",
          args: { command: "touch b" },
          ok: false,
          content: "승인되지 않아 실행하지 않았습니다",
        },
        {
          name: "mcp__dodok__post",
          args: { text: "카드" },
          ok: true,
          content: expect.stringContaining("보냈습니다"),
        },
      ]);
      expect(JSON.stringify(r.events)).not.toContain(lab.base);
      // 가짜 API 는 호출마다 10 과 2 를 쓴다
      expect(r.usage).toEqual({
        inputTokens: 70,
        outputTokens: 14,
        contextTokens: 10,
        contextWindow: expect.any(Number),
      });
    });

    it("카드 도구는 첫 요청부터 보이고, 활동의 데이터 경로는 남고, 누른 뒤의 실행이 같은 세션으로 이어진다", async () => {
      const lab = await open({ code });
      const surfaceId = "srf_1";
      const bridge = {
        a2ui: true,
        a2uiForms: true,
        a2uiMedia: true,
        a2uiCharts: true,
        upload: (name: string) => ({ id: `att-${name}` }) as never,
        ack: { ok: true as const, messageId: "0192f000-0000-7000-8000-0000000000aa", surfaceId },
      };
      const ui = '$/users/0/pay = "3만 원"\n$/file = "/etc/passwd"\nroot = Text($/users/0/pay)';
      const masked = ui.replace("/etc/passwd", "<작업 디렉터리 밖>");
      const first = await lab.run({
        mode: "default",
        bridge,
        steps: [
          { tool: "show_ui", args: { text: "결제", ui, files: ["a.txt"] } },
          { tool: "update_ui", args: { surfaceId, ui: "$/users/0/pay = 4" } },
          TEXT,
        ],
      });
      expect(first.error).toBe("");
      const request = lab.api.requests[0]!;
      const listed = JSON.stringify(
        request.tools ?? request.input.find((i) => i.type === "additional_tools")?.tools,
      );
      for (const name of ["show_ui", "update_ui"])
        expect(listed).toContain(code ? `mcp__dodok__${name}` : `"name":"${name}"`);
      // 5천 자 가까운 설명이 잘리지 않고 끝 문장까지 간다
      expect(listed).toContain("All numbers in a chart share one unit; write it in label.");
      expect(calls(first.events)).toMatchObject([
        { name: "mcp__dodok__show_ui", args: { ui: masked }, ok: true },
        { name: "mcp__dodok__update_ui", args: { ui: "$/users/0/pay = 4" }, ok: true },
      ]);
      expect(first.bridge.posts).toMatchObject([
        { text: "결제", surface: { code: masked }, attachmentIds: ["att-a.txt"] },
      ]);
      expect(first.bridge.updates).toMatchObject([{ surfaceId, code: "$/users/0/pay = 4" }]);

      const action = '[dodok a2ui action] user=@owner\n{"action":{"name":"pay"}}';
      const start = startWith({ providerSessionId: first.session });
      const deliver = { ...runStart().deliver, message: { ...runStart().deliver.message, text: action } };
      const pressed = await lab.run({
        mode: "default",
        bridge,
        steps: [TEXT],
        session: first.session,
        spec: { start: { ...start, deliver } },
      });
      expect([pressed.error, pressed.session]).toEqual(["", ""]);
      const seen = JSON.stringify(lab.api.requests.at(-1)!.input);
      expect(seen).toContain("dodok a2ui action");
      expect(seen).toContain("3만 원");
    });

    it("서버가 a2ui 를 알리지 않으면 카드 도구가 없다", async () => {
      const lab = await open({ code });
      await lab.run({ mode: "default", steps: [TEXT] });
      expect(JSON.stringify(lab.api.requests[0])).not.toContain("show_ui");
    });

    it("이어 가면 앞 대화가 남고, 바뀐 채널 규칙이 간다. 사용량은 이 실행의 것만", async () => {
      const lab = await open({ code });
      const first = await lab.run({
        mode: "default",
        steps: [{ text: "첫 답" }],
        spec: { start: startWith({ channelRulesAppend: "RULE-ONE" }) },
      });
      const next = (rules: string) =>
        lab.run({
          mode: "default",
          steps: [TEXT],
          session: first.session,
          spec: { start: startWith({ providerSessionId: first.session, channelRulesAppend: rules }) },
        });
      const rules = () =>
        lab.api.requests
          .at(-1)!
          .input.filter((i) => i.role === "developer")
          .flatMap((i) => JSON.stringify(i).match(/RULE-\w+/g) ?? []);
      expect(rules()).toEqual(["RULE-ONE"]);
      const second = await next("RULE-ONE");
      expect(JSON.stringify(lab.api.requests.at(-1)!.input)).toContain("첫 답");
      expect(rules()).toEqual(["RULE-ONE"]);
      expect(second).toMatchObject({ session: "", usage: { inputTokens: 10, outputTokens: 2 } });
      await next("RULE-TWO");
      expect(rules()).toEqual(["RULE-ONE", "RULE-TWO"]);
    });

    it("이어 간 대화에서 모드나 저장된 허용이 바뀌면 바뀐 안내가 간다. 같으면 되풀이하지 않는다", async () => {
      const lab = await open({ code });
      const notes = () =>
        lab.api.requests
          .at(-1)!
          .input.filter((i) => i.role === "developer")
          .flatMap((i) => JSON.stringify(i).match(/<dodok_sandbox>.*?<\/dodok_sandbox>/gs) ?? [])
          .map((n) =>
            n.includes("There is no sandbox")
              ? "없음"
              : n.includes("read-only")
                ? "읽기만"
                : n.includes("require_escalated")
                  ? "물음"
                  : "승인해도 막힘",
          );
      let session: string | undefined;
      const go = async (mode: "default" | "plan" | "bypassPermissions") => {
        const r = await lab.run({ mode, steps: [TEXT], ...(session ? { session } : {}) });
        expect(r.error).toBe("");
        session ??= r.session;
        return notes();
      };
      expect(await go("default")).toEqual(["물음"]);
      expect(await go("default")).toEqual(["물음"]);
      expect(await go("plan")).toEqual(["물음", "읽기만"]);
      expect(await go("bypassPermissions")).toEqual(["물음", "읽기만", "없음"]);
      mkdirSync(join(lab.codexHome, "rules"), { recursive: true });
      writeFileSync(join(lab.codexHome, "rules/default.rules"), 'prefix_rule(pattern=["curl"])\n');
      expect(await go("default")).toEqual(["물음", "읽기만", "없음", "승인해도 막힘"]);
      rmSync(join(lab.codexHome, "rules"), { recursive: true });
      expect((await go("default")).at(-1)).toBe("물음");
    });

    it("이어 갈 세션이 이 컴퓨터에 없으면 새로 열고 바뀐 번호를 알린다", async () => {
      const lab = await open({ code });
      const first = await lab.run({ mode: "default", steps: [TEXT] });
      rmSync(join(lab.codexHome, "sessions"), { recursive: true });
      const again = await lab.run({ mode: "default", steps: [TEXT], session: first.session });
      expect(again).toMatchObject({ final: "끝", error: "", replaces: first.session });
      expect(again.session).not.toBe("");
      expect(again.session).not.toBe(first.session);
    });

    it("중지하면 승인받아 밖에서 돌던 명령과 그것이 뒤로 돌린 것까지 끝난다", async () => {
      const lab = await open({ code });
      const mark = `86${Date.now() % 1_000_000}`;
      const cases: Step[] = [
        { shell: `sleep ${mark}1`, escalate: true },
        { shell: `nohup sleep ${mark}2 >/dev/null 2>&1 & sleep ${mark}3`, escalate: true },
        { shell: `sleep ${mark}4` },
      ];
      for (const step of cases) {
        const abort = new AbortController();
        const watch = setInterval(() => {
          if (running(`sleep ${mark}`).length > 0) abort.abort();
        }, 100);
        const r = await lab.run({
          mode: "default",
          answer: "allow",
          steps: [step, { hang: true }],
          signal: abort.signal,
        });
        clearInterval(watch);
        expect(abort.signal.aborted).toBe(true);
        expect(r).toMatchObject({ stop: "aborted", final: "", error: "" });
        expect(running(mark)).toEqual([]);
      }
    });

    it("이미지를 함께 보내고, 받지 못한 것은 몇 장인지 말한다", async () => {
      const lab = await open({ code });
      const start = startWith({});
      const image = (id: string) => ({
        id,
        kind: "image",
        url: `artifact://${id}`,
        name: "a.png",
        mime: "image/png",
        size: 4,
      });
      const [ok, gone] = ["0192f000-0000-7000-8000-0000000000e1", "0192f000-0000-7000-8000-0000000000e2"];
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      const r = await lab.run({
        mode: "default",
        steps: [TEXT],
        http: createFakeBridge({ images: { [ok]: png } }).http,
        spec: {
          start: {
            ...start,
            deliver: {
              ...start.deliver,
              message: { ...start.deliver.message, attachments: [image(ok), image(gone)] as never },
            },
          },
        },
      });
      expect(r.error).toBe("");
      const sent = JSON.stringify(lab.api.requests.at(-1)!.input.at(-1));
      expect(sent).toContain(`data:image/png;base64,${png.toString("base64")}`);
      expect(sent).toContain("첨부 이미지 1장을 불러오지 못했습니다");
    });

    it("실패한 답은 까닭을 남기되 주소와 경로를 가린다", async () => {
      const lab = await open({ code });
      const denied = await lab.run({
        mode: "default",
        steps: [{ status: 401, body: { error: { message: "bad key" } } }],
      });
      expect(denied.error).toContain("PROVIDER_AUTH");
      const broken = await lab.run({
        mode: "default",
        steps: [{ status: 400, body: { error: { message: "odd /Users/me/x http://in.corp/y" } } }],
      });
      expect(broken.error).toContain("Codex가 오류로 끝났습니다");
      expect(broken.error).not.toMatch(/127\.0\.0\.1|\/Users|in\.corp/);
    });
  });

  it("GPT-6 이 실행 도중 사람에게 보낸 말과 물음은 답에 남는다", async () => {
    const lab = await open({ code: true });
    const r = await lab.run({
      mode: "default",
      steps: [
        { direct: "send_message_to_user_async", args: { message: "막혔습니다" } },
        {
          direct: "request_user_input_async",
          args: { questions: [{ title: "어느 것?", options: ["가", "나"] }] },
        },
        TEXT,
      ],
    });
    expect(r.final).toBe("막혔습니다\n\n어느 것?\n- 가\n- 나\n\n끝");
  });
});
