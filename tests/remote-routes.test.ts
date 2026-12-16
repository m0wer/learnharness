import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { decodePairing } from "../src/remote/protocol.ts";
import type { RemoteStatus } from "../src/server/remote/connector.ts";

const ENV_KEYS = ["LH_DESKTOP_SERVER", "LH_DESKTOP_API_SECRET", "LH_AUTH_FILE", "LH_DATA_DIR"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const dirs: string[] = [];
let dir = "";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-remote-routes-data-"));
dirs.push(dataDir);
process.env.LH_DATA_DIR = dataDir;
const { SETTINGS_FILE } = await import("../config.ts");
const { DELETE: deleteDevice, PATCH: patchDevice } = await import("../app/api/remote/devices/[id]/route.ts");
const { DELETE: deleteInvite, POST: postInvite } = await import("../app/api/remote/invite/route.ts");
const { POST: postReset } = await import("../app/api/remote/reset/route.ts");
const { GET, PUT } = await import("../app/api/remote/route.ts");
const { resetRemoteAccessSingleton } = await import("../src/server/remote/access.ts");

function setFileAccess(value: "restricted" | "unrestricted" | "error"): void {
	if (value === "error") fs.writeFileSync(SETTINGS_FILE, "{broken");
	else fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ version: 1, agent: { fileAccess: { restricted: value === "restricted", folders: [] } } }));
}

function desktopMode(): void {
	process.env.LH_DESKTOP_SERVER = "1";
	process.env.LH_DESKTOP_API_SECRET = "s".repeat(64);
	process.env.LH_AUTH_FILE = path.join(dir, "auth.json");
}

function storeFile(): string {
	return path.join(dir, "remote-access.json");
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-remote-routes-"));
	dirs.push(dir);
	setFileAccess("restricted");
});

afterEach(async () => {
	await resetRemoteAccessSingleton();
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
});

after(() => {
	for (const entry of dirs) fs.rmSync(entry, { recursive: true, force: true });
});

