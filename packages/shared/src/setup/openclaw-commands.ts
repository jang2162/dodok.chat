/**
 * 사람이 Gateway 가 있는 컴퓨터의 터미널에서 치는 OpenClaw 명령 — 화면, 설치 스크립트, 플러그인이 남기는 글, 안내서가 모두 이 값을 쓴다.
 * 따로 적으면 어긋난다. 안내서는 값을 가져올 수 없어 시험(packages/shared/test/openclaw-commands.test.ts)이 글자를 견준다.
 *
 * 값을 바꾸면 `.github/workflows/plugin-update-repro.yml`(npm 으로 깐 Gateway)과 `plugin-update-app.yml`(OpenClaw 앱)로 진짜 서비스에서 끝까지
 * 되는지 다시 본다(그 확인도 이 값을 쓴다). PATH 의 openclaw 가 Gateway 보다 새 판이면 설정에 그 판이 적혀 옛 Gateway 가 시작을 거부한다 —
 * 그래서 앱이 돌리는 Gateway 에는 이름만으로 `openclaw` 를 부르지 않고 앱의 것을 경로로 부른다
 */
import { z } from "zod";
import { PLUGIN_NPM_NAME } from "../plugin-npm";

/**
 * OpenClaw 플러그인 설치 스크립트(로그인 없음) — 서버 라우트·발급 대화상자의 한 줄 명령·`llms.txt` 가 이 경로 하나를 쓴다
 * (설치 한 줄 명령 스펙 1절)
 */
export const PLUGIN_INSTALL_SCRIPT_PATH = "/api/v1/setup/plugin-install.sh";

/**
 * Gateway 를 돌리는 OpenClaw 를 누가 깔았나 — 플러그인이 hello 에 싣는다. owner 는 OpenClaw 꾸러미의 `openclaw-install-owner.json`
 * (없으면 null: npm 등 사람이 깐 것). appHosted 는 앱이 LaunchAgent 없이 직접 돌리는 것이다. 이 값이 아예 없으면 모른다(0.8.1 까지의 플러그인)
 */
export const GatewayInstall = z.object({
  owner: z.enum(["macos-app", "desktop-app", "container-image"]).nullable(),
  appHosted: z.boolean().optional(),
});
export type GatewayInstall = z.infer<typeof GatewayInstall>;

/** 앱에서 업데이트 버튼이 늘 거절되는 까닭 — app: OpenClaw 앱이 직접 돌린다, container: 컨테이너다. 둘 다 다시 켤 서비스가 없다 */
export const UpdateBlock = z.enum(["app", "container"]);
export type UpdateBlock = z.infer<typeof UpdateBlock>;
export function updateBlockOf(install: GatewayInstall | undefined): UpdateBlock | null {
  if (install?.owner === "container-image") return "container";
  return install?.appHosted ? "app" : null;
}

export const UPDATE_BLOCK_TEXT: Record<UpdateBlock, string> = {
  app: "OpenClaw 앱이 백그라운드 서비스 없이 직접 실행하는 Gateway라 여기서 업데이트할 수 없습니다.",
  container: "컨테이너로 실행하는 Gateway라 여기서 업데이트할 수 없습니다.",
};

/** OpenClaw 를 올려 PATH 의 openclaw 와 Gateway 의 판을 맞춘다 — 앱이 돌리는 Gateway 는 거절한다(`Managed by OpenClaw.app`) */
export const OPENCLAW_UPDATE_COMMAND = "openclaw update --yes";
/** OpenClaw.app 이 까는 명령 — 앱의 Gateway 와 늘 같은 판이다 */
export const APP_OPENCLAW = "~/.openclaw/bin/openclaw";
/** 꺼진 Gateway 를 켠다 — OpenClaw 가 자기 업데이트부터 하면 몇 분 걸린다 */
export const gatewayStartCommand = (cli = "openclaw") => `${cli} gateway start`;
export const GATEWAY_START_COMMAND = gatewayStartCommand();
export const gatewayStopCommand = (cli = "openclaw") => `${cli} gateway stop --force`;
/** `npm:` 이 없으면 OpenClaw 는 ClawHub 에서만 찾다가 실패한다 */
export const pluginNpmSpec = (version: string) => `npm:${PLUGIN_NPM_NAME}@${version}`;
export const pluginInstallCommand = (spec: string, cli = "openclaw") =>
  `${cli} plugins install ${spec} --force --accept-capabilities`;
