import type { ReactNode } from "react";

export const SIDEBAR_AUTOCLOSE = 928;
export const MOBILE_QUERY = "(max-width: 639px)";
export const TUTOR_PATH = "/tutor";

const CLOSED = { open: false, requestedOpen: false, toggle: () => {}, mobile: true, drawerOpen: false, dismiss: () => {} };

export function useSidebar() { return CLOSED; }
export function SidebarProvider({ children }: { children: ReactNode }) {
	return <div className="flex min-h-0 w-full flex-1">{children}</div>;
}
export function SidebarToggle() { return null; }
export function SidebarToggleSpacer() { return null; }

export function timeAgo(iso: string, now = new Date()): string {
	const ms = now.getTime() - new Date(iso).getTime();
	if (ms < 60_000) return "just now";
	const min = Math.floor(ms / 60_000);
	if (min < 60) return `${min}m ago`;
	const h = Math.floor(min / 60);
	if (h < 24) return `${h}h ago`;
	const d = Math.floor(h / 24);
	if (d < 7) return `${d}d ago`;
	const date = new Date(iso);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
