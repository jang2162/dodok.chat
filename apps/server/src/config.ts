import {
  booleanEnv,
  type CheckResult,
  checkConfig,
  ConfigError,
  type ConfigIssue,
  coreBase,
  encryptionConfig,
  env,
  extendFragment,
  formatConfigCheck,
  mergeFragments,
  publicConfig,
} from "@sillplate/config";
import { Handle } from "@dodok/shared";
import { dbConfig } from "@sillplate/db";
import { join } from "node:path";
import { z } from "zod";
import { renamedEnvIssues } from "./config-names";
import { parseTrustProxy } from "./http/client-address";

type Env = Record<string, string | undefined>;

/**
 * core 의 공통 변수. 빼는 것 셋:
 * - TRUST_PROXY — core 는 `loopback`·`uniquelocal` 같은 대역 이름을 받는다. 사설망 전체를 믿으면 같은 네트워크의 아무 컨테이너가
 *   X-Forwarded-For 를 꾸미므로 아래에서 더 좁게 다시 선언한다(http/client-address.ts)
 * - LOG_FORMAT·TELEMETRY_DISABLED — 읽는 코드가 아직 없다. 받아 놓고 아무 일도 하지 않는 변수를 두지 않는다
 * HOST 의 기본값은 지금까지처럼 이 컴퓨터만이다(core 는 모든 주소) — 소스로 띄운 서버가 말없이 바깥에 열리지 않게. 이미지는 0.0.0.0 을 준다
 */
const core = extendFragment(coreBase, { HOST: { selfhostDefault: "127.0.0.1" } }).omit({
  TRUST_PROXY: true,
  LOG_FORMAT: true,
  TELEMETRY_DISABLED: true,
});

/** MIGRATE_ON_START 는 뺀다 — 서버의 로그인은 권한이 좁아 마이그레이션을 할 수 없고, `migrate` 를 따로 돌린다 */
const db = dbConfig.omit({ MIGRATE_ON_START: true });

const TEST_ONLY = "시험과 개발에서만 쓴다.";

