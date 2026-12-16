import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import {
	DeviceHandshaker,
	MAX_DATA_CHUNK_BYTES,
	MAX_DEVICE_FRAME_BYTES,
	MAX_REQUEST_BODY_BYTES,
	MAX_STREAMED_REQUEST_BYTES,
	createEnroll,
	decodeB64u,
	decodePairing,
	encodeB64u,
	exportPublicKey,
	fingerprint,
	generateSigningKey,
	randomBytes,
	signBrokerProof,
	utf8Encode,
	verifyEnrolled,
	type AppMessage,
	type Channel,
	type FinMessage,
	type Pairing,
} from "../src/remote/protocol.ts";
import { createRelay, type Relay, type RelayOptions } from "../relay/server.ts";
import type { ExecuteOptions, RemoteExecutor } from "../src/server/remote/capabilities.ts";
import type { RemoteAccessOptions } from "../src/server/remote/connector.ts";
import { RemoteStore, type RemoteRecord } from "../src/server/remote/store.ts";

const savedDataDir = process.env.LH_DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-remote-connector-data-"));
process.env.LH_DATA_DIR = dataDir;
const { SETTINGS_FILE } = await import("../config.ts");
const { RemoteAccess, RemoteError } = await import("../src/server/remote/connector.ts");
const { executeRemoteRequest } = await import("../src/server/remote/capabilities.ts");

function setRestricted(restricted: boolean): void {
	fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, agent: { fileAccess: { restricted, folders: [] } } }));
}

type Body = Record<string, unknown>;
type Inbound = AppMessage | FinMessage;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class Timeout extends Error {}

class Inbox<T> {
	items: T[] = [];
	waiters: { match: (item: T) => boolean; resolve: (item: T) => void }[] = [];

	push(item: T): void {
		const index = this.waiters.findIndex((waiter) => waiter.match(item));
		const waiter = index >= 0 ? this.waiters.splice(index, 1)[0] : undefined;
		if (waiter) waiter.resolve(item);
		else this.items.push(item);
	}

	next(match: (item: T) => boolean = () => true, ms = 3000): Promise<T> {
		const index = this.items.findIndex(match);
		if (index >= 0) return Promise.resolve(this.items.splice(index, 1)[0] as T);
		return new Promise<T>((resolve, reject) => {
			const waiter = {
				match,
				resolve: (item: T) => {
					clearTimeout(timer);
					resolve(item);
				},
			};
			const timer = setTimeout(() => {
				this.waiters.splice(this.waiters.indexOf(waiter), 1);
				reject(new Timeout("timed out waiting for a message"));
			}, ms);
			this.waiters.push(waiter);
		});
	}

	async none(match: (item: T) => boolean = () => true, ms = 250): Promise<void> {
		try {
			const item = await this.next(match, ms);
			assert.fail(`unexpected message: ${JSON.stringify(item)}`);
		} catch (error) {
			if (!(error instanceof Timeout)) throw error;
		}
	}
}

async function until(check: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await sleep(10);
	}
	assert.fail("condition was not met in time");
}

class PhoneSession {
	phone: Phone;
	channel: Channel;
	inbox = new Inbox<Inbound>();

	constructor(phone: Phone, channel: Channel) {
		this.phone = phone;
		this.channel = channel;
		phone.sessions.set(channel.sid, this);
	}

	receive(rec: Body): void {
		this.channel.open(rec).then(
			(message) => this.inbox.push(message),
			() => {},
		);
	}

	async sendFin(): Promise<void> {
		this.phone.send(await this.channel.sealFin());
	}

	async send(message: AppMessage): Promise<void> {
		this.phone.send(await this.channel.seal(message));
	}

	async sealOnly(message: AppMessage): Promise<Body> {
		return (await this.channel.seal(message)) as unknown as Body;
	}

	established(): Promise<Inbound> {
		return this.inbox.next((message) => message.type === "fin");
	}

	async collect(id: number): Promise<{ res: Extract<AppMessage, { type: "res" }>; data: Uint8Array; end: Extract<AppMessage, { type: "end" }>; chunks: number[] }> {
		const res = (await this.inbox.next((message) => message.type === "res" && message.id === id)) as Extract<AppMessage, { type: "res" }>;
		const parts: Uint8Array[] = [];
		for (;;) {
			const message = await this.inbox.next((entry) => (entry.type === "data" || entry.type === "end") && entry.id === id);
			if (message.type === "end") {
				const data = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
				let offset = 0;
				for (const part of parts) {
					data.set(part, offset);
					offset += part.length;
				}
				return { res, data, end: message, chunks: parts.map((part) => part.length) };
			}
			if (message.type === "data") parts.push(decodeB64u(message.d));
		}
	}
}

class Phone {
	ws: WebSocket;
	keys: CryptoKeyPair;
	spki: Uint8Array;
	id: string;
	frames = new Inbox<Body>();
	bodies = new Inbox<Body>();
	sessions = new Map<string, PhoneSession>();

	private constructor(ws: WebSocket, keys: CryptoKeyPair, spki: Uint8Array, id: string) {
		this.ws = ws;
		this.keys = keys;
		this.spki = spki;
		this.id = id;
	}

