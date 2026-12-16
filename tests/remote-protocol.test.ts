import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	API_COMPAT,
	Channel,
	DeviceHandshaker,
	MAX_DEVICE_FRAME_BYTES,
	MAX_DEVICE_RECORD_BYTES,
	MAX_REQUEST_BODY_BYTES,
	MAX_STREAMED_REQUEST_BYTES,
	MAX_SESSION_AGE_MS,
	PROTOCOL,
	ProtocolError,
	acceptHandshake,
	createEnroll,
	decodeB64u,
	decodePairing,
	encodeB64u,
	encodePairing,
	encodeTranscript,
	exportPublicKey,
	exportSigningKeyJwk,
	fingerprint,
	generateSigningKey,
	importSigningKeyJwk,
	newInviteId,
	parseAppMessage,
	pairingRoom,
	randomBytes,
	signBrokerProof,
	signEnrolled,
	utf8Encode,
	verifyBrokerProof,
	verifyEnroll,
	verifyEnrolled,
	type AppMessage,
	type Pairing,
	type Rec,
} from "../src/remote/protocol.ts";

const subtle = globalThis.crypto.subtle;

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<ProtocolError> {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof ProtocolError, `expected ProtocolError, got ${String(error)}`);
		assert.equal(error.code, code);
		return error;
	}
	throw new Error(`expected rejection with ${code}`);
}

function throwsWith(fn: () => unknown, code: string): void {
	try {
		fn();
	} catch (error) {
		assert.ok(error instanceof ProtocolError, `expected ProtocolError, got ${String(error)}`);
		assert.equal(error.code, code);
		return;
	}
	throw new Error(`expected throw with ${code}`);
}

async function setup() {
	const host = await generateSigningKey(true);
	const device = await generateSigningKey(false);
	const hostSpki = await exportPublicKey(host.publicKey);
	const deviceSpki = await exportPublicKey(device.publicKey);
	const room = await fingerprint(hostSpki);
	const deviceId = await fingerprint(deviceSpki);
	const secret = randomBytes(32);
	const invite = newInviteId();
	const pairing: Pairing = { relay: "wss://relay.example.test/ws", host: hostSpki, invite, secret, expires: Date.now() + 60_000 };
	return { host, device, hostSpki, deviceSpki, room, deviceId, secret, invite, pairing };
}

async function establish(options: { now?: () => number; maxRecords?: number } = {}) {
	const ctx = await setup();
	const handshaker = new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki, ...options });
	const hs1 = await handshaker.start();
	const accepted = await acceptHandshake(hs1, { host: ctx.host, hostSpki: ctx.hostSpki, deviceSpki: ctx.deviceSpki, ...options });
	assert.ok(accepted.channel);
	const deviceChannel = await handshaker.complete(accepted.hs2);
	const hostChannel = accepted.channel;
	await hostChannel.open(await deviceChannel.sealFin());
	await deviceChannel.open(await hostChannel.sealFin());
	return { ...ctx, deviceChannel, hostChannel, hs1, hs2: accepted.hs2, handshaker };
}

async function aesKey(): Promise<CryptoKey> {
	return subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function channelPair(options: { sameKeys?: boolean; now?: () => number; sid?: Uint8Array; maxRecords?: number } = {}) {
	const d2h = await aesKey();
	const h2d = options.sameKeys ? d2h : await aesKey();
	const sid = options.sid ?? randomBytes(16);
	const th = randomBytes(32);
	const now = options.now ?? Date.now;
	const base = { sid, th, d2h, h2d, now, maxRecords: options.maxRecords };
	return { device: new Channel({ role: "device", ...base }), host: new Channel({ role: "host", ...base }), d2h, h2d, th };
}

async function forgeHs2(
	ctx: { room: string; deviceId: string },
	hs1: { sid: string; e: string; n: string; api: number },
	signer: CryptoKey,
	api: number,
) {
	const ephemeral = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
	const e = new Uint8Array(await subtle.exportKey("raw", ephemeral.publicKey));
	const n = randomBytes(32);
	const transcript = encodeTranscript([
		PROTOCOL,
		"hs2",
		ctx.room,
		ctx.deviceId,
		ctx.room,
		decodeB64u(hs1.sid),
		decodeB64u(hs1.e),
		decodeB64u(hs1.n),
		hs1.api,
		e,
		n,
		api,
	]);
	const sig = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, transcript));
	return { k: "hs2", sid: hs1.sid, e: encodeB64u(e), n: encodeB64u(n), api, sig: encodeB64u(sig) };
}

