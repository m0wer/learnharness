import { DICTATION_ENGINES, isDictationEngineId } from "../../core/dictation.ts";
import { ChatInputError, parseChatInput, parseDismissInput, parseUserSteerInput } from "../../core/input-events.ts";
import { LearningError, parseLearningChange } from "../../core/learning.ts";
import { parseCardOperation } from "../tutor-cards.ts";
import { parseSideAskInput, parseSideOpenInput, SideChatInputError } from "../../core/side-chat.ts";
import { BUILTIN_THEMES } from "../../core/themes.ts";
import { decodeB64u, MAX_REQUEST_BODY_BYTES, utf8Decode, type ReqMessage } from "../../remote/protocol.ts";
import { receiveUpload, uploadStatus, type UploadOptions, type UploadResult } from "./uploads.ts";

export type RemoteResponse = {
	status: number;
	contentType: string | null;
	body: ReadableStream<Uint8Array> | null;
};

export type ExecuteOptions = {
	signal: AbortSignal;
	origin: string;
	secret: string;
	fetchImpl?: typeof fetch;
	body?: ReadableStream<Uint8Array>;
	uploads?: UploadOptions;
};

export type RemoteExecutor = (request: ReqMessage, options: ExecuteOptions) => Promise<RemoteResponse>;

const DESKTOP_HEADER = "x-learnharness-desktop";
const MAX_PROJECTED_BYTES = 32 * 1024 * 1024;
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_STREAMED_TEXT_BYTES = 1024 * 1024;
const STREAMED_TEXT_PATH = /^\/api\/(?:chat|chats\/[A-Za-z0-9_-]+\/steer)$/;
const TUTOR_CACHE_MS = 3000;
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const ACCEPT = new Set(["application/json", "text/event-stream", "*/*"]);
const EVENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ATTACHMENT_KEYS = ["images", "attachments", "files", "filePaths", "path", "paths", "model", "tools", "toolToggles", "settings"];
const CHAT_INPUT_TYPES = new Set(["text", "thinking", "answer", "continue", "retry", "retry-question", "next", "plugin-question-answer", "plugin-problem-submission"]);
const DISMISS_INPUT_TYPES = new Set(["dismiss", "dismiss-problem", "dismiss-plugin-question"]);
const DENIED_ROOTS = new Set([
	"activity", "antigravity", "chat", "chats", "claude-code", "custom-provider", "events", "graph", "jobs", "keys", "learning", "models",
	"phone", "plugin-catalog", "plugins", "remote", "search", "settings", "stt", "subscriptions", "themes",
]);
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const MODEL_FIELD_MAX = 256;
const MODEL_ENTRY_KEYS = ["id", "name", "provider", "input", "supportedLevels", "cost", "contextWindow"];
const SLOT_NAMES = ["strong", "cheap", "vision"];
const RECORD_KEYS = [
	"id", "title", "kind", "createdAt", "updatedAt", "messages", "settings", "turns", "pricing", "turnInFlight", "turnError", "compacting",
	"pluginQuestionAvailability", "pluginProblemAvailability",
];
const SUMMARY_KEYS = ["id", "title", "createdAt", "updatedAt", "kind", "messageCount", "phase", "pendingQuestion", "pendingProblem", "settings", "busy", "compacting"];

class Reply extends Error {
	status: number;
	json: unknown;
	constructor(status: number, json: unknown) {
		super(String(status));
		this.status = status;
		this.json = json;
	}
}

const refuse = () => new Reply(403, { error: "Not available on the phone." });
const notFound = () => new Reply(404, { error: "Not found." });
const badRequest = (message: string) => new Reply(400, { error: message });

type Shape = { type: "raw" } | { type: "json"; project: (value: unknown) => unknown } | { type: "events"; chatId: string };
type Audio = { config: string; body: ReadableStream<Uint8Array> };
type Plan =
	| { kind: "reply"; status: number; json: unknown }
	| { kind: "upload"; run: () => Promise<UploadResult> }
	| { kind: "proxy"; method: string; target: string; body?: string; audio?: Audio; sse?: boolean; shape: Shape };

