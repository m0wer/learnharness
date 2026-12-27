/**
 * The Tutor's learning record: an ordered queue (topics, gaps, questions for
 * others) and the references shared along the way. Pure and browser-safe.
 * Every entry carries a revision, so an edit made against an older copy is
 * refused instead of overwriting a newer one.
 */

import type { LhMessage } from "./native-messages.ts";
import { failedOutputCallIds, userFacingTextOf } from "./native-messages.ts";
import { randomHex } from "./random-id.ts";

export const ITEM_KINDS = ["topic", "gap", "question"] as const;
export const ITEM_STATUSES = ["open", "parked", "done"] as const;
export const REFERENCE_KINDS = ["paper", "book", "video", "code", "article", "other"] as const;
export type LearningItemKind = (typeof ITEM_KINDS)[number];
export type LearningItemStatus = (typeof ITEM_STATUSES)[number];
export type ReferenceKind = (typeof REFERENCE_KINDS)[number];
export type LearningActor = "learner" | "tutor";

interface Entry {
	id: string;
	rev: number;
	title: string;
	/** The message this came from, for the way back to the exchange. */
	messageId?: string;
	addedBy: LearningActor;
	createdAt: string;
	updatedAt: string;
}

export interface LearningItem extends Entry {
	kind: LearningItemKind;
	status: LearningItemStatus;
	reason?: string;
}

export interface LearningReference extends Entry {
	kind: ReferenceKind;
	url?: string;
	/** Local file, "~/" form when it is under the home folder. */
	path?: string;
	note?: string;
	/** The learner read, watched or worked through it. Sharing proves nothing. */
	used: boolean;
}

/** `keys` are every address the reference was ever known by. A removed one
 *  keeps its keys, so the same old message cannot bring it back. */
export interface StoredReference extends LearningReference {
	keys: string[];
	removed?: true;
}

export interface LearningRecord {
	version: 1;
	/** Queue order is array order. */
	items: LearningItem[];
	references: StoredReference[];
	/** Set once the existing Tutor conversation was read for references. */
	capturedAt?: string;
}

export interface LearningView {
	items: LearningItem[];
	references: LearningReference[];
}

export const emptyLearningRecord = (): LearningRecord => ({ version: 1, items: [], references: [] });

export function learningView(record: LearningRecord): LearningView {
	return {
		items: record.items,
		references: record.references.filter((entry) => !entry.removed).map(({ keys: _keys, removed: _removed, ...entry }) => entry).reverse(),
	};
}

export class LearningError extends Error {
	readonly status: 400 | 404 | 409;
	constructor(status: 400 | 404 | 409, message: string) {
		super(message);
		this.name = "LearningError";
		this.status = status;
	}
}

export type LearningChange =
	| { op: "add_item"; kind: LearningItemKind; title: string; reason?: string; status?: LearningItemStatus; first?: boolean }
	| { op: "edit_item"; id: string; rev: number; kind?: LearningItemKind; title?: string; reason?: string; status?: LearningItemStatus }
	| { op: "move_item"; id: string; before: string | null }
	| { op: "remove_item"; id: string; rev: number }
	| { op: "add_reference"; url?: string; path?: string; title: string; kind?: ReferenceKind; note?: string; used?: boolean }
	| { op: "edit_reference"; id: string; rev: number; kind?: ReferenceKind; title?: string; note?: string; used?: boolean }
	| { op: "remove_reference"; id: string; rev: number };

const TITLE_MAX = 300;
const TEXT_MAX = 1000;
const ADDRESS_MAX = 2000;
const ITEMS_MAX = 1000;
const REFERENCES_MAX = 5000;

const bad = (message: string) => new LearningError(400, message);

type Field = (value: unknown, name: string) => unknown;
const text = (max: number, empty = false): Field => (value, name) => {
	if (typeof value !== "string") throw bad(`${name} must be text`);
	const clean = value.trim();
	if (!clean && !empty) throw bad(`${name} is empty`);
	if (clean.length > max) throw bad(`${name} is longer than ${max} characters`);
	return clean;
};
const oneOf = (values: readonly string[]): Field => (value, name) => {
	if (typeof value !== "string" || !values.includes(value)) throw bad(`${name} must be one of: ${values.join(", ")}`);
	return value;
};
const flag: Field = (value, name) => {
	if (typeof value !== "boolean") throw bad(`${name} must be true or false`);
	return value;
};
const id: Field = (value, name) => {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw bad(`${name} is not a valid id`);
	return value;
};
const rev: Field = (value, name) => {
	if (!Number.isSafeInteger(value) || (value as number) < 1) throw bad(`${name} must be the entry's current revision`);
	return value;
};

