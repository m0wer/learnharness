import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { DICTATION_MAX_PCM_BYTES } from "../src/core/dictation.ts";
import { DictationSetupError } from "../components/dictation-engines.ts";
import type { DictationRunConfig } from "../components/dictation-preference.ts";
import { createPhoneBatchSession, startDictationSession } from "../phone/src/shims/dictation-engines.ts";

const CONFIG: DictationRunConfig = { engine: "custom", language: "en", customBaseUrl: "http://stt.test/v1", customModel: "whisper", groqModel: "whisper-large-v3-turbo" };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

type Call = { url: string; init: RequestInit & { duplex?: "half" }; received: Uint8Array[] };
type Step = Response | Error | "early-error";

function harness(steps: Step[]) {
	const calls: Call[] = [];
	const send = async (url: string, init: RequestInit & { duplex?: "half" }): Promise<Response> => {
		const call: Call = { url, init, received: [] };
		const step = steps[calls.length] ?? Response.json({ text: "default" });
		calls.push(call);
		if (step === "early-error") throw new TypeError("Network request failed");
		if (init.body instanceof ReadableStream) {
			const reader = init.body.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				call.received.push(value);
			}
		} else call.received.push(init.body as Uint8Array);
		if (step instanceof Error) throw step;
		return step;
	};
	const events = { ready: 0, limit: 0 };
	const session = createPhoneBatchSession(CONFIG, { ready: () => { events.ready++; }, limit: () => { events.limit++; } }, send);
	return { calls, events, session };
}

const frame = (samples: number, value = 1) => new Int16Array(samples).fill(value);
const sizes = (call: Call) => call.received.map((chunk) => chunk.byteLength);
const total = (call: Call) => call.received.reduce((sum, chunk) => sum + chunk.byteLength, 0);

describe("phone batch dictation session", () => {
	it("streams coalesced chunks while recording and resolves the transcript on finish", async () => {
		const { calls, events, session } = harness([Response.json({ text: "hello world" })]);
		session.connect();
		assert.equal(events.ready, 1);
		for (let i = 0; i < 10; i++) session.push(frame(2048));
		await tick();
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.url, "/api/stt/transcribe/custom");
		assert.deepEqual(sizes(calls[0]!), [16384, 16384]);
		session.finish();
		assert.equal(await session.result, "hello world");
		assert.deepEqual(sizes(calls[0]!), [16384, 16384, 8192]);
		assert.equal(calls.length, 1);
		const { init } = calls[0]!;
		assert.equal(init.method, "POST");
		assert.equal(init.duplex, "half");
		const headers = init.headers as Record<string, string>;
		assert.equal(headers["Content-Type"], "application/octet-stream");
		assert.deepEqual(JSON.parse(decodeURIComponent(headers["x-dictation-config"]!)), CONFIG);
	});

	it("never sends a chunk above the relay record size", async () => {
		const { calls, session } = harness([]);
		session.connect();
		session.push(frame(30000));
		session.push(frame(30000));
		session.finish();
		await session.result;
		assert.ok(sizes(calls[0]!).every((size) => size <= 28 * 1024));
		assert.equal(total(calls[0]!), 120000);
	});

	it("resolves an empty recording to an empty string and aborts the upload", async () => {
		const { calls, session } = harness([]);
		session.connect();
		session.finish();
		assert.equal(await session.result, "");
		await tick();
		assert.equal(calls[0]!.init.signal!.aborted, true);
		assert.equal(calls.length, 1);
	});

	it("cancels to an empty string and aborts the upload", async () => {
		const { calls, session } = harness([]);
		session.connect();
		session.push(frame(9000));
		session.cancel();
		assert.equal(await session.result, "");
		await tick();
		assert.equal(calls[0]!.init.signal!.aborted, true);
		assert.equal(calls.length, 1);
	});

	it("retries once with the full recording when the stream fails in transport", async () => {
		const { calls, session } = harness(["early-error", Response.json({ text: "second try" })]);
		session.connect();
		await tick();
		session.push(frame(9000, 3));
		session.push(frame(9000, 5));
		session.finish();
		assert.equal(await session.result, "second try");
		assert.equal(calls.length, 2);
		const retry = calls[1]!;
		assert.ok(retry.init.body instanceof Uint8Array);
		assert.equal(retry.init.duplex, undefined);
		assert.equal(retry.received[0]!.byteLength, 36000);
		const samples = new Int16Array(retry.received[0]!.buffer, retry.received[0]!.byteOffset, 18000);
		assert.equal(samples[0], 3);
		assert.equal(samples[17999], 5);
	});

	it("retries when the app cut the long upload with 408", async () => {
		const { calls, session } = harness([new Response(JSON.stringify({ message: "The upload took too long." }), { status: 408 }), Response.json({ text: "ok" })]);
		session.connect();
		session.push(frame(9000));
		session.finish();
		assert.equal(await session.result, "ok");
		assert.equal(calls.length, 2);
		assert.equal(total(calls[1]!), 18000);
	});

	it("does not retry a reply from the transcription route", async () => {
		for (const status of [400, 409, 413, 415, 502, 503]) {
			const { calls, session } = harness([Response.json({ message: `route said ${status}` }, { status })]);
			session.connect();
			session.push(frame(2048));
			session.finish();
			await assert.rejects(session.result, new Error(`route said ${status}`));
			assert.equal(calls.length, 1, `status ${status}`);
		}
	});

	it("falls back to the engine label when the reply has no message", async () => {
		const { session } = harness([new Response("<html>", { status: 500 })]);
		session.connect();
		session.push(frame(2048));
		session.finish();
		await assert.rejects(session.result, new Error("Custom transcription server transcription failed"));
	});

	it("reports the transport error when the retry fails too", async () => {
		const { calls, session } = harness(["early-error", new TypeError("Network request failed")]);
		session.connect();
		session.push(frame(2048));
		session.finish();
		await assert.rejects(session.result, new TypeError("Network request failed"));
		assert.equal(calls.length, 2);
	});

	it("keeps at most ten minutes and reports the limit", async () => {
		const { calls, events, session } = harness([]);
		session.connect();
		const samples = 65536;
		for (let i = 0; i < Math.ceil(DICTATION_MAX_PCM_BYTES / (samples * 2)) + 2; i++) session.push(frame(samples));
		assert.ok(events.limit > 0);
		session.finish();
		await session.result;
		assert.equal(total(calls[0]!), DICTATION_MAX_PCM_BYTES);
	});
});

describe("phone dictation start", () => {
	const realFetch = globalThis.fetch;
	afterEach(() => { globalThis.fetch = realFetch; });

	it("keeps the original setup errors and their class", async () => {
		const events = { ready: () => {}, limit: () => {} };
		await assert.rejects(startDictationSession({ ...CONFIG, customModel: "" }, events, new AbortController().signal), (error: unknown) => error instanceof DictationSetupError && error.row === "dictation");
	});

	it("uploads through the phone session for a ready batch engine", async () => {
		const urls: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			urls.push(String(input));
			return Response.json({ text: "spoken" });
		}) as typeof fetch;
		const session = await startDictationSession(CONFIG, { ready: () => {}, limit: () => {} }, new AbortController().signal);
		session.connect();
		session.push(frame(2048));
		session.finish();
		assert.equal(await session.result, "spoken");
		assert.deepEqual(urls, ["/api/stt/transcribe/custom"]);
	});
});
