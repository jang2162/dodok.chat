/** 현황판이 맡긴 일의 워크트리(현황판 스펙 15절) — 자리 고르기, 만들기, 닫을 때 지우기. 러너의 판정은 claude-runner 의 시험이 본다 */
import { AdapterError } from "@dodok/shared";
import type { BoardTreeKept, Run } from "@dodok/shared";
import { and, eq, isNull } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import {
  agents,
  agentSessions,
  boardItems,
  boardProjects,
  channels,
  conversations,
  memberships,
  projectSnapshots,
  runnerProjects,
  runnerTokens,
} from "../src/db/schema";
import { createAgent } from "../src/modules/agents/service";
import { type BoardCaller, closeItem, reopenItem } from "../src/modules/board/service";
import { briefFor, startItem } from "../src/modules/board/start";
import { addMember } from "../src/modules/channels/service";
import { setConversationClosed } from "../src/modules/conversations/service";
import { runnerAgentDefinition } from "../src/modules/runners/definition";
import { archiveRunnerProject, assertRelocatable, relocateProject } from "../src/modules/runners/projects";
import { notePathIssue } from "../src/modules/runners/project-paths";
import { watchBackgroundWork } from "../src/modules/subsessions/working";
import { connectProject } from "../src/modules/board/projects";
import { projectsOf } from "../src/modules/board/project-store";
import { treesByProject } from "../src/modules/board/trees";
import { bootBoard, closing, codeOf } from "./helpers/board";
import { quiet } from "./helpers/db";
import { addTestUser, createRunnerAgentForTest } from "./helpers/seed";

// 시험마다 DB 를 새로 만들고 러너와 여러 번 주고받는다. 바쁜 기계에서는 15초를 넘는다
vi.setConfig({ testTimeout: 60_000 });

async function boot() {
  const t = await bootBoard();
  const { db, runnerTokenId } = t;
  const runnerAgent = async (handle: string, relPath = "app") => {
    const made = await createRunnerAgentForTest(db, {
      workspaceId: t.workspaceId,
      handle,
      relPath,
      runnerTokenId,
    });
    await addMember(db, t.channel.id, { memberType: "agent", memberId: made.agent.id }, t.logger);
    return made;
  };
  const { agent: coder, projectId } = await runnerAgent("coder");
  const { agent: tester } = await runnerAgent("tester");
  await db.update(runnerProjects).set({ isGit: true }).where(eq(runnerProjects.id, projectId));
  await db.update(runnerTokens).set({ ownerUserId: t.userId }).where(eq(runnerTokens.id, runnerTokenId));
  const trees = async () =>
    db.select().from(runnerProjects).where(eq(runnerProjects.origin, "board")).orderBy(runnerProjects.id);
  const live = async () => (await trees()).filter((x) => x.archivedAt === null);
  const placeOf = async (conversationId: string, agent = coder) =>
    (await runnerAgentDefinition(db, t.workspaceId, agent.providerAgentId, runnerTokenId, conversationId))!
      .agent.project!.relPath;
  /** 답을 내고 실행을 끝낸다 */
  let n = 0;
  const answer = async (run: Run) => {
    await t.services.orchestrator.onCanonical(
      {
        outboundId: `out-t-${++n}`,
        conversationId: run.conversationId,
        agentId: coder.providerAgentId,
        sessionKey: run.sessionKey,
        runId: run.id,
        text: "마쳤습니다",
        attachmentIds: [],
        ts: new Date().toISOString(),
      },
      "runner",
      runnerTokenId,
    );
    await t.services.orchestrator.signal(run.id, { kind: "gateway_final" });
    await quiet(db);
  };
  /** 맡은 에이전트가 결과와 함께 닫는다 */
  const done = async (itemId: string, result = "했습니다") => {
    const run: Run = await t.runOf(await t.subOf(itemId));
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await t.services.subsessions.reserveCloseByRun({ run, result });
    await answer(run);
  };
  const close = async (itemId: string, over: { treeIgnoredKey?: string; force?: boolean } = {}) => {
    const { version } = await t.at(itemId);
    await closeItem(t.deps, t.caller, itemId, { version, status: "done", text: "끝", force: false, ...over });
    await quiet(db);
    await t.later(0);
  };
  /** 하나는 프로젝트에서, 하나는 새 워크트리에서 */
  const two = async () => {
    const a = await t.add("하나");
    const b = await t.add("둘");
    await t.start(a.id, coder);
    await t.start(b.id, coder);
    return { a, b };
  };
  const tree = async (itemId: string) => (await t.at(itemId)).tree;
  return {
    ...t,
    runnerAgent,
    coder,
    tester,
    projectId,
    trees,
    live,
    placeOf,
    answer,
    done,
    close,
    two,
    tree,
  };
}

type Stage = Awaited<ReturnType<typeof boot>>;

