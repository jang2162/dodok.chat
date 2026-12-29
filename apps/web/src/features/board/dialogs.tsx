import {
  type Board,
  BoardSelfAdd,
  type BoardSettings,
  BOARD_LIMITS,
  type BoardItemDetail,
  type BoardLeftover,
  BoardLinkUrl,
} from "@dodok/shared";
import {
  Alert,
  Button,
  Checkbox,
  Radio,
  RadioGroup,
  Select,
  SelectItem,
  TextInput,
  Textarea,
} from "@develma/ui";
import { type FormEvent, type RefObject, useMemo, useState } from "react";
import { useAgents, useMe, useMembers } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { AppDialog, DialogActions } from "@/ui/app-dialog";
import { josa } from "@/lib/josa";
import { Field } from "@/ui/field";
import { fullTime, useNames } from "./parts";
import {
  conflictItem,
  failText,
  leftoversOf,
  useAddItem,
  useAddLink,
  useBrief,
  useCloseItem,
  useEditItem,
  useBoardSettings,
  usePatchBoard,
  useStartItem,
  useWaitItem,
} from "./queries";

/** 메시지로 항목을 만들 때 — 첫 줄이 제목이다 */
export const draftOf = (text: string) => ({
  title: (text.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, BOARD_LIMITS.titleMax),
  description: text.slice(0, BOARD_LIMITS.descriptionMax),
});

type Common = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus?: RefObject<HTMLElement | null> | undefined;
};

/** 추가와 수정 — 수정 중에 다른 사람이 먼저 고쳤으면 두 글을 보이고 고르게 한다. 쓰던 글은 지우지 않는다 */
export function ItemDialog({
  boardId,
  item,
  draft,
  messageId,
  open,
  onOpenChange,
  returnFocus,
  onAdded,
}: Common & {
  boardId: string;
  item?: BoardItemDetail;
  draft?: { title: string; description: string };
  /** 이 메시지로 만든다 — 항목에 원본으로 연결된다 */
  messageId?: string;
  onAdded?: (item: BoardItemDetail) => void;
}) {
  const { name } = useNames();
  const [title, setTitle] = useState(item?.title ?? draft?.title ?? "");
  const [description, setDescription] = useState(item?.description ?? draft?.description ?? "");
  const [doneMeans, setDoneMeans] = useState(item?.doneMeans ?? "");
  // 고치기 시작한 글 — 창을 연 뒤 바뀐 것은 저장할 때 서버가 알려 준다
  const [base, setBase] = useState(item?.contentVersion ?? 1);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState<BoardItemDetail>();
  const add = useAddItem(boardId);
  const edit = useEditItem(item?.id ?? "");
  const busy = add.isPending || edit.isPending;
  const failed = add.error ?? (conflictItem(edit.error) ? null : edit.error);

  function save(contentVersion: number) {
    if (busy) return;
    if (title.trim() === "") return setError("제목을 입력하세요");
    const body = { title: title.trim(), description: description.trim(), doneMeans: doneMeans.trim() };
    if (item)
      edit.mutate(
        { ...body, contentVersion },
        { onSuccess: () => onOpenChange(false), onError: (e) => setConflict(conflictItem(e)) },
      );
    else
      add.mutate(
        { ...body, ...(messageId === undefined ? {} : { messageId }) },
        {
          onSuccess: (made) => {
            onOpenChange(false);
            onAdded?.(made);
          },
        },
      );
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!conflict) save(base);
  };
  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      busy={busy}
      title={item ? "항목 수정" : "항목 추가"}
    >
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        {conflict && (
          <Alert
            color="warn"
            live="assertive"
            title={`${name(conflict.contentUpdatedBy)} 님이 먼저 수정했습니다`}
          >
            <dl className="mb-2 flex max-h-48 flex-col gap-2 overflow-y-auto">
              {(
                [
                  ["제목", conflict.title, title],
                  ["설명", conflict.description, description],
                  ["완료 조건", conflict.doneMeans, doneMeans],
                ] as const
              ).map(
                ([label, theirs, mine]) =>
                  theirs !== mine.trim() && (
                    <div key={label}>
                      <dt className="font-medium">서버의 {label}</dt>
                      <dd className="whitespace-pre-wrap wrap-anywhere">{theirs || "(비어 있음)"}</dd>
                    </div>
                  ),
              )}
            </dl>
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                color="neutral"
                onClick={() => {
                  setTitle(conflict.title);
                  setDescription(conflict.description);
                  setDoneMeans(conflict.doneMeans);
                  setBase(conflict.contentVersion);
                  setConflict(undefined);
                }}
              >
                서버 버전 사용
              </Button>
              <Button size="sm" color="neutral" loading={busy} onClick={() => save(conflict.contentVersion)}>
                내 변경 사항 사용
              </Button>
            </div>
          </Alert>
        )}
        <Field label="제목" isRequired isInvalid={error !== undefined} errorMessage={error}>
          <TextInput
            value={title}
            maxLength={BOARD_LIMITS.titleMax}
            onChange={(e) => {
              setTitle(e.target.value);
              setError(undefined);
            }}
          />
        </Field>
        <Field label="설명 (선택)">
          <Textarea
            rows={5}
            maxLength={BOARD_LIMITS.descriptionMax}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <Field label="완료 조건 (선택)">
          <Textarea
            rows={3}
            maxLength={BOARD_LIMITS.doneMeansMax}
            placeholder="예: 주문 취소 테스트가 통과한다"
            value={doneMeans}
            onChange={(e) => setDoneMeans(e.target.value)}
          />
        </Field>
        {!item && <p className="text-sm text-ui-muted">이 채널을 볼 수 있는 모두에게 보입니다.</p>}
        {failed && (
          <Alert color="danger">
            {failText(failed, item ? "저장하지 못했습니다" : "추가하지 못했습니다")}
          </Alert>
        )}
        <DialogActions>
          <Button color="neutral" disabled={busy} onClick={() => onOpenChange(false)}>
            취소
          </Button>
          {!conflict && (
            <Button type="submit" loading={busy}>
              {item ? "저장" : "추가"}
            </Button>
          )}
        </DialogActions>
      </form>
    </AppDialog>
  );
}

