const BYTES_TAG = "__freehand_u8__";

function uint8ToBase64(bytes: Uint8Array): string {
	if (typeof Buffer !== "undefined") {
		return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
	}
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
		let part = "";
		for (let j = 0; j < slice.length; j += 1) {
			part += String.fromCharCode(slice[j]!);
		}
		binary += part;
	}
	return btoa(binary);
}

function base64ToUint8(encoded: string): Uint8Array {
	if (typeof Buffer !== "undefined") {
		const buf = Buffer.from(encoded, "base64");
		return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	}
	const binary = atob(encoded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

export function encodeRpcValue(value: unknown): unknown {
	if (value === null || value === undefined) return value;
	if (value instanceof Uint8Array) {
		return { [BYTES_TAG]: uint8ToBase64(value) };
	}
	if (value instanceof ArrayBuffer) {
		return { [BYTES_TAG]: uint8ToBase64(new Uint8Array(value)) };
	}
	if (Array.isArray(value)) {
		return value.map((item) => encodeRpcValue(item));
	}
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			if (entry !== undefined) {
				out[key] = encodeRpcValue(entry);
			}
		}
		return out;
	}
	return value;
}

export function decodeRpcValue(value: unknown): unknown {
	if (value === null || value === undefined) return value;
	if (Array.isArray(value)) {
		return value.map((item) => decodeRpcValue(item));
	}
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record);
		if (keys.length === 1 && keys[0] === BYTES_TAG && typeof record[BYTES_TAG] === "string") {
			return base64ToUint8(record[BYTES_TAG]);
		}
		const out: Record<string, unknown> = {};
		for (const key of keys) {
			out[key] = decodeRpcValue(record[key]);
		}
		return out;
	}
	return value;
}
