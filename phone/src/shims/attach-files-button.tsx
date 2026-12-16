import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { createPortal } from "react-dom";
import { PaperclipIcon, XIcon } from "lucide-react";
import { INSERT_FILE_PATHS_EVENT } from "@/components/path-input";
import { INTERRUPTED_MESSAGE, UPDATE_MESSAGE, UploadProbe, runUploads, type UploadCapability } from "../attach-upload";
import { clearNotice, getPhoneOnline, setUploadStatus, showNotice, subscribePhoneOnline } from "../stats-state";

export * from "../../../components/attach-files-button.tsx";

const SLOT_ID = "lh-phone-attach-slot";
const RING_RADIUS = 19;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;
const UNKNOWN: UploadCapability = { state: "unknown" };

const uploadProbe = new UploadProbe();

/** The stats bar owns the slot and may mount after the composer or remount, so follow the DOM. */
function useAttachSlot(): HTMLElement | null {
	const [slot, setSlot] = useState<HTMLElement | null>(null);
	useEffect(() => {
		const find = () => setSlot(document.getElementById(SLOT_ID));
		find();
		const observer = new MutationObserver(find);
		observer.observe(document.body, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, []);
	return slot;
}

function statusText(name: string, index: number, total: number, percent: number): string {
	return `${total > 1 ? `Uploading ${index} of ${total}` : `Uploading ${name}`} (${percent}%)`;
}

export function AttachFilesButton({ editorRef }: { editorRef: RefObject<HTMLDivElement | null> }) {
	const slot = useAttachSlot();
	const online = useSyncExternalStore(subscribePhoneOnline, getPhoneOnline, () => false);
	const pickerRef = useRef<HTMLInputElement>(null);
	const abortRef = useRef<AbortController | null>(null);
	const [capability, setCapability] = useState<UploadCapability>(() => uploadProbe.current());
	const [fraction, setFraction] = useState<number | null>(null);

	useEffect(() => {
		if (!online) {
			uploadProbe.reset();
			setCapability(UNKNOWN);
			return;
		}
		let live = true;
		void uploadProbe.ensure().then((next) => { if (live) setCapability(next); });
		return () => { live = false; };
	}, [online]);

	useEffect(() => () => abortRef.current?.abort(), []);

	const upload = async (files: File[]) => {
		const editor = editorRef.current;
		const controller = new AbortController();
		abortRef.current = controller;
		clearNotice("upload");
		setFraction(0);
		try {
			const ready = await uploadProbe.ensure();
			setCapability(ready);
			if (controller.signal.aborted) return;
			if (ready.state !== "ready") {
				showNotice("upload", ready.state === "unsupported" ? UPDATE_MESSAGE : INTERRUPTED_MESSAGE);
				return;
			}
			let label = { name: "", index: 1, total: 1 };
			const paths: string[] = [];
			const problems = await runUploads(files, {
				limits: ready.limits,
				signal: controller.signal,
				onStart: (index, total, file) => {
					label = { name: file.name, index, total };
					setFraction(0);
					setUploadStatus(statusText(file.name, index, total, 0));
				},
				onSent: (bytes, file) => {
					const next = file.size > 0 ? Math.min(1, bytes / file.size) : 1;
					setFraction(next);
					setUploadStatus(statusText(label.name, label.index, label.total, Math.floor(next * 100)));
				},
				onUploaded: ({ path }) => { paths.push(path); },
			});
			if (paths.length > 0 && editor?.isConnected && editor === editorRef.current) editor.dispatchEvent(new CustomEvent(INSERT_FILE_PATHS_EVENT, { detail: paths }));
			if (problems.length > 0) showNotice("upload", problems.join(" "));
		} finally {
			if (abortRef.current === controller) abortRef.current = null;
			setUploadStatus("");
			setFraction(null);
		}
	};

	const uploading = fraction !== null;
	const onTap = () => {
		if (uploading) {
			abortRef.current?.abort();
			return;
		}
		if (capability.state === "unsupported") {
			showNotice("upload", UPDATE_MESSAGE);
			return;
		}
		clearNotice("upload");
		pickerRef.current?.click();
	};

	if (!slot) return null;
	return createPortal(
		<>
			<input
				ref={pickerRef}
				type="file"
				multiple
				hidden
				data-testid="phone-attach-input"
				onChange={(event) => {
					const files = Array.from(event.currentTarget.files ?? []);
					event.currentTarget.value = "";
					if (files.length > 0) void upload(files);
				}}
			/>
			<button
				type="button"
				data-testid="phone-attach"
				aria-label={uploading ? "Cancel upload" : "Attach files"}
				onClick={onTap}
				className="relative flex size-11 shrink-0 items-center justify-center rounded-[10px] text-muted-foreground transition-colors active:bg-accent"
			>
				{uploading ? <XIcon className="size-4 text-foreground" /> : <PaperclipIcon className="size-5" />}
				{uploading && (
					<svg viewBox="0 0 44 44" className="absolute inset-0 size-11 -rotate-90 text-primary" aria-hidden="true" data-testid="phone-attach-progress" data-fraction={fraction.toFixed(2)}>
						<circle cx="22" cy="22" r={RING_RADIUS} fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="3" />
						<circle cx="22" cy="22" r={RING_RADIUS} fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeDasharray={RING_LENGTH} strokeDashoffset={RING_LENGTH * (1 - fraction)} />
					</svg>
				)}
			</button>
		</>,
		slot,
	);
}