/** 맡길 수 있는 에이전트 — 채널 멤버만. 세션에만 초대한 에이전트는 서버가 받지 않는다 */
function useCandidates(channelId: string) {
  const members = useMembers(channelId).data;
  const agents = useAgents().data;
  return useMemo(() => {
    const byId = new Map((agents ?? []).map((a) => [a.id, a]));
    return (members ?? []).flatMap((m) => {
      const a = m.memberType === "agent" ? byId.get(m.memberId) : undefined;
      return a && a.enabled && !isArchived(a) ? [a] : [];
    });
  }, [members, agents]);
}

/**
 * 맡기기 — 에이전트가 받을 글 전체와 마지막으로 고친 사람을 보이고 맡긴다. 남이 쓴 글이 내 권한으로 실행되므로, 창을 연 뒤 글이 바뀌면 다시
 * 확인할 때까지 막는다
 */
export function StartDialog({ item, open, onOpenChange, returnFocus }: Common & { item: BoardItemDetail }) {
  const me = useMe().data?.user.id;
  const { name } = useNames();
  const candidates = useCandidates(item.channelId);
  const { data: brief, isError, refetch } = useBrief(item.id);
  const [agentId, setAgentId] = useState("");
  const [seen, setSeen] = useState<number>();
  if (brief && seen === undefined) setSeen(brief.contentVersion);
  const changed = brief !== undefined && seen !== undefined && seen !== brief.contentVersion;
  const others = brief && !(brief.updatedBy.type === "user" && brief.updatedBy.id === me);
  const start = useStartItem(item.id);
  const busyOf = new Map((brief?.busy ?? []).map((b) => [b.agentId, b.number]));
  const blocked = agentId === "" || busyOf.has(agentId) || brief === undefined || changed;
  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      busy={start.isPending}
      title="에이전트에게 맡기기"
    >
      <div className="flex flex-col gap-4">
        {candidates.length === 0 ? (
          <Alert color="warn">
            이 채널에 맡길 수 있는 에이전트가 없습니다. 채널에 에이전트를 추가하세요.
          </Alert>
        ) : (
          <Field label="맡길 에이전트">
            {/* value 를 주지 않는다 — 빈 글자를 주면 고른 것이 있는 줄 알고 어느 라디오에도 Tab 이 닿지 않는다 */}
            <RadioGroup onChange={setAgentId}>
              {candidates.map((a) => {
                const number = busyOf.get(a.id);
                return (
                  <Radio key={a.id} value={a.id} isDisabled={number !== undefined}>
                    <span className="font-medium">@{a.handle}</span>{" "}
                    <span className="text-ui-muted">
                      {number === undefined
                        ? a.name
                        : number === null
                          ? "다른 채널의 항목을 하는 중"
                          : `${number}번을 하는 중`}
                    </span>
                  </Radio>
                );
              })}
            </RadioGroup>
          </Field>
        )}
        {brief ? (
          <section aria-label="에이전트가 받을 내용" className="flex flex-col gap-1.5">
            <h3 className="text-sm font-medium">에이전트가 받을 내용</h3>
            <div
              tabIndex={0}
              role="group"
              aria-label="받을 내용 전체"
              className="max-h-64 overflow-y-auto rounded-ui border bg-ui-sunken px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
            >
              {brief.brief}
            </div>
            <p className="text-sm text-ui-muted">
              마지막 수정: {name(brief.updatedBy)} · {fullTime(brief.updatedAt)}
            </p>
          </section>
        ) : isError ? (
          <Alert
            color="danger"
            action={
              <Button size="sm" color="neutral" onClick={() => void refetch()}>
                다시 시도
              </Button>
            }
          >
            맡길 내용을 불러오지 못했습니다.
          </Alert>
        ) : (
          <p role="status" className="text-sm text-ui-muted">
            불러오는 중…
          </p>
        )}
        {changed ? (
          <Alert
            color="warn"
            live="assertive"
            action={
              <Button size="sm" color="neutral" onClick={() => setSeen(brief.contentVersion)}>
                확인
              </Button>
            }
          >
            {name(brief.updatedBy)} 님이 방금 내용을 수정했습니다. 다시 읽고 확인하세요.
          </Alert>
        ) : (
          (others || brief?.othersWrote) && (
            <Alert color="warn">
              {others
                ? "다른 사람이 마지막으로 수정한 내용입니다."
                : "다른 사람이 쓴 내용이 남아 있을 수 있습니다."}{" "}
              에이전트는 이 내용을 내 권한으로 실행합니다.
            </Alert>
          )
        )}
        {start.error && !changed && (
          <Alert color="danger">{failText(start.error, "맡기지 못했습니다")}</Alert>
        )}
        <DialogActions>
          <Button color="neutral" disabled={start.isPending} onClick={() => onOpenChange(false)}>
            취소
          </Button>
          <Button
            disabled={blocked}
            loading={start.isPending}
            onClick={() =>
              seen !== undefined &&
              start.mutate(
                { agentId, contentVersion: seen },
                {
                  onSuccess: () => onOpenChange(false),
                  // 글이 바뀌었거나 그사이 다른 사람이 맡겼다 — 지금의 글과 바쁜 에이전트를 다시 받는다
                  onError: () => void refetch(),
                },
              )
            }
          >
            맡기기
          </Button>
        </DialogActions>
      </div>
    </AppDialog>
  );
}

