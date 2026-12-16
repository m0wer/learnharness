import { useSyncExternalStore } from "react";

let current = "/";
const listeners = new Set<() => void>();

const set = (next: string) => {
	current = next;
	listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
};
const snapshot = () => current;

export const router = {
	push: set,
	replace: set,
	back: () => {},
	forward: () => {},
	refresh: () => {},
	prefetch: () => {},
};

export const navigate = set;
export const currentPath = snapshot;

export function usePathname() {
	return new URL(useSyncExternalStore(subscribe, snapshot, snapshot), "http://phone.invalid").pathname;
}
export function useRouter() { return router; }
export function useSearchParams() {
	return new URL(useSyncExternalStore(subscribe, snapshot, snapshot), "http://phone.invalid").searchParams;
}
