import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/** 대화 머리의 「더 보기」 를 연다 — 초점을 준 뒤 Enter(jsdom 의 window blur 가 클릭으로 연 메뉴를 닫는다) */
export async function openHeaderMenu(header: HTMLElement): Promise<HTMLElement> {
  const more = await within(header).findByRole("button", { name: "더 보기" });
  act(() => more.focus());
  await userEvent.keyboard("{Enter}");
  return screen.findByRole("menu");
}

export async function pickInHeader(header: HTMLElement, name: string): Promise<void> {
  await userEvent.click(within(await openHeaderMenu(header)).getByRole("menuitem", { name }));
}

/** 그 메뉴에 있는 것의 이름. 다시 닫는다 */
export async function headerMenuNames(header: HTMLElement): Promise<(string | null)[]> {
  const names = within(await openHeaderMenu(header))
    .getAllByRole("menuitem")
    .map((item) => item.textContent);
  await userEvent.keyboard("{Escape}");
  return names;
}
