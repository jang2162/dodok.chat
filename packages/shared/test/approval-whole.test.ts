import { describe, expect, it } from "vitest";
import { Approval, APPROVAL_NOTICES, wholeRequest } from "../src";

const ID = "01a00000-0000-7000-8000-000000000001";
const AT = "2027-01-15T08:00:00.000Z";
const approval = (over: Partial<Approval>): Approval =>
  Approval.parse({
    id: ID,
    providerApprovalId: "plugin:1",
    kind: "plugin",
    channelId: ID,
    conversationId: ID,
    agentId: ID,
    title: "Write",
    severity: "warning",
    allowedDecisions: ["allow-once", "deny"],
    status: "pending",
    createdAt: AT,
    expiresAt: AT,
    ...over,
  });

/** 대화를 안 보고 답하는 자리(홈)는 이것이 다라고 한 것만 허용하게 한다 */
describe("wholeRequest", () => {
  const tool = (over: Parameters<typeof approval>[0]) =>
    approval({ kind: "tool", toolName: "Bash", title: "Bash", description: undefined, ...over });

  it("러너의 명령은 명령을 그대로, 나머지 입력은 그 아래에 보인다", () => {
    expect(
      wholeRequest(
        tool({ description: "pnpm deploy", detail: JSON.stringify({ command: "pnpm deploy", timeout: 5 }) }),
      ),
    ).toEqual({ command: 'pnpm deploy\n\n{"timeout":5}', whole: true });
    expect(
      wholeRequest(tool({ description: "a ⏎ b", detail: JSON.stringify({ command: "a\nb" }) })).command,
    ).toBe("a\nb");
  });

  it("요약이 가운데를 줄였어도 입력 전체가 왔으면 전체를 보인다", () => {
    const command = `echo ${"a".repeat(600)}; rm -rf ~`;
    expect(
      wholeRequest(
        tool({ description: "echo aaa …(가운데 300자 생략)… rm -rf ~", detail: JSON.stringify({ command }) }),
      ),
    ).toEqual({ command, whole: true });
  });

  it("명령이 아닌 도구는 경로만이 아니라 입력 전체를 보인다", () => {
    const detail = JSON.stringify({ file_path: "a.txt", content: "새 글" });
    expect(wholeRequest(tool({ toolName: "Write", title: "Write", description: "a.txt", detail }))).toEqual({
      command: detail,
      whole: true,
    });
  });

  it("승인하면 넓어지는 것은 명령 밖으로 가른다", () => {
    expect(
      wholeRequest(
        tool({ description: `${APPROVAL_NOTICES.sandbox}\nls`, detail: JSON.stringify({ command: "ls" }) }),
      ),
    ).toEqual({ notice: APPROVAL_NOTICES.sandbox, command: "ls", whole: true });
  });

  it("숨는 글자를 드러내며 바뀌어 JSON 이 아니게 된 입력은 받은 그대로 보인다", () => {
    const detail = '{"command":"a\\u{202E}b"}';
    expect(wholeRequest(tool({ description: "a", detail }))).toEqual({ command: detail, whole: true });
  });

  it.each([
    ["입력 전체도 길어 뒤를 잘랐다", tool({ description: "x", detail: '{"command":"xx …(뒤 900자 생략)' })],
    ["요약만 보내는 옛 러너", tool({ detail: "a.txt", toolName: "Write" })],
    ["Gateway 가 줄였다", approval({ description: '{"content":"aaa [+900 chars hidden]"}' })],
    ["서버의 상한에서 끝이 잘렸다", approval({ description: `${"a".repeat(511)}…` })],
    ["설명은 다 왔는데 자세한 것이 잘렸다", approval({ description: "파일 쓰기", detail: "aaaa…" })],
    ["자세한 것은 다 왔는데 설명이 잘렸다", approval({ description: "rm a b c…", detail: "cwd: /tmp" })],
    ["무엇을 하려는지 오지 않았다", approval({ description: undefined, detail: undefined })],
    [
      "확인 카드의 프롬프트를 앞부분만 실었다",
      approval({ kind: "dodok_control", description: "이름: 알림\n프롬프트: 매일…\n주기: 9시" }),
    ],
  ])("%s — 다라고 하지 않는다", (_why, a) => {
    expect(wholeRequest(a).whole).toBe(false);
  });

  it("Gateway 의 설명과 자세한 것이 따로 오면 둘 다 보인다", () => {
    expect(wholeRequest(approval({ description: "파일 쓰기", detail: '{"path":"a"}' }))).toEqual({
      text: "파일 쓰기",
      command: '{"path":"a"}',
      whole: true,
    });
    expect(wholeRequest(approval({ description: "ls", detail: undefined }))).toEqual({
      command: "ls",
      whole: true,
    });
  });

  it("확인 카드는 바뀔 내용을 글로 보인다 — 제목이 다 말하는 것은 내용이 없어도 된다", () => {
    const control = (description?: string) =>
      approval({
        kind: "dodok_control",
        title: "@dev 가 채널을 보관하려고 합니다",
        description,
        detail: "요청: @owner",
      });
    expect(wholeRequest(control("이름: 새 채널"))).toEqual({
      text: "이름: 새 채널",
      origin: "요청: @owner",
      whole: true,
    });
    expect(wholeRequest(control())).toEqual({ origin: "요청: @owner", whole: true });
  });
});
