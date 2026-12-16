import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { PhoneRequest, PhoneResponse } from "../phone/src/remote/connection.ts";
import { installTransport } from "../phone/src/remote/transport.ts";

const encoder = new TextEncoder();
const ORIGIN = "https://phone.example.com";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 2000): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return;
		await sleep(5);
	}
	assert.fail("condition was not met in time");
}

type Live = { body: ReadableStream<Uint8Array>; push(text: string): void; end(): void; fail(): void };

function live(): Live {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({
		start: (c) => {
			controller = c;
		},
	});
	return {
		body,
		push: (text) => controller.enqueue(encoder.encode(text)),
		end: () => controller.close(),
		fail: () => controller.error(new TypeError("stream failed")),
	};
}

function fixed(text: string): ReadableStream<Uint8Array> {
	return new Response(text).body as ReadableStream<Uint8Array>;
}

type Responder = (init: PhoneRequest, signal: AbortSignal | undefined) => Promise<PhoneResponse>;

class FakeConnection {
	calls: { init: PhoneRequest; signal: AbortSignal | undefined }[] = [];
	queue: Responder[] = [];

	request(init: PhoneRequest, signal?: AbortSignal): Promise<PhoneResponse> {
		this.calls.push({ init, signal });
		const next = this.queue.shift();
		if (!next) return Promise.reject(new TypeError("Network request failed"));
		return next(init, signal);
	}

	reply(status: number, headers: Record<string, string>, body: ReadableStream<Uint8Array>): void {
		this.queue.push(async () => ({ status, headers, body }));
	}

	sse(stream: Live, status = 200): void {
		this.reply(status, { "content-type": "text/event-stream" }, stream.body);
	}
}

type Target = {
	fetch: typeof fetch;
	EventSource: typeof EventSource;
	location: { origin: string; href: string };
	nativeFetchCalls: unknown[];
	nativeSources: string[];
};

function makeTarget(): Target {
	const target: Target = {
		fetch: (async (input: RequestInfo | URL) => {
			target.nativeFetchCalls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
			return new Response("native");
		}) as typeof fetch,
		EventSource: class {
			constructor(url: string) {
				target.nativeSources.push(url);
			}
		} as unknown as typeof EventSource,
		location: { origin: ORIGIN, href: `${ORIGIN}/` },
		nativeFetchCalls: [],
		nativeSources: [],
	};
	return target;
}

const uninstallers: (() => void)[] = [];

afterEach(() => {
	for (const uninstall of uninstallers.splice(0)) uninstall();
	mock.timers.reset();
});

function setup() {
	const connection = new FakeConnection();
	const target = makeTarget();
	const nativeFetch = target.fetch;
	const nativeEventSource = target.EventSource;
	const uninstall = installTransport(connection, target as unknown as typeof globalThis);
	uninstallers.push(uninstall);
	return { connection, target, uninstall, nativeFetch, nativeEventSource };
}

