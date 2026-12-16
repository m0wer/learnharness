/** A model changed while the server runs must reach the very next model request. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-custom-switch-"));
const originalEnv = process.env;
const originalFetch = globalThis.fetch;
process.env = { ...(originalEnv.NODE_TEST_CONTEXT ? { NODE_TEST_CONTEXT: originalEnv.NODE_TEST_CONTEXT } : {}), ...(originalEnv.NODE_OPTIONS ? { NODE_OPTIONS: originalEnv.NODE_OPTIONS } : {}), NODE_ENV: "test", HOME: scratch, LH_DATA_DIR: scratch, LH_AUTH_FILE: path.join(scratch, "auth.json"), LH_IGNORE_ENV_KEYS: "1" };
fs.writeFileSync(path.join(scratch, "auth.json"), "{}");
const { writeSettings } = await import("../src/store/settings.ts");
await import("../src/server/keys.ts");
const { authorizeFixture } = await import("./helpers/custom-provider-auth.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");

const wireModels: unknown[] = [];
globalThis.fetch = async (_url, init) => {
	wireModels.push(JSON.parse(String(init?.body)).model);
	return new Response(`data: ${JSON.stringify({ id: "fake", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};
after(() => { process.env = originalEnv; globalThis.fetch = originalFetch; fs.rmSync(scratch, { recursive: true, force: true }); });

const slot = (id: string) => ({ model: { provider: "custom", id }, thinkingLevel: "off" as const });
function configure(strong: string) {
	const customProvider = authorizeFixture({ baseUrl: "http://custom.test/v1", authMode: "keyless", models: [{ id: "m", context: 128000, maxTokens: 4000 }, { id: "m2", context: 128000, maxTokens: 4000 }] });
	writeSettings({ version: 1, models: { strong: slot(strong), cheap: slot(strong), vision: slot(strong) }, customProvider, graph: { enabled: false } });
}
async function turn(chatId: string, text: string) {
	const before = wireModels.length;
	const response = await handleChatInput(chatId, { type: "text", text });
	assert.equal(response.status, 200, await response.clone().text());
	const handle = runningTurn(chatId);
	if (handle) await new Response(handle.subscribe()).text();
	return wireModels.slice(before);
}

for (const kind of ["tutor", "teach"] as const) {
	test(`${kind} chat: a model picked on the chat reaches the next request`, async () => {
		configure("m");
		const chat = chatStore.createChat(`switch ${kind}`, kind === "tutor" ? "tutor" : undefined);
		assert.equal((await turn(chat.id, "first"))[0], "m");
		chatStore.saveSettings(chat.id, { model: { provider: "custom", id: "m2" } });
		assert.equal((await turn(chat.id, "second"))[0], "m2");
		assert.equal((await turn(chat.id, "third"))[0], "m2");
	});
	test(`${kind} chat: a changed strong slot reaches the next request`, async () => {
		configure("m");
		const chat = chatStore.createChat(`slot ${kind}`, kind === "tutor" ? "tutor" : undefined);
		assert.equal((await turn(chat.id, "first"))[0], "m");
		configure("m2");
		assert.equal((await turn(chat.id, "second"))[0], "m2");
	});
}
