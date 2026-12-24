import { useRef } from "react";
import { createRoot } from "react-dom/client";
import { ChatActionsContext } from "@/components/chat";
import { InteractionLayersProvider } from "@/components/interaction-layers";
import { PluginsProvider } from "@/components/plugins";
import { usePageSurfaceBoundary } from "@/components/plugin-surfaces";
import { RightPanelRegion } from "@/components/right-panel";
import { ServerEventsProvider } from "@/components/server-events";
import { SidebarProvider } from "@/components/sidebar";
import { DemoOutputCard } from "@/components/artifacts/demo-card";

declare global {
	interface Window { sentToTeacher: string[] }
}

const html = decodeURIComponent(location.hash.slice(1));
window.sentToTeacher = [];
const actions = { chatId: "harness", syncFromServer: async () => {}, sendText: (text: string) => { window.sentToTeacher.push(text); }, openSetup: () => {} };

function Harness() {
	const body = useRef<HTMLDivElement>(null), frame = useRef<HTMLDivElement>(null), panel = useRef<HTMLElement>(null);
	const target = usePageSurfaceBoundary({ active: true, viewKey: "harness", panelView: ["session", "harness"], bodyRef: body, frameRef: frame, panelRef: panel });
	return (
		<div ref={frame} data-page-frame="">
			<div ref={body} data-page-main-body="">
				<DemoOutputCard output={{ title: "Harness", html }} messageId="demo" pageTarget={target} />
			</div>
			<RightPanelRegion regionRef={panel} />
		</div>
	);
}

createRoot(document.getElementById("root")!).render(
	<ChatActionsContext.Provider value={actions}>
		<ServerEventsProvider>
			<PluginsProvider>
				<SidebarProvider>
					<InteractionLayersProvider><Harness /></InteractionLayersProvider>
				</SidebarProvider>
			</PluginsProvider>
		</ServerEventsProvider>
	</ChatActionsContext.Provider>,
);
