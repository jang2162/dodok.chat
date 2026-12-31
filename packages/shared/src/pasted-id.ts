import { z } from "zod";
import { Id } from "./common";

// 앱의 메뉴에서 복사한 ID 의 꼴. 세션과 채널의 ID 는 둘 다 UUID 라 글자만 보고는 가를 수 없다

export type PastedIdKind = "session" | "channel";
const LABEL: Record<PastedIdKind, string> = { session: "세션", channel: "채널" };

export const prefixedId = (kind: PastedIdKind, id: string): string => `${kind}:${id}`;

/**
 * 사람이나 에이전트가 붙여 넣은 ID — 맞는 접두어는 떼고, 맨 ID 도 받는다. JSON Schema 에는 글자라고만 나간다: UUID 라고 적으면 스키마로
 * 먼저 거르는 클라이언트에서 접두어가 붙은 값과 아래의 까닭이 막힌다
 */
export const pastedId = (kind: PastedIdKind) =>
  z
    .string()
    .transform((raw, ctx) => {
      const [, prefix, id] = /^(?:(session|channel):)?(.*)$/is.exec(raw.trim())!;
      const given = prefix?.toLowerCase() as PastedIdKind | undefined;
      if (given === undefined || given === kind) return id!;
      ctx.addIssue(
        `${LABEL[given]} ID를 받았습니다. ${LABEL[kind]} ID(${prefixedId(kind, "<ID>")})가 필요합니다`,
      );
      return z.NEVER;
    })
    .pipe(Id);