const service = z.object({
  TRUST_PROXY: env(
    z
      .string()
      .optional()
      .superRefine((raw, ctx) => {
        try {
          parseTrustProxy(raw);
        } catch (err) {
          ctx.addIssue({ code: "custom", message: (err as Error).message });
        }
      }),
    {
      description:
        "믿는 리버스 프록시의 IP·CIDR(쉼표 목록, 프록시 하나면 `/32`). 비우거나 `false` 면 아무도 믿지 않는다. `true` 와 대역 이름은 받지 않는다.",
      example: "172.18.0.5/32",
    },
  ),
  AUTH_SECRET: env(z.string().min(32), {
    description: "세션 서명 비밀(32자 이상).",
    secret: true,
  }),
  LOCAL_AUTH_TOKEN: env(z.string().min(16), {
    description: "로그인 토큰이자 owner 의 비밀번호(16자 이상). 바꾸면 기존 세션이 끊긴다.",
    secret: true,
  }),
  OWNER_HANDLE: env(Handle.default("owner"), { description: "owner 의 핸들." }),
  DODOK_WORKSPACE_NAME: env(z.string().min(1).max(80).default("dodok"), {
    description: "처음 뜰 때 만드는 워크스페이스의 이름.",
  }),
  DODOK_BRIDGE_URL: env(z.url().optional(), {
    description: "플러그인이 붙을 공개 주소. 비우면 `PUBLIC_URL` 에서 만든다(`https:` → `wss:`, `/bridge`).",
    example: "wss://dodok.example.com/bridge",
  }),
  DODOK_DATA_DIR: env(z.string().default("./data"), {
    description: "첨부·Gateway 신원을 두는 폴더. 이미지는 `/data` 로 고정한다.",
  }),
  DODOK_DB_PATH: env(z.string().optional(), {
    description:
      "0.3.0 앞의 SQLite 파일. `migrate` 가 여기서 가져온다. 비우면 `<DODOK_DATA_DIR>/dodok.sqlite`.",
  }),
  DODOK_ATTACHMENTS_DIR: env(z.string().optional(), {
    description:
      "첨부를 다른 디스크에 둘 때 그 폴더. 비우면 `DODOK_DATA_DIR`. 첨부는 이 아래 `orgs/<조직>/attachments` 에 쌓인다. `STORAGE_DRIVER=fs` 에서만 쓴다.",
  }),
  STORAGE_DRIVER: env(z.enum(["fs", "s3"]).default("fs"), {
    description: "첨부를 두는 곳. `s3` 면 아래 `S3_*` 의 버킷이다. 바꿔도 이미 있는 첨부는 옮기지 않는다.",
  }),
  S3_ENDPOINT: env(z.url().optional(), {
    description: "S3 호환 저장소의 주소. 비우면 AWS.",
    example: "http://127.0.0.1:9000",
  }),
  S3_REGION: env(z.string().min(1).optional(), {
    description: "리전. `STORAGE_DRIVER=s3` 면 필수.",
    example: "ap-northeast-2",
  }),
  S3_BUCKET: env(z.string().min(1).optional(), { description: "버킷. `STORAGE_DRIVER=s3` 면 필수." }),
  S3_ACCESS_KEY_ID: env(z.string().min(1).optional(), {
    description: "접근 키 ID. `STORAGE_DRIVER=s3` 면 필수.",
    secret: true,
  }),
  S3_SECRET_ACCESS_KEY: env(z.string().min(1).optional(), {
    description: "접근 키 시크릿. `STORAGE_DRIVER=s3` 면 필수.",
    secret: true,
  }),
  S3_FORCE_PATH_STYLE: env(booleanEnv(false), {
    description: "`true` 면 `http://주소/버킷/키` 꼴로 부른다. MinIO 는 보통 `true`.",
  }),
  // 앞의 `/` 는 떼고, 비어 있지 않으면 끝을 `/` 하나로 맞춘다(`dodok`·`/dodok/` → `dodok/`)
  DODOK_S3_PREFIX: env(
    z
      .string()
      .default("")
      .transform((p) => {
        const trimmed = p.replace(/^\/+/, "").replace(/\/+$/, "");
        return trimmed === "" ? "" : `${trimmed}/`;
      }),
    { description: "버킷을 나눠 쓸 때 객체 키 앞에 붙는 글자." },
  ),
  DODOK_VAPID_SUBJECT: env(
    z
      .string()
      .refine(
        (s) => /^mailto:\S+$/.test(s) || /^https:\/\/\S+$/.test(s),
        "mailto: 또는 https://로 시작해야 합니다",
      )
      .default("mailto:dodok@localhost"),
    {
      description:
        "푸시 서비스가 연락할 주소(`mailto:` 또는 `https://`). 기본값은 개발용이고 Apple 이 거부한다.",
    },
  ),
  DODOK_VAPID_PUBLIC_KEY: env(z.string().min(1).optional(), {
    description:
      "웹 푸시 공개 키. 비밀 키와 함께 있어야 쓴다. 비우면 데이터 폴더의 `vapid.json`(없으면 만든다).",
  }),
  DODOK_VAPID_PRIVATE_KEY: env(z.string().min(1).optional(), {
    description: "웹 푸시 비밀 키.",
    secret: true,
  }),
  DODOK_APNS_KEY_PATH: env(z.string().min(1).optional(), {
    description: "iOS 앱 푸시 인증 키(`.p8`)의 경로. 비우면 데이터 폴더의 `apns/key.p8`.",
  }),
  DODOK_APNS_KEY_ID: env(z.string().min(1).optional(), { description: "그 키의 ID." }),
  DODOK_APNS_TEAM_ID: env(z.string().min(1).optional(), { description: "Apple 팀 ID." }),
  DODOK_FCM_SERVICE_ACCOUNT_PATH: env(z.string().min(1).optional(), {
    description: "Android 앱 푸시 서비스 계정 JSON 의 경로. 비우면 데이터 폴더의 `fcm/service-account.json`.",
  }),
  DODOK_MIGRATIONS_DIR: env(z.string().optional(), {
    description: "PostgreSQL 마이그레이션 폴더. 이미지가 `/app/drizzle-pg` 로 고정한다.",
  }),
  DODOK_SQLITE_MIGRATIONS_DIR: env(z.string().optional(), {
    description:
      "0.3.0 앞의 SQLite 마이그레이션 폴더. 옛 자료를 옮길 때 쓴다. 이미지가 `/app/drizzle` 로 고정한다.",
  }),
  DODOK_PLUGIN_DIR: env(z.string().optional(), {
    description: "내려 줄 플러그인 파일의 폴더. 이미지가 `/app/plugin` 으로 고정한다.",
  }),
  DODOK_RUNNER_DIR: env(z.string().optional(), {
    description: "내려 줄 러너 파일의 폴더. 이미지가 `/app/runner` 로 고정한다.",
  }),
  DODOK_WEB_DIR: env(z.string().optional(), {
    description: "빌드된 웹의 폴더. 이미지가 `/app/web` 으로 고정한다. 없으면 웹을 내지 않는다.",
  }),
  DODOK_BUILD_ID: env(z.string().optional(), {
    description: "운영 화면에 보일 빌드 표시. 비우면 이미지가 품은 해시.",
  }),
  DODOK_OPENCLAW_FRAME_DUMP_PATH: env(z.string().optional(), {
    description: "진단용. 받은 Gateway 프레임을 본문까지 `<경로>.<Gateway id>` 에 쌓는다.",
  }),
  DODOK_APNS_HOST: env(z.string().min(1).optional(), {
    description: `가짜 APNs 의 호스트[:포트]. ${TEST_ONLY}`,
  }),
  DODOK_APNS_CA_PATH: env(z.string().min(1).optional(), {
    description: `가짜 APNs 의 인증서(PEM). ${TEST_ONLY}`,
  }),
  DODOK_FCM_HOST: env(z.url().optional(), { description: `가짜 FCM 의 주소. ${TEST_ONLY}` }),
  DODOK_FCM_TOKEN_URI: env(z.url().optional(), { description: `가짜 FCM 의 토큰 주소. ${TEST_ONLY}` }),
});

