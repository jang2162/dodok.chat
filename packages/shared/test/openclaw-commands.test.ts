import { describe, expect, it } from "vitest";
import {
  GATEWAY_START_COMMAND,
  gatewayCommands,
  type GatewayInstall,
  OPENCLAW_UPDATE_COMMAND,
  openclawUpdateHint,
  pluginUpdateScriptCommand,
  updateBlockOf,
} from "../src";

// 안내서는 값을 가져올 수 없어 글자를 견준다. 화면·설치 스크립트가 보이는 명령과 어긋나면 사람이 확인되지 않은 순서를 친다
// shared 는 Node 타입이 없다(`types: []`) — node:fs 대신 Vite 의 `?raw` 로 읽는다
const REPO_ROOT = decodeURIComponent(
  (import.meta as ImportMeta & { url: string }).url.replace(/^file:\/\//, ""),
).replace(/packages\/shared\/test\/[^/]+$/, "");
const read = async (path: string) =>
  ((await import(/* @vite-ignore */ `${REPO_ROOT}${path}?raw`)) as { default: string }).default;
const guide = await read("docs/guides/docker-deploy.md");

describe("Gateway 를 누가 돌리나에 따른 명령", () => {
  const APP = "~/.openclaw/bin/openclaw";
  const line = (cli: string) =>
    `${cli} gateway stop --force; ${cli} plugins install npm:@dodok/openclaw-plugin@0.9.0 --force --accept-capabilities; ${cli} gateway start`;
  it.each<[string, GatewayInstall | undefined, string, string, string | null]>([
    ["앱의 LaunchAgent", { owner: "macos-app" }, `${APP} gateway start`, line(APP), null],
    [
      "앱이 직접",
      { owner: "macos-app", appHosted: true },
      `${APP} gateway start`,
      `${APP} plugins install npm:@dodok/openclaw-plugin@0.9.0 --force --accept-capabilities; ${APP} gateway stop --force`,
      "app",
    ],
    ["npm, Linux", { owner: null }, "openclaw gateway start", line("openclaw"), null],
    [
      "컨테이너",
      { owner: "container-image" },
      "openclaw gateway start",
      "openclaw plugins install npm:@dodok/openclaw-plugin@0.9.0 --force --accept-capabilities",
      "container",
    ],
    [
      "모름(0.8.1 까지)",
      undefined,
      "openclaw gateway start",
      "curl -fsS https://chat.example/api/v1/setup/plugin-install.sh | bash -s update",
      null,
    ],
  ])("%s", (_name, install, start, update, block) => {
    const input = { install, origin: "https://chat.example" };
    expect(gatewayCommands({ ...input, version: "0.9.0" })).toEqual({ start, update });
    expect(gatewayCommands({ ...input, version: null })).toEqual({ start, update: null });
    expect(updateBlockOf(install)).toBe(block);
  });

  it("앱과 컨테이너에는 거절되는 `openclaw update` 를 권하지 않는다. 모르면 앱일 때도 적는다", () => {
    for (const owner of ["macos-app", "desktop-app", "container-image"] as const)
      expect(openclawUpdateHint({ owner })).not.toContain("openclaw update");
    expect(openclawUpdateHint({ owner: "macos-app" })).toContain("Check for Updates");
    expect(openclawUpdateHint({ owner: null })).toContain(OPENCLAW_UPDATE_COMMAND);
    expect(openclawUpdateHint(undefined)).toMatch(/openclaw update --yes.*앱에서 업데이트/);
  });
});

describe("안내서의 OpenClaw 명령", () => {
  it("플러그인을 직접 설치하는 줄이 화면이 보이는 명령과 같고, 낡을 버전을 적지 않는다", () => {
    const lines = guide
      .split("\n")
      .filter((line) => line.startsWith("curl") && line.includes("bash -s update"));
    expect(lines).toEqual([pluginUpdateScriptCommand("https://<도메인>")]);
    expect(guide).not.toMatch(/openclaw-plugin@\d/);
  });

  it.each([
    ["docs/guides/docker-deploy.md", OPENCLAW_UPDATE_COMMAND, /openclaw update[^`\n]*/g],
    ["docs/manual/ko/how-to/connect-openclaw.md", OPENCLAW_UPDATE_COMMAND, /openclaw update[^`\n]*/g],
    ["docs/manual/en/how-to/connect-openclaw.md", OPENCLAW_UPDATE_COMMAND, /openclaw update[^`\n]*/g],
    ["docs/manual/ko/troubleshooting.md", GATEWAY_START_COMMAND, /`openclaw gateway [^`\n]*/g],
    ["docs/manual/en/troubleshooting.md", GATEWAY_START_COMMAND, /`openclaw gateway [^`\n]*/g],
  ])("%s 의 `%s`", async (path, command, pattern) => {
    const shown = (await read(path)).match(pattern) ?? [];
    expect(shown.length).toBeGreaterThan(0);
    for (const text of shown)
      // `openclaw update` 로 깐 것처럼 명령의 이름만 부르는 자리는 견주지 않는다
      if (text !== "openclaw update") expect(text.replace("`", "")).toBe(command);
  });
});
