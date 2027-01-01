/** 키 파일과 잠근 사본(src/key-files.ts, key-files-sync.ts). 사본을 풀지 못할 때 새 키를 만들지 않는 것이 가장 중요하다 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicKey } from "node:crypto";
import { v7 as uuid } from "uuid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOrCreateDeviceIdentity } from "../../../packages/openclaw-adapter/src/gateway/device-identity";
import { type App, createApp } from "../src/app";
import { useSecretKeys } from "../src/db/secrets";
import { DEFAULT_ORG_ID } from "../src/default-org";
import { gatewayField, keyFile, KeyFileLockedError, SEALED_SUFFIX } from "../src/key-files";
import { syncKeyFiles } from "../src/key-files-sync";
import { loadVapidKeys } from "../src/modules/push/vapid";
import { type FakeGateway, startFakeGateway } from "./fakes/fake-gateway";
import { login, noExternalPush, openForTest, plentyOfDisk, testConfig } from "./helpers/app";
import { testEnv } from "./helpers/env";

const KEY = (id: string, fill: number) => `${id}:${Buffer.alloc(32, fill).toString("base64")}`;
const MINE = KEY("k1", 1);
const NEXT = KEY("k2", 2);
const OTHER = KEY("k9", 9);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dodok-keys-"));
  useSecretKeys(MINE);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  // 같은 프로세스의 다른 시험이 쓰는 키로 되돌린다
  useSecretKeys(testEnv.SECRET_ENCRYPTION_KEYS!);
});

const logger = () => ({ info: vi.fn(), error: vi.fn() });
const text = (path: string) => readFileSync(path, "utf8");
const gatewayDir = (id = "g1") => join(dir, "orgs", "o1", "gateways", id);
const at = (path: string) => keyFile(path, gatewayField(path));
/** 진짜 기기 키 하나를 만든다 */
const identityAt = (id = "g1") => {
  const path = join(gatewayDir(id), "device.json");
  return { path, identity: loadOrCreateDeviceIdentity(path, 1, at(path)) };
};
/** 폴더의 파일 이름과 내용 모두 */
const tree = (root: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => [join(e.parentPath, e.name).slice(root.length), text(join(e.parentPath, e.name))]),
  );

describe("키 파일 하나", () => {
  it("쓰면 파일과 사본이 생긴다. 사본에는 원문이 없고 둘 다 주인만 읽는다", () => {
    const { path, identity } = identityAt();
    const sealed = text(path + SEALED_SUFFIX);
    for (const line of identity.privateKeyPem.split("\n").filter((l) => l.length > 20))
      expect(sealed).not.toContain(line);
    expect(sealed).not.toContain(identity.deviceId);
    for (const p of [path, path + SEALED_SUFFIX]) expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(readdirSync(gatewayDir()).toSorted()).toEqual(["device.json", "device.json.sealed"]);
  });

  it("파일이 없으면 사본에서 되살리고, 그 뒤로 사본이 파일보다 오래되지 않는다", () => {
    const { path, identity } = identityAt();
    const before = text(path);
    rmSync(path);
    expect(loadOrCreateDeviceIdentity(path, 2, at(path))).toEqual(identity);
    expect(text(path)).toBe(before);
    expect(statSync(path + SEALED_SUFFIX).mtimeMs).toBeGreaterThanOrEqual(statSync(path).mtimeMs);
  });

  it.each([
    ["다른 키로 잠근 것", (path: string) => (useSecretKeys(OTHER), path)],
    ["깨진 것", (path: string) => (writeFileSync(path + SEALED_SUFFIX, "깨짐"), path)],
    ["빈 것", (path: string) => (writeFileSync(path + SEALED_SUFFIX, ""), path)],
    [
      "다른 Gateway 의 것",
      (path: string) => {
        const other = identityAt("g2").path;
        writeFileSync(path + SEALED_SUFFIX, text(other + SEALED_SUFFIX));
        return path;
      },
    ],
  ])("사본만 있는데 풀지 못하면 새 키를 만들지 않고 아무것도 고치지 않는다 — %s", (_, spoil) => {
    const { path } = identityAt();
    rmSync(path);
    spoil(path);
    const before = tree(gatewayDir());
    expect(() => loadOrCreateDeviceIdentity(path, 2, at(path))).toThrow(
      expect.objectContaining({ cause: expect.any(KeyFileLockedError) }),
    );
    expect(tree(gatewayDir())).toEqual(before);
  });

  it("사본을 읽을 수 없는 오류도 없는 것으로 치지 않는다", () => {
    const { path } = identityAt();
    rmSync(path);
    rmSync(path + SEALED_SUFFIX);
    mkdirSync(path + SEALED_SUFFIX);
    expect(() => loadOrCreateDeviceIdentity(path, 2, at(path))).toThrow();
    expect(readdirSync(gatewayDir())).toEqual(["device.json.sealed"]);
  });

  it("사본을 쓰지 못해도 키는 남고 알린다", () => {
    const path = join(gatewayDir(), "device-tokens.json");
    mkdirSync(path + SEALED_SUFFIX, { recursive: true });
    const failed = vi.fn();
    keyFile(path, gatewayField(path), failed).write("{}");
    expect(text(path)).toBe("{}");
    expect(failed).toHaveBeenCalledOnce();
  });

  it("지우면 사본도 지운다", () => {
    const { path } = identityAt();
    at(path).remove();
    expect(readdirSync(gatewayDir())).toEqual([]);
    expect(at(path).read()).toBeUndefined();
  });
});

