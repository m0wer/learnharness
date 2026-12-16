import assert from "node:assert/strict";
import { after, describe, it, mock } from "node:test";
import WebSocket from "ws";
import {
	MAX_DEVICE_FRAME_BYTES,
	MAX_HOST_FRAME_BYTES,
	decodeB64u,
	encodeB64u,
	exportPublicKey,
	fingerprint,
	generateSigningKey,
	signBrokerProof,
	type Role,
} from "../src/remote/protocol.ts";
import { DEFAULT_LIMITS, createRelay, type Relay, type RelayOptions } from "../relay/server.ts";

type Frame = Record<string, unknown>;

class TestClient {
	ws: WebSocket;
	id = "";
	queue: Frame[] = [];
	waiting: ((frame: Frame) => void) | null = null;
	closed: Promise<number>;

	constructor(ws: WebSocket) {
		this.ws = ws;
		ws.on("message", (data) => {
			const frame = JSON.parse(data.toString()) as Frame;
			if (this.waiting) {
				const resolve = this.waiting;
				this.waiting = null;
				resolve(frame);
			} else this.queue.push(frame);
		});
		this.closed = new Promise((resolve) => ws.on("close", (code) => resolve(code)));
	}

	static open(port: number, options: { path?: string; headers?: Record<string, string>; autoPong?: boolean } = {}): Promise<TestClient> {
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}${options.path ?? "/ws"}`, { headers: options.headers, autoPong: options.autoPong });
			const client = new TestClient(ws);
			ws.once("open", () => resolve(client));
			ws.once("unexpected-response", (_request, response) => {
				response.resume();
				reject(Object.assign(new Error("rejected"), { status: response.statusCode }));
			});
			ws.once("error", () => {});
		});
	}

	next(timeoutMs = 2000): Promise<Frame> {
		const queued = this.queue.shift();
		if (queued) return Promise.resolve(queued);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiting = null;
				reject(new Error("timed out waiting for frame"));
			}, timeoutMs);
			this.waiting = (frame) => {
				clearTimeout(timer);
				resolve(frame);
			};
		});
	}

	async quiet(ms = 150): Promise<void> {
		await new Promise((resolve) => setTimeout(resolve, ms));
		assert.deepEqual(this.queue, []);
	}

	send(frame: unknown): void {
		this.ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
	}

	close(): void {
		this.ws.close();
	}
}

const relays: Relay[] = [];
const clients: TestClient[] = [];
after(async () => {
	for (const client of clients) client.ws.terminate();
	for (const relay of relays) await relay.close();
});

async function start(options: RelayOptions = {}): Promise<Relay> {
	const relay = await createRelay({ port: 0, host: "127.0.0.1", ...options });
	relays.push(relay);
	return relay;
}

async function open(relay: Relay, options?: Parameters<typeof TestClient.open>[1]): Promise<TestClient> {
	const client = await TestClient.open(relay.port, options);
	clients.push(client);
	return client;
}

async function identity() {
	const keys = await generateSigningKey(false);
	const spki = await exportPublicKey(keys.publicKey);
	return { keys, spki, id: await fingerprint(spki) };
}

type Identity = Awaited<ReturnType<typeof identity>>;

async function sendHello(client: TestClient, who: Identity, role: Role, room: string, overrides: Frame = {}): Promise<void> {
	const challenge = await client.next();
	assert.equal(challenge.t, "challenge");
	const nonce = decodeB64u(challenge.nonce as string);
	assert.equal(nonce.length, 32);
	const sig = await signBrokerProof(who.keys.privateKey, { role, room, nonce });
	client.send({ t: "hello", role, room, key: encodeB64u(who.spki), sig: encodeB64u(sig), ...overrides });
}

async function join(relay: Relay, who: Identity, role: Role, room: string): Promise<TestClient> {
	const client = await open(relay);
	await sendHello(client, who, role, room);
	const ready = await client.next();
	assert.deepEqual(ready, { t: "ready", id: who.id });
	client.id = who.id;
	return client;
}

async function expectRejected(client: TestClient, code = 1008): Promise<void> {
	assert.equal(await client.closed, code);
}

describe("relay http", () => {
	it("serves health, a landing text and 404s", async () => {
		const relay = await start();
		const base = `http://127.0.0.1:${relay.port}`;
		const health = await fetch(`${base}/health`);
		assert.equal(health.status, 200);
		assert.deepEqual(await health.json(), { ok: true });
		const landing = await fetch(`${base}/`);
		assert.equal(landing.status, 200);
		assert.equal(await landing.text(), "learnharness relay (end-to-end encrypted message broker).\n");
		const sourced = await createRelay({ port: 0, host: "127.0.0.1", sourceUrl: "https://example.com/source" });
		try {
			assert.match(await (await fetch(`http://127.0.0.1:${sourced.port}/`)).text(), /Source: https:\/\/example\.com\/source\n$/);
		} finally {
			await sourced.close();
		}
		assert.equal((await fetch(`${base}/nope`)).status, 404);
		assert.equal((await fetch(`${base}/ws`)).status, 404);
		assert.equal((await fetch(`${base}/health`, { method: "POST" })).status, 404);
		await assert.rejects(open(relay, { path: "/other" }), { status: 404 });
	});
});