	static async open(port: number, room: string, keys?: CryptoKeyPair): Promise<Phone> {
		const pair = keys ?? (await generateSigningKey(false));
		const spki = await exportPublicKey(pair.publicKey);
		const id = await fingerprint(spki);
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		const phone = new Phone(ws, pair, spki, id);
		ws.on("message", (data) => {
			const frame = JSON.parse(data.toString()) as Body;
			if (frame.t === "challenge") {
				void signBrokerProof(pair.privateKey, { role: "device", room, nonce: decodeB64u(frame.nonce as string) }).then((sig) =>
					ws.send(JSON.stringify({ t: "hello", role: "device", room, key: encodeB64u(spki), sig: encodeB64u(sig) })),
				);
			}
			if (frame.t === "msg") {
				const body = JSON.parse(frame.body as string) as Body;
				const session = body.k === "rec" ? phone.sessions.get(body.sid as string) : undefined;
				if (session) session.receive(body);
				else phone.bodies.push(body);
			}
			phone.frames.push(frame);
		});
		ws.on("error", () => {});
		await phone.frames.next((frame) => frame.t === "ready");
		return phone;
	}

	send(body: object): void {
		this.ws.send(JSON.stringify({ t: "msg", body: JSON.stringify(body) }));
	}

	async handshake(hostSpki: Uint8Array): Promise<PhoneSession> {
		const handshaker = new DeviceHandshaker({ device: this.keys, hostSpki });
		const hs1 = await handshaker.start();
		this.send(hs1);
		const hs2 = await this.bodies.next((body) => body.k === "hs2" && body.sid === hs1.sid);
		return new PhoneSession(this, await handshaker.complete(hs2));
	}

	async connect(hostSpki: Uint8Array): Promise<PhoneSession> {
		const session = await this.handshake(hostSpki);
		await session.sendFin();
		await session.established();
		return session;
	}

	close(): void {
		this.ws.terminate();
	}
}

function chunkBytes(size: number, seed: number): Uint8Array {
	return Uint8Array.from({ length: size }, (_, index) => (index * 7 + seed) % 256);
}

const STREAM_SIZES = [40_000, 70_000, 10];

function expectedStream(): Uint8Array {
	const parts = STREAM_SIZES.map((size, index) => chunkBytes(size, index));
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

async function readBody(body: ReadableStream<Uint8Array> | undefined): Promise<Uint8Array> {
	if (!body) throw new Error("no body");
	const reader = body.getReader();
	const parts: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		parts.push(value);
	}
	return Buffer.concat(parts);
}

type Call = { request: import("../src/remote/protocol.ts").ReqMessage; options: ExecuteOptions; aborted: Promise<void> };

const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

after(async () => {
	for (const cleanup of cleanups) await cleanup();
	if (savedDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = savedDataDir;
	fs.rmSync(dataDir, { recursive: true, force: true });
	for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture(options: { access?: Partial<RemoteAccessOptions>; relay?: RelayOptions } = {}) {
	setRestricted(true);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-remote-connector-"));
	dirs.push(dir);
	const file = path.join(dir, "remote-access.json");
	const calls: Call[] = [];
	const uploads: Promise<Uint8Array>[] = [];
	const executor: RemoteExecutor = async (request, executeOptions) => {
		const aborted = new Promise<void>((resolve) => executeOptions.signal.addEventListener("abort", () => resolve(), { once: true }));
		calls.push({ request, options: executeOptions, aborted });
		if (request.path === "/stream") {
			return {
				status: 200,
				contentType: "text/plain",
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						STREAM_SIZES.forEach((size, index) => controller.enqueue(chunkBytes(size, index)));
						controller.close();
					},
				}),
			};
		}
		if (request.path === "/hang") {
			return {
				status: 200,
				contentType: "text/plain",
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array([1, 2, 3]));
						executeOptions.signal.addEventListener("abort", () => {
							try {
								controller.error(new Error("aborted"));
							} catch {
								return;
							}
						});
					},
				}),
			};
		}
		if (request.path === "/upload" || request.path === "/upload-late") {
			if (request.path === "/upload-late") await sleep(100);
			const read = readBody(executeOptions.body);
			uploads.push(read);
			const bytes = await read;
			return { status: 200, contentType: "text/plain", body: new Response(String(bytes.length)).body };
		}
		if (request.path === "/upload-early") {
			uploads.push(readBody(executeOptions.body));
			uploads[uploads.length - 1]?.catch(() => {});
			return { status: 200, contentType: "text/plain", body: new Response("early").body };
		}
		if (request.path === "/upload-held") {
			uploads.push(readBody(executeOptions.body));
			uploads[uploads.length - 1]?.catch(() => {});
			return {
				status: 200,
				contentType: "text/plain",
				body: new ReadableStream<Uint8Array>({
					start(controller) {
						executeOptions.signal.addEventListener("abort", () => {
							try {
								controller.error(new Error("aborted"));
							} catch {
								return;
							}
						});
					},
				}),
			};
		}
		if (request.path === "/fail") throw new Error("boom with a secret detail");
		if (request.path === "/empty") return { status: 204, contentType: null, body: null };
		return { status: 404, contentType: "application/json", body: new Response("{}").body };
	};
	const state = { relay: await createRelay({ port: 0, host: "127.0.0.1", ...options.relay }) };
	const store = new RemoteStore(file);
	await store.create({ enabled: true, relayUrl: `ws://127.0.0.1:${state.relay.port}/ws`, appUrl: "http://localhost:3000/" });
	const access = new RemoteAccess({ store, executor, backoff: { minMs: 20, maxMs: 60 }, ...options.access });
	await access.start();
	await until(async () => (await access.status()).connection === "online");
	const phones: Phone[] = [];
	const fx = {
		state,
		dir,
		file,
		calls,
		uploads,
		store,
		access,
		phones,
		get relay(): Relay {
			return state.relay;
		},
		get hostSpki(): Uint8Array {
			const current = store.current;
			assert.equal(current?.state, "ready");
			return (current as { hostSpki: Uint8Array }).hostSpki;
		},
		get room(): string {
			return (store.current as { room: string }).room;
		},
		record(): RemoteRecord {
			return JSON.parse(fs.readFileSync(file, "utf-8")) as RemoteRecord;
		},
		async phone(keys?: CryptoKeyPair): Promise<Phone> {
			const phone = await Phone.open(state.relay.port, fx.room, keys);
			phones.push(phone);
			return phone;
		},
		async enroll(phone: Phone, tamper?: (pairing: Pairing) => Pairing): Promise<{ reply: Body; pairing: Pairing }> {
			const { link } = await access.createInvite();
			let pairing = decodePairing(link.split("#pair=")[1] ?? "");
			if (tamper) pairing = tamper(pairing);
			const { message, deviceSpki, nonce } = await createEnroll(pairing, phone.keys);
			phone.send(message);
			const reply = await phone.bodies.next((body) => body.k === "enrolled" || body.k === "enroll_failed");
			if (reply.k === "enrolled") await verifyEnrolled(pairing, deviceSpki, nonce, reply);
			return { reply, pairing };
		},
		async pairedPhone(): Promise<Phone> {
			const phone = await fx.phone();
			const { reply } = await fx.enroll(phone);
			assert.equal(reply.k, "enrolled");
			return phone;
		},
		async close(): Promise<void> {
			await access.stop();
			for (const phone of phones) phone.close();
			await state.relay.close();
		},
	};
	cleanups.push(fx.close);
	await until(async () => (await access.status()).connection === "online");
	return fx;
}

