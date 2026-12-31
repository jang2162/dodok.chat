/**
 * 인바운드 첨부 → OpenClaw media facts(스펙 5.1). SDK 는 deps 로 받는다 — `openclaw` 를 import 하지 않는다.
 * 모두 받아 Gateway 미디어 저장소에 둔다. 모델에게 경로와 글(텍스트와 PDF)을 보이는 것은 Gateway 가 한다. 실패는 본문 끝 줄로 알리고 런은
 * 막지 않는다.
 */
import {
  ATTACHMENT_LIMITS,
  type Attachment,
  foldHeaderText,
  INBOUND_FILES_NOTICE,
  inboundFileFailure,
  type InboundFileFailure,
  parseArtifactUrl,
} from "@dodok/shared";
import { MediaHttpError } from "./media-http";

/** `toInboundMediaFacts` 입력. `url` 은 넣지 않는다 — 전사에 남는다 */
export type InboundFact = {
  path: string;
  contentType: string;
  fileName: string;
  /** document 로 못 박는다 — 비우면 소리와 영상을 Gateway 가 받아쓰기에 보낼 수 있다 */
  kind: "image" | "document";
};
export type InboundMediaDeps = {
  download(id: string, signal?: AbortSignal): Promise<{ bytes: Buffer; mime: string }>;
  save(bytes: Buffer, mime: string, name: string): Promise<{ path: string; contentType?: string }>;
  /** 시험이 줄인다 */
  filesBudgetMs?: number;
};

/**
 * 파일을 모두 받는 데 쓰는 시간. 서버는 ack 를 10초씩 네 번(사이에 1·4·16초), 모두 61초 기다리고 런을 실패로 닫는다 — 그 안에 런이
 * 시작돼야 하므로 남긴다
 */
export const FILES_BUDGET_MS = 40_000;
/** Gateway 의 메모리에 20 MiB 짜리 열 개를 한꺼번에 두지 않는다 */
const FILES_AT_ONCE = 2;

/**
 * `saveMediaBuffer(buffer, contentType, subdir, maxBytes, originalFilename)` 인자. maxBytes 를 반드시 준다 — 기본 5 MB 에
 * 기대지 않는다. 릴레이된 에이전트 이미지도 오므로 에이전트 상한으로(6 MiB 넘는 이미지는 Gateway 가 재압축한다, 스파이크 1-12)
 */
export const inboundSaveArgs = (bytes: Buffer, mime: string, name: string) =>
  [bytes, mime, "inbound", ATTACHMENT_LIMITS.agentFileMaxBytes, name] as const;

/** 실패 단계와 경로 없는 종류 — 로그용(`url:…`·`download:http-404`·`save:too-large`·`download:TimeoutError`) */
class InboundStepError extends Error {
  constructor(
    readonly reason: string,
    readonly failure: InboundFileFailure = "download",
  ) {
    super(reason);
  }
}
function kindOf(err: unknown): string {
  if (err instanceof MediaHttpError && err.status !== undefined) return `http-${err.status}`;
  const code = (err as { code?: unknown } | undefined)?.code;
  if (typeof code === "string") return code;
  return err instanceof Error ? err.name : "unknown";
}
async function step<T>(stage: "download" | "save", fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const kind = kindOf(err);
    const failure =
      stage === "save"
        ? "save"
        : kind === "TimeoutError"
          ? "timeout"
          : kind === "http-404"
            ? "not_found"
            : "download";
    throw new InboundStepError(`${stage}:${kind}`, failure);
  }
}

async function fetchOne(a: Attachment, deps: InboundMediaDeps, signal?: AbortSignal): Promise<InboundFact> {
  const id = parseArtifactUrl(a.url);
  if (!id) throw new InboundStepError("url:not-attachment-id");
  const { bytes } = await step("download", async () => {
    signal?.throwIfAborted();
    return signal ? await deps.download(id, signal) : await deps.download(id);
  });
  // MIME 은 서버 기록(a.mime)이 정본 — 매직 바이트로 정해졌다
  const name = a.name.normalize("NFC");
  const saved = await step("save", () => deps.save(bytes, a.mime, name));
  return {
    path: saved.path,
    contentType: saved.contentType ?? a.mime,
    fileName: name,
    kind: a.kind === "image" ? "image" : "document",
  };
}

/** 이미지는 한꺼번에, 파일은 둘씩 받아 저장한다(인바운드 ack 전에 끝나야 한다). facts·notes 는 첨부 순서 그대로 */
export async function prepareInboundMedia(
  atts: readonly Attachment[],
  deps: InboundMediaDeps,
): Promise<{ facts: InboundFact[]; notes: string[]; reasons: string[] }> {
  const files = atts.filter((a) => a.kind === "file");
  const budget = files.length > 0 ? AbortSignal.timeout(deps.filesBudgetMs ?? FILES_BUDGET_MS) : undefined;
  const lanes = Array.from({ length: FILES_AT_ONCE }, () => Promise.resolve());
  const settled = await Promise.allSettled(
    atts.map((a) => {
      if (a.kind === "image") return fetchOne(a, deps);
      const lane = files.indexOf(a) % FILES_AT_ONCE;
      const mine = lanes[lane]!.then(() => fetchOne(a, deps, budget));
      lanes[lane] = mine.then(
        () => undefined,
        () => undefined,
      );
      return mine;
    }),
  );
  const facts: InboundFact[] = [];
  const failed: string[] = [];
  const got: string[] = [];
  const reasons: string[] = [];
  for (const [i, r] of settled.entries()) {
    const a = atts[i]!;
    const name = foldHeaderText(a.name.normalize("NFC"));
    if (r.status === "fulfilled") {
      facts.push(r.value);
      if (a.kind === "file") got.push(name);
      continue;
    }
    const error = r.reason instanceof InboundStepError ? r.reason : new InboundStepError("unknown");
    reasons.push(error.reason);
    failed.push(
      a.kind === "image"
        ? `[이미지를 불러오지 못했습니다: ${name}]`
        : `[첨부 파일 ${name}: ${inboundFileFailure(error.failure)}]`,
    );
  }
  const notes = [
    ...(got.length > 0 ? [`[첨부 파일 ${got.length}개: ${got.join(", ")}. ${INBOUND_FILES_NOTICE}]`] : []),
    ...failed,
  ];
  return { facts, notes, reasons };
}

/** 본문 끝에 알림 줄을 붙인다 — 본문이 비면 줄만, 있으면 빈 줄 하나 뒤에 */
export function appendNotes(body: string, notes: readonly string[]): string {
  if (notes.length === 0) return body;
  return body ? `${body}\n\n${notes.join("\n")}` : notes.join("\n");
}
