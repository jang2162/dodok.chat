import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Attachment } from "@dodok/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AttachmentsHttp, AttachmentsHttpError } from "../src/attachments-http";
import { filesToolDecision } from "../src/drivers/claude/run";
import { createFileStore, inlineFileText, loadInboundFiles, receiveFiles } from "../src/inbound-files";
import { createPathMasker } from "../src/mask";
import { runStart } from "./helpers/fixtures";

const M1 = "0192f000-0000-7000-8000-00000000b001";
let base: string;
beforeEach(() => (base = realpathSync.native(mkdtempSync(join(tmpdir(), "dodok-files-")))));
afterEach(() => rmSync(base, { recursive: true, force: true }));

const file = (n: number, name: string, kind: Attachment["kind"] = "file"): Attachment => {
  const id = `01a0cc16-22ee-7018-826c-${String(n).padStart(12, "0")}`;
  return { id, kind, url: `artifact://${id}`, name, mime: "application/octet-stream", size: 1 };
};
const httpOf = (download: AttachmentsHttp["download"]): AttachmentsHttp => ({
  upload: () => Promise.reject(new Error("no")),
  download,
});
const says = (text: string | Buffer) => httpOf(async () => ({ bytes: Buffer.from(text), mime: "x" }));
const idle = new AbortController().signal;
const deliverOf = (attachments: Attachment[], id = M1) => {
  const { deliver } = runStart();
  return { ...deliver, message: { ...deliver.message, id, attachments } };
};

describe("받기", () => {
  it("세션과 글마다의 폴더에 나만 읽는 권한으로 두고, 이미지는 받지 않는다", async () => {
    const files = createFileStore(join(base, "files")).of("s1");
    const got = await receiveFiles({
      attachments: [
        file(1, "../개발 뉴스.md".normalize("NFD")),
        file(2, "p.png", "image"),
        file(3, "run.sh"),
      ],
      messageId: M1,
      files,
      http: says("본문"),
      signal: idle,
    });
    const dir = join(files.dir, M1);
    expect(got).toEqual([
      { name: "../개발 뉴스.md", size: 6, path: join(dir, "1-.._개발_뉴스.md"), text: "본문" },
      { name: "run.sh", size: 6, path: join(dir, "2-run.sh"), text: "본문" },
    ]);
    expect(readdirSync(dir)).toHaveLength(2);
    expect(statSync(join(dir, "2-run.sh")).mode & 0o777).toBe(0o600);
    expect(statSync(files.dir).mode & 0o777).toBe(0o700);
  });

  it("받지 못한 것은 까닭을 남기고 나머지는 이어 간다", async () => {
    const files = createFileStore(join(base, "files")).of("s1");
    const http = httpOf((id, o) => {
      if (id.endsWith("1")) return Promise.reject(new AttachmentsHttpError("404", 404));
      if (id.endsWith("2"))
        return new Promise((_, reject) =>
          o!.signal!.addEventListener("abort", () => reject(new AttachmentsHttpError("끊김"))),
        );
      if (id.endsWith("3")) return Promise.reject(new AttachmentsHttpError("500", 500));
      return Promise.resolve({ bytes: Buffer.from("x"), mime: "x" });
    });
    const run = (dir = files) =>
      receiveFiles({
        attachments: [1, 2, 3, 4].map((n) => file(n, `${n}`)),
        messageId: M1,
        files: dir,
        http,
        signal: idle,
        timeoutMs: 30,
      });
    expect((await run()).map((f) => ("failed" in f ? f.failed : "ok"))).toEqual([
      "not_found",
      "timeout",
      "download",
      "ok",
    ]);
    // 폴더 자리에 파일이 있다
    writeFileSync(join(base, "blocked"), "");
    const bad = { root: base, dir: join(base, "blocked") };
    expect((await run(bad)).at(-1)).toMatchObject({ failed: "save" });
  });

  it("멈춘 실행은 기다리지 않는다", async () => {
    const stop = new AbortController();
    const files = createFileStore(join(base, "files")).of("s1");
    const run = receiveFiles({
      attachments: [file(1, "a")],
      messageId: M1,
      files,
      http: httpOf(
        (_, o) =>
          new Promise((_r, reject) => o!.signal!.addEventListener("abort", () => reject(new Error("x")))),
      ),
      signal: stop.signal,
    });
    stop.abort();
    expect(await run).toMatchObject([{ failed: "download" }]);
    expect(existsSync(files.dir)).toBe(false);
  });

  it("글로 볼 것 — UTF-8 이고 이진이 아니고 32 KiB 까지", () => {
    expect(inlineFileText(Buffer.from("a\t가\r\n\u001B[1m"))).toBe("a\t가\r\n\u001B[1m");
    expect(inlineFileText(Buffer.from([0xb0, 0xa1]))).toBeUndefined();
    expect(inlineFileText(Buffer.from("a\0b"))).toBeUndefined();
    expect(inlineFileText(Buffer.alloc(32 * 1024, 97))).toHaveLength(32 * 1024);
    expect(inlineFileText(Buffer.alloc(32 * 1024 + 1, 97))).toBeUndefined();
  });
});

