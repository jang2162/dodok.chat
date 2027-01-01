import { ApprovalRequest, type ApprovalRequestProps, Button } from "@develma/ui";
import { type ApprovalDecision, type ApprovalSeverity, wholeRequest } from "@dodok/shared";
import { Link, useNavigate } from "@tanstack/react-router";
import { type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type ApprovalView, SETTLED, useApprovalStore } from "@/features/approvals/approvalStore";
import { choicesOf, decisionLabel, REASON_NOTE } from "@/features/approvals/labels";
import { useResolveApproval } from "@/features/approvals/useResolve";
import { useAuthors } from "@/features/messages/useAuthors";
import { useConversationPlace } from "@/features/search/conversationNames";
import { LinkButton } from "@/ui/link-button";
import { type HomeApproval, keepShown } from "./kept";

/** 펼치기 전에 보이는 수 — 승인이 쌓여도 그 아래의 할 일이 밀려나지 않게 */
const FIRST = 5;

const viewOf = (byChannel: Record<string, Record<string, ApprovalView>>, { approval }: HomeApproval) =>
  byChannel[approval.channelId]?.[approval.id];
const isSettled = (view: ApprovalView | undefined) => view !== undefined && SETTLED.has(view.approval.status);

/** 홈에 있는 동안 보일 승인 줄(`keepShown`). 묶음을 접어도 잊지 않게 화면이 쥔다 */
export function useShownApprovals(listed: readonly HomeApproval[] | undefined): readonly HomeApproval[] {
  const [shown, setShown] = useState<readonly HomeApproval[]>([]);
  useLayoutEffect(() => {
    if (!listed) return;
    const views = useApprovalStore.getState().byChannel;
    setShown((now) => {
      const settled = new Set(now.filter((e) => isSettled(viewOf(views, e))).map((e) => e.approval.id));
      return keepShown(now, listed, (id) => settled.has(id), Date.now());
    });
  }, [listed]);
  return shown;
}

/** 내가 답할 승인. `listed` 는 아직 답할 수 있는 것, `pending` 은 여기 없는 것까지 센 수다 */
export function ApprovalRows({
  shown,
  listed,
  pending,
}: {
  shown: readonly HomeApproval[];
  listed: readonly HomeApproval[];
  pending: number;
}) {
  const byChannel = useApprovalStore((s) => s.byChannel);

  /** 펼쳤을 때 새로 나온 첫 줄 — 누른 버튼이 사라지므로 초점이 그리로 간다 */
  const [openedAt, setOpenedAt] = useState<string>();
  const firstNew = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (openedAt !== undefined) firstNew.current?.focus();
  }, [openedAt]);

  const listedIds = new Set(listed.map((e) => e.approval.id));
  const waits = (e: HomeApproval) => listedIds.has(e.approval.id) && !isSettled(viewOf(byChannel, e));
  let room = openedAt === undefined ? FIRST : Number.POSITIVE_INFINITY;
  const rows = shown.filter((e) => !waits(e) || room-- > 0);
  const next = shown.find((e) => !rows.includes(e))?.approval.id;
  const visible = rows.filter(waits).length;

  return (
    <>
      <ul className="flex flex-col gap-2 px-1 pb-1">
        {rows.map((entry) => (
          <li key={entry.approval.id}>
            <ApprovalRow
              entry={entry}
              view={viewOf(byChannel, entry)}
              ref={entry.approval.id === openedAt ? firstNew : undefined}
            />
          </li>
        ))}
      </ul>
      {next !== undefined && (
        <Button
          size="sm"
          color="neutral"
          buttonStyle="plain"
          className="w-full"
          onClick={() => setOpenedAt(next)}
        >
          승인 요청 {pending - visible}개 더 보기
        </Button>
      )}
      {openedAt !== undefined && pending > visible && (
        <p className="px-2 py-1 text-sm text-ui-muted">
          먼저 만료되는 {visible}개를 표시합니다. 답하면 나머지가 이어서 표시됩니다.
        </p>
      )}
    </>
  );
}

