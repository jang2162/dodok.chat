import { Alert, Button, DescriptionItem, DescriptionList } from "@develma/ui";
import {
  actionFits,
  type DataModel,
  inputLabel,
  inputsSentBy,
  isEmptyInput,
  isRequired,
  looksSecret,
  type Message,
  type MessageInteraction,
  type MessageSurface,
  resolveAction,
  type SentField,
  SURFACE_POLICY_KEY,
  type SurfaceInput as Input,
} from "@dodok/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "@/api/http";
import { useMe } from "@/api/queries";
import { cardLink, LINK_BLOCKED } from "@/features/components/blocks/artifact";
import { InteractionLog, useExpired } from "@/features/components/Components";
import { reasonHints } from "@/features/components/DisabledHint";
import { oldestFirst } from "@/features/components/interactions";
import { itemState, reasonText } from "@/features/components/state";
import { useDmView } from "@/features/dms/context";
import { copyWithToast, SelectedField } from "@/features/messages/copyText";
import { UNKNOWN_NAME, useAuthors } from "@/features/messages/useAuthors";
import { applyMessageResult, canEraseSent } from "@/features/messages/useMessageMutations";
import { ConfirmDialog } from "@/features/settings/ConfirmDialog";
import { cn } from "@/lib/utils";
import { focusField, SurfaceInput } from "./components/Input";
import { buttonLabel, summarizeAction } from "./interactions";
import { SurfaceMedia } from "./media";
import { type ButtonView, renderNode } from "./registry";
import { type SentForm, sentFormOf } from "./sent";
import { buttonsIn, has, hasUnsupported, surfaceTree } from "./tree";
import { type SurfaceForm, useForm } from "./useForm";
import { useSurfaceAction } from "./useSurfaceAction";

export const CONFLICT_TEXT = "내용이 바뀌었습니다. 다시 확인하세요";

/**
 * 못 그린 부품이 있으면 보내는 버튼을 잠근다 — 보이지 않는 조건이나 금액에 동의하게 된다. 캐시된 옛 웹이면 새로고침으로 풀린다
 */
export const UNSUPPORTED_LOCK_TEXT = "표시할 수 없는 항목이 있어 누를 수 없습니다. 새로고침하세요";
export const TOO_LONG_TEXT = "내용이 너무 깁니다. 줄여서 보내세요";
export const CHANGED_TEXT = "에이전트가 내용을 바꿨습니다. 입력한 값은 그대로입니다.";

/** 버튼 하나와, 잠긴 까닭(`why`)이나 아직 채울 칸이 있다는 것(`wait`) */
type Row = Omit<ButtonView, "disabled" | "busy" | "hintId"> & {
  busy?: boolean;
  why: string | undefined;
  wait: boolean;
};

/** 「확인할 항목」 에 이름을 적는 수 */
const NAMED_MAX = 3;

/**
 * 메시지에 붙은 A2UI 카드 — 에이전트가 같은 자리에서 고친다(A2UI 스펙 5.5). 구조와 데이터는 shared 의 함수로 풀고, 잠금 규칙과 결과
 * 줄은 components v1 과 같은 것을 쓴다. 테두리는 여기 하나뿐이다. 입력 칸이 있으면 폼이다(5부): 보낼 수 있는 동안 칸이고, 보낸 뒤에는 보낸
 * 값의 표다
 */
