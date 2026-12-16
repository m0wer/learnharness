import {
	API_COMPAT,
	DeviceHandshaker,
	MAX_REQUEST_BODY_BYTES,
	MAX_STREAMED_REQUEST_BYTES,
	ProtocolError,
	decodeB64u,
	encodeB64u,
	parseAppMessage,
	type AppMessage,
	type Channel,
	type Clock,
	type ReqMessage,
} from "../../../src/remote/protocol.ts";
import { indexedDbIdentityStore, type IdentityStore, type PhoneIdentity } from "./identity.ts";
import { openRelaySocket, type RelayFrame, type RelaySocket } from "./relay-socket.ts";

export type ConnectionStatus = "connecting" | "online" | "host-offline" | "reconnecting" | "incompatible" | "revoked" | "paused";
export type ConnectionState = { status: ConnectionStatus; detail?: string };

export type PhoneRequest = {
	method: "GET" | "POST" | "PUT" | "DELETE";
	path: string;
	headers?: Record<string, string>;
	body?: Uint8Array | ReadableStream<Uint8Array>;
};

export type PhoneResponse = { status: number; headers: Record<string, string>; body: ReadableStream<Uint8Array> };

export type PacingOptions = {
	burst?: number;
	perSecond?: number;
	now?: () => number;
	setTimer?: (callback: () => void, ms: number) => unknown;
	clearTimer?: (handle: unknown) => void;
};

export type PhoneConnectionOptions = { WebSocketImpl?: typeof WebSocket; store?: IdentityStore; now?: () => number; pacing?: PacingOptions };

export const PAUSED_MESSAGE = "Phone access is paused until file access is restricted on the computer.";

const NETWORK_FAILED = "Network request failed";
const ONLINE_WAIT_MS = 15_000;
const HANDSHAKE_MS = 10_000;
const HOST_GRACE_MS = 1500;
const PING_MS = 30_000;
const PROBE_MS = 5000;
const MAX_CONCURRENT_REQUESTS = 8;
const QUICK_HANDSHAKE_RETRIES = 3;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
const REPLACED_CLOSE_CODE = 4000;
const PAUSED_PROBE_BYTES = 1024;
const PACING_BURST = 20;
const PACING_PER_SECOND = 4;
const TOKEN_EPSILON = 1e-9;
const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const BULK_UPLOAD_PATH = "/api/phone/uploads";

type Upload = { next(): Promise<Uint8Array | null>; cancel(): void };

type Pending = {
	id: number;
	message: ReqMessage;
	upload: Upload | null;
	resolve: (response: PhoneResponse) => void;
	reject: (error: unknown) => void;
	phase: "waiting" | "sent" | "streaming";
	controller: ReadableStreamDefaultController<Uint8Array> | null;
	timer: ReturnType<typeof setTimeout> | null;
	signal: AbortSignal | undefined;
	onAbort: (() => void) | null;
	probe: Uint8Array[] | null;
	probeBytes: number;
};

type Session = {
	pacer: Pacer;
	handshaker: DeviceHandshaker;
	sid: string | null;
	completing: boolean;
	channel: Channel | null;
	active: boolean;
	requests: Map<number, Pending>;
	handshakeTimer: ReturnType<typeof setTimeout> | null;
	pingTimer: ReturnType<typeof setInterval> | null;
	probeTimer: ReturnType<typeof setTimeout> | null;
	awaitingPong: boolean;
};

function abortError(): DOMException {
	return new DOMException("The operation was aborted.", "AbortError");
}

function backoff(attempt: number): number {
	const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(attempt, 10));
	return base * (0.7 + Math.random() * 0.3);
}

function bytesUpload(bytes: Uint8Array): Upload {
	let offset = 0;
	return {
		async next() {
			if (offset >= bytes.length) return null;
			const chunk = bytes.subarray(offset, offset + MAX_REQUEST_BODY_BYTES);
			offset += chunk.length;
			return chunk;
		},
		cancel() {
			offset = bytes.length;
		},
	};
}

function streamUpload(stream: ReadableStream<Uint8Array>): Upload {
	const reader = stream.getReader();
	return {
		async next() {
			const { done, value } = await reader.read();
			if (done) return null;
			if (!(value instanceof Uint8Array)) throw new TypeError("Request body chunks must be bytes");
			return value;
		},
		cancel() {
			void reader.cancel().catch(() => {});
		},
	};
}

type Paced = { task: () => Promise<void>; resolve: () => void; reject: (error: unknown) => void };

