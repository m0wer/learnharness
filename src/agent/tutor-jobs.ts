import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { JobToolContext } from "./tools/jobs.ts";

// finishJob updates the status and queues the steer in the same tick, so once the
// job leaves "running" the brief is injected at this run's next turn boundary.

const AWAITED_TOOLS = ["research", "pdf"] as const;
const DISPATCH_PREFIX = "Dispatched (job ";
const DONE_TEXT =
	"Done. The brief is delivered as the next message; answer from it and cite it. " +
	"If you do not see it, say in one short line that it is still arriving and stop.";

const DESCRIPTIONS: Record<(typeof AWAITED_TOOLS)[number], string> = {
	research:
		"Run a background web-research agent: fact verification, current data, or niche specifics you are not certain about. " +
		"The call WAITS until the research brief is ready (it can take a minute or more); the brief then arrives as the next " +
		"message in this same turn. Do not answer before it: answer once, from the brief, and cite its sources. " +
		"NEVER use it for things you know cold, internal reasoning, or math.",
	pdf:
		"Run a background sub-agent that READS a learner-provided PDF on your behalf (triage, targeted extraction, visual page " +
		"reading for equations and diagrams) and returns a brief with page citations. Use it when the learner gives you a PDF path " +
		"and you need its CONTENT. The call WAITS until the brief is ready (it can take a minute or more); the brief then arrives " +
		"as the next message in this same turn. Do not answer before it: answer once, from the brief, citing its pages. " +
		"For quick looks at plain text or image files, use the read tool directly instead. " +
		"Local PDF paths follow File access settings; use ls to discover allowed folders.",
};

export interface AwaitedJobOptions {
	pollMs?: number;
	capMs?: number;
}

const POLL_MS = 250;
const CAP_MS = 15 * 60_000;

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

export function tutorAwaitedJobTools(
	tools: Record<string, AgentTool<any>>,
	jobs: JobToolContext | undefined,
	{ pollMs = POLL_MS, capMs = CAP_MS }: AwaitedJobOptions = {},
): Record<string, AgentTool<any>> {
	if (!jobs) return tools;
	const wrapped = { ...tools };
	for (const name of AWAITED_TOOLS) {
		const tool = tools[name];
		if (!tool) continue;
		wrapped[name] = {
			...tool,
			description: DESCRIPTIONS[name],
			execute: async (toolCallId, input, signal, onUpdate) => {
				const replay = !!jobs.jobStore.findJobByToolCallId(jobs.chatId, toolCallId);
				const result = await tool.execute(toolCallId, input, signal, onUpdate);
				const first = result.content[0];
				if (replay || result.isError || first?.type !== "text" || !first.text.startsWith(DISPATCH_PREFIX)) return result;
				const job = jobs.jobStore.findJobByToolCallId(jobs.chatId, toolCallId);
				if (!job) return result;
				const deadline = Date.now() + capMs;
				while (jobs.jobStore.getJob(job.id)?.status === "running") {
					if (signal?.aborted || Date.now() >= deadline) return result;
					await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal);
				}
				if (signal?.aborted) return result;
				return { content: [{ type: "text", text: DONE_TEXT }], details: result.details };
			},
		};
	}
	return wrapped;
}