async function withFixture(options: Parameters<typeof fixture>[0], run: (fx: Fixture) => Promise<void>): Promise<void> {
	const fx = await fixture(options);
	try {
		await run(fx);
	} finally {
		await fx.close();
	}
}

const req = (id: number, path: string): AppMessage => ({ type: "req", id, method: "GET", path });

describe("remote connector enrollment", () => {
	it("enrolls once, persists the device before replying, and consumes the invite", async () => {
		await withFixture({}, async (fx) => {
			const first = await fx.phone();
			const { reply } = await fx.enroll(first);
			assert.equal(reply.k, "enrolled");
			const record = fx.record();
			assert.equal(record.devices.length, 1);
			assert.equal(record.devices[0]?.id, first.id);
			assert.equal(record.devices[0]?.name, "Phone");
			assert.equal(record.devices[0]?.lastSeenAt, null);
			assert.equal((await fx.access.status()).invite, null);

			const second = await fx.phone();
			const { link } = await fx.access.createInvite();
			const pairing = decodePairing(link.split("#pair=")[1] ?? "");
			const used = await createEnroll(pairing, second.keys);
			second.send(used.message);
			await second.bodies.next((body) => body.k === "enrolled");
			assert.equal(fx.record().devices.length, 2);
			assert.equal((await fx.access.status()).invite, null);
			second.send(used.message);
			assert.equal((await second.bodies.next((body) => body.k === "enroll_failed")).k, "enroll_failed");
			const late = await createEnroll(pairing, first.keys);
			first.send(late.message);
			assert.equal((await first.bodies.next((body) => body.k === "enroll_failed")).k, "enroll_failed");
		});
	});

	it("keeps the invite after a wrong secret", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.phone();
			const { link } = await fx.access.createInvite();
			const pairing = decodePairing(link.split("#pair=")[1] ?? "");
			const wrong = await createEnroll({ ...pairing, secret: randomBytes(32) }, phone.keys);
			phone.send(wrong.message);
			assert.equal((await phone.bodies.next((body) => body.k === "enroll_failed")).k, "enroll_failed");
			assert.notEqual((await fx.access.status()).invite, null);
			assert.equal(fx.record().devices.length, 0);
			const good = await createEnroll(pairing, phone.keys);
			phone.send(good.message);
			const reply = await phone.bodies.next((body) => body.k === "enrolled");
			await verifyEnrolled(pairing, good.deviceSpki, good.nonce, reply);
			assert.equal(fx.record().devices.length, 1);
		});
	});

	it("refuses enrollment without an invite and after the invite expires", async () => {
		await withFixture({ access: { inviteMs: 150 } }, async (fx) => {
			const phone = await fx.phone();
			const { link } = await fx.access.createInvite();
			const pairing = decodePairing(link.split("#pair=")[1] ?? "");
			await sleep(250);
			assert.equal((await fx.access.status()).invite, null);
			const expired = await createEnroll(pairing, phone.keys);
			phone.send(expired.message);
			assert.equal((await phone.bodies.next((body) => body.k === "enroll_failed")).k, "enroll_failed");
			assert.equal(fx.record().devices.length, 0);
		});
	});

	it("stops answering after 10 enrollment attempts per minute", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.phone();
			const { link } = await fx.access.createInvite();
			const pairing = decodePairing(link.split("#pair=")[1] ?? "");
			for (let attempt = 0; attempt < 10; attempt++) {
				const wrong = await createEnroll({ ...pairing, secret: randomBytes(32) }, phone.keys);
				phone.send(wrong.message);
				await phone.bodies.next((body) => body.k === "enroll_failed");
			}
			const good = await createEnroll(pairing, phone.keys);
			phone.send(good.message);
			await phone.bodies.none((body) => body.k === "enrolled" || body.k === "enroll_failed", 300);
			assert.equal(fx.record().devices.length, 0);
			assert.notEqual((await fx.access.status()).invite, null);
		});
	});
});

