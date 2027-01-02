// 데스크톱 앱의 업데이트를 끝까지 본다 — 진짜 앱, 진짜 확인 창, 진짜 설치와 다시 시작. 앱에는 시험을 위한 길이 없다: 페이지는
// 서버의 웹과 똑같이 update_state, update_ask, open_app_settings 만 부르고, 확인 창의 버튼은 System Events 로, 앱 설정 창의 것은 screen.js 로 누른다.
// /Applications 를 고치고 창을 띄우므로 GitHub 의 컴퓨터에서만 돌린다
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.GITHUB_ACTIONS !== "true") {
  console.error("/Applications 를 고치고 창을 띄운다 — GitHub Actions 에서만 돌린다");
  process.exit(2);
}
const { OUT_DIR, PORT } = process.env;
const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = join(OUT_DIR, "result");
const APP = "/Applications/dodok.app";
const BIN = `${APP}/Contents/MacOS/dodok`;
const CONFIG = join(homedir(), "Library/Application Support/com.develma.dodok.updatecheck");
const ORIGIN = `http://127.0.0.1:${PORT}`;
const [OLD, NEW] = ["0.0.2-preview.1", "0.0.2-preview.2"];
const LATER = "나중에";
const INSTALL = "설치하고 다시 시작";
const QUESTION = `새 버전 ${NEW}을 설치하고 다시 시작할까요?`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 20_000 }).trim();
const ui = (...args) => run("osascript", [join(HERE, "dialog.applescript"), ...args]);
/** 앱 설정 창에 보이는 것. `settings("press", 이름)` 은 그 버튼을 누른다 */
const settings = (...args) => run("osascript", ["-l", "JavaScript", join(HERE, "screen.js"), ...args]);
// 트레이 아이콘은 mouseDown 때만 메뉴를 붙이므로(tray-icon) 접근성의 click 으로는 열리지 않는다. 진짜 마우스 사건을 보낸다
const CLICK = `ObjC.import("Cocoa");
function run([x, y]) {
  const at = { x: Number(x), y: Number(y) };
  for (const type of [$.kCGEventMouseMoved, $.kCGEventLeftMouseDown, $.kCGEventLeftMouseUp]) {
    $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent($(), type, at, $.kCGMouseButtonLeft));
    delay(0.1);
  }
}`;
async function pickFromTray(label) {
  run("osascript", ["-l", "JavaScript", "-e", CLICK, ...ui("tray-at").split(",")]);
  const items = await until("트레이 메뉴가 열린다", () => ui("tray-items"), 10_000);
  console.log(`트레이: ${items.split("\n").join(" / ")}`);
  ui("tray", label);
}
const shot = (name) => spawnSync("screencapture", ["-x", join(SHOTS, `${name}.png`)]);
const installedVersion = () =>
  run("plutil", ["-extract", "CFBundleShortVersionString", "raw", `${APP}/Contents/Info.plist`]);
const pids = () =>
  spawnSync("pgrep", ["-f", `^${BIN}`], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean);

let failures = 0;
function check(what, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures += 1;
  const line = `${ok ? "통과" : "실패"} ${what}${ok ? "" : ` — ${JSON.stringify(got)}, 바란 것 ${JSON.stringify(want)}`}`;
  console.log(ok ? line : `::error::${line}`);
  appendFileSync(join(SHOTS, "result.txt"), `${line}\n`);
}
async function until(what, pick, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await pick();
    if (value) return value;
    if (Date.now() > end) throw new Error(`${ms / 1000}초 안에 되지 않았다: ${what}`);
    await sleep(500);
  }
}

// ── 시험용 서버 — 앱이 여는 「dodok 서버」 이자 업데이트를 내는 곳

