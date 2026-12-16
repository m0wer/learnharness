import http from "node:http";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
	MAX_DEVICE_FRAME_BYTES,
	MAX_HOST_FRAME_BYTES,
	decodeB64u,
	encodeB64u,
	fingerprint,
	randomBytes,
	verifyBrokerProof,
	type Role,
} from "../src/remote/protocol.ts";

export type RelayLimits = {
	maxConnections: number;
	maxPerIp: number;
	maxRooms: number;
	maxDevicesPerRoom: number;
	deviceMessagesPerMinute: number;
	hostMessagesPerMinute: number;
	helloTimeoutMs: number;
	pingIntervalMs: number;
};

export const DEFAULT_LIMITS: RelayLimits = {
	maxConnections: 4000,
	maxPerIp: 32,
	maxRooms: 2000,
	maxDevicesPerRoom: 16,
	deviceMessagesPerMinute: 300,
	hostMessagesPerMinute: 6000,
	helloTimeoutMs: 5000,
	pingIntervalMs: 30_000,
};

const MAX_HELLO_BYTES = 2048;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const RATE_WINDOW_MS = 60_000;
const FINGERPRINT_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type RelayOptions = Partial<RelayLimits> & {
	port?: number;
	host?: string;
	trustProxyHops?: number;
	sourceUrl?: string;
};

export type Relay = {
	port: number;
	close(): Promise<void>;
};

type ClientState = "challenged" | "verifying" | "ready";

type Client = {
	ws: WebSocket;
	ip: string;
	state: ClientState;
	nonce: Uint8Array;
	role: Role | null;
	room: string | null;
	id: string | null;
	alive: boolean;
	windowStart: number;
	windowCount: number;
	warned: boolean;
	helloTimer: NodeJS.Timeout | null;
};

type Room = { host: Client | null; devices: Map<string, Client> };

