import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  type Attachment,
  ATTACHMENT_LIMITS,
  formatInboundFiles,
  INBOUND_FILES_NOTICE,
  type InboundDeliver,
  type InboundFile,
  type InboundFileFailure,
  INBOUND_TEXT_MAX_BYTES,
  isInlineText,
  parseArtifactUrl,
  type ReadAttachmentGrant,
  storedFileName,
} from "@dodok/shared";
import { type AttachmentsHttp, AttachmentsHttpError } from "./attachments-http";
import { isInside } from "./ceiling";
import { finalPath } from "./edit-places";

// 이미지가 아닌 첨부 — 러너의 폴더에 두고 에이전트에게 경로를 준다. 프로젝트 폴더에는 쓰지 않는다(git 에 섞인다). 자리는
// `<설정 폴더>/files/<세션 키의 해시>/<메시지 id>/<순번>-<이름>` 이고, 드라이버는 그 세션의 폴더만 읽기로 연다

/** 그 대화의 마지막 실행 뒤 이만큼 지나면 지운다 */
export const FILES_KEEP_DAYS = 30;
/** 모두 이만큼을 넘으면 오래 쓰지 않은 대화부터 지운다. 하루 안에 쓴 대화는 두고 넘긴다 — 도는 중일 수 있다 */
const FILES_KEEP_BYTES = 2 * 1024 ** 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const AT_ONCE = 2;
const EARLIER_MAX = 20;

/** 한 세션의 첨부 자리 — root 는 모든 세션의 것이 있는 폴더 */
export type SessionFiles = { root: string; dir: string };

export type FileStore = {
  /** 그 세션의 자리. 폴더는 파일을 받을 때 만든다 */
  of(sessionKey: string): SessionFiles;
  /** 그 세션을 지금 쓴다 — 정리의 기준 시각 */
  touch(sessionKey: string): void;
  sweep(now?: number): void;
  /** 그 실행 동안만 읽게 받은 파일을 지운다 */
  endRun(sessionKey: string, runId: string): void;
  /** 앞서 죽은 러너가 남긴 그런 파일을 모두 지운다 — 뜰 때 실행을 받기 전에 */
  clearLinked(): void;
};

/**
 * 사람이 링크한 다른 대화의 파일 — 그 실행 동안만 연다. 드라이버가 여는 것이 세션의 폴더라 그 안에 두되, 이름 하나 아래에 모아 러너가
 * 도중에 죽었어도 다음에 뜰 때 찾아 지운다
 */
const LINKED_DIR = "linked";
const SESSION_DIR = /^[0-9a-f]{32}$/;

function sizeOf(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) total += lstatSync(join(entry.parentPath, entry.name)).size;
  return total;
}

export function createFileStore(place: string, keepBytes = FILES_KEEP_BYTES): FileStore {
  try {
    mkdirSync(place, { recursive: true, mode: 0o700 });
  } catch {
    // 만들지 못하면 받을 때 저장 실패로 알린다
  }
  // 드라이버의 판정과 샌드박스는 링크를 푼 경로로 본다
  const root = finalPath(place) ?? place;
  const of = (sessionKey: string): SessionFiles => ({
    root,
    dir: join(root, createHash("sha256").update(sessionKey).digest("hex").slice(0, 32)),
  });
  const remove = (path: string) => {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      // 다음에 뜰 때 다시 지운다
    }
  };
  return {
    of,
    endRun: (sessionKey, runId) => remove(join(of(sessionKey).dir, LINKED_DIR, basename(runId))),
    clearLinked() {
      let names: string[];
      try {
        names = readdirSync(root).filter((name) => SESSION_DIR.test(name));
      } catch {
        return;
      }
      for (const name of names) remove(join(root, name, LINKED_DIR));
    },
    touch(sessionKey) {
      try {
        const now = new Date();
        utimesSync(of(sessionKey).dir, now, now);
      } catch {
        // 받은 파일이 없는 세션
      }
    },
    sweep(now = Date.now()) {
      let names: string[];
      try {
        names = readdirSync(root).filter((name) => SESSION_DIR.test(name));
      } catch {
        return;
      }
      const kept: { path: string; at: number; size: number }[] = [];
      for (const name of names) {
        const path = join(root, name);
        try {
          const st = lstatSync(path);
          if (!st.isDirectory()) continue;
          if (now - st.mtimeMs > FILES_KEEP_DAYS * DAY_MS) rmSync(path, { recursive: true, force: true });
          else kept.push({ path, at: st.mtimeMs, size: sizeOf(path) });
        } catch {
          // 다음 정리가 다시 본다
        }
      }
      let total = kept.reduce((n, k) => n + k.size, 0);
      for (const { path, at, size } of kept.sort((a, b) => a.at - b.at)) {
        if (total <= keepBytes || now - at < DAY_MS) break;
        try {
          rmSync(path, { recursive: true, force: true });
          total -= size;
        } catch {
          // 위와 같다
        }
      }
    },
  };
}