describe("프롬프트", () => {
  it("이어지지 않는 실행에만 앞서 받은 파일의 자리를 알린다", async () => {
    const files = createFileStore(join(base, "files")).of("s1");
    const first = await loadInboundFiles(deliverOf([file(1, "a.md")]), files, says("AAA"), idle);
    expect(first(false)).toContain('<attached-file name="a.md">\nAAA\n</attached-file>');
    expect(first(false)).not.toContain("앞서");
    const next = await loadInboundFiles(deliverOf([], M1.replace(/1$/, "2")), files, says(""), idle);
    expect(next(true)).toBe("");
    expect(next(false)).toContain(`- ${join(files.dir, M1, "1-a.md")}`);
    expect((await loadInboundFiles(deliverOf([file(1, "a")]), undefined, says(""), idle))(false)).toBe("");
  });
});

describe("정리", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const put = (store: ReturnType<typeof createFileStore>, key: string, days: number, bytes = 1) => {
    const { dir } = store.of(key);
    mkdirSync(join(dir, M1), { recursive: true });
    writeFileSync(join(dir, M1, "1-a"), Buffer.alloc(bytes));
    const at = new Date(Date.now() - days * DAY);
    utimesSync(dir, at, at);
    return dir;
  };

  it("마지막 실행 뒤 30일이 지난 세션만 지운다. 남의 폴더와 링크는 두고, 다시 쓰면 늦춰진다", () => {
    const store = createFileStore(join(base, "files"));
    const [old, fresh, used] = [put(store, "old", 31), put(store, "fresh", 29), put(store, "used", 31)];
    store.touch("used");
    store.touch("없음");
    mkdirSync(join(base, "files/other"));
    mkdirSync(join(base, "target"));
    symlinkSync(join(base, "target"), join(base, "files", "a".repeat(32)));
    store.sweep(Date.now());
    expect(
      [old, fresh, used, join(base, "files/other"), join(base, "target")].map((p) => existsSync(p)),
    ).toEqual([false, true, true, true, true]);
  });

  it("모두 상한을 넘으면 오래된 세션부터. 하루 안에 쓴 것은 두고 넘긴다", () => {
    const store = createFileStore(join(base, "files"), 100);
    const dirs = [put(store, "a", 3, 60), put(store, "b", 2, 60), put(store, "c", 0, 90)];
    store.sweep();
    expect(dirs.map((d) => existsSync(d))).toEqual([false, false, true]);
    writeFileSync(join(dirs[2]!, M1, "2-b"), Buffer.alloc(500));
    store.sweep();
    expect(existsSync(dirs[2]!)).toBe(true);
  });
});

