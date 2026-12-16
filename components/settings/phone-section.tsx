"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { encode } from "uqr";
import { Button } from "@/components/ui/button";
import { SettingsRow, SettingsSection, Toggle } from "./controls.tsx";

export type RemoteDevice = { id: string; name: string; pairedAt: number; lastSeenAt: number | null; online: boolean };
export type RemoteStatus = {
	state: "absent" | "ready" | "broken";
	problem?: string;
	enabled: boolean;
	relayUrl: string;
	appUrl: string;
	connection: "off" | "connecting" | "online" | "error";
	connectionError?: string;
	fileAccess: "restricted" | "unrestricted" | "error";
	devices: RemoteDevice[];
	invite: { expiresAt: number } | null;
};

type Invite = { link: string; expiresAt: number; knownDevices: number };
type Outcome = { ok: true; body: unknown } | { ok: false; status: number; error: string };

const INTRO = "Continue your Tutor conversation from your phone through an end-to-end encrypted relay. The relay only sees encrypted traffic, plus who connects, when, and how much.";
const INVITE_WARNING = "Anyone with this code can pair a device until it expires. Only scan it with your own phone.";
const FILE_ACCESS_NOTICE = {
	unrestricted: "Phone access requires restricted file access. Turn on the restriction in Settings > Agent and choose the folders the Tutor may read.",
	error: "File access settings could not be read. Fix them in Settings > Agent first.",
} as const;
const UPLOADS_NOTE = "Files you attach on your phone are saved to the phone-uploads folder in this app's data folder on this computer. Every chat can read them.";
const RESET_WARNING = "This deletes this computer's phone identity and all paired phones. Phones must pair again.";
const INPUT_CLASS = "h-7 w-full min-w-0 rounded-sm border border-border bg-background px-2 font-ui text-xs text-foreground outline-none placeholder:text-muted-foreground/60";

async function call(method: string, path: string, body?: unknown): Promise<Outcome> {
	try {
		const res = await fetch(path, {
			method,
			...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
		});
		const json: unknown = await res.json().catch(() => null);
		if (res.ok) return { ok: true, body: json };
		const detail = (json as { error?: unknown } | null)?.error;
		return { ok: false, status: res.status, error: typeof detail === "string" ? detail : `Request failed (${res.status})` };
	} catch (error) {
		return { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) };
	}
}

function connectionText(status: RemoteStatus): string {
	if (!status.enabled) return "Off";
	if (status.fileAccess === "error") return "Paused: file access settings could not be read";
	if (status.fileAccess !== "restricted") return "Paused: file access is unrestricted";
	switch (status.connection) {
		case "connecting": return "Connecting…";
		case "online": return "Connected";
		case "error": return status.connectionError ? `Error: ${status.connectionError}` : "Error";
		default: return "Off";
	}
}

function lastSeenText(device: RemoteDevice, now: number): string {
	if (device.online) return "Online";
	if (device.lastSeenAt === null) return "Not seen yet";
	const seconds = Math.max(0, Math.round((now - device.lastSeenAt) / 1000));
	if (seconds < 60) return "Last seen just now";
	if (seconds < 3600) return `Last seen ${Math.floor(seconds / 60)} min ago`;
	if (seconds < 86400) return `Last seen ${Math.floor(seconds / 3600)} h ago`;
	return `Last seen ${new Date(device.lastSeenAt).toLocaleDateString()}`;
}

function QrCode({ text }: { text: string }) {
	const { data, size } = encode(text, { ecc: "M", border: 2 });
	let path = "";
	for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (data[y]?.[x]) path += `M${x} ${y}h1v1h-1z`;
	return (
		<svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label="Pairing QR code" data-testid="phone-qr"
			shapeRendering="crispEdges" className="size-56 max-w-full rounded-sm border border-border">
			<rect width={size} height={size} fill="#fff" />
			<path d={path} fill="#000" />
		</svg>
	);
}

