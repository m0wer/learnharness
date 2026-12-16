export type PhoneIdentity = {
	relayUrl: string;
	hostSpki: Uint8Array;
	room: string;
	device: CryptoKeyPair;
	deviceId: string;
	name: string;
	pairedAt: number;
};

export type IdentityStore = {
	load(): Promise<PhoneIdentity | null>;
	save(identity: PhoneIdentity): Promise<void>;
	clear(): Promise<void>;
};

const OBJECT_STORE = "identity";
const RECORD_KEY = "current";

function isIdentity(value: unknown): value is PhoneIdentity {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	const device = v.device as Partial<CryptoKeyPair> | undefined;
	return (
		typeof v.relayUrl === "string" &&
		v.hostSpki instanceof Uint8Array &&
		typeof v.room === "string" &&
		typeof v.deviceId === "string" &&
		typeof v.name === "string" &&
		typeof v.pairedAt === "number" &&
		typeof device === "object" &&
		device !== null &&
		device.privateKey instanceof CryptoKey &&
		device.publicKey instanceof CryptoKey
	);
}

function openDatabase(name: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(name, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(OBJECT_STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
		request.onblocked = () => reject(new Error("identity database is blocked"));
	});
}

async function transact<T>(name: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	const db = await openDatabase(name);
	try {
		return await new Promise<T>((resolve, reject) => {
			const tx = db.transaction(OBJECT_STORE, mode);
			const request = run(tx.objectStore(OBJECT_STORE));
			tx.oncomplete = () => resolve(request.result);
			tx.onerror = () => reject(tx.error);
			tx.onabort = () => reject(tx.error ?? new Error("identity transaction aborted"));
		});
	} finally {
		db.close();
	}
}

export function indexedDbIdentityStore(dbName = "lh-phone"): IdentityStore {
	return {
		async load() {
			const value = await transact<unknown>(dbName, "readonly", (store) => store.get(RECORD_KEY));
			return isIdentity(value) ? value : null;
		},
		async save(identity) {
			await transact(dbName, "readwrite", (store) => store.put(identity, RECORD_KEY));
		},
		async clear() {
			await transact(dbName, "readwrite", (store) => store.delete(RECORD_KEY));
		},
	};
}

export function memoryIdentityStore(): IdentityStore {
	let current: PhoneIdentity | null = null;
	return {
		async load() {
			return current;
		},
		async save(identity) {
			current = identity;
		},
		async clear() {
			current = null;
		},
	};
}
