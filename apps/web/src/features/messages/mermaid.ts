import { type MermaidFrame, openMermaidFrame } from "./mermaidFrame";
import { readStuck, stuckChange, stuckKey, stuckState, watchDrawing } from "./mermaidStuck";

/** 그리는 동안 화면이 멈춘다. mindmap 의 줄 수 한도는 종류를 아는 틀 안(mermaidDraw.ts)에 있다 */
export const MERMAID_MAX_CHARS = 8_000;
/** 그림 하나에 주는 시간 — 종류마다 따로 받는 조각까지 든다. 틀과 Mermaid 를 처음 받는 시간은 세지 않는다(mermaidFrame.ts) */
export const MERMAID_DRAW_MS = 30_000;

/**
 * 그리지 못한 까닭 — 화면이 문구와 단추를 이것으로 고른다.
 * `stuck` 지난번에 화면이 멈췄다 · `load` 받지 못했거나 시간이 넘었다 · `draw` 원문이 잘못됐다(다시 그려도 같다)
 */
export type MermaidFailure = "stuck" | "load" | "draw";
export class MermaidError extends Error {
  constructor(
    readonly kind: MermaidFailure,
    message: string,
  ) {
    super(message);
  }
}

/** SVG 글로 끝나거나 MermaidError 로 거절된다. `anyway` 는 멈춤 표시가 있어도 그린다 */
export type MermaidRenderer = (source: string, dark: boolean, anyway?: boolean) => Promise<string>;

/**
 * 틀 안의 오류. 모듈 조각을 받지 못하면 브라우저가 TypeError 를 낸다(문구는 브라우저마다 다르다). Mermaid 의 문법 오류는 다른
 * 이름이지만 드물게 TypeError 도 있다(`timeline` 의 빈 시기) — 그때는 소용없는 「다시 시도」가 보일 뿐이다.
 * 틀의 오류는 다른 창의 것이라 instanceof 로는 가르지 못한다
 */
const drawError = (error: unknown) => {
  const { name, message } = (error ?? {}) as Partial<Error>;
  return new MermaidError(
    name === "TypeError" ? "load" : "draw",
    message ?? "다이어그램을 표시하지 못했습니다",
  );
};

/** 제한 시간을 두고, 멈춤 표시를 적으며 그린다 */
async function drawWithin(frame: MermaidFrame, source: string, dark: boolean, key: string) {
  const watch = watchDrawing(key);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new MermaidError(
            watch.frozen() ? "stuck" : "load",
            "다이어그램을 표시하는 데 시간이 너무 오래 걸립니다",
          ),
        ),
      MERMAID_DRAW_MS,
    );
  });
  try {
    const drawing = Promise.race([frame.draw(source, dark), frame.broken]).catch((error: unknown) => {
      throw drawError(error);
    });
    return await Promise.race([drawing, tooLate]);
  } finally {
    clearTimeout(timer);
    watch.end();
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

  const draw = async (source: string, dark: boolean, key: string) => {
    const opening = acquire();
    try {
      const frame = await opening.catch((error: Error) => {
        throw new MermaidError("load", error.message);
      });
      return await drawWithin(frame, source, dark, key);
    } catch (error) {
      drop(opening);
      throw error;
    }
  };

  return (fenced, dark, anyway = false) => {
    const source = fenced.trimEnd(); // 펜스의 글은 줄바꿈으로 끝난다
    if (source.length > MERMAID_MAX_CHARS)
      return Promise.reject(new MermaidError("draw", "너무 긴 Mermaid 원문"));
    const key = stuckKey(source);
    const pardoned = anyway ? readStuck(key) : undefined;
    const queue = (): Promise<string> => {
      const turn = tail.then(() => {
        const state = stuckState(key, pardoned);
        if (state === "stuck")
          throw new MermaidError("stuck", "이전에 이 다이어그램을 표시하다가 화면이 멈췄습니다");
        return state === "clear" ? draw(source, dark, key) : undefined;
      });
      tail = turn.catch(() => {});
      // 다른 탭이 그리는 중이면 줄 밖에서 기다렸다 다시 선다 — 뒤의 그림을 막지 않는다
      return turn.then((svg) => svg ?? stuckChange(key).then(queue));
    };
    return queue();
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
