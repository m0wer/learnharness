import { MAX_REQUEST_BODY_BYTES, utf8Encode } from "../../../src/remote/protocol.ts";
import type { PhoneConnection } from "./connection.ts";

type Requester = Pick<PhoneConnection, "request">;

const FORWARDED_HEADERS = ["content-type", "accept", "last-event-id", "x-dictation-config"];
const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const DEFAULT_RETRY_MS = 3000;
const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

type SseEvent = { type: string; data: string; lastEventId: string };

class SseParser {
	#buffer = "";
	#data = "";
	#event = "";
	#id = "";
	#first = true;
	#onEvent: (event: SseEvent) => void;
	#onRetry: (ms: number) => void;

	constructor(onEvent: (event: SseEvent) => void, onRetry: (ms: number) => void) {
		this.#onEvent = onEvent;
		this.#onRetry = onRetry;
	}

	feed(chunk: string): void {
		let text = this.#buffer + chunk;
		if (this.#first && text.length > 0) {
			this.#first = false;
			if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
		}
		let start = 0;
		for (let i = 0; i < text.length; i++) {
			const char = text[i];
			if (char !== "\n" && char !== "\r") continue;
			if (char === "\r" && i === text.length - 1) break;
			this.#line(text.slice(start, i));
			if (char === "\r" && text[i + 1] === "\n") i++;
			start = i + 1;
		}
		this.#buffer = text.slice(start);
	}

	#line(line: string): void {
		if (line === "") {
			this.#dispatch();
			return;
		}
		if (line[0] === ":") return;
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		let value = colon < 0 ? "" : line.slice(colon + 1);
		if (value[0] === " ") value = value.slice(1);
		if (field === "event") this.#event = value;
		else if (field === "data") this.#data += `${value}\n`;
		else if (field === "id") {
			if (!value.includes("\0")) this.#id = value;
		} else if (field === "retry" && /^\d+$/.test(value)) this.#onRetry(Number(value));
	}

	#dispatch(): void {
		if (this.#data === "") {
			this.#event = "";
			return;
		}
		const event = { type: this.#event || "message", data: this.#data.slice(0, -1), lastEventId: this.#id };
		this.#data = "";
		this.#event = "";
		this.#onEvent(event);
	}
}

type RequestBody = Uint8Array | ReadableStream<Uint8Array>;

async function bodyBytes(body: unknown): Promise<RequestBody> {
	if (typeof body === "string") return utf8Encode(body);
	if (body instanceof ArrayBuffer) return new Uint8Array(body);
	if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
	if (typeof Blob !== "undefined" && body instanceof Blob) {
		return body.size > MAX_REQUEST_BODY_BYTES ? (body.stream() as ReadableStream<Uint8Array>) : new Uint8Array(await body.arrayBuffer());
	}
	if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) return body as ReadableStream<Uint8Array>;
	throw new TypeError("Unsupported request body");
}

async function requestBody(stream: ReadableStream<Uint8Array>): Promise<RequestBody> {
	const reader = stream.getReader();
	const head: Uint8Array[] = [];
	let size = 0;
	while (size <= MAX_REQUEST_BODY_BYTES) {
		const { done, value } = await reader.read();
		if (done) {
			const joined = new Uint8Array(size);
			let offset = 0;
			for (const part of head) {
				joined.set(part, offset);
				offset += part.length;
			}
			return joined;
		}
		head.push(value);
		size += value.length;
	}
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const part of head) controller.enqueue(part);
		},
		async pull(controller) {
			const { done, value } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		cancel: (reason) => reader.cancel(reason),
	});
}

function resolveUrl(input: unknown, base: string): URL | null {
	try {
		if (typeof input === "string") return new URL(input, base);
		if (input instanceof URL) return input;
		if (typeof input === "object" && input !== null && "url" in input) return new URL(String((input as { url: unknown }).url), base);
	} catch {
		return null;
	}
	return null;
}

function isApi(url: URL | null, location: Location): url is URL {
	return url !== null && url.origin === location.origin && url.pathname.startsWith("/api/");
}

function createApiFetch(connection: Requester, original: typeof fetch, target: typeof globalThis): typeof fetch {
	return async (input, init) => {
		const url = resolveUrl(input, target.location.href);
		if (!isApi(url, target.location)) return original.call(target, input, init);
		const request = typeof input === "object" && !(input instanceof URL) ? (input as Request) : null;
		const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
		if (!METHODS.has(method)) throw new TypeError(`Unsupported method ${method}`);
		const source = new Headers(init?.headers ?? request?.headers);
		const headers: Record<string, string> = {};
		for (const name of FORWARDED_HEADERS) {
			const value = source.get(name);
			if (value !== null) headers[name] = value;
		}
		let body: RequestBody | undefined;
		if (init?.body !== undefined && init.body !== null) body = await bodyBytes(init.body);
		else if (request?.body) body = await requestBody(request.body);
		const signal = init?.signal ?? request?.signal ?? undefined;
		const response = await connection.request(
			{ method: method as "GET" | "POST" | "PUT" | "DELETE", path: url.pathname + url.search, headers, body },
			signal,
		);
		const nullBody = NULL_BODY_STATUSES.has(response.status);
		if (nullBody) void response.body.cancel().catch(() => {});
		try {
			return new Response(nullBody ? null : response.body, { status: response.status, headers: response.headers });
		} catch {
			void response.body.cancel().catch(() => {});
			throw new TypeError("Network request failed");
		}
	};
}

