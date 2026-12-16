/** End to end proof of the phone path: relay, desktop-mode Next standalone server,
 * and the built phone app in headless Chromium, with a synthetic model server.
 * Needs prebuilt outputs, or pass --build to run `npm run build` and
 * `PHONE_BASE=/ npm run phone:build` first (the script never runs them otherwise).
 * Flags: --build, --keep (keep the scratch dir, which holds shots/ and logs/).
 * The scratch dir is also kept when a scenario fails, so the logs can be read.
 * No model, network or relay outside loopback; owned processes are always stopped. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import puppeteer from "puppeteer-core";
import { boundedSmokeOperation, stopOwnedSmokeServer } from "./lib/owned-smoke-lifetime.mjs";

if (process.platform === "win32") throw new Error("Phone smoke requires POSIX owned process groups");
const root = path.resolve(import.meta.dirname, "..");
const args = new Set(process.argv.slice(2));
const standalone = path.join(root, ".next/standalone/server.js");
const phoneDist = path.join(root, "phone/dist");

const findChrome = () => {
	if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
	const cache = path.join(os.homedir(), ".cache/puppeteer/chrome");
	const versions = fs.existsSync(cache) ? fs.readdirSync(cache).sort() : [];
	for (const version of versions.reverse()) {
		const candidate = path.join(cache, version, "chrome-linux64/chrome");
		if (fs.existsSync(candidate)) return candidate;
	}
	return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
};
const chrome = findChrome();
assert.ok(fs.existsSync(chrome), "Set CHROME_PATH to a local Chrome/Chromium binary");

if (args.has("--build")) {
	execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
	execFileSync("npm", ["run", "phone:build"], { cwd: root, stdio: "inherit", env: { ...process.env, PHONE_BASE: "/" } });
}
assert.ok(fs.existsSync(standalone), "Missing .next/standalone/server.js: run `npm run build` or pass --build");
assert.ok(fs.existsSync(path.join(phoneDist, "index.html")), "Missing phone/dist: run `PHONE_BASE=/ npm run phone:build` or pass --build");

const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "lh-phone-smoke-"));
const shots = path.join(scratch, "shots");
const logs = path.join(scratch, "logs");
fs.mkdirSync(shots);
fs.mkdirSync(logs);
const data = path.join(scratch, "data");
fs.mkdirSync(data);

const secret = randomBytes(48).toString("hex");
const desktopHeaders = { "x-learnharness-desktop": secret, "content-type": "application/json" };
const results = [];
const owned = [];
const servers = [];
const expectedNoise = [];
const unexpected = [];
let browser, failed = false, shotIndex = 0, page, modelServer;

const freePort = async () => {
	const listener = net.createServer();
	listener.listen(0, "127.0.0.1");
	await once(listener, "listening");
	const { port } = listener.address();
	await new Promise((resolve) => listener.close(resolve));
	return port;
};

const spawnOwned = (name, command, argv, env) => {
	const logFile = fs.openSync(path.join(logs, `${name}.log`), "a");
	const child = spawn(command, argv, { cwd: root, env, detached: true, stdio: ["ignore", logFile, logFile] });
	fs.closeSync(logFile);
	owned.push(child);
	return child;
};

const waitFor = async (what, check, timeoutMs = 15_000) => {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await check().catch(() => false);
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await delay(100);
	}
};

const relayPort = await freePort();
const nextPort = await freePort();
const phonePort = await freePort();
const relayUrl = `ws://127.0.0.1:${relayPort}/ws`;
const appUrl = `http://localhost:${phonePort}/`;
const nextOrigin = `http://127.0.0.1:${nextPort}`;

const startRelay = async () => {
	const child = spawnOwned("relay", process.execPath, ["relay/server.ts"], { PATH: process.env.PATH, HOME: scratch, PORT: String(relayPort) });
	await waitFor("relay health", async () => (await fetch(`http://127.0.0.1:${relayPort}/health`)).ok, 15_000);
	return child;
};

const api = async (method, route, body) => {
	const response = await fetch(nextOrigin + route, { method, headers: desktopHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
	const text = await response.text();
	let json;
	try { json = JSON.parse(text); } catch { json = text; }
	return { status: response.status, json };
};

const startModel = async () => {
	const requests = [];
	let releaseSlow;
	const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
	const lastUserText = (messages) => {
		const last = [...messages].reverse().find((message) => message.role === "user");
		if (!last) return "";
		return typeof last.content === "string" ? last.content : (last.content ?? []).map((part) => part.text ?? "").join("");
	};
	const server = http.createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) { res.writeHead(404); res.end(); return; }
		const body = JSON.parse(raw);
		const prompt = lastUserText(body.messages ?? []);
		requests.push({ prompt, system: JSON.stringify(body.messages?.[0]?.content ?? "").slice(0, 80) });
		res.writeHead(200, { "content-type": "text/event-stream" });
		let closed = false;
		res.on("close", () => { closed = true; });
		const send = (delta, finish = null, extra = {}) => { if (!closed) res.write(`data: ${JSON.stringify({ id: "mock", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`); };
		const slow = prompt.includes("SLOWREPLY");
		const words = slow ? ["Slow ", "reply ", "begins "] : ["Alpha ", "bravo ", "charlie ", "delta ", "echo."];
		send({ role: "assistant", content: "" });
		for (const word of words) {
			send({ content: word });
			await delay(slow ? 50 : 400);
		}
		if (slow) {
			await Promise.race([slowGate, delay(60_000)]);
			send({ content: "and ends." });
		}
		send({}, "stop", { usage: { prompt_tokens: 2, completion_tokens: 2 } });
		if (!closed) res.write("data: [DONE]\n\n");
		res.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	servers.push(server);
	return { requests, releaseSlow: () => releaseSlow(), port: server.address().port };
};

const startPhoneServer = async () => {
	const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".webmanifest": "application/manifest+json", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".svg": "image/svg+xml" };
	const server = http.createServer((req, res) => {
		const pathname = decodeURIComponent(new URL(req.url, "http://x").pathname);
		let file = path.join(phoneDist, pathname);
		if (!file.startsWith(phoneDist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(phoneDist, "index.html");
		res.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
		fs.createReadStream(file).pipe(res);
	});
	server.listen(phonePort, "127.0.0.1");
	await once(server, "listening");
	servers.push(server);
};

const shot = async (name) => {
	const file = path.join(shots, `${String(++shotIndex).padStart(2, "0")}-${name}.png`);
	await page.screenshot({ path: file });
};

const bodyText = () => page.evaluate(() => document.body.innerText);
const waitText = (text, timeout = 20_000) => page.waitForFunction((needle) => document.body.innerText.includes(needle), { timeout }, text);
const waitGone = (text, timeout = 20_000) => page.waitForFunction((needle) => !document.body.innerText.includes(needle), { timeout }, text);
const waitOnline = () => page.waitForFunction(() => /(^|\n)\s*Online\s*($|\n)/.test(document.body.innerText), { timeout: 40_000 });

const send = async (text) => {
	await page.waitForSelector('[data-testid="composer"] [contenteditable=true]', { visible: true, timeout: 20_000 });
	await page.click('[data-testid="composer"] [contenteditable=true]');
	await page.keyboard.type(text);
	await page.keyboard.press("Enter");
};

const pass = (name, detail = "") => { results.push(name); console.log(`pass: ${name}${detail ? ` (${detail})` : ""}`); };

/** Console noise that a scenario deliberately provokes. Each entry names its reason. */
const expect = (reason, pattern) => expectedNoise.push({ reason, pattern, count: 0 });
const noteConsole = (text) => {
	const hit = expectedNoise.find((entry) => entry.pattern.test(text));
	if (hit) hit.count++;
	else unexpected.push(text);
};