describe("자리", () => {
  it("비어 있으면 프로젝트에서, 다른 일이 있으면 새 워크트리에서. 맡기는 글에 브랜치와 커밋하라는 말이 붙는다", async () => {
    const t = await boot();
    const { a, b } = await t.two();
    expect(await t.placeOf(await t.subOf(a.id))).toBe("app");
    expect((await t.at(a.id)).tree).toBeUndefined();
    const { branch } = (await t.tree(b.id))!;
    expect(branch).toMatch(/^dodok\/2-[0-9a-f]{6}$/);
    expect(await t.placeOf(await t.subOf(b.id))).toBe(`app/.worktrees/${branch.slice("dodok/".length)}`);
    const [first, second] = t.runnerAdapter.calls.send.map((d) => d.message.text);
    expect(first).not.toContain("워크트리");
    expect(second).toContain(`브랜치 ${branch}`);
    expect(second).toContain("커밋하고, push와 병합은 하지 마세요");
    // 워크트리에서 하는 일은 프로젝트의 자리를 차지하지 않는다
    await t.done(a.id);
    const c = await t.add("셋");
    await t.start(c.id, t.tester);
    expect(await t.placeOf(await t.subOf(c.id), t.tester)).toBe("app");
  });

  it("창이 보이는 글과 실제로 보내는 글이 같다", async () => {
    const t = await boot();
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    const shown = await briefFor(t.deps, t.caller, b.id);
    const place = shown.places.find((p) => p.agentId === t.coder.id)!;
    expect(place.tree).toMatchObject({ ok: true, resumes: false });
    await t.start(b.id, t.coder);
    expect(t.runnerAdapter.calls.send.at(-1)!.message.text).toContain(`${shown.brief}\n\n${place.note}`);
    // OpenClaw 에이전트는 자리를 고르지 않는다
    expect(shown.places.some((p) => p.agentId === t.dev.id)).toBe(false);
  });

  it("사람이 자리를 고를 수 있다. 바쁜 프로젝트를 고르면 거절한다", async () => {
    const t = await boot();
    const a = await t.add("하나");
    const start = async (id: string, place: "project" | "worktree") =>
      startItem(t.deps, t.caller, id, {
        agentId: t.coder.id,
        contentVersion: (await t.at(id)).contentVersion,
        place,
      });
    await start(a.id, "worktree");
    expect(await t.live()).toHaveLength(1);
    await start((await t.add("둘")).id, "project");
    const c = await t.add("셋");
    expect(await codeOf(start(c.id, "project"))).toBe("CONFLICT");
    expect((await t.at(c.id)).status).toBe("planned");
  });

  it.each<[string, string, (t: Stage) => unknown]>([
    [
      "git 저장소가 아니면",
      "not_git",
      async (t) =>
        t.db.update(runnerProjects).set({ isGit: false }).where(eq(runnerProjects.id, t.projectId)),
    ],
    ["러너가 꺼져 있으면", "offline", (t) => (t.runners.connected = false)],
    ["옛 러너면", "outdated", (t) => (t.runners.knows = false)],
  ])("%s 지금처럼 하나씩이고 까닭을 말한다", async (_, why, act) => {
    const t = await boot();
    await act(t);
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    const shown = await briefFor(t.deps, t.caller, b.id);
    expect(shown.places[0]!.tree).toEqual({ ok: false, why });
    await expect(t.start(b.id, t.coder)).rejects.toMatchObject({ body: { code: "CONFLICT" } });
    expect(await t.trees()).toEqual([]);
  });

  it("한 프로젝트에 다섯까지. 치우면 다시 만든다", async () => {
    const t = await boot();
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const { id } = await t.add(`일 ${i}`);
      await t.start(id, t.coder);
      ids.push(id);
    }
    expect(await t.live()).toHaveLength(5);
    const last = await t.add("일곱째");
    await expect(t.start(last.id, t.coder)).rejects.toThrow(/5개까지/);
    await t.done(ids[1]!);
    await t.close(ids[1]!);
    await t.start(last.id, t.coder);
    expect(await t.live()).toHaveLength(5);
  });

  it("다른 프로젝트의 에이전트를 그 서브세션에서 불러도 자기 프로젝트에서 실행한다", async () => {
    const t = await boot();
    const { b } = await t.two();
    const { agent: other } = await t.runnerAgent("other", "다른-곳");
    const sub = await t.subOf(b.id);
    expect(await t.placeOf(sub, other)).toBe("다른-곳");
    expect(await t.placeOf(sub, t.tester)).toMatch(/\.worktrees/);
  });
});

