import { v7 as uuid } from "uuid";
import { describe, expect, it } from "vitest";
import {
  delegationByWakeRun,
  delegationsOfMemberRun,
  delegationsOpenedByRun,
  getDelegation,
  insertDelegation,
  listMembers,
  listOpenDelegations,
  replaceMemberRun,
  updateDelegation,
} from "../src/modules/delegations/store";
import { newTestDb } from "./helpers/db";
import { seedChannelWithAgent, seedConversation } from "./helpers/seed";

const T0 = new Date("2026-12-02T01:00:00.000Z");
const DEADLINE = new Date("2026-12-02T02:00:00.000Z");

function setup() {
  const db = newTestDb();
  const seed = seedChannelWithAgent(db, { agentHandle: "guideline" });
  return { db, ...seed };
}

function newDelegation(
  s: ReturnType<typeof setup>,
  opts: {
    conversationId?: string;
    delegatorRunId?: string;
    members?: { agentId: string; runId?: string | null; blockedReason?: string | null }[];
  } = {},
) {
  return insertDelegation(
    s.db,
    {
      id: uuid(),
      channelId: s.channelId,
      conversationId: opts.conversationId ?? s.conversationId,
      threadRootId: null,
      delegatorAgentId: s.agentId,
      delegatorRunId: opts.delegatorRunId ?? uuid(),
      deadlineAt: DEADLINE,
      createdAt: T0,
    },
    (opts.members ?? [{ agentId: uuid(), runId: uuid() }]).map((m, position) => ({
      position,
      agentId: m.agentId,
      runId: m.runId ?? null,
      blockedReason: m.blockedReason ?? null,
    })),
  );
}

describe("delegations store", () => {
  it("넣고 읽기 — 새 위임은 gathering, 구성원은 position 순", () => {
    const s = setup();
    const runB = uuid();
    const d = newDelegation(s, {
      members: [
        { agentId: uuid(), runId: runB },
        { agentId: uuid(), blockedReason: "max_turns" },
      ],
    });
    expect(d.status).toBe("gathering");
    expect(d.timedOut).toBe(false);
    expect(d.wakeRunId).toBeNull();
    expect(d.resultText).toBeNull();
    expect(d.closedAt).toBeNull();
    expect(d.deadlineAt?.toISOString()).toBe(DEADLINE.toISOString());
    expect(d.gatheredBy).toBeNull();
    expect(getDelegation(s.db, d.id)).toEqual(d);
    const members = listMembers(s.db, d.id);
    expect(members.map((m) => [m.position, m.runId, m.blockedReason])).toEqual([
      [0, runB, null],
      [1, null, "max_turns"],
    ]);
    expect(getDelegation(s.db, uuid())).toBeUndefined();
  });

  it("마감 없는 위임 — deadlineAt null 왕복, 사람 정리(gatheredBy)도 왕복", () => {
    const s = setup();
    const d = insertDelegation(
      s.db,
      {
        id: uuid(),
        channelId: s.channelId,
        conversationId: s.conversationId,
        threadRootId: null,
        delegatorAgentId: s.agentId,
        delegatorRunId: uuid(),
        deadlineAt: null,
        createdAt: T0,
      },
      [{ position: 0, agentId: uuid(), runId: uuid(), blockedReason: null }],
    );
    expect(d.deadlineAt).toBeNull();
    expect(getDelegation(s.db, d.id)?.deadlineAt).toBeNull();
    expect(updateDelegation(s.db, d.id, { gatheredBy: s.userId }).gatheredBy).toBe(s.userId);
    expect(getDelegation(s.db, d.id)?.gatheredBy).toBe(s.userId);
  });

  it("구성원 칸의 서브세션 — subsessionId 왕복, 런 칸은 null", () => {
    const s = setup();
    const child = seedConversation(s.db, s.channelId);
    const runB = uuid();
    const d = newDelegation(s, { members: [{ agentId: uuid(), runId: runB }] });
    expect(listMembers(s.db, d.id)[0]?.subsessionId).toBeNull();
    const e = insertDelegation(
      s.db,
      {
        id: uuid(),
        channelId: s.channelId,
        conversationId: s.conversationId,
        threadRootId: null,
        delegatorAgentId: s.agentId,
        delegatorRunId: uuid(),
        deadlineAt: null,
        createdAt: T0,
      },
      [{ position: 0, agentId: uuid(), runId: null, subsessionId: child, blockedReason: null }],
    );
    expect(listMembers(s.db, e.id).map((m) => [m.runId, m.subsessionId, m.blockedReason])).toEqual([
      [null, child, null],
    ]);
  });

  it("listOpenDelegations 는 gathering·summarizing 만, 대화로 거른다", () => {
    const s = setup();
    const other = seedConversation(s.db, s.channelId);
    const a = newDelegation(s);
    const b = newDelegation(s);
    const c = newDelegation(s);
    const d = newDelegation(s, { conversationId: other });
    updateDelegation(s.db, b.id, { status: "summarizing" });
    updateDelegation(s.db, c.id, { status: "done", closedAt: T0 });
    expect(
      listOpenDelegations(s.db)
        .map((x) => x.id)
        .sort(),
    ).toEqual([a.id, b.id, d.id].sort());
    expect(listOpenDelegations(s.db, { conversationId: other }).map((x) => x.id)).toEqual([d.id]);
  });

  it("구성원 런·위임자 런·깨우기 런으로 찾는다", () => {
    const s = setup();
    const runB = uuid();
    const runA = uuid();
    const d1 = newDelegation(s, { delegatorRunId: runA, members: [{ agentId: uuid(), runId: runB }] });
    const d2 = newDelegation(s, { delegatorRunId: runA });
    expect(delegationsOfMemberRun(s.db, runB).map((x) => x.id)).toEqual([d1.id]);
    expect(
      delegationsOpenedByRun(s.db, runA)
        .map((x) => x.id)
        .sort(),
    ).toEqual([d1.id, d2.id].sort());
    expect(delegationByWakeRun(s.db, "nope")).toBeUndefined();
    const wake = uuid();
    const updated = updateDelegation(s.db, d2.id, {
      status: "summarizing",
      wakeRunId: wake,
      resultText: "r",
      timedOut: true,
    });
    expect(updated.wakeRunId).toBe(wake);
    expect(updated.timedOut).toBe(true);
    expect(updated.resultText).toBe("r");
    expect(delegationByWakeRun(s.db, wake)?.id).toBe(d2.id);
  });

  it("replaceMemberRun 뒤 그 칸의 runId 가 바뀌고 막힘 사유는 지워진다", () => {
    const s = setup();
    const d = newDelegation(s, {
      members: [
        { agentId: uuid(), runId: uuid() },
        { agentId: uuid(), blockedReason: "max_turns" },
      ],
    });
    const fresh = uuid();
    replaceMemberRun(s.db, d.id, 1, fresh);
    const m = listMembers(s.db, d.id)[1];
    expect(m?.runId).toBe(fresh);
    expect(m?.blockedReason).toBeNull();
    expect(delegationsOfMemberRun(s.db, fresh).map((x) => x.id)).toEqual([d.id]);
  });
});
