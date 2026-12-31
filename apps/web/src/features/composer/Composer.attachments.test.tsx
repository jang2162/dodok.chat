import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "@/ui/toast";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { EMPTY_FILE, TOO_BIG, TOO_BIG_FILE } from "@/features/attachments/upload";
import { useWireStatus } from "@/realtime/wire";
import { stubEditorDom } from "../../../test/domStubs";
import { createFakeSocket, type FakeSocket } from "../../../test/fakeSocket";
import { FakeXhr, pdfFile, pngFile, stubObjectUrls, uploaded } from "../../../test/fakeXhr";
import { AGENT, CH, CH2 } from "../../../test/fixtures";
import {
  confirmed,
  doc,
  flushEditorFrames,
  mention,
  p,
  renderComposer,
  setDoc,
  t,
} from "../../../test/composerHarness";
import { DROP_FOLDER } from "@/app/fileDrop";
import { focusAfterRemove } from "./PendingAttachments";

const wire = vi.hoisted(() => ({ socket: undefined as unknown }));
vi.mock("@/realtime/WireProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/realtime/WireProvider")>()),
  useWire: () => ({ socket: wire.socket, subscriptions: undefined }),
}));

/** 이 글이 든 파일은 꾸미다가 던진다 */
const THROWS = "그리다 던지는 글";
vi.mock("@/features/attachments/viewer/TextView", async (importOriginal) => {
  const { TextView } = await importOriginal<typeof import("@/features/attachments/viewer/TextView")>();
  return {
    TextView: (props: Parameters<typeof TextView>[0]) => {
      if (props.content.text.includes(THROWS) && !props.raw) throw new Error("render");
      return <TextView {...props} />;
    },
  };
});

let fake: FakeSocket;
let restoreDom: () => void;
let urls: ReturnType<typeof stubObjectUrls>;
let toastInfo: MockInstance<typeof toast.info>;

beforeEach(() => {
  restoreDom = stubEditorDom();
  FakeXhr.reset();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  urls = stubObjectUrls();
  fake = createFakeSocket();
  wire.socket = fake.wire;
  useWireStatus.getState().setStatus("connected");
  toastInfo = vi.spyOn(toast, "info");
});
afterEach(async () => {
  await flushEditorFrames();
  restoreDom();
  urls.restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  wire.socket = undefined;
  useWireStatus.getState().setStatus("idle");
});

const sendButton = () => screen.getByRole("button", { name: "보내기" });
const fileInput = () => document.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
const chips = () => screen.queryByRole("list", { name: "첨부할 파일" });
const xhrAt = (i: number) => FakeXhr.all[i] as FakeXhr;
const finish = (i: number, a = uploaded(i + 1)) => act(async () => xhrAt(i).respond(200, a));

async function pick(...files: File[]) {
  await userEvent.click(screen.getByRole("button", { name: "파일 첨부" }));
  await userEvent.upload(fileInput(), files);
}

it("첨부 버튼으로 PNG → 칩·진행 → 끝나면 보내기가 켜지고, 보내면 attachments 에 id·칩을 비운다", async () => {
  fake.onAck("message.send", confirmed);
  const { editor } = renderComposer();
  const input = fileInput();
  // 형식을 막지 않는다 — 고르기 창이 모든 파일을 보여 준다
  expect(input).not.toHaveAttribute("accept");
  expect(input).toHaveAttribute("multiple");

  const clickInput = vi.spyOn(input, "click");
  await pick(pngFile("사진.png"));
  expect(clickInput).toHaveBeenCalled();
  expect(input.value).toBe("");

  const list = chips() as HTMLElement;
  const chip = within(list).getByRole("listitem");
  expect(within(chip).getByText("사진.png")).toBeInTheDocument();
  expect(chip.querySelector("img")).toHaveAttribute("src", "blob:1");
  act(() => xhrAt(0).progress(1, 2));
  const bar = within(chip).getByRole("progressbar", { name: "사진.png 업로드 중" });
  expect(bar).toHaveAttribute("aria-valuenow", "50");
  expect(sendButton()).toBeDisabled();

  const a = uploaded(1, "사진.png");
  await finish(0, a);
  expect(within(chip).queryByRole("progressbar")).toBeNull();
  setDoc(editor, doc(p(mention(`a:${AGENT}`, "dev"), t(" 봐 줘"))));
  expect(sendButton()).toBeEnabled();
  await userEvent.click(sendButton());

  expect(fake.sentOf("message.send")).toEqual([
    {
      channelId: CH,
      conversationId: CH,
      clientMsgId: expect.any(String),
      bodyMd: `<@a:${AGENT}> 봐 줘`,
      attachments: [a.id],
    },
  ]);
  expect(chips()).toBeNull();
  expect(editor.isEmpty).toBe(true);
  // 보낸 칩의 미리보기 URL 은 놓는다(보내는 중 항목은 서버 경로로 그린다)
  expect(urls.revoke).toHaveBeenCalledWith("blob:1");
});