let feed; // 지금 「시험」 채널에 내는 것 { version, signature, bytes }
let stable = "0.0.1"; // 「정식」 채널의 버전
let broken = false; // 업데이트의 물음에 답하지 않는다
let slow = false; // 묶음을 천천히 보낸다
let served = 0; // 묶음을 끝까지 보낸 수
let loads = 0; // 페이지를 연 수
let waiting; // 페이지가 기다리는 다음 명령
const answers = new Map();
const PAGE = `<!doctype html><meta charset="utf-8"><title>update check</title><h1>update check</h1><script>
(async () => {
  for (;;) {
    const next = await fetch("/next").then((r) => r.json()).catch(() => null);
    if (!next) await new Promise((r) => setTimeout(r, 500));
    if (!next?.cmd) continue;
    const { id, cmd } = next;
    let answer;
    try { answer = { value: await window.__TAURI_INTERNALS__.invoke(cmd, {}) }; }
    catch (e) { answer = { error: String(e?.code ?? e) }; }
    await fetch("/answer/" + id, { method: "POST", body: JSON.stringify(answer) });
  }
})();
</script>`;
const server = createServer((req, res) => {
  const json = (body) => res.setHeader("content-type", "application/json").end(JSON.stringify(body));
  const manifest = (version) => ({
    version,
    platforms: {
      "darwin-aarch64": { url: `${ORIGIN}/dodok.app.tar.gz`, signature: feed.signature },
    },
  });
  if (broken && ["/latest.json", "/releases", "/preview.json"].includes(req.url))
    return res.writeHead(503).end();
  if (req.url === "/latest.json") return json(manifest(stable));
  if (req.url === "/preview.json") return json(manifest(feed.version));
  // 러너의 릴리스와 더 낮은 데스크톱 릴리스가 섞인 GitHub 의 목록
  if (req.url === "/releases") {
    const asset = [{ name: "latest.json", browser_download_url: `${ORIGIN}/preview.json` }];
    const other = [{ name: "latest.json", browser_download_url: `${ORIGIN}/wrong.json` }];
    return json([
      { tag_name: "runner-v9.0.0", assets: other },
      { tag_name: "desktop-v0.0.1", assets: other },
      { tag_name: `desktop-v${feed.version}`, prerelease: true, assets: asset },
    ]);
  }
  if (req.url === "/dodok.app.tar.gz") {
    res.setHeader("content-length", feed.bytes.length);
    if (!slow) return res.end(feed.bytes, () => (served += 1));
    let at = 0;
    const step = Math.ceil(feed.bytes.length / 40);
    const timer = setInterval(() => {
      res.write(feed.bytes.subarray(at, (at += step)));
      if (at < feed.bytes.length && slow) return;
      clearInterval(timer);
      res.end(feed.bytes.subarray(at), () => (served += 1));
    }, 500);
    return res.on("close", () => clearInterval(timer));
  }
  if (req.url === "/next") {
    waiting?.json({});
    // 웹뷰의 요청은 1분이면 끊긴다 — 그전에 빈 답을 주어 다시 묻게 한다
    const mine = { json };
    waiting = mine;
    setTimeout(() => {
      if (waiting !== mine) return;
      waiting = undefined;
      json({});
    }, 20_000);
    return;
  }
  if (req.url.startsWith("/answer/")) {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    return req.on("end", () => {
      answers.get(req.url.slice(8))?.(JSON.parse(body));
      json({});
    });
  }
  if (req.url === "/") loads += 1;
  res.setHeader("content-type", "text/html; charset=utf-8").end(PAGE);
});

let calls = 0;
/** 페이지가 앱의 명령을 부르게 하고 그 답을 받는다 */
async function invoke(cmd) {
  await until("페이지가 명령을 기다린다", () => waiting);
  const id = String(++calls);
  const answer = new Promise((resolve) => answers.set(id, resolve));
  waiting.json({ id, cmd });
  waiting = undefined;
  return Promise.race([answer, sleep(15_000).then(() => ({ error: "timeout" }))]);
}

// ── 앱

