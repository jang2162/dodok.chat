import { act } from "@testing-library/react";
import { vi } from "vitest";
import type { MachineInfo } from "@/desktop/commands";

export const NEW_APP: MachineInfo = {
  hostname: "mac",
  os: "macos",
  appVersion: "0.3.0-preview.4",
  runnerSupported: true,
  openDocument: true,
  openSettings: true,
  openSignIn: true,
};
/** 브라우저로 로그인하는 길을 모르는 앱 */
export const OLD_APP: MachineInfo = {
  hostname: "mac",
  os: "macos",
  appVersion: "0.2.0",
  runnerSupported: true,
};

/** 화면이 데스크톱 앱 안에 있는 것처럼 — 명령을 적어 두고, 앱이 보내는 이벤트를 흉내 낸다. 모르는 명령은 빈 답이다 */
export function desktopApp(info: MachineInfo, answers: Record<string, () => unknown> = {}) {
  const sent: [string, unknown][] = [];
  const callbacks = new Map<number, (data: unknown) => void>();
  const listening = new Map<string, Set<number>>();
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback(callback: (data: unknown) => void) {
      callbacks.set(callbacks.size + 1, callback);
      return callbacks.size;
    },
    async invoke(cmd: string, args: { event?: string; handler?: number; eventId?: number } = {}) {
      if (cmd === "plugin:event|listen") {
        const ids = listening.get(args.event!) ?? new Set();
        listening.set(args.event!, ids.add(args.handler!));
        return args.handler;
      }
      if (cmd === "plugin:event|unlisten") return void listening.get(args.event!)?.delete(args.eventId!);
      if (cmd === "machine_info") return info;
      sent.push([cmd, args]);
      return answers[cmd]?.() ?? null;
    },
  });
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", { unregisterListener: () => undefined });
  return {
    sent: (cmd: string) => sent.filter(([name]) => name === cmd).map(([, args]) => args),
    emit: (event: string, payload: unknown) =>
      act(async () => {
        for (const id of listening.get(event) ?? []) callbacks.get(id)?.({ payload });
      }),
  };
}
