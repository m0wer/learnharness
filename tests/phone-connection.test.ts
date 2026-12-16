import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it, mock } from "node:test";
import WebSocket from "ws";
import { PhoneConnection, type ConnectionStatus, type PhoneConnectionOptions } from "../phone/src/remote/connection.ts";
import { memoryIdentityStore, type PhoneIdentity } from "../phone/src/remote/identity.ts";
import { PairingError, pairDevice, takePairingFromLocation, type PairingErrorCode } from "../phone/src/remote/pairing.ts";
import {
	API_COMPAT,
	MAX_REQUEST_BODY_BYTES,
	MAX_STREAMED_REQUEST_BYTES,
	PROTOCOL,
	decodeB64u,
	decodePairing,
	encodeB64u,
	encodePairing,
	encodeTranscript,
	exportPublicKey,
	fingerprint,
	generateSigningKey,
	randomBytes,
	signBrokerProof,
} from "../src/remote/protocol.ts";
import { createRelay, type Relay, type RelayOptions } from "../relay/server.ts";
import type { RemoteExecutor } from "../src/server/remote/capabilities.ts";
import { RemoteStore, type RemoteRecord } from "../src/server/remote/store.ts";

const savedDataDir = process.env.LH_DATA_DIR;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-phone-connection-data-"));
process.env.LH_DATA_DIR = dataDir;
const { SETTINGS_FILE } = await import("../config.ts");
const { RemoteAccess } = await import("../src/server/remote/connector.ts");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check()) return;
		await sleep(10);
	}
	assert.fail("condition was not met in time");
}

function setRestricted(restricted: boolean): void {
	fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, agent: { fileAccess: { restricted, folders: [] } } }));
}

function reach(connection: PhoneConnection, status: ConnectionStatus, ms = 5000): Promise<void> {
	if (connection.state.status === status) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			off();
			reject(new Error(`still ${connection.state.status}, expected ${status}`));
		}, ms);
		const off = connection.onState((state) => {
			if (state.status !== status) return;
			clearTimeout(timer);
			off();
			resolve();
		});
	});
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<{ bytes: Uint8Array; chunks: number }> {
	const reader = stream.getReader();
	const parts: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		parts.push(value);
	}
	const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		bytes.set(part, offset);
		offset += part.length;
	}
	return { bytes, chunks: parts.length };
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function chunkBytes(size: number, seed: number): Uint8Array {
	return Uint8Array.from({ length: size }, (_, index) => (index * 7 + seed) % 256);
}

const STREAM_SIZES = [40_000, 70_000, 10];

type Call = { request: Parameters<RemoteExecutor>[0]; aborted: Promise<void> };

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

