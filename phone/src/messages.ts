import type { ConnectionStatus } from "./remote/connection";

export const NOT_PAIRED_HELP = "Open LearnHarness on your computer, go to Settings > Phone, and scan the code with this phone.";
export const REMOVED_NOTICE = "This phone was removed. Pair again.";

const PAIRING_MESSAGES: Record<string, string> = {
	expired: "This code expired. Create a new one on your computer.",
	host_offline: "Your computer is not connected. Open LearnHarness and try again.",
	rejected: "Your computer did not accept this phone. Create a new code and try again.",
	invalid: "This code is not valid. Create a new one on your computer.",
};

export function pairingMessage(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	return (typeof code === "string" && PAIRING_MESSAGES[code]) || "Could not pair. Check your connection and try again.";
}

export const STATUS_LABEL: Record<ConnectionStatus, string> = {
	connecting: "Connecting",
	online: "Online",
	"host-offline": "Computer offline",
	reconnecting: "Reconnecting",
	incompatible: "Update needed",
	revoked: "Removed",
	paused: "Paused",
};

export const STATUS_BODY: Partial<Record<ConnectionStatus, string>> = {
	connecting: "Connecting to your computer...",
	reconnecting: "Reconnecting to your computer...",
	"host-offline": "Your computer is not connected. Open LearnHarness on it to continue.",
	incompatible: "This app and LearnHarness on your computer no longer match. Update LearnHarness and reload this app.",
	paused: "Paused until file access is restricted on your computer. Turn on the restriction in Settings > Agent.",
};
