import {
  Button,
  Cell,
  Column,
  Row,
  Segment,
  SegmentedControl,
  Table,
  TableBody,
  TableHeader,
} from "@develma/ui";
import type { OpsRunsRow } from "@dodok/shared";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useAgents } from "@/api/queries";
import { isArchived } from "@/features/agents/archived";
import { ArchivedTag } from "@/features/agents/ArchivedTag";
import { Section } from "@/features/setup/sections";
import { useOpsRuns } from "./queries";

const NUM = new Intl.NumberFormat("ko-KR");
const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

type ColumnSpec = { name: string; value: (r: OpsRunsRow) => ReactNode };
const COUNTS: ColumnSpec[] = [
  { name: "실행", value: (r) => NUM.format(r.runs) },
  { name: "실패", value: (r) => NUM.format(r.failed) },
  { name: "중지", value: (r) => NUM.format(r.aborted) },
  { name: "차단", value: (r) => NUM.format(r.blocked) },
];
const UNMEASURED = "측정 불가";
const TAG = "ml-1 text-xs text-ui-muted";

/** 믿는 런만 더한 부분합이면(OpenClaw 런이 섞인 채널 등) 「런 m/n개만」 — 더한 런 수는 서버 measuredRuns */
function partialTag(r: OpsRunsRow) {
  return r.measuredRuns !== undefined && r.measuredRuns < r.runs
    ? `${r.measuredRuns}/${r.runs}개만`
    : undefined;
}

/** 값 뒤 꼬리표들 */
function Measured({ value, tags }: { value: string; tags: (string | undefined)[] }) {
  return (
    <>
      {value}
      {tags
        .filter((t) => t !== undefined)
        .map((t) => (
          <span key={t} className={TAG}>
            {t}
          </span>
        ))}
    </>
  );
}

/**
 * usage 를 믿는 제공자가 있을 때만(스펙 3.3). 행에 값이 없으면 믿는 제공자의 런이 없는 행(OpenClaw 에이전트 등) — 「측정 불가」.
 * 믿는 런만 더한 부분합이면 「런 m/n개만」. 구독 로그인의 금액은 공시 단가 환산값이라(러너 스펙 7장) 그런 런이 하나라도 든 금액에
 * 「환산 포함」 — 같은 합에 api 로 청구된 몫이 섞일 수 있어 「환산값」이라 부르지 않는다
 */
const USAGE: ColumnSpec[] = [
  {
    name: "토큰",
    value: (r) =>
      r.tokens === undefined ? UNMEASURED : <Measured value={NUM.format(r.tokens)} tags={[partialTag(r)]} />,
  },
  {
    name: "금액",
    value: (r) =>
      r.costUsd === undefined ? (
        UNMEASURED
      ) : (
        <Measured
          value={USD.format(r.costUsd)}
          tags={[r.costEstimated ? "환산 포함" : undefined, partialTag(r)]}
        />
      ),
  },
];

/**
 * 채널 이름은 그 채널로 가는 링크, 에이전트는 이름과 핸들·Gateway — 보관(삭제)한 에이전트도 기록이라 남기고 「삭제됨」을 붙인다(스펙 「에이전트 보관」 절).
 * 「DM」 묶음 줄은 모든 DM(에이전트 DM·사람 DM·그룹 DM)을 합친 것이라 갈 채널이 없다(에이전트 DM 계획 판정 PD5). 링크는 `kind` 가 없는
 * 채널 줄에만 — 모르는 묶음 줄을 채널로 읽지 않는다(사람 간 DM 계획 Global Constraints 「기본이 닫힘」)
 */
function Name({ row, channel }: { row: OpsRunsRow; channel: boolean }) {
  if (!channel) return <AgentName row={row} />;
  // 비공개 채널의 실행도 이 줄에 든다 — 서버가 보내는 이름은 옛 화면이 쓰던 「DM」 이다
  if (row.kind !== undefined) return <>{row.kind === "dm" ? "DM과 비공개 채널" : row.name}</>;
  return (
    <Link to="/c/$channelId" params={{ channelId: row.id }} className="underline-offset-4 hover:underline">
      {row.name}
    </Link>
  );
}