export function Surface({ message, surface }: { message: Message; surface: MessageSurface }) {
  const { metadata, components, dataModel } = surface.message.createSurface;
  const me = useMe().data;
  const meId = me?.user.id;
  const base = useId();
  const expired = useExpired(surface.expiresAt);
  const io = useSurfaceAction(message, surface);
  const root = useMemo(() => surfaceTree(surface), [surface]);
  const partial = hasUnsupported(root);
  const buttonNodes = buttonsIn(root);
  const unsent = buttonNodes.some((b) => "event" in b.c.action && !surface.consumed.includes(b.id));
  const form = useForm(message, surface, unsent && !expired);
  const isForm = form.inputs.length > 0;
  const data = form.data;
  const { allowedUsers } = metadata.extensions[SURFACE_POLICY_KEY];
  const scope = useScope();
  const people = useAuthors();
  const [asking, setAsking] = useState<(() => void) | undefined>();

  const latest = lastSent(message.interactions);
  const table = isForm && !unsent ? latest : undefined;
  useRefetchWithheld(message, io.connected);

  const stateOf = (itemId: string) =>
    itemState({
      message,
      connected: io.connected,
      hasSocket: io.hasSocket,
      archived: io.archived,
      closed: io.closed,
      dmReadOnly: io.dmReadOnly,
      meId,
      expired,
      busy: io.busy,
      allowedUsers,
      itemId,
    });
  const locked = (why: string | undefined, reason: string | undefined) =>
    isForm && reason === "forbidden" ? (allowedText(allowedUsers, people) ?? why) : why;

  let blocked: Input[] = [];
  const rows = buttonNodes.flatMap((node): Row[] => {
    const label = buttonLabel(node, data);
    const action = resolveAction(node.c.action, data);
    const { id } = node;
    if (action.kind === "link") {
      const link =
        action.url === undefined ? { why: LINK_BLOCKED } : cardLink(action.url, message.attachments);
      return "href" in link
        ? [{ id, label, why: undefined, wait: false, ...link }]
        : [{ id, label, wait: false, why: link.why }];
    }
    // 보낸 값의 표가 버튼을 대신한다
    if (table && surface.consumed.includes(id)) return [];
    const state = stateOf(id);
    // 보내는 중은 버튼의 도는 표시로 충분하다
    const busy = state.reason === "busy";
    const inputs = isForm ? inputsSentBy(components, id) : [];
    const problems = inputs.filter((c) => form.states.get(c.id)?.problem !== undefined);
    const why = busy
      ? undefined
      : (locked(reasonText(state), state.reason) ??
        (partial ? UNSUPPORTED_LOCK_TEXT : undefined) ??
        (problems.length === 0 && !actionFits(action) ? TOO_LONG_TEXT : undefined));
    const wait = why === undefined && !busy && problems.length > 0;
    if (wait) blocked = [...blocked, ...problems.filter((c) => !blocked.includes(c))];
    const inputValues = Object.fromEntries(inputs.map((c) => [c.id, form.states.get(c.id)?.value]));
    const send = async () => {
      const r = await io.press(id, action, { inputs: inputValues, dataModel: data });
      if (r.ok) form.forget();
      else if (r.code === "VALIDATION") form.showProblems(inputs.map((c) => c.id));
    };
    const secret = Object.values(inputValues).some(looksSecret);
    return [
      {
        id,
        label,
        busy,
        why,
        wait,
        press: () => {
          if (form.justChanged()) return;
          if (secret) setAsking(() => () => void send());
          else void send();
        },
      },
    ];
  });
  // 누른 뒤 에이전트가 새 버튼을 내면 잠긴 버튼과 섞인다
  const { hintId, hints } = reasonHints(
    base,
    rows,
    rows.some((r) => "press" in r && r.why === undefined),
  );
  const waitId = `${base}-wait`;
  const buttons = new Map<string, ButtonView>(
    rows.map(({ why, wait, ...row }) => [
      row.id,
      {
        busy: false,
        ...row,
        disabled: why !== undefined || wait,
        hintId: wait ? waitId : hintId(why),
      },
    ]),
  );

  const firstInput = form.inputs[0]?.id;
  const boxId = (id: string) => `${base}-in-${id}`;
  // 연결이 끊긴 동안에도 쓸 수 있다(작성기와 같다). 보낼 수 없게 된 카드와 보낼 수 없는 사람의 칸만 잠근다
  const field = stateOf("");
  const inputsOff =
    !unsent ||
    ["archived", "closed", "dm_read_only", "expired", "forbidden"].includes(field.reason ?? "") ||
    partial;
  const renderInput = (c: Input): ReactNode => {
    if (table)
      return c.id === firstInput ? (
        <SentValues key="sent" sent={table.form} connected={io.connected} />
      ) : null;
    const state = form.states.get(c.id);
    // 값 없이 닫힌 폼(「취소」)에는 보일 칸이 없다
    if (!state || !unsent) return null;
    return (
      <SurfaceInput
        c={c}
        boxId={boxId(c.id)}
        state={state}
        data={dataModel}
        disabled={inputsOff}
        onChange={(v) => form.edit(c, v)}
        onUse={() => form.use(c.id)}
        onLeave={() => form.leave(c.id)}
        onIncomplete={(on) => form.setIncomplete(c.id, on)}
        secretText={`비밀번호나 토큰은 적지 마세요. 보낸 값은 ${scope.place}에 표시되고 서버에 저장됩니다.`}
      />
    );
  };
  const sendable = isForm && !inputsOff;

  return (
    <div
      className={cn(
        "mt-2 flex flex-col gap-2",
        // 표가 있으면 내용만큼 넓어진다. 64rem 은 본문의 마크다운 표와 같은 상한이다
        has(root, "Table")
          ? "w-fit max-w-[min(100%,64rem)] min-w-[min(100%,32rem)]"
          : cn("w-full", has(root, "Chart") ? "max-w-2xl" : "max-w-lg"),
      )}
      data-slot="surface"
    >
      <div
        role="group"
        aria-label="카드"
        className="flex min-w-0 flex-col gap-3 rounded-ui border bg-ui-card p-3"
      >
        <FormNotice
          form={form}
          data={dataModel}
          {...{ isForm, unsent, expired }}
          by={noticeName(latest, meId, people)}
        />
        <SurfaceMedia root={root} data={dataModel} attachments={message.attachments}>
          {renderNode(root, data, buttons, renderInput)}
        </SurfaceMedia>
        {hints.length > 0 && <div className="flex flex-wrap gap-x-3">{hints}</div>}
        {blocked.length > 0 && (
          <Waiting
            id={waitId}
            inputs={blocked}
            form={form}
            data={dataModel}
            onPick={(c) => {
              form.showProblems([c.id]);
              focusInput(boxId(c.id));
            }}
          />
        )}
        {sendable && scope.shared && (
          <p className="text-xs text-ui-muted">보낸 내용은 {scope.place}에 표시됩니다.</p>
        )}
        {io.conflict && (
          <Alert color="warn" live="assertive">
            {CONFLICT_TEXT}
          </Alert>
        )}
      </div>
      <InteractionLog
        summarize={(ix) => summarizeAction(root, dataModel, ix)}
        interactions={message.interactions}
        action={(ix) => <EraseSent message={message} ix={ix} />}
        focusId={io.focusId}
        onFocused={io.focusDone}
      />
      <ConfirmDialog
        open={asking !== undefined}
        onOpenChange={(open) => !open && setAsking(undefined)}
        title="비밀번호나 토큰처럼 보이는 내용을 보낼까요?"
        description={`보낸 값은 ${scope.place}에 표시되고 서버에 저장됩니다.`}
        confirmLabel="보내기"
        onConfirm={() => {
          asking?.();
          setAsking(undefined);
        }}
      />
    </div>
  );
}

