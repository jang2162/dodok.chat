/**
 * 사람이 Gateway 가 있는 컴퓨터의 터미널에서 치는 OpenClaw 명령 — 화면, 설치 스크립트, 플러그인이 남기는 글, 안내서가 모두 이 값을 쓴다.
 * 따로 적으면 어긋난다. 안내서는 값을 가져올 수 없어 시험(packages/shared/test/openclaw-commands.test.ts)이 글자를 견준다.
 *
 * 값을 바꾸면 `.github/workflows/plugin-update-repro.yml` 의 owner-off·owner-on 으로 진짜 서비스에서 끝까지 되는지 다시 본다(그 확인도 이
 * 값을 쓴다). 플러그인만 새로 깔고 OpenClaw 를 그대로 두면 안 되는 때가 있다 — PATH 의 openclaw 가 Gateway 보다 새 판이면 설정에 그 판이
 * 적혀 옛 Gateway 가 시작을 거부한다
 */
import { PLUGIN_NPM_NAME } from "../plugin-npm";

/** OpenClaw 를 올려 PATH 의 openclaw 와 Gateway 의 판을 맞춘다 */
export const OPENCLAW_UPDATE_COMMAND = "openclaw update --yes";
/** 꺼진 Gateway 를 켠다 — OpenClaw 가 자기 업데이트부터 하면 몇 분 걸린다 */
export const GATEWAY_START_COMMAND = "openclaw gateway start";
export const GATEWAY_STOP_COMMAND = "openclaw gateway stop --force";
/** `npm:` 이 없으면 OpenClaw 는 ClawHub 에서만 찾다가 실패한다 */
export const pluginNpmSpec = (version: string) => `npm:${PLUGIN_NPM_NAME}@${version}`;
export const pluginInstallCommand = (spec: string) =>
  `openclaw plugins install ${spec} --force --accept-capabilities`;
/**
 * 플러그인을 직접 설치하는 한 줄 — 계정 설정·토큰은 그대로다. 앞이 실패해도 다음을 한다: stop 은 설정을 더 새 판이 썼으면 이미 꺼져 있어도
 * 거부하는데, 그때 설치를 건너뛰면 아무것도 고쳐지지 않는다. 설치가 실패해도 Gateway 는 켠다
 */
export const manualPluginUpdateCommand = (spec: string) =>
  `${GATEWAY_STOP_COMMAND}; ${pluginInstallCommand(spec)}; ${GATEWAY_START_COMMAND}`;
