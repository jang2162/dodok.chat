/**
 * 채널의 종류를 직접 견주는 자리 — `kind === "channel"` 은 「누구나 읽는다」 와 「채널의 기능이 있다」 를 한 글자로 섞는다. 앞의 것은
 * isPlainChannel, 뒤의 것은 isChannelLike 로 묻는다(auth/channel-access.ts). 새 자리가 직접 견주면 떨어진다
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SRC = new URL("../src/", import.meta.url);
/** 직접 견줘도 되는 줄의 수 */
const ALLOWED: Record<string, number> = {
  // 판정의 정본
  "auth/channel-access.ts": 4,
  // 밖으로 내는 모양을 만든다(toWireChannel)
  "modules/channels/service.ts": 1,
  // 메시지 링크의 답에 싣는 종류
  "modules/messages/service.ts": 1,
};
const DIRECT =
  /[kK]ind\s*(?:===|!==)\s*"(?:channel|private)"|"(?:channel|private)"\s*(?:===|!==)\s*[\w.?]*[kK]ind|(?:eq|ne)\(\s*channels\.kind,\s*"(?:channel|private)"|channels\.kind\}?\s*(?:=|<>|IN)\s*\(?'(?:channel|private)'|case "private":/g;

describe("채널의 종류를 직접 견주는 자리", () => {
  it("판정의 정본 밖에는 없다", () => {
    const found: Record<string, number> = {};
    let files = 0;
    for (const f of readdirSync(SRC, { recursive: true, encoding: "utf8" })) {
      if (!f.endsWith(".ts") || f.startsWith("sqlite-import")) continue;
      files++;
      const code = readFileSync(new URL(f, SRC), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      const n = [...code.matchAll(DIRECT)].length;
      if (n > 0) found[f] = n;
    }
    expect(files).toBeGreaterThan(150);
    expect(found).toEqual(ALLOWED);
  });
});
