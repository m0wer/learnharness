/** The Tutor's learning queue and references: rules, storage, tools and capture. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-learning-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
process.env.OPENROUTER_API_KEY = "fixture-only";
fs.mkdirSync(process.env.LH_DATA_DIR);
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
const core = await import("../src/core/learning.ts");
const { stores } = await import("../src/server/stores.ts");
const { changeLearning, readLearningView, captureReferences } = await import("../src/server/learning.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { createTutorAgent, createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const { subscribe } = await import("../src/core/events.ts");
const route = await import("../app/api/learning/route.ts");

const file = path.join(process.env.LH_DATA_DIR, "learning.json");
const home = "/home/ada";
const context = { by: "learner" as const, at: "2026-01-01T00:00:00.000Z", home };
type Record_ = ReturnType<typeof core.emptyLearningRecord>;
const apply = (record: Record_, body: unknown) => core.applyLearningChange(record, core.parseLearningChange(body), context);
const user = (id: string, content: string) => ({ id, role: "user", content, timestamp: 1 });
const tutor = (id: string, text: string, extra: unknown[] = []) => ({ id, role: "assistant", stopReason: "stop", timestamp: 2, content: [{ type: "text", text }, ...extra] });
const capture = (messages: unknown[], record = core.emptyLearningRecord(), exists = (_path: string) => true) =>
	core.captureSources(record, core.sharedSources(messages as never, home, exists));

beforeEach(() => { fs.rmSync(file, { force: true }); for (const chat of stores.chatStore.listChats()) stores.chatStore.deleteChat(chat.id); });
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test("queue order, moves and a repeated add", () => {
	let record = core.emptyLearningRecord();
	for (const title of ["A", "B", "C"]) record = apply(record, { op: "add_item", kind: "topic", title }).record;
	record = apply(record, { op: "add_item", kind: "topic", title: "First", first: true }).record;
	const id = (title: string) => record.items.find((item) => item.title === title)!.id;
	record = apply(record, { op: "move_item", id: id("C"), before: id("A") }).record;
	record = apply(record, { op: "move_item", id: id("First"), before: null }).record;
	assert.deepEqual(record.items.map((item) => item.title), ["C", "A", "B", "First"]);
	const again = apply(record, { op: "add_item", kind: "topic", title: " a. " });
	assert.equal(again.existed, true);
	assert.equal(again.record, record);
	assert.equal(apply(record, { op: "add_item", kind: "gap", title: "A" }).existed, undefined);
});

test("an edit against an older revision is refused and changes nothing", () => {
	const { record, entry } = apply(core.emptyLearningRecord(), { op: "add_item", kind: "topic", title: "A" });
	const newer = apply(record, { op: "edit_item", id: entry.id, rev: 1, status: "parked" }).record;
	for (const change of [{ op: "edit_item", title: "Mine" }, { op: "remove_item" }]) {
		assert.throws(() => apply(newer, { ...change, id: entry.id, rev: 1 }), (error: InstanceType<typeof core.LearningError>) => error.status === 409);
	}
	assert.equal(newer.items[0]!.title, "A");
	assert.throws(() => apply(newer, { op: "edit_item", id: "gone", rev: 1 }), (error: InstanceType<typeof core.LearningError>) => error.status === 404);
});

test("malformed changes are rejected", () => {
	for (const body of [null, [], {}, { op: "toString" }, { op: "add_item" }, { op: "add_item", kind: "topic", title: " " }, { op: "add_item", kind: "x", title: "A" }, { op: "add_item", kind: "topic", title: "A", id: "mine" },
		{ op: "add_item", kind: "topic", title: "x".repeat(301) }, { op: "edit_item", id: "a", rev: "1" }, { op: "edit_item", id: "../a", rev: 1 }, { op: "move_item", id: "a" }, { op: "edit_reference", id: "a", rev: 1, used: "yes" }]) {
		assert.throws(() => core.parseLearningChange(body), core.LearningError, JSON.stringify(body));
	}
	for (const url of ["javascript:alert(1)", "file:///etc/passwd", "http://localhost/x", "http://127.0.0.1/x"]) assert.throws(() => apply(core.emptyLearningRecord(), { op: "add_reference", title: "x", url }), /public http/, url);
	assert.throws(() => apply(core.emptyLearningRecord(), { op: "add_reference", title: "x" }), /url or a path/);
});

test("capture keeps what was shared and ignores briefs, tool reads and failed messages", () => {
	const record = capture([
		user("u1", "look at https://github.com/a/b/blob/main/x.rs#L4-L9, and `/home/ada/code/x.rs:12`"),
		{ id: "c1", role: "custom", customType: "subagent-steer", content: "https://unseen.org/brief", timestamp: 1 },
		{ id: "r1", role: "toolResult", toolName: "library_find", toolCallId: "t", content: [{ type: "text", text: "https://unseen.org/found" }], isError: false, timestamp: 1 },
		tutor("a1", "1. MuSig2: **[Talk by Nick](https://www.youtube.com/watch?v=abc&utm_source=x)**, an hour.\nSee (https://en.wikipedia.org/wiki/Nonce_(cryptography)). Run http://localhost:3000/x and `/tmp/x.json` and `src/proof.rs`."),
		{ ...tutor("a2", "https://unseen.org/failed"), stopReason: "error", content: [{ type: "toolCall", id: "s", name: "send_to_user", arguments: { message: "https://unseen.org/failed" } }] },
	]);
	assert.deepEqual(record.references.map(({ kind, title, url, path, addedBy, messageId, used }) => [kind, title, url ?? path, addedBy, messageId, used]), [
		["code", "github.com/a/b/blob/main/x.rs#L4-L9", "https://github.com/a/b/blob/main/x.rs#L4-L9", "learner", "u1", false],
		["code", "x.rs", "~/code/x.rs", "learner", "u1", false],
		["video", "Talk by Nick", "https://www.youtube.com/watch?v=abc", "tutor", "a1", false],
		["article", "en.wikipedia.org/wiki/Nonce_(cryptography)", "https://en.wikipedia.org/wiki/Nonce_(cryptography)", "tutor", "a1", false],
	]);
	assert.equal(record.references[2]!.note, "MuSig2: Talk by Nick, an hour.");
	assert.equal(record.references[1]!.note, "look at and");
	const drawn = capture([tutor("a3", 'Before https://a.org/1\n```svg\n<svg xmlns="http://www.w3.org/2000/svg"></svg>\n```\n<svg xmlns="http://www.w3.org/2000/svg">\n</svg>\nPaper: https://a.org/2'), user("u2", "attaching `~/up/a.pdf` `~/up/b.pdf`")]);
	assert.deepEqual(drawn.references.map(({ title, note }) => [title, note]), [["a.org/1", "Before"], ["a.org/2", "Paper"], ["a.pdf", undefined], ["b.pdf", undefined]]);
	assert.equal(capture([user("u", "`~/books/notes/idea.md`")], undefined, () => false).references.length, 0);
});

test("reading the same conversation again adds nothing and never undoes the learner", () => {
	const messages = [user("u1", "https://youtu.be/abc and https://arxiv.org/abs/1706.03762"), tutor("a1", "[The talk](https://www.youtube.com/watch?v=abc) and [PDF](https://arxiv.org/pdf/1706.03762v7)")];
	let record = capture(messages);
	assert.deepEqual(record.references.map((entry) => entry.title), ["The talk", "PDF"]);
	assert.equal(capture(messages, record), record);
	const [talk, paper] = record.references;
	record = apply(record, { op: "edit_reference", id: talk!.id, rev: 1, title: "youtu.be/abc", used: true }).record;
	record = apply(record, { op: "remove_reference", id: paper!.id, rev: 1 }).record;
	record = capture(messages, record);
	assert.deepEqual(core.learningView(record).references.map(({ title, used }) => [title, used]), [["youtu.be/abc", true]]);
	record = apply(record, { op: "add_reference", title: "Attention", url: "https://arxiv.org/abs/1706.03762" }).record;
	assert.deepEqual(core.learningView(record).references.map((entry) => entry.title), ["Attention", "youtu.be/abc"]);
	assert.ok(!("keys" in core.learningView(record).references[0]!));
});

test("a filed paper joins its link or upload and takes the checked title", () => {
	const filed = (id: string, source: string, added: string, title: string) => [
		tutor(`${id}a`, "", [{ type: "toolCall", id, name: "library_add", arguments: { source, title } }]),
		{ id: `${id}r`, role: "toolResult", toolName: "library_add", toolCallId: id, details: { added }, content: [], isError: false, timestamp: 3 },
	];
	const messages = [
		tutor("a1", "Read the [spec](https://b.org/spec.pdf)."), ...filed("t1", "https://b.org/spec.pdf", "/home/ada/books/bitcoin/Spec.pdf", "Blueprint Specification"),
		user("u1", "attaching `~/uploads/2024-390.pdf`"), ...filed("t2", "/home/ada/uploads/2024-390.pdf", "/home/ada/books/bitcoin/STIR.pdf", "STIR"),
	];
	const record = capture(messages);
	assert.deepEqual(record.references.map(({ title, url, path }) => [title, url, path]), [
		["Blueprint Specification", "https://b.org/spec.pdf", "~/books/bitcoin/Spec.pdf"],
		["STIR", undefined, "~/books/bitcoin/STIR.pdf"],
	]);
	assert.equal(capture(messages, record), record);
	assert.equal(core.referenceCitation({ ...record.references[0]! }), "Blueprint Specification\nhttps://b.org/spec.pdf");
	assert.equal(core.referenceCitation({ ...record.references[1]! }), "STIR");
});

test("a damaged or newer file is reported and left alone", async () => {
	for (const content of ["{", "null", JSON.stringify({ version: 2, items: [], references: [] }), JSON.stringify({ version: 1, items: [{}], references: [] })]) {
		fs.writeFileSync(file, content);
		assert.equal((await route.GET()).status, 500);
		assert.equal((await route.POST(new Request("http://x/", { method: "POST", body: JSON.stringify({ op: "add_item", kind: "topic", title: "A" }) }))).status, 500);
		assert.throws(() => captureReferences([]));
		assert.equal(fs.readFileSync(file, "utf8"), content);
	}
});

test("the first read brings over the existing conversation once; without a Tutor chat nothing is written", async () => {
	assert.deepEqual(await (await route.GET()).json(), { items: [], references: [] });
	assert.equal(fs.existsSync(file), false);
	const { id } = stores.chatStore.createChat("Tutor", "tutor");
	stores.chatStore.saveMessages(id, [user("u1", "https://a.org/post")] as never);
	assert.equal(readLearningView().references.length, 1);
	const saved = fs.readFileSync(file, "utf8");
	readLearningView();
	assert.equal(fs.readFileSync(file, "utf8"), saved);
	stores.chatStore.deleteChat(id);
	assert.equal(readLearningView().references.length, 1);
});

test("the route applies changes, reports conflicts and announces them", async () => {
	let announced = 0;
	const off = subscribe((event) => { if (event.type === "learning-changed") announced++; });
	const post = async (body: unknown) => { const response = await route.POST(new Request("http://x/", { method: "POST", body: JSON.stringify(body) })); return { status: response.status, body: await response.json() }; };
	const added = await post({ op: "add_item", kind: "topic", title: "A" });
	const { id } = added.body.items[0];
	assert.equal((await post({ op: "edit_item", id, rev: 1, status: "done" })).body.items[0].status, "done");
	assert.equal((await post({ op: "edit_item", id, rev: 1, title: "Late" })).status, 409);
	assert.equal((await post({ op: "nope" })).status, 400);
	off();
	assert.equal(announced, 2);
});

test("in a Tutor turn the queue is saved, the reply's links are collected, and both survive a new agent", async () => {
	const faux = createFauxCore({});
	const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
	const { id } = stores.chatStore.createChat("Tutor", "tutor");
	stores.chatStore.saveSettings(id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
	const learning = { read: readLearningView, change: (change: Parameters<typeof changeLearning>[0]) => changeLearning(change, "tutor", "msg_source") };
	const build = (opts: object) => createTutorAgent({ chatId: id, chatStore: stores.chatStore, learning }, { ...opts, engine });
	const turn = async (text: string) => {
		const response = await handleChatInput(id, { type: "text", text }, build);
		assert.ok(response.ok);
		await response.text();
		const running = runningTurn(id);
		if (running) await new Response(running.subscribe()).text();
	};
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("queue_change", { action: "add", kind: "topic", title: "Key cancellation", reason: "Before MuSig2" }, { id: "q1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Added. Start with [the paper](https://eprint.iacr.org/2020/1261).")]),
	]);
	await turn("add key cancellation to the list");
	const { items, references } = readLearningView();
	assert.deepEqual(items.map(({ title, reason, addedBy, messageId }) => [title, reason, addedBy, messageId]), [["Key cancellation", "Before MuSig2", "tutor", "msg_source"]]);
	assert.deepEqual(references.map(({ title, url }) => [title, url]), [["the paper", "https://eprint.iacr.org/2020/1261"]]);

	const tools = Object.fromEntries(build({}).state.tools.map((tool) => [tool.name, tool]));
	const run = async (name: string, input: object) => (await tools[name]!.execute("x", input as never)).details as Record<string, any>;
	assert.equal((await run("queue_list", {})).open[0].title, "Key cancellation");
	assert.equal((await run("queue_change", { action: "add", kind: "topic", title: "key cancellation" })).already_listed, true);
	await assert.rejects(run("queue_change", { action: "edit", id: items[0]!.id, rev: 9, status: "done" }), /changed in the meantime/);
	assert.equal((await run("references_find", { query: "eprint paper" })).total, 1);
	assert.equal((await run("reference_save", { id: references[0]!.id, rev: 1, title: "MuSig2", used: true })).entry.used, true);
	assert.ok(!createPracticeAgent({ chatId: id, chatStore: stores.chatStore, learning }, { engine }).state.tools.some((tool) => /^(queue|reference)/.test(tool.name)));
});
