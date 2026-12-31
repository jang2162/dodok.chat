import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ATTACHMENT_GRANT_HEADER, type ReadAttachmentGrant } from "@dodok/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAttachmentTools } from "../src/attachment-tool";
import { type AttachmentsHttp, AttachmentsHttpError, createAttachmentsHttp } from "../src/attachments-http";
import type { ControlCallOutcome } from "../src/control-tools";
import { createFileStore, loadInboundFiles, openFilesDir } from "../src/inbound-files";
import { runStart } from "./helpers/fixtures";

const M = "0192f000-0000-7000-8000-00000000b001";
const A = "01a0cc16-22ee-7018-826c-000000000001";
const RUN = "0192f000-0000-7000-8000-00000000c001";
const GRANT = "SECRET-GRANT";
let base: string;
beforeEach(() => (base = realpathSync.native(mkdtempSync(join(tmpdir(), "dodok-att-")))));
afterEach(() => rmSync(base, { recursive: true, force: true }));

const grant = (more: Partial<ReadAttachmentGrant> = {}): ReadAttachmentGrant => ({
  id: A,
  messageId: M,
  name: "노트.md",
  mime: "text/markdown",
  kind: "file",
  size: 6,
  order: 1,
  grant: GRANT,
  ...more,
});
function setup(data: unknown, download?: AttachmentsHttp["download"], signal = new AbortController().signal) {
  const store = createFileStore(join(base, "files"));
  const files = store.of("s1");
  const asked: { id: string; grant: string | undefined }[] = [];
  const [tool] = createAttachmentTools({
    files,
    binding: async () => ({
      runId: RUN,
      signal,
      http: {
        upload: () => Promise.reject(new Error("no")),
        download: async (id, o) => {
          asked.push({ id, grant: o?.grant });
          return download ? download(id, o) : { bytes: Buffer.from("본문"), mime: "x" };
        },
      },
      control: async () => data as ControlCallOutcome,
    }),
  });
  const run = async () => {
    const r = (await tool!.handler({ messageId: M, attachmentId: A }, {})) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(r.content[0]!.text).not.toContain(GRANT);
    return { text: r.content[0]!.text, isError: r.isError === true };
  };
  return { store, files, asked, run };
}
const ok = (more?: Partial<ReadAttachmentGrant>) => ({ ok: true, data: grant(more) });

describe("read_attachment", () => {
  it("세션의 폴더에 두고 경로와 작은 본문을 준다. 다시 부르면 또 받지 않는다", async () => {
    const t = setup(ok());
    const first = await t.run();
    const path = join(t.files.dir, M, "1-노트.md");
    expect(first).toMatchObject({ isError: false });
    expect(first.text).toContain(path);
    expect(first.text).toContain('<attached-file name="노트.md">\n본문\n</attached-file>');
    expect(readFileSync(path, "utf8")).toBe("본문");
    expect(await t.run()).toEqual(first);
    expect(t.asked).toEqual([{ id: A, grant: GRANT }]);
  });

  it("링크한 대화의 것은 따로 두고 실행이 끝나면 지운다. 다음 실행의 앞선 파일 목록에도 없다", async () => {
    const t = setup(ok({ scope: "linked", notice: "링크한 DM" }));
    const { text } = await t.run();
    const path = join(t.files.dir, "linked", RUN, M, "1-노트.md");
    expect(text).toContain(path);
    expect(text).toContain("링크한 DM 이 파일은 이 실행이 끝나면 지워집니다.");
    const { deliver } = runStart();
    const later = await loadInboundFiles(
      deliver,
      t.files,
      { upload: () => Promise.reject(new Error()), download: () => Promise.reject(new Error()) },
      new AbortController().signal,
    );
    expect(later(false)).toBe("");
    t.store.endRun("s1", "0192f000-0000-7000-8000-00000000c0ff");
    expect(existsSync(path)).toBe(true);
    t.store.endRun("s1", RUN);
    expect(existsSync(path)).toBe(false);
  });

  it("러너가 도중에 죽었으면 다음에 뜰 때 지운다. 보통의 파일은 둔다", async () => {
    const t = setup(ok({ scope: "linked" }));
    await t.run();
    mkdirSync(join(t.files.dir, M), { recursive: true });
    writeFileSync(join(t.files.dir, M, "1-a.md"), "a");
    createFileStore(join(base, "files")).clearLinked();
    expect(existsSync(join(t.files.dir, "linked"))).toBe(false);
    expect(existsSync(join(t.files.dir, M, "1-a.md"))).toBe(true);
  });

  it("서버가 거절하거나, 받지 못하거나, 답의 꼴이 다르면 오류로 알린다", async () => {
    const no = await setup({ ok: false, error: { code: "OUT_OF_SCOPE", message: "범위 밖" } }).run();
    expect(no).toMatchObject({ isError: true });
    expect(no.text).toContain("OUT_OF_SCOPE");
    const gone = await setup(ok(), () => Promise.reject(new AttachmentsHttpError("x", 404))).run();
    expect(gone).toMatchObject({ isError: true });
    expect(gone.text).toContain("서버에서 찾을 수 없음");
    expect((await setup({ ok: true, data: { grant: GRANT } }).run()).isError).toBe(true);
    const stopped = new AbortController();
    stopped.abort();
    expect((await setup(ok(), undefined, stopped.signal).run()).isError).toBe(true);
  });

  it("이름과 id 로 세션의 폴더를 벗어나지 못한다", async () => {
    const { text } = await setup(ok({ name: "../../x/../a.sh", scope: "linked" })).run();
    expect(text).toContain(join(base, "files"));
    expect(existsSync(join(base, "x"))).toBe(false);
    expect(existsSync(join(base, "a.sh"))).toBe(false);
  });

  it("Codex 의 샌드박스에 적을 폴더를 첨부가 없어도 미리 만든다", () => {
    const files = createFileStore(join(base, "files")).of("s2");
    const { deliver } = runStart();
    expect(openFilesDir(files, deliver)).toBeUndefined();
    expect(openFilesDir(files, deliver, true)).toBe(files.dir);
  });

  it("허락은 주소가 아니라 머리말로 간다", async () => {
    let seen: { url: string; headers: Headers } | undefined;
    const http = createAttachmentsHttp({
      serverUrl: "http://x",
      token: "t",
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url, headers: new Headers(init.headers) };
        return new Response("a");
      }) as typeof fetch,
    });
    await http.download(A, { grant: GRANT });
    expect(seen!.url).not.toContain(GRANT);
    expect(seen!.headers.get(ATTACHMENT_GRANT_HEADER)).toBe(GRANT);
  });
});
