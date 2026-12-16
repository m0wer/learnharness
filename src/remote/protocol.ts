export const PROTOCOL = "lh-remote/1";
export const API_COMPAT = 2;
export const MAX_RECORD_BYTES = 48 * 1024;
export const MAX_DEVICE_RECORD_BYTES = 40 * 1024;
export const MAX_DEVICE_FRAME_BYTES = 64 * 1024;
export const MAX_HOST_FRAME_BYTES = 96 * 1024;
export const MAX_REQUEST_BODY_BYTES = 28 * 1024;
export const MAX_STREAMED_REQUEST_BYTES = 20 * 1024 * 1024;
export const MAX_DATA_CHUNK_BYTES = 32 * 1024;
export const MAX_RECORDS_PER_DIRECTION = 2 ** 32;
export const MAX_SESSION_AGE_MS = 12 * 60 * 60 * 1000;
export const HANDSHAKE_TTL_MS = 30_000;

export type Role = "host" | "device";
export type Direction = "d2h" | "h2d";

export type ProtocolErrorCode =
	| "bad_pairing"
	| "bad_message"
	| "bad_signature"
	| "bad_key"
	| "enroll_failed"
	| "unknown_session"
	| "incompatible_api"
	| "fin_mismatch"
	| "out_of_order"
	| "decrypt_failed"
	| "too_large"
	| "not_active"
	| "rekey"
	| "closed";

export class ProtocolError extends Error {
	code: ProtocolErrorCode;
	peerApi: number | null;
	constructor(code: ProtocolErrorCode, message?: string, peerApi?: number) {
		super(message ?? code);
		this.name = "ProtocolError";
		this.code = code;
		this.peerApi = peerApi ?? null;
	}
}

function fail(code: ProtocolErrorCode, message?: string): never {
	throw new ProtocolError(code, message);
}

function subtle(): SubtleCrypto {
	return globalThis.crypto.subtle;
}

