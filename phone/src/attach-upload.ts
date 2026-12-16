import { MAX_REQUEST_BODY_BYTES, encodeB64u, utf8Encode } from "../../src/remote/protocol.ts";

export const UPLOADS_PATH = "/api/phone/uploads";
export const UPDATE_MESSAGE = "Update LearnHarness on your computer to attach files.";
export const INTERRUPTED_MESSAGE = "Upload interrupted. Try again.";

const UNSUPPORTED_ERROR = "Not available on the phone.";
const MAX_WIRE_NAME_BYTES = 300;
const MAX_CONTENT_TYPE_CHARS = 200;
const FALLBACK_NAME = "upload";
const FALLBACK_TYPE = "application/octet-stream";

export type UploadLimits = { maxFileBytes: number; maxTotalBytes: number; maxFiles: number };
export type UploadCapability = { state: "ready"; limits: UploadLimits } | { state: "unsupported" } | { state: "unknown" };
export type UploadedFile = { path: string; name: string; size: number };
export type Fetch = (input: string, init?: RequestInit & { duplex?: "half" }) => Promise<Response>;

const liveFetch: Fetch = (input, init) => fetch(input, init);

export class UploadError extends Error {}

function utf8Length(text: string): number {
	return utf8Encode(text).length;
}

/** The name as sent on the wire: base64url of its UTF-8 bytes, shortened (extension kept) so the query stays small. */
export function wireName(original: string): string {
	let name = original.length > 0 ? original : FALLBACK_NAME;
	if (utf8Length(name) > MAX_WIRE_NAME_BYTES) {
		const extension = /\.[^./\\]{1,20}$/u.exec(name)?.[0] ?? "";
		let stem = "";
		for (const char of name.slice(0, name.length - extension.length)) {
			if (utf8Length(stem + char + extension) > MAX_WIRE_NAME_BYTES) break;
			stem += char;
		}
		name = stem + extension;
	}
	return encodeB64u(utf8Encode(name));
}

export function contentTypeOf(type: string): string {
	return type.length > 0 && type.length <= MAX_CONTENT_TYPE_CHARS && /^[\x20-\x7e]+$/.test(type) ? type : FALLBACK_TYPE;
}

export function formatMegabytes(bytes: number): string {
	const value = bytes / (1024 * 1024);
	return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
}

export function oversizeMessage(names: string[], maxFileBytes: number): string {
	return `${names.join(", ")} ${names.length === 1 ? "is" : "are"} larger than ${formatMegabytes(maxFileBytes)}.`;
}

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export async function probeUploads(fetchFn: Fetch = liveFetch): Promise<UploadCapability> {
	try {
		const response = await fetchFn(UPLOADS_PATH);
		const reply = (await response.json().catch(() => null)) as Record<string, unknown> | null;
		if (response.status === 403) return reply?.error === UNSUPPORTED_ERROR ? { state: "unsupported" } : { state: "unknown" };
		if (response.status !== 200 || !reply) return { state: "unknown" };
		const { maxFileBytes, maxTotalBytes, maxFiles } = reply;
		if (!positive(maxFileBytes) || !positive(maxTotalBytes) || !positive(maxFiles)) return { state: "unknown" };
		return { state: "ready", limits: { maxFileBytes, maxTotalBytes, maxFiles } };
	} catch {
		return { state: "unknown" };
	}
}

/** Caches a definite answer; a failed probe is never cached, so the next ensure() asks again. */
export class UploadProbe {
	#fetch: Fetch | undefined;
	#cached: UploadCapability = { state: "unknown" };
	#inflight: Promise<UploadCapability> | null = null;
	#generation = 0;

	constructor(fetchFn?: Fetch) {
		this.#fetch = fetchFn;
	}

	current(): UploadCapability {
		return this.#cached;
	}

	reset(): void {
		this.#generation++;
		this.#cached = { state: "unknown" };
		this.#inflight = null;
	}

