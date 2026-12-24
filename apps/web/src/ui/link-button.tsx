import { Button, type ButtonProps, IconButton, type IconButtonProps } from "@develma/ui";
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

export function LinkIconButton<TTo extends string>(props: To<TTo> & Rest<IconButtonProps>) {
  const [to, rest] = split<TTo, Rest<IconButtonProps>>(props);
  return <IconButton {...(rest as IconButtonProps)} href={useHref(to)} />;
}
