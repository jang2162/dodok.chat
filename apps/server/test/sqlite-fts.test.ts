import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { assertTrigramSupport } from "../src/sqlite-import/fts";

describe("assertTrigramSupport", () => {
  it("번들 SQLite 에는 trigram 이 있다 — 던지지 않고 탐침 테이블을 남기지 않는다", () => {
    const db = new Database(":memory:");
    expect(() => assertTrigramSupport(db)).not.toThrow();
    expect(db.prepare("SELECT name FROM temp.sqlite_master").all()).toEqual([]);
  });

  it("없으면 사유 한 줄로 던지고 원래 오류를 cause 로 남긴다", () => {
    const original = new Error("no such tokenizer: trigram");
    const sqlite = {
      exec: () => {
        throw original;
      },
      prepare: () => ({ get: () => ({ n: 0 }) }),
    };
    let thrown: unknown;
    try {
      assertTrigramSupport(sqlite as never);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(
      /^SQLite FTS5 trigram을 사용할 수 없습니다\. .*no such tokenizer: trigram/,
    );
    expect((thrown as Error).cause).toBe(original);
  });
});
