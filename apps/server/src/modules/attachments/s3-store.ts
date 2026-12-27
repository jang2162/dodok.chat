/**
 * S3 호환 저장소의 블롭(S3 스펙 S2~S6). 키는 `<prefix><sha 앞 2자>/<sha>` — 같은 바이트는 한 번만 쓴다(HeadObject 로 있으면 건너뜀).
 * SDK 오류는 이름·HTTP 상태만 남긴 새 오류로 바꿔 던진다 — 서명 오류 응답 본문(AWSAccessKeyId·StringToSign)이 오류 객체에 실려
 * 로그로 나가지 않게
 */
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import type { Readable } from "node:stream";
import type { S3Config } from "../../config";
import { type AdoptResult, type BlobStore, BlobStoreCheckError } from "./blob-store";

/** `oldPrefix` 는 0.3.0 앞의 앞부분 — 새 자리에 없으면 거기서 읽고, 뜬 뒤에 새 자리로 복사한다 */
export type S3StoreConfig = S3Config & { oldPrefix?: string };

const KEY_TAIL = /^([0-9a-f]{2})\/(\1[0-9a-f]{62})$/;

type SdkError = { name?: unknown; code?: unknown; $metadata?: { httpStatusCode?: unknown } };

function statusOf(err: unknown): number | undefined {
  const status = (err as SdkError | undefined)?.$metadata?.httpStatusCode;
  return typeof status === "number" ? status : undefined;
}

function isNotFound(err: unknown): boolean {
  const name = (err as SdkError | undefined)?.name;
  return name === "NotFound" || name === "NoSuchKey" || statusOf(err) === 404;
}

/** 실패 종류만 — 오류 이름(또는 네트워크 code)과 HTTP 상태. 메시지·본문·요청 정보는 싣지 않는다 */
function describe(err: unknown): string {
  const e = err as SdkError | undefined;
  const kind = typeof e?.code === "string" ? e.code : typeof e?.name === "string" ? e.name : "UnknownError";
  const status = statusOf(err);
  return status === undefined ? kind : `${kind} (HTTP ${status})`;
}

/** TCP 연결이 이 안에 서지 않으면 오류 */
export const S3_CONNECTION_TIMEOUT_MS = 5_000;
/**
 * 요청을 만들 때부터 응답 헤더를 받기까지의 상한 — 요청 본문을 보내는 시간도 그 안이다. SDK 기본은 둘 다 0(무한)이라 멈춘
 * 엔드포인트에서 부팅 check 가 끝나지 않고, 업로드가 sha 잠금을 쥔 채 멈춰 정리 전체가 그 뒤에 묶였다. 헤더를 받은 뒤의 본문(큰
 * 내려받기)에는 걸리지 않는다 — 내려받기 도중 멈춘 본문은 클라이언트가 끊을 때 닫는다(routes.ts sendBlob). SDK 의 재시도(기본 3회)마다
 * 다시 재므로 한 호출의 최악은 그 곱에 백오프를 더한 것이다. PutObject 만은 본문 크기에 비례해 늘린다(putRequestTimeout)
 */
export const S3_REQUEST_TIMEOUT_MS = 30_000;
/** PutObject 상한을 셀 때 가정하는 가장 느린 업로드 속도 — 이보다 느린 업링크면 큰 업로드가 상한에 걸린다 */
export const S3_PUT_MIN_BYTES_PER_SECOND = 64 * 1024;

/** PutObject 한 번의 상한 — 요청 상한에 본문을 가장 느린 속도로 보내는 시간을 더한다(20 MiB 면 약 6분) */
export function putRequestTimeout(
  size: number,
  base = S3_REQUEST_TIMEOUT_MS,
  minBytesPerSecond = S3_PUT_MIN_BYTES_PER_SECOND,
): number {
  return base + Math.ceil((size / minBytesPerSecond) * 1000);
}

/** 저장소가 PutObject 상한을 셀 때 쓰는 값 — 시험이 줄인다. 클라이언트의 requestTimeout 과 같은 값을 준다 */
export type S3PutTimeout = { requestTimeout: number; minBytesPerSecond: number };

export type S3Timeouts = { connectionTimeout: number; requestTimeout: number };