describe("remote connector sessions", () => {
	it("ignores handshakes from unregistered devices", async () => {
		await withFixture({}, async (fx) => {
			const stranger = await fx.phone();
			const handshaker = new DeviceHandshaker({ device: stranger.keys, hostSpki: fx.hostSpki });
			stranger.send(await handshaker.start());
			await stranger.bodies.none((body) => body.k === "hs2", 300);
		});
	});

	it("round trips a streamed request and passes the desktop origin and secret", async () => {
		const previous = { port: process.env.PORT, secret: process.env.LH_DESKTOP_API_SECRET };
		process.env.PORT = "4321";
		process.env.LH_DESKTOP_API_SECRET = "z".repeat(64);
		try {
			await withFixture({}, async (fx) => {
				const phone = await fx.pairedPhone();
				const session = await phone.connect(fx.hostSpki);
				await session.send({ type: "ping" });
				assert.equal((await session.inbox.next((message) => message.type === "pong")).type, "pong");
				await session.send(req(7, "/stream"));
				const result = await session.collect(7);
				assert.equal(result.res.status, 200);
				assert.deepEqual(result.res.headers, { "content-type": "text/plain" });
				assert.deepEqual(result.data, expectedStream());
				assert.ok(result.chunks.every((size) => size <= MAX_DATA_CHUNK_BYTES));
				assert.deepEqual(result.chunks, [32768, 7232, 32768, 32768, 4464, 10]);
				assert.equal(result.end.error, undefined);
				const call = fx.calls[0];
				assert.equal(call?.request.path, "/stream");
				assert.equal(call?.options.origin, "http://127.0.0.1:4321");
				assert.equal(call?.options.secret, "z".repeat(64));
				await session.send(req(8, "/empty"));
				const empty = await session.collect(8);
				assert.deepEqual(empty.res.headers, {});
				assert.equal(empty.res.status, 204);
				assert.equal(empty.data.length, 0);
				await until(() => fx.record().devices[0]?.lastSeenAt !== null);
			});
		} finally {
			for (const [key, value] of [["PORT", previous.port], ["LH_DESKTOP_API_SECRET", previous.secret]] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("pauses requests while file access is unrestricted and resumes without a restart", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			setRestricted(false);
			assert.equal((await fx.access.status()).fileAccess, "unrestricted");
			await session.send(req(1, "/stream"));
			const paused = await session.collect(1);
			assert.equal(paused.res.status, 403);
			assert.deepEqual(paused.res.headers, { "content-type": "application/json" });
			assert.deepEqual(JSON.parse(new TextDecoder().decode(paused.data)), {
				error: "Phone access is paused until file access is restricted on the computer.",
			});
			assert.equal(paused.end.error, undefined);
			assert.equal(fx.calls.length, 0);
			await session.send({ type: "ping" });
			await session.inbox.next((message) => message.type === "pong");
			assert.equal((await fx.access.status()).connection, "online");
			fs.writeFileSync(SETTINGS_FILE, "{broken");
			await session.send(req(2, "/stream"));
			assert.equal((await session.collect(2)).res.status, 403);
			assert.equal(fx.calls.length, 0);
			setRestricted(true);
			await session.send(req(3, "/stream"));
			const resumed = await session.collect(3);
			assert.equal(resumed.res.status, 200);
			assert.deepEqual(resumed.data, expectedStream());
			assert.equal(fx.calls.length, 1);
		});
	});

	it("reports executor failures with a generic end error", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(req(1, "/fail"));
			const end = (await session.inbox.next((message) => message.type === "end" && message.id === 1)) as Extract<AppMessage, { type: "end" }>;
			assert.equal(end.error, "Request failed.");
		});
	});

	it("aborts a request on cancel and stops sending for it", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(req(1, "/hang"));
			await session.inbox.next((message) => message.type === "data" && message.id === 1);
			await session.send({ type: "cancel", id: 1 });
			await fx.calls[0]?.aborted;
			await session.inbox.none((message) => message.type === "end" || message.type === "data", 250);
			await session.send({ type: "ping" });
			await session.inbox.next((message) => message.type === "pong");
		});
	});

	it("refuses the ninth concurrent request with 429", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			for (let id = 1; id <= 8; id++) await session.send(req(id, "/hang"));
			await until(() => fx.calls.length === 8);
			await session.send(req(9, "/hang"));
			const res = (await session.inbox.next((message) => message.type === "res" && message.id === 9)) as Extract<AppMessage, { type: "res" }>;
			assert.equal(res.status, 429);
			await session.inbox.next((message) => message.type === "end" && message.id === 9);
			assert.equal(fx.calls.length, 8);
			await session.send({ type: "cancel", id: 1 });
			await fx.calls[0]?.aborted;
			await session.send(req(10, "/hang"));
			await until(() => fx.calls.length === 9);
		});
	});

	it("revocation notifies the device, aborts requests, and ignores later handshakes", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			await session.send(req(1, "/hang"));
			await session.inbox.next((message) => message.type === "data");
			const status = await fx.access.revokeDevice(phone.id);
			assert.deepEqual(status.devices, []);
			await session.inbox.next((message) => message.type === "revoked");
			await fx.calls[0]?.aborted;
			assert.deepEqual(fx.record().devices, []);
			await session.send({ type: "ping" }).catch(() => {});
			await session.inbox.none((message) => message.type === "pong", 250);
			const handshaker = new DeviceHandshaker({ device: phone.keys, hostSpki: fx.hostSpki });
			phone.send(await handshaker.start());
			await phone.bodies.none((body) => body.k === "hs2", 300);
			await assert.rejects(fx.access.revokeDevice(phone.id), (error: unknown) => error instanceof RemoteError && error.status === 404);
		});
	});

	it("revokes a session whose device was removed from the store before a request", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			await fx.store.removeDevice(phone.id);
			await session.send(req(1, "/stream"));
			await session.inbox.next((message) => message.type === "revoked");
			assert.equal(fx.calls.length, 0);
		});
	});

	it("replaces a session only after the new handshake finishes", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const first = await phone.connect(fx.hostSpki);
			await first.send(req(1, "/hang"));
			await first.inbox.next((message) => message.type === "data");
			const second = await phone.handshake(fx.hostSpki);
			await first.send({ type: "ping" });
			await first.inbox.next((message) => message.type === "pong");
			assert.equal(fx.calls[0]?.options.signal.aborted, false);
			await second.sendFin();
			await second.established();
			await fx.calls[0]?.aborted;
			await first.send({ type: "ping" }).catch(() => {});
			await first.inbox.none((message) => message.type === "pong", 250);
			await second.send({ type: "ping" });
			await second.inbox.next((message) => message.type === "pong");
			assert.equal((await fx.access.status()).devices[0]?.online, true);
		});
	});

	it("keeps one pending handshake per device and the newest wins", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const older = await phone.handshake(fx.hostSpki);
			const newer = await phone.handshake(fx.hostSpki);
			await older.sendFin();
			await older.inbox.none((message) => message.type === "fin", 250);
			await newer.sendFin();
			await newer.established();
		});
	});

	it("caps pending handshakes at 16", async () => {
		await withFixture({ relay: { maxDevicesPerRoom: 40 } }, async (fx) => {
			const phones: Phone[] = [];
			for (let index = 0; index < 17; index++) {
				const keys = await generateSigningKey(false);
				const spki = await exportPublicKey(keys.publicKey);
				await fx.store.addDevice(spki, await fingerprint(spki), Date.now());
				phones.push(await fx.phone(keys));
			}
			const attempts = await Promise.all(
				phones.map(async (phone) => {
					const handshaker = new DeviceHandshaker({ device: phone.keys, hostSpki: fx.hostSpki });
					const hs1 = await handshaker.start();
					phone.send(hs1);
					return phone.bodies
						.next((body) => body.k === "hs2" && body.sid === hs1.sid, 1500)
						.then(
							() => true,
							() => false,
						);
				}),
			);
			assert.equal(attempts.filter(Boolean).length, 16);
		});
	});

	it("drops handshakes that do not finish in time", async () => {
		await withFixture({ access: { handshakeMs: 150 } }, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.handshake(fx.hostSpki);
			await sleep(300);
			await session.sendFin();
			await session.inbox.none((message) => message.type === "fin", 250);
		});
	});

	it("rejects records for a session owned by another device", async () => {
		await withFixture({}, async (fx) => {
			const owner = await fx.pairedPhone();
			const other = await fx.pairedPhone();
			const session = await owner.connect(fx.hostSpki);
			const record = await session.sealOnly({ type: "ping" });
			other.send(record);
			await session.inbox.none((message) => message.type === "pong", 250);
			owner.send(record);
			await session.inbox.next((message) => message.type === "pong");
			await session.inbox.none((message) => message.type === "pong", 150);
		});
	});

	it("closes a session on an out of order or forged record", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			const record = await session.sealOnly({ type: "ping" });
			phone.send({ ...record, c: 5 });
			await sleep(100);
			phone.send(record);
			await session.inbox.none((message) => message.type === "pong", 250);
			assert.equal((await fx.access.status()).devices[0]?.online, false);
		});
	});

	it("closes sessions when the relay reports the device left", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			await session.send(req(1, "/hang"));
			await session.inbox.next((message) => message.type === "data");
			assert.equal((await fx.access.status()).devices[0]?.online, true);
			phone.close();
			await fx.calls[0]?.aborted;
			await until(async () => (await fx.access.status()).devices[0]?.online === false);
		});
	});

	it("closes idle sessions and keeps busy ones", async () => {
		await withFixture({ access: { idleMs: 300 } }, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(req(1, "/hang"));
			for (let index = 0; index < 4; index++) {
				await sleep(100);
				await session.send({ type: "ping" });
				await session.inbox.next((message) => message.type === "pong");
			}
			assert.equal((await fx.access.status()).devices[0]?.online, true);
			await fx.calls[0]?.aborted;
		});
	});

	it("closes idle sessions after the idle period", async () => {
		await withFixture({ access: { idleMs: 200 } }, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(req(1, "/hang"));
			await session.inbox.next((message) => message.type === "data");
			await fx.calls[0]?.aborted;
			assert.equal((await fx.access.status()).devices[0]?.online, false);
			await session.send({ type: "ping" }).catch(() => {});
			await session.inbox.none((message) => message.type === "pong", 250);
		});
	});

	it("updates the device name from the phone and ignores blank names", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send({ type: "name", name: "  Study tablet " });
			await until(() => fx.record().devices[0]?.name === "Study tablet");
			await session.send({ type: "name", name: "   " });
			await session.send({ type: "ping" });
			await session.inbox.next((message) => message.type === "pong");
			assert.equal(fx.record().devices[0]?.name, "Study tablet");
			assert.equal((await fx.access.renameDevice(fx.record().devices[0]?.id ?? "", "Desk")).devices[0]?.name, "Desk");
			await assert.rejects(fx.access.renameDevice("missing", "x"), (error: unknown) => error instanceof RemoteError && error.status === 404);
			await assert.rejects(fx.access.renameDevice(fx.record().devices[0]?.id ?? "", ""), (error: unknown) => error instanceof RemoteError && error.status === 400);
		});
	});

	it("writes lastSeenAt at most once per interval", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			await phone.connect(fx.hostSpki);
			await until(() => fx.record().devices[0]?.lastSeenAt !== null);
			const first = fx.record().devices[0]?.lastSeenAt;
			await sleep(30);
			await phone.connect(fx.hostSpki);
			await sleep(100);
			assert.equal(fx.record().devices[0]?.lastSeenAt, first);
		});
	});
});

