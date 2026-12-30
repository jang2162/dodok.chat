/** 카드로 받을 수 없는 까닭. `message` 를 에이전트가 읽고 고친다 — 무엇을 고칠지 적는다 */
export class SurfaceError extends Error {
  override readonly name = "SurfaceError";
}
export function fail(message: string): never {
  throw new SurfaceError(message);
}
