import { createRoot } from "react-dom/client";
import { ChatActionsContext } from "@/components/chat";
import { DemoOutputCard } from "@/components/artifacts/demo-card";

declare global {
	interface Window { sentToTeacher: string[] }
}

const html = decodeURIComponent(location.hash.slice(1));
window.sentToTeacher = [];
const actions = { chatId: "harness", syncFromServer: async () => {}, sendText: (text: string) => { window.sentToTeacher.push(text); }, openSetup: () => {} };

createRoot(document.getElementById("root")!).render(
	<ChatActionsContext.Provider value={actions}>
		<DemoOutputCard output={{ title: "Harness", html }} />
	</ChatActionsContext.Provider>,
);