describe("transcript encoding", () => {
	it("keeps field boundaries unambiguous", () => {
		const encode = encodeTranscript;
		assert.notDeepEqual(encode(["ab", "c"]), encode(["a", "bc"]));
		assert.notDeepEqual(encode(["a"]), encode([new Uint8Array([0x61])]));
		assert.notDeepEqual(encode(["1"]), encode([1]));
		assert.notDeepEqual(encode(["a", "b"]), encode(["b", "a"]));
		assert.notDeepEqual(encode([]), encode([""]));
		assert.deepEqual(encode(["x", 7, new Uint8Array([1, 2])]), encode(["x", 7, new Uint8Array([1, 2])]));
	});

	it("uses tag, 4-byte length, payload", () => {
		assert.deepEqual([...encodeTranscript(["hi"])], [0, 0, 0, 0, 2, 0x68, 0x69]);
		assert.deepEqual([...encodeTranscript([258])], [2, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 1, 2]);
	});

	it("rejects non-integer and negative numbers", () => {
		throwsWith(() => encodeTranscript([-1]), "bad_message");
		throwsWith(() => encodeTranscript([1.5]), "bad_message");
	});

	it("round-trips base64url strictly", () => {
		for (const length of [0, 1, 2, 3, 4, 31, 32, 65]) {
			const bytes = randomBytes(length);
			assert.deepEqual(decodeB64u(encodeB64u(bytes)), bytes);
		}
		throwsWith(() => decodeB64u("AA=="), "bad_message");
		throwsWith(() => decodeB64u("A+A"), "bad_message");
		throwsWith(() => decodeB64u("A"), "bad_message");
		throwsWith(() => decodeB64u("AB"), "bad_message");
	});
});

describe("identity keys and broker proof", () => {
	it("persists the host key through JWK and keeps device keys non-extractable", async () => {
		const host = await generateSigningKey(true);
		const restored = await importSigningKeyJwk(await exportSigningKeyJwk(host), true);
		assert.deepEqual(await exportPublicKey(restored.publicKey), await exportPublicKey(host.publicKey));
		const spki = await exportPublicKey(host.publicKey);
		const sig = await signBrokerProof(restored.privateKey, { role: "host", room: "r", nonce: new Uint8Array(32) });
		assert.equal(await verifyBrokerProof(spki, sig, { role: "host", room: "r", nonce: new Uint8Array(32) }), true);
		const device = await generateSigningKey(false);
		await assert.rejects(exportSigningKeyJwk(device));
		assert.equal((await fingerprint(spki)).length, 43);
	});

	it("binds the proof to role, room, nonce and key", async () => {
		const { host, device, hostSpki, room } = await setup();
		const nonce = randomBytes(32);
		const sig = await signBrokerProof(host.privateKey, { role: "host", room, nonce });
		assert.equal(await verifyBrokerProof(hostSpki, sig, { role: "host", room, nonce }), true);
		assert.equal(await verifyBrokerProof(hostSpki, sig, { role: "device", room, nonce }), false);
		assert.equal(await verifyBrokerProof(hostSpki, sig, { role: "host", room: room + "x", nonce }), false);
		assert.equal(await verifyBrokerProof(hostSpki, sig, { role: "host", room, nonce: randomBytes(32) }), false);
		const other = await exportPublicKey(device.publicKey);
		assert.equal(await verifyBrokerProof(other, sig, { role: "host", room, nonce }), false);
		assert.equal(await verifyBrokerProof(new Uint8Array(5), sig, { role: "host", room, nonce }), false);
		assert.equal(await verifyBrokerProof(hostSpki, new Uint8Array(10), { role: "host", room, nonce }), false);
	});
});

