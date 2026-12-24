import { redirect } from "next/navigation";
import { ComposerModelDisplay } from "@/components/model-picker";
import { NewSession } from "@/components/new-session";
import { slotsConfigured } from "@/src/core";
import { firstComposerModel, listChats, readSettingsRecord } from "@/src/server";

export const dynamic = "force-dynamic";

export default function TutorPage() {
	const tutor = listChats().find(chat => chat.kind === "tutor");
	if (tutor) redirect(`/chat/${tutor.id}`);
	const record = readSettingsRecord();
	return (
		<ComposerModelDisplay seed={firstComposerModel(record?.models)}>
			<NewSession mode="tutor" initialConfigured={slotsConfigured(record?.models)} />
		</ComposerModelDisplay>
	);
}
