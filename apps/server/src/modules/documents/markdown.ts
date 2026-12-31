import { trimJosa } from "@dodok/shared/autolink";
import { Marked, Tokenizer } from "marked";

const base = Tokenizer.prototype;
/** 웹의 메시지(MarkdownView)와 같게 읽는다: 물결표 하나는 글자이고, 저절로 걸린 주소 뒤의 조사는 링크가 아니다 */
const documentMarked = new Marked({
  gfm: true,
  tokenizer: {
    del(src, ...rest) {
      return src.startsWith("~~") ? base.del.call(this, src, ...rest) : undefined;
    },
    url(src) {
      const token = base.url.call(this, src);
      const kept = token && trimJosa(token.text);
      if (!token || !kept || kept === token.text) return token;
      const cut = token.text.length - kept.length;
      return {
        ...token,
        raw: token.raw.slice(0, -cut),
        text: kept,
        href: token.href.slice(0, -cut),
        tokens: [{ type: "text", raw: kept, text: kept }],
      };
    },
  },
});

export const markdownToHtml = (source: string): string => documentMarked.parse(source, { async: false });
