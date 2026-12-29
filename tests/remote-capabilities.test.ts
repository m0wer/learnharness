import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeRemoteRequest, type RemoteResponse } from "../src/server/remote/capabilities.ts";
import { encodeB64u, MAX_REQUEST_BODY_BYTES, utf8Encode, type ReqMessage } from "../src/remote/protocol.ts";

const ORIGIN = "http://127.0.0.1:4321";
const SECRET = "s".repeat(64);
const T = "chat_abc_12345678";
const OTHER = "chat_zzz_87654321";
const FORBIDDEN = { error: "Not available on the phone." };

type Call = { url: string; method: string; headers: Record<string, string>; body: string | undefined; signal: AbortSignal | undefined; redirect: string | undefined; duplex: string | undefined };
type Responder = (call: Call) => Response | undefined | Promise<Response | undefined>;

function fixture(responder: Responder = () => undefined, tutor: string | null = T) {
	const calls: Call[] = [];
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const call: Call = {
			url: String(input),
			method: init?.method ?? "GET",
			headers: { ...(init?.headers as Record<string, string>) },
			body: init?.body as string | undefined,
			signal: init?.signal ?? undefined,
			redirect: init?.redirect,
			duplex: (init as { duplex?: string } | undefined)?.duplex,
		};
		calls.push(call);
		const custom = await responder(call);
		if (custom) return custom;
		if (call.url === `${ORIGIN}/api/chats` && call.method === "GET") {
			const chats = [
				{ id: OTHER, kind: "teach", title: "Other", updatedAt: "2026-01-02" },
				...(tutor ? [{ id: tutor, kind: "tutor", title: "Tutor", createdAt: "a", updatedAt: "b", messageCount: 2, phase: "probe", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false, secret: "x" }] : []),
			];
			return Response.json({ chats });
		}
		if (call.url === `${ORIGIN}/api/chats` && call.method === "POST") return Response.json({ id: T, title: "Tutor" });
		return Response.json({ ok: true });
	}) as typeof fetch;
	const run = (request: Omit<ReqMessage, "type" | "id">, signal: AbortSignal = new AbortController().signal, stream?: ReadableStream<Uint8Array>) =>
		executeRemoteRequest({ type: "req", id: 1, ...request }, { signal, origin: ORIGIN, secret: SECRET, fetchImpl, body: stream });
	const proxied = () => calls.filter((c) => !(c.url === `${ORIGIN}/api/chats` && c.method === "GET" && c.headers.accept === "application/json"));
	return { calls, run, proxied };
}

const body = (value: unknown) => encodeB64u(utf8Encode(typeof value === "string" ? value : JSON.stringify(value)));
const text = async (res: RemoteResponse) => (res.body ? await new Response(res.body).text() : "");
const json = async (res: RemoteResponse) => JSON.parse(await text(res)) as Record<string, unknown>;

type Allowed = { name: string; req: Omit<ReqMessage, "type" | "id">; url: string; method?: string; sent?: unknown };

const occurrence = { messageId: "m1", contentIndex: 0, toolCallId: "tc1", toolName: "ask_user_question" };
const chatInput = (input: unknown, chatId = T) => ({ chatId, input });

