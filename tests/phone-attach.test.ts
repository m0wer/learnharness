import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_REQUEST_BODY_BYTES, decodeB64u, utf8Decode } from "../src/remote/protocol.ts";
import {
	INTERRUPTED_MESSAGE,
	UploadProbe,
	contentTypeOf,
	fileBody,
	oversizeMessage,
	probeUploads,
	runUploads,
	uploadFile,
	wireName,
	type Fetch,
	type UploadLimits,
} from "../phone/src/attach-upload.ts";
import { Pacer, laneOf } from "../phone/src/remote/connection.ts";
import { clearNotice, dismissNotice, getNotice, getPhoneOnline, getUploadStatus, setPhoneOnline, setUploadStatus, showNotice, subscribeNotice } from "../phone/src/stats-state.ts";

const LIMITS: UploadLimits = { maxFileBytes: 20 * 1024 * 1024, maxTotalBytes: 1024 ** 3, maxFiles: 1000 };
const STATUS = { maxFileBytes: LIMITS.maxFileBytes, maxTotalBytes: LIMITS.maxTotalBytes, maxFiles: LIMITS.maxFiles, usedBytes: 0, fileCount: 0 };
const decodedName = (url: string) => utf8Decode(decodeB64u(new URL(url, "http://x").searchParams.get("name")!));

async function drain(body: unknown): Promise<Uint8Array[]> {
	const parts: Uint8Array[] = [];
	const reader = (body as ReadableStream<Uint8Array>).getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return parts;
		parts.push(value);
	}
}

describe("phone attach wire format", () => {
	it("encodes the UTF-8 name as unpadded base64url", () => {
		for (const name of ["notes.txt", "r\u00e9sum\u00e9 \u2615.pdf", "a?b&c=d/e.md", "\u65e5\u672c\u8a9e.pdf", "x"]) {
			const wire = wireName(name);
			assert.match(wire, /^[A-Za-z0-9_-]+$/);
			assert.equal(utf8Decode(decodeB64u(wire)), name);
		}
	});

	it("shortens a very long name but keeps its extension and stays a valid query", () => {
		const wire = wireName(`${"\u00e9".repeat(900)}.pdf`);
		const name = utf8Decode(decodeB64u(wire));
		assert.ok(wire.length <= 1000);
		assert.ok(name.endsWith(".pdf"));
		assert.ok(new TextEncoder().encode(name).length <= 300);
		assert.equal(utf8Decode(decodeB64u(wireName(""))), "upload");
	});

	it("falls back to octet-stream for missing or unusable content types", () => {
		assert.equal(contentTypeOf("application/pdf"), "application/pdf");
		assert.equal(contentTypeOf(""), "application/octet-stream");
		assert.equal(contentTypeOf("text/\u00e9"), "application/octet-stream");
		assert.equal(contentTypeOf(`x/${"a".repeat(300)}`), "application/octet-stream");
	});

	it("names oversized files readably", () => {
		assert.equal(oversizeMessage(["big.pdf"], LIMITS.maxFileBytes), "big.pdf is larger than 20 MB.");
		assert.equal(oversizeMessage(["a.zip", "b.zip"], LIMITS.maxFileBytes), "a.zip, b.zip are larger than 20 MB.");
	});
});

