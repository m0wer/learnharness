const COMPOSER_SUBMIT = 'form[data-testid="composer"] button[type="submit"]';
const DICTATION_ERROR_PREFIX = "Dictation failed: ";

let summary = "";
const listeners = new Set<() => void>();

export function publishStatsSummary(next: string) {
	if (next === summary) return;
	summary = next;
	for (const listener of listeners) listener();
}

export function subscribeStatsSummary(listener: () => void) {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

export const getStatsSummary = () => summary;

export function formatElapsed(totalSeconds: number): string {
	const seconds = Math.max(0, Math.floor(totalSeconds));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export interface ComposerSubmit { present: boolean; label: string; disabled: boolean }

export const ABSENT_COMPOSER_SUBMIT: ComposerSubmit = { present: false, label: "Send", disabled: true };

/** The composer's own submit button is the source of truth for send, stop and next. */
export function readComposerSubmit(scope: ParentNode): ComposerSubmit {
	const button = scope.querySelector<HTMLButtonElement>(COMPOSER_SUBMIT);
	if (!button) return ABSENT_COMPOSER_SUBMIT;
	return { present: true, label: button.getAttribute("aria-label") ?? "Send", disabled: button.disabled };
}

export function submitComposer(scope: ParentNode) {
	scope.querySelector<HTMLFormElement>('form[data-testid="composer"]')?.requestSubmit();
}

export interface DictationView { recording: boolean; error: string }

/** The dictation slot is opaque upstream markup: its DOM is the only state signal. */
export function readDictationSlot(slot: ParentNode): DictationView {
	const label = slot.querySelector('[data-testid="dictation-toggle"]')?.getAttribute("aria-label") ?? "";
	return {
		recording: slot.querySelector('[data-testid="dictation-bar"]') !== null,
		error: label.startsWith(DICTATION_ERROR_PREFIX) ? label.slice(DICTATION_ERROR_PREFIX.length) : "",
	};
}
