// prepack — 빌드한 뒤(pnpm pack·npm publish 어느 쪽이든) 올리기 전에 꾸러미에 들어갈 것을 확인한다(러너 scripts/check-pack.mjs 꼴). 빌드 안 된 번들·빠진
// README/LICENSE·판본이 다른 번들·서버와 프로토콜을 잘못 밝힌 판(서버가 dodok.bridgeProtocol 로 판을 고른다 — 플러그인 npm 배포 D6)이
// 올라가지 않게 한다. OpenClaw SDK 는 Gateway 런타임 것을 쓰므로 꾸러미 의존으로 넣지 않는다(peer 도 npm 이 받아 깐다)
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function checkPack({ pkg, bundle, exists, bridgeProtocol }) {
  const fail = (msg) => {
    throw new Error(`publish 전 확인 실패 — ${msg}`);
  };
  for (const file of pkg.files) {
    if (!exists(file)) fail(`${file} 가 없다`);
  }
  // 빌드의 define 이 넣는 PLUGIN_VERSION 자리(`var PLUGIN_VERSION = true ? "0.1.0" : …`)로 대조한다 — 번들 안 의존 라이브러리가 같은
  // 판 문자열을 품어도 지나가지 않게
  const built = /\bPLUGIN_VERSION\s*=\s*(?:true\s*\?\s*)?"([^"]*)"/.exec(bundle)?.[1];
  if (built !== pkg.version) {
    fail(
      `dist/index.js 에 판본 ${pkg.version} 이 없다(PLUGIN_VERSION ${built ?? "없음"}) — 판본을 올린 뒤 다시 빌드하라`,
    );
  }
  if (pkg.dodok?.bridgeProtocol !== bridgeProtocol) {
    fail(
      `package.json dodok.bridgeProtocol(${pkg.dodok?.bridgeProtocol}) 이 shared BRIDGE_PROTOCOL(${bridgeProtocol}) 과 다르다`,
    );
  }
  // OpenClaw 는 minHostVersion 이 `>=x.y.z` 꼴이 아니면 npm 설치를 거부한다(맨 판 `2026.9.4` 는 옛 꼴로만 받는다) — 0.1.0 이 그렇게 거부됐다
  const minHost = pkg.openclaw?.install?.minHostVersion;
  if (minHost !== undefined && !/^>=\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(minHost)) {
    fail(`package.json openclaw.install.minHostVersion(${minHost}) 은 ">=x.y.z" 꼴이어야 한다`);
  }
  for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
    if (String(range).startsWith("workspace:")) fail(`dependencies ${name} 가 workspace 프로토콜이다`);
  }
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    if (pkg[field]?.openclaw !== undefined) fail(`${field} 에 openclaw 가 있다 — Gateway 런타임 것을 쓴다`);
  }
}

// shared 는 TS 소스라 node 로 바로 import 하지 못한다 — 상수 줄을 읽는다
function readBridgeProtocol() {
  const src = readFileSync(new URL("../../shared/src/common.ts", import.meta.url), "utf8");
  const m = /export const BRIDGE_PROTOCOL = (\d+)/.exec(src);
  if (!m) throw new Error("publish 전 확인 실패 — shared/src/common.ts 에서 BRIDGE_PROTOCOL 을 찾지 못했다");
  return Number(m[1]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  checkPack({
    pkg: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")),
    bundle: readFileSync(new URL("../dist/index.js", import.meta.url), "utf8"),
    exists: (file) => existsSync(new URL(`../${file}`, import.meta.url)),
    bridgeProtocol: readBridgeProtocol(),
  });
}