describe("relay hello", () => {
	it("admits a host and a device with proofs", async () => {
		const relay = await start();
		const host = await identity();
		const device = await identity();
		const hostClient = await join(relay, host, "host", host.id);
		const deviceClient = await join(relay, device, "device", host.id);
		assert.equal(hostClient.id, host.id);
		assert.deepEqual(await deviceClient.next(), { t: "host_joined" });
	});

	it("closes on a bad signature, a replayed proof or a key mismatch", async () => {
		const relay = await start();
		const host = await identity();
		const other = await identity();
		const wrongNonce = await open(relay);
		const challenge = await wrongNonce.next();
		const staleSig = await signBrokerProof(host.keys.privateKey, { role: "host", room: host.id, nonce: new Uint8Array(32) });
		void challenge;
		wrongNonce.send({ t: "hello", role: "host", room: host.id, key: encodeB64u(host.spki), sig: encodeB64u(staleSig) });
		await expectRejected(wrongNonce);

		const wrongKey = await open(relay);
		await sendHello(wrongKey, host, "host", host.id, { key: encodeB64u(other.spki) });
		await expectRejected(wrongKey);

		const wrongRole = await open(relay);
		await sendHello(wrongRole, host, "host", host.id, { role: "device" });
		await expectRejected(wrongRole);
	});

	it("requires hosts to use their own fingerprint as room and devices to use a different one", async () => {
		const relay = await start();
		const host = await identity();
		const other = await identity();
		const wrongRoom = await open(relay);
		await sendHello(wrongRoom, host, "host", other.id);
		await expectRejected(wrongRoom);
		const selfRoom = await open(relay);
		await sendHello(selfRoom, host, "device", host.id);
		await expectRejected(selfRoom);
	});

	it("closes on malformed hello frames and binary frames", async () => {
		const relay = await start();
		const host = await identity();
		const cases: unknown[] = ["not json", { t: "msg", body: "x" }, { t: "hello", role: "host" }, "[]", "null"];
		for (const frame of cases) {
			const client = await open(relay);
			await client.next();
			client.send(frame);
			await expectRejected(client);
		}
		const extra = await open(relay);
		await sendHello(extra, host, "host", host.id, { extra: 1 });
		await expectRejected(extra);
		const badRoom = await open(relay);
		await sendHello(badRoom, host, "host", "short");
		await expectRejected(badRoom);
		const binary = await open(relay);
		await binary.next();
		binary.ws.send(Buffer.from([1, 2, 3]));
		await expectRejected(binary, 1003);
		const second = await open(relay);
		await sendHello(second, host, "host", host.id);
		second.send({ t: "hello" });
		await expectRejected(second);
	});

	it("closes sockets that never say hello", async () => {
		const relay = await start({ helloTimeoutMs: 100 });
		const client = await open(relay);
		await client.next();
		await expectRejected(client);
	});
});

