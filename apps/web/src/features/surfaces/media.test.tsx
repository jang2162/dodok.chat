import {
  type Attachment,
  CATALOG_ID,
  MessageSurface,
  type StoredSurfaceComponent,
  SURFACE_POLICY_KEY,
  type SurfaceComponentOf,
  tableView,
} from "@dodok/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { referencedAttachmentIds } from "@/features/attachments/resolve";
import { useWireStatus } from "@/realtime/wire";
import { AGENT, msg, uid } from "../../../test/fixtures";
import { renderWithClient } from "../../../test/messages";
import { Surface } from "./Surface";
import { tableClipboard } from "./tableCopy";

const attachment = (n: number, name: string, kind: "image" | "file" = "image"): Attachment => ({
  id: uid(n),
  kind,
  url: `artifact://${uid(n)}`,
  name,
  mime: kind === "image" ? "image/png" : "application/zip",
  size: 2048,
});
const CHART = attachment(701, "비용 그래프.png");
const ZIP = attachment(702, "기록.zip", "file");

const card = (components: StoredSurfaceComponent[], dataModel: object = {}, catalogId = CATALOG_ID) =>
  MessageSurface.parse({
    message: {
      version: "1.0",
      createSurface: {
        surfaceId: "srf_1",
        catalogId,
        metadata: { extensions: { [SURFACE_POLICY_KEY]: { ttlMs: 60_000, reusable: false } } },
        dataModel,
        components,
      },
    },
    revision: 1,
    componentsRevision: 1,
    expiresAt: "2999-01-01T00:00:00.000Z",
    consumed: [],
  });
const el = (surface: MessageSurface, attachments: Attachment[] = []) => (
  <Surface
    message={msg(1, { authorType: "agent", authorId: AGENT, surface, attachments })}
    surface={surface}
  />
);
const table = (rows: unknown, more: object = {}) =>
  card(
    [
      {
        id: "root",
        component: "Table",
        label: "배포 결과",
        columns: ["서버", "시간(초)", "기록"],
        rows: { "@path": "/rows" },
        ...more,
      },
    ],
    { rows },
  );
const rowsOf = (box: HTMLElement) =>
  within(box)
    .getAllByRole("row")
    .map((r) => [...r.children].map((c) => c.textContent));

beforeEach(() => useWireStatus.getState().setStatus("connected"));

