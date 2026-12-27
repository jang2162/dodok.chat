import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vite";

/** 받은 파비콘 묶음에서 웹의 뿌리에 낼 파일. 나머지를 내지 않는 까닭은 docs/guides/icons.md 에 있다 */
export const FAVICONS = ["favicon-96x96.png"];
export const FAVICON_DIR = join(import.meta.dirname, "../brand/favicon");

export function favicon(): Plugin {
  return {
    name: "dodok-favicon",
    apply: "build",
    generateBundle() {
      for (const file of FAVICONS)
        this.emitFile({ type: "asset", fileName: file, source: readFileSync(join(FAVICON_DIR, file)) });
    },
  };
}
