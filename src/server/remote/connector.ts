import WebSocket from "ws";
import {
	MAX_DATA_CHUNK_BYTES,
	MAX_DEVICE_FRAME_BYTES,
	MAX_STREAMED_REQUEST_BYTES,
	ProtocolError,
	acceptHandshake,
	decodeB64u,
	encodeB64u,
	encodePairing,
	newInviteId,
	randomBytes,
	signBrokerProof,
	signEnrolled,
	utf8Encode,
	verifyEnroll,
	type AppMessage,
	type Channel,
	type Clock,
	type ReqMessage,
} from "../../remote/protocol.ts";
import { readFileAccessSettings } from "../../store/settings.ts";
import { executeRemoteRequest, type RemoteExecutor } from "./capabilities.ts";
import {
	RemoteSettingsError,
	RemoteStore,
	RemoteStoreError,
	normalizeAppUrl,
	normalizeDeviceName,
	normalizeRelayUrl,
	type ReadyState,
	type RemoteSettings,
} from "./store.ts";

export type RemoteStatus = {
	state: "absent" | "ready" | "broken";
	problem?: string;
	enabled: boolean;
	relayUrl: string;
	appUrl: string;
	fileAccess: "restricted" | "unrestricted" | "error";
	connection: "off" | "connecting" | "online" | "error";
	connectionError?: string;
	devices: { id: string; name: string; pairedAt: number; lastSeenAt: number | null; online: boolean }[];
	invite: { expiresAt: number } | null;
};

export class RemoteError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = "RemoteError";
		this.status = status;
	}
}

export type RemoteAccessOptions = {
	store: RemoteStore;
	executor?: RemoteExecutor;
	origin?: () => string;
	secret?: () => string;
	now?: Clock;
	idleMs?: number;
	handshakeMs?: number;
	inviteMs?: number;
	lastSeenIntervalMs?: number;
	livenessMs?: number;
	backoff?: { minMs: number; maxMs: number };
};

const MAX_INBOUND_FRAME_BYTES = MAX_DEVICE_FRAME_BYTES + 128;
const MAX_PENDING_HANDSHAKES = 16;
const MAX_CONCURRENT_REQUESTS = 8;
const MAX_ENROLL_ATTEMPTS_PER_MINUTE = 10;
const REVOKE_NOTICE_TIMEOUT_MS = 1000;
const CONNECT_TIMEOUT_MS = 10_000;
const FILE_ACCESS_REQUIRED = "Restrict file access in Settings > Agent before turning on phone access.";
const PAUSED_BODY = utf8Encode(JSON.stringify({ error: "Phone access is paused until file access is restricted on the computer." }));
const OVERSIZED_BODY = "Request body is too large.";
const OVERSIZED_REPLY = encodeB64u(utf8Encode(JSON.stringify({ error: OVERSIZED_BODY })));
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

type Connection = {
	ws: WebSocket;
	epoch: number;
	host: ReadyState;
	ready: boolean;
	relayError: string | null;
	liveness: NodeJS.Timeout | null;
};

type Session = {
	deviceId: string;
	connection: Connection;
	channel: Channel | null;
	active: boolean;
	closed: boolean;
	requests: Map<number, AbortController>;
	uploads: Map<number, Upload>;
	endedUploads: Set<number>;
	responded: Set<number>;
	timer: NodeJS.Timeout;
};

type Upload = { controller: ReadableStreamDefaultController<Uint8Array>; received: number };

type Invite = { id: string; secret: Uint8Array; expiresAt: number };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseRemoteSettings(body: unknown): RemoteSettings {
	if (!isRecord(body)) throw new RemoteError(400, "Expected a JSON object.");
	const keys = Object.keys(body);
	if (keys.length !== 3 || !["enabled", "relayUrl", "appUrl"].every((key) => keys.includes(key))) {
		throw new RemoteError(400, "Expected exactly enabled, relayUrl, and appUrl.");
	}
	const { enabled, relayUrl, appUrl } = body;
	if (typeof enabled !== "boolean" || typeof relayUrl !== "string" || typeof appUrl !== "string") {
		throw new RemoteError(400, "enabled must be a boolean and the URLs must be strings.");
	}
	const settings: RemoteSettings = { enabled, relayUrl: relayUrl.trim(), appUrl: appUrl.trim() };
	if (enabled && (!settings.relayUrl || !settings.appUrl)) throw new RemoteError(400, "The relay URL and app URL are required.");
	try {
		if (settings.relayUrl) settings.relayUrl = normalizeRelayUrl(settings.relayUrl);
		if (settings.appUrl) settings.appUrl = normalizeAppUrl(settings.appUrl);
	} catch (error) {
		if (error instanceof RemoteSettingsError) throw new RemoteError(400, error.message);
		throw error;
	}
	return settings;
}

