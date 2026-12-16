import fs from "node:fs";
import path from "node:path";
import {
	decodeB64u,
	encodeB64u,
	exportPublicKey,
	exportSigningKeyJwk,
	fingerprint,
	generateSigningKey,
	importSigningKeyJwk,
} from "../../remote/protocol.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "../../store/atomic-write.ts";

export type RemoteDevice = {
	id: string;
	publicSpki: string;
	name: string;
	pairedAt: number;
	lastSeenAt: number | null;
};

export type RemoteSettings = { enabled: boolean; relayUrl: string; appUrl: string };

export type RemoteRecord = RemoteSettings & {
	version: 1;
	host: { privateJwk: JsonWebKey; publicSpki: string };
	devices: RemoteDevice[];
};

export type ReadyState = {
	state: "ready";
	record: RemoteRecord;
	hostKeys: CryptoKeyPair;
	hostSpki: Uint8Array;
	room: string;
};

export type StoreState = { state: "absent" } | ReadyState | { state: "broken"; problem: string };

export class RemoteSettingsError extends Error {}

export class RemoteStoreError extends Error {
	code: "not_ready" | "exists" | "write_failed";
	constructor(code: RemoteStoreError["code"]) {
		super(code);
		this.name = "RemoteStoreError";
		this.code = code;
	}
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_URL_LENGTH = 256;
const MAX_NAME_LENGTH = 64;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function parsePlainUrl(value: string, what: string): URL {
	if (value.length > MAX_URL_LENGTH) throw new RemoteSettingsError(`${what} is too long.`);
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new RemoteSettingsError(`${what} is not a valid URL.`);
	}
	if (!url.hostname || url.username || url.password || url.search || url.hash) {
		throw new RemoteSettingsError(`${what} must not contain credentials, a query, or a fragment.`);
	}
	return url;
}

export function normalizeRelayUrl(value: string): string {
	const url = parsePlainUrl(value, "The relay URL");
	if (url.protocol !== "wss:" && !(url.protocol === "ws:" && LOOPBACK_HOSTS.has(url.hostname))) {
		throw new RemoteSettingsError("The relay URL must start with wss:// (ws:// is only allowed for localhost).");
	}
	if (url.pathname === "/") throw new RemoteSettingsError("The relay URL must include a path such as /ws.");
	if (url.href.length > MAX_URL_LENGTH) throw new RemoteSettingsError("The relay URL is too long.");
	return url.href;
}

export function normalizeAppUrl(value: string): string {
	const url = parsePlainUrl(value, "The app URL");
	if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))) {
		throw new RemoteSettingsError("The app URL must start with https:// (http:// is only allowed for localhost).");
	}
	if (url.href.length > MAX_URL_LENGTH) throw new RemoteSettingsError("The app URL is too long.");
	return url.href;
}

export function normalizeDeviceName(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const name = value.trim();
	if (name.length < 1 || name.length > MAX_NAME_LENGTH || CONTROL_CHARS.test(name)) return null;
	return name;
}

