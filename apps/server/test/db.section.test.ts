import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { createSections, released, type Sections } from "../src/db/section";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("구역", () => {
  let sqlite: Database.Database;
  let s: Sections;
  const rows = () => sqlite.prepare("SELECT v FROM t ORDER BY rowid").pluck().all();
  const put = (v: number) => sqlite.prepare("INSERT INTO t VALUES (?)").run(v);
  beforeEach(() => {
    sqlite = new Database(":memory:");
    sqlite.exec("CREATE TABLE t (v INTEGER)");
    s = createSections(sqlite);
  });

  it("읽고 기다렸다 쓰는 일 50개를 겹쳐도 하나씩 돈다", async () => {
    const bump = async () => {
      const n = rows().length;
      await tick();
      put(n);
    };
    await Promise.all(Array.from({ length: 50 }, () => s.section(bump)));
    expect(rows()).toEqual(Array.from({ length: 50 }, (_, i) => i));
  });
  it("구역이 없으면 같은 일이 틀린다 — 위 시험이 무언가를 재고 있는지", async () => {
    const bump = async () => {
      const n = rows().length;
      await tick();
      put(n);
    };
    await Promise.all(Array.from({ length: 5 }, bump));
    expect(rows()).toEqual([0, 0, 0, 0, 0]);
  });
  it("안에서 다시 부르면 이어 쓴다 — 스스로를 기다리지 않는다", async () => {
    const order: string[] = [];
    const outer = s.section(async () => {
      order.push("밖 시작");
      await s.section(async () => {
        await tick();
        order.push("안");
      });
      order.push("밖 끝");
    });
    const next = s.section(async () => void order.push("다음"));
    await Promise.all([outer, next]);
    expect(order).toEqual(["밖 시작", "안", "밖 끝", "다음"]);
  });
  it("구역이 던지면 다음이 이어 돌고, 이미 쓴 것은 남는다", async () => {
    const failed = s.section(async () => {
      put(1);
      throw new Error("x");
    });
    const next = s.section(async () => put(2));
    await expect(failed).rejects.toThrow("x");
    await next;
    expect(rows()).toEqual([1, 2]);
  });
  it("트랜잭션이 던지면 되돌리고, 저장 뒤의 일도 하지 않는다", async () => {
    const sent: number[] = [];
    await expect(
      s.tx(async () => {
        put(1);
        s.afterCommit(() => sent.push(1));
        await tick();
        throw new Error("x");
      }),
    ).rejects.toThrow("x");
    expect(rows()).toEqual([]);
    expect(sent).toEqual([]);
  });
  it("안쪽 트랜잭션만 되돌릴 수 있다", async () => {
    const sent: number[] = [];
    await s.tx(async () => {
      put(1);
      s.afterCommit(() => sent.push(1));
      await s
        .tx(async () => {
          put(2);
          s.afterCommit(() => sent.push(2));
          throw new Error("x");
        })
        .catch(() => {});
      put(3);
      s.afterCommit(() => sent.push(3));
      expect(sent).toEqual([]);
    });
    expect(rows()).toEqual([1, 3]);
    expect(sent).toEqual([1, 3]);
  });
  it("저장 뒤의 일은 저장된 순서대로다", async () => {
    const sent: number[] = [];
    await Promise.all(
      [1, 2, 3].map((v) =>
        s.tx(async () => {
          put(v);
          s.afterCommit(() => sent.push(v));
          await tick();
        }),
      ),
    );
    expect(sent).toEqual(rows());
  });
  it("띄워 두는 일은 구역에 들지 않고 줄을 선다 — 되돌려도 휩쓸리지 않는다", async () => {
    let started: Promise<unknown> | undefined;
    await s
      .tx(async () => {
        put(1);
        started = s.detached(() => s.section(async () => put(2)));
        await tick();
        throw new Error("x");
      })
      .catch(() => {});
    await started;
    expect(rows()).toEqual([2]);
  });
  it("구역이 끝난 뒤에도 도는 일은 남의 구역에 끼지 않는다", async () => {
    const order: string[] = [];
    let late: Promise<unknown> | undefined;
    await s.section(async () => {
      late = tick().then(() => s.section(async () => void order.push("늦은 일")));
    });
    await s.section(async () => {
      order.push("다른 구역 시작");
      await tick();
      await tick();
      order.push("다른 구역 끝");
    });
    await late;
    expect(order).toEqual(["다른 구역 시작", "다른 구역 끝", "늦은 일"]);
  });
  it("바깥 일을 기다리는 동안 자리를 비우고, 끝나면 이어 돈다", async () => {
    const order: string[] = [];
    let answer = () => {};
    const slow = s.section(async () => {
      order.push("묻기");
      await released(() => new Promise<void>((resolve) => (answer = resolve)));
      order.push("받음");
      await tick();
      order.push("받아 씀");
    });
    await s.section(async () => void order.push("그사이"));
    answer();
    const after = s.section(async () => void order.push("다음"));
    await Promise.all([slow, after]);
    expect(order[0]).toBe("묻기");
    expect(order[1]).toBe("그사이");
    expect(order.indexOf("받아 씀") - order.indexOf("받음")).toBe(1);
  });
  it("next 로 비운 자리는 그 일이 여는 구역이 먼저 받는다", async () => {
    const order: string[] = [];
    const post = s.section(async () => {
      order.push("저장");
      await tick();
      await released(() => s.section(async () => void order.push("라우팅")), { next: true });
      order.push("결과");
    });
    const other = s.section(async () => void order.push("다른 일"));
    await Promise.all([post, other]);
    expect(order).toEqual(["저장", "라우팅", "다른 일", "결과"]);
  });
  it("바깥 일이 답을 넣으려고 여는 구역과 서로 기다리지 않는다", async () => {
    const got = await s.section(async () => released(() => s.section(async () => "답")));
    expect(got).toBe("답");
  });
  it("바깥 일이 던지면 자리를 되찾은 뒤 던진다", async () => {
    const order: string[] = [];
    await s.section(async () => {
      await released(async () => {
        throw new Error("끊김");
      }).catch((err: Error) => order.push(err.message));
      expect(s.inside()).toBe(true);
    });
    expect(order).toEqual(["끊김"]);
  });
  it("트랜잭션 안에서는 자리를 비울 수 없다", async () => {
    await expect(s.tx(async () => released(async () => 1))).rejects.toThrow("트랜잭션 안에서");
    expect(sqlite.inTransaction).toBe(false);
  });
  it("later 는 던진 것을 받아 줄 곳으로 보낸다", async () => {
    const failed: unknown[] = [];
    s.later(
      async () => {
        throw new Error("x");
      },
      (err) => failed.push((err as Error).message),
    );
    await s.idle();
    expect(failed).toEqual(["x"]);
  });
  it("이어 도는 일은 먼저 와 있던 줄보다 앞선다", async () => {
    const order: string[] = [];
    let routed: Promise<unknown> | undefined;
    const send = s.section(async () => {
      order.push("저장");
      await tick();
      routed = s.follow(() => s.section(async () => void order.push("라우팅")));
    });
    const next = s.section(async () => void order.push("다음 글"));
    await Promise.all([send, next]);
    await routed;
    expect(order).toEqual(["저장", "라우팅", "다음 글"]);
  });
  it("한 구역에서 이어 띄운 일은 띄운 순서대로, 먼저 선 일보다 앞서 돈다", async () => {
    const order: string[] = [];
    const send = s.section(async () => {
      await tick();
      for (const n of [1, 2, 3]) void s.follow(() => s.section(async () => void order.push(`이어 ${n}`)));
    });
    const next = s.section(async () => void order.push("다음"));
    await Promise.all([send, next]);
    expect(order).toEqual(["이어 1", "이어 2", "이어 3", "다음"]);
  });
  it("이어 도는 일이 구역을 열지 않고 멈춰 있어도 줄은 간다", async () => {
    const order: string[] = [];
    await s.section(async () => {
      void s.follow(() => new Promise(() => {}));
    });
    await s.section(async () => void order.push("다음"));
    expect(order).toEqual(["다음"]);
  });
  it("idle 은 이미 선 일과 그 일이 새로 세운 일까지 기다린다", async () => {
    const done: number[] = [];
    void s.section(async () => {
      await tick();
      done.push(1);
      void s.detached(() => s.section(async () => void done.push(2)));
    });
    await s.idle();
    expect(done).toEqual([1, 2]);
  });
});
