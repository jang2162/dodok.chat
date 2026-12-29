import type { RunEventBody } from "@dodok/shared";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HELPER } from "../src/drivers/opencode/permissions";
import { type ChatStep, SUB_MARK } from "./helpers/fake-chat";
import { runStart } from "./helpers/fixtures";
import { createOpenCodeLab, OPENCODE_BINS, type OpenCodeLab } from "./helpers/opencode-lab";

// 진짜 OpenCode 와 가짜 모델 API — 활동, 사용량, 서브에이전트, 이미지, 모델 목록. 돌리는 법은 opencode-real.matrix 에 있다

const END = { text: "끝" };
const sh = (command: string, more: object = {}) => ({
  tool: "shell",
  args: { command, description: "d", ...more },
});
type Tool = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  content?: string;
  ok?: boolean;
  sub?: string;
};
/** 도구 호출마다 한 줄로 */
function toolsOf(events: RunEventBody[]): Tool[] {
  const out: Tool[] = [];
  for (const e of events) {
    if (e.type === "TOOL_CALL_START")
      out.push({
        id: e.toolCallId,
        name: e.toolCallName,
        args: {},
        ...(e.subagentRunId ? { sub: e.subagentRunId } : {}),
      });
    const at = "toolCallId" in e ? out.find((t) => t.id === e.toolCallId) : undefined;
    if (at && e.type === "TOOL_CALL_ARGS") at.args = JSON.parse(e.delta) as Record<string, unknown>;
    if (at && e.type === "TOOL_CALL_RESULT") Object.assign(at, { content: e.content, ok: e.ok });
  }
  return out;
}
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe.skipIf(OPENCODE_BINS.length === 0).each(OPENCODE_BINS)(
  "진짜 OpenCode — 활동 %s",
  { timeout: 60_000 },
  (bin) => {
    let labs: OpenCodeLab[] = [];
    async function open(o: Parameters<typeof createOpenCodeLab>[1] = {}): Promise<OpenCodeLab> {
      const lab = await createOpenCodeLab(bin, o);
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

    it("도구 호출이 화면이 아는 이름과 인자로 오고, 결과와 실패의 까닭이 붙는다", async () => {
      const lab = await open();
      const steps: ChatStep[] = [
        { tool: "read", args: { path: "a.txt" }, id: "read" },
        { tool: "write", args: { path: "n.txt", content: "1\n" }, id: "write" },
        { tool: "edit", args: { path: "n.txt", oldString: "1", newString: "2" }, id: "edit" },
        { tool: "grep", args: { pattern: "INSIDE" }, id: "grep" },
        { ...sh("echo hi; exit 3"), id: "fail" },
        { ...sh("cat link/secret.txt"), id: "denied" },
        { tool: "read", args: { path: "link/secret.txt" }, id: "outside" },
        { tool: "dodok_post", args: { text: "글" }, id: "post" },
        { reasoning: "생각", text: "읽었습니다" },
      ];
      const r = await lab.run({
        mode: "acceptEdits",
        answer: (a) => (a.toolCallId === "fail" ? "allow" : "deny"),
        steps,
      });
      expect([r.error, r.final]).toEqual(["", "읽었습니다"]);
      const tools = Object.fromEntries(toolsOf(r.events).map((t) => [t.id, t]));
      expect(tools.read).toMatchObject({ name: "Read", args: { file_path: "a.txt" }, ok: true });
      expect(tools.read!.content).toContain("INSIDE");
      expect(tools.write).toMatchObject({
        name: "Write",
        args: { file_path: "n.txt", content: "1\n" },
        ok: true,
      });
      expect(tools.edit).toMatchObject({
        name: "Edit",
        args: { file_path: "n.txt", old_string: "1", new_string: "2" },
        ok: true,
      });
      expect(tools.grep).toMatchObject({ name: "Grep", args: { pattern: "INSIDE" }, ok: true });
      // 이 컴퓨터의 경로는 나가지 않는다
      expect(JSON.stringify(r.events)).not.toContain(lab.base);
      expect(tools.fail).toMatchObject({ name: "Shell", ok: false, content: "Exit code 3\nhi\n" });
      expect(tools.denied).toMatchObject({ ok: false, content: "승인되지 않아 실행하지 않았습니다" });
      expect(tools.outside).toMatchObject({
        ok: false,
        content: "작업 디렉터리 밖을 읽으려고 해 거절했습니다",
      });
      expect(tools.post).toMatchObject({ name: "mcp__dodok__post", ok: true });
      expect(r.askedIds).toEqual(["fail", "denied"]);
      const kinds = r.events.map((e) => e.type);
      expect(kinds.filter((t) => t.endsWith("_CONTENT"))).toEqual([
        "REASONING_MESSAGE_CONTENT",
        "TEXT_MESSAGE_CONTENT",
      ]);
      expect(r.usage).toEqual({
        inputTokens: 100 * steps.length,
        outputTokens: 20 * steps.length,
        contextTokens: 100,
        contextWindow: 200_000,
      });
    });

    it("patch 는 파일마다 한 줄이다", async () => {
      const lab = await open();
      const patchText = `*** Begin Patch\n*** Add File: p1\n+x\n*** Update File: a.txt\n@@\n-INSIDE\n+OUT\n*** End Patch`;
      const r = await lab.run({
        mode: "acceptEdits",
        steps: [{ tool: "patch", args: { patchText }, id: "p" }, END],
        spec: { model: "fake/gpt-5.5" },
      });
      expect(toolsOf(r.events)).toMatchObject([
        { id: "p", name: "Write", args: { file_path: "p1", content: "x" }, ok: true },
        {
          id: "p:1",
          name: "MultiEdit",
          args: { file_path: "a.txt", edits: [{ old_string: "INSIDE", new_string: "OUT" }] },
          ok: true,
        },
      ]);
    });

    it("맡긴 일이 끝나고 그 결과를 읽은 답까지 기다린다. 안의 활동은 그 서브에이전트의 것이다", async () => {
      const lab = await open();
      const steps: ChatStep[] = [
        {
          tool: "subagent",
          args: { agent: HELPER, prompt: `${SUB_MARK} go`, description: "세기" },
          id: "spawn",
        },
        { text: "맡겼습니다" },
        { text: "다 셌습니다" },
        { ...sh("sleep 1; echo counted > counted"), sub: true, id: "inner" },
        { text: "셋입니다", sub: true },
      ];
      const r = await lab.run({ mode: "default", answer: "allow", steps });
      expect([r.error, r.final]).toEqual(["", "다 셌습니다"]);
      expect(existsSync(join(lab.work, "counted"))).toBe(true);
      expect(r.askedIds).toEqual(["inner"]);
      const started = r.events.find((e) => e.type === "SUBAGENT_STARTED");
      expect(started).toMatchObject({ name: "세기", parentToolCallId: "spawn" });
      const id = (started as { subagentRunId: string }).subagentRunId;
      const inner = toolsOf(r.events).find((t) => t.id === "inner");
      expect(inner).toMatchObject({ name: "Shell", sub: id, ok: true });
      const said = (sub: string | undefined) =>
        r.events
          .flatMap((e) => (e.type === "TEXT_MESSAGE_CONTENT" && e.subagentRunId === sub ? [e.delta] : []))
          .join("");
      expect([said(undefined), said(id)]).toEqual(["맡겼습니다\n\n다 셌습니다", "셋입니다"]);
      expect(r.events.filter((e) => e.type === "SUBAGENT_FINISHED")).toHaveLength(1);
      // 맡은 쪽이 쓴 것도 더한다
      expect(r.usage).toMatchObject({ inputTokens: 500, outputTokens: 100 });

      // 소속을 모르는 서버에는 안의 활동을 보내지 않는다 — 본 답에 섞인다
      const old = await open({ subagents: () => false });
      const quiet = await old.run({ mode: "bypassPermissions", steps });
      expect(quiet.final).toBe("다 셌습니다");
      expect(JSON.stringify(quiet.events)).not.toMatch(/셋입니다|SUBAGENT|inner/);
    });

    it("맡긴 일이 도는 중에 중지하면 함께 끝난다", async () => {
      const lab = await open();
      const abort = new AbortController();
      const running = lab.run({
        mode: "bypassPermissions",
        steps: [
          { tool: "subagent", args: { agent: HELPER, prompt: `${SUB_MARK} go`, description: "d" } },
          END,
          { ...sh("touch began; sleep 3; touch after"), sub: true },
        ],
        signal: abort.signal,
      });
      while (!existsSync(join(lab.work, "began"))) await new Promise((resolve) => setTimeout(resolve, 30));
      abort.abort();
      const r = await running;
      expect(r.stop).not.toBe("end_turn");
      await new Promise((resolve) => setTimeout(resolve, 3_200));
      expect(existsSync(join(lab.work, "after"))).toBe(false);
    });

    it("이미지를 보낸다", async () => {
      const lab = await open();
      const start = runStart();
      const { providerSessionId: _, ...fresh } = start;
      const image = {
        id: "0192f000-0000-7000-8000-0000000000b1",
        kind: "image" as const,
        name: "a.png",
        mime: "image/png",
        size: 70,
        url: "artifact://0192f000-0000-7000-8000-0000000000b1",
      };
      const run = (model: string, ok: boolean) =>
        lab.run({
          mode: "plan",
          steps: [END],
          http: {
            download: async () => {
              if (!ok) throw new Error("없음");
              return { bytes: Buffer.from(PNG, "base64") };
            },
          } as never,
          spec: {
            model,
            start: {
              ...fresh,
              deliver: {
                ...fresh.deliver,
                message: { ...fresh.deliver.message, attachments: [image as never] },
              },
            },
          },
        });
      expect((await run("fake/eye", true)).final).toBe("끝");
      expect(JSON.stringify(lab.api.last().messages.at(-1))).toContain(`data:image/png;base64,${PNG}`);
      expect((await run("fake/eye", false)).final).toBe("끝");
      expect(JSON.stringify(lab.api.last().messages.at(-1))).toContain(
        "첨부 이미지 1장을 불러오지 못했습니다",
      );
    });

    it("모델 목록과 로그인 상태 — 없는 모델과 로그인 없는 실행은 요청을 내보내지 않는다", async () => {
      const lab = await open();
      const found = await lab.detect();
      expect(found).toMatchObject({ auth: "ok" });
      // 적지 않은 모델에는 OpenCode 가 셋을 붙인다
      const three = ["low", "medium", "high"];
      expect(found.modelCatalog).toEqual([
        { value: "default", displayName: "Default", efforts: three, resolvedLabel: "M1" },
        { value: "fake/m1", displayName: "M1", group: "Fake", efforts: three },
        { value: "fake/gpt-5.5", displayName: "GPT", group: "Fake", efforts: ["low", "high"] },
        { value: "fake/eye", displayName: "Eye", group: "Fake", efforts: three },
      ]);
      const basic = await lab.run({ mode: "plan", steps: [END], spec: { model: null } });
      expect([basic.final, lab.api.last().model]).toEqual(["끝", "m1"]);
      const before = lab.api.requests.length;
      const wrong = await lab.run({ mode: "plan", steps: [END], spec: { model: "fake/nope" } });
      expect(wrong.error).toContain("이 모델을 쓸 수 없습니다");
      expect(lab.api.requests.length).toBe(before);

      // 로그인하지 않았으면 opencode.ai 의 무료 모델로도 보내지 않는다
      const none = await open({ harness: { config: {}, env: { OPENCODE_DISABLE_MODELS_FETCH: "1" } } });
      expect(await none.detect()).toMatchObject({ available: true, auth: "missing" });
      const r = await none.run({ mode: "plan", steps: [END], spec: { model: null } });
      expect(r.error).toBe(
        "PROVIDER_AUTH OpenCode 로그인이 필요합니다. 러너 머신에서 opencode auth login을 실행하세요",
      );
    });

    it("로그인이 거절되거나 한도에 닿으면 아는 말로 알린다", async () => {
      const lab = await open();
      const bad = await lab.run({ mode: "plan", steps: [{ status: 401 }] });
      expect(bad.error).toContain("PROVIDER_AUTH");
      const other = await lab.run({ mode: "plan", steps: [{ status: 400 }] });
      expect(other.error).toMatch(/^INTERNAL OpenCode가 오류로 끝났습니다/);
      expect(other.error).not.toContain("127.0.0.1");
    });
  },
);