describe("부팅 때 맞추기", () => {
  const vapidAt = () => join(dir, "vapid.json");

  it("사본이 없던 파일마다 사본을 만든다. 한 번 더 불러도 고치지 않는다", () => {
    const { path } = identityAt();
    loadVapidKeys({ dataDir: dir });
    const tokens = join(gatewayDir(), "device-tokens.json");
    writeFileSync(tokens, '{"a":{"scopes":[],"token":"t"}}');
    rmSync(path + SEALED_SUFFIX);
    rmSync(vapidAt() + SEALED_SUFFIX);
    const log = logger();
    syncKeyFiles(dir, log);
    expect(log.info).toHaveBeenCalledWith({ sealed: 3, restored: 0 }, expect.any(String));
    expect(log.error).not.toHaveBeenCalled();
    const before = tree(dir);
    const again = logger();
    syncKeyFiles(dir, again);
    expect(again.info).not.toHaveBeenCalled();
    expect(tree(dir)).toEqual(before);
  });

  it("파일이 정본이다 — 되돌린 서버가 파일만 고쳤으면 사본이 따라간다", () => {
    const { path } = identityAt();
    const tokens = join(gatewayDir(), "device-tokens.json");
    at(tokens).write('{"old":1}');
    writeFileSync(tokens, '{"new":1}');
    syncKeyFiles(dir, logger());
    expect(text(tokens)).toBe('{"new":1}');
    rmSync(tokens);
    rmSync(path);
    syncKeyFiles(dir, logger());
    expect(text(tokens)).toBe('{"new":1}');
  });

  it("내용이 같아도 사본이 파일보다 오래됐으면 새로 쓴다", () => {
    const { path } = identityAt();
    utimesSync(path + SEALED_SUFFIX, new Date(0), new Date(0));
    syncKeyFiles(dir, logger());
    expect(statSync(path + SEALED_SUFFIX).mtimeMs).toBeGreaterThanOrEqual(statSync(path).mtimeMs);
  });

  it("되돌린 서버가 토큰 파일만 지웠으면 사본에서 되살리지 않는다", () => {
    identityAt();
    const tokens = join(gatewayDir(), "device-tokens.json");
    at(tokens).write('{"old":1}');
    rmSync(tokens);
    syncKeyFiles(dir, logger());
    expect(readdirSync(gatewayDir()).toSorted()).toEqual(["device.json", "device.json.sealed"]);
  });

  it("깨진 파일로 멀쩡한 사본을 덮지 않는다 — 깨진 파일을 지우면 되살아난다", () => {
    const { path, identity } = identityAt();
    const vapid = loadVapidKeys({ dataDir: dir });
    writeFileSync(path, "{");
    writeFileSync(vapidAt(), "");
    const log = logger();
    syncKeyFiles(dir, log);
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(() => loadVapidKeys({ dataDir: dir })).toThrow(/이 파일만 삭제하고/);
    rmSync(path);
    rmSync(vapidAt());
    syncKeyFiles(dir, logger());
    expect(loadOrCreateDeviceIdentity(path, 2, at(path))).toEqual(identity);
    expect(loadVapidKeys({ dataDir: dir })).toEqual(vapid);
  });

  it("암호화 키를 바꾸면 첫 키로 다시 잠근다. 그 뒤로는 옛 키 없이 풀린다", () => {
    const { path, identity } = identityAt();
    useSecretKeys(`${NEXT},${MINE}`);
    syncKeyFiles(dir, logger());
    useSecretKeys(NEXT);
    rmSync(path);
    expect(loadOrCreateDeviceIdentity(path, 2, at(path))).toEqual(identity);
  });

  it("키를 잃었어도 파일이 있으면 그대로 쓰고 지금 키로 다시 잠근다", () => {
    const { path } = identityAt();
    useSecretKeys(OTHER);
    const log = logger();
    syncKeyFiles(dir, log);
    expect(log.error).not.toHaveBeenCalled();
    rmSync(path);
    expect(at(path).read()).toBeDefined();
  });

  it("사본만 있는데 풀지 못하면 알리고 그대로 둔다. VAPID 는 null 이다", () => {
    const { path } = identityAt();
    loadVapidKeys({ dataDir: dir });
    rmSync(path);
    rmSync(vapidAt());
    useSecretKeys(OTHER);
    const before = tree(dir);
    const log = logger();
    syncKeyFiles(dir, log);
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(loadVapidKeys({ dataDir: dir })).toBeNull();
    expect(tree(dir)).toEqual(before);
    // 키를 되찾으면 그대로 쓴다
    useSecretKeys(MINE);
    expect(loadVapidKeys({ dataDir: dir })).not.toBeNull();
  });

  it("쓰다 꺼진 임시 파일을 치운다", () => {
    identityAt();
    writeFileSync(join(gatewayDir(), ".1700000000000-7.tmp"), "쓰던 것");
    writeFileSync(join(dir, ".vapid.json.x.tmp"), "쓰던 것");
    writeFileSync(join(dir, ".other.tmp"), "남의 것");
    syncKeyFiles(dir, logger());
    expect(readdirSync(gatewayDir()).toSorted()).toEqual(["device.json", "device.json.sealed"]);
    expect(readdirSync(dir).toSorted()).toEqual([".other.tmp", "orgs"]);
  });
});

