/**
 * 진짜 OpenClaw 위의 확인(plugin-update-app·plugin-update-container)이 함께 쓰는 것 — 서버 노릇, 새 판 꾸러미, 제품이 보이는 명령.
 * 사람에게 보일 명령은 여기서 적지 않고 제품의 함수로 만든다. 그래야 확인한 명령이 곧 보이는 명령이다
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type GatewayCommands,
  type GatewayInstall,
  gatewayCommands,
  type OutboundMessage,
  PLUGIN_INSTALL_SCRIPT_PATH,
  type PluginUpdate,
} from "@dodok/shared";
import Fastify from "fastify";
import { Server } from "socket.io";
import { createOpenClawAdapter } from "../openclaw-adapter";
import { askOnce, startFakeModel } from "./fake-model";

export const GATEWAY_ID = "check";
/** npm 에 있는 가장 새 플러그인 — 사람의 명령이 설치하는 것 */
export const TARGET = "0.8.1";

type RenderScript = (input: {
  origin: string;
  bridgeUrl: string;
  plugin: { sha256: string; bundleSha256: string } | null;
  npm: { version: string; integrity: string; tarball: string };
}) => string;

export async function openBed() {
  const work = mkdtempSync(join(tmpdir(), "dodok-check-"));
  const bridgeToken = `dbt_${randomBytes(32).toString("base64url")}`;
  const gatewayToken = randomBytes(24).toString("hex");
  /** 기록에 토큰이 남지 않게 */
  const hide = (text: string) => text.replaceAll(bridgeToken, "<가림>").replaceAll(gatewayToken, "<가림>");
  const log = (line: string) => console.log(`${new Date().toISOString()} ${hide(line)}`);
  let failures = 0;
  const check = (name: string, ok: boolean, more: unknown = ""): void => {
    if (!ok) failures += 1;
    log(`${ok ? "PASS" : "FAIL"} ${name}${more === "" ? "" : ` — ${JSON.stringify(more)}`}`);
  };

  let served = "";
  const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const script = new URL(
    "../../../../apps/server/src/modules/setup/plugin-install-script.ts",
    import.meta.url,
  );
  const { renderPluginInstallScript } = (await import(script.href)) as {
    renderPluginInstallScript: RenderScript;
  };
  const http = Fastify({ logger: false });
  http.get("/api/v1/setup/plugin.tgz", async (request, reply) => {
    if (request.headers.authorization !== `Bearer ${bridgeToken}`) return reply.status(401).send();
    return reply.type("application/gzip").send(readFileSync(served));
  });
  http.get(PLUGIN_INSTALL_SCRIPT_PATH, async (_request, reply) =>
    reply.type("text/plain; charset=utf-8").send(
      renderPluginInstallScript({
        origin,
        bridgeUrl,
        plugin: served
          ? {
              sha256: sha(readFileSync(served)),
              bundleSha256: sha(
                execFileSync("tar", ["xzOf", served, "package/dist/index.js"], { maxBuffer: 1e8 }),
              ),
            }
          : null,
        npm: { version: TARGET, integrity: "sha512-unused", tarball: "https://registry.npmjs.org/unused" },
      }),
    ),
  );
  const io = new Server(http.server, { transports: ["websocket"] });
  const quiet = () => undefined;
  const outbox: OutboundMessage[] = [];
  const model = await startFakeModel();
  const adapter = createOpenClawAdapter({
    gatewaysDir: join(work, "gateways"),
    bridge: {
      io,
      serverVersion: "check",
      verifyToken: (presented) =>
        presented === bridgeToken ? { tokenId: "check", gatewayId: GATEWAY_ID } : null,
    },
    logger: { debug: quiet, info: quiet, warn: quiet, error: quiet } as Parameters<
      typeof createOpenClawAdapter
    >[0]["logger"],
    onCanonical: async (message) => {
      outbox.push(message);
      return {};
    },
  });
  await http.listen({ host: "127.0.0.1", port: 0 });
  const { port } = http.server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const bridgeUrl = `ws://127.0.0.1:${port}/bridge`;
  const detail = () => adapter.gatewaySetupDetails().find((entry) => entry.id === GATEWAY_ID);

  return {
    work,
    origin,
    bridgeUrl,
    bridgeToken,
    gatewayToken,
    log,
    hide,
    check,
    failures: () => failures,
    forgive: () => void (failures -= 1),
    adapter,
    model,
    detail,
    plugin: () => detail()?.bridge.plugin,
    install: (): GatewayInstall | undefined => detail()?.bridge.install,
    /** 화면이 보이는 명령 — 마지막에 붙은 플러그인이 알린 것으로 */
    commands: (): GatewayCommands =>
      gatewayCommands({ install: detail()?.bridge.install, version: TARGET, origin }),
    ask: () => askOnce(adapter, GATEWAY_ID, outbox),
    /** 버튼 업데이트나 설치 스크립트가 받을 꾸러미 */
    serve: (tgz: string): PluginUpdate => {
      served = tgz;
      return { sha256: sha(readFileSync(tgz)) };
    },
    /** 이 커밋의 플러그인을 판만 바꿔 싼 것 */
    stamp(version: string): string {
      const dist = fileURLToPath(new URL("../../../openclaw-plugin/dist/", import.meta.url));
      const packed = readdirSync(dist).find((name) => name.endsWith(".tgz"));
      if (!packed) throw new Error("먼저 pnpm -F @dodok/openclaw-plugin run pack:plugin");
      const dir = join(work, `pack-${version}`);
      mkdirSync(dir);
      execFileSync("tar", ["xzf", join(dist, packed), "-C", dir]);
      const manifest = join(dir, "package", "package.json");
      writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version }));
      const entry = join(dir, "package", "dist", "index.js");
      const pattern = /(\bPLUGIN_VERSION\s*=\s*(?:true\s*\?\s*)?")[^"]*"/;
      writeFileSync(entry, readFileSync(entry, "utf8").replace(pattern, `$1${version}"`));
      const out = join(work, `plugin-${version}.tgz`);
      execFileSync("tar", ["czf", out, "-C", dir, "package"]);
      return out;
    },
  };
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until<T>(
  what: string,
  read: () => T | Promise<T>,
  ms = 120_000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`기다리다 끝남: ${what}`);
    await sleep(500);
  }
}