const json = (method: string, body: unknown) =>
	new Request("http://127.0.0.1/api/remote", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const good = { enabled: false, relayUrl: "wss://relay.example.com/ws", appUrl: "https://app.example.com/" };

async function status(response: Response, expected = 200): Promise<RemoteStatus> {
	assert.equal(response.status, expected, JSON.stringify(await response.clone().json()));
	return (await response.json()) as RemoteStatus;
}

describe("remote routes outside desktop mode", () => {
	const calls: [string, () => Promise<Response> | Response][] = [
		["GET /api/remote", () => GET()],
		["PUT /api/remote", () => PUT(json("PUT", good))],
		["POST /api/remote/invite", () => postInvite()],
		["DELETE /api/remote/invite", () => deleteInvite()],
		["PATCH /api/remote/devices/x", () => patchDevice(json("PATCH", { name: "a" }), params("x"))],
		["DELETE /api/remote/devices/x", () => deleteDevice(new Request("http://127.0.0.1/"), params("x"))],
		["POST /api/remote/reset", () => postReset()],
	];

	for (const [label, call] of calls) {
		it(`${label} is 404 in browser-only mode`, async () => {
			for (const key of ENV_KEYS) delete process.env[key];
			process.env.LH_AUTH_FILE = path.join(dir, "auth.json");
			assert.equal((await call()).status, 404);
			assert.equal(fs.existsSync(storeFile()), false);
		});

		it(`${label} is 404 with a short desktop secret or no auth file`, async () => {
			desktopMode();
			process.env.LH_DESKTOP_API_SECRET = "short";
			assert.equal((await call()).status, 404);
			desktopMode();
			delete process.env.LH_AUTH_FILE;
			assert.equal((await call()).status, 404);
			assert.equal(fs.existsSync(storeFile()), false);
		});
	}
});

describe("remote routes in desktop mode", () => {
	it("reports an absent identity without creating a file", async () => {
		desktopMode();
		const result = await status(await GET());
		assert.deepEqual(result, { state: "absent", enabled: false, relayUrl: "", appUrl: "", fileAccess: "restricted", connection: "off", devices: [], invite: null });
		assert.equal(fs.existsSync(storeFile()), false);
	});

	it("rejects invalid settings with 400 and leaves no file", async () => {
		desktopMode();
		const bad: unknown[] = [
			null,
			[],
			{},
			{ ...good, extra: 1 },
			{ ...good, enabled: "yes" },
			{ ...good, relayUrl: 5 },
			{ ...good, enabled: true, relayUrl: "" },
			{ ...good, enabled: true, appUrl: "" },
			{ ...good, relayUrl: "ws://relay.example.com/ws" },
			{ ...good, relayUrl: "wss://relay.example.com" },
			{ ...good, relayUrl: "wss://u:p@relay.example.com/ws" },
			{ ...good, relayUrl: "wss://relay.example.com/ws?x=1" },
			{ ...good, appUrl: "http://app.example.com/" },
			{ ...good, appUrl: "https://app.example.com/#x" },
		];
		for (const body of bad) {
			const response = await PUT(json("PUT", body));
			assert.equal(response.status, 400, JSON.stringify(body));
			assert.equal(typeof ((await response.json()) as { error: string }).error, "string");
		}
		assert.equal((await PUT(new Request("http://127.0.0.1/", { method: "PUT", body: "{" }))).status, 400);
		assert.equal(fs.existsSync(storeFile()), false);
	});

	it("the first valid PUT creates the identity and returns the fresh status", async () => {
		desktopMode();
		const created = await status(await PUT(json("PUT", good)));
		assert.deepEqual(created, { state: "ready", ...good, fileAccess: "restricted", connection: "off", devices: [], invite: null });
		assert.equal(fs.statSync(storeFile()).mode & 0o777, 0o600);
		const hostKey = JSON.parse(fs.readFileSync(storeFile(), "utf-8")).host.publicSpki;
		await status(await PUT(json("PUT", { ...good, relayUrl: "wss://relay2.example.com/ws" })));
		assert.equal(JSON.parse(fs.readFileSync(storeFile(), "utf-8")).host.publicSpki, hostKey);
		const empty = await status(await PUT(json("PUT", { enabled: false, relayUrl: "", appUrl: "" })));
		assert.equal(empty.relayUrl, "");
	});

	it("an enabled PUT reports connecting or error against an unreachable relay", async () => {
		desktopMode();
		const result = await status(await PUT(json("PUT", { ...good, enabled: true, relayUrl: "ws://127.0.0.1:1/ws" })));
		assert.equal(result.enabled, true);
		assert.ok(["connecting", "error"].includes(result.connection), result.connection);
		const off = await status(await PUT(json("PUT", { ...good, enabled: false, relayUrl: "ws://127.0.0.1:1/ws" })));
		assert.equal(off.connection, "off");
	});

	it("invites need an enabled identity, replace each other, and can be canceled", async () => {
		desktopMode();
		assert.equal((await postInvite()).status, 409);
		await status(await PUT(json("PUT", good)));
		assert.equal((await postInvite()).status, 409);
		await status(await PUT(json("PUT", { ...good, enabled: true, relayUrl: "ws://127.0.0.1:1/ws" })));
		const first = (await (await postInvite()).json()) as { link: string; expiresAt: number };
		assert.ok(first.link.startsWith("https://app.example.com/#pair=lh1."));
		const pairing = decodePairing(first.link.split("#pair=")[1] ?? "");
		assert.equal(pairing.relay, "ws://127.0.0.1:1/ws");
		assert.equal(pairing.expires, first.expiresAt);
		assert.ok(first.expiresAt > Date.now() && first.expiresAt <= Date.now() + 10 * 60_000);
		const second = (await (await postInvite()).json()) as { link: string; expiresAt: number };
		assert.notEqual(decodePairing(second.link.split("#pair=")[1] ?? "").invite, pairing.invite);
		assert.deepEqual((await status(await GET())).invite, { expiresAt: second.expiresAt });
		assert.equal((await status(await deleteInvite())).invite, null);
		await postInvite();
		const disabled = await status(await PUT(json("PUT", { ...good, relayUrl: "ws://127.0.0.1:1/ws" })));
		assert.equal(disabled.invite, null);
	});

	it("device routes validate names and report 404 for unknown devices", async () => {
		desktopMode();
		await status(await PUT(json("PUT", good)));
		assert.equal((await patchDevice(json("PATCH", { name: "ok" }), params("nope"))).status, 404);
		assert.equal((await deleteDevice(new Request("http://127.0.0.1/"), params("nope"))).status, 404);
		for (const body of [{}, { name: "" }, { name: "a".repeat(65) }, { name: "bad\nname" }, { name: 5 }, { name: "ok", extra: 1 }, []]) {
			assert.equal((await patchDevice(json("PATCH", body), params("nope"))).status, 400, JSON.stringify(body));
		}
	});

	it("reports the file access state in every identity state", async () => {
		desktopMode();
		for (const value of ["restricted", "unrestricted", "error"] as const) {
			setFileAccess(value);
			assert.equal((await status(await GET())).fileAccess, value);
		}
		await status(await PUT(json("PUT", good)));
		fs.rmSync(SETTINGS_FILE);
		assert.equal((await status(await GET())).fileAccess, "unrestricted");
		fs.writeFileSync(storeFile(), "{broken");
		assert.equal((await status(await GET())).fileAccess, "unrestricted");
	});

	it("requires restricted file access to enable phone access or create an invite", async () => {
		desktopMode();
		const message = "Restrict file access in Settings > Agent before turning on phone access.";
		const enable = { ...good, enabled: true, relayUrl: "ws://127.0.0.1:1/ws" };
		for (const value of ["unrestricted", "error"] as const) {
			setFileAccess(value);
			const response = await PUT(json("PUT", enable));
			assert.equal(response.status, 409);
			assert.deepEqual(await response.json(), { error: message });
			assert.equal(fs.existsSync(storeFile()), false);
		}
		setFileAccess("unrestricted");
		assert.equal((await status(await PUT(json("PUT", good)))).state, "ready");
		assert.equal((await PUT(json("PUT", enable))).status, 409);
		setFileAccess("restricted");
		assert.equal((await status(await PUT(json("PUT", enable)))).enabled, true);
		setFileAccess("unrestricted");
		const invite = await postInvite();
		assert.equal(invite.status, 409);
		assert.deepEqual(await invite.json(), { error: message });
		assert.equal((await status(await PUT(json("PUT", { ...enable, enabled: false })))).enabled, false);
		setFileAccess("restricted");
		assert.equal((await postInvite()).status, 409);
		assert.equal((await status(await PUT(json("PUT", enable)))).enabled, true);
		assert.equal((await postInvite()).status, 200);
	});

	it("a broken file gives 409 on PUT and invite, is never touched, and reset recovers", async () => {
		desktopMode();
		fs.writeFileSync(storeFile(), "{broken", { mode: 0o600 });
		const result = await status(await GET());
		assert.equal(result.state, "broken");
		assert.ok(result.problem);
		assert.equal(result.connection, "off");
		assert.equal((await PUT(json("PUT", good))).status, 409);
		assert.equal((await postInvite()).status, 409);
		assert.equal(fs.readFileSync(storeFile(), "utf-8"), "{broken");
		const reset = await status(await postReset());
		assert.equal(reset.state, "absent");
		assert.equal(fs.existsSync(storeFile()), false);
		assert.equal((await status(await PUT(json("PUT", good)))).state, "ready");
	});

	it("reset from a ready state removes the identity", async () => {
		desktopMode();
		await status(await PUT(json("PUT", good)));
		const reset = await status(await postReset());
		assert.equal(reset.state, "absent");
		assert.equal(fs.existsSync(storeFile()), false);
	});
});
