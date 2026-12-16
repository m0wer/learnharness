import { DICTATION_ENGINES, DICTATION_MAX_PCM_BYTES } from "../../../src/core/dictation.ts";
import * as original from "../../../components/dictation-engines.ts";
import type { DictationRunConfig } from "../../../components/dictation-preference.ts";

export * from "../../../components/dictation-engines.ts";

type Events = Parameters<typeof original.startDictationSession>[1];
type Send = (input: string, init: RequestInit & { duplex?: "half" }) => Promise<Response>;
type Outcome = { kind: "text"; text: string } | { kind: "failed"; error: Error } | { kind: "retry" } | { kind: "cancelled" };

const CHUNK_MIN_BYTES = 16 * 1024;
const CHUNK_MAX_BYTES = 28 * 1024;
const FINISH_TIMEOUT_MS = 300_000;
const REQUEST_TIMEOUT_STATUS = 408;

function join(parts: Uint8Array[], size: number): Uint8Array {
	const joined = new Uint8Array(size);
	let offset = 0;
	for (const part of parts) {
		joined.set(part, offset);
		offset += part.byteLength;
	}
	return joined;
}

/** Uploads the recording while it is made so the relay carries it during speech.
 * The full PCM stays in memory: a dropped stream, or the app's request timeout
 * on a long recording, is repaired by one plain upload after Stop. */
export function createPhoneBatchSession(config: DictationRunConfig, events: Events, send: Send = (input, init) => fetch(input, init)): original.DictationSession {
	const label = DICTATION_ENGINES.find((engine) => engine.id === config.engine)!.label;
	const url = `/api/stt/transcribe/${config.engine}`;
	const headers = { "Content-Type": "application/octet-stream", "x-dictation-config": encodeURIComponent(JSON.stringify(config)) };
	let resolve!: (text: string) => void;
	let reject!: (error: unknown) => void;
	const result = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
	const kept: Uint8Array[] = [];
	let bytes = 0;
	let pending: Uint8Array[] = [];
	let pendingBytes = 0;
	let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	let streaming = false;
	let streamed: Promise<Outcome> | null = null;
	let attempt = new AbortController();
	let finishing = false;
	let cancelled = false;
	let timedOut = false;

	async function upload(body: ReadableStream<Uint8Array> | Uint8Array, first: boolean): Promise<Outcome> {
		try {
			const init: RequestInit & { duplex?: "half" } = { method: "POST", headers, body: body as BodyInit, signal: attempt.signal };
			if (!(body instanceof Uint8Array)) init.duplex = "half";
			const response = await send(url, init);
			if (first && response.status === REQUEST_TIMEOUT_STATUS) {
				void response.body?.cancel().catch(() => undefined);
				return { kind: "retry" };
			}
			const reply = await response.json().catch(() => null) as { text?: unknown; message?: unknown } | null;
			if (!response.ok || typeof reply?.text !== "string") {
				return { kind: "failed", error: new Error(typeof reply?.message === "string" ? reply.message : `${label} transcription failed`) };
			}
			return { kind: "text", text: reply.text };
		} catch (error) {
			if (cancelled) return { kind: "cancelled" };
			if (timedOut) return { kind: "failed", error: new Error("Transcription timed out.") };
			if (first) return { kind: "retry" };
			return { kind: "failed", error: error instanceof Error ? error : new Error(`${label} transcription failed`) };
		}
	}

	function flush() {
		if (!pendingBytes) return;
		const joined = join(pending, pendingBytes);
		pending = [];
		pendingBytes = 0;
		if (!streaming) return;
		try {
			for (let at = 0; at < joined.length; at += CHUNK_MAX_BYTES) controller!.enqueue(joined.subarray(at, at + CHUNK_MAX_BYTES));
		} catch {
			streaming = false;
		}
	}

	function stopStreaming() {
		streaming = false;
		pending = [];
		pendingBytes = 0;
		try { controller?.close(); } catch { /* already closed or cancelled */ }
	}

	async function settle() {
		const timer = setTimeout(() => { timedOut = true; attempt.abort(); }, FINISH_TIMEOUT_MS);
		try {
			let outcome: Outcome = streamed ? await streamed : { kind: "retry" };
			if (outcome.kind === "retry" && !cancelled && !timedOut) {
				attempt = new AbortController();
				outcome = await upload(join(kept, bytes), false);
			}
			if (cancelled) return;
			if (outcome.kind === "text") resolve(outcome.text);
			else reject(outcome.kind === "failed" ? outcome.error : new Error(`${label} transcription failed`));
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		result,
		connect() {
			if (cancelled || streamed) return;
			const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
			streaming = true;
			streamed = upload(body, true).then((outcome) => { stopStreaming(); return outcome; });
			events.ready();
		},
		push(frame) {
			if (finishing || cancelled) return;
			const remaining = DICTATION_MAX_PCM_BYTES - bytes;
			if (frame.byteLength > remaining) frame = frame.slice(0, remaining / 2);
			if (frame.length) {
				const part = new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength);
				kept.push(part);
				bytes += part.byteLength;
				if (streaming) {
					pending.push(part);
					pendingBytes += part.byteLength;
					if (pendingBytes >= CHUNK_MIN_BYTES) flush();
				}
			}
			if (bytes >= DICTATION_MAX_PCM_BYTES) events.limit();
		},
		finish() {
			if (finishing || cancelled) return;
			finishing = true;
			if (streaming) {
				flush();
				stopStreaming();
			}
			if (!bytes) {
				cancelled = true;
				attempt.abort();
				resolve("");
				return;
			}
			void settle();
		},
		cancel() {
			cancelled = true;
			kept.length = 0;
			pending = [];
			pendingBytes = 0;
			attempt.abort();
			resolve("");
		},
	};
}

export async function startDictationSession(config: DictationRunConfig, events: Events, signal: AbortSignal): Promise<original.DictationSession> {
	const checked = await original.startDictationSession(config, events, signal);
	return config.engine === "deepgram" ? checked : createPhoneBatchSession(config, events);
}
