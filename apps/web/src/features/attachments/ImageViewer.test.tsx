import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { AppDialog } from "@/ui/app-dialog";
import { useImageViewer, type ViewerImage } from "./ImageViewer";

const IMAGES: ViewerImage[] = [
  { src: "/api/v1/attachments/a", name: "하나.png", downloadHref: "/api/v1/attachments/a?download=1" },
  { src: "/api/v1/attachments/b", name: "둘.png", downloadHref: "/api/v1/attachments/b?download=1" },
  { src: "/api/v1/attachments/c", name: "셋.png", downloadHref: "/api/v1/attachments/c?download=1" },
];

/** 이미지마다 여는 버튼 하나 — 메시지 첨부·media 블록이 쓰는 방식 그대로 */
function Harness({ images, onTriggerGone }: { images: ViewerImage[]; onTriggerGone?: () => void }) {
  const { open, viewer } = useImageViewer(images, { onTriggerGone });
  return (
    <>
      {images.map((im, i) => (
        <button key={im.src} type="button" onClick={(e) => open(i, e.currentTarget)}>
          {im.name} 크게 보기
        </button>
      ))}
      {viewer}
    </>
  );
}

describe("ImageViewer — 크게 보기(스펙 6.4)", () => {
  it("열면 대화상자 이름이 그 이미지 이름, n / 전체, 원본 내려받기는 ?download=1", async () => {
    const user = userEvent.setup();
    render(<Harness images={IMAGES} />);
    await user.click(screen.getByRole("button", { name: "둘.png 크게 보기" }));
    const dialog = screen.getByRole("dialog", { name: "둘.png" });
    expect(dialog).toHaveAccessibleDescription("2 / 3");
    expect(screen.getByRole("img", { name: "둘.png" })).toHaveAttribute("src", "/api/v1/attachments/b");
    expect(screen.getByRole("link", { name: "원본 다운로드" })).toHaveAttribute(
      "href",
      "/api/v1/attachments/b?download=1",
    );
  });

  it("→·← 로 넘기고 끝에서 멈춘다 — 되돌지 않는다", async () => {
    const user = userEvent.setup();
    render(<Harness images={IMAGES} />);
    await user.click(screen.getByRole("button", { name: "둘.png 크게 보기" }));
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("dialog", { name: "셋.png" })).toHaveAccessibleDescription("3 / 3");
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("dialog", { name: "셋.png" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "다음 이미지" })).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}");
    expect(screen.getByRole("dialog", { name: "하나.png" })).toHaveAccessibleDescription("1 / 3");
    expect(screen.getByRole("button", { name: "이전 이미지" })).toHaveAttribute("aria-disabled", "true");
    // 화살표 버튼도 같은 일을 한다
    await user.click(screen.getByRole("button", { name: "다음 이미지" }));
    expect(screen.getByRole("dialog", { name: "둘.png" })).toBeInTheDocument();
  });

  it("그림을 누른 뒤에도 ←·→ 가 먹는다", async () => {
    const user = userEvent.setup();
    render(<Harness images={IMAGES} />);
    await user.click(screen.getByRole("button", { name: "하나.png 크게 보기" }));
    await user.click(screen.getByRole("img", { name: "하나.png" }));
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("dialog", { name: "둘.png" })).toBeInTheDocument();
  });

  it("다음 버튼으로 끝에 닿아도 초점이 그 버튼에 남고 ← 가 먹는다 — disabled 가 아니라 aria-disabled", async () => {
    // disabled 가 되면 브라우저는 초점을 body 로 빼고 ←/→ 가 DialogContent 에 닿지 않는다(jsdom 은 blur 하지 않는다 —
    // 그래서 disabled 속성이 없다는 것도 따로 단언한다)
    const user = userEvent.setup();
    render(<Harness images={IMAGES} />);
    await user.click(screen.getByRole("button", { name: "하나.png 크게 보기" }));
    const next = screen.getByRole("button", { name: "다음 이미지" });
    await user.click(next);
    await user.click(next);
    expect(screen.getByRole("dialog", { name: "셋.png" })).toBeInTheDocument();
    expect(next).toHaveAttribute("aria-disabled", "true");
    expect(next).not.toHaveAttribute("disabled");
    expect(document.activeElement).toBe(next);
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("dialog", { name: "둘.png" })).toHaveAccessibleDescription("2 / 3");
  });

  it("끝에서 다음·처음에서 이전을 눌러도 장이 안 바뀐다", async () => {
    const user = userEvent.setup();
    render(<Harness images={IMAGES} />);
    await user.click(screen.getByRole("button", { name: "셋.png 크게 보기" }));
    await user.click(screen.getByRole("button", { name: "다음 이미지" }));
    expect(screen.getByRole("dialog", { name: "셋.png" })).toHaveAccessibleDescription("3 / 3");
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    const prev = screen.getByRole("button", { name: "이전 이미지" });
    expect(prev).not.toHaveAttribute("disabled");
    await user.click(prev);
    expect(screen.getByRole("dialog", { name: "하나.png" })).toHaveAccessibleDescription("1 / 3");
  });

  it("Esc 로 닫으면 초점이 연 버튼으로 돌아간다", async () => {
    const user = userEvent.setup();
    render(<Harness images={IMAGES} />);
    const trigger = screen.getByRole("button", { name: "셋.png 크게 보기" });
    await user.click(trigger);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.keyboard("{ArrowLeft}");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("닫기 버튼으로 닫아도 초점이 연 버튼으로", async () => {
    const user = userEvent.setup();
    render(<Harness images={IMAGES} />);
    const trigger = screen.getByRole("button", { name: "하나.png 크게 보기" });
    await user.click(trigger);
    await user.click(screen.getByRole("button", { name: "닫기" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("https 이미지는 내려받기 링크가 없다 — 한 장이면 넘기기 버튼도 없다", async () => {
    const user = userEvent.setup();
    render(<Harness images={[{ src: "https://e.com/x.png", name: "바깥 그림" }]} />);
    await user.click(screen.getByRole("button", { name: "바깥 그림 크게 보기" }));
    const dialog = screen.getByRole("dialog", { name: "바깥 그림" });
    expect(dialog).toHaveAccessibleDescription("1 / 1");
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: "다음 이미지" })).toBeNull();
    expect(screen.getByRole("img", { name: "바깥 그림" })).toHaveAttribute("referrerpolicy", "no-referrer");
  });

  it("대화상자 제목·title·alt 에서 방향 제어 문자를 빼고, 이름은 <bdi> 로 격리한다 — 옛 이름도 확장자를 속이지 못하게", async () => {
    const user = userEvent.setup();
    const spoof = [{ ...IMAGES[0], name: "photo\u202Egnp.exe" } as ViewerImage];
    render(<Harness images={spoof} />);
    await user.click(screen.getByRole("button", { name: "photo\u202Egnp.exe 크게 보기" }));
    const dialog = screen.getByRole("dialog", { name: "photognp.exe" });
    const title = screen.getByText("photognp.exe", { selector: "bdi" });
    expect(title).toHaveAttribute("title", "photognp.exe");
    expect(within(dialog).getByRole("img")).toHaveAttribute("alt", "photognp.exe");
    expect(dialog.outerHTML).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/);
  });

  it("머리의 단추에 초점이 있어도 ←/→ 로 넘긴다", async () => {
    const user = userEvent.setup();
    render(<Harness images={IMAGES} />);
    await user.click(screen.getByRole("button", { name: "하나.png 크게 보기" }));
    within(screen.getByRole("dialog")).getByRole("button", { name: "닫기" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.queryByRole("dialog", { name: "하나.png" })).toBeNull();
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("dialog", { name: "하나.png" })).toBeInTheDocument();
  });

  it("onGoToMessage 가 있으면 「메시지로 이동」 — 누르면 닫고 부른다. 없으면 단추가 없다(메시지 본문의 격자)", async () => {
    const user = userEvent.setup();
    const go = vi.fn();
    const { unmount } = render(<Harness images={[{ ...(IMAGES[0] as ViewerImage), onGoToMessage: go }]} />);
    await user.click(screen.getByRole("button", { name: "하나.png 크게 보기" }));
    await user.click(screen.getByRole("button", { name: "메시지로 이동" }));
    expect(go).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    unmount();
    render(<Harness images={IMAGES} />);
    await user.click(screen.getByRole("button", { name: "하나.png 크게 보기" }));
    expect(screen.queryByRole("button", { name: "메시지로 이동" })).toBeNull();
  });
});

describe("useImageViewer — 열려 있는 동안 목록이 바뀔 때(id 를 준 이미지)", () => {
  const [A, B, C] = IMAGES.map((im, i) => ({ ...im, id: `k${i}` })) as [
    ViewerImage,
    ViewerImage,
    ViewerImage,
  ];

  it("다른 이미지가 빠져도 보던 이미지 그대로 — 순서와 넘기기만 새 목록을 따른다", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Harness images={[A, B, C]} />);
    await user.click(screen.getByRole("button", { name: "둘.png 크게 보기" }));
    rerender(<Harness images={[B, C]} />);
    expect(screen.getByRole("dialog", { name: "둘.png" })).toHaveAccessibleDescription("1 / 2");
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("dialog", { name: "셋.png" })).toHaveAccessibleDescription("2 / 2");
    // 넘겨서 온 이미지도 같다
    rerender(<Harness images={[C]} />);
    expect(screen.getByRole("dialog", { name: "셋.png" })).toHaveAccessibleDescription("1 / 1");
  });

  it("보던 이미지가 빠지면 닫힌다 — 같은 이미지가 돌아와도 저절로 열리지 않는다", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Harness images={[A, B]} />);
    await user.click(screen.getByRole("button", { name: "둘.png 크게 보기" }));
    rerender(<Harness images={[A]} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(<Harness images={[A, B]} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("연 버튼이 사라진 채 닫히면 onTriggerGone, 남아 있으면 부르지 않고 그 버튼으로", async () => {
    const user = userEvent.setup();
    const gone = vi.fn();
    const { rerender } = render(<Harness images={[A, B]} onTriggerGone={gone} />);
    const trigger = screen.getByRole("button", { name: "둘.png 크게 보기" });
    await user.click(trigger);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(gone).not.toHaveBeenCalled();
    await user.click(trigger);
    rerender(<Harness images={[A]} onTriggerGone={gone} />);
    await waitFor(() => expect(gone).toHaveBeenCalledTimes(1));
  });

  it("대화상자(폰의 스레드) 안에서 연 버튼이 사라지면 — 초점이 그 대화상자 자신에 떨어져도 onTriggerGone", async () => {
    const user = userEvent.setup();
    const gone = vi.fn();
    let drop!: () => void;
    function Sheet() {
      const [images, setImages] = useState([A, B]);
      drop = () => setImages([A]);
      return (
        <AppDialog open title="스레드">
          <Harness images={images} onTriggerGone={gone} />
        </AppDialog>
      );
    }
    render(<Sheet />);
    await user.click(screen.getByRole("button", { name: "둘.png 크게 보기" }));
    act(() => drop());
    // 브라우저에서는 바깥 대화상자의 초점 가둠이 떨어진 초점을 제 상자로 가져간다 — jsdom 에서는 그러지 않아 흉내 낸다
    screen.getByRole("dialog", { name: "스레드" }).focus();
    await waitFor(() => expect(gone).toHaveBeenCalledTimes(1));
  });
});
