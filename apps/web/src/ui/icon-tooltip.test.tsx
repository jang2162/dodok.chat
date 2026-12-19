import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PopoverContent, Popover, PopoverTrigger } from "@/ui/popover";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "./button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "./dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./dropdown-menu";
import { ICON_TOOLTIP_DELAY_MS, IconTooltip } from "./icon-tooltip";
import { Sheet, SheetContent, SheetTitle } from "./sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./tooltip";

const tip = () => screen.queryByRole("tooltip");
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const hover = (el: Element, pointerType = "mouse", buttons = 0) => {
  fireEvent.pointerEnter(el, { pointerType, buttons });
  fireEvent.pointerMove(el, { pointerType, buttons });
};
const leave = (el: Element) => fireEvent.pointerLeave(el, { pointerType: "mouse" });
/** user-event 시험은 실제 시간으로 — 가짜 타이머에서 멈춘다. 키보드로는 기다림 없이 뜬다 */
const realUser = () => {
  vi.useRealTimers();
  return userEvent.setup();
};
const settle = () => act(() => new Promise((done) => setTimeout(done, ICON_TOOLTIP_DELAY_MS + 50)));

beforeEach(() => {
  vi.useFakeTimers();
  // 앞 시험의 마지막 키가 남지 않게
  fireEvent.pointerDown(document.body);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("마우스", () => {
  it.each(["icon", "icon-xs", "icon-sm", "icon-lg"] as const)(
    "size=%s 는 0.3초 뒤 이름이 뜨고 떠나면 사라진다",
    (size) => {
      render(<Button size={size} aria-label="채널 설정" />, { wrapper: TooltipProvider });
      const button = screen.getByRole("button", { name: "채널 설정" });
      hover(button);
      wait(ICON_TOOLTIP_DELAY_MS - 1);
      expect(tip()).toBeNull();
      wait(1);
      expect(tip()).toHaveTextContent(/^채널 설정$/);
      leave(button);
      expect(tip()).toBeNull();
    },
  );

  it("0.3초다", () => expect(ICON_TOOLTIP_DELAY_MS).toBe(300));

  it("하나가 떠 있다가 옆 단추로 옮기면 곧바로 바뀌고 둘이 함께 뜨지 않는다", () => {
    render(
      <TooltipProvider>
        <Button size="icon" aria-label="파일" />
        <Button size="icon" aria-label="새 세션" />
      </TooltipProvider>,
    );
    const [a, b] = screen.getAllByRole("button");
    hover(a!);
    wait(300);
    leave(a!);
    hover(b!);
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
    expect(tip()).toHaveTextContent("새 세션");
  });

  it("한참 뒤에 옮기면 다시 0.3초를 기다린다", () => {
    render(
      <TooltipProvider>
        <Button size="icon" aria-label="파일" />
        <Button size="icon" aria-label="새 세션" />
      </TooltipProvider>,
    );
    const [a, b] = screen.getAllByRole("button");
    hover(a!);
    wait(300);
    leave(a!);
    wait(301);
    hover(b!);
    expect(tip()).toBeNull();
    wait(300);
    expect(tip()).toHaveTextContent("새 세션");
  });

  it("자기 툴팁이 있는 자리가 열리면 앞의 것은 사라진다", () => {
    render(
      <TooltipProvider>
        <Button size="icon" aria-label="파일" />
        <Tooltip>
          <TooltipTrigger>칩</TooltipTrigger>
          <TooltipContent>@mia</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );
    hover(screen.getByRole("button", { name: "파일" }));
    wait(300);
    hover(screen.getByRole("button", { name: "칩" }));
    wait(0);
    expect(screen.queryByText("파일")).toBeNull();
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
  });

  it("떠 있어도 아래 것을 누르지 못하게 가리지 않는다", () => {
    render(<Button size="icon" aria-label="파일" />);
    hover(screen.getByRole("button"));
    wait(300);
    const content = document.querySelector("[data-slot=tooltip-content]");
    expect(content).toHaveStyle({ pointerEvents: "none" });
    // 자리를 잡는 Radix 의 바깥 상자는 이 겉에서 물려받는다
    expect(content!.closest("[data-radix-popper-content-wrapper]")!.parentElement).toHaveClass(
      "pointer-events-none",
    );
  });

  it("터치로는 뜨지 않는다", () => {
    render(<Button size="icon" aria-label="파일" />);
    hover(screen.getByRole("button"), "touch");
    wait(1000);
    expect(tip()).toBeNull();
  });
});

describe("글", () => {
  it("asChild 는 안쪽 링크의 글을 쓰고 title 을 남기지 않는다", () => {
    render(
      <Button asChild size="icon-sm">
        <a href="/x" aria-label="새 세션" title="새 세션">
          +
        </a>
      </Button>,
    );
    const link = screen.getByRole("link", { name: "새 세션" });
    expect(link).not.toHaveAttribute("title");
    hover(link);
    wait(300);
    expect(tip()).toHaveTextContent("새 세션");
  });

  it("title 이 이름과 다르면 title 을 쓰고, 떠 있는 동안 설명으로 잇는다", () => {
    render(<Button size="icon" aria-label="@dev 설정" title="이 세션 설정" />);
    const button = screen.getByRole("button", { name: "@dev 설정" });
    expect(button).not.toHaveAttribute("title");
    expect(button).not.toHaveAttribute("aria-describedby");
    hover(button);
    wait(300);
    expect(tip()).toHaveTextContent("이 세션 설정");
    expect(button).toHaveAccessibleName("@dev 설정");
    expect(button.getAttribute("aria-describedby")).toBe(tip()!.id);
    leave(button);
    expect(button).not.toHaveAttribute("aria-describedby");
  });

  it("글이 이름과 같으면 설명으로 잇지 않는다", () => {
    render(
      <>
        <Button size="icon" aria-label="파일" title="파일" />
        <Button size="icon" tooltip="닫기">
          <span className="sr-only">닫기</span>
        </Button>
      </>,
    );
    for (const name of ["파일", "닫기"]) {
      const button = screen.getByRole("button", { name });
      hover(button);
      wait(300);
      expect(tip()).toHaveTextContent(name);
      expect(button).not.toHaveAttribute("aria-describedby");
      leave(button);
    }
  });

  it("단추가 이미 가진 설명은 그대로다", () => {
    render(<Button size="icon" aria-label="보내기" title="⌘Enter" aria-describedby="why" />);
    hover(screen.getByRole("button"));
    wait(300);
    expect(tip()).toHaveTextContent("⌘Enter");
    expect(screen.getByRole("button")).toHaveAttribute("aria-describedby", "why");
  });

  it("이름이 title 뿐이던 단추는 이름을 잃지 않는다", () => {
    render(<Button size="icon" title="새로 고침" />);
    const button = screen.getByRole("button", { name: "새로 고침" });
    expect(button).not.toHaveAttribute("title");
    hover(button);
    wait(300);
    expect(tip()).toHaveTextContent("새로 고침");
  });

  it("tooltip={false} 와 글이 있는 크기는 뜨지 않는다", () => {
    render(
      <>
        <Button size="icon" aria-label="파일" tooltip={false} />
        <Button size="sm" aria-label="저장" title="저장합니다">
          저장
        </Button>
      </>,
    );
    for (const button of screen.getAllByRole("button")) {
      hover(button);
      wait(1000);
      expect(tip()).toBeNull();
      leave(button);
    }
    expect(screen.getByRole("button", { name: "저장" })).toHaveAttribute("title", "저장합니다");
  });

  it("낱개 단추도 감싸면 뜨고, 단추의 속성은 그대로다", () => {
    render(
      <IconTooltip label="접기">
        <button type="button" aria-label="접기" />
      </IconTooltip>,
    );
    const button = screen.getByRole("button", { name: "접기" });
    expect(button.getAttributeNames().toSorted()).toEqual(["aria-label", "type"]);
    hover(button);
    wait(300);
    expect(tip()).toHaveTextContent("접기");
  });
});

describe("초점", () => {
  it("Tab 으로 옮기면 뜨고 클릭으로는 뜨지 않는다", async () => {
    const u = realUser();
    render(<Button size="icon" aria-label="파일" />);
    await u.tab();
    expect(screen.getByRole("button")).toHaveFocus();
    expect(tip()).toHaveTextContent("파일");
    await u.tab();
    expect(tip()).toBeNull();
    fireEvent.pointerDown(screen.getByRole("button"));
    fireEvent.pointerUp(screen.getByRole("button"));
    act(() => screen.getByRole("button").focus());
    expect(tip()).toBeNull();
  });

  it("대화상자를 Enter 로 열어 첫 단추에 초점이 가도 뜨지 않는다", async () => {
    const u = realUser();
    render(
      <Dialog>
        <DialogTrigger>열기</DialogTrigger>
        <DialogContent showCloseButton={false} aria-describedby={undefined}>
          <DialogTitle>대화상자</DialogTitle>
          <Button size="icon" aria-label="첫 단추" />
        </DialogContent>
      </Dialog>,
    );
    await u.tab();
    await u.keyboard("{Enter}");
    await settle();
    expect(screen.getByRole("button", { name: "첫 단추" })).toHaveFocus();
    expect(tip()).toBeNull();
  });

  it.each([["{ArrowDown}{Enter}"], ["{Escape}"]])(
    "메뉴를 %s 로 닫고 초점이 돌아와도 뜨지 않는다",
    async (keys) => {
      const u = realUser();
      render(
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon" aria-label="더보기" />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>하나</DropdownMenuItem>
            <DropdownMenuItem>둘</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
      );
      await u.tab();
      await u.keyboard("{Enter}");
      expect(screen.getByRole("menu")).toBeInTheDocument();
      expect(tip()).toBeNull();
      await u.keyboard(keys);
      await settle();
      expect(screen.queryByRole("menu")).toBeNull();
      expect(screen.getByRole("button", { name: "더보기" })).toHaveFocus();
      expect(tip()).toBeNull();
    },
  );
});

describe("닫기 단추", () => {
  it.each([
    ["대화상자", Dialog, DialogContent, DialogTitle],
    ["시트", Sheet, SheetContent, SheetTitle],
  ] as const)("%s 의 닫기에 올리면 「닫기」가 뜬다", (_, Root, Content, Title) => {
    render(
      <Root defaultOpen>
        <Content aria-describedby={undefined}>
          <Title>제목</Title>
        </Content>
      </Root>,
    );
    const close = screen.getByRole("button", { name: "닫기" });
    hover(close);
    wait(300);
    expect(tip()).toHaveTextContent("닫기");
    expect(close).not.toHaveAttribute("aria-describedby");
  });
});

describe("누르기", () => {
  it("누르면 사라지고 그대로 있으면 다시 뜨지 않는다", () => {
    render(<Button size="icon" aria-label="파일" />);
    const button = screen.getByRole("button");
    hover(button);
    wait(300);
    fireEvent.pointerDown(button);
    expect(tip()).toBeNull();
    fireEvent.pointerUp(button);
    fireEvent.click(button);
    fireEvent.pointerMove(button);
    wait(1000);
    expect(tip()).toBeNull();
    leave(button);
    hover(button);
    wait(300);
    expect(tip()).toHaveTextContent("파일");
  });

  // 라우터의 Link 는 클릭을 preventDefault 하고, 메뉴 여는 단추는 pointerdown 을 preventDefault 한다 — Radix 는 그러면 닫지 않는다
  it("단추가 이벤트를 preventDefault 해도, 0.3초가 되기 전에 눌러도 뜨지 않는다", () => {
    render(
      <Button
        size="icon"
        aria-label="파일"
        onPointerDown={(e) => e.preventDefault()}
        onClick={(e) => e.preventDefault()}
      />,
    );
    const button = screen.getByRole("button");
    hover(button);
    wait(100);
    fireEvent.pointerDown(button);
    wait(1000);
    expect(tip()).toBeNull();
    fireEvent.pointerUp(button);
    fireEvent.click(button);
    wait(1000);
    expect(tip()).toBeNull();
    leave(button);
    wait(301);
    hover(button);
    wait(300);
    fireEvent.pointerDown(button);
    expect(tip()).toBeNull();
  });

  it("키보드로 눌러도 사라진다", async () => {
    const u = realUser();
    render(<Button size="icon" aria-label="파일" onClick={(e) => e.preventDefault()} />);
    await u.tab();
    expect(tip()).not.toBeNull();
    await u.keyboard("{Enter}");
    expect(tip()).toBeNull();
  });

  it("떠 있는 채 disabled 가 되면 사라지고, 단추는 같은 DOM 이며, 다음 것은 다시 0.3초 뒤다", () => {
    const ui = (disabled: boolean) => (
      <TooltipProvider>
        <Button size="icon" aria-label="보내기" disabled={disabled} />
        <Button size="icon" aria-label="파일" />
      </TooltipProvider>
    );
    const { rerender } = render(ui(false));
    const button = screen.getByRole("button", { name: "보내기" });
    hover(button);
    wait(300);
    expect(tip()).not.toBeNull();
    rerender(ui(true));
    expect(tip()).toBeNull();
    expect(screen.getByRole("button", { name: "보내기" })).toBe(button);
    wait(1000);
    hover(screen.getByRole("button", { name: "파일" }));
    expect(tip()).toBeNull();
    wait(300);
    expect(tip()).toHaveTextContent("파일");
    rerender(ui(false));
    expect(tip()).toHaveTextContent("파일");
    expect(screen.getAllByRole("tooltip")).toHaveLength(1);
  });

  it("처음부터 disabled 면 뜨지 않고, 다음 것의 0.3초도 그대로다", () => {
    render(
      <TooltipProvider>
        <Button size="icon" aria-label="보내기" disabled />
        <Button size="icon" aria-label="파일" />
      </TooltipProvider>,
    );
    hover(screen.getByRole("button", { name: "보내기" }));
    wait(1000);
    expect(tip()).toBeNull();
    hover(screen.getByRole("button", { name: "파일" }));
    expect(tip()).toBeNull();
    wait(300);
    expect(tip()).toHaveTextContent("파일");
  });
});

describe("끌기", () => {
  it("누른 채 지나가는 단추에는 뜨지 않고, 놓은 뒤 다시 올리면 뜬다", () => {
    render(<Button size="icon" aria-label="파일" />);
    const button = screen.getByRole("button");
    hover(button, "mouse", 1);
    wait(1000);
    expect(tip()).toBeNull();
    leave(button);
    hover(button);
    wait(299);
    expect(tip()).toBeNull();
    wait(1);
    expect(tip()).toHaveTextContent("파일");
  });

  it("툴팁이 떠 있던 단추에서 끌기 시작해도 옆 단추에 곧바로 뜨지 않는다", () => {
    render(
      <TooltipProvider>
        <Button size="icon" aria-label="파일" />
        <Button size="icon" aria-label="새 세션" />
      </TooltipProvider>,
    );
    const [a, b] = screen.getAllByRole("button");
    hover(a!);
    wait(300);
    fireEvent.pointerDown(a!, { buttons: 1 });
    leave(a!);
    hover(b!, "mouse", 1);
    expect(tip()).toBeNull();
    wait(1000);
    expect(tip()).toBeNull();
  });
});

describe("사라지는 단추", () => {
  it("떠 있는 채 단추가 떼이면 툴팁도 사라지고, 다음 것은 다시 0.3초 뒤다", () => {
    const ui = (closable: boolean) => (
      <TooltipProvider>
        {closable && <Button size="icon" aria-label="설정 닫기" />}
        <Button size="icon" aria-label="파일" />
      </TooltipProvider>
    );
    const { rerender } = render(ui(true));
    hover(screen.getByRole("button", { name: "설정 닫기" }));
    wait(300);
    expect(tip()).not.toBeNull();
    rerender(ui(false));
    expect(tip()).toBeNull();
    wait(1000);
    hover(screen.getByRole("button", { name: "파일" }));
    expect(tip()).toBeNull();
    wait(299);
    expect(tip()).toBeNull();
    wait(1);
    expect(tip()).toHaveTextContent("파일");
  });
});

describe("Esc 와 여는 단추", () => {
  it("툴팁이 떠 있어도 Esc 한 번에 대화상자가 닫힌다", () => {
    render(
      <Dialog defaultOpen>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>대화상자</DialogTitle>
          <Button size="icon" aria-label="복사" />
        </DialogContent>
      </Dialog>,
    );
    wait(0);
    hover(screen.getByRole("button", { name: "복사" }));
    wait(300);
    expect(tip()).not.toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(tip()).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Esc 는 툴팁만 닫고 아래 화면에도 그대로 간다", () => {
    const seen = vi.fn((e: KeyboardEvent) => e.defaultPrevented);
    document.addEventListener("keydown", seen);
    render(<Button size="icon" aria-label="파일" />);
    hover(screen.getByRole("button"));
    wait(300);
    fireEvent.keyDown(document.body, { key: "Escape" });
    document.removeEventListener("keydown", seen);
    expect(tip()).toBeNull();
    expect(seen).toHaveReturnedWith(false);
  });

  it("팝오버를 여는 단추는 열린 상태를 그대로 알린다", () => {
    render(
      <Popover>
        <PopoverTrigger asChild>
          <Button size="icon" aria-label="팝오버" />
        </PopoverTrigger>
        <PopoverContent>내용</PopoverContent>
      </Popover>,
    );
    const button = screen.getByRole("button", { name: "팝오버" });
    hover(button);
    wait(300);
    expect(tip()).not.toBeNull();
    expect(button).toHaveAttribute("data-state", "closed");
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(button).toHaveAttribute("data-state", "open");
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  it("메뉴의 Trigger 를 바깥에서 감싸도 열린 상태가 산다", async () => {
    const u = realUser();
    render(
      <DropdownMenu>
        <IconTooltip label="더보기">
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label="더보기" />
          </DropdownMenuTrigger>
        </IconTooltip>
        <DropdownMenuContent>
          <DropdownMenuItem>하나</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    await u.tab();
    expect(tip()).toHaveTextContent("더보기");
    await u.keyboard("{Enter}");
    expect(screen.getByRole("menu")).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "더보기", hidden: true });
    expect(button).toHaveAttribute("data-state", "open");
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(tip()).toBeNull();
  });

  it("메뉴를 여는 단추는 열린 상태를 그대로 알리고 툴팁은 사라진다", async () => {
    const u = realUser();
    render(
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon" aria-label="메뉴" />
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>하나</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const button = screen.getByRole("button", { name: "메뉴" });
    // 초점 없이 열면 jsdom 이 window 에 blur 를 내고, Radix 메뉴는 그것을 듣고 닫힌다
    act(() => button.focus());
    await u.hover(button);
    await settle();
    expect(tip()).not.toBeNull();
    await u.click(button);
    expect(button).toHaveAttribute("data-state", "open");
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(tip()).toBeNull();
  });

  it("공급자 없이 그려도 뜬다", () => {
    render(<Button size="icon" aria-label="파일" />);
    hover(screen.getByRole("button"));
    wait(300);
    expect(tip()).toHaveTextContent("파일");
  });
});
