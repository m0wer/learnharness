"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { TutorCard } from "@/src/core";
import { HostMarkdown } from "./host-markdown";
import { useServerEvent, useServerResync } from "./server-events";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

const ACTION = "min-h-10 md:min-h-8";
const TEXT = "min-w-0 font-prose text-(length:--lh-prose-size) leading-snug wrap-anywhere";
const RATINGS = [[1, "Again"], [2, "Hard"], [3, "Good"], [4, "Easy"]] as const;

type Library = { enabled: boolean; cards: TutorCard[]; ready: number; nextDue?: number };
type Next = { ticket: { id: string; cueId: string; question: string } | null; remaining: number; nextDue?: number };
type Revealed = { answer: string; intervals: Record<number, number> };
type Session = { mode: "review" } | { mode: "practice"; cards: TutorCard[] };
type Jump = (messageId: string) => boolean;
type Ask = (question: string, answer: string) => void;

async function api<T>(body?: object): Promise<T> {
	const response = await fetch("/api/learning/cards", body
		? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
		: { cache: "no-store" });
	const result = await response.json().catch(() => ({})) as T & { error?: string };
	if (!response.ok) throw new Error(response.status === 404 && !body ? "Update LearnHarness on the computer to use this." : result.error || "That did not work. Try again.");
	return result;
}

