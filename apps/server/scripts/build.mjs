// apps/server/scripts/build.mjs — 운영 번들(스펙 2.1). 사용: pnpm -F @dodok/server build
import { build } from "esbuild";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 네이티브 애드온(.node)이라 묶을 수 없다 — 실행 이미지가 lockfile 로 설치한다.
// 번들이 런타임에 node_modules 에서 찾는 것이 external 말고 하나 더 있다: ws. @openclaw/gateway-client 가
// createRequire(import.meta.url) 로 "ws/package.json" 을 resolve 하는데, 번들 뒤 import.meta.url 은 dist/main.js 라
// 실행 자리의 node_modules 에서 찾는다 — 그래서 ws 는 @dodok/server 의 dependencies 여야 하고(devDependency 면 프로드 설치에서
// 부팅 실패) 아래 runtimeDeps 에 있어야 한다(없으면 운영 배치에서 빠진다).
// 번들에 남는 나머지 require/import 는 전부 try/catch 안의 선택 의존성(ws 의 bufferutil·utf-8-validate,
// debug 의 supports-color, better-auth 의 @opentelemetry/api), 쓰지 않는 가지(pino transport 의 createRequire —
// transport 를 안 쓴다), 내장 모듈(node:sqlite·node:async_hooks)이나 코드 생성 문자열(ajv·fast-json-stringify standalone)이다.
// 의존성을 올린 뒤 다시 재려면 dist/main.js 에서 비내장 require("…")·import("…") 와 함께 createRequire·.resolve( 를 찾는다 —
// 번들러가 이름을 require2 처럼 바꾸므로 \brequire\( 로는 못 센다. 빠진 것은 bundle-smoke(runtimeDeps 로 가지치기한 배치에서 띄운다)가 잡는다 —
// 단 부팅 경로에서 찾는 것만(ws 는 부팅 때 Gateway 클라이언트가 적재한다). 요청 경로 안의 런타임 해석은 위 전수 재기로만 찾는다
const external = ["better-sqlite3"];
// 번들 밖 node_modules 에서 런타임에 찾는 것 전부 — 운영 배치(루트 Dockerfile·bundle-smoke)는 dist/runtime-deps.json 으로 받은
// 이 목록의 닫힘만 싣는다(scripts/prune-runtime-deps.mjs)
const runtimeDeps = [...external, "ws"];

/**
 * @sillplate/db 와 @sillplate/auth 는 자기 마이그레이션 폴더를 파일 옆(`../migrations`)에서 찾는데, 번들 뒤에는 그 자리가 dist/ 의 옆이
 * 된다. SQL 을 dist/ 아래에 담고 그쪽을 보게 바꾼다. 라이브러리를 올려 그 글이 달라지거나 파일을 옮기면 빌드가 멈춘다
 */
const SQL_FROM = "../migrations";
const SQL_OF = {
  db: { file: "sources.js", to: "core-migrations", first: "0001_core_foundation.sql" },
  auth: { file: "source.js", to: "auth-migrations", first: "0001_auth.sql" },
};
const coreMigrations = {
  name: "core-migrations",
  setup(b) {
    for (const [name, { file, to, first }] of Object.entries(SQL_OF)) {
      const filter = new RegExp(`@sillplate[\\\\/]${name}[\\\\/]dist[\\\\/]${file.replace(".", "\\.")}$`);
      b.onLoad({ filter }, ({ path }) => {
        const code = readFileSync(path, "utf8");
        if (code.split(`'${SQL_FROM}'`).length !== 2)
          throw new Error(`@sillplate/${name} 의 마이그레이션 경로를 찾지 못했다 — build.mjs 를 맞춘다`);
        rmSync(`dist/${to}`, { recursive: true, force: true });
        cpSync(join(dirname(path), SQL_FROM), `dist/${to}`, { recursive: true });
        return { contents: code.replace(`'${SQL_FROM}'`, `'./${to}'`), loader: "js" };
      });
      b.onEnd(() => {
        readFileSync(fileURLToPath(new URL(`../dist/${to}/${first}`, import.meta.url)));
      });
    }
  },
};

// `build.mjs <소스> <폴더>` — 운영 번들과 같은 설정으로 파일 하나만 묶는다(bundle-smoke 가 부팅으로 볼 수 없는 것을 본다)
const [probe, probeDir] = process.argv.slice(2);

await build({
  // backup: 옛 백업 명령의 자리 — 새 명령을 알리고 실패한다
  // documents-worker: 문서를 정리하는 워커 스레드(src/modules/documents/cleaner.ts 가 main 옆에서 찾는다)
  entryPoints: probe
    ? { probe }
    : {
        main: "src/main.ts",
        backup: "src/backup-main.ts",
        "documents-worker": "src/modules/documents/worker.ts",
      },
  outdir: probeDir ?? "dist",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: true,
  external,
  plugins: [coreMigrations],
  define: { __DODOK_BUNDLED__: "true" },
  // ESM 번들 안의 CommonJS 의존성이 require·__filename·__dirname 을 쓸 수 있게.
  // __dirname 이 없으면 socket.io 의 클라이언트 파일 서빙이 요청 하나로 ReferenceError 를 내 프로세스를 죽였다 — 지금은
  // app.ts 가 serveClient: false 로 그 경로를 끄지만, 다른 CommonJS 의존성(thread-stream·pino transport)도 __dirname 을 참조하므로 남긴다.
  // 그 경로들은 transport 를 안 써서 실행되지 않는다 — 이 두 줄을 지워도 bundle-smoke 는 초록이다(방어일 뿐, 검사가 없다).
  // 값은 dist/ 기준이다 — 그 자리에 패키지 파일은 없다
  banner: {
    js: [
      "import { createRequire as __dodokCreateRequire } from 'node:module';",
      "import { fileURLToPath as __dodokFileURLToPath } from 'node:url';",
      "import { dirname as __dodokDirname } from 'node:path';",
      "const require = __dodokCreateRequire(import.meta.url);",
      "const __filename = __dodokFileURLToPath(import.meta.url);",
      "const __dirname = __dodokDirname(__filename);",
    ].join(" "),
  },
  logLevel: "info",
});
if (!probe) writeFileSync("dist/runtime-deps.json", `${JSON.stringify(runtimeDeps)}\n`);