function buf(bytes: Uint8Array): BufferSource {
	return bytes as BufferSource;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export type Bytes = Uint8Array<ArrayBuffer>;

export function randomBytes(length: number): Bytes {
	return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

export function utf8Encode(text: string): Bytes {
	return textEncoder.encode(text) as Bytes;
}

export function utf8Decode(bytes: Uint8Array): string {
	return textDecoder.decode(bytes);
}

const B64U_PATTERN = /^[A-Za-z0-9_-]*$/;

export function encodeB64u(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeB64u(text: string): Bytes {
	if (typeof text !== "string" || !B64U_PATTERN.test(text) || text.length % 4 === 1) {
		fail("bad_message", "invalid base64url");
	}
	const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	if (encodeB64u(bytes) !== text) fail("bad_message", "non-canonical base64url");
	return bytes;
}

function decodeB64uSized(text: unknown, size: number, what: string): Uint8Array {
	if (typeof text !== "string") fail("bad_message", `${what} must be a string`);
	const bytes = decodeB64u(text);
	if (bytes.length !== size) fail("bad_message", `${what} must be ${size} bytes`);
	return bytes;
}

export type TranscriptField = string | Uint8Array | number;

export function encodeTranscript(fields: TranscriptField[]): Bytes {
	const parts: Uint8Array[] = [];
	let total = 0;
	for (const field of fields) {
		let tag: number;
		let payload: Uint8Array;
		if (typeof field === "string") {
			tag = 0;
			payload = textEncoder.encode(field);
		} else if (typeof field === "number") {
			if (!Number.isSafeInteger(field) || field < 0) fail("bad_message", "transcript number must be a non-negative integer");
			tag = 2;
			payload = new Uint8Array(8);
			new DataView(payload.buffer).setBigUint64(0, BigInt(field));
		} else {
			tag = 1;
			payload = field;
		}
		const part = new Uint8Array(5 + payload.length);
		part[0] = tag;
		new DataView(part.buffer).setUint32(1, payload.length);
		part.set(payload, 5);
		parts.push(part);
		total += part.length;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

const SPKI_P256_BYTES = 91;

export async function generateSigningKey(extractable: boolean): Promise<CryptoKeyPair> {
	return (await subtle().generateKey({ name: "ECDSA", namedCurve: "P-256" }, extractable, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
}

export async function exportPublicKey(key: CryptoKey): Promise<Bytes> {
	return new Uint8Array(await subtle().exportKey("spki", key));
}

export async function importPublicKey(spki: Uint8Array): Promise<CryptoKey> {
	if (spki.length !== SPKI_P256_BYTES) fail("bad_key", "unexpected public key size");
	try {
		return await subtle().importKey("spki", buf(spki), { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
	} catch {
		return fail("bad_key", "invalid public key");
	}
}

export async function exportSigningKeyJwk(pair: CryptoKeyPair): Promise<JsonWebKey> {
	return await subtle().exportKey("jwk", pair.privateKey);
}

export async function importSigningKeyJwk(jwk: JsonWebKey, extractable: boolean): Promise<CryptoKeyPair> {
	if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d || !jwk.x || !jwk.y) fail("bad_key", "invalid signing key");
	const algorithm = { name: "ECDSA", namedCurve: "P-256" };
	const privateKey = await subtle().importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d }, algorithm, extractable, [
		"sign",
	]);
	const publicKey = await subtle().importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, algorithm, true, ["verify"]);
	return { privateKey, publicKey };
}

export async function fingerprint(spki: Uint8Array): Promise<string> {
	return encodeB64u(new Uint8Array(await subtle().digest("SHA-256", buf(spki))));
}

async function signBytes(key: CryptoKey, data: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await subtle().sign({ name: "ECDSA", hash: "SHA-256" }, key, buf(data)));
}

async function verifyBytes(spki: Uint8Array, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
	if (signature.length !== 64) return false;
	const key = await importPublicKey(spki);
	return subtle().verify({ name: "ECDSA", hash: "SHA-256" }, key, buf(signature), buf(data));
}

async function requireValid(spki: Uint8Array, signature: Uint8Array, data: Uint8Array): Promise<void> {
	if (!(await verifyBytes(spki, signature, data))) fail("bad_signature", "signature verification failed");
}

export type BrokerProofFields = { role: Role; room: string; nonce: Uint8Array };

function brokerProofTranscript(fields: BrokerProofFields): Uint8Array {
	return encodeTranscript([PROTOCOL, "broker-proof", fields.role, fields.room, fields.nonce]);
}

export function signBrokerProof(key: CryptoKey, fields: BrokerProofFields): Promise<Uint8Array> {
	return signBytes(key, brokerProofTranscript(fields));
}

export async function verifyBrokerProof(spki: Uint8Array, signature: Uint8Array, fields: BrokerProofFields): Promise<boolean> {
	try {
		return await verifyBytes(spki, signature, brokerProofTranscript(fields));
	} catch {
		return false;
	}
}

const INVITE_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const PAIRING_PREFIX = "lh1.";
const MAX_RELAY_URL_LENGTH = 256;
const MAX_PAIRING_LENGTH = 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export type Pairing = {
	relay: string;
	host: Uint8Array;
	invite: string;
	secret: Uint8Array;
	expires: number;
};

export function newInviteId(): string {
	return encodeB64u(randomBytes(16));
}

function validateRelayUrl(relay: unknown): string {
	if (typeof relay !== "string" || relay.length > MAX_RELAY_URL_LENGTH) fail("bad_pairing", "invalid relay url");
	let url: URL;
	try {
		url = new URL(relay);
	} catch {
		return fail("bad_pairing", "invalid relay url");
	}
	const secure = url.protocol === "wss:" || (url.protocol === "ws:" && LOOPBACK_HOSTS.has(url.hostname));
	if (!secure || !url.hostname || url.username || url.password || url.hash || url.search) {
		fail("bad_pairing", "relay must be a plain wss:// url");
	}
	return relay;
}

function validatePairing(pairing: Pairing): void {
	validateRelayUrl(pairing.relay);
	if (pairing.host.length !== SPKI_P256_BYTES) fail("bad_pairing", "invalid host key");
	if (!INVITE_PATTERN.test(pairing.invite) || decodeB64u(pairing.invite).length !== 16) fail("bad_pairing", "invalid invite id");
	if (pairing.secret.length !== 32) fail("bad_pairing", "invalid secret");
	if (!Number.isSafeInteger(pairing.expires) || pairing.expires <= 0) fail("bad_pairing", "invalid expiry");
}

export function encodePairing(pairing: Pairing): string {
	validatePairing(pairing);
	const json = JSON.stringify({
		v: 1,
		r: pairing.relay,
		h: encodeB64u(pairing.host),
		i: pairing.invite,
		s: encodeB64u(pairing.secret),
		x: pairing.expires,
	});
	return PAIRING_PREFIX + encodeB64u(utf8Encode(json));
}

export function decodePairing(text: string): Pairing {
	if (typeof text !== "string" || text.length > MAX_PAIRING_LENGTH || !text.startsWith(PAIRING_PREFIX)) {
		fail("bad_pairing", "not a pairing code");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(utf8Decode(decodeB64u(text.slice(PAIRING_PREFIX.length))));
	} catch {
		return fail("bad_pairing", "malformed pairing code");
	}
	if (!isRecord(parsed) || !hasExactKeys(parsed, ["v", "r", "h", "i", "s", "x"]) || parsed.v !== 1) {
		fail("bad_pairing", "malformed pairing code");
	}
	if (typeof parsed.h !== "string" || typeof parsed.s !== "string" || typeof parsed.i !== "string" || typeof parsed.x !== "number") {
		fail("bad_pairing", "malformed pairing code");
	}
	let host: Uint8Array;
	let secret: Uint8Array;
	try {
		host = decodeB64u(parsed.h);
		secret = decodeB64u(parsed.s);
	} catch {
		return fail("bad_pairing", "malformed pairing code");
	}
	const pairing: Pairing = { relay: parsed.r as string, host, invite: parsed.i, secret, expires: parsed.x };
	validatePairing(pairing);
	return pairing;
}

export function pairingRoom(pairing: Pairing): Promise<string> {
	return fingerprint(pairing.host);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
	const present = Object.keys(value);
	return present.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function hasKeysWithin(value: Record<string, unknown>, required: string[], optional: string[]): boolean {
	const keys = Object.keys(value);
	return required.every((key) => Object.hasOwn(value, key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}

export type EnrollMessage = { k: "enroll"; inv: string; key: string; n: string; mac: string; sig: string };
export type EnrolledMessage = { k: "enrolled"; sig: string };
export type EnrollFailedMessage = { k: "enroll_failed" };

function enrollTranscript(room: string, invite: string, deviceSpki: Uint8Array, nonce: Uint8Array): Uint8Array {
	return encodeTranscript([PROTOCOL, "enroll", room, invite, deviceSpki, nonce]);
}

function enrolledTranscript(room: string, invite: string, deviceSpki: Uint8Array, nonce: Uint8Array): Uint8Array {
	return encodeTranscript([PROTOCOL, "enrolled", room, invite, deviceSpki, nonce]);
}

async function hmacKey(secret: Uint8Array): Promise<CryptoKey> {
	return subtle().importKey("raw", buf(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function createEnroll(
	pairing: Pairing,
	device: CryptoKeyPair,
): Promise<{ message: EnrollMessage; deviceSpki: Uint8Array; nonce: Uint8Array }> {
	validatePairing(pairing);
	const room = await pairingRoom(pairing);
	const deviceSpki = await exportPublicKey(device.publicKey);
	const nonce = randomBytes(32);
	const transcript = enrollTranscript(room, pairing.invite, deviceSpki, nonce);
	const mac = new Uint8Array(await subtle().sign("HMAC", await hmacKey(pairing.secret), buf(transcript)));
	const sig = await signBytes(device.privateKey, transcript);
	return {
		message: { k: "enroll", inv: pairing.invite, key: encodeB64u(deviceSpki), n: encodeB64u(nonce), mac: encodeB64u(mac), sig: encodeB64u(sig) },
		deviceSpki,
		nonce,
	};
}

export function parseEnroll(value: unknown): EnrollMessage {
	if (!isRecord(value) || !hasExactKeys(value, ["k", "inv", "key", "n", "mac", "sig"]) || value.k !== "enroll") {
		fail("bad_message", "malformed enroll");
	}
	for (const key of ["inv", "key", "n", "mac", "sig"]) {
		if (typeof value[key] !== "string") fail("bad_message", "malformed enroll");
	}
	return value as EnrollMessage;
}

export type EnrollContext = { room: string; invite: string; secret: Uint8Array; senderId: string };

export async function verifyEnroll(
	value: unknown,
	context: EnrollContext,
): Promise<{ deviceSpki: Uint8Array; deviceId: string; nonce: Uint8Array }> {
	const message = parseEnroll(value);
	if (message.inv !== context.invite) fail("enroll_failed", "invite mismatch");
	const deviceSpki = decodeB64u(message.key);
	const nonce = decodeB64uSized(message.n, 32, "nonce");
	const mac = decodeB64uSized(message.mac, 32, "mac");
	const sig = decodeB64uSized(message.sig, 64, "signature");
	const deviceId = await fingerprint(deviceSpki);
	if (deviceId !== context.senderId) fail("enroll_failed", "sender mismatch");
	await importPublicKey(deviceSpki);
	const transcript = enrollTranscript(context.room, context.invite, deviceSpki, nonce);
	if (!(await subtle().verify("HMAC", await hmacKey(context.secret), buf(mac), buf(transcript)))) {
		fail("enroll_failed", "invite proof mismatch");
	}
	await requireValid(deviceSpki, sig, transcript);
	return { deviceSpki, deviceId, nonce };
}

export async function signEnrolled(
	hostKey: CryptoKey,
	fields: { room: string; invite: string; deviceSpki: Uint8Array; nonce: Uint8Array },
): Promise<EnrolledMessage> {
	const sig = await signBytes(hostKey, enrolledTranscript(fields.room, fields.invite, fields.deviceSpki, fields.nonce));
	return { k: "enrolled", sig: encodeB64u(sig) };
}

export async function verifyEnrolled(
	pairing: Pairing,
	deviceSpki: Uint8Array,
	nonce: Uint8Array,
	value: unknown,
): Promise<void> {
	if (isRecord(value) && value.k === "enroll_failed") fail("enroll_failed", "host rejected enrollment");
	if (!isRecord(value) || !hasExactKeys(value, ["k", "sig"]) || value.k !== "enrolled" || typeof value.sig !== "string") {
		fail("bad_message", "malformed enrolled");
	}
	const room = await pairingRoom(pairing);
	await requireValid(pairing.host, decodeB64uSized(value.sig, 64, "signature"), enrolledTranscript(room, pairing.invite, deviceSpki, nonce));
}

export type Hs1 = { k: "hs1"; sid: string; e: string; n: string; api: number; sig: string };
export type Hs2 = { k: "hs2"; sid: string; e: string; n: string; api: number; sig: string };
export type FinMessage = { type: "fin"; th: string };
export type Rec = { k: "rec"; sid: string; c: number; d: string };

type HsFields = { sid: Uint8Array; e: Uint8Array; n: Uint8Array; api: number };

function t1(room: string, deviceId: string, d: HsFields): Uint8Array {
	return encodeTranscript([PROTOCOL, "hs1", room, deviceId, d.sid, d.e, d.n, d.api]);
}

function t2(room: string, deviceId: string, hostId: string, d: HsFields, h: HsFields): Uint8Array {
	return encodeTranscript([PROTOCOL, "hs2", room, deviceId, hostId, d.sid, d.e, d.n, d.api, h.e, h.n, h.api]);
}

function parseHs(value: unknown, kind: "hs1" | "hs2"): { fields: HsFields; sig: Uint8Array } {
	if (!isRecord(value) || !hasExactKeys(value, ["k", "sid", "e", "n", "api", "sig"]) || value.k !== kind) {
		fail("bad_message", `malformed ${kind}`);
	}
	if (typeof value.api !== "number" || !Number.isSafeInteger(value.api) || value.api < 0) fail("bad_message", "malformed api");
	const e = decodeB64uSized(value.e, 65, "ephemeral key");
	if (e[0] !== 4) fail("bad_message", "ephemeral key must be uncompressed");
	return {
		fields: { sid: decodeB64uSized(value.sid, 16, "sid"), e, n: decodeB64uSized(value.n, 32, "nonce"), api: value.api },
		sig: decodeB64uSized(value.sig, 64, "signature"),
	};
}

async function generateEphemeral(): Promise<{ privateKey: CryptoKey; raw: Uint8Array }> {
	const pair = (await subtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"])) as CryptoKeyPair;
	return { privateKey: pair.privateKey, raw: new Uint8Array(await subtle().exportKey("raw", pair.publicKey)) };
}

async function deriveKeys(
	privateKey: CryptoKey,
	peerRaw: Uint8Array,
	transcript: Uint8Array,
): Promise<{ d2h: CryptoKey; h2d: CryptoKey; th: Uint8Array }> {
	let peer: CryptoKey;
	try {
		peer = await subtle().importKey("raw", buf(peerRaw), { name: "ECDH", namedCurve: "P-256" }, false, []);
	} catch {
		return fail("bad_message", "invalid ephemeral key");
	}
	const shared = new Uint8Array(await subtle().deriveBits({ name: "ECDH", public: peer }, privateKey, 256));
	const th = new Uint8Array(await subtle().digest("SHA-256", buf(transcript)));
	const ikm = await subtle().importKey("raw", buf(shared), "HKDF", false, ["deriveKey"]);
	const derive = (direction: Direction) =>
		subtle().deriveKey(
			{ name: "HKDF", hash: "SHA-256", salt: buf(th), info: buf(utf8Encode(`${PROTOCOL} ${direction}`)) },
			ikm,
			{ name: "AES-GCM", length: 256 },
			false,
			["encrypt", "decrypt"],
		);
	return { d2h: await derive("d2h"), h2d: await derive("h2d"), th };
}

export type Clock = () => number;

export type DeviceHandshakerOptions = {
	device: CryptoKeyPair;
	hostSpki: Uint8Array;
	now?: Clock;
	maxRecords?: number;
};

type PendingHandshake = { fields: HsFields; privateKey: CryptoKey; expires: number };

const MAX_PENDING_HANDSHAKES = 8;

export class DeviceHandshaker {
	#device: CryptoKeyPair;
	#hostSpki: Uint8Array;
	#now: Clock;
	#maxRecords: number | undefined;
	#pending = new Map<string, PendingHandshake>();
	#ids: Promise<{ room: string; deviceId: string; deviceSpki: Uint8Array }> | null = null;

	constructor(options: DeviceHandshakerOptions) {
		this.#device = options.device;
		this.#hostSpki = options.hostSpki;
		this.#now = options.now ?? Date.now;
		this.#maxRecords = options.maxRecords;
	}

	#identity() {
		this.#ids ??= (async () => {
			const deviceSpki = await exportPublicKey(this.#device.publicKey);
			return { room: await fingerprint(this.#hostSpki), deviceId: await fingerprint(deviceSpki), deviceSpki };
		})();
		return this.#ids;
	}

	async start(): Promise<Hs1> {
		const { room, deviceId } = await this.#identity();
		const ephemeral = await generateEphemeral();
		const fields: HsFields = { sid: randomBytes(16), e: ephemeral.raw, n: randomBytes(32), api: API_COMPAT };
		const sig = await signBytes(this.#device.privateKey, t1(room, deviceId, fields));
		const now = this.#now();
		for (const [key, pending] of this.#pending) {
			if (pending.expires <= now) this.#pending.delete(key);
		}
		while (this.#pending.size >= MAX_PENDING_HANDSHAKES) {
			const oldest = this.#pending.keys().next().value;
			if (oldest === undefined) break;
			this.#pending.delete(oldest);
		}
		this.#pending.set(encodeB64u(fields.sid), { fields, privateKey: ephemeral.privateKey, expires: now + HANDSHAKE_TTL_MS });
		return {
			k: "hs1",
			sid: encodeB64u(fields.sid),
			e: encodeB64u(fields.e),
			n: encodeB64u(fields.n),
			api: fields.api,
			sig: encodeB64u(sig),
		};
	}

	async complete(value: unknown): Promise<Channel> {
		const { fields: h, sig } = parseHs(value, "hs2");
		const sidText = (value as Hs2).sid;
		const pending = this.#pending.get(sidText);
		if (!pending || pending.expires <= this.#now()) {
			this.#pending.delete(sidText);
			fail("unknown_session", "no pending handshake for sid");
		}
		this.#pending.delete(sidText);
		const { room, deviceId } = await this.#identity();
		const transcript = t2(room, deviceId, room, pending.fields, h);
		await requireValid(this.#hostSpki, sig, transcript);
		if (h.api !== API_COMPAT) throw new ProtocolError("incompatible_api", "host api version is not compatible", h.api);
		const keys = await deriveKeys(pending.privateKey, h.e, transcript);
		return new Channel({ role: "device", sid: pending.fields.sid, th: keys.th, d2h: keys.d2h, h2d: keys.h2d, now: this.#now, maxRecords: this.#maxRecords });
	}
}

export type AcceptHandshakeOptions = {
	host: CryptoKeyPair;
	hostSpki: Uint8Array;
	deviceSpki: Uint8Array;
	now?: Clock;
	maxRecords?: number;
};

export async function acceptHandshake(
	value: unknown,
	options: AcceptHandshakeOptions,
): Promise<{ hs2: Hs2; channel: Channel | null; peerApi: number }> {
	const { fields: d, sig } = parseHs(value, "hs1");
	const room = await fingerprint(options.hostSpki);
	const deviceId = await fingerprint(options.deviceSpki);
	await requireValid(options.deviceSpki, sig, t1(room, deviceId, d));
	const ephemeral = await generateEphemeral();
	const h: HsFields = { sid: d.sid, e: ephemeral.raw, n: randomBytes(32), api: API_COMPAT };
	const transcript = t2(room, deviceId, room, d, h);
	const hs2: Hs2 = {
		k: "hs2",
		sid: encodeB64u(d.sid),
		e: encodeB64u(h.e),
		n: encodeB64u(h.n),
		api: h.api,
		sig: encodeB64u(await signBytes(options.host.privateKey, transcript)),
	};
	if (d.api !== API_COMPAT) return { hs2, channel: null, peerApi: d.api };
	const keys = await deriveKeys(ephemeral.privateKey, d.e, transcript);
	const channel = new Channel({
		role: "host",
		sid: d.sid,
		th: keys.th,
		d2h: keys.d2h,
		h2d: keys.h2d,
		now: options.now ?? Date.now,
		maxRecords: options.maxRecords,
	});
	return { hs2, channel, peerApi: d.api };
}

export type ReqMessage = {
	type: "req";
	id: number;
	method: "GET" | "POST" | "PUT" | "DELETE";
	path: string;
	headers?: Record<string, string>;
	body?: string;
	stream?: true;
};
export type CancelMessage = { type: "cancel"; id: number };
export type NameMessage = { type: "name"; name: string };
export type PingMessage = { type: "ping" };
export type DeviceMessage = ReqMessage | CancelMessage | NameMessage | PingMessage | DataMessage | EndMessage;

export type ResMessage = { type: "res"; id: number; status: number; headers: Record<string, string> };
export type DataMessage = { type: "data"; id: number; d: string };
export type EndMessage = { type: "end"; id: number; error?: string };
export type PongMessage = { type: "pong" };
export type RevokedMessage = { type: "revoked" };
export type HostMessage = ResMessage | DataMessage | EndMessage | PongMessage | RevokedMessage;

export type AppMessage = DeviceMessage | HostMessage;

const MAX_REQUEST_HEADER_VALUE = 256;
const REQUEST_HEADER_LIMITS = new Map([
	["content-type", MAX_REQUEST_HEADER_VALUE],
	["accept", MAX_REQUEST_HEADER_VALUE],
	["last-event-id", MAX_REQUEST_HEADER_VALUE],
	["x-dictation-config", 8192],
]);
const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const MAX_PATH_LENGTH = 1024;
const MAX_RESPONSE_HEADERS = 32;
const MAX_RESPONSE_HEADER_VALUE = 1024;
const MAX_NAME_LENGTH = 64;
const MAX_END_ERROR_LENGTH = 256;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function requestId(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
		fail("bad_message", "invalid request id");
	}
	return value;
}

function headerMap(value: unknown, allowed: ((name: string) => boolean) | null, maxCount: number, maxValue: number | ((name: string) => number)): Record<string, string> {
	if (!isRecord(value)) fail("bad_message", "invalid headers");
	const names = Object.keys(value);
	if (names.length > maxCount) fail("bad_message", "too many headers");
	const out: Record<string, string> = {};
	for (const name of names) {
		const headerValue = value[name];
		if (!/^[a-z0-9-]{1,64}$/.test(name) || (allowed && !allowed(name))) fail("bad_message", "invalid header name");
		if (typeof headerValue !== "string" || headerValue.length > (typeof maxValue === "number" ? maxValue : maxValue(name)) || CONTROL_CHARS.test(headerValue)) {
			fail("bad_message", "invalid header value");
		}
		out[name] = headerValue;
	}
	return out;
}

function boundedB64u(value: unknown, maxBytes: number): string {
	if (typeof value !== "string") fail("bad_message", "expected base64url");
	if (decodeB64u(value).length > maxBytes) fail("too_large", "payload too large");
	return value;
}

export function parseAppMessage(value: unknown, sender: Role): AppMessage {
	if (!isRecord(value) || typeof value.type !== "string") fail("bad_message", "malformed message");
	const type = value.type;
	if (sender === "device") {
		if (type === "req") {
			if (!hasKeysWithin(value, ["type", "id", "method", "path"], ["headers", "body", "stream"])) fail("bad_message", "malformed req");
			if (typeof value.method !== "string" || !METHODS.has(value.method)) fail("bad_message", "invalid method");
			const path = value.path;
			if (typeof path !== "string" || path.length > MAX_PATH_LENGTH || !path.startsWith("/") || path.startsWith("//") || /[\s\u0000-\u001f\u007f]/.test(path)) {
				fail("bad_message", "invalid path");
			}
			const message: ReqMessage = { type: "req", id: requestId(value.id), method: value.method as ReqMessage["method"], path };
			if (value.headers !== undefined) {
				message.headers = headerMap(
					value.headers,
					(name) => REQUEST_HEADER_LIMITS.has(name),
					REQUEST_HEADER_LIMITS.size,
					(name) => REQUEST_HEADER_LIMITS.get(name) ?? 0,
				);
			}
			if (value.body !== undefined) message.body = boundedB64u(value.body, MAX_REQUEST_BODY_BYTES);
			if (value.stream !== undefined) {
				if (value.stream !== true || message.body !== undefined || (value.method !== "POST" && value.method !== "PUT")) {
					fail("bad_message", "invalid stream request");
				}
				message.stream = true;
			}
			return message;
		}
		if (type === "cancel") {
			if (!hasExactKeys(value, ["type", "id"])) fail("bad_message", "malformed cancel");
			return { type: "cancel", id: requestId(value.id) };
		}
		if (type === "name") {
			if (!hasExactKeys(value, ["type", "name"])) fail("bad_message", "malformed name");
			const name = value.name;
			if (typeof name !== "string" || name.length > MAX_NAME_LENGTH || CONTROL_CHARS.test(name)) fail("bad_message", "invalid name");
			return { type: "name", name };
		}
		if (type === "ping") {
			if (!hasExactKeys(value, ["type"])) fail("bad_message", "malformed ping");
			return { type: "ping" };
		}
		if (type === "data") {
			if (!hasExactKeys(value, ["type", "id", "d"])) fail("bad_message", "malformed data");
			return { type: "data", id: requestId(value.id), d: boundedB64u(value.d, MAX_REQUEST_BODY_BYTES) };
		}
		if (type === "end") {
			if (!hasExactKeys(value, ["type", "id"])) fail("bad_message", "malformed end");
			return { type: "end", id: requestId(value.id) };
		}
		return fail("bad_message", "unknown device message");
	}
	if (type === "res") {
		if (!hasExactKeys(value, ["type", "id", "status", "headers"])) fail("bad_message", "malformed res");
		const status = value.status;
		if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) fail("bad_message", "invalid status");
		return {
			type: "res",
			id: requestId(value.id),
			status,
			headers: headerMap(value.headers, null, MAX_RESPONSE_HEADERS, MAX_RESPONSE_HEADER_VALUE),
		};
	}
	if (type === "data") {
		if (!hasExactKeys(value, ["type", "id", "d"])) fail("bad_message", "malformed data");
		return { type: "data", id: requestId(value.id), d: boundedB64u(value.d, MAX_DATA_CHUNK_BYTES) };
	}
	if (type === "end") {
		if (!hasKeysWithin(value, ["type", "id"], ["error"])) fail("bad_message", "malformed end");
		const message: EndMessage = { type: "end", id: requestId(value.id) };
		if (value.error !== undefined) {
			if (typeof value.error !== "string" || value.error.length > MAX_END_ERROR_LENGTH) fail("bad_message", "invalid error");
			message.error = value.error;
		}
		return message;
	}
	if (type === "pong" || type === "revoked") {
		if (!hasExactKeys(value, ["type"])) fail("bad_message", `malformed ${type}`);
		return { type };
	}
	return fail("bad_message", "unknown host message");
}

export type ChannelInit = {
	role: Role;
	sid: Uint8Array;
	th: Uint8Array;
	d2h: CryptoKey;
	h2d: CryptoKey;
	now: Clock;
	maxRecords?: number;
};

function recordIv(direction: Direction, counter: number): Uint8Array {
	const iv = new Uint8Array(12);
	const view = new DataView(iv.buffer);
	view.setUint32(0, direction === "d2h" ? 1 : 2);
	view.setBigUint64(4, BigInt(counter));
	return iv;
}

export class Channel {
	readonly role: Role;
	readonly sid: string;
	readonly th: string;
	#sidBytes: Uint8Array;
	#keys: { d2h: CryptoKey; h2d: CryptoKey };
	#now: Clock;
	#createdAt: number;
	#sendCounter = 0;
	#recvCounter = 0;
	#finSent = false;
	#peerFin = false;
	#closed = false;
	#sendChain: Promise<unknown> = Promise.resolve();
	#recvChain: Promise<unknown> = Promise.resolve();
	#limit: number;

	constructor(init: ChannelInit) {
		this.role = init.role;
		this.#sidBytes = init.sid;
		this.sid = encodeB64u(init.sid);
		this.th = encodeB64u(init.th);
		this.#keys = { d2h: init.d2h, h2d: init.h2d };
		this.#now = init.now;
		this.#createdAt = init.now();
		this.#limit = init.maxRecords ?? MAX_RECORDS_PER_DIRECTION;
	}

	get active(): boolean {
		return !this.#closed && this.#finSent && this.#peerFin;
	}

	get closed(): boolean {
		return this.#closed;
	}

	get established(): boolean {
		return !this.#closed && this.#peerFin;
	}

	close(): void {
		this.#closed = true;
	}

	#sendDirection(): Direction {
		return this.role === "device" ? "d2h" : "h2d";
	}

	#recvDirection(): Direction {
		return this.role === "device" ? "h2d" : "d2h";
	}

	#enqueue<T>(which: "send" | "recv", job: () => Promise<T>): Promise<T> {
		const previous = which === "send" ? this.#sendChain : this.#recvChain;
		const run = previous.then(async () => {
			if (this.#closed) fail("closed", "channel is closed");
			return job();
		});
		const settled = run.then(
			() => undefined,
			() => undefined,
		);
		if (which === "send") this.#sendChain = settled;
		else this.#recvChain = settled;
		return run;
	}

	#checkLimits(counter: number): void {
		if (counter >= this.#limit || this.#now() - this.#createdAt > MAX_SESSION_AGE_MS) {
			this.#closed = true;
			fail("rekey", "session limits reached, handshake again");
		}
	}

	#aad(direction: Direction, counter: number): BufferSource {
		return buf(encodeTranscript([PROTOCOL, "rec", this.#sidBytes, direction, counter]));
	}

	async #seal(message: object): Promise<Rec> {
		const direction = this.#sendDirection();
		const plaintext = utf8Encode(JSON.stringify(message));
		if (plaintext.length > (direction === "d2h" ? MAX_DEVICE_RECORD_BYTES : MAX_RECORD_BYTES)) {
			fail("too_large", "record plaintext too large");
		}
		const counter = this.#sendCounter;
		this.#checkLimits(counter);
		try {
			const ciphertext = new Uint8Array(
				await subtle().encrypt(
					{ name: "AES-GCM", iv: buf(recordIv(direction, counter)), additionalData: this.#aad(direction, counter) },
					this.#keys[direction],
					buf(plaintext),
				),
			);
			this.#sendCounter = counter + 1;
			return { k: "rec", sid: this.sid, c: counter, d: encodeB64u(ciphertext) };
		} catch {
			this.#closed = true;
			return fail("decrypt_failed", "encryption failed");
		}
	}

	sealFin(): Promise<Rec> {
		return this.#enqueue("send", async () => {
			if (this.#finSent) fail("not_active", "fin already sent");
			const rec = await this.#seal({ type: "fin", th: this.th } satisfies FinMessage);
			this.#finSent = true;
			return rec;
		});
	}

	seal(message: AppMessage): Promise<Rec> {
		return this.#enqueue("send", async () => {
			if (!this.#finSent || !this.#peerFin) fail("not_active", "session is not active");
			return this.#seal(parseAppMessage(message, this.role));
		});
	}

	open(value: unknown): Promise<AppMessage | FinMessage> {
		return this.#enqueue("recv", async () => {
			try {
				return await this.#open(value);
			} catch (error) {
				this.#closed = true;
				throw error;
			}
		});
	}

	async #open(value: unknown): Promise<AppMessage | FinMessage> {
		if (!isRecord(value) || !hasExactKeys(value, ["k", "sid", "c", "d"]) || value.k !== "rec") fail("bad_message", "malformed record");
		if (value.sid !== this.sid) fail("unknown_session", "record for another session");
		const counter = value.c;
		if (typeof counter !== "number" || !Number.isSafeInteger(counter) || counter < 0) fail("bad_message", "malformed counter");
		if (counter !== this.#recvCounter) fail("out_of_order", "unexpected record counter");
		this.#checkLimits(counter);
		if (typeof value.d !== "string") fail("bad_message", "malformed record");
		const direction = this.#recvDirection();
		const ciphertext = decodeB64u(value.d);
		const cap = (direction === "d2h" ? MAX_DEVICE_RECORD_BYTES : MAX_RECORD_BYTES) + 16;
		if (ciphertext.length > cap) fail("too_large", "record too large");
		let plaintext: Uint8Array;
		try {
			plaintext = new Uint8Array(
				await subtle().decrypt(
					{ name: "AES-GCM", iv: buf(recordIv(direction, counter)), additionalData: this.#aad(direction, counter) },
					this.#keys[direction],
					buf(ciphertext),
				),
			);
		} catch {
			return fail("decrypt_failed", "record authentication failed");
		}
		this.#recvCounter = counter + 1;
		let parsed: unknown;
		try {
			parsed = JSON.parse(utf8Decode(plaintext));
		} catch {
			return fail("bad_message", "record is not json");
		}
		if (!this.#peerFin) {
			if (!isRecord(parsed) || !hasExactKeys(parsed, ["type", "th"]) || parsed.type !== "fin" || parsed.th !== this.th) {
				fail("fin_mismatch", "finished message mismatch");
			}
			this.#peerFin = true;
			return { type: "fin", th: this.th };
		}
		return parseAppMessage(parsed, this.role === "device" ? "host" : "device");
	}
}