describe("표", () => {
  it("숫자는 자릿수를 맞추고, 상태와 링크와 빈칸을 그리고, 합계를 더한다", () => {
    renderWithClient(
      el(
        table(
          [
            ["서울", 1042.5, { text: "#1", url: "https://ci.example.com/1" }],
            ["도쿄", 7, { state: "failed", text: "시간 초과" }],
            ["부산", "", { state: "running" }],
          ],
          { total: ["합계", { sum: true }, ""] },
        ),
      ),
    );
    expect(rowsOf(screen.getByRole("table", { name: "배포 결과" }))).toEqual([
      ["서버", "시간(초)", "기록"],
      ["서울", "1,042.5", "#1"],
      ["도쿄", "7.0", "시간 초과"],
      ["부산", "-", "진행 중"],
      ["합계", "1,049.5", ""],
    ]);
    const link = screen.getByRole("link", { name: "#1" });
    expect(link).toHaveAttribute("href", "https://ci.example.com/1");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.queryByRole("button", { name: "전체 보기" })).toBeNull();
  });

  it("열이 넷 이하여도 넘치면 「크게 보기」 를 보이고, 넘치지 않으면 두지 않는다", async () => {
    const card = table([["서울", 1, ""]]);
    const { unmount } = renderWithClient(el(card));
    expect(screen.queryByRole("button", { name: "크게 보기" })).toBeNull();
    unmount();
    const wide = vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(500);
    renderWithClient(el(card));
    await userEvent.click(screen.getByRole("button", { name: "크게 보기" }));
    expect(await screen.findByRole("dialog", { name: "배포 결과" })).toBeInTheDocument();
    wide.mockRestore();
  });

  it("비었으면 열 이름과 안내만 보인다", () => {
    renderWithClient(el(table([], { total: ["합계", { sum: true }, ""] })));
    expect(rowsOf(screen.getByRole("table"))).toEqual([
      ["서버", "시간(초)", "기록"],
      ["아직 내용이 없습니다"],
    ]);
    expect(screen.queryByRole("button", { name: "표 복사" })).toBeNull();
  });

  it("10행만 보이고 합계는 전체다. 「전체 보기」 에서 정렬하고, 바뀐 값이 들어와도 정렬이 남는다", async () => {
    const rows = (extra: unknown[][] = []) => [
      ...Array.from({ length: 12 }, (_, i) => [`서버 ${i + 1}`, (i * 5) % 12, ""]),
      ...extra,
    ];
    const total = { total: ["합계", { sum: true }, ""] };
    const { rerender } = renderWithClient(el(table(rows(), total)));
    expect(rowsOf(screen.getByRole("table"))).toHaveLength(12);
    expect(rowsOf(screen.getByRole("table")).at(-1)?.[1]).toBe("66");
    expect(screen.getByText("12행 중 10행")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "전체 보기" }));
    const dialog = await screen.findByRole("dialog", { name: "배포 결과" });
    const second = () =>
      rowsOf(within(dialog).getByRole("table"))
        .slice(1, -1)
        .map((r) => r[1]);
    expect(second()).toHaveLength(12);
    const head = within(dialog).getByRole("button", { name: "시간(초)" });
    await userEvent.click(head);
    expect(second().slice(0, 3)).toEqual(["0", "1", "2"]);
    await userEvent.click(head);
    expect(second().slice(0, 3)).toEqual(["11", "10", "9"]);
    expect(within(dialog).getByRole("columnheader", { name: "시간(초)" })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
    rerender(
      el(
        table(
          rows([
            ["새 서버", 99, ""],
            ["빈칸", "", ""],
          ]),
          total,
        ),
      ),
    );
    expect(second()[0]).toBe("99");
    // 빈칸은 내림차순에서도 끝이다
    expect(second().at(-1)).toBe("-");
    await userEvent.click(head);
    expect(second()[0]).toBe("0");
    await userEvent.click(within(dialog).getByRole("button", { name: "닫기" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "전체 보기" })).toHaveFocus());
  });

  it("부호 하나와 통화가 든 수는 그대로 복사하고, 뒤에 식이 이어지면 막는다", () => {
    const paste = (text: string) =>
      tableClipboard({ columns: ["값"], rows: [[{ kind: "text", text }]] }).text.split("\n")[1];
    for (const same of [
      "-",
      "+",
      "=",
      "@",
      "－",
      "-5",
      "+1,234.5",
      "-3.1%",
      "-$5",
      "-₩12,000",
      "+€3.50",
      "$5",
    ])
      expect(paste(same)).toBe(same);
    for (const risky of [
      "-1+cmd|' /C calc'!A0",
      "-$5+HYPERLINK(1)",
      "-$5+A1",
      "-1+2",
      "+$1*2",
      "-$",
      "-$$5",
      "--",
      "- 1",
      "=1",
      "=$5",
      "@1",
      "－1+2",
      "-A1",
    ])
      expect(paste(risky)).toBe(`'${risky}`);
    // 앞의 탭과 줄바꿈은 스프레드시트가 버린다. 다듬은 뒤의 첫 글자를 본다
    for (const ws of ["\t", "\n", "\r\n ", "\u00a0"]) expect(paste(`${ws}=A1`)).toBe("'=A1");
  });

  it("복사는 보이지 않는 줄까지 두 벌로 넣고, 수식으로 실행될 글과 HTML 을 막는다", () => {
    const c = {
      id: "t",
      component: "Table",
      label: "a",
      columns: ["이름", "값", "링크"],
      rows: [
        ['=HYPERLINK("https://evil.example","x")', 1234.5, { text: "<b>", url: 'https://a.b/?q="1"' }],
        ["+cmd|calc", -3, { state: "done" }],
        ["@SUM(A1)", "", "-3.1%"],
        ["＝1+1", 2, "한 줄\n두 줄\t셋"],
      ],
      total: ["-합계", { sum: true }, ""],
    } as SurfaceComponentOf<"Table">;
    const { html, text } = tableClipboard(tableView(c, {}));
    expect(text.split("\n").map((l) => l.split("\t"))).toEqual([
      ["이름", "값", "링크"],
      [`'=HYPERLINK("https://evil.example","x")`, "1234.5", "<b>"],
      ["'+cmd|calc", "-3", "완료"],
      ["'@SUM(A1)", "", "-3.1%"],
      ["'＝1+1", "2", "한 줄 두 줄 셋"],
      ["'-합계", "1233.5", ""],
    ]);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const cells = [...doc.querySelectorAll("tr")].map((r) => [...r.children].map((x) => x.textContent));
    expect(cells).toEqual(text.split("\n").map((l) => l.split("\t")));
    expect(doc.querySelectorAll("b, script")).toHaveLength(0);
    expect(doc.querySelector("a")?.getAttribute("href")).toBe('https://a.b/?q="1"');
  });
});

