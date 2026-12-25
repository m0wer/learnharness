import type { ModelFallback } from "@/src/core";
import { TranscriptNote } from "./transcript-entry";
import { prettyModel } from "./usage-format";

export function ModelFallbackNote({ fallback }: { fallback: ModelFallback }) {
	return <TranscriptNote testId="model-fallback-note">
		<span className="min-w-0 break-words">{prettyModel(fallback.from)} gave no reply, answered by {prettyModel(fallback.to)}</span>
	</TranscriptNote>;
}
