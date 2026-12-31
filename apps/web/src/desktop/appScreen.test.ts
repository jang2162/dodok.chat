import { act, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 앱에 든 설정 창(apps/desktop/local) — 묶음이 없는 화면이라 진짜 파일을 그대로 읽어 앱의 답을 흉내 낸다. 앱의 답의 모양은
// apps/desktop/src-tauri/src/commands/types.rs `UpdateInfo`

const LOCAL = resolve(import.meta.dirname, "../../../desktop/local");
const HTML = readFileSync(resolve(LOCAL, "index.html"), "utf8");
const [P1, P2] = ["0.3.0-preview.1", "0.3.0-preview.2"];
const LATEST = {
  current: P2,
  latest: P2,
  checkedAt: Date.now(),
  channel: "preview",
  byItself: true,
  downloadsAhead: true,
  checking: false,
  phase: { kind: "latest" } as Record<string, unknown>,
  failure: null as null | { what: string; hint: string },
  previewOnStable: false,
};
type Info = typeof LATEST;

let calls: [string, unknown][] = [];
let tell: (info: Info) => void = () => undefined;
let refuse: string | undefined;

async function open(info: Info) {
  history.replaceState(null, "", "/?settings=1");
  document.body.innerHTML = /<body>([\s\S]*)<script/.exec(HTML)![1]!;
  let heard: (event: unknown) => void = () => undefined;
  tell = (payload) => act(() => heard({ payload }));
  vi.stubGlobal("__TAURI_INTERNALS__", {
    transformCallback: (cb: typeof heard) => ((heard = cb), 1),
    invoke: async (cmd: string, args?: unknown) => {
      if (cmd === "get_settings") return { shortcut: null, defaultShortcut: "Cmd+Shift+D", autostart: true };
      if (cmd === "update_info") return info;
      if (cmd === "get_server" || cmd.startsWith("plugin:event|")) return null;
      calls.push([cmd, args]);
      if (refuse) throw { code: "failed", message: refuse };
      return cmd.startsWith("set_update") ? info : null;
    },
  });
  await import(/* @vite-ignore */ `${pathToFileURL(resolve(LOCAL, "main.js")).href}?${Math.random()}`);
  await waitFor(() => expect(text("update-current")).toBe(info.current));
}
const $ = (id: string) => document.getElementById(id)!;
const text = (id: string) => $(id).textContent;
/** 업데이트 묶음에 보이는 버튼 */
const buttons = () => [...document.querySelectorAll("section.box button")].map((b) => b.textContent);
const shown = () => [text("update-head"), text("update-line"), text("update-hint")];
const click = (id: string) => act(async () => $(id).click());

beforeEach(() => {
  calls = [];
  refuse = undefined;
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  document.body.className = "";
  history.replaceState(null, "", "/");
});

describe("앱 설정 창의 업데이트", () => {
  it("최신일 때", async () => {
    await open(LATEST);
    expect(shown()).toEqual(["최신 버전입니다", "", ""]);
    expect([text("update-latest"), text("update-checked")]).toEqual([
      P2,
      expect.stringMatching(/^오늘 \d\d:\d\d$/),
    ]);
    expect(buttons()).toEqual(["지금 확인", "현재 버전에서 바뀐 점"]);
    await click("update-check");
    expect(calls).toEqual([["update_check_now", undefined]]);
  });

  it("정식 채널에서 시험 버전을 쓰면 까닭을 말하고 채널을 바꾸게 한다", async () => {
    await open({ ...LATEST, current: P1, latest: "0.2.0", channel: "stable", previewOnStable: true });
    expect(text("update-head")).toBe("새 정식 버전이 없습니다");
    expect(text("update-line")).toContain("업데이트 채널을 ‘시험’으로 바꾸세요");
    expect(text("update-latest")).toBe("0.2.0(정식)");
    expect(buttons()).toEqual(["시험 채널로 바꾸기", "지금 확인"]);
    await click("update-to-preview");
    expect(calls).toEqual([["set_update_channel", { channel: "preview" }]]);
  });

  it("새 버전이 있을 때, 받는 중, 받은 뒤 — 앱이 알리는 대로 바뀐다", async () => {
    const found = { ...LATEST, current: P1, phase: { kind: "found", version: P2 } };
    await open(found);
    expect(shown()).toEqual(["새 버전이 있습니다", "", ""]);
    expect(buttons()).toEqual(["다운로드", "지금 확인", "새 버전에서 바뀐 점"]);
    await click("update-download");
    tell({ ...found, checking: true });
    expect(($("update-download") as HTMLButtonElement).disabled).toBe(true);
    expect(text("update-check")).toBe("확인 중…");

    tell({
      ...found,
      phase: { kind: "downloading", version: P2, received: 5_600_000, total: 12_200_000 },
    });
    expect(shown()).toEqual(["새 버전을 다운로드하는 중…", "12.2 MB 중 5.6 MB", ""]);
    expect($("update-progress").hidden).toBe(false);
    expect(buttons()).toEqual(["새 버전에서 바뀐 점"]);

    // 그대로 남는 버튼은 초점을 잃지 않는다
    $("update-notes").focus();
    tell({ ...found, phase: { kind: "ready", version: P2 } });
    expect(document.activeElement).toBe($("update-notes"));
    expect(text("update-head")).toBe("업데이트를 설치할 수 있습니다");
    expect(text("update-line")).toContain("저장하지 않은 것은 사라집니다");
    expect($("update-progress").hidden).toBe(true);
    expect(buttons()).toEqual(["설치하고 다시 시작", "새 버전에서 바뀐 점"]);
    await click("update-install");
    expect(calls.map(([cmd]) => cmd)).toEqual(["update_download", "update_install"]);
  });

  it("확인하지 못했으면 까닭과 할 일, 마지막으로 확인한 때", async () => {
    await open({
      ...LATEST,
      latest: null as unknown as string,
      checkedAt: new Date("2025-12-30T07:52:00").getTime(),
      phase: { kind: "unknown" },
      failure: { what: "업데이트를 확인하지 못했습니다", hint: "네트워크를 확인하고 다시 시도하세요." },
    });
    expect(shown()).toEqual(["업데이트를 확인하지 못했습니다", "", "네트워크를 확인하고 다시 시도하세요."]);
    expect([text("update-latest"), text("update-checked")]).toEqual(["알 수 없음", "2025년 12월 30일 07:52"]);
    expect(buttons()).toEqual(["다시 시도"]);
  });

  it("받거나 설치하지 못했으면 새 버전과 함께 까닭을 보인다", async () => {
    await open({
      ...LATEST,
      phase: { kind: "found", version: P2 },
      failure: { what: "업데이트를 다운로드하지 못했습니다", hint: "잠시 뒤 다시 시도하세요." },
    });
    expect(shown()).toEqual([
      "새 버전이 있습니다",
      "",
      "업데이트를 다운로드하지 못했습니다. 잠시 뒤 다시 시도하세요.",
    ]);
  });

  it("자동 확인이 꺼져 있으면 말한다 — 직접 확인한 뒤에도", async () => {
    const off = { ...LATEST, byItself: false };
    await open({ ...off, phase: { kind: "unknown" } });
    expect(shown()).toEqual(["자동 확인이 꺼져 있습니다", "새 버전이 나와도 알리지 않습니다.", ""]);
    expect(buttons()).toEqual(["지금 확인"]);
    tell(off);
    expect(text("update-head")).toBe("최신 버전입니다");
    expect(text("update-line")).toContain("자동 확인이 꺼져 있어");
  });

  it("채널과 자동 확인은 바꾸는 즉시 저장하고, 저장하지 못하면 앞의 값으로 되돌린다", async () => {
    await open(LATEST);
    const channel = $("update-channel") as HTMLSelectElement;
    const auto = $("update-check-on") as HTMLInputElement;
    channel.value = "stable";
    await act(async () => channel.dispatchEvent(new Event("change")));
    await click("update-check-on");
    expect(calls).toEqual([
      ["set_update_channel", { channel: "stable" }],
      ["set_update_check", { on: false }],
    ]);
    refuse = "설정을 저장하지 못했습니다";
    await click("update-check-on");
    expect(text("update-error")).toBe(refuse);
    await waitFor(() => expect(auto.checked).toBe(true));
  });

  it("「저장」은 일반 설정만 보낸다", async () => {
    await open(LATEST);
    await click("settings-save");
    await waitFor(() => expect(calls).toEqual([["set_settings", { shortcut: null, autostart: true }]]));
  });

  it("Linux 는 미리 받지 않는다고 적는다", async () => {
    await open({ ...LATEST, downloadsAhead: false });
    expect(text("update-check-label")).toBe("자동으로 업데이트 확인");
  });
});
