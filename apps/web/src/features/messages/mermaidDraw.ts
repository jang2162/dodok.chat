import mermaid from "mermaid";

/** 틀 안에서 그리는 함수 — 밖(mermaidFrame.ts)이 `contentWindow` 에서 부른다 */
export type MermaidDraw = (source: string, dark: boolean) => Promise<string>;

declare global {
  interface Window {
    dodokMermaidDraw?: MermaidDraw;
  }
}

/**
 * 시간이 가지 수의 제곱 넘게 느는 종류라 줄 수로 막는다. 종류는 Mermaid 에게 묻는다 —
 * 머리 설정·지시문·주석 뒤에 종류가 오므로 밖에서 글만 보고 정하면 빗나간다
 */
export const MINDMAP_MAX_LINES = 100;
const isLongMindmap = async (source: string) =>
  source.includes("mindmap") &&
  source.split(/[\r\n]+/).filter((line) => line.trim()).length > MINDMAP_MAX_LINES &&
  (await mermaid.parse(source)).diagramType === "mindmap";

let seq = 0;

/**
 * 이 모듈은 앱이 아니라 가둔 틀 안에서만 돈다. 여기서 불러야 `new Image()` 와 글자 재기가 틀의 CSP 를 따른다 —
 * 앱이 불러 틀 안에 그리면 앱 문서의 CSP(img-src https:)로 요청이 나간다
 */
window.dodokMermaidDraw = async (source, dark) => {
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    suppressErrorRendering: true,
    // 원문의 머리 설정·init 이 바꾸지 못하는 키(중첩된 자리도 같다). 앞은 Mermaid 의 기본 목록이다
    secure: [
      "secure",
      "securityLevel",
      "startOnLoad",
      "maxTextSize",
      "suppressErrorRendering",
      "maxEdges",
      "htmlLabels",
    ],
    theme: dark ? "dark" : "default",
    // 글자 폭은 이 틀에서 재고 그림은 <img> 안에서 보인다 — 양쪽에 다 있는 시스템 글꼴이어야 글자가 상자를 넘지 않는다
    fontFamily: '-apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
  });
  if (await isLongMindmap(source)) throw new Error("너무 긴 mindmap");
  const stage = document.createElement("div");
  document.body.append(stage);
  try {
    return (await mermaid.render(`mermaid-${++seq}`, source, stage)).svg;
  } finally {
    stage.remove();
  }
};
