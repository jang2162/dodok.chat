import type { RunEventBody } from "@dodok/shared";
import { describe, expect, it } from "vitest";
import { codexFailure, CodexTurnError, hideAddresses } from "../src/drivers/codex/errors";
import { createCodexMapper, editsOf, innerCommand } from "../src/drivers/codex/stream-map";
import { createPathMasker } from "../src/mask";

const WORK = "/w/repo";
function mapper(refused: Record<string, string> = {}) {
  const events: RunEventBody[] = [];
  const m = createCodexMapper({
    runId: "r",
    threadId: "t",
    mask: createPathMasker([WORK]),
    refusalOf: (id) => refused[id],
    emit: (e) => void events.push(e),
  });
  const send = (method: string, params: object) => m.onNotification(method, { threadId: "t", ...params });
  return { m, events, send, done: (item: object) => send("item/completed", { item }) };
}
const joined = (events: RunEventBody[], type: string) =>
  events.flatMap((e) => (e.type === type && "delta" in e ? [e.delta] : [])).join("");

describe("명령의 껍데기", () => {
  it.each([
    ["/bin/zsh -lc 'npm test'", "npm test"],
    ["/bin/bash -lc ls", "ls"],
    [`/bin/zsh -lc "echo 'a' \\"b\\" \\$HOME"`, `echo 'a' "b" $HOME`],
    [`/bin/zsh -lc 'echo '"'"'x'"'"`, "echo 'x'"],
    ["/bin/zsh -lc 'a' b", "/bin/zsh -lc 'a' b"],
    ["/bin/zsh -lc 'a", "/bin/zsh -lc 'a"],
    ["git status", "git status"],
  ])("%s", (line, inner) => expect(innerCommand(line)).toBe(inner));
});

it("통합 diff 를 덩이마다 앞뒤 글로 푼다", () => {
  expect(
    editsOf("@@ -1,2 +1,2 @@\n a\n-b\n+c\n\\ No newline at end of file\n@@ -9 +9,2 @@\n x\n+y\n"),
  ).toEqual([
    { old_string: "a\nb", new_string: "a\nc" },
    { old_string: "x", new_string: "x\ny" },
  ]);
});

describe("활동", () => {
  it("파일 여럿을 바꾸면 줄이 여럿이고, 첫 줄이 승인 카드의 번호를 갖는다. 경로를 가린다", () => {
    const { events, send, done } = mapper();
    const item = {
      type: "fileChange",
      id: "f",
      changes: [
        { path: `${WORK}/a.ts`, kind: { type: "update", move_path: null }, diff: "@@ -1 +1 @@\n-1\n+2\n" },
        { path: "/etc/x", kind: { type: "add" }, diff: "n\n" },
        { path: `${WORK}/b.ts`, kind: { type: "delete" }, diff: "z" },
      ],
    };
    send("item/started", { item: { ...item, status: "inProgress" } });
    done({ ...item, status: "completed" });
    expect(
      events.flatMap((e) => (e.type === "TOOL_CALL_START" ? [[e.toolCallId, e.toolCallName]] : [])),
    ).toEqual([
      ["f", "MultiEdit"],
      ["f:1", "Write"],
      ["f:2", "Delete"],
    ]);
    expect(joined(events, "TOOL_CALL_ARGS")).toBe(
      '{"file_path":"a.ts","edits":[{"old_string":"1","new_string":"2"}]}' +
        '{"file_path":"<작업 디렉터리 밖>","content":"n\\n"}{"file_path":"b.ts"}',
    );
    expect(events.filter((e) => e.type === "TOOL_CALL_RESULT" && e.ok)).toHaveLength(3);
  });

  it("거절한 까닭이 그 줄에 남는다 — 묻지 않고 거절했으면 까닭, 사람이 거절했으면 승인되지 않음", () => {
    const { events, done } = mapper({ a: "너무 깁니다" });
    done({ type: "commandExecution", id: "a", command: "x", status: "declined", cwd: WORK });
    done({ type: "commandExecution", id: "b", command: "y", status: "declined", cwd: WORK });
    expect(
      events.flatMap((e) => (e.type === "TOOL_CALL_RESULT" ? [[e.toolCallId, e.ok, e.content]] : [])),
    ).toEqual([
      ["a", false, "너무 깁니다"],
      ["b", false, "승인되지 않아 실행하지 않았습니다"],
    ]);
  });

  it("두 델타에 걸친 경로도 가리고, 글을 빠뜨리거나 두 번 내지 않는다", () => {
    const { events, send, done, m } = mapper();
    const id = "m";
    send("item/started", { item: { type: "agentMessage", id, text: "" } });
    for (const delta of ["보세요 /Users/me", "/secret.txt 를", " 여기 끝"])
      send("item/agentMessage/delta", { itemId: id, delta });
    const whole = "보세요 /Users/me/secret.txt 를 여기 끝";
    done({ type: "agentMessage", id, text: whole, phase: "final_answer" });
    expect(joined(events, "TEXT_MESSAGE_CONTENT")).toBe("보세요 <작업 디렉터리 밖> 를 여기 끝");
    expect(m.answer()).toBe(whole);
  });

  it("실행 도중의 말 여럿은 줄을 띄워 이어진다 — 화면은 델타를 그대로 이어 붙인다", () => {
    const { events, send, done } = mapper();
    const delta = (itemId: string, text: string) => send("item/agentMessage/delta", { itemId, delta: text });
    const message = (id: string, text: string) => done({ type: "agentMessage", id, text });
    message("빈 말", "");
    delta("1", "알려");
    delta("1", "드릴게요.");
    message("1", "알려드릴게요.");
    done({ type: "commandExecution", id: "c", command: "ls", status: "completed", cwd: WORK });
    // 델타 없이 온 말, 아직 내지 않은 꼬리만 있는 말
    message("2", "막혔습니다.");
    message("빈 말 둘", "");
    delta("3", "/Users/me");
    message("3", "/Users/me/x");
    expect(joined(events, "TEXT_MESSAGE_CONTENT")).toBe("알려드릴게요.\n\n막혔습니다.\n\n<작업 디렉터리 밖>");
  });

  it("다른 스레드의 알림은 버린다", () => {
    const { events, m } = mapper();
    m.onNotification("item/completed", {
      threadId: "x",
      item: { type: "agentMessage", id: "1", text: "남" },
    });
    expect([events, m.answer()]).toEqual([[], ""]);
  });
});

