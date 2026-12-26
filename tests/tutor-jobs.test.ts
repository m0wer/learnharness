import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { createFauxCore } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { buildSubagentSteer, type JobRecord, type SteerMessage } from "../src/core/contracts.ts";
import type { JobStore } from "../src/core/ports.ts";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-tutor-jobs-"));
process.env.LH_DATA_DIR = path.join(directory, "data");
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");
const { stores } = await import("../src/server/stores.ts");
const { jobTools } = await import("../src/agent/tools/jobs.ts");
const { practiceTools } = await import("../src/agent/tools/practice.ts");
const { tutorAwaitedJobTools } = await import("../src/agent/tutor-jobs.ts");
const { createTutorAgent, createPracticeAgent } = await import("../src/agent/teacher-agent.ts");
const { toolTimeoutMs } = await import("../src/agent/tool-execute.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { deliverJobResult, discardChatDeliveries, registerLiveAgent, unregisterLiveAgent } = await import("../src/server/jobs.ts");

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const input = { question: "What changed in the spec?" };
const pdfInput = { path: path.join(import.meta.dirname, "fixtures", "sample-3page.pdf"), question: "Summarize page one." };
const fast = { pollMs: 5 };
const chats: string[] = [];
const originalTimeout = toolTimeoutMs.current;

function fakeStore() {
	const jobs: JobRecord[] = [];
	const store = {
		findJobByToolCallId: (chatId: string, toolCallId: string) => jobs.find((job) => job.chatId === chatId && job.toolCallId === toolCallId) ?? null,
		createJob: (create: Pick<JobRecord, "kind" | "chatId" | "toolCallId" | "input">) => {
			const job = { ...create, id: `job_${jobs.length + 1}`, status: "running", activity: "", createdAt: "", updatedAt: "" } as JobRecord;
			jobs.push(job);
			return job;
		},
		getJob: (id: string) => jobs.find((job) => job.id === id) ?? null,
	} as unknown as JobStore;
	return { jobs, store, finish: (status: "done" | "error" = "done") => { for (const job of jobs) job.status = status; } };
}

type JobContext = Parameters<typeof jobTools>[0];
const tutorBase = (context: JobContext): Record<string, AgentTool<any>> => ({
	...practiceTools({ chatId: "chat_fake", chatStore: { getChat: () => null }, jobs: context }),
	visual: jobTools(context).visual!,
});

function awaited(fixture = fakeStore()) {
	const context = { chatId: "chat_fake", jobStore: fixture.store, spawn: () => undefined };
	const base = tutorBase(context);
	return { ...fixture, base, tools: tutorAwaitedJobTools(base, context, fast) };
}

const textOf = (result: { content: Array<{ type: string; text?: string }> }) => result.content[0]!.text!;
const pending = (promise: Promise<unknown>) => Promise.race([promise.then(() => false), delay(60).then(() => true)]);

afterEach(() => {
	toolTimeoutMs.current = originalTimeout;
	for (const id of chats.splice(0)) {
		unregisterLiveAgent(id); endTurn(id); discardChatDeliveries(id);
		stores.jobStore.deleteJobsForChat(id); stores.chatStore.deleteChat(id);
	}
});
after(() => fs.rmSync(directory, { recursive: true, force: true }));

for (const [name, args] of [["research", input], ["pdf", pdfInput], ["visual", { brief: "A right triangle with legs 3 and 4." }]] as const) {
	test(`${name}: stays pending while the job runs and resolves once it finishes`, async () => {
		const { tools, finish } = awaited();
		const call = tools[name]!.execute!(`call-${name}`, args);
		assert.equal(await pending(call), true);
		finish();
		const result = await call;
		assert.match(textOf(result as never), name === "visual" ? /^Done\. The next message says whether the figure was made/ : /^Done\. The brief is delivered as the next message/);
	});

	test(`${name}: a failed job also resolves the wait`, async () => {
		const { tools, finish } = awaited();
		const call = tools[name]!.execute!(`call-${name}`, args);
		await delay(20);
		finish("error");
		assert.match(textOf((await call) as never), /^Done\./);
	});

	test(`${name}: abort returns the dispatch text unchanged`, async () => {
		const { tools, base } = awaited();
		const controller = new AbortController();
		const call = tools[name]!.execute!(`call-${name}`, args, controller.signal);
		await delay(20);
		controller.abort();
		const result = await call;
		assert.match(textOf(result as never), /^Dispatched \(job job_1\)\. This call is fire-and-forget/);
		const direct = await base[name]!.execute!(`call-${name}`, args);
		assert.equal(textOf(result as never), textOf(direct as never));
	});

	test(`${name}: the cap returns the dispatch text unchanged`, async () => {
		const fixture = fakeStore();
		const context = { chatId: "chat_fake", jobStore: fixture.store, spawn: () => undefined };
		const base = tutorBase(context);
		const tools = tutorAwaitedJobTools(base, context, { pollMs: 5, capMs: 40 });
		const result = await tools[name]!.execute!(`call-${name}`, args);
		assert.match(textOf(result as never), /^Dispatched \(job job_1\)\./);
	});

	test(`${name}: the wait outlives the per-call tool timeout`, async () => {
		toolTimeoutMs.current = 30;
		const { tools, finish } = awaited();
		const call = tools[name]!.execute!(`call-${name}`, args);
		await delay(150);
		finish();
		assert.match(textOf((await call) as never), /^Done\./);
	});

	test(`${name}: a replayed call whose job already exists returns the dispatch text`, async () => {
		const { tools, finish } = awaited();
		const first = tools[name]!.execute!(`call-${name}`, args);
		await delay(20);
		finish();
		await first;
		const again = await tools[name]!.execute!(`call-${name}`, args);
		assert.match(textOf(again as never), /^Dispatched \(job job_1\)\./);
	});
}

test("error and non-dispatch results pass through unchanged", async () => {
	const fixture = fakeStore();
	const context = { chatId: "chat_fake", jobStore: fixture.store, spawn: () => undefined };
	const errored = { content: [{ type: "text", text: "boom" }], details: null, isError: true };
	const plain = { content: [{ type: "text", text: "something else" }], details: null };
	const stub = (result: unknown): AgentTool<any> => ({ name: "x", label: "x", description: "d", parameters: {} as never, execute: async () => result as never });
	const tools = tutorAwaitedJobTools({ research: stub(errored), pdf: stub(plain) }, context, fast);
	assert.equal(await tools.research!.execute!("a", {}), errored);
	assert.equal(await tools.pdf!.execute!("b", {}), plain);
});

test("without a job context the registry is returned as is", () => {
	const base = practiceTools({ chatId: "c", chatStore: { getChat: () => null } });
	assert.equal(tutorAwaitedJobTools(base, undefined), base);
});

test("only research, pdf and visual change; practice and teacher job tools keep their descriptions and execute", () => {
	const fixture = fakeStore();
	const context = { chatId: "chat_fake", jobStore: fixture.store, spawn: () => undefined };
	const base = tutorBase(context);
	const tools = tutorAwaitedJobTools(base, context, fast);
	for (const name of Object.keys(base).filter((key) => !["research", "pdf", "visual"].includes(key))) assert.equal(tools[name], base[name]);
	for (const name of ["research", "pdf", "visual"] as const) {
		assert.notEqual(tools[name]!.description, base[name]!.description);
		assert.match(tools[name]!.description, /WAITS until/);
		assert.equal(tools[name]!.parameters, base[name]!.parameters);
	}
	const teacher = jobTools(context);
	assert.match(teacher.research!.description, /fire-and-forget/);
	assert.match(teacher.pdf!.description, /fire-and-forget/);
	assert.match(base.research!.description, /fire-and-forget/);
});

test("createTutorAgent waits for jobs; createPracticeAgent keeps the fire-and-forget tools", () => {
	const fixture = fakeStore();
	const jobs = { chatId: "chat_fake", jobStore: fixture.store, spawn: () => undefined };
	const faux = createFauxCore({});
	const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
	const context = { chatId: "chat_fake", chatStore: { getChat: () => null }, jobs };
	const description = (agent: { state: { tools: Array<{ name: string; description: string }> } }, name: string) =>
		agent.state.tools.find((tool) => tool.name === name)!.description;
	const tutor = createTutorAgent(context, { engine });
	const practice = createPracticeAgent(context, { engine });
	for (const name of ["research", "pdf"]) {
		assert.match(description(tutor, name), /WAITS until/);
		assert.match(description(practice, name), /fire-and-forget/);
	}
	assert.match(description(tutor, "visual"), /WAITS until/);
	assert.equal(practice.state.tools.some((tool) => tool.name === "visual"), false);
	assert.match(tutor.state.systemPrompt, /## Figures/);
	assert.doesNotMatch(practice.state.systemPrompt, /## Figures/);
});

test("the brief reaches the same live run: steer is handed to the agent before the tool result returns", async () => {
	const owner = stores.chatStore.createChat("Tutor wait fixture");
	chats.push(owner.id);
	assert(beginTurn(owner.id));
	const handed: SteerMessage[] = [];
	registerLiveAgent(owner.id, { steer: (marker: SteerMessage) => handed.push(marker) } as unknown as Parameters<typeof registerLiveAgent>[1]);
	const context = {
		chatId: owner.id,
		jobStore: stores.jobStore,
		spawn: (job: JobRecord) => {
			setTimeout(() => {
				const result = { brief: "Full brief", sources: [] };
				const done = stores.jobStore.updateJob(job.id, { status: "done", result, activity: "finished", delivery: { kind: "result", status: "pending" } })!;
				void deliverJobResult(buildSubagentSteer(done, result));
			}, 40);
		},
	};
	const tools = tutorAwaitedJobTools(practiceTools({ chatId: owner.id, chatStore: stores.chatStore, jobs: context }), context, fast);
	const result = await tools.research!.execute!("live-call", input);
	assert.match(textOf(result as never), /^Done\./);
	assert.equal(handed.length, 1);
	assert.match(JSON.stringify(handed[0]), /Full brief/);
});