const ITEM_FIELDS = { kind: oneOf(ITEM_KINDS), title: text(TITLE_MAX), reason: text(TEXT_MAX, true), status: oneOf(ITEM_STATUSES) };
const REFERENCE_FIELDS = { kind: oneOf(REFERENCE_KINDS), title: text(TITLE_MAX), note: text(TEXT_MAX, true), used: flag };
const CHANGES: Record<LearningChange["op"], { required: Record<string, Field>; optional?: Record<string, Field> }> = {
	add_item: { required: { kind: ITEM_FIELDS.kind, title: ITEM_FIELDS.title }, optional: { reason: ITEM_FIELDS.reason, status: ITEM_FIELDS.status, first: flag } },
	edit_item: { required: { id, rev }, optional: ITEM_FIELDS },
	move_item: { required: { id, before: (value, name) => value === null ? null : id(value, name) } },
	remove_item: { required: { id, rev } },
	add_reference: { required: { title: REFERENCE_FIELDS.title }, optional: { ...REFERENCE_FIELDS, url: text(ADDRESS_MAX), path: text(ADDRESS_MAX) } },
	edit_reference: { required: { id, rev }, optional: REFERENCE_FIELDS },
	remove_reference: { required: { id, rev } },
};

/** The one validator for every writer: desktop, phone and Tutor. */
export function parseLearningChange(body: unknown): LearningChange {
	if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("Expected a change");
	const { op, ...fields } = body as Record<string, unknown>;
	if (typeof op !== "string" || !Object.hasOwn(CHANGES, op)) throw bad("Unknown change");
	const { required, optional = {} } = CHANGES[op as LearningChange["op"]];
	const out: Record<string, unknown> = { op };
	for (const name of Object.keys(fields)) if (!Object.hasOwn(required, name) && !Object.hasOwn(optional, name)) throw bad(`Unexpected field: ${name}`);
	for (const [name, check] of Object.entries(required)) out[name] = check(fields[name], name);
	for (const [name, check] of Object.entries(optional)) if (!(name in required) && fields[name] !== undefined) out[name] = check(fields[name], name);
	return out as LearningChange;
}

const sameTitle = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() || value;

function current<T extends { id: string; rev: number }>(entries: readonly T[], change: { id: string; rev?: number }): T {
	const entry = entries.find((candidate) => candidate.id === change.id);
	if (!entry) throw new LearningError(404, "That entry no longer exists.");
	if (change.rev !== undefined && change.rev !== entry.rev) throw new LearningError(409, "That entry changed in the meantime. Look at the current version and try again.");
	return entry;
}

function edited<T extends Entry>(entry: T, fields: Partial<T>, at: string): T {
	return { ...entry, ...fields, id: entry.id, rev: entry.rev + 1, updatedAt: at };
}

export interface ChangeContext {
	by: LearningActor;
	at: string;
	home: string;
	messageId?: string;
}