describe("답", () => {
  const say = (text: string, phase: string | null, delivery: string | null = null) => ({
    type: "agentMessage",
    id: text,
    text,
    phase,
    delivery,
  });
  it.each([
    ["표시가 없으면 마지막 글", [say("먼저", null), say("답", null)], "답"],
    ["진행 소식 뒤에 온 답", [say("답", "final_answer"), say("덧말", "commentary")], "답"],
    ["나눠 온 답", [say("하나", "partial_answer"), say("둘", "final_answer")], "하나\n\n둘"],
    [
      "사람에게 보낸 말과 물음은 답 앞에 남는다",
      [say("물음?\n- 가", "final_answer", "async"), say("진행", "commentary"), say("답", null)],
      "물음?\n- 가\n\n답",
    ],
    ["물음만 하고 끝나도", [say("물음?", "final_answer", "async")], "물음?"],
  ])("%s", (_, items, answer) => {
    const { m, done } = mapper();
    for (const item of items) done(item);
    expect(m.answer()).toBe(answer);
  });
});

it("사용량은 이 턴의 것만 — 이어 온 대화의 합과 앞 턴의 알림은 뺀다", () => {
  const { m, send } = mapper();
  const use = (turnId: string, total: number, last: number) =>
    send("thread/tokenUsage/updated", {
      turnId,
      tokenUsage: {
        total: { inputTokens: total, outputTokens: total / 10 },
        last: { inputTokens: last, outputTokens: last / 10 },
        modelContextWindow: 1000,
      },
    });
  use("old", 500, 100);
  send("turn/started", { turn: { id: "new" } });
  use("old", 500, 100);
  expect(m.usage()).toBeUndefined();
  use("new", 700, 200);
  use("new", 1000, 300);
  use("new", 1000, 300);
  expect(m.usage()).toEqual({ inputTokens: 500, outputTokens: 50, contextTokens: 300, contextWindow: 1000 });
});

describe("채널에 내는 오류", () => {
  it.each([
    ["보낼 수 없음 https://api.openai.com/v1/responses?x=1, 다시", "보낼 수 없음 <주소>, 다시"],
    ["connect 10.0.0.3:8080 refused", "connect <주소> refused"],
    ["dial [::1]:443", "dial <주소>"],
    ["host db.internal:5432 down", "host <주소> down"],
    ["bad /Users/me/.codex/config.toml: x", "bad <작업 디렉터리 밖> x"],
    [`in ${WORK}/a.ts:3`, "in a.ts:3"],
    ["for me@corp.com in org-AbCdEf123", "for <계정> in <번호>"],
  ])("%s", (raw, shown) => expect(hideAddresses(raw, WORK)).toBe(shown));

  it("아는 실패는 할 일을 말하고, 로그인은 따로 가른다", () => {
    const of = (e: object) => codexFailure(new CodexTurnError(e), (t) => hideAddresses(t, WORK));
    expect(of({ message: "x", codexErrorInfo: "usageLimitExceeded" }).message).toContain("사용 한도");
    expect(of({ message: "x", codexErrorInfo: "unauthorized" }).code).toBe("PROVIDER_AUTH");
    expect(
      of({ message: "x", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 401 } } }).code,
    ).toBe("PROVIDER_AUTH");
    expect(of({ message: "이상함 http://a/b", codexErrorInfo: "other" })).toEqual({
      code: "INTERNAL",
      message: "Codex가 오류로 끝났습니다: 이상함 <주소>",
    });
  });
});
