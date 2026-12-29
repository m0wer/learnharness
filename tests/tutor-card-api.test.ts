import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { learningTools } from "../src/agent/tools/learning.ts";
import type { PluginInfo } from "../src/core/plugins.ts";
import { parseCardOperation, tutorCards } from "../src/server/tutor-cards.ts";

const active: PluginInfo = { id: "flashcards", origin: "core", status: "active", enabled: true, revision: "1" };

test("only active core Flashcards contributes card creation", async () => {
	const calls: unknown[][] = [];
	const host = (info: PluginInfo) => ({
		list: () => [info],
		call: async (...args: unknown[]) => { calls.push(args); return { created: true }; },
	});
	for (const patch of [{ enabled: false }, { origin: "community" }, { id: "other" }, { status: "error" }] as const) {
		assert.equal(tutorCards(host({ ...active, ...patch })), null);
	}
	const ctx = { read: () => ({ items: [], references: [] }), change: () => { throw Error("unexpected list change"); } };
	assert.equal(learningTools(ctx).card_save, undefined);
	const cards = tutorCards(host(active))!;
	const tools = learningTools({ ...ctx, saveCard: (q, a) => cards.add(q, a, "source") });
	await tools.card_save!.execute("1", { question: " What is a prime? ", answer: "An integer greater than one with exactly two positive divisors." });
	assert.deepEqual(calls, [["flashcards", "tutor-add", {
		question: "What is a prime?", answer: "An integer greater than one with exactly two positive divisors.", messageId: "source",
	}]]);
	await cards.apply(parseCardOperation({ op: "next" }));
	assert.deepEqual(calls[1], ["flashcards", "tutor-next", {}]);
});

test("card actions reject arbitrary operations, stale shapes and out-of-range grades", () => {
	const rate = { op: "rate", ticketId: randomUUID(), requestId: randomUUID(), rating: 3 };
	assert.deepEqual(parseCardOperation(rate), rate);
	for (const action of [
		{ op: "tutor-list" }, { op: "create-deck" }, { op: "next", cueIds: [] },
		{ ...rate, rating: 0 }, { ...rate, rating: 5 }, { ...rate, rating: 1.5 }, { ...rate, requestId: "" },
		{ op: "edit", id: randomUUID(), version: 1, question: " ", answer: "A" },
		{ op: "suspend", id: randomUUID(), suspended: true }, { op: "delete", id: randomUUID(), version: -1 },
	]) assert.throws(() => parseCardOperation(action), /Invalid card action/);
});
