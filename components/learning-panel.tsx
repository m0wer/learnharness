"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, ChevronDownIcon, ListTodoIcon, XIcon } from "lucide-react";
import { ITEM_KINDS, matchesReference, messageAnchorId, REFERENCE_KINDS, referenceCitation, type LearningChange, type LearningItem, type LearningReference, type LearningView } from "@/src/core";
import { cn } from "@/lib/utils";
import { copyText } from "./md-blocks";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { useServerEvent, useServerResync } from "./server-events";
import { jumpToSessionTarget, type SessionScrollContext } from "./session-navigation";
import { OverlayScrollArea } from "./overlay-scroll";
import { TutorCards } from "./tutor-cards";
import { Button } from "./ui/button";
import { Hint } from "./ui/hint";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

const TOGGLE = "lh:toggle-learning";
export const toggleLearning = () => { window.dispatchEvent(new Event(TOGGLE)); };

export function LearningButton({ shown, disabled, onOpen }: { shown: boolean; disabled: boolean; onOpen: (opener: HTMLButtonElement) => void }) {
	return (
		<Hint label="Open learning queue, cards and references" side="bottom">
			<button type="button" data-testid="learning-chip" aria-expanded={shown} disabled={disabled} onClick={(event) => onOpen(event.currentTarget)}
				className={cn("lh-no-drag flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium uppercase tracking-wide transition-colors disabled:cursor-default",
					shown ? "border-border bg-accent text-foreground" : "border-border/80 text-muted-foreground hover:border-border hover:text-foreground")}>
				<ListTodoIcon className="size-3.5 text-primary" aria-hidden />
				Learning
			</button>
		</Hint>
	);
}

const KIND_LABEL: Record<string, string> = { topic: "Topic", gap: "Gap", question: "Question for others", paper: "Paper", book: "Book", video: "Video", code: "Code", article: "Article", other: "Other" };
const FIELD = "h-10 rounded-md border border-input bg-background px-2 text-sm md:h-8";
const ACTION = "min-h-10 md:min-h-8";
const ICON = "size-10 shrink-0 text-muted-foreground md:size-8";

type Change = (change: LearningChange) => Promise<boolean>;
type Jump = (messageId: string) => boolean;

type ScrollContextRef = RefObject<SessionScrollContext | null>;

function jumpToMessage(messageId: string, context: SessionScrollContext | null, beforeJump?: () => void): boolean {
	const transcript = context?.scrollRef.current;
	if (!context || !transcript) return false;
	const target = transcript.ownerDocument.getElementById(messageAnchorId(messageId))
		?? transcript.querySelector<HTMLElement>(`[data-source-message-id="${CSS.escape(messageId)}"]`);
	if (!target || !transcript.contains(target)) return false;
	beforeJump?.();
	jumpToSessionTarget(target, transcript, context);
	return true;
}

/** The phone has no room for a side panel, so its top bar opens the same
 *  lists over the whole conversation. */
export function LearningScreen({ scrollContextRef, onAsk }: LearningProps) {
	const layers = useOptionalInteractionLayers();
	const [open, setOpen] = useState(false);
	const screen = useRef<HTMLDivElement>(null);
	const close = () => setOpen(false);
	useEffect(() => {
		const toggle = () => setOpen((value) => !value);
		window.addEventListener(TOGGLE, toggle);
		return () => window.removeEventListener(TOGGLE, toggle);
	}, []);
	useEffect(() => { if (open) screen.current?.focus({ preventScroll: true }); }, [open]);
	if (!open) return null;
	return (
		<div ref={screen} tabIndex={-1} className="absolute inset-0 z-40 flex flex-col bg-background outline-none"
			onKeyDown={(event) => {
				if (event.key !== "Escape") return;
				layers?.claimEscape(event);
				event.stopPropagation();
				close();
			}}>
			<LearningPanel scrollContextRef={scrollContextRef} onAsk={onAsk} onClose={close} />
		</div>
	);
}

/** Fills its container: a right panel tab on the computer, or the phone screen
 *  (which passes onClose because it has no tab strip). */
