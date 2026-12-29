import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";

const dom = parseHTML("<html><body></body></html>");
Object.assign(dom.document, { oninput: null });
Object.defineProperty(dom.window.HTMLTextAreaElement.prototype, "defaultValue", { configurable: true, get() { return this.textContent; }, set(text) { this.textContent = text; } });
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, MutationObserver: dom.window.MutationObserver, ResizeObserver: class { observe() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { ServerEventsProvider } = await import("../components/server-events.tsx");
const { TutorCards } = await import("../components/tutor-cards.tsx");

const card = (id: string, question: string, extra: object = {}) => ({ id, question, answer: `${question} answer`, version: 2, suspended: false, ...extra });
const cards = [card("c1", "Cofactor", { messageId: "m1" }), card("c2", "Pairing"), card("c3", "Lattice", { suspended: true })];

let root: Root, host: HTMLElement, sent: any[], jumps: string[], asked: string[][], reads: number;
let listing: object, queue: object[], failures: Record<string, number>, changed: () => void;
const connect = () => ({ close() {}, onOpen() {}, onEvent(name: string, callback: (data: string) => void) { if (name === "learning-changed") changed = () => callback("{}"); } });

beforeEach(async () => {
	sent = [];
	jumps = [];
	asked = [];
	reads = 0;
	failures = {};
	listing = { enabled: true, cards, ready: 2 };
	queue = [
		{ ticket: { id: "t1", cueId: "c1", question: "Review one" }, remaining: 2 },
		{ ticket: { id: "t2", cueId: "c2", question: "Review two" }, remaining: 1 },
		{ ticket: null, remaining: 0, nextDue: Date.now() + 3 * 3_600_000 },
	];
	globalThis.fetch = (async (_url: string, init?: RequestInit) => {
		if (init?.method !== "POST") {
			reads++;
			return Response.json(listing);
		}
		const body = JSON.parse(String(init.body));
		sent.push(body);
		if (failures[body.op]) {
			failures[body.op]!--;
			return Response.json({ error: `No ${body.op}` }, { status: 409 });
		}
		if (body.op === "next") return Response.json(queue.shift());
		if (body.op === "reveal") return Response.json({ answer: "Secret", intervals: { 1: 30_000, 2: 600_000, 3: 86_400_000, 4: 4 * 86_400_000 } });
		return Response.json({ ok: true });
	}) as typeof fetch;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await render();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const render = () => act(async () => root.render(
	<ServerEventsProvider connect={connect}>
		<TutorCards onJump={(id) => { jumps.push(id); return false; }} onAsk={(question, answer) => { asked.push([question, answer]); }} />
	</ServerEventsProvider>,
));
const find = (name: string) => [...host.querySelectorAll("button")].find((element) => element.textContent === name);
const button = (name: string) => { const match = find(name); assert.ok(match, `missing button: ${name}`); return match; };
const click = (name: string) => act(async () => { button(name).dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
const row = (question: string) => [...host.querySelectorAll("li button[aria-expanded]")].find((element) => element.textContent!.includes(question))!;
const open = (question: string) => act(async () => { row(question).dispatchEvent(new dom.window.Event("click", { bubbles: true })); });
const type = (element: Element, value: string) => act(async () => {
	const prototype = element.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
	element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
});
const alert = () => host.querySelector('[role="alert"]')?.textContent;

test("the library searches, edits, suspends, deletes after confirmation and jumps to chat", async () => {
	assert.match(host.textContent!, /2 ready/);
	await type(host.querySelector('input[type="search"]')!, "pair");
	assert.equal(host.querySelectorAll("li").length, 1);
	await type(host.querySelector('input[type="search"]')!, "");

	await open("Cofactor");
	await click("Show in chat");
	assert.deepEqual(jumps, ["m1"]);
	assert.ok(button("Not in this chat"));
	await click("Suspend");
	await click("Delete");
	assert.equal(sent.length, 1);
	failures.delete = 1;
	await click("Delete for good");
	assert.equal(alert(), "No delete");

	await click("Edit");
	await type(host.querySelector('textarea[aria-label="Question"]')!, "Cofactor of a curve");
	listing = { enabled: true, cards: [{ ...cards[0], version: 3 }], ready: 1 };
	await act(async () => changed());
	await click("Save");
	assert.deepEqual(sent, [
		{ op: "suspend", id: "c1", version: 2, suspended: true },
		{ op: "delete", id: "c1", version: 2 },
		{ op: "edit", id: "c1", version: 2, question: "Cofactor of a curve", answer: "Cofactor answer" },
	]);
});

test("review reveals, shows intervals, retries a rating with the same request and survives refreshes", async () => {
	await click("Review");
	assert.match(host.textContent!, /Review one/);
	assert.match(host.textContent!, /2 remaining/);
	assert.ok(!find("Ask Tutor"));
	await click("Show answer");
	for (const name of ["Again<1m", "Hard10m", "Good1d", "Easy4d"]) assert.ok(button(name));
	await click("Ask Tutor");
	assert.deepEqual(asked, [["Review one", "Secret"]]);

	const before = reads;
	await act(async () => changed());
	assert.equal(reads, before + 1);
	assert.match(host.textContent!, /Secret/);

	failures.rate = 1;
	await click("Good1d");
	assert.equal(alert(), "No rate");
	await act(async () => {
		const good = button("Good1d");
		good.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
		good.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
	});
	const rates = sent.filter((body) => body.op === "rate");
	assert.equal(rates.length, 2);
	assert.equal(rates[0].requestId, rates[1].requestId);
	assert.deepEqual({ ...rates[0], requestId: "" }, { op: "rate", ticketId: "t1", rating: 3, requestId: "" });
	assert.match(host.textContent!, /Review two/);

	await click("Show answer");
	await click("Easy4d");
	assert.match(host.textContent!, /Nothing to review now\. Next card in 3h\./);
});

test("a failed next card can be retried without rating again", async () => {
	failures.next = 1;
	await click("Review");
	assert.equal(alert(), "No next");
	await click("Retry");
	assert.match(host.textContent!, /Review one/);
	assert.deepEqual(sent.map((body) => body.op), ["next", "next"]);
});

test("practice walks a snapshot of the active cards once without scheduling anything", async () => {
	await click("Practice");
	assert.match(host.textContent!, /2 remaining/);
	listing = { enabled: true, cards: [], ready: 0 };
	await act(async () => changed());
	await click("Show answer");
	assert.match(host.textContent!, /Cofactor answer/);
	assert.ok(!find("Good"));
	await click("Next");
	assert.match(host.textContent!, /Pairing/);
	await click("Show answer");
	await click("Next");
	assert.match(host.textContent!, /Practice complete\./);
	assert.doesNotMatch(host.textContent!, /Lattice/);
	assert.deepEqual(sent, []);
	await click("Back to cards");
	assert.match(host.textContent!, /No cards yet/);
});

test("a disabled plugin explains where to enable it", async () => {
	listing = { enabled: false, cards: [], ready: 0 };
	await act(async () => changed());
	assert.match(host.textContent!, /Settings > Core plugins > Flashcards/);
	assert.ok(!find("Review"));
});