const ALLOWED: Allowed[] = [
	{ name: "create tutor", req: { method: "POST", path: "/api/chats", body: body({ kind: "tutor", title: "x", graphContext: { propositions: [] } }) }, url: "/api/chats", sent: { kind: "tutor" } },
	{ name: "create tutor without body", req: { method: "POST", path: "/api/chats" }, url: "/api/chats", sent: { kind: "tutor" } },
	{ name: "tutor settings", req: { method: "PUT", path: `/api/chats/${T}/settings`, body: body({ model: { provider: "anthropic", id: "claude-x" }, thinkingLevel: "high" }) }, url: `/api/chats/${T}/settings`, sent: { model: { provider: "anthropic", id: "claude-x" }, thinkingLevel: "high" } },
	{ name: "tutor settings without level", req: { method: "PUT", path: `/api/chats/${T}/settings`, body: body({ model: { provider: "anthropic", id: "claude-x" } }) }, url: `/api/chats/${T}/settings`, sent: { model: { provider: "anthropic", id: "claude-x" } } },
	{ name: "model catalog", req: { method: "GET", path: "/api/models" }, url: "/api/models" },
	{ name: "list", req: { method: "GET", path: "/api/chats" }, url: "/api/chats" },
	{ name: "record", req: { method: "GET", path: `/api/chats/${T}` }, url: `/api/chats/${T}` },
	{ name: "stats", req: { method: "GET", path: `/api/chats/${T}?view=stats` }, url: `/api/chats/${T}?view=stats` },
	{ name: "stream", req: { method: "GET", path: `/api/chats/${T}/stream` }, url: `/api/chats/${T}/stream` },
	{ name: "image", req: { method: "GET", path: `/api/chats/${T}/images/${"a".repeat(64)}` }, url: `/api/chats/${T}/images/${"a".repeat(64)}` },
	{ name: "jobs", req: { method: "GET", path: `/api/jobs?chatId=${T}` }, url: `/api/jobs?chatId=${T}` },
	{ name: "text input", req: { method: "POST", path: "/api/chat", body: body(chatInput({ type: "text", text: "hi" })) }, url: "/api/chat", sent: chatInput({ type: "text", text: "hi" }) },
	{ name: "continue input", req: { method: "POST", path: "/api/chat", body: body(chatInput({ type: "continue" })) }, url: "/api/chat", sent: chatInput({ type: "continue" }) },
	{ name: "retry input", req: { method: "POST", path: "/api/chat", body: body(chatInput({ type: "retry" })) }, url: "/api/chat", sent: chatInput({ type: "retry" }) },
	{ name: "next input", req: { method: "POST", path: "/api/chat", body: body(chatInput({ type: "next" })) }, url: "/api/chat", sent: chatInput({ type: "next" }) },
	{ name: "answer input", req: { method: "POST", path: "/api/chat", body: body(chatInput({ type: "answer", toolCallId: "tc1", answer: { kind: "mc" } })) }, url: "/api/chat", sent: chatInput({ type: "answer", toolCallId: "tc1", answer: { kind: "mc" } }) },
	{ name: "thinking input", req: { method: "POST", path: "/api/chat", body: body(chatInput({ type: "thinking", problemCallId: "p1", text: "hm" })) }, url: "/api/chat", sent: chatInput({ type: "thinking", problemCallId: "p1", text: "hm" }) },
	{ name: "retry-question input", req: { method: "POST", path: "/api/chat", body: body(chatInput({ type: "retry-question", messageId: "m1", contentIndex: 0, toolCallId: "tc1" })) }, url: "/api/chat", sent: chatInput({ type: "retry-question", messageId: "m1", contentIndex: 0, toolCallId: "tc1" }) },
	{ name: "plugin question answer", req: { method: "POST", path: "/api/chat", body: body(chatInput({ type: "plugin-question-answer", questionId: "q", occurrence, answer: { a: 1 } })) }, url: "/api/chat", sent: chatInput({ type: "plugin-question-answer", questionId: "q", occurrence, answer: { a: 1 } }) },
	{ name: "plugin problem submission", req: { method: "POST", path: "/api/chat", body: body(chatInput({ type: "plugin-problem-submission", problemId: "p", occurrence, submission: { a: 1 } })) }, url: "/api/chat", sent: chatInput({ type: "plugin-problem-submission", problemId: "p", occurrence, submission: { a: 1 } }) },
	{ name: "steer", req: { method: "POST", path: `/api/chats/${T}/steer`, body: body({ input: { type: "steer", id: "steer_1", text: "go" } }) }, url: `/api/chats/${T}/steer`, sent: { input: { type: "steer", id: "steer_1", text: "go" } } },
	{ name: "dismiss", req: { method: "POST", path: `/api/chats/${T}/dismiss`, body: body({ input: { type: "dismiss", toolCallId: "tc1", answer: { dismissed: true, kind: "mc" } } }) }, url: `/api/chats/${T}/dismiss`, sent: { input: { type: "dismiss", toolCallId: "tc1", answer: { dismissed: true, kind: "mc" } } } },
	{ name: "dismiss problem", req: { method: "POST", path: `/api/chats/${T}/dismiss`, body: body({ input: { type: "dismiss-problem", problemCallId: "p1" } }) }, url: `/api/chats/${T}/dismiss`, sent: { input: { type: "dismiss-problem", problemCallId: "p1" } } },
	{ name: "artifact ui", req: { method: "POST", path: `/api/chats/${T}/artifact-ui`, body: body({ input: { messageId: "m1", inverted: true } }) }, url: `/api/chats/${T}/artifact-ui`, sent: { input: { messageId: "m1", inverted: true } } },
	{ name: "side chats list", req: { method: "GET", path: `/api/chats/${T}/side-chats` }, url: `/api/chats/${T}/side-chats` },
	{ name: "side chat ask", req: { method: "POST", path: `/api/chats/${T}/side-chats`, body: body({ threadId: "side_1", text: " why? ", quotes: [], attachments: ["/etc/passwd"] }) }, url: `/api/chats/${T}/side-chats`, sent: { threadId: "side_1", text: "why?", quotes: [] } },
	{ name: "side chat watch", req: { method: "GET", path: `/api/chats/${T}/side-chats/side_1` }, url: `/api/chats/${T}/side-chats/side_1` },
	{ name: "side chat open (PUT tunnels PATCH)", req: { method: "PUT", path: `/api/chats/${T}/side-chats/side_1`, body: body({ open: false }) }, url: `/api/chats/${T}/side-chats/side_1`, method: "PATCH", sent: { open: false } },
	{ name: "side chat stop", req: { method: "POST", path: `/api/chats/${T}/side-chats/side_1/stop` }, url: `/api/chats/${T}/side-chats/side_1/stop` },
	{ name: "activity", req: { method: "GET", path: "/api/activity" }, url: "/api/activity" },
	{ name: "abort turn", req: { method: "POST", path: "/api/activity/abort", body: body({ kind: "turn", id: T }) }, url: "/api/activity/abort", sent: { kind: "turn", id: T } },
	{ name: "learning lists", req: { method: "GET", path: "/api/learning" }, url: "/api/learning" },
	{ name: "Tutor cards", req: { method: "GET", path: "/api/learning/cards" }, url: "/api/learning/cards" },
	{ name: "review", req: { method: "POST", path: "/api/learning/cards", body: body({ op: "next" }) }, url: "/api/learning/cards", sent: { op: "next" } },
	{ name: "learning change", req: { method: "POST", path: "/api/learning", body: body({ op: "add_item", kind: "topic", title: " A " }) }, url: "/api/learning", sent: { op: "add_item", kind: "topic", title: "A" } },
	{ name: "events", req: { method: "GET", path: "/api/events" }, url: "/api/events" },
];

describe("allowed routes", () => {
	for (const item of ALLOWED) {
		it(`${item.name} replays the exact request`, async () => {
			const { run, proxied } = fixture();
			const controller = new AbortController();
			const res = await run({ ...item.req, headers: { accept: "*/*", "content-type": "text/plain", "last-event-id": "7" } }, controller.signal);
			assert.equal(res.status, 200);
			const [call, ...more] = proxied();
			assert.equal(more.length, 0);
			assert.equal(call!.url, ORIGIN + item.url);
			assert.equal(call!.method, item.method ?? item.req.method);
			assert.equal(call!.redirect, "manual");
			assert.equal(call!.signal, controller.signal);
			assert.equal(call!.headers["x-learnharness-desktop"], SECRET);
			assert.equal(call!.headers["content-type"], item.sent === undefined ? undefined : "application/json");
			assert.deepEqual(Object.keys(call!.headers).filter((h) => !["x-learnharness-desktop", "content-type", "accept", "last-event-id"].includes(h)), []);
			assert.deepEqual(call!.body === undefined ? undefined : JSON.parse(call!.body), item.sent);
			assert.equal(call!.headers.accept, "*/*");
		});
	}

	it("forwards last-event-id only to event streams and drops unknown accept values", async () => {
		const { run, proxied } = fixture();
		await run({ method: "GET", path: "/api/events", headers: { accept: "text/event-stream", "last-event-id": "42" } });
		await run({ method: "GET", path: `/api/chats/${T}`, headers: { accept: "text/html", "last-event-id": "42" } });
		const [events, record] = proxied();
		assert.equal(events!.headers.accept, "text/event-stream");
		assert.equal(events!.headers["last-event-id"], "42");
		assert.equal(record!.headers.accept, undefined);
		assert.equal(record!.headers["last-event-id"], undefined);
	});
});

