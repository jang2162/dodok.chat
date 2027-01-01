import type { InputValue } from "@dodok/shared";
import { z } from "zod";

// 폼에 쓰던 값(A2UI 스펙 5부 「쓰는 중인 값」) — 이 탭의 sessionStorage 에만 있다. 새로고침과 세션 이동을 견디고, 탭을 닫으면 사라진다

const PREFIX = "dodok.form.";
/** 새로고침을 가르는 표시 — 다른 페이지가 적은 값을 읽으면 「불러왔습니다」 를 보인다 */
export const PAGE_ID: string = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

const Touched = z.record(
  z.string(),
  z.object({
    value: z.union([z.string(), z.boolean(), z.array(z.string())]),
    /** 고른 값의 이름 — 에이전트가 선택지를 없앤 뒤에도 무엇이 없어졌는지 말한다 */
    labels: z.record(z.string(), z.string()).optional(),
    /** 이 값을 쓴 때의 카드 번호 — 에이전트가 그 뒤에 넣었는지 가린다. 앞 버전이 적은 것에는 없다 */
    revision: z.number().optional(),
    /** `aside` 에이전트의 새 값을 보이고 이 값은 물러나 있다. `offered` 새 값이 온 것을 보고도 이어서 썼다 */
    state: z.enum(["aside", "offered"]).optional(),
  }),
);
/** 손댄 칸들(칸 id → 값) */
export type Touched = Record<
  string,
  {
    value: InputValue;
    labels?: Record<string, string> | undefined;
    revision?: number | undefined;
    state?: "aside" | "offered" | undefined;
  }
>;
const Draft = z.object({
  channelId: z.string(),
  messageId: z.string(),
  /** 카드의 만료(ms) — 지나면 화면에 없어도 지운다 */
  expiresAt: z.number(),
  touched: Touched,
  /** 이 사람이 알고 있는 카드(`seenOf`) — 달라졌으면 에이전트가 고친 것이다. `values` 는 앞 버전이 적은 것에 없다 */
  shape: z.number(),
  values: z.record(z.string(), z.number()).optional(),
  page: z.string(),
});
export type FormDraft = z.infer<typeof Draft>;

/** 누구의 어느 카드인가. 같은 탭에서 다른 사람이나 다른 워크스페이스로 들어와도 섞이지 않는다 */
export type DraftKey = { workspaceId: string; userId: string; surfaceId: string };
const nameOf = (k: DraftKey) => `${PREFIX}${k.workspaceId}.${k.userId}.${k.surfaceId}`;

/** 저장소가 막혔거나(쿠키 차단) 꽉 찼으면 초안 없이 그대로 쓴다 */
function guarded<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}

const parsed = (raw: string | null): FormDraft | undefined => {
  const draft = guarded(() => Draft.safeParse(JSON.parse(raw ?? "null")));
  return draft?.success ? draft.data : undefined;
};

/** 조건에 맞는 초안을 지운다. 읽을 수 없는 것(옛 모양)도 함께 */
function dropWhere(match: (draft: FormDraft, name: string) => boolean): void {
  guarded(() => {
    for (const name of Object.keys(sessionStorage)) {
      if (!name.startsWith(PREFIX)) continue;
      const draft = parsed(sessionStorage.getItem(name));
      if (!draft || match(draft, name)) sessionStorage.removeItem(name);
    }
  });
}

let timer: ReturnType<typeof setTimeout> | undefined;
/** 만료된 것을 지우고, 남은 것이 만료될 때 다시 온다 — 보고 있지 않은 카드의 값도 만료 뒤에 남지 않게 */
function sweep(): void {
  clearTimeout(timer);
  let next = Number.POSITIVE_INFINITY;
  dropWhere((d) => {
    if (d.expiresAt <= Date.now()) return true;
    next = Math.min(next, d.expiresAt);
    return false;
  });
  if (Number.isFinite(next)) timer = setTimeout(sweep, Math.min(next - Date.now(), 2_147_483_647));
}
if (typeof sessionStorage !== "undefined") sweep();

export const readDraft = (key: DraftKey): FormDraft | undefined => {
  const draft = guarded(() => parsed(sessionStorage.getItem(nameOf(key))));
  return draft && draft.expiresAt > Date.now() ? draft : undefined;
};
export const writeDraft = (key: DraftKey, draft: FormDraft): void => {
  guarded(() => sessionStorage.setItem(nameOf(key), JSON.stringify(draft)));
  sweep();
};
export const dropDraft = (key: DraftKey): void => void guarded(() => sessionStorage.removeItem(nameOf(key)));

/** 세션이 끝나면 모두, 볼 수 없게 된 채널은 그 채널의 것만 */
export const dropDrafts = (channelIds?: ReadonlySet<string>): void =>
  dropWhere((d) => channelIds === undefined || channelIds.has(d.channelId));

/** 이 탭에서 앞 사람이 쓰던 것 — 그 사람의 세션이 만료된 채로 다른 사람이 로그인했다 */
export const dropDraftsOfOthers = (userId: string): void =>
  dropWhere((_, name) => name.slice(PREFIX.length).split(".")[1] !== userId);

/** 글에서 카드가 없어졌다(에이전트가 없앰, 글 삭제). 보고 있지 않은 글도 이것으로 안다 */
export const dropDraftsOf = (messageId: string): void => dropWhere((d) => d.messageId === messageId);