/** 본문에 넣을 수 있는 글이면 그 글 — 확장자와 서버의 MIME 은 보지 않는다(`.md` 도 application/octet-stream 으로 온다) */
export function inlineFileText(bytes: Uint8Array): string | undefined {
  if (bytes.length > INBOUND_TEXT_MAX_BYTES) return undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return isInlineText(text) ? text : undefined;
  } catch {
    return undefined;
  }
}

function failureOf(error: unknown, timedOut: boolean): InboundFileFailure {
  if (timedOut) return "timeout";
  return error instanceof AttachmentsHttpError && error.status === 404 ? "not_found" : "download";
}

async function receiveOne(
  a: Pick<Attachment, "name" | "size"> & { id: string | null | undefined },
  dir: string,
  order: number,
  o: { http: AttachmentsHttp; signal: AbortSignal; timeoutMs: number; grant?: string },
): Promise<InboundFile> {
  const shown = { name: a.name.normalize("NFC"), size: a.size };
  const { id } = a;
  if (!id) return { ...shown, failed: "not_found" };
  const timeout = AbortSignal.timeout(o.timeoutMs);
  let bytes: Buffer;
  try {
    ({ bytes } = await o.http.download(id, {
      signal: AbortSignal.any([o.signal, timeout]),
      timeoutMs: o.timeoutMs,
      ...(o.grant === undefined ? {} : { grant: o.grant }),
    }));
  } catch (error) {
    return { ...shown, failed: failureOf(error, timeout.aborted) };
  }
  const path = join(dir, storedFileName(a.name, order));
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // 다 쓴 것만 그 이름으로 보인다. 실행 권한은 주지 않는다
    writeFileSync(`${path}.part`, bytes, { mode: 0o600 });
    renameSync(`${path}.part`, path);
  } catch {
    try {
      rmSync(`${path}.part`, { force: true });
    } catch {
      // 폴더 자리에 다른 것이 있다
    }
    return { ...shown, failed: "save" };
  }
  const text = inlineFileText(bytes);
  return { ...shown, size: bytes.length, path, ...(text === undefined ? {} : { text }) };
}

