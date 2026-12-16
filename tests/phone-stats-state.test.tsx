import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { formatElapsed, getStatsSummary, publishStatsSummary, readComposerSubmit, readDictationSlot, subscribeStatsSummary } from "../phone/src/stats-state.ts";
import { TopBar } from "../phone/src/top-bar.tsx";

const fakeScope = (found: Record<string, unknown>) => ({ querySelector: (selector: string) => found[selector] ?? null }) as unknown as ParentNode;
const SUBMIT = 'form[data-testid="composer"] button[type="submit"]';
const button = (label: string | null, disabled: boolean) => ({ getAttribute: (name: string) => (name === "aria-label" ? label : null), disabled });

describe("phone composer submit mirror", () => {
	it("reports an absent composer as a disabled Send", () => {
		assert.deepEqual(readComposerSubmit(fakeScope({})), { present: false, label: "Send", disabled: true });
	});

	it("mirrors the label and disabled state of the composer's own button", () => {
		assert.deepEqual(readComposerSubmit(fakeScope({ [SUBMIT]: button("Send", true) })), { present: true, label: "Send", disabled: true });
		assert.deepEqual(readComposerSubmit(fakeScope({ [SUBMIT]: button("Stop", false) })), { present: true, label: "Stop", disabled: false });
		assert.deepEqual(readComposerSubmit(fakeScope({ [SUBMIT]: button("Next problem", false) })), { present: true, label: "Next problem", disabled: false });
		assert.equal(readComposerSubmit(fakeScope({ [SUBMIT]: button(null, false) })).label, "Send");
	});
});

describe("phone dictation slot reader", () => {
	const TOGGLE = '[data-testid="dictation-toggle"]';
	const BAR = '[data-testid="dictation-bar"]';
	const toggle = (label: string) => ({ getAttribute: () => label });

	it("reads idle, recording and failed states from the slot DOM", () => {
		assert.deepEqual(readDictationSlot(fakeScope({ [TOGGLE]: toggle("Start dictation") })), { recording: false, error: "" });
		assert.deepEqual(readDictationSlot(fakeScope({ [TOGGLE]: toggle("Stop dictation"), [BAR]: {} })), { recording: true, error: "" });
		assert.deepEqual(readDictationSlot(fakeScope({ [TOGGLE]: toggle("Dictation failed: Set up the transcription server") })), { recording: false, error: "Set up the transcription server" });
		assert.deepEqual(readDictationSlot(fakeScope({})), { recording: false, error: "" });
	});
});

describe("phone stats summary store", () => {
	it("notifies subscribers only when the summary changes and clears on empty", () => {
		let calls = 0;
		const off = subscribeStatsSummary(() => { calls++; });
		publishStatsSummary("4 / 128k \u00b7 \u2014");
		publishStatsSummary("4 / 128k \u00b7 \u2014");
		assert.equal(getStatsSummary(), "4 / 128k \u00b7 \u2014");
		assert.equal(calls, 1);
		publishStatsSummary("");
		assert.equal(getStatsSummary(), "");
		assert.equal(calls, 2);
		off();
		publishStatsSummary("x");
		assert.equal(calls, 2);
		publishStatsSummary("");
	});

	it("formats the recording timer as m:ss", () => {
		assert.equal(formatElapsed(0), "0:00");
		assert.equal(formatElapsed(7.9), "0:07");
		assert.equal(formatElapsed(65), "1:05");
		assert.equal(formatElapsed(-3), "0:00");
	});
});

describe("phone top bar", () => {
	const noop = () => {};

	it("shows only a labeled dot when online", () => {
		const html = renderToStaticMarkup(<TopBar label="Online" online onUnpair={noop} />);
		assert.match(html, /<h1[^>]*>Tutor<\/h1>/);
		assert.match(html, /aria-label="Online"/);
		assert.doesNotMatch(html, />Online</);
	});

	it("shows the status text when not online", () => {
		const html = renderToStaticMarkup(<TopBar label="Reconnecting" online={false} onUnpair={noop} />);
		assert.match(html, />Reconnecting</);
		assert.doesNotMatch(html, /aria-label="Online"/);
	});
});
