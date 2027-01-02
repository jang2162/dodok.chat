/**
 * 데스크톱 앱 명령 계약(데스크톱 계획 「앱 명령 계약」) — 웹 쪽 정본. Rust 는 `apps/desktop/src-tauri/src/commands/types.rs` 에 같은 모양
 * (camelCase)이 있다. 명령 이름과 인자는 아래 `DesktopCommands` 가 정본이다
 */

export type DesktopOs = "macos" | "windows" | "linux";

export type MachineInfo = {
  hostname: string;
  os: DesktopOs;
  appVersion: string;
  runnerSupported: boolean;
  /** `open_document` 를 아는 앱인가 — 옛 앱은 이 칸이 없다 */
  openDocument?: boolean;
  /** `open_app_settings` 를 아는 앱인가 — 옛 앱은 이 칸이 없다 */
  openSettings?: boolean;
  /** `open_sign_in`·`open_security` 를 알고 `dodok://sign-in` 링크를 넘겨주는 앱인가 — 옛 앱은 이 칸이 없다 */
  openSignIn?: boolean;
};

/** 앱의 새 버전. ready 는 받아서 서명까지 확인했다 — 그때만 `update_ask` 가 물어본다 */
export type UpdateState = { version: string; ready: boolean };

export type ServiceState = "running" | "stopped" | "not_registered" | "unsupported";

export type RunnerCheck = {
  pathSource: "login_interactive" | "login" | "known_dirs";
  node: { status: "ok" | "missing" | "too_old"; path?: string; version?: string };
  npm: { status: "ok" | "needs_admin" | "missing"; prefix?: string; runnerVersion?: string };
  claude: { status: "installed" | "bundled_only"; path?: string; version?: string; loggedIn: boolean };
  config: {
    /** 펼친 절대 경로 — 같은 값을 `configPath` 로 다시 넘긴다 */
    path: string;
    state: "absent" | "same_server" | "other_server" | "unreadable";
    /** 파일 원문 그대로(정규화하지 않음) */
    serverUrl?: string;
    reason?: string;
    tokenId?: string;
    tokenLabel?: string;
    /**
     * 이 서버의 설정일 때만 — 서버가 그 토큰을 아는가. revoked 는 서버가 토큰을 거절했거나(폐기·다른 서버의 것) 토큰 파일이 없음,
     * unknown 은 서버가 답하지 않음(꺼짐·레이트리밋 — 토큰은 멀쩡할 수 있다)
     */
    tokenStatus?: "ok" | "revoked" | "unknown";
    service: ServiceState;
  };
};

export type ConnectStep = { name: "install" | "token" | "setup" | "service"; ok: boolean; output: string };
export type ConnectResult = { configPath: string; steps: ConnectStep[] };
export type ServiceResult = { state: ServiceState; output: string };

/** 명령 이름 → 인자·결과. 인자 키는 Tauri 가 Rust 의 snake_case 매개변수로 옮긴다 */
export type DesktopCommands = {
  machine_info: { args: undefined; result: MachineInfo };
  runner_check: { args: { configPath?: string }; result: RunnerCheck };
  runner_connect: {
    args: { token: string; configPath?: string; version?: string; replace?: boolean };
    result: ConnectResult;
  };
  /** install 은 이미 있는 설정으로 서비스만 등록한다(토큰 발급 없음) */
  runner_service: {
    args: { action: "status" | "install" | "restart" | "logs"; configPath?: string };
    result: ServiceResult;
  };
  /** 0 이면 지운다, 99 초과는 99. 정수만 */
  set_badge: { args: { count: number }; result: void };
  /** url 이 같은 출처 상대 경로가 아니면 누를 때 창만 연다. tag 는 데스크톱에서 쓰지 않는다 */
  notify: { args: { title: string; body: string; url: string; tag: string }; result: void };
  /** 이 서버의 문서를 시스템 브라우저로 연다. 주소가 아니라 문서 id 를 주고, 주소는 앱이 짓는다 */
  open_document: { args: { id: string; version?: number }; result: void };
  /** 패스키로 확인하는 화면을 시스템 브라우저로 연다. 서버가 만든 요청만 주고, 주소는 앱이 저장된 서버로 짓는다 */
  open_sign_in: { args: { request: string }; result: void };
  /** 이 서버의 보안 설정을 시스템 브라우저로 연다. 패스키는 거기서만 등록한다 */
  open_security: { args: undefined; result: void };
  /** 옛 앱은 이 둘을 모른다(거절) */
  update_state: { args: undefined; result: UpdateState | null };
  /** 앱의 확인 창을 열어 달라고 한다. 버전도 주소도 넘기지 않고, 설치는 그 창에서 사람이 정한다. 답은 창이 열려 있는가뿐이다 */
  update_ask: { args: undefined; result: boolean };
  /** 앱 설정 창을 연다. 확인도 설치도 설정도 하지 않는다. 답은 열었는가다 — 창이 앞에 있지 않거나 방금 열고 닫았으면 열지 않는다 */
  open_app_settings: { args: undefined; result: boolean };
  tray_update: { args: { unread: number; runner: ServiceState | null }; result: void };
};

export type DesktopCommand = keyof DesktopCommands;

/** 명령이 거절할 때의 모양(promise reject) */
export type DesktopErrorCode = "unsupported" | "origin_mismatch" | "invalid_input" | "failed";
export type DesktopError = { code: DesktopErrorCode; message: string };

export function isDesktopError(e: unknown): e is DesktopError {
  return (
    typeof e === "object" &&
    e !== null &&
    typeof (e as { code?: unknown }).code === "string" &&
    typeof (e as { message?: unknown }).message === "string"
  );
}

/** 네이티브 → 웹 이벤트 */
export const DESKTOP_EVENT = {
  /** 트레이 「러너 연결…」 — 페이로드 null */
  openRunnerConnect: "desktop://open-runner-connect",
  /** 알림 누르기 — 페이로드 `{ url }` */
  navigate: "desktop://navigate",
  /** 앱의 새 버전이 바뀌었다 — 페이로드 `UpdateState` 나 null */
  updateChanged: "desktop://update-changed",
  /** 브라우저에서 패스키로 확인하고 돌아왔다 — 페이로드 `{ request, code }`. 이 서버의 링크만 온다 */
  signInReturned: "desktop://sign-in-returned",
} as const;