const streamReq = (id: number, path: string, method: "POST" | "PUT" = "POST"): AppMessage => ({ type: "req", id, method, path, stream: true });
const dataMessage = (id: number, bytes: Uint8Array): AppMessage => ({ type: "data", id, d: encodeB64u(bytes) });
const unlimited = { relay: { deviceMessagesPerMinute: 1_000_000, hostMessagesPerMinute: 1_000_000 } };

describe("remote connector streamed request bodies", () => {
	it("hands the executor exactly the uploaded bytes in order", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			const parts = [chunkBytes(MAX_REQUEST_BODY_BYTES, 1), chunkBytes(5, 2), new Uint8Array(0), chunkBytes(MAX_REQUEST_BODY_BYTES, 3)];
			await session.send(streamReq(1, "/upload", "PUT"));
			for (const part of parts) await session.send(dataMessage(1, part));
			await session.send({ type: "end", id: 1 });
			const result = await session.collect(1);
			const expected = Buffer.concat(parts);
			assert.equal(new TextDecoder().decode(result.data), String(expected.length));
			assert.deepEqual(await fx.uploads[0], expected);
			assert.equal(fx.calls[0]?.request.stream, true);
			assert.equal(fx.calls[0]?.request.method, "PUT");
			assert.equal(fx.calls[0]?.request.body, undefined);
		});
	});

	it("queues bytes that arrive before the executor starts reading", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(streamReq(1, "/upload-late"));
			await session.send(dataMessage(1, chunkBytes(1000, 4)));
			await session.send(dataMessage(1, chunkBytes(2000, 5)));
			await session.send({ type: "end", id: 1 });
			const result = await session.collect(1);
			assert.equal(new TextDecoder().decode(result.data), "3000");
			assert.deepEqual(await fx.uploads[0], Buffer.concat([chunkBytes(1000, 4), chunkBytes(2000, 5)]));
		});
	});

	it("does not give a plain request a body stream", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(req(1, "/stream"));
			await session.collect(1);
			assert.equal(fx.calls[0]?.options.body, undefined);
		});
	});

	it("cancels an unread body when the executor finishes and ignores later frames", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(streamReq(1, "/upload-early"));
			await session.send(dataMessage(1, chunkBytes(100, 6)));
			const result = await session.collect(1);
			assert.equal(new TextDecoder().decode(result.data), "early");
			assert.equal(result.end.error, undefined);
			await assert.rejects(fx.uploads[0] as Promise<Uint8Array>);
			await session.send(dataMessage(1, chunkBytes(100, 7)));
			await session.send({ type: "end", id: 1 });
			await session.send({ type: "ping" });
			await session.inbox.next((message) => message.type === "pong");
			assert.equal((await fx.access.status()).devices[0]?.online, true);
		});
	});

	it("ignores data and end for unknown and non-streamed ids", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(dataMessage(99, chunkBytes(10, 1)));
			await session.send({ type: "end", id: 99 });
			await session.send(req(1, "/hang"));
			await session.inbox.next((message) => message.type === "data" && message.id === 1);
			await session.send(dataMessage(1, chunkBytes(10, 1)));
			await session.send({ type: "end", id: 1 });
			await session.send({ type: "ping" });
			await session.inbox.next((message) => message.type === "pong");
			await session.inbox.none((message) => message.type === "end", 150);
			assert.equal((await fx.access.status()).devices[0]?.online, true);
		});
	});

	it("closes the session on data after the stream's end", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			await session.send(streamReq(1, "/upload-held"));
			await session.send(dataMessage(1, chunkBytes(10, 1)));
			await session.send({ type: "end", id: 1 });
			await session.inbox.next((message) => message.type === "res" && message.id === 1);
			await session.send(dataMessage(1, chunkBytes(10, 2)));
			await until(async () => (await fx.access.status()).devices[0]?.online === false);
			await fx.calls[0]?.aborted;
		});
	});

	it("errors the body and aborts the request on cancel", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(streamReq(1, "/upload"));
			await session.send(dataMessage(1, chunkBytes(100, 1)));
			await until(() => fx.calls.length === 1);
			await session.send({ type: "cancel", id: 1 });
			await fx.calls[0]?.aborted;
			await assert.rejects(fx.uploads[0] as Promise<Uint8Array>);
			await session.send({ type: "ping" });
			await session.inbox.next((message) => message.type === "pong");
		});
	});

	it("errors the body when the session closes", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			await session.send(streamReq(1, "/upload"));
			await session.send(dataMessage(1, chunkBytes(100, 1)));
			await until(() => fx.calls.length === 1);
			phone.close();
			await fx.calls[0]?.aborted;
			await assert.rejects(fx.uploads[0] as Promise<Uint8Array>);
		});
	});

	it("answers 413 when an upload passes the cap before any response", async () => {
		await withFixture(unlimited, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			await session.send(streamReq(1, "/upload"));
			const chunk = new Uint8Array(MAX_REQUEST_BODY_BYTES);
			const chunks = Math.floor(MAX_STREAMED_REQUEST_BYTES / chunk.length);
			const tail = MAX_STREAMED_REQUEST_BYTES - chunks * chunk.length;
			for (let index = 0; index < chunks; index++) {
				await session.send(dataMessage(1, chunk));
				if (index % 20 === 0) await sleep(2);
			}
			await session.send(dataMessage(1, new Uint8Array(tail)));
			await session.inbox.none((message) => message.type === "res", 100);
			await session.send(dataMessage(1, new Uint8Array(1)));
			const result = await session.collect(1);
			assert.equal(result.res.status, 413);
			assert.deepEqual(JSON.parse(new TextDecoder().decode(result.data)), { error: "Request body is too large." });
			assert.equal(result.end.error, undefined);
			await fx.calls[0]?.aborted;
			await assert.rejects(fx.uploads[0] as Promise<Uint8Array>);
			await session.send(dataMessage(1, new Uint8Array(1)));
			await session.send({ type: "ping" });
			await session.inbox.next((message) => message.type === "pong");
		});
	});

	it("ends with an error when an upload passes the cap after a response", async () => {
		await withFixture(unlimited, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(streamReq(1, "/upload-held"));
			await session.inbox.next((message) => message.type === "res" && message.id === 1);
			const chunk = new Uint8Array(MAX_REQUEST_BODY_BYTES);
			const total = Math.ceil((MAX_STREAMED_REQUEST_BYTES + 1) / chunk.length);
			for (let index = 0; index < total; index++) {
				await session.send(dataMessage(1, chunk));
				if (index % 20 === 0) await sleep(2);
			}
			const end = (await session.inbox.next((message) => message.type === "end" && message.id === 1)) as Extract<AppMessage, { type: "end" }>;
			assert.equal(end.error, "Request body is too large.");
			await fx.calls[0]?.aborted;
			await assert.rejects(fx.uploads[0] as Promise<Uint8Array>);
		});
	});
});

