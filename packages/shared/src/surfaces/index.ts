import { z } from "zod";
import { Id, IsoDateTime } from "../common";
import { A2UI_VERSION, StoredSurfaceComponent, SURFACE_LIMITS } from "./catalog";
import { fitsJson, utf8Bytes } from "./eval";
import { SurfaceId, SurfacePolicy } from "./policy";

export * from "./apply";
export * from "./catalog";
export * from "./chart";
export * from "./eval";
export * from "./express-text";
export * from "./forms";
export * from "./policy";
export * from "./table";
export * from "./tools";

// 카드(A2UI surface) 계약 — docs/superpowers/specs/2026-12-29-a2ui-design.md. 저장과 화면은 A2UI 1.0 JSON, 에이전트가 쓰는 글은 Express 다

const ExpressCode = z
  .string()
  .min(1)
  .refine((code) => utf8Bytes(code) <= SURFACE_LIMITS.expressBytes, {
    message: `카드 글은 ${SURFACE_LIMITS.expressBytes / 1024}KB까지입니다`,
  });

/** 보내기(`outbound.message`·`outbound.post`)에 싣는 새 카드 — 변환은 서버가 한다(설계 A10) */
export const OutboundMessageSurface = SurfacePolicy.extend({
  format: z.literal("express"),
  code: ExpressCode,
});
export type OutboundMessageSurface = z.infer<typeof OutboundMessageSurface>;

/** 보낸 카드 고치기(`outbound.surface`) */
export const OutboundSurface = z.object({
  outboundId: z.string().min(1).max(128), // 중복 제거 키 (surface_updates.outbound_id)
  conversationId: Id,
  agentId: z.string(), // providerAgentId
  sessionKey: z.string(),
  threadId: Id.optional(),
  runId: Id.optional(),
  surfaceId: SurfaceId,
  format: z.literal("express"),
  code: ExpressCode,
  ts: IsoDateTime,
});
export type OutboundSurface = z.infer<typeof OutboundSurface>;
export const OutboundSurfaceResult = z.object({ surfaceId: SurfaceId, revision: z.int().min(1) });
export type OutboundSurfaceResult = z.infer<typeof OutboundSurfaceResult>;

const SentValues = z
  .unknown()
  .refine((v) => fitsJson(v, SURFACE_LIMITS.actionBytes), {
    message: `값은 ${SURFACE_LIMITS.actionBytes / 1024}KB까지입니다`,
  })
  .pipe(z.record(z.string(), z.unknown()));

/** 웹이 버튼을 눌렀다(`surface.action`). 동작의 이름과 값은 서버가 저장된 카드에서 계산한다(설계 A7) */
export const SurfaceAction = z.object({
  messageId: Id,
  surfaceId: SurfaceId,
  sourceComponentId: z.string().max(SURFACE_LIMITS.componentIdLength),
  /** 사용자가 본 화면 구조의 번호 */
  componentsRevision: z.int().min(1),
  /** 입력 부품 id 와 값 — 누른 버튼이 보내는 칸(`inputsSentBy`)만, 빠짐없이 */
  inputs: SentValues,
  /** 웹이 계산한 동작 값 — 서버의 계산과 비교하는 데만 쓴다 */
  seenContext: SentValues,
  /** 누를 때 화면에 보인 버튼의 글과 `userMessage`(`seenTexts`) — 데이터에 연결된 글이 그사이 바뀌었는지 본다 */
  seenTexts: z.array(z.string().max(SURFACE_LIMITS.actionBytes)).max(2),
});
export type SurfaceAction = z.infer<typeof SurfaceAction>;

/**
 * 카드의 버튼을 누른 기록의 값(`MessageInteraction.values`) — 누른 순간에 푼 동작이다. 카드가 바뀐 뒤에도 결과 줄이 무엇을 눌렀는지
 * 말할 수 있게 `userMessage` 도 남긴다
 */
export const SurfaceInteractionValues = z.object({
  name: z.string(),
  userMessage: z.string().optional(),
  context: z.record(z.string(), z.unknown()),
  /** 폼으로 보낸 칸의 이름과 글(`sentFields`) */
  fields: z
    .array(z.object({ id: z.string(), label: z.string(), text: z.string(), value: z.unknown().optional() }))
    .optional(),
  /** 보낸 내용을 삭제했다 — `context` 와 `fields` 가 비어 있다 */
  erased: z.literal(true).optional(),
});
export type SurfaceInteractionValues = z.infer<typeof SurfaceInteractionValues>;

/** 정책을 싣는 확장의 이름(`createSurface.metadata.extensions`) */
export const SURFACE_POLICY_KEY = "chat_dodok_policy";

/** 칸 id → 에이전트가 마지막으로 값을 넣은 때의 카드 번호와 시각 */
export const SurfaceFills = z.record(z.string(), z.object({ revision: z.int().min(1), at: IsoDateTime }));
export type SurfaceFills = z.infer<typeof SurfaceFills>;

/**
 * 읽는 카드 — 저장된 행과 서버가 내보내는 메시지. 상한과 부품의 모양을 보지 않는다: 저장된 카드 하나가 그 메시지가 든 페이지 전체를
 * 500 으로 만들면 안 된다(components v1 의 `StoredItemId` 와 같은 까닭)
 */
export const MessageSurface = z.object({
  /** 합친 카드를 담은 `createSurface` 메시지 하나 */
  message: z.object({
    version: z.literal(A2UI_VERSION),
    createSurface: z.object({
      surfaceId: z.string(),
      catalogId: z.string(),
      metadata: z.object({
        extensions: z.object({
          [SURFACE_POLICY_KEY]: z.object({
            ttlMs: z.number(),
            reusable: z.boolean(),
            allowedUsers: z.array(z.string()).optional(),
          }),
        }),
      }),
      dataModel: z.record(z.string(), z.unknown()),
      components: z.array(StoredSurfaceComponent),
    }),
  }),
  /** 고칠 때마다 1씩 오른다 */
  revision: z.int().min(1),
  /** 부품이 바뀐 때만 `revision` 을 따라 오른다 */
  componentsRevision: z.int().min(1),
  expiresAt: IsoDateTime,
  /** 잠긴 버튼들(1회용 카드) — 하나를 누를 때 카드에 있던 것 모두 */
  consumed: z.array(z.string()),
  /** 에이전트가 고치며 값을 넣은 칸들(`filledInputs`) — 사람이 쓴 것과 어느 쪽이 나중인지 웹이 가린다. 앞 버전의 서버는 싣지 않는다 */
  filled: SurfaceFills.optional(),
});
export type MessageSurface = z.infer<typeof MessageSurface>;
