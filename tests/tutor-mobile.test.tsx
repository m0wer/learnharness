import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import manifest from "../app/manifest.ts";
import { MOBILE_QUERY, SidebarFrame, SidebarProvider, TutorLink, sessionKindInclude, useSidebar, type SessionKindFilter } from "../components/sidebar.tsx";
import type { ChatListItem } from "../src/core/index.ts";

const dom = parseHTML("<html><body></body></html>");
const store = new Map<string, string>();
Object.assign(globalThis, {
	window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
	CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
	localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
});

function stubViewport(matchesInitially: boolean) {
	let matches = matchesInitially;
	const listeners = new Set<() => void>();
	const queries: string[] = [];
	Object.assign(dom.window, {
		matchMedia: (query: string) => {
			queries.push(query);
			return {
				get matches() { return matches; },
				addEventListener: (_: string, fn: () => void) => void listeners.add(fn),
				removeEventListener: (_: string, fn: () => void) => void listeners.delete(fn),
			};
		},
	});
	return {
		queries,
		resize: async (next: boolean) => { matches = next; await act(async () => { for (const fn of [...listeners]) fn(); }); },
	};
}

let root: Root | undefined, host: HTMLDivElement | undefined;
let seen: ReturnType<typeof useSidebar>;
function Probe() {
	seen = useSidebar();
	return null;
}
async function mount() {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root!.render(<SidebarProvider><Probe /></SidebarProvider>));
}
afterEach(async () => {
	await act(async () => root?.unmount());
	host?.remove();
	root = host = undefined;
	store.clear();
	Reflect.deleteProperty(dom.window, "matchMedia");
});

function chat(overrides: Partial<ChatListItem>): ChatListItem {
	return {
		id: "c1", title: "Session", kind: "teach", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
		messageCount: 1, phase: "teach", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false, ...overrides,
	};
}

describe("installable PWA", () => {
	const png = (file: string) => readFileSync(new URL(`../public${file}`, import.meta.url));

	it("manifest opens the tutor standalone with branded 192 and 512 PNG icons", () => {
		const m = manifest();
		assert.equal(m.start_url, "/tutor");
		assert.equal(m.display, "standalone");
		assert.deepEqual((m.icons ?? []).map((i) => [i.sizes, i.type]), [["192x192", "image/png"], ["512x512", "image/png"]]);
		for (const icon of m.icons ?? []) {
			const bytes = png(icon.src);
			assert.equal(bytes.subarray(1, 4).toString(), "PNG", icon.src);
			const [w, h] = (icon.sizes as string).split("x").map(Number);
			assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [w, h], `${icon.src} pixel size`);
		}
	});

	it("root layout exports the safe-area, keyboard-resizing viewport and no service worker ships", () => {
		const layout = readFileSync(new URL("../app/layout.tsx", import.meta.url), "utf8");
		assert.match(layout, /export const viewport: Viewport = \{[^}]*viewportFit: "cover"[^}]*interactiveWidget: "resizes-content"/s);
		const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
		assert.ok(css.includes(`@media ${MOBILE_QUERY}`), "narrow CSS block mirrors MOBILE_QUERY");
		assert.match(css, /\.lh-app-shell \{\s*padding: env\(safe-area-inset-top\)/);
		assert.throws(() => readFileSync(new URL("../public/sw.js", import.meta.url)));
	});
});

