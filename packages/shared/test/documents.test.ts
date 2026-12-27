import { describe, expect, it } from "vitest";
import { DOCUMENT_LINKS_MAX, documentFormatOf, DocumentLinkBody, findDocumentLinks } from "../src/documents";

const id = (n: number) => `01a00000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const O = "https://chat.example.com";

describe("문서", () => {
  it("본문에서 같은 오리진의 문서 주소만 나온 순서대로 찾는다", () => {
    const text = `[가](${O}/d/${id(2)}) ${O}/d/${id(1)}?v=2, ${O}/d/${id(2)} https://other.example/d/${id(3)} ${O}/c/${id(4)} ${O}/d/${id(5)}0`;
    expect(findDocumentLinks(text, `${O}/`)).toEqual([id(2), id(1)]);
    expect(findDocumentLinks(text, "")).toEqual([]);
    const many = Array.from({ length: 9 }, (_, n) => `${O}/d/${id(n)}`).join(" ");
    expect(findDocumentLinks(many, O)).toHaveLength(DOCUMENT_LINKS_MAX);
  });
  it("HTML 과 마크다운만 문서로 만든다", () => {
    expect(["a.html", "a.HTM", "a.md", "a.markdown", "a.svg", "html"].map(documentFormatOf)).toEqual([
      "html",
      "html",
      "markdown",
      "markdown",
      undefined,
      undefined,
    ]);
  });
  it("공개 기간은 1일, 7일, 30일뿐이다", () => {
    for (const days of [1, 7, 30, undefined])
      expect(DocumentLinkBody.safeParse({ version: 1, days }).success).toBe(true);
    for (const days of [0, 2, 365, "7", null])
      expect(DocumentLinkBody.safeParse({ version: 1, days }).success).toBe(false);
  });
});
