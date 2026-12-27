/** GET the learning queue and references; POST one change to them. */
import { LearningError, parseLearningChange } from "@/src/core";
import { changeLearning, readLearningView } from "@/src/server";

export const dynamic = "force-dynamic";

const failed = (error: unknown) => {
	if (error instanceof LearningError) return Response.json({ error: error.message }, { status: error.status });
	console.error("[learning]", error);
	return Response.json({ error: "The learning list could not be read or saved. The file was left as it is." }, { status: 500 });
};

export async function GET() {
	try { return Response.json(readLearningView()); } catch (error) { return failed(error); }
}

export async function POST(request: Request) {
	try {
		changeLearning(parseLearningChange(await request.json().catch(() => null)), "learner");
		return Response.json(readLearningView());
	} catch (error) { return failed(error); }
}
