import { type ReactNode, useCallback } from "react";
import { toast } from "@/ui/toast";

export const TEXT_COPIED = "텍스트를 복사했습니다";
export const TEXT_COPY_FAILED = "텍스트를 복사하지 못했습니다. 아래에서 직접 복사하세요.";

/** 복사할 글 — 마크다운 원문 그대로, 멘션 토큰만 `@핸들`(모르면 `@?` — 미리보기 `previewOf` 와 같다) */
export function messageText(
  bodyMd: string,
  mention: (kind: "a" | "u", id: string) => string | undefined,
): string {
  return bodyMd.replace(
    /<@([au]):([0-9a-f-]+)>/gi,
    (_, kind: "a" | "u", id: string) => `@${mention(kind, id) ?? "?"}`,
  );
}

/** 복사에 실패하면 띄우는 읽기 전용 칸 — 뜨자마자 전체가 선택돼 사람이 바로 복사한다. 여러 줄이면 줄바꿈을 지키는 textarea */
export function SelectedField({
  label,
  value,
  multiline = false,
}: {
  label: string;
  value: string;
  multiline?: boolean;
}) {
  const select = useCallback((el: HTMLInputElement | HTMLTextAreaElement | null) => {
    el?.focus();
    el?.select();
  }, []);
  const props = {
    readOnly: true,
    "aria-label": label,
    value,
    className: "mt-1 w-full rounded-ui-sm border bg-ui-bg px-2 py-1 font-mono text-xs",
  };
  return multiline ? (
    <textarea ref={select} rows={4} {...props} onFocus={(e) => e.currentTarget.select()} />
  ) : (
    <input ref={select} {...props} onFocus={(e) => e.currentTarget.select()} />
  );
}

/**
 * 클립보드에 쓰고 토스트로 알린다 — 브라우저가 사용자 동작 안의 쓰기만 받으므로 누른 핸들러 안에서 부른다. 권한·비보안 출처로 막히면
 * `fallback`(선택된 칸)을 띄운다
 */
export async function copyWithToast(
  text: string,
  { id, copied, failed, fallback }: { id: string; copied: string; failed: string; fallback: ReactNode },
): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(copied, { id });
  } catch {
    toast(failed, { id, description: fallback, duration: 15_000 });
  }
}

/** 「텍스트 복사」 — `messageText` 가 푼 글을 복사한다 */
export function copyMessageText(text: string): Promise<void> {
  return copyWithToast(text, {
    id: "message-text-copy",
    copied: TEXT_COPIED,
    failed: TEXT_COPY_FAILED,
    fallback: <SelectedField label="메시지 텍스트" value={text} multiline />,
  });
}
