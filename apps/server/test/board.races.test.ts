/** 현황판의 겹치는 때(2단계 리뷰) — 닫힘이 다시 알려질 때, 실행이 끝나기 전에 답할 때, 맡긴 일이 먼저 끝날 때, 다시 맡긴 뒤 */
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { boards, channelMembers, messages } from "../src/db/schema";
import { updateAgent } from "../src/modules/agents/service";
import { answerQuestions, resendAnswer } from "../src/modules/board/questions";
import { closeItem, editItem, setManager, waitItem } from "../src/modules/board/service";
import { setConversationClosed } from "../src/modules/conversations/service";
import { getMessage } from "../src/modules/messages/service";
import { bootBoard, closing, codeOf } from "./helpers/board";
import { quiet } from "./helpers/db";

const DAY = 24 * 60 * 60_000;
type Stage = Awaited<ReturnType<typeof stage>>;

async function stage() {
  const t = await bootBoard();
  const ask = async (run: Parameters<typeof t.tool>[0], itemId: string, prompt = "넣을까요?") => {
    expect(
      await t.tool(run, "ask_board_questions", {
        itemId,
        version: (await t.at(itemId)).version,
        questions: [{ prompt, options: [{ label: "예" }, { label: "아니요" }] }],
      }),
    ).toMatchObject({ ok: true });
  };
  const answer = async (itemId: string) => {
    const { question } = await t.at(itemId);
    await answerQuestions(t.deps, t.caller, question!.id, [{ questionId: "q1", optionId: "o1" }]);
    await quiet(t.db);
    return question!.id;
  };
  const rename = async (itemId: string) => {
    await editItem(t.deps, t.caller, itemId, {
      contentVersion: (await t.at(itemId)).contentVersion,
      title: "바꾼 제목",
    } as never);
    await quiet(t.db);
  };
  const wait = async (itemId: string) => {
    await waitItem(t.deps, t.caller, itemId, {
      version: (await t.at(itemId)).version,
      waitingOn: "결제사의 답",
      wakeAt: new Date(t.now() + DAY).toISOString(),
    });
    await quiet(t.db);
  };
  return { ...t, ask, answer, rename, wait };
}
/** dev 가 맡은 항목에서 묻고 멈췄다 */
async function asked(t: Stage) {
  const item = await t.add();
  await t.start(item.id);
  const run = await t.runOf(await t.subOf(item.id));
  await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
  await t.ask(run, item.id);
  return { item, run };
}
const block = (t: Stage, on: boolean) => updateAgent(t.db, t.dev.id, { enabled: !on });

describe("이미 본 닫힘이 다시 알려질 때", () => {
  it("다시 확인할 때가 된 항목의 제목을 고쳐도 옛 결과로 되돌아가지 않는다", async () => {
    const t = await stage();
    const item = await t.add();
    await t.start(item.id);
    await t.finish(await t.runOf(await t.subOf(item.id)), "옛 결과");
    await t.wait(item.id);
    await t.later(DAY + 1000);
    const alerts = t.alerts.length;
    await t.rename(item.id);
    const now = await t.at(item.id);
    expect(now).toMatchObject({ status: "needs_you", waitingOn: "결제사의 답" });
    expect(now.attentionText).toBeUndefined();
    expect(t.alerts).toHaveLength(alerts);
  });

  it("보내지 못한 답이 남은 항목의 제목을 고쳐도 다시 보낼 수 있다", async () => {
    const t = await stage();
    const { item, run } = await asked(t);
    await t.finish(run, "반만");
    await block(t, true);
    const id = await t.answer(item.id);
    await t.rename(item.id);
    expect(await t.at(item.id)).toMatchObject({
      attentionReason: "stalled",
      unsentAnswer: { questionSetId: id },
    });
  });
});