describe("서버", () => {
  let gateway: FakeGateway;
  let app: App | undefined;
  beforeEach(async () => void (gateway = await startFakeGateway()));
  afterEach(async () => {
    await app?.close();
    app = undefined;
    await gateway.close();
  });

  const errors: string[] = [];
  const boot = async (DODOK_DB_PATH: string, keys: string) => {
    errors.length = 0;
    const config = await testConfig({
      ...testEnv,
      DODOK_DB_PATH,
      DODOK_DATA_DIR: dir,
      DODOK_ATTACHMENTS_DIR: join(dir, "attachments"),
      DODOK_VAPID_PUBLIC_KEY: "",
      DODOK_VAPID_PRIVATE_KEY: "",
      SECRET_ENCRYPTION_KEYS: keys,
      LOG_LEVEL: "warn",
    });
    const { createLogger } = await import("../src/logger");
    const log = createLogger("warn", { write: (line: string) => void errors.push(line) });
    app = openForTest(
      await createApp(config, { pushSend: noExternalPush, statfs: plentyOfDisk, logger: log }),
    );
    await app.fastify.listen({ host: "127.0.0.1", port: 0 });
    return app;
  };
  /** 서버가 Gateway 에 보낸 기기 id 들 */
  const devices = () =>
    gateway.requests
      .filter((r) => r.method === "connect")
      .map((r) => (r.params as { device?: { id?: string } }).device?.id);
  const vapidOf = async (a: App, headers: { authorization: string }) =>
    a.fastify.inject({ url: "/api/v1/push/vapid-public-key", headers });

  it("파일을 모두 잃어도 사본에서 되살려 같은 기기로 붙고 같은 푸시 키를 낸다. 키가 틀리면 새로 만들지 않는다", async () => {
    const db = `key-files-${uuid()}`;
    const first = await boot(db, MINE);
    const owner = (await login(first)).headers;
    const added = await first.fastify.inject({
      method: "POST",
      url: "/api/v1/gateways",
      headers: owner,
      payload: { name: "사무실", url: gateway.url, token: "t" },
    });
    expect(added.statusCode).toBe(201);
    const home = join(dir, "orgs", DEFAULT_ORG_ID, "gateways", added.json().id as string);
    await vi.waitFor(() => expect(devices()).toHaveLength(1));
    const [device] = devices();
    const publicKey = (await vapidOf(first, owner)).json().publicKey as string;
    await first.close();

    const plain = [join(home, "device.json"), join(dir, "vapid.json")];
    for (const path of plain) {
      expect(() => statSync(path + SEALED_SUFFIX)).not.toThrow();
      rmSync(path);
    }
    const second = await boot(db, MINE);
    await vi.waitFor(() => expect(devices()).toHaveLength(2));
    expect(devices()[1]).toBe(device);
    expect((await vapidOf(second, owner)).json().publicKey).toBe(publicKey);
    await second.close();

    // 키를 잃었다 — 서버는 뜨고, Gateway 에는 붙지 않고, 푸시 키는 내지 않는다
    for (const path of plain) rmSync(path);
    const before = tree(home);
    const third = await boot(db, OTHER);
    await vi.waitFor(() => expect(errors.join("")).toContain("gateway connect failed"), { timeout: 5_000 });
    expect(devices()).toHaveLength(2);
    const off = await vapidOf(third, owner);
    expect([off.statusCode, off.json().code]).toEqual([503, "PUSH_UNAVAILABLE"]);
    const can = await third.fastify.inject({ url: "/api/v1/push/capabilities", headers: owner });
    expect(can.json().webpush).toBe(false);
    expect(errors.join("")).toContain("web push is off");
    expect(tree(home)).toEqual(before);
    expect(readdirSync(dir)).not.toContain("vapid.json");
    await third.close();

    // 키를 되찾으면 처음의 것으로 돌아온다
    const fourth = await boot(db, MINE);
    await vi.waitFor(() => expect(devices()).toHaveLength(3));
    expect(devices()[2]).toBe(device);
    expect((await vapidOf(fourth, owner)).json().publicKey).toBe(publicKey);
    expect(createPublicKey(JSON.parse(text(plain[0]!)).privateKeyPem).asymmetricKeyType).toBe("ed25519");
  });
});
