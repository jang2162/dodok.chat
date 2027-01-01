import { type AuthCommand, parseAuthCommand, runAuthCommand } from "@sillplate/auth";
import { ConfigError } from "@sillplate/config";
import { getDbMode, MigrationError, MigrationPendingError } from "@sillplate/db";
import { existsSync } from "node:fs";
import { lockForRollback } from "./accounts/rollback";
import { createAuth } from "./auth";
import { loadConfig, type ServerConfig, sqliteFileOf } from "./config";
import { DATA_USAGE, runDataCommand } from "./data-cli";
import { createOrgDb } from "./db/client";
import { openPg, type Pg } from "./db/pg";
import { grantAppLogin, migratePg, pgMigrationStatus } from "./db/pg-migrate";
import { useSecretKeys } from "./db/secrets";
import { DEFAULT_ORG_ID } from "./default-org";
import { OldDataError } from "./old-data";
import { briefOf } from "./safe-error";
import { SqliteImportError } from "./sqlite-import/error";
import { createRelocator } from "./sqlite-import/files";
import { assertImportable, formatDigests, type ImportState, importState } from "./sqlite-import/import";
import { SqliteSource } from "./sqlite-import/source";

type Env = Record<string, string | undefined>;
export type CliIo = { out(line: string): void; err(line: string): void };

export const DB_USAGE = `  migrate       PostgreSQL을 최신 스키마로 올리고, 이전 버전의 SQLite 데이터가 있으면 가져옵니다
  migrate status
                DB 모드와 남은 마이그레이션을 표시합니다
  sqlite check  이전 버전의 SQLite 데이터를 가져올 수 있는지 검사합니다. 아무것도 저장하지 않습니다
  grant-app-login <로그인>
                서버 전용 DB 로그인에 필요한 권한을 부여합니다. migrate와 같은 DB 계정으로 실행하세요.
                DATABASE_URL에 비밀번호가 없으면 로그인을 만들고 비밀번호를 PGPASSWORD로 맞춥니다
  admin lock-for-rollback
                2단계 인증을 켠 멤버를 이전 버전에서 로그인하지 못하게 잠급니다. 0.21 이하로 되돌리기 직전에 실행하세요
${DATA_USAGE}`;

const IMPORT_STATE: Record<ImportState, string> = {
  none: "가져올 데이터 없음",
  pending: "가져오기 전",
  done: "가져옴",
  stale: "가져온 뒤 SQLite가 변경됨. migrate를 다시 실행하세요",
  conflict: "새 서버를 시작한 뒤 SQLite가 변경됨. 한쪽을 선택해야 합니다",
  lost: "가져온 적이 있지만 이 DB에 기록 없음",
};

async function withPg<T>(
  config: ServerConfig,
  opts: { limits?: boolean },
  work: (pg: Pg) => Promise<T>,
): Promise<T> {
  const pg = openPg(config.database, opts);
  try {
    return await work(pg);
  } finally {
    await pg.close();
  }
}

/** DB 나 데이터 폴더를 다루는 명령이면 종료 코드를, 아니면 undefined */
export async function runDbCommand(
  argv: readonly string[],
  env: Env,
  io: CliIo,
): Promise<number | undefined> {
  const command = argv.join(" ");
  const [name, login] = argv;
  try {
    if (command === "migrate") {
      const config = loadConfig(env, () => {});
      useSecretKeys(config.SECRET_ENCRYPTION_KEYS);
      await withPg(config, { limits: false }, (pg) =>
        migratePg(pg, { sqliteFile: config.dbPath, files: createRelocator(config, DEFAULT_ORG_ID) }, io.out),
      );
      return 0;
    }
    if (command === "migrate status")
      return await status(
        loadConfig(env, () => {}),
        io,
      );
    if (command === "sqlite check") return await sqliteCheck(sqliteFileOf(env), io);
    if (name === "grant-app-login" && login !== undefined && argv.length === 2) {
      const config = loadConfig(env, () => {});
      // 주소에 비밀번호가 있으면 서버의 주소도 따로 있는 설치라 로그인을 건드리지 않는다
      const password = new URL(config.database.url).password === "" ? env.PGPASSWORD : undefined;
      await withPg(config, { limits: false }, (pg) => grantAppLogin(pg, login, password || undefined));
      io.out(`권한을 부여했습니다: ${login}`);
      return 0;
    }
    if (command === "admin lock-for-rollback")
      return await withPg(
        loadConfig(env, () => {}),
        {},
        (pg) => lockCommand(pg, io),
      );
    const auth = parseAuthCommand(argv);
    if (auth)
      return await authCommand(
        loadConfig(env, () => {}),
        auth,
        io,
      );
    return await runDataCommand(argv, env, io);
  } catch (err) {
    // 앞의 다섯은 고치는 법을 담고 비밀은 담지 않는다. 그 밖의 DB 오류에는 넣던 값이 들어 있을 수 있어 코드와 이름만 낸다
    const known = [ConfigError, MigrationError, MigrationPendingError, SqliteImportError, OldDataError];
    io.err(
      known.some((type) => err instanceof type) ? (err as Error).message : `실패했습니다: ${briefOf(err)}`,
    );
    return 1;
  }
}