describe("phone fetch transport", () => {
	it("intercepts only same-origin /api/ requests", async () => {
		const { connection, target } = setup();
		connection.reply(200, {}, fixed("a"));
		connection.reply(200, {}, fixed("b"));
		connection.reply(200, {}, fixed("c"));
		assert.equal(await (await target.fetch("/api/tutor/state?x=1")).text(), "a");
		assert.equal(await (await target.fetch(new URL(`${ORIGIN}/api/chat`))).text(), "b");
		assert.equal(await (await target.fetch(new Request(`${ORIGIN}/api/other`))).text(), "c");
		assert.deepEqual(
			connection.calls.map((call) => call.init.path),
			["/api/tutor/state?x=1", "/api/chat", "/api/other"],
		);
		for (const url of ["/apix", "/api", "/_next/static/a.js", "https://other.example.com/api/chat", "http://phone.example.com/api/chat"]) {
			assert.equal(await (await target.fetch(url)).text(), "native");
		}
		assert.equal(target.nativeFetchCalls.length, 5);
		assert.equal(connection.calls.length, 3);
	});

	it("forwards only content-type, accept and last-event-id", async () => {
		const { connection, target } = setup();
		connection.reply(200, {}, fixed(""));
		await target.fetch("/api/x", {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "text/plain", "Last-Event-ID": "7", Authorization: "Bearer x", Cookie: "a=b", "X-Other": "1" },
			body: "{}",
		});
		assert.deepEqual(connection.calls[0]?.init.headers, { "content-type": "application/json", accept: "text/plain", "last-event-id": "7" });

		connection.reply(200, {}, fixed(""));
		await target.fetch(new Request(`${ORIGIN}/api/x`, { headers: { accept: "a/b", cookie: "c=d" } }));
		assert.deepEqual(connection.calls[1]?.init.headers, { accept: "a/b" });
		connection.reply(200, {}, fixed(""));
		await target.fetch(new Request(`${ORIGIN}/api/x`, { headers: { accept: "a/b" } }), { headers: { accept: "c/d" } });
		assert.deepEqual(connection.calls[2]?.init.headers, { accept: "c/d" });
	});

	it("forwards x-dictation-config", async () => {
		const { connection, target } = setup();
		connection.reply(200, {}, fixed(""));
		await target.fetch("/api/x", { method: "POST", headers: { "X-Dictation-Config": '{"a":1}', "X-Other": "1" }, body: "{}" });
		assert.deepEqual(connection.calls[0]?.init.headers, { "x-dictation-config": '{"a":1}' });
	});

	it("encodes string, typed array, array buffer, blob and Request bodies", async () => {
		const { connection, target } = setup();
		const bytes = Uint8Array.from([9, 1, 2, 3, 9]);
		const bodies: BodyInit[] = ["h\u00e9llo", bytes.subarray(1, 4), bytes.buffer.slice(1, 4) as ArrayBuffer, new Blob([bytes.subarray(1, 4)])];
		const expected = [Array.from(encoder.encode("h\u00e9llo")), [1, 2, 3], [1, 2, 3], [1, 2, 3]];
		for (const [index, body] of bodies.entries()) {
			connection.reply(200, {}, fixed(""));
			await target.fetch("/api/x", { method: "POST", body });
			assert.deepEqual(Array.from((connection.calls[index]?.init.body as Uint8Array | undefined) ?? []), expected[index]);
		}
		connection.reply(200, {}, fixed(""));
		await target.fetch(new Request(`${ORIGIN}/api/x`, { method: "PUT", body: "req" }));
		assert.equal(connection.calls[4]?.init.method, "PUT");
		assert.equal(new TextDecoder().decode(connection.calls[4]?.init.body as Uint8Array), "req");
		connection.reply(200, {}, fixed(""));
		await target.fetch("/api/x");
		assert.equal(connection.calls[5]?.init.body, undefined);
	});

	it("rejects form data and other unsupported bodies with a TypeError", async () => {
		const { connection, target } = setup();
		const unsupported: unknown[] = [new FormData(), new URLSearchParams("a=1")];
		for (const body of unsupported) {
			await assert.rejects(target.fetch("/api/x", { method: "POST", body: body as BodyInit }), TypeError);
		}
		assert.equal(connection.calls.length, 0);
	});

	it("passes stream bodies through unbuffered with duplex half", async () => {
		const { connection, target } = setup();
		const source = live();
		connection.reply(200, {}, fixed(""));
		await target.fetch("/api/stt/x", { method: "POST", headers: { "content-type": "application/octet-stream" }, body: source.body, duplex: "half" } as RequestInit);
		const body = connection.calls[0]?.init.body;
		assert.equal(body, source.body);
		assert.equal(source.body.locked, false);
		assert.deepEqual(connection.calls[0]?.init.headers, { "content-type": "application/octet-stream" });
	});

	it("hands large array, array buffer and blob bodies to the connection for streaming", async () => {
		const { connection, target } = setup();
		const big = Uint8Array.from({ length: 40_000 }, (_, index) => index % 251);
		const bodies: BodyInit[] = [big, big.buffer.slice(0) as ArrayBuffer, new Blob([big])];
		for (const body of bodies) {
			connection.reply(200, {}, fixed(""));
			await target.fetch("/api/x", { method: "POST", body });
		}
		const [array, buffer, blob] = connection.calls.map((call) => call.init.body);
		assert.deepEqual(array, big);
		assert.deepEqual(buffer, big);
		assert.ok(blob instanceof ReadableStream);
		const reader = blob.getReader();
		const parts: Uint8Array[] = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			parts.push(value);
		}
		assert.deepEqual(new Uint8Array(Buffer.concat(parts)), big);
	});

	it("keeps a small Request body inline and streams a large or live one without buffering it", async () => {
		const { connection, target } = setup();
		const big = Uint8Array.from({ length: 70_000 }, (_, index) => index % 253);
		connection.reply(200, {}, fixed(""));
		await target.fetch(new Request(`${ORIGIN}/api/x`, { method: "POST", body: big, duplex: "half" } as RequestInit));
		const streamed = connection.calls[0]?.init.body;
		assert.ok(streamed instanceof ReadableStream);
		const reader = streamed.getReader();
		const parts: Uint8Array[] = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			parts.push(value);
		}
		assert.deepEqual(new Uint8Array(Buffer.concat(parts)), big);

		const source = live();
		connection.reply(200, {}, fixed(""));
		const sent = target.fetch(new Request(`${ORIGIN}/api/x`, { method: "POST", body: source.body, duplex: "half" } as RequestInit));
		source.push("a".repeat(30_000));
		await sent;
		const liveBody = connection.calls[1]?.init.body;
		assert.ok(liveBody instanceof ReadableStream);
		source.push("b".repeat(10));
		source.end();
		const liveReader = liveBody.getReader();
		let total = "";
		for (;;) {
			const { done, value } = await liveReader.read();
			if (done) break;
			total += new TextDecoder().decode(value);
		}
		assert.equal(total, "a".repeat(30_000) + "b".repeat(10));
	});

	it("supports GET, POST, PUT and DELETE and rejects other methods", async () => {
		const { connection, target } = setup();
		for (const method of ["get", "POST", "put", "DELETE"]) {
			connection.reply(200, {}, fixed(""));
			await target.fetch("/api/x", { method });
		}
		assert.deepEqual(
			connection.calls.map((call) => call.init.method),
			["GET", "POST", "PUT", "DELETE"],
		);
		for (const method of ["PATCH", "HEAD", "OPTIONS"]) {
			await assert.rejects(target.fetch("/api/x", { method }), TypeError);
		}
		assert.equal(connection.calls.length, 4);
	});

	it("returns a streaming Response with status and headers", async () => {
		const { connection, target } = setup();
		const stream = live();
		connection.reply(201, { "content-type": "text/plain", "x-extra": "1" }, stream.body);
		const response = await target.fetch("/api/x");
		assert.equal(response.status, 201);
		assert.equal(response.headers.get("content-type"), "text/plain");
		assert.equal(response.headers.get("x-extra"), "1");
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		stream.push("one");
		assert.equal(new TextDecoder().decode((await reader.read()).value), "one");
		stream.push("two");
		stream.end();
		assert.equal(new TextDecoder().decode((await reader.read()).value), "two");
		assert.equal((await reader.read()).done, true);
	});

	it("builds null-body responses for 204 and propagates failures and aborts", async () => {
		const { connection, target } = setup();
		connection.reply(204, {}, fixed(""));
		const empty = await target.fetch("/api/x", { method: "DELETE" });
		assert.equal(empty.status, 204);
		assert.equal(empty.body, null);
		await assert.rejects(target.fetch("/api/x"), TypeError);
		connection.queue.push((_init, signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
		const controller = new AbortController();
		const pending = target.fetch("/api/x", { signal: controller.signal });
		controller.abort();
		await assert.rejects(pending, (error: unknown) => (error as Error).name === "AbortError");
		assert.equal(connection.calls.at(-1)?.signal, controller.signal);
	});

	it("restores the originals when uninstalled", () => {
		const { target, uninstall, nativeFetch, nativeEventSource } = setup();
		assert.notEqual(target.fetch, nativeFetch);
		uninstall();
		assert.equal(target.fetch, nativeFetch);
		assert.equal(target.EventSource, nativeEventSource);
	});
});

