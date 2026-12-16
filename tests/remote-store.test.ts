import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { encodeB64u, exportPublicKey, fingerprint, generateSigningKey } from "../src/remote/protocol.ts";
import { RemoteStore, RemoteStoreError, normalizeAppUrl, normalizeDeviceName, normalizeRelayUrl, remoteStoreFile, type RemoteRecord } from "../src/server/remote/store.ts";

const dirs: string[] = [];

function tempFile(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-remote-store-"));
	dirs.push(dir);
	return path.join(dir, "remote-access.json");
}

after(() => {
	for (const dir of dirs) {
		fs.chmodSync(dir, 0o700);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

const settings = { enabled: true, relayUrl: "wss://relay.example.com/ws", appUrl: "https://app.example.com/" };

async function device() {
	const pair = await generateSigningKey(true);
	const spki = await exportPublicKey(pair.publicKey);
	return { spki, id: await fingerprint(spki) };
}

async function stateOf(file: string) {
	return new RemoteStore(file).load();
}

function readRecord(file: string): RemoteRecord {
	return JSON.parse(fs.readFileSync(file, "utf-8")) as RemoteRecord;
}

describe("remote store file location", () => {
	it("sits beside the auth file and needs LH_AUTH_FILE", () => {
		assert.equal(remoteStoreFile({}), null);
		assert.equal(remoteStoreFile({ LH_AUTH_FILE: "/data/user/auth.json" }), path.join("/data/user", "remote-access.json"));
	});
});

describe("remote store states", () => {
	it("is absent when the file does not exist and creates nothing on load", async () => {
		const file = tempFile();
		const state = await stateOf(file);
		assert.equal(state.state, "absent");
		assert.equal(fs.existsSync(file), false);
	});

	it("the first create writes a 0600 identity file and no temp files", async () => {
		const file = tempFile();
		const store = new RemoteStore(file);
		await store.load();
		const ready = await store.create(settings);
		assert.equal(ready.state, "ready");
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		assert.deepEqual(fs.readdirSync(path.dirname(file)), ["remote-access.json"]);
		const record = readRecord(file);
		assert.equal(record.version, 1);
		assert.deepEqual(record.devices, []);
		assert.equal(record.host.publicSpki, encodeB64u(ready.hostSpki));
		assert.equal(ready.room, await fingerprint(ready.hostSpki));
		const reloaded = await stateOf(file);
		assert.equal(reloaded.state, "ready");
		assert.equal(reloaded.state === "ready" && reloaded.room, ready.room);
	});

	it("refuses to create over an existing identity", async () => {
		const file = tempFile();
		const store = new RemoteStore(file);
		const first = await store.create(settings);
		await assert.rejects(store.create(settings), (error: unknown) => error instanceof RemoteStoreError && error.code === "exists");
		assert.equal(readRecord(file).host.publicSpki, encodeB64u(first.hostSpki));
	});

	const brokenCases: [string, (record: Record<string, unknown>) => unknown][] = [
		["unknown version", (record) => ({ ...record, version: 2 })],
		["missing version", ({ version: _version, ...rest }) => rest],
		["extra field", (record) => ({ ...record, extra: 1 })],
		["non-object", () => []],
		["bad enabled", (record) => ({ ...record, enabled: "yes" })],
		["enabled with empty relay", (record) => ({ ...record, relayUrl: "" })],
		["non-canonical relay", (record) => ({ ...record, relayUrl: "wss://RELAY.example.com:443/ws" })],
		["insecure relay", (record) => ({ ...record, relayUrl: "ws://relay.example.com/ws" })],
		["bad app url", (record) => ({ ...record, appUrl: "http://app.example.com/" })],
		["missing host", ({ host: _host, ...rest }) => rest],
		["host without private key", (record) => ({ ...record, host: { ...(record.host as object), privateJwk: { kty: "EC" } } })],
		["host spki mismatch", (record) => ({ ...record, host: { ...(record.host as object), publicSpki: "AAAA" } })],
		["devices not an array", (record) => ({ ...record, devices: {} })],
		["device without fields", (record) => ({ ...record, devices: [{ id: "x" }] })],
		["device id mismatch", (record) => ({ ...record, devices: [{ id: "x".repeat(43), publicSpki: (record.host as { publicSpki: string }).publicSpki, name: "Phone", pairedAt: 1, lastSeenAt: null }] })],
		["device with bad key", (record) => ({ ...record, devices: [{ id: "x", publicSpki: "!!", name: "Phone", pairedAt: 1, lastSeenAt: null }] })],
	];

	for (const [label, mutate] of brokenCases) {
		it(`is broken and untouched for: ${label}`, async () => {
			const file = tempFile();
			await new RemoteStore(file).create(settings);
			const mutated = JSON.stringify(mutate(readRecord(file) as unknown as Record<string, unknown>));
			fs.writeFileSync(file, mutated, { mode: 0o600 });
			const store = new RemoteStore(file);
			const state = await store.load();
			assert.equal(state.state, "broken");
			assert.ok(state.state === "broken" && state.problem.length > 0 && state.problem.length < 100);
			await assert.rejects(store.create(settings), RemoteStoreError);
			await assert.rejects(store.configure(settings), RemoteStoreError);
			await assert.rejects(store.addDevice(new Uint8Array(91), "id", 1), RemoteStoreError);
			assert.equal(fs.readFileSync(file, "utf-8"), mutated);
		});
	}

	it("is broken for malformed JSON and an empty file", async () => {
		for (const text of ["{", ""]) {
			const file = tempFile();
			fs.writeFileSync(file, text);
			assert.equal((await stateOf(file)).state, "broken");
			assert.equal(fs.readFileSync(file, "utf-8"), text);
		}
	});

	it("is broken when the file is unreadable", { skip: process.getuid?.() === 0 }, async () => {
		const file = tempFile();
		await new RemoteStore(file).create(settings);
		fs.chmodSync(file, 0o000);
		const state = await stateOf(file);
		fs.chmodSync(file, 0o600);
		assert.equal(state.state, "broken");
	});

	it("is broken when the path is a directory", async () => {
		const file = tempFile();
		fs.mkdirSync(file);
		assert.equal((await stateOf(file)).state, "broken");
	});

	it("accepts a disabled record with empty URLs", async () => {
		const file = tempFile();
		await new RemoteStore(file).create({ enabled: false, relayUrl: "", appUrl: "" });
		const state = await stateOf(file);
		assert.equal(state.state, "ready");
	});
});

describe("remote store mutations", () => {
	it("adds, renames, touches, and removes devices and persists each step", async () => {
		const file = tempFile();
		const store = new RemoteStore(file);
		await store.create(settings);
		const phone = await device();
		const added = await store.addDevice(phone.spki, phone.id, 1000);
		assert.deepEqual(added, { id: phone.id, publicSpki: encodeB64u(phone.spki), name: "Phone", pairedAt: 1000, lastSeenAt: null });
		assert.equal(readRecord(file).devices.length, 1);
		assert.equal(await store.renameDevice(phone.id, "Kitchen tablet"), true);
		assert.equal(await store.touchDevice(phone.id, 2000), true);
		const reloaded = await stateOf(file);
		assert.equal(reloaded.state === "ready" && reloaded.record.devices[0]?.name, "Kitchen tablet");
		assert.equal(reloaded.state === "ready" && reloaded.record.devices[0]?.lastSeenAt, 2000);
		assert.equal(await store.removeDevice(phone.id), true);
		assert.equal(await store.removeDevice(phone.id), false);
		assert.equal(await store.renameDevice(phone.id, "x"), false);
		assert.deepEqual(readRecord(file).devices, []);
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	});

	it("adding an existing device keeps its entry", async () => {
		const file = tempFile();
		const store = new RemoteStore(file);
		await store.create(settings);
		const phone = await device();
		await store.addDevice(phone.spki, phone.id, 1000);
		await store.renameDevice(phone.id, "Mine");
		const again = await store.addDevice(phone.spki, phone.id, 5000);
		assert.equal(again.name, "Mine");
		assert.equal(again.pairedAt, 1000);
		assert.equal(readRecord(file).devices.length, 1);
	});

	it("configure keeps the identity and devices", async () => {
		const file = tempFile();
		const store = new RemoteStore(file);
		const created = await store.create(settings);
		const phone = await device();
		await store.addDevice(phone.spki, phone.id, 1);
		const next = { enabled: false, relayUrl: "wss://other.example.com/ws", appUrl: "https://app.example.com/" };
		const ready = await store.configure(next);
		assert.equal(ready.record.relayUrl, next.relayUrl);
		assert.equal(ready.record.host.publicSpki, encodeB64u(created.hostSpki));
		assert.equal(ready.record.devices.length, 1);
	});

	it("serializes concurrent mutations without losing updates", async () => {
		const file = tempFile();
		const store = new RemoteStore(file);
		await store.create(settings);
		const phones = await Promise.all(Array.from({ length: 12 }, device));
		await Promise.all(phones.map((phone, index) => store.addDevice(phone.spki, phone.id, index)));
		await Promise.all(phones.map((phone, index) => store.renameDevice(phone.id, `Phone ${index}`)));
		const record = readRecord(file);
		assert.equal(record.devices.length, 12);
		assert.deepEqual(record.devices.map((entry) => entry.name).sort(), phones.map((_, index) => `Phone ${index}`).sort());
		assert.deepEqual(fs.readdirSync(path.dirname(file)), ["remote-access.json"]);
	});

	it("keeps the cached state when a write fails", async () => {
		const file = tempFile();
		const store = new RemoteStore(file);
		await store.create(settings);
		const phone = await device();
		fs.chmodSync(path.dirname(file), 0o500);
		try {
			if (process.getuid?.() !== 0) {
				await assert.rejects(store.addDevice(phone.spki, phone.id, 1), (error: unknown) => error instanceof RemoteStoreError && error.code === "write_failed");
				assert.equal(store.current?.state === "ready" && store.current.record.devices.length, 0);
			}
		} finally {
			fs.chmodSync(path.dirname(file), 0o700);
		}
	});

	it("reset deletes the file, works from broken, and allows a fresh identity", async () => {
		const file = tempFile();
		const store = new RemoteStore(file);
		const first = await store.create(settings);
		fs.writeFileSync(`${file}.tmp-leftover`, "x");
		fs.writeFileSync(file, "not json");
		const broken = new RemoteStore(file);
		assert.equal((await broken.load()).state, "broken");
		await broken.reset();
		assert.equal(fs.existsSync(file), false);
		assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
		assert.equal(broken.current?.state, "absent");
		const second = await broken.create(settings);
		assert.notEqual(encodeB64u(second.hostSpki), encodeB64u(first.hostSpki));
	});
});

describe("remote settings validation", () => {
	it("normalizes relay urls", () => {
		assert.equal(normalizeRelayUrl("wss://relay.example.com/ws"), "wss://relay.example.com/ws");
		assert.equal(normalizeRelayUrl("ws://127.0.0.1:8080/ws"), "ws://127.0.0.1:8080/ws");
		assert.equal(normalizeRelayUrl("ws://localhost/ws"), "ws://localhost/ws");
		assert.equal(normalizeRelayUrl("ws://[::1]:9/ws"), "ws://[::1]:9/ws");
		for (const bad of ["ws://relay.example.com/ws", "https://relay.example.com/ws", "wss://relay.example.com", "wss://relay.example.com/", "wss://u:p@relay.example.com/ws", "wss://relay.example.com/ws?x=1", "wss://relay.example.com/ws#x", "nope", "wss://relay.example.com/" + "a".repeat(300)]) {
			assert.throws(() => normalizeRelayUrl(bad), bad);
		}
	});

	it("normalizes app urls", () => {
		assert.equal(normalizeAppUrl("https://app.example.com/"), "https://app.example.com/");
		assert.equal(normalizeAppUrl("https://app.example.com/phone/"), "https://app.example.com/phone/");
		assert.equal(normalizeAppUrl("http://localhost:3000/"), "http://localhost:3000/");
		for (const bad of ["http://app.example.com/", "https://u@app.example.com/", "https://app.example.com/?a=1", "https://app.example.com/#x", "ftp://app.example.com/", ""]) {
			assert.throws(() => normalizeAppUrl(bad), bad);
		}
	});

	it("validates device names", () => {
		assert.equal(normalizeDeviceName("  My phone "), "My phone");
		for (const bad of ["", "   ", "a".repeat(65), "bad\nname", "tab\tname", 5, null, undefined]) {
			assert.equal(normalizeDeviceName(bad), null);
		}
		assert.equal(normalizeDeviceName("a".repeat(64)), "a".repeat(64));
	});
});
