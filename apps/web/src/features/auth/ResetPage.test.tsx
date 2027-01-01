import { screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loginServer } from "../../../test/loginServer";
import { renderRoute } from "../../../test/shellApi";

afterEach(() => vi.unstubAllGlobals());

it("0.21 까지의 재설정 링크는 서버에 묻지 않고 새 링크를 요청하게 한다", async () => {
  const server = loginServer();
  renderRoute("/reset/drt_abcDEF123-_xyz");
  expect(
    await screen.findByText("만료되었거나 이미 사용한 링크입니다. 관리자에게 새 링크를 요청하세요."),
  ).toBeInTheDocument();
  expect(server.sent).toHaveLength(0);
});
