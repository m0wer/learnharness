import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { executeRemoteRequest, type RemoteResponse } from "../src/server/remote/capabilities.ts";
import { safeUploadName, uploadReference, type UploadOptions } from "../src/server/remote/uploads.ts";
import { encodeB64u, MAX_STREAMED_REQUEST_BYTES, utf8Encode, type ReqMessage } from "../src/remote/protocol.ts";

const ORIGIN = "http://127.0.0.1:4321";
const SECRET = "s".repeat(64);
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lh-remote-uploads-")));
after(() => fs.rmSync(home, { recursive: true, force: true }));

let counter = 0;
function fixture(limits: Omit<UploadOptions, "root"> = {}) {
	const root = path.join(home, `case-${counter++}`, "phone-uploads");
	const uploads: UploadOptions = { root, home, ...limits };
	const run = (request: Omit<ReqMessage, "type" | "id">, stream?: ReadableStream<Uint8Array>, signal: AbortSignal = new AbortController().signal) =>
		executeRemoteRequest({ type: "req", id: 1, ...request }, { signal, origin: ORIGIN, secret: SECRET, fetchImpl: (() => Promise.reject(new Error("no network"))) as typeof fetch, body: stream, uploads });
	const files = () => (fs.existsSync(root) ? fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)) : []);
	const folders = () => (fs.existsSync(root) ? fs.readdirSync(root) : []);
	return { root, run, files, folders };
}

