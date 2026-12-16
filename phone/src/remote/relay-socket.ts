import { decodeB64u, encodeB64u, exportPublicKey, signBrokerProof } from "../../../src/remote/protocol.ts";

export type RelayFrame =
	| { t: "ready" }
	| { t: "host_joined" }
	| { t: "host_left" }
	| { t: "msg"; from: string; body: string }
	| { t: "error"; code: string };

export type RelaySocket = { send(body: string): void; close(): void };

export type RelaySocketOptions = {
	url: string;
	room: string;
	device: CryptoKeyPair;
	WebSocketImpl?: typeof WebSocket;
	onFrame(frame: RelayFrame): void;
	onClose(code: number): void;
};

function parseFrame(text: string): RelayFrame | { t: "challenge"; nonce: string } | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;
	const frame = value as Record<string, unknown>;
	switch (frame.t) {
		case "challenge":
			return typeof frame.nonce === "string" ? { t: "challenge", nonce: frame.nonce } : null;
		case "ready":
		case "host_joined":
		case "host_left":
			return { t: frame.t };
		case "msg":
			return typeof frame.from === "string" && typeof frame.body === "string" ? { t: "msg", from: frame.from, body: frame.body } : null;
		case "error":
			return typeof frame.code === "string" ? { t: "error", code: frame.code } : null;
		default:
			return null;
	}
}

export function openRelaySocket(options: RelaySocketOptions): RelaySocket {
	const Impl = options.WebSocketImpl ?? WebSocket;
	let closed = false;
	let socket: WebSocket;
	const finish = (code: number) => {
		if (closed) return;
		closed = true;
		options.onClose(code);
	};
	try {
		socket = new Impl(options.url);
	} catch {
		queueMicrotask(() => finish(1006));
		return { send() {}, close() {} };
	}
	let helloSent = false;
	const hello = async (nonce: string) => {
		if (helloSent) return;
		helloSent = true;
		const spki = await exportPublicKey(options.device.publicKey);
		const sig = await signBrokerProof(options.device.privateKey, { role: "device", room: options.room, nonce: decodeB64u(nonce) });
		if (closed || socket.readyState !== 1) return;
		socket.send(JSON.stringify({ t: "hello", role: "device", room: options.room, key: encodeB64u(spki), sig: encodeB64u(sig) }));
	};
	socket.addEventListener("message", (event) => {
		if (closed) return;
		const data = (event as MessageEvent).data;
		const frame = typeof data === "string" ? parseFrame(data) : null;
		if (!frame) return;
		if (frame.t === "challenge") {
			hello(frame.nonce).catch(() => socket.close());
			return;
		}
		options.onFrame(frame);
	});
	socket.addEventListener("close", (event) => finish((event as CloseEvent).code ?? 1006));
	socket.addEventListener("error", () => {});
	return {
		send(body) {
			if (!closed && socket.readyState === 1) socket.send(JSON.stringify({ t: "msg", body }));
		},
		close() {
			closed = true;
			try {
				socket.close();
			} catch {
				return;
			}
		},
	};
}
