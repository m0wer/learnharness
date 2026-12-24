/** An empty reply from a custom endpoint is retried on a model that refuses less. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { normalizeContext, type Message } from "@earendil-works/pi-ai";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-refusal-fallback-"));
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
process.env = { ...(originalEnv.NODE_TEST_CONTEXT ? { NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT } : {}), ...(originalEnv.NODE_OPTIONS ? { NODE_OPTIONS: originalEnv.NODE_OPTIONS } : {}), NODE_ENV: "test", HOME: scratch, LH_DATA_DIR: scratch, LH_AUTH_FILE: path.join(scratch, "auth.json"), LH_IGNORE_ENV_KEYS: "1" };
fs.writeFileSync(path.join(scratch, "auth.json"), "{}");
const { writeSettings } = await import("../src/store/settings.ts");
await import("../src/server/keys.ts");
const { authorizeFixture } = await import("./helpers/custom-provider-auth.ts");
const { piEngineForSpec } = await import("../src/agent/models.ts");
const { runResearcherAgent } = await import("../src/agent/subagents/researcher.ts");

type Delta = Record<string, unknown>;
const THINKING_ONLY: Delta = { reasoning_content: "SECRETTHOUGHT" };
let wire: string[] = [];
let refusing: Set<string>;
let reply: (model: string) => Delta;
let failWith: number | undefined;
globalThis.fetch = async (_url, init) => {
	const model = JSON.parse(String(init?.body)).model as string;
	wire.push(model);
	if (failWith) return Response.json({ error: { message: "bad request" } }, { status: failWith });
	const delta = refusing.has(model) ? THINKING_ONLY : reply(model);
	const finish = delta.tool_calls ? "tool_calls" : "stop";
	return new Response(`data: ${JSON.stringify({ id: "fake", model, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};
after(() => { process.env = originalEnv; globalThis.fetch = originalFetch; fs.rmSync(scratch, { recursive: true, force: true }); });

function configure(ids: string[]) {
	const models = ids.map((id) => ({ id, context: 128000, maxTokens: 4000 }));
	writeSettings({ version: 1, customProvider: authorizeFixture({ baseUrl: "http://custom.test/v1", authMode: "keyless", models }) });
}
beforeEach(() => {
	wire = [];
	refusing = new Set();
	reply = (model) => ({ content: `from ${model}` });
	failWith = undefined;
	configure(["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-fable-5-2", "m"]);
});

const user: Message = { role: "user", content: "hi", timestamp: 1 };
async function ask(engine: ReturnType<typeof piEngineForSpec>, messages: Message[] = [user]) {
	const stream = await engine.streamFn(engine.model, normalizeContext({ messages }), {});
	const events: string[] = [];
	for await (const event of stream) events.push(JSON.stringify(event));
	return { message: await stream.result(), events };
}
const engineFor = (id: string) => piEngineForSpec({ provider: "custom", id });

test("a model that answers is asked once", async () => {
	const { message } = await ask(engineFor("claude-opus-5-6"));
	assert.equal(message.model, "claude-opus-5-6");
	assert.deepEqual(wire, ["claude-opus-5-6"]);
});

test("a refusal goes to the 5.5 version, hides the refused thinking, and stays there for the run", async () => {
	refusing.add("claude-sonnet-5-6");
	const engine = engineFor("claude-sonnet-5-6");
	const { message, events } = await ask(engine);
	assert.equal(message.model, "claude-sonnet-5-5");
	assert.match(JSON.stringify(message.content), /from claude-sonnet-5-5/);
	assert.doesNotMatch(events.join(), /SECRETTHOUGHT/);
	assert.equal(events.filter((event) => event.startsWith('{"type":"start"')).length, 1);
	await ask(engine);
	assert.deepEqual(wire, ["claude-sonnet-5-6", "claude-sonnet-5-5", "claude-sonnet-5-5"]);
	await ask(engineFor("claude-sonnet-5-6"));
	assert.equal(wire[3], "claude-sonnet-5-6", "a new run tries the chosen model first");
});

test("Fable is the last resort, and a refusal by every model stays empty", async () => {
	refusing = new Set(["claude-opus-5-6", "claude-opus-5-5"]);
	assert.equal((await ask(engineFor("claude-opus-5-6"))).message.model, "claude-fable-5-2");
	refusing.add("claude-fable-5-2");
	wire = [];
	const { message } = await ask(engineFor("claude-opus-5-6"));
	assert.equal(message.stopReason, "stop");
	assert.deepEqual(wire, ["claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2"]);
});

test("models the endpoint does not list are skipped", async () => {
	configure(["claude-opus-5-6", "claude-fable-5-2"]);
	refusing.add("claude-opus-5-6");
	await ask(engineFor("claude-opus-5-6"));
	assert.deepEqual(wire, ["claude-opus-5-6", "claude-fable-5-2"]);
});

test("tool calls, errors and other models are left alone", async () => {
	reply = () => ({ tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "web_search", arguments: "{}" } }] });
	assert.equal((await ask(engineFor("claude-opus-5-6"))).message.stopReason, "toolUse");
	refusing.add("m");
	assert.equal((await ask(engineFor("m"))).message.stopReason, "stop");
	assert.deepEqual(wire, ["claude-opus-5-6", "m"]);
	wire = [];
	failWith = 400;
	assert.equal((await ask(engineFor("claude-opus-5-6"))).message.stopReason, "error");
	assert.deepEqual([...new Set(wire)], ["claude-opus-5-6"]);
});

test("ending empty after send_to_user delivered the reply is not a refusal", async () => {
	refusing.add("claude-opus-5-6");
	const delivered: Message = { role: "toolResult", toolCallId: "send-1", toolName: "send_to_user", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 };
	await ask(engineFor("claude-opus-5-6"), [user, delivered]);
	assert.deepEqual(wire, ["claude-opus-5-6"]);
});

test("a research brief survives a refusal", async () => {
	refusing.add("claude-sonnet-5-6");
	assert.equal(await runResearcherAgent("Research question: q", { engine: engineFor("claude-sonnet-5-6") }), "from claude-sonnet-5-5");
});
