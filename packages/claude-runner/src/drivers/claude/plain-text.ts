import type { PathMasker } from "../../mask";
import type { SdkUserMessage } from "./sdk";

// 채널의 글을 쓴 그대로 모델에 전한다. Claude Code 는 터미널에서 친 글로 보고 `@` 로 시작하는 낱말을 자기 뜻으로 읽는데, 채널에서 그것은
// 멘션이나 글자일 뿐이다

/** 낱말 이음표 — 보이지 않고 줄을 나누지 않는다. 앞에 있으면 `@` 가 낱말의 시작으로 읽히지 않는다. 멘션은 이것이 앞에 있어도 풀린다 */
const JOINER = "\u2060";

/** 메일 주소와 판 표시(`a@b.com`, `pkg@1.2`)는 낱말의 시작이 아니라 건드리지 않는다. 두 번 해도 같다 */
export const plainText = (text: string): string =>
  text.replace(/(?<![A-Za-z0-9._%+\-\u2060])@/g, `${JOINER}@`);

export function plainMessage(message: SdkUserMessage): SdkUserMessage {
  const { content } = message.message;
  return {
    ...message,
    message: {
      ...message.message,
      content:
        typeof content === "string"
          ? plainText(content)
          : content.map((block) =>
              block.type === "text" ? { ...block, text: plainText(block.text) } : block,
            ),
    },
  };
}

const strip = (text: string): string => text.replaceAll(JOINER, "");

/** 모델이 이음표까지 옮겨 적은 도구 입력 — 명령과 경로가 달라지지 않게 뗀다. 없으면 undefined */
export function withoutJoiner(input: unknown): Record<string, unknown> | undefined {
  const json = JSON.stringify(input);
  return json?.includes(JOINER) ? (JSON.parse(strip(json)) as Record<string, unknown>) : undefined;
}

/** 답과 활동에서도 뗀다 */
export const joinerFree = (mask: PathMasker): PathMasker =>
  Object.assign((text: string) => mask(strip(text)), {
    json: (text: string) => mask.json(strip(text)),
    value: mask.value,
    path: (path: string) => mask.path(strip(path)),
    safeCut: mask.safeCut,
  });