describe("Tutor link and session filtering", () => {
	it("is a permanent link to /tutor labeled Tutor, highlighted only when on it", () => {
		const idle = renderToStaticMarkup(<TutorLink active={false} onNavigate={() => {}} />);
		assert.match(idle, /<a[^>]*href="\/tutor"[^>]*data-testid="sidebar-tutor"|<a[^>]*data-testid="sidebar-tutor"[^>]*href="\/tutor"/);
		assert.match(idle, />Tutor</);
		assert.doesNotMatch(idle, /aria-current/);
		assert.match(renderToStaticMarkup(<TutorLink active onNavigate={() => {}} />), /aria-current="page"/);
	});

	it("keeps tutor sessions out of Teaching and Practice but deletable from All", () => {
		const list = [chat({ id: "t" }), chat({ id: "legacy", kind: undefined }), chat({ id: "p", kind: "practice" }), chat({ id: "tutor", kind: "tutor" })];
		const ids = (filter: SessionKindFilter) => list.filter(sessionKindInclude(filter) ?? (() => true)).map((c) => c.id);
		assert.deepEqual(ids("teach"), ["t", "legacy"]);
		assert.deepEqual(ids("practice"), ["p"]);
		assert.deepEqual(ids("all"), ["t", "legacy", "p", "tutor"]);
	});
});

describe("phone drawer", () => {
	it("is an overlay with a backdrop when open and takes no space when closed; desktop stays inline", () => {
		const frame = (open: boolean, mobile: boolean) => renderToStaticMarkup(<SidebarFrame open={open} mobile={mobile} onDismiss={() => {}}>x</SidebarFrame>);
		const drawer = frame(true, true);
		assert.match(drawer, /data-testid="sidebar-backdrop"/);
		assert.match(drawer, /<aside[^>]*class="[^"]*\bfixed\b[^"]*\bz-50\b/);
		assert.match(drawer, /safe-area-inset-top/);
		assert.doesNotMatch(drawer, /\bw-72\b/);
		const closed = frame(false, true);
		assert.doesNotMatch(closed, /sidebar-backdrop/);
		assert.match(closed, /<aside[^>]*class="[^"]*\bhidden\b/);
		const inline = frame(true, false);
		assert.doesNotMatch(inline, /sidebar-backdrop|\bfixed\b/);
		assert.match(inline, /<aside[^>]*class="[^"]*\bw-72\b/);
		assert.match(frame(false, false), /<aside[^>]*class="[^"]*\bw-0\b/);
	});

	it("starts closed on a phone, opens and dismisses without touching layout or the saved preference", async () => {
		const viewport = stubViewport(true);
		store.set("lh:sidebar-open", "1");
		await mount();
		assert.deepEqual(viewport.queries, [MOBILE_QUERY]);
		assert.equal(seen.mobile, true);
		assert.equal(seen.drawerOpen, false, "a stored open preference never auto-opens the drawer");
		await act(async () => seen.toggle());
		assert.equal(seen.drawerOpen, true);
		assert.equal(seen.open, false, "inline layout stays closed so the page is not squeezed");
		assert.equal(store.get("lh:sidebar-open"), "1", "the transient drawer never rewrites the desktop preference");
		await act(async () => seen.dismiss());
		assert.equal(seen.drawerOpen, false);
		await act(async () => seen.toggle());
		await act(async () => seen.toggle());
		assert.equal(seen.drawerOpen, false, "the toggle also closes it");
	});

	it("widening past the phone breakpoint closes the drawer and restores the saved inline sidebar", async () => {
		const viewport = stubViewport(true);
		store.set("lh:sidebar-open", "1");
		await mount();
		await act(async () => seen.toggle());
		assert.equal(seen.drawerOpen, true);
		await viewport.resize(false);
		assert.equal(seen.mobile, false);
		assert.equal(seen.drawerOpen, false);
		assert.equal(seen.open, true);
		await viewport.resize(true);
		assert.equal(seen.open, false);
		assert.equal(seen.drawerOpen, false);
	});

	it("desktop widths toggle the persisted inline sidebar exactly as before", async () => {
		stubViewport(false);
		store.set("lh:sidebar-open", "0");
		await mount();
		assert.deepEqual([seen.mobile, seen.open, seen.drawerOpen], [false, false, false]);
		await act(async () => seen.toggle());
		assert.deepEqual([seen.open, seen.drawerOpen], [true, false]);
		assert.equal(store.get("lh:sidebar-open"), "1");
	});
});