describe("remote connector phone uploads", () => {
	const uploadRoot = () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-remote-connector-uploads-"));
		dirs.push(dir);
		return { dir, root: path.join(dir, "phone-uploads") };
	};
	const uploadFixture = (root: string, home: string, options: Parameters<typeof fixture>[0] = {}) =>
		fixture({ ...options, access: { executor: (request, executeOptions) => executeRemoteRequest(request, { ...executeOptions, uploads: { root, home } }) } });
	const uploadReq = (id: number, name: string): AppMessage => ({ type: "req", id, method: "POST", path: `/api/phone/uploads?name=${encodeB64u(utf8Encode(name))}`, stream: true });
	const leftovers = (root: string) => (fs.existsSync(root) ? fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()) : []);

	it("stores a file uploaded by the phone and reports it in the probe", async () => {
		const { dir, root } = uploadRoot();
		const fx = await uploadFixture(root, dir);
		try {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			const parts = [chunkBytes(MAX_REQUEST_BODY_BYTES, 1), chunkBytes(5, 2), chunkBytes(MAX_REQUEST_BODY_BYTES, 3)];
			await session.send(uploadReq(1, "Slides 1.pdf"));
			for (const part of parts) await session.send(dataMessage(1, part));
			await session.send({ type: "end", id: 1 });
			const result = await session.collect(1);
			assert.equal(result.res.status, 201);
			const body = JSON.parse(new TextDecoder().decode(result.data)) as { path: string; name: string; size: number };
			const expected = Buffer.concat(parts);
			assert.equal(body.name, "Slides 1.pdf");
			assert.equal(body.size, expected.length);
			assert.match(body.path, /^~\/phone-uploads\/\d{8}-\d{6}-[0-9a-f]{8}\/Slides 1\.pdf$/);
			assert.deepEqual(fs.readFileSync(path.join(dir, body.path.slice(2))), expected);
			await session.send({ type: "req", id: 2, method: "GET", path: "/api/phone/uploads" });
			const probe = JSON.parse(new TextDecoder().decode((await session.collect(2)).data));
			assert.deepEqual(probe, { maxFileBytes: MAX_STREAMED_REQUEST_BYTES, maxTotalBytes: 1024 ** 3, maxFiles: 1000, usedBytes: expected.length, fileCount: 1 });
		} finally {
			await fx.close();
		}
	});

	it("answers 413 past the stream cap and leaves nothing behind", async () => {
		const { dir, root } = uploadRoot();
		const fx = await uploadFixture(root, dir, unlimited);
		try {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(uploadReq(1, "huge.bin"));
			const chunk = new Uint8Array(MAX_REQUEST_BODY_BYTES);
			const chunks = Math.floor(MAX_STREAMED_REQUEST_BYTES / chunk.length);
			const tail = MAX_STREAMED_REQUEST_BYTES - chunks * chunk.length;
			for (let index = 0; index < chunks; index++) {
				await session.send(dataMessage(1, chunk));
				if (index % 20 === 0) await sleep(2);
			}
			await session.send(dataMessage(1, new Uint8Array(tail)));
			await session.send(dataMessage(1, new Uint8Array(1)));
			const result = await session.collect(1);
			assert.equal(result.res.status, 413);
			await until(() => fs.existsSync(root) && fs.readdirSync(root).length === 0);
			assert.deepEqual(leftovers(root), []);
		} finally {
			await fx.close();
		}
	});

	it("removes the partial file when the phone cancels or the session closes", async () => {
		const { dir, root } = uploadRoot();
		const fx = await uploadFixture(root, dir);
		try {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			await session.send(uploadReq(1, "cancelled.bin"));
			await session.send(dataMessage(1, chunkBytes(100, 1)));
			await until(() => leftovers(root).length === 1);
			await session.send({ type: "cancel", id: 1 });
			await until(() => fs.readdirSync(root).length === 0);
			await session.send(uploadReq(2, "dropped.bin"));
			await session.send(dataMessage(2, chunkBytes(100, 1)));
			await until(() => leftovers(root).length === 1);
			phone.close();
			await until(() => fs.readdirSync(root).length === 0);
			assert.deepEqual(leftovers(root), []);
		} finally {
			await fx.close();
		}
	});
});

