import { LearningError } from "@/src/core";
import { getPluginHost, parseCardOperation, tutorCards } from "@/src/server";

export const dynamic = "force-dynamic";

export async function GET() {
	try {
		const cards = tutorCards(await getPluginHost());
		if (!cards) return Response.json({ enabled: false, cards: [], ready: 0 });
		return Response.json({ enabled: true, ...await cards.list() as object });
	} catch {
		return Response.json({ error: "Could not load Tutor cards. Check Flashcards on the computer." }, { status: 503 });
	}
}

export async function POST(request: Request) {
	try {
		const operation = parseCardOperation(await request.json().catch(() => null));
		const cards = tutorCards(await getPluginHost());
		if (!cards) throw new LearningError(409, "Enable Flashcards in Settings on the computer.");
		return Response.json(await cards.apply(operation));
	} catch (error) {
		if (error instanceof LearningError) return Response.json({ error: error.message }, { status: error.status });
		return Response.json({ error: "Card action failed. Refresh Cards and try again." }, { status: 409 });
	}
}
