/** data/learning.json: the learning queue and references. A file this version
 *  cannot read is an error, never an empty list, so it is never overwritten. */

import fs from "node:fs";
import { LEARNING_FILE } from "../../config.ts";
import { emptyLearningRecord, type LearningRecord } from "../core/learning.ts";
import type { LearningStore } from "../core/ports.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

const isEntry = (value: unknown) => {
	const entry = value as Record<string, unknown> | null;
	return !!entry && typeof entry === "object" && typeof entry.id === "string" && typeof entry.title === "string" && Number.isSafeInteger(entry.rev);
};

function readLearning(): LearningRecord {
	let raw: string;
	try {
		raw = fs.readFileSync(/* turbopackIgnore: true */ LEARNING_FILE, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyLearningRecord();
		throw error;
	}
	const record = JSON.parse(raw) as LearningRecord;
	if (record?.version !== 1) throw new Error("learning.json was written by a newer version");
	if (!Array.isArray(record.items) || !Array.isArray(record.references) || !record.items.every(isEntry) || !record.references.every((entry) => isEntry(entry) && Array.isArray(entry.keys))) throw new Error("learning.json is damaged");
	return record;
}

export const learningStore: LearningStore = {
	readLearning,
	writeLearning: (record) => writeFileAtomicSync(LEARNING_FILE, JSON.stringify(record, null, "\t")),
};
