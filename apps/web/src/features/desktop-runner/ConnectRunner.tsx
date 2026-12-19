import type { IssueRunnerTokenResult, RunnerTokenRecord } from "@dodok/shared";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { CheckIcon, CircleAlertIcon, LaptopIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/api/http";
import { qk, useMe } from "@/api/queries";
import { useConnections } from "@/features/connections/context";
import { DetailCard, StatusChip } from "@/features/connections/DetailCard";
import { DetailHeader } from "@/features/connections/DetailHeader";
import { useRunners } from "@/features/runners/queries";
import { useRunnerTokens } from "@/features/setup/queries";
import { CopyBlock } from "@/features/setup/sections";
import { desktopInvoke } from "@/desktop/bridge";
import { type ConnectResult, isDesktopError, type RunnerCheck } from "@/desktop/commands";
import { Button } from "@/ui/button";
import {
  canConnect,
  checkLines,
  newRunnerConfigPath,
  REVOKED_TOKEN,
  tokenRevoked,
  toolsReady,
} from "./checkLines";
import { markFirstRunOffered, useMachineInfo } from "./firstRun";

/** 서버에 「연결됨」이 될 때까지 토큰 목록을 다시 받는 간격·상한(데스크톱 계획 Task 8) */
export const CONNECTED_POLL_MS = 2_000;
export const CONNECTED_TIMEOUT_MS = 60_000;

const STEP_LABEL: Record<ConnectResult["steps"][number]["name"], string> = {
  install: "러너 설치",
  token: "토큰 저장",
  setup: "설정 쓰기",
  service: "서비스 등록",
};

/** 명령·API 의 거절을 사람이 읽을 한 줄로 */
function reason(e: unknown): string {
  if (isDesktopError(e)) return e.message;
  if (e instanceof Error) return e.message;
  return "알 수 없는 오류가 났습니다";
}

/** 러너 출력의 마지막 줄 — 실패 단계는 이 한 줄만 보이고 나머지는 「로그 보기」로 */
const lastLine = (output: string): string =>
  output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1) ?? "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 「이 컴퓨터를 러너로 연결」(데스크톱 스펙 6.2·6.4) — 데스크톱 앱 안에서만 열리는 연결 탭 상세. 점검 줄(Node·npm·claude·기존 러너) →
 * 모두 통과면 「연결」 한 번(토큰 발급 → 앱이 설치·설정·서비스 등록) → 서버에 「연결됨」이면 그 러너 상세로. 이 컴퓨터의 기존 러너는
 * 덮지 않는다: 이 서버의 것이면 토큰을 새로 받지 않고, 다른 서버의 것이면 다른 설정 경로로 새로 만든다
 */
export function ConnectRunner() {
  const machine = useMachineInfo();
  const navigate = useNavigate();
  const meId = useMe().data?.user.id;
  const later = () => {
    if (meId) markFirstRunOffered(localStorage, meId);
    void navigate({ to: "/" });
  };
  return (
    <article aria-label="이 컴퓨터를 러너로 연결" className="flex flex-col gap-4">
      <DetailHeader
        icon={<LaptopIcon />}
        title="이 컴퓨터를 러너로 연결"
        facts={[machine.info?.hostname]}
        actions={
          <Button type="button" variant="ghost" size="sm" onClick={later}>
            나중에
          </Button>
        }
      />
      <div className="flex flex-col gap-1 text-sm">
        <p className="text-muted-foreground">이 컴퓨터를 에이전트의 작업 자리로 붙입니다 — 터미널 없이.</p>
        <details aria-label="이 컴퓨터를 러너로 연결 도움말" className="text-muted-foreground">
          <summary className="w-fit cursor-pointer text-primary-ink underline-offset-4 hover:underline">
            ?
          </summary>
          <ol className="mt-1 list-decimal pl-5">
            <li>필요하면 이 컴퓨터의 npm 으로 러너(@dodok/runner)를 설치합니다.</li>
            <li>이 서버에서 러너 토큰을 발급합니다 — 라벨은 이 컴퓨터 이름, 주인은 나.</li>
            <li>러너 설정을 쓰고 OS 서비스로 등록합니다 — 앱을 꺼도 러너는 돕니다.</li>
            <li>이 컴퓨터에 이미 있는 러너 설정은 덮지 않습니다.</li>
          </ol>
        </details>
      </div>
      {machine.info === undefined ? (
        <p className="text-sm text-muted-foreground">
          {machine.failed ? "이 컴퓨터 정보를 받지 못했습니다 — 앱을 다시 띄워 보세요" : "확인 중…"}
        </p>
      ) : machine.info.runnerSupported ? (
        <RunnerSetup hostname={machine.info.hostname} />
      ) : (
        <DetailCard title="이 컴퓨터">
          <p className="text-sm text-muted-foreground opacity-60">Windows 지원 예정</p>
          <p className="text-sm text-muted-foreground">
            다른 컴퓨터는 「＋ 연결 추가」 → 러너로 토큰을 발급해 붙입니다.
          </p>
        </DetailCard>
      )}
    </article>
  );
}

