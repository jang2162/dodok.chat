import { BOARD_LIMITS, type BoardAnswer, type BoardItemDetail, type BoardQuestionSet } from "@dodok/shared";
import { Alert, Badge, Button, Radio, RadioGroup, Textarea } from "@develma/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useCanManage, useMe } from "@/api/queries";
import { useNames } from "./parts";
import { failText, useAnswerQuestions } from "./queries";

const OTHER = "other";
type Draft = { picked: Record<string, string>; typed: Record<string, string> };
const EMPTY: Draft = { picked: {}, typed: {} };

/** 답할 수 있는가 — 지목된 사람과 관리자. 서버가 다시 본다 */
export function useCanAnswer(askedTo: readonly string[]): boolean {
  const me = useMe().data?.user.id;
  const admin = useCanManage();
  return admin || (me !== undefined && askedTo.includes(me));
}

/** 봇의 질문 묶음 — 추천은 표시만 하고 미리 고르지 않는다. 모두 답해야 한 번에 보낸다. 답할 수 없는 사람에게는 읽기 전용이다 */
export function QuestionForm({
  item,
  set,
  writable,
  onAnswered,
}: {
  item: BoardItemDetail;
  set: BoardQuestionSet;
  writable: boolean;
  onAnswered: () => void;
}) {
  const { name } = useNames();
  const canAnswer = useCanAnswer(set.askedTo) && writable;
  const send = useAnswerQuestions(set.id);
  const qc = useQueryClient();
  // 크게 보기로 옮기면 이 자리가 새로 만들어진다 — 고르던 답을 이어 쓴다. 새 묶음이면 열쇠가 달라 섞이지 않는다
  const key = ["board", "answer", item.id, set.id] as const;
  const [draft, setLocal] = useState<Draft>(() => qc.getQueryData<Draft>(key) ?? EMPTY);
  const change = (next: Draft) => {
    setLocal(next);
    qc.setQueryData(key, next);
  };
  const answers = set.questions.flatMap((q): BoardAnswer[] => {
    const picked = draft.picked[q.id];
    if (picked === undefined) return [];
    if (picked !== OTHER) return [{ questionId: q.id, optionId: picked }];
    const text = (draft.typed[q.id] ?? "").trim();
    return text === "" ? [] : [{ questionId: q.id, text }];
  });
  const all = set.questions.length;
  const who = set.askedTo.map((id) => name({ type: "user", id })).join(", ");
  return (
    <form
      aria-label="질문"
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (answers.length === all && !send.isPending) send.mutate({ answers }, { onSuccess: onAnswered });
      }}
    >
      {!canAnswer && writable && <Alert color="info">{who} 님이나 관리자가 답할 수 있습니다.</Alert>}
      {set.questions.map((q, i) => (
        <div key={q.id} className="flex flex-col gap-2">
          <h3 id={`q-${set.id}-${q.id}`} className="text-sm font-medium wrap-anywhere">
            {all > 1 && `${i + 1}. `}
            {q.prompt}
          </h3>
          <RadioGroup
            aria-labelledby={`q-${set.id}-${q.id}`}
            className="gap-2"
            value={draft.picked[q.id] ?? ""}
            isDisabled={!canAnswer || send.isPending}
            onChange={(v) => change({ ...draft, picked: { ...draft.picked, [q.id]: v } })}
          >
            {q.options.map((o) => (
              <Radio key={o.id} value={o.id}>
                <span className="inline-flex flex-wrap items-center gap-x-1.5 wrap-anywhere">
                  {o.label}
                  {o.id === q.recommended && <Badge>추천</Badge>}
                </span>
                {o.detail && <span className="block text-sm text-ui-muted wrap-anywhere">{o.detail}</span>}
              </Radio>
            ))}
            {canAnswer && <Radio value={OTHER}>직접 입력</Radio>}
          </RadioGroup>
          {canAnswer && draft.picked[q.id] === OTHER && (
            <Textarea
              aria-labelledby={`q-${set.id}-${q.id}`}
              rows={2}
              maxLength={BOARD_LIMITS.answerMax}
              disabled={send.isPending}
              value={draft.typed[q.id] ?? ""}
              onChange={(e) => change({ ...draft, typed: { ...draft.typed, [q.id]: e.target.value } })}
            />
          )}
        </div>
      ))}
      {send.error && <Alert color="danger">{failText(send.error, "답을 보내지 못했습니다")}</Alert>}
      {canAnswer && (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" size="sm" disabled={answers.length < all} loading={send.isPending}>
            답 보내기
          </Button>
          {all > 1 && answers.length < all && (
            <span className="text-sm text-ui-muted">
              {all}개 중 {answers.length}개 답함
            </span>
          )}
        </div>
      )}
    </form>
  );
}