async function fixture(options: { inviteMs?: number; relay?: RelayOptions } = {}) {
	setRestricted(true);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-phone-connection-"));
	dirs.push(dir);
	const file = path.join(dir, "remote-access.json");
	const calls: Call[] = [];
	const uploads: Uint8Array[] = [];
	const progress = { bytes: 0 };
	const executor: RemoteExecutor = async (request, executeOptions) => {
		const aborted = new Promise<void>((resolve) => executeOptions.signal.addEventListener("abort", () => resolve(), { once: true }));
		calls.push({ request, aborted });
		if (request.path === "/stream") {
			return {
				status: 200,
				contentType: "text/plain",
				body: new ReadableStream<Uint8Array>({
					async start(controller) {
						for (const [index, size] of STREAM_SIZES.entries()) {
							controller.enqueue(chunkBytes(size, index));
							await sleep(5);
						}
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
		if (request.path === "/stall") {
			await new Promise((_, reject) => executeOptions.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
		}
		if (request.path === "/upload") {
			const reader = executeOptions.body?.getReader();
			if (!reader) throw new Error("no body");
			const parts: Uint8Array[] = [];
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				parts.push(value);
				progress.bytes += value.length;
			}
			const bytes = Buffer.concat(parts);
			uploads.push(new Uint8Array(bytes));
			return { status: 200, contentType: "text/plain", body: new Response(String(bytes.length)).body };
		}
		if (request.path === "/upload-early") return { status: 200, contentType: "text/plain", body: new Response("early").body };
		if (request.path === "/echo") return { status: 200, contentType: "application/octet-stream", body: new Response(decodeB64u(request.body ?? "")).body };
		if (request.path === "/ok") return { status: 200, contentType: "application/json", body: new Response('{"ok":true}').body };
		return { status: 404, contentType: "application/json", body: new Response("{}").body };
	};
	const state = { relay: await createRelay({ port: 0, host: "127.0.0.1", ...options.relay }) };
	const store = new RemoteStore(file);
	await store.create({ enabled: true, relayUrl: `ws://127.0.0.1:${state.relay.port}/ws`, appUrl: "http://localhost:3000/" });
	const access = new RemoteAccess({ store, executor, backoff: { minMs: 20, maxMs: 60 }, inviteMs: options.inviteMs });
	await access.start();
	const connections: PhoneConnection[] = [];
	const fx = {
		state,
		calls,
		uploads,
		progress,
		access,
		connections,
		get relay(): Relay {
			return state.relay;
		},
		record(): RemoteRecord {
			return JSON.parse(fs.readFileSync(file, "utf-8")) as RemoteRecord;
		},
		async bundle(): Promise<string> {
			const { link } = await access.createInvite();
			return link.split("#pair=")[1] ?? "";
		},
		async pair(name = "My phone") {
			const store = memoryIdentityStore();
			const identity = await pairDevice(await fx.bundle(), name, { store });
			return { identity, store };
		},
		async connect(name?: string, extra: PhoneConnectionOptions = {}) {
			const { identity, store } = await fx.pair(name);
			const connection = new PhoneConnection(identity, { store, ...extra });
			connections.push(connection);
			connection.start();
			await reach(connection, "online");
			return { connection, identity, store };
		},
		async restartRelay(): Promise<void> {
			const { port } = state.relay;
			await state.relay.close();
			state.relay = await createRelay({ port, host: "127.0.0.1" });
		},
		async close(): Promise<void> {
			for (const connection of connections) connection.stop();
			await access.stop();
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

async function pairingFails(promise: Promise<unknown>, code: PairingErrorCode): Promise<void> {
	await assert.rejects(promise, (error: unknown) => error instanceof PairingError && error.code === code);
}

describe("phone pairing", () => {
	it("enrolls, pins the host key, and saves a non-extractable identity", async () => {
		await withFixture({}, async (fx) => {
			const { identity, store } = await fx.pair("Ana's phone");
			assert.equal(identity.name, "Ana's phone");
			assert.equal(identity.relayUrl, `ws://127.0.0.1:${fx.relay.port}/ws`);
			assert.equal(identity.room, await fingerprint(identity.hostSpki));
			assert.equal(identity.deviceId, await fingerprint(await exportPublicKey(identity.device.publicKey)));
			assert.equal(identity.device.privateKey.extractable, false);
			assert.equal(await store.load(), identity);
			const devices = fx.record().devices;
			assert.equal(devices.length, 1);
			assert.equal(devices[0]?.id, identity.deviceId);
		});
	});

	it("rejects malformed bundles as invalid and old bundles as expired", async () => {
		await withFixture({ inviteMs: 30 }, async (fx) => {
			await pairingFails(pairDevice("not-a-bundle", "x", { store: memoryIdentityStore() }), "invalid");
			const bundle = await fx.bundle();
			await sleep(60);
			await pairingFails(pairDevice(bundle, "x", { store: memoryIdentityStore() }), "expired");
			assert.equal(fx.record().devices.length, 0);
		});
	});

	it("reports a host rejection for a wrong secret or a cancelled invite and saves nothing", async () => {
		await withFixture({}, async (fx) => {
			const store = memoryIdentityStore();
			const pairing = decodePairing(await fx.bundle());
			const wrong = encodePairing({ ...pairing, secret: randomBytes(32) });
			await pairingFails(pairDevice(wrong, "x", { store }), "rejected");
			const cancelled = await fx.bundle();
			await fx.access.cancelInvite();
			await pairingFails(pairDevice(cancelled, "x", { store }), "rejected");
			assert.equal(await store.load(), null);
			assert.equal(fx.record().devices.length, 0);
		});
	});

	it("reports an offline computer", async () => {
		await withFixture({}, async (fx) => {
			const bundle = await fx.bundle();
			await fx.access.stop();
			await pairingFails(pairDevice(bundle, "x", { store: memoryIdentityStore() }), "host_offline");
		});
	});

	it("reports network failure and timeout", async () => {
		await withFixture({}, async (fx) => {
			const pairing = decodePairing(await fx.bundle());
			const unreachable = encodePairing({ ...pairing, relay: "ws://127.0.0.1:1/ws" });
			await pairingFails(pairDevice(unreachable, "x", { store: memoryIdentityStore() }), "network");
			class Silent {
				readyState = 0;
				addEventListener() {}
				send() {}
				close() {}
			}
			const bundle = await fx.bundle();
			await pairingFails(
				pairDevice(bundle, "x", { store: memoryIdentityStore(), WebSocketImpl: Silent as unknown as typeof globalThis.WebSocket, timeoutMs: 50 }),
				"timeout",
			);
		});
	});

	it("clears the pairing fragment immediately and keeps path and search", () => {
		const calls: unknown[][] = [];
		const loc = { hash: "#pair=lh1.abc", pathname: "/phone/", search: "?a=1" } as Location;
		const hist = { state: { s: 1 }, replaceState: (...args: unknown[]) => calls.push(args) } as unknown as History;
		assert.equal(takePairingFromLocation(loc, hist), "lh1.abc");
		assert.deepEqual(calls, [[{ s: 1 }, "", "/phone/?a=1"]]);
		const other = { hash: "#other", pathname: "/", search: "" } as Location;
		assert.equal(takePairingFromLocation(other, hist), null);
		assert.equal(calls.length, 1);
	});
});

describe("phone connection", () => {
	it("goes online after the handshake, sends its name, and streams a multi-chunk response", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect("My phone");
			await until(() => fx.record().devices[0]?.name === "My phone");
			const response = await connection.request({ method: "GET", path: "/stream", headers: { accept: "text/plain" } });
			assert.equal(response.status, 200);
			assert.equal(response.headers["content-type"], "text/plain");
			const { bytes, chunks } = await readAll(response.body);
			assert.equal(bytes.length, STREAM_SIZES.reduce((a, b) => a + b, 0));
			assert.ok(chunks >= 3);
			assert.deepEqual(bytes.subarray(0, 40_000), chunkBytes(40_000, 0));
			assert.deepEqual(bytes.subarray(110_000), chunkBytes(10, 2));
			assert.equal(fx.calls[0]?.request.headers?.accept, "text/plain");
		});
	});

	it("sends request bodies and rejects oversized bodies and bad methods locally", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const body = randomBytes(MAX_REQUEST_BODY_BYTES);
			const response = await connection.request({ method: "POST", path: "/echo", headers: { "content-type": "application/octet-stream" }, body });
			assert.deepEqual((await readAll(response.body)).bytes, body);
			await assert.rejects(connection.request({ method: "POST", path: "/echo", body: new Uint8Array(MAX_STREAMED_REQUEST_BYTES + 1) }), TypeError);
			await assert.rejects(connection.request({ method: "PATCH" as "PUT", path: "/echo" }), TypeError);
			await assert.rejects(connection.request({ method: "GET", path: "//evil" }), TypeError);
			assert.equal(fx.calls.length, 1);
		});
	});

	it("cancels on abort, erroring the stream and notifying the host", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const controller = new AbortController();
			const response = await connection.request({ method: "GET", path: "/hang" }, controller.signal);
			const reader = response.body.getReader();
			assert.deepEqual((await reader.read()).value, new Uint8Array([1, 2, 3]));
			controller.abort();
			await assert.rejects(reader.read(), (error: unknown) => (error as Error).name === "AbortError");
			await Promise.race([fx.calls[0]?.aborted, sleep(3000).then(() => assert.fail("host did not see the cancel"))]);
			const early = new AbortController();
			early.abort();
			await assert.rejects(connection.request({ method: "GET", path: "/ok" }, early.signal), (error: unknown) => (error as Error).name === "AbortError");
			assert.equal(fx.calls.length, 1);
		});
	});

	it("cancels the request when the consumer cancels the body", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const response = await connection.request({ method: "GET", path: "/hang" });
			await response.body.cancel();
			await Promise.race([fx.calls[0]?.aborted, sleep(3000).then(() => assert.fail("host did not see the cancel"))]);
		});
	});

	it("fails in-flight requests when the host goes away and never retries them", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const streaming = await connection.request({ method: "GET", path: "/hang" });
			const reader = streaming.body.getReader();
			await reader.read();
			const stalled = connection.request({ method: "POST", path: "/stall", body: new Uint8Array([1]) });
			const stalledResult = stalled.then(
				() => "resolved",
				(error: unknown) => error,
			);
			await until(() => fx.calls.some((call) => call.request.path === "/stall"));
			await fx.access.stop();
			await reach(connection, "host-offline");
			assert.ok((await stalledResult) instanceof TypeError);
			await assert.rejects(reader.read(), TypeError);
			await fx.access.start();
			await reach(connection, "online");
			await sleep(150);
			assert.equal(fx.calls.filter((call) => call.request.path === "/stall").length, 1);
			assert.equal(fx.calls.filter((call) => call.request.path === "/hang").length, 1);
		});
	});

	it("follows host_left and host_joined", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const seen: ConnectionStatus[] = [];
			connection.onState((state) => seen.push(state.status));
			await fx.access.stop();
			await reach(connection, "host-offline");
			await fx.access.start();
			await reach(connection, "online");
			assert.equal(seen[0], "host-offline");
			assert.equal(seen.at(-1), "online");
			const response = await connection.request({ method: "GET", path: "/ok" });
			assert.equal(text((await readAll(response.body)).bytes), '{"ok":true}');
		});
	});

	it("waits for the host to return before sending a request", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			await fx.access.stop();
			await reach(connection, "host-offline");
			const pending = connection.request({ method: "GET", path: "/ok" });
			await sleep(100);
			assert.equal(fx.calls.length, 0);
			await fx.access.start();
			const response = await pending;
			assert.equal(response.status, 200);
			await readAll(response.body);
		});
	});

	it("reconnects after the relay restarts", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const seen: ConnectionStatus[] = [];
			connection.onState((state) => seen.push(state.status));
			await fx.restartRelay();
			await reach(connection, "reconnecting");
			await reach(connection, "online", 8000);
			assert.ok(seen.includes("reconnecting"));
			const response = await connection.request({ method: "GET", path: "/ok" });
			assert.equal(response.status, 200);
			await readAll(response.body);
		});
	});

	it("retryNow reconnects without waiting for the backoff", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			await fx.relay.close();
			await reach(connection, "reconnecting");
			fx.state.relay = await createRelay({ port: fx.relay.port, host: "127.0.0.1" });
			connection.retryNow();
			await reach(connection, "online", 3000);
		});
	});

	it("clears the identity and stops when the computer revokes the phone", async () => {
		await withFixture({}, async (fx) => {
			const { connection, identity, store } = await fx.connect();
			assert.equal(await store.load(), identity);
			const inFlight = await connection.request({ method: "GET", path: "/hang" });
			const reader = inFlight.body.getReader();
			await reader.read();
			await fx.access.revokeDevice(identity.deviceId);
			await reach(connection, "revoked");
			assert.equal(await store.load(), null);
			await assert.rejects(reader.read(), TypeError);
			await assert.rejects(connection.request({ method: "GET", path: "/ok" }), TypeError);
			connection.retryNow();
			await sleep(100);
			assert.equal(connection.state.status, "revoked");
		});
	});

	it("shows paused while the computer has unrestricted file access and recovers", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			setRestricted(false);
			const paused = await connection.request({ method: "GET", path: "/ok" });
			assert.equal(paused.status, 403);
			assert.match(text((await readAll(paused.body)).bytes), /paused/);
			assert.equal(connection.state.status, "paused");
			assert.match(connection.state.detail ?? "", /paused/);
			setRestricted(true);
			const ok = await connection.request({ method: "GET", path: "/ok" });
			assert.equal(ok.status, 200);
			assert.equal(connection.state.status, "online");
			await readAll(ok.body);
		});
	});

	it("queues the ninth concurrent request until a slot frees up", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const controllers = Array.from({ length: 8 }, () => new AbortController());
			const first = await Promise.all(controllers.map((controller) => connection.request({ method: "GET", path: "/hang" }, controller.signal)));
			assert.equal(first.length, 8);
			let ninth: Awaited<ReturnType<typeof connection.request>> | null = null;
			const ninthPromise = connection.request({ method: "GET", path: "/ok" }).then((response) => (ninth = response));
			await sleep(200);
			assert.equal(ninth, null);
			assert.equal(fx.calls.length, 8);
			controllers[0]?.abort();
			await ninthPromise;
			assert.equal((ninth as unknown as { status: number }).status, 200);
			assert.equal(fx.calls.length, 9);
			for (const controller of controllers) controller.abort();
			for (const response of first) await response.body.cancel().catch(() => {});
		});
	});
});