describe("refusals", () => {
	const bad = (input: unknown, extra: Record<string, unknown> = {}) => body({ chatId: T, input, ...extra });
	const setting = (extra: Record<string, unknown> = {}) => body({ model: { provider: "p", id: "m" }, ...extra });
	const REFUSED: [string, Omit<ReqMessage, "type" | "id">][] = [
		["rename tutor", { method: "PUT", path: `/api/chats/${T}`, body: body({ title: "x" }) }],
		["delete tutor", { method: "DELETE", path: `/api/chats/${T}?mode=delete-nodes` }],
		["tutor settings empty", { method: "PUT", path: `/api/chats/${T}/settings`, body: body({}) }],
		["other chat settings", { method: "PUT", path: `/api/chats/${OTHER}/settings`, body: setting() }],
		["tutor settings POST", { method: "POST", path: `/api/chats/${T}/settings`, body: setting() }],
		["tutor settings DELETE", { method: "DELETE", path: `/api/chats/${T}/settings`, body: setting() }],
		["tutor settings GET", { method: "GET", path: `/api/chats/${T}/settings` }],
		["tutor settings query", { method: "PUT", path: `/api/chats/${T}/settings?x=1`, body: setting() }],
		["tutor settings extra key", { method: "PUT", path: `/api/chats/${T}/settings`, body: setting({ tools: ["read"] }) }],
		["tutor settings model extra key", { method: "PUT", path: `/api/chats/${T}/settings`, body: body({ model: { provider: "p", id: "m", baseUrl: "http://x" } }) }],
		["tutor settings bad level", { method: "PUT", path: `/api/chats/${T}/settings`, body: setting({ thinkingLevel: "ultra" }) }],
		["tutor settings null level", { method: "PUT", path: `/api/chats/${T}/settings`, body: setting({ thinkingLevel: null }) }],
		["tutor settings no model", { method: "PUT", path: `/api/chats/${T}/settings`, body: body({ thinkingLevel: "low" }) }],
		["tutor settings numeric id", { method: "PUT", path: `/api/chats/${T}/settings`, body: body({ model: { provider: "p", id: 1 } }) }],
		["tutor settings empty id", { method: "PUT", path: `/api/chats/${T}/settings`, body: body({ model: { provider: "p", id: "" } }) }],
		["tutor settings long id", { method: "PUT", path: `/api/chats/${T}/settings`, body: body({ model: { provider: "p", id: "m".repeat(257) } }) }],
		["tutor settings no body", { method: "PUT", path: `/api/chats/${T}/settings` }],
		["tutor settings sub path", { method: "PUT", path: `/api/chats/${T}/settings/x`, body: setting() }],
		["models with query", { method: "GET", path: "/api/models?refresh=1" }],
		["tutor markdown", { method: "GET", path: `/api/chats/${T}/markdown` }],
		["other chat record", { method: "GET", path: `/api/chats/${OTHER}` }],
		["other chat stream", { method: "GET", path: `/api/chats/${OTHER}/stream` }],
		["other chat side chats", { method: "GET", path: `/api/chats/${OTHER}/side-chats` }],
		["other chat jobs", { method: "GET", path: `/api/jobs?chatId=${OTHER}` }],
		["jobs without chat", { method: "GET", path: "/api/jobs" }],
		["jobs extra query", { method: "GET", path: `/api/jobs?chatId=${T}&x=1` }],
		["record unknown query", { method: "GET", path: `/api/chats/${T}?view=full` }],
		["image bad hash", { method: "GET", path: `/api/chats/${T}/images/${"A".repeat(64)}` }],
		["chat for other chat", { method: "POST", path: "/api/chat", body: body({ chatId: OTHER, input: { type: "text", text: "x" } }) }],
		["chat unknown input", { method: "POST", path: "/api/chat", body: bad({ type: "wake" }) }],
		["chat steers input", { method: "POST", path: "/api/chat", body: bad({ type: "steers", steers: [] }) }],
		["chat with images", { method: "POST", path: "/api/chat", body: bad({ type: "text", text: "x", images: [{ type: "image", data: "AA", mimeType: "image/png" }] }) }],
		["chat answer with images", { method: "POST", path: "/api/chat", body: bad({ type: "answer", toolCallId: "t", answer: { images: {} } }) }],
		["chat with file path", { method: "POST", path: "/api/chat", body: bad({ type: "text", text: "x", path: "/etc/passwd" }) }],
		["chat with model override", { method: "POST", path: "/api/chat", body: bad({ type: "text", text: "x", model: { provider: "p", id: "m" } }) }],
		["chat with tools override", { method: "POST", path: "/api/chat", body: bad({ type: "text", text: "x", tools: ["read"] }) }],
		["chat with extra body key", { method: "POST", path: "/api/chat", body: bad({ type: "text", text: "x" }, { model: "m" }) }],
		["chat GET", { method: "GET", path: "/api/chat" }],
		["steer with images", { method: "POST", path: `/api/chats/${T}/steer`, body: body({ input: { type: "steer", id: "s", text: "x", images: [] } }) }],
		["steer wrong type", { method: "POST", path: `/api/chats/${T}/steer`, body: body({ input: { type: "text", text: "x" } }) }],
		["dismiss wrong type", { method: "POST", path: `/api/chats/${T}/dismiss`, body: body({ input: { type: "text", text: "x" } }) }],
		["dismiss with images", { method: "POST", path: `/api/chats/${T}/dismiss`, body: body({ input: { type: "dismiss", toolCallId: "t", answer: { dismissed: true, images: {} } } }) }],
		["steer other chat", { method: "POST", path: `/api/chats/${OTHER}/steer`, body: body({ input: { type: "steer", id: "s", text: "x" } }) }],
		["side chat delete", { method: "DELETE", path: `/api/chats/${T}/side-chats/side_1` }],
		["side chat raw PATCH-like POST", { method: "POST", path: `/api/chats/${T}/side-chats/side_1`, body: body({ open: true }) }],
		["abort other chat", { method: "POST", path: "/api/activity/abort", body: body({ kind: "turn", id: OTHER }) }],
		["abort job", { method: "POST", path: "/api/activity/abort", body: body({ kind: "job", id: "job_1" }) }],
		["abort extraction", { method: "POST", path: "/api/activity/abort", body: body({ kind: "extraction", id: T }) }],
		["abort extra key", { method: "POST", path: "/api/activity/abort", body: body({ kind: "turn", id: T, x: 1 }) }],
		["events POST", { method: "POST", path: "/api/events" }],
		["models refresh", { method: "POST", path: "/api/models" }],
		["settings write", { method: "PUT", path: "/api/settings/models", body: body({}) }],
		["settings PUT", { method: "PUT", path: "/api/settings", body: body({}) }],
		["prompts", { method: "GET", path: "/api/settings/prompts" }],
		["theme write", { method: "POST", path: "/api/themes", body: body({}) }],
		["theme delete", { method: "DELETE", path: "/api/themes/mine" }],
		["key detail", { method: "GET", path: "/api/keys/OPENAI_API_KEY" }],
		["keys query", { method: "GET", path: "/api/keys?x=1" }],
		["key write", { method: "POST", path: "/api/keys", body: body({}) }],
		["learning unknown change", { method: "POST", path: "/api/learning", body: body({ op: "replace_all", items: [] }) }],
		["card scope", { method: "POST", path: "/api/learning/cards", body: body({ op: "next", deckIds: ["private"] }) }],
		["card creation", { method: "POST", path: "/api/learning/cards", body: body({ op: "add", question: "Q", answer: "A" }) }],
		["plugin passthrough", { method: "POST", path: "/api/learning/cards", body: body({ op: "get-state" }) }],
		["card subpath", { method: "GET", path: "/api/learning/cards/all" }],
		["learning extra field", { method: "POST", path: "/api/learning", body: body({ op: "add_item", kind: "topic", title: "A", id: "x" }) }],
		["learning subpath", { method: "GET", path: "/api/learning/x" }],
		["learning delete", { method: "DELETE", path: "/api/learning" }],
		["graph", { method: "GET", path: "/api/graph" }],
		["graph import", { method: "POST", path: "/api/graph/import", body: body({}) }],
		["plugin call", { method: "POST", path: "/api/plugins/x/call", body: body({}) }],
		["plugin write", { method: "POST", path: "/api/plugins", body: body({}) }],
		["plugin catalog", { method: "GET", path: "/api/plugin-catalog" }],
		["subscription control", { method: "POST", path: "/api/subscriptions", body: body({}) }],
		["stt", { method: "POST", path: "/api/stt/transcribe/local", body: body({}) }],
		["custom provider", { method: "GET", path: "/api/custom-provider" }],
		["antigravity", { method: "GET", path: "/api/antigravity" }],
		["claude code", { method: "GET", path: "/api/claude-code" }],
		["remote control", { method: "GET", path: "/api/remote/status" }],
		["remote write", { method: "POST", path: "/api/remote/pair", body: body({}) }],
		["search", { method: "GET", path: "/api/search?q=x" }],
		["stub with query", { method: "GET", path: "/api/themes?x=1" }],
	];
	for (const [name, req] of REFUSED) {
		it(`refuses ${name} without calling the app`, async () => {
			const { run, proxied } = fixture();
			const res = await run(req);
			assert.ok(res.status === 403 || res.status === 400, `status ${res.status}`);
			assert.equal(res.contentType, "application/json");
			if (res.status === 403) assert.deepEqual(await json(res), FORBIDDEN);
			assert.deepEqual(proxied(), []);
		});
	}

	const MALFORMED = [
		"/", "/api", "/chats", "http://evil.test/api/chats", "//evil.test/api/chats", "/api//chats", "/api/chats/", "/api/../etc/passwd", "/api/chats/../keys",
		`/api/chats/${T}/..`, `/api/chats/${T}/%2e%2e/keys`, `/api/chats%2f${T}`, `/api/chats/${T}%2fsteer`, "/api\\chats", "/api/chats#x", "/api/chats/ x",
		"/api/chats/./x", "/api/unknown", "/api/chats?%00", `/api/chats/${T}/images/${"a".repeat(64)}/`, "/API/chats", "/api/chats\n",
	];
	for (const path of MALFORMED) {
		it(`404s malformed path ${JSON.stringify(path)} without calling the app`, async () => {
			const { run, calls } = fixture();
			const res = await run({ method: "GET", path });
			assert.equal(res.status, 404);
			assert.deepEqual(calls, []);
		});
	}

	it("400s bad base64, invalid JSON, oversize bodies and bodies on bodiless routes", async () => {
		const { run, calls } = fixture();
		const post = (path: string, b: string) => run({ method: "POST", path, body: b });
		assert.equal((await post("/api/chat", "!!!")).status, 400);
		assert.equal((await post("/api/chat", body("{nope"))).status, 400);
		assert.equal((await post("/api/chat", body(chatInput({ type: "text", text: "x".repeat(MAX_REQUEST_BODY_BYTES) })))).status, 400);
		assert.equal((await post("/api/chat", body(chatInput({ type: "text", text: "" })))).status, 400);
		assert.equal((await post(`/api/chats/${T}/side-chats/side_1/stop`, body("{}"))).status, 400);
		assert.equal((await post(`/api/chats/${T}/artifact-ui`, body({ input: { messageId: "m", inverted: "yes" } }))).status, 400);
		assert.equal((await post(`/api/chats/${T}/side-chats`, body({ text: "" }))).status, 400);
		assert.equal((await run({ method: "PUT", path: `/api/chats/${T}/side-chats/side_1`, body: body({ open: "no" }) })).status, 400);
		assert.deepEqual(calls.filter((c) => c.url !== `${ORIGIN}/api/chats`), []);
	});

	it("refuses creating a non-tutor chat", async () => {
		const { run, proxied } = fixture();
		const res = await run({ method: "POST", path: "/api/chats", body: body({ kind: "practice" }) });
		assert.equal(res.status, 403);
		assert.deepEqual(proxied(), []);
	});

	it("refuses everything but create and stubs when there is no tutor chat", async () => {
		const { run, proxied } = fixture((call) => (call.method === "POST" ? Response.json({ id: T, title: "Tutor" }) : undefined), null);
		for (const req of [
			{ method: "GET" as const, path: `/api/chats/${T}` },
			{ method: "POST" as const, path: "/api/chat", body: body(chatInput({ type: "text", text: "x" })) },
			{ method: "GET" as const, path: "/api/events" },
			{ method: "GET" as const, path: "/api/activity" },
			{ method: "GET" as const, path: `/api/jobs?chatId=${T}` },
		]) assert.equal((await run(req)).status, 403);
		assert.deepEqual(proxied(), []);
		assert.equal((await run({ method: "GET", path: "/api/themes" })).status, 200);
		assert.deepEqual(await json(await run({ method: "GET", path: "/api/chats" })), { chats: [] });
		assert.equal((await run({ method: "POST", path: "/api/chats", body: body({ kind: "tutor" }) })).status, 200);
	});
});