describe("remote connector lifecycle", () => {
	it("reset revokes sessions, deletes the file, and disconnects", async () => {
		await withFixture({}, async (fx) => {
			const session = await (await fx.pairedPhone()).connect(fx.hostSpki);
			await session.send(req(1, "/hang"));
			await session.inbox.next((message) => message.type === "data");
			const status = await fx.access.reset();
			assert.equal(status.state, "absent");
			assert.equal(fs.existsSync(fx.file), false);
			await session.inbox.next((message) => message.type === "revoked");
			await fx.calls[0]?.aborted;
		});
	});

	it("disabling closes sessions without unpairing, and enabling reconnects", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			await fx.access.createInvite();
			const record = fx.record();
			const off = await fx.access.configure({ enabled: false, relayUrl: record.relayUrl, appUrl: record.appUrl });
			assert.equal(off.connection, "off");
			assert.equal(off.invite, null);
			assert.equal(off.devices.length, 1);
			await session.inbox.none((message) => message.type === "revoked", 250);
			await assert.rejects(fx.access.createInvite(), (error: unknown) => error instanceof RemoteError && error.status === 409);
			await fx.access.configure({ enabled: true, relayUrl: record.relayUrl, appUrl: record.appUrl });
			await until(async () => (await fx.access.status()).connection === "online");
			const revived = await (await fx.phone(phone.keys)).connect(fx.hostSpki);
			await revived.send({ type: "ping" });
			await revived.inbox.next((message) => message.type === "pong");
		});
	});

	it("reconnects when the relay restarts", async () => {
		await withFixture({}, async (fx) => {
			const phone = await fx.pairedPhone();
			const session = await phone.connect(fx.hostSpki);
			await session.send(req(1, "/hang"));
			await session.inbox.next((message) => message.type === "data");
			const { port } = fx.relay;
			await fx.relay.close();
			await until(async () => (await fx.access.status()).connection === "error");
			await fx.calls[0]?.aborted;
			const status = await fx.access.status();
			assert.ok(status.connectionError && status.connectionError.length < 100);
			assert.equal(status.devices[0]?.online, false);
			fx.state.relay = await createRelay({ port, host: "127.0.0.1" });
			await until(async () => (await fx.access.status()).connection === "online", 5000);
			const again = await (await fx.phone(phone.keys)).connect(fx.hostSpki);
			await again.send({ type: "ping" });
			await again.inbox.next((message) => message.type === "pong");
		});
	});
});