function leftoverText(l: BoardLeftover): string {
  switch (l.kind) {
    case "working":
      return "실행 중인 일";
    case "subsession":
      return `열린 서브세션 ‘${l.title}’`;
    case "question":
      return "답하지 않은 질문";
    case "waiting":
      return `기다리는 것 ‘${l.waitingOn}’`;
  }
}
/** 화면이 아는 남은 일 — 닫을 수 있는지는 서버가 다시 본다 */
const leftoversIn = (item: BoardItemDetail): BoardLeftover[] => [
  ...(item.status === "in_progress" && item.assignee?.type === "agent" ? [{ kind: "working" as const }] : []),
  ...item.links.flatMap((l) =>
    l.kind === "conversation" && l.state !== "closed"
      ? [{ kind: "subsession" as const, title: l.title }]
      : [],
  ),
  ...(item.question ? [{ kind: "question" as const }] : []),
  ...(item.status === "waiting" ? [{ kind: "waiting" as const, waitingOn: item.waitingOn ?? "" }] : []),
];

/** 닫기 — 완료 조건과 결과를 나란히 보고 닫는다. 남은 일이 있으면 막고, 사람만 이유를 적어 강제로 닫는다 */
export function CloseDialog({ item, open, onOpenChange, returnFocus }: Common & { item: BoardItemDetail }) {
  const close = useCloseItem(item.id);
  // 서버가 알려 준 남은 일 — 항목이 바뀌면 낡은 것이라 다시 화면의 것으로 본다
  const [refusal, setRefusal] = useState<{ of: BoardItemDetail; left: BoardLeftover[] }>();
  const refused = refusal?.of === item ? refusal.left : [];
  const known = leftoversIn(item);
  const left = refused.length > 0 ? refused : known;
  const blocked = left.length > 0;
  const [how, setHow] = useState<"done" | "canceled">("done");
  const [text, setText] = useState(item.attentionReason === "review" ? (item.attentionText ?? "") : "");
  const [force, setForce] = useState(false);
  const [error, setError] = useState<string>();
  const asResult = how === "done" && !blocked;
  function submit(e: FormEvent) {
    e.preventDefault();
    if (close.isPending || (blocked && !force)) return;
    if (text.trim() === "") return setError(asResult ? "결과를 입력하세요" : "이유를 입력하세요");
    close.mutate(
      { version: item.version, status: how, text: text.trim(), force: blocked && force },
      {
        onSuccess: () => onOpenChange(false),
        onError: (e) => setRefusal({ of: item, left: leftoversOf(e) }),
      },
    );
  }
  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      busy={close.isPending}
      title="항목 닫기"
    >
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        {blocked && (
          <Alert color="warn" title="아직 닫을 수 없습니다">
            <p>남은 일이 있습니다.</p>
            <ul className="my-1 list-disc pl-5">
              {left.map((l, i) => (
                <li key={i}>{leftoverText(l)}</li>
              ))}
            </ul>
            <Checkbox isSelected={force} onChange={setForce}>
              강제로 닫기
            </Checkbox>
            {force && (
              <p className="mt-1">실행 중인 에이전트는 중지되지 않습니다. 중지는 서브세션에서 하세요.</p>
            )}
          </Alert>
        )}
        {(!blocked || force) && (
          <>
            <Field label="닫는 방법">
              <RadioGroup orientation="horizontal" value={how} onChange={(v) => setHow(v as typeof how)}>
                <Radio value="done">완료</Radio>
                <Radio value="canceled">취소</Radio>
              </RadioGroup>
            </Field>
            {how === "done" && item.doneMeans !== "" && (
              <div className="flex flex-col gap-1">
                <h3 className="text-sm font-medium">완료 조건</h3>
                <p className="max-h-48 overflow-y-auto text-sm whitespace-pre-wrap wrap-anywhere">
                  {item.doneMeans}
                </p>
              </div>
            )}
            <Field
              label={asResult ? "결과" : "이유"}
              isRequired
              isInvalid={error !== undefined}
              errorMessage={error}
            >
              <Textarea
                rows={3}
                maxLength={BOARD_LIMITS.resultMax}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setError(undefined);
                }}
              />
            </Field>
          </>
        )}
        {close.error && leftoversOf(close.error).length === 0 && (
          <Alert color="danger">{failText(close.error, "닫지 못했습니다")}</Alert>
        )}
        <DialogActions>
          <Button color="neutral" disabled={close.isPending} onClick={() => onOpenChange(false)}>
            돌아가기
          </Button>
          {(!blocked || force) && (
            <Button type="submit" loading={close.isPending}>
              {how === "done" ? "완료로 닫기" : "취소로 닫기"}
            </Button>
          )}
        </DialogActions>
      </form>
    </AppDialog>
  );
}

