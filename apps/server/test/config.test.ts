import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { configCheck, configSchema, loadConfig } from "../src/config";
import { RENAMED_ENV } from "../src/config-names";
import { CONFIG_DOCS, configDocs } from "../scripts/gen-config-docs";
import { testEnv } from "./helpers/env";

/** 헬퍼가 소유자를 넣을 때만 쓰는 옛 변수를 뺀 것 */
const current = testEnv;

describe("loadConfig", () => {
  it("기본값 — DB 는 DODOK_DATA_DIR/dodok.sqlite, 포트 3000", () => {
    // DODOK_DB_PATH·PORT 를 비워 기본값 경로를 본다
    const c = loadConfig({
      ...testEnv,
      DODOK_DATA_DIR: "./tmp-data",
      DODOK_DB_PATH: undefined,
      PORT: undefined,
    });
    expect(c.dbPath).toBe("tmp-data/dodok.sqlite");
    expect(c.PORT).toBe(3000);
  });
  it("OpenClaw Gateway·브리지 토큰 변수 없이 읽힌다 — 옛 .env 에 남은 값은 읽지 않는다(멀티 Gateway 스펙 「.env」 절)", () => {
    const old = {
      OPENCLAW_TARGET: "remote",
      OPENCLAW_GATEWAY_URL: "wss://gw.example",
      OPENCLAW_GATEWAY_TOKEN: "t",
      OPENCLAW_DEV_GATEWAY_URL: "ws://127.0.0.1:19001",
      OPENCLAW_DEV_GATEWAY_TOKEN: "t",
      OPENCLAW_DEVICE_IDENTITY_PATH: "data/openclaw-device.json",
      BRIDGE_TOKEN: "short",
    };
    expect(() => loadConfig(testEnv)).not.toThrow();
    const c = loadConfig({ ...testEnv, ...old }) as unknown as Record<string, unknown>;
    for (const key of Object.keys(old)) expect(c, key).not.toHaveProperty(key);
    expect(c).not.toHaveProperty("gateway");
    expect(c).not.toHaveProperty("deviceIdentityPath");
  });
  it(".env 의 빈 값(KEY=)은 설정하지 않은 것으로 보고 기본값을 쓴다", () => {
    const c = loadConfig({ ...testEnv, PORT: "", DODOK_DB_PATH: "", HOST: "", DODOK_BRIDGE_URL: "" });
    expect(c.PORT).toBe(3000);
    expect(c.HOST).toBe("127.0.0.1");
    expect(c.dbPath).toBe("test-data-unused/dodok.sqlite");
    expect(c.DODOK_BRIDGE_URL).toBeUndefined();
  });
  it("DODOK_OPENCLAW_FRAME_DUMP_PATH 는 선택 — 없거나 빈 값이면 undefined, 있으면 그대로", () => {
    expect(loadConfig(testEnv).DODOK_OPENCLAW_FRAME_DUMP_PATH).toBeUndefined();
    expect(
      loadConfig({ ...testEnv, DODOK_OPENCLAW_FRAME_DUMP_PATH: "" }).DODOK_OPENCLAW_FRAME_DUMP_PATH,
    ).toBeUndefined();
    expect(
      loadConfig({ ...testEnv, DODOK_OPENCLAW_FRAME_DUMP_PATH: "data/frames.jsonl" })
        .DODOK_OPENCLAW_FRAME_DUMP_PATH,
    ).toBe("data/frames.jsonl");
  });
  it("비밀값의 키가 없으면 만드는 명령을 알려 주고, 있는데 틀리면 받은 값을 싣지 않는다", () => {
    const { text, exitCode } = configCheck({ ...testEnv, SECRET_ENCRYPTION_KEYS: undefined });
    expect(exitCode).toBe(1);
    expect(text).toContain("openssl rand -base64 32");
    const wrong = configCheck({ ...testEnv, SECRET_ENCRYPTION_KEYS: "k1:너무짧은키" });
    expect(wrong.exitCode).toBe(1);
    expect(wrong.text).not.toContain("너무짧은키");
    // `k1:` 을 빼고 넣은 경우 — 무엇을 할지까지 알린다
    const bare = "A".repeat(43) + "=";
    const noId = configCheck({ ...testEnv, SECRET_ENCRYPTION_KEYS: bare });
    expect(noId.exitCode).toBe(1);
    expect(noId.text).toContain('"k1:"까지 포함한 전체가 값입니다');
    expect(noId.text).toContain('echo "k1:$(openssl rand -base64 32)"');
    expect(noId.text).not.toContain(bare);
  });

  it("DODOK_ATTACHMENTS_DIR 이 없거나 빈 값이면 DODOK_DATA_DIR/attachments, 있으면 그대로", () => {
    expect(
      loadConfig({ ...testEnv, DODOK_ATTACHMENTS_DIR: undefined, DODOK_DATA_DIR: "./tmp-data" })
        .attachmentsDir,
    ).toBe("tmp-data/attachments");
    expect(
      loadConfig({ ...testEnv, DODOK_ATTACHMENTS_DIR: "", DODOK_DATA_DIR: "./tmp-data" }).attachmentsDir,
    ).toBe("tmp-data/attachments");
    expect(loadConfig({ ...testEnv, DODOK_ATTACHMENTS_DIR: "/srv/blobs" }).attachmentsDir).toBe("/srv/blobs");
  });
  it("그만 읽는 변수가 남아 있어도 뜨고, 지워도 된다고 알린다. 값은 싣지 않는다", () => {
    const warnings: string[] = [];
    const retired = { LOCAL_AUTH_TOKEN: "short", OWNER_HANDLE: "소유자!", DODOK_WORKSPACE_NAME: "우리 팀" };
    expect(loadConfig({ ...testEnv, ...retired }, (m) => void warnings.push(m))).not.toHaveProperty(
      "LOCAL_AUTH_TOKEN",
    );
    expect(warnings).toHaveLength(3);
    for (const [i, name] of Object.keys(retired).entries()) {
      expect(warnings[i]).toContain(name);
      expect(warnings[i]).toContain("지워도 됩니다");
    }
    // 옮겨 온 소유자의 비밀번호는 바꿀 때까지 이 값이다 — 먼저 지우면 들어올 길을 잃는다
    expect(warnings[0]).toContain("비밀번호를 아직 변경하지 않았으면 이 값이 비밀번호입니다");
    expect(warnings.join("\n")).not.toContain("short");
  });
  it("DODOK_RUNNER_DIR 는 선택", () => {
    expect(loadConfig(testEnv).DODOK_RUNNER_DIR).toBeUndefined();
    expect(loadConfig({ ...testEnv, DODOK_RUNNER_DIR: "/app/runner" }).DODOK_RUNNER_DIR).toBe("/app/runner");
  });

  it("DODOK_PLUGIN_DIR 는 선택", () => {
    expect(loadConfig(testEnv).DODOK_PLUGIN_DIR).toBeUndefined();
    expect(loadConfig({ ...testEnv, DODOK_PLUGIN_DIR: "/app/plugin" }).DODOK_PLUGIN_DIR).toBe("/app/plugin");
  });

  describe("첨부 저장소(S3 스펙 S1·S2)", () => {
    const s3Env = {
      ...testEnv,
      STORAGE_DRIVER: "s3",
      S3_REGION: "ap-northeast-2",
      S3_BUCKET: "dodok-files",
      S3_ACCESS_KEY_ID: "AKIAEXAMPLEKEYID",
      S3_SECRET_ACCESS_KEY: "very-secret-value-123",
    };
    it("기본은 fs — S3 설정이 없다", () => {
      const c = loadConfig(testEnv);
      expect(c.attachmentsStorage).toBe("fs");
      expect(c.s3).toBeUndefined();
      expect(loadConfig({ ...testEnv, STORAGE_DRIVER: "" }).attachmentsStorage).toBe("fs");
    });
    it("s3 모드 — 값을 읽고 PREFIX 기본 빈 값, FORCE_PATH_STYLE 기본 false, ENDPOINT 선택", () => {
      const c = loadConfig(s3Env);
      expect(c.attachmentsStorage).toBe("s3");
      expect(c.s3).toEqual({
        region: "ap-northeast-2",
        bucket: "dodok-files",
        prefix: "",
        accessKeyId: "AKIAEXAMPLEKEYID",
        secretAccessKey: "very-secret-value-123",
        forcePathStyle: false,
      });
      const minio = loadConfig({
        ...s3Env,
        S3_ENDPOINT: "http://127.0.0.1:9000",
        DODOK_S3_PREFIX: "dodok/",
        S3_FORCE_PATH_STYLE: "true",
      });
      expect(minio.s3).toMatchObject({
        endpoint: "http://127.0.0.1:9000",
        prefix: "dodok/",
        forcePathStyle: true,
      });
    });
    it.each([
      ["dodok", "dodok/"],
      ["/dodok/", "dodok/"],
      ["//a/b//", "a/b/"],
      ["/", ""],
    ])("DODOK_S3_PREFIX %j → %j — 앞 / 는 떼고 끝은 / 하나", (raw, want) => {
      expect(loadConfig({ ...s3Env, DODOK_S3_PREFIX: raw }).s3?.prefix).toBe(want);
    });
    it("S3_FORCE_PATH_STYLE 는 true|false 만", () => {
      expect(() => loadConfig({ ...s3Env, S3_FORCE_PATH_STYLE: "yes" })).toThrow(/S3_FORCE_PATH_STYLE/);
    });
    it.each(["S3_REGION", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"])(
      "s3 모드에서 %s 가 없으면 그 이름이 든 오류 — 다른 값(시크릿)은 싣지 않는다",
      (key) => {
        let message = "";
        try {
          loadConfig({ ...s3Env, [key]: undefined });
        } catch (e) {
          message = (e as Error).message;
        }
        expect(message).toContain(key);
        expect(message).not.toContain("very-secret-value-123");
        expect(message).not.toContain("AKIAEXAMPLEKEYID");
      },
    );
    it("fs 모드면 S3 값이 비어도 된다", () => {
      expect(() => loadConfig({ ...testEnv, STORAGE_DRIVER: "fs" })).not.toThrow();
    });
  });

  describe("옛 이름", () => {
    const failure = (env: Record<string, string | undefined>): string => {
      try {
        loadConfig(env);
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    };
    it.each(Object.entries(RENAMED_ENV))("%s 에 값이 남아 있으면 %s 를 알리고 멈춘다", (old, name) => {
      const message = failure({ ...testEnv, [old]: "old-value-must-not-leak" });
      expect(message).toContain(old);
      expect(message).toContain(name);
      expect(message).not.toContain("old-value-must-not-leak");
      expect(configSchema.shape).toHaveProperty(name);
      expect(configSchema.shape).not.toHaveProperty(old);
    });
    it("여럿이면 한 번에 모두 — 새 이름이 없다는 말은 섞지 않는다", () => {
      const message = failure({ APP_ORIGIN: "https://a.example", BETTER_AUTH_SECRET: "s".repeat(32) });
      expect(message.split("\n").slice(1)).toEqual([
        "  - APP_ORIGIN: 새 이름은 PUBLIC_URL입니다. .env에서 이름을 변경하세요.",
        "  - BETTER_AUTH_SECRET: 새 이름은 AUTH_SECRET입니다. .env에서 이름을 변경하세요.",
      ]);
    });
    it("새 이름과 함께 있어도 멈춘다", () => {
      expect(failure({ ...testEnv, APP_ORIGIN: "http://localhost:5173" })).toContain("APP_ORIGIN");
    });
    it("빈 줄(APNS_KEY_ID=)은 지나간다", () => {
      const blank = Object.fromEntries(Object.keys(RENAMED_ENV).map((old) => [old, ""]));
      expect(failure({ ...testEnv, ...blank })).toBe("");
    });
    it("ATTACHMENTS_STORAGE=local 은 값도 바뀐 것을 알린다", () => {
      expect(failure({ ...testEnv, ATTACHMENTS_STORAGE: "local" })).toContain("local → fs");
    });
    it("배포 문서의 표가 코드와 같다", () => {
      const guide = readFileSync(
        resolve(import.meta.dirname, "../../../docs/guides/docker-deploy.md"),
        "utf8",
      );
      const section = guide.split("### 0.2.0 에서 바꿀 이름")[1]?.split("\n## ")[0] ?? "";
      const rows = [...section.matchAll(/^\| `([A-Z0-9_]+)` \| `([A-Z0-9_]+)` \|/gm)].map((m) => [
        m[1],
        m[2],
      ]);
      expect(Object.fromEntries(rows)).toEqual(RENAMED_ENV);
    });
  });

  it("틀린 값 여럿을 한 번에 알리고 비밀은 싣지 않는다", () => {
    const { text, exitCode } = configCheck({ ...testEnv, AUTH_SECRET: "short-secret", PORT: "abc" });
    expect(exitCode).toBe(1);
    expect(text).toContain("AUTH_SECRET");
    expect(text).toContain("PORT");
    expect(text).not.toContain("short-secret");
  });
  it("config check 는 비밀을 가린 최종 값을 보인다", () => {
    const { text, exitCode } = configCheck({ ...testEnv, AUTH_SECRET: "q".repeat(40) });
    expect(exitCode).toBe(0);
    expect(text).toContain("PUBLIC_URL=http://localhost:5173");
    expect(text).toContain("AUTH_SECRET=****");
    expect(text).not.toContain("q".repeat(40));
  });
  it("PUBLIC_URL — 끝의 / 는 떼고 경로가 붙으면 거절한다", () => {
    expect(loadConfig({ ...testEnv, PUBLIC_URL: "https://dodok.example.com/" }).PUBLIC_URL).toBe(
      "https://dodok.example.com",
    );
    expect(() => loadConfig({ ...testEnv, PUBLIC_URL: "https://example.com/chat" })).toThrow(/PUBLIC_URL/);
  });
  it("비밀은 _FILE 로도 받는다", () => {
    const file = resolve(import.meta.dirname, "helpers/env.ts");
    const c = loadConfig({ ...testEnv, AUTH_SECRET: undefined, AUTH_SECRET_FILE: file });
    expect(c.AUTH_SECRET).toBe(readFileSync(file, "utf8").replace(/\n$/, ""));
  });
  it("cloud 로는 뜨지 않는다", () => {
    expect(() => loadConfig({ ...testEnv, DEPLOYMENT_MODE: "cloud" })).toThrow(/DEPLOYMENT_MODE/);
  });
  it("compose 만 읽는 이름은 경고하지 않고, 틀린 이름과 쓰지 않는 이름은 경고한다", () => {
    const warnings: string[] = [];
    const warn = (m: string) => void warnings.push(m);
    loadConfig({ ...current, DODOK_HTTP_PORT: "3100", DODOK_PROXY_NETWORK: "proxy" }, warn);
    expect(warnings).toEqual([]);
    loadConfig({ ...current, DODOK_ATTACHMENTS_DI: "x", PUSH_RELAY_URL: "https://relay.example" }, warn);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("DODOK_ATTACHMENTS_DIR");
    expect(warnings[1]).toContain("PUSH_RELAY_URL");
  });
  it("compose 가 넘기는 이름을 서버가 모두 안다", () => {
    const compose = readFileSync(resolve(import.meta.dirname, "../../../compose.yaml"), "utf8");
    // 앱의 셋이 함께 쓰는 값(x-env)
    const block = compose.split(/^x-env: &env\n/m)[1]?.split(/^\S/m)[0] ?? "";
    const names = [...block.matchAll(/^ {2}([A-Z0-9_]+):/gm)].map((m) => m[1] as string);
    expect(names.length).toBeGreaterThan(5);
    const warnings: string[] = [];
    loadConfig({ ...current, PGPASSWORD: "x", POSTGRES_PASSWORD: "x" }, (m) => void warnings.push(m));
    expect(warnings).toEqual([]);
    // libpq 의 이름이라 스키마에 없다
    for (const name of names.filter((n) => n !== "PGPASSWORD"))
      expect(configSchema.shape, name).toHaveProperty(name);
  });
  it("설정 문서가 스키마와 같다 — 다르면 pnpm -F @dodok/server config:docs", () => {
    expect(readFileSync(CONFIG_DOCS, "utf8")).toBe(configDocs());
  });
});
