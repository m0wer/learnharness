import { randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MAX_STREAMED_REQUEST_BYTES, decodeB64u, utf8Decode } from "../../remote/protocol.ts";
import { PHONE_UPLOADS_DIR } from "../file-access.ts";

export type UploadOptions = {
	root?: string;
	maxFileBytes?: number;
	maxTotalBytes?: number;
	maxFiles?: number;
	timeoutMs?: number;
	now?: () => Date;
	home?: string;
};

export type UploadResult = { status: number; json: unknown };

const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_FILES = 1000;
const TIMEOUT_MS = 10 * 60_000;
const MAX_NAME_BYTES = 120;
const MAX_EXTENSION_BYTES = 20;
const NAME_QUERY = /^name=([A-Za-z0-9_-]{1,1000})$/;
const HIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
const INVALID_CHARS = /[<>:"|?*]/g;
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const busyRoots = new Set<string>();

class UploadFailure extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const failure = (status: number, message: string) => new UploadFailure(status, message);

function megabytes(bytes: number): string {
	const value = bytes / (1024 * 1024);
	return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

function truncateBytes(text: string, limit: number): string {
	let out = "";
	for (const char of text) {
		if (byteLength(out + char) > limit) break;
		out += char;
	}
	return out;
}

export function safeUploadName(original: string): string {
	const segments = original.normalize("NFC").split(/[\\/]/).filter((segment) => segment.length > 0);
	let name = (segments.at(-1) ?? "").replace(HIDDEN_CHARS, "").replace(INVALID_CHARS, "_");
	name = name.replace(/^[. ]+/, "").replace(/[. ]+$/, "");
	if (RESERVED_NAME.test(name.split(".")[0]!.trimEnd())) name = `_${name}`;
	if (byteLength(name) > MAX_NAME_BYTES) {
		const dot = name.lastIndexOf(".");
		const extension = dot > 0 && byteLength(name.slice(dot)) <= MAX_EXTENSION_BYTES ? name.slice(dot) : "";
		const stem = truncateBytes(name.slice(0, name.length - extension.length), MAX_NAME_BYTES - byteLength(extension));
		name = stem.replace(/[. ]+$/, "") + extension;
	}
	return name.length > 0 ? name : "upload";
}

export function uploadReference(absolute: string, home: string = os.homedir()): string {
	const relative = path.relative(home, absolute);
	if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return absolute;
	return `~/${relative.split(path.sep).join("/")}`;
}

function stamp(date: Date): string {
	return date.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

async function usage(root: string): Promise<{ bytes: number; files: number }> {
	let bytes = 0;
	let files = 0;
	let folders;
	try {
		folders = await fs.readdir(/* turbopackIgnore: true */ root, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { bytes, files };
		throw error;
	}
	for (const folder of folders) {
		if (!folder.isDirectory()) continue;
		const directory = path.join(/* turbopackIgnore: true */ root, folder.name);
		let entries;
		try {
			entries = await fs.readdir(/* turbopackIgnore: true */ directory, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			try {
				bytes += (await fs.stat(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ directory, entry.name))).size;
				files += 1;
			} catch {
				continue;
			}
		}
	}
	return { bytes, files };
}

function limitsOf(options: UploadOptions) {
	return {
		maxFileBytes: options.maxFileBytes ?? MAX_STREAMED_REQUEST_BYTES,
		maxTotalBytes: options.maxTotalBytes ?? MAX_TOTAL_BYTES,
		maxFiles: options.maxFiles ?? MAX_FILES,
	};
}

export async function uploadStatus(options: UploadOptions = {}): Promise<UploadResult> {
	const used = await usage(options.root ?? PHONE_UPLOADS_DIR);
	return { status: 200, json: { ...limitsOf(options), usedBytes: used.bytes, fileCount: used.files } };
}

function parseName(query: string): string {
	const match = NAME_QUERY.exec(query);
	if (!match) throw failure(400, "The file name is missing or not valid.");
	try {
		return utf8Decode(decodeB64u(match[1]!));
	} catch {
		throw failure(400, "The file name is missing or not valid.");
	}
}

const storageFull = (what: string) => failure(507, `${what} The files are kept in the phone uploads folder on the computer; delete some there to make room.`);

async function receive(
	body: ReadableStream<Uint8Array>,
	name: string,
	signal: AbortSignal,
	options: UploadOptions,
	root: string,
): Promise<{ file: string; size: number; cleanup: () => Promise<void> }> {
	const limits = limitsOf(options);
	const used = await usage(root);
	if (used.files + 1 > limits.maxFiles) throw storageFull(`The upload folder already holds ${limits.maxFiles} files.`);
	if (used.bytes >= limits.maxTotalBytes) throw storageFull(`The upload folder is full (${megabytes(limits.maxTotalBytes)} limit).`);
	await fs.mkdir(/* turbopackIgnore: true */ root, { recursive: true, mode: 0o700 });
	const directory = path.join(/* turbopackIgnore: true */ root, `${stamp((options.now ?? (() => new Date()))())}-${randomBytes(4).toString("hex")}`);
	await fs.mkdir(/* turbopackIgnore: true */ directory, { mode: 0o700 });
	const cleanup = () => fs.rm(/* turbopackIgnore: true */ directory, { recursive: true, force: true }).catch(() => undefined);
	const final = path.join(/* turbopackIgnore: true */ directory, name);
	let handle: fs.FileHandle | undefined;
	let timedOut = false;
	const reader = body.getReader();
	const stop = () => void reader.cancel().catch(() => undefined);
	signal.addEventListener("abort", stop, { once: true });
	const timer = setTimeout(() => {
		timedOut = true;
		stop();
	}, options.timeoutMs ?? TIMEOUT_MS);
	try {
		handle = await fs.open(/* turbopackIgnore: true */ `${final}.part`, "wx", 0o600);
		let size = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.length;
			if (size > limits.maxFileBytes) throw failure(413, `That file is larger than ${megabytes(limits.maxFileBytes)}.`);
			if (used.bytes + size > limits.maxTotalBytes) throw storageFull(`The upload folder is full (${megabytes(limits.maxTotalBytes)} limit).`);
			await handle.write(value);
		}
		if (timedOut) throw failure(408, "The upload took too long.");
		signal.throwIfAborted();
		if (size === 0) throw failure(400, "The file is empty.");
		await handle.sync();
		await handle.close();
		handle = undefined;
		await fs.rename(/* turbopackIgnore: true */ `${final}.part`, final);
		return { file: final, size, cleanup };
	} catch (error) {
		stop();
		await handle?.close().catch(() => undefined);
		await cleanup();
		if (timedOut && !(error instanceof UploadFailure)) throw failure(408, "The upload took too long.");
		throw error;
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", stop);
	}
}

export async function receiveUpload(query: string, body: ReadableStream<Uint8Array> | undefined, signal: AbortSignal, options: UploadOptions = {}): Promise<UploadResult> {
	const root = options.root ?? PHONE_UPLOADS_DIR;
	const cancel = () => void body?.cancel().catch(() => undefined);
	let reserved = false;
	try {
		const original = parseName(query);
		if (!body) throw failure(400, "Send the file as an upload, not inline.");
		if (busyRoots.has(root)) throw failure(409, "Another upload is already in progress. Try again in a moment.");
		busyRoots.add(root);
		reserved = true;
		const name = safeUploadName(original);
		const stored = await receive(body, name, signal, options, root);
		return { status: 201, json: { path: uploadReference(stored.file, options.home), name, size: stored.size } };
	} catch (error) {
		if (!(error instanceof UploadFailure)) {
			signal.throwIfAborted();
			cancel();
			return { status: 500, json: { error: "The file could not be saved on the computer." } };
		}
		cancel();
		return { status: error.status, json: { error: error.message } };
	} finally {
		if (reserved) busyRoots.delete(root);
	}
}
