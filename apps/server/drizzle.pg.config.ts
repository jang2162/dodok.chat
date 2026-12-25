import { defineConfig } from "drizzle-kit";

/** PostgreSQL 의 마이그레이션(0.3.0) — `pnpm -F @dodok/server db:generate:pg`. SQLite 의 것(drizzle/)은 옮길 때만 쓴다 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.pg.ts",
  out: "./drizzle-pg",
  // core 스키마는 @sillplate/db 의 것이다
  schemaFilter: ["public"],
});
