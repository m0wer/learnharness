import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { build } from "esbuild";

type Page = {
	evaluate<Arg, Result>(fn: (arg: Arg) => Result | Promise<Result>, arg: Arg): Promise<Result>;
	goto(url: string): Promise<unknown>;
	reload(): Promise<unknown>;
};
type Browser = { newPage(): Promise<Page>; close(): Promise<void> };

const require = createRequire(import.meta.url);
const chromePath =
	process.env.LH_CHROME ?? path.join(os.homedir(), ".cache/puppeteer/chrome/linux-152.0.7977.42/chrome-linux64/chrome");

function puppeteerModule(): string | null {
	for (const name of ["puppeteer", "puppeteer-core"]) {
		try {
			require.resolve(name);
			return name;
		} catch {}
	}
	return null;
}

const puppeteerName = puppeteerModule();
const skip = !puppeteerName
	? "puppeteer is not installed"
	: !fs.existsSync(chromePath)
		? `Chromium not found at ${chromePath} (set LH_CHROME)`
		: false;

type Phone = typeof import("../phone/src/remote/identity.ts") &
	typeof import("../phone/src/remote/pairing.ts") & { protocol: typeof import("../src/remote/protocol.ts") };
declare global {
	interface Window {
		phone: Phone;
	}
}

describe("phone identity in Chromium", { skip }, () => {
	let browser: Browser;
	let page: Page;
	let server: http.Server;
	let url: string;

	before(async () => {
		const root = path.resolve(import.meta.dirname, "..");
		const bundle = await build({
			stdin: {
				contents: [
					'export * from "./phone/src/remote/identity.ts";',
					'export * from "./phone/src/remote/pairing.ts";',
					'export * as protocol from "./src/remote/protocol.ts";',
				].join("\n"),
				resolveDir: root,
				loader: "ts",
			},
			bundle: true,
			format: "iife",
			globalName: "phoneBundle",
			platform: "browser",
			target: "chrome120",
			write: false,
			footer: { js: "window.phone = phoneBundle;" },
		});
		const script = bundle.outputFiles[0]!.text;
		server = http.createServer((request, response) => {
			if (request.url === "/bundle.js") {
				response.writeHead(200, { "content-type": "text/javascript" });
				response.end(script);
				return;
			}
			response.writeHead(200, { "content-type": "text/html" });
			response.end('<!doctype html><title>phone</title><script src="/bundle.js"></script>');
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as { port: number };
		url = `http://127.0.0.1:${port}/`;
		const puppeteer = await import(puppeteerName as string);
		browser = await (puppeteer.default ?? puppeteer).launch({
			executablePath: chromePath,
			headless: true,
			args: ["--no-sandbox", "--disable-gpu"],
		});
		page = await browser.newPage();
		await page.goto(url);
	});

	after(async () => {
		await browser?.close();
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
	});

	it("persists a non-extractable key pair across a reload and can still sign with it", async () => {
		const dbName = `lh-phone-test-${Date.now()}`;
		const saved = await page.evaluate(async (name) => {
			const { indexedDbIdentityStore, protocol } = window.phone;
			const device = await protocol.generateSigningKey(false);
			const hostSpki = new Uint8Array(91).fill(7);
			const spki = await protocol.exportPublicKey(device.publicKey);
			const store = indexedDbIdentityStore(name);
			await store.save({
				relayUrl: "wss://relay.example.com/ws",
				hostSpki,
				room: await protocol.fingerprint(hostSpki),
				device,
				deviceId: await protocol.fingerprint(spki),
				name: "Test phone",
				pairedAt: 123,
			});
			return { deviceId: await protocol.fingerprint(spki) };
		}, dbName);

		await page.reload();

		const loaded = await page.evaluate(async (name) => {
			const { indexedDbIdentityStore, protocol } = window.phone;
			const store = indexedDbIdentityStore(name);
			const identity = await store.load();
			if (!identity) return null;
			const exportable = await crypto.subtle.exportKey("pkcs8", identity.device.privateKey).then(
				() => true,
				() => false,
			);
			const nonce = protocol.randomBytes(32);
			const signature = await protocol.signBrokerProof(identity.device.privateKey, { role: "device", room: identity.room, nonce });
			const verified = await protocol.verifyBrokerProof(await protocol.exportPublicKey(identity.device.publicKey), signature, {
				role: "device",
				room: identity.room,
				nonce,
			});
			const fingerprint = await protocol.fingerprint(await protocol.exportPublicKey(identity.device.publicKey));
			await store.clear();
			return {
				deviceId: identity.deviceId,
				fingerprint,
				name: identity.name,
				relayUrl: identity.relayUrl,
				hostBytes: Array.from(identity.hostSpki.subarray(0, 3)),
				privateExtractable: identity.device.privateKey.extractable,
				exportable,
				verified,
				afterClear: await store.load(),
			};
		}, dbName);

		assert.ok(loaded);
		assert.equal(loaded.deviceId, saved.deviceId);
		assert.equal(loaded.fingerprint, saved.deviceId);
		assert.equal(loaded.name, "Test phone");
		assert.equal(loaded.relayUrl, "wss://relay.example.com/ws");
		assert.deepEqual(loaded.hostBytes, [7, 7, 7]);
		assert.equal(loaded.privateExtractable, false);
		assert.equal(loaded.exportable, false);
		assert.equal(loaded.verified, true);
		assert.equal(loaded.afterClear, null);
	});

	it("starts with no identity in a fresh database", async () => {
		const result = await page.evaluate(() => window.phone.indexedDbIdentityStore(`lh-phone-empty-${Date.now()}`).load(), null);
		assert.equal(result, null);
	});

	it("takePairingFromLocation clears the fragment and keeps path and search", async () => {
		const outcome = await page.evaluate(() => {
			history.replaceState(null, "", "/deep/path?keep=1#pair=lh1.example");
			const bundle = window.phone.takePairingFromLocation();
			return { bundle, hash: location.hash, path: location.pathname, search: location.search, again: window.phone.takePairingFromLocation() };
		}, null);
		assert.deepEqual(outcome, { bundle: "lh1.example", hash: "", path: "/deep/path", search: "?keep=1", again: null });
	});
});