describe("만드는 동안", () => {
  it("만들지 못하면 아무것도 맡기지 않고, 적어 둔 것도 치운다", async () => {
    const t = await boot();
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    for (const reason of ["filters", "git_failed", "target_exists"] as const) {
      t.runners.onCreate = async () => ({ ok: false, reason });
      await expect(t.start(b.id, t.coder), reason).rejects.toMatchObject({ body: { code: "VALIDATION" } });
      await t.later(0);
      expect(await t.live(), reason).toEqual([]);
    }
    const item = await t.at(b.id);
    expect(item).toMatchObject({ status: "planned", links: [] });
    expect(item.activities.map((a) => a.kind)).toEqual(["created"]);
  });

  it("그 자리에 남의 폴더가 있어 못 만들었으면 러너가 그것을 지우지 않는다", async () => {
    const t = await boot();
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    t.runners.onCreate = async (req) => {
      t.runners.folders.set(req.target.relPath, { ...req, mark: t.userId });
      return { ok: false, reason: "target_exists" };
    };
    await expect(t.start(b.id, t.coder)).rejects.toThrow();
    await t.later(0);
    expect(t.runners.folders.size).toBe(1);
    expect(await t.live()).toEqual([]);
  });

  it("러너가 늦으면 맡기지 않고, 늦게 만든 것을 나중에 치운다", async () => {
    const t = await boot();
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    t.runners.connected = true;
    t.runners.onCreate = async (req) => {
      t.runners.folders.set(req.target.relPath, req);
      throw new AdapterError("TIMEOUT", "late");
    };
    expect(await codeOf(t.start(b.id, t.coder))).toBe("ADAPTER_UNAVAILABLE");
    await t.later(0);
    expect(t.runners.folders.size).toBe(0);
    expect((await t.at(b.id)).status).toBe("planned");
  });

  it("그사이 글이 바뀌면 맡기지 않고 치운다. DB 의 줄도 막지 않는다", async () => {
    const t = await boot();
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    t.runners.onCreate = async () => {
      const { editItem } = await import("../src/modules/board/service");
      await editItem(t.deps, t.caller, b.id, { contentVersion: b.contentVersion, title: "바뀐 제목" });
      return { ok: true };
    };
    expect(await codeOf(t.start(b.id, t.coder))).toBe("CONFLICT");
    await t.later(0);
    expect(await t.live()).toEqual([]);
    expect(t.runners.folders.size).toBe(0);
    expect((await t.at(b.id)).status).toBe("planned");
  });

  it("둘이 같은 항목을 동시에 맡기면 하나만 되고, 그 일이 쓰는 워크트리는 남는다", async () => {
    const t = await boot();
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    const results = await Promise.allSettled([t.start(b.id, t.coder), t.start(b.id, t.tester)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await t.later(0);
    expect(await t.live()).toHaveLength(1);
    expect(t.runners.folders.size).toBe(1);
    expect((await t.at(b.id)).links.filter((l) => l.kind === "conversation")).toHaveLength(1);
  });

  /** 러너가 답할 때까지 붙든다 */
  const held = () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    return { gate, release: () => release() };
  };
  it("만드는 동안 다른 사람이 같은 항목을 맡기면 거절한다. 폴더가 생기기 전에 실행하지 않는다", async () => {
    const t = await boot();
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    const { gate, release } = held();
    t.runners.onCreate = async () => (await gate, { ok: true });
    const first = t.start(b.id, t.coder);
    await vi.waitFor(async () => expect(await t.live()).toHaveLength(1));
    expect(await codeOf(t.start(b.id, t.tester))).toBe("CONFLICT");
    expect((await t.at(b.id)).links).toEqual([]);
    release();
    expect((await first).status).toBe("in_progress");
    expect(t.runners.folders.size).toBe(1);
  });
  it("늦어서 만들었는지 모르는 것은 이어 쓰지 않는다 — 치운 뒤에 새로 만든다", async () => {
    const t = await boot();
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    const made: string[] = [];
    const removing = t.runners.onRemove;
    t.runners.onCreate = async () => {
      throw new AdapterError("TIMEOUT", "late");
    };
    t.runners.boardTreeRemove = async () => {
      throw new AdapterError("TIMEOUT", "late");
    };
    expect(await codeOf(t.start(b.id, t.coder))).toBe("ADAPTER_UNAVAILABLE");
    t.runners.onCreate = async (req) => (made.push(req.mark), { ok: true });
    // 치우지 못했으면 맡기지 않는다
    expect(await codeOf(t.start(b.id, t.coder))).toBe("ADAPTER_UNAVAILABLE");
    expect(made).toEqual([]);
    t.runners.boardTreeRemove = async (_token, req) => removing(req);
    expect((await t.start(b.id, t.coder)).status).toBe("in_progress");
    expect(made).toHaveLength(1);
    expect(await t.live()).toHaveLength(1);
  });
  it("하던 폴더가 없어졌으면 남은 브랜치로 새로 만든다. 잃는 커밋이 있으면 맡기지 않고 말한다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    const [before] = await t.live();
    t.runners.folders.clear();
    t.runners.onRemove = async () => ({ ok: true, branchDeleted: false });
    const made: string[] = [];
    t.runners.onCreate = async (req) => (made.push(req.branch), { ok: true });
    await t.services.board.trees.refresh(b.id);
    expect(await t.tree(b.id)).toMatchObject({ state: "removed" });
    await t.start(b.id, t.coder);
    expect(made).toEqual([before!.branch]);
    expect((await t.live())[0]!.id).not.toBe(before!.id);
    // 화면을 열지 않아 없어진 것을 모를 때도
    const c = await t.add("셋");
    await t.start(c.id, t.coder);
    await t.done(c.id);
    const lost = t.runners.folders;
    for (const [k, v] of lost) if (v.branch.includes("dodok/3-")) lost.delete(k);
    await t.start(c.id, t.coder);
    expect(made).toHaveLength(3);
  });
  it("에이전트가 한 번에 여러 항목을 맡겨도 같은 폴더에 둘을 넣지 않고, 다섯을 넘기지 않는다", async () => {
    const t = await boot();
    const parent = await t.add("나누는 일");
    await t.start(parent.id, t.dev);
    const run = await t.runOf(await t.subOf(parent.id));
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    const [a, b] = [await t.add("하나"), await t.add("둘")];
    const open = async (...pairs: [string, { id: string }][]) =>
      t.tool(run, "open_subsessions", {
        targets: pairs.map(([boardItemId, x]) => ({
          agentId: x.id,
          brief: "하세요",
          title: "일",
          boardItemId,
        })),
      });
    expect((await open([a.id, t.coder], [b.id, t.tester])).ok).toBe(true);
    const places = [await t.placeOf(await t.subOf(a.id)), await t.placeOf(await t.subOf(b.id), t.tester)];
    expect(places.filter((p) => p === "app")).toHaveLength(1);
    for (let i = (await t.live()).length; i < 4; i++) await t.start((await t.add(`채우기${i}`)).id, t.coder);
    const [c, d] = [await t.add("다섯째"), await t.add("여섯째")];
    expect((await open([c.id, t.coder], [d.id, t.tester])).ok).toBe(false);
    await t.later(0);
    expect((await t.live()).length).toBeLessThanOrEqual(5);
    expect((await t.at(c.id)).status).toBe("planned");
  });
  it("만들지도 치우지도 못한 것은 치워질 때까지 다시 시도한다", async () => {
    const t = await boot();
    await t.start((await t.add("하나")).id, t.coder);
    const b = await t.add("둘");
    t.runners.onCreate = async (req) => {
      t.runners.folders.set(req.target.relPath, req);
      return { ok: false, reason: "git_failed" };
    };
    t.runners.onRemove = async () => ({ ok: false, reason: "git_failed" });
    await expect(t.start(b.id, t.coder)).rejects.toThrow();
    await t.later(0);
    expect(await t.live()).toHaveLength(1);
    t.runners.onRemove = async () => ({ ok: true, branchDeleted: true });
    await t.later(60_000);
    expect(await t.live()).toEqual([]);
  });

  it("만들고 나서 서버가 꺼졌으면 나중에 치운다", async () => {
    const t = await boot();
    const { b } = await t.two();
    const [made] = await t.live();
    await t.db
      .update(conversations)
      .set({ worktreeProjectId: null })
      .where(eq(conversations.id, await t.subOf(b.id)));
    await t.later(60_000);
    expect(await t.live()).toHaveLength(1);
    await t.later(5 * 60_000);
    expect(await t.live()).toEqual([]);
    expect(t.runners.removals.at(-1)).toMatchObject({ mark: made!.id, ignoredKey: null });
  });
});