type LearningProps = { scrollContextRef: ScrollContextRef; onAsk: (question: string, answer: string) => void };
export function LearningPanel({ scrollContextRef, onClose, onAsk }: LearningProps & { onClose?: () => void }) {
	const onJump: Jump = (messageId) => jumpToMessage(messageId, scrollContextRef.current, onClose);
	const [view, setView] = useState<LearningView | null>(null);
	const [error, setError] = useState("");
	const [tab, setTab] = useState<"Queue" | "Cards" | "References">("Queue");
	const latest = useRef(0);

	const request = useCallback(async (change?: LearningChange): Promise<boolean> => {
		const turn = ++latest.current;
		try {
			const response = await fetch("/api/learning", change
				? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) }
				: { cache: "no-store" });
			const body = await response.json().catch(() => ({})) as LearningView & { error?: string };
			if (!response.ok) throw new Error(response.status === 404 && !change ? "Update LearnHarness on the computer to use this." : body.error || "That did not work. Try again.");
			if (turn === latest.current) setView(body);
			setError("");
			return true;
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			return false;
		}
	}, []);
	const refresh = useCallback(() => { void request(); }, [request]);
	useEffect(refresh, [refresh]);
	useServerEvent("learning-changed", refresh);
	useServerResync(refresh);

	return (
		<section aria-label="Learning" data-testid="learning-panel" className="flex min-h-0 flex-1 flex-col font-ui text-sm">
			<div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1">
				{(["Queue", "Cards", "References"] as const).map((name) => (
					<Button key={name} data-overview-control="" variant={tab === name ? "secondary" : "ghost"} size="sm" className={ACTION} aria-pressed={tab === name} onClick={() => setTab(name)}>
						{name}
					</Button>
				))}
				{onClose && <Button variant="ghost" size="icon" className={cn(ICON, "ml-auto")} aria-label="Close" onClick={onClose}><XIcon /></Button>}
			</div>
			{error && tab !== "Cards" && <p role="alert" className="border-b border-border px-4 py-2 text-destructive">{error}</p>}
			<OverlayScrollArea key={tab} className="relative overscroll-contain px-3 pb-[calc(env(safe-area-inset-bottom,0px)+1.5rem)] pt-3">
				{tab === "Cards" ? <TutorCards onJump={onJump} onAsk={(question, answer) => { onClose?.(); onAsk(question, answer); }} />
					: !view ? !error && <p className="text-muted-foreground">Loading...</p>
					: tab === "Queue" ? <Queue items={view.items} change={request} onJump={onJump} />
					: <References references={view.references} change={request} onJump={onJump} />}
			</OverlayScrollArea>
		</section>
	);
}

function Queue({ items, change, onJump }: { items: LearningItem[]; change: Change; onJump: Jump }) {
	const [title, setTitle] = useState("");
	const [kind, setKind] = useState<LearningItem["kind"]>("topic");
	const add = async (event: FormEvent) => {
		event.preventDefault();
		if (title.trim() && await change({ op: "add_item", kind, title })) setTitle("");
	};
	const having = (status: LearningItem["status"], kind?: LearningItem["kind"]) => items.filter((item) => item.status === status && (!kind || item.kind === kind));
	const rows = (entries: LearningItem[], ordered = false) => (
		<ul className="divide-y divide-border">
			{entries.map((item, index) => (
				<ItemRow key={item.id} item={item} change={change} onJump={onJump} number={ordered ? index + 1 : undefined}
					up={index > 0 ? entries[index - 1]!.id : undefined}
					down={index < entries.length - 1 ? entries[index + 2]?.id ?? null : undefined} />
			))}
		</ul>
	);
	const next = having("open", "topic"), gaps = having("open", "gap"), questions = having("open", "question"), parked = having("parked"), done = having("done").reverse();
	return (
		<>
			<form onSubmit={add} className="mb-4 flex flex-wrap gap-2">
				<Input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={300} aria-label="Add to the queue" placeholder="Something to learn" className="h-10 min-w-40 flex-1 md:h-8" />
				<select value={kind} onChange={(event) => setKind(event.target.value as LearningItem["kind"])} aria-label="Kind" className={FIELD}>
					{ITEM_KINDS.map((value) => <option key={value} value={value}>{KIND_LABEL[value]}</option>)}
				</select>
				<Button type="submit" size="sm" className={ACTION} disabled={!title.trim()}>Add</Button>
			</form>
			<Group title="Next up" count={next.length}>{next.length ? rows(next, true) : <p className="py-2 text-muted-foreground">Nothing queued. Add a topic here or ask the Tutor to.</p>}</Group>
			{gaps.length > 0 && <Group title="Known gaps" count={gaps.length}>{rows(gaps)}</Group>}
			{questions.length > 0 && <Group title="Questions for others" count={questions.length}>{rows(questions)}</Group>}
			{parked.length > 0 && <Group title="Parked" count={parked.length}>{rows(parked)}</Group>}
			{done.length > 0 && <Group title="Done" count={done.length} folded>{rows(done)}</Group>}
		</>
	);
}

