import { vi } from "vitest";
import { useSecretKeys } from "../../src/db/secrets";
import { dropDatabasesAfterTests, settleDbs } from "./db";
import { testEnv } from "./env";

dropDatabasesAfterTests();
// 앱을 띄우지 않고 DB 만 여는 시험도 비밀값 열을 쓴다
useSecretKeys(testEnv.SECRET_ENCRYPTION_KEYS as string);

const advance = vi.advanceTimersByTimeAsync.bind(vi);
vi.advanceTimersByTimeAsync = async (ms) => {
  await advance(ms);
  await settleDbs();
  return vi;
};
