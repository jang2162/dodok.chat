import { Alert, Switch } from "@develma/ui";
import { Field } from "@/ui/field";
import type { OpsStatus } from "@dodok/shared";
import { useState } from "react";
import { ApiRequestError } from "@/api/http";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { Section } from "@/features/setup/sections";
import { useSavePublicDocuments } from "./mutations";

/** 문서를 링크로 공개하는 것을 허용할지. 끄면 보낸 링크가 모두 끊기고 다시 켜도 돌아오지 않아 묻는다 */
export function PublicDocumentsForm({ status }: { status: OpsStatus }) {
  const save = useSavePublicDocuments();
  const [confirming, setConfirming] = useState(false);
  const error = save.error
    ? `저장하지 못했습니다. ${save.error instanceof ApiRequestError ? save.error.message : "서버 연결을 확인하세요"}`
    : undefined;
  return (
    <Section title="문서">
      <Field description="문서를 요청한 사람과 관리자가 로그인 없이 볼 수 있는 링크를 만듭니다. 링크는 최대 30일 동안 열립니다.">
        <Switch
          isSelected={status.publicDocuments}
          isDisabled={save.isPending}
          onChange={(on) => (on ? save.mutate(true) : setConfirming(true))}
        >
          링크로 공개 허용
        </Switch>
      </Field>
      {error && !confirming && (
        <Alert color="danger" live="assertive">
          {error}
        </Alert>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="링크로 공개를 끌까요?"
        description="공개 중인 링크가 모두 중지됩니다. 다시 켜도 이전 링크는 열리지 않습니다."
        confirmLabel="끄기"
        pendingLabel="끄는 중…"
        pending={save.isPending}
        destructive
        error={error}
        onConfirm={() => save.mutate(false, { onSuccess: () => setConfirming(false) })}
      />
    </Section>
  );
}
