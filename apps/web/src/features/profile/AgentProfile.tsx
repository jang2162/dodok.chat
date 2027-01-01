import { Badge, Button } from "@develma/ui";
import { LinkButton } from "@/ui/link-button";
import { type Agent, type DmAccess, RUNNER_PROGRAM_NAME } from "@dodok/shared";
import { useAgents, useCachedMe, useCanManage, usePeople } from "@/api/queries";
import { useAvatarPicker } from "@/features/account/AvatarPicker";
import { useAgentAvatar } from "@/features/agents/mutations";
import { isArchived } from "@/features/agents/archived";
import { canOpenDm } from "@/features/dms/queries";
import { DeactivatedTag } from "@/features/members/DeactivatedTag";
import { isDeactivated } from "@/features/members/deactivated";
import { PRESENCE_LABEL, WithPresence } from "@/features/presence/PresenceDot";
import { usePresence } from "@/features/presence/store";

import { AppMenu, AppMenuItem } from "@/ui/app-menu";
import { IdentityAvatar } from "@/ui/identity-avatar";
import { requestMention } from "./openProfile";
import { Field, NotFound } from "./ProfileParts";

const DM_ACCESS_LABEL: Record<DmAccess, string> = { off: "끔", admins: "관리자 이상", everyone: "모두" };

/** 연결 — OpenClaw 는 Gateway 이름, 러너는 러너 라벨 + 프로그램. 묶이지 않음·폐기·Gateway 없음이면 그 사정 */
function connectionOf(agent: Agent): string {
  if (agent.provider === "runner") {
    if (!agent.runner) return "러너 없음";
    const program = agent.program ? RUNNER_PROGRAM_NAME[agent.program] : undefined;
    const line = [agent.runner.label, program].filter(Boolean).join(" · ");
    return agent.runner.revoked ? `${line} (폐기됨)` : line;
  }
  return agent.gateway?.name ?? "Gateway 없음";
}

/**
 * 에이전트 프로필(프로필 스펙 3.1) — 연결·모델(러너만)·소유자·DM 허용은 모두에게, 권한 모드·허용·금지 도구·기본 프롬프트는 admin
 * 이상에게만(서버도 member 에게는 runnerAgent 를 싣지 않는다 — 기본 프롬프트는 화면이 가린다)
 */
export function AgentProfile({ agentId }: { agentId: string }) {
  const agents = useAgents();
  const people = usePeople();
  const canManage = useCanManage();
  const role = useCachedMe()?.role;
  const entry = usePresence("agent", agentId);
  const agent = agents.data?.find((a) => a.id === agentId);
  if (!agent) return agents.isPending ? null : <NotFound />;
  const archived = isArchived(agent);
  const owner = agent.createdBy ? people.data?.find((p) => p.id === agent.createdBy) : undefined;
  const stateLabel = archived ? "보관됨" : entry?.state ? PRESENCE_LABEL[entry.state] : "알 수 없음";
  const runner = agent.runnerAgent;

  return (
    <div className="flex flex-col gap-4 p-4" data-testid="profile-agent">
      <ProfileHead key={agent.id} agent={agent} editable={canManage && !archived} />
      <div className="flex flex-wrap gap-1">
        {!agent.enabled && !archived && <Badge>꺼짐</Badge>}
        {archived && <Badge>보관됨</Badge>}
      </div>
      <dl className="flex flex-col gap-3">
        <Field label="상태">{stateLabel}</Field>
        <Field label="연결">{connectionOf(agent)}</Field>
        <Field label="소유자">
          {agent.createdBy === null ? (
            "기록 없음"
          ) : owner ? (
            <>
              @{owner.handle}
              {isDeactivated(owner) && <DeactivatedTag className="ml-1 text-xs text-ui-muted" />}
            </>
          ) : (
            "알 수 없음"
          )}
        </Field>
        <Field label="DM 허용">{DM_ACCESS_LABEL[agent.dmAccess]}</Field>
        {canManage && runner && (
          <>
            <Field label="금지 도구">
              {runner.disallowedTools.length ? runner.disallowedTools.join(", ") : "없음"}
            </Field>
          </>
        )}
      </dl>
      {canManage && agent.basePrompt && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs text-ui-muted">기본 프롬프트</summary>
          <p className="mt-1 whitespace-pre-wrap">{agent.basePrompt}</p>
        </details>
      )}
      <div className="flex flex-wrap gap-2">
        {canOpenDm(agent, role) && (
          <LinkButton size="sm" color="neutral" to="/dm/$agentId" params={{ agentId: agent.id }}>
            DM 보내기
          </LinkButton>
        )}
        {!archived && (
          <Button
            size="sm"
            color="neutral"
            onClick={() => requestMention({ kind: "a", id: agent.id, handle: agent.handle })}
          >
            멘션
          </Button>
        )}
        {canManage && (
          <LinkButton
            size="sm"
            color="neutral"
            to="/settings/connection/agent/$agentId"
            params={{ agentId: agent.id }}
          >
            에이전트 설정
          </LinkButton>
        )}
      </div>
    </div>
  );
}

/**
 * 사진·이름과 「사진 변경」. 사진이 있으면 그 버튼이 메뉴를 열어 새로 고르거나 지우고, 고른 뒤에는 저장하거나 그만둔다. 미리보기는 머리의 사진
 * 자리에 보인다
 */
function ProfileHead({ agent, editable }: { agent: Agent; editable: boolean }) {
  const avatar = useAgentAvatar(agent.id);
  const picker = useAvatarPicker({
    currentUrl: agent.avatarUrl,
    upload: (image) => avatar.upload.mutateAsync(image),
    remove: () => avatar.remove.mutateAsync(),
  });
  const { busy } = picker;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <WithPresence kind="agent" id={agent.id} size="lg">
          <IdentityAvatar
            kind="agent"
            id={agent.id}
            name={agent.name}
            handle={agent.handle}
            avatarUrl={picker.shownUrl}
            imageAlt={picker.drafting ? "새 사진 미리보기" : ""}
            size={64}
          />
        </WithPresence>
        <div className="min-w-0 flex-1 basis-32">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-lg font-semibold">{agent.name}</h3>
            <Badge>에이전트</Badge>
          </div>
          <p className="truncate text-sm text-ui-muted">@{agent.handle}</p>
        </div>
        {editable && (
          <div className="flex shrink-0 gap-2">
            {picker.field}
            {picker.drafting ? (
              <>
                <Button size="sm" color="neutral" disabled={busy} onClick={picker.cancel}>
                  취소
                </Button>
                <Button size="sm" disabled={busy} onClick={picker.save}>
                  사진 저장
                </Button>
              </>
            ) : picker.hasPhoto ? (
              <AppMenu
                trigger={
                  <Button size="sm" color="neutral" disabled={busy}>
                    사진 변경
                  </Button>
                }
              >
                {/* 누른 그 자리에서 — 브라우저가 누름 안에서만 파일 창을 연다 */}
                <AppMenuItem onAction={picker.choose}>사진 선택</AppMenuItem>
                <AppMenuItem color="danger" onSelect={picker.remove}>
                  사진 삭제
                </AppMenuItem>
              </AppMenu>
            ) : (
              <Button size="sm" color="neutral" disabled={busy} onClick={picker.choose}>
                사진 변경
              </Button>
            )}
          </div>
        )}
      </div>
      {picker.error && (
        <p role="alert" className="text-sm text-ui-danger-text">
          {picker.error}
        </p>
      )}
    </div>
  );
}
