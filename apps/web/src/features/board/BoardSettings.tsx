import { type Board, BoardScan, BoardSelfAdd, type BoardSettings, type BoardView } from "@dodok/shared";
import { Alert, Button, Checkbox, Select, SelectItem } from "@develma/ui";
import { useState } from "react";
import { useAgents, useMembers } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { josa } from "@/lib/josa";
import { AppDialog, DialogActions } from "@/ui/app-dialog";
import { Field } from "@/ui/field";
import type { Common } from "./dialogs";
import { useNames } from "./parts";
import { prErrorText } from "./Projects";
import {
  failText,
  useBoardSettings,
  useConnectProject,
  useDisconnectProject,
  usePatchBoard,
} from "./queries";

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

const SCAN: Record<BoardScan, { label: string; max?: number }> = {
  off: { label: "안 함" },
  h2: { label: "2시간마다", max: 12 },
  h4: { label: "4시간마다", max: 6 },
  twice: { label: "하루 두 번(오전 9시, 오후 6시)", max: 2 },
  daily: { label: "매일 오전 9시", max: 1 },
};

type Draft = { on: boolean; prs: boolean };
type Row = {
  projectId: string;
  name: string;
  runner: string;
  /** 자기 러너의 것 — 연결하고 PR 읽기를 바꾼다. 남의 것은 관리자가 해제만 한다 */
  mine: boolean;
  held?: BoardView["projects"][number] | undefined;
};

/**
 * 현황판 설정 — 담당 봇, 스스로 추가, 프로젝트, 둘러보기. 관리자가 연다. 관리자가 아닌 러너의 소유자에게는 프로젝트만 보인다. 한 번에 저장한다:
 * 하나가 실패하면 창이 남고, 다시 저장하면 아직 다른 것만 보낸다
 */
