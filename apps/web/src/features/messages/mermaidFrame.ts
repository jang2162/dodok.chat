import type { MermaidDraw } from "./mermaidDraw";
import drawUrl from "./mermaidDraw?worker&url";

/** 그리는 틀 하나. `broken` 은 틀이 딴 문서로 바뀌면 거절된다 — 끝나지 않을 그리기를 기다리지 않게 */
export type MermaidFrame = { draw: MermaidDraw; broken: Promise<never>; remove: () => void };

/**
 * 에이전트 글은 믿을 수 없는 입력이고 Mermaid 는 그리는 동안 문서에 요소를 만들어 바깥 주소로 요청을 낸다.
 * 그래서 이 CSP 를 건 문서 안에서만 그린다. 틀은 앱 문서의 CSP 도 물려받으므로 둘을 다 지나야 한다.
 * script-src 에 같은 출처를 두 번 적는다 — Firefox 는 srcdoc 문서의 'self' 를 앱 출처로 보지 않아 우리 조각까지 막는다
 */
const csp = () =>
  `default-src 'none'; script-src 'self' ${location.origin}; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`;

/** 조각을 받지 못한 채 매달리면 뒤의 그림이 모두 기다린다 */
const LOAD_MS = 30_000;

/** 숨긴 틀을 만들고 그 안에서 Mermaid 를 불러온다. 불러오지 못하면 틀을 걷고 거절한다 */
export async function openMermaidFrame(): Promise<MermaidFrame> {
  const frame = document.createElement("iframe");
  // 최상위 이동·팝업·폼을 막는다. allow-same-origin 이 없으면 틀의 출처가 사라져 우리 조각도 'self' 가 아니게 된다
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  // display: none 이면 글자를 재지 못한다. 폭은 본문 상한(64rem): 간트처럼 부모 폭에 맞춰 그리는 종류가 읽는다
  frame.style.cssText =
    "position:fixed;top:0;left:0;width:1024px;height:0;border:0;visibility:hidden;pointer-events:none";
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp()}"><style>body{margin:0}</style><script type="module" src="${drawUrl.replaceAll("&", "&amp;")}"></script></head><body></body></html>`;
  const remove = () => frame.remove();

  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, LOAD_MS);
    const onLoad = () => {
      clearTimeout(timer);
      resolve();
    };
    frame.addEventListener("load", onLoad, { once: true });
    document.body.append(frame);
  });
  const draw = frame.contentWindow?.dodokMermaidDraw;
  if (!draw) {
    remove();
    throw new Error("Mermaid를 불러오지 못했습니다");
  }
  const broken = new Promise<never>((_, reject) => {
    frame.addEventListener("load", () => reject(new Error("그리는 틀이 바뀌었다")), { once: true });
  });
  broken.catch(() => {});
  return { draw, broken, remove };
}
