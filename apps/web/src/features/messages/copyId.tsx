import { copyWithToast, SelectedField } from "./copyText";

/** 「… ID 복사」 — ID 만 복사한다. 누른 핸들러 안에서 부른다 */
export function copyId(label: "채널 ID" | "세션 ID" | "서브세션 ID", id: string): Promise<void> {
  return copyWithToast(id, {
    id: "copy-id",
    copied: `${label}를 복사했습니다`,
    failed: `${label}를 복사하지 못했습니다. 아래에서 직접 복사하세요.`,
    fallback: <SelectedField label={label} value={id} />,
  });
}