const PICK = "pick";
const at9 = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(9, 0, 0, 0);
  return d;
};
/** datetime-local 의 꼴 — 이 컴퓨터의 시간대 */
const localValue = (d: Date) =>
  new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

/** 대기 중으로 — 무엇을 기다리는지와 언제 다시 확인할지. 기다리는 것이 남아 있으면 그것부터 보인다 */
export function WaitDialog({ item, open, onOpenChange, returnFocus }: Common & { item: BoardItemDetail }) {
  const wait = useWaitItem(item.id);
  const [what, setWhat] = useState(item.waitingOn ?? "");
  const [when, setWhen] = useState("3");
  const [picked, setPicked] = useState(() => localValue(at9(3)));
  const [error, setError] = useState<{ what?: string; when?: string }>({});
  function submit(e: FormEvent) {
    e.preventDefault();
    if (wait.isPending) return;
    const wakeAt = when === PICK ? new Date(picked) : at9(Number(when));
    const wrong = {
      ...(what.trim() === "" ? { what: "기다리는 것을 입력하세요" } : {}),
      ...(Number.isNaN(wakeAt.getTime()) || wakeAt.getTime() <= Date.now()
        ? { when: "지금보다 뒤의 날짜와 시각을 입력하세요" }
        : {}),
    };
    if (wrong.what || wrong.when) return setError(wrong);
    wait.mutate(
      { version: item.version, waitingOn: what.trim(), wakeAt: wakeAt.toISOString() },
      { onSuccess: () => onOpenChange(false) },
    );
  }
  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      busy={wait.isPending}
      title="대기 중으로 변경"
    >
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field label="기다리는 것" isRequired isInvalid={error.what !== undefined} errorMessage={error.what}>
          <TextInput
            value={what}
            maxLength={BOARD_LIMITS.waitingOnMax}
            placeholder="예: 출판사의 답"
            onChange={(e) => {
              setWhat(e.target.value);
              setError({});
            }}
          />
        </Field>
        <Field label="다시 확인할 때">
          <Select selectedKey={when} onSelectionChange={(k) => setWhen(String(k))}>
            <SelectItem id="1">내일 오전 9시</SelectItem>
            <SelectItem id="3">3일 뒤 오전 9시</SelectItem>
            <SelectItem id="7">1주 뒤 오전 9시</SelectItem>
            <SelectItem id={PICK}>날짜와 시각 선택</SelectItem>
          </Select>
        </Field>
        {when === PICK && (
          <Field label="날짜와 시각" isInvalid={error.when !== undefined} errorMessage={error.when}>
            <TextInput
              type="datetime-local"
              value={picked}
              onChange={(e) => {
                setPicked(e.target.value);
                setError({});
              }}
            />
          </Field>
        )}
        {wait.error && <Alert color="danger">{failText(wait.error, "변경하지 못했습니다")}</Alert>}
        <DialogActions>
          <Button color="neutral" disabled={wait.isPending} onClick={() => onOpenChange(false)}>
            취소
          </Button>
          <Button type="submit" loading={wait.isPending}>
            변경
          </Button>
        </DialogActions>
      </form>
    </AppDialog>
  );
}

