import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it, mock } from "node:test";
import WebSocket from "ws";
import { PhoneConnection, type ConnectionStatus } from "../phone/src/remote/connection.ts";
import { memoryIdentityStore, type PhoneIdentity } from "../phone/src/remote/identity.ts";
import { PairingError, pairDevice, takePairingFromLocation, type PairingErrorCode } from "../phone/src/remote/pairing.ts";
import {
	API_COMPAT,
	MAX_REQUEST_BODY_BYTES,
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
import { createRelay, type Relay } from "../relay/server.ts";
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

async function fixture(options: { inviteMs?: number } = {}) {
	setRestricted(true);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-phone-connection-"));
	dirs.push(dir);
	const file = path.join(dir, "remote-access.json");
	const calls: Call[] = [];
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
		if (request.path === "/echo") return { status: 200, contentType: "application/octet-stream", body: new Response(decodeB64u(request.body ?? "")).body };
		if (request.path === "/ok") return { status: 200, contentType: "application/json", body: new Response('{"ok":true}').body };
		return { status: 404, contentType: "application/json", body: new Response("{}").body };
	};
	const state = { relay: await createRelay({ port: 0, host: "127.0.0.1" }) };
	const store = new RemoteStore(file);
	await store.create({ enabled: true, relayUrl: `ws://127.0.0.1:${state.relay.port}/ws`, appUrl: "http://localhost:3000/" });
	const access = new RemoteAccess({ store, executor, backoff: { minMs: 20, maxMs: 60 }, inviteMs: options.inviteMs });
	await access.start();
	const connections: PhoneConnection[] = [];
	const fx = {
		state,
		calls,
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
		async connect(name?: string) {
			const { identity, store } = await fx.pair(name);
			const connection = new PhoneConnection(identity, { store });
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
			await assert.rejects(connection.request({ method: "POST", path: "/echo", body: new Uint8Array(MAX_REQUEST_BODY_BYTES + 1) }), TypeError);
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
