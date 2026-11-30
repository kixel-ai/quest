// A zip archive builder for tests, writing what `actions/upload-artifact` does.

const CRC = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (const b of bytes) c = (CRC[(c ^ b) & 0xff] as number) ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(
		await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer(),
	);
}

/**
 * A zip archive of `files` as `actions/upload-artifact` writes one: each deflated, unless `stored`, with its sizes and
 * checksum in a data descriptor and the central directory. `size` overrides each file's declared size there.
 */
export async function zip(
	files: Record<string, string>,
	opts: { stored?: boolean; size?: number } = {},
): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	const central: Uint8Array[] = [];
	let offset = 0;
	const push = (bytes: Uint8Array) => {
		parts.push(bytes);
		offset += bytes.length;
	};
	for (const [name, text] of Object.entries(files)) {
		const raw = new TextEncoder().encode(text);
		const data = opts.stored ? raw : await deflate(raw);
		const nameBytes = new TextEncoder().encode(name);
		const crc = crc32(raw);
		const size = opts.size ?? raw.length;
		const method = opts.stored ? 0 : 8;
		const local = new DataView(new ArrayBuffer(30));
		local.setUint32(0, 0x04034b50, true);
		local.setUint16(4, 20, true);
		local.setUint16(6, 8, true);
		local.setUint16(8, method, true);
		local.setUint16(26, nameBytes.length, true);
		const at = offset;
		push(new Uint8Array(local.buffer));
		push(nameBytes);
		push(data);
		const descriptor = new DataView(new ArrayBuffer(16));
		descriptor.setUint32(0, 0x08074b50, true);
		descriptor.setUint32(4, crc, true);
		descriptor.setUint32(8, data.length, true);
		descriptor.setUint32(12, size, true);
		push(new Uint8Array(descriptor.buffer));
		const entry = new DataView(new ArrayBuffer(46));
		entry.setUint32(0, 0x02014b50, true);
		entry.setUint16(4, 20, true);
		entry.setUint16(6, 20, true);
		entry.setUint16(8, 8, true);
		entry.setUint16(10, method, true);
		entry.setUint32(16, crc, true);
		entry.setUint32(20, data.length, true);
		entry.setUint32(24, size, true);
		entry.setUint16(28, nameBytes.length, true);
		entry.setUint32(42, at, true);
		central.push(new Uint8Array(entry.buffer), nameBytes);
	}
	const start = offset;
	for (const part of central) push(part);
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, 0x06054b50, true);
	end.setUint16(8, Object.keys(files).length, true);
	end.setUint16(10, Object.keys(files).length, true);
	end.setUint32(12, offset - start, true);
	end.setUint32(16, start, true);
	push(new Uint8Array(end.buffer));
	const out = new Uint8Array(offset);
	let i = 0;
	for (const part of parts) {
		out.set(part, i);
		i += part.length;
	}
	return out;
}
