import { sealBackups } from "./backup-keys";
import { loadConfig } from "./config";
import type { CliIo } from "./db-cli";
import { createOrgDb } from "./db/client";
import { openPg } from "./db/pg";
import { useSecretKeys } from "./db/secrets";
import { DEFAULT_ORG_ID } from "./default-org";
import { assertRemovable, type OldData, partsOf, removeOldData, scanOldData } from "./old-data";

type Env = Record<string, string | undefined>;

export const DATA_USAGE = `  backups seal  백업 폴더의 잠기지 않은 키 파일을 SECRET_ENCRYPTION_KEYS로 잠급니다
  old-data check
                0.3.0 이전 버전이 남긴 데이터와 삭제할 수 있는지를 표시합니다. 아무것도 삭제하지 않습니다
  old-data remove --yes [--with-backups]
                그 데이터를 삭제합니다. --with-backups를 붙이면 0.2.x의 백업도 삭제합니다. 되돌릴 수 없습니다`;

/** 데이터 폴더를 다루는 명령이면 종료 코드를, 아니면 undefined. 오류는 부르는 쪽(db-cli.ts)이 낸다 */
export async function runDataCommand(
  argv: readonly string[],
  env: Env,
  io: CliIo,
): Promise<number | undefined> {
  const [group, command, ...flags] = argv;
  if (group === "backups" && command === "seal" && flags.length === 0) return backupsSeal(env, io);
  if (group !== "old-data") return undefined;
  if (command === "check" && flags.length === 0) return oldData(env, io, { remove: false });
  if (command === "remove" && flags.every((f) => f === "--yes" || f === "--with-backups"))
    return oldData(env, io, {
      remove: true,
      yes: flags.includes("--yes"),
      backups: flags.includes("--with-backups"),
    });
  return undefined;
}

function backupsSeal(env: Env, io: CliIo): number {
  const config = loadConfig(env, () => {});
  useSecretKeys(config.SECRET_ENCRYPTION_KEYS);
  const results = sealBackups(config.DODOK_DATA_DIR);
  let failed = 0;
  for (const r of results) {
    if (r.sealed > 0) io.out(`${r.name}: 키 파일 ${r.sealed}개를 잠갔습니다`);
    for (const why of r.failed) io.err(`${r.name}: ${why}`);
    failed += r.failed.length;
  }
  const sealed = results.reduce((n, r) => n + r.sealed, 0);
  io.out(
    sealed + failed === 0
      ? `백업 ${results.length}개를 확인했습니다. 잠글 파일이 없습니다.`
      : `백업 ${results.length}개를 확인했습니다. 잠근 파일 ${sealed}개, 잠그지 못한 파일 ${failed}개.`,
  );
  return failed === 0 ? 0 : 1;
}

const MIB = 1024 * 1024;
const sizeOf = (bytes: number): string =>
  bytes >= MIB ? `${(bytes / MIB).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;

function show(old: OldData, io: CliIo): void {
  for (const { what, paths, bytes } of partsOf(old))
    io.out(
      `${what}: ${paths.length > 3 ? `${paths[0]} 외 ${paths.length - 1}개` : paths.join(", ")} (${sizeOf(bytes)})`,
    );
}

async function oldData(
  env: Env,
  io: CliIo,
  opts: { remove: false } | { remove: true; yes: boolean; backups: boolean },
): Promise<number> {
  const config = loadConfig(env, () => {});
  const old = await scanOldData(config);
  if (partsOf(old).length === 0) {
    io.out("이전 버전의 데이터가 없습니다.");
    return 0;
  }
  show(old, io);
  const pg = openPg(config.database);
  try {
    const db = createOrgDb(pg, DEFAULT_ORG_ID);
    await assertRemovable({ pg, db, config }, old);
    await db.idle();
  } finally {
    await pg.close();
  }
  if (!opts.remove) {
    io.out("삭제할 수 있습니다. 삭제하면 0.2.x로 되돌릴 수 없습니다.");
    return 0;
  }
  if (!opts.yes) {
    io.err("아무것도 삭제하지 않았습니다. 삭제하려면 --yes를 붙이세요. 되돌릴 수 없습니다.");
    return 1;
  }
  removeOldData(config, old, { backups: opts.backups });
  const left = partsOf(await scanOldData(config));
  if (left.length === 0) io.out("모두 삭제했습니다.");
  else {
    io.out("삭제했습니다. 남은 것:");
    for (const { what, paths } of left) io.out(`${what}: ${paths.join(", ")}`);
  }
  return 0;
}
