import { type MermaidFrame, openMermaidFrame } from "./mermaidFrame";

/** 그리는 동안 화면이 멈춘다. mindmap 의 줄 수 한도는 종류를 아는 틀 안(mermaidDraw.ts)에 있다 */
export const MERMAID_MAX_CHARS = 8_000;
/** 그림 하나에 주는 시간 — 불러오는 시간은 세지 않는다(느린 망에서 첫 그림만 실패하지 않게) */
export const MERMAID_DRAW_MS = 10_000;

/**
 * 멈춤 표시 — 짧은 원문도 탭을 멈출 수 있고(`space:300000` 하나로 분 단위), 같은 스레드라 도는 중에는 끊지 못한다.
 * 그래서 그리기 직전에 적고 제때 끝나면 지운다. 남아 있으면 그 원문은 이 기기에서 다시 그리지 않는다.
 * 원문은 대화 내용이라 적지 않는다. 판이 다르면 모두 버린다 — Mermaid 를 올리면 나아졌을 수 있다
 */
export const MERMAID_STUCK_KEY = "dodok.mermaidStuck";
const MERMAID_VERSION = "11.17.2"; // package.json 의 핀과 같아야 한다(시험이 본다)
const MAX_STUCK = 50;

/** 해시(FNV-1a 32비트)와 길이. 겹치면 멀쩡한 그림 하나가 코드로 보일 뿐이다 */
function stuckMark(source: string): string {
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return `${(hash >>> 0).toString(36)}:${source.length}`;
}
/** 저장소를 못 쓰거나 값이 깨졌으면 표시가 없는 것으로 본다 */
function readStuck(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(MERMAID_STUCK_KEY) ?? "null");
    return saved?.version === MERMAID_VERSION && Array.isArray(saved.marks) ? saved.marks : [];
  } catch {
    return [];
  }
}
function writeStuck(mark: string, stuck: boolean) {
  const marks = readStuck().filter((m) => m !== mark);
  if (stuck) marks.push(mark);
  try {
    if (marks.length === 0) localStorage.removeItem(MERMAID_STUCK_KEY);
    else
      localStorage.setItem(
        MERMAID_STUCK_KEY,
        JSON.stringify({ version: MERMAID_VERSION, marks: marks.slice(-MAX_STUCK) }),
      );
  } catch {
    // 표시 없이 그린다
  }
}

export type MermaidRenderer = (source: string, dark: boolean) => Promise<string>; // SVG 글

/** 제한 시간을 두고 그리며 멈춤 표시를 적고 지운다. 틀을 받는 동안은 적지 않는다 — 느린 망에서 떠난 것은 멈춤이 아니다 */
async function drawWithin(frame: MermaidFrame, source: string, dark: boolean, mark: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(new Error("그리는 데 너무 오래 걸린다"));
    }, MERMAID_DRAW_MS);
  });
  const started = performance.now();
  // 스레드가 막혔다 풀리면 타이머보다 여기가 먼저 돈다 — 그래서 걸린 시간을 직접 잰다
  const settle = () => {
    if (!late && performance.now() - started <= MERMAID_DRAW_MS) writeStuck(mark, false);
  };
  writeStuck(mark, true);
  window.addEventListener("pagehide", settle); // 멀쩡히 그리던 중에 탭을 떠난 것
  try {
    return await Promise.race([frame.draw(source, dark), frame.broken, tooLate]);
  } finally {
    clearTimeout(timer);
    window.removeEventListener("pagehide", settle);
    settle();
  }
}

/**
 * Mermaid 는 설정이 모듈 전역 하나라 테마가 다른 그림을 겹쳐 그리면 설정이 섞인다 — 그래서 한 줄로 세운다.
 * 틀은 처음 그릴 때 만들어 다시 쓰고, 그리지 못하면 까닭을 가리지 않고 버린다: 끝나지 않는 그리기도,
 * 받지 못한 조각도, 딴 문서로 바뀐 틀도 다음 그림은 새 틀에서 시작한다
 */
export function createMermaidRenderer(open: () => Promise<MermaidFrame>): MermaidRenderer {
  let current: Promise<MermaidFrame> | undefined;
  let tail: Promise<unknown> = Promise.resolve();

  const drop = (opening: Promise<MermaidFrame>) => {
    if (current === opening) current = undefined;
    void opening.then(
      (frame) => frame.remove(),
      () => {},
    );
  };
  const acquire = () => {
    if (current) return current;
    const opening = open();
    current = opening;
    // 그리고 난 뒤에 틀이 바뀌는 경우 — 다음 그림이 깨진 틀을 잡지 않게 바로 버린다
    opening.then((frame) => frame.broken).catch(() => drop(opening));
    return opening;
  };

  const draw = async (source: string, dark: boolean) => {
    const mark = stuckMark(source);
    if (readStuck().includes(mark)) throw new Error("지난번에 그리다 멈췄다");
    const opening = acquire();
    try {
      const frame = await opening;
      return await drawWithin(frame, source, dark, mark);
    } catch (error) {
      drop(opening);
      throw error;
    }
  };

  return (fenced, dark) => {
    const source = fenced.trimEnd(); // 펜스의 글은 줄바꿈으로 끝난다
    if (source.length > MERMAID_MAX_CHARS) return Promise.reject(new Error("너무 긴 Mermaid 원문"));
    const result = tail.then(() => draw(source, dark));
    tail = result.catch(() => {});
    return result;
  };
}

/** 앱이 쓰는 하나 — 다이어그램이 있는 글이 처음 그려질 때 틀을 만들고 Mermaid 를 받는다 */
export const renderMermaid = createMermaidRenderer(openMermaidFrame);

export type MermaidImage = { blob: Blob; width: number; height: number };

/**
 * SVG 글 → `<img>` 로 보일 파일. Mermaid 의 결과는 HTML 로 직렬화한 글이라(`&nbsp;` 등) 그대로는 XML 이 깨질 수 있어 다시 쓴다.
 * 크기는 viewBox 에서 온다 — Mermaid 는 폭을 `100%` 로 적어 `<img>` 가 제 크기를 모른다
 */
export function mermaidImage(svg: string): MermaidImage {
  const root = new DOMParser().parseFromString(svg, "text/html").querySelector("svg");
  const [, , width = 0, height = 0] = (root?.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  if (!root || !(width > 0 && height > 0)) throw new Error("크기를 모르는 다이어그램");
  root.setAttribute("width", String(width));
  root.setAttribute("height", String(height));
  return {
    blob: new Blob([new XMLSerializer().serializeToString(root)], { type: "image/svg+xml" }),
    width: Math.ceil(width),
    height: Math.ceil(height),
  };
}
