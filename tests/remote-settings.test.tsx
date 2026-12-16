import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, after, describe, it } from "node:test";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { PhoneSection, type RemoteStatus } from "../components/settings/phone-section.tsx";
import { installModalDom } from "./modal-dom.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.document, Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement, CustomEvent: dom.window.CustomEvent });
const restoreModalDom = installModalDom(dom);
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
after(restoreModalDom);
const originalFetch = globalThis.fetch;
const roots: { root: Root; host: HTMLElement }[] = [];

const LINK = "https://you.example.com/learnharness/#pair=secret-token";
const status = (over: Partial<RemoteStatus> = {}): RemoteStatus => ({
	state: "ready", enabled: true, relayUrl: "wss://relay.example.com/ws", appUrl: "https://you.example.com/learnharness/",
	connection: "online", fileAccess: "restricted", devices: [], invite: null, ...over,
});
const device = (id: string, name: string, over: Partial<RemoteStatus["devices"][number]> = {}) =>
	({ id, name, pairedAt: Date.UTC(2026, 11, 1), lastSeenAt: null, online: false, ...over });

type Call = { method: string; path: string; body: unknown };
function api(initial: RemoteStatus | 404, routes: Record<string, (call: Call) => Response | undefined> = {}) {
	const calls: Call[] = [];
	const state = { current: initial };
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const method = init?.method ?? "GET";
		const path = String(input);
		const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
		const call = { method, path, body };
		calls.push(call);
		const custom = routes[`${method} ${path}`]?.(call);
		if (custom) return custom;
		if (state.current === 404) return Response.json({ error: "not found" }, { status: 404 });
		if (method === "GET") return Response.json(state.current);
		return Response.json(state.current);
	}) as typeof fetch;
	return { calls, state };
}