describe("pairing bundle", () => {
	it("round-trips and derives the room from the host key", async () => {
		const { pairing, room } = await setup();
		const text = encodePairing(pairing);
		assert.ok(text.startsWith("lh1."));
		const decoded = decodePairing(text);
		assert.deepEqual(decoded, pairing);
		assert.equal(await pairingRoom(decoded), room);
	});

	it("rejects malformed bundles", async () => {
		const { pairing } = await setup();
		const wrap = (value: unknown) => "lh1." + encodeB64u(utf8Encode(JSON.stringify(value)));
		const good = {
			v: 1,
			r: pairing.relay,
			h: encodeB64u(pairing.host),
			i: pairing.invite,
			s: encodeB64u(pairing.secret),
			x: pairing.expires,
		};
		decodePairing(wrap(good));
		const bad: unknown[] = [
			{ ...good, v: 2 },
			{ ...good, r: "ws://relay.example.test/ws" },
			{ ...good, r: "https://relay.example.test/ws" },
			{ ...good, r: "wss://user:pw@relay.example.test/ws" },
			{ ...good, r: "wss://relay.example.test/ws#frag" },
			{ ...good, r: "not a url" },
			{ ...good, h: encodeB64u(new Uint8Array(90)) },
			{ ...good, s: encodeB64u(new Uint8Array(31)) },
			{ ...good, i: "short" },
			{ ...good, x: 0 },
			{ ...good, x: "5" },
			{ ...good, x: 1.5 },
			{ ...good, extra: 1 },
			{ v: 1 },
			[],
			"text",
		];
		for (const value of bad) throwsWith(() => decodePairing(wrap(value)), "bad_pairing");
		throwsWith(() => decodePairing("lh2." + wrap(good).slice(4)), "bad_pairing");
		throwsWith(() => decodePairing("lh1.!!!"), "bad_pairing");
		throwsWith(() => decodePairing("lh1." + "A".repeat(2000)), "bad_pairing");
		throwsWith(() => encodePairing({ ...pairing, relay: "ws://x.test" }), "bad_pairing");
	});

	it("allows plain ws:// relays only on loopback hosts", async () => {
		const { pairing } = await setup();
		for (const relay of ["ws://127.0.0.1:8080/ws", "ws://localhost/ws", "ws://[::1]:9/ws"]) {
			const code = encodePairing({ ...pairing, relay });
			assert.equal(decodePairing(code).relay, relay);
		}
		for (const relay of ["ws://127.0.0.2/ws", "ws://example.com/ws", "ws://localhost.example.com/ws", "ws://user@127.0.0.1/ws", "ws://127.0.0.1/ws?x=1"]) {
			throwsWith(() => encodePairing({ ...pairing, relay }), "bad_pairing");
		}
	});
});

describe("enrollment", () => {
	async function enroll() {
		const ctx = await setup();
		const { message, deviceSpki, nonce } = await createEnroll(ctx.pairing, ctx.device);
		const context = { room: ctx.room, invite: ctx.invite, secret: ctx.secret, senderId: ctx.deviceId };
		return { ...ctx, message, nonce, enrolledDeviceSpki: deviceSpki, context };
	}

	it("enrolls and authenticates the host ack", async () => {
		const e = await enroll();
		const verified = await verifyEnroll(e.message, e.context);
		assert.equal(verified.deviceId, e.deviceId);
		assert.deepEqual(verified.deviceSpki, e.deviceSpki);
		const ack = await signEnrolled(e.host.privateKey, { room: e.room, invite: e.invite, deviceSpki: verified.deviceSpki, nonce: verified.nonce });
		await verifyEnrolled(e.pairing, e.enrolledDeviceSpki, e.nonce, ack);
	});

	it("rejects a wrong invite secret", async () => {
		const e = await enroll();
		await rejectsWith(verifyEnroll(e.message, { ...e.context, secret: randomBytes(32) }), "enroll_failed");
	});

	it("rejects a wrong invite id and unparseable messages", async () => {
		const e = await enroll();
		await rejectsWith(verifyEnroll(e.message, { ...e.context, invite: newInviteId() }), "enroll_failed");
		await rejectsWith(verifyEnroll({ ...e.message, extra: 1 }, e.context), "bad_message");
		await rejectsWith(verifyEnroll({ ...e.message, k: "other" }, e.context), "bad_message");
		await rejectsWith(verifyEnroll({ ...e.message, n: encodeB64u(new Uint8Array(8)) }, e.context), "bad_message");
		await rejectsWith(verifyEnroll(null, e.context), "bad_message");
	});

	it("rejects a broker sender id that does not match the key", async () => {
		const e = await enroll();
		await rejectsWith(verifyEnroll(e.message, { ...e.context, senderId: await fingerprint(randomBytes(91)) }), "enroll_failed");
	});

	it("rejects a tampered nonce or swapped key", async () => {
		const e = await enroll();
		await rejectsWith(verifyEnroll({ ...e.message, n: encodeB64u(randomBytes(32)) }, e.context), "enroll_failed");
		const other = await generateSigningKey(false);
		const otherSpki = await exportPublicKey(other.publicKey);
		await rejectsWith(
			verifyEnroll({ ...e.message, key: encodeB64u(otherSpki) }, { ...e.context, senderId: await fingerprint(otherSpki) }),
			"enroll_failed",
		);
	});

	it("rejects a valid invite proof carrying a signature from a different key", async () => {
		const e = await enroll();
		const impostor = await generateSigningKey(false);
		const nonce = randomBytes(32);
		const transcript = encodeTranscript([PROTOCOL, "enroll", e.room, e.invite, e.deviceSpki, nonce]);
		const macKey = await subtle.importKey("raw", e.secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
		const mac = new Uint8Array(await subtle.sign("HMAC", macKey, transcript));
		const sig = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, impostor.privateKey, transcript));
		const message = { k: "enroll", inv: e.invite, key: encodeB64u(e.deviceSpki), n: encodeB64u(nonce), mac: encodeB64u(mac), sig: encodeB64u(sig) };
		await rejectsWith(verifyEnroll(message, e.context), "bad_signature");
	});

	it("rejects forged, mismatched and failure acks on the device", async () => {
		const e = await enroll();
		const args = [e.pairing, e.enrolledDeviceSpki, e.nonce] as const;
		const imposterHost = await generateSigningKey(true);
		const forged = await signEnrolled(imposterHost.privateKey, { room: e.room, invite: e.invite, deviceSpki: e.deviceSpki, nonce: e.nonce });
		await rejectsWith(verifyEnrolled(...args, forged), "bad_signature");
		const otherNonce = await signEnrolled(e.host.privateKey, { room: e.room, invite: e.invite, deviceSpki: e.deviceSpki, nonce: randomBytes(32) });
		await rejectsWith(verifyEnrolled(...args, otherNonce), "bad_signature");
		await rejectsWith(verifyEnrolled(...args, { k: "enroll_failed" }), "enroll_failed");
		await rejectsWith(verifyEnrolled(...args, { k: "enrolled" }), "bad_message");
		await rejectsWith(verifyEnrolled(...args, null), "bad_message");
	});
});

