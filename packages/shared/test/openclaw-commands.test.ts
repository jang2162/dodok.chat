import { describe, expect, it } from "vitest";
import {
  GATEWAY_START_COMMAND,
  manualPluginUpdateCommand,
  OPENCLAW_UPDATE_COMMAND,
  pluginNpmSpec,
} from "../src";

// 안내서는 값을 가져올 수 없어 글자를 견준다. 화면·설치 스크립트가 보이는 명령과 어긋나면 사람이 확인되지 않은 순서를 친다
// shared 는 Node 타입이 없다(`types: []`) — node:fs 대신 Vite 의 `?raw` 로 읽는다
const REPO_ROOT = decodeURIComponent(
  (import.meta as ImportMeta & { url: string }).url.replace(/^file:\/\//, ""),
).replace(/packages\/shared\/test\/[^/]+$/, "");
const read = async (path: string) =>
  ((await import(/* @vite-ignore */ `${REPO_ROOT}${path}?raw`)) as { default: string }).default;
const guide = await read("docs/guides/docker-deploy.md");

describe("안내서의 OpenClaw 명령", () => {
  it("플러그인을 직접 설치하는 줄이 화면이 보이는 명령과 같다", () => {
    const lines = guide.split("\n").filter((line) => line.includes("plugins install npm:"));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const version = /@dodok\/openclaw-plugin@(\S+)/.exec(line)?.[1] ?? "";
      expect(line.trim()).toBe(manualPluginUpdateCommand(pluginNpmSpec(version)));
    }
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
