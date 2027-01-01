import { Button } from "@develma/ui";
import { useEffect, useRef, useState } from "react";
import { formError } from "@/api/formErrors";
import { IdentityAvatar } from "@/ui/identity-avatar";
import { cropToSquare } from "./avatarImage";

type Source = {
  currentUrl: string | undefined;
  upload: (image: Blob) => Promise<unknown>;
  remove: () => Promise<unknown>;
};

/**
 * 사진 바꾸기의 상태 — 고른 그림을 가운데 정사각형 256px 로 만들어 미리 보이고(`draft`), 저장하면 올린다. 서버의 400(형식·크기·가로세로)
 * 문구는 `error` 로 온다. 사진을 그리는 자리와 버튼의 자리는 쓰는 쪽이 정한다
 */
export function useAvatarPicker({ currentUrl, upload, remove }: Source) {
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<{ blob: Blob; url: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => () => draft && URL.revokeObjectURL(draft.url), [draft]);

  async function pick(file: File | undefined) {
    setError(undefined);
    if (!file) return;
    try {
      const blob = await cropToSquare(file);
      setDraft({ blob, url: URL.createObjectURL(blob) });
    } catch {
      setError("이미지를 읽지 못했습니다. PNG, JPEG, WebP, GIF 파일을 선택하세요.");
    }
  }

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      setDraft(undefined);
    } catch (e) {
      setError(formError(e) ?? (e instanceof Error ? e.message : "저장하지 못했습니다"));
    } finally {
      setBusy(false);
    }
  }

  return {
    /** 지금 보일 그림 — 고른 것이 있으면 그것 */
    shownUrl: draft?.url ?? currentUrl,
    drafting: draft !== undefined,
    hasPhoto: currentUrl !== undefined,
    busy,
    error,
    choose: () => input.current?.click(),
    save: () => draft && void run(() => upload(draft.blob)),
    cancel: () => {
      setDraft(undefined);
      setError(undefined);
    },
    remove: () => void run(remove),
    /** 파일을 고르는 숨은 칸 — 어디든 한 번 그린다 */
    field: (
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        aria-label="사진 선택"
        disabled={busy}
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
    ),
  };
}

/** 사진과 그 옆의 버튼들(프로필 스펙 3.6) — 사람·에이전트 공용 */
export function AvatarPicker({
  kind,
  id,
  handle,
  name,
  ...source
}: Source & {
  kind: "person" | "agent";
  id: string;
  /** 에이전트 색은 핸들로 정한다 */
  handle?: string;
  name: string;
}) {
  const picker = useAvatarPicker(source);
  const { busy, drafting, error } = picker;
  return (
    <div className="flex items-center gap-3">
      <IdentityAvatar
        kind={kind}
        id={id}
        name={name}
        handle={handle}
        avatarUrl={picker.shownUrl}
        imageAlt={drafting ? "새 사진 미리보기" : ""}
        size={64}
      />
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" color="neutral" disabled={busy} onClick={picker.choose}>
            사진 선택
          </Button>
          {picker.field}
          {drafting && (
            <Button size="sm" disabled={busy} onClick={picker.save}>
              사진 저장
            </Button>
          )}
          {!drafting && picker.hasPhoto && (
            <Button size="sm" color="neutral" buttonStyle="plain" disabled={busy} onClick={picker.remove}>
              사진 삭제
            </Button>
          )}
        </div>
        {error && (
          <p role="alert" className="text-sm text-ui-danger-text">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