describe("session handshake", () => {
	it("derives matching channels and exchanges application records", async () => {
		const s = await establish();
		assert.equal(s.deviceChannel.th, s.hostChannel.th);
		assert.equal(s.deviceChannel.active, true);
		assert.equal(s.hostChannel.active, true);
		const req: AppMessage = { type: "req", id: 1, method: "GET", path: "/api/x", headers: { accept: "text/event-stream" } };
		const rec = await s.deviceChannel.seal(req);
		assert.equal(rec.c, 1);
		assert.deepEqual(await s.hostChannel.open(rec), req);
		const res: AppMessage = { type: "res", id: 1, status: 200, headers: { "content-type": "text/plain" } };
		const back = await s.hostChannel.seal(res);
		assert.equal(back.c, 1);
		assert.deepEqual(await s.deviceChannel.open(back), res);
	});

	it("does not allow application records before both fins", async () => {
		const ctx = await setup();
		const handshaker = new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki });
		const accepted = await acceptHandshake(await handshaker.start(), { host: ctx.host, hostSpki: ctx.hostSpki, deviceSpki: ctx.deviceSpki });
		const deviceChannel = await handshaker.complete(accepted.hs2);
		assert.equal(deviceChannel.active, false);
		await rejectsWith(deviceChannel.seal({ type: "ping" }), "not_active");
		const fin = await deviceChannel.sealFin();
		await rejectsWith(deviceChannel.seal({ type: "ping" }), "not_active");
		await rejectsWith(deviceChannel.sealFin(), "not_active");
		assert.equal(fin.c, 0);
		const hostChannel = accepted.channel!;
		assert.equal(hostChannel.established, false);
		await hostChannel.open(fin);
		assert.equal(hostChannel.established, true);
		await rejectsWith(hostChannel.seal({ type: "pong" }), "not_active");
	});

	it("rejects a swapped ephemeral key in hs1", async () => {
		const ctx = await setup();
		const handshaker = new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki });
		const hs1 = await handshaker.start();
		const other = await new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki }).start();
		const options = { host: ctx.host, hostSpki: ctx.hostSpki, deviceSpki: ctx.deviceSpki };
		await rejectsWith(acceptHandshake({ ...hs1, e: other.e }, options), "bad_signature");
		await rejectsWith(acceptHandshake({ ...hs1, n: other.n }, options), "bad_signature");
		await rejectsWith(acceptHandshake({ ...hs1, sid: other.sid }, options), "bad_signature");
		await rejectsWith(acceptHandshake({ ...hs1, api: 9 }, options), "bad_signature");
		await rejectsWith(acceptHandshake({ ...hs1, extra: 1 }, options), "bad_message");
	});

	it("rejects hs1 for the wrong room or the wrong device identity", async () => {
		const ctx = await setup();
		const handshaker = new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki });
		const hs1 = await handshaker.start();
		const otherHost = await generateSigningKey(true);
		const otherHostSpki = await exportPublicKey(otherHost.publicKey);
		await rejectsWith(acceptHandshake(hs1, { host: otherHost, hostSpki: otherHostSpki, deviceSpki: ctx.deviceSpki }), "bad_signature");
		const otherDevice = await generateSigningKey(false);
		const otherDeviceSpki = await exportPublicKey(otherDevice.publicKey);
		await rejectsWith(acceptHandshake(hs1, { host: ctx.host, hostSpki: ctx.hostSpki, deviceSpki: otherDeviceSpki }), "bad_signature");
	});

	it("rejects hs2 signed by a different host key and tampered hs2 fields", async () => {
		const ctx = await setup();
		const options = { host: ctx.host, hostSpki: ctx.hostSpki, deviceSpki: ctx.deviceSpki };
		const run = async () => {
			const handshaker = new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki });
			const accepted = await acceptHandshake(await handshaker.start(), options);
			return { handshaker, hs2: accepted.hs2 };
		};
		const wrongHost = await generateSigningKey(true);
		const pinnedWrong = new DeviceHandshaker({ device: ctx.device, hostSpki: await exportPublicKey(wrongHost.publicKey) });
		const hs1 = await pinnedWrong.start();
		const accepted = await acceptHandshake(hs1, options).catch((error) => error);
		assert.equal((accepted as ProtocolError).code, "bad_signature");

		const a = await run();
		const other = await run();
		await rejectsWith(a.handshaker.complete({ ...a.hs2, e: other.hs2.e }), "bad_signature");
		const b = await run();
		await rejectsWith(b.handshaker.complete({ ...b.hs2, n: other.hs2.n }), "bad_signature");
		const c = await run();
		await rejectsWith(c.handshaker.complete({ ...c.hs2, sig: other.hs2.sig }), "bad_signature");
		const d = await run();
		await rejectsWith(d.handshaker.complete({ ...d.hs2, k: "hs1" }), "bad_message");
	});

	it("rejects a fully formed hs2 signed by an impostor host key", async () => {
		const ctx = await setup();
		const impostor = await generateSigningKey(true);
		const handshaker = new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki });
		const hs2 = await forgeHs2(ctx, await handshaker.start(), impostor.privateKey, API_COMPAT);
		await rejectsWith(handshaker.complete(hs2), "bad_signature");
	});

	it("rejects unknown, replayed and expired sids", async () => {
		const ctx = await setup();
		let clock = 1_000_000;
		const options = { host: ctx.host, hostSpki: ctx.hostSpki, deviceSpki: ctx.deviceSpki };
		const handshaker = new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki, now: () => clock });
		const accepted = await acceptHandshake(await handshaker.start(), options);
		const stranger = await acceptHandshake(
			await new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki }).start(),
			options,
		);
		await rejectsWith(handshaker.complete(stranger.hs2), "unknown_session");
		await handshaker.complete(accepted.hs2);
		await rejectsWith(handshaker.complete(accepted.hs2), "unknown_session");
		const late = await acceptHandshake(await handshaker.start(), options);
		clock += 31_000;
		await rejectsWith(handshaker.complete(late.hs2), "unknown_session");
	});

	it("reports an incompatible host api distinctly", async () => {
		const ctx = await setup();
		const handshaker = new DeviceHandshaker({ device: ctx.device, hostSpki: ctx.hostSpki });
		const hs2 = await forgeHs2(ctx, await handshaker.start(), ctx.host.privateKey, API_COMPAT + 1);
		const error = await rejectsWith(handshaker.complete(hs2), "incompatible_api");
		assert.equal(error.peerApi, API_COMPAT + 1);
	});

	it("lets the host answer an incompatible device without creating a channel", async () => {
		const ctx = await setup();
		const ephemeral = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
		const e = new Uint8Array(await subtle.exportKey("raw", ephemeral.publicKey));
		const sid = randomBytes(16);
		const n = randomBytes(32);
		const api = API_COMPAT + 1;
		const transcript = encodeTranscript([PROTOCOL, "hs1", ctx.room, ctx.deviceId, sid, e, n, api]);
		const sig = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, ctx.device.privateKey, transcript));
		const hs1 = { k: "hs1", sid: encodeB64u(sid), e: encodeB64u(e), n: encodeB64u(n), api, sig: encodeB64u(sig) };
		const result = await acceptHandshake(hs1, { host: ctx.host, hostSpki: ctx.hostSpki, deviceSpki: ctx.deviceSpki });
		assert.equal(result.channel, null);
		assert.equal(result.peerApi, api);
		assert.equal(result.hs2.api, API_COMPAT);
	});

	it("rejects a fin with the wrong transcript hash and closes the channel", async () => {
		const keys = await channelPair();
		const mismatched = new Channel({
			role: "host",
			sid: decodeB64u(keys.device.sid),
			th: randomBytes(32),
			d2h: keys.d2h,
			h2d: keys.h2d,
			now: Date.now,
		});
		await rejectsWith(mismatched.open(await keys.device.sealFin()), "fin_mismatch");
		assert.equal(mismatched.closed, true);
		await rejectsWith(mismatched.open({ k: "rec", sid: mismatched.sid, c: 1, d: "AAAA" }), "closed");
		const agreeing = await channelPair();
		assert.deepEqual(await agreeing.host.open(await agreeing.device.sealFin()), { type: "fin", th: agreeing.device.th });
	});

	it("derives independent keys per session", async () => {
		const a = await establish();
		const b = await establish();
		assert.notEqual(a.deviceChannel.th, b.deviceChannel.th);
		const rec = await a.deviceChannel.seal({ type: "ping" });
		await rejectsWith(b.hostChannel.open({ ...rec, sid: b.hostChannel.sid }), "decrypt_failed");
	});
});