function Group({ title, count, folded, children }: { title: string; count: number; folded?: boolean; children: ReactNode }) {
	return (
		<details open={!folded} className="group mb-4">
			<summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 px-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
				{title} <span className="tabular-nums">{count}</span>
				<span className="flex-1 border-t border-dotted border-border" aria-hidden />
				<ChevronDownIcon className="size-4 -rotate-90 transition-transform group-open:rotate-0" aria-hidden />
			</summary>
			{children}
		</details>
	);
}

function Row({ title, detail, number, actions, children }: { title: string; detail?: string; number?: number; actions?: ReactNode; children: (close: () => void) => ReactNode }) {
	const [open, setOpen] = useState(false);
	return (
		<li className="py-1">
			<div className="flex items-start">
				<button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-h-10 min-w-0 flex-1 gap-2 rounded-md px-1 py-1.5 text-left hover:bg-accent">
					{number !== undefined && <span className="w-5 shrink-0 text-right tabular-nums text-muted-foreground">{number}</span>}
					<span className="min-w-0 flex-1">
						<span className="block font-prose text-(length:--lh-prose-size) leading-snug wrap-anywhere">{title}</span>
						{detail && <span className={cn("block font-prose text-[length:calc(var(--lh-prose-size)*0.875)] leading-snug text-muted-foreground wrap-anywhere", !open && "line-clamp-2")}>{detail}</span>}
					</span>
				</button>
				{actions}
			</div>
			{open && <div className="flex flex-col gap-2 px-1 pb-3 pt-1">{children(() => setOpen(false))}</div>}
		</li>
	);
}

function JumpButton({ messageId, onJump }: { messageId?: string; onJump: Jump }) {
	const [missing, setMissing] = useState(false);
	if (!messageId) return null;
	return <Button variant="outline" size="sm" className={ACTION} disabled={missing} onClick={() => setMissing(!onJump(messageId))}>{missing ? "Not in this chat" : "Show in chat"}</Button>;
}

/** The draft remembers the revision it was opened on, so saving over a newer
 *  version is refused and the text stays here. */
function useDraft<T extends { rev: number }>(entry: T) {
	const [opened] = useState(entry);
	return opened;
}

function ItemEditor({ item, change, onJump, close }: { item: LearningItem; change: Change; onJump: Jump; close: () => void }) {
	const opened = useDraft(item);
	const [title, setTitle] = useState(item.title);
	const [reason, setReason] = useState(item.reason ?? "");
	const [kind, setKind] = useState(item.kind);
	const save = async (fields: Partial<Pick<LearningItem, "title" | "reason" | "kind" | "status">>, rev = item.rev) => {
		if (await change({ op: "edit_item", id: item.id, rev, ...fields })) close();
	};
	const changed = title.trim() !== opened.title || reason.trim() !== (opened.reason ?? "") || kind !== opened.kind;
	return (
		<>
			<Input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={300} aria-label="Title" />
			<Textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={1000} aria-label="Why" placeholder="Why it is here" rows={2} />
			<div className="flex flex-wrap gap-2">
				<select value={kind} onChange={(event) => setKind(event.target.value as LearningItem["kind"])} aria-label="Kind" className={FIELD}>
					{ITEM_KINDS.map((value) => <option key={value} value={value}>{KIND_LABEL[value]}</option>)}
				</select>
				{changed && title.trim() && <Button size="sm" className={ACTION} onClick={() => void save({ title, reason, kind }, opened.rev)}>Save</Button>}
				{item.status !== "open" && <Button variant="outline" size="sm" className={ACTION} onClick={() => void save({ status: "open" })}>{item.status === "done" ? "Reopen" : "Back to queue"}</Button>}
				{item.status === "open" && <Button variant="outline" size="sm" className={ACTION} onClick={() => void save({ status: "parked" })}>Park</Button>}
				<JumpButton messageId={item.messageId} onJump={onJump} />
				<RemoveButton onRemove={() => void change({ op: "remove_item", id: item.id, rev: item.rev })} />
			</div>
		</>
	);
}

function RemoveButton({ onRemove }: { onRemove: () => void }) {
	const [sure, setSure] = useState(false);
	return <Button variant={sure ? "destructive" : "ghost"} size="sm" className={ACTION} onBlur={() => setSure(false)} onClick={() => sure ? onRemove() : setSure(true)}>{sure ? "Remove for good" : "Remove"}</Button>;
}