const COLOR: Record<ApprovalSeverity, NonNullable<ApprovalRequestProps["color"]>> = {
  info: "info",
  warning: "warn",
  critical: "danger",
};
/** 허용 대신 두는 답 — 대화로 간다 */
const OPEN = "open";

/** 승인 하나. 대화를 안 보고 답하는 자리라 하려는 일이 다 보일 때만 허용하게 하고, 일부만 왔으면 대화로 보낸다(`wholeRequest`) */
function ApprovalRow({
  entry: { approval, conversationTitle },
  view,
  ref,
}: {
  entry: HomeApproval;
  view: ApprovalView | undefined;
  ref: Ref<HTMLDivElement> | undefined;
}) {
  const { author } = useAuthors();
  const { ready, resolve } = useResolveApproval();
  const navigate = useNavigate();
  const params = { channelId: approval.channelId, conversationId: approval.conversationId };
  const agent = author({ authorType: "agent", authorId: approval.agentId });
  const who = agent.handle ? `@${agent.handle}` : agent.name;
  const { title, place } = useConversationPlace()({
    channelId: approval.channelId,
    title: conversationTitle,
  });
  const request = wholeRequest(approval);
  const choices = choicesOf(approval);
  const now = isSettled(view) && view ? view.approval : approval;
  const note = now.reason && REASON_NOTE[now.reason];

  return (
    <ApprovalRequest
      ref={ref}
      data-approval-id={approval.id}
      color={COLOR[approval.severity]}
      title={
        <Link
          to="/c/$channelId/s/$conversationId"
          params={params}
          className="rounded-xs outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ui-focus"
        >
          {/* 러너의 제목은 도구 이름뿐이다 */}
          {approval.kind === "tool" ? `${who}의 ${approval.title} 승인 요청` : approval.title}
        </Link>
      }
      description={
        <>
          {approval.kind !== "tool" && approval.kind !== "dodok_control" && (
            <>{[who, approval.toolName].filter(Boolean).join(" · ")} · </>
          )}
          <bdi className="text-ui-fg/80">{place}</bdi> · <bdi>{title}</bdi>
        </>
      }
      {...(request.command === undefined
        ? {}
        : { command: request.command, isCommandCut: !request.whole, showWholeCommand: true })}
      expiresAt={approval.expiresAt}
      status={now.status}
      outcome={
        now.status === "allowed" && now.decision
          ? decisionLabel(approval.kind, now.decision)
          : (note ?? undefined)
      }
      answers={
        request.whole
          ? choices.flatMap(({ decision, label }) => (decision === "deny" ? [] : [{ id: decision, label }]))
          : [{ id: OPEN, label: "대화에서 보기" }]
      }
      {...(view?.sending && { pendingAnswer: view.sending })}
      // 거부를 받지 않는 요청은 여기서 답하지 않는다 — 카드에는 늘 거부가 있다
      blockedReason={
        choices.some((c) => c.decision === "deny") ? undefined : (
          <LinkButton size="sm" color="neutral" to="/c/$channelId/s/$conversationId" params={params}>
            대화에서 보기
          </LinkButton>
        )
      }
      isDisabled={!ready}
      onAnswer={(answer) =>
        answer === OPEN
          ? void navigate({ to: "/c/$channelId/s/$conversationId", params })
          : resolve(approval, answer as ApprovalDecision)
      }
    >
      {(request.notice ?? request.text ?? request.origin) !== undefined && (
        <>
          {request.notice && <p className="text-xs font-medium text-ui-warn-text">{request.notice}</p>}
          {request.text && (
            <p className="rounded-ui-sm bg-ui-sunken px-2 py-1.5 text-xs wrap-anywhere whitespace-pre-wrap">
              {request.text}
            </p>
          )}
          {request.origin && (
            <p className="text-xs wrap-anywhere whitespace-pre-line text-ui-muted">{request.origin}</p>
          )}
        </>
      )}
      {!request.whole && request.command === undefined && (
        <p className="text-xs text-ui-muted">일부만 보입니다.</p>
      )}
    </ApprovalRequest>
  );
}
