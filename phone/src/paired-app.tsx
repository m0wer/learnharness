import { useEffect, useState } from "react";
import type { PhoneIdentity, IdentityStore } from "./remote/identity";
import { PhoneConnection, type ConnectionState } from "./remote/connection";
import { installTransport } from "./remote/transport";
import { STATUS_BODY, STATUS_LABEL } from "./messages";
import { TutorScreen } from "./tutor";
import { TopBar } from "./top-bar";
import { setPhoneOnline } from "./stats-state";

export default function PairedApp({ identity, store, onUnpaired }: { identity: PhoneIdentity; store: IdentityStore; onUnpaired: (removed: boolean) => void }) {
	const [connection, setConnection] = useState<PhoneConnection | null>(null);
	const [state, setState] = useState<ConnectionState>({ status: "connecting" });
	const [reachedTutor, setReachedTutor] = useState(false);

	useEffect(() => {
		const next = new PhoneConnection(identity, { store });
		const uninstall = installTransport(next);
		const off = next.onState((value) => {
			setState(value);
			if (value.status === "online") setReachedTutor(true);
		});
		const wake = () => next.retryNow();
		const onVisible = () => { if (document.visibilityState === "visible") wake(); };
		document.addEventListener("visibilitychange", onVisible);
		addEventListener("online", wake);
		setConnection(next);
		next.start();
		return () => {
			document.removeEventListener("visibilitychange", onVisible);
			removeEventListener("online", wake);
			off();
			next.stop();
			uninstall();
		};
	}, [identity, store]);

	useEffect(() => {
		setPhoneOnline(state.status === "online");
		return () => setPhoneOnline(false);
	}, [state.status]);

	useEffect(() => {
		if (state.status !== "revoked") return;
		store.clear().finally(() => onUnpaired(true));
	}, [state.status, store, onUnpaired]);

	useEffect(() => {
		if (state.status !== "paused" || !connection) return;
		const probe = () => {
			connection.request({ method: "GET", path: "/api/chats" }).then((response) => response.body.cancel(), () => {});
		};
		const timer = setInterval(probe, 5000);
		return () => clearInterval(timer);
	}, [state.status, connection]);

	const unpair = () => { connection?.stop(); store.clear().finally(() => onUnpaired(false)); };
	const blocking = !reachedTutor || state.status === "incompatible" || state.status === "paused";
	const body = blocking ? STATUS_BODY[state.status] : null;

	return (
		<div className="lh-app-shell flex h-dvh flex-col overflow-hidden">
			<TopBar label={STATUS_LABEL[state.status]} online={state.status === "online"} onUnpair={unpair} />
			{body && <p className="p-4 text-sm text-muted-foreground" role="status">{body}</p>}
			{!blocking && <div className="flex min-h-0 flex-1"><TutorScreen /></div>}
		</div>
	);
}