/**
 * 플러그인을 직접 설치하는 한 줄 — 계정 설정·토큰은 그대로다. 앞이 실패해도 다음을 한다: stop 은 설정을 더 새 판이 썼으면 이미 꺼져 있어도
 * 거부하는데, 그때 설치를 건너뛰면 아무것도 고쳐지지 않는다. 설치가 실패해도 Gateway 는 켠다
 */
export const manualPluginUpdateCommand = (spec: string, cli = "openclaw") =>
  `${gatewayStopCommand(cli)}; ${pluginInstallCommand(spec, cli)}; ${gatewayStartCommand(cli)}`;
/**
 * 앱이 직접 돌리는 Gateway 의 한 줄 — 먼저 끄지 않는다. 끄자마자 앱이 다시 켜서 설치와 부딪힌다(「Another local OpenClaw command is using
 * your data」). 떠 있는 채로 설치하고 끝에 한 번 끄면 앱이 새 플러그인으로 켠다
 */
export const appHostedUpdateCommand = (spec: string, cli = APP_OPENCLAW) =>
  `${pluginInstallCommand(spec, cli)}; ${gatewayStopCommand(cli)}`;
/**
 * 누가 깔았는지 모르는 Gateway 의 한 줄 — 위와 같은 세 명령을 하되, 어느 openclaw 로 할지를 서버의 설치 스크립트가 그 컴퓨터에서 보고 고른다.
 * 한 줄에 풀어 쓰면 300자가 넘어 사람이 읽을 수 없다
 */
export const pluginUpdateScriptCommand = (origin: string) =>
  `curl -fsS ${origin}${PLUGIN_INSTALL_SCRIPT_PATH} | bash -s update`;

/** 그 Gateway 의 화면에 보일 명령 — 서버가 정한다. update 는 직접 설치하는 명령(보일 것이 없으면 null) */
export const GatewayCommands = z.object({ start: z.string(), update: z.string().nullable() });
export type GatewayCommands = z.infer<typeof GatewayCommands>;
export function gatewayCommands(input: {
  install: GatewayInstall | undefined;
  /** 서버가 고른 npm 판 */
  version: string | null;
  /** 서버의 공개 오리진 */
  origin: string;
}): GatewayCommands {
  const { install, version } = input;
  const cli = install?.owner === "macos-app" ? APP_OPENCLAW : "openclaw";
  const start = gatewayStartCommand(cli);
  if (version === null) return { start, update: null };
  const spec = pluginNpmSpec(version);
  if (!install) return { start, update: pluginUpdateScriptCommand(input.origin) };
  // 컨테이너에서 stop 은 컨테이너를 끝낸다 — 설치만 하고, 다시 시작하는 것은 글로 알린다
  if (install.owner === "container-image") return { start, update: pluginInstallCommand(spec) };
  if (install.appHosted) return { start, update: appHostedUpdateCommand(spec, cli) };
  return { start, update: manualPluginUpdateCommand(spec, cli) };
}

/** OpenClaw 를 올리는 법 — 문장 끝에 붙인다 */
export function openclawUpdateHint(install: GatewayInstall | undefined): string {
  if (install?.owner === "macos-app")
    return "OpenClaw 앱에서 업데이트하세요(Settings → Updates → This Mac → Check for Updates)";
  if (install?.owner === "desktop-app") return "OpenClaw 앱에서 업데이트하세요";
  if (install?.owner === "container-image") return "새 OpenClaw 이미지로 컨테이너를 다시 만드세요";
  const npm = `Gateway가 있는 컴퓨터의 터미널에서 ${OPENCLAW_UPDATE_COMMAND}를 실행하세요`;
  return install ? npm : `${npm}. OpenClaw 앱이 실행하는 Gateway면 앱에서 업데이트하세요`;
}