describe("records", () => {
	async function active(options: Parameters<typeof establish>[0] = {}) {
		return establish(options);
	}

	it("opens records strictly in order", async () => {
		const s = await active();
		const recs: Rec[] = [];
		for (let i = 0; i < 5; i++) recs.push(await s.deviceChannel.seal({ type: "name", name: `n${i}` }));
		assert.deepEqual(recs.map((r) => r.c), [1, 2, 3, 4, 5]);
		for (let i = 0; i < 5; i++) assert.deepEqual(await s.hostChannel.open(recs[i]), { type: "name", name: `n${i}` });
	});

	it("treats a replayed counter as fatal", async () => {
		const s = await active();
		const rec = await s.deviceChannel.seal({ type: "ping" });
		await s.hostChannel.open(rec);
		await rejectsWith(s.hostChannel.open(rec), "out_of_order");
		assert.equal(s.hostChannel.closed, true);
		await rejectsWith(s.hostChannel.open(await s.deviceChannel.seal({ type: "ping" })), "closed");
	});

	it("treats reordering as fatal", async () => {
		const s = await active();
		const first = await s.deviceChannel.seal({ type: "ping" });
		const second = await s.deviceChannel.seal({ type: "ping" });
		await rejectsWith(s.hostChannel.open(second), "out_of_order");
		assert.equal(s.hostChannel.closed, true);
		await rejectsWith(s.hostChannel.open(first), "closed");
	});

	it("rejects tampering with ciphertext, counter and session id", async () => {
		const attempts: ((rec: Rec) => Record<string, unknown>)[] = [
			(rec) => ({ ...rec, d: (rec.d[0] === "A" ? "B" : "A") + rec.d.slice(1) }),
			(rec) => ({ ...rec, c: rec.c + 1 }),
			(rec) => ({ ...rec, c: rec.c - 1 }),
			(rec) => ({ ...rec, sid: encodeB64u(randomBytes(16)) }),
			(rec) => ({ ...rec, k: "x" }),
			(rec) => ({ ...rec, d: rec.d.slice(0, -4) }),
			(rec) => ({ ...rec, extra: true }),
		];
		for (const tamper of attempts) {
			const s = await active();
			const rec = await s.deviceChannel.seal({ type: "ping" });
			await assert.rejects(s.hostChannel.open(tamper(rec)), ProtocolError);
			assert.equal(s.hostChannel.closed, true);
		}
	});

	it("binds the session id into the authenticated data", async () => {
		const pair = await channelPair();
		const sibling = new Channel({
			role: "host",
			sid: randomBytes(16),
			th: pair.th,
			d2h: pair.d2h,
			h2d: pair.h2d,
			now: Date.now,
		});
		const rec = await pair.device.sealFin();
		await rejectsWith(sibling.open({ ...rec, sid: sibling.sid }), "decrypt_failed");
		assert.deepEqual(await pair.host.open(rec), { type: "fin", th: pair.device.th });
	});

	it("rejects reflecting a sent record back at its sender", async () => {
		const pair = await channelPair({ sameKeys: true });
		const rec = await pair.device.sealFin();
		await rejectsWith(pair.device.open(rec), "decrypt_failed");
		const hostRec = await (await channelPair({ sameKeys: true })).host.sealFin();
		const other = await channelPair({ sameKeys: true });
		await rejectsWith(other.host.open({ ...hostRec, sid: other.host.sid }), "decrypt_failed");
	});

	it("enforces plaintext limits", async () => {
		const s = await active();
		const body = encodeB64u(new Uint8Array(MAX_REQUEST_BODY_BYTES));
		const biggest: AppMessage = {
			type: "req",
			id: 4294967295,
			method: "POST",
			path: "/" + "a".repeat(1023),
			headers: { "content-type": "x".repeat(256), accept: "x".repeat(256), "last-event-id": "x".repeat(256) },
			body,
		};
		const rec = await s.deviceChannel.seal(biggest);
		assert.ok(decodeB64u(rec.d).length - 16 <= MAX_DEVICE_RECORD_BYTES);
		assert.deepEqual(await s.hostChannel.open(rec), biggest);
		const over = encodeB64u(new Uint8Array(MAX_REQUEST_BODY_BYTES + 1));
		await rejectsWith(s.deviceChannel.seal({ type: "req", id: 2, method: "POST", path: "/x", body: over }), "too_large");
		assert.equal(s.deviceChannel.closed, false);
		const oversized = { ...rec, c: 2, d: encodeB64u(new Uint8Array(MAX_DEVICE_RECORD_BYTES + 17)) };
		await rejectsWith(s.hostChannel.open(oversized), "too_large");
	});

	it("fits a full streamed data chunk and a request with every header at its cap", async () => {
		const s = await active();
		const chunk: AppMessage = { type: "data", id: 4294967295, d: encodeB64u(new Uint8Array(MAX_REQUEST_BODY_BYTES).fill(255)) };
		const chunkRec = await s.deviceChannel.seal(chunk);
		assert.ok(decodeB64u(chunkRec.d).length - 16 <= MAX_DEVICE_RECORD_BYTES);
		assert.ok(JSON.stringify({ t: "msg", body: JSON.stringify(chunkRec) }).length <= MAX_DEVICE_FRAME_BYTES);
		assert.deepEqual(await s.hostChannel.open(chunkRec), chunk);
		const widest: AppMessage = {
			type: "req",
			id: 4294967295,
			method: "POST",
			path: "/" + "\\".repeat(1023),
			headers: {
				"content-type": "\\".repeat(256),
				accept: "\\".repeat(256),
				"last-event-id": "\\".repeat(256),
				"x-dictation-config": "\\".repeat(8192),
			},
			stream: true,
		};
		const widestRec = await s.deviceChannel.seal(widest);
		assert.ok(decodeB64u(widestRec.d).length - 16 <= MAX_DEVICE_RECORD_BYTES);
		assert.ok(JSON.stringify({ t: "msg", body: JSON.stringify(widestRec) }).length <= MAX_DEVICE_FRAME_BYTES);
		assert.deepEqual(await s.hostChannel.open(widestRec), widest);
	});

	it("requires a rekey at the record limit and at the age limit", async () => {
		const limited = await active({ maxRecords: 3 });
		for (let i = 0; i < 2; i++) await limited.hostChannel.open(await limited.deviceChannel.seal({ type: "ping" }));
		await rejectsWith(limited.deviceChannel.seal({ type: "ping" }), "rekey");
		assert.equal(limited.deviceChannel.closed, true);

		let clock = 5_000_000;
		const aged = await active({ now: () => clock });
		const ok = await aged.deviceChannel.seal({ type: "ping" });
		clock += MAX_SESSION_AGE_MS;
		await aged.hostChannel.open(ok);
		const late = await aged.deviceChannel.seal({ type: "ping" });
		clock += 1;
		await rejectsWith(aged.deviceChannel.seal({ type: "ping" }), "rekey");
		await rejectsWith(aged.hostChannel.open(late), "rekey");
	});

	it("assigns strictly increasing counters to concurrent seals and opens in order", async () => {
		const s = await active();
		const count = 200;
		const recs = await Promise.all(Array.from({ length: count }, (_, i) => s.deviceChannel.seal({ type: "name", name: `n${i}` })));
		assert.deepEqual(recs.map((r) => r.c), Array.from({ length: count }, (_, i) => i + 1));
		const opened = await Promise.all(recs.map((rec) => s.hostChannel.open(rec)));
		assert.deepEqual(opened, Array.from({ length: count }, (_, i) => ({ type: "name", name: `n${i}` })));
		const mixed = await Promise.all([
			s.hostChannel.seal({ type: "pong" }),
			s.hostChannel.seal({ type: "revoked" }),
			s.hostChannel.seal({ type: "pong" }),
		]);
		assert.deepEqual(mixed.map((r) => r.c), [1, 2, 3]);
	});

	it("fails every queued open after a fatal error", async () => {
		const s = await active();
		const first = await s.deviceChannel.seal({ type: "ping" });
		const second = await s.deviceChannel.seal({ type: "ping" });
		const results = await Promise.allSettled([s.hostChannel.open(second), s.hostChannel.open(first)]);
		assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected"]);
	});
});