it("[Review Focus 3] 글 없이 이미지만 — 보내기가 켜지고 bodyMd 는 빈 문자열, Enter 로도 간다", async () => {
  fake.onAck("message.send", confirmed);
  const { box } = renderComposer();
  await pick(pngFile());
  await finish(0);
  expect(sendButton()).toBeEnabled();
  fireEvent.keyDown(box, { key: "Enter" });
  expect(fake.sentOf("message.send")).toEqual([
    {
      channelId: CH,
      conversationId: CH,
      clientMsgId: expect.any(String),
      bodyMd: "",
      attachments: [uploaded(1).id],
    },
  ]);
});

it("올리는 중에는 보내기가 꺼지고 「파일을 업로드하는 중입니다」, Enter 도 보내지 않는다", async () => {
  fake.onAck("message.send", confirmed);
  const { box, editor } = renderComposer();
  setDoc(editor, doc(p(t("같이 보낼 글"))));
  await pick(pngFile());
  expect(sendButton()).toBeDisabled();
  expect(sendButton()).toHaveAccessibleDescription("파일을 업로드하는 중입니다");
  fireEvent.keyDown(box, { key: "Enter" });
  expect(fake.sentOf("message.send")).toEqual([]);
  expect(editor.getText()).toBe("같이 보낼 글");

  await finish(0);
  expect(screen.queryByText("파일을 업로드하는 중입니다")).toBeNull();
  fireEvent.keyDown(box, { key: "Enter" });
  expect(fake.sentOf("message.send")).toHaveLength(1);
});

it("오류 칩이 있으면 꺼지고 「업로드하지 못한 파일을 제거하세요」, 빼면 켜진다", async () => {
  fake.onAck("message.send", confirmed);
  const { box, editor } = renderComposer();
  setDoc(editor, doc(p(t("글"))));
  await pick(pngFile("큰.png", 5 * 1024 * 1024 + 1));
  expect(FakeXhr.all).toHaveLength(0);
  const chip = within(chips() as HTMLElement).getByRole("listitem");
  expect(within(chip).getByText(TOO_BIG)).toHaveClass("text-ui-danger-text");
  expect(sendButton()).toBeDisabled();
  expect(sendButton()).toHaveAccessibleDescription("업로드하지 못한 파일을 제거하세요");
  fireEvent.keyDown(box, { key: "Enter" });
  expect(fake.sentOf("message.send")).toEqual([]);

  await userEvent.click(screen.getByRole("button", { name: "큰.png 제거" }));
  expect(chips()).toBeNull();
  expect(sendButton()).toBeEnabled();
  expect(sendButton()).not.toHaveAccessibleDescription();
});

it("서버 거절도 칩에 이유 — 올리는 중 칩을 빼면 요청을 끊는다", async () => {
  renderComposer();
  await pick(pngFile("a.png"), pngFile("b.png"));
  await act(async () => xhrAt(0).respond(400, { code: "VALIDATION", message: "빈 파일이다" }));
  expect(screen.getByText("빈 파일이다")).toHaveClass("text-ui-danger-text");
  await userEvent.click(screen.getByRole("button", { name: "b.png 제거" }));
  expect(xhrAt(1).aborted).toBe(true);
});

it("끊겼을 때는 끊김 사유가 먼저 — 올리는 중이어도 「연결되면 보낼 수 있습니다」 하나", async () => {
  useWireStatus.getState().setStatus("reconnecting");
  renderComposer();
  await pick(pngFile());
  expect(sendButton()).toBeDisabled();
  expect(sendButton()).toHaveAccessibleDescription("연결되면 보낼 수 있습니다");
  expect(screen.queryByText("파일을 업로드하는 중입니다")).toBeNull();
});

it("넣은 개수를 낭독기에 알린다 — 버튼, 붙여넣기, 끌어 놓기가 같은 말이다", async () => {
  const { box } = renderComposer();
  const said = () => document.querySelector("[data-live-announcer]")?.textContent;
  await pick(pngFile("a.png"), pngFile("b.png"));
  expect(said()).toBe("파일 2개 첨부");
  fireEvent.paste(box, { clipboardData: { files: [pngFile()], types: ["Files"], getData: () => "" } });
  expect(said()).toBe("파일 1개 첨부");
  fireEvent.drop(box, {
    dataTransfer: { files: [pngFile("c.png"), pdfFile("d.pdf"), new File([], "빈.txt")], types: ["Files"] },
  });
  expect(said()).toBe("파일 2개 첨부, 파일 1개 첨부 실패");
});

