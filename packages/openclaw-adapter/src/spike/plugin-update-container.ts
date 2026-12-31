/**
 * 공식 이미지로 돌리는 Gateway 에서 화면이 보이는 명령(컨테이너 안에서 설치하고 컨테이너를 다시 시작)이 끝까지 되는지 본다 — GitHub 의 일회용
 * Linux 에서 돈다(.github/workflows/plugin-update-app.yml). 모델은 가짜다
 */
import { execFile } from "node:child_process";
import { GATEWAY_ID, openBed, TARGET, until } from "./check-bed";

if (process.env.GITHUB_ACTIONS !== "true" || process.platform !== "linux") {
  console.error("GitHub Actions 의 일회용 Linux 에서만 돈다");
  process.exit(2);
}
const IMAGE = "ghcr.io/openclaw/openclaw:2026.12.23";
const NAME = "dodok-check";
const PORT = 18_789;
const bed = await openBed();
const { log, check, plugin } = bed;

function docker(args: string[], input?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const options = { timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 };
    const child = execFile("docker", args, options, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    });
    child.stdin?.end(input ?? "");
  });
}
async function must(args: string[], input?: string): Promise<string> {
  const { code, out } = await docker(args, input);
  if (code !== 0)
    throw new Error(bed.hide(`docker ${args.slice(0, 4).join(" ")} → ${code}\n${out.slice(-3_000)}`));
  return out;
}
/** 컨테이너 안의 셸에서 친다 */
async function type(line: string): Promise<void> {
  const { code, out } = await docker(["exec", NAME, "sh", "-c", line]);
  log(`$ ${line}\n→ ${code}\n${out.slice(-2_000)}`);
}
/** 다 뜨기 전에는 상태 DB 를 정리하느라 다른 명령을 거절한다 */
const ready = () =>
  until(
    "Gateway 가 뜸",
    () =>
      fetch(`http://127.0.0.1:${PORT}/readyz`).then(
        (r) => r.ok,
        () => false,
      ),
    3 * 60_000,
  );
async function attached(version: string): Promise<void> {
  await must(["restart", NAME]);
  const ok = await until(version, () => plugin()?.version === version, 3 * 60_000).catch(() => false);
  check(`${version} 이 붙는다`, ok !== false, plugin()?.version);
  await ready();
  await until("Gateway WS", () => bed.detail()?.gateway.state === "connected", 90_000);
  const answer = await bed.ask();
  check(`${version} 이 답한다`, answer.ok, answer);
}

try {
  await must(["volume", "create", NAME]);
  const config = {
    gateway: {
      mode: "local",
      port: PORT,
      bind: "loopback",
      auth: { mode: "token", token: bed.gatewayToken },
    },
    cron: { enabled: false },
  };
  const volume = ["-v", `${NAME}:/home/node/.openclaw`];
  await must(
    ["run", "--rm", "-i", ...volume, IMAGE, "sh", "-c", "cat > /home/node/.openclaw/openclaw.json"],
    JSON.stringify(config),
  );
  await must(["run", "-d", "--name", NAME, "--network", "host", ...volume, IMAGE]);
  await ready();
  const old = "npm:@dodok/openclaw-plugin@0.7.0";
  await type(`openclaw plugins install ${old} --force --accept-capabilities`);
  await must(
    ["exec", "-i", NAME, "openclaw", "config", "patch", "--stdin"],
    JSON.stringify({
      ...bed.model.config,
      channels: { dodok: { accounts: { default: { bridgeUrl: bed.bridgeUrl, token: bed.bridgeToken } } } },
    }),
  );
  bed.adapter.upsertGateway({
    id: GATEWAY_ID,
    name: "check",
    url: `ws://127.0.0.1:${PORT}`,
    token: bed.gatewayToken,
    enabled: true,
  });
  await bed.adapter.connect();
  await attached("0.7.0");

  await must(["cp", bed.stamp("0.9.901"), `${NAME}:/tmp/plugin.tgz`]);
  await type("openclaw plugins install /tmp/plugin.tgz --force --accept-capabilities");
  await attached("0.9.901");
  check("컨테이너라고 알린다", bed.install()?.owner === "container-image", bed.install() ?? null);
  check("버튼 대신 명령을 보인다", plugin()?.remoteUpdate === "unsupported");

  await type(bed.commands().update!);
  await attached(TARGET);
} catch (error) {
  check("끝까지 돈다", false);
  log(error instanceof Error ? error.message : String(error));
  log(bed.hide((await docker(["logs", "--tail", "60", NAME])).out));
} finally {
  await docker(["rm", "-f", NAME]);
  await docker(["volume", "rm", NAME]);
  log(`결과 — 실패 ${bed.failures()}`);
}
process.exit(bed.failures() === 0 ? 0 : 1);
