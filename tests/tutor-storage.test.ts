import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, describe, it } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-tutor-storage-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
const chatsDir = path.join(root, "chats");

const { GET, POST } = await import("../app/api/chats/route.ts");
const { chatStore, readSavedChatsForEvidence } = await import("../src/store/chats.ts");

beforeEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(root);
	fs.writeFileSync(process.env.LH_AUTH_FILE!, "{}\n");
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

const file = (id: string) => path.join(chatsDir, `${id}.json`);
const onDisk = (id: string) => JSON.parse(fs.readFileSync(file(id), "utf8"));
function plant(id: string, extra: Record<string, unknown>) {
	fs.mkdirSync(chatsDir, { recursive: true });
	const now = new Date().toISOString();
	fs.writeFileSync(file(id), JSON.stringify({ id, title: id, createdAt: now, updatedAt: now, messages: [], ...extra }));
}
const post = (body: unknown) => POST(new Request("http://localhost/api/chats", { method: "POST", body: JSON.stringify(body) }));
const snapshot = () => Object.fromEntries(fs.readdirSync(chatsDir).map((name) => [name, fs.readFileSync(path.join(chatsDir, name), "utf8")]));
async function evidence(sessionId?: string) {
	const found = [];
	for await (const record of readSavedChatsForEvidence(1 << 20, new AbortController().signal, { sessionId })) found.push(record);
	return found;
}

describe("tutor record stamp", () => {
	it("is created with kind tutor, version 1000001 and an ordinary random chat id", () => {
		const chat = chatStore.createChat("Tutor", "tutor");
		assert.match(chat.id, /^chat_[a-z0-9]+_[a-f0-9]{8}$/);
		assert.equal(chat.version, 1000001);
		assert.equal(onDisk(chat.id).version, 1000001);
		assert.equal(onDisk(chat.id).kind, "tutor");
		assert.equal(chatStore.getChat(chat.id)?.kind, "tutor");
		assert.equal(chatStore.listChats().find((c) => c.id === chat.id)?.kind, "tutor");
	});

	it("keeps its stamp across writes, and ordinary chats stay v2", () => {
		const tutor = chatStore.createChat("Tutor", "tutor");
		chatStore.saveMessages(tutor.id, []);
		chatStore.saveSettings(tutor.id, { thinkingLevel: "low" });
		assert.equal(onDisk(tutor.id).version, 1000001);
		for (const kind of [undefined, "practice"] as const) {
			const ordinary = chatStore.createChat("ordinary", kind);
			assert.equal(onDisk(ordinary.id).version, 2);
		}
	});

	for (const [name, extra] of [
		["tutor kind at version 2", { kind: "tutor", version: 2 }],
		["tutor kind without a version", { kind: "tutor" }],
		["tutor kind at a newer version", { kind: "tutor", version: 1000002 }],
		["tutor version without the tutor kind", { version: 1000001 }],
		["tutor version on a practice record", { kind: "practice", version: 1000001 }],
		["tutor with a missing title", { kind: "tutor", version: 1000001, title: undefined }],
		["tutor with missing creation time", { kind: "tutor", version: 1000001, createdAt: undefined }],
		["tutor with invalid update time", { kind: "tutor", version: 1000001, updatedAt: null }],
		["tutor without a transcript", { kind: "tutor", version: 1000001, messages: undefined }],
		["tutor with a malformed message", { kind: "tutor", version: 1000001, messages: [null] }],
	] as const) {
		it(`refuses ${name} on every read path and never rewrites it`, async () => {
			const id = "chat_bad_0001";
			plant(id, extra);
			const before = snapshot();
			assert.equal(chatStore.getChat(id), null);
			assert.deepEqual(chatStore.listChats(), []);
			assert.deepEqual(await evidence(id), [null]);
			assert.deepEqual(await evidence(), [null]);
			assert.throws(() => chatStore.saveMessages(id, []), /Chat not found/);
			assert.deepEqual(snapshot(), before);
		});
	}

	it("refuses a tutor record whose embedded id differs from its filename", async () => {
		plant("chat_name_0001", { id: "chat_other_0001", kind: "tutor", version: 1000001 });
		assert.equal(chatStore.getChat("chat_name_0001"), null);
		assert.deepEqual(await evidence("chat_name_0001"), [null]);
	});

	it("cannot redirect a save from a misnamed ordinary chat into a tutor file", () => {
		const tutor = chatStore.createChat("Tutor", "tutor");
		plant("chat_misnamed", { id: tutor.id, version: 2 });
		const before = snapshot();
		assert.throws(() => chatStore.saveMessages("chat_misnamed", []), /Chat not found/);
		assert.deepEqual(snapshot(), before);
	});

	it("reads a valid tutor through the saved-session evidence reader", async () => {
		const tutor = chatStore.createChat("Tutor", "tutor");
		const [record, ...rest] = await evidence(tutor.id);
		assert.equal(rest.length, 0);
		assert.equal(record?.id, tutor.id);
		assert.equal(record?.kind, "tutor");
	});

	it("preserves ordinary v1, v2 and future-record behavior", async () => {
		plant("chat_v1_0001", {});
		plant("chat_v2_0001", { version: 2, kind: "practice" });
		plant("chat_v99_0001", { version: 99 });
		assert.ok(chatStore.getChat("chat_v1_0001"));
		assert.ok(chatStore.getChat("chat_v2_0001"));
		assert.equal(chatStore.getChat("chat_v99_0001"), null);
		const future = fs.readFileSync(file("chat_v99_0001"), "utf8");
		assert.equal((await evidence("chat_v99_0001"))[0], null);
		assert.equal(fs.readFileSync(file("chat_v99_0001"), "utf8"), future);
	});
});

