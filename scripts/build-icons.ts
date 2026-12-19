/**
 * build-icons — assets/logo 의 SVG 로 웹·데스크톱·README 아이콘을 다시 만든다(`pnpm icons`).
 *
 * 로고를 바꿀 때는 assets/logo 의 원본을 바꾸고 이 스크립트를 돌린다. 만든 파일은 손으로 고치지 않는다.
 * SVG 를 그리는 일은 @tauri-apps/cli 의 `tauri icon` 이 한다 — 이미 있는 의존성이라 그리는 도구를 따로 두지 않는다.
 *
 * `tauri icon` 은 원본을 하나만 받는데 앱 아이콘은 크기마다 원본이 다르다(32px 이하는 작은 크기용 favicon, macOS 는 둘레를
 * 비운 app-icon-macos). 그래서 원본마다 .icns·.ico 를 만든 뒤 작은 칸만 favicon 것으로 바꿔 끼운다. macOS 칸의 favicon 은
 * app-icon-macos 와 같은 여백 안에 넣는다.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const LOGO = join(ROOT, "assets/logo");
const WEB = join(ROOT, "apps/web/public");
const DESKTOP = join(ROOT, "apps/desktop/src-tauri/icons");
const README_IMAGES = join(ROOT, "docs/manual/images");

/** 원본 → [크기(px), 만들 파일] */
const PNGS: Record<string, [size: number, file: string][]> = {
  "app-icon": [
    [192, join(WEB, "pwa-192x192.png")],
    [512, join(WEB, "pwa-512x512.png")],
    [128, join(DESKTOP, "128x128.png")],
    [256, join(DESKTOP, "128x128@2x.png")],
    [240, join(README_IMAGES, "logo.png")],
  ],
  // 모서리는 OS 가 깎는다
  "app-icon-square": [[180, join(WEB, "apple-touch-icon-180x180.png")]],
  // 안드로이드가 원형으로도 깎는다 — 마크가 안전 원 안에 들게 줄인 원본
  "app-icon-maskable": [[512, join(WEB, "maskable-icon-512x512.png")]],
  favicon: [[32, join(DESKTOP, "32x32.png")]],
  // 알림 배지 — 안드로이드는 알파만 쓴다. 판이 있는 아이콘이면 흰 네모가 된다
  "mark-white": [[96, join(WEB, "badge-96x96.png")]],
  // macOS 메뉴 막대 18pt 의 2배
  "tray-template": [[36, join(DESKTOP, "tray-template.png")]],
};

/**
 * .icns 에서 빼는 칸 — 1x 16·32 의 색과 마스크. macOS 27 은 이 칸이 있으면 여백을 둬도 모양이 틀린 아이콘으로 보고 줄여서
 * 회색 판 위에 얹는다. 없으면 큰 칸을 줄여 그린다. 다시 재려면 그 .icns 를 든 번들을 `NSWorkspace.icon(forFile:)` 로 16·32pt 에 그린다
 */
const DROPPED_ICNS = new Set(["is32", "s8mk", "il32", "l8mk"]);
/** 16pt 의 2배(32px) — 작은 크기용 마크를 쓰는 하나뿐인 칸 */
const SMALL_ICNS = "ic11";
const SMALL_ICO_MAX = 32;

function tauriIcon(svg: string, out: string, sizes: number[] = []): void {
  const args = ["-F", "@dodok/desktop", "exec", "tauri", "icon", svg, "-o", out];
  execFileSync("pnpm", [...args, ...sizes.flatMap((s) => ["-p", String(s)])], { cwd: ROOT, stdio: "pipe" });
}

const logo = (source: string) => join(LOGO, `${source}.svg`);