describe("이미지와 파일", () => {
  const image = (url: string, description = "가격 화면") => ({
    id: "root",
    component: "Image",
    url,
    description,
  });
  const URL_ = "https://images.example.com/pricing.png?who=1";

  it("다른 사이트의 이미지는 누르기 전에 주소가 어떤 요소에도 실리지 않는다", async () => {
    const { container } = renderWithClient(el(card([image(URL_)])));
    expect(screen.getByText(/images\.example\.com/)).toBeInTheDocument();
    expect(document.documentElement.innerHTML).not.toContain("pricing.png");
    expect(container.querySelector("img, link, a[href]")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "이미지 불러오기" }));
    const img = screen.getByRole("img", { name: "가격 화면" });
    expect(img).toHaveAttribute("src", URL_);
    expect(img).toHaveAttribute("referrerpolicy", "no-referrer");
    await userEvent.click(screen.getByRole("button", { name: "가격 화면 크게 보기" }));
    expect(await screen.findByRole("dialog", { name: "가격 화면" })).toBeInTheDocument();
  });

  it("주소가 바뀌면 다시 눌러야 한다", async () => {
    const { rerender, container } = renderWithClient(el(card([image(URL_)])));
    await userEvent.click(screen.getByRole("button", { name: "이미지 불러오기" }));
    rerender(el(card([image("https://other.example.com/b.png")])));
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(/other\.example\.com/)).toBeInTheDocument();
  });

  it("불러오지 못하면 링크로 물러난다", async () => {
    renderWithClient(el(card([image(URL_)])));
    await userEvent.click(screen.getByRole("button", { name: "이미지 불러오기" }));
    fireEvent.error(screen.getByRole("img", { name: "가격 화면" }));
    expect(screen.getByRole("link", { name: "가격 화면" })).toHaveAttribute("href", URL_);
  });

  it("첨부는 이름으로 찾아 이미지와 파일로 그리고, 메시지에 다시 그리지 않게 알린다", () => {
    const surface = card([
      { id: "root", component: "Column", children: ["a", "b", "c", "d"] },
      { ...image("artifact://비용 그래프.png", "날짜별 비용"), id: "a" },
      { id: "b", component: "File", url: "artifact://기록.zip" },
      { id: "c", component: "File", url: "artifact://없음.pdf" },
      { id: "d", component: "File", url: "https://images.example.com/x.pdf" },
    ]);
    renderWithClient(el(surface, [CHART, ZIP]));
    expect(screen.getByRole("img", { name: "날짜별 비용" })).toHaveAttribute(
      "src",
      `/api/v1/attachments/${CHART.id}`,
    );
    expect(screen.getByRole("link", { name: "기록.zip 다운로드" })).toBeInTheDocument();
    expect(screen.getByText("첨부를 찾을 수 없습니다")).toBeInTheDocument();
    expect(screen.getByText("열 수 없는 링크입니다")).toBeInTheDocument();
    expect(referencedAttachmentIds(undefined, [CHART, ZIP], surface)).toEqual(new Set([CHART.id, ZIP.id]));
    // 이 웹이 그리지 못하는 카드면 첨부를 남긴다
    const unknown = card(surface.message.createSurface.components, {}, "other:chat/v9");
    expect(referencedAttachmentIds(undefined, [CHART, ZIP], unknown).size).toBe(0);
  });

  it("부품을 바꿔 써도 첨부의 종류대로 그린다", async () => {
    const surface = card([
      { id: "root", component: "Column", children: ["a", "b"] },
      { ...image("artifact://기록.zip", "기록"), id: "a" },
      { id: "b", component: "File", url: "artifact://비용 그래프.png" },
    ]);
    renderWithClient(el(surface, [CHART, ZIP]));
    expect(screen.getByRole("link", { name: "기록.zip 다운로드" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "비용 그래프.png 크게 보기" }));
    expect(await screen.findByRole("dialog", { name: "비용 그래프.png" })).toBeInTheDocument();
  });
});

it("복사가 막히면 고를 수 있는 칸을 띄운다", async () => {
  const user = userEvent.setup();
  vi.stubGlobal("ClipboardItem", undefined);
  const { toast } = await import("@/ui/toast");
  const shown = vi.spyOn(toast, "success");
  renderWithClient(el(table([["서울", 1, ""]])));
  await user.click(screen.getByRole("button", { name: "표 복사" }));
  expect(shown).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
