import { type DevFake, type DevFakeOptions, startDevFake } from "../../scripts/dev-fake";
import { databaseUrlFor, forgetDatabase } from "./db";

/** 시험마다 따로인 DB 로 띄운다 — `keep` 이면 같은 폴더의 앞 시작이 쓰던 것 */
export async function startFake(opts: DevFakeOptions & { dataDir: string }): Promise<DevFake> {
  if (!opts.keep) forgetDatabase(opts.dataDir);
  return startDevFake({ ...opts, databaseUrl: await databaseUrlFor(opts.dataDir) });
}
