import { randomBytes } from "node:crypto";
import { READ_ATTACHMENT_LIMITS } from "@dodok/shared";
import { apiError } from "../../http/errors";

// 앞서 온 첨부 하나를 한 번 받는 허락. 메모리에만 둔다 — 서버가 다시 뜨면 사라지고 에이전트가 다시 부르면 된다. 로그에 남기지 않는다

export const GRANT_TTL_MS = 60_000;

export type AttachmentGrant = {
  runId: string;
  /** 러너 토큰이나 Gateway */
  connectionId: string;
  messageId: string;
  attachmentId: string;
};

export function createAttachmentGrants(now: () => number = () => performance.now()) {
  const grants = new Map<string, AttachmentGrant & { until: number }>();
  const used = new Map<string, { count: number; bytes: number }>();
  return {
    /** 그 실행이 받을 수 있는 양을 넘으면 던진다 */
    issue(grant: AttachmentGrant, size: number): string {
      const at = now();
      for (const [key, g] of grants) if (g.until <= at) grants.delete(key);
      const so = used.get(grant.runId) ?? { count: 0, bytes: 0 };
      const { perRun, bytesPerRun } = READ_ATTACHMENT_LIMITS;
      if (so.count >= perRun)
        throw apiError("RATE_LIMITED", `한 실행에서 첨부를 ${perRun}개까지 읽을 수 있습니다`);
      if (so.bytes + size > bytesPerRun)
        throw apiError(
          "RATE_LIMITED",
          `한 실행에서 읽을 수 있는 첨부는 모두 ${bytesPerRun / 1024 / 1024} MB까지입니다`,
        );
      used.set(grant.runId, { count: so.count + 1, bytes: so.bytes + size });
      const key = randomBytes(32).toString("base64url");
      grants.set(key, { ...grant, until: at + GRANT_TTL_MS });
      return key;
    },
    /** 맞지 않는 것으로 써도 그 허락은 사라진다 */
    take(key: string, by: { connectionId: string; attachmentId: string }): AttachmentGrant | undefined {
      const found = grants.get(key);
      if (!found) return undefined;
      grants.delete(key);
      const { until, ...grant } = found;
      return until > now() && grant.connectionId === by.connectionId && grant.attachmentId === by.attachmentId
        ? grant
        : undefined;
    },
    endRun(runId: string): void {
      used.delete(runId);
      for (const [key, g] of grants) if (g.runId === runId) grants.delete(key);
    },
  };
}
export type AttachmentGrants = ReturnType<typeof createAttachmentGrants>;
