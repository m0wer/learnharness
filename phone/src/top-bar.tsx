import { useState } from "react";

export function TopBar({ label, online, onUnpair }: { label: string; online: boolean; onUnpair: () => void }) {
	const [menu, setMenu] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const close = () => { setMenu(false); setConfirming(false); };
	return (
		<header className="relative flex h-10 shrink-0 items-center justify-between border-b border-border px-3 text-xs">
			<span className="flex items-center gap-2" role="status">
				<span aria-hidden="true" className={`size-2 rounded-full ${online ? "bg-green-500" : "bg-muted-foreground"}`} />
				{label}
			</span>
			<button aria-label="Menu" aria-expanded={menu} className="px-2 py-1" onClick={() => (menu ? close() : setMenu(true))}>...</button>
			{menu && (
				<div className="absolute right-2 top-10 z-50 flex min-w-48 flex-col gap-2 rounded-md border border-border bg-card p-2 shadow-md">
					{confirming ? (
						<>
							<p className="px-1">Unpair this phone? You will need to pair again.</p>
							<button className="rounded-md border border-border px-3 py-2 text-left" onClick={onUnpair}>Unpair</button>
							<button className="rounded-md px-3 py-2 text-left" onClick={close}>Cancel</button>
						</>
					) : (
						<button className="rounded-md px-3 py-2 text-left" onClick={() => setConfirming(true)}>Unpair this phone</button>
					)}
				</div>
			)}
		</header>
	);
}