/** 보낸 값이 보이는 곳. 에이전트와 둘만 있는 DM 이면 알릴 다른 사람이 없다 */
function useScope(): { place: string; shared: boolean } {
  const dm = useDmView();
  return { place: dm ? "이 대화" : "이 채널", shared: dm?.kind !== "dm" };
}

const focusInput = (boxId: string) => {
  const box = document.getElementById(boxId);
  box?.scrollIntoView({ block: "center" });
  focusField(box);
};

type People = ReturnType<typeof useAuthors>;
const nameOf = (id: string, { author }: People) => author({ authorType: "user", authorId: id }).name;

/** 「민수 님만 보낼 수 있습니다」 — 모르는 사람이 있거나 여럿이면 원래 문구를 쓴다 */
function allowedText(ids: readonly string[] | undefined, people: People): string | undefined {
  const names = (ids ?? []).map((id) => nameOf(id, people));
  if (names.length === 0 || names.length > NAMED_MAX || names.includes(UNKNOWN_NAME)) return undefined;
  return `${names.join(", ")} 님만 보낼 수 있습니다`;
}

type LastSent = { ix: MessageInteraction; form: SentForm };
function lastSent(interactions: readonly MessageInteraction[]): LastSent | undefined {
  for (const ix of oldestFirst(interactions).reverse()) {
    const form = sentFormOf(ix.values);
    if (form) return { ix, form };
  }
  return undefined;
}