try {
	await startPhoneServer();
	await startRelay();
	modelServer = await startModel();
	const slot = { model: { provider: "custom", id: "m" }, thinkingLevel: "off" };
	const authFile = path.join(scratch, "auth.json");
	const baseUrl = `http://127.0.0.1:${modelServer.port}/v1`;
	const bindingId = randomBytes(16).toString("hex");
	fs.writeFileSync(authFile, JSON.stringify({ __learnharness_custom_provider_binding: JSON.stringify({ version: 1, id: bindingId, baseUrl, authMode: "keyless" }) }), { mode: 0o600 });
	const customProvider = { baseUrl, authMode: "keyless", credentialBindingId: bindingId, models: [{ id: "m", context: 128000, maxTokens: 4000 }] };
	fs.writeFileSync(path.join(data, "settings.json"), JSON.stringify({ version: 1, models: { strong: slot, cheap: slot, vision: slot }, customProvider, graph: { enabled: false } }));

	const nextEnv = { PATH: process.env.PATH, HOME: scratch, PORT: String(nextPort), HOSTNAME: "127.0.0.1", NODE_ENV: "production", LH_DATA_DIR: data, LH_AUTH_FILE: authFile, LH_IGNORE_ENV_KEYS: "1", NEXT_TELEMETRY_DISABLED: "1", LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: secret };
	const next = spawnOwned("next", process.execPath, [standalone], nextEnv);
	await waitFor("desktop server", async () => (await fetch(`${nextOrigin}/api/remote`, { headers: desktopHeaders })).status === 200, 60_000);

	// Scenario 1: setup through the desktop HTTP API.
	{
		const fileAccess = await api("PUT", "/api/settings/agent", { fileAccess: { restricted: true, folders: [] } });
		assert.equal(fileAccess.status, 200, JSON.stringify(fileAccess.json));
		const configured = await api("PUT", "/api/remote", { enabled: true, relayUrl, appUrl });
		assert.equal(configured.status, 200, JSON.stringify(configured.json));
		await waitFor("host connected to relay", async () => (await api("GET", "/api/remote")).json.connection === "online", 15_000);
		pass("1 setup: restrict file access, configure and enable relay, host connected");
	}
	const { json: invite } = await api("POST", "/api/remote/invite");
	assert.ok(invite.link?.startsWith(`${appUrl}#pair=lh1`), `invite link ${invite.link}`);

	browser = await puppeteer.launch({ executablePath: chrome, headless: true, pipe: true, userDataDir: path.join(scratch, "browser"), args: ["--no-sandbox", "--disable-background-networking", "--disable-sync", "--no-first-run", "--disable-default-apps"] });
	page = await browser.newPage();
	page.setDefaultTimeout(30_000);
	await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
	page.on("pageerror", (error) => noteConsole(`pageerror: ${error.message}`));
	page.on("console", (message) => { if (message.type() === "error") noteConsole(`console.error: ${message.text()}`); });
	await page.evaluateOnNewDocument(() => {
		window.__replySnapshots = new Set();
		addEventListener("DOMContentLoaded", () => {
			const record = () => { const match = /Alpha(?: [a-z]+)*\.?/.exec(document.body.innerText); if (match) window.__replySnapshots.add(match[0]); };
			new MutationObserver(record).observe(document.body, { childList: true, subtree: true, characterData: true });
		});
	});

	// Scenario 2: open the link, fragment cleared, pair.
	{
		await page.goto(invite.link, { waitUntil: "domcontentloaded" });
		await page.waitForSelector("input", { visible: true });
		const href = await page.evaluate(() => location.href);
		assert.ok(!href.includes("#") && !href.includes("pair="), `fragment still present: ${href}`);
		await shot("pairing");
		await page.focus("input");
		await page.$eval("input", (input) => input.select());
		await page.keyboard.type("Test phone");
		await page.click("button::-p-text(Pair)");
		await waitOnline();
		const status = await api("GET", "/api/remote");
		assert.deepEqual(status.json.devices.map((device) => device.name), ["Test phone"]);
		await shot("paired-online");
		pass("2 pairing: fragment cleared, device named Test phone listed");
	}
	const deviceId = (await api("GET", "/api/remote")).json.devices[0].id;

	// Scenario 3: Tutor streams a reply across several relay frames.
	{
		await waitText("Tutor", 30_000).catch(() => {});
		await send("Say something about cooperation");
		await waitText("echo.", 30_000);
		const snapshots = await page.evaluate(() => [...window.__replySnapshots]);
		assert.ok(snapshots.length >= 3, `expected at least 3 distinct streamed states, saw ${JSON.stringify(snapshots)}`);
		assert.ok(snapshots.some((snapshot) => !snapshot.includes("echo")), "never saw a partial reply");
		await shot("tutor-reply");
		const userPrompts = modelServer.requests.filter((request) => request.prompt === "Say something about cooperation");
		assert.equal(userPrompts.length, 1);
		pass("3 tutor: streamed reply seen in multiple states", `${snapshots.length} states`);
	}
	const chatsBefore = (await api("GET", "/api/chats")).json.chats;
	assert.equal(chatsBefore.length, 1, "the phone should use exactly one tutor chat");

	// Scenario 4: reload, reconnect, same conversation.
	{
		await page.reload({ waitUntil: "domcontentloaded" });
		await waitOnline();
		await waitText("Say something about cooperation");
		await waitText("echo.");
		assert.deepEqual((await api("GET", "/api/chats")).json.chats.map((chat) => chat.id), chatsBefore.map((chat) => chat.id));
		await shot("after-reload");
		pass("4 reload: reconnected, same conversation and messages visible");
	}

	// Scenario 5: pause when file access is unrestricted, return when restricted.
	{
		const relaxed = await api("PUT", "/api/settings/agent", { fileAccess: { restricted: false, folders: [] } });
		assert.equal(relaxed.status, 200, JSON.stringify(relaxed.json));
		expect("the paused host answers 403 to phone requests", /Failed to load resource: the server responded with a status of 403/);
		let paused = true;
		try { await waitText("Paused until file access is restricted", 12_000); } catch { paused = false; }
		if (!paused) {
			await page.reload({ waitUntil: "domcontentloaded" });
			await waitText("Paused until file access is restricted", 30_000);
		}
		await shot("paused");
		const restricted = await api("PUT", "/api/settings/agent", { fileAccess: { restricted: true, folders: [] } });
		assert.equal(restricted.status, 200, JSON.stringify(restricted.json));
		const started = Date.now();
		await waitGone("Paused until file access is restricted", 15_000);
		await waitOnline();
		await waitText("echo.");
		await shot("resumed");
		pass("5 pause: paused message shown, tutor back after restriction", `${paused ? "no reload needed" : "after reload"}, ${Date.now() - started} ms`);
	}

	// Scenario 6: relay killed mid stream, restarted on the same port.
	{
		expect("the relay is killed on purpose, so the phone socket fails", /WebSocket connection to 'ws:\/\/127\.0\.0\.1:\d+\/ws.*failed/);
		const before = modelServer.requests.length;
		await send("SLOWREPLY please");
		await waitText("Slow reply begins", 30_000);
		await shot("midstream");
		const relay = owned.find((child) => child.spawnargs?.includes("relay/server.ts"));
		await stopOwnedSmokeServer(relay);
		await page.waitForFunction(() => /Reconnecting|Computer offline|Connecting/.test(document.body.innerText), { timeout: 20_000 });
		await shot("relay-down");
		modelServer.releaseSlow();
		await delay(1500);
		await startRelay();
		await waitOnline();
		await waitText("SLOWREPLY please");
		await waitText("Slow reply begins and ends.", 30_000);
		const slowPrompts = modelServer.requests.slice(before).filter((request) => request.prompt.includes("SLOWREPLY"));
		assert.equal(slowPrompts.length, 1, `model saw the prompt ${slowPrompts.length} times`);
		const occurrences = await page.evaluate(() => document.body.innerText.split("SLOWREPLY please").length - 1);
		assert.equal(occurrences, 1, `prompt shown ${occurrences} times`);
		await shot("relay-back");
		await send("Alpha again, one more thought");
		await waitText("echo.", 30_000);
		await waitFor("follow up reply", async () => (await bodyText()).split("echo.").length - 1 >= 2, 30_000);
		await shot("usable-after-restart");
		pass("6 mid-turn drop: error/reconnect shown, prompt sent once, usable after relay restart");
	}

	// Scenario 7: removal while connected.
	{
		const removed = await api("DELETE", `/api/remote/devices/${deviceId}`);
		assert.equal(removed.status, 200, JSON.stringify(removed.json));
		await waitText("This phone was removed. Pair again.", 30_000);
		await shot("removed");
		await page.reload({ waitUntil: "domcontentloaded" });
		await waitText("Open LearnHarness on your computer");
		const record = await page.evaluate(() => new Promise((resolve, reject) => {
			const open = indexedDB.open("lh-phone", 1);
			open.onsuccess = () => {
				const db = open.result;
				if (!db.objectStoreNames.contains("identity")) { db.close(); resolve(null); return; }
				const get = db.transaction("identity").objectStore("identity").get("current");
				get.onsuccess = () => { db.close(); resolve(get.result ?? null); };
				get.onerror = () => reject(get.error);
			};
			open.onerror = () => reject(open.error);
		}));
		assert.equal(record, null, "identity must be gone from IndexedDB");
		assert.deepEqual((await api("GET", "/api/remote")).json.devices, []);
		await shot("unpaired-after-reload");
		pass("7 remove: removal notice shown, identity gone after reload");
	}

	// Scenario 8: console and page errors.
	{
		assert.deepEqual(unexpected, [], `unexpected console or page errors:\n${unexpected.join("\n")}`);
		pass("8 console: no unexpected console or page errors");
		for (const entry of expectedNoise) console.log(`expected noise (${entry.count}x): ${entry.reason}`);
	}
	console.log(`\nphone smoke passed: ${results.length} scenarios`);
} catch (error) {
	failed = true;
	process.exitCode = 1;
	console.error(error?.stack ?? error);
	if (unexpected.length) console.error(`console errors seen:\n${unexpected.join("\n")}`);
	if (page) {
		await shot("failure").catch(() => {});
		console.error(`page text: ${(await bodyText().catch(() => "")).slice(0, 600)}`);
	}
} finally {
	await boundedSmokeOperation(() => browser?.close(), 5000, undefined);
	for (const server of servers) { server.closeAllConnections?.(); server.close(); }
	for (const child of owned.reverse()) await boundedSmokeOperation(() => stopOwnedSmokeServer(child), 10_000, undefined);
	if (args.has("--keep") || failed) console.log(`scratch kept: ${scratch} (screenshots in ${shots}, logs in ${logs})`);
	else fs.rmSync(scratch, { recursive: true, force: true });
}