const nameQuery = (name: string) => `name=${encodeB64u(utf8Encode(name))}`;
const upload = (name: string): Omit<ReqMessage, "type" | "id"> => ({ method: "POST", path: `/api/phone/uploads?${nameQuery(name)}`, stream: true });
const probe: Omit<ReqMessage, "type" | "id"> = { method: "GET", path: "/api/phone/uploads" };
const streamOf = (...chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
const bytes = (size: number, seed = 1) => Uint8Array.from({ length: size }, (_, index) => (index * 7 + seed) % 256);
const json = async (res: RemoteResponse) => JSON.parse(await new Response(res.body).text()) as Record<string, unknown>;

function openStream() {
	let handle!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({ start(controller) { handle = controller; } });
	return { stream, controller: handle };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail("condition was not met in time");
}

describe("safeUploadName", () => {
	const cases: [string, string, string][] = [
		["plain", "notes.pdf", "notes.pdf"],
		["posix traversal", "../../etc/passwd", "passwd"],
		["windows traversal", "..\\..\\Windows\\win.ini", "win.ini"],
		["trailing slash", "folder/name.txt/", "name.txt"],
		["dots only", "..", "upload"],
		["leading dots and spaces", " ..hidden.txt", "hidden.txt"],
		["trailing dots and spaces", "report. . ", "report"],
		["empty", "", "upload"],
		["only invalid", "///", "upload"],
		["control characters", "a\u0000b\u001fc\u007fd\n.txt", "abcd.txt"],
		["bidi override", "evil\u202egnp.exe", "evilgnp.exe"],
		["windows invalid", 'a<b>c:d"e|f?g*h.txt', "a_b_c_d_e_f_g_h.txt"],
		["reserved", "CON", "_CON"],
		["reserved with extension", "nul.txt", "_nul.txt"],
		["reserved numbered", "Lpt9.tar.gz", "_Lpt9.tar.gz"],
		["not reserved", "console.txt", "console.txt"],
		["nfc", "cafe\u0301.txt", "caf\u00e9.txt"],
	];
	for (const [name, input, expected] of cases) {
		it(`${name}`, () => assert.equal(safeUploadName(input), expected));
	}

	it("caps a long UTF-8 name at 120 bytes and keeps the extension", () => {
		const out = safeUploadName(`${"\u00e9".repeat(200)}.pdf`);
		assert.ok(Buffer.byteLength(out) <= 120);
		assert.ok(out.endsWith(".pdf"));
		assert.equal(out, `${"\u00e9".repeat(58)}.pdf`);
		assert.ok(!out.includes("\ufffd"));
		const astral = safeUploadName(`${"\u{1f600}".repeat(100)}.md`);
		assert.ok(Buffer.byteLength(astral) <= 120);
		assert.ok(astral.endsWith(".md"));
		assert.ok(!astral.includes("\ufffd"));
	});

	it("truncates a long name without an extension", () => {
		assert.equal(safeUploadName("a".repeat(500)), "a".repeat(120));
	});
});

describe("uploadReference", () => {
	it("uses ~/ under the home directory and the absolute path elsewhere", () => {
		assert.equal(uploadReference(path.join(home, "a", "b c.pdf"), home), "~/a/b c.pdf");
		const outside = path.join(path.dirname(home), "elsewhere", "x.pdf");
		assert.equal(uploadReference(outside, home), outside);
		assert.equal(uploadReference(home, home), home);
	});
});

describe("phone upload routes", () => {
	it("stores the streamed file privately and returns the reference", async () => {
		const { run, files, folders, root } = fixture({ now: () => new Date("2026-12-16T07:08:09Z") });
		const content = Buffer.concat([bytes(40_000, 1), bytes(70_000, 2), bytes(10, 3)]);
		const res = await run(upload("Lecture notes \u00fc.pdf"), streamOf(bytes(40_000, 1), bytes(70_000, 2), bytes(10, 3)));
		assert.equal(res.status, 201);
		assert.equal(res.contentType, "application/json");
		const body = await json(res);
		assert.deepEqual(Object.keys(body).sort(), ["name", "path", "size"]);
		assert.equal(body.name, "Lecture notes \u00fc.pdf");
		assert.equal(body.size, content.length);
		const [stored] = files();
		assert.deepEqual(files(), [stored]);
		assert.equal(body.path, `~/${path.relative(home, stored!).split(path.sep).join("/")}`);
		assert.match(path.basename(path.dirname(stored!)), /^20261216-070809-[0-9a-f]{8}$/);
		assert.equal(path.basename(stored!), "Lecture notes \u00fc.pdf");
		assert.deepEqual(fs.readFileSync(stored!), content);
		if (process.platform !== "win32") {
			assert.equal(fs.statSync(stored!).mode & 0o777, 0o600);
			assert.equal(fs.statSync(path.dirname(stored!)).mode & 0o777, 0o700);
			assert.equal(fs.statSync(root).mode & 0o777, 0o700);
		}
		assert.equal(folders().length, 1);
	});

	it("returns an absolute path when the uploads folder is outside home", async () => {
		const { run, root } = fixture({ home: path.join(home, "nowhere") });
		const res = await run(upload("a.txt"), streamOf(bytes(5)));
		const body = await json(res);
		assert.ok(path.isAbsolute(body.path as string));
		assert.ok((body.path as string).startsWith(root));
	});

	it("sanitizes hostile names and never leaves the uploads folder", async () => {
		const { run, files, root } = fixture();
		const res = await run(upload("../../../escape.txt"), streamOf(bytes(5)));
		assert.equal(res.status, 201);
		assert.equal((await json(res)).name, "escape.txt");
		assert.ok(files().every((file) => file.startsWith(root + path.sep)));
		assert.equal(fs.existsSync(path.join(home, "escape.txt")), false);
	});

	it("keeps same-name uploads in separate folders", async () => {
		const { run, files } = fixture();
		await run(upload("a.txt"), streamOf(bytes(5, 1)));
		await run(upload("a.txt"), streamOf(bytes(5, 2)));
		assert.equal(new Set(files().map((file) => path.dirname(file))).size, 2);
	});

	it("answers the capability probe with limits and usage", async () => {
		const { run } = fixture();
		const empty = await run(probe);
		assert.equal(empty.status, 200);
		assert.deepEqual(await json(empty), { maxFileBytes: MAX_STREAMED_REQUEST_BYTES, maxTotalBytes: 1024 ** 3, maxFiles: 1000, usedBytes: 0, fileCount: 0 });
		await run(upload("a.txt"), streamOf(bytes(100)));
		await run(upload("b.txt"), streamOf(bytes(50)));
		assert.deepEqual(await json(await run(probe)), { maxFileBytes: MAX_STREAMED_REQUEST_BYTES, maxTotalBytes: 1024 ** 3, maxFiles: 1000, usedBytes: 150, fileCount: 2 });
	});

	it("rejects a missing, malformed or undecodable name with 400", async () => {
		const { run, files } = fixture();
		for (const query of ["", "?name=", "?name=a=b", "?name=a", "?other=abc", `?${nameQuery("a.txt")}&x=1`]) {
			const res = await run({ method: "POST", path: `/api/phone/uploads${query}`, stream: true }, streamOf(bytes(5)));
			assert.equal(res.status, 400, query);
			assert.equal(typeof (await json(res)).error, "string");
		}
		assert.deepEqual(files(), []);
	});

	it("rejects an inline body and an empty body with 400 and leaves nothing", async () => {
		const { run, files, folders } = fixture();
		const inline = await run({ method: "POST", path: `/api/phone/uploads?${nameQuery("a.txt")}`, body: encodeB64u(bytes(5)) });
		assert.equal(inline.status, 400);
		const empty = await run(upload("a.txt"), streamOf());
		assert.equal(empty.status, 400);
		assert.deepEqual(files(), []);
		assert.deepEqual(folders(), []);
	});

	it("answers 413 above the file cap and removes the partial file", async () => {
		const { run, files, folders } = fixture({ maxFileBytes: 100 });
		const ok = await run(upload("ok.bin"), streamOf(bytes(100)));
		assert.equal(ok.status, 201);
		const res = await run(upload("big.bin"), streamOf(bytes(60), bytes(41)));
		assert.equal(res.status, 413);
		assert.equal(typeof (await json(res)).error, "string");
		assert.equal(files().length, 1);
		assert.equal(folders().length, 1);
	});

	it("answers 507 at the total size limit, naming it, and leaves nothing of the failed upload", async () => {
		const { run, files, folders } = fixture({ maxTotalBytes: 1000 });
		assert.equal((await run(upload("a.bin"), streamOf(bytes(600)))).status, 201);
		const res = await run(upload("b.bin"), streamOf(bytes(300), bytes(300)));
		assert.equal(res.status, 507);
		const message = (await json(res)).error as string;
		assert.match(message, /full/);
		assert.match(message, /uploads folder on the computer/);
		assert.equal(files().length, 1);
		assert.equal(folders().length, 1);
		assert.equal((await run(upload("c.bin"), streamOf(bytes(400)))).status, 201);
		assert.equal((await run(upload("d.bin"), streamOf(bytes(1)))).status, 507);
	});

	it("answers 507 at the file count limit before reading anything", async () => {
		const { run, files } = fixture({ maxFiles: 2 });
		await run(upload("a.txt"), streamOf(bytes(1)));
		await run(upload("b.txt"), streamOf(bytes(1)));
		const res = await run(upload("c.txt"), streamOf(bytes(1)));
		assert.equal(res.status, 507);
		assert.match(((await json(res)).error as string), /2 files/);
		assert.equal(files().length, 2);
	});

	it("answers 409 for a second upload while one is running, then frees the slot", async () => {
		const { run, files } = fixture();
		const first = openStream();
		const pending = run(upload("first.txt"), first.stream);
		await until(() => files().length === 1);
		const second = await run(upload("second.txt"), streamOf(bytes(5)));
		assert.equal(second.status, 409);
		assert.equal(typeof (await json(second)).error, "string");
		first.controller.enqueue(bytes(10));
		first.controller.close();
		assert.equal((await pending).status, 201);
		assert.equal((await run(upload("third.txt"), streamOf(bytes(5)))).status, 201);
		assert.deepEqual(files().map((file) => path.basename(file)).sort(), ["first.txt", "third.txt"]);
	});

	it("answers 408 when the upload takes too long and removes the partial file", async () => {
		const { run, files, folders } = fixture({ timeoutMs: 50 });
		const stalled = openStream();
		stalled.controller.enqueue(bytes(10));
		const res = await run(upload("slow.bin"), stalled.stream);
		assert.equal(res.status, 408);
		assert.deepEqual(files(), []);
		assert.deepEqual(folders(), []);
	});

	it("removes the partial file when the request is aborted", async () => {
		const { run, files, folders } = fixture();
		const live = openStream();
		const abort = new AbortController();
		const pending = run(upload("gone.bin"), live.stream, abort.signal).catch((error: unknown) => error);
		live.controller.enqueue(bytes(10));
		await until(() => files().length === 1);
		abort.abort();
		live.controller.error(new Error("Request aborted."));
		await pending;
		await until(() => folders().length === 0);
		assert.deepEqual(files(), []);
		assert.equal((await run(upload("after.bin"), streamOf(bytes(5)))).status, 201);
	});

	it("removes the partial file when the stream errors without an abort", async () => {
		const { run, files, folders } = fixture();
		const live = openStream();
		const pending = run(upload("broken.bin"), live.stream);
		live.controller.enqueue(bytes(10));
		await until(() => files().length === 1);
		live.controller.error(new Error("link lost"));
		const res = await pending;
		assert.equal(res.status, 500);
		assert.deepEqual(files(), []);
		assert.deepEqual(folders(), []);
	});

	it("refuses other phone paths, methods and a probe query", async () => {
		const { run } = fixture();
		const refused: Omit<ReqMessage, "type" | "id">[] = [
			{ method: "GET", path: "/api/phone/uploads?x=1" },
			{ method: "GET", path: "/api/phone/other" },
			{ method: "GET", path: "/api/phone" },
			{ method: "DELETE", path: "/api/phone/uploads" },
			{ method: "PUT", path: `/api/phone/uploads?${nameQuery("a.txt")}`, stream: true },
			{ method: "POST", path: `/api/phone/uploads/extra?${nameQuery("a.txt")}`, stream: true },
		];
		for (const request of refused) {
			const res = await run(request, request.stream ? streamOf(bytes(5)) : undefined);
			assert.equal(res.status, 403, JSON.stringify(request));
			assert.deepEqual(await json(res), { error: "Not available on the phone." });
		}
	});

	it("still refuses streamed bodies on every other route", async () => {
		const { run, files } = fixture();
		const others: Omit<ReqMessage, "type" | "id">[] = [
			{ method: "POST", path: "/api/chat" },
			{ method: "POST", path: "/api/chats" },
			{ method: "PUT", path: "/api/chats/chat_abc_12345678/settings" },
			{ method: "POST", path: "/api/stt/transcribe/deepgram" },
			{ method: "POST", path: "/api/settings" },
		];
		for (const request of others) {
			const res = await run({ ...request, stream: true }, streamOf(bytes(5)));
			assert.ok(res.status === 400 || res.status === 403 || res.status === 404, `${request.path} ${res.status}`);
		}
		assert.deepEqual(files(), []);
	});
});
