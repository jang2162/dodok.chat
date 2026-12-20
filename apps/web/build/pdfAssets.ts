import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";

const manifest = createRequire(import.meta.url).resolve("pdfjs-dist/package.json");
const root = dirname(manifest);
const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };

/**
 * PDF.js 가 주소로 받아 가는 파일(features/attachments/viewer/pdf.ts) — 글자표, 표준 글꼴, wasm 을 대신하는 JS 와 그 라이선스.
 * wasm 은 우리 CSP 에서 돌지 않아 내지 않는다
 */
const files = [
  "LICENSE",
  ...["cmaps", "standard_fonts", "wasm"].flatMap((dir) =>
    readdirSync(join(root, dir))
      .filter((name) => dir !== "wasm" || /_nowasm_fallback\.js$|^LICENSE_.*(JBIG2|OPENJPEG)$/.test(name))
      .map((name) => `${dir}/${name}`),
  ),
];
const base = `assets/pdfjs-${version}/`;

/** 빌드에서는 `assets/pdfjs-<판>/` 에 파일로, 개발 서버에서는 같은 주소로 낸다 */
export function pdfAssets(): Plugin {
  return {
    name: "dodok-pdf-assets",
    generateBundle() {
      for (const file of files)
        this.emitFile({ type: "asset", fileName: base + file, source: readFileSync(join(root, file)) });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split("?")[0] ?? "";
        const file = files.find((f) => path === `/${base}${f}`);
        if (!file) return next();
        res.setHeader("content-type", file.endsWith(".js") ? "text/javascript" : "application/octet-stream");
        createReadStream(join(root, file)).pipe(res);
      });
    },
  };
}
