import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent, type Context, type StreamFunction } from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { SEND_TO_USER_TOOL } from "../core/native-messages.ts";
import { QUESTION_TOOLS } from "../core/pending.ts";

/** Models whose safety classifiers often decline benign cryptography and math,
 *  with the models to ask next, in order. */
const REFUSAL_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
	"claude-opus-5-6": ["claude-opus-5-5", "claude-fable-5-2"],
	"claude-sonnet-5-6": ["claude-sonnet-5-5", "claude-fable-5-2"],
};

export function hasNoReply(message: AssistantMessage): boolean {
	return !message.content.some(
		(block) =>
			block.type === "toolCall" ||
			(block.type === "text" && block.text.trim().length > 0),
	);
}

/** Ending empty is correct once send_to_user delivered a reply to the learner's latest message or answer. */
export function deliveredBySendToUser(messages: Context["messages"]): boolean {
	const latestInput = messages.findLastIndex((message) => message.role === "user" || (message.role === "toolResult" && (QUESTION_TOOLS as readonly string[]).includes(message.toolName)));
	return messages.slice(latestInput + 1).some((message) => message.role === "toolResult" && message.toolName === SEND_TO_USER_TOOL && !message.isError);
}

function startsReply(event: AssistantMessageEvent): boolean {
	return event.type === "toolcall_start" || (event.type === "text_delta" && event.delta.trim().length > 0);
}

/**
 * Custom endpoints can report a provider refusal as an empty `stop`. Ask the
 * next fallback model instead, and stay on it for the rest of this engine's
 * run so later steps do not pay for the same refusal again. Output is held
 * until a reply starts, so a refused attempt's thinking is never shown.
 */
export function withRefusalFallback(
	modelId: string,
	isAvailable: (id: string) => boolean,
	stream: (id: string, ...args: Parameters<StreamFunction>) => ReturnType<StreamFunction>,
): StreamFunction {
	const chain = [modelId, ...(REFUSAL_FALLBACKS[modelId] ?? [])];
	let position = 0;
	return (model, context, options) => {
		const nextAfter = (index: number) => chain.findIndex((id, candidate) => candidate > index && isAvailable(id));
		let current = position;
		if (nextAfter(current) === -1 || deliveredBySendToUser(context.messages)) return stream(chain[current]!, model, context, options);
		const output = createAssistantMessageEventStream();
		void (async () => {
			for (;;) {
				const id = chain[current]!;
				const source = lazyStream(model, async () => stream(id, model, context, options));
				const next = nextAfter(current);
				let held: AssistantMessageEvent[] | undefined = next === -1 ? undefined : [];
				let refused = false;
				for await (const event of source) {
					if (held && event.type === "done" && event.reason === "stop" && hasNoReply(event.message) && !options?.signal?.aborted) {
						refused = true;
						break;
					}
					if (held && !startsReply(event) && event.type !== "done" && event.type !== "error") {
						held.push(event);
						continue;
					}
					for (const earlier of held ?? []) output.push(earlier);
					held = undefined;
					output.push(event);
				}
				if (!refused) {
					output.end(await source.result());
					return;
				}
				console.info(`[models] ${chain[current]} returned an empty reply, asking ${chain[next]}`);
				current = next;
				position = Math.max(position, next);
			}
		})();
		return output;
	};
}