/** 첨부를 받아 그 세션의 폴더에 둔다. 던지지 않는다 — 받지 못한 것은 까닭과 함께 돌려준다 */
export async function receiveFiles(o: {
  attachments: readonly Attachment[];
  messageId: string;
  files: SessionFiles;
  http: AttachmentsHttp;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<InboundFile[]> {
  const wanted = o.attachments.filter((a) => a.kind === "file").slice(0, ATTACHMENT_LIMITS.perMessage);
  const dir = join(o.files.dir, basename(o.messageId));
  const out: InboundFile[] = Array.from({ length: wanted.length });
  let next = 0;
  const lane = async () => {
    for (let i = next++; i < wanted.length; i = next++)
      out[i] = await receiveOne({ ...wanted[i]!, id: parseArtifactUrl(wanted[i]!.url) }, dir, i + 1, {
        ...o,
        timeoutMs: o.timeoutMs ?? DOWNLOAD_TIMEOUT_MS,
      });
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
  return out;
}

/**
 * 도구 read_attachment 가 허락받은 첨부 하나. 이 세션에서 이미 받은 것이면 다시 받지 않는다. 링크로 연 대화의 것은 그 실행의 폴더에 따로 둔다.
 * 던지지 않는다
 */
export async function receiveEarlier(
  grant: ReadAttachmentGrant,
  o: { runId: string; files: SessionFiles; http: AttachmentsHttp; signal: AbortSignal; timeoutMs?: number },
): Promise<InboundFile> {
  const linked = grant.scope === "linked";
  const dir = linked
    ? join(o.files.dir, LINKED_DIR, basename(o.runId), basename(grant.messageId))
    : join(o.files.dir, basename(grant.messageId));
  if (!linked) {
    const path = join(dir, storedFileName(grant.name, grant.order));
    try {
      const st = lstatSync(path);
      if (st.isFile() && st.size === grant.size) {
        const text = grant.size > INBOUND_TEXT_MAX_BYTES ? undefined : inlineFileText(readFileSync(path));
        return {
          name: grant.name.normalize("NFC"),
          size: grant.size,
          path,
          ...(text === undefined ? {} : { text }),
        };
      }
    } catch {
      // 아직 받지 않았다
    }
  }
  return receiveOne(grant, dir, grant.order, {
    http: o.http,
    signal: o.signal,
    timeoutMs: o.timeoutMs ?? DOWNLOAD_TIMEOUT_MS,
    grant: grant.grant,
  });
}

/** 앞서 이 세션에서 받은 파일 — 새것부터 */
function earlierFiles(files: SessionFiles, messageId: string): string[] {
  try {
    return readdirSync(files.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== messageId && d.name !== LINKED_DIR)
      .map((d) => join(files.dir, d.name))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
      .flatMap((dir) =>
        readdirSync(dir)
          .filter((name) => !name.endsWith(".part"))
          .sort()
          .map((name) => join(dir, name)),
      )
      .slice(0, EARLIER_MAX);
  } catch {
    return [];
  }
}

/**
 * 실행의 글 끝에 붙일 것 — 받은 파일, 그리고 앞 턴의 기록이 이어지지 않는 실행이면 앞서 받은 파일의 자리(프로그램을 바꾸면 경로를 모른다).
 * 없으면 빈 글
 */
export async function loadInboundFiles(
  deliver: InboundDeliver,
  files: SessionFiles | undefined,
  http: AttachmentsHttp,
  signal: AbortSignal,
): Promise<(continuing: boolean) => string> {
  if (files === undefined) return () => "";
  const { id, attachments } = deliver.message;
  const got = await receiveFiles({ attachments, messageId: id, files, http, signal });
  return (continuing) => {
    const earlier = continuing ? [] : earlierFiles(files, id);
    return [
      ...(got.length > 0
        ? [`\n\n[dodok files] 이 글의 첨부 파일입니다. ${INBOUND_FILES_NOTICE}\n${formatInboundFiles(got)}`]
        : []),
      ...(earlier.length > 0
        ? [
            `\n\n[dodok files] 앞서 이 대화에서 받은 파일입니다. 필요할 때만 읽으세요.\n${earlier.map((p) => `- ${p}`).join("\n")}`,
          ]
        : []),
    ].join("");
  };
}

/** 샌드박스 규칙에 적을 자리 — 없는 폴더를 적으면 뜨지 않는 샌드박스가 있어, 받을 파일이 있으면 미리 만든다 */
export function openFilesDir(
  files: SessionFiles | undefined,
  deliver: InboundDeliver,
  /** 실행 도중에도 받는다(도구 read_attachment) */
  later = false,
): string | undefined {
  if (files === undefined) return undefined;
  try {
    if (later || deliver.message.attachments.some((a) => a.kind === "file"))
      mkdirSync(files.dir, { recursive: true, mode: 0o700 });
    return realpathSync.native(files.dir);
  } catch {
    return undefined;
  }
}

/**
 * 파일 도구가 가리키는 자리가 첨부 폴더와 어떤 사이인가 — 링크, `..`, 대소문자, 한글의 꼴을 모두 푼 뒤 본다.
 * `search` 는 아래를 모두 훑는 도구 — 첨부 폴더를 품은 자리도 다른 세션의 것을 읽는다. 작업 디렉터리 자체가 품고 있으면 가르지 않는다
 */
export function filesPlace(
  path: string,
  workdir: string,
  files: SessionFiles,
  search = false,
): "own" | "other" | "elsewhere" {
  const at = resolve(workdir, path);
  const final = finalPath(at) ?? at;
  if (isInside(files.dir, final)) return "own";
  if (isInside(files.root, final)) return "other";
  const work = finalPath(workdir) ?? workdir;
  return search && isInside(final, files.root) && !isInside(work, files.root) ? "other" : "elsewhere";
}

/** 찾기 무늬가 시작하는 폴더 — `*` 같은 글자 앞까지 */
export function patternBase(pattern: string, from: string): string {
  const fixed = pattern.split(/[*?[{(!]/)[0]!;
  const folder = fixed === pattern || fixed.endsWith("/") ? fixed : dirname(fixed);
  return isAbsolute(folder) ? folder : join(from, folder);
}
