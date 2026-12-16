import { readJsonBody, withRemoteAccess, RemoteError } from "@/src/server";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export function PATCH(request: Request, { params }: Params) {
	return withRemoteAccess(async (access) => {
		const { id } = await params;
		const body = await readJsonBody(request);
		if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length !== 1 || !("name" in body)) {
			throw new RemoteError(400, "Expected a JSON object with only a name.");
		}
		return Response.json(await access.renameDevice(id, body.name));
	});
}

export function DELETE(_request: Request, { params }: Params) {
	return withRemoteAccess(async (access) => Response.json(await access.revokeDevice((await params).id)));
}