/** Apply one validated change. Returns the new record and the entry it touched. */
export function applyLearningChange(record: LearningRecord, change: LearningChange, context: ChangeContext): { record: LearningRecord; entry: LearningItem | LearningReference; existed?: true } {
	const { at, by, messageId } = context;
	const born = (prefix: string) => ({ id: `${prefix}_${randomHex(4)}`, rev: 1, addedBy: by, createdAt: at, updatedAt: at, ...(messageId ? { messageId } : {}) });
	const replace = <T extends { id: string }>(entries: T[], entry: T) => entries.map((candidate) => candidate.id === entry.id ? entry : candidate);
	switch (change.op) {
		case "add_item": {
			const same = record.items.find((item) => item.kind === change.kind && sameTitle(item.title) === sameTitle(change.title));
			if (same) return { record, entry: same, existed: true };
			if (record.items.length >= ITEMS_MAX) throw bad("The queue is full. Remove finished entries first.");
			const { op: _op, first, status = "open", ...fields } = change;
			const entry: LearningItem = { ...born("item"), ...fields, status };
			return { record: { ...record, items: first ? [entry, ...record.items] : [...record.items, entry] }, entry };
		}
		case "edit_item": {
			const { op: _op, id: _id, rev: _rev, ...fields } = change;
			const entry = edited(current(record.items, change), fields, at);
			return { record: { ...record, items: replace(record.items, entry) }, entry };
		}
		case "move_item": {
			const entry = current(record.items, change);
			if (change.before === entry.id) return { record, entry };
			const rest = record.items.filter((item) => item !== entry);
			const index = change.before === null ? rest.length : rest.findIndex((item) => item.id === change.before);
			if (index < 0) throw new LearningError(404, "That entry no longer exists.");
			return { record: { ...record, items: [...rest.slice(0, index), entry, ...rest.slice(index)] }, entry };
		}
		case "remove_item": {
			const entry = current(record.items, change);
			return { record: { ...record, items: record.items.filter((item) => item !== entry) }, entry };
		}
		case "add_reference": {
			const url = change.url === undefined ? undefined : webAddress(change.url) ?? undefined;
			if (change.url !== undefined && !url) throw bad("url must be a public http or https link");
			if (!url && !change.path) throw bad("A reference needs a url or a path");
			const path = change.path ? homePath(change.path, context.home) : undefined;
			if (path && !/^(~\/|\/|[A-Za-z]:[\\/])/.test(path)) throw bad("path must be absolute");
			const { op: _op, url: _url, path: _path, ...fields } = change;
			const shared: SharedSource = { ...fields, kind: change.kind ?? kindOf(url, path), ...(url ? { url } : {}), ...(path ? { path } : {}), by, ...(messageId ? { messageId } : {}) };
			const known = findReference(record.references, keysOf(shared));
			if (known && !known.removed) return { record, entry: known, existed: true };
			if (!known && record.references.length >= REFERENCES_MAX) throw bad("The reference list is full.");
			const entry: StoredReference = { ...born("ref"), ...sourceFields(shared), used: change.used ?? false };
			return { record: { ...record, references: [...record.references.filter((candidate) => candidate !== known), entry] }, entry };
		}
		case "edit_reference": {
			const { op: _op, id: _id, rev: _rev, ...fields } = change;
			const entry = edited(current(record.references.filter((candidate) => !candidate.removed), change), fields, at);
			return { record: { ...record, references: replace(record.references, entry) }, entry };
		}
		case "remove_reference": {
			const entry = current(record.references.filter((candidate) => !candidate.removed), change);
			return { record: { ...record, references: replace(record.references, { ...entry, rev: entry.rev + 1, updatedAt: at, removed: true }) }, entry };
		}
	}
}

// Reference capture

interface SharedSource {
	title: string;
	kind: ReferenceKind;
	url?: string;
	path?: string;
	note?: string;
	/** An earlier location of the same file, such as a phone upload. */
	was?: string;
	/** False when the title is only the address. */
	named?: boolean;
	/** Filed in the library under a title that was checked. */
	filed?: true;
	by: LearningActor;
	messageId?: string;
	at?: string;
}

const URL_PATTERN = /https?:\/\/[^\s<>"'`\]]+/g;
const LINK_PATTERN = /\[([^\]\n]+)\]\((https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)\)/g;
const PATH_PATTERN = /`((?:~|\/)[^`\n]*\/[^`\n/]*\.[A-Za-z][A-Za-z0-9]{0,7})(?::\d+(?:[-:,]\d+)*)?`/g;
/** Fenced code and drawings: addresses in there are syntax, not sources. */
const CODE_PATTERN = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|$(?![\s\S]))|<svg[\s\S]*?<\/svg>/gm;
const TRACKING = /^(utm_\w+|si|feature|fbclid|gclid|ref_src)$/;

/** A shareable link without credentials or tracking, or null. */
export function webAddress(raw: string): string | null {
	let url: URL;
	try { url = new URL(raw.trim()); } catch { return null; }
	const host = url.hostname;
	if (!/^https?:$/.test(url.protocol) || !host.includes(".") || /^[\d.]+$/.test(host) || /\.(local|localhost|internal|lan|test|example)$/.test(host)) return null;
	url.username = url.password = "";
	for (const name of [...url.searchParams.keys()]) if (TRACKING.test(name)) url.searchParams.delete(name);
	return url.href;
}

