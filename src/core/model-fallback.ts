import type { AssistantMessage } from "@earendil-works/pi-ai";

const DIAGNOSTIC = "lh-model-fallback";

/** The chosen model gave no reply, so the user's fallback model answered. */
export interface ModelFallback {
	from: string;
	to: string;
}

export function markModelFallback(message: AssistantMessage, { from, to }: ModelFallback): void {
	if (modelFallbackOf(message)) return;
	message.diagnostics = [...(message.diagnostics ?? []), { type: DIAGNOSTIC, timestamp: Date.now(), details: { from, to } }];
}

export function modelFallbackOf(message: AssistantMessage): ModelFallback | undefined {
	const details = Array.isArray(message.diagnostics) ? message.diagnostics.find((entry) => entry?.type === DIAGNOSTIC)?.details : undefined;
	return typeof details?.from === "string" && typeof details.to === "string" ? { from: details.from, to: details.to } : undefined;
}