type Fast = { burst: number; perSecond: number };
const FAST: Fast = { burst: 1_000_000, perSecond: 1_000_000 };
const UNLIMITED_RELAY = { deviceMessagesPerMinute: 1_000_000, hostMessagesPerMinute: 1_000_000 };

type LiveBody = { stream: ReadableStream<Uint8Array>; push(bytes: Uint8Array): void; end(): void; cancelled: () => boolean };

function liveBody(): LiveBody {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let cancelled = false;
	const stream = new ReadableStream<Uint8Array>({
		start: (c) => {
			controller = c;
		},
		cancel: () => {
			cancelled = true;
		},
	});
	return { stream, push: (bytes) => controller.enqueue(bytes), end: () => controller.close(), cancelled: () => cancelled };
}

function outcome(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => "resolved",
		(error: unknown) => error,
	);
}

describe("phone connection streamed uploads", () => {
	it("sends a large array in order and keeps small bodies inline", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const body = randomBytes(MAX_REQUEST_BODY_BYTES * 2 + 5);
			const response = await connection.request({ method: "POST", path: "/upload", body });
			assert.equal(text((await readAll(response.body)).bytes), String(body.length));
			assert.deepEqual(fx.uploads[0], body);
			assert.equal(fx.calls[0]?.request.stream, true);
			assert.equal(fx.calls[0]?.request.body, undefined);
			const small = await connection.request({ method: "POST", path: "/echo", body: new Uint8Array(MAX_REQUEST_BODY_BYTES) });
			await readAll(small.body);
			assert.equal(fx.calls[1]?.request.stream, undefined);
			assert.equal(typeof fx.calls[1]?.request.body, "string");
		});
	});

	it("uploads a stream while it is still being produced and splits big chunks", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const live = liveBody();
			const pending = connection.request({ method: "PUT", path: "/upload", headers: { "x-dictation-config": "{}" }, body: live.stream });
			live.push(chunkBytes(1000, 1));
			await until(() => fx.progress.bytes === 1000);
			live.push(chunkBytes(70_000, 2));
			live.push(new Uint8Array(0));
			live.push(chunkBytes(7, 3));
			await until(() => fx.progress.bytes === 71_007);
			live.end();
			const response = await pending;
			assert.equal(text((await readAll(response.body)).bytes), "71007");
			assert.deepEqual(fx.uploads[0], new Uint8Array(Buffer.concat([chunkBytes(1000, 1), chunkBytes(70_000, 2), chunkBytes(7, 3)])));
			assert.deepEqual(fx.calls[0]?.request.headers, { "x-dictation-config": "{}" });
			assert.equal(fx.calls[0]?.request.method, "PUT");
		});
	});

	it("rejects bad stream requests locally and releases the stream", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const live = liveBody();
			await assert.rejects(connection.request({ method: "GET", path: "/upload", body: live.stream }), TypeError);
			await assert.rejects(connection.request({ method: "DELETE", path: "/upload", body: live.stream }), TypeError);
			assert.equal(live.stream.locked, false);
			const locked = liveBody();
			locked.stream.getReader();
			await assert.rejects(connection.request({ method: "POST", path: "/upload", body: locked.stream }), TypeError);
			const aborted = new AbortController();
			aborted.abort();
			const early = liveBody();
			await assert.rejects(connection.request({ method: "POST", path: "/upload", body: early.stream }, aborted.signal), (error: unknown) => (error as Error).name === "AbortError");
			assert.equal(early.cancelled(), true);
			assert.equal(fx.calls.length, 0);
		});
	});

	it("stops reading the body when the response ends before the upload does", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const live = liveBody();
			const response = await connection.request({ method: "POST", path: "/upload-early", body: live.stream });
			assert.equal(text((await readAll(response.body)).bytes), "early");
			await until(() => live.cancelled());
			const next = await connection.request({ method: "GET", path: "/ok" });
			assert.equal(text((await readAll(next.body)).bytes), '{"ok":true}');
		});
	});

	it("cancels the body reader and the host request on abort mid-upload", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const live = liveBody();
			const controller = new AbortController();
			const result = outcome(connection.request({ method: "POST", path: "/upload", body: live.stream }, controller.signal));
			live.push(chunkBytes(500, 1));
			await until(() => fx.progress.bytes === 500);
			controller.abort();
			assert.equal(((await result) as Error).name, "AbortError");
			assert.equal(live.cancelled(), true);
			await Promise.race([fx.calls[0]?.aborted, sleep(3000).then(() => assert.fail("host did not see the cancel"))]);
			const next = await connection.request({ method: "GET", path: "/ok" });
			await readAll(next.body);
		});
	});

	it("cancels the body reader and rejects when the session drops", async () => {
		await withFixture({}, async (fx) => {
			const { connection } = await fx.connect();
			const live = liveBody();
			const result = outcome(connection.request({ method: "POST", path: "/upload", body: live.stream }));
			live.push(chunkBytes(500, 1));
			await until(() => fx.progress.bytes === 500);
			await fx.access.stop();
			await reach(connection, "host-offline");
			assert.ok((await result) instanceof TypeError);
			assert.equal(live.cancelled(), true);
		});
	});

	it("aborts a stream that passes the 20 MiB cap and tells the host", async () => {
		await withFixture({ relay: UNLIMITED_RELAY }, async (fx) => {
			const { connection } = await fx.connect("Phone", { pacing: FAST });
			const live = liveBody();
			const result = outcome(connection.request({ method: "POST", path: "/upload", body: live.stream }));
			const chunk = new Uint8Array(64 * 1024);
			const chunks = Math.floor(MAX_STREAMED_REQUEST_BYTES / chunk.length);
			for (let index = 0; index < chunks; index++) {
				live.push(chunk);
				if (index % 40 === 0) await sleep(2);
			}
			await until(() => fx.progress.bytes === MAX_STREAMED_REQUEST_BYTES, 15_000);
			assert.equal(live.cancelled(), false);
			live.push(new Uint8Array(1));
			const error = await result;
			assert.ok(error instanceof TypeError);
			assert.match((error as TypeError).message, /too large/);
			assert.equal(live.cancelled(), true);
			await Promise.race([fx.calls[0]?.aborted, sleep(3000).then(() => assert.fail("host did not see the cancel"))]);
			assert.equal(fx.uploads.length, 0);
		});
	});
});