describe("application messages", () => {
	it("pins the compat version and streamed upload cap", () => {
		assert.equal(API_COMPAT, 2);
		assert.equal(MAX_STREAMED_REQUEST_BYTES, 20 * 1024 * 1024);
	});

	it("accepts the documented device and host messages", () => {
		const device: unknown[] = [
			{ type: "req", id: 0, method: "DELETE", path: "/api/a?b=1" },
			{ type: "req", id: 1, method: "PUT", path: "/x", headers: { "content-type": "application/json" }, body: encodeB64u(new Uint8Array(3)) },
			{ type: "cancel", id: 3 },
			{ type: "name", name: "Pixel" },
			{ type: "ping" },
			{ type: "req", id: 4, method: "POST", path: "/x", stream: true },
			{ type: "req", id: 5, method: "PUT", path: "/x", headers: { "x-dictation-config": "x".repeat(8192) }, stream: true },
			{ type: "data", id: 4, d: encodeB64u(new Uint8Array(MAX_REQUEST_BODY_BYTES)) },
			{ type: "data", id: 4, d: "" },
			{ type: "end", id: 4 },
		];
		for (const message of device) assert.deepEqual(parseAppMessage(message, "device"), message);
		const host: unknown[] = [
			{ type: "res", id: 1, status: 204, headers: { "x-a": "b" } },
			{ type: "data", id: 1, d: encodeB64u(new Uint8Array(4)) },
			{ type: "end", id: 1 },
			{ type: "end", id: 1, error: "boom" },
			{ type: "pong" },
			{ type: "revoked" },
		];
		for (const message of host) assert.deepEqual(parseAppMessage(message, "host"), message);
	});

	it("rejects invalid messages", () => {
		const device: unknown[] = [
			{ type: "req", id: 1, method: "PATCH", path: "/x" },
			{ type: "req", id: 1, method: "GET", path: "x" },
			{ type: "req", id: 1, method: "GET", path: "//evil.test/x" },
			{ type: "req", id: 1, method: "GET", path: "/a b" },
			{ type: "req", id: 1, method: "GET", path: "/" + "a".repeat(1024) },
			{ type: "req", id: -1, method: "GET", path: "/x" },
			{ type: "req", id: 1.5, method: "GET", path: "/x" },
			{ type: "req", id: 1, method: "GET", path: "/x", extra: 1 },
			{ type: "req", id: 1, method: "GET", path: "/x", headers: { cookie: "a=b" } },
			{ type: "req", id: 1, method: "GET", path: "/x", headers: { Accept: "x" } },
			{ type: "req", id: 1, method: "GET", path: "/x", headers: { accept: "a\r\nb: c" } },
			{ type: "req", id: 1, method: "POST", path: "/x", body: "***" },
			{ type: "req", id: 1, method: "POST", path: "/x", body: encodeB64u(new Uint8Array(3)), stream: true },
			{ type: "req", id: 1, method: "GET", path: "/x", stream: true },
			{ type: "req", id: 1, method: "DELETE", path: "/x", stream: true },
			{ type: "req", id: 1, method: "POST", path: "/x", stream: false },
			{ type: "req", id: 1, method: "POST", path: "/x", stream: "true" },
			{ type: "req", id: 1, method: "POST", path: "/x", headers: { "x-dictation-config": "x".repeat(8193) } },
			{ type: "req", id: 1, method: "POST", path: "/x", headers: { "content-type": "x".repeat(257) } },
			{ type: "req", id: 1, method: "POST", path: "/x", headers: { "x-dictation-config": "a\nb" } },
			{ type: "req", id: 1, method: "POST", path: "/x", headers: { "x-other": "1" } },
			{ type: "data", id: 1, d: encodeB64u(new Uint8Array(MAX_REQUEST_BODY_BYTES + 1)) },
			{ type: "data", id: 1 },
			{ type: "data", id: 1, d: "***" },
			{ type: "data", id: 1, d: "AA", extra: 1 },
			{ type: "end", id: 1, error: "boom" },
			{ type: "end" },
			{ type: "end", id: -1 },
			{ type: "cancel" },
			{ type: "name", name: "x".repeat(65) },
			{ type: "name", name: "a\nb" },
			{ type: "ping", extra: 1 },
			{ type: "pong" },
			{ type: "fin", th: "x" },
			{ type: 5 },
			null,
			[],
		];
		for (const message of device) assert.throws(() => parseAppMessage(message, "device"), ProtocolError, JSON.stringify(message));
		const host: unknown[] = [
			{ type: "res", id: 1, status: 99, headers: {} },
			{ type: "res", id: 1, status: 200 },
			{ type: "res", id: 1, status: 200, headers: { A: "b" } },
			{ type: "data", id: 1, d: encodeB64u(new Uint8Array(32 * 1024 + 1)) },
			{ type: "end", id: 1, error: 5 },
			{ type: "pong", x: 1 },
			{ type: "ping" },
			{ type: "req", id: 1, method: "GET", path: "/x" },
		];
		for (const message of host) assert.throws(() => parseAppMessage(message, "host"), ProtocolError, JSON.stringify(message));
	});
});
