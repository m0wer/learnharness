/** The learning record's only read-modify-write path. Each change is one
 *  synchronous step, so the desktop, the phone and the Tutor cannot interleave. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyLearningChange, captureSources, learningView, sharedSources, type LearningActor, type LearningChange, type LearningView } from "../core/learning.ts";
import { emit } from "../core/events.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { stores } from "./stores.ts";

export function changeLearning(change: LearningChange, by: LearningActor, messageId?: string) {
	const before = stores.learningStore.readLearning();
	const { record, entry, existed } = applyLearningChange(before, change, { by, at: new Date().toISOString(), home: os.homedir(), messageId });
	if (record !== before) {
		stores.learningStore.writeLearning(record);
		emit("learning-changed", {});
	}
	return { entry, existed };
}

/** Collect what a Tutor conversation shared. Safe to repeat. */
export function captureReferences(messages: readonly LhMessage[]): void {
	const home = os.homedir();
	const exists = (file: string) => fs.existsSync(/* turbopackIgnore: true */ file.startsWith("~/") ? path.join(/* turbopackIgnore: true */ home, file.slice(2)) : file);
	const before = stores.learningStore.readLearning();
	const captured = captureSources(before, sharedSources(messages, home, exists));
	if (captured === before && before.capturedAt) return;
	stores.learningStore.writeLearning({ ...captured, capturedAt: before.capturedAt ?? new Date().toISOString() });
	emit("learning-changed", {});
}

/** The first read brings over references from the conversation so far. */
export function readLearningView(): LearningView {
	if (!stores.learningStore.readLearning().capturedAt) {
		const tutor = stores.chatStore.listChats().find((chat) => chat.kind === "tutor");
		const record = tutor && stores.chatStore.getChat(tutor.id);
		if (record) captureReferences(record.messages);
	}
	return learningView(stores.learningStore.readLearning());
}
