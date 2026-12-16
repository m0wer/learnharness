import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { after, before, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { navigate, router, useSearchParams, usePathname } from "../phone/src/shims/navigation.tsx";
import { pairingMessage, STATUS_LABEL } from "../phone/src/messages.ts";
import { UnpairedScreen } from "../phone/src/screens.tsx";

const repo = path.resolve(import.meta.dirname, "..");
const BASE = "/learnharness/";

describe("phone app build", () => {
	let out = "";
	const read = (file: string) => readFileSync(path.join(out, file), "utf8");
	const walk = (dir: string): string[] => readdirSync(path.join(out, dir), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);

	before(() => {
		out = mkdtempSync(path.join(tmpdir(), "lh-phone-"));
		execFileSync(process.execPath, [path.join(repo, "node_modules/vite/bin/vite.js"), "build", "--config", "phone/vite.config.ts", "--outDir", out, "--emptyOutDir"], {
			cwd: repo, env: { ...process.env, NODE_ENV: "production", PHONE_BASE: BASE }, stdio: "pipe", timeout: 240_000,
		});
	}, { timeout: 300_000 });
	after(() => rmSync(out, { recursive: true, force: true }));

	it("emits the PWA files", () => {
		for (const file of ["index.html", "manifest.webmanifest", "sw.js", "icons/icon-192.png", "icons/icon-512.png"]) assert.ok(existsSync(path.join(out, file)), file);
		const manifest = JSON.parse(read("manifest.webmanifest"));
		assert.equal(manifest.name, "LearnHarness Tutor");
		assert.equal(manifest.short_name, "Tutor");
		assert.equal(manifest.start_url, "./");
		assert.equal(manifest.scope, "./");
		assert.equal(manifest.display, "standalone");
	});

	it("ships the CSP meta in index.html", () => {
		const html = read("index.html");
		const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
		assert.ok(csp);
		assert.match(csp, /^default-src 'self'; script-src 'self'; /);
		assert.doesNotMatch(csp, /script-src[^;]*unsafe-/);
		assert.match(csp, /connect-src 'self' wss: ws:\/\/127\.0\.0\.1:\* ws:\/\/localhost:\*;/);
		assert.match(csp, /base-uri 'none'; form-action 'none'; object-src 'none'$/);
		assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/);
	});

	it("prefixes every asset URL with the base", () => {
		const html = read("index.html");
		const assetRefs = [...html.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map((m) => m[1]!);
		assert.ok(assetRefs.length > 0);
		for (const ref of assetRefs) assert.ok(ref.startsWith(BASE), ref);
		const files = walk(".");
		for (const file of files.filter((f) => /\.(css|html|webmanifest)$/.test(f) || f === "sw.js")) {
			const text = read(file);
			assert.doesNotMatch(text, /(?:url\(|["'(=])\/(?:assets|fonts|icons)\//, `root-absolute reference in ${file}`);
		}
		const css = files.filter((f) => f.endsWith(".css")).map(read).join("");
		assert.match(css, new RegExp(`url\\(${BASE}assets/cmunbx-[^)]+\\.ttf\\)`));
		assert.match(css, new RegExp(`url\\(${BASE}assets/jetbrains-mono-latin-wght-normal-[^)]+\\.woff2\\)`));
		assert.match(css, new RegExp(`url\\(${BASE}assets/source-sans-3-latin-wght-normal-[^)]+\\.woff2\\)`));
	});

	it("keeps plugin loading and node built-ins out of the bundle", () => {
		for (const file of walk("assets").filter((f) => f.endsWith(".js"))) {
			const text = read(file);
			assert.ok(!text.includes("/plugin-loader.js"), `${file} references /plugin-loader.js`);
			assert.ok(!text.includes("node:crypto") && !text.includes("__vite-browser-external"), `${file} reaches a node built-in`);
		}
	});

	it("replaces the model setup dialog with the computer notice", () => {
		const bundle = walk("assets").filter((f) => f.endsWith(".js")).map(read).join("\n");
		assert.ok(bundle.includes("Set up models on your computer."));
		assert.ok(!bundle.includes("Pick the model for each tier"));
	});

	it("ships the phone dictation shim and the settings notice", () => {
		const bundle = walk("assets").filter((f) => f.endsWith(".js")).map(read).join("\n");
		assert.ok(bundle.includes("Settings are on your computer. Open LearnHarness there to change this."));
		assert.ok(bundle.includes("/api/stt/transcribe/") && bundle.includes("Transcription timed out."));
		assert.ok(bundle.includes("Set up the transcription server"));
	});

	it("serves the capture worklet from the base and precaches it", () => {
		assert.equal(read("worklets/pcm-capture.js"), readFileSync(path.join(repo, "public/worklets/pcm-capture.js"), "utf8"));
		const bundle = walk("assets").filter((f) => f.endsWith(".js")).map(read).join("\n");
		assert.ok(bundle.includes(`${BASE}worklets/pcm-capture.js`));
		assert.ok(!bundle.includes('"/worklets/pcm-capture.js"'));
		const precache = JSON.parse(/const PRECACHE = (\[.*\]);/.exec(read("sw.js"))![1]!) as string[];
		assert.ok(precache.includes("worklets/pcm-capture.js"));
	});

	it("precaches existing files only, with a build-hash cache name", () => {
		const sw = read("sw.js");
		assert.doesNotMatch(sw, /__BUILD_ID__|__PRECACHE__/);
		const precache = JSON.parse(/const PRECACHE = (\[.*\]);/.exec(sw)![1]!) as string[];
		for (const file of ["index.html", "manifest.webmanifest", "demo-frame.html"]) assert.ok(precache.includes(file));
		assert.ok(precache.some((f) => /^assets\/index-.*\.js$/.test(f)));
		assert.ok(precache.some((f) => /^assets\/start-.*\.css$/.test(f)));
		assert.ok(precache.some((f) => /^assets\/paired-app-.*\.js$/.test(f)));
		assert.ok(precache.some((f) => /^assets\/cmunbx-.*\.ttf$/.test(f)));
		for (const file of precache) if (file !== "./") assert.ok(existsSync(path.join(out, file)), file);
		assert.match(sw, /const BUILD_ID = "[0-9a-f]{12}";/);
	});

	it("runs the service worker with the documented caching rules", async () => {
		type Listener = (event: Record<string, unknown>) => void;
		const listeners: Record<string, Listener> = {};
		const caches = new Map<string, Map<string, string>>([["lh-phone-old", new Map()], ["other-app", new Map()]]);
		const fetched: string[] = [];
		const scope = `https://example.com${BASE}`;
		const cacheApi = {
			keys: async () => [...caches.keys()],
			delete: async (key: string) => caches.delete(key),
			open: async (name: string) => {
				const store = caches.get(name) ?? new Map<string, string>();
				caches.set(name, store);
				return {
					addAll: async (urls: string[]) => { for (const url of urls) store.set(url, `precached ${url}`); },
					match: async (request: string | { url: string }) => store.get(typeof request === "string" ? request : request.url),
					put: async (request: { url: string }, response: string) => { store.set(request.url, response); },
				};
			},
		};
		const sandbox = {
			URL, Promise,
			self: { registration: { scope }, addEventListener: (type: string, fn: Listener) => { listeners[type] = fn; } },
			caches: cacheApi,
			fetch: async (request: { url: string }) => { fetched.push(request.url); return { ok: true, clone: () => `network ${request.url}` }; },
		};
		vm.runInNewContext(read("sw.js"), sandbox);

		let waiting: Promise<unknown> = Promise.resolve();
		listeners.install!({ waitUntil: (p: Promise<unknown>) => { waiting = p; } });
		await waiting;
		const current = [...caches.keys()].find((k) => /^lh-phone-[0-9a-f]{12}$/.test(k))!;
		assert.ok(current);
		assert.ok(caches.get(current)!.has(`${scope}index.html`));

		listeners.activate!({ waitUntil: (p: Promise<unknown>) => { waiting = p; } });
		await waiting;
		assert.deepEqual([...caches.keys()].sort(), [current, "other-app"].sort());

		const respond = async (url: string, mode = "cors") => {
			let answered: Promise<unknown> | undefined;
			listeners.fetch!({ request: { url, method: "GET", mode }, respondWith: (p: Promise<unknown>) => { answered = p; } });
			return answered === undefined ? undefined : await answered;
		};
		assert.equal(await respond(`${scope}api/chats`), undefined);
		assert.equal(await respond("https://example.com/api/chats"), undefined);
		assert.equal(await respond("https://other.example.com/learnharness/x.js"), undefined);
		assert.equal(await respond(`${scope}some/deep/route`, "navigate"), `precached ${scope}index.html`);
		assert.equal(await respond(`${scope}demo-frame.html`, "navigate"), `precached ${scope}demo-frame.html`);
		await respond(`${scope}assets/lazy-1.js`);
		assert.deepEqual(fetched, [`${scope}assets/lazy-1.js`]);
		assert.equal(await respond(`${scope}assets/lazy-1.js`), `network ${scope}assets/lazy-1.js`);
		assert.equal(fetched.length, 1);
	});
});

describe("phone entry order", () => {
	const main = readFileSync(path.join(repo, "phone/src/main.ts"), "utf8");

	it("reads the pairing fragment before loading anything else", () => {
		const staticImports = [...main.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
		assert.deepEqual(staticImports, ["./remote/pairing"]);
		const take = main.indexOf("takePairingFromLocation()");
		assert.ok(take > 0);
		const firstDynamic = main.indexOf("import(");
		assert.ok(firstDynamic > take);
	});

	it("keeps React out of the static graph of the entry", () => {
		const core = readFileSync(path.join(repo, "phone/src/remote/pairing.ts"), "utf8");
		assert.doesNotMatch(core, /from "react/);
	});
});

describe("phone router shim", () => {
	const Probe = () => <p>{usePathname()}|{useSearchParams().get("q") ?? ""}</p>;

	it("keeps the virtual path in memory without touching history", () => {
		navigate("/chat/abc");
		assert.equal(renderToStaticMarkup(<Probe />), "<p>/chat/abc|</p>");
		router.replace("/chat/def?q=1");
		assert.equal(renderToStaticMarkup(<Probe />), "<p>/chat/def|1</p>");
		router.push("/");
		assert.equal(renderToStaticMarkup(<Probe />), "<p>/|</p>");
	});

	it("ignores back and forward so a reload always lands on the app root", () => {
		router.push("/chat/abc");
		router.back();
		router.forward();
		assert.equal(renderToStaticMarkup(<Probe />), "<p>/chat/abc|</p>");
		router.push("/");
	});
});

describe("phone screens and messages", () => {
	it("explains how to pair when not paired", () => {
		assert.match(renderToStaticMarkup(<UnpairedScreen />), /Open LearnHarness on your computer, go to Settings &gt; Phone, and scan the code with this phone\./);
		assert.match(renderToStaticMarkup(<UnpairedScreen notice="This phone was removed. Pair again." />), /This phone was removed\. Pair again\./);
	});

	it("maps pairing error codes to short messages", () => {
		assert.equal(pairingMessage({ code: "expired" }), "This code expired. Create a new one on your computer.");
		assert.equal(pairingMessage({ code: "host_offline" }), "Your computer is not connected. Open LearnHarness and try again.");
		assert.match(pairingMessage({ code: "network" }), /Could not pair/);
		assert.match(pairingMessage(new Error("boom")), /Could not pair/);
	});

	it("labels every connection status", () => {
		assert.deepEqual(Object.keys(STATUS_LABEL).sort(), ["connecting", "host-offline", "incompatible", "online", "paused", "reconnecting", "revoked"]);
		assert.equal(STATUS_LABEL["host-offline"], "Computer offline");
		assert.equal(STATUS_LABEL.incompatible, "Update needed");
	});
});