export function remoteStoreFile(env: Record<string, string | undefined> = process.env): string | null {
	const authFile = env.LH_AUTH_FILE;
	return authFile ? path.join(path.dirname(path.resolve(authFile)), "remote-access.json") : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
	const present = Object.keys(value);
	return present.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

class Broken extends Error {}

function broken(problem: string): never {
	throw new Broken(problem);
}

function checkUrls(settings: RemoteSettings): void {
	for (const [value, normalize, what] of [
		[settings.relayUrl, normalizeRelayUrl, "relay URL"],
		[settings.appUrl, normalizeAppUrl, "app URL"],
	] as const) {
		if (value === "") {
			if (settings.enabled) broken(`The ${what} is missing.`);
			continue;
		}
		try {
			if (normalize(value) !== value) broken(`The ${what} is not in canonical form.`);
		} catch (error) {
			if (error instanceof Broken) throw error;
			broken(`The ${what} is invalid.`);
		}
	}
}

async function parseRecord(text: string): Promise<ReadyState> {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return broken("The file is not valid JSON.");
	}
	if (!isRecord(raw)) return broken("The file has an unexpected shape.");
	if (raw.version !== 1) return broken("The file has an unknown version.");
	if (!hasExactKeys(raw, ["version", "enabled", "relayUrl", "appUrl", "host", "devices"])) return broken("The file has unexpected fields.");
	if (typeof raw.enabled !== "boolean" || typeof raw.relayUrl !== "string" || typeof raw.appUrl !== "string") {
		return broken("The settings are invalid.");
	}
	const settings: RemoteSettings = { enabled: raw.enabled, relayUrl: raw.relayUrl, appUrl: raw.appUrl };
	checkUrls(settings);
	const host = raw.host;
	if (!isRecord(host) || !hasExactKeys(host, ["privateJwk", "publicSpki"]) || !isRecord(host.privateJwk) || typeof host.publicSpki !== "string") {
		return broken("The host key is missing.");
	}
	let hostSpki: Uint8Array;
	let hostKeys: CryptoKeyPair;
	try {
		hostSpki = decodeB64u(host.publicSpki);
		const pair = await importSigningKeyJwk(host.privateJwk as JsonWebKey, false);
		hostKeys = pair;
		const derived = await exportPublicKey(pair.publicKey);
		if (derived.length !== hostSpki.length || !derived.every((byte, index) => byte === hostSpki[index])) {
			return broken("The host key does not match its public key.");
		}
	} catch (error) {
		if (error instanceof Broken) throw error;
		return broken("The host key is invalid.");
	}
	if (!Array.isArray(raw.devices)) return broken("The device list is invalid.");
	const seen = new Set<string>();
	const devices: RemoteDevice[] = [];
	for (const entry of raw.devices as unknown[]) {
		if (!isRecord(entry) || !hasExactKeys(entry, ["id", "publicSpki", "name", "pairedAt", "lastSeenAt"])) return broken("A device entry is invalid.");
		const { id, publicSpki, name, pairedAt, lastSeenAt } = entry;
		if (typeof id !== "string" || typeof publicSpki !== "string" || typeof name !== "string") return broken("A device entry is invalid.");
		if (normalizeDeviceName(name) !== name) return broken("A device name is invalid.");
		if (typeof pairedAt !== "number" || !Number.isSafeInteger(pairedAt) || pairedAt < 0) return broken("A device entry is invalid.");
		if (lastSeenAt !== null && (typeof lastSeenAt !== "number" || !Number.isSafeInteger(lastSeenAt) || lastSeenAt < 0)) {
			return broken("A device entry is invalid.");
		}
		let derivedId: string;
		try {
			derivedId = await fingerprint(decodeB64u(publicSpki));
		} catch {
			return broken("A device key is invalid.");
		}
		if (derivedId !== id || seen.has(id)) return broken("A device id does not match its key.");
		seen.add(id);
		devices.push({ id, publicSpki, name, pairedAt, lastSeenAt });
	}
	const record: RemoteRecord = {
		version: 1,
		...settings,
		host: { privateJwk: host.privateJwk as JsonWebKey, publicSpki: host.publicSpki },
		devices,
	};
	return { state: "ready", record, hostKeys, hostSpki, room: await fingerprint(hostSpki) };
}

async function readState(file: string): Promise<StoreState> {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf-8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
		return { state: "broken", problem: "The file could not be read." };
	}
	try {
		return await parseRecord(text);
	} catch (error) {
		if (error instanceof Broken) return { state: "broken", problem: error.message };
		return { state: "broken", problem: "The file could not be checked." };
	}
}

/**
 * The persisted phone-access record. The cached state is only replaced after
 * a successful write, mutations run one at a time, and a broken file is never
 * repaired, regenerated, or overwritten (only `reset` removes it).
 */
