import { useState, type ReactNode } from "react";
import { pairDevice } from "./remote/pairing";
import type { IdentityStore, PhoneIdentity } from "./remote/identity";
import { NOT_PAIRED_HELP, pairingMessage } from "./messages";

const button = "rounded-md border border-border px-4 py-2 text-sm disabled:opacity-50";

function Page({ children }: { children: ReactNode }) {
	return <main className="lh-app-shell mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 p-6 text-sm">{children}</main>;
}

export function UnpairedScreen({ notice }: { notice?: string }) {
	return (
		<Page>
			{notice && <p className="font-medium" role="status">{notice}</p>}
			<p>{NOT_PAIRED_HELP}</p>
		</Page>
	);
}

export function PairingScreen({ bundle, store, replacing, onPaired, onCancel }: {
	bundle: string;
	store: IdentityStore;
	replacing: boolean;
	onPaired: (identity: PhoneIdentity) => void;
	onCancel: () => void;
}) {
	const [name, setName] = useState("Phone");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const pair = () => {
		setBusy(true);
		setError("");
		pairDevice(bundle, name.trim() || "Phone", { store }).then(onPaired, (e: unknown) => { setError(pairingMessage(e)); setBusy(false); });
	};
	return (
		<Page>
			<h1 className="text-lg font-medium">Pair this phone with your computer?</h1>
			{replacing && <p>This phone is already paired. Pairing again replaces the existing pairing.</p>}
			<label className="flex flex-col gap-1">
				Name
				<input className="rounded-md border border-border bg-transparent px-3 py-2" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
			</label>
			{error && <p role="alert">{error}</p>}
			<div className="flex gap-3">
				<button className={button} disabled={busy} onClick={pair}>{busy ? "Pairing..." : replacing ? "Replace pairing" : "Pair"}</button>
				{replacing && <button className={button} disabled={busy} onClick={onCancel}>Cancel</button>}
			</div>
		</Page>
	);
}
