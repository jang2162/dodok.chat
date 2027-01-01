import type { OpsStatus } from "@dodok/shared";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useAdapterStatus, useRunnerAdapterStatus } from "@/api/queries";
import { formatSize } from "@/features/attachments/format";
import { Section } from "@/features/setup/sections";
import { cn } from "@/lib/utils";
import { useWireStatus } from "@/realtime/wire";
import { OPS_STATUS_POLL_MS } from "./queries";

const WHEN = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short" });

/** 이름·값 한 줄. `problem` 이면 강조한다 — 스크린 리더에는 값 앞의 「문제」로 알린다 */
function Row({ name, problem = false, children }: { name: string; problem?: boolean; children: ReactNode }) {
  return (
    <div
      data-status-row
      data-problem={problem || undefined}
      className={cn(
        "flex flex-wrap gap-x-2 rounded-ui px-2 py-1 text-sm",
        problem && "bg-ui-danger-soft font-medium text-ui-danger-text",
      )}
    >
      <dt className={cn(!problem && "text-ui-muted")}>{name}</dt>
      <dd className="min-w-0 break-words">
        {problem && <span className="sr-only">문제: </span>}
        {children}
      </dd>
    </div>
  );
}

function Disk({ disk }: { disk: OpsStatus["disk"] }) {
  if (disk.level === "unknown") return <>알 수 없음</>;
  const pct = disk.totalBytes > 0 ? Math.round((disk.freeBytes / disk.totalBytes) * 100) : 0;
  return (
    <>
      {formatSize(disk.freeBytes)} 남음 / {formatSize(disk.totalBytes)} ({pct}%)
    </>
  );
}

const SHUTDOWN = (clean: boolean | null) =>
  clean === null ? "알 수 없음" : clean ? "정상" : "비정상 종료. 서버 로그를 확인하세요.";

/**
 * 켜진 Gateway 와 그 가운데 확인할 것 — 끊겼거나, 플러그인이 끊겼거나, 검증하지 않은 버전이다. wire 가 붙어 있으면 어댑터 캐시(REST 로
 * 받고 wire `adapter.status` 가 곧바로 고친다, 배너·연결 점과 같은 출처)의 상태를 본다. 끊김 사건은 60초를 넘겨야 열리므로 그 안의
 * 깜빡임은 이것만 따라간다(브라우저 검증 D1). wire 가 끊겼으면 캐시가 멈춰 있어 운영 상태 응답의 값을 쓴다. 버전은 늘 그 응답에서 본다
 */
function useGateways(status: OpsStatus): { name: string; problem: boolean }[] {
  const { data: adapter } = useAdapterStatus();
  const live = useWireStatus((s) => s.status) === "connected";
  const drift = (id: string) => status.gateways.find((g) => g.id === id)?.gateway.drift ?? false;
  // 캐시에는 OpenClaw 어댑터 상태만 담긴다(handlers.ts) — 그래도 좁혀 읽는다
  const links =
    adapter?.provider === "openclaw" && live
      ? adapter.gateways
      : status.gateways.map((g) => ({
          id: g.id,
          name: g.name,
          enabled: g.enabled,
          gateway: g.gateway.state,
          bridge: g.plugin.state,
        }));
  return links.flatMap((g) =>
    g.enabled && g.gateway !== "disabled"
      ? [{ name: g.name, problem: g.gateway !== "connected" || g.bridge !== "connected" || drift(g.id) }]
      : [],
  );
}

/**
 * 러너 줄의 값(러너 스펙 5장) — 운영 상태 응답에는 러너가 없어 어댑터 목록의 runner 줄을 본다. wire `adapter.status` 가 곧바로
 * 고치고, wire 가 끊긴 동안은 운영 상태와 같은 주기로 다시 받는다. 러너 어댑터가 없는 서버면 null(줄을 그리지 않는다)
 */
function useRunners() {
  const live = useWireStatus((s) => s.status) === "connected";
  return useRunnerAdapterStatus({ poll: live ? undefined : OPS_STATUS_POLL_MS }).data ?? null;
}

/**
 * 상태 카드(스펙 7장): 연결, 디스크 여유, 직전 종료. Gateway 는 한 줄로 줄인다 — 무엇이 왜 그런지는 「연결 상태」(`ConnectionOverview`)
 * 한 곳에만 둔다. 문제가 있는 줄만 강조한다 — 모르는 값(디스크를 못 잼·종료 표지 없음)은 문제로 보지 않는다. Gateway 가 없거나 모두
 * 꺼졌으면 그 줄이 없다. 러너가 덜 붙은 것은 문제로 보지 않는다 — 러너는 사람의 PC 라 꺼져 있을 수 있고, 끊김도 사건으로 남기지 않는다
 */
export function StatusCard({ status }: { status: OpsStatus }) {
  const { disk, server } = status;
  const gateways = useGateways(status);
  const bad = gateways.filter((g) => g.problem).map((g) => `‘${g.name}’`);
  const runners = useRunners();
  return (
    <Section title="상태">
      <dl className="flex flex-col gap-0.5">
        {gateways.length > 0 && (
          <Row name="Gateway" problem={bad.length > 0}>
            {bad.length > 0 ? `${bad.join(", ")} 확인 필요` : `${gateways.length}개 모두 정상`}
            <StatusLink />
          </Row>
        )}
        {runners && (
          <Row name="러너">
            {runners.connected}대 연결됨 / 토큰 {runners.tokens}개
          </Row>
        )}
        <Row name="디스크 여유" problem={disk.level === "warn" || disk.level === "error"}>
          <Disk disk={disk} />
        </Row>
        <Row name="이전 종료" problem={server.previousClean === false}>
          {SHUTDOWN(server.previousClean)}
        </Row>
        <Row name="서버">
          {server.version} · {WHEN.format(new Date(server.startedAt))}부터 가동
        </Row>
        <Row name="DB">{formatSize(status.db.bytes)}</Row>
        {status.oldData && (
          <Row name="이전 버전의 데이터">
            {formatSize(status.oldData.bytes)} 남음. 서버에서{" "}
            <code className="font-mono text-[0.92em] whitespace-nowrap">dodok-server old-data check</code>로
            확인하세요.
          </Row>
        )}
      </dl>
    </Section>
  );
}

const StatusLink = () => (
  <>
    {" "}
    <Link to="/settings/connection" className="whitespace-nowrap underline underline-offset-4">
      연결 상태 보기
    </Link>
  </>
);
