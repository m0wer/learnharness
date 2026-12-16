import { HostDialog } from "@/components/host-dialog";
import type { ModelsSettings } from "@/src/core";

interface SetupDialogProps {
	open: boolean;
	onClose: () => void;
	onDone: (models: ModelsSettings) => void;
}

export function SetupDialog({ open, onClose }: SetupDialogProps) {
	if (!open) return null;
	return <HostDialog open onClose={() => { onClose(); return "closed"; }} aria-label="Set up models"
		backdropProps={{ className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80", "data-testid": "setup-backdrop" }}
		frame={<div data-testid="setup-dialog"
			className="settings-dialog-pop flex w-[360px] max-w-[90vw] flex-col gap-4 rounded-md border border-border bg-card p-5 shadow-xl"
			onClick={(e) => e.stopPropagation()} />}>
		<p className="text-sm text-foreground">Set up models on your computer.</p>
		<button type="button" data-testid="setup-close" onClick={onClose}
			className="self-end rounded-sm border border-border px-3 py-1.5 font-ui text-xs text-foreground hover:bg-accent">
			Close
		</button>
	</HostDialog>;
}