describe("POST /api/chats kind tutor", () => {
	it("creates a fixed-title tutor with no graph context and returns {id,title}", async () => {
		const response = await post({ kind: "tutor", title: "ignored", graphContext: { propositions: [{ id: "p", name: "p", statement: "p" }] } });
		assert.equal(response.status, 200);
		const body = await response.json() as { id: string; title: string };
		assert.deepEqual(Object.keys(body).sort(), ["id", "title"]);
		assert.equal(body.title, "Tutor");
		const record = onDisk(body.id);
		assert.equal(record.kind, "tutor");
		assert.equal(record.version, 1000001);
		assert.deepEqual(record.messages, []);
	});

	it("resumes the same tutor on later requests without touching its file", async () => {
		const first = await (await post({ kind: "tutor" })).json() as { id: string };
		chatStore.saveSettings(first.id, { thinkingLevel: "low" });
		const before = snapshot();
		const again = await (await post({ kind: "tutor", title: "other" })).json() as { id: string; title: string };
		assert.equal(again.id, first.id);
		assert.equal(again.title, "Tutor");
		assert.deepEqual(snapshot(), before);
		assert.equal(Object.keys(before).length, 1);
	});

	it("creates exactly one tutor for concurrent first requests", async () => {
		const responses = await Promise.all(Array.from({ length: 8 }, () => post({ kind: "tutor" })));
		const ids = await Promise.all(responses.map(async (r) => ((await r.json()) as { id: string }).id));
		assert.equal(new Set(ids).size, 1);
		assert.equal(fs.readdirSync(chatsDir).length, 1);
	});

	it("resumes the latest valid tutor by updatedAt, skipping invalid and non-tutor records", async () => {
		plant("chat_old_tutor1", { kind: "tutor", version: 1000001, updatedAt: "2026-01-01T00:00:00.000Z" });
		plant("chat_new_tutor1", { kind: "tutor", version: 1000001, updatedAt: "2026-06-01T00:00:00.000Z" });
		plant("chat_bad_tutor1", { kind: "tutor", version: 2, updatedAt: "2026-12-01T00:00:00.000Z" });
		plant("chat_practice1", { kind: "practice", version: 2, updatedAt: "2026-12-02T00:00:00.000Z" });
		const before = snapshot();
		const body = await (await post({ kind: "tutor" })).json() as { id: string };
		assert.equal(body.id, "chat_new_tutor1");
		assert.deepEqual(snapshot(), before);
	});

	it("creates a new tutor when only invalid tutor records exist, leaving them untouched", async () => {
		plant("chat_bad_tutor1", { kind: "tutor", version: 2 });
		const before = snapshot();
		const body = await (await post({ kind: "tutor" })).json() as { id: string };
		assert.notEqual(body.id, "chat_bad_tutor1");
		assert.equal(onDisk(body.id).version, 1000001);
		assert.equal(fs.readFileSync(file("chat_bad_tutor1"), "utf8"), before["chat_bad_tutor1.json"]);
	});

	it("leaves ordinary and practice creation as before, and listing never writes", async () => {
		const teach = await (await post({ title: "Plain" })).json() as { id: string };
		const practice = await (await post({ kind: "practice", title: "Drill" })).json() as { id: string };
		assert.equal(onDisk(teach.id).kind, undefined);
		assert.equal(onDisk(teach.id).version, 2);
		assert.equal(onDisk(practice.id).kind, "practice");
		const before = snapshot();
		const listed = await (await GET()).json() as { chats: { id: string }[] };
		assert.equal(listed.chats.length, 2);
		assert.deepEqual(snapshot(), before);
	});

	it("lists a tutor with its kind", async () => {
		const tutor = await (await post({ kind: "tutor" })).json() as { id: string };
		const listed = await (await GET()).json() as { chats: { id: string; kind: string }[] };
		assert.equal(listed.chats.find((c) => c.id === tutor.id)?.kind, "tutor");
	});
});