const RAW: Shape = { type: "raw" };

const STUBS: Record<string, unknown> = {
	themes: { themes: BUILTIN_THEMES },
	plugins: { plugins: [], directory: "", conflicts: [], communityEnabled: false, catalogUninstallableIds: [] },
	subscriptions: {
		chatgpt: { available: false, pending: false, allowBackgroundUse: false, activeId: null, accounts: [], error: null },
		native: [],
	},
};

const DICTATION_CONFIG_MAX = 8192;
const DICTATION_SECTION_KEYS = ["engine", "language", "customBaseUrl", "customModel", "groqModel"];
const PHONE_KEY_IDS = new Set(["OPENAI_API_KEY", "GROQ_API_KEY"]);
const BATCH_ENGINES = new Set<string>(DICTATION_ENGINES.map((engine) => engine.id).filter((id) => id !== "deepgram"));

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pick(value: unknown, keys: readonly string[]): Record<string, unknown> {
	const source = isObject(value) ? value : {};
	return Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
}

function parseTarget(path: unknown, origin: string): { segments: string[]; query: string } | null {
	if (typeof path !== "string" || !path.startsWith("/api/") || /[#\\%\u0000-\u0020\u007f]/.test(path)) return null;
	const mark = path.indexOf("?");
	const rawPath = mark < 0 ? path : path.slice(0, mark);
	const query = mark < 0 ? "" : path.slice(mark + 1);
	if (!/^[A-Za-z0-9_=&-]*$/.test(query)) return null;
	let url: URL;
	try {
		url = new URL(path, origin);
	} catch {
		return null;
	}
	if (url.origin !== new URL(origin).origin || url.pathname !== rawPath) return null;
	const segments = rawPath.slice(1).split("/");
	return segments.every((segment) => SEGMENT.test(segment)) ? { segments, query } : null;
}

function jsonBody(text: string | undefined): unknown {
	if (text === undefined) throw badRequest("A JSON body is required.");
	try {
		return JSON.parse(text);
	} catch {
		throw badRequest("The body is not valid JSON.");
	}
}

type TextRequest = ReqMessage & { streamedText?: string };

function bodyText(request: TextRequest): string | undefined {
	if (request.streamedText !== undefined) return request.streamedText;
	if (request.body === undefined) return undefined;
	try {
		const bytes = decodeB64u(request.body);
		if (bytes.length > MAX_REQUEST_BODY_BYTES) throw badRequest("The body is too large.");
		return utf8Decode(bytes);
	} catch (error) {
		if (error instanceof Reply) throw error;
		throw badRequest("The body is not valid.");
	}
}

function noBody(request: ReqMessage): void {
	if (request.body !== undefined && request.body !== "") throw badRequest("This request takes no body.");
}

function rejectAttachments(value: Record<string, unknown>): void {
	if (ATTACHMENT_KEYS.some((key) => key in value)) throw refuse();
}

function validated<T>(parse: () => T): T {
	try {
		return parse();
	} catch (error) {
		if (error instanceof ChatInputError || error instanceof SideChatInputError || error instanceof LearningError) throw badRequest(error.message);
		throw error;
	}
}

function upstreamTarget(segments: string[], query = ""): string {
	return `/${segments.join("/")}${query ? `?${query}` : ""}`;
}

const tutorCaches = new WeakMap<typeof fetch, Map<string, { at: number; id: Promise<string | null> }>>();

type Ctx = { origin: string; secret: string; signal: AbortSignal; fetchImpl: typeof fetch; body?: ReadableStream<Uint8Array> };

function upstream(ctx: Ctx, method: string, target: string, extra: { body?: string; audio?: Audio; accept?: string; lastEventId?: string } = {}): Promise<Response> {
	const headers: Record<string, string> = { [DESKTOP_HEADER]: ctx.secret };
	if (extra.body !== undefined) headers["content-type"] = "application/json";
	if (extra.audio) {
		headers["content-type"] = "application/octet-stream";
		headers["x-dictation-config"] = extra.audio.config;
	}
	if (extra.accept) headers.accept = extra.accept;
	if (extra.lastEventId) headers["last-event-id"] = extra.lastEventId;
	const init: RequestInit & { duplex?: "half" } = { method, headers, body: extra.audio?.body ?? extra.body, redirect: "manual", signal: ctx.signal };
	if (extra.audio) init.duplex = "half";
	return ctx.fetchImpl(ctx.origin + target, init);
}

async function lookupTutor(ctx: Ctx): Promise<string | null> {
	try {
		const response = await upstream(ctx, "GET", "/api/chats", { accept: "application/json" });
		if (!response.ok) {
			await response.body?.cancel();
			return null;
		}
		const list = (await response.json()) as { chats?: unknown };
		const tutor = Array.isArray(list.chats) ? list.chats.find((chat) => isObject(chat) && chat.kind === "tutor") : undefined;
		return isObject(tutor) && typeof tutor.id === "string" && ID.test(tutor.id) ? tutor.id : null;
	} catch {
		ctx.signal.throwIfAborted();
		return null;
	}
}

function tutorId(ctx: Ctx): Promise<string | null> {
	let byOrigin = tutorCaches.get(ctx.fetchImpl);
	if (!byOrigin) tutorCaches.set(ctx.fetchImpl, (byOrigin = new Map()));
	const cached = byOrigin.get(ctx.origin);
	if (cached && Date.now() - cached.at < TUTOR_CACHE_MS) return cached.id;
	const entry = { at: Date.now(), id: lookupTutor(ctx) };
	byOrigin.set(ctx.origin, entry);
	void entry.id.then((id) => {
		if (id === null && byOrigin.get(ctx.origin) === entry) byOrigin.delete(ctx.origin);
	}, () => {
		if (byOrigin.get(ctx.origin) === entry) byOrigin.delete(ctx.origin);
	});
	return entry.id;
}

function forgetTutor(ctx: Ctx): void {
	tutorCaches.get(ctx.fetchImpl)?.delete(ctx.origin);
}

function project(keys: readonly string[]): Shape {
	return { type: "json", project: (value) => pick(value, keys) };
}

const createdChat: Shape = {
	type: "json",
	project: (value) => {
		const chat = pick(value, ["id", "title"]);
		if (typeof chat.id !== "string" || !ID.test(chat.id) || typeof chat.title !== "string") throw new Reply(502, { error: "Unexpected reply from the app." });
		return chat;
	},
};

const modelCatalogShape: Shape = {
	type: "json",
	project: (value) => {
		const source = isObject(value) ? value : {};
		const models = Array.isArray(source.models) ? source.models.filter((model) => isObject(model) && typeof model.id === "string" && typeof model.provider === "string") : [];
		const slots = isObject(source.slots) ? source.slots : {};
		const providers = Array.isArray(source.providers) ? source.providers.filter((provider) => isObject(provider) && typeof provider.id === "string") : [];
		return {
			models: models.map((model) => pick(model, MODEL_ENTRY_KEYS)),
			slots: Object.fromEntries(SLOT_NAMES.map((name) => {
				const slot = slots[name];
				return [name, isObject(slot) && isObject(slot.model) ? { model: pick(slot.model, ["provider", "id"]) } : null];
			})),
			providers: providers.map((provider) => ({ id: provider.id, keyPresent: provider.keyPresent === true })),
			...(source.antigravityDiscoveryNeeded === true ? { antigravityDiscoveryNeeded: true } : {}),
		};
	},
};

function sectionOf(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
	return isObject(value) ? pick(value, keys) : undefined;
}

function strongSlot(models: unknown): Record<string, unknown> | undefined {
	const slot = isObject(models) && isObject(models.strong) ? models.strong : undefined;
	if (!slot) return undefined;
	const model = sectionOf(slot.model, ["provider", "id"]);
	return { ...pick(slot, ["thinkingLevel"]), ...(model ? { model } : {}) };
}

const settingsShape: Shape = {
	type: "json",
	project: (value) => {
		const source = isObject(value) ? value : {};
		const saved = isObject(source.settings) ? source.settings : null;
		const dictationEngine = source.dictationEngine;
		const engine = dictationEngine === null || isDictationEngineId(dictationEngine) ? { dictationEngine } : {};
		if (!saved) return { settings: null, ...engine };
		const dictation = sectionOf(saved.dictation, DICTATION_SECTION_KEYS);
		const strong = strongSlot(saved.models);
		const graph = sectionOf(saved.graph, ["enabled", "extractionChunkTokens"]);
		return {
			settings: {
				...pick(saved, ["version"]),
				...(dictation ? { dictation } : {}),
				...(strong ? { models: { strong } } : {}),
				...(graph ? { graph } : {}),
			},
			...engine,
		};
	},
};

const keysShape: Shape = {
	type: "json",
	project: (value) => {
		const keys = isObject(value) && Array.isArray(value.keys) ? value.keys : [];
		return {
			keys: keys
				.filter((key) => isObject(key) && typeof key.id === "string" && PHONE_KEY_IDS.has(key.id))
				.map((key) => ({ id: (key as Record<string, unknown>).id, present: (key as Record<string, unknown>).present === true })),
		};
	},
};

const sttLocalShape: Shape = {
	type: "json",
	project: (value) => ({ model: sectionOf(isObject(value) ? value.model : undefined, ["state"]) ?? {} }),
};

const sttTokenShape = project(["token", "message"]);

const transcriptShape: Shape = {
	type: "json",
	project: (value) => {
		const reply = pick(value, ["text"]);
		if (typeof reply.text !== "string") throw new Reply(502, { error: "Unexpected reply from the app." });
		return reply;
	},
};

function audioBody(ctx: Ctx, request: ReqMessage): ReadableStream<Uint8Array> {
	if (ctx.body) return ctx.body;
	if (request.body === undefined || request.body === "") throw badRequest("Audio is required.");
	let bytes: Uint8Array;
	try {
		bytes = decodeB64u(request.body);
	} catch {
		throw badRequest("The body is not valid.");
	}
	return new Response(bytes as Uint8Array<ArrayBuffer>).body!;
}

function planStt(ctx: Ctx, request: ReqMessage, segments: string[], query: string): Plan {
	const [, , name, engine] = segments;
	if (query) throw refuse();
	if (request.method === "GET" && segments.length === 3 && name === "local") return proxy("GET", "/api/stt/local", sttLocalShape);
	if (request.method === "GET" && segments.length === 3 && name === "token") return proxy("GET", "/api/stt/token", sttTokenShape);
	if (request.method !== "POST" || segments.length !== 4 || name !== "transcribe" || !BATCH_ENGINES.has(engine!)) throw refuse();
	const config = request.headers?.["x-dictation-config"];
	if (request.headers?.["content-type"] !== "application/octet-stream" || !config || config.length > DICTATION_CONFIG_MAX) throw badRequest("Unexpected recording request.");
	return { kind: "proxy", method: "POST", target: `/api/stt/transcribe/${engine}`, audio: { config, body: audioBody(ctx, request) }, shape: transcriptShape };
}

function modelString(value: unknown): string {
	if (typeof value !== "string" || value.length === 0 || value.length > MODEL_FIELD_MAX) throw badRequest("Unexpected body.");
	return value;
}

function tutorSettingsBody(request: ReqMessage): { model: { provider: string; id: string }; thinkingLevel?: string } {
	const body = jsonBody(bodyText(request));
	if (!isObject(body) || Object.keys(body).some((key) => key !== "model" && key !== "thinkingLevel") || !isObject(body.model)) throw badRequest("Unexpected body.");
	const { model } = body;
	if (Object.keys(model).length !== 2) throw badRequest("Unexpected body.");
	const picked = { provider: modelString(model.provider), id: modelString(model.id) };
	if (body.thinkingLevel === undefined) return { model: picked };
	if (typeof body.thinkingLevel !== "string" || !THINKING_LEVELS.has(body.thinkingLevel)) throw badRequest("Unexpected thinking level.");
	return { model: picked, thinkingLevel: body.thinkingLevel };
}

function chatListShape(): Shape {
	return {
		type: "json",
		project: (value) => {
			const chats = isObject(value) && Array.isArray(value.chats) ? value.chats : [];
			const tutor = chats.find((chat) => isObject(chat) && chat.kind === "tutor");
			return { chats: tutor === undefined ? [] : [pick(tutor, SUMMARY_KEYS)] };
		},
	};
}

function activityShape(chatId: string): Shape {
	return {
		type: "json",
		project: (value) => {
			const jobs = isObject(value) && Array.isArray(value.jobs) ? value.jobs : [];
			return { jobs: jobs.filter((job) => isObject(job) && job.chatId === chatId), pluginWorkers: [], extractions: [], graphRevision: 0 };
		},
	};
}

function proxy(method: string, target: string, shape: Shape = RAW, extra: { body?: unknown; sse?: boolean } = {}): Plan {
	return { kind: "proxy", method, target, shape, ...(extra.body !== undefined ? { body: JSON.stringify(extra.body) } : {}), ...(extra.sse ? { sse: true } : {}) };
}

function chatInputBody(request: TextRequest, chatId: string): { chatId: string; input: unknown } {
	const body = jsonBody(bodyText(request));
	if (!isObject(body) || Object.keys(body).some((key) => key !== "chatId" && key !== "input")) throw badRequest("Unexpected body.");
	if (body.chatId !== chatId) throw refuse();
	if (!isObject(body.input)) throw badRequest("input must be an object.");
	const type = body.input.type;
	if (typeof type !== "string" || !CHAT_INPUT_TYPES.has(type)) throw refuse();
	rejectAttachments(body.input);
	if (isObject(body.input.answer)) rejectAttachments(body.input.answer);
	return { chatId, input: validated(() => parseChatInput(body.input)) };
}

function inputOnlyBody(request: TextRequest, types: Set<string>, parse: (input: unknown) => unknown): { input: unknown } {
	const body = jsonBody(bodyText(request));
	if (!isObject(body) || Object.keys(body).some((key) => key !== "input") || !isObject(body.input)) throw badRequest("Unexpected body.");
	if (typeof body.input.type !== "string" || !types.has(body.input.type)) throw refuse();
	rejectAttachments(body.input);
	if (isObject(body.input.answer)) rejectAttachments(body.input.answer);
	return { input: validated(() => parse(body.input)) };
}

function artifactUiBody(request: ReqMessage): { input: { messageId: string; inverted: boolean } } {
	const body = jsonBody(bodyText(request));
	const input = isObject(body) ? body.input : undefined;
	if (!isObject(body) || Object.keys(body).length !== 1 || !isObject(input) || Object.keys(input).length !== 2) throw badRequest("Unexpected body.");
	if (typeof input.messageId !== "string" || !input.messageId || input.messageId.length > 256 || typeof input.inverted !== "boolean") throw badRequest("Unexpected body.");
	return { input: { messageId: input.messageId, inverted: input.inverted } };
}

async function planChat(ctx: Ctx, request: TextRequest, segments: string[], query: string): Promise<Plan> {
	const { method } = request;
	if (segments.length === 2) {
		if (query) throw refuse();
		if (method === "GET") return proxy("GET", "/api/chats", chatListShape());
		if (method !== "POST") throw refuse();
		const body = bodyText(request);
		if (body !== undefined) {
			const parsed = jsonBody(body);
			if (isObject(parsed) && parsed.kind !== undefined && parsed.kind !== "tutor") throw refuse();
		}
		return proxy("POST", "/api/chats", createdChat, { body: { kind: "tutor" } });
	}
	const id = segments[2]!;
	const tutor = await tutorId(ctx);
	if (tutor === null || id !== tutor) throw refuse();
	const rest = segments.slice(3);
	const target = (suffix = "") => upstreamTarget(segments, suffix);
	if (rest.length === 0) {
		if (method !== "GET") throw refuse();
		if (query === "") return proxy("GET", target(), project(RECORD_KEYS));
		if (query === "view=stats") return proxy("GET", target("view=stats"), project(["turns", "pricing"]));
		throw refuse();
	}
	if (query) throw refuse();
	const [name, a, b] = rest;
	if (rest.length === 1 && name === "settings" && method === "PUT") return proxy("PUT", target(), project(["settings"]), { body: tutorSettingsBody(request) });
	if (rest.length === 1 && name === "stream" && method === "GET") return proxy("GET", target(), RAW, { sse: true });
	if (rest.length === 2 && name === "images" && method === "GET" && HEX64.test(a!)) return proxy("GET", target());
	if (rest.length === 1 && method === "POST") {
		if (name === "steer") {
			return proxy("POST", target(), RAW, { body: inputOnlyBody(request, new Set(["steer"]), parseUserSteerInput) });
		}
		if (name === "dismiss") {
			return proxy("POST", target(), RAW, { body: inputOnlyBody(request, DISMISS_INPUT_TYPES, parseDismissInput) });
		}
		if (name === "artifact-ui") return proxy("POST", target(), RAW, { body: artifactUiBody(request) });
	}
	if (name === "side-chats") {
		if (rest.length === 1 && method === "GET") return proxy("GET", target());
		if (rest.length === 1 && method === "POST") {
			const ask = validated(() => parseSideAskInput(jsonBody(bodyText(request))));
			return proxy("POST", target(), RAW, { body: ask });
		}
		if (rest.length === 2 && ID.test(a!) && method === "GET") return proxy("GET", target());
		if (rest.length === 2 && ID.test(a!) && method === "PUT") {
			const open = validated(() => parseSideOpenInput(jsonBody(bodyText(request))));
			return proxy("PATCH", target(), RAW, { body: { open } });
		}
		if (rest.length === 3 && ID.test(a!) && b === "stop" && method === "POST") {
			noBody(request);
			return proxy("POST", target());
		}
	}
	throw refuse();
}

function planPhone(ctx: Ctx, request: ReqMessage, segments: string[], query: string, uploads: UploadOptions | undefined): Plan {
	if (segments.length !== 3 || segments[2] !== "uploads") throw refuse();
	if (request.method === "GET" && !query) return { kind: "upload", run: () => uploadStatus(uploads) };
	if (request.method !== "POST") throw refuse();
	return { kind: "upload", run: () => receiveUpload(query, ctx.body, ctx.signal, uploads) };
}

async function plan(ctx: Ctx, request: TextRequest, uploads?: UploadOptions): Promise<Plan> {
	const parsed = parseTarget(request.path, ctx.origin);
	if (!parsed) throw notFound();
	const { segments, query } = parsed;
	const { method } = request;
	const root = segments[1]!;
	if (!DENIED_ROOTS.has(root)) throw notFound();
	if (root in STUBS || root === "models" || root === "settings" || root === "keys") {
		if (method !== "GET" || segments.length !== 2 || query) throw refuse();
		if (root === "models") return proxy("GET", "/api/models", modelCatalogShape);
		if (root === "settings") return proxy("GET", "/api/settings", settingsShape);
		if (root === "keys") return proxy("GET", "/api/keys", keysShape);
		return { kind: "reply", status: 200, json: STUBS[root] };
	}
	if (root === "phone") return planPhone(ctx, request, segments, query, uploads);
	if (root === "stt") return planStt(ctx, request, segments, query);
	if (root === "chats") return planChat(ctx, request, segments, query);
	if (root === "chat") {
		if (segments.length !== 2 || query || method !== "POST") throw refuse();
		const tutor = await tutorId(ctx);
		if (tutor === null) throw refuse();
		return proxy("POST", "/api/chat", RAW, { body: chatInputBody(request, tutor) });
	}
	const tutor = await tutorId(ctx);
	if (tutor === null) throw refuse();
	if (root === "learning" && segments.length === 3 && segments[2] === "cards" && !query) {
		if (method === "GET") return proxy("GET", "/api/learning/cards");
		if (method === "POST") return proxy("POST", "/api/learning/cards", RAW, { body: validated(() => parseCardOperation(jsonBody(bodyText(request)))) });
	}
	if (root === "learning" && segments.length === 2 && !query) {
		if (method === "GET") return proxy("GET", "/api/learning");
		if (method === "POST") return proxy("POST", "/api/learning", RAW, { body: validated(() => parseLearningChange(jsonBody(bodyText(request)))) });
	}
	if (root === "jobs" && segments.length === 2 && method === "GET" && query === `chatId=${tutor}`) return proxy("GET", `/api/jobs?${query}`);
	if (root === "events" && segments.length === 2 && !query && method === "GET") {
		return { kind: "proxy", method: "GET", target: "/api/events", sse: true, shape: { type: "events", chatId: tutor } };
	}
	if (root === "activity" && !query) {
		if (segments.length === 2 && method === "GET") return proxy("GET", "/api/activity", activityShape(tutor));
		if (segments.length === 3 && segments[2] === "abort" && method === "POST") {
			const body = jsonBody(bodyText(request));
			if (!isObject(body) || Object.keys(body).length !== 2 || body.kind !== "turn" || body.id !== tutor) throw refuse();
			return proxy("POST", "/api/activity/abort", RAW, { body: { kind: "turn", id: tutor } });
		}
	}
	throw refuse();
}

function reply(status: number, json: unknown): RemoteResponse {
	return { status, contentType: "application/json", body: new Response(JSON.stringify(json)).body };
}

async function readBounded(body: ReadableStream<Uint8Array> | null, limit = MAX_PROJECTED_BYTES, tooLarge = new Reply(502, { error: "The reply from the app was too large." })): Promise<string> {
	if (!body) return "";
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > limit) {
			await reader.cancel();
			throw tooLarge;
		}
		chunks.push(value);
	}
	return utf8Decode(Buffer.concat(chunks));
}

