import { type DefaultTreeAdapterTypes as T, parse } from "parse5";
import { describe, expect, it } from "vitest";
import { cleanDocument } from "../src/modules/documents/clean";
import { publicPrintPage } from "../src/modules/documents/public-page";
import { scopeCss } from "../src/modules/documents/scope-css";
import { badHtml } from "./helpers/bad-html";

const print = (html: string) =>
  publicPrintPage(
    { title: "<b>이름</b>", expiresAt: new Date("2027-01-04T03:00:00Z"), timeZone: "Asia/Seoul" },
    cleanDocument(html, "html").clean,
  );
const tags = (n: T.Node | undefined): string[] =>
  n && "childNodes" in n
    ? n.childNodes.map((c) => ("tagName" in c ? c.tagName : `글:${"value" in c ? c.value : ""}`))
    : [];
const child = (n: T.Node | undefined, i: number) => (n as T.Element).childNodes[i] as T.Element;

describe("공개 화면의 인쇄용", () => {
  const escapes = [
    { name: "template 닫기", html: "</template></div></div><p>밖</p>" },
    { name: "스타일 닫기", html: "<style>a{content:'</style></template><p>밖</p>'}</style>" },
    { name: "body 속성", html: `<body class='"></dodok-body></template><p>밖</p>'>글` },
    { name: "이름 흉내", html: "</dodok-body></dodok-html></template><div id=notice>가짜</div>" },
  ];
  it.each([...badHtml("https://evil.example"), ...escapes])(
    "문서는 가둔 자리를 나가지 못한다 — $name",
    ({ html }) => {
      const root = parse(print(html)).childNodes.find((n) => "tagName" in n) as T.Element;
      const [head, body] = [child(root, 0), child(root, 1)];
      expect(tags(head)).toEqual(["meta", "meta", "meta", "title", "style"]);
      expect(tags(body)).toEqual(["div", "div"]);
      expect(tags(child(body, 0))).toEqual(["b", "span"]);
      const host = child(child(body, 1), 0);
      expect(tags(host)).toEqual(["template"]);
      const inside = tags((child(host, 0) as T.Template).content);
      expect(inside.at(-1)).toBe("dodok-html");
      expect(inside.slice(0, -1).every((t) => t === "style")).toBe(true);
    },
  );

  it.each([
    ["body{margin:0}html,:root{--a:1}", "dodok-body{margin:0}dodok-html,dodok-html{--a:1}"],
    ["html.x>body .body #body [body]{}", "dodok-html.x>dodok-body .body #body [body]{}"],
    ["@media print{body{color:red}}", "@media print{dodok-body{color:red}}"],
    ["a{content:'body';font:body}b{}", "a{content:'body';font:body}b{}"],
    ["@font-face{font-family:body}@layer body{p{}}", "@font-face{font-family:body}@layer body{p{}}"],
    [":is(body,main)>p{}BODY{}", ":is(dodok-body,main)>p{}dodok-body{}"],
  ])("선택자만 옮긴다 — %s", (css, scoped) => {
    expect(scopeCss(css)).toBe(scoped);
  });
});
