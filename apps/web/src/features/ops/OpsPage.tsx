import { Button } from "@develma/ui";
import { useCanManage } from "@/api/queries";
import { EventList } from "./EventList";
import { LimitForm } from "./LimitForm";
import { PublicDocumentsForm } from "./PublicDocumentsForm";
import { useOpsStatus } from "./queries";
import { RunsTable } from "./RunsTable";
import { StatusCard } from "./StatusCard";
import { TimeZoneForm } from "./TimeZoneForm";
import { SETTINGS_PAGE } from "@/features/settings-shell/page";

function ManagerContent() {
  const status = useOpsStatus({ poll: true });
  return (
    <>
      {status.data ? (
        <>
          <StatusCard status={status.data} />
          <RunsTable />
          <LimitForm status={status.data} />
          <TimeZoneForm status={status.data} />
          <PublicDocumentsForm status={status.data} />
        </>
      ) : status.isError ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-ui-muted">운영 상태를 불러오지 못했습니다</p>
          <Button size="sm" color="neutral" onClick={() => void status.refetch()}>
            다시 시도
          </Button>
        </div>
      ) : (
        <p role="status" className="text-sm text-ui-muted">
          불러오는 중…
        </p>
      )}
      <EventList gateways={status.data?.gateways} />
    </>
  );
}

/**
 * 운영 화면(스펙 `docs/superpowers/specs/2026-09-25-ops-hardening-design.md` 7장): 상태·런 집계·한도·시간대(자동화 스펙
 * 「워크스페이스 시간대」 절)·최근 사건.
 * admin 이상만 본다(팀 스펙 2장) — 아니면 ops API 를 부르지 않고 「권한이 없습니다」(연결 페이지와 같은 규칙)
 */
export function OpsPage() {
  const manager = useCanManage();
  return (
    <section data-testid="page-operations" className={SETTINGS_PAGE}>
      <header className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <h1 className="text-xl font-semibold">운영</h1>
        </div>
      </header>
      {manager ? (
        <ManagerContent />
      ) : (
        <p className="text-sm text-ui-muted">권한이 없습니다. 관리자만 볼 수 있습니다.</p>
      )}
    </section>
  );
}
