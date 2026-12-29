import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { LearningPanel } from "../components/learning-panel.tsx";

const dom = parseHTML("<html><body></body></html>");
class Source { static OPEN = 1; readyState = 1; addEventListener() {} removeEventListener() {} close() {} }
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, EventSource: Source, MutationObserver: dom.window.MutationObserver, ResizeObserver: class { observe() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true });

const entry = (id: string, title: string, extra: object) => ({ id, rev: 3, title, addedBy: "tutor", createdAt: "", updatedAt: "", ...extra });
const view = {
	items: [entry("i1", "Cofactors", { kind: "topic", status: "open", reason: "We were here", messageId: "m1" }), entry("i2", "MuSig2", { kind: "topic", status: "open" }), entry("i3", "Group order", { kind: "gap", status: "open" }), entry("i4", "FRI", { kind: "topic", status: "parked" })],
	references: [entry("r1", "Pairings", { kind: "video", used: false, url: "https://v.org/1" }), entry("r2", "Notes", { kind: "paper", used: false, path: "~/books/n.pdf" })],
};
Object.defineProperties(dom.window.HTMLElement.prototype, { clientHeight: { value: 100 }, scrollHeight: { value: 100 } });
let root: Root, host: HTMLElement, sent: any[], reply: () => { status: number; body: unknown };
beforeEach(async () => {
	sent = [];
	reply = () => ({ status: 200, body: view });
	globalThis.fetch = (async (_url: string, init?: RequestInit) => {
		if (init?.method === "POST") sent.push(JSON.parse(String(init.body)));
		const { status, body } = reply();
		return new Response(JSON.stringify(body), { status });
	}) as typeof fetch;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(<ServerEventsProvider><LearningPanel scrollContextRef={{ current: null }} onAsk={() => {}} /></ServerEventsProvider>));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const button = (name: string) => [...host.querySelectorAll("button")].find((element) => (element.getAttribute("aria-label") ?? element.textContent) === name)!;
const click = (element: Element) => act(async () => { element.dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
const row = (title: string) => [...host.querySelectorAll("li button[aria-expanded]")].find((element) => element.textContent!.includes(title))!;

test("the queue groups entries, reorders within a group and finishes with the current revision", async () => {
	assert.deepEqual([...host.querySelectorAll("summary")].map((element) => element.textContent!.trim()), ["Next up 2", "Known gaps 1", "Parked 1"]);
	await click(button("Move up: MuSig2"));
	await click(button("Move down: Cofactors"));
	await click(button("Done: MuSig2"));
	assert.deepEqual(sent, [{ op: "move_item", id: "i2", before: "i1" }, { op: "move_item", id: "i1", before: null }, { op: "edit_item", id: "i2", rev: 3, status: "done" }]);
	assert.ok(button("Move up: Cofactors").hasAttribute("disabled"));
	await click(row("Cofactors"));
	await click(button("Show in chat"));
	assert.ok(button("Not in this chat"));
});

test("a refused change is explained, and removing needs a second press", async () => {
	await click(row("Cofactors"));
	await click(button("Remove"));
	assert.deepEqual(sent, []);
	reply = () => ({ status: 409, body: { error: "That entry changed in the meantime." } });
	await click(button("Remove for good"));
	assert.equal(host.querySelector('[role="alert"]')!.textContent, "That entry changed in the meantime.");
	assert.ok(row("Cofactors"));
});

test("references open safely and the citation leaves out the local path", async () => {
	await click(button("References"));
	await click(row("Pairings"));
	const link = host.querySelector("li a")!;
	assert.deepEqual([link.getAttribute("href"), link.getAttribute("rel")], ["https://v.org/1", "noopener noreferrer"]);
	await click(row("Pairings"));
	await click(row("Notes"));
	const copied: string[] = [];
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (text: string) => { copied.push(text); } } } });
	await click(button("Copy citation"));
	await click(button("Copy path"));
	assert.deepEqual(copied, ["Notes", "~/books/n.pdf"]);
	await click(button("Mark as used"));
	assert.deepEqual(sent, [{ op: "edit_reference", id: "r2", rev: 3, used: true }]);
});