describe("겹치는 실행", () => {
  it.each(["result", "due"])(
    "담당 봇의 %s 실행이 끝나기 전에 답해도, 답의 실행이 끝날 때 사람에게 간다",
    async (kind) => {
      const t = await stage();
      await setManager(t.deps, t.caller, t.board.id, t.fin.id);
      const item = await t.add();
      if (kind === "result") {
        await t.start(item.id);
        await t.finish(await t.runOf(await t.subOf(item.id)), "반만");
      } else {
        await t.wait(item.id);
        await t.later(DAY + 1000);
      }
      const wake = await t.lastRun();
      await t.services.orchestrator.signal(wake.id, { kind: "gateway_started" });
      await t.ask(wake, item.id);
      const alerts = t.alerts.length;
      await t.answer(item.id);
      await t.say(wake, "물었습니다");
      expect(await t.at(item.id)).toMatchObject({ status: "in_progress" });
      expect(t.alerts).toHaveLength(alerts);
      const next = await t.lastRun();
      expect(next.id).not.toBe(wake.id);
      await t.say(next, "예로 진행했습니다");
      expect((await t.at(item.id)).status).toBe("needs_you");
      expect(t.alerts).toHaveLength(alerts + 1);
    },
  );

  it("답을 받은 봇이 맡긴 일이 그 실행보다 먼저 끝나도 그 결과를 보인다", async () => {
    const t = await stage();
    await setManager(t.deps, t.caller, t.board.id, t.fin.id);
    const item = await t.add();
    await t.wait(item.id);
    await t.later(DAY + 1000);
    const wake = await t.lastRun();
    await t.services.orchestrator.signal(wake.id, { kind: "gateway_started" });
    await t.ask(wake, item.id);
    await t.say(wake, "물었습니다");
    await t.answer(item.id);
    const run = await t.lastRun();
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    expect(
      await t.tool(run, "open_subsessions", {
        targets: [{ handle: "dev", brief: "끝까지", boardItemId: item.id }],
      }),
    ).toMatchObject({ ok: true });
    await t.finish(await t.runOf(await t.subOf(item.id)), "진짜 결과");
    await t.say(run, "dev 에게 맡겼습니다");
    expect(await t.at(item.id)).toMatchObject({
      status: "needs_you",
      attentionReason: "review",
      attentionText: "진짜 결과",
    });
  });

  it("답의 실행을 중지하며 서브세션을 닫은 사람에게 멈췄다고 알리지 않는다", async () => {
    const t = await stage();
    const { item } = await asked(t);
    await t.say(await t.runOf(await t.subOf(item.id)), "물었습니다");
    await t.answer(item.id);
    const alerts = t.alerts.length;
    await t.services.orchestrator.abort((await t.lastRun()).id);
    await quiet(t.db);
    expect((await t.at(item.id)).activities.map((a) => a.kind)).not.toContain("wake_failed");
    expect(t.alerts).toHaveLength(alerts);
    // 닫지 않고 중지만 했으면 여느 서브세션처럼 멈춤이 된다
    await t.later(1000);
    await t.later(3 * 60_000);
    expect(await t.at(item.id)).toMatchObject({ status: "needs_you", attentionReason: "stalled" });
  });
});

describe("보내지 못한 답", () => {
  it("다시 맡긴 뒤에는 옛 답을 보내지 않는다", async () => {
    const t = await stage();
    const { item, run } = await asked(t);
    await t.say(run, "물었습니다");
    await block(t, true);
    const id = await t.answer(item.id);
    await block(t, false);
    await t.start(item.id, t.fin);
    const again = await t.runOf(await t.subOf(item.id));
    await t.services.orchestrator.signal(again.id, { kind: "gateway_error", code: "x", message: "" });
    await quiet(t.db);
    await t.later(1000);
    await t.later(3 * 60_000);
    const now = await t.at(item.id);
    expect(now).toMatchObject({ status: "needs_you", attentionReason: "stalled" });
    expect(now.unsentAnswer).toBeUndefined();
    expect(await codeOf(resendAnswer(t.deps, t.caller, id))).toBe("CONFLICT");
  });

  it("실패한 답의 실행을 대화의 ‘다시 실행’ 으로 돌리면 항목도 이어진다", async () => {
    const t = await stage();
    const { item, run } = await asked(t);
    await t.finish(run, "반만");
    await t.answer(item.id);
    const failed = await t.lastRun();
    await t.services.orchestrator.signal(failed.id, { kind: "gateway_error", code: "x", message: "" });
    await quiet(t.db);
    expect(await t.at(item.id)).toMatchObject({ attentionReason: "stalled" });
    await t.services.orchestrator.enqueueRun(
      {
        agentId: failed.agentId,
        triggerKind: "mention",
        rootMessageId: failed.rootMessageId,
        relayDepth: 0,
        channelId: failed.channelId,
        conversationId: failed.conversationId,
      },
      { message: (await getMessage(t.db, failed.rootMessageId))!, requestedBy: t.userId },
    );
    await quiet(t.db);
    expect(await t.at(item.id)).toMatchObject({ status: "in_progress" });
    await t.say(await t.lastRun(), "이어서 했습니다");
    expect(await t.at(item.id)).toMatchObject({
      attentionReason: "review",
      attentionText: "이어서 했습니다",
    });
  });
});