describe("stubs", () => {
	for (const [path, check] of [
		["/api/themes", (v: Record<string, unknown>) => Array.isArray(v.themes) && v.themes.length > 0],
		["/api/plugins", (v: Record<string, unknown>) => Array.isArray(v.plugins) && v.plugins.length === 0 && v.communityEnabled === false],
		["/api/subscriptions", (v: Record<string, unknown>) => Array.isArray(v.native) && v.native.length === 0],
	] as const) {
		it(`${path} answers locally`, async () => {
			const { run, calls } = fixture();
			const res = await run({ method: "GET", path });
			assert.equal(res.status, 200);
			assert.equal(check(await json(res)), true);
			assert.deepEqual(calls, []);
		});
	}
});

describe("model catalog", () => {
	it("keeps only the fields the phone picker and setup checks read", async () => {
		const entry = { id: "m1", name: "M1", provider: "p", reasoning: true, input: ["text"], supportedLevels: ["low"], cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 10, baseUrl: "http://internal" };
		const catalog = {
			models: [entry, { id: 7 }, "x"],
			defaults: { model: { provider: "p", id: "m1" } },
			rolePins: { prober: null },
			slots: { strong: { model: { provider: "p", id: "m1" }, thinkingLevel: "low", cacheRetention: "long" }, cheap: null, vision: { thinkingLevel: "low" }, extra: { model: { provider: "q", id: "z" } } },
			providers: [{ id: "p", envVar: "P_API_KEY", keyPresent: true, catalogError: "boom" }, { id: "q", envVar: "", keyPresent: false }],
			antigravityDiscoveryNeeded: true,
			apiKey: "sk-secret",
		};
		const { run, proxied } = fixture((call) => (call.url.endsWith("/api/models") ? Response.json(catalog) : undefined));
		const res = await run({ method: "GET", path: "/api/models" });
		assert.equal(res.status, 200);
		const { reasoning, maxTokens, baseUrl, ...kept } = entry;
		void [reasoning, maxTokens, baseUrl];
		assert.deepEqual(await json(res), {
			models: [kept],
			slots: { strong: { model: { provider: "p", id: "m1" } }, cheap: null, vision: null },
			providers: [{ id: "p", keyPresent: true }, { id: "q", keyPresent: false }],
			antigravityDiscoveryNeeded: true,
		});
		assert.equal(proxied().length, 1);
		assert.equal(proxied()[0]!.method, "GET");
	});

	it("omits the antigravity flag unless the app sets it, and passes upstream errors through trimmed", async () => {
		const quiet = fixture((call) => (call.url.endsWith("/api/models") ? Response.json({ models: [], slots: {}, providers: [] }) : undefined));
		assert.deepEqual(await json(await quiet.run({ method: "GET", path: "/api/models" })), { models: [], slots: { strong: null, cheap: null, vision: null }, providers: [] });
		const failing = fixture((call) => (call.url.endsWith("/api/models") ? Response.json({ error: "down", stack: "x" }, { status: 500 }) : undefined));
		const res = await failing.run({ method: "GET", path: "/api/models" });
		assert.equal(res.status, 500);
		assert.deepEqual(await json(res), { error: "down" });
	});
});

