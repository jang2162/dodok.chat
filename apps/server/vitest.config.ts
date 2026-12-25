import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/helpers/global-setup.ts"],
    setupFiles: ["test/helpers/setup.ts"],
    // 시험용 PostgreSQL 은 하나이고 메모리와 연결 수가 묶여 있다(scripts/test-db.sh)
    maxWorkers: 6,
    // 왕복 하나가 몇 ms 라 수백 번 되풀이하는 시험은 머신이 바쁘면 기본 5초를 넘는다
    testTimeout: 15_000,
    hookTimeout: 20_000,
  },
});