describe("닫을 때", () => {
  it("끝난 일의 워크트리를 지우고 브랜치가 남았다고 적는다. 그 서브세션은 다시 열 수 없다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    expect(t.runners.removals).toEqual([]);
    await t.close(b.id);
    expect(t.runners.folders.size).toBe(0);
    const item = await t.at(b.id);
    expect(item.tree).toMatchObject({ state: "removed", branchDeleted: false });
    expect(item.activities.at(-1)).toMatchObject({ kind: "tree_removed" });
    expect(item.activities.at(-1)!.text).toContain(item.tree!.branch);
    const sub = await t.subOf(b.id);
    const reopen = setConversationClosed(closing(t), {
      conversationId: sub,
      byUserId: t.userId,
      closed: false,
    });
    await expect(reopen).rejects.toThrow(/워크트리를 삭제해/);
    // 지운 뒤에도 프로젝트 폴더로 보내지 않는다
    expect(await t.placeOf(sub)).toMatch(/\.worktrees/);
  });

  it("다시 열고 다시 맡기면 같은 브랜치에서 이어 한다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    await t.close(b.id);
    const { branch } = (await t.tree(b.id))!;
    await reopenItem(t.deps, t.caller, b.id, (await t.at(b.id)).version);
    await t.start(b.id, t.coder);
    expect(await t.tree(b.id)).toMatchObject({ state: "active", branch });
    expect([...t.runners.folders.values()].map((f) => f.branch)).toEqual([branch]);
  });

  it.each<[BoardTreeKept, RegExp]>([
    ["dirty", /커밋하지 않은 파일/],
    ["lost", /어느 브랜치에도 없는 커밋/],
    ["ignored", /git이 무시하는 파일이 있습니다: \.env, data\/ 외 1개/],
    ["nested", /다른 워크트리/],
    ["branch_changed", /다른 브랜치/],
    ["not_ours", /확인하지 못했습니다/],
    ["git_failed", /확인하지 못했습니다/],
  ])("러너가 %s 라고 하면 남기고 까닭을 적고, 되풀이해 묻지 않는다", async (reason, text) => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    t.runners.onRemove = async () => ({
      ok: false,
      reason,
      status: { ...t.runners.treeStatus, ignored: { names: [".env", "data/"], count: 3, key: "k" } },
    });
    await t.close(b.id);
    await t.later(60_000);
    expect(t.runners.removals).toHaveLength(1);
    expect(await t.tree(b.id)).toMatchObject({ state: "kept", reason });
    expect((await t.at(b.id)).activities.at(-1)).toMatchObject({ kind: "tree_kept" });
    expect((await t.at(b.id)).activities.at(-1)!.text).toMatch(text);
  });

  it("함께 지운 빌드 결과의 이름을 적는다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    t.runners.onRemove = async () => ({
      ok: true,
      branchDeleted: false,
      status: { ...t.runners.treeStatus, built: { names: ["coverage/", "dist/"], count: 12 } },
    });
    await t.close(b.id);
    expect((await t.at(b.id)).activities.at(-1)).toMatchObject({
      kind: "tree_removed",
      text: expect.stringContaining("빌드 결과도 삭제했습니다: coverage/, dist/ 외 10개"),
    });
  });

  it("무시하는 파일은 화면에서 본 목록을 함께 보낼 때만 지운다. 도구로 닫으면 보내지 못한다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    await t.close(b.id, { treeIgnoredKey: "seen" });
    expect(t.runners.removals.at(-1)).toMatchObject({ ignoredKey: "seen" });
    // 에이전트가 닫는다
    const c = await t.add("셋");
    await t.start(c.id, t.coder);
    await t.done(c.id);
    const d = await t.add("닫는 일");
    await t.start(d.id, t.dev);
    const run = await t.runOf(await t.subOf(d.id));
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    const args = {
      itemId: c.id,
      action: "close",
      version: (await t.at(c.id)).version,
      status: "done",
      text: "끝",
    };
    const guessed = await t.tool(run, "update_board_item", { ...args, treeIgnoredKey: "guess" });
    expect(guessed.ok).toBe(false);
    t.runners.onRemove = async () => ({
      ok: false,
      reason: "ignored",
      status: { ...t.runners.treeStatus, ignored: { names: [".env"], count: 1, key: "k" } },
    });
    expect((await t.tool(run, "update_board_item", args)).ok).toBe(true);
    await t.later(0);
    expect(t.runners.removals.at(-1)).toMatchObject({ ignoredKey: null });
    expect((await t.at(c.id)).activities.at(-1)!.text).toContain(".env");
  });

  it("워크트리를 모르는 옛 서버에서 닫은 항목의 것도 다시 올리면 치운다. 남기기로 한 것은 다시 묻지 않는다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    await t.db.update(boardItems).set({ status: "done" }).where(eq(boardItems.id, b.id));
    await t.later(0);
    expect(await t.live()).toEqual([]);
    const c = await t.add("셋");
    await t.start(c.id, t.coder);
    await t.done(c.id);
    t.runners.onRemove = async () => ({ ok: false, reason: "dirty" });
    await t.close(c.id);
    const asked = t.runners.removals.length;
    await t.later(60_000);
    expect(t.runners.removals).toHaveLength(asked);
  });
  it("직접 지울 수 없는 사람이 닫으면 무시하는 파일을 함께 지우지 않는다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    const other = await addTestUser(t.db, "other");
    const { version } = await t.at(b.id);
    await closeItem(t.deps, { reader: other, by: { type: "user", id: other }, userId: other }, b.id, {
      version,
      status: "done",
      text: "끝",
      force: false,
      treeIgnoredKey: "seen",
    });
    await quiet(t.db);
    await t.later(0);
    expect(t.runners.removals.at(-1)).toMatchObject({ ignoredKey: null });
  });
  it("이미 없던 것이면 커밋이 남았다고 단정하지 않는다. 폴더를 두고 뺀 것은 삭제했다고 하지 않는다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    t.runners.folders.clear();
    await t.close(b.id);
    expect((await t.at(b.id)).activities.at(-1)!.text).toMatch(/커밋했다면/);
    const c = await t.add("셋");
    await t.start(c.id, t.coder);
    await t.done(c.id);
    const [tree] = await t.live();
    await archiveRunnerProject(t.db, null, { workspaceId: t.workspaceId, id: tree!.id, keepFolder: true });
    expect(await t.tree(c.id)).toMatchObject({ state: "removed", folderKept: true });
  });
  it("워크트리가 없어 실패하면 멈춤의 까닭이 프로젝트가 아니라 워크트리다", async () => {
    const t = await boot();
    const { b } = await t.two();
    const run = await t.runOf(await t.subOf(b.id));
    await t.services.orchestrator.signal(run.id, {
      kind: "gateway_error",
      code: "RUNNER_CEILING",
      message: "path:not_found",
    });
    await quiet(t.db);
    await t.later(3 * 60_000);
    expect((await t.at(b.id)).attentionText).toMatch(/워크트리/);
  });

  it("러너가 꺼져 있으면 켜진 뒤에, 쓰는 중이면 끝난 뒤에 지운다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    t.runners.connected = false;
    await t.close(b.id);
    await t.later(60_000);
    expect(t.runners.removals).toEqual([]);
    expect(await t.tree(b.id)).toMatchObject({ state: "removing" });
    t.runners.connected = true;
    t.runners.onRemove = async () => ({ ok: false, reason: "in_use" });
    await t.later(60_000);
    expect(await t.tree(b.id)).toMatchObject({ state: "removing" });
    t.runners.onRemove = async () => ({ ok: true, branchDeleted: true });
    await t.later(60_000);
    expect(await t.tree(b.id)).toMatchObject({ state: "removed", branchDeleted: true });
    expect((await t.at(b.id)).activities.filter((x) => x.kind === "tree_removed")).toHaveLength(1);
  });

  it("답을 못 받았으면 다시 묻는다 — 이미 지웠으면 러너가 없다고 답한다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    t.runners.onRemove = async (req) => {
      t.runners.folders.delete(req.target.relPath);
      throw new AdapterError("TIMEOUT", "late");
    };
    await t.close(b.id);
    await t.later(60_000);
    expect(await t.tree(b.id)).toMatchObject({ state: "removed" });
  });

  it("강제로 닫아 서브세션이 열려 있거나 실행이 남았으면 묻지도 않는다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.close(b.id, { force: true });
    await t.later(60_000);
    expect(t.runners.removals).toEqual([]);
    expect(await t.live()).toHaveLength(1);
    // 서브세션은 닫혔지만 실행이 아직 끝나지 않았다
    const sub = await t.subOf(b.id);
    await t.db.update(conversations).set({ closedAt: new Date() }).where(eq(conversations.id, sub));
    await t.later(60_000);
    expect(t.runners.removals).toEqual([]);
    const run = await t.runOf(sub);
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await t.answer(run);
    await t.later(60_000);
    expect(t.runners.removals).toHaveLength(1);
  });

  it("지우기 전에 다시 열면 지우지 않는다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    t.runners.connected = false;
    await t.close(b.id);
    await reopenItem(t.deps, t.caller, b.id, (await t.at(b.id)).version);
    t.runners.connected = true;
    expect((await t.live())[0]).toMatchObject({ removeRequestedAt: null, removeIgnoredKey: null });
    await t.later(60_000);
    expect(t.runners.removals).toEqual([]);
    expect(await t.tree(b.id)).toMatchObject({ state: "active" });
  });

  it("지워 달라는 표시가 남아 있어도 열린 항목의 것은 지우지 않는다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    const [made] = await t.live();
    await t.db
      .update(runnerProjects)
      .set({ removeRequestedAt: new Date() })
      .where(eq(runnerProjects.id, made!.id));
    await t.later(60_000);
    expect(t.runners.removals).toEqual([]);
    expect((await t.live())[0]).toMatchObject({ removeRequestedAt: null });
  });

  it("항목을 닫았어도 서브세션이 열려 있으면, 실행이 끝났어도 남긴다", async () => {
    const t = await boot();
    const { b } = await t.two();
    const run = await t.runOf(await t.subOf(b.id));
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await t.answer(run);
    await t.close(b.id, { force: true });
    await t.later(60_000);
    expect(t.runners.removals).toEqual([]);
    await setConversationClosed(closing(t), {
      conversationId: await t.subOf(b.id),
      byUserId: t.userId,
      closed: true,
    });
    await t.later(60_000);
    expect(t.runners.removals).toHaveLength(1);
  });

  it("그 폴더를 쓰는 다른 프로젝트가 있으면 러너에 묻지도 않고 남긴다", async () => {
    const t = await boot();
    const { b } = await t.two();
    const [made] = await t.live();
    await t.runnerAgent("inner", `${made!.relPath}/packages/web`);
    await t.done(b.id);
    await t.close(b.id);
    expect(t.runners.removals).toEqual([]);
    expect(await t.tree(b.id)).toMatchObject({ state: "kept", reason: "nested" });
  });

  it("서버를 다시 띄워도 지워 달라던 것을 이어 지운다", async () => {
    const t = await boot();
    const { b } = await t.two();
    await t.done(b.id);
    t.runners.connected = false;
    await t.close(b.id);
    t.runners.connected = true;
    const again = await t.make();
    await again.board.trees.sweep();
    expect(await t.tree(b.id)).toMatchObject({ state: "removed" });
  });
});

