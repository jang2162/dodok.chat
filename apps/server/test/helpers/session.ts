import type { App } from "../../src/app";
import { type SessionValue, signSession } from "../../src/auth";

/** 로그인을 거치지 않고 그 사람의 새 세션을 연다(로그인은 IP 마다 1분에 5번). token 은 서버가 내주는 꼴이고 id 는 행의 것이다 */
export async function openSession(app: App, userId: string): Promise<{ id: string; token: SessionValue }> {
  const row = await (await app.auth.$context).internalAdapter.createSession(userId);
  return { id: row.id, token: await signSession(app.auth, row.token) };
}

/** 서버가 내준 세션 값 → `session` 행의 token */
export const rowTokenOf = (value: string): string => value.slice(0, value.lastIndexOf("."));