describe("relay routing", () => {
	it("forwards between host and device with sender ids", async () => {
		const relay = await start();
		const host = await identity();
		const device = await identity();
		const hostClient = await join(relay, host, "host", host.id);
		const deviceClient = await join(relay, device, "device", host.id);
		await deviceClient.next();
		deviceClient.send({ t: "msg", body: "hello host" });
		assert.deepEqual(await hostClient.next(), { t: "msg", from: device.id, body: "hello host" });
		hostClient.send({ t: "msg", to: device.id, body: "hello device" });
		assert.deepEqual(await deviceClient.next(), { t: "msg", from: host.id, body: "hello device" });
	});

	it("never lets a device address another device", async () => {
		const relay = await start();
		const host = await identity();
		const a = await identity();
		const b = await identity();
		const hostClient = await join(relay, host, "host", host.id);
		const clientA = await join(relay, a, "device", host.id);
		const clientB = await join(relay, b, "device", host.id);
		await clientA.next();
		await clientB.next();
		clientA.send({ t: "msg", to: b.id, body: "sneaky" });
		assert.deepEqual(await hostClient.next(), { t: "msg", from: a.id, body: "sneaky" });
		await clientB.quiet();
		await clientA.quiet(0);
	});

	it("isolates rooms", async () => {
		const relay = await start();
		const hostA = await identity();
		const hostB = await identity();
		const device = await identity();
		const clientA = await join(relay, hostA, "host", hostA.id);
		const clientB = await join(relay, hostB, "host", hostB.id);
		const deviceClient = await join(relay, device, "device", hostA.id);
		await deviceClient.next();
		deviceClient.send({ t: "msg", body: "for A" });
		assert.equal((await clientA.next()).body, "for A");
		await clientB.quiet();
		clientB.send({ t: "msg", to: device.id, body: "from B" });
		assert.deepEqual(await clientB.next(), { t: "error", code: "device_offline" });
	});

	it("reports offline peers", async () => {
		const relay = await start();
		const host = await identity();
		const device = await identity();
		const deviceClient = await join(relay, device, "device", host.id);
		deviceClient.send({ t: "msg", body: "anyone?" });
		assert.deepEqual(await deviceClient.next(), { t: "error", code: "host_offline" });
		const hostClient = await join(relay, host, "host", host.id);
		await deviceClient.next();
		hostClient.send({ t: "msg", to: await fingerprint(new Uint8Array(3)), body: "x" });
		assert.deepEqual(await hostClient.next(), { t: "error", code: "device_offline" });
	});

	it("closes on malformed frames after hello", async () => {
		const relay = await start();
		const host = await identity();
		const device = await identity();
		const frames: unknown[] = ["nope", { t: "msg" }, { t: "msg", body: 5 }, { t: "other", body: "x" }, { t: "msg", body: "x", extra: 1 }, [1]];
		for (const frame of frames) {
			const client = await join(relay, device, "device", host.id);
			client.send(frame);
			assert.deepEqual(await client.next(), { t: "error", code: "bad_request" });
			await expectRejected(client);
		}
		const hostClient = await join(relay, host, "host", host.id);
		hostClient.send({ t: "msg", body: "no recipient" });
		assert.deepEqual(await hostClient.next(), { t: "error", code: "bad_request" });
		await expectRejected(hostClient);
	});
});

