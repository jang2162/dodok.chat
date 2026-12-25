import type { AdapterStatus, GatewayLinkState } from "@dodok/shared";
import type { AgentAdapter } from "../../adapters/types";
import type { Logger } from "../../logger";
import type { ServerBus } from "../../realtime/bus";

/** Gateway 가 이만큼 reconnecting 이면 운영자에게 알린다 — 토큰 불일치처럼 스스로 풀리지 않는 실패(sc-t11 걱정 2) */
export const GATEWAY_RECONNECTING_NOTICE_MS = 60_000;

/**
 * 어댑터 status 이벤트로 Gateway 마다 상태를 본다. 한 Gateway 의 reconnecting 이 delayMs 동안 이어지면 그 Gateway 이름을 넣은
 * system.notice warn 을 한 번 보낸다(멀티 Gateway 스펙 「운영」 절). reconnecting 을 벗어나면 다시 잰다. 꺼진·지운 Gateway 는 재지 않는다.
 * 타이머는 unref — 프로세스를 붙잡지 않는다.
 */
export function watchGatewayReconnecting(
  adapter: Pick<AgentAdapter, "status" | "onEvent">,
  bus: ServerBus,
  logger: Pick<Logger, "warn">,
  delayMs = GATEWAY_RECONNECTING_NOTICE_MS,
): { close(): void } {
  type Watched = { name: string; state: GatewayLinkState; timer?: ReturnType<typeof setTimeout> };
  const watched = new Map<string, Watched>();
  const observe = (status: AdapterStatus) => {
    // Gateway 는 OpenClaw 어댑터에만 있다
    if (status.provider !== "openclaw") return;
    const listed = new Set<string>();
    for (const entry of status.gateways) {
      listed.add(entry.id);
      const w = watched.get(entry.id) ?? { name: entry.name, state: entry.gateway };
      const changed = !watched.has(entry.id) || w.state !== entry.gateway;
      watched.set(entry.id, w);
      w.name = entry.name;
      if (!changed) continue;
      w.state = entry.gateway;
      clearTimeout(w.timer);
      w.timer = undefined;
      if (entry.gateway !== "reconnecting") continue;
      w.timer = setTimeout(() => {
        w.timer = undefined;
        logger.warn({ delayMs, gatewayId: entry.id }, "gateway still reconnecting");
        void bus.emit("system.notice", {
          level: "warn",
          message: `OpenClaw Gateway 「${w.name}」에 연결하지 못하고 있습니다`,
        });
      }, delayMs);
      w.timer.unref();
    }
    for (const [id, w] of watched) {
      if (listed.has(id)) continue;
      clearTimeout(w.timer);
      watched.delete(id);
    }
  };
  const off = adapter.onEvent((e) => {
    if (e.kind === "status") observe(e.status);
  });
  observe(adapter.status());
  return {
    close() {
      off();
      for (const w of watched.values()) clearTimeout(w.timer);
      watched.clear();
    },
  };
}
