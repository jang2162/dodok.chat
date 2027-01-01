import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { users } from "../../db/schema";

/** 「내 계정」의 표시 이름. 비밀번호와 로그인 수단은 로그인 패키지의 주소(`/api/auth/*`)가 바꾼다 */
export async function updateDisplayName(db: Db, userId: string, displayName: string): Promise<void> {
  await db.update(users).set({ displayName }).where(eq(users.id, userId));
}
