import { readJsonBody, withRemoteAccess, parseRemoteSettings } from "@/src/server";

export const dynamic = "force-dynamic";

export function GET() {
	return withRemoteAccess(async (access) => Response.json(await access.status()));
}

export function PUT(request: Request) {
	return withRemoteAccess(async (access) => {
		const settings = parseRemoteSettings(await readJsonBody(request));
		return Response.json(await access.configure(settings));
	});
}