describe("phone attach capability probe", () => {
	const reply = (status: number, body: unknown) => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as Fetch;

	it("reads the limits from a 200", async () => {
		assert.deepEqual(await probeUploads(reply(200, STATUS)), { state: "ready", limits: LIMITS });
	});

	it("treats the older desktop 403 as unsupported", async () => {
		assert.deepEqual(await probeUploads(reply(403, { error: "Not available on the phone." })), { state: "unsupported" });
	});

	it("treats any other answer or failure as unknown", async () => {
		assert.deepEqual(await probeUploads(reply(403, { error: "Phone access is paused until file access is restricted on the computer." })), { state: "unknown" });
		assert.deepEqual(await probeUploads(reply(500, { error: "x" })), { state: "unknown" });
		assert.deepEqual(await probeUploads(reply(200, "not json")), { state: "unknown" });
		assert.deepEqual(await probeUploads(reply(200, { maxFileBytes: 0 })), { state: "unknown" });
		assert.deepEqual(await probeUploads((async () => { throw new TypeError("Network request failed"); }) as Fetch), { state: "unknown" });
	});

	it("caches a definite answer, re-asks after a failure, and re-asks after reset", async () => {
		let calls = 0;
		const script: (Response | Error)[] = [new TypeError("Network request failed"), Response.json(STATUS), Response.json({ error: "Not available on the phone." }, { status: 403 })];
		const probe = new UploadProbe((async () => {
			const step = script[calls++]!;
			if (step instanceof Error) throw step;
			return step;
		}) as Fetch);
		assert.deepEqual(await probe.ensure(), { state: "unknown" });
		assert.equal(probe.current().state, "unknown");
		assert.equal((await probe.ensure()).state, "ready");
		assert.equal((await probe.ensure()).state, "ready");
		assert.equal(calls, 2);
		probe.reset();
		assert.equal(probe.current().state, "unknown");
		assert.equal((await probe.ensure()).state, "unsupported");
		assert.equal(calls, 3);
	});

	it("shares one probe among concurrent callers", async () => {
		let calls = 0;
		const probe = new UploadProbe((async () => { calls++; return Response.json(STATUS); }) as Fetch);
		await Promise.all([probe.ensure(), probe.ensure(), probe.ensure()]);
		assert.equal(calls, 1);
	});
});

