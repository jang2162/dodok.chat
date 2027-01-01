/** `dodok-server backups seal` — 백업에 든 키 파일을 잠근다. 잠근 것을 다시 읽어 풀어 본 뒤에만 원본을 지우는지 본다 */
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDbCommand } from "../src/db-cli";
import { open, seal, useSecretKeys } from "../src/db/secrets";
import { testEnv } from "./helpers/env";

const KEYS = testEnv.SECRET_ENCRYPTION_KEYS as string;
const OTHER = `k9:${Buffer.alloc(32, 9).toString("base64")}`;
const GATEWAY = "orgs/o1/gateways/g1";
const FILES = {
  "vapid.json": "vapid.json",
  [`${GATEWAY}/device.json`]: "gateways/g1/device.json",
  [`${GATEWAY}/device-tokens.json`]: "gateways/g1/device-tokens.json",
} as const;
const textOf = (path: string) => `{"비밀":"${path}"}`;

let data: string;
beforeEach(() => {
  data = fs.mkdtempSync(join(tmpdir(), "dodok-backup-keys-"));
  useSecretKeys(KEYS);
});
afterEach(() => {
  fs.chmodSync(data, 0o700);
  fs.rmSync(data, { recursive: true, force: true });
});

const at = (...parts: string[]) => join(data, "backups", ...parts);
const put = (path: string, text: string) => {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, text);
};
function backup(name: string, dump = "dodok.dump"): void {
  put(at(name, dump), "PGDMP");
  for (const path of Object.keys(FILES)) put(at(name, path), textOf(path));
}
const list = (name: string) =>
  (fs.readdirSync(at(name), { recursive: true }) as string[])
    .filter((p) => fs.statSync(at(name, p)).isFile())
    .toSorted();
const sealBackups = async (keys = KEYS) => {
  const out: string[] = [];
  const code = await runDbCommand(
    ["backups", "seal"],
    { ...testEnv, DODOK_DATA_DIR: data, SECRET_ENCRYPTION_KEYS: keys },
    { out: (l) => out.push(l), err: (l) => out.push(l) },
  );
  return { code, text: out.join("\n") };
};

describe("잠근다", () => {
  it("모든 백업의 키 파일이 잠근 것으로 바뀌고, 풀면 원본이다. 다시 불러도 된다", async () => {
    backup("2027-01-01T00-00-00-000Z");
    backup("오래 둘 것");
    const { code, text } = await sealBackups();
    expect(code, text).toBe(0);
    expect(text).toContain("잠근 파일 6개");
    for (const name of ["2027-01-01T00-00-00-000Z", "오래 둘 것"]) {
      expect(list(name)).toEqual(["dodok.dump", ...Object.keys(FILES).map((p) => `${p}.sealed`)].toSorted());
      for (const [path, field] of Object.entries(FILES)) {
        const stored = fs.readFileSync(at(name, `${path}.sealed`), "utf8");
        expect(stored).not.toContain("비밀");
        expect(open(stored, field as (typeof FILES)["vapid.json"])).toBe(textOf(path));
        expect(fs.statSync(at(name, `${path}.sealed`)).mode & 0o777).toBe(0o600);
      }
    }
    expect((await sealBackups()).text).toContain("잠글 파일이 없습니다");
  });

  it("잠근 뒤 원본을 지우기 전에 꺼졌으면 다시 불러 마저 지운다", async () => {
    backup("b");
    put(at("b/vapid.json.sealed"), seal(textOf("vapid.json"), "vapid.json"));
    expect((await sealBackups()).code).toBe(0);
    expect(list("b").filter((p) => p.endsWith(".json"))).toEqual([]);
  });

  it("0.3.0 앞의 백업, 만드는 중인 것, 백업이 아닌 폴더는 건드리지 않는다", async () => {
    backup("2026-01-01T00-00-00-000Z", "dodok.sqlite");
    backup(".partial-1");
    backup("그냥 폴더", "메모.txt");
    const names = ["2026-01-01T00-00-00-000Z", ".partial-1", "그냥 폴더"];
    const before = names.map(list);
    expect((await sealBackups()).text).toContain("백업 0개");
    expect(names.map(list)).toEqual(before);
  });
});

describe("확인하지 못하면 원본을 지우지 않는다", () => {
  const keeps = async (name: string, keys?: string) => {
    const { code, text } = await sealBackups(keys);
    expect(code, text).toBe(1);
    expect(fs.readFileSync(at(name, "vapid.json"), "utf8")).toBe(textOf("vapid.json"));
    return text;
  };

  it("있던 사본의 내용이 다르다 — 나머지는 잠근다", async () => {
    backup("b");
    const other = seal('{"비밀":"다른 키"}', "vapid.json");
    put(at("b/vapid.json.sealed"), other);
    expect(await keeps("b")).toContain("잠근 파일 2개, 잠그지 못한 파일 1개");
    expect(fs.readFileSync(at("b/vapid.json.sealed"), "utf8")).toBe(other);
  });

  it("있던 사본을 지금 키로 풀 수 없다", async () => {
    backup("b");
    put(at("b/vapid.json.sealed"), seal(textOf("vapid.json"), "vapid.json"));
    await keeps("b", OTHER);
  });

  it("다른 자리에서 온 사본이다", async () => {
    backup("b");
    put(at("b/vapid.json.sealed"), seal(textOf("vapid.json"), "gateways/g1/device.json"));
    await keeps("b");
  });

  it("사본을 쓸 수 없다", async () => {
    backup("b");
    fs.chmodSync(at("b"), 0o500);
    try {
      await keeps("b");
      expect(list("b")).toContain("vapid.json");
    } finally {
      fs.chmodSync(at("b"), 0o700);
    }
  });

  it("글자로 되돌릴 수 없는 파일이다", async () => {
    backup("b");
    const broken = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
    fs.writeFileSync(at("b/vapid.json"), broken);
    expect((await sealBackups()).code).toBe(1);
    expect(fs.readFileSync(at("b/vapid.json"))).toEqual(broken);
    expect(fs.existsSync(at("b/vapid.json.sealed"))).toBe(false);
  });
});