function quit() {
  for (const pid of pids()) process.kill(Number(pid));
}
async function start(name, settings = {}) {
  quit();
  await until("앞의 앱이 끝난다", () => pids().length === 0);
  rmSync(APP, { recursive: true, force: true });
  run("ditto", [join(OUT_DIR, "old/dodok.app"), APP]);
  rmSync(CONFIG, { recursive: true, force: true });
  mkdirSync(CONFIG, { recursive: true });
  writeFileSync(join(CONFIG, "server.json"), JSON.stringify({ origin: ORIGIN }));
  // 로그인 항목은 등록하지 않는다. 나머지는 기본값이다
  writeFileSync(join(CONFIG, "settings.json"), JSON.stringify({ autostart: false, ...settings }));
  served = 0;
  loads = 0;
  waiting = undefined;
  const log = join(SHOTS, `${name}.log`);
  run("open", ["--stdout", log, "--stderr", log, APP]);
  await until("앱이 서버의 페이지를 연다", () => loads > 0);
  return () => (existsSync(log) ? readFileSync(log, "utf8") : "");
}
/**
 * 앱 설정 창에 바라는 글이 보이고 확인이 끝날 때까지. 그때 보이는 것 전부를 돌려준다. 창을 열면 앱이 다시 확인하는데, 그동안 글은 앞의
 * 확인이 남긴 그대로이고 버튼만 「확인 중…」으로 바뀌어 잠긴다
 */
const screenShows = (words) =>
  until(`앱 설정 창에 「${words}」`, () => {
    const text = settings();
    return text.includes(words) && !text.includes("[확인 중…") && text.split("\n").filter(Boolean);
  });
/** 업데이트 묶음의 버튼 — 「업데이트 채널」 앞까지다 */
const updateButtons = (screen) =>
  screen.slice(0, screen.indexOf("업데이트 채널")).filter((line) => line.startsWith("["));
const dark = (on) =>
  run("osascript", [
    "-e",
    `tell application "System Events" to tell appearance preferences to set dark mode to ${on}`,
  ]);
/** 앱 설정 창만 두 테마로 찍는다 */
async function pictures(name) {
  for (const theme of ["light", "dark"]) {
    dark(theme === "dark");
    await sleep(1_500);
    spawnSync("screencapture", ["-x", "-R", ui("screen-at"), join(SHOTS, `window-${name}-${theme}.png`)]);
  }
  dark(false);
}
async function toFront() {
  ui("activate", "dodok");
  await until("dodok 이 앞에 온다", () => ui("front") === "dodok");
  await sleep(1_000);
}

/** 다른 앱을 앞에 두고, 받는 동안 아무것도 끼어들지 않는지 본다 */
async function downloadQuietly(expectServed) {
  run("open", ["-a", "Finder"]);
  await until("Finder 가 앞에 온다", () => ui("front") === "Finder");
  const seen = new Set();
  const look = () => {
    seen.add(`앞 ${ui("front")}`);
    const dialogs = ui("list");
    if (dialogs) seen.add(dialogs);
  };
  await until("묶음을 받아 간다", () => (look(), served >= expectServed), 60_000);
  for (let i = 0; i < 6; i++) {
    await sleep(1_000);
    look();
  }
  check("저절로 받는 동안 창도 뜨지 않고 앞의 앱도 그대로다", [...seen], ["앞 Finder"]);
}