type Phase =
  | { kind: "idle" }
  | { kind: "issuing" }
  | { kind: "connecting" }
  | { kind: "waiting" }
  | { kind: "timeout" }
  | { kind: "failed"; message: string; logs: boolean };

function RunnerSetup({ hostname }: { hostname: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { focusDetail } = useConnections();
  const runners = useRunners();
  const latestVersion = runners.data?.find((r) => r.latestVersion)?.latestVersion ?? undefined;
  /** 설정 경로 — 없으면 앱의 기본 자리(~/.dodok-runner/config.json). 「새 러너 만들기」가 바꾼다 */
  const [configPath, setConfigPath] = useState<string>();
  const [check, setCheck] = useState<RunnerCheck>();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string>();
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [result, setResult] = useState<ConnectResult>();
  const seq = useRef(0);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const runCheck = useCallback(async () => {
    const mine = ++seq.current;
    setChecking(true);
    setCheckError(undefined);
    try {
      const next = await desktopInvoke("runner_check", configPath ? { configPath } : {});
      if (mine === seq.current && live.current) setCheck(next);
    } catch (e) {
      if (mine === seq.current && live.current) setCheckError(reason(e));
    } finally {
      if (mine === seq.current && live.current) setChecking(false);
    }
  }, [configPath]);

  useEffect(() => {
    void runCheck();
  }, [runCheck]);

  const busy = phase.kind === "issuing" || phase.kind === "connecting" || phase.kind === "waiting";

  /** 서버의 토큰 목록이 그 러너를 「연결됨」으로 볼 때까지 — 처음은 곧바로, 그 뒤 2초마다 60초까지 */
  async function waitConnected(tokenId: string): Promise<boolean> {
    const deadline = Date.now() + CONNECTED_TIMEOUT_MS;
    while (live.current) {
      const tokens = await api<{ tokens: RunnerTokenRecord[] }>("GET", "/setup/runner-tokens").then(
        (r) => r.tokens,
        () => undefined,
      );
      if (tokens) qc.setQueryData(qk.runnerTokens, tokens);
      if (tokens?.some((t) => t.id === tokenId && t.connected)) return true;
      if (Date.now() + CONNECTED_POLL_MS > deadline) return false;
      await sleep(CONNECTED_POLL_MS);
    }
    return false;
  }

  /**
   * 러너가 이 토큰으로 한 번도 붙지 않았다(명령이 거절했거나 설치·토큰·설정 단계에서 멈춤) — 폐기한다. 두면 다시 누를 때마다 같은 라벨의
   * 러너 행이 하나씩 는다. 실패해도 연결 실패 문구가 먼저다(조용히 넘긴다)
   */
  async function discard(tokenId: string) {
    await api<void>("DELETE", `/setup/runner-tokens/${tokenId}`).catch(() => undefined);
    void qc.invalidateQueries({ queryKey: qk.runnerTokens });
    void qc.invalidateQueries({ queryKey: qk.connections });
    void qc.invalidateQueries({ queryKey: qk.runners() });
  }

  /** `replace` — 이 서버의 설정인데 토큰이 폐기된 컴퓨터를 새 토큰으로 다시 연결할 때만(그 설정을 러너가 고쳐 쓴다) */
  async function connect(target: RunnerCheck, replace = false) {
    setResult(undefined);
    setPhase({ kind: "issuing" });
    // 원문은 이 함수의 지역 값으로만 — 상태·쿼리 캐시에 두지 않는다(앱 명령으로 넘기고 버린다)
    let issued: IssueRunnerTokenResult;
    try {
      const label = hostname.trim().slice(0, 60) || "this-computer";
      issued = await api<IssueRunnerTokenResult>("POST", "/setup/runner-tokens", { label });
    } catch (e) {
      setPhase({ kind: "failed", message: reason(e), logs: false });
      return;
    }
    void qc.invalidateQueries({ queryKey: qk.runnerTokens });
    void qc.invalidateQueries({ queryKey: qk.connections });
    void qc.invalidateQueries({ queryKey: qk.runners() });
    setPhase({ kind: "connecting" });
    let connected: ConnectResult;
    try {
      connected = await desktopInvoke("runner_connect", {
        token: issued.token,
        configPath: target.config.path,
        ...(latestVersion ? { version: latestVersion } : {}),
        ...(replace ? { replace: true } : {}),
      });
    } catch (e) {
      void discard(issued.record.id);
      if (live.current) setPhase({ kind: "failed", message: reason(e), logs: false });
      return;
    }
    const failed = connected.steps.find((s) => !s.ok);
    // 서비스 단계까지 왔으면 설정·토큰 파일은 이미 그 토큰을 쓴다 — 두고 「서비스로 등록」으로 잇는다
    if (failed && failed.name !== "service") void discard(issued.record.id);
    if (!live.current) return;
    setResult(connected);
    if (failed) {
      setPhase({ kind: "failed", message: lastLine(failed.output), logs: failed.name === "service" });
      // 앞 단계가 설정을 썼을 수 있다 — 다시 재서 「연결」(새 토큰) 대신 지금 상태의 길(서비스로 등록 등)을 보인다
      void runCheck();
      return;
    }
    setPhase({ kind: "waiting" });
    if (!(await waitConnected(issued.record.id))) {
      if (live.current) {
        setPhase({ kind: "timeout" });
        void runCheck();
      }
      return;
    }
    void qc.invalidateQueries({ queryKey: qk.connections });
    void qc.invalidateQueries({ queryKey: qk.runners() });
    focusDetail.current = true;
    void navigate({ to: "/settings/connection/runner/$runnerId", params: { runnerId: issued.record.id } });
  }

  const lines = check ? checkLines(check) : [];
  return (
    <>
      <DetailCard
        title="점검"
        action={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={checking || busy}
            onClick={() => void runCheck()}
          >
            <RefreshCwIcon />
            다시 점검
          </Button>
        }
      >
        {checking && !check && <p className="text-sm text-muted-foreground">점검 중…</p>}
        {checkError && (
          <p role="alert" className="text-sm text-destructive">
            {checkError}
          </p>
        )}
        {check && (
          <ul aria-busy={checking} className="flex flex-col gap-2 text-sm">
            {lines.map((line) => (
              <li key={line.key} className="flex items-start gap-2">
                {line.ok ? (
                  <CheckIcon aria-label="통과" className="mt-0.5 size-4 shrink-0 text-success" />
                ) : (
                  <CircleAlertIcon aria-label="모자람" className="mt-0.5 size-4 shrink-0 text-warning" />
                )}
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <span className="break-all">{line.text}</span>
                  {line.command && <CopyBlock text={line.command} label={`${line.command} 복사`} />}
                  {line.key === "node" && !line.ok && (
                    <a
                      href="https://nodejs.org/ko/download"
                      target="_blank"
                      rel="noreferrer"
                      className="w-fit text-primary-ink underline-offset-4 hover:underline"
                    >
                      Node 설치 안내
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </DetailCard>
      {check && (
        <ConfigCard
          check={check}
          hostname={hostname}
          configPath={configPath}
          busy={busy || checking}
          versionKnown={!runners.isPending}
          onConnect={() => void connect(check)}
          onReconnect={() => void connect(check, true)}
          onNewRunner={() => setConfigPath(newRunnerConfigPath(hostname))}
          onService={(state) => {
            // 등록 전에 나간 점검은 등록 전 상태를 들고 온다 — 늦게 와서 이 결과를 덮지 않게 버린다
            seq.current += 1;
            setChecking(false);
            setCheck({ ...check, config: { ...check.config, service: state } });
          }}
        />
      )}
      {(phase.kind !== "idle" || result) && (
        <DetailCard title="진행">
          <Progress
            phase={phase}
            result={result}
            configPath={result?.configPath ?? check?.config.path ?? ""}
          />
        </DetailCard>
      )}
    </>
  );
}

function ConfigCard({
  check,
  hostname,
  configPath,
  busy,
  versionKnown,
  onConnect,
  onReconnect,
  onNewRunner,
  onService,
}: {
  check: RunnerCheck;
  hostname: string;
  configPath: string | undefined;
  busy: boolean;
  versionKnown: boolean;
  onConnect: () => void;
  onReconnect: () => void;
  onNewRunner: () => void;
  onService: (state: RunnerCheck["config"]["service"]) => void;
}) {
  const { config } = check;
  // 그 설정으로는 러너가 붙지 못한다 — 「이미 연결돼 있어요」·폐기된 토큰으로 「서비스로 등록」 대신 새 토큰으로 다시 연결
  if (tokenRevoked(check))
    return (
      <DetailCard title="이 컴퓨터의 러너">
        <p className="text-sm">{REVOKED_TOKEN}</p>
        <p className="text-sm text-muted-foreground">
          새 토큰을 발급해 이 설정({config.path})에 다시 연결합니다 — 이 컴퓨터의 천장 같은 설정은 러너가
          그대로 둡니다.
        </p>
        <Button
          type="button"
          className="self-start"
          disabled={!toolsReady(check) || busy || !versionKnown}
          onClick={onReconnect}
        >
          다시 연결
        </Button>
      </DetailCard>
    );
  if (config.state === "same_server")
    return config.service === "not_registered" ? (
      <RegisterService check={check} onService={onService} />
    ) : (
      <AlreadyConnected check={check} />
    );
  if (config.state === "other_server") {
    const next = newRunnerConfigPath(hostname);
    return (
      <DetailCard title="이 컴퓨터의 러너">
        <p className="text-sm">
          {`이 컴퓨터의 기본 러너는 다른 서버(${config.serverUrl ?? "주소 모름"})에 붙어 있어요`}
        </p>
        {configPath !== next && (
          <>
            <p className="text-sm text-muted-foreground">
              그 러너는 그대로 두고 다른 설정 경로({next})로 이 서버의 러너를 새로 만듭니다.
            </p>
            <Button
              type="button"
              variant="outline"
              className="self-start"
              disabled={busy}
              onClick={onNewRunner}
            >
              새 러너 만들기
            </Button>
          </>
        )}
      </DetailCard>
    );
  }
  // 읽을 수 없는 설정은 점검 줄이 이유를 보인다 — 덮지 않으므로 여기서 할 수 있는 것이 없다
  if (config.state === "unreadable") return null;
  return (
    <DetailCard title="연결">
      <p className="text-sm font-medium">
        이 러너의 에이전트는 「실행 설정」의 루트 안 파일을 읽고 고칩니다 — 루트는 좁게 정하세요.
      </p>
      <Button
        type="button"
        className="self-start"
        disabled={!canConnect(check) || busy || !versionKnown}
        onClick={onConnect}
      >
        연결
      </Button>
    </DetailCard>
  );
}

function Progress({
  phase,
  result,
  configPath,
}: {
  phase: Phase;
  result: ConnectResult | undefined;
  configPath: string;
}) {
  return (
    <div aria-live="polite" className="flex flex-col gap-2 text-sm">
      {phase.kind === "issuing" && <p className="text-muted-foreground">토큰을 발급하는 중…</p>}
      {phase.kind === "connecting" && (
        <p className="text-muted-foreground">러너를 설치하고 설정·서비스를 등록하는 중…</p>
      )}
      {result && (
        <ul className="flex flex-col gap-1">
          {result.steps.map((s) => (
            <li key={s.name} className="flex items-center gap-2">
              {s.ok ? (
                <CheckIcon aria-label="완료" className="size-4 text-success" />
              ) : (
                <CircleAlertIcon aria-label="실패" className="size-4 text-destructive" />
              )}
              {STEP_LABEL[s.name]}
            </li>
          ))}
        </ul>
      )}
      {phase.kind === "waiting" && <p className="text-muted-foreground">서버에 연결되기를 기다리는 중…</p>}
      {phase.kind === "timeout" && (
        <>
          <p role="alert" className="text-destructive">
            60초 안에 서버에 붙지 않았어요 — 로그를 확인하세요
          </p>
          <ServiceLogs configPath={configPath} />
        </>
      )}
      {phase.kind === "failed" && (
        <>
          <p role="alert" className="break-words text-destructive">
            {phase.message}
          </p>
          {phase.logs && <ServiceLogs configPath={configPath} />}
        </>
      )}
    </div>
  );
}

/** 「로그 보기」 — `runner_service logs` 의 출력(러너가 실패하면 그 문구) */
function ServiceLogs({ configPath }: { configPath: string }) {
  const [out, setOut] = useState<{ error: boolean; text: string }>();
  const [loading, setLoading] = useState(false);
  async function load() {
    setLoading(true);
    try {
      const r = await desktopInvoke("runner_service", { action: "logs", configPath });
      setOut({ error: false, text: r.output || "로그가 비어 있습니다" });
    } catch (e) {
      setOut({ error: true, text: reason(e) });
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="flex flex-col gap-1.5">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="self-start"
        disabled={loading}
        onClick={() => void load()}
      >
        로그 보기
      </Button>
      {out && (
        <pre
          className={`max-h-64 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap ${
            out.error ? "text-destructive" : ""
          }`}
        >
          {out.text}
        </pre>
      )}
    </div>
  );
}

/** 이 서버의 러너가 서비스로 돈다 — 새 토큰을 발급하지 않는다(데스크톱 스펙 6.4.3) */
function AlreadyConnected({ check }: { check: RunnerCheck }) {
  const { config } = check;
  const tokens = useRunnerTokens();
  const token = config.tokenId ? tokens.data?.find((t) => t.id === config.tokenId) : undefined;
  const [out, setOut] = useState<{ error: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  async function restart() {
    setBusy(true);
    try {
      const r = await desktopInvoke("runner_service", { action: "restart", configPath: config.path });
      setOut({ error: false, text: r.output || "다시 시작했습니다" });
    } catch (e) {
      setOut({ error: true, text: reason(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <DetailCard title="이 컴퓨터의 러너">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>이미 연결돼 있어요</span>
        {token && (
          <StatusChip
            tone={token.connected ? "success" : "warning"}
            label={token.connected ? "연결됨" : "끊김"}
          />
        )}
        {config.service === "stopped" && <StatusChip tone="warning" label="서비스 멈춤" />}
      </div>
      {config.tokenId && (
        <Link
          to="/settings/connection/runner/$runnerId"
          params={{ runnerId: config.tokenId }}
          className="w-fit text-sm text-primary-ink underline-offset-4 hover:underline"
        >
          러너 보기
        </Link>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void restart()}>
          다시 시작
        </Button>
      </div>
      <ServiceLogs configPath={config.path} />
      {out && (
        <p
          role={out.error ? "alert" : undefined}
          className={out.error ? "text-sm text-destructive" : "text-sm"}
        >
          {lastLine(out.text)}
        </p>
      )}
    </DetailCard>
  );
}

/** 이 서버의 러너 설정은 있는데 서비스가 없다(터미널로 띄워 쓰는 러너) — 그 설정 그대로 서비스로 등록한다. 토큰 발급 없음 */
function RegisterService({
  check,
  onService,
}: {
  check: RunnerCheck;
  onService: (state: RunnerCheck["config"]["service"]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function register() {
    setBusy(true);
    setError(undefined);
    try {
      const r = await desktopInvoke("runner_service", { action: "install", configPath: check.config.path });
      onService(r.state);
    } catch (e) {
      setError(reason(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <DetailCard title="이 컴퓨터의 러너">
      <p className="text-sm">이 서버의 러너 설정이 있지만 서비스로 등록돼 있지 않아요</p>
      <p className="text-sm font-medium">
        터미널에서 띄운 러너가 있으면 먼저 끄세요 — 같은 토큰으로 둘이 돌면 서로 밀어냅니다.
      </p>
      <Button type="button" className="self-start" disabled={busy} onClick={() => void register()}>
        서비스로 등록
      </Button>
      {error && (
        <p role="alert" className="text-sm break-words text-destructive">
          {lastLine(error)}
        </p>
      )}
    </DetailCard>
  );
}