/** 서버가 읽는 변수 전부 — 설정 문서(docs/guides/configuration.md)도 이것에서 만든다 */
export const configSchema = mergeFragments([core, db, encryptionConfig], service);

/** compose 와 이미지 빌드만 읽는 이름 — env_file 로 컨테이너에 딸려 온다. 모르는 변수라고 경고하지 않는다 */
const COMPOSE_ONLY = [
  "POSTGRES_PASSWORD",
  "PGPASSWORD",
  "DODOK_HTTP_PORT",
  "DODOK_PROXY_NETWORK",
  "DODOK_ENV_FILE",
  "DODOK_WEB_BUILD_ID",
];

type CoreValues = {
  DEPLOYMENT_MODE: "selfhost" | "cloud";
  PUBLIC_URL: string;
  HOST: string;
  PORT: number;
  LOG_LEVEL: "fatal" | "error" | "warn" | "info" | "debug" | "trace";
};

/** S3 모드의 연결 값(S2) — s3 모드에서만 있다 */
export type S3Config = {
  endpoint?: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
};

/** s3 모드에 없으면 부팅 실패인 env(S2) — 오류에는 이름만 싣는다 */
const S3_REQUIRED = ["S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const;

type Values = CoreValues & {
  DATABASE_URL: string;
  DATABASE_POOL_MAX: number;
  SECRET_ENCRYPTION_KEYS: string;
} & z.infer<typeof service>;

export type ServerConfig = Values & {
  database: { url: string; poolMax: number };
  /** 0.3.0 앞의 SQLite 파일 — 옮길 자료가 남았는지 볼 때만 쓴다 */
  dbPath: string;
  /** 0.3.0 앞의 첨부 폴더 — 옮길 때만 읽는다. 지금의 자리는 org-files.ts */
  attachmentsDir: string;
  attachmentsStorage: "fs" | "s3";
  s3?: S3Config;
  vapid: { publicKey?: string; privateKey?: string; subject: string };
  /** `GET /api/config` 가 내는 값 — 로그인 없이 보인다 */
  publicValues: Record<string, unknown>;
};

const NO_SECRET_KEYS: ConfigIssue = {
  key: "SECRET_ENCRYPTION_KEYS",
  message:
    'Gateway 토큰과 MCP 비밀값을 암호화할 키입니다. 만드는 명령: echo "k1:$(openssl rand -base64 32)". 이 키는 DB 백업과 다른 곳에도 보관하세요.',
};

/** 모양이 틀렸을 때 — `k1:` 을 이름표로 알고 빼고 넣는 일이 있다 */
const SECRET_KEYS_SHAPE =
  '"k1:"까지 포함한 전체가 값입니다. 새로 만들려면: echo "k1:$(openssl rand -base64 32)"';

/** 옮길 SQLite 의 자리 — `sqlite check` 는 새 변수를 채우기 전에도 돌아야 해서 이것만 읽는다 */
export const sqliteFileOf = (env: Env): string =>
  env.DODOK_DB_PATH || join(env.DODOK_DATA_DIR || "./data", "dodok.sqlite");

/** 스키마와, 스키마로 못 쓰는 규칙(옛 이름·S3 필수·주소 꼴·클라우드)을 함께 본다. 값을 여는 일은 하지 않는다 */
function check(source: Env): CheckResult<typeof service> {
  // 옛 이름이 남았으면 그것만 알린다 — 새 이름이 없어서 나는 「필수입니다」 가 섞이면 무엇을 할지 흐려진다
  const renamed = renamedEnvIssues(source);
  if (renamed.length > 0) return { ok: false, issues: renamed, warnings: [] };
  const known = Object.fromEntries(Object.entries(source).filter(([name]) => !COMPOSE_ONLY.includes(name)));
  const result = checkConfig({ core: [core, db, encryptionConfig], service, env: known });
  const issues: ConfigIssue[] = result.ok
    ? []
    : result.issues.map((issue) =>
        issue.key !== "SECRET_ENCRYPTION_KEYS"
          ? issue
          : source.SECRET_ENCRYPTION_KEYS
            ? { ...issue, message: `${issue.message} ${SECRET_KEYS_SHAPE}` }
            : NO_SECRET_KEYS,
      );
  if (source.STORAGE_DRIVER === "s3")
    for (const key of S3_REQUIRED)
      if (!source[key] && !source[`${key}_FILE`] && !issues.some((i) => i.key === key))
        issues.push({ key, message: "STORAGE_DRIVER=s3 이면 필수입니다." });
  if (source.DEPLOYMENT_MODE === "cloud")
    issues.push({
      key: "DEPLOYMENT_MODE",
      message: "아직 cloud로 실행할 수 없습니다. 조직 기능이 없어 모든 고객의 데이터가 한 조직에 저장됩니다.",
    });
  if (!issues.some((i) => i.key === "PUBLIC_URL") && source.PUBLIC_URL) {
    const url = new URL(source.PUBLIC_URL);
    if (url.pathname.replace(/\/+$/, "") !== "" || url.search || url.hash)
      issues.push({
        key: "PUBLIC_URL",
        message: `경로 없이 적으세요. 예) PUBLIC_URL=${url.origin}`,
      });
  }
  const warnings = [...result.warnings];
  if (source.PUSH_RELAY_URL) warnings.push("PUSH_RELAY_URL은 더 이상 사용하지 않습니다. 삭제하세요.");
  if (issues.length > 0 || !result.ok) return { ok: false, issues, warnings };
  return { ok: true, values: result.values, warnings };
}

export function loadConfig(
  source: Env = process.env,
  onWarning: (message: string) => void = (m) => process.stderr.write(`경고: ${m}\n`),
): ServerConfig {
  const result = check(source);
  for (const w of result.warnings) onWarning(w);
  if (!result.ok) throw new ConfigError(result.issues);
  const c = result.values as unknown as Values;
  return {
    ...c,
    database: { url: c.DATABASE_URL, poolMax: c.DATABASE_POOL_MAX },
    dbPath: c.DODOK_DB_PATH ?? join(c.DODOK_DATA_DIR, "dodok.sqlite"),
    attachmentsDir: c.DODOK_ATTACHMENTS_DIR ?? join(c.DODOK_DATA_DIR, "attachments"),
    attachmentsStorage: c.STORAGE_DRIVER,
    ...(c.STORAGE_DRIVER === "s3"
      ? {
          s3: {
            ...(c.S3_ENDPOINT === undefined ? {} : { endpoint: c.S3_ENDPOINT }),
            // check 가 S3_REQUIRED 를 보았다
            region: c.S3_REGION as string,
            bucket: c.S3_BUCKET as string,
            prefix: c.DODOK_S3_PREFIX,
            accessKeyId: c.S3_ACCESS_KEY_ID as string,
            secretAccessKey: c.S3_SECRET_ACCESS_KEY as string,
            forcePathStyle: c.S3_FORCE_PATH_STYLE,
          },
        }
      : {}),
    vapid: {
      ...(c.DODOK_VAPID_PUBLIC_KEY === undefined ? {} : { publicKey: c.DODOK_VAPID_PUBLIC_KEY }),
      ...(c.DODOK_VAPID_PRIVATE_KEY === undefined ? {} : { privateKey: c.DODOK_VAPID_PRIVATE_KEY }),
      subject: c.DODOK_VAPID_SUBJECT,
    },
    publicValues: publicConfig(result.values, configSchema),
  };
}

/** `dodok-server config check` — 결과와 비밀을 가린 최종 값 */
export function configCheck(source: Env = process.env): { text: string; exitCode: 0 | 1 } {
  return formatConfigCheck(check(source), configSchema);
}

/**
 * VAPID 주체가 개발용 자리값인가 — 호스트(mailto: 는 @ 뒤, https: 는 URL 호스트)가 localhost·127.0.0.1·*.local.
 * Apple Push 는 이런 주체를 403 BadJwtToken 으로 거부한다(web-push#947·#988) — 앱이 시작 때 warn 한 줄
 */
export function isLocalVapidSubject(subject: string): boolean {
  const host = vapidSubjectHost(subject)?.toLowerCase();
  if (!host) return false;
  return host === "localhost" || host === "127.0.0.1" || host.endsWith(".local");
}

function vapidSubjectHost(subject: string): string | undefined {
  if (subject.startsWith("mailto:")) {
    const address = subject.slice("mailto:".length).split("?")[0] ?? "";
    const at = address.lastIndexOf("@");
    return at === -1 ? undefined : address.slice(at + 1);
  }
  try {
    return new URL(subject).hostname;
  } catch {
    return undefined;
  }
}