export function BoardSettingsDialog({
  board,
  projects,
  manage,
  open,
  onOpenChange,
  returnFocus,
}: Common & { board: Board; projects: BoardView["projects"]; manage: boolean }) {
  const agents = useAgents().data ?? [];
  const members = useMembers(board.channelId).data ?? [];
  const here = agents.filter((a) => members.some((m) => m.memberType === "agent" && m.memberId === a.id));
  const usable = here.filter((a) => a.enabled && !isArchived(a));
  const current = board.managerAgentId;
  // 정한 뒤에 꺼지거나 채널에서 빠졌다 — 목록에 없으면 「없음」 으로 보여 모르고 지나친다
  const lost = current !== undefined && !usable.some((a) => a.id === current);
  const lostAgent = lost ? agents.find((a) => a.id === current) : undefined;
  // 손댄 칸만 갖는다 — 창을 연 사이 다른 관리자가 바꾼 것을 되돌리지 않게
  const [picked, setPicked] = useState<{ manager?: string; selfAdd?: BoardSelfAdd; scan?: BoardScan }>({});
  const manager = picked.manager ?? current ?? NONE;
  const selfAdd = picked.selfAdd ?? board.selfAdd;
  const scan = picked.scan ?? board.scan;
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const settings = useBoardSettings(board.id);
  const patch = usePatchBoard(board.id, board.channelId);
  const connect = useConnectProject(board.id, board.channelId);
  const disconnect = useDisconnectProject(board.id, board.channelId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  const mine = settings.data?.connectable ?? [];
  const rows: Row[] = [
    ...mine.map((p) => ({ ...p, mine: true, held: projects.find((h) => h.projectId === p.projectId) })),
    ...projects
      .filter((h) => !mine.some((p) => p.projectId === h.projectId))
      .map((h) => ({ projectId: h.projectId, name: h.name, runner: h.runner, mine: false, held: h })),
  ];
  const draftOf = (r: Row): Draft =>
    drafts[r.projectId] ?? { on: r.held !== undefined, prs: r.held?.includePrs ?? false };
  const setDraft = (r: Row, d: Partial<Draft>) =>
    setDrafts((all) => ({ ...all, [r.projectId]: { ...draftOf(r), ...d } }));
  const connected = rows.filter((r) => draftOf(r).on);
  const canScan = manager !== NONE && connected.length > 0;
  const nextScan = canScan ? scan : "off";

  async function save() {
    setBusy(true);
    setError(undefined);
    try {
      // 담당 봇이 먼저다 — 거절되면 프로젝트가 모두에게 보이기 전에 멈춘다
      const first = {
        ...(manager === (current ?? NONE) ? {} : { managerAgentId: manager === NONE ? null : manager }),
        ...(selfAdd === board.selfAdd ? {} : { selfAdd }),
      };
      if (manage && Object.keys(first).length > 0) await patch.mutateAsync(first);
      // 해제가 연결보다 먼저다(다섯 개까지). 마지막 것을 해제하면 서버가 둘러보기를 끈다
      let scanning = board.scan;
      for (const r of rows)
        if (r.held && !draftOf(r).on)
          scanning = (await disconnect.mutateAsync(r.held.id)).board?.scan ?? scanning;
      for (const r of rows) {
        const d = draftOf(r);
        if (r.mine && d.on && (!r.held || r.held.includePrs !== d.prs))
          await connect.mutateAsync({ projectId: r.projectId, includePrs: d.prs });
      }
      // 둘러보기는 연결한 뒤에 켜진다
      if (manage && nextScan !== scanning) await patch.mutateAsync({ scan: nextScan });
      onOpenChange(false);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      busy={busy}
      title="현황판 설정"
    >
      <form
        noValidate
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void save();
        }}
      >
        {manage && (
          <>
            <Field
              label="담당 봇"
              description="결과와 답이 오면 스스로 실행되어 항목을 수정합니다. 다른 일을 맡기거나 항목을 닫지는 못합니다."
            >
              <Select
                selectedKey={manager}
                onSelectionChange={(k) => setPicked((p) => ({ ...p, manager: String(k) }))}
              >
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
              <Select
                selectedKey={selfAdd}
                onSelectionChange={(k) => setPicked((p) => ({ ...p, selfAdd: k as BoardSelfAdd }))}
              >
                {BoardSelfAdd.options.map((id) => (
                  <SelectItem key={id} id={id}>
                    {SELF_ADD[id].label}
                  </SelectItem>
                ))}
              </Select>
            </Field>
            <Outdated settings={settings.data} selfAdd={selfAdd} />
          </>
        )}
        <fieldset className="flex min-w-0 flex-col gap-3">
          <legend className="mb-1 text-sm font-medium">프로젝트</legend>
          {settings.isError && (
            <Alert color="danger">프로젝트를 불러오지 못했습니다. 창을 다시 여세요.</Alert>
          )}
          {rows.length > 0 ? (
            <ul className="flex max-h-64 flex-col gap-3 overflow-y-auto py-0.5 pl-0.5">
              {rows.map((r) => (
                <ProjectChoice
                  key={r.projectId}
                  row={r}
                  draft={draftOf(r)}
                  manage={manage}
                  onChange={(d) => setDraft(r, d)}
                />
              ))}
            </ul>
          ) : settings.isError ? null : (
            <p className="text-sm text-ui-muted">
              {settings.isPending
                ? "불러오는 중…"
                : "연결할 프로젝트가 없습니다. 러너의 프로젝트는 그 러너의 소유자가 연결합니다."}
            </p>
          )}
          {connected.length > 0 && (
            <Alert color="warn">
              브랜치 이름과 커밋 제목이 이 채널을 볼 수 있는 모두에게 보입니다.
              {connected.some((r) => draftOf(r).prs) &&
                " PR 제목은 러너 소유자의 GitHub 계정으로 읽으므로 비공개 저장소의 것도 보입니다."}
            </Alert>
          )}
        </fieldset>
        {manage && (
          <Field
            label="둘러보기"
            description={
              manager === NONE
                ? "담당 봇을 정해야 켤 수 있습니다."
                : connected.length === 0
                  ? "프로젝트를 연결해야 켤 수 있습니다."
                  : nextScan === "off"
                    ? "켜면 담당 봇이 프로젝트를 보고 할 일을 제안합니다. 에이전트 사용량이 듭니다."
                    : `검사 실패나 오래 멈춘 PR처럼 볼 것이 생겼을 때만 담당 봇이 실행됩니다. 하루 최대 ${SCAN[nextScan].max}번이고 에이전트 사용량이 듭니다.`
            }
          >
            <Select
              selectedKey={nextScan}
              onSelectionChange={(k) => setPicked((p) => ({ ...p, scan: k as BoardScan }))}
              isDisabled={!canScan}
            >
              {BoardScan.options.map((id) => (
                <SelectItem key={id} id={id}>
                  {SCAN[id].label}
                </SelectItem>
              ))}
            </Select>
          </Field>
        )}
        {error !== undefined && <Alert color="danger">{failText(error, "저장하지 못했습니다")}</Alert>}
        <DialogActions>
          <Button color="neutral" disabled={busy} onClick={() => onOpenChange(false)}>
            취소
          </Button>
          <Button type="submit" loading={busy}>
            저장
          </Button>
        </DialogActions>
      </form>
    </AppDialog>
  );
}

function ProjectChoice({
  row,
  draft,
  manage,
  onChange,
}: {
  row: Row;
  draft: Draft;
  manage: boolean;
  onChange: (d: Partial<Draft>) => void;
}) {
  return (
    <li className="flex flex-col gap-3">
      <Checkbox
        isSelected={draft.on}
        isDisabled={!row.mine && !manage}
        onChange={(on) => onChange(on ? { on } : { on, prs: false })}
      >
        <span className="wrap-anywhere">
          <bdi>{row.name}</bdi> <span className="text-ui-muted">러너 ‘{row.runner}’</span>
        </span>
      </Checkbox>
      {draft.on && (
        <div className="flex flex-col gap-3 pl-7">
          <Checkbox isSelected={draft.prs} isDisabled={!row.mine} onChange={(prs) => onChange({ prs })}>
            GitHub PR도 읽기
          </Checkbox>
          {draft.prs && (
            <p className="text-sm text-ui-muted">대기 중인 항목에 연결한 PR은 5분마다 확인합니다.</p>
          )}
          {draft.prs && row.held?.prError && <Alert color="danger">{prErrorText(row.held.prError)}</Alert>}
        </div>
      )}
    </li>
  );
}