function send(ws: WebSocket, message: object): void {
	if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function clientIp(request: IncomingMessage, trustProxyHops: number): string {
	if (trustProxyHops > 0) {
		const header = request.headers["x-forwarded-for"];
		const value = Array.isArray(header) ? header.join(",") : header;
		if (value) {
			const entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
			const entry = entries[entries.length - trustProxyHops];
			if (entry) return entry;
		}
	}
	return request.socket.remoteAddress ?? "unknown";
}

function rejectUpgrade(socket: Duplex, status: string): void {
	socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function rawLength(data: RawData): number {
	if (Array.isArray(data)) return data.reduce((total, chunk) => total + chunk.length, 0);
	return data instanceof ArrayBuffer ? data.byteLength : data.length;
}

export async function createRelay(options: RelayOptions = {}): Promise<Relay> {
	const limits: RelayLimits = { ...DEFAULT_LIMITS };
	for (const key of Object.keys(DEFAULT_LIMITS) as (keyof RelayLimits)[]) {
		const override = options[key];
		if (override !== undefined) limits[key] = override;
	}
	const trustProxyHops = options.trustProxyHops ?? 0;
	const rooms = new Map<string, Room>();
	const clients = new Set<Client>();
	const perIp = new Map<string, number>();

	const server = http.createServer((request, response) => {
		const path = (request.url ?? "").split("?")[0];
		if (request.method === "GET" && path === "/health") {
			response.writeHead(200, { "content-type": "application/json" });
			response.end('{"ok":true}');
			return;
		}
		if (request.method === "GET" && path === "/") {
			response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
			response.end(`learnharness relay (end-to-end encrypted message broker).${options.sourceUrl ? ` Source: ${options.sourceUrl}` : ""}\n`);
			return;
		}
		response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
		response.end("not found\n");
	});
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_HOST_FRAME_BYTES, perMessageDeflate: false });
	wss.on("error", () => {});

	function release(client: Client): void {
		if (client.helloTimer) clearTimeout(client.helloTimer);
		clients.delete(client);
		const count = (perIp.get(client.ip) ?? 1) - 1;
		if (count <= 0) perIp.delete(client.ip);
		else perIp.set(client.ip, count);
		if (client.state !== "ready" || !client.room) return;
		const room = rooms.get(client.room);
		if (!room) return;
		if (client.role === "host" && room.host === client) {
			room.host = null;
			for (const device of room.devices.values()) send(device.ws, { t: "host_left" });
		} else if (client.role === "device" && client.id && room.devices.get(client.id) === client) {
			room.devices.delete(client.id);
			if (room.host) send(room.host.ws, { t: "left", id: client.id });
		}
		if (!room.host && room.devices.size === 0) rooms.delete(client.room);
	}

	function closeWith(client: Client, code: number, errorCode?: string): void {
		if (errorCode) send(client.ws, { t: "error", code: errorCode });
		client.ws.close(code);
	}

	function admit(client: Client, role: Role, roomId: string, id: string): void {
		let room = rooms.get(roomId);
		if (!room) {
			if (rooms.size >= limits.maxRooms) return closeWith(client, 1013, "rate_limited");
			room = { host: null, devices: new Map() };
			rooms.set(roomId, room);
		}
		if (role === "host") {
			const previous = room.host;
			room.host = client;
			if (previous) previous.ws.close(4000, "replaced");
			client.role = role;
			client.room = roomId;
			client.id = id;
			client.state = "ready";
			send(client.ws, { t: "ready", id });
			for (const device of room.devices.values()) send(device.ws, { t: "host_joined" });
			return;
		}
		const previous = room.devices.get(id);
		if (!previous && room.devices.size >= limits.maxDevicesPerRoom) {
			if (!room.host && room.devices.size === 0) rooms.delete(roomId);
			return closeWith(client, 1013, "rate_limited");
		}
		room.devices.set(id, client);
		if (previous) previous.ws.close(4000, "replaced");
		client.role = role;
		client.room = roomId;
		client.id = id;
		client.state = "ready";
		send(client.ws, { t: "ready", id });
		if (room.host) send(client.ws, { t: "host_joined" });
	}

	async function handleHello(client: Client, text: string): Promise<void> {
		let hello: unknown;
		try {
			hello = JSON.parse(text);
		} catch {
			return closeWith(client, 1008);
		}
		if (typeof hello !== "object" || hello === null || Array.isArray(hello)) return closeWith(client, 1008);
		const fields = hello as Record<string, unknown>;
		const keys = Object.keys(fields);
		if (keys.length !== 5 || fields.t !== "hello" || !["role", "room", "key", "sig"].every((key) => keys.includes(key))) {
			return closeWith(client, 1008);
		}
		const { role, room, key, sig } = fields;
		if ((role !== "host" && role !== "device") || typeof room !== "string" || !FINGERPRINT_PATTERN.test(room)) {
			return closeWith(client, 1008);
		}
		if (typeof key !== "string" || typeof sig !== "string") return closeWith(client, 1008);
		let spki: Uint8Array;
		let signature: Uint8Array;
		try {
			spki = decodeB64u(key);
			signature = decodeB64u(sig);
		} catch {
			return closeWith(client, 1008);
		}
		const id = await fingerprint(spki);
		if (role === "host" ? id !== room : id === room) return closeWith(client, 1008);
		if (!(await verifyBrokerProof(spki, signature, { role, room, nonce: client.nonce }))) return closeWith(client, 1008);
		if (client.ws.readyState !== client.ws.OPEN) return;
		if (client.helloTimer) clearTimeout(client.helloTimer);
		client.helloTimer = null;
		admit(client, role, room, id);
	}

	function overRate(client: Client): boolean {
		const now = Date.now();
		if (now - client.windowStart >= RATE_WINDOW_MS) {
			client.windowStart = now;
			client.windowCount = 0;
			client.warned = false;
		}
		client.windowCount += 1;
		const limit = client.role === "host" ? limits.hostMessagesPerMinute : limits.deviceMessagesPerMinute;
		if (client.windowCount <= limit) return false;
		if (client.windowCount > limit * 2) {
			closeWith(client, 1008, "rate_limited");
		} else if (!client.warned) {
			client.warned = true;
			send(client.ws, { t: "error", code: "rate_limited" });
		}
		return true;
	}

	function handleMessage(client: Client, text: string, size: number): void {
		if (overRate(client)) return;
		const cap = client.role === "host" ? MAX_HOST_FRAME_BYTES : MAX_DEVICE_FRAME_BYTES;
		if (size > cap) return send(client.ws, { t: "error", code: "too_large" });
		let frame: unknown;
		try {
			frame = JSON.parse(text);
		} catch {
			return closeWith(client, 1008, "bad_request");
		}
		if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return closeWith(client, 1008, "bad_request");
		const fields = frame as Record<string, unknown>;
		const keys = Object.keys(fields);
		const valid =
			fields.t === "msg" &&
			typeof fields.body === "string" &&
			keys.every((key) => key === "t" || key === "body" || (key === "to" && typeof fields.to === "string"));
		if (!valid) return closeWith(client, 1008, "bad_request");
		const room = client.room ? rooms.get(client.room) : undefined;
		if (!room || !client.id) return;
		let target: Client | null | undefined;
		if (client.role === "device") {
			target = room.host;
			if (!target) return send(client.ws, { t: "error", code: "host_offline" });
		} else {
			if (typeof fields.to !== "string") return closeWith(client, 1008, "bad_request");
			target = room.devices.get(fields.to);
			if (!target) return send(client.ws, { t: "error", code: "device_offline" });
		}
		if (target.ws.bufferedAmount > MAX_BUFFERED_BYTES) return send(client.ws, { t: "error", code: "rate_limited" });
		send(target.ws, { t: "msg", from: client.id, body: fields.body });
	}

	server.on("upgrade", (request, socket, head) => {
		const path = (request.url ?? "").split("?")[0];
		if (path !== "/ws") return rejectUpgrade(socket, "404 Not Found");
		const ip = clientIp(request, trustProxyHops);
		if (clients.size >= limits.maxConnections || (perIp.get(ip) ?? 0) >= limits.maxPerIp) {
			return rejectUpgrade(socket, "429 Too Many Requests");
		}
		wss.handleUpgrade(request, socket, head, (ws) => {
			const client: Client = {
				ws,
				ip,
				state: "challenged",
				nonce: randomBytes(32),
				role: null,
				room: null,
				id: null,
				alive: true,
				windowStart: Date.now(),
				windowCount: 0,
				warned: false,
				helloTimer: null,
			};
			clients.add(client);
			perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
			ws.on("error", () => {});
			ws.on("pong", () => {
				client.alive = true;
			});
			ws.on("close", () => release(client));
			client.helloTimer = setTimeout(() => ws.close(1008), limits.helloTimeoutMs);
			ws.on("message", (data, isBinary) => {
				if (isBinary) return closeWith(client, 1003);
				const size = rawLength(data);
				if (client.state === "ready") return handleMessage(client, data.toString(), size);
				if (client.state === "verifying" || size > MAX_HELLO_BYTES) return closeWith(client, 1008);
				client.state = "verifying";
				handleHello(client, data.toString()).catch(() => closeWith(client, 1008));
			});
			send(ws, { t: "challenge", nonce: encodeB64u(client.nonce) });
		});
	});

	const pingTimer = setInterval(() => {
		for (const client of clients) {
			if (!client.alive) {
				client.ws.terminate();
				continue;
			}
			client.alive = false;
			client.ws.ping();
		}
	}, limits.pingIntervalMs);
	pingTimer.unref();

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, options.host, () => resolve());
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;

	return {
		port,
		close: async () => {
			clearInterval(pingTimer);
			for (const client of clients) client.ws.terminate();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const port = Number(process.env.PORT ?? 8080);
	const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
	const relay = await createRelay({ port, trustProxyHops, sourceUrl: process.env.SOURCE_URL || undefined });
	console.log(`learnharness-relay listening on port ${relay.port}`);
	const shutdown = () => {
		void relay.close().then(() => process.exit(0));
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}
