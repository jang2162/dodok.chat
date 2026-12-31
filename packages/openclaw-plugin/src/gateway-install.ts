/**
 * 이 Gateway 를 돌리는 OpenClaw 를 누가 깔았나 — 꾸러미 뿌리의 `openclaw-install-owner.json` 을 읽는다(OpenClaw src/infra/install-owner.ts 와 같은
 * 파일). 앱(OpenClaw.app)이 관리하면 `openclaw update` 가 거절되고, PATH 의 openclaw 가 앱의 것이 아닐 수 있어 사람에게 보일 명령이 달라진다.
 * 앱이 직접 돌리는지는 앱이 자식에게 주는 OPENCLAW_GATEWAY_HOST_LIFELINE 으로 가른다(apps/macos GatewayChildSupervisor.swift).
 * `openclaw` 를 import 하지 않는다 — 단위 시험 대상
 */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { GatewayInstall } from "@dodok/shared";

/** 진입 파일에서 꾸러미 뿌리까지 올라가는 폴더 수의 상한 */
const MAX_DEPTH = 6;

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function packageRoot(entry: string): string | null {
  const start = dirname(realpathSync(entry));
  // `~/.openclaw/git-install/openclaw-launcher.mjs` 는 꾸러미 옆에 있다
  const candidates = [join(start, "openclaw")];
  for (let dir = start, i = 0; i < MAX_DEPTH; i += 1, dir = dirname(dir)) candidates.push(dir);
  return candidates.find((dir) => readJson(join(dir, "package.json"))?.name === "openclaw") ?? null;
}

/** 꾸러미를 찾지 못했거나 표시를 읽지 못했으면 undefined(모른다) — 표시가 없는 것(null)과 다르다 */
export function readGatewayInstall(
  entry: string | undefined,
  env: NodeJS.ProcessEnv,
): GatewayInstall | undefined {
  if (!entry) return undefined;
  try {
    const root = packageRoot(entry);
    if (!root) return undefined;
    const marker = readJson(join(root, "openclaw-install-owner.json"));
    const appHosted = env.OPENCLAW_GATEWAY_HOST_LIFELINE?.trim() === "stdin";
    const parsed = GatewayInstall.safeParse({
      owner: marker === null ? null : marker.owner,
      ...(appHosted ? { appHosted } : {}),
    });
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
