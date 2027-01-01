/**
 * 서버 브리지로의 아웃바운드 Socket.IO 접속. 플러그인은 Gateway 호스트 안에서 돌고, 포트를 열지 않고 서버로 나간다.
 *
 * - URL 은 `<origin>/bridge` — 오리진 + 네임스페이스 `/bridge`. HTTP 경로는 Socket.IO 기본값 `/socket.io/` 다.
 * - 토큰은 handshake `auth.token`.
 * - 연결 → `hello` ack(`BridgeHelloResult`) → ready → 큐 flush. 재연결은 지수 백오프(`bridge-queue.ts`).
 *   flush 중 ack 타임아웃이면 끊고 같은 경로(재연결 → hello → flush)로 head 부터 다시 보낸다 — 서버는 `outboundId` 로 중복을 흡수한다.
 * - 경계 입력(서버가 보낸 이벤트)은 shared Zod 스키마로 파싱한다.
 *
 * `openclaw` 를 import 하지 않는다.
 */
import { PERIOD_UNKNOWN_REASON } from "./outbound";
import {
  type Attachment,
  BRIDGE_PROTOCOL,
  type BRIDGE_SERVER_FEATURES,
  BridgeHelloResult,
  CONTROL_CALL_TIMEOUT_MS,
  ConfigSet,
  ControlResult,
  InboundDeliver,
  OutboundMessage,
  OutboundSurface,
  type OutboundSurfaceResult,
  PluginUpdate,
  type ApiError,
  type BridgeClientToServerEvents,
  type BridgeControlCall,
  type BridgeHello,
  type BridgeServerToClientEvents,
  type ConfigSetResult,
  type ControlUnknownResult,
  type InboundDeliverResult,
  type PluginUpdateResult,
  type RemoteUpdateOutcome,
  type Result,
} from "@dodok/shared";
import { io, type ManagerOptions, type Socket, type SocketOptions } from "socket.io-client";
import { bridgeHttpOrigin, downloadAttachment, uploadAttachment } from "./media-http";

import { DEFAULT_BACKOFF, OutboundQueue, backoffDelayMs, type BackoffOptions } from "./bridge-queue";
import { readGatewayInstall } from "./gateway-install";

/** 20 MiB 를 느린 회선으로도 받을 시간 */
const GRANTED_DOWNLOAD_TIMEOUT_MS = 60_000;

export type BridgeLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

export type BridgeClientHandlers = {
  onInbound: (delivery: InboundDeliver) => Promise<InboundDeliverResult>;
  onConfigSet?: (payload: ConfigSet) => Promise<ConfigSetResult>;
  onAgentsList?: () => Promise<{ agents: Array<{ agentId: string; name?: string }> }>;
  onNotice?: (notice: { reason: "replaced" | "shutdown"; message: string }) => void;
  onReady?: (result: BridgeHelloResult) => void;
  /** 원격 업데이트(원격 업데이트 스펙 U5) — 없으면 ADAPTER_UNAVAILABLE */
  onPluginUpdate?: (payload: PluginUpdate) => Promise<PluginUpdateResult>;
};

export type BridgeClientOptions = {
  url: string;
  token: string;
  /** 함수면 붙을 때마다 새로 만든다 — 그사이 바뀐 lastUpdate 를 싣는다 */
  hello: BridgeHello | (() => BridgeHello);
  handlers: BridgeClientHandlers;
  logger: BridgeLogger;
  ackTimeoutMs?: number;
  maxQueue?: number;
  backoff?: BackoffOptions;
  /** 테스트용 — 기본은 socket.io-client `io()` */
  connectSocket?: (url: string, options: Partial<ManagerOptions & SocketOptions>) => BridgeSocket;
};

export type BridgeClientState = "idle" | "connecting" | "ready" | "stopped";

/** 새 글과 카드 고치기를 한 줄로 세운다 — 끊긴 동안 보낸 카드보다 그 카드의 수정이 먼저 닿지 않게 */
type QueuedOutbound = {
  emit: () => Promise<Result<unknown>>;
  resolve: (value: never) => void;
  reject: (error: Error) => void;
};

