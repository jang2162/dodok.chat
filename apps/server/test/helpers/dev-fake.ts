import {
  DEV_FAKE_OWNER_PASSWORD,
  type DevFake,
  type DevFakeOptions,
  startDevFake,
} from "../../scripts/dev-fake";
import { adminUrlOf, databaseUrlFor, forgetDatabase } from "./db";
import { seedOwner } from "./owner";

/** 시험마다 따로인 DB 로 띄운다 — `keep` 이면 같은 폴더의 앞 시작이 쓰던 것 */
export async function startFake(opts: DevFakeOptions & { dataDir: string }): Promise<DevFake> {
  if (!opts.keep) forgetDatabase(opts.dataDir);
  const databaseUrl = await databaseUrlFor(opts.dataDir);
  await seedOwner(adminUrlOf(databaseUrl), { password: DEV_FAKE_OWNER_PASSWORD });
  return startDevFake({ ...opts, databaseUrl });
}