const noticeName = (latest: LastSent | undefined, meId: string | undefined, people: People) =>
  latest && latest.ix.userId !== meId ? nameOf(latest.ix.userId, people) : undefined;

const valuesOf = (inputs: readonly Input[], data: DataModel): string =>
  inputs.length > NAMED_MAX
    ? `항목 ${inputs.length}개의 값`
    : `${inputs.map((c) => `‘${inputLabel(c, data)}’`).join(", ")} 값`;

/** 폼의 위에 한 번에 하나만 — 쓴 것을 잃는 일이 먼저다 */
function FormNotice({
  form,
  data,
  isForm,
  unsent,
  expired,
  by,
}: {
  form: SurfaceForm;
  data: DataModel;
  isForm: boolean;
  unsent: boolean;
  expired: boolean;
  /** 내가 아닌 보낸 사람 */
  by: string | undefined;
}) {
  if (!isForm) return null;
  const copy = form.dirty ? (
    <Button size="sm" color="neutral" onClick={() => copyWritten(form.written())}>
      내가 쓴 내용 복사
    </Button>
  ) : undefined;
  if (!unsent)
    return form.dirty ? (
      <Alert color="info" live="polite" action={copy}>
        {by
          ? `${by} 님이 먼저 보냈습니다. 내가 쓴 내용은 보내지 않았습니다.`
          : "내가 쓴 내용은 보내지 않았습니다."}
      </Alert>
    ) : null;
  if (expired)
    return (
      <Alert color="info" action={copy}>
        만료되어 보낼 수 없습니다. 에이전트에게 다시 요청하세요.
      </Alert>
    );
  if (form.replaced.length > 0 || form.offered.length > 0)
    return (
      <Alert color="info" live="polite" onClose={form.seeChange}>
        {form.replaced.length > 0
          ? `에이전트가 ${valuesOf(form.replaced, data)}을 바꿨습니다.`
          : `에이전트가 ${valuesOf(form.offered, data)}을 새로 넣었습니다. 바꾸려면 그 칸의 ‘적용’을 누르세요.`}
      </Alert>
    );
  if (form.changed)
    return (
      <Alert color="info" live="polite" onClose={form.seeChange}>
        {CHANGED_TEXT}
      </Alert>
    );
  if (form.restored)
    return (
      <Alert
        color="info"
        action={
          <Button size="sm" color="neutral" onClick={form.forget}>
            비우기
          </Button>
        }
      >
        입력하던 내용을 불러왔습니다.
      </Alert>
    );
  return null;
}

const copyWritten = (text: string) =>
  void copyWithToast(text, {
    id: "form-draft-copy",
    copied: "복사했습니다",
    failed: "복사하지 못했습니다. 아래 내용을 직접 복사하세요",
    fallback: <SelectedField label="내가 쓴 내용" value={text} multiline />,
  });