describe("phone connection outbound pacing", () => {
	function fakeClock() {
		const state = { now: 1_000_000, nextHandle: 0 };
		const timers = new Map<number, { at: number; callback: () => void }>();
		return {
			state,
			timers,
			pacing: {
				now: () => state.now,
				setTimer: (callback: () => void, ms: number) => {
					const handle = ++state.nextHandle;
					timers.set(handle, { at: state.now + ms, callback });
					return handle;
				},
				clearTimer: (handle: unknown) => {
					timers.delete(handle as number);
				},
			},
			async drive(done: () => boolean): Promise<void> {
				const end = Date.now() + 60_000;
				while (!done()) {
					if (Date.now() > end) assert.fail("paced upload did not finish");
					const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
					if (!next) {
						await sleep(1);
						continue;
					}
					timers.delete(next[0]);
					state.now = Math.max(state.now, next[1].at);
					next[1].callback();
					await sleep(0);
				}
			},
		};
	}

	function recordingSocket(clock: { state: { now: number } }, sent: { at: number; c: number }[], gate: { on: boolean }): typeof globalThis.WebSocket {
		return class extends WebSocket {
			send(data: string): void {
				if (gate.on) {
					const frame = JSON.parse(data) as { t?: string; body?: string };
					const body = frame.t === "msg" && frame.body ? (JSON.parse(frame.body) as { k?: string; c?: number }) : null;
					if (body?.k === "rec") sent.push({ at: clock.state.now, c: body.c as number });
				}
				super.send(data);
			}
		} as unknown as typeof globalThis.WebSocket;
	}

	it("keeps any 60 second window at 260 app records or fewer during a large upload, in counter order", async () => {
		await withFixture({ relay: UNLIMITED_RELAY }, async (fx) => {
			const clock = fakeClock();
			const sent: { at: number; c: number }[] = [];
			const gate = { on: false };
			const { connection } = await fx.connect("Phone", { pacing: clock.pacing, WebSocketImpl: recordingSocket(clock, sent, gate) });
			gate.on = true;
			const total = 12 * 1024 * 1024;
			const live = liveBody();
			const result = outcome(connection.request({ method: "POST", path: "/upload", body: live.stream }));
			const chunk = new Uint8Array(MAX_REQUEST_BODY_BYTES);
			let fed = 0;
			const feeder = (async () => {
				while (fed < total) {
					live.push(chunk);
					fed += chunk.length;
					if (fed % (chunk.length * 8) === 0) await sleep(1);
				}
				live.end();
			})();
			let finished = false;
			void result.then(() => {
				finished = true;
			});
			await clock.drive(() => finished);
			await feeder;
			assert.equal(fx.uploads[0]?.length, fed);
			assert.ok(sent.length > 400);
			let widest = 0;
			let low = 0;
			for (let high = 0; high < sent.length; high++) {
				while ((sent[high] as { at: number }).at - (sent[low] as { at: number }).at >= 60_000) low++;
				widest = Math.max(widest, high - low + 1);
			}
			assert.ok(widest <= 260, `window held ${widest}`);
			assert.ok(widest >= 250, `pacing was not exercised, window held ${widest}`);
			sent.forEach((entry, index) => {
				if (index > 0) assert.equal(entry.c, (sent[index - 1] as { c: number }).c + 1);
			});
		});
	});

	it("adds no latency to a burst of ordinary requests", async () => {
		await withFixture({}, async (fx) => {
			const clock = fakeClock();
			const { connection } = await fx.connect("Phone", { pacing: clock.pacing });
			const responses = await Promise.all(Array.from({ length: 12 }, () => connection.request({ method: "GET", path: "/ok" })));
			for (const response of responses) assert.equal(text((await readAll(response.body)).bytes), '{"ok":true}');
			assert.equal(clock.timers.size, 0);
			assert.equal(clock.state.now, 1_000_000);
			assert.equal(fx.calls.length, 12);
		});
	});
});