describe("relay presence", () => {
	it("notifies about host and device arrival and departure", async () => {
		const relay = await start();
		const host = await identity();
		const device = await identity();
		const deviceClient = await join(relay, device, "device", host.id);
		const hostClient = await join(relay, host, "host", host.id);
		assert.deepEqual(await deviceClient.next(), { t: "host_joined" });
		hostClient.close();
		await hostClient.closed;
		assert.deepEqual(await deviceClient.next(), { t: "host_left" });
		const again = await join(relay, host, "host", host.id);
		assert.deepEqual(await deviceClient.next(), { t: "host_joined" });
		deviceClient.close();
		assert.deepEqual(await again.next(), { t: "left", id: device.id });
	});

	it("replaces the previous host connection", async () => {
		const relay = await start();
		const host = await identity();
		const device = await identity();
		const first = await join(relay, host, "host", host.id);
		const deviceClient = await join(relay, device, "device", host.id);
		await deviceClient.next();
		const second = await join(relay, host, "host", host.id);
		assert.equal(await first.closed, 4000);
		assert.deepEqual(await deviceClient.next(), { t: "host_joined" });
		deviceClient.send({ t: "msg", body: "to new host" });
		assert.equal((await second.next()).body, "to new host");
		await deviceClient.quiet();
	});

	it("replaces a device that reconnects with the same identity", async () => {
		const relay = await start({ maxDevicesPerRoom: 1 });
		const host = await identity();
		const device = await identity();
		const hostClient = await join(relay, host, "host", host.id);
		const first = await join(relay, device, "device", host.id);
		await first.next();
		const second = await join(relay, device, "device", host.id);
		assert.equal(await first.closed, 4000);
		await second.next();
		second.send({ t: "msg", body: "still works" });
		assert.equal((await hostClient.next()).body, "still works");
		await hostClient.quiet();
	});
});