const NONE = "none";
const SELF_ADD: Record<BoardSelfAdd, { label: string; help: string }> = {
  off: { label: "안 함", help: "요청하지 않으면 추가하지 않습니다." },
  suggest: {
    label: "제안으로",
    help: "일하다가 남은 일이나 정할 것이 생기면 제안을 올립니다. 사람이 받아야 항목이 됩니다.",
  },
  add: { label: "바로 항목으로", help: "일하다가 남은 일이나 정할 것이 생기면 바로 항목을 추가합니다." },
};
/** 옛 버전이라 못 하는 에이전트 — 업데이트할 것마다 한 줄 */
function Outdated({ settings, selfAdd }: { settings: BoardSettings | undefined; selfAdd: BoardSelfAdd }) {
  const { name } = useNames();
  const lines = new Map<string, string[]>();
  for (const a of settings?.outdated ?? []) {
    if (a.lacks === "selfAdd" && selfAdd === "off") continue;
    const key = `${a.lacks} ${a.via} ${a.name}`;
    lines.set(key, [...(lines.get(key) ?? []), name({ type: "agent", id: a.agentId })]);
  }
  return [...lines].map(([key, who]) => {
    const a = settings!.outdated.find((x) => `${x.lacks} ${x.via} ${x.name}` === key)!;
    return (
      <Alert key={key} color="warn">
        {who.join(", ")}: {a.lacks === "board" ? "현황판을 쓸 수 없습니다" : "스스로 추가하지 못합니다"}.{" "}
        {a.via === "runner"
          ? `러너 ‘${a.name}’${josa(a.name, "을", "를")}`
          : `Gateway ‘${a.name}’의 플러그인을`}{" "}
        업데이트하세요.
      </Alert>
    );
  });
}