describe("붙여넣기·끌어 놓기", () => {
  const svg = () => new File(["<svg/>"], "x.svg", { type: "image/svg+xml" });

  it("PDF 붙여넣기 → 파일 칩(파일 아이콘·이름·크기, 미리보기 없음), 올리기 시작, 토스트 없음, 본문 변화 없음", () => {
    const { box, editor } = renderComposer();
    setDoc(editor, doc(p(t("그대로"))));
    fireEvent.paste(box, {
      clipboardData: { files: [pdfFile("report.pdf", 2048)], types: ["Files"], getData: () => "" },
    });
    const chip = within(chips() as HTMLElement).getByRole("listitem");
    expect(within(chip).getByText("report.pdf")).toBeInTheDocument();
    expect(within(chip).getByText("2 KB")).toBeInTheDocument();
    expect(chip.querySelector("img")).toBeNull();
    expect(chip.querySelector('[data-icon="file"]')).not.toBeNull();
    expect(urls.create).not.toHaveBeenCalled();
    expect(FakeXhr.all).toHaveLength(1);
    expect(toastInfo).not.toHaveBeenCalled();
    expect(editor.getJSON()).toEqual(doc(p(t("그대로"))));
  });

  it("이미지만 붙여넣기 → 칩(올리기 시작), 본문 변화 없음, 토스트 없음", () => {
    const { box, editor } = renderComposer();
    setDoc(editor, doc(p(t("그대로"))));
    fireEvent.paste(box, {
      clipboardData: { files: [pngFile("image.png")], types: ["Files"], getData: () => "" },
    });
    expect(within(chips() as HTMLElement).getByText("image.png")).toBeInTheDocument();
    expect(FakeXhr.all).toHaveLength(1);
    expect(toastInfo).not.toHaveBeenCalled();
    expect(editor.getJSON()).toEqual(doc(p(t("그대로"))));
  });

  it("웹 페이지 이미지 복사(파일 + text/html, text/plain 없음) → 칩만, HTML 은 본문에 안 들어간다", () => {
    const { box, editor } = renderComposer();
    setDoc(editor, doc(p(t("그대로"))));
    const getData = (type: string) =>
      type === "text/html" ? '<p>alt 글</p><img src="https://e.com/a.png">' : "";
    fireEvent.paste(box, {
      clipboardData: { files: [pngFile("a.png")], types: ["text/html", "Files"], getData },
    });
    expect(within(chips() as HTMLElement).getByText("a.png")).toBeInTheDocument();
    expect(editor.getJSON()).toEqual(doc(p(t("그대로"))));
  });

  it("글+이미지 붙여넣기 → 글도 들어가고 칩도 생긴다", () => {
    const { box, editor } = renderComposer();
    setDoc(editor, doc(p(t("앞 "))));
    const getData = (type: string) => (type === "text/plain" ? "붙인 글" : "");
    fireEvent.paste(box, { clipboardData: { files: [pngFile()], types: ["text/plain", "Files"], getData } });
    expect(editor.getText()).toBe("앞 붙인 글");
    expect(within(chips() as HTMLElement).getAllByRole("listitem")).toHaveLength(1);
  });

  it("이미지와 SVG 가 섞여도 둘 다 칩 — SVG 는 미리보기 없는 파일 칩(SVG 는 이미지가 아니다)", () => {
    const { box } = renderComposer();
    fireEvent.paste(box, {
      clipboardData: { files: [pngFile(), svg()], types: ["Files"], getData: () => "" },
    });
    const [png, file] = within(chips() as HTMLElement).getAllByRole("listitem");
    expect(png?.querySelector("img")).toHaveAttribute("src", "blob:1");
    expect(file?.querySelector("img")).toBeNull();
    expect(FakeXhr.all).toHaveLength(2);
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it("이름·형식은 사진인데 그려지지 않는 파일(.png 이름의 HTML) — 미리보기가 깨지면 파일 칩, 서버가 file 로 판별해도 파일 칩", async () => {
    const { box } = renderComposer();
    fireEvent.paste(box, {
      clipboardData: {
        files: [pngFile("가짜.png", 40), pngFile("깨짐.png", 40)],
        types: ["Files"],
        getData: () => "",
      },
    });
    const [served, broken] = within(chips() as HTMLElement).getAllByRole("listitem");
    // 서버 판별이 file 이면 미리보기를 걷는다 — 올리기가 끝나기 전 깨진 그림이 보이는 동안은 아래 onError 가 받는다
    await finish(0, {
      ...uploaded(1, "가짜.png"),
      kind: "file",
      mime: "application/octet-stream",
      width: undefined,
      height: undefined,
    });
    expect(served?.querySelector("img")).toBeNull();
    expect(served?.querySelector('[data-icon="file"]')).not.toBeNull();
    expect(within(served as HTMLElement).getByText("40 B")).toBeInTheDocument();
    // 브라우저가 그림으로 못 읽으면(error) 그 자리에서 파일 칩
    fireEvent.error(broken?.querySelector("img") as HTMLImageElement);
    expect(broken?.querySelector("img")).toBeNull();
    expect(broken?.querySelector('[data-icon="file"]')).not.toBeNull();
    expect(within(broken as HTMLElement).getByText("40 B")).toBeInTheDocument();
  });

  it("작성기에 이미지를 끌어 놓으면 칩 — 브라우저가 파일을 열지 않게 막는다", () => {
    const { box } = renderComposer();
    const dragging = { dataTransfer: { files: [], types: ["Files"], dropEffect: "none" } };
    // 끄는 동안 「놓을 수 있음」 — 창 전역 차단(dropEffect none)이 작성기 위에서 drop 을 없애지 않게
    expect(fireEvent.dragOver(box, dragging)).toBe(false);
    expect(dragging.dataTransfer.dropEffect).toBe("copy");
    const dropped = fireEvent.drop(box, {
      dataTransfer: { files: [pngFile("끈.png")], types: ["Files"], getData: () => "" },
    });
    expect(dropped).toBe(false);
    expect(within(chips() as HTMLElement).getByText("끈.png")).toBeInTheDocument();
  });

  it("사진과 PDF 를 섞어 놓으면 칩 둘 — 보내면 메시지 attachments 둘(넣은 순서)", async () => {
    fake.onAck("message.send", confirmed);
    const { box } = renderComposer();
    const dropped = fireEvent.drop(box, {
      dataTransfer: {
        files: [pngFile("사진.png"), pdfFile("report.pdf")],
        types: ["Files"],
        getData: () => "",
      },
    });
    expect(dropped).toBe(false);
    expect(within(chips() as HTMLElement).getAllByRole("listitem")).toHaveLength(2);
    expect(toastInfo).not.toHaveBeenCalled();
    const photo = uploaded(1, "사진.png");
    const pdf = { ...uploaded(2, "report.pdf"), kind: "file" as const, mime: "application/pdf" };
    delete pdf.width;
    delete pdf.height;
    await finish(1, pdf);
    await finish(0, photo);
    await userEvent.click(sendButton());
    expect(fake.sentOf("message.send")).toEqual([
      {
        channelId: CH,
        conversationId: CH,
        clientMsgId: expect.any(String),
        bodyMd: "",
        attachments: [photo.id, pdf.id],
      },
    ]);
  });

  /** 끌어 놓은 항목 — 폴더는 `webkitGetAsEntry().isDirectory`(jsdom 은 폴더를 만들 수 없어 그 모양만 흉내 낸다) */
  const entry = (file: File, isDirectory = false) => ({
    kind: "file",
    getAsFile: () => file,
    webkitGetAsEntry: () => ({ isDirectory, isFile: !isDirectory, name: file.name }),
  });

  it("폴더는 거르고 안내 — 함께 놓은 파일만 칩이 된다(옛 「이미지만」 거름이 걸러 주던 폴더가 오류 칩이 되지 않게)", () => {
    const { box } = renderComposer();
    const folder = new File([], "사진첩");
    const png = pngFile("끈.png");
    const dropped = fireEvent.drop(box, {
      dataTransfer: {
        files: [folder, png],
        items: [entry(folder, true), entry(png)],
        types: ["Files"],
        getData: () => "",
      },
    });
    expect(dropped).toBe(false);
    const items = within(chips() as HTMLElement).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("끈.png");
    expect(toastInfo).toHaveBeenCalledWith(DROP_FOLDER, expect.anything());
  });

  it("폴더만 놓으면 칩 없이 안내만 — 브라우저가 폴더를 열지 않게 막는다", () => {
    const { box } = renderComposer();
    const folder = new File([], "사진첩");
    const dropped = fireEvent.drop(box, {
      dataTransfer: { files: [folder], items: [entry(folder, true)], types: ["Files"], getData: () => "" },
    });
    expect(dropped).toBe(false);
    expect(chips()).toBeNull();
    expect(toastInfo).toHaveBeenCalledWith(DROP_FOLDER, expect.anything());
  });

  it("items 는 있는데 webkitGetAsEntry 가 없는 브라우저 — 폴더를 가릴 수 없으니 items 의 파일을 그대로 칩으로", () => {
    const { box } = renderComposer();
    const png = pngFile("끈.png");
    fireEvent.drop(box, {
      dataTransfer: {
        files: [],
        items: [{ kind: "file", getAsFile: () => png }],
        types: ["Files"],
        getData: () => "",
      },
    });
    const items = within(chips() as HTMLElement).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("끈.png");
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it("칩 이름·title·aria-label 에 방향 제어 문자가 없다 — invoice<U+202E>fdp.exe 가 invoiceexe.pdf 로 보이지 않게", () => {
    const { box } = renderComposer();
    fireEvent.drop(box, {
      dataTransfer: { files: [pdfFile("invoice\u202Efdp.exe", 10)], types: ["Files"], getData: () => "" },
    });
    const chip = within(chips() as HTMLElement).getByRole("listitem");
    expect(within(chip).getByText("invoicefdp.exe")).toHaveAttribute("title", "invoicefdp.exe");
    expect(within(chip).getByRole("button", { name: "invoicefdp.exe 제거" })).toBeInTheDocument();
    expect(within(chip).getByRole("progressbar")).toHaveAttribute("aria-label", "invoicefdp.exe 업로드 중");
    expect(chip.outerHTML).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/);
  });

  it("빈 파일은 서버에 보내지 않고 칩에 웹 문구", () => {
    const { box } = renderComposer();
    fireEvent.drop(box, {
      dataTransfer: { files: [new File([], "notes.txt")], types: ["Files"], getData: () => "" },
    });
    const [chip] = within(chips() as HTMLElement).getAllByRole("listitem");
    expect(within(chip as HTMLElement).getByText(EMPTY_FILE)).toHaveClass("text-ui-danger-text");
    expect(FakeXhr.all).toHaveLength(0);
  });

  it("이미지 상한·파일 상한을 칩마다 따로 — 큰 사진은 「5 MB를 넘습니다」, 같은 크기의 PDF 는 올린다", () => {
    const { box } = renderComposer();
    fireEvent.drop(box, {
      dataTransfer: {
        files: [pngFile("큰.png", 5 * 1024 * 1024 + 1), pdfFile("큰.pdf", 5 * 1024 * 1024 + 1)],
        types: ["Files"],
        getData: () => "",
      },
    });
    const [png, pdf] = within(chips() as HTMLElement).getAllByRole("listitem");
    expect(within(png as HTMLElement).getByText(TOO_BIG)).toHaveClass("text-ui-danger-text");
    expect(
      within(pdf as HTMLElement).getByRole("progressbar", { name: "큰.pdf 업로드 중" }),
    ).toBeInTheDocument();
    expect(FakeXhr.all).toHaveLength(1);
  });
});

describe("슬래시 명령과 첨부", () => {
  it("/stop 은 명령으로만 처리하고 칩은 남긴다", async () => {
    fake.onAck("message.send", confirmed);
    const { box, editor } = renderComposer();
    await pick(pngFile("남을.png"));
    await finish(0);
    setDoc(editor, doc(p(t("/stop"))));
    fireEvent.keyDown(box, { key: "Enter" });
    expect(toastInfo).toHaveBeenCalledWith("진행 중인 실행이 없습니다");
    expect(fake.sentOf("message.send")).toEqual([]);
    expect(editor.isEmpty).toBe(true);
    expect(within(chips() as HTMLElement).getByText("남을.png")).toBeInTheDocument();
    // 칩은 그대로 보낼 수 있다
    expect(sendButton()).toBeEnabled();
  });
});

it("채널을 옮기면 칩을 비우고 올리던 것을 끊는다(첨부는 채널별로 들고 다니지 않는다)", async () => {
  const { box, rerender } = renderComposer();
  await pick(pngFile());
  box.focus();
  act(() => rerender(CH2));
  expect(xhrAt(0).aborted).toBe(true);
  expect(chips()).toBeNull();
  // 훅 안의 비우기다 — 칩 빼기처럼 초점을 옆 칩·「파일 첨부」로 옮기지 않는다
  expect(document.activeElement).toBe(box);
});

describe("칩을 빼면 초점을 옮긴다 — body 로 떨어지지 않게", () => {
  const removeButton = (name: string) => screen.getByRole("button", { name: `${name} 제거` });

  it("focusAfterRemove: 다음 칩 → 이전 칩 → 없으면 null", () => {
    expect(focusAfterRemove(["a", "b", "c"], "b")).toBe("c");
    expect(focusAfterRemove(["a", "b", "c"], "c")).toBe("b");
    expect(focusAfterRemove(["a"], "a")).toBeNull();
    expect(focusAfterRemove(["a", "b"], "없음")).toBeNull();
  });

  it("세 칩에서 가운데를 빼면 셋째 칩의 빼기 버튼으로 — 키보드", async () => {
    renderComposer();
    await pick(pngFile("a.png"), pngFile("b.png"), pngFile("c.png"));
    removeButton("b.png").focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: "b.png 제거" })).toBeNull();
    expect(document.activeElement).toBe(removeButton("c.png"));
  });

  it("마지막 칩을 빼면 이전 칩의 빼기 버튼으로 — 마우스", async () => {
    renderComposer();
    await pick(pngFile("a.png"), pngFile("b.png"), pngFile("c.png"));
    await userEvent.click(removeButton("c.png"));
    expect(document.activeElement).toBe(removeButton("b.png"));
  });

  it("하나 남은 칩을 빼면 「파일 첨부」 버튼으로", async () => {
    renderComposer();
    await pick(pngFile("a.png"));
    await userEvent.click(removeButton("a.png"));
    expect(chips()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "파일 첨부" }));
  });

  it("보낸 뒤 칩을 비울 때는 초점을 옮기지 않는다 — 편집기에 남는다", async () => {
    fake.onAck("message.send", confirmed);
    const { box } = renderComposer();
    await pick(pngFile("a.png"), pngFile("b.png"));
    await finish(0);
    await finish(1);
    box.focus();
    fireEvent.keyDown(box, { key: "Enter" });
    expect(fake.sentOf("message.send")).toHaveLength(1);
    expect(chips()).toBeNull();
    expect(document.activeElement).toBe(box);
  });
});

