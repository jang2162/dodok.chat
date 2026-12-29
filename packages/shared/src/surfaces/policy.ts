import { z } from "zod";
import { Id } from "../common";

export const SurfaceId = z.string().regex(/^srf_[A-Za-z0-9_-]{1,64}$/);

/** 만료·1회용·누를 수 있는 사람(설계 A6). 범위와 기본값은 components v1 과 같다 */
export const SurfacePolicy = z.object({
  ttlMs: z.int().min(1_000).max(86_400_000).default(1_800_000),
  reusable: z.boolean().default(false),
  allowedUsers: z.array(Id).max(50).optional(),
});
export type SurfacePolicy = z.infer<typeof SurfacePolicy>;