async function mount(pollMs = 60_000) {
	const host = document.createElement("div");
	document.body.append(host);
	const { createRoot } = await import("react-dom/client");
	const root = createRoot(host);
	roots.push({ root, host });
	await act(async () => { root.render(<PhoneSection pollMs={pollMs} />); });
	await settle();
	return host;
}
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid='${id}']`);
const text = () => document.body.textContent ?? "";
const click = async (element: Element | null) => {
	assert.ok(element, "missing click target");
	await act(async () => { (element as HTMLElement).click(); });
	await settle();
};
const byLabel = (label: string) => document.querySelector<HTMLElement>(`[aria-label='${label}']`);
async function type(element: HTMLElement | null, value: string) {
	assert.ok(element, "missing input");
	await act(async () => {
		Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(element, value);
		element.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
}

afterEach(async () => {
	for (const { root, host } of roots.splice(0)) {
		await act(async () => { root.unmount(); });
		host.remove();
	}
	globalThis.fetch = originalFetch;
});

describe("Phone settings section", () => {
	it("shows one line when the API is unavailable (browser mode)", async () => {
		api(404);
		await mount();
		assert.equal(q("section-phone")?.querySelectorAll("p").length, 1);
		assert.ok(text().includes("Phone access is available in the desktop app."));
		assert.equal(q("phone-save"), null);
	});

	it("shows the form for an absent identity with pairing disabled", async () => {
		api(status({ state: "absent", enabled: false, relayUrl: "", appUrl: "", connection: "off" }));
		await mount();
		assert.ok(text().includes("end-to-end encrypted relay"));
		assert.equal(q("phone-relay-url")?.getAttribute("placeholder"), "wss://relay.example.com/ws");
		assert.equal(q("phone-app-url")?.getAttribute("placeholder"), "https://you.github.io/learnharness/");
		assert.equal(q("phone-status")?.textContent, "Off");
		assert.equal(q("phone-pair")?.hasAttribute("disabled"), true);
		assert.equal(document.querySelector("label[for='" + q("phone-relay-url")!.id + "']")?.textContent, "Relay address");
		assert.equal(document.querySelector("label[for='" + q("phone-app-url")!.id + "']")?.textContent, "Phone app address");
	});

	it("discloses that phone attachments are saved on this computer and readable by every chat", async () => {
		api(status());
		await mount();
		assert.equal(q("phone-uploads-note")?.textContent, "Files you attach on your phone are saved to the phone-uploads folder in this app's data folder on this computer. Every chat can read them.");
		assert.equal(q("phone-uploads-note")?.querySelector("input, button"), null);
	});

	it("saves field values and the switch sends the current field values", async () => {
		const { calls, state } = api(status({ enabled: false, connection: "off", relayUrl: "", appUrl: "" }));
		await mount();
		await type(q("phone-relay-url"), " wss://relay.example.com/ws ");
		await type(q("phone-app-url"), "https://you.example.com/learnharness/");
		state.current = status({ enabled: false, connection: "off" });
		await click(q("phone-save"));
		assert.deepEqual(calls.at(-1), { method: "PUT", path: "/api/remote", body: { enabled: false, relayUrl: "wss://relay.example.com/ws", appUrl: "https://you.example.com/learnharness/" } });
		state.current = status({ connection: "connecting" });
		await click(document.querySelector("[role='switch']"));
		assert.deepEqual(calls.at(-1)?.body, { enabled: true, relayUrl: "wss://relay.example.com/ws", appUrl: "https://you.example.com/learnharness/" });
		assert.equal(q("phone-status")?.textContent, "Connecting…");
	});

	it("keeps unsaved field edits across polling", async () => {
		api(status());
		await mount(10);
		await type(q("phone-relay-url"), "wss://other.example.com/ws");
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
		assert.equal((q("phone-relay-url") as HTMLInputElement).value, "wss://other.example.com/ws");
	});

	it("polls the status and stops after unmount", async () => {
		const { calls, state } = api(status({ connection: "connecting" }));
		await mount(10);
		assert.equal(q("phone-status")?.textContent, "Connecting…");
		assert.equal(q("phone-pair")?.hasAttribute("disabled"), true);
		state.current = status({ connection: "online" });
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
		assert.equal(q("phone-status")?.textContent, "Connected");
		assert.equal(q("phone-pair")?.hasAttribute("disabled"), false);
		const { root, host } = roots.pop()!;
		await act(async () => { root.unmount(); });
		host.remove();
		const seen = calls.length;
		await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
		assert.equal(calls.length, seen);
	});

	it("shows connection errors", async () => {
		api(status({ connection: "error", connectionError: "relay refused" }));
		await mount();
		assert.equal(q("phone-status")?.textContent, "Error: relay refused");
	});

	it("shows API errors inline", async () => {
		api(status(), { "PUT /api/remote": () => Response.json({ error: "Relay address must start with wss://" }, { status: 400 }) });
		await mount();
		await click(q("phone-save"));
		assert.equal(q("phone-error")?.textContent, "Relay address must start with wss://");
		assert.equal(q("phone-error")?.getAttribute("role"), "alert");
	});

	describe("file access restriction", () => {
		const notice = "Phone access requires restricted file access. Turn on the restriction in Settings > Agent and choose the folders the Tutor may read.";
		const toggle = () => document.querySelector("[role='switch']");

		it("shows no notice and leaves everything usable when restricted", async () => {
			api(status({ enabled: false, connection: "off" }));
			await mount();
			assert.equal(q("phone-file-access"), null);
			assert.equal(toggle()?.hasAttribute("disabled"), false);
		});

		it("explains unrestricted access and blocks turning phone access on", async () => {
			const { calls } = api(status({ enabled: false, connection: "off", fileAccess: "unrestricted" }));
			await mount();
			assert.equal(q("phone-file-access")?.textContent, notice);
			assert.equal(toggle()?.hasAttribute("disabled"), true);
			await click(toggle());
			assert.equal(calls.some(call => call.method === "PUT"), false);
			assert.equal(q("phone-pair")?.hasAttribute("disabled"), true);
		});

		it("pauses an enabled phone access when unrestricted, keeps turning off possible and disables pairing", async () => {
			const { calls, state } = api(status({ fileAccess: "unrestricted" }));
			await mount();
			assert.equal(q("phone-status")?.textContent, "Paused: file access is unrestricted");
			assert.equal(q("phone-pair")?.hasAttribute("disabled"), true);
			assert.equal(toggle()?.hasAttribute("disabled"), false);
			state.current = status({ enabled: false, connection: "off", fileAccess: "unrestricted" });
			await click(toggle());
			assert.equal((calls.at(-1)?.body as { enabled: boolean }).enabled, false);
			assert.equal(q("phone-status")?.textContent, "Off");
		});

		it("explains unreadable file access settings", async () => {
			api(status({ enabled: false, connection: "off", fileAccess: "error" }));
			await mount();
			assert.equal(q("phone-file-access")?.textContent, "File access settings could not be read. Fix them in Settings > Agent first.");
			assert.equal(toggle()?.hasAttribute("disabled"), true);
			assert.equal(q("phone-pair")?.hasAttribute("disabled"), true);
		});

		it("shows a server refusal to turn on inline", async () => {
			api(status({ enabled: false, connection: "off" }), { "PUT /api/remote": () => Response.json({ error: "Restricted file access is required" }, { status: 409 }) });
			await mount();
			await click(toggle());
			assert.equal(q("phone-error")?.textContent, "Restricted file access is required");
		});
	});

	describe("pairing", () => {
		const invitingApi = (extra: Record<string, (call: Call) => Response | undefined> = {}) => api(status(), {
			"POST /api/remote/invite": () => Response.json({ link: LINK, expiresAt: Date.now() + 120_000 }),
			...extra,
		});

		it("renders a local SVG QR with the link, countdown and warning, and cancel removes them", async () => {
			const { calls } = invitingApi();
			await mount();
			assert.equal(q("phone-pair")?.hasAttribute("disabled"), false);
			await click(q("phone-pair"));
			const svg = q("phone-qr");
			assert.equal(svg?.tagName.toLowerCase(), "svg");
			assert.ok((svg?.querySelector("path")?.getAttribute("d") ?? "").length > 100);
			assert.equal((q("phone-invite-link") as HTMLInputElement).value, LINK);
			assert.match(q("phone-countdown")?.textContent ?? "", /Expires in [12]:\d\d/);
			assert.ok(text().includes("Anyone with this code can pair a device until it expires. Only scan it with your own phone."));
			assert.equal(calls.filter(call => call.path.startsWith("http")).length, 0);
			await click(q("phone-invite-cancel"));
			assert.deepEqual(calls.at(-1), { method: "DELETE", path: "/api/remote/invite", body: undefined });
			assert.equal(q("phone-qr"), null);
			assert.ok(!text().includes("secret-token"));
		});

		it("copies the link", async () => {
			invitingApi();
			const copied: string[] = [];
			Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
			await mount();
			await click(q("phone-pair"));
			await click(q("phone-copy"));
			assert.deepEqual(copied, [LINK]);
			assert.equal(q("phone-copy")?.textContent, "Copied");
			Reflect.deleteProperty(globalThis.navigator, "clipboard");
		});

		it("replaces the QR with a confirmation and clears the link when a device pairs", async () => {
			const { state } = invitingApi();
			await mount(10);
			await click(q("phone-pair"));
			assert.ok(q("phone-qr"));
			state.current = status({ devices: [device("d1", "Pixel")] });
			await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
			assert.equal(q("phone-qr"), null);
			assert.equal(q("phone-invite-link"), null);
			assert.equal(q("phone-notice")?.textContent, "Phone paired.");
			assert.ok(!text().includes("secret-token"));
			assert.ok(text().includes("Pixel"));
		});

		it("clears an expired invite", async () => {
			invitingApi({ "POST /api/remote/invite": () => Response.json({ link: LINK, expiresAt: Date.now() + 1100 }) });
			await mount();
			await click(q("phone-pair"));
			assert.ok(q("phone-qr"));
			await act(async () => { await new Promise(resolve => setTimeout(resolve, 1300)); });
			assert.equal(q("phone-qr"), null);
			assert.equal(q("phone-notice")?.textContent, "Code expired.");
		});

		it("shows an invite refusal inline", async () => {
			invitingApi({ "POST /api/remote/invite": () => Response.json({ error: "Phone access is off" }, { status: 409 }) });
			await mount();
			await click(q("phone-pair"));
			assert.equal(q("phone-error")?.textContent, "Phone access is off");
			assert.equal(q("phone-qr"), null);
		});
	});

	describe("devices", () => {
		const paired = () => status({ devices: [device("d1", "Pixel", { online: true }), device("d2", "Old tablet", { lastSeenAt: Date.now() - 3 * 3600_000 })] });

		it("lists devices with presence", async () => {
			api(paired());
			await mount();
			assert.equal(q("phone-device-d1-seen")?.textContent, "Online");
			assert.equal(q("phone-device-d2-seen")?.textContent, "Last seen 3 h ago");
			assert.ok(q("phone-device-d1")?.textContent?.includes("Paired"));
		});

		it("revokes only after a confirm step", async () => {
			const { calls, state } = api(paired());
			await mount();
			await click(byLabel("Revoke Pixel"));
			assert.ok(text().includes("Revoke Pixel? It disconnects now and must pair again to come back."));
			assert.equal(calls.some(call => call.method === "DELETE"), false);
			await click(q("phone-device-d1")!.querySelector("[role='alertdialog'] button + button"));
			assert.equal(q("phone-device-d1")?.querySelector("[role='alertdialog']"), null);
			await click(byLabel("Revoke Pixel"));
			state.current = status({ devices: [device("d2", "Old tablet")] });
			await click(q("phone-revoke-confirm"));
			assert.deepEqual(calls.at(-1), { method: "DELETE", path: "/api/remote/devices/d1", body: undefined });
			assert.equal(q("phone-device-d1"), null);
		});

		it("renames inline with PATCH and surfaces a 404", async () => {
			const { calls, state } = api(paired(), { "PATCH /api/remote/devices/d2": () => Response.json({ error: "Unknown device" }, { status: 404 }) });
			await mount();
			await click(byLabel("Rename Pixel"));
			await type(byLabel("New name for Pixel"), "My phone");
			state.current = status({ devices: [device("d1", "My phone", { online: true }), device("d2", "Old tablet")] });
			await click([...q("phone-device-d1")!.querySelectorAll("button")].find(button => button.textContent === "Save name") ?? null);
			assert.deepEqual(calls.at(-1), { method: "PATCH", path: "/api/remote/devices/d1", body: { name: "My phone" } });
			assert.ok(q("phone-device-d1")?.textContent?.includes("My phone"));
			await click(byLabel("Rename Old tablet"));
			await type(byLabel("New name for Old tablet"), "Tablet");
			await click([...q("phone-device-d2")!.querySelectorAll("button")].find(button => button.textContent === "Save name") ?? null);
			assert.equal(q("phone-error")?.textContent, "Unknown device");
		});
	});

	describe("broken state", () => {
		it("shows the problem and resets only after confirmation", async () => {
			const { calls, state } = api(status({ state: "broken", problem: "Identity file is unreadable", enabled: false, connection: "off" }));
			await mount();
			assert.equal(q("phone-problem")?.textContent, "Identity file is unreadable");
			assert.equal(q("phone-save"), null);
			await click(q("phone-reset"));
			assert.ok(text().includes("This deletes this computer's phone identity and all paired phones. Phones must pair again."));
			assert.equal(calls.some(call => call.method === "POST"), false);
			state.current = status({ state: "absent", enabled: false, connection: "off" });
			await click(q("phone-reset-confirm"));
			assert.deepEqual(calls.at(-1), { method: "POST", path: "/api/remote/reset", body: undefined });
			assert.equal(q("phone-problem"), null);
			assert.ok(q("phone-save"));
		});
	});
});