describe("프로젝트의 위치 변경", () => {
  it("도는 실행이나 워크트리가 있으면 거절한다. 없으면 바꾸고 에이전트의 러너 세션을 새로 연다", async () => {
    const t = await boot();
    const { a, b } = await t.two();
    const row = async () =>
      (await t.db.select().from(runnerProjects).where(eq(runnerProjects.id, t.projectId)))[0]!;
    const move = async () =>
      relocateProject(t.db, {
        workspaceId: t.workspaceId,
        id: t.projectId,
        rootId: (await row()).rootId,
        relPath: "moved",
        byUserId: t.userId,
        isGit: true,
      });
    const reason = async (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: { body: { details?: { reason?: string } } }) => e.body.details?.reason,
      );
    expect(await reason(move())).toBe("active_worktrees");
    await t.done(b.id);
    await t.close(b.id);
    // 하나는 아직 프로젝트 폴더에서 도는 중이다
    expect(await reason(move())).toBe("running");
    await t.done(a.id);
    await t.db.update(agentSessions).set({ providerSessionId: "old", deliveredUpTo: new Date() });
    await t.db
      .update(runnerProjects)
      .set({ pathIssue: "not_found" })
      .where(eq(runnerProjects.id, t.projectId));
    expect((await row()).relPath).toBe("app");
    expect(await reason(move())).toBe("ok");
    expect(await row()).toMatchObject({ relPath: "moved", pathIssue: null });
    const sessions = await t.db.select().from(agentSessions).where(eq(agentSessions.agentId, t.coder.id));
    expect(sessions.length).toBeGreaterThan(0);
    for (const s of sessions) expect([s.providerSessionId, s.deliveredUpTo]).toEqual([null, null]);
    // 워크트리에서 하던 일은 앞 자리 그대로다
    expect(await t.placeOf(await t.subOf(b.id))).toContain("app/.worktrees");
  });
  it("읽는 사이 위치가 바뀌었으면 앞 저장소의 답을 저장하지 않는다", async () => {
    const t = await boot();
    await connectProject(t.deps, { ...t.caller, userId: t.userId }, t.board.id, {
      projectId: t.projectId,
      includePrs: false,
    });
    const status = { branch: "old-secret", changed: 0, unpushed: null };
    t.runners.answer = async () => {
      await t.db.update(runnerProjects).set({ relPath: "new" }).where(eq(runnerProjects.id, t.projectId));
      return { ok: true, status };
    };
    await t.services.board.reads.refresh(t.board.id);
    expect(await t.db.select().from(projectSnapshots)).toEqual([]);
    t.runners.answer = async () => ({ ok: true, status });
    await t.services.board.reads.refresh(t.board.id);
    expect(await t.db.select().from(projectSnapshots)).toHaveLength(1);
  });
  it("백그라운드 작업이 남아 있으면 거절한다", async () => {
    const t = await boot();
    const a = await t.add("하나");
    await t.start(a.id, t.coder);
    await t.done(a.id);
    const at = (await t.db.select().from(runnerProjects).where(eq(runnerProjects.id, t.projectId)))[0]!;
    watchBackgroundWork(t.db, () => true);
    await expect(assertRelocatable(t.db, at, t.userId)).rejects.toMatchObject({
      body: { details: { reason: "running" } },
    });
    watchBackgroundWork(t.db, () => false);
    await assertRelocatable(t.db, at, t.userId);
  });
  it("현황판에 연결한 프로젝트는 러너의 소유자만 바꾼다", async () => {
    const t = await boot();
    const other = "0199a000-0000-7000-8000-00000000beef";
    const at = (await t.db.select().from(runnerProjects).where(eq(runnerProjects.id, t.projectId)))[0]!;
    await assertRelocatable(t.db, at, other);
    await connectProject(t.deps, { ...t.caller, userId: t.userId }, t.board.id, {
      projectId: t.projectId,
      includePrs: false,
    });
    await expect(assertRelocatable(t.db, at, other)).rejects.toMatchObject({ body: { code: "FORBIDDEN" } });
    await assertRelocatable(t.db, at, t.userId);
  });
  it("현황판의 워크트리는 서브세션을 닫은 뒤 폴더를 두고 목록에서만 뺄 수 있다. 러너에 지우라고 하지 않는다", async () => {
    const t = await boot();
    const { b } = await t.two();
    const [tree] = await t.live();
    const keep = async () =>
      archiveRunnerProject(t.db, null, { workspaceId: t.workspaceId, id: tree!.id, keepFolder: true });
    await expect(keep()).rejects.toMatchObject({ body: { details: { reason: "board_tree_open" } } });
    await t.done(b.id);
    expect((await keep()).archivedAt).not.toBeNull();
    await t.close(b.id);
    expect(t.runners.removals).toEqual([]);
    expect(t.runners.folders.size).toBe(1);
  });
});

