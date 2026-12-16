import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { build } from "esbuild";
import {
	DeviceHandshaker,
	acceptHandshake,
	createEnroll,
	decodeB64u,
	decodePairing,
	encodeB64u,
	encodePairing,
	exportPublicKey,
	exportSigningKeyJwk,
	fingerprint,
	generateSigningKey,
	importSigningKeyJwk,
	newInviteId,
	randomBytes,
	verifyEnroll,
	verifyEnrolled,
	signEnrolled,
	type AppMessage,
	type Channel,
	type Pairing,
} from "../src/remote/protocol.ts";

type Page = {
	evaluate<Arg, Result>(fn: (arg: Arg) => Result | Promise<Result>, arg: Arg): Promise<Result>;
	goto(url: string): Promise<unknown>;
	addScriptTag(options: { content: string }): Promise<unknown>;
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

type Lh = typeof import("../src/remote/protocol.ts");
declare global {
	interface Window {
		remoteProtocol: Lh;
		remoteState: Record<string, unknown>;
	}
}

describe("protocol interop between Node and Chromium", { skip }, () => {
	let browser: Browser;
	let page: Page;
	let server: http.Server;

	before(async () => {
		const bundle = await build({
			entryPoints: [path.resolve(import.meta.dirname, "../src/remote/protocol.ts")],
			bundle: true,
			format: "iife",
			globalName: "lh",
			platform: "browser",
			target: "chrome120",
			write: false,
		});
		server = http.createServer((_request, response) => {
			response.writeHead(200, { "content-type": "text/html" });
			response.end("<!doctype html><title>lh</title>");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as { port: number };
		const puppeteer = await import(puppeteerName as string);
		browser = await (puppeteer.default ?? puppeteer).launch({
			executablePath: chromePath,
			headless: true,
			args: ["--no-sandbox", "--disable-gpu"],
		});
		page = await browser.newPage();
		await page.goto(`http://127.0.0.1:${port}/`);
		await page.addScriptTag({ content: `${bundle.outputFiles[0]!.text}\nwindow.remoteProtocol = lh; window.remoteState = {};` });
		assert.equal(await page.evaluate(() => window.isSecureContext, null), true);
	});

	after(async () => {
		await browser?.close();
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
	});

	async function exchange(device: Channel | "browser", host: Channel | "browser"): Promise<void> {
		const request: AppMessage = { type: "req", id: 7, method: "POST", path: "/api/chat", headers: { "content-type": "application/json" }, body: encodeB64u(randomBytes(2000)) };
		const response: AppMessage = { type: "res", id: 7, status: 200, headers: { "content-type": "text/event-stream" } };
		const chunk: AppMessage = { type: "data", id: 7, d: encodeB64u(randomBytes(30_000)) };
		const names: AppMessage[] = Array.from({ length: 20 }, (_, i) => ({ type: "name", name: `phone ${i}` }));

		const seal = async (side: Channel | "browser", message: AppMessage) =>
			side === "browser"
				? page.evaluate((m) => (window.remoteState.channel as Channel).seal(m), message)
				: side.seal(message);
		const open = async (side: Channel | "browser", rec: unknown) =>
			side === "browser"
				? page.evaluate((r) => (window.remoteState.channel as Channel).open(r), rec)
				: side.open(rec);

		assert.deepEqual(await open(host, await seal(device, request)), request);
		assert.deepEqual(await open(device, await seal(host, response)), response);
		assert.deepEqual(await open(device, await seal(host, chunk)), chunk);
		const sealed = await Promise.all(names.map((message) => seal(device, message)));
		assert.deepEqual(sealed.map((rec) => rec.c), names.map((_, i) => i + 2));
		for (let i = 0; i < names.length; i++) assert.deepEqual(await open(host, sealed[i]), names[i]);
		assert.deepEqual(await open(device, await seal(host, { type: "pong" })), { type: "pong" });
	}

	it("browser device, Node host: enroll, handshake, records", async () => {
		const host = await generateSigningKey(true);
		const hostSpki = await exportPublicKey(host.publicKey);
		const room = await fingerprint(hostSpki);
		const secret = randomBytes(32);
		const invite = newInviteId();
		const pairingText = encodePairing({ relay: "wss://relay.example.test/ws", host: hostSpki, invite, secret, expires: Date.now() + 60_000 });

		const enrolled = await page.evaluate(async (text) => {
			const lh = window.remoteProtocol;
			const pairing = lh.decodePairing(text);
			const device = await lh.generateSigningKey(false);
			window.remoteState.device = device;
			window.remoteState.pairing = pairing;
			const enroll = await lh.createEnroll(pairing, device);
			window.remoteState.enroll = enroll;
			return { message: enroll.message, deviceId: await lh.fingerprint(enroll.deviceSpki), deviceSpki: lh.encodeB64u(enroll.deviceSpki) };
		}, pairingText);
		const verified = await verifyEnroll(enrolled.message, { room, invite, secret, senderId: enrolled.deviceId });
		assert.equal(verified.deviceId, enrolled.deviceId);
		const ack = await signEnrolled(host.privateKey, { room, invite, deviceSpki: verified.deviceSpki, nonce: verified.nonce });
		await page.evaluate(async (ackMessage) => {
			const lh = window.remoteProtocol;
			const enroll = window.remoteState.enroll as { deviceSpki: Uint8Array; nonce: Uint8Array };
			await lh.verifyEnrolled(window.remoteState.pairing as Pairing, enroll.deviceSpki, enroll.nonce, ackMessage);
		}, ack);

		const hs1 = await page.evaluate(async () => {
			const lh = window.remoteProtocol;
			const handshaker = new lh.DeviceHandshaker({
				device: window.remoteState.device as CryptoKeyPair,
				hostSpki: (window.remoteState.pairing as Pairing).host,
			});
			window.remoteState.handshaker = handshaker;
			return handshaker.start();
		}, null);
		const accepted = await acceptHandshake(hs1, { host, hostSpki, deviceSpki: verified.deviceSpki });
		assert.ok(accepted.channel);
		await page.evaluate(async (hs2) => {
			const handshaker = window.remoteState.handshaker as InstanceType<Lh["DeviceHandshaker"]>;
			window.remoteState.channel = await handshaker.complete(hs2);
		}, accepted.hs2);
		const hostChannel = accepted.channel;
		const deviceFin = await page.evaluate(() => (window.remoteState.channel as Channel).sealFin(), null);
		await hostChannel.open(deviceFin);
		const hostFin = await hostChannel.sealFin();
		await page.evaluate((rec) => (window.remoteState.channel as Channel).open(rec), hostFin);
		assert.equal(await page.evaluate(() => (window.remoteState.channel as Channel).active, null), true);
		await exchange("browser", hostChannel);
	});

	it("Node device, browser host: enroll, handshake, records", async () => {
		const hosted = await page.evaluate(async () => {
			const lh = window.remoteProtocol;
			const host = await lh.generateSigningKey(true);
			const hostSpki = await lh.exportPublicKey(host.publicKey);
			const invite = lh.newInviteId();
			const secret = lh.randomBytes(32);
			window.remoteState.host = host;
			window.remoteState.hostSpki = hostSpki;
			window.remoteState.invite = invite;
			window.remoteState.secret = secret;
			const pairing = { relay: "wss://relay.example.test/ws", host: hostSpki, invite, secret, expires: Date.now() + 60_000 };
			return { pairing: lh.encodePairing(pairing), jwk: await lh.exportSigningKeyJwk(host) };
		}, null);
		const pairing: Pairing = decodePairing(hosted.pairing);
		const restored = await importSigningKeyJwk(hosted.jwk, false);
		assert.deepEqual(await exportPublicKey(restored.publicKey), pairing.host);
		const device = await generateSigningKey(false);
		const enroll = await createEnroll(pairing, device);
		const deviceId = await fingerprint(enroll.deviceSpki);
		const ack = await page.evaluate(
			async ({ message, senderId }) => {
				const lh = window.remoteProtocol;
				const room = await lh.fingerprint(window.remoteState.hostSpki as Uint8Array);
				const verified = await lh.verifyEnroll(message, {
					room,
					invite: window.remoteState.invite as string,
					secret: window.remoteState.secret as Uint8Array,
					senderId,
				});
				window.remoteState.deviceSpki = verified.deviceSpki;
				return lh.signEnrolled((window.remoteState.host as CryptoKeyPair).privateKey, {
					room,
					invite: window.remoteState.invite as string,
					deviceSpki: verified.deviceSpki,
					nonce: verified.nonce,
				});
			},
			{ message: enroll.message, senderId: deviceId },
		);
		await verifyEnrolled(pairing, enroll.deviceSpki, enroll.nonce, ack);

		const handshaker = new DeviceHandshaker({ device, hostSpki: pairing.host });
		const hs2 = await page.evaluate(
			async (hs1) => {
				const lh = window.remoteProtocol;
				const accepted = await lh.acceptHandshake(hs1, {
					host: window.remoteState.host as CryptoKeyPair,
					hostSpki: window.remoteState.hostSpki as Uint8Array,
					deviceSpki: window.remoteState.deviceSpki as Uint8Array,
				});
				window.remoteState.channel = accepted.channel;
				return accepted.hs2;
			},
			await handshaker.start(),
		);
		const deviceChannel = await handshaker.complete(hs2);
		const deviceFin = await deviceChannel.sealFin();
		const hostFin = await page.evaluate(async (rec) => {
			const channel = window.remoteState.channel as Channel;
			await channel.open(rec);
			return channel.sealFin();
		}, deviceFin);
		await deviceChannel.open(hostFin);
		assert.equal(deviceChannel.active, true);
		await exchange(deviceChannel, "browser");
	});

	it("rejects a Node-side record tampered in transit inside the browser", async () => {
		const device = await generateSigningKey(false);
		const deviceSpki = await exportPublicKey(device.publicKey);
		const host = await generateSigningKey(true);
		const hostSpki = await exportPublicKey(host.publicKey);
		const handshaker = new DeviceHandshaker({ device, hostSpki });
		const hs1 = await handshaker.start();
		const hs2 = await page.evaluate(
			async ({ hs1: message, host: jwk, hostSpki: hostB64, deviceSpki: deviceB64 }) => {
				const lh = window.remoteProtocol;
				const pair = await lh.importSigningKeyJwk(jwk, false);
				const accepted = await lh.acceptHandshake(message, {
					host: pair,
					hostSpki: lh.decodeB64u(hostB64),
					deviceSpki: lh.decodeB64u(deviceB64),
				});
				window.remoteState.channel = accepted.channel;
				return accepted.hs2;
			},
			{ hs1, host: await exportSigningKeyJwk(host), hostSpki: encodeB64u(hostSpki), deviceSpki: encodeB64u(deviceSpki) },
		);
		const deviceChannel = await handshaker.complete(hs2);
		const fin = await deviceChannel.sealFin();
		const flipped = { ...fin, d: (fin.d[0] === "A" ? "B" : "A") + fin.d.slice(1) };
		const outcome = await page.evaluate(async (rec) => {
			try {
				await (window.remoteState.channel as Channel).open(rec);
				return "accepted";
			} catch (error) {
				return (error as { code?: string }).code ?? "error";
			}
		}, flipped);
		assert.equal(outcome, "decrypt_failed");
		assert.equal(decodeB64u(fin.d).length > 16, true);
	});
});
