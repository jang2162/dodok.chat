import { vi } from "vitest";
import { dropDatabasesAfterTests, settleDbs } from "./db";

dropDatabasesAfterTests();

const advance = vi.advanceTimersByTimeAsync.bind(vi);
vi.advanceTimersByTimeAsync = async (ms) => {
  await advance(ms);
  await settleDbs();
  return vi;
};
