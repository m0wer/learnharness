import { z } from "zod";
import { emit } from "../core/events.ts";
import { LearningError } from "../core/learning.ts";
import type { PluginTransportHost } from "./plugin-transport.ts";

const ticketId = z.uuid();
const current = { id: z.uuid(), version: z.number().int().nonnegative() };
const content = { question: z.string().trim().min(1).max(2000), answer: z.string().trim().min(1).max(8000) };
const card = z.strictObject(content);
const operation = z.discriminatedUnion("op", [
	z.strictObject({ op: z.literal("next") }),
	z.strictObject({ op: z.literal("reveal"), ticketId }),
	z.strictObject({ op: z.literal("rate"), ticketId, requestId: z.uuid(), rating: z.number().int().min(1).max(4) }),
	z.strictObject({ op: z.literal("edit"), ...current, ...content }),
	z.strictObject({ op: z.literal("suspend"), ...current, suspended: z.boolean() }),
	z.strictObject({ op: z.literal("delete"), ...current }),
]);

export function parseCardOperation(input: unknown) {
	const result = operation.safeParse(input);
	if (!result.success) throw new LearningError(400, "Invalid card action or fields.");
	return result.data;
}

export function tutorCards(host: Pick<PluginTransportHost, "list" | "call">) {
	if (!host.list().some(p => p.id === "flashcards" && p.origin === "core" && p.enabled && p.status === "active")) return null;
	return {
		list: () => host.call("flashcards", "tutor-list", {}),
		async add(question: string, answer: string, messageId?: string) {
			const fields = card.parse({ question, answer });
			const result = await host.call("flashcards", "tutor-add", { ...fields, messageId });
			emit("learning-changed", {});
			return result;
		},
		async apply({ op, ...fields }: z.infer<typeof operation>) {
			const result = await host.call("flashcards", `tutor-${op}`, fields);
			if (op !== "next" && op !== "reveal") emit("learning-changed", {});
			return result;
		},
	};
}
