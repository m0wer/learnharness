import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Chat } from "@/components/chat";
import { ServerEventsProvider } from "@/components/server-events";
import { AppearanceProvider } from "@/components/settings/appearance";
import { PluginsProvider } from "@/components/plugins";
import { SidebarProvider } from "@/components/sidebar";
import { InteractionLayersProvider } from "@/components/interaction-layers";
import { HostContentRootContext, HostRouteLifetimeProvider } from "@/components/host-content-root";
import { effectiveColors, isBuiltinThemeId, resolveTheme, slotsConfigured, themeVars, type AppearanceSettings, type LhMessage, type Theme } from "@/src/core";

interface Boot { appearance: AppearanceSettings | undefined; theme: Theme; configured: boolean }
interface ChatRecord { id: string; title: string; kind?: "teach" | "practice" | "tutor"; messages: LhMessage[]; turnInFlight?: boolean; turnError?: string; compacting?: boolean }

async function json<T>(url: string, init?: RequestInit): Promise<T> {
	const res = await fetch(url, init);
	if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${url} failed (${res.status})`);
	return res.json() as Promise<T>;
}

async function readBoot(): Promise<Boot> {
	const { settings } = await json<{ settings: { appearance?: AppearanceSettings; models?: Parameters<typeof slotsConfigured>[0] } | null }>("/api/settings");
	const appearance = settings?.appearance;
	const id = appearance?.theme;
	const customs = id && !isBuiltinThemeId(id) ? (await json<{ themes: Theme[] }>("/api/themes")).themes.filter((t) => t.id === id) : [];
	const theme = resolveTheme(id, customs);
	const root = document.documentElement;
	root.className = theme.mode;
	for (const [name, value] of Object.entries(themeVars(effectiveColors(theme, appearance), theme.mode))) root.style.setProperty(name, value);
	return { appearance, theme, configured: slotsConfigured(settings?.models) };
}

const Notice = ({ children }: { children: string }) => <div className="p-4 text-sm text-muted-foreground">{children}</div>;

function OpenTutor() {
	const router = useRouter();
	const [error, setError] = useState("");
	useEffect(() => {
		let live = true;
		(async () => {
			const { chats } = await json<{ chats: { id: string; kind?: string }[] }>("/api/chats");
			const existing = chats.find((chat) => chat.kind === "tutor");
			const id = existing?.id ?? (await json<{ id: string }>("/api/chats", {
				method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Tutor", kind: "tutor" }),
			})).id;
			if (live) router.replace(`/chat/${id}`);
		})().catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
		return () => { live = false; };
	}, [router]);
	return <Notice>{error || "Opening Tutor..."}</Notice>;
}

function TutorChat({ id, configured }: { id: string; configured: boolean }) {
	const [chat, setChat] = useState<ChatRecord | "missing" | null>(null);
	useEffect(() => {
		let live = true;
		json<ChatRecord>(`/api/chats/${encodeURIComponent(id)}`).then((record) => { if (live) setChat(record); }, () => { if (live) setChat("missing"); });
		return () => { live = false; };
	}, [id]);
	if (chat === null) return <Notice>Loading...</Notice>;
	if (chat === "missing") return <Notice>Tutor chat not found.</Notice>;
	return <Chat key={chat.id} chatId={chat.id} title={chat.title} kind={chat.kind ?? "teach"} initialMessages={chat.messages}
		initialError={chat.turnError} initialConfigured={configured} initiallyInFlight={chat.turnInFlight} initiallyCompacting={chat.compacting} />;
}

function Routes({ configured }: { configured: boolean }) {
	const pathname = usePathname();
	const match = /^\/chat\/([A-Za-z0-9_-]+)$/.exec(pathname);
	return match ? <TutorChat id={match[1]!} configured={configured} /> : <OpenTutor />;
}

export function TutorScreen() {
	const [boot, setBoot] = useState<Boot | null>(null);
	const [error, setError] = useState("");
	const [attempt, setAttempt] = useState(0);
	const [contentRoot, setContentRoot] = useState<HTMLElement | null>(null);
	const pathname = usePathname();
	useEffect(() => {
		let live = true;
		readBoot().then((value) => { if (live) { setBoot(value); setError(""); } }, (e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); });
		return () => { live = false; };
	}, [attempt]);
	if (error) return <div className="p-4 text-sm"><p>{error}</p><button className="mt-3 rounded-md border border-border px-3 py-2" onClick={() => setAttempt((n) => n + 1)}>Try again</button></div>;
	if (!boot) return <Notice>Loading...</Notice>;
	return (
		<ServerEventsProvider>
			<PluginsProvider>
				<AppearanceProvider initialAppearance={boot.appearance} initialTheme={boot.theme}>
					<SidebarProvider>
						<HostRouteLifetimeProvider pathname={pathname}>
							<HostContentRootContext.Provider value={contentRoot}>
								<InteractionLayersProvider>
									<div ref={setContentRoot} className="relative isolate min-w-0 flex-1">
										<Routes configured={boot.configured} />
									</div>
								</InteractionLayersProvider>
							</HostContentRootContext.Provider>
						</HostRouteLifetimeProvider>
					</SidebarProvider>
				</AppearanceProvider>
			</PluginsProvider>
		</ServerEventsProvider>
	);
}
