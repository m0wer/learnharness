import type { AnchorHTMLAttributes } from "react";
import { navigate } from "./navigation";

type Props = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> & { href: string; prefetch?: boolean; scroll?: boolean; replace?: boolean };

export default function Link({ href, prefetch: _prefetch, scroll: _scroll, replace: _replace, onClick, ...rest }: Props) {
	return <a href={href} {...rest} onClick={(event) => {
		onClick?.(event);
		if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		if (!href.startsWith("/")) return;
		event.preventDefault();
		navigate(href);
	}} />;
}