describe("화면에 보이는 것", () => {
  it("프로젝트 줄 — 이 현황판의 워크트리는 항목과 함께, 다른 채널의 것은 수만", async () => {
    const t = await boot();
    const { b } = await t.two();
    await connectProject(t.deps, { ...t.caller, userId: t.userId }, t.board.id, {
      projectId: t.projectId,
      includePrs: false,
    });
    expect((await projectsOf(t.db, t.board.id))[0]).toMatchObject({
      trees: [{ itemId: b.id, number: 2, status: "in_progress", state: "active" }],
      otherTrees: 0,
    });
    const elsewhere = await treesByProject(t.db, "0199a000-0000-7000-8000-00000000dead", [t.projectId]);
    expect(elsewhere.get(t.projectId)).toEqual({ trees: [], otherTrees: 1 });
    // 비공개 채널의 것은 수로도 나오지 않는다 — 그 채널에서는 그대로 보인다
    await t.db.update(channels).set({ kind: "private" }).where(eq(channels.id, t.board.channelId));
    expect((await treesByProject(t.db, "0199a000-0000-7000-8000-00000000dead", [t.projectId])).size).toBe(0);
    expect((await projectsOf(t.db, t.board.id))[0]).toMatchObject({ trees: [{ itemId: b.id }] });
  });
  it("아직 시작하지 않은 실행은 순서를 기다리는 것으로", async () => {
    const t = await boot();
    const a = await t.add("하나");
    await t.start(a.id, t.coder);
    expect((await t.at(a.id)).queuedSince).toBeDefined();
    const run = await t.runOf(await t.subOf(a.id));
    await t.services.orchestrator.signal(run.id, { kind: "gateway_started" });
    await quiet(t.db);
    expect((await t.at(a.id)).queuedSince).toBeUndefined();
  });
  it("프로젝트의 브랜치와 바뀐 수는 이 현황판에 연결돼 있고 방금 읽은 것만", async () => {
    const t = await boot();
    const a = await t.add("하나");
    const place = async () =>
      (await briefFor(t.deps, t.caller, a.id)).places.find((p) => p.agentId === t.coder.id);
    await connectProject(t.deps, { ...t.caller, userId: t.userId }, t.board.id, {
      projectId: t.projectId,
      includePrs: false,
    });
    const read = (fetchedAt: Date) => ({
      projectId: t.projectId,
      triedAt: fetchedAt,
      fetchedAt,
      status: { branch: "secret", changed: 7, unpushed: null, fetchedAt: null } as never,
    });
    const now = new Date(t.deps.now!());
    await t.db.insert(projectSnapshots).values(read(now));
    expect(await place()).toMatchObject({ from: "secret", changed: 7 });
    await t.db.update(projectSnapshots).set(read(new Date(now.getTime() - 60 * 60_000)));
    expect(await place()).not.toHaveProperty("from");
    await t.db.update(projectSnapshots).set(read(now));
    await t.db.delete(boardProjects);
    expect(await place()).not.toHaveProperty("from");
  });
  it("폴더가 없는 프로젝트의 에이전트를 맡기기 전에", async () => {
    const t = await boot();
    const a = await t.add("하나");
    expect((await briefFor(t.deps, t.caller, a.id)).gone).toEqual([]);
    await notePathIssue(t.db, t.coder.id, "not_found");
    const { gone } = await briefFor(t.deps, t.caller, a.id);
    expect(gone.map((g) => g.agentId)).toContain(t.coder.id);
  });
});