export class RemoteStore {
	readonly file: string;
	#state: StoreState | null = null;
	#queue: Promise<unknown> = Promise.resolve();

	constructor(file: string) {
		this.file = file;
	}

	get current(): StoreState | null {
		return this.#state;
	}

	load(): Promise<StoreState> {
		return this.#serial(async () => (this.#state ??= await readState(this.file)));
	}

	#serial<T>(job: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(job);
		this.#queue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	#write(record: RemoteRecord): void {
		try {
			fs.mkdirSync(path.dirname(this.file), { recursive: true });
			writeFileAtomicSync(this.file, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 });
		} catch {
			throw new RemoteStoreError("write_failed");
		}
	}

	async #ready(): Promise<ReadyState> {
		this.#state ??= await readState(this.file);
		if (this.#state.state !== "ready") throw new RemoteStoreError("not_ready");
		return this.#state;
	}

	async #commit(previous: ReadyState, record: RemoteRecord): Promise<ReadyState> {
		this.#write(record);
		this.#state = { ...previous, record };
		return this.#state;
	}

	create(settings: RemoteSettings): Promise<ReadyState> {
		return this.#serial(async () => {
			this.#state ??= await readState(this.file);
			if (this.#state.state !== "absent") throw new RemoteStoreError("exists");
			const pair = await generateSigningKey(true);
			const privateJwk = await exportSigningKeyJwk(pair);
			const spki = await exportPublicKey(pair.publicKey);
			const record: RemoteRecord = {
				version: 1,
				...settings,
				host: { privateJwk, publicSpki: encodeB64u(spki) },
				devices: [],
			};
			this.#write(record);
			const hostKeys = await importSigningKeyJwk(privateJwk, false);
			const ready: ReadyState = { state: "ready", record, hostKeys, hostSpki: spki, room: await fingerprint(spki) };
			this.#state = ready;
			return ready;
		});
	}

	configure(settings: RemoteSettings): Promise<ReadyState> {
		return this.#serial(async () => {
			const ready = await this.#ready();
			return this.#commit(ready, { ...ready.record, ...settings });
		});
	}

	addDevice(deviceSpki: Uint8Array, deviceId: string, now: number): Promise<RemoteDevice> {
		return this.#serial(async () => {
			const ready = await this.#ready();
			const existing = ready.record.devices.find((device) => device.id === deviceId);
			if (existing) return existing;
			const device: RemoteDevice = { id: deviceId, publicSpki: encodeB64u(deviceSpki), name: "Phone", pairedAt: now, lastSeenAt: null };
			await this.#commit(ready, { ...ready.record, devices: [...ready.record.devices, device] });
			return device;
		});
	}

	#updateDevice(id: string, change: (device: RemoteDevice) => RemoteDevice | null): Promise<boolean> {
		return this.#serial(async () => {
			const ready = await this.#ready();
			if (!ready.record.devices.some((device) => device.id === id)) return false;
			const devices = ready.record.devices.flatMap((device) => {
				if (device.id !== id) return [device];
				const next = change(device);
				return next ? [next] : [];
			});
			await this.#commit(ready, { ...ready.record, devices });
			return true;
		});
	}

	renameDevice(id: string, name: string): Promise<boolean> {
		return this.#updateDevice(id, (device) => ({ ...device, name }));
	}

	touchDevice(id: string, at: number): Promise<boolean> {
		return this.#updateDevice(id, (device) => ({ ...device, lastSeenAt: at }));
	}

	removeDevice(id: string): Promise<boolean> {
		return this.#updateDevice(id, () => null);
	}

	reset(): Promise<void> {
		return this.#serial(async () => {
			try {
				fs.rmSync(this.file, { force: true });
				removeLeftoverTemps(this.file);
			} catch {
				throw new RemoteStoreError("write_failed");
			}
			this.#state = { state: "absent" };
		});
	}
}
