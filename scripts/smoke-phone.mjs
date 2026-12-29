/** End to end proof of the phone path: relay, desktop-mode Next standalone server,
 * and the built phone app in headless Chromium, with a synthetic model server,
 * a synthetic research sub-agent reply and a synthetic transcription server.
 * The phone app is built and served under /learnharness/ like GitHub Pages.
 * Needs prebuilt outputs, or pass --build to run `npm run build` and
 * `PHONE_BASE=/learnharness/ npm run phone:build` first (the script never runs them otherwise).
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
const phoneBase = "/learnharness/";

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
	execFileSync("npm", ["run", "phone:build"], { cwd: root, stdio: "inherit", env: { ...process.env, PHONE_BASE: phoneBase } });
}
assert.ok(fs.existsSync(standalone), "Missing .next/standalone/server.js: run `npm run build` or pass --build");
execFileSync(process.execPath, ["scripts/build-server.mjs"], { cwd: root, stdio: "inherit" });
assert.ok(fs.existsSync(path.join(phoneDist, "index.html")), `Missing phone/dist: run \`PHONE_BASE=${phoneBase} npm run phone:build\` or pass --build`);
assert.ok(fs.readFileSync(path.join(phoneDist, "index.html"), "utf8").includes(`${phoneBase}assets/`), `phone/dist was not built for ${phoneBase}: run \`PHONE_BASE=${phoneBase} npm run phone:build\` or pass --build`);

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
const appUrl = `http://localhost:${phonePort}${phoneBase}`;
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
	let releaseSlow = () => {};
	const textOf = (message) => !message ? "" : typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join("");
	const lastUserText = (messages) => textOf([...messages].reverse().find((message) => message.role === "user"));
	const quizArguments = JSON.stringify({
		question: "Which fruit is yellow?",
		options: [{ label: "Cherry", value: "a" }, { label: "Banana", value: "b" }, { label: "Plum", value: "c" }],
		explanation: "Bananas are yellow when ripe.",
		correctAnswer: "b",
	});
	const researchArguments = JSON.stringify({ question: "What is the answer, alpha or bravo?" });
	const mockSvg = (label) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200" width="320" height="200"><rect width="320" height="200" fill="white"/><path d="M40 160 H280 L40 40 Z" fill="none" stroke="black" stroke-width="3"/><text x="90" y="185" font-size="16">${label}</text></svg>`;
	const visualSteps = [
		{ calls: [{ name: "write_svg", arguments: JSON.stringify({ svg: mockSvg("Checked triangle") }) }] },
		{ calls: [{ name: "render_svg", arguments: "{}" }] },
	];
	const figureReply = `FIGURESDONE look at both.\n\n\`\`\`svg\n${mockSvg("Quick sketch")}\n\`\`\`\n\n\`\`\`mermaid\nflowchart TD\n  A[Commit] --> B[Challenge]\n  B --> C[Response]\n\`\`\`\n`;
	const scripted = (messages, researcher, visualMaker) => {
		if (visualMaker) return visualSteps[messages.filter((message) => message.role === "assistant").length] ?? { words: ["A right triangle."], pause: 1 };
		if (researcher) return { researcher: true, words: ["BRIEF: bravo is the answer [source: example]"], pause: 3000 };
		const last = messages.at(-1);
		const prompt = lastUserText(messages);
		if (last?.role === "tool") {
			const call = [...messages].reverse().find((message) => message.role === "assistant" && message.tool_calls?.length)?.tool_calls.at(-1).function.name;
			if (call === "probe") return { words: ["Quiz answer received."] };
			if (call === "card_save") return { words: ["CARDSAVED"] };
			if (call === "queue_change") return { words: ["QUEUED. Read [the MuSig2 paper](https://eprint.iacr.org/2020/1261) first."] };
			if (call === "research") return { words: ["INTERMEDIATE: the brief is still arriving."] };
		}
		const figureTurn = messages.findLastIndex((message) => message.role === "user" && textOf(message).includes("FIGUREME"));
		if (figureTurn >= 0 && messages.slice(figureTurn).some((message) => message.role === "tool") && !messages.slice(figureTurn).some((message) => message.role === "assistant" && textOf(message).includes("FIGURESDONE"))) return { words: [figureReply], pause: 1 };
		if (last?.role === "user" && prompt.includes("FIGUREME")) return { calls: [{ name: "show_image", arguments: JSON.stringify({ path: /FIGUREME (\S+)/.exec(prompt)[1], page: 1, caption: "Page 1 of the paper" }) }, { name: "visual", arguments: JSON.stringify({ brief: "A right triangle." }) }] };
		if (last?.role === "user" && prompt.includes("BRIEF: bravo")) return { words: ["FINALANSWER bravo, from the brief."] };
		if (last?.role === "user" && prompt.includes("QUIZME")) return { calls: [{ name: "send_to_user", arguments: JSON.stringify({ message: "EXPLAINFIRST ripe fruit changes color." }) }, { name: "probe", arguments: quizArguments }] };
		if (last?.role === "user" && prompt.includes("QUEUEME")) return { calls: [{ name: "queue_change", arguments: JSON.stringify({ action: "add", kind: "topic", title: "Key cancellation attacks", reason: "Explains the MuSig2 coefficients" }) }] };
		if (last?.role === "user" && prompt.includes("RESEARCHME")) return { calls: [{ name: "research", arguments: researchArguments }] };
		if (last?.role === "user" && prompt.includes("CARDME")) return { calls: [{ name: "card_save", arguments: JSON.stringify({ question: "What does a barometer measure?", answer: "Atmospheric pressure." }) }] };
		const slow = prompt.includes("SLOWREPLY");
		return { slow, words: slow ? ["Slow ", "reply ", "begins "] : ["Alpha ", "bravo ", "charlie ", "delta ", "echo."] };
	};
	const server = http.createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) { res.writeHead(404); res.end(); return; }
		const body = JSON.parse(raw);
		const messages = body.messages ?? [];
		const prompt = lastUserText(messages);
		const system = textOf(messages[0]);
		const plan = scripted(messages, system.startsWith("You are a research specialist"), system.startsWith("You are a visual maker"));
		const last = messages.at(-1);
		const toolResult = textOf([...messages].reverse().find((message) => message.role === "tool"));
		requests.push({ prompt, system: system.slice(0, 80), model: body.model, researcher: !!plan.researcher, tools: (body.tools ?? []).map((tool) => tool.function?.name), roles: messages.map((message) => message.role), last: { role: last?.role, text: textOf(last) }, toolResult, at: Date.now() });
		res.writeHead(200, { "content-type": "text/event-stream" });
		let closed = false;
		res.on("close", () => { closed = true; });
		const send = (delta, finish = null, extra = {}) => { if (!closed) res.write(`data: ${JSON.stringify({ id: "mock", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`); };
		const slow = !!plan.slow;
		if (prompt.includes("REFUSEME") && body.model === "claude-m2") plan.words = [];
		send({ role: "assistant", content: "" });
		if (plan.pause) await delay(plan.pause);
		if (plan.calls) {
			for (const [index, call] of plan.calls.entries()) {
				send({ tool_calls: [{ index, id: `call_${requests.length}_${index}`, type: "function", function: { name: call.name, arguments: "" } }] });
				send({ tool_calls: [{ index, function: { arguments: call.arguments } }] });
			}
			send({}, "tool_calls", { usage: { prompt_tokens: 2, completion_tokens: 2 } });
			if (!closed) res.write("data: [DONE]\n\n");
			res.end();
			return;
		}
		for (const word of plan.words) {
			send({ content: word });
			await delay(slow ? 50 : plan.pause ? 0 : 400);
		}
		if (slow) {
			await Promise.race([new Promise((resolve) => { releaseSlow = resolve; }), delay(60_000)]);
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

const startTranscriber = async () => {
	const uploads = [];
	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		if (req.method !== "POST" || req.url !== "/v1/audio/transcriptions") { res.writeHead(404); res.end(); return; }
		const body = Buffer.concat(chunks);
		const riff = body.indexOf("RIFF");
		const text = body.toString("latin1");
		uploads.push({
			contentType: req.headers["content-type"] ?? "",
			model: /name="model"\r\n\r\n([^\r]*)/.exec(text)?.[1],
			wavBytes: riff < 0 ? 0 : body.readUInt32LE(riff + 40),
		});
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ text: "dictated words" }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	servers.push(server);
	return { uploads, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
};

const phoneHits = [];
const startPhoneServer = async () => {
	const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".webmanifest": "application/manifest+json", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".svg": "image/svg+xml" };
	const server = http.createServer((req, res) => {
		const pathname = decodeURIComponent(new URL(req.url, "http://x").pathname);
		phoneHits.push(pathname);
		if (!pathname.startsWith(phoneBase)) { res.writeHead(404); res.end(); return; }
		let file = path.join(phoneDist, pathname.slice(phoneBase.length));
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
const waitOnline = () => page.waitForFunction(() => !!document.querySelector('[aria-label="Online"]'), { timeout: 40_000 });

let tutorChatId;
const send = async (text) => {
	if (tutorChatId) await waitFor("tutor chat idle", async () => (await api("GET", `/api/chats/${tutorChatId}`)).json.turnInFlight === false, 30_000);
	await page.waitForSelector('[data-testid="composer"] [contenteditable=true]', { visible: true, timeout: 20_000 });
	await page.waitForFunction(() => ![...document.querySelectorAll('[data-testid="composer"] button')].some((element) => (element.getAttribute("aria-label") || element.innerText.trim()) === "Stop"), { timeout: 30_000 });
	await page.click('[data-testid="composer"] [contenteditable=true]');
	if (text.length > 1000) await page.keyboard.sendCharacter(text);
	else await page.keyboard.type(text);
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
	const customProvider = { baseUrl, authMode: "keyless", credentialBindingId: bindingId, models: [{ id: "m", context: 128000, maxTokens: 4000 }, { id: "claude-m2", context: 128000, maxTokens: 4000 }] };
	fs.writeFileSync(path.join(data, "settings.json"), JSON.stringify({ version: 1, models: { strong: slot, cheap: slot, vision: slot }, customProvider, graph: { enabled: false } }));

	const nextEnv = { PATH: process.env.PATH, HOME: scratch, PORT: String(nextPort), HOSTNAME: "127.0.0.1", NODE_ENV: "production", LH_DATA_DIR: data, LH_AUTH_FILE: authFile, LH_IGNORE_ENV_KEYS: "1", NEXT_TELEMETRY_DISABLED: "1", LH_DESKTOP_SERVER: "1", LH_DESKTOP_API_SECRET: secret, CHROME_PATH: chrome };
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

	browser = await puppeteer.launch({ executablePath: chrome, headless: true, pipe: true, userDataDir: path.join(scratch, "browser"), args: ["--no-sandbox", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--disable-background-networking", "--disable-sync", "--no-first-run", "--disable-default-apps"] });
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

	// Scenario 6b: outages that outlast the phone's request queue, with the turn finishing meanwhile.
	for (let round = 1; round <= 3; round++) {
		const before = modelServer.requests.length;
		const answers = (await bodyText()).split("Slow reply begins and ends.").length - 1;
		await send("SLOWREPLY during a long outage");
		await waitFor("second slow reply", async () => (await bodyText()).split("Slow reply begins").length - 1 > answers, 30_000);
		await stopOwnedSmokeServer(owned.findLast((child) => child.spawnargs?.includes("relay/server.ts")));
		await waitText("Still working on your computer", 40_000);
		assert.ok(!(await bodyText()).includes("Something went wrong"), "the drop is not shown as a failure");
		await shot("long-outage");
		modelServer.releaseSlow();
		await delay(1500);
		await startRelay();
		await waitOnline();
		await waitFor("answer adopted after the outage", async () => (await bodyText()).split("Slow reply begins and ends.").length - 1 === answers + 1, 60_000);
		await waitGone("Still working on your computer", 15_000);
		assert.equal(modelServer.requests.slice(before).filter((request) => request.prompt.includes("long outage")).length, 1);
		await shot("long-outage-recovered");
		pass(`6b long outage ${round}: calm status shown, finished answer appears on reconnect, prompt sent once`);
	}

	// Scenario 6c: a message too long for one relay record.
	{
		const long = `LONGMESSAGE ${"lorem ipsum ".repeat(5000)}ENDOFLONG`;
		await send(long);
		await waitFor("model receives the long message", async () => modelServer.requests.some((request) => request.prompt.startsWith("LONGMESSAGE") && request.prompt.includes("ENDOFLONG")), 60_000);
		await waitFor("reply to the long message", async () => /ENDOFLONG[^]*echo\./.test(await bodyText()), 30_000);
		pass("6c long message: 60 KB prompt reached the model whole");
	}

	const tutorId = chatsBefore[0].id;
	tutorChatId = tutorId;
	const tutorRecord = async () => (await api("GET", `/api/chats/${tutorId}`)).json;
	const echoCount = async () => (await bodyText()).split("echo.").length - 1;
	const clearComposer = async () => {
		await page.click('[data-testid="composer"] [contenteditable=true]');
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
	};

	// Scenario 7: the app is served under the GitHub Pages style base path.
	{
		const url = new URL(page.url());
		assert.ok(url.pathname.startsWith(phoneBase), `page path ${url.pathname}`);
		const stray = phoneHits.filter((hit) => !hit.startsWith(phoneBase) && hit !== "/favicon.ico");
		assert.deepEqual(stray, [], "requests outside the base path");
		assert.ok(phoneHits.some((hit) => hit.startsWith(`${phoneBase}assets/`) && hit.endsWith(".js")), "no bundle served under the base path");
		const worklet = await page.evaluate(async (file) => { const r = await fetch(file); return { status: r.status, type: r.headers.get("content-type"), text: await r.text() }; }, `${phoneBase}worklets/pcm-capture.js`);
		assert.equal(worklet.status, 200);
		assert.equal(worklet.type, "text/javascript");
		assert.match(worklet.text, /registerProcessor|AudioWorkletProcessor/);
		pass("7 base path: app and worklet served under /learnharness/ only");
	}

	// Scenario 8: model dropdown lists the custom provider's models, picking one changes the Tutor.
	{
		await page.waitForSelector('[data-testid="stats-model"]', { visible: true });
		await page.click('[data-testid="stats-model"]');
		await page.waitForSelector('[data-testid="model-option-claude-m2"]', { visible: true, timeout: 20_000 });
		const listed = await page.$$eval('[data-testid^="model-option-"]', (elements) => elements.map((element) => element.dataset.testid).sort());
		assert.deepEqual(listed, ["model-option-claude-m2", "model-option-m"]);
		assert.equal(await page.$('[data-testid="setup-cta"]'), null, "setup CTA must be absent");
		const text = await bodyText();
		assert.ok(!text.includes("Set up your models") && !/can.t load your models/i.test(text), `setup or load error shown: ${text.slice(0, 300)}`);
		await shot("model-menu");
		await page.click('[data-testid="model-option-claude-m2"]');
		await waitFor("tutor chat model claude-m2", async () => (await tutorRecord()).settings?.model?.id === "claude-m2");
		const before = modelServer.requests.length;
		const echoes = await echoCount();
		await send("Model check please");
		await waitFor("model request", async () => modelServer.requests.slice(before).some((request) => request.prompt === "Model check please"));
		const request = modelServer.requests.slice(before).find((entry) => entry.prompt === "Model check please");
		await waitFor("model check reply", async () => (await echoCount()) > echoes, 30_000);
		assert.equal(request.model, "claude-m2");
		await shot("model-m2");
		pass("8 models: both listed, no setup CTA, claude-m2 stored on the Tutor and sent to the model");
	}

	// Scenario 8b: an empty reply is answered by the fallback model, and the phone says so.
	{
		const configured = await api("PUT", "/api/settings/agent", { fileAccess: { restricted: true, folders: [] }, fallbackModel: "m" });
		assert.equal(configured.status, 200, JSON.stringify(configured.json));
		assert.equal(await page.$('[data-testid="model-fallback-note"]'), null, "no note before a fallback");
		await send("REFUSEME please");
		await waitText("claude-m2 gave no reply, answered by m", 30_000);
		await waitFor("both models asked", async () => ["claude-m2", "m"].every((id) => modelServer.requests.some((request) => request.prompt === "REFUSEME please" && request.model === id)));
		await shot("model-fallback");
		pass("8b fallback: empty reply answered by the fallback model, note shown");
	}

	// Scenario 9: a graded check shows as a choice dock, the answer reaches the model.
	{
		const before = modelServer.requests.length;
		await send("QUIZME please");
		await page.waitForSelector('[data-testid="question-dock"]', { visible: true, timeout: 30_000 });
		const choices = await page.$$eval('[data-testid="question-dock"] [role=radio]', (elements) => elements.map((element) => element.innerText.replace(/\s+/g, " ").trim()));
		assert.equal(choices.length, 3, `choices ${JSON.stringify(choices)}`);
		for (const label of ["Cherry", "Banana", "Plum"]) assert.ok(choices.some((choice) => choice.includes(label)), `missing ${label} in ${JSON.stringify(choices)}`);
		const dock = await page.$eval('[data-testid="question-dock"]', (element) => element.innerText);
		assert.ok(dock.includes("Which fruit is yellow?") && dock.includes("I don't know"), dock);
		assert.equal((await bodyText()).split("Which fruit is yellow?").length - 1, 1, "question must appear once, in the dock");
		await waitText("EXPLAINFIRST ripe fruit changes color.");
		assert.ok(modelServer.requests.at(-1).tools.includes("send_to_user"), "the Tutor offers the output tool to Claude models");
		await shot("question-dock");
		await page.evaluate(() => [...document.querySelectorAll('[data-testid="question-dock"] [role=radio]')].find((element) => element.innerText.includes("Banana")).click());
		await page.waitForSelector('[data-testid="question-dock"] [role=radio][aria-checked=true]');
		await page.click('[data-testid="thinking-field"] textarea, [data-testid="thinking-field"] [contenteditable=true]');
		await page.keyboard.type("Ripe bananas are yellow");
		await shot("question-answered");
		await waitFor("answer accepted", async () => {
			await page.evaluate(() => [...document.querySelectorAll('[data-testid="question-dock"] button')].find((element) => /Submit answer/.test(element.innerText))?.click());
			return (await page.$('[data-testid="question-dock"]')) === null;
		}, 15_000);
		await waitText("Quiz answer received.", 30_000);
		const followUp = modelServer.requests.slice(before).find((entry) => entry.last.role === "tool");
		assert.ok(followUp, "no model request carried the tool result");
		assert.match(followUp.toolResult, /Banana/, followUp.toolResult);
		assert.doesNotMatch(followUp.toolResult, /Cherry|Plum/, followUp.toolResult);
		assert.match(followUp.toolResult, /Ripe bananas are yellow/, followUp.toolResult);
		assert.equal(await page.$('[data-testid="question-dock"]'), null, "dock must close after answering");
		pass("9 multiple choice: explanation shown with the question, 3 options in the dock, chosen option and reasoning reach the model");
	}

	// Scenario 10: research awaits the brief, one final answer.
	{
		const before = modelServer.requests.length;
		const started = Date.now();
		await send("RESEARCHME please");
		await waitText("FINALANSWER bravo", 90_000);
		const elapsed = Date.now() - started;
		await delay(2500);
		const seen = modelServer.requests.slice(before);
		const tutor = seen.filter((request) => !request.researcher);
		const researcher = seen.filter((request) => request.researcher);
		assert.ok(researcher.length >= 1, "the research sub-agent never called the model");
		assert.equal(tutor.length, 2, `tutor requests: ${JSON.stringify(tutor.map((request) => request.roles))}`);
		const resumed = tutor[1];
		assert.match(resumed.toolResult, /^Done\. The brief/, resumed.toolResult);
		assert.equal(resumed.last.role, "user", `brief must be steered into the same request: ${JSON.stringify(resumed.roles)}`);
		assert.match(resumed.last.text, /BRIEF: bravo is the answer/);
		assert.ok(resumed.at - researcher[0].at >= 2500, `tutor resumed ${resumed.at - researcher[0].at} ms after the sub-agent started`);
		const record = await tutorRecord();
		const from = record.messages.findLastIndex((message) => message.role === "user" && JSON.stringify(message.content).includes("RESEARCHME"));
		const turn = record.messages.slice(from + 1);
		const assistantTexts = turn.filter((message) => message.role === "assistant").flatMap((message) => message.content.filter((block) => block.type === "text" && block.text.trim()).map((block) => block.text));
		assert.deepEqual(assistantTexts, ["FINALANSWER bravo, from the brief."], JSON.stringify(turn.map((message) => message.role)));
		const text = await bodyText();
		assert.equal(text.split("FINALANSWER").length - 1, 1, "final answer shown more than once");
		const between = text.slice(text.lastIndexOf("RESEARCHME please"), text.lastIndexOf("FINALANSWER"));
		assert.ok(!/INTERMEDIATE|still arriving/.test(between), `intermediate text on the phone: ${between}`);
		await shot("research-final");
		pass("10 research: Tutor waited for the brief, one final answer", `${elapsed} ms to final answer, ${resumed.at - researcher[0].at} ms sub-agent to resume`);
	}

	// Scenario 11: dictation uploads while recording and lands in the composer.
	{
		const transcriber = await startTranscriber();
		const configured = await api("PUT", "/api/settings/dictation", { engine: "custom", language: "en", customBaseUrl: transcriber.baseUrl, customModel: "fake-stt" });
		assert.equal(configured.status, 200, JSON.stringify(configured.json));
		await page.waitForSelector('[data-testid="dictation-toggle"]', { visible: true });
		await page.click('[data-testid="dictation-toggle"]');
		await page.waitForSelector('[data-testid="dictation-bar"]', { visible: true, timeout: 20_000 });
		const recordingStarted = Date.now();
		await delay(6000);
		await shot("dictating");
		await page.click('[data-testid="dictation-toggle"]');
		await page.waitForFunction(() => document.querySelector('[data-testid="composer"] [contenteditable=true]')?.innerText.includes("dictated words"), { timeout: 30_000 });
		const total = Date.now() - recordingStarted;
		assert.equal(transcriber.uploads.length, 1, JSON.stringify(transcriber.uploads));
		const [upload] = transcriber.uploads;
		assert.match(upload.contentType, /^multipart\/form-data/);
		assert.equal(upload.model, "fake-stt");
		assert.ok(upload.wavBytes > 5 * 32_000, `wav covers ${upload.wavBytes / 32_000} s`);
		assert.ok(phoneHits.includes(`${phoneBase}worklets/pcm-capture.js`) && !phoneHits.includes("/worklets/pcm-capture.js"), "worklet must load from the base path");
		await shot("dictated");
		await clearComposer();
		pass("11 dictation: 6 s recorded, transcript in composer", `${(upload.wavBytes / 32_000).toFixed(1)} s of audio, ${total} ms from start to text`);
	}

	// Scenario 11a: attach uploads files to the computer and their references land in the composer.
	{
		const files = path.join(scratch, "pick");
		fs.mkdirSync(files);
		const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), randomBytes(70_000), Buffer.from("\n%%EOF\n")]);
		const text = Buffer.from("Plain notes for the tutor.\nSecond line \u2615.\n");
		fs.writeFileSync(path.join(files, "lecture.pdf"), pdf);
		fs.writeFileSync(path.join(files, "notes.txt"), text);
		fs.writeFileSync(path.join(files, "huge.bin"), Buffer.alloc(21 * 1024 * 1024, 7));
		fs.writeFileSync(path.join(files, "slow.bin"), randomBytes(1_500_000));
		const attachShots = process.env.PHONE_ATTACH_SHOTS;
		if (attachShots) fs.mkdirSync(attachShots, { recursive: true });
		const saveShot = async (name) => {
			await shot(name);
			if (attachShots) await page.screenshot({ path: path.join(attachShots, `${name}.png`) });
		};
		const attach = '[data-testid="phone-attach"]';
		const chips = () => page.$$eval('[data-testid="composer"] [contenteditable=true] [role=img]', (elements) => elements.map((element) => element.getAttribute("aria-label")));
		const pick = async (...names) => {
			const [chooser] = await Promise.all([page.waitForFileChooser(), page.tap(attach)]);
			await chooser.accept(names.map((name) => path.join(files, name)));
		};
		const stored = () => {
			const root = path.join(data, "phone-uploads");
			if (!fs.existsSync(root)) return [];
			return fs.readdirSync(root).flatMap((folder) => fs.readdirSync(path.join(root, folder)).map((name) => ({ name, file: path.join(root, folder, name) })));
		};
		await waitFor("tutor chat idle", async () => (await tutorRecord()).turnInFlight === false, 30_000);
		await page.waitForSelector(attach, { visible: true });
		const box = await page.$eval(attach, (button) => { const rect = button.getBoundingClientRect(); return { width: rect.width, height: rect.height, label: button.getAttribute("aria-label"), inRow: !!button.closest('[data-testid="phone-row"]') }; });
		assert.deepEqual(box, { width: 44, height: 44, label: "Attach files", inRow: true });
		assert.equal(await page.$('[data-testid="composer"] [data-testid="attach-files"]'), null, "the desktop attach button must not render on the phone");
		await saveShot("attach-idle");

		await pick("lecture.pdf", "notes.txt");
		await page.waitForFunction(() => document.querySelectorAll('[data-testid="composer"] [contenteditable=true] [role=img]').length >= 2, { timeout: 90_000 });
		const refs = await chips();
		assert.equal(refs.length, 2, JSON.stringify(refs));
		assert.ok(refs[0].startsWith("~/") && refs[0].endsWith("/lecture.pdf"), refs[0]);
		assert.ok(refs[1].startsWith("~/") && refs[1].endsWith("/notes.txt"), refs[1]);
		const kept = stored();
		assert.deepEqual(kept.map((entry) => entry.name).sort(), ["lecture.pdf", "notes.txt"]);
		assert.ok(fs.readFileSync(kept.find((entry) => entry.name === "lecture.pdf").file).equals(pdf), "pdf bytes differ");
		assert.ok(fs.readFileSync(kept.find((entry) => entry.name === "notes.txt").file).equals(text), "text bytes differ");
		await page.waitForFunction(() => document.querySelector('[data-testid="phone-attach"]')?.getAttribute("aria-label") === "Attach files");
		assert.equal(await page.$('[data-testid="phone-upload-status"]'), null, "status line must clear after the uploads");
		await page.click('[data-testid="composer"] [contenteditable=true]');
		await page.keyboard.type(" please read these");
		await page.waitForFunction(() => !document.querySelector('[data-testid="phone-send"]').disabled, { timeout: 5000 });
		const before = modelServer.requests.length;
		const echoes = await echoCount();
		await page.click('[data-testid="phone-send"]');
		await waitFor("model request with the uploaded references", async () => modelServer.requests.slice(before).some((request) => request.prompt.includes(refs[0]) && request.prompt.includes(refs[1])), 30_000);
		await waitFor("attachment reply", async () => (await echoCount()) > echoes, 30_000);

		await pick("huge.bin");
		await page.waitForSelector('[data-testid="phone-notice"]', { visible: true, timeout: 20_000 });
		assert.equal(await page.$eval('[data-testid="phone-notice"]', (element) => element.innerText), "huge.bin is larger than 20 MB.");
		assert.equal(stored().some((entry) => entry.name === "huge.bin"), false, "the oversized file must not be uploaded");
		await saveShot("attach-oversize-notice");
		await page.tap('[data-testid="phone-notice"]');
		await page.waitForSelector('[data-testid="phone-notice"]', { hidden: true });

		await pick("slow.bin");
		await page.waitForSelector(`${attach}[aria-label="Cancel upload"]`, { visible: true, timeout: 20_000 });
		await page.waitForFunction(() => Number(document.querySelector('[data-testid="phone-attach-progress"]')?.getAttribute("data-fraction")) > 0.05, { timeout: 60_000 });
		const mid = await page.evaluate(() => ({ status: document.querySelector('[data-testid="phone-upload-status"]')?.textContent ?? "", fraction: Number(document.querySelector('[data-testid="phone-attach-progress"]')?.getAttribute("data-fraction")) }));
		assert.match(mid.status, /^Uploading slow\.bin \(\d+%\)$/, mid.status);
		assert.ok(mid.fraction > 0 && mid.fraction < 1, `fraction ${mid.fraction}`);
		const midLayout = await page.$eval('[data-testid="phone-row"]', (row) => ({ buttons: [...row.querySelectorAll("button")].filter((button) => button.getBoundingClientRect().width > 0).map((button) => { const rect = button.getBoundingClientRect(); return rect.width >= 43.5 && rect.height >= 43.5 && rect.right <= innerWidth + 0.5; }), scroll: document.scrollingElement.scrollHeight <= innerHeight }));
		assert.ok(midLayout.buttons.every(Boolean) && midLayout.scroll, JSON.stringify(midLayout));
		await saveShot("attach-uploading");
		await page.tap(attach);
		await page.waitForFunction(() => document.querySelector('[data-testid="phone-attach"]')?.getAttribute("aria-label") === "Attach files", { timeout: 20_000 });
		await waitFor("cancelled upload cleaned up on the computer", async () => !stored().some((entry) => entry.name.startsWith("slow.bin")), 20_000);
		assert.equal(await page.$('[data-testid="phone-notice"]'), null, "cancelling is not an error");
		assert.equal((await chips()).length, 0, "a cancelled upload must not add a reference");
		await clearComposer();
		pass("11a attach: pdf and text uploaded byte for byte, both chips in the composer, references reach the model, oversized file explained, upload shows progress and cancels cleanly", `${refs[0]}`);
	}

	// Scenario 11c: a PDF page, a checked figure, a quick sketch and a diagram show in the chat and open fullscreen.
	{
		const paper = path.join(data, "phone-uploads", "figures", "paper.pdf");
		fs.mkdirSync(path.dirname(paper), { recursive: true });
		fs.copyFileSync("tests/fixtures/sample-3page.pdf", paper);
		const figureShots = process.env.PHONE_FIGURE_SHOTS;
		if (figureShots) fs.mkdirSync(figureShots, { recursive: true });
		const saveShot = async (name) => {
			await shot(name);
			if (figureShots) await page.screenshot({ path: path.join(figureShots, `${name}.png`) });
		};
		const before = modelServer.requests.length;
		await send(`FIGUREME ${paper}`);
		await waitText("FIGURESDONE", 90_000);
		await waitFor("figure turn finished", async () => (await tutorRecord()).turnInFlight === false, 30_000);
		await page.waitForFunction(() => ![...document.querySelectorAll("button")].some((element) => element.getAttribute("aria-label") === "Stop"), { timeout: 30_000 });
		const resumed = modelServer.requests.slice(before).find((request) => request.roles.at(-1) === "user" && request.toolResult.startsWith("Done. The next message says whether the figure was made"));
		assert.ok(resumed, "the Tutor must wait for the figure and continue in the same turn");
		const figures = [
			["page", '[data-testid="image-card"]', '[data-testid="image-card"] button[aria-label="Open image fullscreen"]'],
			["checked", '[data-testid="visual-card"]', '[data-testid="visual-open"]'],
			["sketch", '[data-testid="md-svg"]', '[data-testid="md-svg-expand"]'],
			["diagram", 'svg.pele', '[data-testid="md-mermaid-expand"]'],
		];
		for (const [name, selector, open] of figures) {
			await page.waitForSelector(selector, { visible: true, timeout: 20_000 });
			await page.mouse.move(195, 400);
			await page.mouse.wheel({ deltaY: -120 });
			await delay(300);
			await page.$eval(selector, (element) => element.scrollIntoView({ block: "center" }));
			await delay(600);
			assert.ok(await page.$eval(selector, (element) => { const box = element.getBoundingClientRect(); return box.bottom > 60 && box.top < innerHeight - 160; }), `${name} did not stay in view`);
			const seen = await page.$eval(selector, (element) => {
				const box = element.getBoundingClientRect();
				const image = element.querySelector("img");
				return { left: box.left, right: box.right, width: innerWidth, loaded: !image || (image.complete && image.naturalWidth > 0) };
			});
			assert.ok(seen.loaded && seen.left >= -0.5 && seen.right <= seen.width + 0.5, `${name}: ${JSON.stringify(seen)}`);
			await saveShot(`figure-${name}`);
			const button = await page.waitForSelector(open, { visible: true });
			assert.equal(await button.evaluate((element) => getComputedStyle(element).opacity), "1", `${name} expand button is invisible`);
			await button.tap();
			await page.waitForSelector('[data-testid="mermaid-overlay-close"]', { visible: true, timeout: 10_000 });
			await delay(500);
			await saveShot(`figure-${name}-full`);
			await page.tap('[data-testid="mermaid-overlay-close"]');
			await page.waitForSelector('[data-testid="mermaid-overlay-close"]', { hidden: true });
		}
		pass("11c figures: PDF page, checked figure, sketch and diagram fit the screen and open fullscreen");
	}

	// Scenario 11d: the Tutor saves to the queue, a shared link is collected, and phone and computer edit the same lists.
	{
		const figureShots = process.env.PHONE_FIGURE_SHOTS;
		const saveShot = async (target, name) => { if (figureShots) await target.screenshot({ path: path.join(figureShots, `${name}.png`) }); };
		await api("POST", "/api/learning", { op: "add_item", kind: "topic", title: "Cofactor clearing on BLS12-381", reason: "We were here" });
		await api("POST", "/api/learning", { op: "add_item", kind: "gap", title: "Which group sits on which curve" });
		await send("QUEUEME please");
		await waitText("QUEUED.", 60_000);
		await waitFor("queue turn finished", async () => (await tutorRecord()).turnInFlight === false, 30_000);
		const titles = async () => (await api("GET", "/api/learning")).json.items.filter((item) => item.kind === "topic" && item.status === "open").map((item) => item.title);
		assert.deepEqual(await titles(), ["Cofactor clearing on BLS12-381", "Key cancellation attacks"]);
		await page.tap("header button::-p-text(Learning)");
		await page.waitForSelector('[data-testid="learning-panel"]', { visible: true });
		await waitText("Which group sits on which curve");
		await saveShot(page, "learning-queue");
		const fits = await page.$eval('[data-testid="learning-panel"]', (panel) => {
			const box = panel.getBoundingClientRect();
			const top = document.elementFromPoint(innerWidth / 2, innerHeight - 40);
			return { left: box.left, right: box.right, width: innerWidth, bottom: box.bottom, height: innerHeight, covers: panel.contains(top), small: [...panel.querySelectorAll("button,select,input")].filter((element) => element.getBoundingClientRect().height < 39.5).map((element) => element.outerHTML.slice(0, 80)) };
		});
		assert.ok(fits.left >= -0.5 && fits.right <= fits.width + 0.5 && Math.abs(fits.bottom - fits.height) < 1 && fits.covers, JSON.stringify(fits));
		assert.deepEqual(fits.small, []);
		await page.tap('[aria-label="Move up: Key cancellation attacks"]');
		await waitFor("reorder saved", async () => (await titles())[0] === "Key cancellation attacks");
		await page.tap('[aria-label="Done: Cofactor clearing on BLS12-381"]');
		await waitFor("finish saved", async () => (await titles()).length === 1);
		await api("POST", "/api/learning", { op: "add_item", kind: "topic", title: "Added on the computer" });
		await waitText("Added on the computer", 15_000);
		await page.tap('[data-testid="learning-panel"] button::-p-text(References)');
		await waitText("the MuSig2 paper");
		await page.tap('[data-testid="learning-panel"] li button::-p-text(the MuSig2 paper)');
		await page.waitForSelector('a[href="https://eprint.iacr.org/2020/1261"][target="_blank"]', { visible: true });
		await saveShot(page, "learning-references");
		await page.tap('[data-testid="learning-panel"] button::-p-text(Show in chat)');
		await page.waitForSelector('[data-testid="learning-panel"]', { hidden: true, timeout: 5000 });
		await waitFor("the exchange in view", () => page.evaluate(() => [...document.querySelectorAll('.lh-source-passage')].some((element) => { const box = element.getBoundingClientRect(); return element.textContent.includes("QUEUED.") && box.top >= 0 && box.top < innerHeight; })));

		const desktop = await browser.newPage();
		await desktop.setViewport({ width: 1280, height: 800 });
		await desktop.setExtraHTTPHeaders({ "x-learnharness-desktop": secret });
		await desktop.goto(`${nextOrigin}/chat/${tutorChatId ?? (await api("GET", "/api/chats")).json.chats.find((chat) => chat.kind === "tutor").id}`, { waitUntil: "domcontentloaded" });
		await desktop.waitForSelector('[data-testid="learning-chip"]', { visible: true });
		await delay(1500);
		await desktop.click('[data-testid="learning-chip"]');
		await desktop.waitForFunction(() => document.querySelector('[data-testid="learning-panel"]')?.innerText.includes("Added on the computer"), { timeout: 15_000 }).catch(async (error) => {
			await desktop.screenshot({ path: path.join(shots, "desktop-learning-failure.png") });
			await desktop.close();
			await page.bringToFront();
			throw error;
		});
		await delay(400);
		await saveShot(desktop, "learning-desktop");
		const beside = await desktop.evaluate(() => {
			const panel = document.querySelector('[data-testid="learning-panel"]');
			return { inPanel: !!panel.closest("[data-right-panel]"), panelLeft: panel.getBoundingClientRect().left, chatRight: document.querySelector('[data-testid="composer"]').getBoundingClientRect().right };
		});
		assert.ok(beside.inPanel && beside.chatRight <= beside.panelLeft + 0.5, `the panel covers the chat: ${JSON.stringify(beside)}`);
		await desktop.reload({ waitUntil: "domcontentloaded" });
		await desktop.waitForFunction(() => document.querySelector('[data-right-panel] [data-testid="learning-panel"]')?.innerText.includes("Added on the computer"), { timeout: 15_000 });
		await desktop.close();
		await page.bringToFront();
		pass("11d learning: Tutor saves, phone reorders and finishes, references open, computer shows the same lists");
		const cards = async () => (await api("GET", "/api/learning/cards")).json;
		assert.equal((await cards()).enabled, false);
		assert.equal((await api("PUT", "/api/plugins/flashcards", { enabled: true })).status, 200);
		await waitFor("Flashcards enabled", async () => (await cards()).enabled);
		await send("CARDME please");
		await waitText("CARDSAVED");
		await waitFor("card turn finished", async () => (await tutorRecord()).turnInFlight === false);
		const initial = await cards();
		assert.equal(initial.ready, 1, JSON.stringify(initial));
		assert.ok(initial.cards[0].messageId);
		const requests = modelServer.requests.length;
		const press = async label => {
			const selector = `[data-testid="learning-panel"] button::-p-text(${label})`;
			await page.waitForSelector(selector, { visible: true, timeout: 10000 });
			await page.tap(selector);
		};
		await page.tap("header button::-p-text(Learning)");
		await press("Cards");
		await press("Practice");
		await press("Show answer");
		await waitText("Atmospheric pressure.");
		await press("Next");
		await waitText("Practice complete.");
		assert.deepEqual(await cards(), initial);
		await press("Back to cards");
		await press("Review");
		await press("Show answer");
		await waitText("Atmospheric pressure.");
		await saveShot(page, "cards-review");
		await press("Good");
		await waitFor("rating saved", async () => (await cards()).ready === 0);
		assert.equal(modelServer.requests.length, requests);
		await page.tap('[data-testid="learning-panel"] [aria-label="Close"]');
		pass("11e cards: Tutor saves, practice preserves progress, scheduled rating syncs without model calls");
	}

	// Scenario 11b: phone layout at two screen sizes.
	{
		const phoneLayout = () => page.evaluate(() => {
			const vw = innerWidth, vh = innerHeight;
			const visible = (element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0; };
			const inside = (box) => box.left >= -0.5 && box.top >= -0.5 && box.right <= vw + 0.5 && box.bottom <= vh + 0.5;
			const problems = [];
			const check = (name, element) => {
				const box = element.getBoundingClientRect();
				if (box.height < 43.5 || box.width < 43.5) problems.push(`${name} is ${Math.round(box.width)}x${Math.round(box.height)}`);
				if (!inside(box)) problems.push(`${name} is outside the screen`);
			};
			const row = [...document.querySelectorAll('[data-testid="phone-row"] button')].filter(visible);
			row.forEach((button) => check(button.getAttribute("data-testid") || button.getAttribute("aria-label") || "row button", button));
			check("attach slot", document.querySelector("#lh-phone-attach-slot"));
			const dock = document.querySelector('[data-testid="question-dock"]');
			if (dock) {
				dock.querySelectorAll('[data-question-options] button, [data-question-options] [role=radio]').forEach((option, index) => check(`dock option ${index}`, option));
				const submit = dock.querySelector('form button[type="submit"]');
				if (submit) {
					check("dock submit", submit);
					const form = submit.closest("form").getBoundingClientRect();
					if (submit.getBoundingClientRect().width < form.width - 24) problems.push("dock submit is not full width");
				}
				if (dock.getBoundingClientRect().height > vh * 0.6 + 1) problems.push(`dock is ${Math.round(dock.getBoundingClientRect().height)} px of ${vh}`);
			}
			const scroller = document.scrollingElement;
			return { problems, scrollHeight: scroller.scrollHeight, scrollWidth: scroller.scrollWidth, vh, vw, rowCount: row.length };
		});
		for (const [width, height] of [[390, 844], [360, 740]]) {
			await page.setViewport({ width, height, isMobile: true, hasTouch: true });
			await delay(400);
			const tag = `${width}x${height}`;
			await waitFor("tutor chat idle", async () => (await tutorRecord()).turnInFlight === false, 30_000);
			await page.waitForSelector('[data-testid="phone-send"]:not([hidden])', { timeout: 10_000 });
			const idle = await phoneLayout();
			assert.deepEqual(idle.problems, [], `${tag} idle: ${JSON.stringify(idle)}`);
			assert.ok(idle.scrollHeight <= idle.vh && idle.scrollWidth <= idle.vw, `${tag} page scrolls: ${JSON.stringify(idle)}`);
			await shot(`layout-${tag}`);

			const longName = "claude-sonnet-4-5-20250929-extended-preview";
			const truncated = await page.evaluate((name) => {
				const label = document.querySelector('[data-testid="stats-model"] > span:first-child');
				const original = label.firstChild.nodeValue;
				label.firstChild.nodeValue = name;
				const pill = label.parentElement.getBoundingClientRect();
				const result = { pillHeight: pill.height, clipped: label.scrollWidth > label.clientWidth, whiteSpace: getComputedStyle(label).whiteSpace };
				result.problems = [...document.querySelectorAll('[data-testid="phone-row"] button')].filter((button) => button.getBoundingClientRect().width > 0).filter((button) => { const box = button.getBoundingClientRect(); return box.height < 43.5 || box.width < 43.5 || box.right > innerWidth + 0.5; }).map((button) => button.getAttribute("data-testid") || button.getAttribute("aria-label"));
				label.firstChild.nodeValue = original;
				return result;
			}, longName);
			assert.ok(truncated.pillHeight <= 48 && truncated.clipped && truncated.whiteSpace === "nowrap", `${tag} long model name: ${JSON.stringify(truncated)}`);
			assert.deepEqual(truncated.problems, [], `${tag} long model name squeezed the row: ${JSON.stringify(truncated)}`);

			if (width === 390) {
				const before = modelServer.requests.length;
				await page.click('[data-testid="composer"] [contenteditable=true]');
				assert.equal(await page.$eval('[data-testid="phone-send"]', (button) => button.disabled), true, "send must start disabled on an empty composer");
				await page.keyboard.type("Layout send check");
				await page.waitForFunction(() => !document.querySelector('[data-testid="phone-send"]').disabled, { timeout: 5000 });
				assert.equal(await page.$eval('[data-testid="phone-send"]', (button) => button.getAttribute("aria-label")), "Send");
				await page.click('[data-testid="phone-send"]');
				await waitFor("model request from the send proxy", async () => modelServer.requests.slice(before).some((request) => request.prompt === "Layout send check"));
				await waitFor("send proxy reply", async () => (await bodyText()).split("Layout send check").at(-1).includes("echo."), 30_000);
				assert.equal(await page.$eval('[data-testid="composer"] [contenteditable=true]', (element) => element.innerText.trim()), "", "composer must be empty after sending");
			}

			await send("QUIZME please");
			await page.waitForSelector('[data-testid="question-dock"]', { visible: true, timeout: 30_000 });
			await delay(700);
			const dockLayout = await phoneLayout();
			assert.deepEqual(dockLayout.problems, [], `${tag} dock: ${JSON.stringify(dockLayout)}`);
			assert.ok(dockLayout.scrollHeight <= dockLayout.vh, `${tag} page scrolls with the dock: ${JSON.stringify(dockLayout)}`);
			await shot(`layout-dock-${tag}`);
			await page.evaluate(() => [...document.querySelectorAll('[data-testid="question-dock"] [role=radio]')].find((element) => element.innerText.includes("Banana")).click());
			await page.click('[data-testid="thinking-field"] textarea, [data-testid="thinking-field"] [contenteditable=true]');
			await page.keyboard.type("Layout dock answer");
			await waitFor("layout answer accepted", async () => {
				await page.evaluate(() => [...document.querySelectorAll('[data-testid="question-dock"] button')].find((element) => /Submit answer/.test(element.innerText))?.click());
				return (await page.$('[data-testid="question-dock"]')) === null;
			}, 15_000);
			await waitText("Quiz answer received.", 30_000);
		}
		await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
		await page.click('header button[aria-label="Menu"]');
		await page.waitForSelector('[data-testid="phone-stats-summary"]', { visible: true });
		assert.match(await page.$eval('[data-testid="phone-stats-summary"]', (element) => element.innerText), /\/ 128k/);
		const items = await page.$$eval("header button, header [data-testid=phone-stats-summary]", (elements) => elements.filter((element) => element.getBoundingClientRect().width > 0).map((element) => Math.round(element.getBoundingClientRect().height)));
		assert.ok(items.length >= 3 && items.every((height) => height >= 44), `menu items ${JSON.stringify(items)}`);
		await page.click('header button[aria-label="Menu"]');
		pass("11b layout: no page scroll, row 2 and dock controls at least 44 px and on screen, long model name truncated, send works through the proxy, summary in the menu", "390x844 and 360x740");
	}

	// Scenario 12: a setup error is fully readable and the second tap shows the notice.
	{
		const configured = await api("PUT", "/api/settings/dictation", { engine: "custom", language: "en", customBaseUrl: "", customModel: "" });
		assert.equal(configured.status, 200, JSON.stringify(configured.json));
		await page.click('[data-testid="dictation-toggle"]');
		const failed = '[data-testid="dictation-toggle"][aria-label^="Dictation failed"]';
		const errorBox = '[data-testid="phone-dictation-error"]';
		await page.waitForSelector(failed, { visible: true, timeout: 20_000 });
		await page.waitForSelector(errorBox, { visible: true, timeout: 5000 });
		const label = await page.$eval(failed, (element) => element.getAttribute("aria-label").replace(/^Dictation failed: /, ""));
		const metrics = await page.$eval(errorBox, (box) => {
			const rect = box.getBoundingClientRect();
			const row = document.querySelector('[data-testid="phone-row"]').getBoundingClientRect();
			return { scrollWidth: box.scrollWidth, clientWidth: box.clientWidth, text: box.innerText, width: rect.width, bottom: rect.bottom, rowTop: row.top, rowHeight: row.height, rowWidth: row.width, lineCount: Math.round(rect.height / parseFloat(getComputedStyle(box).lineHeight)) };
		});
		assert.ok(label.length > 10, `setup error text ${label}`);
		assert.equal(metrics.text, label);
		assert.ok(metrics.scrollWidth <= metrics.clientWidth, `error clipped ${JSON.stringify(metrics)}`);
		assert.ok(metrics.width >= metrics.rowWidth - 17, `error not full width ${JSON.stringify(metrics)}`);
		assert.ok(metrics.bottom <= metrics.rowTop, `error not above the row ${JSON.stringify(metrics)}`);
		assert.ok(metrics.rowHeight <= 48, `error squeezed the row ${JSON.stringify(metrics)}`);
		await shot("dictation-error");
		await page.click(failed);
		await page.waitForSelector('[data-testid="settings-notice"]', { visible: true });
		assert.ok((await page.$eval('[data-testid="settings-notice"]', (element) => element.innerText)).includes("Settings are on your computer"));
		await shot("settings-notice");
		await page.click('[data-testid="settings-close"]');
		await page.waitForSelector('[data-testid="settings-notice"]', { hidden: true });
		pass("12 dictation error: setup error fully visible, notice shown and closed", `"${label}", ${metrics.lineCount} line(s)`);
	}

	// Scenario 13: removal while connected.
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
		pass("13 remove: removal notice shown, identity gone after reload");
	}

	// Scenario 14: console and page errors.
	{
		assert.deepEqual(unexpected, [], `unexpected console or page errors:\n${unexpected.join("\n")}`);
		pass("14 console: no unexpected console or page errors");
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
