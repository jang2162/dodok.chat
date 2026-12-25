import { sql } from "drizzle-orm";
import { v7 as uuidv7 } from "uuid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createOrgDb, type Db } from "../src/db/client";
import { released } from "../src/db/section";
import { createTemplate, type TestDb } from "./helpers/pg";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("구역", () => {
  let template: Awaited<ReturnType<typeof createTemplate>>;
  let base: TestDb;
  let s: Db;
  /** 다른 연결에서 본다 — 저장된 것만 보인다 */
  const rows = async () =>
    (await base.pg.pool.query("SELECT v FROM t ORDER BY n")).rows.map((r) => r.v as number);
  const put = (v: number, db = s) => db.execute(sql`INSERT INTO t (v) VALUES (${v})`);
  const seen = async (db = s) =>
    (await db.execute(sql`SELECT count(*)::int AS n FROM t`)).rows[0]?.n as number;
  const bad = (db = s) => db.execute(sql`INSERT INTO t (v) VALUES (NULL)`);
  beforeAll(async () => {
    template = await createTemplate();
    base = await template.clone();
    await base.pg.pool.query(
      "CREATE TABLE t (v int NOT NULL, n serial); GRANT ALL ON t, t_n_seq TO app_user",
    );
  });
  afterAll(async () => {
    await base.drop();
    await template.drop();
  });
  beforeEach(async () => {
    await base.pg.pool.query("TRUNCATE t RESTART IDENTITY");
    s = createOrgDb(base.pg, uuidv7());
  });

  it("읽고 기다렸다 쓰는 일 50개를 겹쳐도 하나씩 돈다", async () => {
    const bump = async () => {
      const n = await seen();
      await tick();
      await put(n);
    };
    await Promise.all(Array.from({ length: 50 }, () => s.section(bump)));
    expect(await rows()).toEqual(Array.from({ length: 50 }, (_, i) => i));
  });
  it("줄이 다르면(다른 조직) 서로 기다리지 않는다 — 위 시험이 무언가를 재고 있는지", async () => {
    let arrived = 0;
    const bump = async (db: Db) => {
      const n = await seen(db);
      arrived++;
      while (arrived < 3) await tick();
      await put(n, db);
    };
    const five = Array.from({ length: 3 }, () => createOrgDb(base.pg, uuidv7()));
    await Promise.all(five.map((db) => db.section(() => bump(db))));
    expect(await rows()).toEqual([0, 0, 0]);
  });
  it("idle 둘이 함께 기다려도 끝난다 — 서로를 일로 보지 않는다", async () => {
    const done: number[] = [];
    const work = s.section(async () => {
      await tick();
      done.push(1);
      s.later(
        async () => void done.push(2),
        () => {},
      );
    });
    await Promise.all([s.idle(), s.idle(), s.idle()]);
    expect(done).toEqual([1, 2]);
    await work;
  });
  it("구역에서 건 타이머가 끼어들어도 연결이 새지 않는다", async () => {
    const strays: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++)
      await s.section(async () => {
        await put(i);
        // 기다리지 않은 질의 — 구역이 끝나는 때와 겹친다
        for (let k = 0; k < 3; k++)
          setTimeout(() => strays.push(Promise.allSettled([Promise.resolve(put(100))])), k);
        await tick();
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await Promise.all(strays);
    await s.idle();
    expect(base.pg.pool.totalCount).toBe(base.pg.pool.idleCount);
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
      await put(1);
      throw new Error("x");
    });
    const next = s.section(async () => put(2));
    await expect(failed).rejects.toThrow("x");
    await next;
    expect(await rows()).toEqual([1, 2]);
  });
  it("트랜잭션이 던지면 되돌리고, 저장 뒤의 일도 하지 않는다", async () => {
    const sent: number[] = [];
    await expect(
      s.tx(async () => {
        await put(1);
        s.afterCommit(() => sent.push(1));
        await tick();
        throw new Error("x");
      }),
    ).rejects.toThrow("x");
    expect(await rows()).toEqual([]);
    expect(sent).toEqual([]);
  });
  it("안쪽 트랜잭션만 되돌릴 수 있다", async () => {
    const sent: number[] = [];
    await s.tx(async () => {
      await put(1);
      s.afterCommit(() => sent.push(1));
      await s
        .tx(async () => {
          await put(2);
          s.afterCommit(() => sent.push(2));
          throw new Error("x");
        })
        .catch(() => {});
      await put(3);
      s.afterCommit(() => sent.push(3));
      expect(sent).toEqual([]);
    });
    expect(await rows()).toEqual([1, 3]);
    expect(sent).toEqual([1, 3]);
  });
  it("저장 뒤의 일은 저장된 순서대로다", async () => {
    const sent: number[] = [];
    await Promise.all(
      [1, 2, 3].map((v) =>
        s.tx(async () => {
          await put(v);
          s.afterCommit(() => sent.push(v));
          await tick();
        }),
      ),
    );
    expect(sent).toEqual(await rows());
  });
  it("띄워 두는 일은 구역에 들지 않고 줄을 선다 — 되돌려도 휩쓸리지 않는다", async () => {
    let started: Promise<unknown> | undefined;
    await s
      .tx(async () => {
        await put(1);
        started = s.detached(() => s.section(async () => put(2)));
        await tick();
        throw new Error("x");
      })
      .catch(() => {});
    await started;
    expect(await rows()).toEqual([2]);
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
    await expect(s.tx(async () => 1)).resolves.toBe(1);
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

  // ── PostgreSQL 이라서 새로 생긴 것 ─────────────────────────────────────────
  it("한 구역의 글은 함께 저장되고, 저장 뒤의 일은 다른 연결에서 보일 때 돈다", async () => {
    let atSend: Promise<number[]> | undefined;
    await s.section(async () => {
      await put(1);
      s.afterCommit(() => (atSend = rows()));
      await put(2);
      expect(await rows()).toEqual([]);
    });
    expect(await atSend).toEqual([1, 2]);
  });
  it("자리를 비우기 전에 쓴 것을 저장하고 알린다", async () => {
    const sent: string[] = [];
    await s.section(async () => {
      await put(1);
      s.afterCommit(() => sent.push("알림"));
      await released(async () => {
        expect(await rows()).toEqual([1]);
        expect(sent).toEqual(["알림"]);
      });
      await put(2);
    });
    expect(await rows()).toEqual([1, 2]);
  });
  it("tx 안에서 DB 가 거절한 것은 잡고 이어 갈 수 있다", async () => {
    await s.section(async () => {
      await put(1);
      await expect(s.tx(() => bad())).rejects.toThrow();
      await put(2);
    });
    expect(await rows()).toEqual([1, 2]);
  });
  it("구역의 첫 tx 가 거절돼도 이어 간다", async () => {
    await s.section(async () => {
      await expect(s.tx(() => bad())).rejects.toThrow();
      await put(2);
    });
    expect(await rows()).toEqual([2]);
  });
  it("tx 밖에서 거절된 것을 삼켜도 저장된 척하지 않는다 — 모두 되돌리고 던진다", async () => {
    const sent: number[] = [];
    await expect(
      s.section(async () => {
        await put(1);
        s.afterCommit(() => sent.push(1));
        await bad().catch(() => {});
      }),
    ).rejects.toThrow(/null value/);
    expect(await rows()).toEqual([]);
    expect(sent).toEqual([]);
    await s.section(() => put(3));
    expect(await rows()).toEqual([3]);
  });
  it("tx 안에서 삼킨 거절도 그 tx 를 되돌린다", async () => {
    await s.section(async () => {
      await put(1);
      await expect(
        s.tx(async () => {
          await put(2);
          await bad().catch(() => {});
        }),
      ).rejects.toThrow(/null value/);
    });
    expect(await rows()).toEqual([1]);
  });
  it("겹쳐 보낸 질의도 한 연결에서 차례로 돈다", async () => {
    await s.section(async () => void (await Promise.all([1, 2, 3, 4].map((v) => put(v)))));
    expect(await rows()).toEqual([1, 2, 3, 4]);
  });
  it("구역 밖의 질의는 보내지 않고 던진다", async () => {
    await expect(put(1)).rejects.toMatchObject({ cause: { message: expect.stringContaining("구역 밖") } });
    expect(await rows()).toEqual([]);
  });
  it("질의가 없는 구역은 연결을 쓰지 않는다", async () => {
    const before = base.pg.pool.totalCount - base.pg.pool.idleCount;
    await s.section(async () => {
      await tick();
      expect(base.pg.pool.totalCount - base.pg.pool.idleCount).toBe(before);
    });
  });
  it("DB 연결이 끊겨도 줄은 간다", async () => {
    await expect(
      s.section(async () => {
        await put(1);
        const { rows: found } = await s.execute(sql`SELECT pg_backend_pid() AS pid`);
        await base.pg.pool.query("SELECT pg_terminate_backend($1)", [found[0]?.pid]);
        await put(2);
      }),
    ).rejects.toThrow();
    await s.section(() => put(3));
    expect(await rows()).toEqual([3]);
  });

  it("idle 은 바깥 일을 기다리는 구역을 기다리지 않고, 줄로 돌아온 뒤에는 기다린다", async () => {
    let answer = () => {};
    const seen: string[] = [];
    const work = s.section(async () => {
      await released(() => new Promise<void>((resolve) => (answer = resolve)));
      await put(1);
      seen.push("끝");
    });
    await Promise.all([s.idle(), s.idle()]);
    expect(seen).toEqual([]);
    answer();
    await tick();
    await s.idle();
    expect(seen).toEqual(["끝"]);
    await work;
  });
});
