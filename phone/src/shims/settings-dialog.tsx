import { createRoot, type Root } from "react-dom/client";
import { HostDialog } from "@/components/host-dialog";
import { InteractionLayersProvider } from "@/components/interaction-layers";

export const SETTINGS_NOTICE = "Settings are on your computer. Open LearnHarness there to change this.";

let mounted: { root: Root; element: HTMLElement } | null = null;

function close() {
	if (!mounted) return;
	const { root, element } = mounted;
	mounted = null;
	queueMicrotask(() => {
		root.unmount();
		element.remove();
	});
}

function SettingsNotice() {
	return <InteractionLayersProvider>
		<HostDialog open onClose={() => { close(); return "closed"; }} aria-label="Settings"
			backdropProps={{ className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80", "data-testid": "settings-backdrop" }}
			frame={<div data-testid="settings-notice"
				className="settings-dialog-pop flex w-[360px] max-w-[90vw] flex-col gap-4 rounded-md border border-border bg-card p-5 shadow-xl"
				onClick={(e) => e.stopPropagation()} />}>
			<p className="text-sm text-foreground">{SETTINGS_NOTICE}</p>
			<button type="button" data-testid="settings-close" onClick={close}
				className="self-end rounded-sm border border-border px-3 py-1.5 font-ui text-xs text-foreground hover:bg-accent">
				Close
			</button>
		</HostDialog>
	</InteractionLayersProvider>;
}

function open(_section?: string, _row?: string) {
	if (mounted) return;
	const element = document.createElement("div");
	document.body.append(element);
	const root = createRoot(element);
	mounted = { root, element };
	root.render(<SettingsNotice />);
}

export function useSettingsDialog() { return { open }; }
