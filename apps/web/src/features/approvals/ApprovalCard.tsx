import { Button } from "@develma/ui";
import type { Approval, ApprovalDecision, ApprovalSeverity, ApprovalStatus } from "@dodok/shared";
import { isCutText, splitApprovalNotice } from "@dodok/shared";
import { InfoIcon, type LucideIcon, ShieldAlertIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { toast } from "@/ui/toast";
import { isDirectView, useDmView } from "@/features/dms/context";
import { useAuthors } from "@/features/messages/useAuthors";
import { cn } from "@/lib/utils";
import { useApprovalStore } from "./approvalStore";
import { EXPIRED_LABEL, useRemaining } from "./countdown";
import { choicesOf, decisionLabel, REASON_NOTE } from "./labels";
import { useCanDecide, usePrivateWaiting } from "./useDecision";
import { useResolveApproval } from "./useResolve";

/** 확정된 카드의 결과 한 줄. **`status` 가 정본**이다 — 같은 만료라도 `decision` 은 경로마다 다르다(p2-t6 보고서 2) */
const OUTCOME: Record<Exclude<ApprovalStatus, "pending">, string> = {
  allowed: "허용됨",
  denied: "거부됨",
  expired: "만료됨",
  cancelled: "취소됨",
};

const LOOK: Record<ApprovalSeverity, { Icon: LucideIcon; label: string; tone: string }> = {
  info: { Icon: InfoIcon, label: "정보", tone: "text-ui-muted" },
  warning: { Icon: TriangleAlertIcon, label: "주의", tone: "text-ui-warn-text" },
  critical: { Icon: ShieldAlertIcon, label: "위험", tone: "text-ui-danger-text" },
};

/**
 * 여러 줄 명령을 줄 그대로 — 나머지 칸은 그 아래에 둔다. 러너가 숨는 글자를 드러내며 바꾼 인자는 JSON 이 아닐 수 있다. 그때는 받은
 * 그대로 보인다
 */
function commandLines(args: string): string {
  try {
    const { command, ...rest } = JSON.parse(args) as { command?: unknown };
    if (typeof command !== "string" || !command.includes("\n")) return args;
    return `${command}\n\n${JSON.stringify(rest)}`;
  } catch {
    return args;
  }
}

function TruncatedNote({ args }: { args: string }) {
  return isCutText(args) ? <p className="mt-1 text-xs text-ui-muted">일부만 표시합니다.</p> : null;
}

/**
 * 승인 카드(설계 5.3). 대화 안(묶음 줄·버블·글·목록 중 한 곳 — `placeApprovals`)과 활동 탭 맨 위가 같은 스토어를 본다.
 * 미해결이면 남은 시간과 버튼, 확정되면 **사라지지 않고** 결과 한 줄로 바뀐다(기록).
 * 클라이언트 시계로 0 이 되면 「만료됨」으로 보이되 서버 사실이 오면 그쪽이 이긴다(설계 5.5).
 * 공개 채널의 결정은 admin 이상의 몫이다(팀 스펙 2장) — member 에게는 버튼 대신 「관리자가 결정합니다」. 비공개 채널은 결정할 수 있는
 * 참여자의 이름을, 아무도 없으면 관리자를 초대하라고 적는다. 확인 카드(`dodok_control`)는 시킨
 * 사람 본인만 결정한다(규칙은 decider.ts) — 남에게는 역할과 상관없이 「@<시킨 사람> 의 확인을 기다립니다」, 본문은 바뀔 내용(`description`)과
 * 출처 줄(`detail` — 시킨 사람·릴레이 사슬)을 접지 않고 보인다. 「내가 시킨 일인가」를 누르기 전에 읽어야 해서다.
 * 도구 승인(`kind: "tool"`, 러너 스펙 6장·7장)은 제목이 도구 이름이고 요약(Bash 명령·작업 디렉터리 상대 경로 등)을 접지 않고 코드
 * 글꼴로 바로 보인다. 러너가 이미 앞·뒤를 남겨 줄였으므로 웹은 더 자르지 않는다 — 꼬리가 대개 위험한 부분이다. 새 러너는 요약을
 * `description` 에, 도구 입력 JSON 전체를 `detail` 에 실어 「전체 보기」로 편다(가운데 생략에 묻힌 것을 볼 길). 옛 러너는 `detail` 이
 * 요약뿐이라 「전체 보기」가 없다
 */
export function ApprovalCard({
  approvalId,
  channelId,
}: {
  approvalId: string;
  channelId: string;
}): ReactElement | null {
  const view = useApprovalStore((s) => s.byChannel[channelId]?.[approvalId]);
  const { author } = useAuthors();
  // 에이전트 DM 의 승인은 주인만, 사람 DM·그룹 DM 의 승인은 시킨 사람만 결정한다(에이전트 DM 계획 판정 PD7·사람 간 DM 계획 판정 PH7) —
  // 채널 화면이 DM 이면 내려 준다
  const dm = useDmView();
  const mayDecide = useCanDecide(channelId);
  const privateWaiting = usePrivateWaiting(channelId, view?.approval);
  const pending = view?.approval.status === "pending";
  const { label: remaining, expired } = useRemaining(view?.approval.expiresAt ?? "", pending);
  /**
   * 결정을 누르면 버튼 줄이 통째로 사라진다(확정된 카드에는 누를 것이 없다) — 누른 버튼이 언마운트되면서
   * 초점이 `<body>`·시트 루트로 떨어져 키보드·스크린 리더 사용자가 자리를 잃었다(브라우저 검증 D13, D3 와 같은 부류).
   * **같은 카드 안에서 결과를 말하는 자리**(「허용됨」 줄)로 옮긴다 — 결말을 곧바로 듣고 Tab 이 카드 안에서 이어진다.
   * 확정 안내(`선택: …`)는 이미 `aria-live` 라 거기 초점을 주면 같은 말이 두 번 읽힌다 — 그래서 그 줄이 아니다.
   *
   * **이 카드에서 누른 때만** 옮긴다(`acted`): 카드는 메시지 흐름과 활동 탭 두 자리에 서는데 `sending` 은 스토어가
   * 함께 쥐므로, 그것만 보면 안 누른 쪽 카드가 초점을 빼앗아 간다. 카운트다운이 다 된 때도 옮기지 않는다 —
   * 사용자가 한 일이 아닌데 초점을 뺏는 셈이다.
   *
   * 표식은 불리언이 아니라 **내가 결정을 누른 승인 id** 다. 활동 탭 카드는 「가장 이른 미해결」을 따라가므로
   * A 가 확정되는 그 렌더에 **B 로 갈아탄다**(`ActivityPanel` 의 `cardId`, `key` 없음) — 불리언이면 그 표식이
   * B 에게 따라가 손대지도 않은 B 가 다른 탭에서 확정될 때 초점을 뺏었다(리뷰 B.6). id 가 안 맞으면 저절로 풀린다
   */
  const outcomeRef = useRef<HTMLSpanElement>(null);
  const acted = useRef<string | undefined>(undefined);
  const answerable = pending && !expired;
  useEffect(() => {
    if (answerable || acted.current !== approvalId) return;
    acted.current = undefined;
    outcomeRef.current?.focus();
  }, [answerable, approvalId]);
  if (!view) return null;

  const { approval, sending } = view;
  const canDecide = mayDecide(approval);
  const control = approval.kind === "dodok_control";
  const { Icon, label: severityLabel, tone } = LOOK[approval.severity];
  const agent = author({ authorType: "agent", authorId: approval.agentId });
  const note = approval.reason && REASON_NOTE[approval.reason];
  const outcome =
    approval.status === "pending" ? undefined : OUTCOME[approval.status] + (note ? ` (${note})` : "");
  const tool = approval.kind === "tool";
  const args = approval.detail ?? approval.description;
  // 도구 승인에 둘 다 있으면 새 러너 — 요약은 description, 입력 전체는 detail(runner-adapter approvals)
  const toolFull = tool && approval.description !== undefined ? approval.detail : undefined;
  const { notice, text: toolSummary } = splitApprovalNotice(
    (toolFull === undefined ? args : approval.description) ?? "",
  );
  const handleOf = (userId: string | undefined) =>
    userId === undefined ? undefined : author({ authorType: "user", authorId: userId }).handle;
  const requester = handleOf(approval.requestedBy);
  // 그룹 DM 은 종류와 상관없이 잠긴 결정 줄(사람 간 DM 계획 Global Constraints — 글자 그대로). 로마자 핸들과 조사 사이는 띄우고
  // 우리말은 붙인다(notify.ts approvalNotifyTitle 과 같은 규칙)
  const waitingText = isDirectView(dm)
    ? requester
      ? `@${requester} 님이 결정합니다`
      : "요청한 사람이 결정합니다"
    : control
      ? requester
        ? `@${requester}의 확인을 기다립니다`
        : "요청한 사람의 확인을 기다립니다"
      : (privateWaiting ?? "관리자가 결정합니다");
  const decider = control ? handleOf(approval.decidedBy) : undefined;
  // 도구 승인은 제목이 곧 도구 이름이라 부제에 다시 적지 않는다
  const toolLabel =
    approval.toolName && !(tool && approval.toolName === approval.title) ? approval.toolName : "";

  return (
    <div className="flex justify-center px-4 py-1.5">
      <div
        data-slot="approval-card"
        data-approval-id={approval.id}
        data-status={approval.status}
        role="group"
        // 작성기 위 알림 줄의 「보기」가 초점을 주는 자리(탭 차례에는 안 든다)
        tabIndex={-1}
        aria-label={`승인 요청: ${approval.title}`}
        className="relative w-full max-w-[min(100%,40rem)] overflow-hidden rounded-ui border bg-ui-bg text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ui-focus"
      >
        <div className="flex flex-col gap-2 py-2.5 px-3">
          <div className="flex items-start gap-2">
            <Icon
              role="img"
              aria-label={severityLabel}
              aria-hidden={false}
              className={cn("mt-0.5 size-4 shrink-0", tone)}
            />
            <div className="min-w-0 flex-1">
              <p className="font-medium break-words">{approval.title}</p>
              <p className="text-xs text-ui-muted">
                {agent.handle ? `@${agent.handle}` : agent.name}
                {toolLabel ? ` · ${toolLabel}` : ""}
              </p>
            </div>
            {/*
              카운트다운은 1초마다 바뀐다 — 라이브 영역으로 두면 스크린 리더가 매초 읽는다.
              결정 뒤 초점이 오는 자리라 `tabIndex={-1}`(탭 차례에는 안 든다) — 테두리는 `:focus-visible` 에서만
              떠서 마우스로 누른 사람에게는 안 보인다(D13)
            */}
            <span
              ref={outcomeRef}
              tabIndex={-1}
              data-slot="approval-outcome"
              className="shrink-0 rounded-xs pt-0.5 text-xs text-ui-muted tabular-nums focus:outline-none focus-visible:ring-2 focus-visible:ring-ui-focus"
            >
              {outcome ?? (expired ? EXPIRED_LABEL : remaining && `${remaining} 남음`)}
            </span>
          </div>

          {control ? (
            <ControlBody summary={approval.description} origin={approval.detail} />
          ) : tool ? (
            // 요약이 빈 문자열(예: Bash command "")이어도 입력 전체가 있으면 「전체 보기」는 남긴다
            (toolSummary || toolFull || notice) && (
              <div>
                {notice && <p className="mb-1.5 text-xs font-medium text-ui-warn-text">{notice}</p>}
                {toolSummary && (
                  <>
                    <code className="block rounded-ui-sm bg-ui-sunken px-2 py-1.5 font-mono text-xs break-all whitespace-pre-wrap">
                      {toolSummary}
                    </code>
                    <TruncatedNote args={toolSummary} />
                  </>
                )}
                {toolFull && (
                  <Arguments
                    args={notice ? commandLines(toolFull) : toolFull}
                    showLabel="전체 보기"
                    hideLabel="전체 접기"
                  />
                )}
              </div>
            )
          ) : (
            args && <Arguments args={args} />
          )}

          {answerable && !canDecide && <p className="text-xs text-ui-muted">{waitingText}</p>}
          {answerable && canDecide && (
            <div data-slot="approval-decisions" className="flex flex-wrap gap-2">
              {choicesOf(approval).map((d) => (
                <DecisionButton
                  key={d.decision}
                  approval={approval}
                  decision={d.decision}
                  label={d.label}
                  sending={sending}
                  onActed={(yes) => {
                    acted.current = yes ? approvalId : undefined;
                  }}
                />
              ))}
            </div>
          )}
          {/*
            「누가 무엇을 골랐는가」는 사람이 고른 경로에서만 — 만료의 decision 은 Gateway 가 채운 것이다(Ruling).
            승인은 시간 제한이 있는 요청이다. 확정·만료 안내는 한 번만 바뀌므로 라이브로 둬 스크린 리더가
            카드를 다시 찾아가지 않아도 결말을 듣게 한다(카운트다운 span 은 매초 바뀌어 라이브가 아니다)
          */}
          {(approval.status === "allowed" || approval.status === "denied") && approval.decision && (
            <p aria-live="polite" className="text-xs text-ui-muted">
              선택: {decisionLabel(approval.kind, approval.decision)}
              {decider ? ` · @${decider}` : ""}
            </p>
          )}
          {pending && expired && (
            <p aria-live="polite" className="text-xs text-ui-muted">
              시간이 지나 결정할 수 없습니다.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/** 확인 카드 본문 — 바뀔 내용(서버가 도구별로 만든 요약, 프롬프트는 앞 300자)과 그 아래 출처 줄 */
function ControlBody({ summary, origin }: { summary?: string; origin?: string }) {
  return (
    <>
      {summary && (
        <p className="max-h-48 overflow-auto rounded-ui-sm bg-ui-sunken px-2 py-1.5 text-xs break-words whitespace-pre-wrap">
          {summary}
        </p>
      )}
      {origin && <p className="text-xs break-words whitespace-pre-line text-ui-muted">{origin}</p>}
    </>
  );
}

/**
 * 툴 인자는 접힘이 기본(설계 5.2·5.3). 자른 표시가 있으면 잘렸다고 알린다. 도구 승인의 「전체 보기」도 이것이다 — 펼쳐도 버튼이
 * 그대로 남아 초점이 제자리에 있다
 */
function Arguments({
  args,
  showLabel = "인수 보기",
  hideLabel = "인수 접기",
}: {
  args: string;
  showLabel?: string;
  hideLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <Button
        size="sm"
        color="neutral"
        buttonStyle="plain"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? hideLabel : showLabel}
      </Button>
      {open && (
        <>
          <pre className="mt-1 max-h-48 overflow-auto rounded-ui-sm bg-ui-sunken px-2 py-1.5 text-xs [overflow-wrap:anywhere] whitespace-pre-wrap">
            {args}
          </pre>
          <TruncatedNote args={args} />
        </>
      )}
    </div>
  );
}

/**
 * 누르면 잠그고 ack 을 기다린다(설계 5.3, `useResolveApproval`). 실패하면 코드별 문구를 토스트하고 다시 연다.
 * 소켓이 없거나 wire 가 connected 가 아니면 비활성(버블의 중지 버튼과 같은 규칙)
 */
function DecisionButton({
  approval,
  decision,
  label,
  sending,
  onActed,
}: {
  approval: Approval;
  decision: ApprovalDecision;
  label: string;
  sending?: ApprovalDecision;
  /**
   * 이 카드에서 눌렀는가 — 부모가 **그 승인 id** 로 적어 둔다. 확정이 오면 카드가 초점을 결과 줄로
   * 옮긴다(D13). 실패해 버튼이 다시 열리면 거짓
   */
  onActed: (acted: boolean) => void;
}) {
  const { ready, resolve } = useResolveApproval();

  function press() {
    if (!ready || sending) return;
    onActed(true);
    resolve(approval, decision).catch((e: Error) => {
      toast.error(e.message, { id: `approval-resolve:${e.message}` });
      onActed(false);
    });
  }

  return (
    // 허용과 거부는 같은 무게다. 거부가 앞에 서서 키보드도 거부에 먼저 닿는다(주인 결정)
    <Button
      size="sm"
      color="neutral"
      disabled={!ready || sending !== undefined}
      aria-busy={sending === decision || undefined}
      onClick={press}
    >
      {label}
    </Button>
  );
}