describe("Claude Code 의 파일 도구", () => {
  const setup = () => {
    const store = createFileStore(join(base, "files"));
    const [mine, other] = [store.of("mine"), store.of("other")];
    const work = join(base, "work");
    for (const d of [join(mine.dir, M1), join(other.dir, M1), work]) mkdirSync(d, { recursive: true });
    writeFileSync(join(mine.dir, M1, "1-가.md"), "");
    writeFileSync(join(other.dir, M1, "1-나.md"), "");
    symlinkSync(other.dir, join(work, "lnk"));
    const judge = (tool: string, input: unknown) => filesToolDecision(tool, input, work, mine);
    return { mine, other, work, judge };
  };

  it("이 세션의 것은 묻지 않고 읽는다 — 쓰기는 열지 않는다", () => {
    const { mine, judge } = setup();
    const path = join(mine.dir, M1, "1-가.md");
    expect(judge("Read", { file_path: path })).toBe("allow");
    expect(judge("Grep", { pattern: "x", path: mine.dir })).toBe("allow");
    expect(judge("Glob", { pattern: "**/*.md", path: mine.dir })).toBe("allow");
    expect(judge("Glob", { pattern: "*/../../**", path: mine.dir })).toBeNull();
    expect(judge("Edit", { file_path: path })).toBeNull();
    expect(judge("Bash", { command: `cat ${path}` })).toBeNull();
    expect(filesToolDecision("Read", { file_path: path }, base, undefined)).toBeNull();
  });

  it("다른 세션의 것은 돌려 가리켜도 막는다", () => {
    const { mine, other, work, judge } = setup();
    const path = join(other.dir, M1, "1-나.md");
    const key = basename(other.dir);
    for (const p of [
      path,
      `lnk/${M1}/1-나.md`,
      `../files/${key}/${M1}/1-나.md`,
      `${mine.dir}/../${key}/${M1}/1-나.md`,
    ]) {
      expect(judge("Read", { file_path: p }), p).toBe("deny");
      expect(judge("Edit", { file_path: p }), p).toBe("deny");
    }
    expect(judge("Read", { file_path: join(other.dir, "없는 것") })).toBe("deny");
    if (process.platform === "darwin") {
      expect(judge("Read", { file_path: path.normalize("NFD") })).toBe("deny");
      expect(judge("Read", { file_path: path.replace("/files/", "/FILES/").toUpperCase() })).toBe("deny");
    }
    for (const at of [other.dir, mine.root, base, "lnk"])
      expect(judge("Grep", { pattern: "x", path: at }), at).toBe("deny");
    expect(judge("Glob", { pattern: `${other.dir}/**/*.md` })).toBe("deny");
    expect(judge("Glob", { pattern: "../files/**" })).toBe("deny");
    expect(judge("Grep", { pattern: "x" })).toBeNull();
    expect(judge("Read", { file_path: join(work, "a") })).toBeNull();
  });

  it("작업 디렉터리가 첨부 폴더를 품고 있으면 그 안을 찾는 것은 막지 않는다", () => {
    const { mine, other } = setup();
    expect(filesToolDecision("Grep", { pattern: "x" }, base, mine)).toBeNull();
    // 바로 가리키면 그대로 막힌다
    expect(filesToolDecision("Read", { file_path: join(other.dir, M1, "1-나.md") }, base, mine)).toBe("deny");
    expect(filesToolDecision("Grep", { pattern: "x", path: other.dir }, base, mine)).toBe("deny");
  });
});

describe("활동의 경로", () => {
  it("받은 첨부는 `첨부 파일/<이름>` 으로, 다른 세션의 것은 가린다", () => {
    const files = "/Users/mina/.dodok-runner/files/aa";
    const mask = createPathMasker(["/w"], { topLevel: ["Users"], files });
    expect(mask(`cat '${files}/${M1}/1-개발.md' ${files}`)).toBe("cat '첨부 파일/1-개발.md' 첨부 파일");
    expect(mask.path(`${files}/${M1}/1-개발.md`)).toBe("첨부 파일/1-개발.md");
    expect(mask.json(JSON.stringify({ file_path: `${files}/${M1}/1-a.md` }))).toBe(
      '{"file_path":"첨부 파일/1-a.md"}',
    );
    expect(mask(`${files}bb/${M1}/1-a.md`)).toBe("<작업 디렉터리 밖>");
    expect(mask(mask(`${files}/${M1}/1-개발.md`))).toBe("첨부 파일/1-개발.md");
    expect(createPathMasker(["/w"], { showOutside: true, files })(`${files}/x`)).toBe(`${files}/x`);
  });
});
