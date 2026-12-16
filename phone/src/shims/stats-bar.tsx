import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type RefObject } from "react";
import { ArrowRightIcon, CornerDownLeftIcon, SquareIcon } from "lucide-react";
import { ANTIGRAVITY_PROVIDER, CLAUDE_CODE_PROVIDER, subscriptionLabels } from "@/src/core";
import { planCostLabel } from "@/components/usage-format";
import { ModelControl, catalogLimits, useModelCatalog } from "@/components/model-picker";
import { contextLimitForModel, formatContextMeasurement, type StatsBar as OriginalStatsBar } from "../../../components/stats-bar.tsx";
import { ABSENT_COMPOSER_SUBMIT, clearNotice, dismissNotice, formatElapsed, getNotice, getUploadStatus, publishStatsSummary, readComposerSubmit, readDictationSlot, showNotice, submitComposer, subscribeNotice, subscribeUploadStatus, type ComposerSubmit, type DictationView } from "../stats-state";

export * from "../../../components/stats-bar.tsx";

const NO_DICTATION: DictationView = { recording: false, error: "" };

function useDomSnapshot<T>(ref: RefObject<HTMLElement | null>, rootOf: (el: HTMLElement) => ParentNode, read: (root: ParentNode) => T, initial: T, attributes: string[]): T {
	const [value, setValue] = useState(initial);
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const root = rootOf(el);
		const update = () => setValue((prev) => {
			const next = read(root);
			return JSON.stringify(next) === JSON.stringify(prev) ? prev : next;
		});
		update();
		const observer = new MutationObserver(update);
		observer.observe(root as Node, { subtree: true, childList: true, attributes: true, attributeFilter: attributes });
		return () => observer.disconnect();
	}, [ref, rootOf, read, attributes]);
	return value;
}

const ownRoot = (el: HTMLElement) => el;
const pageRoot = (el: HTMLElement) => el.closest("[data-page-frame]") ?? el.ownerDocument.body;
const DICTATION_ATTRIBUTES = ["aria-label"];
const SUBMIT_ATTRIBUTES = ["disabled", "aria-label"];

function useElapsed(running: boolean): number {
	const [seconds, setSeconds] = useState(0);
	useEffect(() => {
		if (!running) return;
		const startedAt = Date.now();
		setSeconds(0);
		const id = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 250);
		return () => clearInterval(id);
	}, [running]);
	return seconds;
}

function SendProxy({ hostRef }: { hostRef: RefObject<HTMLElement | null> }) {
	const submit: ComposerSubmit = useDomSnapshot(hostRef, pageRoot, readComposerSubmit, ABSENT_COMPOSER_SUBMIT, SUBMIT_ATTRIBUTES);
	const next = submit.label === "Next problem";
	const stop = submit.label === "Stop";
	return (
		<button
			type="button"
			data-testid="phone-send"
			aria-label={submit.label}
			hidden={!submit.present}
			disabled={!submit.present || submit.disabled}
			onClick={() => { if (hostRef.current) submitComposer(pageRoot(hostRef.current)); }}
			className={`flex size-11 shrink-0 items-center justify-center rounded-[10px] transition-colors disabled:opacity-40 ${next ? "bg-success text-background" : stop ? "bg-secondary text-foreground" : "bg-primary text-primary-foreground"}`}
		>
			{next ? <ArrowRightIcon className="size-5" /> : stop ? <SquareIcon className="size-4" /> : <CornerDownLeftIcon className="size-5" />}
		</button>
	);
}

export function StatsBar({ turns, contextTokens = null, cliContextWindow = null, pricing, dictationSlot, chatId, onModelChange }: ComponentProps<typeof OriginalStatsBar>) {
	const [selectedModel, setSelectedModel] = useState<string | undefined>();
	const modelChanged = useCallback((model: string | undefined) => {
		setSelectedModel(model);
		onModelChange?.(model);
	}, [onModelChange]);
	const { catalog } = useModelCatalog();
	const limits = useMemo(() => (catalog ? catalogLimits(catalog) : undefined), [catalog]);
	const contextLabel = formatContextMeasurement(contextTokens, contextLimitForModel(selectedModel, limits, cliContextWindow));
	const { cost = 0, unpriced = turns.length, subscription = 0 } = pricing ?? {};
	const pricedCount = turns.length - unpriced - subscription;
	const providers = pricing?.subscriptionProviders ?? subscriptionLabels(turns.map((turn) => turn.model));
	const cliBilled = turns.some((turn) => turn.model.startsWith(`${CLAUDE_CODE_PROVIDER}:`) || turn.model.startsWith(`${ANTIGRAVITY_PROVIDER}:`));
	const costLabel = planCostLabel(pricedCount > 0 ? cost : null, cliBilled ? [...providers, "CLI"] : providers);
	const hasSession = !!chatId || turns.length > 0;
	useEffect(() => {
		publishStatsSummary(hasSession ? `${contextLabel} \u00b7 ${costLabel}` : "");
		return () => publishStatsSummary("");
	}, [hasSession, contextLabel, costLabel]);

	const hostRef = useRef<HTMLDivElement>(null);
	const slotRef = useRef<HTMLDivElement>(null);
	const { recording, error } = useDomSnapshot(slotRef, ownRoot, readDictationSlot, NO_DICTATION, DICTATION_ATTRIBUTES);
	const elapsed = useElapsed(recording);
	const idleOnly = recording ? "hidden" : "";
	const notice = useSyncExternalStore(subscribeNotice, getNotice, getNotice);
	const uploadStatus = useSyncExternalStore(subscribeUploadStatus, getUploadStatus, getUploadStatus);
	useEffect(() => {
		showNotice("dictation", error);
		return () => clearNotice("dictation");
	}, [error]);

	return (
		<div ref={hostRef} data-testid="stats-bar" data-recording={recording ? "" : undefined} className="lh-phone-stats pointer-events-auto flex flex-col gap-1.5 px-2 pt-1.5 text-xs text-muted-foreground">
			{notice && <button type="button" role="alert" data-testid={notice.source === "dictation" ? "phone-dictation-error" : "phone-notice"} onClick={dismissNotice} className="min-h-11 w-full rounded-md border border-destructive/40 px-3 py-2 text-left text-sm leading-5 text-destructive [overflow-wrap:anywhere]">{notice.text}</button>}
			{uploadStatus && <p role="status" data-testid="phone-upload-status" className="px-1 text-sm leading-5 text-foreground [overflow-wrap:anywhere]">{uploadStatus}</p>}
			<div data-testid="phone-row" className="flex min-w-0 items-center gap-1.5">
				<div ref={slotRef} className={recording ? "flex min-w-0 flex-1 items-center" : "shrink-0"}>{dictationSlot}</div>
				{recording && <span data-testid="phone-dictation-timer" className="shrink-0 pr-2 text-sm tabular-nums text-foreground">{formatElapsed(elapsed)}</span>}
				<div id="lh-phone-attach-slot" className={`size-11 shrink-0 ${idleOnly}`} />
				<div className={`flex min-w-0 ${idleOnly}`}><ModelControl chatId={chatId} onModelChange={modelChanged} /></div>
				<div className={`min-w-0 flex-1 ${idleOnly}`} aria-hidden="true" />
				<div className={`shrink-0 ${idleOnly}`}><SendProxy hostRef={hostRef} /></div>
			</div>
		</div>
	);
}
