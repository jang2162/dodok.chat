import { ConfigError } from "@sillplate/config";
import { MigrationError, MigrationPendingError } from "@sillplate/db";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { authUsage } from "@sillplate/auth";
import { createApp } from "./app";
import { configCheck, loadConfig } from "./config";
import { ServerLockError } from "./db/server-lock";
import { DB_USAGE, runDbCommand } from "./db-cli";
import { DEFAULT_ORG_ID } from "./default-org";
import { BlobStoreCheckError, createBlobStore } from "./modules/attachments/blob-store";
import { startRunState } from "./modules/ops/health";
import { installProcessHandlers } from "./process-handlers";
import { withoutDbAddress } from "./safe-error";
import { SqliteImportError } from "./sqlite-import/error";
import { dataDirErrorMessage, isBundled, unwritableDataPath } from "./runtime";

/**
 * 소스 실행(`pnpm -F @dodok/server dev`)은 cwd 가 apps/server 다 — ./data·.env 가 저장소 루트를 가리키게 옮기고 루트 .env 를 읽는다.
 * 운영 번들은 이미지의 WORKDIR·환경변수(env_file)를 그대로 쓴다(.env 파일을 읽지 않는다). here 는 src/ 디렉터리(main.test 가 바꾼다)
 */
export function enterSourceRoot(
  bundled: boolean,
  here: string = import.meta.dirname,
  proc: Pick<NodeJS.Process, "chdir" | "loadEnvFile"> = process,
): void {
  if (bundled) return;
  const root = resolve(here, "../../..");
  proc.chdir(root);
  const env = join(root, ".env");
  if (existsSync(env)) proc.loadEnvFile(env);
}

export const USAGE = `사용법: dodok-server [명령]
  serve         서버를 시작합니다(기본)
  config check  설정을 검사하고, 비밀을 가린 최종 값을 보여 줍니다. 서버를 시작하거나 데이터를 열지 않습니다
  storage check 첨부 저장소(S3)에 연결되는지 확인합니다. 아무것도 저장하지 않습니다
${DB_USAGE}
${authUsage.join("\n")}`;

/** 컨테이너의 `dodok-server` 이고 `node dist/main.js` 와 같다. 모르는 명령은 서버를 띄우지 않고 2 로 끝난다 */
async function run(argv: readonly string[]): Promise<void> {
  const command = argv.join(" ");
  if (command === "" || command === "serve") return serve();
  if (command === "config check") {
    const { text, exitCode } = configCheck();
    (exitCode === 0 ? process.stdout : process.stderr).write(text);
    process.exitCode = exitCode;
    return;
  }
  if (command === "storage check") return storageCheck();
  const code = await runDbCommand(argv, process.env, {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
  if (code !== undefined) {
    process.exitCode = code;
    return;
  }
  console.error(command === "--help" ? USAGE : `알 수 없는 명령입니다: ${command}\n${USAGE}`);
  process.exitCode = command === "--help" ? 0 : 2;
}

/** 서버와 같은 네트워크에서 부른다 — 배포 전에 새 컨테이너에서 S3 에 닿는지 본다(scripts/preflight.sh) */
async function storageCheck(): Promise<void> {
  try {
    const config = loadConfig();
    if (config.attachmentsStorage === "s3") await createBlobStore(config, DEFAULT_ORG_ID).check();
    console.log(
      config.attachmentsStorage === "s3"
        ? "첨부 저장소(S3)에 연결했습니다."
        : "첨부를 데이터 폴더에 저장합니다. 확인할 외부 저장소가 없습니다.",
    );
  } catch (err) {
    if (!(err instanceof ConfigError || err instanceof BlobStoreCheckError)) throw err;
    console.error(err.message);
    process.exitCode = 1;
  }
}

/** 고치는 법을 담은 부팅 오류 — 스택 없이 그 문구만 낸다 */
const SHORT_BOOT_ERRORS = [MigrationError, MigrationPendingError, SqliteImportError, ServerLockError];

async function serve(): Promise<void> {
  // 자료를 열기 전에 — 틀린 설정(남은 옛 이름 포함)이면 스택 없이 무엇을 고칠지만 찍고 끝낸다
  const config = (() => {
    try {
      return loadConfig();
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      console.error(err.message);
      return process.exit(1);
    }
  })();
  // 스택 없이 한 줄로 끝낸다 — 사람이 docker compose logs 에서 바로 읽고 고치게
  // S3 모드면 첨부 디렉터리를 보지도 만들지도 않는다
  const unwritable = unwritableDataPath({
    dataDir: config.DODOK_DATA_DIR,
    dbPath: config.dbPath,
    ...(config.attachmentsStorage === "s3" || config.DODOK_ATTACHMENTS_DIR === undefined
      ? {}
      : { attachmentsDir: config.DODOK_ATTACHMENTS_DIR }),
  });
  if (unwritable) {
    console.error(dataDirErrorMessage(unwritable));
    process.exit(1);
  }
  const app = await createApp(config).catch((err: unknown) => {
    // 첨부 저장소(S3)에 닿지 않으면 한 줄로 끝낸다 — 문구에 키·시크릿이 없다(blob-store.ts). 나머지 부팅 오류는 그대로 던진다
    if (err instanceof BlobStoreCheckError) {
      console.error(err.message);
      process.exit(1);
    }
    if (SHORT_BOOT_ERRORS.some((type) => err instanceof type)) {
      console.error((err as Error).message);
      process.exit(1);
    }
    throw err;
  });
  // 부팅 중(createApp 안) 예외는 처리기가 없어 Node 기본대로 죽는다 — 표지도 아직 안 썼으니 다음 부팅이 unclean 으로 보지 않는다
  const runState = startRunState(config.DODOK_DATA_DIR, app.ops, app.logger);
  app.setPreviousClean(runState.previousClean);
  installProcessHandlers({ app, runState, exit: (code) => process.exit(code), proc: process });
  await app.fastify.listen({ host: config.HOST, port: config.PORT });
  app.logger.info({ url: app.url }, "dodok server listening");
  // 로거로 내지 않는다 — 한 번 쓰는 키가 로그를 모으는 곳까지 나간다
  await app.auth.announceSetup((line) => void process.stdout.write(`${line}\n`));
}

enterSourceRoot(isBundled());
await run(process.argv.slice(2)).catch((err: unknown) => {
  // Node 가 속성까지 콘솔에 찍는다
  throw err instanceof Error ? withoutDbAddress(err) : err;
});