describe("사람의 것은 건드리지 않는다", () => {
  it("러너에 보내는 것은 현황판이 만든 것뿐이다. 사람의 워크트리와 프로젝트는 어떤 길로도 가지 않는다", async () => {
    const t = await boot();
    const { a, b } = await t.two();
    const { agent, projectId: human } = await t.runnerAgent("human", "app/.worktrees/human");
    await t.db.update(agents).set({ archivedAt: new Date() }).where(eq(agents.id, agent.id));
    await t.db
      .update(runnerProjects)
      .set({
        parentProjectId: t.projectId,
        branch: "human",
        removeRequestedAt: new Date(),
        boardItemId: b.id,
      })
      .where(eq(runnerProjects.id, human));
    await t.done(a.id);
    await t.done(b.id);
    await t.close(a.id);
    await t.close(b.id);
    await t.later(10 * 60_000);
    const mine = (await t.trees()).map((x) => x.id);
    expect(t.runners.removals.map((r) => r.mark)).toEqual(mine);
    const kept = await t.db
      .select({ id: runnerProjects.id })
      .from(runnerProjects)
      .where(and(isNull(runnerProjects.archivedAt), isNull(runnerProjects.origin)));
    expect(kept.map((x) => x.id).sort()).toEqual([t.projectId, human].sort());
  });

  it("연결 화면의 보관으로는 지우지 못하고, 에이전트를 묶을 수도 없다", async () => {
    const t = await boot();
    await t.two();
    const [made] = await t.live();
    for (const keepFolder of [false, true])
      await expect(
        archiveRunnerProject(t.db, null, { workspaceId: t.workspaceId, id: made!.id, keepFolder }),
      ).rejects.toThrow(keepFolder ? /서브세션이 열려/ : /그 항목을 닫으면/);
    await expect(
      createAgent(t.db, {
        workspaceId: t.workspaceId,
        provider: "runner",
        runnerProjectId: made!.id,
        program: "claude",
        handle: "x",
        name: "x",
      }),
    ).rejects.toThrow(/에이전트를 만들 수 없습니다/);
  });

  it("직접 지우기는 맡긴 사람, 러너의 소유자, 관리자만. 열린 항목에서는 못 한다", async () => {
    const t = await boot();
    const { b } = await t.two();
    const keeper = t.services.board.trees;
    expect(await codeOf(keeper.removeByPerson(b.id, t.userId, null))).toBe("CONFLICT");
    await t.done(b.id);
    t.runners.onRemove = async () => ({ ok: false, reason: "dirty" });
    await t.close(b.id);
    const stranger = await addTestUser(t.db, "mia");
    await t.db
      .insert(memberships)
      .values({ id: crypto.randomUUID(), workspaceId: t.workspaceId, userId: stranger, role: "member" });
    expect(await codeOf(keeper.removeByPerson(b.id, stranger, null))).toBe("FORBIDDEN");
    const seen: BoardCaller = { ...t.caller, reader: stranger, userId: stranger };
    expect(seen.userId).toBe(stranger);
    // 아직 커밋하지 않은 파일이 있으면 사람이 시켜도 남긴다
    await keeper.removeByPerson(b.id, t.userId, null);
    expect(await t.tree(b.id)).toMatchObject({ state: "kept", reason: "dirty", mayRemove: true });
    t.runners.onRemove = async () => ({ ok: true, branchDeleted: false });
    await keeper.removeByPerson(b.id, t.userId, null);
    expect(await t.tree(b.id)).toMatchObject({ state: "removed" });
  });
});