/** One key per work, so the page and the PDF of a preprint are one reference. */
function webKey(address: string): string {
	const url = new URL(address);
	const host = url.hostname.replace(/^(www|m|music)\./, "");
	const pathname = url.pathname.replace(/\/+$/, "");
	const video = host === "youtu.be" ? pathname.slice(1) : host === "youtube.com" ? url.searchParams.get("v") || /^\/(?:live|shorts|embed)\/([\w-]+)/.exec(pathname)?.[1] : null;
	if (video) return `youtube:${video}`;
	if (host === "arxiv.org") return `arxiv:${pathname.replace(/^\/(abs|pdf|html)\//, "").replace(/\.pdf$/, "").replace(/v\d+$/, "")}`;
	if (host === "eprint.iacr.org") return `eprint:${pathname.replace(/\.pdf$/, "")}`;
	return `${host}${pathname}${url.search}`;
}

/** "~/" form for files under the home folder. */
function homePath(file: string, home: string): string {
	const clean = file.trim();
	return home && clean.startsWith(`${home}/`) ? `~${clean.slice(home.length)}` : clean;
}

function keysOf(source: Pick<SharedSource, "url" | "path" | "was">): string[] {
	return [source.url && webKey(source.url), source.path && `file:${source.path}`, source.was && `file:${source.was}`].filter((key): key is string => !!key);
}

const findReference = (references: readonly StoredReference[], keys: readonly string[]) => references.find((entry) => entry.keys.some((key) => keys.includes(key)));

function sourceFields(source: SharedSource) {
	const { title, kind, url, path, note } = source;
	return { title, kind, ...(url ? { url } : {}), ...(path ? { path } : {}), ...(note ? { note } : {}), keys: keysOf(source) };
}

function kindOf(url?: string, path?: string): ReferenceKind {
	if (path) {
		if (/\.epub$/i.test(path)) return "book";
		if (/\.(pdf|tex)$/i.test(path)) return "paper";
		return /\.(rs|py|[cm]?[jt]sx?|go|c|h|cc|cpp|hpp|java|kt|swift|sh|lean|sol|hs|ml|rb|toml|json|ya?ml)$/i.test(path) ? "code" : "other";
	}
	const { hostname, pathname } = new URL(url!);
	const host = hostname.replace(/^(www|m)\./, "");
	if (/^(youtube\.com|youtu\.be|vimeo\.com)$/.test(host)) return "video";
	if (/^(github\.com|gitlab\.com|codeberg\.org)$/.test(host)) return "code";
	return /^(arxiv\.org|eprint\.iacr\.org|doi\.org|dl\.acm\.org|link\.springer\.com)$/.test(host) || /\.pdf$/i.test(pathname) ? "paper" : "article";
}

