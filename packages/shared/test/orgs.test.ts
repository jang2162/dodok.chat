import { describe, expect, it } from "vitest";
import { apiErrorOfProblem, ErrorCode, legacyPath, orgPath, problemOf } from "../src";

describe("orgPath", () => {
  it.each([
    ["/channels", "/orgs/default/channels"],
    ["/attachments?channelId=a", "/orgs/default/attachments?channelId=a"],
    ["/people", "/orgs/default/people"],
    ["/setup/status", "/orgs/default/setup/status"],
    ["/setup/runner-tokens", "/orgs/default/setup/runner-tokens"],
    ["/setup/runner-tokens/x/reissue", "/orgs/default/setup/runner-tokens/x/reissue"],
    ["/me/unread", "/orgs/default/unread"],
    ["/me/sidebar", "/orgs/default/sidebar"],
    ["/me/avatar", "/orgs/default/profile/avatar"],
    ["/me/status?x=1", "/orgs/default/profile/status?x=1"],
  ])("%s 는 조직의 것이다", (legacy, current) => {
    expect(orgPath(legacy)).toBe(current);
    expect(legacyPath(current.slice("/orgs/default".length))).toBe(legacy);
  });

  it.each([
    "/auth/me",
    "/members",
    "/members?all=1",
    "/members/x/hide",
    "/invites/accept",
    "/me",
    "/me/password",
    "/me/tokens",
    "/me/tokens/x",
    "/push/devices",
    "/setup/plugin.tgz",
    "/setup/runner.tgz",
    "/setup/plugin-install.sh",
    "/setup/runner-tokens/self",
  ])("%s 는 조직에 속하지 않는다", (path) => {
    expect(orgPath(path)).toBe(path);
  });
});

describe("새 주소의 오류", () => {
  it("모든 오류 이름이 새 모양을 거쳐 그대로 돌아온다", () => {
    for (const code of ErrorCode.options) {
      const problem = problemOf(code, 400);
      const back = apiErrorOfProblem({ ...problem, title: "t", userMessage: "글", params: { a: 1 } });
      expect(back, code).toEqual({ code, message: "글", details: { a: 1 } });
    }
  });
  it("400 이 아닌 VALIDATION 은 bad_request 로 나가고 VALIDATION 으로 돌아온다", () => {
    expect(problemOf("VALIDATION", 413)).toEqual({ code: "bad_request" });
    expect(apiErrorOfProblem({ code: "bad_request", title: "t" })).toEqual({
      code: "VALIDATION",
      message: "t",
    });
  });
  it("옛 모양과 오류가 아닌 본문은 null 이다", () => {
    expect(apiErrorOfProblem({ code: "NOT_FOUND", message: "m" })).toBeNull();
    expect(apiErrorOfProblem(undefined)).toBeNull();
    expect(apiErrorOfProblem("<html>")).toBeNull();
  });
});
