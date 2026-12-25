import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent, type Context, type StreamFunction } from "@earendil-works/pi-ai";
import { lazyStream } from "@earendil-works/pi-ai/api/lazy";
import { markModelFallback, type ModelFallback } from "../core/model-fallback.ts";
import { SEND_TO_USER_TOOL } from "../core/native-messages.ts";
import { QUESTION_TOOLS } from "../core/pending.ts";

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

async function* markedEvents(source: ReturnType<StreamFunction>, fallback: ModelFallback): AsyncGenerator<AssistantMessageEvent> {
	for await (const event of source) {
		markModelFallback(event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial, fallback);
		yield event;
	}
}

/**
 * Custom endpoints can report a provider refusal as an empty `stop`. Ask the
 * user's fallback model instead. Output is held until a reply starts, so a
 * refused attempt's thinking is never shown.
 */
export function withRefusalFallback(
	modelId: string,
	fallbackModel: () => string | undefined,
	stream: (id: string, ...args: Parameters<StreamFunction>) => ReturnType<StreamFunction>,
): StreamFunction {
	return (model, context, options) => {
		const fallback = fallbackModel();
		if (!fallback || fallback === modelId || deliveredBySendToUser(context.messages)) return stream(modelId, model, context, options);
		return lazyStream(model, async () => {
			const source = stream(modelId, model, context, options);
			const held: AssistantMessageEvent[] = [];
			const events = source[Symbol.asyncIterator]();
			for (;;) {
				const { value: event, done } = await events.next();
				if (done) break;
				if (event.type === "done" && event.reason === "stop" && hasNoReply(event.message) && !options?.signal?.aborted) {
					console.info(`[models] ${modelId} returned an empty reply, asking ${fallback}`);
					return markedEvents(stream(fallback, model, context, options), { from: modelId, to: fallback });
				}
				held.push(event);
				if (startsReply(event) || event.type === "done" || event.type === "error") break;
			}
			const output = createAssistantMessageEventStream();
			for (const event of held) output.push(event);
			void (async () => {
				for (let next = await events.next(); !next.done; next = await events.next()) output.push(next.value);
				output.end(await source.result());
			})();
			return output;
		});
	};
}
