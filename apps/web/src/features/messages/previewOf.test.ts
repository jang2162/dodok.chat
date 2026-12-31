import { expect, it } from "vitest";
import { previewOf } from "./bundles";

it("접힌 줄의 미리보기도 `~~` 만 걷는다 — 범위로 적은 물결표는 남는다", () => {
  expect(previewOf("- **배포** 88~97초, 3.8~5.1% ~~지움~~", () => undefined)).toBe(
    "배포 88~97초, 3.8~5.1% 지움",
  );
});
