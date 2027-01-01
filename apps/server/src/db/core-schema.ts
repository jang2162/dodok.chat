import { alias, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * 로그인의 표 가운데 이 앱이 외래 키나 조인으로 가리키는 것만. 만들고 바꾸는 것은 `@sillplate/auth` 의 마이그레이션이라 `schema.ts` 에
 * 두지 않는다 — 거기 있으면 drizzle-kit 이 이 표를 만들려 하고, SQLite 가져오기가 옮길 표로 센다
 */
export const loginSession = pgSchema("core").table("session", {
  id: uuid("id").primaryKey(),
  userId: uuid("user_id").notNull(),
  token: text("token").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/** 옛 세션의 표(`public.session`)와 한 질의에서 조인할 때. 이름이 같아 Drizzle 이 그대로는 받지 않는다 */
export const loginSessionJoin = alias(loginSession, "login_session");
