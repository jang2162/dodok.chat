import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { loadWebMediaRaw } from "openclaw/plugin-sdk/web-media";
import { dodokChannelPlugin } from "./channel";
import { keepChannelText } from "./claude-cli-env";
import { CONTROL_PLUGIN_TOOL_NAMES, createControlToolFactory } from "./control-tools";
import { inboundSaveArgs } from "./inbound-media";
import { getDodokRuntime, setDodokRuntime } from "./runtime";

/**
 * `defineChannelPluginEntry` 는 `definePluginEntry({ register(api) { api.registerChannel({ plugin }) } })` 에
 * 런타임 주입(`setRuntime`)과 등록 모드 분기(cli-metadata / setup-only / full)를 얹은 SDK 권장 형태다.
 */
export default defineChannelPluginEntry({
  id: "dodok",
  name: "dodok",
  description: "dodok.chat channel — bridges OpenClaw agents to dodok channels over an outbound WebSocket.",
  plugin: dodokChannelPlugin,
  setRuntime: setDodokRuntime,
  // 제어 도구 — 팩토리가 dodok 세션에서만 도구를 낸다. names 는 매니페스트 contracts.tools 와 같아야 등록된다
  registerFull: (api) => {
    keepChannelText();
    api.registerTool(
      createControlToolFactory({
        // message 도구와 같은 로더 — 뿌리는 그 에이전트의 작업 폴더 하나뿐이다
        loadFile: async (path, root, maxBytes) =>
          (await loadWebMediaRaw(path, { maxBytes, localRoots: [root], workspaceDir: root })).buffer,
        saveMedia: async (bytes, mime, name) => {
          const save = getDodokRuntime().channel.media?.saveMediaBuffer;
          if (!save) throw new Error("saveMediaBuffer unavailable");
          return save(...inboundSaveArgs(bytes, mime, name));
        },
      }) as unknown as Parameters<typeof api.registerTool>[0],
      {
        names: [...CONTROL_PLUGIN_TOOL_NAMES],
      },
    );
  },
});
