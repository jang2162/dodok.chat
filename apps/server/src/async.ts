/**
 * 배열을 하나씩 차례로 — 앞의 것이 끝나야 다음을 시작한다. `Promise.all(xs.map(…))` 은 한꺼번에 시작해, 앞의 결과를 뒤가 보는
 * 코드(번호 매기기·한도 세기)를 틀리게 하고 트랜잭션 하나에 질의를 겹쳐 보낸다
 */
type Step<T, R> = (item: T, index: number) => Promise<R> | R;

export async function mapAsync<T, R>(items: Iterable<T>, step: Step<T, R>): Promise<R[]> {
  const out: R[] = [];
  for (const item of items) out.push(await step(item, out.length));
  return out;
}

export async function flatMapAsync<T, R>(items: Iterable<T>, step: Step<T, R[]>): Promise<R[]> {
  return (await mapAsync(items, step)).flat() as R[];
}

export async function filterAsync<T>(items: Iterable<T>, keep: Step<T, unknown>): Promise<T[]> {
  const out: T[] = [];
  let index = 0;
  for (const item of items) if (await keep(item, index++)) out.push(item);
  return out;
}

export async function findAsync<T>(items: Iterable<T>, matches: Step<T, unknown>): Promise<T | undefined> {
  let index = 0;
  for (const item of items) if (await matches(item, index++)) return item;
  return undefined;
}

export async function someAsync<T>(items: Iterable<T>, matches: Step<T, unknown>): Promise<boolean> {
  let index = 0;
  for (const item of items) if (await matches(item, index++)) return true;
  return false;
}

export async function everyAsync<T>(items: Iterable<T>, matches: Step<T, unknown>): Promise<boolean> {
  let index = 0;
  for (const item of items) if (!(await matches(item, index++))) return false;
  return true;
}

export async function eachAsync<T>(items: Iterable<T>, step: Step<T, unknown>): Promise<void> {
  let index = 0;
  for (const item of items) await step(item, index++);
}