type BridgeSocket = Socket<BridgeServerToClientEvents, BridgeClientToServerEvents>;

export class BridgeRequestError extends Error {
  constructor(readonly apiError: ApiError) {
    super(`${apiError.code}: ${apiError.message}`);
  }
}

function validationError(message: string): Result<never> {
  return { ok: false, error: { code: "VALIDATION", message } };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createBridgeClient(opts: BridgeClientOptions) {
  const ackTimeoutMs = opts.ackTimeoutMs ?? 15_000;
  const backoff = opts.backoff ?? DEFAULT_BACKOFF;
  const queue = new OutboundQueue<QueuedOutbound>({ max: opts.maxQueue ?? 200 });
  let state: BridgeClientState = "idle";
  let attempt = 0;
  let features: readonly string[] = [];
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const socket: BridgeSocket = (opts.connectSocket ?? io)(opts.url, {
    autoConnect: false,
    reconnection: false, // 재연결은 아래에서 직접 — 미들웨어 거부(UNAUTHORIZED) 뒤에도 같은 백오프로 다시 시도한다
    transports: ["websocket"],
    auth: { token: opts.token },
  });

  function scheduleReconnect(reason: string): void {
    if (state === "stopped" || retryTimer) return;
    state = "connecting";
    const delay = backoffDelayMs(attempt, backoff);
    attempt += 1;
    opts.logger.warn(`dodok bridge: 재연결 ${delay}ms 후 (시도 ${attempt}, 원인 ${reason})`);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (state !== "stopped") socket.connect();
    }, delay);
  }

  async function emitOutbound(item: QueuedOutbound): Promise<void> {
    const res = await item.emit();
    if (res.ok) item.resolve(res.data as never);
    else item.reject(new BridgeRequestError(res.error));
  }

  /**
   * ack 가 안 온 head(타임아웃·끊김)에서 멈추면 연결을 끊는다. 재시도 경로는 재연결 → hello → flush 하나뿐이라
   * 같은 head 부터 순서대로 다시 나간다. 연결을 살려 두면 이후 전송이 모두 큐에만 쌓여 영구 정지한다.
   */
  async function flushQueue(): Promise<void> {
    try {
      await queue.flush(emitOutbound);
    } catch (error) {
      if (state === "stopped") return;
      opts.logger.warn(
        `dodok bridge: 큐 flush 중단 (${errorMessage(error)}), 남은 ${queue.depth}건 — 끊고 재연결 뒤 다시 보낸다`,
      );
      socket.disconnect(); // 연결돼 있으면 disconnect 핸들러가 재연결을 건다
      scheduleReconnect("flush"); // 이미 끊겨 있었다면 여기서 건다(이미 걸려 있으면 무시)
    }
  }

  /** 연결 전이면 큐에 넣고 ready 뒤에 보낸다. ack 가 오면 resolve */
  function send<T>(emit: () => Promise<Result<T>>): Promise<T> {
    return new Promise((resolve, reject) => {
      const item: QueuedOutbound = { emit, resolve, reject };
      if (state === "ready" && queue.depth === 0) {
        emitOutbound(item).catch(reject);
        return;
      }
      const dropped = queue.push(item);
      dropped?.reject(new Error("dodok bridge: 큐 상한 초과로 버림"));
      reportStatus();
    });
  }

  function reportStatus(): void {
    if (state !== "ready") return;
    socket.emit("status", { gateway: "connected", queueDepth: queue.depth });
  }

  socket.on("connect", () => {
    void (async () => {
      try {
        const install = readGatewayInstall(process.argv[1], process.env);
        const res = (await socket.timeout(ackTimeoutMs).emitWithAck("hello", {
          ...(typeof opts.hello === "function" ? opts.hello() : opts.hello),
          ...(install ? { install } : {}),
        } satisfies BridgeHello)) as Result<BridgeHelloResult>;
        if (!res.ok) throw new BridgeRequestError(res.error);
        const result = BridgeHelloResult.parse(res.data);
        if (result.protocol !== BRIDGE_PROTOCOL) throw new Error(`protocol mismatch ${result.protocol}`);
        state = "ready";
        features = result.features ?? [];
        attempt = 0;
        opts.logger.info(`dodok bridge: ready (server ${result.serverVersion}, protocol ${result.protocol})`);
        opts.handlers.onReady?.(result);
        await flushQueue();
        reportStatus();
      } catch (error) {
        opts.logger.error(`dodok bridge: hello 실패 — ${errorMessage(error)}`);
        socket.disconnect();
        scheduleReconnect("hello");
      }
    })();
  });

  socket.on("connect_error", (error) => {
    scheduleReconnect(`connect_error ${error.message}`);
  });

  socket.on("disconnect", (reason) => {
    if (state === "stopped") return;
    state = "connecting";
    scheduleReconnect(`disconnect ${reason}`);
  });

  socket.on("inbound.deliver", (payload, ack) => {
    const parsed = InboundDeliver.safeParse(payload);
    if (!parsed.success) {
      ack(validationError(parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")));
      return;
    }
    opts.handlers.onInbound(parsed.data).then(
      (data) => ack({ ok: true, data }),
      (error) => ack({ ok: false, error: { code: "INTERNAL", message: errorMessage(error) } }),
    );
  });

  socket.on("config.set", (payload, ack) => {
    const parsed = ConfigSet.safeParse(payload);
    if (!parsed.success) {
      ack(validationError(parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")));
      return;
    }
    if (!opts.handlers.onConfigSet) {
      ack({ ok: false, error: { code: "ADAPTER_UNAVAILABLE", message: "config.set 미지원" } });
      return;
    }
    opts.handlers.onConfigSet(parsed.data).then(
      (data) => ack({ ok: true, data }),
      (error) => ack({ ok: false, error: { code: "INTERNAL", message: errorMessage(error) } }),
    );
  });

  socket.on("agents.list", (_payload, ack) => {
    if (!opts.handlers.onAgentsList) {
      ack({ ok: false, error: { code: "ADAPTER_UNAVAILABLE", message: "agents.list 미지원" } });
      return;
    }
    opts.handlers.onAgentsList().then(
      (data) => ack({ ok: true, data }),
      (error) => ack({ ok: false, error: { code: "INTERNAL", message: errorMessage(error) } }),
    );
  });

  socket.on("plugin.update", (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    const parsed = PluginUpdate.safeParse(payload);
    if (!parsed.success) {
      reply(validationError(parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")));
      return;
    }
    if (!opts.handlers.onPluginUpdate) {
      reply({ ok: false, error: { code: "ADAPTER_UNAVAILABLE", message: "plugin.update 미지원" } });
      return;
    }
    opts.handlers.onPluginUpdate(parsed.data).then(
      (data) => reply({ ok: true, data }),
      (error) => reply({ ok: false, error: { code: "INTERNAL", message: errorMessage(error) } }),
    );
  });

  socket.on("system.notice", (notice) => {
    opts.logger.warn(`dodok bridge: system.notice ${notice.reason} — ${notice.message}`);
    opts.handlers.onNotice?.(notice);
  });

  return {
    get state(): BridgeClientState {
      return state;
    },
    get queueDepth(): number {
      return queue.depth;
    },
    start(): void {
      if (state !== "idle") return;
      state = "connecting";
      socket.connect();
    },
    async stop(): Promise<void> {
      state = "stopped";
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      socket.disconnect();
      for (const item of queue.drain()) item.reject(new Error("dodok bridge: stopped"));
    },
    /** 연결 전이면 큐에 넣고 ready 뒤에 보낸다. ack 가 오면 resolve. `surfaceId` 는 카드를 보냈을 때만 */
    async sendOutbound(message: OutboundMessage): Promise<{ messageId: string; surfaceId?: string }> {
      const payload = OutboundMessage.parse(message);
      return send(async () => {
        // 줄에서 기다리는 사이 서버가 옛 버전으로 바뀔 수 있다 — 넣을 때가 아니라 나갈 때 본다
        if (payload.channelPost?.period && !features.includes("channelPostPeriod"))
          return { ok: false, error: { code: "ADAPTER_UNAVAILABLE", message: PERIOD_UNKNOWN_REASON } };
        return socket.timeout(ackTimeoutMs).emitWithAck("outbound.message", payload);
      });
    },
    /** 보낸 카드를 고친다 — 새 글과 같은 큐를 쓴다 */
    async updateSurface(update: OutboundSurface): Promise<OutboundSurfaceResult> {
      const payload = OutboundSurface.parse(update);
      return send(() => socket.timeout(ackTimeoutMs).emitWithAck("outbound.surface", payload));
    },
    /**
     * 제어 도구 호출(control.call). 큐에 넣지 않는다 — 다시 붙은 연결로 늦게 나가면 끝난 런의 이름으로 불린다. 던지지 않는다.
     * ready 가 아니면 보내지 않고 ADAPTER_UNAVAILABLE(서버에 닿지 않았다), 보낸 뒤 끊김·시간 초과는 unknown(서버가 받았을 수 있다 —
     * shared ControlUnknownResult)
     */
    async sendControl(call: BridgeControlCall): Promise<ControlResult | ControlUnknownResult> {
      if (state !== "ready") {
        return {
          ok: false,
          error: { code: "ADAPTER_UNAVAILABLE", message: "dodok 서버와 연결돼 있지 않아 보내지 않았습니다" },
        };
      }
      let raw: unknown;
      try {
        // 서버는 확인 카드를 기다리는 동안 ack 를 미룬다 — 짧은 ackTimeoutMs 가 아니라 shared CONTROL_CALL_TIMEOUT_MS
        raw = await socket.timeout(CONTROL_CALL_TIMEOUT_MS).emitWithAck("control.call", call);
      } catch {
        return { unknown: true };
      }
      const parsed = ControlResult.safeParse(raw);
      return parsed.success
        ? parsed.data
        : { ok: false, error: { code: "INTERNAL", message: "서버 응답이 계약과 다릅니다" } };
    },
    /** 서버가 hello 결과로 알린 기능인가 — 옛 서버는 아무것도 알리지 않는다 */
    supports(feature: (typeof BRIDGE_SERVER_FEATURES)[number]): boolean {
      return features.includes(feature);
    },
    /** 소켓으로 보내기에 큰 글을 첨부 HTTP 로 올린다. 메시지에 붙이지 않으면 서버가 하루 뒤 지운다 */
    uploadFile(file: {
      conversationId: string;
      bytes: Uint8Array;
      name: string;
      mime?: string;
    }): Promise<Attachment> {
      return uploadAttachment({
        origin: bridgeHttpOrigin(opts.url),
        token: opts.token,
        mime: "text/plain",
        ...file,
      });
    },
    /** 도구 read_attachment 가 허락받은 첨부 하나 */
    downloadGranted(o: {
      id: string;
      grant: string;
      signal?: AbortSignal;
    }): Promise<{ bytes: Buffer; mime: string }> {
      const timeout = AbortSignal.timeout(GRANTED_DOWNLOAD_TIMEOUT_MS);
      return downloadAttachment({
        origin: bridgeHttpOrigin(opts.url),
        token: opts.token,
        id: o.id,
        grant: o.grant,
        signal: o.signal ? AbortSignal.any([o.signal, timeout]) : timeout,
      });
    },
    sendTyping(channelId: string, agentId: string): void {
      if (state === "ready") socket.emit("outbound.typing", { channelId, agentId });
    },
    /** Gateway 가 내려가지 않은 채 실패한 원격 업데이트의 결과 — 붙어 있지 않으면 보내지 않고 false. 옛 서버는 모르는 이벤트라 지나친다 */
    sendUpdateResult(outcome: RemoteUpdateOutcome): boolean {
      if (state !== "ready") return false;
      socket.emit("plugin.update.result", outcome);
      return true;
    },
    reportStatus,
  };
}

export type BridgeClient = ReturnType<typeof createBridgeClient>;
