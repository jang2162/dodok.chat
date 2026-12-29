import { FakeAdapter } from "@dodok/openclaw-adapter/fake";
import { IssueRunnerTokenResult, RunnerProject, type RunnerProjectCheckResult } from "@dodok/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "../src/app";
import { runnerProjects } from "../src/db/schema";
import { type FakeRunner, startFakeRunner } from "./fakes/fake-runner";
import { bootTestApp, login, userWithRole } from "./helpers/app";

/** 폴더가 없는 프로젝트와 「위치 변경」(현황판 스펙 15절) — 주소와 러너 사이. 규칙은 board.trees.test.ts 가 본다 */
describe("프로젝트의 폴더", () => {
  let app: App;
  let owner: Record<string, string>;
  let member: Record<string, string>;
  let runner: FakeRunner;
  let runnerId: string;
  const missing = new Set<string>();
  const call = async (method: "GET" | "POST", url: string, payload?: object, headers = owner) =>
    app.fastify.inject({
      method,
      url: `/api/v1/orgs/default${url}`,
      headers,
      ...(payload ? { payload } : {}),
    });
  const list = async () =>
    ((await call("GET", `/runners/${runnerId}/projects`)).json() as { projects: unknown[] }).projects.map(
      (p) => RunnerProject.parse(p),
    );
  const add = async (relPath: string) => {
    const res = await call("POST", `/runners/${runnerId}/projects`, { rootId: "src", relPath });
    return RunnerProject.parse((res.json() as { project: unknown }).project);
  };
  beforeAll(async () => {
    app = await bootTestApp({}, { adapters: [new FakeAdapter()], runnerAdapter: true });
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    owner = (await login(app)).headers;
    member = { authorization: `Bearer ${(await userWithRole(app, "mo", "member")).token}` };
    const issued = IssueRunnerTokenResult.parse(
      (await call("POST", "/setup/runner-tokens", { label: "맥북" })).json(),
    );
    runnerId = issued.record.id;
    runner = await startFakeRunner({ url: app.url, token: issued.token });
    runner.onProjectCheck = ({ relPath }): RunnerProjectCheckResult =>
      missing.has(relPath)
        ? { ok: false, reason: "not_found" }
        : { ok: true, isGitRepo: true, isGitTop: true };
  });
  afterAll(async () => {
    runner.close();
    await app.close();
  });

  it("목록을 열면 뒤에서 확인해 까닭을 적고, 돌아오면 지운다. 조금 전에 확인했으면 다시 묻지 않는다", async () => {
    const { id } = await add("gone");
    const issue = async () => (await list()).find((p) => p.id === id)!.pathIssue;
    missing.add("gone");
    const asked = runner.fsRequests.length;
    expect(await issue()).toBeNull();
    await list();
    expect(runner.fsRequests.length).toBe(asked);
    await app.db.update(runnerProjects).set({ pathCheckedAt: null });
    await vi.waitFor(async () => expect(await issue()).toBe("not_found"), { timeout: 5000 });
    missing.delete("gone");
    expect((await call("POST", `/runner-projects/${id}/check`)).json()).toMatchObject({ ok: true });
    expect(await issue()).toBeNull();
  });

  it("위치 변경 — 러너가 확인한 폴더로만. 같은 자리의 다른 프로젝트, 남의 러너, 없는 폴더는 거절한다", async () => {
    const a = await add("from");
    await add("taken");
    const go = async (relPath: string, headers = owner) =>
      call("POST", `/runner-projects/${a.id}/relocate`, { rootId: "src", relPath }, headers);
    missing.add("nowhere");
    expect((await go("nowhere")).statusCode).toBe(400);
    expect((await go("taken")).statusCode).toBe(409);
    expect((await go("to", member)).statusCode).toBe(403);
    expect((await go("../out")).statusCode).toBe(400);
    expect((await list()).find((p) => p.id === a.id)!.relPath).toBe("from");
    const moved = await go("to");
    expect(moved.statusCode).toBe(200);
    expect(RunnerProject.parse((moved.json() as { project: unknown }).project)).toMatchObject({
      relPath: "to",
      pathIssue: null,
      isGit: true,
    });
  });
});
