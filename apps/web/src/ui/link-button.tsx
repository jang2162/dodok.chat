import { Button, type ButtonProps, IconButton, type IconButtonProps } from "@develma/ui";
import { type Ref, type RefObject, useLayoutEffect, useRef } from "react";
import { type RegisteredRouter, type ToOptions, useRouter } from "@tanstack/react-router";

/**
 * 라우터의 경로를 받는 단추. ui 의 단추에 `href` 를 주면 이동은 `UIProvider` 의 `navigate` 가 라우터로 넘긴다 —
 * 새 탭으로 열기와 주소 복사는 브라우저의 링크 그대로다.
 */
type To<TTo extends string> = ToOptions<RegisteredRouter, string, TTo>;
type Rest<P> = Omit<P, "href" | "target" | "rel" | "download" | "ref" | "onClick"> & {
  ref?: React.Ref<HTMLAnchorElement> | undefined;
  /** 이동과 함께 할 일(초점 옮기기, 시트 닫기) */
  onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void;
};

function useHref<TTo extends string>(to: To<TTo>): string {
  return useRouter().buildLocation(to as never).href;
}

function split<TTo extends string, P>(props: To<TTo> & P): [To<TTo>, P] {
  const { to, params, search, hash, from, state, mask, ...rest } = props as To<TTo> & Record<string, unknown>;
  return [{ to, params, search, hash, from, state, mask } as unknown as To<TTo>, rest as P];
}

export function LinkButton<TTo extends string>(props: To<TTo> & Rest<ButtonProps>) {
  const [to, rest] = split<TTo, Rest<ButtonProps>>(props);
  return <Button {...(rest as ButtonProps)} href={useHref(to)} />;
}

/**
 * ui 0.9.0 은 `href` 를 받은 단추에서 `aria-expanded` 를 버린다 — 패널을 여닫는 머리의 링크가 펼침 상태를 잃지 않게 직접 단다.
 * TODO(@develma/ui): 링크에도 남기면 지운다
 */
function useExpanded(
  ref: Ref<HTMLAnchorElement> | undefined,
  expanded: boolean | undefined,
): (el: HTMLAnchorElement | null) => void {
  const own = useRef<HTMLAnchorElement | null>(null);
  const outer = useRef(ref);
  outer.current = ref;
  useLayoutEffect(() => {
    if (expanded === undefined) own.current?.removeAttribute("aria-expanded");
    else own.current?.setAttribute("aria-expanded", String(expanded));
  });
  return useRef((el: HTMLAnchorElement | null) => {
    own.current = el;
    const to = outer.current;
    if (typeof to === "function") to(el);
    else if (to) (to as RefObject<HTMLAnchorElement | null>).current = el;
  }).current;
}

export function LinkIconButton<TTo extends string>({
  ref,
  "aria-expanded": expanded,
  ...props
}: To<TTo> & Rest<Omit<IconButtonProps, "aria-expanded">> & { "aria-expanded"?: boolean }) {
  const [to, rest] = split<TTo, Rest<IconButtonProps>>(props as unknown as To<TTo> & Rest<IconButtonProps>);
  const setRef = useExpanded(ref, expanded);
  return (
    <IconButton
      {...(rest as IconButtonProps)}
      ref={setRef as unknown as Ref<HTMLButtonElement>}
      href={useHref(to)}
    />
  );
}
