// 데스크톱 앱의 패스키 로그인을 진짜 macOS 에서 끝까지 본다 — 앱이 여는 주소, 브라우저에서 패스키로 확인, macOS 가 앱에 넘기는 링크, 앱의
// 로그인. 남의 링크와 꺼져 있던 앱, 기록에 남는 것도 본다. 지문만 흉내다(크로미움의 가상 인증기). 이어서 공개된 옛 앱들을 같은 서버에 붙인다.
// /Applications 를 고치고 창을 띄우므로 GitHub 의 컴퓨터에서만 돌린다
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ACCOUNT, asked, inPage, ORIGIN, seen, startProxy } from "../desktop-published-check/proxy.mjs";

if (process.env.GITHUB_ACTIONS !== "true") {
  console.error("/Applications 를 고치고 창을 띄운다 — GitHub Actions 에서만 돌린다");
  process.exit(2);
}
/** APP_SRC 지금 앱(디버그), OLD_APPS 공개된 앱들의 폴더(<버전>/dodok.app), SERVER_LOG 서버의 기록 */
const { APP_SRC, OLD_APPS, OLD_VERSIONS, SERVER_LOG, OUT_DIR } = process.env;
const HERE = dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(join(HERE, "../../apps/server/package.json"))("playwright-core");
const DIALOG = join(HERE, "../desktop-update-check/dialog.applescript");
const APP = "/Applications/dodok.app";
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const OPENED = join(OUT_DIR, "opened.txt");
const PASSKEY = "패스키로 로그인";
const FINISH = "/api/auth/app-sign-in/finish";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 20_000 }).trim();
const shot = (name) => spawnSync("screencapture", ["-x", join(OUT_DIR, `${name}.png`)]);
let failures = 0;
function check(what, ok, got = "") {
  if (!ok) failures += 1;
  console.log(ok ? `통과 ${what}` : `::error::실패 ${what} ${String(got).slice(0, 300)}`);
}
async function until(pick, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const value = pick();
    if (value) return value;
  }
}
const opened = () => (existsSync(OPENED) ? readFileSync(OPENED, "utf8").trim().split("\n") : []);
const finishes = () => asked.filter((url) => url === FINISH).length;
const now = () => seen.at(-1);

/** 앱을 깔고 이 서버에 연결해 둔다 */
function install(source, identifier) {
  spawnSync("pkill", ["-x", "dodok"]);
  rmSync(APP, { recursive: true, force: true });
  run("ditto", [source, APP]);
  run(LSREGISTER, ["-f", APP]);
  const config = join(homedir(), "Library/Application Support", identifier);
  rmSync(config, { recursive: true, force: true });
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "server.json"), JSON.stringify({ origin: ORIGIN }));
  writeFileSync(join(config, "settings.json"), JSON.stringify({ autostart: false }));
}
/** 앱을 띄우고 로그인 화면이 뜰 때까지 기다린다. 링크를 주면 링크로 띄운다 */
async function launch(log, link) {
  spawnSync("pkill", ["-x", "dodok"]);
  await sleep(1_000);
  seen.length = 0;
  run("open", link ? [link] : ["--stdout", log, "--stderr", log, APP]);
  return until(() => now()?.path === "/login" && now().page.includes("로그인") && now(), 60_000);
}

mkdirSync(OUT_DIR, { recursive: true });
rmSync(OPENED, { force: true });
await startProxy({ signedIn: false });
// 디버그 앱은 브라우저를 여는 대신 그 주소를 이 파일에 적는다. 링크로 켜진 앱도 받도록 로그인 세션 전체에 둔다
run("launchctl", ["setenv", "DODOK_DESKTOP_EXTERNAL_LOG", OPENED]);

// 창이 없는 크로미움이라 dodok:// 를 열지 묻는 창도 없다. 링크는 아래에서 open 으로 macOS 에 넘긴다
const browser = await chromium.launch();
const page = await (await browser.newContext({ locale: "ko-KR" })).newPage();
page.setDefaultTimeout(20_000);
const cdp = await page.context().newCDPSession(page);
const links = [];
await cdp.send("Page.enable");
cdp.on("Page.frameRequestedNavigation", ({ url }) => url.startsWith("dodok:") && links.push(url));
await cdp.send("WebAuthn.enable");
await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: {
    protocol: "ctap2",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    automaticPresenceSimulation: true,
  },
});
const press = (name) => page.getByRole("button", { name, exact: true }).click();
/** 앱이 연 주소를 브라우저에서 열어 패스키로 확인하고, 앱으로 돌아가는 링크를 받는다 */
async function confirm(url) {
  await page.goto(`${ORIGIN}/login`);
  await page.goto(url);
  await press("패스키로 확인");
  const before = links.length;
  await press("dodok 앱으로 돌아가기");
  return until(() => links[before]);
}
/** 앱에서 버튼을 누르고, 앱이 브라우저로 연 주소를 받는다 */
async function start() {
  const before = opened().length;
  inPage({ press: PASSKEY });
  return until(() => opened()[before]);
}