function useAction() {
	const busy = useRef(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const run = useCallback(async (action: () => Promise<void>): Promise<boolean> => {
		if (busy.current) return false;
		busy.current = true;
		setPending(true);
		setError("");
		try {
			await action();
			return true;
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
			return false;
		} finally {
			busy.current = false;
			setPending(false);
		}
	}, []);
	return { pending, error, run };
}

function formatInterval(milliseconds: number): string {
	const minutes = milliseconds / 60_000;
	if (minutes < 1) return "<1m";
	if (minutes < 60) return `${Math.round(minutes)}m`;
	const hours = minutes / 60;
	if (hours < 24) return `${Math.round(hours)}h`;
	const days = hours / 24;
	if (days < 30) return `${Math.round(days)}d`;
	if (days < 365) return `${Math.round(days / 30)}mo`;
	return `${Math.round(days / 36.5) / 10}y`;
}

export function TutorCards({ onJump, onAsk }: { onJump: Jump; onAsk: Ask }) {
	const [library, setLibrary] = useState<Library | null>(null);
	const [error, setError] = useState("");
	const [query, setQuery] = useState("");
	const [session, setSession] = useState<Session | null>(null);
	const latest = useRef(0);

	const refresh = useCallback(async () => {
		const turn = ++latest.current;
		try {
			const next = await api<Library>();
			if (turn !== latest.current) return;
			setLibrary(next);
			setError("");
		} catch (cause) {
			if (turn === latest.current) setError(cause instanceof Error ? cause.message : String(cause));
		}
	}, []);
	useEffect(() => { void refresh(); }, [refresh]);
	useServerEvent("learning-changed", () => void refresh());
	useServerResync(() => void refresh());
	useEffect(() => {
		const wait = (library?.nextDue ?? 0) - Date.now();
		if (wait <= 0) return;
		const timer = setTimeout(() => void refresh(), Math.min(wait + 500, 2 ** 31 - 1));
		return () => clearTimeout(timer);
	}, [library, refresh]);

	const exit = () => { setSession(null); void refresh(); };
	const active = library?.cards.filter((card) => !card.suspended) ?? [];
	const needle = query.trim().toLowerCase();
	const shown = library?.cards.filter((card) => !needle || `${card.question}\n${card.answer}`.toLowerCase().includes(needle)) ?? [];

	let content: ReactNode;
	if (library && !library.enabled) content = <p className="text-muted-foreground">Flashcards are off. Enable them in Settings &gt; Core plugins &gt; Flashcards.</p>;
	else if (session?.mode === "review") content = <Review onAsk={onAsk} onExit={exit} />;
	else if (session) content = <Practice cards={session.cards} onAsk={onAsk} onExit={exit} />;
	else content = (
		<>
			{error && (
				<div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
					<span className="min-w-0 wrap-anywhere">{error}</span>
					<Button variant="outline" size="sm" className={ACTION} onClick={() => void refresh()}>Retry</Button>
				</div>
			)}
			{!library ? !error && <p className="text-muted-foreground">Loading...</p> : (
				<>
					<p className="text-muted-foreground" aria-live="polite">
						<span className="tabular-nums">{library.ready}</span> ready
						{!library.ready && library.nextDue !== undefined && library.nextDue > Date.now() && `, next in ${formatInterval(library.nextDue - Date.now())}`}
					</p>
					<div className="grid grid-cols-2 gap-2">
						<Button className="min-h-11" disabled={!active.length} onClick={() => setSession({ mode: "review" })}>Review</Button>
						<Button variant="outline" className="min-h-11" disabled={!active.length} onClick={() => setSession({ mode: "practice", cards: active })}>Practice</Button>
					</div>
					<Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search cards" placeholder="Search" className="h-10 md:h-8" />
					{!shown.length && <p className="text-muted-foreground">{library.cards.length ? "No matches." : "No cards yet. The Tutor adds them as you learn."}</p>}
					<ul className="divide-y divide-border">
						{shown.map((card) => <CardRow key={card.id} card={card} onChanged={refresh} onJump={onJump} />)}
					</ul>
				</>
			)}
		</>
	);

	return <section aria-label="Flashcards" data-testid="tutor-cards" className="flex min-w-0 flex-col gap-3 font-ui text-sm">{content}</section>;
}

function CardRow({ card, onChanged, onJump }: { card: TutorCard; onChanged: () => Promise<void>; onJump: Jump }) {
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState<{ version: number; question: string; answer: string } | null>(null);
	const [sure, setSure] = useState(false);
	const [missing, setMissing] = useState(false);
	const { pending, error, run } = useAction();
	const change = (body: object) => run(async () => {
		try {
			await api(body);
		} finally {
			await onChanged();
		}
	});
	const save = async () => {
		if (draft && await change({ op: "edit", id: card.id, ...draft })) setDraft(null);
	};
	return (
		<li className="py-1">
			<button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex min-h-11 w-full min-w-0 flex-col justify-center gap-0.5 rounded-md px-1 py-1.5 text-left hover:bg-accent">
				<div className={TEXT}><HostMarkdown text={card.question} passiveLinks /></div>
				{card.suspended && <span className="text-xs uppercase tracking-wide text-muted-foreground">Suspended</span>}
			</button>
			{open && (
				<div className="flex flex-col gap-2 px-1 pb-3 pt-1">
					{draft ? (
						<>
							<Textarea value={draft.question} onChange={(event) => setDraft({ ...draft, question: event.target.value })} aria-label="Question" rows={3} />
							<Textarea value={draft.answer} onChange={(event) => setDraft({ ...draft, answer: event.target.value })} aria-label="Answer" rows={5} />
							<div className="flex flex-wrap gap-2">
								<Button size="sm" className={ACTION} disabled={pending || !draft.question.trim() || !draft.answer.trim()} onClick={() => void save()}>Save</Button>
								<Button variant="ghost" size="sm" className={ACTION} disabled={pending} onClick={() => setDraft(null)}>Cancel</Button>
							</div>
						</>
					) : (
						<>
							<div className={TEXT}><HostMarkdown text={card.answer} passiveLinks /></div>
							<div className="flex flex-wrap gap-2">
								<Button variant="outline" size="sm" className={ACTION} disabled={pending} onClick={() => setDraft({ version: card.version, question: card.question, answer: card.answer })}>Edit</Button>
								<Button variant="outline" size="sm" className={ACTION} disabled={pending} onClick={() => void change({ op: "suspend", id: card.id, version: card.version, suspended: !card.suspended })}>{card.suspended ? "Resume" : "Suspend"}</Button>
								{card.messageId && <Button variant="outline" size="sm" className={ACTION} disabled={missing} onClick={() => setMissing(!onJump(card.messageId!))}>{missing ? "Not in this chat" : "Show in chat"}</Button>}
								<Button variant={sure ? "destructive" : "ghost"} size="sm" className={ACTION} disabled={pending} onBlur={() => setSure(false)}
									onClick={() => sure ? void change({ op: "delete", id: card.id, version: card.version }) : setSure(true)}>{sure ? "Delete for good" : "Delete"}</Button>
							</div>
						</>
					)}
					{error && <p role="alert" className="text-destructive wrap-anywhere">{error}</p>}
				</div>
			)}
		</li>
	);
}

function SessionHeader({ title, remaining, onExit }: { title: string; remaining?: number; onExit: () => void }) {
	return (
		<div className="flex flex-wrap items-center gap-2 border-b border-border pb-2">
			<Button variant="ghost" size="sm" className={ACTION} onClick={onExit}>Back to cards</Button>
			<h2 className="ml-auto text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h2>
			{remaining !== undefined && <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">{remaining} remaining</span>}
		</div>
	);
}

function Face({ question, answer, onAsk }: { question: string; answer?: string; onAsk: Ask }) {
	return (
		<>
			<div className={`${TEXT} py-3`}><HostMarkdown text={question} passiveLinks /></div>
			{answer !== undefined && (
				<>
					<div className={`${TEXT} border-t border-border py-3`}><HostMarkdown text={answer} passiveLinks /></div>
					<Button variant="ghost" size="sm" className={`${ACTION} self-start`} onClick={() => onAsk(question, answer)}>Ask Tutor</Button>
				</>
			)}
		</>
	);
}

function Review({ onAsk, onExit }: { onAsk: Ask; onExit: () => void }) {
	const [current, setCurrent] = useState<Next | null>(null);
	const [revealed, setRevealed] = useState<Revealed | null>(null);
	const requestIds = useRef(new Map<number, string>());
	const { pending, error, run } = useAction();

	const load = useCallback(async () => {
		setCurrent(null);
		setRevealed(null);
		requestIds.current.clear();
		setCurrent(await api<Next>({ op: "next" }));
	}, []);
	useEffect(() => { void run(load); }, [run, load]);

	const ticket = current?.ticket;
	const rate = (ticketId: string, rating: number) => run(async () => {
		const requestId = requestIds.current.get(rating) ?? crypto.randomUUID();
		requestIds.current.set(rating, requestId);
		await api({ op: "rate", ticketId, rating, requestId });
		await load();
	});

	return (
		<>
			<SessionHeader title="Review" remaining={current?.remaining} onExit={onExit} />
			{error && <p role="alert" className="text-destructive wrap-anywhere">{error}</p>}
			{!current && (error
				? <Button variant="outline" className="min-h-11" onClick={() => void run(load)}>Retry</Button>
				: <p className="text-muted-foreground">Loading...</p>)}
			{current && !ticket && (
				<p className="py-3 text-muted-foreground">
					Nothing to review now.
					{current.nextDue !== undefined && current.nextDue > Date.now() && ` Next card in ${formatInterval(current.nextDue - Date.now())}.`}
				</p>
			)}
			{ticket && (
				<>
					<Face key={ticket.id} question={ticket.question} answer={revealed?.answer} onAsk={onAsk} />
					{revealed ? (
						<div className="grid grid-cols-4 gap-1">
							{RATINGS.map(([rating, label]) => (
								<Button key={rating} variant="outline" className="h-auto min-h-12 min-w-0 flex-col gap-0 px-1 py-1" disabled={pending} onClick={() => void rate(ticket.id, rating)}>
									<span>{label}</span>
									{revealed.intervals[rating] !== undefined && <span className="text-xs font-normal tabular-nums text-muted-foreground">{formatInterval(revealed.intervals[rating])}</span>}
								</Button>
							))}
						</div>
					) : (
						<Button key="reveal" className="min-h-12" disabled={pending} onClick={() => void run(async () => setRevealed(await api<Revealed>({ op: "reveal", ticketId: ticket.id })))}>Show answer</Button>
					)}
					{error && <Button variant="ghost" size="sm" className={ACTION} disabled={pending} onClick={() => void run(load)}>Reload card</Button>}
				</>
			)}
		</>
	);
}

function Practice({ cards, onAsk, onExit }: { cards: TutorCard[]; onAsk: Ask; onExit: () => void }) {
	const [index, setIndex] = useState(0);
	const [revealed, setRevealed] = useState(false);
	const card = cards[index];
	return (
		<>
			<SessionHeader title="Practice" remaining={cards.length - index} onExit={onExit} />
			{!card ? <p className="py-3 text-muted-foreground">Practice complete.</p> : (
				<>
					<Face key={card.id} question={card.question} answer={revealed ? card.answer : undefined} onAsk={onAsk} />
					{revealed
						? <Button key="next" className="min-h-12" onClick={() => { setIndex(index + 1); setRevealed(false); }}>Next</Button>
						: <Button key="reveal" className="min-h-12" onClick={() => setRevealed(true)}>Show answer</Button>}
				</>
			)}
		</>
	);
}