async function projectJson(response: Response, shape: Extract<Shape, { type: "json" }>, errorKeys: readonly string[]): Promise<RemoteResponse> {
	const text = await readBounded(response.body);
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Reply(502, { error: "Unexpected reply from the app." });
	}
	if (!response.ok) return reply(response.status, pick(value, errorKeys));
	return reply(response.status, shape.project(value));
}

function eventFrame(chatId: string, frame: string): string | null {
	let name = "";
	const data: string[] = [];
	for (const line of frame.split("\n")) {
		if (line.startsWith("event:")) name = line.slice(6).trim();
		else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
	}
	let payload: unknown;
	try {
		payload = JSON.parse(data.join("\n"));
	} catch {
		return null;
	}
	if (!isObject(payload)) return null;
	let out: Record<string, unknown>;
	if (name === "turn-started" || name === "turn-settled" || name === "record-changed" || name === "side-chats-changed") {
		if (payload.chatId !== chatId) return null;
		out = { chatId };
	} else if (name === "learning-changed") {
		out = {};
	} else if (name === "compaction-changed") {
		if (payload.chatId !== chatId || typeof payload.running !== "boolean") return null;
		out = { chatId, running: payload.running };
	} else if (name === "jobs-changed") {
		if (payload.chatId !== undefined && payload.chatId !== chatId) return null;
		out = payload.chatId === undefined ? {} : { chatId };
	} else {
		return null;
	}
	return `event: ${name}\ndata: ${JSON.stringify(out)}\n\n`;
}