describe("phone connection without a real computer", () => {
	it("stops with the incompatible state when the host speaks another api version", async () => {
		const relay = await createRelay({ port: 0, host: "127.0.0.1" });
		const hostKeys = await generateSigningKey(true);
		const hostSpki = await exportPublicKey(hostKeys.publicKey);
		const room = await fingerprint(hostSpki);
		const device = await generateSigningKey(false);
		const deviceId = await fingerprint(await exportPublicKey(device.publicKey));
		const identity: PhoneIdentity = {
			relayUrl: `ws://127.0.0.1:${relay.port}/ws`,
			hostSpki,
			room,
			device,
			deviceId,
			name: "Phone",
			pairedAt: Date.now(),
		};
		const handshakes: number[] = [];
		const host = new WebSocket(identity.relayUrl);
		host.on("message", (data) => {
			void (async () => {
				const frame = JSON.parse(data.toString()) as { t: string; nonce?: string; from?: string; body?: string };
				if (frame.t === "challenge") {
					const sig = await signBrokerProof(hostKeys.privateKey, { role: "host", room, nonce: decodeB64u(frame.nonce as string) });
					host.send(JSON.stringify({ t: "hello", role: "host", room, key: encodeB64u(hostSpki), sig: encodeB64u(sig) }));
				} else if (frame.t === "msg" && frame.from && frame.body) {
					const hs1 = JSON.parse(frame.body) as { k: string; sid: string; e: string; n: string; api: number };
					if (hs1.k !== "hs1") return;
					handshakes.push(hs1.api);
					const ephemeral = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
					const e = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
					const n = randomBytes(32);
					const api = API_COMPAT + 1;
					const transcript = encodeTranscript([PROTOCOL, "hs2", room, deviceId, room, decodeB64u(hs1.sid), decodeB64u(hs1.e), decodeB64u(hs1.n), hs1.api, e, n, api]);
					const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, hostKeys.privateKey, transcript));
					const hs2 = { k: "hs2", sid: hs1.sid, e: encodeB64u(e), n: encodeB64u(n), api, sig: encodeB64u(sig) };
					host.send(JSON.stringify({ t: "msg", to: frame.from, body: JSON.stringify(hs2) }));
				}
			})();
		});
		host.on("error", () => {});
		const connection = new PhoneConnection(identity, { store: memoryIdentityStore() });
		try {
			connection.start();
			await reach(connection, "incompatible");
			assert.match(connection.state.detail ?? "", new RegExp(`${API_COMPAT}.*${API_COMPAT + 1}`));
			await sleep(300);
			assert.equal(handshakes.length, 1);
			assert.equal(connection.state.status, "incompatible");
			connection.retryNow();
			await until(() => handshakes.length === 2);
			await reach(connection, "incompatible");
		} finally {
			connection.stop();
			host.terminate();
			await relay.close();
		}
	});

	it("fails a request with a network error when the connection never comes online", async () => {
		const device = await generateSigningKey(false);
		const identity: PhoneIdentity = {
			relayUrl: "ws://127.0.0.1:1/ws",
			hostSpki: new Uint8Array(91),
			room: "r",
			device,
			deviceId: "d",
			name: "Phone",
			pairedAt: 0,
		};
		mock.timers.enable({ apis: ["setTimeout"] });
		try {
			const connection = new PhoneConnection(identity);
			const outcome = connection.request({ method: "GET", path: "/ok" }).then(
				() => "resolved",
				(error: unknown) => error,
			);
			mock.timers.tick(15_000);
			const error = await outcome;
			assert.ok(error instanceof TypeError);
			assert.equal((error as TypeError).message, "Network request failed");
		} finally {
			mock.timers.reset();
		}
	});
});