/** S3Client 설정 — 시험이 타임아웃을 줄여 멈춘 서버에 붙인다 */
export function s3ClientConfig(
  cfg: S3Config,
  timeouts: S3Timeouts = {
    connectionTimeout: S3_CONNECTION_TIMEOUT_MS,
    requestTimeout: S3_REQUEST_TIMEOUT_MS,
  },
): S3ClientConfig {
  return {
    region: cfg.region,
    ...(cfg.endpoint === undefined ? {} : { endpoint: cfg.endpoint }),
    forcePathStyle: cfg.forcePathStyle,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    // S3 호환 저장소(MinIO·R2 등) 일부가 SDK 기본 체크섬 헤더(CRC32)를 모른다 — 요구될 때만 붙인다
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    // NodeHttpHandler 옵션 객체 꼴 — requestTimeout 은 throwOnRequestTimeout 이 없으면 경고만 찍고 계속 기다린다
    requestHandler: { ...timeouts, throwOnRequestTimeout: true },
  };
}

/** 오류에 싣는 주소 — 경로와, 주소에 끼운 이름·비밀번호는 뺀다 */
const addressOf = (cfg: S3Config): string =>
  cfg.endpoint === undefined ? `AWS ${cfg.region}` : new URL(cfg.endpoint).origin;

/** 한꺼번에 보내는 복사의 수 */
const COPY_AT_ONCE = 8;

/**
 * 블롭을 같은 버킷의 다른 앞부분으로 복사한다(0.3.0 앞의 것). 저장소 안에서 복사하므로 내려받지 않는다. 옛 객체는 지우지 않는다.
 * 이미 있는 것은 건너뛰고, 원본이 없는 것은 이름을 돌려준다
 */
async function copyBlobs(
  s3: S3Client,
  Bucket: string,
  fromPrefix: string,
  toPrefix: string,
  shas: readonly string[],
  abortSignal: AbortSignal,
): Promise<AdoptResult> {
  const has = async (Key: string): Promise<boolean> => {
    try {
      await s3.send(new HeadObjectCommand({ Bucket, Key }), { abortSignal });
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw new Error(`S3 HeadObject 실패: ${describe(err)}`);
    }
  };
  const waiting = [...shas];
  const missing: string[] = [];
  let copied = 0;
  const worker = async () => {
    for (let sha = waiting.pop(); sha !== undefined; sha = waiting.pop()) {
      abortSignal.throwIfAborted();
      const tail = `${sha.slice(0, 2)}/${sha}`;
      if (await has(toPrefix + tail)) continue;
      const from = fromPrefix + tail;
      if (!(await has(from))) {
        missing.push(sha);
        continue;
      }
      try {
        // CopySource 는 URL 로 적는다 — 앞부분에 한글이나 빈칸이 있을 수 있다
        const CopySource = `${Bucket}/${from.split("/").map(encodeURIComponent).join("/")}`;
        await s3.send(new CopyObjectCommand({ Bucket, Key: toPrefix + tail, CopySource }), { abortSignal });
      } catch (err) {
        throw new Error(`S3 CopyObject 실패: ${describe(err)}`);
      }
      copied++;
    }
  };
  await Promise.all(Array.from({ length: COPY_AT_ONCE }, worker));
  return { copied, missing };
}

