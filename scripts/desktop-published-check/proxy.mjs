// 앱과 서버 사이(18231 → 3000). 로그인 쿠키를 넣고, 앱의 페이지에 읽는 스크립트 하나를 더한다. 나머지는 서버의 것 그대로다
import http from "node:http";
import net from "node:net";

export const ORIGIN = "http://localhost:18231";
const UP = { host: "127.0.0.1", port: 3000 };
/** serve.sh 가 만든 계정 */
export const ACCOUNT = { login: "checker", password: "published-check-password" };

/** 페이지가 1초마다 알려 온 것. 마지막이 지금이다 */
export const seen = [];
/** 앱과 브라우저가 보낸 요청의 주소 */
export const asked = [];
let todo; // 페이지에서 한 번 할 것

/** 페이지에서 한 번 할 것 — `{ path }` 옮기기, `{ click }` 선택자 누르기, `{ press }` 그 글의 버튼 누르기, `{ signOut }` 로그아웃 */
export const inPage = (what) => (todo = what);

const SCRIPT = `
const text = (selector) => document.querySelector(selector)?.innerText.replace(/\\s+/g, " ").trim() ?? null;
setInterval(async () => {
  const report = {
    path: location.pathname,
    page: document.body.innerText,
    update: text("[data-testid=desktop-update]"),
    settings: text('nav[aria-label="설정"] li:last-child'),
    toast: text("[role=region] [role=status], [data-sonner-toast]"),
  };
  const next = await fetch("/__check", { method: "POST", body: JSON.stringify(report) }).then((r) => r.json()).catch(() => null);
  if (next?.path) location.href = next.path;
  if (next?.click) document.querySelector(next.click)?.click();
  if (next?.press) [...document.querySelectorAll("button")].find((b) => b.innerText.trim() === next.press)?.click();
  if (next?.signOut) fetch("/api/auth/sign-out", { method: "POST" }).then(() => (location.href = "/login"));
}, 1000);`;

async function login() {
  const reply = await fetch(`http://${UP.host}:${UP.port}/api/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify(ACCOUNT),
  });
  if (!reply.ok) throw new Error(`로그인 ${reply.status}`);
  return reply.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

/** `signedIn: false` 면 쿠키를 넣지 않는다 — 앱과 브라우저가 저마다 자기 것을 쓴다 */
export async function startProxy({ signedIn = true } = {}) {
  const forced = signedIn ? { cookie: await login() } : {};
  const server = http.createServer((req, res) => {
    if (req.url === "/__check.js") return res.setHeader("content-type", "text/javascript").end(SCRIPT);
    if (req.url === "/__check") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      return req.on("end", () => {
        seen.push({ at: Date.now(), ...JSON.parse(body) });
        res.end(JSON.stringify(todo ?? null));
        todo = undefined;
      });
    }
    asked.push(req.url);
    const headers = { ...req.headers, ...forced, "accept-encoding": "identity" };
    const up = http.request({ ...UP, method: req.method, path: req.url, headers }, (reply) => {
      // 앱의 웹뷰가 아니라 크로미움이면 그대로 둔다 — 앱이 보는 것만 읽는다
      const chrome = req.headers["user-agent"]?.includes("Chrome/");
      if (chrome || !String(reply.headers["content-type"]).startsWith("text/html")) {
        res.writeHead(reply.statusCode, reply.headers);
        return reply.pipe(res);
      }
      let html = "";
      reply.setEncoding("utf8");
      reply.on("data", (chunk) => (html += chunk));
      reply.on("end", () => {
        const { "content-length": _, ...rest } = reply.headers;
        res.writeHead(reply.statusCode, rest);
        res.end(html.replace("</head>", '<script type="module" src="/__check.js"></script></head>'));
      });
    });
    up.on("error", () => res.destroy());
    req.pipe(up);
  });
  server.on("upgrade", (req, socket, head) => {
    const up = net.connect(UP.port, UP.host, () => {
      const headers = Object.entries({ ...req.headers, ...forced }).map(
        ([name, value]) => `${name}: ${value}`,
      );
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
      up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  await new Promise((resolve) => server.listen(18231, resolve));
}