function createApiEventSource(connection: Requester, target: typeof globalThis) {
	return class ApiEventSource extends EventTarget {
		static readonly CONNECTING = CONNECTING;
		static readonly OPEN = OPEN;
		static readonly CLOSED = CLOSED;
		readonly CONNECTING = CONNECTING;
		readonly OPEN = OPEN;
		readonly CLOSED = CLOSED;
		readonly url: string;
		readonly withCredentials = false;
		readyState = CONNECTING;
		onopen: ((event: Event) => void) | null = null;
		onmessage: ((event: MessageEvent) => void) | null = null;
		onerror: ((event: Event) => void) | null = null;
		#path: string;
		#origin: string;
		#lastEventId = "";
		#retryMs = DEFAULT_RETRY_MS;
		#controller: AbortController | null = null;
		#sleeper: { timer: ReturnType<typeof setTimeout>; wake: () => void } | null = null;

		constructor(url: string | URL) {
			super();
			const resolved = new URL(String(url), target.location.href);
			this.url = resolved.href;
			this.#path = resolved.pathname + resolved.search;
			this.#origin = resolved.origin;
			void this.#run();
		}

		close(): void {
			this.readyState = CLOSED;
			this.#controller?.abort();
			if (this.#sleeper) {
				clearTimeout(this.#sleeper.timer);
				this.#sleeper.wake();
			}
		}

		#emit(event: Event, handler: ((event: never) => void) | null): void {
			this.dispatchEvent(event);
			try {
				handler?.call(this, event as never);
			} catch {
				return;
			}
		}

		#sleep(ms: number): Promise<void> {
			return new Promise((resolve) => {
				const timer = setTimeout(() => {
					this.#sleeper = null;
					resolve();
				}, ms);
				this.#sleeper = {
					timer,
					wake: () => {
						this.#sleeper = null;
						resolve();
					},
				};
			});
		}

		async #run(): Promise<void> {
			while (this.readyState !== CLOSED) {
				const controller = new AbortController();
				this.#controller = controller;
				const headers: Record<string, string> = { accept: "text/event-stream" };
				if (this.#lastEventId) headers["last-event-id"] = this.#lastEventId;
				let fatal = false;
				try {
					const response = await connection.request({ method: "GET", path: this.#path, headers }, controller.signal);
					if (this.readyState === CLOSED) {
						void response.body.cancel().catch(() => {});
						return;
					}
					if (response.status !== 200 || !/^text\/event-stream/i.test(response.headers["content-type"] ?? "")) {
						void response.body.cancel().catch(() => {});
						fatal = true;
					} else {
						this.readyState = OPEN;
						this.#emit(new Event("open"), this.onopen);
						await this.#consume(response.body);
					}
				} catch {
					if (this.readyState === CLOSED) return;
				}
				if (this.readyState === CLOSED) return;
				if (fatal) {
					this.readyState = CLOSED;
					this.#emit(new Event("error"), this.onerror);
					return;
				}
				this.readyState = CONNECTING;
				this.#emit(new Event("error"), this.onerror);
				if (this.readyState !== CONNECTING) return;
				await this.#sleep(this.#retryMs);
			}
		}

		async #consume(body: ReadableStream<Uint8Array>): Promise<void> {
			const reader = body.getReader();
			const decoder = new TextDecoder("utf-8");
			const parser = new SseParser(
				(event) => {
					if (this.readyState === CLOSED) return;
					this.#lastEventId = event.lastEventId;
					const message = new MessageEvent(event.type, { data: event.data, lastEventId: event.lastEventId, origin: this.#origin });
					this.#emit(message, event.type === "message" ? this.onmessage : null);
				},
				(ms) => {
					this.#retryMs = ms;
				},
			);
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					parser.feed(decoder.decode(value, { stream: true }));
					if (this.readyState === CLOSED) return;
				}
				parser.feed(decoder.decode());
			} finally {
				void reader.cancel().catch(() => {});
			}
		}
	};
}

export function installTransport(connection: Requester, target: typeof globalThis = globalThis): () => void {
	const originalFetch = target.fetch;
	const NativeEventSource = target.EventSource as typeof EventSource | undefined;
	const ApiEventSource = createApiEventSource(connection, target);
	target.fetch = createApiFetch(connection, originalFetch, target);
	target.EventSource = new Proxy(ApiEventSource, {
		construct(api, args: [string | URL, EventSourceInit?], newTarget) {
			const url = resolveUrl(args[0], target.location.href);
			if (isApi(url, target.location)) return Reflect.construct(api, args, newTarget);
			if (!NativeEventSource) throw new TypeError("EventSource is not available");
			return Reflect.construct(NativeEventSource, args);
		},
	}) as unknown as typeof EventSource;
	return () => {
		target.fetch = originalFetch;
		target.EventSource = NativeEventSource as typeof EventSource;
	};
}
