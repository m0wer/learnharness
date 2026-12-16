import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ChatInput } from "../src/core/input-events.ts";
import { buildAnswer, normalizeOptions } from "../src/core/question-core.ts";

const root = await mkdtemp(path.join(tmpdir(), "lh-tutor-flow-"));
process.env.LH_DATA_DIR = root;
process.env.LH_AUTH_FILE = path.join(root, "auth.json");
process.env.OPENROUTER_API_KEY = "fixture-only";
test.after(() => rm(root, { recursive: true, force: true }));

const { chatStore } = await import("../src/store/chats.ts");
const { createTutorAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { savedSessionMemory, querySavedSessions } = await import("../src/server/session-query/evidence.ts");
const { activeProblemOf, pendingQuestionOf } = await import("../src/core/native-messages.ts");
const { buildCompactionPrompt } = await import("../src/core/compaction.ts");
const { POST: extract } = await import("../app/api/graph/coverage/extract/route.ts");
const { POST: open } = await import("../app/api/chats/route.ts");
const { writeSettings } = await import("../src/store/settings.ts");
const { promptOverrides } = await import("../src/store/prompt-overrides.ts");

const faux = createFauxCore({});
const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
const chatId = chatStore.createChat("Tutor", "tutor").id;
const context = { chatId, chatStore };
chatStore.saveSettings(chatId, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
const question = "Which part of your analogy is essential?";
const problem = { statement: "How many ways can two objects be ordered?", mode: "recall", modelSolution: "Two possible orders, AB and BA." };

test("one conversation supports discussion, checks, practice, device handoff and a return to the original idea", async () => {
	writeSettings({ graph: { enabled: true, thresholdTokens: 500 } });
	const idea = "I suspect that every ordered choice involves a tradeoff.";
	const quiz = {
		question: "Which arrangement puts B before A?",
		options: [{ label: "AB" }, { label: "BA" }, { label: "Neither" }],
		correctAnswer: "BA",
		explanation: "B comes first in BA.",
	};
	const action = (name: string, input: Parameters<typeof fauxToolCall>[1], id: string) =>
		fauxAssistantMessage([fauxToolCall(name, input, { id })], { stopReason: "toolUse" });
	faux.setResponses([
		fauxAssistantMessage([fauxText("What would make a choice costless?")]),
		action("ask_user_question", { question }, "check"),
		action("probe", quiz, "grade"),
		action("problem", problem, "practice"),
		action("conclude", { outcome: "solved", verdict: "Both orders accounted for.", rung: null, missClass: null, retest: false }, "end"),
		fauxAssistantMessage([fauxText("Would both orders be equally good?")]),
	]);
	const turn = async (input: ChatInput) => {
		const res = await handleChatInput(chatId, input, opts => createTutorAgent(context, { ...opts, engine }));
		if (!res.ok) assert.fail(await res.text());
		const running = runningTurn(chatId);
		if (running) await new Response(running.subscribe()).text();
		return chatStore.getChat(chatId)!.messages;
	};
	await turn({ type: "text", text: idea });
	assert.equal(pendingQuestionOf(await turn({ type: "text", text: "Help me test that analogy." }))?.toolCallId, "check");
	const checked = await turn({ type: "answer", toolCallId: "check", answer: {
		kind: "ask", questionText: question, dontKnow: false, answers: [], text: "Order matters.", answeredAt: new Date().toISOString(),
	} });
	assert.equal(pendingQuestionOf(checked)?.toolCallId, "grade");
	const answer = buildAnswer({
		id: "grade", kind: "quiz", question: quiz.question, mode: "single-select", options: normalizeOptions(quiz.options),
		correctIndices: [1], explanation: quiz.explanation, createdAt: new Date().toISOString(),
	}, { values: ["BA"] });
	const posed = await turn({ type: "answer", toolCallId: "grade", answer });
	assert.equal(activeProblemOf(posed)?.toolCallId, "practice");
	const resumed = await open(new Request("http://localhost/api/chats", { method: "POST", body: JSON.stringify({ kind: "tutor" }) }));
	assert.equal((await resumed.json()).id, chatId);
	const evidence = await querySavedSessions("SELECT s.kind,e.kind,e.text,e.reveal_text FROM sessions s JOIN events e USING(session_id) ORDER BY message_index,part_index");
	assert.deepEqual(evidence.rows[0], ["tutor", "learner_text", idea, null]);
	assert.deepEqual(evidence.rows.at(-1), ["tutor", "problem", problem.statement, null]);
	const closed = await turn({ type: "thinking", problemCallId: "practice", text: "Two. Either one can come first." });
	assert.equal(activeProblemOf(closed), null);
	assert.match(JSON.stringify(closed.at(-1)), /equally good/);
	const refusal = await extract(new Request("http://localhost/api/graph/coverage/extract", { method: "POST", body: JSON.stringify({ chatId }) }));
	assert.equal(refusal.status, 400);
	assert.equal(chatStore.getChat(chatId)?.extractions, undefined);
});

test("tutor respects recall and memory preferences and only admits one pending exercise", async () => {
	const options = { chatId, engine, sessionMemory: savedSessionMemory };
	const tutor = createTutorAgent(context, { ...options, toolToggles: { explain: true, query_sessions: false } });
	const names = tutor.state.tools.map(tool => tool.name);
	for (const name of ["recall", "problem", "conclude", "ask_user_question"]) assert.ok(names.includes(name));
	for (const name of ["probe", "probe_done", "plan_init", "query_sessions", "grep_sessions"]) assert.ok(!names.includes(name));
	assert.match(tutor.state.systemPrompt, /Think together/);
	assert.doesNotMatch(tutor.state.systemPrompt, /query_sessions/);
	const enabled = createTutorAgent(context, options);
	assert.match(enabled.state.systemPrompt, /query_sessions/);
	const tools = Object.fromEntries(enabled.state.tools.map(tool => [tool.name, tool]));
	assert.equal((await tools.ask_user_question!.execute("ask", { question })).isError, undefined);
	assert.ok((await tools.problem!.execute("blocked", problem)).isError);
});

test("compaction keeps tentative ideas and open threads distinct from the lesson plan", () => {
	const prompt = buildCompactionPrompt({ spanText: "A tentative claim", planTreeText: null, kind: "tutor" });
	assert.match(prompt, /Ideas and open threads/);
	assert.doesNotMatch(prompt, /plan dependency tree/);
});

test("tutor honors its own and shared overrides independently of teaching", () => {
	promptOverrides.writeOverride("tutor/00-tutor.md", "Personal instructions");
	promptOverrides.writeOverride("shared/30-learner-files.md", "Shared file preferences");
	promptOverrides.writeOverride("system-prompt.md", "Teaching base only");
	const promptSwitches = { "tutor/00-tutor.md": true, "shared/30-learner-files.md": true, "system-prompt.md": true };
	const { systemPrompt } = createTutorAgent(context, { engine, promptSwitches }).state;
	assert.match(systemPrompt, /^Personal instructions/);
	assert.match(systemPrompt, /Shared file preferences/);
	assert.doesNotMatch(systemPrompt, /Teaching base only|Think together/);
});
