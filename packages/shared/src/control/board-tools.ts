import { z } from "zod";
import { BOARD_LIMITS, BOARD_PAGE_SIZE, BoardGroup, BoardItemCreateBody, BoardQuestionInput } from "../board";
import { Id, IsoDateTime } from "../common";
import { OpenSubsessionsBody, SUBSESSION_TARGETS_MAX, SubsessionTarget } from "../domain/subsessions";
import {
  CONTROL_TOOLS,
  CONTROL_UNTRUSTED_CONTENT_NOTICE,
  type ControlAccess,
  findControlTool,
} from "./tools";

// 채널 안 에이전트의 현황판 도구(현황판 스펙 5.7). 문서 도구처럼 CONTROL_TOOLS 와 따로 둔다 — 서버가 hello 로 `board` 를 알린 뒤에만 러너와
// 플러그인이 싣는다. 채널을 받지 않는다: 그 실행이 도는 채널의 현황판만 다룬다. 읽은 글에 속아 다른 채널을 건드리지 못한다

const tool = <const N extends string, I extends z.ZodObject>(t: {
  name: N;
  access: ControlAccess;
  /** 늘은 아니지만 확인 카드를 띄울 때가 있다(현황판이 없는 채널) — 서버의 처리기도 이 표시로 카드를 연다 */
  confirms?: true;
  description: string;
  input: I;
}) => ({ ...t, input: t.input.strict() as I });

export const AGENT_BOARD_TOOLS = [
  tool({
    name: "list_board_items",
    access: "read",
    description:
      "List the items on this channel's board (the channel's list of work, one item per deliverable or decision). Newest activity first. " +
      "Pass group to see one state, q to search titles, cursor to get the next page. Returns { board: null } if the channel has no board. " +
      CONTROL_UNTRUSTED_CONTENT_NOTICE,
    input: z.object({
      group: BoardGroup.optional(),
      q: z.string().trim().min(1).max(100).optional(),
      cursor: z.string().max(300).optional(),
      limit: z.int().min(1).max(50).default(BOARD_PAGE_SIZE),
    }),
  }),
  tool({
    name: "get_board_item",
    access: "read",
    description:
      "Read one item of this channel's board: description, completion criteria, open questions, linked sub-sessions and documents, result, and activity log. " +
      "itemId is also the last part of a /board/<id> address. " +
      CONTROL_UNTRUSTED_CONTENT_NOTICE,
    input: z.object({ itemId: Id }),
  }),
  tool({
    name: "create_board_items",
    access: "agent",
    confirms: true,
    description:
      `Add 1 to ${BOARD_LIMITS.createMax} items to this channel's board at once, all or nothing. Each item is one deliverable or decision a person can confirm. ` +
      "Write doneMeans as conditions that can be checked. Adding an item runs nothing. " +
      "When no person started this run, the items become suggestions that a person accepts or removes. " +
      "Set onOwnInitiative to true when nobody asked you to add them and you are recording leftover work yourself; do that only when this turn's context says this channel takes it. " +
      "Leave it out when a person asked. Skipped items come back in skipped with the reason: do not add them again.",
    input: z.object({
      onOwnInitiative: z.boolean().optional(),
      items: z
        .array(
          z.strictObject({
            title: BoardItemCreateBody.shape.title,
            description: BoardItemCreateBody.shape.description.unwrap().optional(),
            doneMeans: BoardItemCreateBody.shape.doneMeans.unwrap().optional(),
          }),
        )
        .min(1)
        .max(BOARD_LIMITS.createMax),
    }),
  }),
  tool({
    name: "update_board_item",
    access: "agent",
    description:
      "Change one item of this channel's board. action edit: pass contentVersion from get_board_item and the fields to change. action comment: pass text. " +
      "action wait: the item waits for something outside (a reply, a release, a date) — pass version, waitingOn (what it waits for, one short line) and wakeAt (ISO 8601 with offset; 3 days later if omitted). " +
      "action close: pass version, status done or canceled, and text (the result, or why it is canceled); only when a person asked for this run and nothing is left running or unanswered. " +
      "CONFLICT means the item changed or something is left: read it again. Reopening is done by a person in the app.",
    input: z.object({
      itemId: Id,
      action: z.enum(["edit", "comment", "wait", "close"]),
      contentVersion: z.int().min(1).optional(),
      version: z.int().min(1).optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      doneMeans: z.string().optional(),
      waitingOn: z.string().optional(),
      wakeAt: IsoDateTime.optional(),
      status: z.enum(["done", "canceled"]).optional(),
      text: z.string().optional(),
    }),
  }),
  tool({
    name: "ask_board_questions",
    access: "agent",
    description:
      `Ask people 1 to ${BOARD_LIMITS.questionsMax} questions on a board item when you cannot go on without their decision. They stay on the item until answered, even for days, and you run again once with all the answers. ` +
      "Ask only what a person has to decide: preferences, spending, anything hard to undo, or facts you cannot look up. Decide the rest yourself and say what you chose, including details the item does not ask for. " +
      `Ask everything at once. Give each question ${BOARD_LIMITS.optionsMin} to ${BOARD_LIMITS.optionsMax} options with a short label, a detail line for the consequence, and recommended: true on the one you would pick if you have a reason (at most one); people can always type their own answer. ` +
      "intro is the background they need, in one or two sentences. askTo is who should answer (handles, or ids from list_people); leave it out to ask the person responsible for the item. " +
      "Pass version from get_board_item. New questions replace unanswered ones. After asking, end your turn; do not close the sub-session.",
    input: z.object({
      itemId: Id,
      version: z.int().min(1),
      intro: z.string().trim().max(BOARD_LIMITS.introMax).optional(),
      questions: z.array(BoardQuestionInput).min(1).max(BOARD_LIMITS.questionsMax),
      askTo: z.array(z.string().trim().min(1).max(64)).min(1).max(BOARD_LIMITS.askToMax).optional(),
    }),
  }),
] as const;
export type AnyAgentBoardTool = (typeof AGENT_BOARD_TOOLS)[number];
export type AgentBoardToolName = AnyAgentBoardTool["name"];
export const findAgentBoardTool = (name: string): AnyAgentBoardTool | undefined =>
  AGENT_BOARD_TOOLS.find((t) => t.name === name);

