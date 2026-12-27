import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FAVICON_DIR, FAVICONS } from "../build/favicon";

const web = join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(join(web, file), "utf8");

// 없는 주소에도 서버는 화면(HTML)을 200 으로 답해, 이름이 틀려도 조용히 빈 아이콘이 된다
it("화면, 설치 정보, 서비스 워커가 가리키는 아이콘이 모두 있다", () => {
  const named = [
    ...read("index.html").matchAll(/<link rel="(?:icon|apple-touch-icon)"[^>]* href="\/([^"]+)"/g),
    ...read("vite.config.ts").matchAll(/\{ src: "([^"]+)"/g),
    ...read("src/sw.ts").matchAll(/"\/([\w-]+\.png)"/g),
  ].map((m) => m[1]!);
  expect(named).toHaveLength(8);
  for (const file of named)
    expect(existsSync(join(FAVICONS.includes(file) ? FAVICON_DIR : join(web, "public"), file)), file).toBe(
      true,
    );
});
