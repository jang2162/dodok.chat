// 데스크톱 앱의 업데이트를 끝까지 본다 — 진짜 앱, 진짜 확인 창, 진짜 설치와 다시 시작. 앱에는 시험을 위한 길이 없다: 페이지는
// 서버의 웹과 똑같이 update_state 와 update_ask 만 부르고, 확인 창의 버튼은 System Events 로 누른다.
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
const [OLD, NEW] = ["0.0.1", "0.0.2"];
const LATER = "나중에";
const INSTALL = "설치하고 다시 시작";
const QUESTION = `새 버전 ${NEW}을 설치하고 다시 시작할까요?`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 20_000 }).trim();
const ui = (...args) => run("osascript", [join(HERE, "dialog.applescript"), ...args]);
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

let feed; // 지금 내는 것 { version, signature, bytes }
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
  if (req.url === "/latest.json")
    return json({
      version: feed.version,
      platforms: {
        "darwin-aarch64": { url: `${ORIGIN}/dodok.app.tar.gz`, signature: feed.signature },
      },
    });
  if (req.url === "/dodok.app.tar.gz")
    return res.setHeader("content-length", feed.bytes.length).end(feed.bytes, () => (served += 1));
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
async function start(name) {
  quit();
  await until("앞의 앱이 끝난다", () => pids().length === 0);
  rmSync(APP, { recursive: true, force: true });
  run("ditto", [join(OUT_DIR, "old/dodok.app"), APP]);
  rmSync(CONFIG, { recursive: true, force: true });
  mkdirSync(CONFIG, { recursive: true });
  writeFileSync(join(CONFIG, "server.json"), JSON.stringify({ origin: ORIGIN }));
  // 로그인 항목은 등록하지 않는다. 나머지는 기본값이다
  writeFileSync(join(CONFIG, "settings.json"), JSON.stringify({ autostart: false }));
  served = 0;
  loads = 0;
  waiting = undefined;
  const log = join(SHOTS, `${name}.log`);
  run("open", ["--stdout", log, "--stderr", log, APP]);
  await until("앱이 서버의 페이지를 연다", () => loads > 0);
  return () => (existsSync(log) ? readFileSync(log, "utf8") : "");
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

  ui("activate", "dodok");
  await until("dodok 이 앞에 온다", () => ui("front") === "dodok");
  await sleep(1_000);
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
  ui("activate", "dodok");
  await until("dodok 이 앞에 온다", () => ui("front") === "dodok");
  await sleep(1_000);
  check("페이지가 불러도 묻지 않는다", [await invoke("update_ask"), ui("list")], [{ value: false }, ""]);

  // 사람이 트레이에서 하는 길도 같은 것을 거절한다
  await pickFromTray(`업데이트 ${bad.version} 설치`);
  await until("받을지 묻는 창", () => ui("list").includes("다운로드할까요?"));
  ui("press", "다운로드");
  const told = await until("거절을 알리는 창", () => {
    const text = ui("list");
    return text && !text.includes("다운로드할까요?") && text;
  });
  shot(`${name}-refused`);
  check("서명이 맞지 않는다고 알린다", told.includes("서명이 맞지 않아 설치하지 않았습니다"), true);
  check("옛 버전 그대로다", [installedVersion(), pids()], [OLD, before]);
  ui("dismiss");
  console.log(log().trim());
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
