import type { ConfigIssue } from "@sillplate/config";

type Env = Record<string, string | undefined>;

/**
 * 0.2.0 이 바꾼 환경 변수 이름. 옛 이름은 받지 않는다 — 값이 남아 있으면 새 이름을 모두 알리고 자료를 열기 전에 멈춘다.
 * 운영자가 보는 표는 docs/guides/docker-deploy.md 「0.2.0 에서 바꿀 이름」 이고 시험이 둘을 견준다(test/config.test.ts)
 */
export const RENAMED_ENV: Readonly<Record<string, string>> = {
  APP_ORIGIN: "PUBLIC_URL",
  BETTER_AUTH_SECRET: "AUTH_SECRET",
  BRIDGE_PUBLIC_URL: "DODOK_BRIDGE_URL",
  ATTACHMENTS_STORAGE: "STORAGE_DRIVER",
  S3_PREFIX: "DODOK_S3_PREFIX",
  VAPID_PUBLIC_KEY: "DODOK_VAPID_PUBLIC_KEY",
  VAPID_PRIVATE_KEY: "DODOK_VAPID_PRIVATE_KEY",
  VAPID_SUBJECT: "DODOK_VAPID_SUBJECT",
  APNS_KEY_PATH: "DODOK_APNS_KEY_PATH",
  APNS_KEY_ID: "DODOK_APNS_KEY_ID",
  APNS_TEAM_ID: "DODOK_APNS_TEAM_ID",
  APNS_HOST: "DODOK_APNS_HOST",
  APNS_CA_PATH: "DODOK_APNS_CA_PATH",
  FCM_SERVICE_ACCOUNT_PATH: "DODOK_FCM_SERVICE_ACCOUNT_PATH",
  FCM_HOST: "DODOK_FCM_HOST",
  FCM_TOKEN_URI: "DODOK_FCM_TOKEN_URI",
  DATA_DIR: "DODOK_DATA_DIR",
  DB_PATH: "DODOK_DB_PATH",
  ATTACHMENTS_DIR: "DODOK_ATTACHMENTS_DIR",
  OPENCLAW_FRAME_DUMP_PATH: "DODOK_OPENCLAW_FRAME_DUMP_PATH",
};

/** 남은 옛 이름마다 한 줄. 빈 값(`.env.example` 을 복사한 `KEY=`)은 없는 것으로 본다. 값은 싣지 않는다 */
export function renamedEnvIssues(env: Env): ConfigIssue[] {
  return Object.entries(RENAMED_ENV)
    .filter(([old]) => env[old] !== undefined && env[old] !== "")
    .map(([old, name]) => ({
      key: old,
      message:
        old === "ATTACHMENTS_STORAGE" && env[old] === "local"
          ? `새 이름은 ${name}입니다. .env에서 이름과 값을 변경하세요(local → fs).`
          : `새 이름은 ${name}입니다. .env에서 이름을 변경하세요.`,
    }));
}
