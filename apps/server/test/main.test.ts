import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// 진입점을 가짜 의존성으로 한 번 돌린다 — 소스 실행 cwd 옮기기는 번들인 척(isBundled true)으로 건너뛰고 아래에서 함수로 직접 잰다
const fake = vi.hoisted(() => {
  const setPreviousClean = vi.fn();
  const listen = vi.fn(async () => undefined);
  const announceSetup = vi.fn(async () => undefined);
  const app = {
    ops: {},
    logger: { info: vi.fn(), warn: vi.fn() },
    url: "http://127.0.0.1:0",
    fastify: { listen },
    setPreviousClean,
    auth: { announceSetup },
  };
  return { app, announceSetup, setPreviousClean, listen, installProcessHandlers: vi.fn() };
});
vi.mock("../src/runtime", () => ({
  isBundled: () => true,
  unwritableDataPath: () => null,
  dataDirErrorMessage: () => "",
}));
vi.mock("../src/config", () => ({
  loadConfig: () => ({
    DODOK_DATA_DIR: "/nowhere",
    dbPath: "/nowhere/db",
    attachmentsDir: "/nowhere/a",
    HOST: "127.0.0.1",
    PORT: 0,
  }),
}));
vi.mock("../src/app", () => ({ createApp: async () => fake.app }));
vi.mock("../src/modules/ops/health", () => ({
  startRunState: () => ({ previousClean: false, markClean: () => undefined }),
}));
vi.mock("../src/process-handlers", () => ({ installProcessHandlers: fake.installProcessHandlers }));

const { enterSourceRoot, USAGE } = await import("../src/main");

describe("main 진입점", () => {
  it("직전 종료 표지(startRunState 의 previousClean)를 앱에 넘기고 listen 한다(ops/status 의 previousClean)", () => {
    expect(fake.setPreviousClean).toHaveBeenCalledWith(false);
    expect(fake.installProcessHandlers).toHaveBeenCalledTimes(1);
    expect(fake.listen).toHaveBeenCalledWith({ host: "127.0.0.1", port: 0 });
    // 첫 설정의 링크는 요청을 받을 수 있게 된 뒤에 낸다
    expect(fake.announceSetup.mock.invocationCallOrder[0]).toBeGreaterThan(
      fake.listen.mock.invocationCallOrder[0]!,
    );
  });
});

it("도움말은 명령마다 한 줄이다", () => {
  const lines = USAGE.split("\n");
  for (const name of ["serve", "migrate", "backups seal", "setup key", "admin reset-link", "secrets renew"])
    expect(
      lines.filter((l) => l.startsWith(`  ${name}`)),
      name,
    ).not.toHaveLength(0);
});

describe("main 진입점 — S3 모드 부팅 확인(S3 스펙 S3)", () => {
  it("첨부 저장소 확인(check)이 실패하면 키·시크릿 없는 한 줄을 찍고 exit(1)", async () => {
    vi.resetModules();
    const { BlobStoreCheckError } = await import("../src/modules/attachments/blob-store");
    const unwritable = vi.fn(() => null);
    vi.doMock("../src/runtime", () => ({
      isBundled: () => true,
      unwritableDataPath: unwritable,
      dataDirErrorMessage: () => "",
    }));
    vi.doMock("../src/config", () => ({
      loadConfig: () => ({
        DODOK_DATA_DIR: "/nowhere",
        dbPath: "/nowhere/db",
        attachmentsDir: "/nowhere/a",
        attachmentsStorage: "s3",
        HOST: "127.0.0.1",
        PORT: 0,
      }),
    }));
    vi.doMock("../src/app", () => ({
      createApp: async () => {
        throw new BlobStoreCheckError(
          "설정 오류: 첨부 저장소(S3)에 닿을 수 없다 — HeadBucket NotFound (HTTP 404)",
        );
      },
    }));
    vi.doMock("../src/modules/attachments/blob-store", () => ({ BlobStoreCheckError }));
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${String(code)}`);
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(import("../src/main")).rejects.toThrow("exit 1");
      expect(error).toHaveBeenCalledWith(
        "설정 오류: 첨부 저장소(S3)에 닿을 수 없다 — HeadBucket NotFound (HTTP 404)",
      );
      // S3 모드는 첨부 디렉터리를 쓰기 검사에 넣지 않는다
      expect(unwritable).toHaveBeenCalledWith({ dataDir: "/nowhere", dbPath: "/nowhere/db" });
    } finally {
      exit.mockRestore();
      error.mockRestore();
      vi.doUnmock("../src/runtime");
      vi.doUnmock("../src/config");
      vi.doUnmock("../src/app");
      vi.doUnmock("../src/modules/attachments/blob-store");
    }
  });

  it("그 밖의 부팅 오류는 그대로 던진다(exit 하지 않는다)", async () => {
    vi.resetModules();
    vi.doMock("../src/runtime", () => ({
      isBundled: () => true,
      unwritableDataPath: () => null,
      dataDirErrorMessage: () => "",
    }));
    vi.doMock("../src/config", () => ({
      loadConfig: () => ({ DODOK_DATA_DIR: "/nowhere", dbPath: "/nowhere/db", attachmentsDir: "/nowhere/a" }),
    }));
    vi.doMock("../src/app", () => ({
      createApp: async () => {
        throw new Error("db broken");
      },
    }));
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${String(code)}`);
    });
    try {
      await expect(import("../src/main")).rejects.toThrow("db broken");
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
      vi.doUnmock("../src/runtime");
      vi.doUnmock("../src/config");
      vi.doUnmock("../src/app");
    }
  });
});

describe("enterSourceRoot — 소스 실행의 cwd 옮기기", () => {
  function tree(withEnv: boolean) {
    const root = mkdtempSync(join(tmpdir(), "dodok-main-cwd-"));
    const src = join(root, "apps", "server", "src");
    mkdirSync(src, { recursive: true });
    if (withEnv) writeFileSync(join(root, ".env"), "X=1\n");
    return { root, src };
  }
  const proc = () => ({ chdir: vi.fn(), loadEnvFile: vi.fn() });

  it("소스 실행이면 src 의 세 단계 위(저장소 루트)로 옮기고 루트 .env 를 읽는다", () => {
    const { root, src } = tree(true);
    try {
      const p = proc();
      enterSourceRoot(false, src, p);
      expect(p.chdir).toHaveBeenCalledWith(root);
      expect(p.loadEnvFile).toHaveBeenCalledWith(join(root, ".env"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("루트에 .env 가 없으면 옮기기만 한다", () => {
    const { root, src } = tree(false);
    try {
      const p = proc();
      enterSourceRoot(false, src, p);
      expect(p.chdir).toHaveBeenCalledWith(root);
      expect(p.loadEnvFile).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("번들이면 cwd 를 옮기지도 .env 를 읽지도 않는다", () => {
    const { root, src } = tree(true);
    try {
      const p = proc();
      enterSourceRoot(true, src, p);
      expect(p.chdir).not.toHaveBeenCalled();
      expect(p.loadEnvFile).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("기본 here 는 실제 src 디렉터리 — 이 저장소의 루트를 가리킨다", () => {
    const p = proc();
    enterSourceRoot(false, undefined, p);
    expect(p.chdir).toHaveBeenCalledWith(join(import.meta.dirname, "../../.."));
  });
});