/** 버튼이 꺼진 까닭과 가야 할 칸. 버튼이 `aria-describedby` 로 가리킨다 */
function Waiting({
  id,
  inputs,
  form,
  data,
  onPick,
}: {
  id: string;
  inputs: readonly Input[];
  form: SurfaceForm;
  data: DataModel;
  onPick(c: Input): void;
}) {
  const missing = inputs.every((c) => {
    const s = form.states.get(c.id);
    return isRequired(c) && s !== undefined && isEmptyInput(s.value);
  });
  if (inputs.length > NAMED_MAX)
    return (
      <p id={id} className="text-xs text-ui-muted">
        {missing
          ? `필수 항목 ${inputs.length}개를 입력하세요.`
          : `확인할 항목이 ${inputs.length}개 있습니다.`}
      </p>
    );
  return (
    <p id={id} className="text-xs text-ui-muted">
      확인할 항목:{" "}
      {inputs.map((c, i) => (
        <span key={c.id}>
          {i > 0 && ", "}
          <button
            type="button"
            className="rounded-xs text-ui-accent-text underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
            onClick={() => onPick(c)}
          >
            {inputLabel(c, data)}
          </button>
        </span>
      ))}
    </p>
  );
}

function SentValues({ sent, connected }: { sent: SentForm; connected: boolean }) {
  if (sent.state === "shown") return <SentTable fields={sent.fields} />;
  return (
    <p className="text-sm text-ui-muted">
      {sent.state === "erased"
        ? "보낸 내용을 삭제했습니다."
        : connected
          ? "보낸 내용을 불러오는 중입니다."
          : "연결되면 보낸 내용이 표시됩니다."}
    </p>
  );
}

/** 이름 칸은 가장 긴 이름만큼 넓어진다 — 이보다 길면 위아래로 놓는다(`KeyValue` 와 같다) */
const LONG_LABEL = 12;
function SentTable({ fields }: { fields: readonly SentField[] }) {
  return (
    <DescriptionList
      size="sm"
      layout={fields.some((f) => f.label.length > LONG_LABEL) ? "vertical" : "horizontal"}
    >
      {fields.map((f) => (
        <DescriptionItem key={f.id} term={f.label} className="whitespace-pre-wrap wrap-anywhere">
          {f.text || "-"}
        </DescriptionItem>
      ))}
    </DescriptionList>
  );
}

/** 가려 둔 값(`withholdSent`)이 있는 카드가 보이면 그 글을 다시 받는다 — 옛 쪽이나 스레드의 글은 다시 붙어도 저절로 갱신되지 않는다 */
function useRefetchWithheld(message: Message, connected: boolean): void {
  const qc = useQueryClient();
  const withheld = message.interactions.some((ix) => sentFormOf(ix.values)?.state === "withheld");
  useEffect(() => {
    if (!withheld || !connected) return;
    let stale = false;
    api<{ message: Message }>("GET", `/messages/${message.id}`).then(
      (r) => !stale && applyMessageResult(qc, r.message),
      () => undefined, // 못 받으면 가린 채로 둔다
    );
    return () => {
      stale = true;
    };
  }, [withheld, connected, message.id, qc]);
}

/** 결과 줄 끝의 「내용 삭제」 — 보낸 사람과 관리자. 카드가 있는 글은 지울 수 없어 따로 있다 */
function EraseSent({ message, ix }: { message: Message; ix: MessageInteraction }) {
  const qc = useQueryClient();
  const me = useMe().data;
  const dm = useDmView();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const erase = useMutation({
    mutationFn: async () =>
      (await api<{ message: Message }>("DELETE", `/messages/${message.id}/interactions/${ix.id}`)).message,
    onSuccess: (m) => {
      applyMessageResult(qc, m);
      setOpen(false);
    },
  });
  const user = me && { id: me.user.id, role: me.role };
  if (sentFormOf(ix.values)?.state !== "shown" || !canEraseSent(message, ix, user, dm)) return null;
  return (
    <>
      {" · "}
      <button
        ref={trigger}
        type="button"
        className="rounded-xs text-ui-accent-text underline focus-visible:ring-2 focus-visible:ring-ui-focus focus-visible:outline-none"
        onClick={() => setOpen(true)}
      >
        내용 삭제
      </button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="보낸 내용을 삭제할까요?"
        description="되돌릴 수 없습니다. 에이전트가 이미 받은 내용과 에이전트의 답은 삭제되지 않습니다."
        confirmLabel="삭제"
        pending={erase.isPending}
        destructive
        returnFocus={trigger}
        onConfirm={() => erase.mutate()}
      />
    </>
  );
}