async function goodUpdate() {
  console.log("## 맞는 묶음");
  await start("good");
  check("옛 버전으로 시작한다", installedVersion(), OLD);
  await downloadQuietly(1);
  check("페이지가 받아 둔 버전을 읽는다", await invoke("update_state"), {
    value: { version: NEW, ready: true },
  });
  check("앞에 있지 않으면 묻지 않는다", [await invoke("update_ask"), ui("list")], [{ value: false }, ""]);
  check(
    "앞에 있지 않으면 앱 설정 창도 열지 않는다",
    [await invoke("open_app_settings"), settings()],
    [{ value: false }, ""],
  );

  await toFront();
  check("앞에 있으면 앱 설정 창을 연다", await invoke("open_app_settings"), { value: true });
  const ready = await screenShows("업데이트를 설치할 수 있습니다");
  check(
    "창은 두 버전과 할 일을 보인다",
    [ready.includes(OLD), ready.includes(NEW), updateButtons(ready)],
    [true, true, ["[설치하고 다시 시작]", "[새 버전에서 바뀐 점]"]],
  );
  await pictures("ready");
  ui("screen-close");
  await until("창이 닫힌다", () => settings() === "");
  check(
    "닫자마자 다시 불러도 열지 않는다",
    [await invoke("open_app_settings"), settings()],
    [{ value: false }, ""],
  );
  await toFront();
  const before = pids();
  check("앞에 있으면 확인 창을 연다", await invoke("update_ask"), { value: true });
  const text = await until("확인 창", () => ui("list"));
  shot("good-question");
  check(
    "창은 버전과 두 버튼을 보인다",
    [text.includes(QUESTION), text.includes(`[${INSTALL}]`), text.includes(`[${LATER}]`)],
    [true, true, true],
  );
  await invoke("update_ask");
  await sleep(1_000);
  check("또 불러도 창은 하나다", ui("list").split("\n").length, 1);
  ui("press", LATER);
  await sleep(2_000);
  check("「나중에」 면 설치하지 않는다", [installedVersion(), pids(), ui("list")], [OLD, before, ""]);
  check("곧바로 다시 불러도 열지 않는다", [await invoke("update_ask"), ui("list")], [{ value: false }, ""]);

  await sleep(61_000);
  ui("activate", "dodok");
  await sleep(1_000);
  check("1분 뒤에는 다시 연다", await invoke("update_ask"), { value: true });
  await until("확인 창", () => ui("list"));
  loads = 0;
  ui("press", INSTALL);
  await until("새 앱이 페이지를 연다", () => loads > 0, 60_000);
  await sleep(2_000);
  shot("good-restarted");
  const after = pids();
  check("새 버전으로 바뀌었다", installedVersion(), NEW);
  check(
    "앱 하나가 새로 떴고 창이 보인다",
    [after.length, after[0] !== before[0], ui("windows", "dodok")],
    [1, true, "1"],
  );
  check("사람이 누른 다시 시작이라 새 앱이 앞에 온다", ui("front"), "dodok");
  check(
    "설치된 앱의 서명이 온전하다",
    spawnSync("codesign", ["--verify", "--deep", "--strict", APP]).status,
    0,
  );
  await sleep(15_000);
  check("새 앱은 최신이라 아무것도 알리지 않는다", await invoke("update_state"), { value: null });
}

async function refused(name, what, bad) {
  console.log(`## ${what}`);
  feed = bad;
  const log = await start(name);
  const before = pids();
  await downloadQuietly(1);
  check("받아 두지 않았다", await invoke("update_state"), { value: { version: bad.version, ready: false } });
  await toFront();
  check("페이지가 불러도 묻지 않는다", [await invoke("update_ask"), ui("list")], [{ value: false }, ""]);

  // 사람이 트레이에서 하는 길도 같은 것을 거절한다
  await pickFromTray(`업데이트 ${bad.version} 설치`);
  const told = await screenShows("서명이 맞지 않아 설치하지 않았습니다");
  check("왜 받아 두지 않았는지 창이 말한다", updateButtons(told), [
    "[다운로드]",
    "[지금 확인]",
    "[새 버전에서 바뀐 점]",
  ]);
  settings("press", "다운로드");
  await until("한 번 더 받는다", () => served >= 2);
  await sleep(2_000);
  await screenShows("서명이 맞지 않아 설치하지 않았습니다");
  shot(`${name}-refused`);
  check("옛 버전 그대로다", [installedVersion(), pids(), ui("list")], [OLD, before, ""]);
  console.log(log().trim());
}