describe("보내기 전 사진 크게 보기", () => {
  const photoButton = (name: string) => screen.getByRole("button", { name: `${name} 크게 보기` });
  const openPhoto = (name: string) => userEvent.click(photoButton(name));
  const dialog = (name?: string) => screen.queryByRole("dialog", name === undefined ? {} : { name });
  const attachButton = () => screen.getByRole("button", { name: "파일 첨부" });
  /** 창이 떠 있는 동안 뒤의 칩은 접근성 트리에서 가려진다 — DOM 으로 짚는다 */
  const chipImg = (i: number) =>
    document.querySelectorAll('ul[aria-label="첨부할 파일"] > li')[i]?.querySelector("img") as HTMLElement;

  it("작은 그림과 이름이 한 단추 — 누르면 그 사진의 로컬 주소로 연다. 내려받기·메시지로 가기는 없다", async () => {
    renderComposer();
    await pick(pngFile("사진.png"));
    await finish(0, uploaded(1, "사진.png"));
    const button = photoButton("사진.png");
    expect(button).toContainElement(chipImg(0));
    expect(button).toContainElement(screen.getByText("사진.png"));
    expect(button).not.toContainElement(screen.getByRole("button", { name: "사진.png 제거" }));
    const made = urls.create.mock.calls.length;
    await userEvent.click(button);
    const box = dialog("사진.png") as HTMLElement;
    expect(within(box).getByRole("img", { name: "사진.png" })).toHaveAttribute("src", "blob:1");
    expect(within(box).queryByRole("link")).toBeNull();
    expect(within(box).queryByRole("button", { name: "메시지로 이동" })).toBeNull();
    // 칩의 주소를 그대로 쓴다 — 새로 만들지도, 보는 동안 놓지도 않는다
    expect(urls.create).toHaveBeenCalledTimes(made);
    expect(urls.revoke).not.toHaveBeenCalled();
  });

  it("올리는 중·실패한 사진도 열린다 — 진행 막대와 오류 글은 단추 밖", async () => {
    renderComposer();
    await pick(pngFile("올림.png"), pngFile("큰.png", 5 * 1024 * 1024 + 1));
    expect(photoButton("올림.png")).not.toContainElement(
      screen.getByRole("progressbar", { name: "올림.png 업로드 중" }),
    );
    expect(photoButton("큰.png")).not.toContainElement(screen.getByText(TOO_BIG));
    await openPhoto("올림.png");
    expect(dialog("올림.png")).toHaveAccessibleDescription("1 / 2");
    // 보는 사이 올리기가 끝나도 그대로
    await finish(0, uploaded(1, "올림.png"));
    expect(dialog("올림.png")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await openPhoto("큰.png");
    expect(screen.getByRole("img", { name: "큰.png" })).toHaveAttribute("src", "blob:2");
  });

  it("사진이 여럿이면 칩 순서대로 ←/→ — 사진이 아닌 칩은 건너뛰고 단추도 없다", async () => {
    renderComposer();
    await pick(pngFile("a.png"), pdfFile("b.pdf"), pngFile("c.png"));
    expect(screen.queryByRole("button", { name: "b.pdf 크게 보기" })).toBeNull();
    await openPhoto("a.png");
    await userEvent.keyboard("{ArrowRight}");
    expect(dialog("c.png")).toHaveAccessibleDescription("2 / 2");
    await userEvent.keyboard("{ArrowLeft}");
    expect(dialog("a.png")).toHaveAccessibleDescription("1 / 2");
  });

  it("보는 중에 채널을 옮기면 닫히고, 거기서 사진을 새로 넣어도 저절로 열리지 않는다", async () => {
    const { rerender } = renderComposer();
    await pick(pngFile("a.png"));
    await openPhoto("a.png");
    act(() => rerender(CH2));
    expect(dialog()).toBeNull();
    await pick(pngFile("b.png"));
    expect(photoButton("b.png")).toBeInTheDocument();
    expect(dialog()).toBeNull();
  });

  it("보는 중에 앞 사진이 깨지거나 서버가 file 로 판별해도 보던 사진 그대로, 보던 사진이 그러면 닫힌다", async () => {
    renderComposer();
    await pick(pngFile("a.png"), pngFile("b.png"), pngFile("c.png"), pngFile("d.png"));
    await openPhoto("c.png");
    fireEvent.error(chipImg(0));
    expect(dialog("c.png")).toHaveAccessibleDescription("2 / 3");
    await finish(1, { ...uploaded(2, "b.png"), kind: "file" });
    expect(dialog("c.png")).toHaveAccessibleDescription("1 / 2");
    fireEvent.error(chipImg(2));
    expect(dialog()).toBeNull();
    // 연 단추가 파일 칩으로 바뀌어 사라졌다
    await waitFor(() => expect(document.activeElement).toBe(attachButton()));
  });

  it("창 안에서 끌어 놓기·붙여넣기·Enter 를 해도 작성기는 그대로", async () => {
    fake.onAck("message.send", confirmed);
    const { editor } = renderComposer();
    setDoc(editor, doc(p(t("아직"))));
    await pick(pngFile("a.png"));
    await finish(0);
    await openPhoto("a.png");
    const inside = within(dialog("a.png") as HTMLElement).getByRole("img");
    const dataTransfer = {
      files: [pngFile("끈.png")],
      types: ["Files"],
      dropEffect: "none",
      getData: () => "",
    };
    fireEvent.dragOver(inside, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe("none");
    fireEvent.drop(inside, { dataTransfer });
    fireEvent.paste(inside, { clipboardData: dataTransfer });
    fireEvent.keyDown(dialog("a.png") as HTMLElement, { key: "Enter" });
    expect(FakeXhr.all).toHaveLength(1);
    expect(fake.sentOf("message.send")).toEqual([]);
    expect(editor.getText()).toBe("아직");
    expect(dialog("a.png")).toBeInTheDocument();
  });

  it("닫으면 초점이 연 단추로 — 넘겨 본 뒤에도, 편집기로 가지 않는다", async () => {
    renderComposer();
    await pick(pngFile("a.png"), pngFile("b.png"));
    await openPhoto("a.png");
    await userEvent.keyboard("{ArrowRight}");
    await userEvent.keyboard("{Escape}");
    expect(dialog()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(photoButton("a.png")));
  });

  it("닫을 때 연 칩이 없으면 「파일 첨부」로 — 다른 자리가 이미 초점을 가져갔으면 뺏지 않는다", async () => {
    const { box, rerender } = renderComposer();
    await pick(pngFile("a.png"));
    await openPhoto("a.png");
    act(() => rerender(CH2));
    await waitFor(() => expect(document.activeElement).toBe(attachButton()));

    await pick(pngFile("b.png"));
    await openPhoto("b.png");
    act(() => rerender(CH));
    act(() => box.focus());
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    expect(document.activeElement).toBe(box);
  });
});

describe("보내기 전 파일 보기", () => {
  const textFile = (name: string, text = "첫 줄", type = "") => new File([text], name, { type });
  const viewButton = (name: string) => screen.getByRole("button", { name: `${name} 보기` });
  const dialog = (name?: string) => screen.queryByRole("dialog", name === undefined ? {} : { name });
  const attachButton = () => screen.getByRole("button", { name: "파일 첨부" });

  it("아이콘과 이름이 한 단추 — 크기·진행 막대·오류는 단추 밖. 열 수 없는 파일은 단추가 아니다", async () => {
    renderComposer();
    await pick(
      pdfFile("보고.pdf", 2048),
      pdfFile("큰.pdf", 20 * 1024 * 1024 + 1),
      new File(["PK"], "묶음.zip", { type: "application/zip" }),
    );
    const button = viewButton("보고.pdf");
    expect(button).toContainElement(screen.getByText("보고.pdf"));
    expect(button.querySelector('[data-icon="file"]')).not.toBeNull();
    expect(button).not.toContainElement(screen.getByText("2 KB"));
    expect(button).not.toContainElement(screen.getByRole("progressbar", { name: "보고.pdf 업로드 중" }));
    expect(viewButton("큰.pdf")).not.toContainElement(screen.getByText(TOO_BIG_FILE));
    expect(screen.getByText("묶음.zip").closest("button")).toBeNull();
    expect(screen.getByRole("button", { name: "묶음.zip 제거" })).toBeInTheDocument();
  });

  it("올리는 중·실패한 것도 이 기기의 파일로 연다 — 받는 요청도 「다운로드」도 없다", async () => {
    const fetched = vi.spyOn(globalThis, "fetch");
    renderComposer();
    await pick(textFile("올림.log", "올리는 중인 글"), textFile("실패.md", "# 실패한 글"));
    await act(async () => xhrAt(1).respond(400, { code: "VALIDATION", message: "거절" }));
    const before = fetched.mock.calls.length;
    await userEvent.click(viewButton("올림.log"));
    expect(await screen.findByText("올리는 중인 글")).toBeInTheDocument();
    expect(within(dialog("올림.log") as HTMLElement).queryByRole("link")).toBeNull();
    // 보는 사이 올리기가 끝나도 그대로
    await finish(0, { ...uploaded(1, "올림.log"), kind: "file", mime: "text/plain" });
    expect(dialog("올림.log")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(viewButton("올림.log")).toHaveFocus());
    await userEvent.click(viewButton("실패.md"));
    expect(await screen.findByRole("heading", { name: "실패한 글" })).toBeInTheDocument();
    expect(fetched.mock.calls).toHaveLength(before);
    expect(FakeXhr.all).toHaveLength(2);
  });

  it("파일을 그리다 던져도 쓰던 글과 칩이 남는다", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { editor } = renderComposer();
    setDoc(editor, doc(p(t("쓰던 글"))));
    await pick(textFile("a.md", THROWS), textFile("b.log"));
    await userEvent.click(viewButton("a.md"));
    expect(await screen.findByText(THROWS, { selector: "pre" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(viewButton("a.md")).toHaveFocus());
    expect(editor.getText()).toBe("쓰던 글");
    expect(within(chips() as HTMLElement).getAllByRole("listitem")).toHaveLength(2);
  });

  it("보는 중에 채널을 옮기면 닫히고 초점은 「파일 첨부」로 — 새로 넣어도 저절로 열리지 않는다", async () => {
    const { rerender } = renderComposer();
    await pick(textFile("a.log"));
    await userEvent.click(viewButton("a.log"));
    await screen.findByText("첫 줄");
    act(() => rerender(CH2));
    expect(dialog()).toBeNull();
    await waitFor(() => expect(attachButton()).toHaveFocus());
    await pick(textFile("a.log"));
    expect(viewButton("a.log")).toBeInTheDocument();
    expect(dialog()).toBeNull();
  });

  it("보는 중에 칩이 빠지면 닫히고 초점은 「파일 첨부」로", async () => {
    renderComposer();
    await pick(textFile("a.log"), textFile("b.log"));
    await userEvent.click(viewButton("a.log"));
    await screen.findByText("첫 줄");
    // 창이 뒤를 가려 사람은 누르지 못한다 — 칩이 빠지는 것만 본다
    const remove = document.querySelector<HTMLElement>('[aria-label="a.log 제거"]');
    fireEvent.click(remove as HTMLElement);
    (document.activeElement as HTMLElement).blur();
    expect(dialog()).toBeNull();
    await waitFor(() => expect(attachButton()).toHaveFocus());
  });

  it("창 안에서 끌어 놓기·붙여넣기·Enter 를 해도 작성기는 그대로", async () => {
    fake.onAck("message.send", confirmed);
    const { editor } = renderComposer();
    setDoc(editor, doc(p(t("아직"))));
    await pick(textFile("a.log"));
    await finish(0);
    await userEvent.click(viewButton("a.log"));
    const inside = await screen.findByText("첫 줄");
    const dataTransfer = {
      files: [pngFile("끈.png")],
      types: ["Files"],
      dropEffect: "none",
      getData: () => "",
    };
    fireEvent.dragOver(inside, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe("none");
    fireEvent.drop(inside, { dataTransfer });
    fireEvent.paste(inside, { clipboardData: dataTransfer });
    fireEvent.keyDown(inside, { key: "Enter" });
    expect(FakeXhr.all).toHaveLength(1);
    expect(fake.sentOf("message.send")).toEqual([]);
    expect(editor.getText()).toBe("아직");
    expect(dialog("a.log")).toBeInTheDocument();
  });

  it("이름만 사진인 파일은 사진도 글도 아니다 — 열 단추가 없다", async () => {
    renderComposer();
    await pick(pngFile("가짜.png"));
    fireEvent.error(document.querySelector("li img") as HTMLElement);
    expect(screen.getAllByRole("button", { name: /가짜\.png/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "가짜.png 제거" })).toBeInTheDocument();
  });
});