describe("projections", () => {
	it("keeps only the fields the tutor view reads from the record", async () => {
		const record = {
			id: T, title: "Tutor", kind: "tutor", createdAt: "a", updatedAt: "b", messages: [{ id: "m1" }], settings: { thinkingLevel: "low" },
			turns: [{ id: "t" }], pricing: { total: 1 }, turnInFlight: false, turnError: "e", compacting: false,
			pluginQuestionAvailability: { questionId: "q", status: "available" }, pluginProblemAvailability: { problemId: "p", status: "available" },
			extractions: [{ x: 1 }], coverage: { c: 1 }, tree: { n: 1 }, sideChats: [{ id: "s" }], version: 1000001, imageSnapshots: {}, antigravityResume: {},
		};
		const { run } = fixture((call) => (call.url.endsWith(`/api/chats/${T}`) ? Response.json(record) : undefined));
		const out = await json(await run({ method: "GET", path: `/api/chats/${T}` }));
		const { extractions, coverage, tree, sideChats, version, imageSnapshots, antigravityResume, ...kept } = record;
		void [extractions, coverage, tree, sideChats, version, imageSnapshots, antigravityResume];
		assert.deepEqual(out, kept);
	});

	it("projects stats to turns and pricing", async () => {
		const { run } = fixture((call) => (call.url.includes("view=stats") ? Response.json({ turns: [], pricing: { t: 1 }, extra: 1 }) : undefined));
		assert.deepEqual(await json(await run({ method: "GET", path: `/api/chats/${T}?view=stats` })), { turns: [], pricing: { t: 1 } });
	});

	it("lists only the tutor chat summary", async () => {
		const { run } = fixture();
		const out = await json(await run({ method: "GET", path: "/api/chats" }));
		assert.deepEqual(out, { chats: [{ id: T, title: "Tutor", createdAt: "a", updatedAt: "b", kind: "tutor", messageCount: 2, phase: "probe", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false }] });
	});

	it("projects create to id and title", async () => {
		const { run } = fixture((call) => (call.method === "POST" ? Response.json({ id: T, title: "Tutor", leak: 1 }) : undefined));
		assert.deepEqual(await json(await run({ method: "POST", path: "/api/chats", body: body({ kind: "tutor" }) })), { id: T, title: "Tutor" });
	});

	it("keeps only tutor jobs and drops workers, extractions and graph state from activity", async () => {
		const feed = {
			jobs: [{ id: "j1", chatId: T, title: "Tutor" }, { id: "j2", chatId: OTHER, title: "Other" }],
			pluginWorkers: [{ id: "w" }], extractions: [{ id: "e" }], graphRevision: 9,
		};
		const { run } = fixture((call) => (call.url.endsWith("/api/activity") ? Response.json(feed) : undefined));
		assert.deepEqual(await json(await run({ method: "GET", path: "/api/activity" })), {
			jobs: [{ id: "j1", chatId: T, title: "Tutor" }], pluginWorkers: [], extractions: [], graphRevision: 0,
		});
	});

	it("reduces upstream errors on projected routes to error and code", async () => {
		const { run } = fixture((call) => (call.url.endsWith(`/api/chats/${T}`) ? Response.json({ error: "Not found", code: "x", detail: "/home/u/secret" }, { status: 404 }) : undefined));
		const res = await run({ method: "GET", path: `/api/chats/${T}` });
		assert.equal(res.status, 404);
		assert.deepEqual(await json(res), { error: "Not found", code: "x" });
	});

	it("passes unprojected upstream status and body through", async () => {
		const { run } = fixture((call) => (call.url.endsWith("/api/chat") ? Response.json({ code: "models_not_configured" }, { status: 503 }) : undefined));
		const res = await run({ method: "POST", path: "/api/chat", body: body(chatInput({ type: "continue" })) });
		assert.equal(res.status, 503);
		assert.equal(res.contentType, "application/json");
		assert.deepEqual(await json(res), { code: "models_not_configured" });
	});
});