/** 첫 설정의 키와 관리자 계정. 도는 서버 옆에서 그 서버의 DB 로그인으로 돈다(`docker compose exec app …`) */
function authCommand(config: ServerConfig, command: AuthCommand, io: CliIo): Promise<number> {
  return withPg(config, {}, (pg) => {
    const db = createOrgDb(pg, DEFAULT_ORG_ID);
    const auth = createAuth({
      db,
      config,
      logger: { info: () => {}, warn: (m: string) => io.err(m) } as never,
    });
    return runAuthCommand(auth, command, { out: io.out, err: io.err });
  });
}

/** 되돌리기 바로 전에 지금 버전에서 부른다. 다시 업데이트한 서버가 뜨면 풀린다 */
async function lockCommand(pg: Pg, io: CliIo): Promise<number> {
  const { locked, ownerHasSecondFactor } = await lockForRollback(pg.pool);
  if (locked.length > 0) {
    io.out(`이전 버전에서 잠갔습니다: ${locked.join(", ")}`);
    io.out("이전 버전에서는 이 계정으로 로그인할 수 없습니다. 다시 업데이트하면 저절로 풀립니다.");
  } else io.out("2단계 인증을 켠 멤버가 없습니다. 잠글 계정이 없습니다.");
  if (ownerHasSecondFactor)
    io.out(
      "소유자는 잠그지 않습니다. 이전 버전은 2단계 인증을 묻지 않고 .env의 LOCAL_AUTH_TOKEN만으로 소유자를 로그인시킵니다.",
    );
  return 0;
}

function status(config: ServerConfig, io: CliIo): Promise<number> {
  return withPg(config, {}, async (pg) => {
    const result = await pgMigrationStatus(pg, { sqliteFile: config.dbPath });
    const names = (list: { name: string }[]) => list.map((e) => e.name).join(", ") || "없음";
    io.out(`DB 모드: ${(await getDbMode(pg.pool)) ?? "없음(마이그레이션 전)"}`);
    io.out(`core 적용: ${names(result.applied)}`);
    io.out(`core 남음: ${names(result.pending)}`);
    if (result.ahead.length > 0)
      io.out(
        `더 새로운 버전이 적용한 core: ${names(result.ahead)}. 이 버전으로는 migrate를 실행할 수 없습니다`,
      );
    io.out(`dodok 남음: ${result.servicePending}건`);
    io.out(`SQLite: ${IMPORT_STATE[await importState(pg, config.dbPath)]}`);
    return 0;
  });
}

/** PostgreSQL 에 연결하지 않는다 — 옮기기 전에 서버를 멈추지 않고 미리 볼 수 있다 */
async function sqliteCheck(file: string, io: CliIo): Promise<number> {
  if (!existsSync(file)) {
    io.out(`가져올 데이터가 없습니다. 파일이 없습니다: ${file}`);
    return 0;
  }
  const source = await SqliteSource.open(file);
  try {
    const check = source.check();
    assertImportable(check);
    for (const line of formatDigests(check.digests)) io.out(line);
    for (const { column, count } of check.replaced)
      io.out(`${column}: 저장할 수 없는 문자(NUL 등)를 바꿔서 저장할 값 ${count}개`);
    io.out("가져올 수 있습니다.");
    return 0;
  } finally {
    source.close();
  }
}