export function createS3BlobStore(
  cfg: S3StoreConfig,
  client?: S3Client,
  putTimeout: S3PutTimeout = {
    requestTimeout: S3_REQUEST_TIMEOUT_MS,
    minBytesPerSecond: S3_PUT_MIN_BYTES_PER_SECOND,
  },
): BlobStore {
  const s3 = client ?? new S3Client(s3ClientConfig(cfg));
  const Bucket = cfg.bucket;
  const keyOf = (sha: string) => `${cfg.prefix}${sha.slice(0, 2)}/${sha}`;
  const fail = (op: string, err: unknown): Error => new Error(`S3 ${op} 실패: ${describe(err)}`);
  const { oldPrefix } = cfg;
  const get = async (Key: string): Promise<{ Body?: unknown; ContentLength?: number } | undefined> => {
    try {
      return await s3.send(new GetObjectCommand({ Bucket, Key }));
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw fail("GetObject", err);
    }
  };

  return {
    kind: "s3",
    async put(sha, bytes) {
      const Key = keyOf(sha);
      try {
        await s3.send(new HeadObjectCommand({ Bucket, Key }));
        return;
      } catch (err) {
        if (!isNotFound(err)) throw fail("HeadObject", err);
      }
      try {
        await s3.send(
          new PutObjectCommand({
            Bucket,
            Key,
            Body: bytes,
            ContentLength: bytes.length,
            ContentType: "application/octet-stream",
          }),
          // 요청별 requestTimeout 이 클라이언트 값보다 앞선다 — 본문을 보내는 동안에도 상한이 흐르므로 크기만큼 늘린다
          {
            requestTimeout: putRequestTimeout(
              bytes.length,
              putTimeout.requestTimeout,
              putTimeout.minBytesPerSecond,
            ),
          },
        );
      } catch (err) {
        throw fail("PutObject", err);
      }
    },
    async open(sha) {
      const out =
        (await get(keyOf(sha))) ??
        (oldPrefix === undefined ? undefined : await get(`${oldPrefix}${sha.slice(0, 2)}/${sha}`));
      if (!out) return undefined;
      // Node 에서 Body 는 http.IncomingMessage(Readable) — destroy 하면 그 응답 소켓을 놓는다
      const stream = out.Body as Readable | undefined;
      if (!stream || typeof stream.pipe !== "function") throw new Error("S3 GetObject 실패: 본문이 없습니다");
      return { size: out.ContentLength ?? -1, stream, close: () => stream.destroy() };
    },
    async remove(sha) {
      try {
        await s3.send(new DeleteObjectCommand({ Bucket, Key: keyOf(sha) }));
      } catch (err) {
        if (!isNotFound(err)) throw fail("DeleteObject", err);
      }
    },
    async removeTemp() {
      // S3 PutObject 는 원자적이라 반쯤 쓴 객체가 없다
    },
    async *list() {
      let ContinuationToken: string | undefined;
      do {
        let page: {
          Contents?: { Key?: string; LastModified?: Date }[];
          IsTruncated?: boolean;
          NextContinuationToken?: string;
        };
        try {
          page = await s3.send(
            new ListObjectsV2Command({
              Bucket,
              ...(cfg.prefix === "" ? {} : { Prefix: cfg.prefix }),
              ...(ContinuationToken === undefined ? {} : { ContinuationToken }),
            }),
          );
        } catch (err) {
          throw fail("ListObjectsV2", err);
        }
        for (const obj of page.Contents ?? []) {
          if (obj.Key === undefined || !obj.Key.startsWith(cfg.prefix)) continue;
          const tail = obj.Key.slice(cfg.prefix.length);
          const m = KEY_TAIL.exec(tail);
          // 다른 이름의 객체(같은 버킷을 나눠 쓰는 것·사람이 둔 것)는 건드리지 않는다
          const sha = m?.[2];
          if (sha === undefined) continue;
          // 수정 시각이 없으면 막 올린 것으로 본다 — 정리가 지우지 않는다
          yield { sha, modifiedAt: obj.LastModified ?? new Date(), key: tail };
        }
        ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (ContinuationToken !== undefined);
    },
    ...(oldPrefix === undefined
      ? {}
      : {
          adopt: (shas: readonly string[], signal: AbortSignal) =>
            copyBlobs(s3, Bucket, oldPrefix, cfg.prefix, shas, signal),
        }),
    async check() {
      try {
        await s3.send(new HeadBucketCommand({ Bucket }));
      } catch (err) {
        // 상태 코드가 있으면 저장소까지는 갔다. 없으면 이 컨테이너에서 주소에 닿지 못한 것이다
        const todo =
          statusOf(err) === undefined
            ? "이 컨테이너에서 주소에 연결하지 못했습니다. S3_ENDPOINT와, compose override 파일에서 app의 networks, extra_hosts, dns를 확인하세요"
            : "S3_ENDPOINT, S3_REGION, S3_BUCKET, 키를 확인하세요";
        throw new BlobStoreCheckError(
          `설정 오류: 첨부 저장소(S3)에 연결할 수 없습니다. 주소: ${addressOf(cfg)}. HeadBucket ${describe(err)}. ${todo}`,
        );
      }
    },
  };
}
