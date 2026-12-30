import { NativeSelect } from "@develma/ui";
import {
  type Agent,
  permissionModeRank,
  RUNNER_PERMISSION_MODES,
  type RunnerPermissionMode,
  type SessionDefaults,
} from "@dodok/shared";
import { useState } from "react";
import { detailField, formError } from "@/api/formErrors";
import { ApiRequestError } from "@/api/http";
import { ABOVE_CEILING } from "@/features/composer/AgentSettingChips";
import { ModelPicker } from "@/features/programs/ModelPicker";
import { DEFAULT_LABEL } from "@/features/programs/models";
import { asSessionPrograms } from "@/features/programs/programState";
import { refreshModels } from "@/features/programs/refresh";
import { permissionModeText } from "@/features/runners/copy";
import { useRunners } from "@/features/runners/queries";
import { Field } from "@/ui/field";
import { usePatchAgent } from "./mutations";
import { CEILING_REFUSED } from "./RunnerAgentForm";

export const DEFAULTS_HINT = "새 세션부터 적용됩니다. 이미 연 세션은 바뀌지 않습니다.";
const SAVE_FAILED = "저장하지 못했습니다. 다시 시도하세요.";

const saveError = (e: unknown): string => {
  if (
    e instanceof ApiRequestError &&
    e.code === "VALIDATION" &&
    detailField(e, ["program", "permissionMode", "outsideWorkdir", "mcpServers"]) !== undefined
  )
    return CEILING_REFUSED;
  return formError(e) ?? SAVE_FAILED;
};

/**
 * 새 세션의 기본값(세션 설정 스펙 S10, 실행 프로그램 스펙 5.1) — 프로그램과 모델, 권한 모드. 고르는 즉시 저장하고 그 뒤에 여는 세션부터
 * 쓴다. 러너의 상한보다 높은 권한은 막는다. 러너가 끊겨 상한을 모르면 모두 고를 수 있다(실행할 때 러너가 거절한다)
 */
export function RunnerDefaults({ agent, defaults }: { agent: Agent; defaults: SessionDefaults }) {
  const runners = useRunners();
  const model = usePatchAgent({ silent: true });
  const mode = usePatchAgent({ silent: true });
  const [errors, setErrors] = useState<{ model?: string; mode?: string }>({});
  const program = agent.program ?? "claude";
  const runner = runners.data?.find((r) => r.id === agent.runner?.tokenId);
  const programs = asSessionPrograms(runner?.connected ? runner.programs : []);
  const ceiling = programs.find((p) => p.program === program)?.ceiling ?? undefined;
  const above = (m: RunnerPermissionMode) =>
    ceiling !== undefined && permissionModeRank(m) > permissionModeRank(ceiling);

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="프로그램과 모델" description={DEFAULTS_HINT}>
        <ModelPicker
          field
          handle={`@${agent.handle}`}
          value={{ program, model: defaults.model, effort: defaults.effort }}
          programs={programs}
          scope="새 세션의 기본값입니다."
          error={errors.model}
          onRefresh={(quiet) => refreshModels({ runnerId: agent.runner?.tokenId ?? "" }, quiet)}
          onChange={async ({ program: to, ...sessionDefaults }) => {
            setErrors((e) => ({ ...e, model: undefined }));
            try {
              await model.mutateAsync({
                id: agent.id,
                patch: { ...(to === undefined ? {} : { program: to }), sessionDefaults },
              });
              return true;
            } catch (e) {
              setErrors((all) => ({ ...all, model: saveError(e) }));
              return false;
            }
          }}
        />
      </Field>
      <Field
        label="권한 모드"
        {...(ceiling !== undefined && RUNNER_PERMISSION_MODES.some(above)
          ? { description: ABOVE_CEILING(ceiling) }
          : {})}
        errorMessage={errors.mode}
        isInvalid={errors.mode !== undefined}
      >
        <NativeSelect
          value={defaults.permissionMode ?? ""}
          disabled={mode.isPending || (agent.runner !== undefined && runners.isPending)}
          onChange={(e) => {
            setErrors((all) => ({ ...all, mode: undefined }));
            const permissionMode = (e.target.value || null) as RunnerPermissionMode | null;
            mode.mutate(
              { id: agent.id, patch: { sessionDefaults: { permissionMode } } },
              { onError: (err) => setErrors((all) => ({ ...all, mode: saveError(err) })) },
            );
          }}
        >
          <option value="">{DEFAULT_LABEL}</option>
          {RUNNER_PERMISSION_MODES.map((m) => (
            <option key={m} value={m} disabled={above(m)}>
              {permissionModeText(program, m)}
            </option>
          ))}
        </NativeSelect>
      </Field>
    </div>
  );
}
