import { type ClientToServerEvents, type ServerToClientEvents, WIRE_PROTOCOL } from "@dodok/shared";
import { io, type Socket } from "socket.io-client";
import type { DbOrTx } from "../../src/db/client";
import { testEnv } from "./env";

export type WireClient = Socket<ServerToClientEvents, ClientToServerEvents>;
export type WirePayload<E extends keyof ServerToClientEvents> = Parameters<ServerToClientEvents[E]>[0];

/** listen 중인 대상(App 또는 { url })에 소켓을 연다. 자동 재연결 없음 — connect_error 를 직접 볼 때 쓴다. */
export function openWire(
  target: { readonly url: string },
  auth: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): WireClient {
  if (!target.url) throw new Error("listen 중이 아니다 — app.fastify.listen 을 먼저 부른다");
  return io(target.url, {
    auth,
    extraHeaders,
    transports: ["websocket"],
    reconnection: false,
    forceNew: true,
  });
}

/** 브라우저처럼 쿠키로 붙는다 */
export const connectWeb = (
  target: { readonly url: string },
  cookie: string,
  headers: Record<string, string> = { origin: testEnv.PUBLIC_URL! },
): Promise<WireClient> => connected(openWire(target, { protocol: WIRE_PROTOCOL }, { ...headers, cookie }));

function connected(socket: WireClient): Promise<WireClient> {
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", (err) => {
      socket.close();
      reject(err);
    });
  });
}

/** 앱(db 를 가진 대상)에 연 소켓 → 그 앱의 DB — 시나리오 보내기(scenario-steps `sendMessage`)가 보낼 세션을 고른다 */
const socketDbs = new WeakMap<WireClient, DbOrTx>();
export const wireDb = (socket: WireClient): DbOrTx | undefined => socketDbs.get(socket);

/** 세션 토큰·현재 프로토콜로 접속하고 connect 를 기다린다. 닫는 건 호출자 몫. */
export function connectWire(
  target: { readonly url: string; readonly db?: DbOrTx },
  sessionToken: string,
): Promise<WireClient> {
  const socket = openWire(target, { token: sessionToken, protocol: WIRE_PROTOCOL });
  if (target.db) socketDbs.set(socket, target.db);
  return connected(socket);
}

/** pred 를 만족하는 서버 이벤트 하나를 기다린다. */
export function waitFor<E extends keyof ServerToClientEvents>(
  socket: WireClient,
  event: E,
  pred: (payload: WirePayload<E>) => boolean = () => true,
  timeoutMs = 2000,
): Promise<WirePayload<E>> {
  return new Promise((resolve, reject) => {
    const listener = (payload: WirePayload<E>) => {
      if (!pred(payload)) return;
      clearTimeout(timer);
      socket.off(event, listener as never);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      socket.off(event, listener as never);
      reject(new Error(`wire ${event} 타임아웃`));
    }, timeoutMs);
    socket.on(event, listener as never);
  });
}

/** 받은 서버 이벤트를 도착 순서대로 모은다(없음을 단언할 때 — 같은 연결의 ack 왕복 뒤에 본다). */
export function recordEvents(
  socket: WireClient,
  events: (keyof ServerToClientEvents)[],
): { event: keyof ServerToClientEvents; payload: unknown }[] {
  const seen: { event: keyof ServerToClientEvents; payload: unknown }[] = [];
  for (const event of events)
    socket.on(event, ((payload: unknown) => seen.push({ event, payload })) as never);
  return seen;
}

/** 끊긴 소켓을 같은 인증으로 다시 붙이고 connect 를 기다린다. 채널 룸은 끊길 때 사라지므로 구독은 호출자가 다시 한다. */
export function reconnectWire(socket: WireClient): Promise<void> {
  if (socket.connected) return Promise.reject(new Error("이미 연결돼 있다 — disconnect() 를 먼저 부른다"));
  return new Promise((resolve, reject) => {
    const onConnect = () => {
      socket.off("connect_error", onError);
      resolve();
    };
    const onError = (err: Error) => {
      socket.off("connect", onConnect);
      reject(err);
    };
    socket.once("connect", onConnect);
    socket.once("connect_error", onError);
    socket.connect();
  });
}