export type Lane = "interactive" | "bulk";

/** Only the data records of a phone file upload are bulk; dictation and everything else stay interactive. */
export function laneOf(message: Pick<ReqMessage, "method" | "path">): Lane {
	return message.method === "POST" && message.path.split("?")[0] === BULK_UPLOAD_PATH ? "bulk" : "interactive";
}

/** One token bucket for every record. Queued interactive records always leave before queued bulk ones. */
export class Pacer {
	#burst: number;
	#perSecond: number;
	#now: () => number;
	#setTimer: (callback: () => void, ms: number) => unknown;
	#clearTimer: (handle: unknown) => void;
	#tokens: number;
	#last: number;
	#queue: Paced[] = [];
	#bulk: Paced[] = [];
	#timer: unknown = null;
	#tail: Promise<void> = Promise.resolve();
	#closed = false;

	constructor(options: PacingOptions = {}) {
		this.#burst = options.burst ?? PACING_BURST;
		this.#perSecond = options.perSecond ?? PACING_PER_SECOND;
		this.#now = options.now ?? Date.now;
		this.#setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
		this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
		this.#tokens = this.#burst;
		this.#last = this.#now();
	}

	send(task: () => Promise<void>, lane: Lane = "interactive"): Promise<void> {
		if (this.#closed) return Promise.reject(new Error("closed"));
		return new Promise<void>((resolve, reject) => {
			(lane === "bulk" ? this.#bulk : this.#queue).push({ task, resolve, reject });
			this.#drain();
		});
	}

	close(): void {
		this.#closed = true;
		if (this.#timer !== null) this.#clearTimer(this.#timer);
		this.#timer = null;
		for (const entry of [...this.#queue.splice(0), ...this.#bulk.splice(0)]) entry.reject(new Error("closed"));
	}

	#drain(): void {
		const now = this.#now();
		this.#tokens = Math.min(this.#burst, this.#tokens + (Math.max(0, now - this.#last) * this.#perSecond) / 1000);
		this.#last = now;
		while (this.#queue.length + this.#bulk.length > 0 && this.#tokens >= 1 - TOKEN_EPSILON) {
			this.#tokens -= 1;
			const entry = (this.#queue.shift() ?? this.#bulk.shift()) as Paced;
			this.#tail = this.#tail.then(entry.task).then(entry.resolve, entry.reject);
		}
		if (this.#queue.length + this.#bulk.length > 0 && this.#timer === null) {
			const wait = Math.max(1, Math.ceil(((1 - this.#tokens) * 1000) / this.#perSecond));
			this.#timer = this.#setTimer(() => {
				this.#timer = null;
				this.#drain();
			}, wait);
		}
	}
}

export class PhoneConnection {
	#identity: PhoneIdentity;
	#WebSocketImpl: typeof WebSocket | undefined;
	#store: IdentityStore | undefined;
	#now: Clock | undefined;
	#pacing: PacingOptions | undefined;
	#state: ConnectionState = { status: "connecting" };
	#listeners = new Set<(state: ConnectionState) => void>();
	#running = false;
	#halted: "incompatible" | "revoked" | null = null;
	#everLost = false;
	#generation = 0;
	#socket: RelaySocket | null = null;
	#hostPresent = false;
	#session: Session | null = null;
	#waiting: Pending[] = [];
	#nextId = 0;
	#socketFailures = 0;
	#handshakeFailures = 0;
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#handshakeRetryTimer: ReturnType<typeof setTimeout> | null = null;
	#hostTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(identity: PhoneIdentity, options: PhoneConnectionOptions = {}) {
		this.#identity = identity;
		this.#WebSocketImpl = options.WebSocketImpl;
		this.#store = options.store;
		this.#now = options.now;
		this.#pacing = options.pacing;
	}

	get state(): ConnectionState {
		return this.#state;
	}

	onState(listener: (state: ConnectionState) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	start(): void {
		if (this.#running) return;
		this.#running = true;
		if (!this.#socket && !this.#halted) this.#connect();
	}

	stop(): void {
		this.#running = false;
		this.#generation++;
		this.#socket?.close();
		this.#socket = null;
		this.#clearTimers();
		this.#dropSession(new TypeError(NETWORK_FAILED));
		this.#failWaiting();
	}

	retryNow(): void {
		if (!this.#running || this.#halted === "revoked") return;
		this.#socketFailures = 0;
		this.#handshakeFailures = 0;
		if (this.#halted === "incompatible") {
			this.#halted = null;
			this.#connect();
			return;
		}
		if (!this.#socket) {
			this.#connect();
			return;
		}
		const session = this.#session;
		if (session?.active) {
			this.#probe(session);
		} else if (!session && this.#hostPresent) {
			this.#clearHandshakeRetry();
			void this.#handshake();
		}
	}

	request(init: PhoneRequest, signal?: AbortSignal): Promise<PhoneResponse> {
		return new Promise<PhoneResponse>((resolve, reject) => {
			let built: { message: ReqMessage; upload: Upload | null };
			try {
				built = this.#buildMessage(init);
			} catch (error) {
				reject(error);
				return;
			}
			const { message, upload } = built;
			if (signal?.aborted) {
				upload?.cancel();
				reject(abortError());
				return;
			}
			if (this.#halted) {
				upload?.cancel();
				reject(new TypeError(NETWORK_FAILED));
				return;
			}
			const pending: Pending = {
				id: message.id,
				message,
				upload,
				resolve,
				reject,
				phase: "waiting",
				controller: null,
				timer: null,
				signal,
				onAbort: null,
				probe: null,
				probeBytes: 0,
			};
			if (signal) {
				pending.onAbort = () => this.#abortPending(pending);
				signal.addEventListener("abort", pending.onAbort, { once: true });
			}
			this.#waiting.push(pending);
			this.#pump();
		});
	}

	#buildMessage(init: PhoneRequest): { message: ReqMessage; upload: Upload | null } {
		if (!METHODS.has(init.method)) throw new TypeError(`Unsupported method ${String(init.method)}`);
		const body = init.body;
		if (body && init.method === "GET") throw new TypeError("GET requests cannot have a body");
		if (body instanceof Uint8Array && body.length > MAX_STREAMED_REQUEST_BYTES) throw new TypeError("Request body is too large");
		const streamed = body instanceof ReadableStream || (body !== undefined && body.length > MAX_REQUEST_BODY_BYTES);
		const id = this.#nextId;
		const message: ReqMessage = { type: "req", id, method: init.method, path: init.path };
		if (init.headers && Object.keys(init.headers).length > 0) message.headers = { ...init.headers };
		if (streamed) message.stream = true;
		else if (body && body.length > 0) message.body = encodeB64u(body);
		try {
			parseAppMessage(message, "device");
		} catch {
			throw new TypeError("Invalid request");
		}
		let upload: Upload | null = null;
		if (streamed) upload = body instanceof ReadableStream ? streamUpload(body) : bytesUpload(body as Uint8Array);
		this.#nextId = (this.#nextId + 1) % 2 ** 32;
		return { message, upload };
	}

	#setState(status: ConnectionStatus, detail?: string): void {
		if (this.#state.status === status && this.#state.detail === detail) return;
		this.#state = detail === undefined ? { status } : { status, detail };
		for (const listener of [...this.#listeners]) listener(this.#state);
		this.#pump();
	}

	#pendingStatus(): ConnectionStatus {
		return this.#everLost ? "reconnecting" : "connecting";
	}

	#clearHandshakeRetry(): void {
		if (this.#handshakeRetryTimer) clearTimeout(this.#handshakeRetryTimer);
		this.#handshakeRetryTimer = null;
	}

	#clearTimers(): void {
		if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = null;
		if (this.#hostTimer) clearTimeout(this.#hostTimer);
		this.#hostTimer = null;
		this.#clearHandshakeRetry();
	}

	#connect(): void {
		this.#clearTimers();
		const generation = ++this.#generation;
		this.#hostPresent = false;
		this.#setState(this.#pendingStatus());
		this.#socket = openRelaySocket({
			url: this.#identity.relayUrl,
			room: this.#identity.room,
			device: this.#identity.device,
			WebSocketImpl: this.#WebSocketImpl,
			onFrame: (frame) => {
				if (generation === this.#generation) this.#onFrame(frame);
			},
			onClose: (code) => {
				if (generation === this.#generation) this.#onSocketLost(code);
			},
		});
	}

	#dropSocket(): void {
		this.#generation++;
		this.#socket?.close();
		this.#socket = null;
		this.#hostPresent = false;
		this.#clearTimers();
	}

	#onSocketLost(code: number): void {
		this.#dropSocket();
		this.#dropSession(new TypeError(NETWORK_FAILED));
		if (!this.#running || this.#halted) return;
		this.#everLost = true;
		this.#setState("reconnecting");
		const delay = code === REPLACED_CLOSE_CODE ? BACKOFF_MAX_MS : backoff(this.#socketFailures++);
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			this.#connect();
		}, delay);
	}

	#onFrame(frame: RelayFrame): void {
		if (frame.t === "ready") {
			this.#socketFailures = 0;
			this.#hostTimer = setTimeout(() => {
				this.#hostTimer = null;
				if (!this.#hostPresent && !this.#halted) this.#setState("host-offline");
			}, HOST_GRACE_MS);
		} else if (frame.t === "host_joined") {
			this.#hostPresent = true;
			if (this.#hostTimer) clearTimeout(this.#hostTimer);
			this.#hostTimer = null;
			this.#handshakeFailures = 0;
			void this.#handshake();
		} else if (frame.t === "host_left" || (frame.t === "error" && frame.code === "host_offline")) {
			this.#hostPresent = false;
			this.#clearHandshakeRetry();
			this.#dropSession(new TypeError(NETWORK_FAILED));
			this.#setState("host-offline");
		} else if (frame.t === "msg" && frame.from === this.#identity.room) {
			this.#onBody(frame.body);
		}
	}

	async #handshake(): Promise<void> {
		this.#clearHandshakeRetry();
		this.#dropSession(new TypeError(NETWORK_FAILED));
		const session: Session = {
			pacer: new Pacer(this.#pacing),
			handshaker: new DeviceHandshaker({ device: this.#identity.device, hostSpki: this.#identity.hostSpki, now: this.#now }),
			sid: null,
			completing: false,
			channel: null,
			active: false,
			requests: new Map(),
			handshakeTimer: null,
			pingTimer: null,
			probeTimer: null,
			awaitingPong: false,
		};
		this.#session = session;
		this.#setState(this.#pendingStatus());
		session.handshakeTimer = setTimeout(() => this.#sessionFailed(session), HANDSHAKE_MS);
		try {
			const hs1 = await session.handshaker.start();
			if (this.#session !== session) return;
			session.sid = hs1.sid;
			this.#socket?.send(JSON.stringify(hs1));
		} catch {
			this.#sessionFailed(session);
		}
	}

	#onBody(text: string): void {
		const session = this.#session;
		if (!session) return;
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			return;
		}
		if (typeof body !== "object" || body === null) return;
		const record = body as Record<string, unknown>;
		if (record.k === "hs2" && !session.channel && !session.completing && record.sid === session.sid) {
			session.completing = true;
			void this.#completeHandshake(session, body);
		} else if (record.k === "rec" && session.channel && record.sid === session.channel.sid) {
			session.channel.open(body).then(
				(message) => {
					if (this.#session === session) this.#onMessage(session, message);
				},
				() => this.#sessionFailed(session),
			);
		}
	}

	async #completeHandshake(session: Session, hs2: unknown): Promise<void> {
		try {
			const channel = await session.handshaker.complete(hs2);
			if (this.#session !== session) return;
			session.channel = channel;
			const fin = await channel.sealFin();
			if (this.#session !== session) return;
			this.#socket?.send(JSON.stringify(fin));
		} catch (error) {
			if (this.#session !== session) return;
			if (error instanceof ProtocolError && error.code === "incompatible_api") {
				this.#incompatible(error.peerApi);
				return;
			}
			this.#sessionFailed(session);
		}
	}

	#onMessage(session: Session, message: AppMessage | { type: "fin" }): void {
		if (message.type === "fin") {
			if (!session.active) this.#activate(session);
		} else if (!session.active) {
			this.#sessionFailed(session);
		} else if (message.type === "res") {
			this.#onResponse(session, message);
		} else if (message.type === "data") {
			this.#onData(session, message.id, message.d);
		} else if (message.type === "end") {
			this.#onEnd(session, message.id, message.error);
		} else if (message.type === "pong") {
			session.awaitingPong = false;
			if (session.probeTimer) clearTimeout(session.probeTimer);
			session.probeTimer = null;
		} else if (message.type === "revoked") {
			void this.#revoke();
		}
	}

	#activate(session: Session): void {
		session.active = true;
		if (session.handshakeTimer) clearTimeout(session.handshakeTimer);
		session.handshakeTimer = null;
		this.#handshakeFailures = 0;
		session.pingTimer = setInterval(() => {
			if (session.awaitingPong) this.#connectionDead();
			else this.#ping(session);
		}, PING_MS);
		this.#sendMessage(session, { type: "name", name: this.#identity.name }).catch(() => {});
		this.#setState("online");
		this.#pump();
	}

	#ping(session: Session): void {
		session.awaitingPong = true;
		this.#sendMessage(session, { type: "ping" }).catch(() => this.#sessionFailed(session));
	}

	#probe(session: Session): void {
		if (session.awaitingPong) return;
		this.#ping(session);
		session.probeTimer = setTimeout(() => {
			if (this.#session === session && session.awaitingPong) this.#connectionDead();
		}, PROBE_MS);
	}

	#connectionDead(): void {
		this.#onSocketLost(1006);
	}

	#sendMessage(session: Session, message: AppMessage, wanted: () => boolean = () => true, lane: Lane = "interactive"): Promise<void> {
		return session.pacer.send(async () => {
			const channel = session.channel;
			if (!channel) throw new Error("no channel");
			if (!wanted()) return;
			const record = await channel.seal(message);
			if (this.#session === session) this.#socket?.send(JSON.stringify(record));
		}, lane);
	}

	#sessionFailed(session: Session): void {
		if (this.#session !== session) return;
		this.#dropSession(new TypeError(NETWORK_FAILED));
		if (!this.#running || this.#halted || !this.#socket || !this.#hostPresent) return;
		this.#handshakeFailures++;
		const delay = this.#handshakeFailures <= QUICK_HANDSHAKE_RETRIES ? 0 : backoff(this.#handshakeFailures - QUICK_HANDSHAKE_RETRIES - 1);
		this.#everLost = true;
		this.#setState("reconnecting");
		this.#handshakeRetryTimer = setTimeout(() => {
			this.#handshakeRetryTimer = null;
			if (this.#socket && this.#hostPresent && !this.#session) void this.#handshake();
		}, delay);
	}

	#dropSession(error: Error): void {
		const session = this.#session;
		if (!session) return;
		this.#session = null;
		if (session.handshakeTimer) clearTimeout(session.handshakeTimer);
		if (session.pingTimer) clearInterval(session.pingTimer);
		if (session.probeTimer) clearTimeout(session.probeTimer);
		session.pacer.close();
		session.channel?.close();
		for (const pending of session.requests.values()) this.#fail(pending, error);
		session.requests.clear();
	}

	#halt(status: "incompatible" | "revoked"): void {
		this.#halted = status;
		this.#dropSocket();
		this.#dropSession(new TypeError(NETWORK_FAILED));
		this.#failWaiting();
	}

	#incompatible(peerApi: number | null): void {
		this.#halt("incompatible");
		const computer = peerApi === null ? "a different version" : `version ${peerApi}`;
		this.#setState("incompatible", `This app speaks protocol version ${API_COMPAT} and the computer speaks ${computer}. Update the older one.`);
	}

	async #revoke(): Promise<void> {
		this.#halt("revoked");
		await (this.#store ?? indexedDbIdentityStore()).clear().catch(() => {});
		this.#setState("revoked");
	}

	#failWaiting(): void {
		for (const pending of this.#waiting.splice(0)) this.#fail(pending, new TypeError(NETWORK_FAILED));
	}

	#stopUpload(pending: Pending): void {
		const upload = pending.upload;
		pending.upload = null;
		upload?.cancel();
	}

	#settle(pending: Pending): void {
		this.#stopUpload(pending);
		if (pending.timer) clearTimeout(pending.timer);
		pending.timer = null;
		if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
		pending.onAbort = null;
	}

	#fail(pending: Pending, error: Error | DOMException): void {
		this.#settle(pending);
		if (pending.phase === "streaming") {
			try {
				pending.controller?.error(error);
			} catch {
				return;
			}
		} else {
			pending.reject(error);
		}
	}

	#abortPending(pending: Pending, error: Error | DOMException = abortError()): void {
		const index = this.#waiting.indexOf(pending);
		if (index >= 0) this.#waiting.splice(index, 1);
		const session = this.#session;
		if (session?.requests.get(pending.id) === pending) {
			session.requests.delete(pending.id);
			this.#sendMessage(session, { type: "cancel", id: pending.id }).catch(() => {});
		}
		this.#fail(pending, error);
		this.#pump();
	}