function filterEvents(body: ReadableStream<Uint8Array>, chatId: string): ReadableStream<Uint8Array> {
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let pending = "";
	return body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				pending += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, "\n");
				for (let end = pending.indexOf("\n\n"); end >= 0; end = pending.indexOf("\n\n")) {
					const frame = pending.slice(0, end);
					pending = pending.slice(end + 2);
					const out = frame === ": ping" ? ": ping\n\n" : frame.startsWith(":") ? null : eventFrame(chatId, frame);
					if (out) controller.enqueue(encoder.encode(out));
				}
				if (pending.length > MAX_FRAME_BYTES) controller.error(new Error("Event frame too large"));
			},
		}),
	);
}

async function withStreamedText(request: ReqMessage, body: ReadableStream<Uint8Array>): Promise<TextRequest> {
	const streamedText = await readBounded(body, MAX_STREAMED_TEXT_BYTES, new Reply(413, { error: "The message is too long. The limit is 1 MB." }));
	return { ...request, streamedText };
}

const defaultFetch: typeof fetch = (input, init) => fetch(input, init);

export const executeRemoteRequest: RemoteExecutor = async (request, options) => {
	const ctx: Ctx = { origin: options.origin, secret: options.secret, signal: options.signal, fetchImpl: options.fetchImpl ?? defaultFetch, body: options.body };
	const messageErrors = typeof request.path === "string" && request.path.startsWith("/api/stt/");
	try {
		const streamedText = options.body !== undefined && request.method === "POST" && STREAMED_TEXT_PATH.test(request.path);
		const chosen = await plan(ctx, streamedText ? await withStreamedText(request, options.body!) : request, options.uploads);
		if (chosen.kind === "upload") {
			const result = await chosen.run();
			return reply(result.status, result.json);
		}
		if (options.body && !streamedText && !(chosen.kind === "proxy" && chosen.audio)) {
			void options.body.cancel().catch(() => undefined);
			throw badRequest("This request takes no body.");
		}
		if (chosen.kind === "reply") return reply(chosen.status, chosen.json);
		const accept = request.headers?.accept;
		const lastEventId = request.headers?.["last-event-id"];
		const response = await upstream(ctx, chosen.method, chosen.target, {
			body: chosen.body,
			audio: chosen.audio,
			accept: accept !== undefined && ACCEPT.has(accept) ? accept : undefined,
			lastEventId: chosen.sse && lastEventId !== undefined && EVENT_ID.test(lastEventId) ? lastEventId : undefined,
		});
		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			return reply(502, { error: "Unexpected reply from the app." });
		}
		if (chosen.audio && response.status === 408) {
			await response.body?.cancel();
			throw new Reply(408, { error: "The upload took too long." });
		}
		if (chosen.target === "/api/chats" && chosen.method === "POST") forgetTutor(ctx);
		const contentType = response.headers.get("content-type");
		if (chosen.shape.type === "json") return await projectJson(response, chosen.shape, messageErrors ? ["message"] : ["error", "code"]);
		if (chosen.shape.type === "events") {
			if (!response.ok || !response.body) return reply(response.status, { error: "Events are unavailable." });
			return { status: response.status, contentType, body: filterEvents(response.body, chosen.shape.chatId) };
		}
		return { status: response.status, contentType, body: response.body };
	} catch (error) {
		if (error instanceof Reply) return reply(error.status, error.json);
		options.signal.throwIfAborted();
		return reply(502, { error: "The app could not be reached." });
	}
};
