import { withRemoteAccess } from "@/src/server";

export const dynamic = "force-dynamic";

export function POST() {
	return withRemoteAccess(async (access) => Response.json(await access.reset()));
}
