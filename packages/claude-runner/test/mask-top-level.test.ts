import * as fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { createPathMasker, OUTSIDE_WORKDIR as OUT } from "../src/mask";

vi.mock("node:fs", { spy: true });
const top = (names: string[]) => vi.mocked(fs.readdirSync).mockReturnValue(names as never);
afterEach(() => vi.mocked(fs.readdirSync).mockReset());

it("최상위 폴더는 실행마다 다시 읽는다 — 켜 둔 사이에 붙인 디스크도 안다", () => {
  top(["Users"]);
  const before = createPathMasker(["/w/p"]);
  top(["Users", "disk7"]);
  expect([before("ls /disk7/x"), createPathMasker(["/w/p"])("ls /disk7/x")]).toEqual([
    "ls /disk7/x",
    `ls ${OUT}`,
  ]);
});

it("읽지 못하면 모두 가린다", () => {
  vi.mocked(fs.readdirSync).mockImplementation(() => {
    throw new Error("EACCES");
  });
  expect(createPathMasker(["/w/p"])("ls /health")).toBe(`ls ${OUT}`);
});