describe("transport behavior", () => {
	it("turns redirects into 502 and never follows them", async () => {
		const { run, proxied } = fixture((call) => (call.url.endsWith(`/api/chats/${T}/stream`) ? new Response(null, { status: 302, headers: { location: "http://evil.test/" } }) : undefined));
		const res = await run({ method: "GET", path: `/api/chats/${T}/stream` });
		assert.equal(res.status, 502);
		assert.equal(proxied().length, 1);
	});

	it("propagates abort", async () => {
		const controller = new AbortController();
		const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).endsWith("/api/chats")) return Response.json({ chats: [{ id: T, kind: "tutor" }] });
			return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
		}) as typeof fetch;
		const pending = executeRemoteRequest({ type: "req", id: 1, method: "GET", path: `/api/chats/${T}` }, { signal: controller.signal, origin: ORIGIN, secret: SECRET, fetchImpl });
		await new Promise((resolve) => setImmediate(resolve));
		controller.abort(new Error("cancelled"));
		await assert.rejects(pending, /cancelled/);
	});

	it("reports an unreachable app as 502", async () => {
		const fetchImpl = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
		const created = await executeRemoteRequest({ type: "req", id: 1, method: "POST", path: "/api/chats" }, { signal: new AbortController().signal, origin: ORIGIN, secret: SECRET, fetchImpl });
		assert.equal(created.status, 502);
	});

	it("streams raw stream bodies without buffering", async () => {
		const { run } = fixture((call) => (call.url.endsWith("/stream") ? new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }) : undefined));
		const res = await run({ method: "GET", path: `/api/chats/${T}/stream` });
		assert.equal(res.contentType, "text/event-stream");
		assert.equal(await text(res), "data: {}\n\n");
	});
});

describe("event filter", () => {
	const frame = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
	const SOURCE = [
		": ping\n\n",
		frame("turn-started", { chatId: T }),
		frame("turn-started", { chatId: OTHER }),
		frame("turn-settled", { chatId: T, extra: "leak" }),
		frame("record-changed", { chatId: OTHER }),
		frame("record-changed", { chatId: T }),
		frame("compaction-changed", { chatId: T, running: true }),
		frame("compaction-changed", { chatId: OTHER, running: true }),
		frame("side-chats-changed", { chatId: T }),
		frame("jobs-changed", { chatId: T }),
		frame("jobs-changed", { chatId: OTHER }),
		frame("jobs-changed", {}),
		frame("learning-changed", { title: "leak" }),
		frame("chats-changed", {}),
		frame("activity-changed", {}),
		frame("plugins-changed", { communityEnabled: true }),
		frame("plugin-message", { pluginId: "p", topic: "t", data: 1 }),
		frame("sources-changed", {}),
		frame("subscriptions-changed", {}),
		frame("turn-started", "garbage"),
		": comment with secrets\n\n",
		"event: turn-started\ndata: {not json\n\n",
	].join("");
	const EXPECTED = [
		": ping\n\n",
		frame("turn-started", { chatId: T }),
		frame("turn-settled", { chatId: T }),
		frame("record-changed", { chatId: T }),
		frame("compaction-changed", { chatId: T, running: true }),
		frame("side-chats-changed", { chatId: T }),
		frame("jobs-changed", { chatId: T }),
		frame("jobs-changed", {}),
		frame("learning-changed", {}),
	].join("");

	const streamOf = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } });

	for (const size of [1, 3, 7, 64, 100000]) {
		it(`filters across ${size}-byte chunk boundaries`, async () => {
			const bytes = new TextEncoder().encode(SOURCE);
			const chunks: Uint8Array[] = [];
			for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.slice(i, i + size));
			const { run } = fixture((call) => (call.url.endsWith("/api/events") ? new Response(streamOf(chunks), { headers: { "content-type": "text/event-stream" } }) : undefined));
			const res = await run({ method: "GET", path: "/api/events" });
			assert.equal(res.status, 200);
			assert.equal(res.contentType, "text/event-stream");
			assert.equal(await text(res), EXPECTED);
		});
	}

	it("handles CRLF framing", async () => {
		const crlf = SOURCE.replace(/\n/g, "\r\n");
		const { run } = fixture((call) => (call.url.endsWith("/api/events") ? new Response(crlf, { headers: { "content-type": "text/event-stream" } }) : undefined));
		assert.equal(await text(await run({ method: "GET", path: "/api/events" })), EXPECTED);
	});

	it("errors the stream when a frame never terminates", async () => {
		const { run } = fixture((call) => (call.url.endsWith("/api/events") ? new Response("data: " + "x".repeat(100 * 1024)) : undefined));
		const res = await run({ method: "GET", path: "/api/events" });
		await assert.rejects(text(res), /too large/);
	});
});

