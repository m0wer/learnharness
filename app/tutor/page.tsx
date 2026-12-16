import { redirect } from "next/navigation";
import { NewSession } from "@/components/new-session";
import { slotsConfigured } from "@/src/core";
import { listChats, readSettingsRecord } from "@/src/server";

export const dynamic = "force-dynamic";

export default function TutorPage() {
	const tutor = listChats().find(chat => chat.kind === "tutor");
	if (tutor) redirect(`/chat/${tutor.id}`);
	return <NewSession mode="tutor" initialConfigured={slotsConfigured(readSettingsRecord()?.models)} />;
}
