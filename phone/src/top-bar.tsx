import { useState, useSyncExternalStore } from "react";
import { toggleLearning } from "@/components/learning-drawer";
import { getStatsSummary, subscribeStatsSummary } from "./stats-state";

const MENU_ITEM = "flex min-h-11 items-center rounded-md px-3 text-left";

export function TopBar({ label, online, onUnpair }: { label: string; online: boolean; onUnpair: () => void }) {
	const [menu, setMenu] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const summary = useSyncExternalStore(subscribeStatsSummary, getStatsSummary, getStatsSummary);
	const close = () => { setMenu(false); setConfirming(false); };
	return (
		<header className="relative flex h-12 shrink-0 items-center gap-3 border-b border-border pl-3 pr-1 text-xs">
			<h1 className="font-title text-xl tracking-tight">Tutor</h1>
			<span className="flex items-center gap-2 text-muted-foreground" role="status">
				{online ? (
					<span role="img" aria-label="Online" title="Online" className="size-2.5 rounded-full bg-green-500" />
				) : (
					<>
						<span aria-hidden="true" className="size-2 rounded-full bg-muted-foreground" />
						{label}
					</>
				)}
			</span>
			<button className="ml-auto flex h-11 items-center px-3" onClick={() => { close(); toggleLearning(); }}>Learning</button>
			<button aria-label="Menu" aria-expanded={menu} className="flex size-11 items-center justify-center" onClick={() => (menu ? close() : setMenu(true))}>...</button>
			{menu && (
				<div className="absolute right-2 top-full z-50 mt-1 flex min-w-48 flex-col gap-1 rounded-md border border-border bg-card p-2 shadow-md">
					{confirming ? (
						<>
							<p className="px-1 py-2">Unpair this phone? You will need to pair again.</p>
							<button className={`${MENU_ITEM} border border-border`} onClick={onUnpair}>Unpair</button>
							<button className={MENU_ITEM} onClick={close}>Cancel</button>
						</>
					) : (
						<>
							{summary && <p data-testid="phone-stats-summary" className="flex min-h-11 items-center px-3 tabular-nums text-muted-foreground">{summary}</p>}
							<button className={MENU_ITEM} onClick={() => setConfirming(true)}>Unpair this phone</button>
						</>
					)}
				</div>
			)}
		</header>
	);
}