/** 앱 설정 창의 상태를 하나씩 지나, 그 창에서 설치한다 */
async function everyState() {
  console.log("## 앱 설정 창");
  // 옛 앱이 처음 켜질 때 스스로 적던 모양
  await start("states", { updateCheck: true, updateChannel: "stable" });
  await toFront();
  ui("app-menu", "업데이트 확인…");
  const ahead = await screenShows("새 정식 버전이 없습니다");
  check(
    "정식 채널의 시험 버전은 까닭과 할 일을 안다",
    [ahead.includes(`${stable}(정식)`), updateButtons(ahead)],
    [true, ["[시험 채널로 바꾸기]", "[지금 확인]"]],
  );
  await pictures("preview-on-stable");
  ui("screen-close");
  await until("창이 닫힌다", () => settings() === "");
  ui("app-menu", "앱 설정…");
  await screenShows("새 정식 버전이 없습니다");

  slow = true;
  settings("press", "시험 채널로 바꾸기");
  const loading = await screenShows("새 버전을 다운로드하는 중…");
  check("받는 동안은 누를 것이 없다", updateButtons(loading), ["[새 버전에서 바뀐 점]"]);
  await sleep(3_000);
  await pictures("downloading");
  check(
    "채널을 고른 대로 저장했다",
    JSON.parse(readFileSync(join(CONFIG, "settings.json"), "utf8")).updateChannel,
    "preview",
  );
  slow = false;
  await screenShows("업데이트를 설치할 수 있습니다");

  await start("off", { updateChannel: "preview", updateCheck: false });
  await toFront();
  ui("app-menu", "앱 설정…");
  const off = await screenShows("자동 확인이 꺼져 있습니다");
  check("자동 확인이 꺼져 있다고 말한다", updateButtons(off), ["[지금 확인]"]);
  await pictures("off");
  broken = true;
  settings("press", "지금 확인");
  const failed = await screenShows("업데이트를 확인하지 못했습니다");
  check(
    "확인하지 못한 까닭과 다시 하는 버튼",
    [failed.includes("잠시 뒤 다시 시도하세요."), updateButtons(failed)],
    [true, ["[다시 시도]"]],
  );
  await pictures("failed");
  broken = false;
  settings("press", "다시 시도");
  const found = await screenShows("새 버전이 있습니다");
  check(
    "자동 확인을 껐으면 받지 않고 알린다",
    [updateButtons(found), served],
    [["[다운로드]", "[지금 확인]", "[새 버전에서 바뀐 점]"], 0],
  );
  await pictures("found");
  settings("press", "다운로드");
  await screenShows("업데이트를 설치할 수 있습니다");
  loads = 0;
  settings("press", "설치하고 다시 시작");
  await until("새 앱이 페이지를 연다", () => loads > 0, 60_000);
  await sleep(2_000);
  check("창에서 눌러 새 버전이 됐다", [installedVersion(), ui("list")], [NEW, ""]);
  await toFront();
  ui("app-menu", "업데이트 확인…");
  const latest = await screenShows("최신 버전입니다");
  check("새 앱은 최신이라고 말한다", updateButtons(latest), ["[지금 확인]", "[현재 버전에서 바뀐 점]"]);
  await pictures("latest");
}

mkdirSync(SHOTS, { recursive: true });
const bytes = readFileSync(join(OUT_DIR, "new/dodok.app.tar.gz"));
const signature = readFileSync(join(OUT_DIR, "new/dodok.app.tar.gz.sig"), "utf8");
const good = { version: NEW, signature, bytes };
const flipped = Buffer.from(bytes);
flipped[Math.floor(bytes.length / 2)] ^= 1;

await new Promise((resolve) => server.listen(Number(PORT), "127.0.0.1", resolve));
const steps = [
  async () => ((feed = good), goodUpdate()),
  () => refused("flipped", "한 바이트를 바꾼 묶음", { ...good, bytes: flipped }),
  // 서명은 진짜지만 그 서명에 적힌 버전이 다르다 — 옛 묶음을 새 버전이라고 속이는 것
  () => refused("renamed", "버전을 속인 묶음", { ...good, version: "0.0.3" }),
  async () => ((feed = good), everyState()),
];
for (const step of steps) {
  try {
    await step();
  } catch (error) {
    check(`끝까지 갔다(${error.message})`, false, true);
    shot(`stopped-${failures}`);
  }
}
quit();
console.log(failures === 0 ? "모두 통과" : `실패 ${failures}`);
process.exit(failures === 0 ? 0 : 1);