describe("dictation routes", () => {
	const CONFIG = encodeURIComponent(JSON.stringify({ engine: "custom", language: "en", customBaseUrl: "http://stt.test/v1", customModel: "whisper", groqModel: "whisper-large-v3-turbo" }));
	const upload = (engine = "custom", extra: Partial<Omit<ReqMessage, "type" | "id">> = {}): Omit<ReqMessage, "type" | "id"> => ({
		method: "POST", path: `/api/stt/transcribe/${engine}`, headers: { "content-type": "application/octet-stream", "x-dictation-config": CONFIG }, ...extra,
	});
	const streamOf = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); } });
	const settings = {
		version: 1,
		general: { name: "private" },
		dictation: { engine: "custom", language: "en", customBaseUrl: "http://stt.test/v1", customModel: "whisper", groqModel: "whisper-large-v3", secret: "x" },
		models: { strong: { model: { provider: "p", id: "m1", baseUrl: "http://internal" }, thinkingLevel: "high", cacheRetention: "long" }, cheap: { model: { provider: "q", id: "z" } } },
		graph: { enabled: false, rendering: false, extractionChunkTokens: 900 },
		customProvider: { baseUrl: "http://internal" },
		agent: { workerRequestConcurrency: 3 },
	};

	it("projects settings to the fields the phone readers use", async () => {
		const { run } = fixture((call) => (call.url.endsWith("/api/settings") ? Response.json({ settings, dictationEngine: "custom", fileAccessError: "boom" }) : undefined));
		const res = await run({ method: "GET", path: "/api/settings" });
		assert.equal(res.status, 200);
		assert.deepEqual(await json(res), {
			settings: {
				version: 1,
				dictation: { engine: "custom", language: "en", customBaseUrl: "http://stt.test/v1", customModel: "whisper", groqModel: "whisper-large-v3" },
				models: { strong: { model: { provider: "p", id: "m1" }, thinkingLevel: "high" } },
				graph: { enabled: false, extractionChunkTokens: 900 },
			},
			dictationEngine: "custom",
		});
	});

	it("keeps first-boot and unconfirmed engine states distinct", async () => {
		const first = fixture(() => Response.json({ settings: null, dictationEngine: null }));
		assert.deepEqual(await json(await first.run({ method: "GET", path: "/api/settings" })), { settings: null, dictationEngine: null });
		const unknown = fixture(() => Response.json({ settings: { version: 1 }, dictationEngine: "bogus" }));
		assert.deepEqual(await json(await unknown.run({ method: "GET", path: "/api/settings" })), { settings: { version: 1 } });
		const invalid = fixture(() => Response.json({ settings: {} }));
		assert.deepEqual(await json(await invalid.run({ method: "GET", path: "/api/settings" })), { settings: {} });
	});

	it("filters keys to the two dictation providers and reduces them to presence", async () => {
		const keys = [
			{ id: "OPENAI_API_KEY", present: true, masked: "...abcd", source: "file" },
			{ id: "GROQ_API_KEY", present: false },
			{ id: "OPENROUTER_API_KEY", present: true },
			{ id: "DEEPGRAM_API_KEY", present: true },
		];
		const { run } = fixture((call) => (call.url.endsWith("/api/keys") ? Response.json({ keys, providers: [{ id: "x" }] }) : undefined));
		assert.deepEqual(await json(await run({ method: "GET", path: "/api/keys" })), { keys: [{ id: "OPENAI_API_KEY", present: true }, { id: "GROQ_API_KEY", present: false }] });
	});

	it("projects the local model state", async () => {
		const { run } = fixture((call) => (call.url.endsWith("/api/stt/local") ? Response.json({ model: { state: "ready", id: "p", label: "Parakeet", path: "/home/x", progress: 1 } }) : undefined));
		assert.deepEqual(await json(await run({ method: "GET", path: "/api/stt/local" })), { model: { state: "ready" } });
	});

	it("passes the Deepgram token and its failure status through", async () => {
		const ok = fixture((call) => (call.url.endsWith("/api/stt/token") ? Response.json({ token: "jwt", extra: 1 }) : undefined));
		assert.deepEqual(await json(await ok.run({ method: "GET", path: "/api/stt/token" })), { token: "jwt" });
		const keyless = fixture(() => Response.json({ message: "No DEEPGRAM_API_KEY", detail: "x" }, { status: 503 }));
		const res = await keyless.run({ method: "GET", path: "/api/stt/token" });
		assert.equal(res.status, 503);
		assert.deepEqual(await json(res), { message: "No DEEPGRAM_API_KEY" });
	});

	it("streams a large recording to the app with duplex and the saved-settings header", async () => {
		const chunks = [new Uint8Array(16384).fill(1), new Uint8Array(16384).fill(2)];
		let received = 0;
		const { run, calls } = fixture(async (call) => {
			if (!call.url.includes("/api/stt/transcribe/")) return undefined;
			received = (await new Response(call.body as unknown as ReadableStream<Uint8Array>).arrayBuffer()).byteLength;
			return Response.json({ text: "hello", usage: 1 });
		});
		const res = await run(upload(), new AbortController().signal, streamOf(chunks));
		assert.equal(res.status, 200);
		assert.deepEqual(await json(res), { text: "hello" });
		const call = calls.find((c) => c.url.includes("/api/stt/"))!;
		assert.equal(call.url, `${ORIGIN}/api/stt/transcribe/custom`);
		assert.equal(call.method, "POST");
		assert.equal(call.duplex, "half");
		assert.equal(call.redirect, "manual");
		assert.equal(call.headers["x-learnharness-desktop"], SECRET);
		assert.equal(call.headers["content-type"], "application/octet-stream");
		assert.equal(call.headers["x-dictation-config"], CONFIG);
		assert.equal(received, 32768);
	});

	it("sends an inline body as a stream", async () => {
		let received: number[] = [];
		const { run, calls } = fixture(async (call) => {
			if (!call.url.includes("/api/stt/transcribe/")) return undefined;
			received = [...new Uint8Array(await new Response(call.body as unknown as ReadableStream<Uint8Array>).arrayBuffer())];
			return Response.json({ text: "hi" });
		});
		const res = await run(upload("openai", { body: encodeB64u(new Uint8Array([1, 2, 3, 4])) }));
		assert.deepEqual(await json(res), { text: "hi" });
		assert.equal(calls.find((c) => c.url.includes("/api/stt/"))!.duplex, "half");
		assert.deepEqual(received, [1, 2, 3, 4]);
	});

	it("reduces transcription failures to their message and keeps the status", async () => {
		const { run } = fixture(() => Response.json({ message: "Dictation settings changed", error: "x", secret: "y" }, { status: 409 }));
		const res = await run(upload(), new AbortController().signal, streamOf([new Uint8Array(4)]));
		assert.equal(res.status, 409);
		assert.deepEqual(await json(res), { message: "Dictation settings changed" });
		const odd = fixture(() => Response.json({ other: 1 }));
		const bad = await odd.run(upload(), new AbortController().signal, streamOf([new Uint8Array(4)]));
		assert.equal(bad.status, 502);
	});

	it("reports an upload the app timed out on as 408", async () => {
		const { run } = fixture((call) => (call.url.includes("/api/stt/transcribe/") ? new Response(null, { status: 408 }) : undefined));
		const res = await run(upload(), new AbortController().signal, streamOf([new Uint8Array(4)]));
		assert.equal(res.status, 408);
	});

	const refused: [string, Omit<ReqMessage, "type" | "id">, ReadableStream<Uint8Array> | undefined][] = [
		["deepgram engine", upload("deepgram"), streamOf([new Uint8Array(2)])],
		["unknown engine", upload("whisperx"), streamOf([new Uint8Array(2)])],
		["local path", upload("local"), streamOf([new Uint8Array(2)])],
		["wrong content type", upload("custom", { headers: { "content-type": "application/json", "x-dictation-config": CONFIG } }), streamOf([new Uint8Array(2)])],
		["missing header", upload("custom", { headers: { "content-type": "application/octet-stream" } }), streamOf([new Uint8Array(2)])],
		["long header", upload("custom", { headers: { "content-type": "application/octet-stream", "x-dictation-config": "a".repeat(8193) } }), streamOf([new Uint8Array(2)])],
		["GET", { ...upload(), method: "GET" }, undefined],
		["PUT", { ...upload(), method: "PUT" }, streamOf([new Uint8Array(2)])],
		["query", upload("custom", { path: "/api/stt/transcribe/custom?x=1" }), streamOf([new Uint8Array(2)])],
		["no audio", upload(), undefined],
		["custom key", { method: "GET", path: "/api/stt/custom-key" }, undefined],
		["custom key write", { method: "PUT", path: "/api/stt/custom-key", body: body({ key: "k" }) }, undefined],
		["local model", { method: "POST", path: "/api/stt/local/model" }, undefined],
		["token POST", { method: "POST", path: "/api/stt/token" }, undefined],
		["dictation settings write", { method: "PUT", path: "/api/settings/dictation", body: body({ engine: "groq" }) }, undefined],
		["settings query", { method: "GET", path: "/api/settings?x=1" }, undefined],
		["key write", { method: "PUT", path: "/api/keys/OPENAI_API_KEY", body: body({ key: "k" }) }, undefined],
		["models refresh", { method: "POST", path: "/api/models" }, undefined],
		["streamed chat input", { method: "POST", path: "/api/chat" }, streamOf([new Uint8Array(2)])],
		["streamed chat for another chat", { method: "POST", path: "/api/chat" }, streamOf([utf8Encode(JSON.stringify(chatInput({ type: "text", text: "x" }, OTHER)))])],
		["streamed chat with images", { method: "POST", path: "/api/chat" }, streamOf([utf8Encode(JSON.stringify(chatInput({ type: "text", text: "x", images: [] })))])],
		["streamed steer for another chat", { method: "POST", path: `/api/chats/${OTHER}/steer` }, streamOf([utf8Encode(JSON.stringify({ input: { type: "steer", id: "s", text: "x" } }))])],
		["streamed tutor settings", { method: "PUT", path: `/api/chats/${T}/settings` }, streamOf([new Uint8Array(2)])],
		["streamed GET", { method: "GET", path: "/api/models" }, streamOf([new Uint8Array(2)])],
		["streamed stub", { method: "GET", path: "/api/themes" }, streamOf([new Uint8Array(2)])],
	];
	const chunked = (value: unknown) => {
		const bytes = utf8Encode(JSON.stringify(value));
		const chunks: Uint8Array[] = [];
		for (let i = 0; i < bytes.length; i += 28 * 1024) chunks.push(bytes.slice(i, i + 28 * 1024));
		return streamOf(chunks);
	};

	it("forwards a long streamed chat message split inside multibyte characters", async () => {
		const { run, proxied } = fixture();
		const input = chatInput({ type: "text", text: "é€😀".repeat(20_000) });
		const res = await run({ method: "POST", path: "/api/chat", stream: true }, undefined, chunked(input));
		assert.equal(res.status, 200);
		assert.equal(proxied().length, 1);
		assert.deepEqual(JSON.parse(proxied()[0]!.body!), input);
	});

	it("413s a streamed chat message over 1 MB without sending it", async () => {
		const { run, proxied } = fixture();
		const res = await run({ method: "POST", path: "/api/chat", stream: true }, undefined, chunked(chatInput({ type: "text", text: "x".repeat(1024 * 1024) })));
		assert.equal(res.status, 413);
		assert.deepEqual(proxied(), []);
	});

	for (const [name, req, stream] of refused) {
		it(`refuses ${name} without sending anything to the app`, async () => {
			const { run, proxied } = fixture();
			const res = await run(req, new AbortController().signal, stream);
			assert.ok(res.status === 403 || res.status === 400, `status ${res.status}`);
			assert.deepEqual(proxied(), []);
		});
	}
});