	ensure(): Promise<UploadCapability> {
		if (this.#cached.state !== "unknown") return Promise.resolve(this.#cached);
		if (this.#inflight) return this.#inflight;
		const generation = this.#generation;
		const run = probeUploads(this.#fetch).then((result) => {
			if (generation === this.#generation) {
				this.#cached = result;
				this.#inflight = null;
			}
			return result;
		});
		this.#inflight = run;
		return run;
	}
}

/** Chunks of at most one record, read only as the transport asks for them, so the count follows what is sent. */
export function fileBody(file: Blob, onSent: (bytes: number) => void): ReadableStream<Uint8Array> {
	const reader = file.stream().getReader();
	let rest = new Uint8Array(0);
	let sent = 0;
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				while (rest.length === 0) {
					const { done, value } = await reader.read();
					if (done) {
						controller.close();
						return;
					}
					rest = value;
				}
				const part = rest.subarray(0, MAX_REQUEST_BODY_BYTES);
				rest = rest.subarray(part.length);
				sent += part.length;
				onSent(sent);
				controller.enqueue(part);
			},
			cancel: (reason) => reader.cancel(reason),
		},
		{ highWaterMark: 0 },
	);
}

export async function uploadFile(file: File, options: { signal: AbortSignal; onSent: (bytes: number) => void; fetchFn?: Fetch }): Promise<UploadedFile> {
	const fetchFn = options.fetchFn ?? liveFetch;
	let text: string;
	let status: number;
	try {
		const response = await fetchFn(`${UPLOADS_PATH}?name=${wireName(file.name)}`, {
			method: "POST",
			headers: { "content-type": contentTypeOf(file.type) },
			body: fileBody(file, options.onSent),
			signal: options.signal,
			duplex: "half",
		});
		status = response.status;
		text = await response.text();
	} catch (error) {
		if (options.signal.aborted) throw error;
		throw new UploadError(INTERRUPTED_MESSAGE);
	}
	let reply: Record<string, unknown> | null = null;
	try {
		reply = JSON.parse(text) as Record<string, unknown> | null;
	} catch {
		reply = null;
	}
	if (status === 201 && typeof reply?.path === "string") {
		return { path: reply.path, name: typeof reply.name === "string" ? reply.name : file.name, size: typeof reply.size === "number" ? reply.size : file.size };
	}
	if (typeof reply?.error === "string" && reply.error.length > 0) throw new UploadError(reply.error);
	throw new UploadError(status === 201 ? INTERRUPTED_MESSAGE : `The computer could not take the file (error ${status}).`);
}

export type UploadHooks = {
	limits: UploadLimits;
	signal: AbortSignal;
	fetchFn?: Fetch;
	onStart(index: number, total: number, file: File): void;
	onSent(bytes: number, file: File): void;
	onUploaded(uploaded: UploadedFile): void;
};

/** Uploads one file at a time and stops at the first failure. Returns the readable problems, empty on success. */
export async function runUploads(files: File[], hooks: UploadHooks): Promise<string[]> {
	const oversize = files.filter((file) => file.size > hooks.limits.maxFileBytes);
	const accepted = files.filter((file) => file.size <= hooks.limits.maxFileBytes);
	const problems = oversize.length > 0 ? [oversizeMessage(oversize.map((file) => file.name || FALLBACK_NAME), hooks.limits.maxFileBytes)] : [];
	for (const [index, file] of accepted.entries()) {
		if (hooks.signal.aborted) break;
		hooks.onStart(index + 1, accepted.length, file);
		try {
			hooks.onUploaded(await uploadFile(file, { signal: hooks.signal, fetchFn: hooks.fetchFn, onSent: (bytes) => hooks.onSent(bytes, file) }));
		} catch (error) {
			if (hooks.signal.aborted) break;
			problems.push(error instanceof UploadError ? error.message : INTERRUPTED_MESSAGE);
			break;
		}
	}
	return problems;
}
