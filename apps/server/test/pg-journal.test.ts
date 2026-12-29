import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// drizzle 은 마지막으로 적용한 것보다 `when` 이 늦은 것만 돌린다 — 앞선 값이면 이미 올라간 서버에서 말없이 빠진다.
// 브랜치를 합치거나 번호를 다시 매길 때 어긋나기 쉽다
it("마이그레이션의 when 은 번호 순서대로 커진다", () => {
  const { entries } = JSON.parse(
    readFileSync(new URL("../drizzle-pg/meta/_journal.json", import.meta.url), "utf8"),
  ) as { entries: { when: number; tag: string }[] };
  expect(entries.length).toBeGreaterThan(13);
  for (const [i, e] of entries.entries())
    if (i > 0) expect(e.when, e.tag).toBeGreaterThan(entries[i - 1]!.when);
});