const plain = (markdown: string) => markdown.replace(LINK_PATTERN, "$1").replace(/[*_`]+/g, "").replace(/^\s*(?:[-+>#]+|\d+[.)])\s*/, "").replace(/\s+/g, " ").trim();
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 3).trimEnd()}...` : value;

function sourcesIn(prose: string, home: string, exists: (path: string) => boolean): SharedSource[] {
	const out: SharedSource[] = [];
	const by = "tutor";
	for (const line of prose.replace(CODE_PATTERN, "").split("\n")) {
		const context = plain(line.replace(LINK_PATTERN, "$1").replace(URL_PATTERN, "").replace(PATH_PATTERN, "")).replace(/^attaching\b[\s,]*/i, "").replace(/[\s:,(]+$/, "");
		const about = (title: string) => /\p{L}{2}/u.test(context) && context !== title ? { note: clip(context, 240) } : {};
		const rest = line.replace(LINK_PATTERN, (_match, label: string, raw: string) => {
			const url = webAddress(raw);
			const title = clip(plain(label), TITLE_MAX);
			if (url && title) out.push({ title, named: !/^https?:/.test(title), kind: kindOf(url), url, ...about(title), by });
			return " ";
		});
		for (const [raw] of rest.matchAll(URL_PATTERN)) {
			let trimmed = raw.replace(/[.,;:!?*_]+$/, "");
			while (trimmed.endsWith(")") && trimmed.split(")").length > trimmed.split("(").length) trimmed = trimmed.slice(0, -1);
			const url = webAddress(trimmed);
			if (url) out.push({ title: clip(url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""), TITLE_MAX), named: false, kind: kindOf(url), url, ...about(trimmed), by });
		}
		for (const [, raw] of rest.matchAll(PATH_PATTERN)) {
			if (/^\/(tmp|var\/tmp|dev|proc)\//.test(raw!) || !exists(raw!)) continue;
			const path = homePath(raw!, home);
			const title = path.slice(path.lastIndexOf("/") + 1);
			out.push({ title, named: false, kind: kindOf(undefined, path), path, ...about(path), by });
		}
	}
	return out;
}

/** What the learner or the Tutor actually put in front of each other, oldest
 *  first. Search results, briefs, tool reads and thinking are never included.
 *  `exists` drops paths that were only proposed or are gone. */
export function sharedSources(messages: readonly LhMessage[], home: string, exists: (path: string) => boolean): SharedSource[] {
	const failed = failedOutputCallIds(messages);
	const calls = new Map<string, Record<string, unknown>>();
	const out: SharedSource[] = [];
	for (const message of messages) {
		const where = { messageId: message.id, at: new Date((message as { timestamp?: number }).timestamp || 0).toISOString() };
		if (message.role === "user" || message.role === "assistant") {
			if (message.role === "assistant") for (const block of message.content) if (block.type === "toolCall" && block.name === "library_add") calls.set(block.id, block.arguments);
			const by = message.role === "user" ? "learner" : "tutor";
			for (const prose of userFacingTextOf(message.content, failed)) out.push(...sourcesIn(prose, home, exists).map((source) => ({ ...source, ...where, by }) as SharedSource));
		} else if (message.role === "toolResult" && message.toolName === "library_add" && !message.isError) {
			const input = calls.get(message.toolCallId);
			const added = (message.details as { added?: unknown } | null)?.added;
			if (!input || typeof added !== "string" || typeof input.title !== "string") continue;
			const from = String(input.source ?? "");
			const url = webAddress(from);
			const path = homePath(added, home);
			out.push({ title: clip(input.title.trim(), TITLE_MAX), named: true, kind: kindOf(undefined, path), path, ...(url ? { url } : { was: homePath(from, home) }), filed: true, ...where, by: "tutor" });
		}
	}
	return out;
}

/** Fold shared sources into the record. Reading the same conversation again
 *  adds nothing, never undoes an edit and never restores a removed entry. */
export function captureSources(record: LearningRecord, sources: readonly SharedSource[]): LearningRecord {
	const references = [...record.references];
	let changed = false;
	for (const source of sources) {
		const keys = keysOf(source);
		const known = findReference(references, keys);
		if (!known) {
			if (references.length >= REFERENCES_MAX) break;
			const at = source.at ?? new Date(0).toISOString();
			references.push({ id: `ref_${randomHex(4)}`, rev: 1, addedBy: source.by, createdAt: at, updatedAt: at, ...(source.messageId ? { messageId: source.messageId } : {}), ...sourceFields(source), used: false });
			changed = true;
			continue;
		}
		const next = { ...known };
		const fresh = keys.filter((key) => !known.keys.includes(key));
		if (fresh.length) next.keys = [...known.keys, ...fresh];
		if (source.url && !known.url) next.url = source.url;
		if (source.path && (!known.path || (source.was && known.path === source.was))) next.path = source.path;
		if (known.rev === 1 && (source.filed || (source.named && !isNamed(known)))) next.title = source.title;
		if (fresh.length || next.url !== known.url || next.path !== known.path || next.title !== known.title) {
			references[references.indexOf(known)] = next;
			changed = true;
		}
	}
	return changed ? { ...record, references } : record;
}

/** A captured title that is just the address may still be improved. */
function isNamed(entry: StoredReference): boolean {
	if (entry.url && entry.title === clip(entry.url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""), TITLE_MAX)) return false;
	return !entry.keys.some((key) => key.startsWith("file:") && key.endsWith(`/${entry.title}`));
}

/** What a colleague can use: never a local path or a private note. */
export function referenceCitation(reference: Pick<LearningReference, "title" | "url">): string {
	return reference.url ? `${reference.title}\n${reference.url}` : reference.title;
}

export function matchesReference(reference: LearningReference, query: string): boolean {
	const haystack = [reference.title, reference.note, reference.url, reference.path, reference.kind].join(" ").toLowerCase();
	return query.toLowerCase().split(/\s+/).every((word) => haystack.includes(word));
}