function fileAccessState(): RemoteStatus["fileAccess"] {
	const result = readFileAccessSettings();
	if (!result.ok) return "error";
	return result.settings.restricted ? "restricted" : "unrestricted";
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

function validContentType(value: string | null): value is string {
	return value !== null && value.length > 0 && value.length <= 1024 && !CONTROL_CHARS.test(value);
}

export class RemoteAccess {
	#store: RemoteStore;
	#executor: RemoteExecutor;
	#origin: () => string;
	#secret: () => string;
	#now: Clock;
	#idleMs: number;
	#handshakeMs: number;
	#inviteMs: number;
	#lastSeenIntervalMs: number;
	#livenessMs: number;
	#backoff: { minMs: number; maxMs: number };

	#epoch = 0;
	#connection: Connection | null = null;
	#conn: RemoteStatus["connection"] = "off";
	#connError: string | undefined;
	#attempts = 0;
	#reconnect: NodeJS.Timeout | null = null;
	#invite: Invite | null = null;
	#enrollAttempts: number[] = [];
	#pending = new Map<string, Session>();
	#active = new Map<string, Session>();
	#bySid = new Map<string, Session>();
	#lastSeenWritten = new Map<string, number>();
	#exclusiveChain: Promise<unknown> = Promise.resolve();

	constructor(options: RemoteAccessOptions) {
		this.#store = options.store;
		this.#executor = options.executor ?? executeRemoteRequest;
		this.#origin = options.origin ?? (() => `http://127.0.0.1:${process.env.PORT || "3000"}`);
		this.#secret = options.secret ?? (() => process.env.LH_DESKTOP_API_SECRET ?? "");
		this.#now = options.now ?? Date.now;
		this.#idleMs = options.idleMs ?? 10 * 60_000;
		this.#handshakeMs = options.handshakeMs ?? 10_000;
		this.#inviteMs = options.inviteMs ?? 10 * 60_000;
		this.#lastSeenIntervalMs = options.lastSeenIntervalMs ?? 60_000;
		this.#livenessMs = options.livenessMs ?? 90_000;
		this.#backoff = options.backoff ?? { minMs: 1000, maxMs: 30_000 };
	}

	async start(): Promise<void> {
		await this.#store.load();
		this.#attempts = 0;
		this.#connect();
	}

	async stop(): Promise<void> {
		this.#attempts = 0;
		this.#disconnect();
		this.#invite = null;
	}

	#exclusive<T>(job: () => Promise<T>): Promise<T> {
		const run = this.#exclusiveChain.then(job);
		this.#exclusiveChain = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	async status(): Promise<RemoteStatus> {
		const state = await this.#store.load();
		const fileAccess = fileAccessState();
		if (state.state === "absent") {
			return { state: "absent", enabled: false, relayUrl: "", appUrl: "", fileAccess, connection: "off", devices: [], invite: null };
		}
		if (state.state === "broken") {
			return { state: "broken", problem: state.problem, enabled: false, relayUrl: "", appUrl: "", fileAccess, connection: "off", devices: [], invite: null };
		}
		const { record } = state;
		const invite = this.#liveInvite();
		const status: RemoteStatus = {
			state: "ready",
			enabled: record.enabled,
			relayUrl: record.relayUrl,
			appUrl: record.appUrl,
			fileAccess,
			connection: record.enabled ? this.#conn : "off",
			devices: record.devices.map((device) => ({
				id: device.id,
				name: device.name,
				pairedAt: device.pairedAt,
				lastSeenAt: device.lastSeenAt,
				online: this.#active.get(device.id)?.active === true,
			})),
			invite: invite ? { expiresAt: invite.expiresAt } : null,
		};
		if (status.connection === "error" && this.#connError) status.connectionError = this.#connError;
		return status;
	}

	configure(settings: RemoteSettings): Promise<RemoteStatus> {
		return this.#exclusive(async () => {
			const state = await this.#store.load();
			if (state.state === "broken") throw new RemoteError(409, state.problem);
			if (settings.enabled && fileAccessState() !== "restricted") throw new RemoteError(409, FILE_ACCESS_REQUIRED);
			const previous = state.state === "ready" ? state.record : null;
			try {
				if (state.state === "absent") await this.#store.create(settings);
				else await this.#store.configure(settings);
			} catch (error) {
				if (error instanceof RemoteStoreError) throw new RemoteError(500, "Could not save the phone access settings.");
				throw error;
			}
			this.#attempts = 0;
			if (!settings.enabled) {
				this.#disconnect();
				this.#invite = null;
			} else if (!previous?.enabled || previous.relayUrl !== settings.relayUrl) {
				this.#invite = null;
				this.#connect();
			} else if (this.#conn === "off") {
				this.#connect();
			}
			return this.status();
		});
	}

	async createInvite(): Promise<{ link: string; expiresAt: number }> {
		const state = await this.#store.load();
		if (state.state !== "ready" || !state.record.enabled) throw new RemoteError(409, "Phone access is not enabled.");
		if (fileAccessState() !== "restricted") throw new RemoteError(409, FILE_ACCESS_REQUIRED);
		const invite: Invite = { id: newInviteId(), secret: randomBytes(32), expiresAt: this.#now() + this.#inviteMs };
		const pairing = encodePairing({
			relay: state.record.relayUrl,
			host: state.hostSpki,
			invite: invite.id,
			secret: invite.secret,
			expires: invite.expiresAt,
		});
		this.#invite = invite;
		return { link: `${state.record.appUrl}#pair=${pairing}`, expiresAt: invite.expiresAt };
	}

	async cancelInvite(): Promise<RemoteStatus> {
		this.#invite = null;
		return this.status();
	}

	async renameDevice(id: string, name: unknown): Promise<RemoteStatus> {
		const clean = normalizeDeviceName(name);
		if (!clean) throw new RemoteError(400, "The name must be 1 to 64 characters without control characters.");
		await this.#store.load();
		if (!(await this.#mutate(() => this.#store.renameDevice(id, clean)))) throw new RemoteError(404, "Device not found.");
		return this.status();
	}

	async revokeDevice(id: string): Promise<RemoteStatus> {
		await this.#store.load();
		if (!(await this.#mutate(() => this.#store.removeDevice(id)))) throw new RemoteError(404, "Device not found.");
		await this.#revokeSessions(this.#sessionsOf(id));
		this.#lastSeenWritten.delete(id);
		return this.status();
	}

	reset(): Promise<RemoteStatus> {
		return this.#exclusive(async () => {
			try {
				await this.#store.reset();
			} catch {
				throw new RemoteError(500, "Could not remove the phone access file.");
			}
			this.#invite = null;
			await this.#revokeSessions([...this.#allSessions()]);
			this.#attempts = 0;
			this.#disconnect();
			return this.status();
		});
	}

	async #mutate(job: () => Promise<boolean>): Promise<boolean> {
		try {
			return await job();
		} catch (error) {
			if (error instanceof RemoteStoreError) {
				if (error.code === "not_ready") throw new RemoteError(404, "Device not found.");
				throw new RemoteError(500, "Could not save the phone access settings.");
			}
			throw error;
		}
	}

	#liveInvite(): Invite | null {
		if (this.#invite && this.#invite.expiresAt <= this.#now()) this.#invite = null;
		return this.#invite;
	}

	#registered(deviceId: string): boolean {
		const state = this.#store.current;
		return state?.state === "ready" && state.record.devices.some((device) => device.id === deviceId);
	}

	*#allSessions(): Iterable<Session> {
		const seen = new Set<Session>();
		for (const group of [this.#pending.values(), this.#active.values(), this.#bySid.values()]) {
			for (const session of group) {
				if (!seen.has(session)) {
					seen.add(session);
					yield session;
				}
			}
		}
	}

	#sessionsOf(deviceId: string): Session[] {
		return [...this.#allSessions()].filter((session) => session.deviceId === deviceId);
	}

	#connect(): void {
		this.#disconnect();
		const state = this.#store.current;
		if (state?.state !== "ready" || !state.record.enabled) return;
		const epoch = ++this.#epoch;
		this.#conn = "connecting";
		this.#connError = undefined;
		let ws: WebSocket;
		try {
			ws = new WebSocket(state.record.relayUrl, {
				maxPayload: MAX_INBOUND_FRAME_BYTES,
				perMessageDeflate: false,
				handshakeTimeout: CONNECT_TIMEOUT_MS,
			});
		} catch {
			this.#conn = "error";
			this.#connError = "The relay URL cannot be used.";
			return;
		}
		const connection: Connection = { ws, epoch, host: state, ready: false, relayError: null, liveness: null };
		this.#connection = connection;
		let failure: string | null = null;
		const watch = () => {
			if (connection.liveness) clearTimeout(connection.liveness);
			connection.liveness = setTimeout(() => ws.terminate(), this.#livenessMs);
			connection.liveness.unref();
		};
		ws.on("error", () => {
			failure ??= "Could not reach the relay.";
		});
		ws.on("unexpected-response", (_request, response) => {
			response.resume();
			failure = "The relay refused the connection.";
			ws.terminate();
		});
		ws.on("open", watch);
		ws.on("ping", watch);
		ws.on("message", (data, isBinary) => {
			if (epoch !== this.#epoch) return;
			if (isBinary) return ws.close(1003);
			watch();
			this.#onFrame(connection, data.toString()).catch(() => ws.close(1008));
		});
		ws.on("close", () => {
			if (connection.liveness) clearTimeout(connection.liveness);
			if (epoch !== this.#epoch) return;
			this.#onClosed(connection, failure);
		});
	}

	#disconnect(): void {
		this.#epoch++;
		if (this.#reconnect) clearTimeout(this.#reconnect);
		this.#reconnect = null;
		for (const session of [...this.#allSessions()]) this.#closeSession(session);
		const connection = this.#connection;
		this.#connection = null;
		if (connection) {
			if (connection.liveness) clearTimeout(connection.liveness);
			connection.ws.terminate();
		}
		this.#conn = "off";
		this.#connError = undefined;
	}

	#onClosed(connection: Connection, failure: string | null): void {
		for (const session of [...this.#allSessions()]) this.#closeSession(session);
		this.#connection = null;
		this.#conn = "error";
		this.#connError = connection.relayError ?? failure ?? (connection.ready ? "The relay connection was lost." : "The relay closed the connection.");
		const delay = Math.min(this.#backoff.maxMs, this.#backoff.minMs * 2 ** this.#attempts);
		this.#attempts = Math.min(this.#attempts + 1, 30);
		this.#reconnect = setTimeout(() => {
			this.#reconnect = null;
			this.#connect();
		}, delay + Math.random() * delay * 0.2);
		this.#reconnect.unref();
	}

	async #onFrame(connection: Connection, text: string): Promise<void> {
		let frame: unknown;
		try {
			frame = JSON.parse(text);
		} catch {
			return connection.ws.close(1008);
		}
		if (!isRecord(frame)) return connection.ws.close(1008);
		const { host, ws } = connection;
		if (frame.t === "challenge" && typeof frame.nonce === "string" && !connection.ready) {
			const nonce = decodeB64u(frame.nonce);
			const sig = await signBrokerProof(host.hostKeys.privateKey, { role: "host", room: host.room, nonce });
			if (ws.readyState === ws.OPEN) {
				ws.send(JSON.stringify({ t: "hello", role: "host", room: host.room, key: encodeB64u(host.hostSpki), sig: encodeB64u(sig) }));
			}
		} else if (frame.t === "ready") {
			connection.ready = true;
			this.#attempts = 0;
			this.#conn = "online";
			this.#connError = undefined;
		} else if (frame.t === "error") {
			if (frame.code === "rate_limited") connection.relayError = "The relay is busy. Retrying.";
		} else if (!connection.ready) {
			return;
		} else if (frame.t === "left" && typeof frame.id === "string") {
			for (const session of this.#sessionsOf(frame.id)) this.#closeSession(session);
		} else if (frame.t === "msg" && typeof frame.from === "string" && typeof frame.body === "string") {
			if (frame.body.length <= MAX_DEVICE_FRAME_BYTES) this.#onMessage(connection, frame.from, frame.body);
		}
	}

	#onMessage(connection: Connection, from: string, bodyText: string): void {
		let body: unknown;
		try {
			body = JSON.parse(bodyText);
		} catch {
			return;
		}
		if (!isRecord(body)) return;
		if (body.k === "enroll") void this.#enroll(connection, from, body).catch(() => {});
		else if (body.k === "hs1") void this.#handshake(connection, from, body).catch(() => {});
		else if (body.k === "rec") this.#record(from, body);
	}

	#reply(connection: Connection, to: string, body: object): Promise<void> {
		return new Promise((resolve, reject) => {
			const { ws } = connection;
			if (ws.readyState !== ws.OPEN) return reject(new Error("closed"));
			ws.send(JSON.stringify({ t: "msg", to, body: JSON.stringify(body) }), (error) => (error ? reject(error) : resolve()));
		});
	}

	async #enroll(connection: Connection, from: string, body: Record<string, unknown>): Promise<void> {
		const now = this.#now();
		this.#enrollAttempts = this.#enrollAttempts.filter((at) => at > now - 60_000);
		if (this.#enrollAttempts.length >= MAX_ENROLL_ATTEMPTS_PER_MINUTE) return;
		this.#enrollAttempts.push(now);
		const refuse = () => this.#reply(connection, from, { k: "enroll_failed" }).catch(() => {});
		const invite = this.#liveInvite();
		if (!invite) return refuse();
		let verified: Awaited<ReturnType<typeof verifyEnroll>>;
		try {
			verified = await verifyEnroll(body, { room: connection.host.room, invite: invite.id, secret: invite.secret, senderId: from });
		} catch {
			return refuse();
		}
		if (this.#invite !== invite || invite.expiresAt <= this.#now() || connection.epoch !== this.#epoch) return refuse();
		this.#invite = null;
		try {
			await this.#store.addDevice(verified.deviceSpki, verified.deviceId, this.#now());
		} catch {
			return refuse();
		}
		const enrolled = await signEnrolled(connection.host.hostKeys.privateKey, {
			room: connection.host.room,
			invite: invite.id,
			deviceSpki: verified.deviceSpki,
			nonce: verified.nonce,
		});
		await this.#reply(connection, from, enrolled).catch(() => {});
	}

	async #handshake(connection: Connection, from: string, body: Record<string, unknown>): Promise<void> {
		const state = this.#store.current;
		if (state?.state !== "ready") return;
		const device = state.record.devices.find((entry) => entry.id === from);
		if (!device) return;
		const previous = this.#pending.get(from);
		if (!previous && this.#pending.size >= MAX_PENDING_HANDSHAKES) return;
		if (previous) this.#closeSession(previous);
		const session: Session = {
			deviceId: from,
			connection,
			channel: null,
			active: false,
			closed: false,
			requests: new Map(),
			uploads: new Map(),
			endedUploads: new Set(),
			responded: new Set(),
			timer: setTimeout(() => this.#closeSession(session), this.#handshakeMs),
		};
		session.timer.unref();
		this.#pending.set(from, session);
		try {
			const result = await acceptHandshake(body, {
				host: connection.host.hostKeys,
				hostSpki: connection.host.hostSpki,
				deviceSpki: decodeB64u(device.publicSpki),
				now: this.#now,
			});
			if (session.closed) return;
			if (result.channel) {
				if (this.#bySid.has(result.channel.sid)) return this.#closeSession(session);
				session.channel = result.channel;
				this.#bySid.set(result.channel.sid, session);
			}
			await this.#reply(connection, from, result.hs2);
			if (!result.channel) this.#closeSession(session);
		} catch {
			this.#closeSession(session);
		}
	}

	#record(from: string, body: Record<string, unknown>): void {
		if (typeof body.sid !== "string") return;
		const session = this.#bySid.get(body.sid);
		if (!session || session.deviceId !== from || session.closed || !session.channel) return;
		if (session.active) session.timer.refresh();
		session.channel.open(body).then(
			(message) => this.#onRecord(session, message),
			() => this.#closeSession(session),
		);
	}

	#onRecord(session: Session, message: AppMessage | { type: "fin" }): void {
		if (session.closed) return;
		if (message.type === "fin") return void this.#activate(session);
		if (!session.active) return this.#closeSession(session);
		if (message.type === "req") this.#request(session, message);
		else if (message.type === "cancel") session.requests.get(message.id)?.abort();
		else if (message.type === "name") {
			const name = normalizeDeviceName(message.name);
			if (name) void this.#store.renameDevice(session.deviceId, name).catch(() => {});
		} else if (message.type === "ping") void this.#send(session, { type: "pong" }).catch(() => {});
		else if (message.type === "data") this.#uploadData(session, message.id, message.d);
		else if (message.type === "end") this.#uploadEnd(session, message.id);
		else this.#closeSession(session);
	}

	#uploadData(session: Session, id: number, data: string): void {
		const upload = session.uploads.get(id);
		if (!upload) {
			if (session.endedUploads.has(id)) this.#closeSession(session);
			return;
		}
		const bytes = decodeB64u(data);
		upload.received += bytes.length;
		if (upload.received > MAX_STREAMED_REQUEST_BYTES) {
			this.#rejectOversizedUpload(session, id);
			return;
		}
		try {
			upload.controller.enqueue(bytes);
		} catch {
			session.uploads.delete(id);
		}
	}

	#uploadEnd(session: Session, id: number): void {
		const upload = session.uploads.get(id);
		if (!upload) return;
		session.uploads.delete(id);
		session.endedUploads.add(id);
		try {
			upload.controller.close();
		} catch {
			return;
		}
	}

	#dropUpload(session: Session, id: number, reason: string): void {
		const upload = session.uploads.get(id);
		session.uploads.delete(id);
		try {
			upload?.controller.error(new Error(reason));
		} catch {
			return;
		}
	}

	#rejectOversizedUpload(session: Session, id: number): void {
		const controller = session.requests.get(id);
		if (!controller) return;
		const unanswered = !session.responded.has(id);
		session.responded.add(id);
		controller.abort();
		const headers = { "content-type": "application/json" };
		const send = unanswered
			? this.#send(session, { type: "res", id, status: 413, headers })
					.then(() => this.#send(session, { type: "data", id, d: OVERSIZED_REPLY }))
					.then(() => this.#send(session, { type: "end", id }))
			: this.#send(session, { type: "end", id, error: OVERSIZED_BODY });
		void send.catch(() => {});
	}

	async #activate(session: Session): Promise<void> {
		const channel = session.channel;
		if (!channel || !this.#registered(session.deviceId)) return this.#closeSession(session);
		if (this.#pending.get(session.deviceId) === session) this.#pending.delete(session.deviceId);
		const prior = this.#active.get(session.deviceId);
		if (prior && prior !== session) this.#closeSession(prior);
		this.#active.set(session.deviceId, session);
		try {
			const fin = await channel.sealFin();
			if (session.closed) return;
			await this.#reply(session.connection, session.deviceId, fin);
		} catch {
			return this.#closeSession(session);
		}
		if (session.closed) return;
		session.active = true;
		clearTimeout(session.timer);
		session.timer = setTimeout(() => this.#closeSession(session), this.#idleMs);
		session.timer.unref();
		this.#touch(session.deviceId);
	}

	#touch(deviceId: string): void {
		const now = this.#now();
		const last = this.#lastSeenWritten.get(deviceId);
		if (last !== undefined && now - last < this.#lastSeenIntervalMs) return;
		this.#lastSeenWritten.set(deviceId, now);
		void this.#store.touchDevice(deviceId, now).catch(() => {});
	}

	#closeSession(session: Session): void {
		if (session.closed) return;
		session.closed = true;
		session.active = false;
		clearTimeout(session.timer);
		for (const controller of session.requests.values()) controller.abort();
		session.requests.clear();
		session.channel?.close();
		if (this.#pending.get(session.deviceId) === session) this.#pending.delete(session.deviceId);
		if (this.#active.get(session.deviceId) === session) this.#active.delete(session.deviceId);
		if (session.channel && this.#bySid.get(session.channel.sid) === session) this.#bySid.delete(session.channel.sid);
	}

	async #revokeSessions(sessions: Session[]): Promise<void> {
		await Promise.all(
			sessions.map(async (session) => {
				const wasActive = session.active;
				for (const controller of session.requests.values()) controller.abort();
				if (wasActive) {
					await Promise.race([this.#send(session, { type: "revoked" }).catch(() => {}), sleep(REVOKE_NOTICE_TIMEOUT_MS)]);
				}
				this.#closeSession(session);
			}),
		);
	}

	async #send(session: Session, message: AppMessage): Promise<void> {
		const channel = session.channel;
		if (session.closed || !channel) throw new Error("closed");
		let record: Awaited<ReturnType<Channel["seal"]>>;
		try {
			record = await channel.seal(message);
		} catch (error) {
			if (channel.closed) this.#closeSession(session);
			throw error;
		}
		if (session.closed && message.type !== "revoked") throw new Error("closed");
		await this.#reply(session.connection, session.deviceId, record);
	}

	#request(session: Session, request: ReqMessage): void {
		if (!this.#registered(session.deviceId)) return void this.#revokeSessions(this.#sessionsOf(session.deviceId));
		if (fileAccessState() !== "restricted") {
			void this.#send(session, { type: "res", id: request.id, status: 403, headers: { "content-type": "application/json" } })
				.then(() => this.#send(session, { type: "data", id: request.id, d: encodeB64u(PAUSED_BODY) }))
				.then(() => this.#send(session, { type: "end", id: request.id }))
				.catch(() => {});
			return;
		}
		if (session.requests.has(request.id)) return this.#closeSession(session);
		if (session.requests.size >= MAX_CONCURRENT_REQUESTS) {
			void this.#send(session, { type: "res", id: request.id, status: 429, headers: { "content-type": "application/json" } })
				.then(() => this.#send(session, { type: "end", id: request.id }))
				.catch(() => {});
			return;
		}
		const controller = new AbortController();
		session.requests.set(request.id, controller);
		const body = request.stream ? this.#openUpload(session, request.id, controller.signal) : undefined;
		void this.#serve(session, request, controller, body).catch(() => {});
	}

	#openUpload(session: Session, id: number, signal: AbortSignal): ReadableStream<Uint8Array> {
		const body = new ReadableStream<Uint8Array>({
			start: (controller) => {
				session.uploads.set(id, { controller, received: 0 });
			},
			cancel: () => {
				session.uploads.delete(id);
			},
		});
		signal.addEventListener("abort", () => this.#dropUpload(session, id, "Request aborted."), { once: true });
		return body;
	}

	async #serve(session: Session, request: ReqMessage, controller: AbortController, body?: ReadableStream<Uint8Array>): Promise<void> {
		const { signal } = controller;
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		try {
			const response = await this.#executor(request, { signal, origin: this.#origin(), secret: this.#secret(), ...(body ? { body } : {}) });
			reader = response.body?.getReader();
			signal.addEventListener("abort", () => void reader?.cancel().catch(() => {}), { once: true });
			if (signal.aborted) return;
			const headers: Record<string, string> = validContentType(response.contentType) ? { "content-type": response.contentType } : {};
			session.responded.add(request.id);
			await this.#send(session, { type: "res", id: request.id, status: response.status, headers });
			while (reader) {
				const { done, value } = await reader.read();
				if (done || signal.aborted) break;
				for (let offset = 0; offset < value.length; offset += MAX_DATA_CHUNK_BYTES) {
					if (signal.aborted) return;
					await this.#send(session, { type: "data", id: request.id, d: encodeB64u(value.subarray(offset, offset + MAX_DATA_CHUNK_BYTES)) });
				}
			}
			if (!signal.aborted) await this.#send(session, { type: "end", id: request.id });
		} catch (error) {
			if (signal.aborted || session.closed || (error instanceof ProtocolError && error.code === "closed")) return;
			await this.#send(session, { type: "end", id: request.id, error: "Request failed." }).catch(() => {});
		} finally {
			if (session.requests.get(request.id) === controller) session.requests.delete(request.id);
			session.responded.delete(request.id);
			session.endedUploads.delete(request.id);
			this.#dropUpload(session, request.id, "Request finished.");
			void reader?.cancel().catch(() => {});
		}
	}
}