function DeviceRow({ device, now, onRename, onRevoke }: {
	device: RemoteDevice;
	now: number;
	onRename: (id: string, name: string) => Promise<boolean>;
	onRevoke: (id: string) => void;
}) {
	const [mode, setMode] = useState<"view" | "rename" | "revoke">("view");
	const [draft, setDraft] = useState(device.name);
	const commit = async () => {
		const name = draft.trim();
		if (!name || name === device.name) return setMode("view");
		if (await onRename(device.id, name)) setMode("view");
	};
	return (
		<li data-testid={`phone-device-${device.id}`} className="flex flex-col gap-1 rounded-sm border border-border/60 px-3 py-2">
			{mode === "rename" ? (
				<div className="flex flex-wrap items-center gap-2">
					<input type="text" aria-label={`New name for ${device.name}`} value={draft} autoFocus maxLength={64}
						onChange={event => setDraft(event.target.value)}
						onKeyDown={event => {
							if (event.key === "Enter") void commit();
							if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMode("view"); }
						}}
						className={`${INPUT_CLASS} flex-1`} />
					<Button type="button" size="xs" onClick={() => void commit()}>Save name</Button>
					<Button type="button" size="xs" variant="outline" onClick={() => setMode("view")}>Cancel</Button>
				</div>
			) : (
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="min-w-0 break-words font-prose text-(length:--lh-prose-size)">{device.name}</span>
					<span className="flex gap-2">
						<Button type="button" size="xs" variant="outline" aria-label={`Rename ${device.name}`}
							onClick={() => { setDraft(device.name); setMode("rename"); }}>Rename</Button>
						<Button type="button" size="xs" variant="outline" aria-label={`Revoke ${device.name}`}
							onClick={() => setMode("revoke")}>Revoke</Button>
					</span>
				</div>
			)}
			<span className="text-xs text-muted-foreground/70">
				Paired {new Date(device.pairedAt).toLocaleDateString()}
				{" · "}
				<span data-testid={`phone-device-${device.id}-seen`}>{lastSeenText(device, now)}</span>
			</span>
			{mode === "revoke" && (
				<div role="alertdialog" aria-label={`Revoke ${device.name}`} className="flex flex-col gap-2 text-xs">
					<p>Revoke {device.name}? It disconnects now and must pair again to come back.</p>
					<span className="flex gap-2">
						<Button type="button" size="xs" variant="destructive" data-testid="phone-revoke-confirm"
							onClick={() => onRevoke(device.id)}>Revoke</Button>
						<Button type="button" size="xs" variant="outline" onClick={() => setMode("view")}>Keep</Button>
					</span>
				</div>
			)}
		</li>
	);
}

