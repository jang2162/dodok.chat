import { Button } from "@develma/ui";
import { useEffect, useRef, useState } from "react";
import { formError } from "@/api/formErrors";
import { IdentityAvatar } from "@/ui/identity-avatar";
import { cropToSquare } from "./avatarImage";

/**
 * 사진 바꾸기(프로필 스펙 3.6) — 사람·에이전트 공용. 고른 그림을 가운데 정사각형 256px 로 만들어 미리 보이고, 「사진 저장」을 누르면
 * 올린다. 서버의 400(형식·크기·가로세로) 문구는 이 자리 안에 보인다
 */
export function AvatarPicker({
  kind,
  id,
  handle,
  name,
  currentUrl,
  upload,
  remove,
  label = "사진",
}: {
  kind: "person" | "agent";
  id: string;
  /** 에이전트 색은 핸들로 정한다 */
  handle?: string;
  name: string;
  currentUrl: string | undefined;
  upload: (image: Blob) => Promise<unknown>;
  remove: () => Promise<unknown>;
  label?: string;
}) {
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

  const shown = draft?.url ?? currentUrl;
  return (
    <div className="flex items-center gap-3">
      <IdentityAvatar
        kind={kind}
        id={id}
        name={name}
        handle={handle}
        avatarUrl={shown}
        imageAlt={draft ? "새 사진 미리보기" : ""}
        size={64}
      />
      <div className="flex flex-col gap-1.5">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" color="neutral" disabled={busy} onClick={() => input.current?.click()}>
            {label} 선택
          </Button>
          <input
            ref={input}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            aria-label={`${label} 선택`}
            disabled={busy}
            onChange={(e) => {
              void pick(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {draft && (
            <Button size="sm" disabled={busy} onClick={() => void run(() => upload(draft.blob))}>
              {label} 저장
            </Button>
          )}
          {!draft && currentUrl && (
            <Button
              size="sm"
              color="neutral"
              buttonStyle="plain"
              disabled={busy}
              onClick={() => void run(remove)}
            >
              {label} 삭제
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
