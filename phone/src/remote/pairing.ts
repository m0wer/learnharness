import {
	createEnroll,
	decodePairing,
	fingerprint,
	generateSigningKey,
	pairingRoom,
	verifyEnrolled,
	type Pairing,
} from "../../../src/remote/protocol.ts";
import { indexedDbIdentityStore, type IdentityStore, type PhoneIdentity } from "./identity.ts";
import { openRelaySocket, type RelayFrame } from "./relay-socket.ts";

export type PairingErrorCode = "expired" | "invalid" | "host_offline" | "rejected" | "network" | "timeout";

export class PairingError extends Error {
	code: PairingErrorCode;
	constructor(code: PairingErrorCode, message?: string) {
		super(message ?? code);
		this.name = "PairingError";
		this.code = code;
	}
}

export type PairOptions = { store?: IdentityStore; WebSocketImpl?: typeof WebSocket; timeoutMs?: number };

const PAIR_PREFIX = "#pair=";
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_NAME_LENGTH = 64;

export function takePairingFromLocation(loc: Location = globalThis.location, hist: History = globalThis.history): string | null {
	if (!loc.hash.startsWith(PAIR_PREFIX)) return null;
	const bundle = loc.hash.slice(PAIR_PREFIX.length);
	hist.replaceState(hist.state, "", loc.pathname + loc.search);
	return bundle || null;
}

function cleanName(name: string): string {
	const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME_LENGTH).trim();
	return cleaned || "Phone";
}

function exchange(pairing: Pairing, room: string, device: CryptoKeyPair, enroll: Awaited<ReturnType<typeof createEnroll>>, options: PairOptions): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		let settled = false;
		let socket: ReturnType<typeof openRelaySocket> | null = null;
		const finish = (error?: PairingError) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket?.close();
			if (error) reject(error);
			else resolve();
		};
		const timer = setTimeout(() => finish(new PairingError("timeout", "The computer did not answer in time.")), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		const onFrame = (frame: RelayFrame) => {
			if (frame.t === "ready") {
				socket?.send(JSON.stringify(enroll.message));
			} else if (frame.t === "host_left" || (frame.t === "error" && frame.code === "host_offline")) {
				finish(new PairingError("host_offline", "The computer is offline."));
			} else if (frame.t === "error") {
				finish(new PairingError("network", "The relay refused the connection."));
			} else if (frame.t === "msg" && frame.from === room) {
				let reply: unknown;
				try {
					reply = JSON.parse(frame.body);
				} catch {
					return;
				}
				verifyEnrolled(pairing, enroll.deviceSpki, enroll.nonce, reply).then(
					() => finish(),
					() => finish(new PairingError("rejected", "The computer rejected this phone.")),
				);
			}
		};
		socket = openRelaySocket({
			url: pairing.relay,
			room,
			device,
			WebSocketImpl: options.WebSocketImpl,
			onFrame,
			onClose: () => finish(new PairingError("network", "Could not reach the relay.")),
		});
	});
}

export async function pairDevice(bundle: string, name: string, options: PairOptions = {}): Promise<PhoneIdentity> {
	let pairing: Pairing;
	try {
		pairing = decodePairing(bundle);
	} catch {
		throw new PairingError("invalid", "This pairing link is not valid.");
	}
	if (pairing.expires <= Date.now()) throw new PairingError("expired", "This pairing link has expired.");
	const room = await pairingRoom(pairing);
	const device = await generateSigningKey(false);
	const enroll = await createEnroll(pairing, device);
	await exchange(pairing, room, device, enroll, options);
	const identity: PhoneIdentity = {
		relayUrl: pairing.relay,
		hostSpki: pairing.host,
		room,
		device,
		deviceId: await fingerprint(enroll.deviceSpki),
		name: cleanName(name),
		pairedAt: Date.now(),
	};
	await (options.store ?? indexedDbIdentityStore()).save(identity);
	return identity;
}