describe("relay limits", () => {
	it("enforces per-direction frame caps", async () => {
		const relay = await start();
		const host = await identity();
		const device = await identity();
		const hostClient = await join(relay, host, "host", host.id);
		const deviceClient = await join(relay, device, "device", host.id);
		await deviceClient.next();
		deviceClient.send({ t: "msg", body: "x".repeat(MAX_DEVICE_FRAME_BYTES) });
		assert.deepEqual(await deviceClient.next(), { t: "error", code: "too_large" });
		deviceClient.send({ t: "msg", body: "x".repeat(MAX_DEVICE_FRAME_BYTES - 100) });
		assert.equal(((await hostClient.next()).body as string).length, MAX_DEVICE_FRAME_BYTES - 100);
		hostClient.send({ t: "msg", to: device.id, body: "y".repeat(MAX_HOST_FRAME_BYTES - 200) });
		assert.equal(((await deviceClient.next()).body as string).length, MAX_HOST_FRAME_BYTES - 200);
		hostClient.send({ t: "msg", to: device.id, body: "y".repeat(MAX_HOST_FRAME_BYTES) });
		assert.equal(await hostClient.closed, 1009);
	});

	it("rate limits device and host messages", async () => {
		const relay = await start({ deviceMessagesPerMinute: 3, hostMessagesPerMinute: 5 });
		const host = await identity();
		const device = await identity();
		const hostClient = await join(relay, host, "host", host.id);
		const deviceClient = await join(relay, device, "device", host.id);
		await deviceClient.next();
		for (let i = 0; i < 3; i++) deviceClient.send({ t: "msg", body: `m${i}` });
		for (let i = 0; i < 3; i++) assert.equal((await hostClient.next()).body, `m${i}`);
		deviceClient.send({ t: "msg", body: "over" });
		assert.deepEqual(await deviceClient.next(), { t: "error", code: "rate_limited" });
		await hostClient.quiet();
		for (let i = 0; i < 3; i++) deviceClient.send({ t: "msg", body: "flood" });
		assert.equal(await deviceClient.closed, 1008);
		assert.deepEqual(await hostClient.next(), { t: "left", id: device.id });

		for (let i = 0; i < 5; i++) hostClient.send({ t: "msg", to: "nobody", body: "x" });
		for (let i = 0; i < 5; i++) assert.equal((await hostClient.next()).code, "device_offline");
		hostClient.send({ t: "msg", to: "nobody", body: "x" });
		assert.deepEqual(await hostClient.next(), { t: "error", code: "rate_limited" });
	});

	it("caps connections per IP and globally", async () => {
		const perIp = await start({ maxPerIp: 2 });
		await open(perIp);
		const second = await open(perIp);
		await assert.rejects(open(perIp), { status: 429 });
		second.ws.terminate();
		await second.closed;
		await new Promise((resolve) => setTimeout(resolve, 50));
		await open(perIp);

		const global = await start({ maxConnections: 2 });
		await open(global);
		await open(global);
		await assert.rejects(open(global), { status: 429 });
	});

	it("uses the rightmost forwarded address when proxy hops are trusted", async () => {
		const relay = await start({ maxPerIp: 1, trustProxyHops: 1 });
		await open(relay, { headers: { "x-forwarded-for": "9.9.9.9, 1.1.1.1" } });
		await assert.rejects(open(relay, { headers: { "x-forwarded-for": "8.8.8.8, 1.1.1.1" } }), { status: 429 });
		await open(relay, { headers: { "x-forwarded-for": "1.1.1.1, 2.2.2.2" } });
		const untrusted = await start({ maxPerIp: 1 });
		await open(untrusted, { headers: { "x-forwarded-for": "1.1.1.1" } });
		await assert.rejects(open(untrusted, { headers: { "x-forwarded-for": "2.2.2.2" } }), { status: 429 });
	});

	it("caps rooms and devices per room", async () => {
		const relay = await start({ maxRooms: 1, maxDevicesPerRoom: 2 });
		const host = await identity();
		const otherHost = await identity();
		const hostClient = await join(relay, host, "host", host.id);
		const overflow = await open(relay);
		await sendHello(overflow, otherHost, "host", otherHost.id);
		assert.deepEqual(await overflow.next(), { t: "error", code: "rate_limited" });
		await expectRejected(overflow, 1013);
		const a = await join(relay, await identity(), "device", host.id);
		const b = await join(relay, await identity(), "device", host.id);
		const c = await open(relay);
		await sendHello(c, await identity(), "device", host.id);
		assert.deepEqual(await c.next(), { t: "error", code: "rate_limited" });
		await expectRejected(c, 1013);
		a.close();
		await hostClient.next();
		const d = await join(relay, await identity(), "device", host.id);
		assert.equal(b.ws.readyState, WebSocket.OPEN);
		assert.equal(d.ws.readyState, WebSocket.OPEN);
	});

	it("releases empty rooms", async () => {
		const relay = await start({ maxRooms: 1 });
		const first = await identity();
		const second = await identity();
		const client = await join(relay, first, "host", first.id);
		client.close();
		await client.closed;
		await join(relay, second, "host", second.id);
	});

	it("terminates connections that miss a pong", async () => {
		const relay = await start({ pingIntervalMs: 50 });
		const client = await open(relay, { autoPong: false });
		await client.closed;
	});

	it("exports public limits", () => {
		assert.equal(DEFAULT_LIMITS.maxConnections, 4000);
		assert.equal(DEFAULT_LIMITS.maxPerIp, 32);
		assert.equal(DEFAULT_LIMITS.maxRooms, 2000);
		assert.equal(DEFAULT_LIMITS.maxDevicesPerRoom, 16);
		assert.equal(DEFAULT_LIMITS.deviceMessagesPerMinute, 300);
		assert.equal(DEFAULT_LIMITS.hostMessagesPerMinute, 6000);
		assert.equal(DEFAULT_LIMITS.helloTimeoutMs, 5000);
		assert.equal(DEFAULT_LIMITS.pingIntervalMs, 30_000);
	});
});

describe("relay privacy", () => {
	it("never logs ids, addresses or bodies", async () => {
		const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => mock.method(console, method, () => {}));
		try {
			const relay = await start();
			const host = await identity();
			const device = await identity();
			const hostClient = await join(relay, host, "host", host.id);
			const deviceClient = await join(relay, device, "device", host.id);
			await deviceClient.next();
			deviceClient.send({ t: "msg", body: "secret-body" });
			await hostClient.next();
			hostClient.send({ t: "msg", to: "ghost", body: "x" });
			await hostClient.next();
			deviceClient.send("garbage");
			await deviceClient.closed;
			hostClient.close();
			await hostClient.closed;
			await new Promise((resolve) => setTimeout(resolve, 50));
			for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
		} finally {
			for (const spy of spies) spy.mock.restore();
		}
	});
});
