// 공개된 앞 버전을 그대로 깔고, 진짜 서버의 화면과 진짜 GitHub 릴리스 목록으로 새 버전이 저절로 보이는지와 설치되는지 본다.
// desktop-update-check 는 그 자리에서 빌드한 앱과 시험용 서버로 하므로 채널, 공개된 서명, 웹의 줄을 보지 못한다.
// /Applications 를 고치고 창을 띄우므로 GitHub 의 컴퓨터에서만 돌린다
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inPage, ORIGIN, seen, startProxy } from "./proxy.mjs";

if (process.env.GITHUB_ACTIONS !== "true") {
  console.error("/Applications 를 고치고 창을 띄운다 — GitHub Actions 에서만 돌린다");
  process.exit(2);
}
const { APP_SRC, OUT_DIR } = process.env;
const DIALOG = join(dirname(fileURLToPath(import.meta.url)), "../desktop-update-check/dialog.applescript");
const APP = "/Applications/dodok.app";
const CONFIG = join(homedir(), "Library/Application Support/com.develma.dodok");
const LIST = "https://api.github.com/repos/jang2162/dodok.chat/releases?per_page=100";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 20_000 }).trim();
const ui = (...args) => run("osascript", [DIALOG, ...args]);
const shot = (name) => spawnSync("screencapture", ["-x", join(OUT_DIR, `${name}.png`)]);
const version = () =>
  run("plutil", ["-extract", "CFBundleShortVersionString", "raw", `${APP}/Contents/Info.plist`]);
let failures = 0;
function check(what, ok, got = "") {
  if (!ok) failures += 1;
  console.log(ok ? `통과 ${what} ${got}` : `::error::실패 ${what} ${got}`);
}
async function until(pick, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
    let value;
    try {
      value = pick();
    } catch {
      // 설치하는 사이에는 앱이 없다
    }
    if (value) return value;
  }
}

/** 앱이 고를 버전 — 릴리스 목록에서 가장 높은 데스크톱 릴리스 */
async function newest() {
  const reply = await fetch(LIST);
  console.log(`릴리스 목록 ${reply.status}, 남은 요청 ${reply.headers.get("x-ratelimit-remaining")}`);
  if (!reply.ok) throw new Error("GitHub 가 목록을 주지 않는다. 조금 뒤 다시 돌린다");
  const versions = (await reply.json())
    .filter((r) => !r.draft && r.assets.some((a) => a.name === "latest.json"))
    .map((r) => /^desktop-v(\d.*)$/.exec(r.tag_name)?.[1])
    .filter(Boolean);
  // semver: 숫자를 견주고, 같으면 시험 버전이 정식보다 낮다
  const key = (v) => {
    const [main, pre] = v.split("-preview.");
    return [...main.split(".").map(Number), pre === undefined ? Infinity : Number(pre)];
  };
  return versions
    .sort((a, b) => {
      const [x, y] = [key(a), key(b)];
      const at = x.findIndex((n, i) => n !== y[i]);
      return at < 0 ? 0 : x[at] - y[at];
    })
    .at(-1);
}

mkdirSync(OUT_DIR, { recursive: true });
const want = await newest();
await startProxy();
rmSync(APP, { recursive: true, force: true });
run("ditto", [APP_SRC, APP]);
rmSync(CONFIG, { recursive: true, force: true });
mkdirSync(CONFIG, { recursive: true });
writeFileSync(join(CONFIG, "server.json"), JSON.stringify({ origin: ORIGIN }));
writeFileSync(join(CONFIG, "settings.json"), JSON.stringify({ autostart: false, updateChannel: "preview" }));
const from = version();
console.log(`## ${from} → ${want}`);
const log = join(OUT_DIR, "app.log");
run("open", ["--stdout", log, "--stderr", log, APP]);
check("서버의 화면이 열린다", await until(() => seen.at(-1)?.path, 60_000), seen.at(-1)?.path);
const line = await until(() => seen.at(-1)?.update, 120_000);
check("사이드바에 새 버전이 저절로 보인다", line?.includes(want), `「${line}」`);
shot("found");

ui("activate", "dodok");
await sleep(2_000);
inPage({ click: "[data-testid=desktop-update] button" });
const question = await until(() => ui("list"), 20_000);
check("누르면 앱이 묻는다", question?.includes(`새 버전 ${want}을 설치하고 다시 시작할까요?`), question);
if (question) {
  seen.length = 0;
  ui("press", "설치하고 다시 시작");
  await until(() => version() === want && seen.length > 3, 90_000);
}
check("새 버전으로 바뀌고 화면이 다시 열린다", version() === want && seen.length > 0, version());
const signed = spawnSync("spctl", ["-a", "-vv", APP], { encoding: "utf8" });
check("설치된 앱을 macOS 가 받아들인다", signed.status === 0, signed.stderr.replace(/\s+/g, " "));
shot("installed");
console.log(existsSync(log) ? readFileSync(log, "utf8").trim() : "");
spawnSync("pkill", ["-x", "dodok"]);
process.exit(failures === 0 ? 0 : 1);