/** 현황판 설정 — 담당 봇과 스스로 추가. 관리자만 연다. 이 채널에 있는 켜진 에이전트만 고른다 */
export function BoardSettingsDialog({ board, open, onOpenChange, returnFocus }: Common & { board: Board }) {
  const agents = useAgents().data ?? [];
  const members = useMembers(board.channelId).data ?? [];
  const here = agents.filter((a) => members.some((m) => m.memberType === "agent" && m.memberId === a.id));
  const usable = here.filter((a) => a.enabled && !isArchived(a));
  const current = board.managerAgentId;
  // 정한 뒤에 꺼지거나 채널에서 빠졌다 — 목록에 없으면 「없음」 으로 보여 모르고 지나친다
  const lost = current !== undefined && !usable.some((a) => a.id === current);
  const lostAgent = lost ? agents.find((a) => a.id === current) : undefined;
  const [manager, setManager] = useState(current ?? NONE);
  const [selfAdd, setSelfAdd] = useState<BoardSelfAdd>(board.selfAdd);
  const save = usePatchBoard(board.id, board.channelId);
  const settings = useBoardSettings(board.id).data;
  const patch = {
    ...(manager === (current ?? NONE) ? {} : { managerAgentId: manager === NONE ? null : manager }),
    ...(selfAdd === board.selfAdd ? {} : { selfAdd }),
  };
  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      busy={save.isPending}
      title="현황판 설정"
    >
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (save.isPending) return;
          if (Object.keys(patch).length === 0) return onOpenChange(false);
          save.mutate(patch, { onSuccess: () => onOpenChange(false) });
        }}
      >
        <Field
          label="담당 봇"
          description="결과와 답이 오면 스스로 실행되어 항목을 수정합니다. 다른 일을 맡기거나 항목을 닫지는 못합니다."
        >
          <Select selectedKey={manager} onSelectionChange={(k) => setManager(String(k))}>
            <SelectItem id={NONE}>없음</SelectItem>
            {[...usable, ...(lostAgent ? [lostAgent] : [])].map((a) => (
              <SelectItem key={a.id} id={a.id} textValue={`@${a.handle}`}>
                @{a.handle}
              </SelectItem>
            ))}
          </Select>
        </Field>
        {lost && manager === current && (
          <Alert color="warn">
            꺼져 있거나 이 채널에 없는 에이전트입니다. 결과가 와도 실행되지 않고 사람에게 바로 알립니다.
          </Alert>
        )}
        <Field label="에이전트가 스스로 추가" description={SELF_ADD[selfAdd].help}>
          <Select selectedKey={selfAdd} onSelectionChange={(k) => setSelfAdd(k as BoardSelfAdd)}>
            {BoardSelfAdd.options.map((id) => (
              <SelectItem key={id} id={id}>
                {SELF_ADD[id].label}
              </SelectItem>
            ))}
          </Select>
        </Field>
        <Outdated settings={settings} selfAdd={selfAdd} />
        {save.error && <Alert color="danger">{failText(save.error, "저장하지 못했습니다")}</Alert>}
        <DialogActions>
          <Button color="neutral" disabled={save.isPending} onClick={() => onOpenChange(false)}>
            취소
          </Button>
          <Button type="submit" loading={save.isPending}>
            저장
          </Button>
        </DialogActions>
      </form>
    </AppDialog>
  );
}

/** 연결 추가 — 주소 하나. 이 채널의 문서 주소면 서버가 문서로 잇는다 */
export function LinkDialog({ item, open, onOpenChange, returnFocus }: Common & { item: BoardItemDetail }) {
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string>();
  const add = useAddLink(item.id);
  function submit(e: FormEvent) {
    e.preventDefault();
    if (add.isPending) return;
    const address = BoardLinkUrl.safeParse(url.trim());
    if (!address.success) return setError("https://로 시작하는 주소를 입력하세요");
    add.mutate(
      { url: address.data, ...(title.trim() === "" ? {} : { title: title.trim() }) },
      { onSuccess: () => onOpenChange(false) },
    );
  }
  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      busy={add.isPending}
      title="링크 추가"
    >
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field label="주소" isRequired isInvalid={error !== undefined} errorMessage={error}>
          <TextInput
            type="url"
            value={url}
            placeholder="https://"
            onChange={(e) => {
              setUrl(e.target.value);
              setError(undefined);
            }}
          />
        </Field>
        <Field label="이름 (선택)">
          <TextInput
            value={title}
            maxLength={BOARD_LIMITS.linkTitleMax}
            onChange={(e) => setTitle(e.target.value)}
          />
        </Field>
        {add.error && <Alert color="danger">{failText(add.error, "추가하지 못했습니다")}</Alert>}
        <DialogActions>
          <Button color="neutral" disabled={add.isPending} onClick={() => onOpenChange(false)}>
            취소
          </Button>
          <Button type="submit" loading={add.isPending}>
            추가
          </Button>
        </DialogActions>
      </form>
    </AppDialog>
  );
}