	#cancelStream(pending: Pending): void {
		this.#settle(pending);
		const session = this.#session;
		if (session?.requests.get(pending.id) === pending) {
			session.requests.delete(pending.id);
			this.#sendMessage(session, { type: "cancel", id: pending.id }).catch(() => {});
		}
		this.#pump();
	}

	#pump(): void {
		const session = this.#session?.active ? this.#session : null;
		if (!session) {
			for (const pending of this.#waiting) {
				pending.timer ??= setTimeout(() => {
					pending.timer = null;
					const index = this.#waiting.indexOf(pending);
					if (index >= 0) this.#waiting.splice(index, 1);
					this.#fail(pending, new TypeError(NETWORK_FAILED));
				}, ONLINE_WAIT_MS);
			}
			return;
		}
		for (const pending of this.#waiting) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.timer = null;
		}
		while (this.#waiting.length > 0 && session.requests.size < MAX_CONCURRENT_REQUESTS) {
			const pending = this.#waiting.shift() as Pending;
			pending.phase = "sent";
			session.requests.set(pending.id, pending);
			this.#sendMessage(session, pending.message).catch(() => this.#sessionFailed(session));
			if (pending.upload) void this.#upload(session, pending, pending.upload);
		}
	}

	async #upload(session: Session, pending: Pending, upload: Upload): Promise<void> {
		const live = () => this.#session === session && pending.upload === upload;
		const lane = laneOf(pending.message);
		let total = 0;
		try {
			for (;;) {
				let chunk: Uint8Array | null;
				try {
					chunk = await upload.next();
				} catch (error) {
					if (live()) this.#abortPending(pending, error instanceof Error ? error : new TypeError("Request body failed"));
					return;
				}
				if (!live()) return;
				if (chunk === null) break;
				for (let offset = 0; offset < chunk.length; offset += MAX_REQUEST_BODY_BYTES) {
					const part = chunk.subarray(offset, offset + MAX_REQUEST_BODY_BYTES);
					total += part.length;
					if (total > MAX_STREAMED_REQUEST_BYTES) {
						this.#abortPending(pending, new TypeError("Request body is too large"));
						return;
					}
					await this.#sendMessage(session, { type: "data", id: pending.id, d: encodeB64u(part) }, live, lane);
					if (!live()) return;
				}
			}
			await this.#sendMessage(session, { type: "end", id: pending.id }, live);
			if (live()) pending.upload = null;
		} catch {
			if (live()) this.#sessionFailed(session);
		}
	}

	#onResponse(session: Session, message: Extract<AppMessage, { type: "res" }>): void {
		const pending = session.requests.get(message.id);
		if (!pending || pending.phase !== "sent") return;
		pending.phase = "streaming";
		if (message.status === 403) pending.probe = [];
		else if (message.status < 400 && this.#state.status === "paused") this.#setState("online");
		const body = new ReadableStream<Uint8Array>({
			start: (controller) => {
				pending.controller = controller;
			},
			cancel: () => this.#cancelStream(pending),
		});
		pending.resolve({ status: message.status, headers: message.headers, body });
	}

	#onData(session: Session, id: number, data: string): void {
		const pending = session.requests.get(id);
		if (!pending || pending.phase !== "streaming") return;
		let bytes: Uint8Array;
		try {
			bytes = decodeB64u(data);
		} catch {
			this.#sessionFailed(session);
			return;
		}
		if (pending.probe && pending.probeBytes < PAUSED_PROBE_BYTES) {
			pending.probe.push(bytes);
			pending.probeBytes += bytes.length;
		}
		try {
			pending.controller?.enqueue(bytes);
		} catch {
			return;
		}
	}

	#onEnd(session: Session, id: number, error: string | undefined): void {
		const pending = session.requests.get(id);
		if (!pending) return;
		session.requests.delete(id);
		this.#settle(pending);
		if (pending.phase === "sent") {
			pending.reject(new TypeError(NETWORK_FAILED));
		} else if (error !== undefined) {
			try {
				pending.controller?.error(new TypeError(error));
			} catch {
				return;
			}
		} else {
			try {
				pending.controller?.close();
			} catch {
				return;
			}
			if (pending.probe && this.#isPausedBody(pending.probe)) this.#setState("paused", PAUSED_MESSAGE);
		}
		this.#pump();
	}

	#isPausedBody(parts: Uint8Array[]): boolean {
		const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
		let offset = 0;
		for (const part of parts) {
			joined.set(part, offset);
			offset += part.length;
		}
		try {
			const parsed = JSON.parse(new TextDecoder().decode(joined)) as { error?: unknown };
			return parsed.error === PAUSED_MESSAGE;
		} catch {
			return false;
		}
	}
}
