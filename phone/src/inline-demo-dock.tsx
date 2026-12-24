import { XIcon } from "lucide-react";
import type { createDockablePageWidget as createDesktopWidget } from "../../components/dockable-page-widget.tsx";

/** The phone has no room for a side panel, so an opened demo stays in the transcript. */
export function createDockablePageWidget({ target, original, close }: Parameters<typeof createDesktopWidget>[0]) {
	return {
		close,
		subscribeCapacity: () => () => {},
		available: () => true,
		openPanel() { original.append(target); return true; },
		attachRestored: () => false,
		restoreFocus() {},
		dispose() {},
	};
}

export type DockablePageWidget = ReturnType<typeof createDockablePageWidget>;
export const useWidgetDocked = () => false;

export function PageWidgetPin({ dock, title }: { dock: DockablePageWidget; title: string }) {
	return <button type="button" aria-label={`Close ${title}`} data-testid="demo-close" className="-my-3 -mr-3 flex size-11 shrink-0 items-center justify-center text-muted-foreground" onClick={dock.close}><XIcon className="size-4" aria-hidden /></button>;
}