function ItemRow({ item, number, up, down, change, onJump }: { item: LearningItem; number?: number; up?: string; down?: string | null; change: Change; onJump: Jump }) {
	const move = (before: string | null) => void change({ op: "move_item", id: item.id, before });
	return (
		<Row title={item.title} detail={item.reason} number={number} actions={item.status !== "done" && (
			<>
				<Button variant="ghost" size="icon" className={ICON} disabled={up === undefined} aria-label={`Move up: ${item.title}`} onClick={() => move(up!)}><ArrowUpIcon /></Button>
				<Button variant="ghost" size="icon" className={ICON} disabled={down === undefined} aria-label={`Move down: ${item.title}`} onClick={() => move(down!)}><ArrowDownIcon /></Button>
				<Button variant="ghost" size="icon" className={ICON} aria-label={`Done: ${item.title}`} onClick={() => void change({ op: "edit_item", id: item.id, rev: item.rev, status: "done" })}><CheckIcon /></Button>
			</>
		)}>
			{(close) => <ItemEditor item={item} change={change} onJump={onJump} close={close} />}
		</Row>
	);
}

function References({ references, change, onJump }: { references: LearningReference[]; change: Change; onJump: Jump }) {
	const [query, setQuery] = useState("");
	const [kind, setKind] = useState("");
	const shown = references.filter((reference) => (!kind || reference.kind === kind) && (!query.trim() || matchesReference(reference, query.trim())));
	return (
		<>
			<div className="mb-3 flex gap-2">
				<Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search references" placeholder="Search" className="h-10 min-w-0 flex-1 md:h-8" />
				<select value={kind} onChange={(event) => setKind(event.target.value)} aria-label="Filter by kind" className={FIELD}>
					<option value="">All</option>
					{REFERENCE_KINDS.map((value) => <option key={value} value={value}>{KIND_LABEL[value]}</option>)}
				</select>
			</div>
			{!shown.length && <p className="py-2 text-muted-foreground">{references.length ? "No matches." : "Links and files that you or the Tutor share will be listed here."}</p>}
			<ul className="divide-y divide-border">
				{shown.map((reference) => (
					<Row key={reference.id} title={reference.title}
						detail={[KIND_LABEL[reference.kind], reference.addedBy === "learner" ? "shared by you" : "from the Tutor", reference.used && "used", reference.note].filter(Boolean).join(" · ")}>
						{(close) => <ReferenceEditor reference={reference} change={change} onJump={onJump} close={close} />}
					</Row>
				))}
			</ul>
		</>
	);
}

function CopyButton({ text, children }: { text: string; children: string }) {
	const [state, setState] = useState("");
	return <Button variant="outline" size="sm" className={ACTION} onClick={() => void copyText(text).then((ok) => { setState(ok ? "Copied" : "Copy failed"); setTimeout(() => setState(""), 1500); })}>{state || children}</Button>;
}

function ReferenceEditor({ reference, change, onJump, close }: { reference: LearningReference; change: Change; onJump: Jump; close: () => void }) {
	const opened = useDraft(reference);
	const [title, setTitle] = useState(reference.title);
	const [note, setNote] = useState(reference.note ?? "");
	const [kind, setKind] = useState(reference.kind);
	const changed = title.trim() !== opened.title || note.trim() !== (opened.note ?? "") || kind !== opened.kind;
	return (
		<>
			{(reference.url || reference.path) && <p className="text-xs text-muted-foreground wrap-anywhere">{reference.url}{reference.url && reference.path && <br />}{reference.path}</p>}
			<div className="flex flex-wrap gap-2">
				{reference.url && <Button asChild size="sm" className={ACTION}><a href={reference.url} target="_blank" rel="noopener noreferrer">Open</a></Button>}
				<CopyButton text={referenceCitation(reference)}>Copy citation</CopyButton>
				{reference.path && <CopyButton text={reference.path}>Copy path</CopyButton>}
				<JumpButton messageId={reference.messageId} onJump={onJump} />
			</div>
			<Input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={300} aria-label="Title" />
			<Textarea value={note} onChange={(event) => setNote(event.target.value)} maxLength={1000} aria-label="Note" placeholder="Why it matters" rows={2} />
			<div className="flex flex-wrap gap-2">
				<select value={kind} onChange={(event) => setKind(event.target.value as LearningReference["kind"])} aria-label="Kind" className={FIELD}>
					{REFERENCE_KINDS.map((value) => <option key={value} value={value}>{KIND_LABEL[value]}</option>)}
				</select>
				{changed && title.trim() && <Button size="sm" className={ACTION} onClick={() => void change({ op: "edit_reference", id: reference.id, rev: opened.rev, title, note, kind }).then((ok) => { if (ok) close(); })}>Save</Button>}
				<Button variant="outline" size="sm" className={ACTION} onClick={() => void change({ op: "edit_reference", id: reference.id, rev: reference.rev, used: !reference.used })}>{reference.used ? "Mark as not used" : "Mark as used"}</Button>
				<RemoveButton onRemove={() => void change({ op: "remove_reference", id: reference.id, rev: reference.rev })} />
			</div>
		</>
	);
}