describe("phone EventSource transport", () => {
	it("uses the native EventSource for non-API urls", () => {
		const { connection, target } = setup();
		new target.EventSource("/other/stream");
		new target.EventSource("https://other.example.com/api/stream");
		assert.deepEqual(target.nativeSources, ["/other/stream", "https://other.example.com/api/stream"]);
		assert.equal(connection.calls.length, 0);
	});

	it("opens, parses events across chunk boundaries, and honors named events", async () => {
		const { connection, target } = setup();
		const stream = live();
		connection.sse(stream);
		const source = new target.EventSource("/api/tutor/events?id=1");
		assert.equal(source.readyState, 0);
		assert.equal(source.url, `${ORIGIN}/api/tutor/events?id=1`);
		const opened: string[] = [];
		const messages: MessageEvent[] = [];
		const named: MessageEvent[] = [];
		source.onopen = () => opened.push("open");
		source.onmessage = (event) => messages.push(event);
		source.addEventListener("tick", (event) => named.push(event as MessageEvent));
		await until(() => opened.length === 1);
		assert.equal(source.readyState, 1);
		assert.deepEqual(connection.calls[0]?.init, { method: "GET", path: "/api/tutor/events?id=1", headers: { accept: "text/event-stream" } });

		stream.push(": comment\n\ndata: hel");
		stream.push("lo\ndata: world\n\nevent: ti");
		stream.push("ck\ndata: {\"n\":1}\nid: 5\n\n");
		stream.push("data: crlf\r\n\r\ndata: split-cr\r");
		stream.push("\n\r\ndata\n\n:x\nunknown: y\n\n");
		await until(() => messages.length === 4 && named.length === 1);
		assert.deepEqual(
			messages.map((event) => event.data),
			["hello\nworld", "crlf", "split-cr", ""],
		);
		assert.equal(named[0]?.data, '{"n":1}');
		assert.equal(named[0]?.lastEventId, "5");
		assert.equal(messages[0]?.lastEventId, "");
		assert.equal(messages[1]?.lastEventId, "5");
		assert.equal(messages[0]?.origin, ORIGIN);
		assert.equal(named.length, 1);
		source.close();
	});

	it("decodes multi-byte characters split across chunks", async () => {
		const { connection, target } = setup();
		const bytes = encoder.encode("data: \u00e9\u4e2d\n\n");
		let controller!: ReadableStreamDefaultController<Uint8Array>;
		connection.reply(
			200,
			{ "content-type": "text/event-stream" },
			new ReadableStream<Uint8Array>({
				start: (c) => {
					controller = c;
				},
			}),
		);
		const source = new target.EventSource("/api/e");
		const messages: string[] = [];
		source.onmessage = (event) => messages.push(event.data);
		await until(() => source.readyState === 1);
		controller.enqueue(bytes.subarray(0, 8));
		await sleep(10);
		controller.enqueue(bytes.subarray(8));
		await until(() => messages.length === 1);
		assert.deepEqual(messages, ["\u00e9\u4e2d"]);
		source.close();
	});

	it("reconnects after the stream ends using the server retry and last-event-id", async () => {
		const { connection, target } = setup();
		const first = live();
		const second = live();
		connection.sse(first);
		connection.sse(second);
		const source = new target.EventSource("/api/e");
		const events: string[] = [];
		source.onopen = () => events.push("open");
		source.onerror = () => events.push(`error:${source.readyState}`);
		source.onmessage = (event) => events.push(`message:${event.data}`);
		await until(() => events.length === 1);
		first.push("retry: 10\nid: 42\ndata: one\n\n");
		await until(() => events.includes("message:one"));
		first.end();
		await until(() => connection.calls.length === 2);
		assert.deepEqual(events.slice(0, 3), ["open", "message:one", "error:0"]);
		assert.deepEqual(connection.calls[1]?.init.headers, { accept: "text/event-stream", "last-event-id": "42" });
		await until(() => events.filter((event) => event === "open").length === 2);
		assert.equal(source.readyState, 1);
		second.push("data: two\n\n");
		await until(() => events.includes("message:two"));
		source.close();
		assert.equal(source.readyState, 2);
	});

	it("waits the default 3 seconds before reconnecting after a request failure", async () => {
		const { connection, target } = setup();
		mock.timers.enable({ apis: ["setTimeout"] });
		const source = new target.EventSource("/api/e");
		const errors: number[] = [];
		source.onerror = () => errors.push(source.readyState);
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(connection.calls.length, 1);
		assert.deepEqual(errors, [0]);
		mock.timers.tick(2999);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(connection.calls.length, 1);
		connection.sse(live());
		mock.timers.tick(1);
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(connection.calls.length, 2);
		assert.equal(source.readyState, 1);
		source.close();
	});

	it("close() aborts the request, cancels a pending reconnect, and stops delivery", async () => {
		const { connection, target } = setup();
		const stream = live();
		connection.sse(stream);
		const source = new target.EventSource("/api/e");
		const messages: string[] = [];
		source.onmessage = (event) => {
			messages.push(event.data);
			source.close();
		};
		await until(() => source.readyState === 1);
		const signal = connection.calls[0]?.signal;
		stream.push("data: a\n\ndata: b\n\n");
		await until(() => messages.length === 1);
		await sleep(30);
		assert.deepEqual(messages, ["a"]);
		assert.equal(source.readyState, 2);
		assert.equal(signal?.aborted, true);

		const ended = live();
		connection.sse(ended);
		const waiting = new target.EventSource("/api/e");
		const errors: number[] = [];
		waiting.onerror = () => errors.push(waiting.readyState);
		await until(() => waiting.readyState === 1);
		ended.end();
		await until(() => errors.length === 1);
		waiting.close();
		await sleep(30);
		assert.equal(connection.calls.length, 2);
		assert.deepEqual(errors, [0]);
	});

	it("closes permanently and reports an error for a non-event-stream response", async () => {
		const { connection, target } = setup();
		connection.reply(403, { "content-type": "application/json" }, fixed("{}"));
		const source = new target.EventSource("/api/e");
		const errors: number[] = [];
		source.onerror = () => errors.push(source.readyState);
		await until(() => errors.length === 1);
		assert.equal(source.readyState, 2);
		await sleep(30);
		assert.equal(connection.calls.length, 1);
		connection.reply(200, { "content-type": "text/html" }, fixed("<p>"));
		const html = new target.EventSource("/api/e");
		await until(() => html.readyState === 2);
	});
});
