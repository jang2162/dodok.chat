import { describe, expect, it } from "vitest";
import { manualPluginUpdateCommand, OPENCLAW_UPDATE_COMMAND, pluginNpmSpec } from "../src";

// 안내서는 값을 가져올 수 없어 글자를 견준다. 화면·설치 스크립트가 보이는 명령과 어긋나면 사람이 확인되지 않은 순서를 친다
// shared 는 Node 타입이 없다(`types: []`) — node:fs 대신 Vite 의 `?raw` 로 읽는다
const REPO_ROOT = decodeURIComponent(
  (import.meta as ImportMeta & { url: string }).url.replace(/^file:\/\//, ""),
).replace(/packages\/shared\/test\/[^/]+$/, "");
const GUIDE_PATH = `${REPO_ROOT}docs/guides/docker-deploy.md`;
const { default: guide } = (await import(/* @vite-ignore */ `${GUIDE_PATH}?raw`)) as { default: string };

describe("배포 안내서의 OpenClaw 명령", () => {
  it("플러그인을 직접 설치하는 줄이 화면이 보이는 명령과 같다", () => {
    const lines = guide.split("\n").filter((line) => line.includes("plugins install npm:"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const version = /@dodok\/openclaw-plugin@(\S+)/.exec(line)?.[1] ?? "";
      expect(line.trim()).toBe(manualPluginUpdateCommand(pluginNpmSpec(version)));
    }
  });

  it("OpenClaw 를 올리는 명령이 화면이 보이는 명령과 같다", () => {
    const shown = guide.match(/openclaw update[^`\n]*/g) ?? [];
    expect(shown.length).toBeGreaterThan(0);
    for (const command of shown) expect(command).toBe(OPENCLAW_UPDATE_COMMAND);
  });
});