describe("remote connector inbound frame bound", () => {
	async function scenario(frameBytes: number): Promise<{ closeCode: number | null; connections: number }> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-remote-fake-"));
		dirs.push(dir);
		const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws" });
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const port = (server.address() as { port: number }).port;
		let connections = 0;
		let closeCode: number | null = null;
		server.on("connection", (socket) => {
			connections++;
			const first = connections === 1;
			socket.on("error", () => {});
			socket.send(JSON.stringify({ t: "challenge", nonce: encodeB64u(randomBytes(32)) }));
			socket.once("message", () => {
				socket.send(JSON.stringify({ t: "ready", id: "x" }));
				if (!first) return;
				const base = JSON.stringify({ t: "msg", from: "x", body: "" });
				socket.send(JSON.stringify({ t: "msg", from: "x", body: "a".repeat(frameBytes - base.length) }));
			});
			if (first) socket.on("close", (code) => (closeCode = code));
		});
		const store = new RemoteStore(path.join(dir, "remote-access.json"));
		await store.create({ enabled: true, relayUrl: `ws://127.0.0.1:${port}/ws`, appUrl: "http://localhost:3000/" });
		const access = new RemoteAccess({ store, backoff: { minMs: 20, maxMs: 40 } });
		await access.start();
		await sleep(500);
		await access.stop();
		for (const client of server.clients) client.terminate();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		return { closeCode, connections };
	}

	it("accepts a frame at the bound and closes the connection above it", async () => {
		const bound = MAX_DEVICE_FRAME_BYTES + 128;
		const atBound = await scenario(bound);
		assert.equal(atBound.connections, 1);
		assert.equal(atBound.closeCode, null);
		const above = await scenario(bound + 1);
		assert.equal(above.closeCode, 1009);
		assert.ok(above.connections >= 2);
	});
});