/** open_subsessions 의 대상에 항목을 더한 입력 — 서버는 늘 이것으로 받고, 모델에게는 `board` 를 아는 서버에서만 보인다 */
export const OpenBoardSubsessionsInput = OpenSubsessionsBody.pick({ targets: true })
  .extend({
    targets: z
      .array(SubsessionTarget.safeExtend({ boardItemId: Id.optional() }))
      .min(1)
      .max(SUBSESSION_TARGETS_MAX),
  })
  .strict();

/** 연결된 서버가 아는 것에 맞춘 제어 도구 — 러너와 플러그인이 함께 쓴다 */
export function controlToolsFor(server: { board: boolean; selfAdd?: boolean }) {
  if (!server.board) return [...CONTROL_TOOLS];
  const open = findControlTool("open_subsessions");
  return [
    ...CONTROL_TOOLS.map((t) =>
      t.name === "open_subsessions"
        ? {
            ...open,
            description:
              open.description +
              " Pass boardItemId on a target to hand off a board item of this channel: the item becomes in progress and follows that sub-session. One target per item, and an agent works on one item at a time.",
            input: OpenBoardSubsessionsInput,
          }
        : t,
    ),
    ...AGENT_BOARD_TOOLS.map((t) =>
      // 이 칸을 모르는 서버(0.7.0)는 칸이 있으면 거절한다
      t.name === "create_board_items" && !server.selfAdd
        ? {
            ...t,
            description: t.description.slice(0, t.description.indexOf(" Set onOwnInitiative")),
            input: t.input.omit({ onOwnInitiative: true }).strict(),
          }
        : t,
    ),
  ];
}
