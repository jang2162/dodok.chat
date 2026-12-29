import type { JSONContent } from "@tiptap/core";
import { parseAgentCommand } from "@dodok/shared";
import { toBodyMd } from "../serialize";
import { parseSlash } from "../slash";
import type { AppCommandName } from "./catalog";
import { APP_COMMAND_NODE, type InviteScope } from "./node";

export type ParsedAppCommand = {
  name: AppCommandName;
  scope: InviteScope;
  /** 칩 뒤에 고른 멘션 */
  mentions: { id: string; label: string }[];
  /** 첫 문단의 멘션 칩을 뺀 나머지 글 전부 */
  loose: string;
  /** 칩 뒤의 글 전부 — 멘션은 `@핸들`, 블록과 줄바꿈은 줄로 */
  text: string;
  /** 칩을 뺀 문서 — 비었으면 undefined */
  rest: JSONContent | undefined;
};

/** 맨 앞이 칩인 문서를 푼다. 글자로 적힌 `/이름` 은 여기서 명령이 아니다 */
export function parseAppCommand(doc: JSONContent): ParsedAppCommand | null {
  const [first, ...others] = doc.content ?? [];
  const [chip, ...inline] = first?.type === "paragraph" ? (first.content ?? []) : [];
  if (chip?.type !== APP_COMMAND_NODE) return null;
  const head = trimStart(inline);
  const content = [...(head.length > 0 ? [{ type: "paragraph", content: head }] : []), ...others];
  const text = content.map(linesOf).join("\n").trim();
  return {
    name: chip.attrs?.name as AppCommandName,
    scope: chip.attrs?.scope as InviteScope,
    mentions: inline.flatMap((n) =>
      n.type === "mention" ? [{ id: String(n.attrs?.id ?? ""), label: String(n.attrs?.label ?? "") }] : [],
    ),
    loose: [
      inline.map((n) => (n.type === "text" ? (n.text ?? "") : " ")).join(""),
      ...others.map(linesOf),
    ].join(" "),
    text,
    rest: text === "" ? undefined : { type: "doc", content },
  };
}

function trimStart(inline: JSONContent[]): JSONContent[] {
  const [first, ...rest] = inline;
  if (first?.type !== "text") return inline;
  const text = (first.text ?? "").trimStart();
  return text === "" ? rest : [{ ...first, text }, ...rest];
}

function linesOf(node: JSONContent): string {
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "mention") return `@${String(node.attrs?.label ?? "")}`;
  const block = node.content?.some(
    (c) => c.type !== "text" && c.type !== "mention" && c.type !== "hardBreak",
  );
  return (node.content ?? []).map(linesOf).join(block ? "\n" : "");
}

const NAMED = /^\/[A-Za-z0-9][A-Za-z0-9:_-]{0,63}(?:\s|$)/;

/**
 * 이 글을 보내면 어디로 가나 — 작성기 아래 한 줄(dodok 명령 설계 5.2). 맨 앞이 `/이름` 꼴일 때만 말한다: 보통 글과 경로에는 없다.
 * 에이전트에게 가는지는 서버와 같은 함수(`parseAgentCommand`)로 본다
 */
export function whereTo(
  doc: JSONContent,
  opts: { directAgentId?: string; handleOf: (agentId: string) => string | undefined; attachments: number },
): string | undefined {
  const app = parseAppCommand(doc);
  if (app) {
    const agents = app.mentions.some((m) => m.id.startsWith("a:"));
    if (app.name === "invite" && app.scope === "channel")
      return "dodok 명령입니다. 에이전트도 채널에 초대합니다";
    if (app.name === "invite" && agents) return "dodok 명령입니다. 에이전트는 이 세션에만 초대합니다";
    return "dodok 명령입니다";
  }
  if (parseSlash(doc)) return "dodok 명령입니다";
  const body = toBodyMd(doc);
  if (!body.includes("/")) return undefined;
  const agent =
    opts.attachments > 0
      ? null
      : parseAgentCommand(
          body,
          opts.directAgentId === undefined ? {} : { directAgentId: opts.directAgentId },
        );
  const handle = agent && opts.handleOf(agent.agentId);
  if (handle) return `@${handle}에게 보내는 명령입니다`;
  return NAMED.test(body) ? "명령이 아니라 메시지로 보냅니다" : undefined;
}
