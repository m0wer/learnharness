import { PuzzleIcon } from "lucide-react";

export function PluginIcon({ className }: { name?: string; className?: string }) {
	return <PuzzleIcon aria-hidden="true" focusable="false" className={className} />;
}
