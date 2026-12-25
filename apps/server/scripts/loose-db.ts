import { type Db, statementsOn } from "../src/db/client";

/**
 * 시험과 dev:fake 가 구역 밖에서 하는 질의를 그 문장만의 구역으로 감싼다. 서버의 코드에는 감싸지 않은 것을 준다 — 거기서는 던져야 빠뜨린
 * 구역이 드러난다
 */
export function loose(db: Db): Db {
  const wrapped: Db = {
    ...db,
    ...statementsOn((q, values) =>
      db.inside() ? db.query(q, values) : db.section(() => db.query(q, values)),
    ),
    tx: (work) => db.tx(() => work(wrapped)),
  };
  return wrapped;
}