export function PhoneSection({ pollMs = 2000 }: { pollMs?: number }) {
	const fieldId = useId();
	const [status, setStatus] = useState<RemoteStatus | null>(null);
	const [unavailable, setUnavailable] = useState(false);
	const [relayUrl, setRelayUrl] = useState("");
	const [appUrl, setAppUrl] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [invite, setInvite] = useState<Invite | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());
	const [confirmReset, setConfirmReset] = useState(false);
	const [copied, setCopied] = useState(false);
	const revision = useRef(0);
	const loaded = useRef(false);

	const apply = useCallback((next: RemoteStatus, overwriteFields: boolean) => {
		setStatus(next);
		setNow(Date.now());
		if (overwriteFields || !loaded.current) {
			setRelayUrl(next.relayUrl);
			setAppUrl(next.appUrl);
		}
		loaded.current = true;
	}, []);

	useEffect(() => {
		let alive = true;
		const poll = async () => {
			const started = revision.current;
			const outcome = await call("GET", "/api/remote");
			if (!alive || started !== revision.current) return;
			if (outcome.ok) { setUnavailable(false); apply(outcome.body as RemoteStatus, false); }
			else if (outcome.status === 404) setUnavailable(true);
		};
		void poll();
		const timer = setInterval(() => void poll(), pollMs);
		return () => { alive = false; clearInterval(timer); };
	}, [apply, pollMs]);

	useEffect(() => {
		if (!invite) return;
		const tick = setInterval(() => setNow(Date.now()), 1000);
		const expire = setTimeout(() => setNow(Date.now()), Math.max(0, invite.expiresAt - Date.now()) + 5);
		return () => { clearInterval(tick); clearTimeout(expire); };
	}, [invite]);

	useEffect(() => {
		if (!invite) return;
		if (status && status.devices.length > invite.knownDevices) {
			setInvite(null);
			setNotice("Phone paired.");
		} else if (now >= invite.expiresAt) {
			setInvite(null);
			setNotice("Code expired.");
		}
	}, [invite, status, now]);

	const mutate = async (method: string, path: string, body?: unknown, overwriteFields = true): Promise<boolean> => {
		setBusy(true);
		setError(null);
		const outcome = await call(method, path, body);
		revision.current++;
		setBusy(false);
		if (!outcome.ok) { setError(outcome.error); return false; }
		apply(outcome.body as RemoteStatus, overwriteFields);
		return true;
	};

	if (unavailable) {
		return <SettingsSection title="Phone" testid="section-phone"><p className="text-xs text-muted-foreground">Phone access is available in the desktop app.</p></SettingsSection>;
	}
	if (!status) {
		return <SettingsSection title="Phone" testid="section-phone"><p role="status" className="text-xs text-muted-foreground/70">Loading…</p></SettingsSection>;
	}

	const errorLine = error && <p role="alert" data-testid="phone-error" className="rounded-sm border border-error/40 px-3 py-2 text-xs text-error">{error}</p>;

	if (status.state === "broken") {
		return (
			<SettingsSection title="Phone" testid="section-phone">
				{errorLine}
				<p role="alert" data-testid="phone-problem" className="text-xs text-error">{status.problem ?? "Phone access is not working."}</p>
				{confirmReset ? (
					<div role="alertdialog" aria-label="Reset phone access" className="flex flex-col gap-2 text-xs">
						<p>{RESET_WARNING}</p>
						<span className="flex gap-2">
							<Button type="button" size="xs" variant="destructive" disabled={busy} data-testid="phone-reset-confirm"
								onClick={async () => { if (await mutate("POST", "/api/remote/reset")) setConfirmReset(false); }}>Reset</Button>
							<Button type="button" size="xs" variant="outline" onClick={() => setConfirmReset(false)}>Cancel</Button>
						</span>
					</div>
				) : (
					<div><Button type="button" size="xs" variant="outline" data-testid="phone-reset" onClick={() => setConfirmReset(true)}>Reset phone access</Button></div>
				)}
			</SettingsSection>
		);
	}

	const canPair = status.state === "ready" && status.enabled && status.connection === "online" && status.fileAccess === "restricted" && !busy;
	const remaining = invite ? Math.max(0, Math.ceil((invite.expiresAt - now) / 1000)) : 0;
	const save = (enabled: boolean) => mutate("PUT", "/api/remote", { enabled, relayUrl: relayUrl.trim(), appUrl: appUrl.trim() });

	const startInvite = async () => {
		setBusy(true);
		setError(null);
		setNotice(null);
		setCopied(false);
		const outcome = await call("POST", "/api/remote/invite");
		revision.current++;
		setBusy(false);
		if (!outcome.ok) { setError(outcome.error); return; }
		const { link, expiresAt } = outcome.body as { link: string; expiresAt: number };
		setNow(Date.now());
		setInvite({ link, expiresAt, knownDevices: status.devices.length });
	};
	const cancelInvite = async () => {
		setInvite(null);
		await mutate("DELETE", "/api/remote/invite", undefined, false);
	};
	const copy = async () => {
		if (!invite) return;
		try {
			await navigator.clipboard.writeText(invite.link);
			setCopied(true);
		} catch {
			setError("Could not copy the link. Select it and copy it manually.");
		}
	};

	return (
		<SettingsSection title="Phone" hint={INTRO} testid="section-phone">
			{errorLine}
			{status.fileAccess !== "restricted" && (
				<p data-testid="phone-file-access" className="rounded-sm border border-border px-3 py-2 text-xs text-muted-foreground">{FILE_ACCESS_NOTICE[status.fileAccess]}</p>
			)}
			<SettingsRow label="Allow phone access" testid="row-phone-enabled"
				hint={<span role="status" data-testid="phone-status">{connectionText(status)}</span>}>
				<Toggle checked={status.enabled} label="Allow phone access" disabled={busy || (!status.enabled && status.fileAccess !== "restricted")}
					onChange={next => { if (!next) setInvite(null); void save(next); }} />
			</SettingsRow>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${fieldId}-relay`} className="text-xs text-muted-foreground">Relay address</label>
				<input id={`${fieldId}-relay`} type="text" value={relayUrl} placeholder="wss://relay.example.com/ws" spellCheck={false}
					onChange={event => setRelayUrl(event.target.value)} className={INPUT_CLASS} data-testid="phone-relay-url" />
			</div>
			<div className="flex flex-col gap-1">
				<label htmlFor={`${fieldId}-app`} className="text-xs text-muted-foreground">Phone app address</label>
				<input id={`${fieldId}-app`} type="text" value={appUrl} placeholder="https://you.github.io/learnharness/" spellCheck={false}
					onChange={event => setAppUrl(event.target.value)} className={INPUT_CLASS} data-testid="phone-app-url" />
			</div>
			<div><Button type="button" size="xs" disabled={busy} data-testid="phone-save" onClick={() => void save(status.enabled)}>Save</Button></div>
			<p data-testid="phone-uploads-note" className="text-xs text-muted-foreground">{UPLOADS_NOTE}</p>

			<div className="mt-2 flex flex-col gap-3 border-t border-border/60 pt-4">
				<p className="text-xs uppercase tracking-widest text-muted-foreground">Pair a phone</p>
				{invite ? (
					<div data-testid="phone-invite" className="flex flex-col gap-3">
						<QrCode text={invite.link} />
						<div className="flex items-center gap-2">
							<input type="text" readOnly aria-label="Pairing link" value={invite.link} data-testid="phone-invite-link"
								onFocus={event => event.currentTarget.select()} className={INPUT_CLASS} />
							<Button type="button" size="xs" variant="outline" data-testid="phone-copy" onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</Button>
						</div>
						<p role="timer" data-testid="phone-countdown" className="text-xs text-muted-foreground">
							Expires in {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}
						</p>
						<p className="text-xs text-error">{INVITE_WARNING}</p>
						<div><Button type="button" size="xs" variant="outline" data-testid="phone-invite-cancel" onClick={() => void cancelInvite()}>Cancel</Button></div>
					</div>
				) : (
					<div className="flex flex-col gap-2">
						{notice && <p role="status" data-testid="phone-notice" className="text-xs text-foreground">{notice}</p>}
						<div><Button type="button" size="xs" disabled={!canPair} data-testid="phone-pair" onClick={() => void startInvite()}>Pair a phone</Button></div>
					</div>
				)}
			</div>

			{status.devices.length > 0 && (
				<div className="mt-2 flex flex-col gap-2 border-t border-border/60 pt-4">
					<p className="text-xs uppercase tracking-widest text-muted-foreground">Paired phones</p>
					<ul aria-label="Paired phones" className="flex flex-col gap-2">
						{status.devices.map(device => (
							<DeviceRow key={device.id} device={device} now={now}
								onRename={(id, name) => mutate("PATCH", `/api/remote/devices/${encodeURIComponent(id)}`, { name }, false)}
								onRevoke={id => void mutate("DELETE", `/api/remote/devices/${encodeURIComponent(id)}`, undefined, false)} />
						))}
					</ul>
				</div>
			)}
		</SettingsSection>
	);
}