/**
 * 이름 옆에 `@핸들 · Gateway 이름`(러너 에이전트면 핸들만) — 같은 id 를 이름 그대로 가져온 두 Gateway 의 에이전트(둘 다 `main`)가
 * 이 표에서 갈리게 한다(다중 Gateway 실연 보고). 행 id 가 에이전트 id 라 에이전트 목록(그 안의 `gateway`)으로 푼다 — 새 API 없음.
 * 목록에 없으면(아직 못 받음) 이름만
 */
function AgentName({ row }: { row: OpsRunsRow }) {
  const agent = useAgents().data?.find((a) => a.id === row.id);
  const where = agent
    ? agent.provider === "openclaw" && agent.gateway
      ? `@${agent.handle} · ${agent.gateway.name}`
      : `@${agent.handle}`
    : undefined;
  return (
    <>
      {row.name}
      {where && (
        <span data-slot="agent-where" className={TAG}>
          {where}
        </span>
      )}
      {agent && isArchived(agent) && <ArchivedTag className={TAG} />}
    </>
  );
}

/** 좁은 자리에서는 표가 줄마다 접혀 「열 이름, 값」으로 쌓인다(ui 의 `narrow="stack"`) */
function Group({
  title,
  rows,
  columns,
  channel,
}: {
  title: string;
  rows: OpsRunsRow[];
  columns: ColumnSpec[];
  channel: boolean;
}) {
  return (
    <div className="flex flex-col gap-1">
      <p className="text-xs font-medium text-ui-muted">{title}</p>
      {rows.length === 0 ? (
        <p className="text-sm text-ui-muted">이 기간에 실행이 없습니다</p>
      ) : (
        <Table aria-label={title} narrow="stack">
          <TableHeader>
            <Column isRowHeader>이름</Column>
            {columns.map((c) => (
              <Column key={c.name} align="end">
                {c.name}
              </Column>
            ))}
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <Row key={r.id} id={r.id}>
                <Cell wide>
                  <Name row={r} channel={channel} />
                </Cell>
                {columns.map((c) => (
                  <Cell key={c.name} align="end" nowrap>
                    {c.value(r)}
                  </Cell>
                ))}
              </Row>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

/**
 * 런 표(스펙 7장): 「오늘 / 7일」, 채널별·에이전트별 런·실패·중지·차단. usage 를 믿는 제공자(러너 계획 판정 P8)가 있을 때만 토큰·금액 열 —
 * 아니면 「측정 불가」 한 줄. 열이 있어도 믿는 제공자의 런이 없는 행은 칸마다 「측정 불가」.
 */
export function RunsTable() {
  const [days, setDays] = useState<1 | 7>(1);
  const runs = useOpsRuns(days);
  const data = runs.data;
  // 믿는 제공자가 하나라도 있으면 열을 둔다 — 그 제공자의 런이 없는 행은 「측정 불가」
  const usageTrusted = (data?.usageTrustedPrograms.length ?? 0) > 0;
  const rows = data ? [...data.byChannel, ...data.byAgent] : [];
  const estimated = rows.some((r) => r.costEstimated);
  const columns = usageTrusted ? [...COUNTS, ...USAGE] : COUNTS;
  return (
    <Section title="실행">
      <SegmentedControl
        aria-label="기간"
        size="sm"
        value={days}
        onChange={(d) => setDays(d as 1 | 7)}
        className="self-start"
      >
        <Segment value={1}>오늘</Segment>
        <Segment value={7}>7일</Segment>
      </SegmentedControl>
      {data ? (
        <>
          <Group title="채널별" rows={data.byChannel} columns={columns} channel />
          <Group title="에이전트별" rows={data.byAgent} columns={columns} channel={false} />
          {!usageTrusted && <p className="text-xs text-ui-muted">토큰·금액은 측정 불가</p>}
          {estimated && <p className="text-xs text-ui-muted">‘환산 포함’은 실제 청구액이 아닙니다.</p>}
        </>
      ) : runs.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-sm text-ui-muted">실행 집계를 불러오지 못했습니다</p>
          <Button size="sm" color="neutral" onClick={() => void runs.refetch()}>
            다시 시도
          </Button>
        </div>
      ) : (
        <p role="status" className="text-sm text-ui-muted">
          불러오는 중…
        </p>
      )}
    </Section>
  );
}