try {
  console.log("## 브라우저에서 패스키를 등록한다");
  await page.goto(`${ORIGIN}/login`);
  await page.getByLabel("이메일 또는 사용자 이름").fill(ACCOUNT.login);
  await page.getByLabel("비밀번호").first().fill(ACCOUNT.password);
  await page.getByLabel("비밀번호").first().press("Enter");
  await page.getByTestId("page-home").waitFor();
  await page.goto(`${ORIGIN}/settings/security`);
  await press("패스키 추가");
  await page
    .getByRole("button", { name: /패스키 삭제/ })
    .first()
    .waitFor();
  await page.context().clearCookies();

  console.log("## 앱에서 시작해 브라우저에서 확인하고 돌아온다");
  install(APP_SRC, "com.develma.dodok.dev");
  const log = join(OUT_DIR, "app.log");
  const login = await launch(log);
  check("앱의 로그인 화면에 패스키 버튼이 있다", login?.page.includes(PASSKEY), now()?.page);
  const url = await start();
  check(
    "앱은 저장된 서버의 확인 화면만 연다",
    /^http:\/\/localhost:18231\/sign-in\/app#[\w.-]+$/.test(url),
    url,
  );
  await until(() => now().page.includes("브라우저에서 확인하세요"));
  shot("1-waiting");
  const link = await confirm(url);
  check("브라우저가 앱으로 돌아가는 링크를 연다", link?.startsWith("dodok://sign-in?"), link);
  const at = new URL(link).searchParams;
  const changed = (name, value) => {
    const other = new URLSearchParams(at);
    other.set(name, value);
    return `dodok://sign-in?${other}`;
  };
  for (const [what, odd] of [
    ["다른 서버의 링크", changed("server", "https://other.example.com")],
    ["포트만 다른 서버의 링크", changed("server", "http://localhost:18232")],
    ["이 앱이 시작하지 않은 요청의 링크", changed("request", "A".repeat(22))],
  ]) {
    run("open", [odd]);
    await sleep(2_500);
    check(`${what}로는 아무것도 보내지 않는다`, finishes() === 0 && now().path === "/login", now().path);
  }
  run("open", ["-a", "Finder"]);
  await sleep(1_000);
  run("open", [link]);
  await until(() => now().path !== "/login");
  check("링크로 돌아온 앱이 로그인된다", now().path !== "/login" && finishes() === 1, now().page);
  const front = run("osascript", [DIALOG, "front"]);
  check("앱이 앞으로 나온다", front === "dodok", front);
  shot("2-signed-in");
  const session = await page.evaluate(async () => (await fetch("/api/v1/auth/me")).status);
  check("확인한 브라우저는 로그인되지 않는다", session === 401, session);

  console.log("## 앱이 꺼져 있을 때 링크가 온다");
  inPage({ signOut: true });
  await until(() => now().path === "/login" && now().page.includes(PASSKEY));
  const late = await confirm(await start());
  const cold = await launch(undefined, late);
  check("링크로 켜진 앱은 로그인 화면을 보인다", cold?.page.includes(PASSKEY), now()?.page);
  await sleep(2_500);
  check("기다리는 요청이 없어 아무것도 보내지 않는다", finishes() === 1, finishes());
  const again = await confirm(await start());
  run("open", [again]);
  await until(() => now().path !== "/login");
  check("거기서 다시 시작해 로그인할 수 있다", now().path !== "/login" && finishes() === 2, now().page);

  console.log("## 기록에 남는 것");
  const secrets = [link, late, again].flatMap((l) => {
    const q = new URL(l).searchParams;
    return [q.get("request"), `code=${q.get("code")}`];
  });
  secrets.push(
    ...opened()
      .map((line) => line.split("#")[1])
      .filter(Boolean),
  );
  const show = ["show", "--last", "15m", "--style", "compact", "--predicate", 'process == "dodok"'];
  const system = execFileSync("log", show, { encoding: "utf8", timeout: 60_000, maxBuffer: 1 << 28 });
  const left = (text) => secrets.filter((secret) => text.includes(secret)).length;
  check("앱의 기록에 요청과 숫자가 없다", left(existsSync(log) ? readFileSync(log, "utf8") : "") === 0);
  const lines = system.split("\n").length;
  check(`macOS 의 앱 기록(${lines}줄)에 요청과 숫자가 없다`, lines > 20 && left(system) === 0, left(system));
  const server = readFileSync(SERVER_LOG, "utf8");
  check("서버의 기록에 요청과 숫자가 없다", server.includes(FINISH) && left(server) === 0);

  for (const version of OLD_VERSIONS.split(" ")) {
    console.log(`## 공개된 앱 ${version}`);
    install(join(OLD_APPS, version, "dodok.app"), "com.develma.dodok");
    const old = await launch(join(OUT_DIR, `old-${version}.log`));
    const told = await until(() => now()?.page.includes("앱을 업데이트하세요"), 10_000);
    check("업데이트하라고 알린다", told, old?.page);
    check("패스키 버튼이 없다", old && !now().page.split("\n").includes(PASSKEY), now()?.page);
    shot(`old-${version}`);
  }
} catch (error) {
  check("끝까지 돈다", false, error.stack);
  shot("stopped-app");
  await page.screenshot({ path: join(OUT_DIR, "stopped-browser.png") }).catch(() => {});
}
// 중간에 멈춰도 여기서 끝낸다. 주소에는 요청이 들어 있다 — 올리는 결과에 남기지 않는다
spawnSync("pkill", ["-x", "dodok"]);
run("launchctl", ["unsetenv", "DODOK_DESKTOP_EXTERNAL_LOG"]);
rmSync(OPENED, { force: true });
await browser.close();
process.exit(failures === 0 ? 0 : 1);
