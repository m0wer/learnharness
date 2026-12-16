import { RemoteAccess, RemoteError } from "./connector.ts";
import { RemoteStore, remoteStoreFile } from "./store.ts";

const STATE_KEY = Symbol.for("lh.remote-access");
const accessGlobal = globalThis as typeof globalThis & { [STATE_KEY]?: RemoteAccess };

export function remoteAccessAvailable(env: Record<string, string | undefined> = process.env): boolean {
	return env.LH_DESKTOP_SERVER === "1" && (env.LH_DESKTOP_API_SECRET?.length ?? 0) >= 64 && Boolean(env.LH_AUTH_FILE);
}

/** One connector per server process, shared by instrumentation and route bundles. */
export function getRemoteAccess(env: Record<string, string | undefined> = process.env): RemoteAccess | null {
	if (!remoteAccessAvailable(env)) return null;
	const file = remoteStoreFile(env);
	if (!file) return null;
	accessGlobal[STATE_KEY] ??= new RemoteAccess({ store: new RemoteStore(file) });
	return accessGlobal[STATE_KEY];
}

export async function startRemoteAccess(): Promise<void> {
	try {
		await getRemoteAccess()?.start();
	} catch {
		console.error("[remote] Phone access could not start.");
	}
}

export async function resetRemoteAccessSingleton(): Promise<void> {
	const access = accessGlobal[STATE_KEY];
	delete accessGlobal[STATE_KEY];
	await access?.stop();
}

export async function withRemoteAccess(handler: (access: RemoteAccess) => Promise<Response>): Promise<Response> {
	const access = getRemoteAccess();
	if (!access) return Response.json({ error: "Not found." }, { status: 404 });
	try {
		return await handler(access);
	} catch (error) {
		if (error instanceof RemoteError) return Response.json({ error: error.message }, { status: error.status });
		console.error("[remote] Request failed.");
		return Response.json({ error: "Phone access failed." }, { status: 500 });
	}
}

export async function readJsonBody(request: Request): Promise<unknown> {
	try {
		return await request.json();
	} catch {
		throw new RemoteError(400, "Expected a JSON body.");
	}
}