/** favicon 을 app-icon-macos 의 틀(1024 안의 824 판, 둘레는 투명)에 넣는다 */
function macFrame(svg: string): string {
  const inner = /^<svg[^>]*>(.*)<\/svg>\s*$/s.exec(svg)?.[1];
  if (inner === undefined) throw new Error("favicon.svg 가 <svg> 하나가 아니다");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><g transform="translate(100 100) scale(${824 / 96})">${inner}</g></svg>`;
}

function icnsChunks(file: Buffer): Map<string, Buffer> {
  const chunks = new Map<string, Buffer>();
  for (let at = 8; at < file.length; at += file.readUInt32BE(at + 4)) {
    chunks.set(file.toString("latin1", at, at + 4), file.subarray(at, at + file.readUInt32BE(at + 4)));
  }
  return chunks;
}

function mergeIcns(large: Buffer, small: Buffer): Buffer {
  const chunks = icnsChunks(large);
  const replacement = icnsChunks(small).get(SMALL_ICNS);
  if (!replacement || !chunks.has(SMALL_ICNS)) throw new Error(`.icns 에 ${SMALL_ICNS} 칸이 없다`);
  chunks.set(SMALL_ICNS, replacement);
  const body = [...chunks].filter(([type]) => !DROPPED_ICNS.has(type)).map(([, chunk]) => chunk);
  const header = Buffer.alloc(8);
  header.write("icns", "latin1");
  header.writeUInt32BE(8 + body.reduce((sum, chunk) => sum + chunk.length, 0), 4);
  return Buffer.concat([header, ...body]);
}

type IcoEntry = { width: number; entry: Buffer; image: Buffer };

function icoEntries(file: Buffer): IcoEntry[] {
  return Array.from({ length: file.readUInt16LE(4) }, (_, i) => {
    const entry = Buffer.from(file.subarray(6 + 16 * i, 22 + 16 * i));
    const offset = entry.readUInt32LE(12);
    // 너비 0 은 256 이다
    return { width: entry[0] || 256, entry, image: file.subarray(offset, offset + entry.readUInt32LE(8)) };
  });
}

function mergeIco(large: Buffer, small: Buffer): Buffer {
  const from = icoEntries(small);
  const entries = icoEntries(large).map((e) => {
    if (e.width > SMALL_ICO_MAX) return e;
    const replacement = from.find((s) => s.width === e.width);
    if (!replacement) throw new Error(`favicon 의 .ico 에 ${e.width}px 칸이 없다`);
    return replacement;
  });
  let offset = 6 + 16 * entries.length;
  for (const { entry, image } of entries) {
    entry.writeUInt32LE(offset, 12);
    offset += image.length;
  }
  return Buffer.concat([
    large.subarray(0, 6),
    ...entries.map((e) => e.entry),
    ...entries.map((e) => e.image),
  ]);
}

const tmp = mkdtempSync(join(tmpdir(), "dodok-icons-"));
try {
  mkdirSync(README_IMAGES, { recursive: true });
  for (const [source, files] of Object.entries(PNGS)) {
    const out = join(tmp, "png", source);
    tauriIcon(
      logo(source),
      out,
      files.map(([size]) => size),
    );
    for (const [size, file] of files) copyFileSync(join(out, `${size}x${size}.png`), file);
  }
  for (const source of ["app-icon", "app-icon-macos", "favicon"]) tauriIcon(logo(source), join(tmp, source));
  const macSmall = join(tmp, "mac-small.svg");
  writeFileSync(macSmall, macFrame(readFileSync(logo("favicon"), "utf8")));
  tauriIcon(macSmall, join(tmp, "mac-small"));
  const made = (source: string, file: string) => readFileSync(join(tmp, source, file));
  writeFileSync(
    join(DESKTOP, "icon.icns"),
    mergeIcns(made("app-icon-macos", "icon.icns"), made("mac-small", "icon.icns")),
  );
  writeFileSync(
    join(DESKTOP, "icon.ico"),
    mergeIco(made("app-icon", "icon.ico"), made("favicon", "icon.ico")),
  );
  copyFileSync(join(LOGO, "favicon.svg"), join(WEB, "favicon.svg"));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log("아이콘을 다시 만들었다 — git status 로 바뀐 파일을 본다");