describe("phone attach upload", () => {
	it("streams the file in record sized chunks and counts what was pulled", async () => {
		const bytes = new Uint8Array(MAX_REQUEST_BODY_BYTES * 2 + 100).map((_, index) => index % 251);
		const seen: number[] = [];
		const parts = await drain(fileBody(new Blob([bytes]), (sent) => seen.push(sent)));
		assert.deepEqual(parts.map((part) => part.length), [MAX_REQUEST_BODY_BYTES, MAX_REQUEST_BODY_BYTES, 100]);
		assert.deepEqual(seen, [MAX_REQUEST_BODY_BYTES, MAX_REQUEST_BODY_BYTES * 2, bytes.length]);
		assert.deepEqual(Buffer.concat(parts), Buffer.from(bytes));
	});

	it("posts a streamed body with the encoded name and content type and returns the reference", async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		const fetchFn: Fetch = async (url, init) => {
			calls.push({ url, init: init! });
			await drain(init!.body);
			return Response.json({ path: "~/data/phone-uploads/x/r\u00e9sum\u00e9.pdf", name: "r\u00e9sum\u00e9.pdf", size: 5 }, { status: 201 });
		};
		const file = new File(["hello"], "r\u00e9sum\u00e9.pdf", { type: "application/pdf" });
		const sent: number[] = [];
		const result = await uploadFile(file, { signal: new AbortController().signal, onSent: (bytes) => sent.push(bytes), fetchFn });
		assert.deepEqual(result, { path: "~/data/phone-uploads/x/r\u00e9sum\u00e9.pdf", name: "r\u00e9sum\u00e9.pdf", size: 5 });
		assert.equal(calls[0]!.init.method, "POST");
		assert.ok(calls[0]!.init.body instanceof ReadableStream);
		assert.deepEqual(calls[0]!.init.headers, { "content-type": "application/pdf" });
		assert.equal(decodedName(calls[0]!.url), "r\u00e9sum\u00e9.pdf");
		assert.ok(calls[0]!.url.startsWith("/api/phone/uploads?name="));
		assert.deepEqual(sent, [5]);
	});

	it("shows the server error verbatim", async () => {
		const fetchFn: Fetch = async (_, init) => {
			await drain(init!.body);
			return Response.json({ error: "The upload folder is full (1024 MB limit). Delete some files." }, { status: 507 });
		};
		await assert.rejects(uploadFile(new File(["x"], "a.txt"), { signal: new AbortController().signal, onSent() {}, fetchFn }), { message: "The upload folder is full (1024 MB limit). Delete some files." });
	});

	it("reports a transport failure as interrupted, and an abort as the abort", async () => {
		const broken: Fetch = async () => { throw new TypeError("Network request failed"); };
		await assert.rejects(uploadFile(new File(["x"], "a.txt"), { signal: new AbortController().signal, onSent() {}, fetchFn: broken }), { message: INTERRUPTED_MESSAGE });
		const controller = new AbortController();
		const hanging: Fetch = (_, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
		const pending = uploadFile(new File(["x"], "a.txt"), { signal: controller.signal, onSent() {}, fetchFn: hanging });
		controller.abort();
		await assert.rejects(pending, { name: "AbortError" });
	});

	it("uploads files one after the other, in order, and reports progress per file", async () => {
		const order: string[] = [];
		let active = 0;
		let overlap = false;
		const fetchFn: Fetch = async (url, init) => {
			active++;
			overlap ||= active > 1;
			await drain(init!.body);
			active--;
			const name = decodedName(url);
			return Response.json({ path: `~/up/${name}`, name, size: 1 }, { status: 201 });
		};
		const started: string[] = [];
		const problems = await runUploads([new File(["1"], "one.pdf"), new File(["2"], "two.txt"), new File(["3"], "three.md")], {
			limits: LIMITS,
			signal: new AbortController().signal,
			fetchFn,
			onStart: (index, total, file) => started.push(`${index}/${total} ${file.name}`),
			onSent() {},
			onUploaded: ({ path }) => order.push(path),
		});
		assert.deepEqual(problems, []);
		assert.equal(overlap, false);
		assert.deepEqual(started, ["1/3 one.pdf", "2/3 two.txt", "3/3 three.md"]);
		assert.deepEqual(order, ["~/up/one.pdf", "~/up/two.txt", "~/up/three.md"]);
	});

	it("skips oversized files with a named problem and uploads the rest", async () => {
		const requested: string[] = [];
		const fetchFn: Fetch = async (url, init) => {
			await drain(init!.body);
			requested.push(decodedName(url));
			return Response.json({ path: "~/up/ok.txt", name: "ok.txt", size: 1 }, { status: 201 });
		};
		const limits = { ...LIMITS, maxFileBytes: 4 };
		const problems = await runUploads([new File(["12345"], "big.pdf"), new File(["1"], "ok.txt")], { limits, signal: new AbortController().signal, fetchFn, onStart() {}, onSent() {}, onUploaded() {} });
		assert.deepEqual(requested, ["ok.txt"]);
		assert.deepEqual(problems, [oversizeMessage(["big.pdf"], 4)]);
	});

	it("stops at the first failure and keeps what already arrived", async () => {
		let calls = 0;
		const fetchFn: Fetch = async (_, init) => {
			await drain(init!.body);
			return ++calls === 1 ? Response.json({ path: "~/up/a", name: "a", size: 1 }, { status: 201 }) : Response.json({ error: "Another upload is already in progress. Try again in a moment." }, { status: 409 });
		};
		const uploaded: string[] = [];
		const problems = await runUploads([new File(["1"], "a"), new File(["2"], "b"), new File(["3"], "c")], { limits: LIMITS, signal: new AbortController().signal, fetchFn, onStart() {}, onSent() {}, onUploaded: ({ path }) => uploaded.push(path) });
		assert.equal(calls, 2);
		assert.deepEqual(uploaded, ["~/up/a"]);
		assert.deepEqual(problems, ["Another upload is already in progress. Try again in a moment."]);
	});

	it("returns no problem when cancelled", async () => {
		const controller = new AbortController();
		const fetchFn: Fetch = (_, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
		const run = runUploads([new File(["1"], "a"), new File(["2"], "b")], { limits: LIMITS, signal: controller.signal, fetchFn, onStart: () => queueMicrotask(() => controller.abort()), onSent() {}, onUploaded() {} });
		assert.deepEqual(await run, []);
	});
});

describe("phone notice store", () => {
	it("shows the newest notice, clears only its own source, and dismisses", () => {
		const seen: (string | undefined)[] = [];
		const off = subscribeNotice(() => seen.push(getNotice()?.text));
		showNotice("dictation", "Set up dictation");
		showNotice("upload", "Upload interrupted. Try again.");
		assert.deepEqual(getNotice(), { source: "upload", text: "Upload interrupted. Try again." });
		clearNotice("dictation");
		assert.equal(getNotice()?.source, "upload");
		showNotice("dictation", "");
		assert.equal(getNotice()?.source, "upload");
		dismissNotice();
		assert.equal(getNotice(), null);
		assert.deepEqual(seen, ["Set up dictation", "Upload interrupted. Try again.", undefined]);
		off();
	});

	it("keeps a dictation error working on its own", () => {
		showNotice("dictation", "No microphone");
		assert.deepEqual(getNotice(), { source: "dictation", text: "No microphone" });
		showNotice("dictation", "");
		assert.equal(getNotice(), null);
	});

	it("holds the upload status and the online flag", () => {
		setUploadStatus("Uploading 2 of 3 (10%)");
		assert.equal(getUploadStatus(), "Uploading 2 of 3 (10%)");
		setUploadStatus("");
		setPhoneOnline(true);
		assert.equal(getPhoneOnline(), true);
		setPhoneOnline(false);
	});
});

describe("phone gate lanes", () => {
	function gate(burst: number, perSecond = 4) {
		const state = { now: 0 };
		const timers: { at: number; run: () => void }[] = [];
		const pacer = new Pacer({
			burst,
			perSecond,
			now: () => state.now,
			setTimer: (run, ms) => {
				const timer = { at: state.now + ms, run };
				timers.push(timer);
				return timer;
			},
			clearTimer: (handle) => { timers.splice(timers.indexOf(handle as (typeof timers)[number]), 1); },
		});
		const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
		return {
			pacer,
			state,
			async advance(ms: number) {
				state.now += ms;
				const due = timers.splice(0).filter((timer) => timer.at <= state.now);
				for (const timer of due) timer.run();
				await settle();
			},
			settle,
		};
	}

	it("sends queued interactive records before queued bulk records, keeping order within a lane", async () => {
		const g = gate(1);
		const sent: string[] = [];
		const task = (name: string) => async () => { sent.push(name); };
		const all = [
			g.pacer.send(task("first"), "bulk"),
			g.pacer.send(task("bulk-1"), "bulk"),
			g.pacer.send(task("bulk-2"), "bulk"),
			g.pacer.send(task("chat-1")),
			g.pacer.send(task("ack"), "interactive"),
			g.pacer.send(task("chat-2")),
		];
		await g.settle();
		assert.deepEqual(sent, ["first"]);
		for (let i = 0; i < 5; i++) await g.advance(250);
		await Promise.all(all);
		assert.deepEqual(sent, ["first", "chat-1", "ack", "chat-2", "bulk-1", "bulk-2"]);
	});

	it("does not exceed the shared token budget with a bulk lane in use", async () => {
		const g = gate(20);
		const sent: number[] = [];
		const all: Promise<void>[] = [];
		for (let i = 0; i < 40; i++) all.push(g.pacer.send(async () => { sent.push(g.state.now); }, i % 2 ? "bulk" : "interactive"));
		await g.settle();
		assert.equal(sent.length, 20);
		await g.advance(250);
		assert.equal(sent.length, 21);
		for (let i = 0; i < 100 && sent.length < 40; i++) await g.advance(250);
		await Promise.all(all);
		assert.equal(sent.length, 40);
		const first = sent.filter((at) => at <= 1000).length;
		assert.ok(first <= 20 + 4, `sent ${first} records in the first second`);
	});

	it("puts only phone file uploads in the bulk lane", () => {
		assert.equal(laneOf({ method: "POST", path: "/api/phone/uploads?name=eA" }), "bulk");
		assert.equal(laneOf({ method: "GET", path: "/api/phone/uploads" }), "interactive");
		assert.equal(laneOf({ method: "POST", path: "/api/stt/transcribe/custom" }), "interactive");
		assert.equal(laneOf({ method: "POST", path: "/api/chats/abc/messages" }), "interactive");
	});

	it("rejects queued records of both lanes when closed", async () => {
		const g = gate(0);
		const queued = [g.pacer.send(async () => {}), g.pacer.send(async () => {}, "bulk")];
		g.pacer.close();
		for (const promise of queued) await assert.rejects(promise, { message: "closed" });
	});
});
