import { lazy, Suspense, useEffect, useState } from "react";
import type { PhoneIdentity } from "./remote/identity";
import { indexedDbIdentityStore } from "./remote/identity";
import { PairingScreen, UnpairedScreen } from "./screens";
import { REMOVED_NOTICE } from "./messages";

const PairedApp = lazy(() => import("./paired-app"));

type Phase =
	| { kind: "loading" }
	| { kind: "unpaired"; notice?: string }
	| { kind: "pairing"; bundle: string; replacing: boolean }
	| { kind: "paired"; identity: PhoneIdentity };

const store = indexedDbIdentityStore();

export function PhoneApp({ pairingBundle }: { pairingBundle: string | null }) {
	const [phase, setPhase] = useState<Phase>({ kind: "loading" });
	useEffect(() => {
		let live = true;
		store.load().then((identity) => {
			if (!live) return;
			if (pairingBundle) setPhase({ kind: "pairing", bundle: pairingBundle, replacing: identity !== null });
			else setPhase(identity ? { kind: "paired", identity } : { kind: "unpaired" });
		}, () => { if (live) setPhase({ kind: "unpaired" }); });
		return () => { live = false; };
	}, [pairingBundle]);

	switch (phase.kind) {
		case "loading": return null;
		case "unpaired": return <UnpairedScreen notice={phase.notice} />;
		case "pairing": return <PairingScreen bundle={phase.bundle} store={store} replacing={phase.replacing} onPaired={(identity) => setPhase({ kind: "paired", identity })} onCancel={() => store.load().then((identity) => setPhase(identity ? { kind: "paired", identity } : { kind: "unpaired" }))} />;
		case "paired":
			return (
				<Suspense fallback={null}>
					<PairedApp identity={phase.identity} store={store} onUnpaired={(removed) => setPhase({ kind: "unpaired", notice: removed ? REMOVED_NOTICE : undefined })} />
				</Suspense>
			);
	}
}