describe("목록에서 닫기", () => {
  const close = async (t: Stage, conversationId: string, over: object = {}) => {
    await setConversationClosed(closing(t), {
      conversationId,
      byUserId: t.userId,
      closed: true,
      ifIdle: true,
      ...over,
    });
    await quiet(t.db);
  };

  it("기다리는 동안 맡긴 서브세션을 닫아도, 때가 되면 기다리던 것을 다시 확인하게 한다", async () => {
    const t = await stage();
    const item = await t.add();
    await t.start(item.id);
    const sub = await t.subOf(item.id);
    await t.say(await t.runOf(sub), "기다려야 합니다");
    await t.wait(item.id);
    await close(t, sub, { resultText: "여기까지" });
    expect(await t.at(item.id)).toMatchObject({ status: "waiting", waitingOn: "결제사의 답" });
    await t.later(DAY + 1000);
    const now = await t.at(item.id);
    expect(now).toMatchObject({ status: "needs_you", waitingOn: "결제사의 답" });
    expect(now.attentionText).toBeUndefined();
  });

  it("깨어난 봇이 도는 현황판 세션은 묻고, 쉬는 때 닫으면 다음에 깨울 때 새로 만든다", async () => {
    const t = await stage();
    await setManager(t.deps, t.caller, t.board.id, t.fin.id);
    const [a, b] = [await t.add("하나"), await t.add("둘")];
    await t.wait(a.id);
    await t.later(DAY + 1000);
    const run = await t.lastRun();
    expect(run.conversationId).toBe(t.board.conversationId);
    await expect(close(t, run.conversationId)).rejects.toMatchObject({
      body: { code: "CONFLICT", details: { working: true } },
    });
    await t.say(run, "확인했습니다");
    await t.wait(b.id);
    await close(t, run.conversationId);
    await t.later(DAY + 1000);
    const next = await t.lastRun();
    expect(next.agentId).toBe(t.fin.id);
    expect(next.conversationId).not.toBe(run.conversationId);
    expect(await t.at(b.id)).toMatchObject({ status: "in_progress" });
  });
});

describe("작은 것", () => {
  it("담당 봇 없이 지나간 대기는 하루 횟수에 들지 않는다", async () => {
    const t = await stage();
    await t.db.update(boards).set({ maxWakesPerDay: 1 });
    for (const title of ["하나", "둘"]) await t.wait((await t.add(title)).id);
    await t.later(DAY + 1000);
    await setManager(t.deps, t.caller, t.board.id, t.fin.id);
    const item = await t.add();
    await t.start(item.id);
    await t.finish(await t.runOf(await t.subOf(item.id)), "결과");
    expect((await t.lastRun()).agentId).toBe(t.fin.id);
  });

  it("봇이 질문에 적은 @사람 은 답한 사람의 멘션이 되지 않는다", async () => {
    const t = await stage();
    const item = await t.add();
    await t.start(item.id);
    const run = await t.runOf(await t.subOf(item.id));
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await t.ask(run, item.id, "@jang @fin 확인할까요?");
    await t.say(run, "물었습니다");
    await t.answer(item.id);
    const said = (await t.db.select().from(messages).where(eq(messages.authorId, t.userId))).at(-1);
    expect(said!.mentions).toEqual({ users: [], agents: [t.dev.id] });
  });

  it("도는 사이 채널에서 빠진 담당 봇은 아무것도 못 쓴다", async () => {
    const t = await stage();
    await setManager(t.deps, t.caller, t.board.id, t.fin.id);
    const item = await t.add();
    await t.wait(item.id);
    await t.later(DAY + 1000);
    const run = await t.lastRun();
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await t.db
      .delete(channelMembers)
      .where(and(eq(channelMembers.memberId, t.fin.id), eq(channelMembers.channelId, t.channel.id)));
    expect(
      await t.tool(run, "update_board_item", { itemId: item.id, action: "comment", text: "늦은 글" }),
    ).toMatchObject({ ok: false });
  });

  it("「다시 확인」 인 항목도 남은 일이 있으면 닫지 못한다", async () => {
    const t = await stage();
    const item = await t.add();
    await t.start(item.id);
    await t.say(await t.runOf(await t.subOf(item.id)), "기다려야 합니다");
    await t.later(3 * 60_000);
    await t.wait(item.id);
    await t.later(DAY + 1000);
    const { version, waitingOn } = await t.at(item.id);
    expect(waitingOn).toBe("결제사의 답");
    await expect(
      closeItem(t.deps, t.caller, item.id, { version, status: "done", text: "끝", force: false }),
    ).rejects.toMatchObject({ body: { code: "CONFLICT", details: { leftovers: [{ kind: "subsession" }] } } });
  });
});
